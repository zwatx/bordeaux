import { bez, bezD, lerp, sample as sampleGeometry, type GeometryPoint, type SampledPath } from "../../math/geometry";
import type { ControlPoint, PathDoc, TrajectorySample, Waypoint } from "../../types";
import { bisectPoseIntervalMax, makeLinearPoseMotion, makeQuadPoseMotion } from "./bisect";
import type {
  GenerateCurveDeviation,
  GenerateCurveSmoothing,
  GenerateSample,
  KeepInRegionRule,
  StayInLaneRule,
} from "./types";

export interface DrawnPolylinePoint {
  x: number;
  y: number;
  s: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
}

export interface DrawnSegmentPolyline {
  points: DrawnPolylinePoint[];
  /** Conservative upper bound on spline-to-polyline chord approximation error, meters. */
  epsCurveM: number;
  /** Flattened [minX, maxX, minY, maxY] per 16-segment chunk for exact AABB-pruned closest-point queries. */
  chunkBounds?: Float64Array;
}

export interface PolylineProjection {
  x: number;
  y: number;
  d2: number;
  idx: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
  isVertex: boolean;
}

export type BoundedAutoHandleMode = "full" | "length";

export interface BoundedWaypointAutoHandles {
  prev?: BoundedAutoHandleMode;
  next?: BoundedAutoHandleMode;
  /** Per-waypoint deterministic 180-degree foldback orientation (never OR-combined across coincident pairs). */
  flipFold?: true;
}

export type BoundedAutoWaypoint = Waypoint & {
  autoHandles?: BoundedWaypointAutoHandles;
};

const QUINTIC_ENDPOINT_PEAK = 0.01728; // max_{t in [0,1]} 0.5 * t^2 * (1-t)^3 at t = 0.4
const BOUNDED_G2_MAX_ENDPOINT_LIFT_FRAC = 0.04; // <= 0.04*L per end => <= 0.08*L combined per span
const BOUNDED_G2_ZERO_EPS = 1e-12;
const BOUNDED_G2_RAMP_FRAC = 1e-3;
const BOUNDED_AUTO_FACTOR = 1 / 3;
const BOUNDED_MIN_HANDLE_M = 1e-4;
const POLY_CHUNK_SIZE = 16;

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep01(u: number): number {
  const c = clampNum(u, 0, 1);
  return c * c * (3 - 2 * c);
}

function bezDDLocal(p0: ControlPoint, c0: ControlPoint, c1: ControlPoint, p1: ControlPoint, t: number): ControlPoint {
  const u = 1 - t;
  return {
    x: 6 * u * (c1.x - 2 * c0.x + p0.x) + 6 * t * (p1.x - 2 * c1.x + c0.x),
    y: 6 * u * (c1.y - 2 * c0.y + p0.y) + 6 * t * (p1.y - 2 * c1.y + c0.y),
  };
}

function quinticHermiteLocal(
  p0: ControlPoint, d0: ControlPoint, dd0: ControlPoint,
  p1: ControlPoint, d1: ControlPoint, dd1: ControlPoint,
): { x: number[]; y: number[] } {
  const coeff = (s: number, sd: number, sdd: number, e: number, ed: number, edd: number) => {
    const d = e - s;
    return [
      s,
      sd,
      sdd / 2,
      10 * d - 6 * sd - 4 * ed - 1.5 * sdd + 0.5 * edd,
      -15 * d + 8 * sd + 7 * ed + 1.5 * sdd - edd,
      6 * d - 3 * sd - 3 * ed - 0.5 * sdd + 0.5 * edd,
    ];
  };
  return { x: coeff(p0.x, d0.x, dd0.x, p1.x, d1.x, dd1.x), y: coeff(p0.y, d0.y, dd0.y, p1.y, d1.y, dd1.y) };
}

function evalQuinticLocal(c: { x: number[]; y: number[] }, t: number) {
  const ev = (a: number[]) => {
    const t2 = t * t, t3 = t2 * t, t4 = t3 * t, t5 = t4 * t;
    return {
      v: a[0] + a[1] * t + a[2] * t2 + a[3] * t3 + a[4] * t4 + a[5] * t5,
      d: a[1] + 2 * a[2] * t + 3 * a[3] * t2 + 4 * a[4] * t3 + 5 * a[5] * t4,
      dd: 2 * a[2] + 6 * a[3] * t + 12 * a[4] * t2 + 20 * a[5] * t3,
    };
  };
  const x = ev(c.x), y = ev(c.y);
  return { pos: { x: x.v, y: y.v }, derivative: { x: x.d, y: y.d }, secondDerivative: { x: x.dd, y: y.dd } };
}

function applyDeltaNormalAccel(d: ControlPoint, dd: ControlPoint, deltaAn: number): ControlPoint {
  const s = Math.hypot(d.x, d.y);
  if (s <= BOUNDED_G2_ZERO_EPS) return dd;
  return { x: dd.x - (d.y / s) * deltaAn, y: dd.y + (d.x / s) * deltaAn };
}

function legacySignedCurvature(d: ControlPoint, dd: ControlPoint): number {
  const speed2 = d.x * d.x + d.y * d.y;
  return speed2 > 1e-9 ? (d.x * dd.y - d.y * dd.x) / Math.pow(speed2, 1.5) : 0;
}

function legacyAccelAtCurvature(d: ControlPoint, dd: ControlPoint, curvature: number): ControlPoint {
  const speed = Math.hypot(d.x, d.y);
  if (speed < 1e-6) return dd;
  const tx = d.x / speed, ty = d.y / speed;
  const tanA = dd.x * tx + dd.y * ty;
  const normA = curvature * speed * speed;
  return { x: tx * tanA - ty * normA, y: ty * tanA + tx * normA };
}

function jointDerivatives(waypoints: readonly Waypoint[], i: number) {
  const segTypeAt = (k: number) => waypoints[k]?.segType || "bezier";
  const wp = waypoints[i];
  if (!wp || i <= 0 || i >= waypoints.length - 1) return null;
  if (!wp.linked || wp.stop || wp.corner || segTypeAt(i - 1) !== "bezier" || segTypeAt(i) !== "bezier") return null;
  const prev = waypoints[i - 1];
  const next = waypoints[i + 1];
  const pPrev = { x: prev.x, y: prev.y };
  const pCur = { x: wp.x, y: wp.y };
  const pNext = { x: next.x, y: next.y };
  return {
    pPrev,
    pCur,
    pNext,
    dIn: bezD(pPrev, prev.nextC, wp.prevC, pCur, 1),
    ddIn: bezDDLocal(pPrev, prev.nextC, wp.prevC, pCur, 1),
    dOut: bezD(pCur, wp.nextC, next.prevC, pNext, 0),
    ddOut: bezDDLocal(pCur, wp.nextC, next.prevC, pNext, 0),
  };
}

function computeBoundedG2JointLifts(waypoints: readonly Waypoint[]): {
  startDeltaAn: Float64Array;
  endDeltaAn: Float64Array;
  hasJointLift: Uint8Array;
} {
  const segs = waypoints.length - 1;
  const startDeltaAn = new Float64Array(segs);
  const endDeltaAn = new Float64Array(segs);
  const hasJointLift = new Uint8Array(segs);

  for (let i = 1; i < segs; i += 1) {
    const jd = jointDerivatives(waypoints, i);
    if (!jd) continue;
    const sIn = Math.hypot(jd.dIn.x, jd.dIn.y);
    const sOut = Math.hypot(jd.dOut.x, jd.dOut.y);
    if (sIn <= BOUNDED_G2_ZERO_EPS || sOut <= BOUNDED_G2_ZERO_EPS) continue;
    const lIn = Math.hypot(jd.pCur.x - jd.pPrev.x, jd.pCur.y - jd.pPrev.y);
    const lOut = Math.hypot(jd.pNext.x - jd.pCur.x, jd.pNext.y - jd.pCur.y);
    const rampSpeed = BOUNDED_G2_RAMP_FRAC * Math.max(1e-6, Math.min(lIn, lOut));
    const wRamp = smoothstep01(sIn / rampSpeed) * smoothstep01(sOut / rampSpeed);
    if (wRamp <= 0) continue;

    const sIn2 = sIn * sIn;
    const sOut2 = sOut * sOut;
    const kIn = (jd.dIn.x * jd.ddIn.y - jd.dIn.y * jd.ddIn.x) / (sIn2 * sIn);
    const kOut = (jd.dOut.x * jd.ddOut.y - jd.dOut.y * jd.ddOut.x) / (sOut2 * sOut);
    const kJoint = (sIn2 * kIn + sOut2 * kOut) / (sIn2 + sOut2);

    const maxDaIn = (BOUNDED_G2_MAX_ENDPOINT_LIFT_FRAC * lIn) / QUINTIC_ENDPOINT_PEAK;
    const maxDaOut = (BOUNDED_G2_MAX_ENDPOINT_LIFT_FRAC * lOut) / QUINTIC_ENDPOINT_PEAK;
    endDeltaAn[i - 1] = wRamp * clampNum((kJoint - kIn) * sIn2, -maxDaIn, maxDaIn);
    startDeltaAn[i] = wRamp * clampNum((kJoint - kOut) * sOut2, -maxDaOut, maxDaOut);
    hasJointLift[i - 1] = 1;
    hasJointLift[i] = 1;
  }
  return { startDeltaAn, endDeltaAn, hasJointLift };
}

function computeLegacySmoothCurvatures(waypoints: readonly Waypoint[]): Map<number, number> {
  const curv = new Map<number, number>();
  for (let i = 1; i < waypoints.length - 1; i += 1) {
    const jd = jointDerivatives(waypoints, i);
    if (!jd) continue;
    if (Math.hypot(jd.dIn.x, jd.dIn.y) < 1e-6 || Math.hypot(jd.dOut.x, jd.dOut.y) < 1e-6) continue;
    curv.set(i, 0.5 * (legacySignedCurvature(jd.dIn, jd.ddIn) + legacySignedCurvature(jd.dOut, jd.ddOut)));
  }
  return curv;
}

function buildSegmentQuintic(
  waypoints: readonly Waypoint[],
  s: number,
  boundedLifts: ReturnType<typeof computeBoundedG2JointLifts> | null,
  legacyCurv: ReadonlyMap<number, number> | null,
): { x: number[]; y: number[] } | null {
  const w0 = waypoints[s];
  const w1 = waypoints[s + 1];
  if ((w0.segType || "bezier") !== "bezier") return null;
  const p0 = { x: w0.x, y: w0.y };
  const p1 = { x: w1.x, y: w1.y };
  if (boundedLifts) {
    if (!boundedLifts.hasJointLift[s]) return null;
    const d0 = bezD(p0, w0.nextC, w1.prevC, p1, 0);
    const d1 = bezD(p0, w0.nextC, w1.prevC, p1, 1);
    const dd0Raw = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 0);
    const dd1Raw = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 1);
    const dd0 = boundedLifts.startDeltaAn[s] !== 0 ? applyDeltaNormalAccel(d0, dd0Raw, boundedLifts.startDeltaAn[s]) : dd0Raw;
    const dd1 = boundedLifts.endDeltaAn[s] !== 0 ? applyDeltaNormalAccel(d1, dd1Raw, boundedLifts.endDeltaAn[s]) : dd1Raw;
    return quinticHermiteLocal(p0, d0, dd0, p1, d1, dd1);
  }
  if (!legacyCurv || (!legacyCurv.has(s) && !legacyCurv.has(s + 1))) return null;
  const d0 = bezD(p0, w0.nextC, w1.prevC, p1, 0);
  const d1 = bezD(p0, w0.nextC, w1.prevC, p1, 1);
  let dd0 = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 0);
  let dd1 = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 1);
  const kStart = legacyCurv.get(s);
  if (kStart !== undefined) dd0 = legacyAccelAtCurvature(d0, dd0, kStart);
  const kEnd = legacyCurv.get(s + 1);
  if (kEnd !== undefined) dd1 = legacyAccelAtCurvature(d1, dd1, kEnd);
  return quinticHermiteLocal(p0, d0, dd0, p1, d1, dd1);
}

/**
 * Determine whether segment `segIdx` is mathematically an exact straight line segment
 * (either `segType === "line"` or a collinear cubic Bézier with zero quintic joint lift).
 */
export function isSegmentExactStraight(
  waypoints: readonly Waypoint[],
  segIdx: number,
  curveSmoothing: GenerateCurveSmoothing = "legacy",
): boolean {
  const segCount = waypoints.length - 1;
  if (segIdx < 0 || segIdx >= segCount) return false;
  const w0 = waypoints[segIdx];
  const w1 = waypoints[segIdx + 1];
  const st = w0.segType ?? "bezier";
  if (st === "line") return true;
  if (st !== "bezier") return false;

  const dx = w1.x - w0.x;
  const dy = w1.y - w0.y;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-9) return false;
  const ux = dx / len;
  const uy = dy / len;
  for (const c of [w0.nextC, w1.prevC]) {
    const rx = c.x - w0.x;
    const ry = c.y - w0.y;
    const along = rx * ux + ry * uy;
    if (Math.abs(rx * uy - ry * ux) > 1e-7 || along < -1e-7 || along > len + 1e-7) return false;
  }

  if (curveSmoothing === "bounded-g2") {
    const lifts = computeBoundedG2JointLifts(waypoints);
    return Math.abs(lifts.startDeltaAn[segIdx]) <= 1e-7 && Math.abs(lifts.endDeltaAn[segIdx]) <= 1e-7;
  }
  const legacyCurv = computeLegacySmoothCurvatures(waypoints);
  return Math.abs(legacyCurv.get(segIdx) ?? 0) <= 1e-7 && Math.abs(legacyCurv.get(segIdx + 1) ?? 0) <= 1e-7;
}

/** Bounded-G2 geometry sampler for new-version paths (never modifies legacy `sample()`). */
export function sampleBoundedG2(
  waypoints: readonly Waypoint[],
  perSeg = 60,
  trackWaypointIndices = false,
): SampledPath {
  const segs = waypoints.length - 1;
  if (segs < 1) {
    return trackWaypointIndices ? { pts: [], length: 0, segs: 0, wpIdx: [] } : { pts: [], length: 0, segs: 0 };
  }
  if (waypoints.slice(0, segs).some((w) => w.segType === "arc" || w.segType === "clothoid")) {
    return sampleGeometry(waypoints, perSeg, trackWaypointIndices);
  }

  const lifts = computeBoundedG2JointLifts(waypoints);
  const pts: GeometryPoint[] = [];
  const wpIdx: number[] = [0];
  let accumS = 0;

  for (let i = 0; i < segs; i += 1) {
    const w0 = waypoints[i];
    const w1 = waypoints[i + 1];
    const p0 = { x: w0.x, y: w0.y };
    const p1 = { x: w1.x, y: w1.y };
    const type = w0.segType || "bezier";
    const smoothQuintic = buildSegmentQuintic(waypoints, i, lifts, null);

    for (let k = 0; k <= perSeg; k += 1) {
      if (i > 0 && k === 0) continue;
      const t = k / perSeg;
      let pos: ControlPoint;
      let head: number;
      let curv: number;
      if (type === "line") {
        pos = { x: lerp(p0.x, p1.x, t), y: lerp(p0.y, p1.y, t) };
        head = Math.atan2(p1.y - p0.y, p1.x - p0.x);
        curv = 0;
      } else {
        const q = smoothQuintic ? evalQuinticLocal(smoothQuintic, t) : null;
        pos = q ? q.pos : bez(p0, w0.nextC, w1.prevC, p1, t);
        const d = q ? q.derivative : bezD(p0, w0.nextC, w1.prevC, p1, t);
        const dd = q ? q.secondDerivative : bezDDLocal(p0, w0.nextC, w1.prevC, p1, t);
        const speed = Math.hypot(d.x, d.y);
        head = Math.atan2(d.y, d.x);
        curv = speed > 1e-6 ? Math.abs(d.x * dd.y - d.y * dd.x) / (speed * speed * speed) : 0;
      }
      if (pts.length > 0) {
        const prevPt = pts[pts.length - 1];
        accumS += Math.hypot(pos.x - prevPt.x, pos.y - prevPt.y);
      }
      pts.push({ x: pos.x, y: pos.y, seg: i, t, heading: head, curv, s: accumS });
    }
    wpIdx.push(pts.length - 1);
  }

  return trackWaypointIndices ? { pts, length: accumS, segs, wpIdx } : { pts, length: accumS, segs };
}

/** Purely 1-hop local automatic handles for bounded-G2 paths. Authored handles are never modified. */
export function computeBoundedAutoHandles(waypoints: readonly BoundedAutoWaypoint[]): BoundedAutoWaypoint[] {
  const n = waypoints.length;
  const out = waypoints.map((w) => ({
    ...w,
    prevC: { ...w.prevC },
    nextC: { ...w.nextC },
    ...(w.autoHandles ? { autoHandles: { ...w.autoHandles } } : {}),
  }));
  if (n < 2) return out;

  const legVec = (i: number) => {
    const dx = out[i + 1].x - out[i].x;
    const dy = out[i + 1].y - out[i].y;
    const len = Math.hypot(dx, dy);
    return { len, ux: len > 1e-9 ? dx / len : 0, uy: len > 1e-9 ? dy / len : 0 };
  };

  for (let i = 0; i < n; i += 1) {
    const w = out[i];
    const ah = w.autoHandles;
    if (!ah || (!ah.prev && !ah.next) || w.optimizerAdded) continue;

    const isEnd = i === 0 || i === n - 1 || Boolean(w.stop);
    const inLeg = i > 0 ? legVec(i - 1) : null;
    const outLeg = i < n - 1 ? legVec(i) : null;

    if (isEnd) {
      for (const side of ["prev", "next"] as const) {
        const mode = ah[side];
        if (!mode) continue;
        const primary = side === "prev" ? inLeg : outLeg;
        const fallback = side === "prev" ? outLeg : inLeg;
        const ref = primary && primary.len > 1e-9 ? primary : fallback && fallback.len > 1e-9 ? fallback : null;
        const legForLen = primary ?? fallback;
        const rawLen = legForLen && legForLen.len > 1e-9 ? Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * legForLen.len) : 0;
        const curC = side === "prev" ? w.prevC : w.nextC;
        let dx = side === "prev" ? w.x - curC.x : curC.x - w.x;
        let dy = side === "prev" ? w.y - curC.y : curC.y - w.y;
        const dLen = Math.hypot(dx, dy);
        if (mode === "full" || dLen <= 1e-9) {
          dx = ref ? ref.ux : 1;
          dy = ref ? ref.uy : 0;
        } else {
          dx /= dLen;
          dy /= dLen;
        }
        const effLen = mode === "length" && rawLen === 0 ? BOUNDED_MIN_HANDLE_M : rawLen;
        const sign = side === "prev" ? -1 : 1;
        if (side === "prev") w.prevC = { x: w.x + sign * dx * effLen, y: w.y + sign * dy * effLen };
        else w.nextC = { x: w.x + sign * dx * effLen, y: w.y + sign * dy * effLen };
      }
      continue;
    }

    w.linked = true;
    w.corner = false;
    const uInLeg = inLeg && inLeg.len > 1e-9 ? inLeg : null;
    const uOutLeg = outLeg && outLeg.len > 1e-9 ? outLeg : null;

    let tx = 1;
    let ty = 0;
    let dotInOut = 1;
    const setDir = (dx: number, dy: number) => {
      const dl = Math.hypot(dx, dy);
      if (dl > 1e-9) { tx = dx / dl; ty = dy / dl; }
    };
    if (!ah.prev) {
      setDir(w.x - w.prevC.x, w.y - w.prevC.y);
    } else if (!ah.next) {
      setDir(w.nextC.x - w.x, w.nextC.y - w.y);
    } else if (ah.prev === "length" || ah.next === "length") {
      if (ah.prev === "length" && ah.next === "length") setDir(w.nextC.x - w.prevC.x, w.nextC.y - w.prevC.y);
      else if (ah.prev === "length") setDir(w.x - w.prevC.x, w.y - w.prevC.y);
      else setDir(w.nextC.x - w.x, w.nextC.y - w.y);
    } else if (uInLeg && uOutLeg) {
      dotInOut = uInLeg.ux * uOutLeg.ux + uInLeg.uy * uOutLeg.uy;
      const bx = uInLeg.ux + uOutLeg.ux;
      const by = uInLeg.uy + uOutLeg.uy;
      const bl = Math.hypot(bx, by);
      if (bl > 1e-6) { tx = bx / bl; ty = by / bl; }
      else {
        const sign = ah.flipFold ? -1 : 1;
        tx = -uInLeg.uy * sign;
        ty = uInLeg.ux * sign;
      }
    } else if (uInLeg || uOutLeg) {
      const u = (uInLeg ?? uOutLeg)!;
      tx = u.ux;
      ty = u.uy;
    }

    const foldScale = ah.prev === "full" && ah.next === "full" && dotInOut < -0.95
      ? Math.max(0.02, 1 - 0.98 * ((-0.95 - dotInOut) / 0.05))
      : 1;

    if (ah.prev) {
      const hIn = Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * foldScale * (inLeg ? inLeg.len : 0));
      w.prevC = { x: w.x - tx * hIn, y: w.y - ty * hIn };
    }
    if (ah.next) {
      const hOut = Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * foldScale * (outLeg ? outLeg.len : 0));
      w.nextC = { x: w.x + tx * hOut, y: w.y + ty * hOut };
    }
  }
  return out;
}

function exactQuinticChordBoundM(q: { x: number[]; y: number[] }, samplesPerSegment: number): number {
  const h = 1 / samplesPerSegment, h2 = h * h, h3 = h2 * h;
  const bx0 = 2 * q.x[2], bx1 = 6 * q.x[3], bx2 = 12 * q.x[4], bx3 = 20 * q.x[5];
  const by0 = 2 * q.y[2], by1 = 6 * q.y[3], by2 = 12 * q.y[4], by3 = 20 * q.y[5];
  let maxDD = 0;
  for (let j = 0; j < samplesPerSegment; j += 1) {
    const t = j * h, t2 = t * t, t3 = t2 * t;
    const dx0 = bx0 + bx1 * t + bx2 * t2 + bx3 * t3;
    const dx1 = h * (bx1 + 2 * bx2 * t + 3 * bx3 * t2);
    const dx2 = h2 * (bx2 + 3 * bx3 * t);
    const dx3 = h3 * bx3;
    const dy0 = by0 + by1 * t + by2 * t2 + by3 * t3;
    const dy1 = h * (by1 + 2 * by2 * t + 3 * by3 * t2);
    const dy2 = h2 * (by2 + 3 * by3 * t);
    const dy3 = h3 * by3;
    const subMax = Math.max(
      Math.hypot(dx0, dy0),
      Math.hypot(dx0 + dx1 / 3, dy0 + dy1 / 3),
      Math.hypot(dx0 + (2 * dx1 + dx2) / 3, dy0 + (2 * dy1 + dy2) / 3),
      Math.hypot(dx0 + dx1 + dx2 + dx3, dy0 + dy1 + dy2 + dy3),
    );
    if (subMax > maxDD) maxDD = subMax;
  }
  return 0.125 * h2 * maxDD + 1e-12;
}

function buildPolylineChunkBounds(pts: readonly DrawnPolylinePoint[]): Float64Array | undefined {
  const nSegs = pts.length - 1;
  if (nSegs < POLY_CHUNK_SIZE * 2) return undefined;
  const nChunks = Math.ceil(nSegs / POLY_CHUNK_SIZE);
  const bounds = new Float64Array(4 * nChunks);
  for (let c = 0; c < nChunks; c += 1) {
    const s0 = c * POLY_CHUNK_SIZE;
    const s1 = Math.min(nSegs, s0 + POLY_CHUNK_SIZE);
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (let i = s0; i <= s1; i += 1) {
      const p = pts[i];
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    bounds[4 * c] = minX;
    bounds[4 * c + 1] = maxX;
    bounds[4 * c + 2] = minY;
    bounds[4 * c + 3] = maxY;
  }
  return bounds;
}

export function buildDrawnPolylines(
  pathDoc: PathDoc,
  samplesPerSegment = 128,
  curveSmoothing: GenerateCurveSmoothing = "legacy",
): DrawnSegmentPolyline[] {
  const wps = pathDoc.waypoints;
  const segCount = wps.length - 1;
  const coarse = (curveSmoothing === "bounded-g2" ? sampleBoundedG2 : sampleGeometry)(wps, samplesPerSegment, true);
  const coarseWpIdx = coarse.wpIdx ?? [];
  const boundedLifts = curveSmoothing === "bounded-g2" ? computeBoundedG2JointLifts(wps) : null;
  const legacyCurv = curveSmoothing === "bounded-g2" ? null : computeLegacySmoothCurvatures(wps);

  const segments: DrawnSegmentPolyline[] = [];
  for (let s = 0; s < segCount; s += 1) {
    const i0 = coarseWpIdx[s] ?? 0;
    const i1 = coarseWpIdx[s + 1] ?? (coarse.pts.length - 1);
    const pts: DrawnPolylinePoint[] = [];
    for (let i = i0; i <= i1; i += 1) {
      const p = coarse.pts[i];
      const prev = coarse.pts[Math.max(i0, i - 1)];
      const next = coarse.pts[Math.min(i1, i + 1)];
      const dx = next.x - prev.x;
      const dy = next.y - prev.y;
      const len = Math.hypot(dx, dy);
      const tx = len > 1e-12 ? dx / len : 1;
      const ty = len > 1e-12 ? dy / len : 0;
      pts.push({ x: p.x, y: p.y, s: p.s, tx, ty, nx: -ty, ny: tx });
    }

    const w0 = wps[s];
    const w1 = wps[s + 1];
    const type = w0.segType || "bezier";
    let epsCurveM = 0;
    if (type !== "line" && !isSegmentExactStraight(wps, s, curveSmoothing)) {
      if (type === "bezier") {
        const q = buildSegmentQuintic(wps, s, boundedLifts, legacyCurv);
        if (q) {
          epsCurveM = exactQuinticChordBoundM(q, samplesPerSegment);
        } else {
          const p0 = { x: w0.x, y: w0.y }, p1 = { x: w1.x, y: w1.y };
          const dd0 = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 0);
          const dd1 = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 1);
          const h = 1 / samplesPerSegment;
          epsCurveM = 0.125 * h * h * Math.max(Math.hypot(dd0.x, dd0.y), Math.hypot(dd1.x, dd1.y)) + 1e-12;
        }
      } else {
        let maxChord = 0;
        for (let i = 0; i + 1 < pts.length; i += 1) {
          maxChord = Math.max(maxChord, Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y));
        }
        epsCurveM = 0.5 * maxChord;
      }
    }
    segments.push({ points: pts, epsCurveM, chunkBounds: buildPolylineChunkBounds(pts) });
  }
  return segments;
}

/**
 * Compute continuous scale-invariant soft-guide scales `L_s` per segment:
 *   `L_eff,s = 0.5 * (L_chord,s + L_arc,s)`,
 *   `L_path  = sum_s L_arc,s`,
 *   `L_s     = max(0.35, 0.70 * L_eff,s + 0.30 * L_path / sqrt(S))` (or `max(0.35, L_eff,s)` in `"leg"` mode).
 */
export function computeSoftGuideScales(
  polylines: readonly DrawnSegmentPolyline[],
  waypoints: readonly Waypoint[],
  scaleMode: "blend" | "leg" = "blend",
): Float64Array {
  const segCount = polylines.length;
  const effLens = new Float64Array(segCount);
  let pathArcLen = 0;
  for (let s = 0; s < segCount; s += 1) {
    const poly = polylines[s].points;
    const arcLen = poly.length >= 2 ? poly[poly.length - 1].s - poly[0].s : 0;
    const chordLen = Math.hypot(waypoints[s + 1].x - waypoints[s].x, waypoints[s + 1].y - waypoints[s].y);
    effLens[s] = 0.5 * (chordLen + arcLen);
    pathArcLen += arcLen;
  }
  const pathScale = pathArcLen / Math.sqrt(Math.max(1, segCount));
  const out = new Float64Array(segCount);
  for (let s = 0; s < segCount; s += 1) {
    out[s] = Math.max(0.35, scaleMode === "leg" ? effLens[s] : 0.70 * effLens[s] + 0.30 * pathScale);
  }
  return out;
}

/** Zero-allocation exact closest point on `poly[loIdx..hiIdx]`, with optional exact AABB chunk pruning. */
export function closestOnPolylineInto(
  poly: readonly DrawnPolylinePoint[],
  px: number,
  py: number,
  loIdx: number,
  hiIdx: number,
  out: PolylineProjection,
  chunkBounds?: Float64Array,
  hintIdx = -1,
): PolylineProjection {
  const last = poly.length - 1;
  const lo = loIdx < 0 ? 0 : (loIdx > last ? last : loIdx);
  const hi = hiIdx < lo ? lo : (hiIdx > last ? last : hiIdx);
  if (hi === lo) {
    const q = poly[lo];
    const ex = px - q.x, ey = py - q.y;
    out.x = q.x; out.y = q.y; out.d2 = ex * ex + ey * ey; out.idx = lo;
    out.tx = q.tx; out.ty = q.ty; out.nx = q.nx; out.ny = q.ny; out.isVertex = true;
    return out;
  }

  let bestD2 = Number.POSITIVE_INFINITY;
  let bestX = poly[lo].x;
  let bestY = poly[lo].y;
  let bestIdx = lo;
  let bestTx = poly[lo].tx;
  let bestTy = poly[lo].ty;
  let bestIsVertex = true;

  const testRange = (sStart: number, sEnd: number) => {
    for (let i = sStart; i < sEnd; i += 1) {
      const a = poly[i];
      const b = poly[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const l2 = dx * dx + dy * dy;
      const tRaw = l2 > 1e-14 ? ((px - a.x) * dx + (py - a.y) * dy) / l2 : 0;
      const t = tRaw <= 0 ? 0 : tRaw >= 1 ? 1 : tRaw;
      const qx = a.x + dx * t;
      const qy = a.y + dy * t;
      const ex = px - qx;
      const ey = py - qy;
      const d2 = ex * ex + ey * ey;
      if (d2 < bestD2 || (d2 === bestD2 && i < bestIdx)) {
        bestD2 = d2;
        bestX = qx;
        bestY = qy;
        bestIdx = i;
        bestIsVertex = t <= 1e-12 || t >= 1 - 1e-12 || l2 <= 1e-14;
        if (l2 > 1e-14) {
          const invL = 1 / Math.sqrt(l2);
          bestTx = dx * invL;
          bestTy = dy * invL;
        } else {
          bestTx = a.tx;
          bestTy = a.ty;
        }
      }
    }
  };

  if (chunkBounds && lo === 0 && hi === last) {
    if (hintIdx >= 0 && hintIdx < last) {
      testRange(Math.max(0, hintIdx - 2), Math.min(last, hintIdx + 3));
    }
    const nChunks = chunkBounds.length >>> 2;
    for (let c = 0; c < nChunks; c += 1) {
      const o = c << 2;
      const dx = px < chunkBounds[o] ? chunkBounds[o] - px : (px > chunkBounds[o + 1] ? px - chunkBounds[o + 1] : 0);
      const dy = py < chunkBounds[o + 2] ? chunkBounds[o + 2] - py : (py > chunkBounds[o + 3] ? py - chunkBounds[o + 3] : 0);
      if (dx * dx + dy * dy > bestD2) continue;
      const s0 = c * POLY_CHUNK_SIZE;
      const s1 = s0 + POLY_CHUNK_SIZE < last ? s0 + POLY_CHUNK_SIZE : last;
      testRange(s0, s1);
    }
  } else {
    testRange(lo, hi);
  }

  out.x = bestX; out.y = bestY; out.d2 = bestD2; out.idx = bestIdx;
  out.tx = bestTx; out.ty = bestTy; out.nx = -bestTy; out.ny = bestTx; out.isVertex = bestIsVertex;
  return out;
}

const PROJ_SCRATCH: PolylineProjection = { x: 0, y: 0, d2: 0, idx: 0, tx: 1, ty: 0, nx: 0, ny: 1, isVertex: true };

/** Closest point on a polyline within index window `[loIdx, hiIdx]`. */
export function closestOnPolyline(
  poly: readonly DrawnPolylinePoint[],
  px: number,
  py: number,
  loIdx = 0,
  hiIdx = poly.length - 1,
  chunkBounds?: Float64Array,
  hintIdx = -1,
): PolylineProjection {
  return closestOnPolylineInto(
    poly, px, py, loIdx, hiIdx,
    { x: 0, y: 0, d2: 0, idx: 0, tx: 1, ty: 0, nx: 0, ny: 1, isVertex: true },
    chunkBounds,
    hintIdx,
  );
}

/**
 * Unified pseudo-Huber scalar evaluation valid for BOTH finite `huberDelta` and `Infinity`:
 *   `psi = sqrt(1 + r^2 / delta^2)` (`1` when `delta = Infinity`),
 *   `phi = w * r^2 / (psi + 1)` (`= w * delta^2 * (psi - 1)`, `= 0.5 * w * r^2` at `Infinity`).
 */
export function evalSoftGuideScalar(d2: number, invL2: number, weight: number, invDelta2: number) {
  const r2 = d2 * invL2;
  const psi = invDelta2 > 0 ? Math.sqrt(1 + r2 * invDelta2) : 1;
  return { phi: (weight * r2) / (psi + 1), psi };
}

/**
 * Pure analytical evaluation of the time-weighted scale-invariant pseudo-Huber soft drawing preference
 * at a single point `(px, py)` against polyline `poly`, exported for exact FD gradient verification.
 */
export function evaluateSoftGuidePoint(
  px: number,
  py: number,
  poly: readonly DrawnPolylinePoint[],
  scaleM: number,
  weight: number,
  huberDelta: number,
  dtS: number,
): { obj: number; gx: number; gy: number; hxx: number; hxy: number; hyy: number; isVertex: boolean; d: number } {
  const cl = closestOnPolyline(poly, px, py, 0, poly.length - 1);
  const ex = px - cl.x;
  const ey = py - cl.y;
  const d2 = ex * ex + ey * ey;
  const d = Math.sqrt(d2);
  const invL2 = 1 / (scaleM * scaleM);
  const invDelta2 = Number.isFinite(huberDelta) && huberDelta > 0 ? 1 / (huberDelta * huberDelta) : 0;
  const { phi, psi } = evalSoftGuideScalar(d2, invL2, weight, invDelta2);
  const coefG = (dtS * weight * invL2) / psi;
  const coefRad = coefG / (psi * psi);
  const gx = coefG * ex;
  const gy = coefG * ey;

  if (cl.isVertex) {
    if (d > 1e-12 && invDelta2 > 0) {
      const ux = ex / d, uy = ey / d;
      const tx = -uy, ty = ux;
      return {
        obj: dtS * phi, gx, gy,
        hxx: coefRad * ux * ux + coefG * tx * tx,
        hxy: coefRad * ux * uy + coefG * tx * ty,
        hyy: coefRad * uy * uy + coefG * ty * ty,
        isVertex: true, d,
      };
    }
    return { obj: dtS * phi, gx, gy, hxx: coefG, hxy: 0, hyy: coefG, isVertex: true, d };
  }
  return {
    obj: dtS * phi, gx, gy,
    hxx: coefRad * cl.nx * cl.nx,
    hxy: coefRad * cl.nx * cl.ny,
    hyy: coefRad * cl.ny * cl.ny,
    isVertex: false, d,
  };
}

function segmentCircleInterval(
  ax: number, ay: number, bx: number, by: number, px: number, py: number, eps2: number,
): [number, number] | null {
  const dx = bx - ax, dy = by - ay;
  const fx = ax - px, fy = ay - py;
  const a = dx * dx + dy * dy;
  const c = fx * fx + fy * fy - eps2;
  if (a <= 1e-18) return c <= 0 ? [0, 1] : null;
  const b = 2 * (fx * dx + fy * dy);
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sd = Math.sqrt(disc);
  const inv2a = 0.5 / a;
  const lo = Math.max(0, (-b - sd) * inv2a);
  const hi = Math.min(1, (-b + sd) * inv2a);
  return lo <= hi ? [lo, hi] : null;
}

/** Exact Alt & Godau (1995) Free-Space Diagram decision procedure for continuous Fréchet distance. */
export function frechetPolylinesWithin(
  P: readonly { x: number; y: number }[],
  Q: readonly { x: number; y: number }[],
  eps: number,
): boolean {
  if (!(eps >= 0) || !Number.isFinite(eps) || P.length === 0 || Q.length === 0) return false;
  const safeEps = Math.max(0, eps - 1e-11);
  const eps2 = safeEps * safeEps;
  const m = P.length - 1;
  const n = Q.length - 1;
  const d2 = (a: { x: number; y: number }, b: { x: number; y: number }) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
  if (d2(P[0], Q[0]) > eps2 || d2(P[m], Q[n]) > eps2) return false;
  if (m === 0 && n === 0) return true;
  if (m === 0) { for (let j = 0; j <= n; j += 1) if (d2(P[0], Q[j]) > eps2) return false; return true; }
  if (n === 0) { for (let i = 0; i <= m; i += 1) if (d2(P[i], Q[0]) > eps2) return false; return true; }

  const topLo = new Float64Array(m).fill(2);
  const topHi = new Float64Array(m).fill(-1);
  let botReachable = true;
  for (let i = 0; i < m && botReachable; i += 1) {
    const iv = segmentCircleInterval(P[i].x, P[i].y, P[i + 1].x, P[i + 1].y, Q[0].x, Q[0].y, eps2);
    if (iv && iv[0] <= 0) { topLo[i] = 0; topHi[i] = iv[1]; botReachable = iv[1] >= 1; }
    else botReachable = false;
  }

  let leftColReachable = true;
  let lastRightHi = -1;
  for (let j = 0; j < n; j += 1) {
    const q0 = Q[j], q1 = Q[j + 1];
    let rightLo = 2, rightHi = -1;
    if (leftColReachable) {
      const iv0 = segmentCircleInterval(q0.x, q0.y, q1.x, q1.y, P[0].x, P[0].y, eps2);
      if (iv0 && iv0[0] <= 0) { rightLo = 0; rightHi = iv0[1]; leftColReachable = iv0[1] >= 1; }
      else leftColReachable = false;
    }
    for (let i = 0; i < m; i += 1) {
      const bLo = topLo[i], bHi = topHi[i];
      const hasBottom = bLo <= bHi;
      const hasLeft = rightLo <= rightHi;
      if (!hasBottom && !hasLeft) { topLo[i] = 2; topHi[i] = -1; rightLo = 2; rightHi = -1; continue; }

      const fTop = segmentCircleInterval(P[i].x, P[i].y, P[i + 1].x, P[i + 1].y, q1.x, q1.y, eps2);
      const fRight = segmentCircleInterval(q0.x, q0.y, q1.x, q1.y, P[i + 1].x, P[i + 1].y, eps2);
      if (fTop) {
        const nLo = hasLeft ? fTop[0] : Math.max(fTop[0], bLo);
        if (nLo <= fTop[1]) { topLo[i] = nLo; topHi[i] = fTop[1]; }
        else { topLo[i] = 2; topHi[i] = -1; }
      } else { topLo[i] = 2; topHi[i] = -1; }

      if (fRight) {
        const nLo = hasBottom ? fRight[0] : Math.max(fRight[0], rightLo);
        if (nLo <= fRight[1]) { rightLo = nLo; rightHi = fRight[1]; }
        else { rightLo = 2; rightHi = -1; }
      } else { rightLo = 2; rightHi = -1; }
    }
    lastRightHi = rightHi;
  }
  return topHi[m - 1] >= 1 || lastRightHi >= 1;
}

export function certifyContinuousFrechetUpperBound(
  P: readonly { x: number; y: number }[],
  Q: readonly { x: number; y: number }[],
  epsAdd: number,
  loHint = 0,
  hiHint = 0.05,
  precM = 2e-4,
): number {
  let lo = Math.max(0, loHint);
  let hi = Math.max(lo + precM, hiHint, 1e-3);
  for (let k = 0; k < 24 && !frechetPolylinesWithin(P, Q, hi); k += 1) { lo = hi; hi *= 2; }
  if (!frechetPolylinesWithin(P, Q, hi)) return Number.POSITIVE_INFINITY;
  for (let it = 0; it < 18 && hi - lo > precM; it += 1) {
    const mid = 0.5 * (lo + hi);
    if (frechetPolylinesWithin(P, Q, mid)) hi = mid;
    else lo = mid;
  }
  return hi + epsAdd;
}

export interface AdaptiveIntervalBound {
  lowerM: number;
  upperM: number;
  inconclusive: boolean;
}

function pointToSegDist(px: number, py: number, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 1e-14 ? clampNum(((px - a.x) * dx + (py - a.y) * dy) / l2, 0, 1) : 0;
  return Math.hypot(px - (a.x + dx * t), py - (a.y + dy * t));
}

export function certifyQuadraticIntervalToPolyline(
  x0: number, y0: number, vx0: number, vy0: number, ax: number, ay: number, dt: number,
  poly: readonly DrawnPolylinePoint[],
  epsCurveM: number,
  limitM?: number,
  precM = 2e-4,
  maxSplits = 512,
  knownLowerM = 0,
  chunkBounds?: Float64Array,
): AdaptiveIntervalBound {
  const lastPoly = poly.length - 1;
  if (dt <= 1e-12) {
    const d = Math.sqrt(closestOnPolylineInto(poly, x0, y0, 0, lastPoly, PROJ_SCRATCH, chunkBounds).d2);
    return { lowerM: Math.max(0, d - epsCurveM), upperM: d + epsCurveM, inconclusive: false };
  }
  const aMag = Math.hypot(ax, ay);
  const dStart = Math.sqrt(closestOnPolylineInto(poly, x0, y0, 0, lastPoly, PROJ_SCRATCH, chunkBounds).d2);
  const dEnd = Math.sqrt(
    closestOnPolylineInto(poly, x0 + vx0 * dt + 0.5 * ax * dt * dt, y0 + vy0 * dt + 0.5 * ay * dt * dt, 0, lastPoly, PROJ_SCRATCH, chunkBounds).d2,
  );
  let bestLower = Math.max(knownLowerM, Math.max(dStart, dEnd) - epsCurveM);

  interface SubBox { ta: number; tb: number; ub: number; depth: number; pIdx: number }
  const makeBox = (ta: number, tb: number, depth: number, hintIdx: number): SubBox => {
    const tm = 0.5 * (ta + tb);
    const h = tb - ta;
    const px = x0 + vx0 * tm + 0.5 * ax * tm * tm;
    const py = y0 + vy0 * tm + 0.5 * ay * tm * tm;
    const dispBound = Math.hypot(vx0 + ax * tm, vy0 + ay * tm) * (0.5 * h) + aMag * (0.125 * h * h);

    const cl = closestOnPolylineInto(poly, px, py, 0, lastPoly, PROJ_SCRATCH, chunkBounds, hintIdx);
    const d = Math.sqrt(cl.d2);
    const pIdx = cl.idx;
    const lb = Math.max(0, d - epsCurveM);
    if (lb > bestLower) bestLower = lb;

    let ub = d + epsCurveM + dispBound;
    if (lastPoly >= 1) {
      const axP = x0 + vx0 * ta + 0.5 * ax * ta * ta;
      const ayP = y0 + vy0 * ta + 0.5 * ay * ta * ta;
      const bxP = x0 + vx0 * tb + 0.5 * ax * tb * tb;
      const byP = y0 + vy0 * tb + 0.5 * ay * tb * tb;
      const sag = 0.125 * aMag * h * h;
      const eStart = Math.max(0, pIdx - 1);
      const eEnd = Math.min(lastPoly - 1, pIdx);
      for (let ei = eStart; ei <= eEnd; ei += 1) {
        const ubEdge = Math.max(pointToSegDist(axP, ayP, poly[ei], poly[ei + 1]), pointToSegDist(bxP, byP, poly[ei], poly[ei + 1])) + sag + epsCurveM;
        if (ubEdge < ub) ub = ubEdge;
      }
    }
    return { ta, tb, ub, depth, pIdx };
  };

  const root = makeBox(0, dt, 0, -1);
  if (root.ub <= bestLower + precM) {
    return { lowerM: Math.max(0, Math.max(dStart, dEnd) - epsCurveM), upperM: root.ub, inconclusive: false };
  }

  const stack: SubBox[] = [root];
  let splits = 0;
  let maxResolvedUb = 0;
  let inconclusive = false;
  while (stack.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < stack.length; i += 1) if (stack[i].ub > stack[bestIdx].ub) bestIdx = i;
    const cur = stack[bestIdx];
    stack[bestIdx] = stack[stack.length - 1];
    stack.pop();

    if (cur.ub <= bestLower + precM) {
      if (cur.ub > maxResolvedUb) maxResolvedUb = cur.ub;
      continue;
    }
    if (splits >= maxSplits || cur.depth >= 16) {
      if (cur.ub > maxResolvedUb) maxResolvedUb = cur.ub;
      if (limitM !== undefined && Number.isFinite(limitM) && bestLower <= limitM && cur.ub > limitM) inconclusive = true;
      continue;
    }
    splits += 1;
    const tm = 0.5 * (cur.ta + cur.tb);
    stack.push(makeBox(cur.ta, tm, cur.depth + 1, cur.pIdx), makeBox(tm, cur.tb, cur.depth + 1, cur.pIdx));
  }
  const localLower = Math.max(0, bestLower);
  return { lowerM: localLower, upperM: Math.max(localLower, maxResolvedUb), inconclusive };
}

/**
 * Certify continuous distance between the trajectory (both the C1 piecewise-quadratic collocation curve
 * AND the exported piecewise-linear dense samples) and Bordeaux's authoritative drawn curve per stretch.
 */
export function evaluateContinuousCurveDeviation(
  collocationSamples: readonly GenerateSample[],
  segStartNode: readonly number[],
  segEndNode: readonly number[],
  segments: readonly DrawnSegmentPolyline[],
  segLimits?: readonly (number | null)[],
  exportedSamples?: readonly TrajectorySample[],
  exportedSegStartIdx?: readonly number[],
  exportedSegEndIdx?: readonly number[],
): GenerateCurveDeviation {
  let maxFwdM = 0;
  let maxRevM = 0;
  let maxFrechetM = 0;
  const perSegmentFwdM: number[] = [];
  const perSegmentFwdLowerM: number[] = [];
  const perSegmentRevM: number[] = [];
  const perSegmentFrechetM: number[] = [];
  const perSegmentEpsCurveM: number[] = [];
  const perSegmentInconclusive: boolean[] = [];

  for (let s = 0; s < segments.length; s += 1) {
    const { points: poly, epsCurveM, chunkBounds } = segments[s];
    const lastPoly = poly.length - 1;
    const k0 = segStartNode[s];
    const k1 = segEndNode[s];
    const lim = segLimits?.[s] ?? undefined;
    const limNum = lim !== null && lim !== undefined && Number.isFinite(lim) ? lim : undefined;
    const prec = limNum === 0 ? 1e-6 : 2e-4;

    let segFwdUpper = 0;
    let segFwdLower = 0;
    let segInconclusive = false;
    const denseGen: DrawnPolylinePoint[] = [];
    const denseGenEdgeSag: number[] = [];
    let maxGenSagM = 0;
    let maxJumpHalfM = 0;

    for (let k = k0; k <= k1; k += 1) {
      const p = collocationSamples[k];
      const d = Math.sqrt(closestOnPolylineInto(poly, p.x, p.y, 0, lastPoly, PROJ_SCRATCH, chunkBounds).d2);
      if (d - epsCurveM > segFwdLower) segFwdLower = d - epsCurveM;
      if (d + epsCurveM > segFwdUpper) segFwdUpper = d + epsCurveM;
    }

    for (let k = k0; k < k1; k += 1) {
      const a = collocationSamples[k];
      const b = collocationSamples[k + 1];
      const dt = b.t - a.t;
      if (dt <= 1e-12) continue;
      const ax = (b.vx - a.vx) / dt;
      const ay = (b.vy - a.vy) / dt;
      const aMag = Math.hypot(ax, ay);

      const bound = certifyQuadraticIntervalToPolyline(
        a.x, a.y, a.vx, a.vy, ax, ay, dt, poly, epsCurveM, limNum, prec, 2048, segFwdLower, chunkBounds,
      );
      if (bound.upperM > segFwdUpper) segFwdUpper = bound.upperM;
      if (bound.lowerM > segFwdLower) segFwdLower = bound.lowerM;
      if (bound.inconclusive) segInconclusive = true;

      const subN = 8;
      const subDt = dt / subN;
      const subSag = 0.125 * aMag * subDt * subDt;
      if (subSag > maxGenSagM) maxGenSagM = subSag;
      for (let m = 0; m < subN; m += 1) {
        const tau = m * subDt;
        denseGen.push({ x: a.x + a.vx * tau + 0.5 * ax * tau * tau, y: a.y + a.vy * tau + 0.5 * ay * tau * tau, s: 0, tx: 1, ty: 0, nx: 0, ny: 1 });
        denseGenEdgeSag.push(subSag);
      }
      const endX = a.x + a.vx * dt + 0.5 * ax * dt * dt;
      const endY = a.y + a.vy * dt + 0.5 * ay * dt * dt;
      const jumpM = Math.hypot(b.x - endX, b.y - endY);
      if (jumpM > 1e-12) {
        denseGen.push({ x: endX, y: endY, s: 0, tx: 1, ty: 0, nx: 0, ny: 1 });
        denseGenEdgeSag.push(0.5 * jumpM);
        if (0.5 * jumpM > maxJumpHalfM) maxJumpHalfM = 0.5 * jumpM;
      }
    }
    const endNode = collocationSamples[k1];
    denseGen.push({ x: endNode.x, y: endNode.y, s: 0, tx: 1, ty: 0, nx: 0, ny: 1 });

    let expSegSlice: readonly TrajectorySample[] | null = null;
    if (exportedSamples && exportedSegStartIdx && exportedSegEndIdx && exportedSegEndIdx.length > s) {
      const e0 = exportedSegStartIdx[s];
      const e1 = exportedSegEndIdx[s];
      expSegSlice = exportedSamples.slice(e0, e1 + 1);
      for (let i = e0; i < e1; i += 1) {
        const pA = exportedSamples[i], pB = exportedSamples[i + 1];
        const dx = pB.x - pA.x, dy = pB.y - pA.y;
        const chordLen = Math.hypot(dx, dy);
        if (chordLen <= 1e-12) continue;
        const dMid = Math.sqrt(closestOnPolylineInto(poly, 0.5 * (pA.x + pB.x), 0.5 * (pA.y + pB.y), 0, lastPoly, PROJ_SCRATCH, chunkBounds).d2);
        const quickUb = dMid + epsCurveM + 0.5 * chordLen;
        if (quickUb <= segFwdLower + prec) {
          if (quickUb > segFwdUpper) segFwdUpper = quickUb;
          continue;
        }
        const bLin = certifyQuadraticIntervalToPolyline(pA.x, pA.y, dx, dy, 0, 0, 1.0, poly, epsCurveM, limNum, prec, 128, segFwdLower, chunkBounds);
        if (bLin.upperM > segFwdUpper) segFwdUpper = bLin.upperM;
        if (bLin.lowerM > segFwdLower) segFwdLower = bLin.lowerM;
        if (bLin.inconclusive) segInconclusive = true;
      }
    }

    const denseBounds = buildPolylineChunkBounds(denseGen);
    let segRevUpper = 0;
    let revHint = 0;
    const denseLast = denseGen.length - 1;
    for (let i = 0; i < poly.length; i += 1) {
      const q = poly[i];
      const clV = closestOnPolylineInto(denseGen, q.x, q.y, 0, denseLast, PROJ_SCRATCH, denseBounds, revHint);
      revHint = clV.idx;
      const dV = Math.sqrt(clV.d2) + (denseGenEdgeSag[Math.min(clV.idx, Math.max(0, denseGenEdgeSag.length - 1))] ?? 0) + epsCurveM;
      if (dV > segRevUpper) segRevUpper = dV;
      if (i + 1 < poly.length) {
        const qn = poly[i + 1];
        const clM = closestOnPolylineInto(denseGen, 0.5 * (q.x + qn.x), 0.5 * (q.y + qn.y), 0, denseLast, PROJ_SCRATCH, denseBounds, revHint);
        const dM = Math.sqrt(clM.d2) + (denseGenEdgeSag[Math.min(clM.idx, Math.max(0, denseGenEdgeSag.length - 1))] ?? 0) + 0.5 * Math.hypot(qn.x - q.x, qn.y - q.y) + epsCurveM;
        if (dM > segRevUpper) segRevUpper = dM;
      }
    }

    const collocMarginM = epsCurveM + maxGenSagM + maxJumpHalfM;
    const frechetColloc = certifyContinuousFrechetUpperBound(
      poly, denseGen, collocMarginM, Math.max(0, segFwdLower - collocMarginM), Math.max(segFwdUpper, segRevUpper, limNum ?? 0.05), prec,
    );
    const frechetExported = expSegSlice && expSegSlice.length >= 2
      ? certifyContinuousFrechetUpperBound(poly, expSegSlice, epsCurveM, Math.max(0, segFwdLower - epsCurveM), Math.max(frechetColloc, limNum ?? 0.05), prec)
      : frechetColloc;
    let segFrechetUpper = Math.max(frechetColloc, frechetExported);

    // Exact analytical line-segment certification for literal 0-cm straight drawn lanes
    if (limNum === 0 && epsCurveM <= 1e-12 && poly.length >= 2) {
      const p0 = poly[0], p1 = poly[lastPoly];
      const sLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      if (sLen > 1e-12) {
        const tx = (p1.x - p0.x) / sLen, ty = (p1.y - p0.y) / sLen;
        const nx = -ty, ny = tx;
        let exactMax = 0, maxBackwardM = 0, maxAlongSoFar = 0;
        const visit = (x: number, y: number) => {
          const along = (x - p0.x) * tx + (y - p0.y) * ty;
          const over = along < 0 ? -along : (along > sLen ? along - sLen : 0);
          exactMax = Math.max(exactMax, Math.hypot((x - p0.x) * nx + (y - p0.y) * ny, over));
          const cAlong = clampNum(along, 0, sLen);
          if (cAlong > maxAlongSoFar) maxAlongSoFar = cAlong;
          else maxBackwardM = Math.max(maxBackwardM, maxAlongSoFar - cAlong);
        };
        for (let k = k0; k < k1; k += 1) {
          const a = collocationSamples[k], b = collocationSamples[k + 1], dt = b.t - a.t;
          visit(a.x, a.y);
          if (dt > 1e-12) {
            const ax = (b.vx - a.vx) / dt, ay = (b.vy - a.vy) / dt;
            for (const [dxProj, dyProj] of [[nx, ny], [tx, ty]] as const) {
              const vProj = a.vx * dxProj + a.vy * dyProj;
              const aProj = ax * dxProj + ay * dyProj;
              if (Math.abs(aProj) > 1e-12) {
                const tau = -vProj / aProj;
                if (tau > 0 && tau < dt) visit(a.x + a.vx * tau + 0.5 * ax * tau * tau, a.y + a.vy * tau + 0.5 * ay * tau * tau);
              }
            }
          }
          visit(b.x, b.y);
        }
        if (expSegSlice) {
          maxAlongSoFar = 0;
          for (const sp of expSegSlice) visit(sp.x, sp.y);
        }
        segFwdUpper = exactMax;
        segFwdLower = exactMax;
        segFrechetUpper = Math.max(exactMax, 0.5 * maxBackwardM);
        segInconclusive = false;
      }
    }

    perSegmentFwdM.push(segFwdUpper);
    perSegmentFwdLowerM.push(segFwdLower);
    perSegmentRevM.push(segRevUpper);
    perSegmentFrechetM.push(segFrechetUpper);
    perSegmentEpsCurveM.push(epsCurveM);
    perSegmentInconclusive.push(segInconclusive);
    maxFwdM = Math.max(maxFwdM, segFwdUpper);
    maxRevM = Math.max(maxRevM, segRevUpper);
    maxFrechetM = Math.max(maxFrechetM, segFrechetUpper);
  }

  return {
    maxFwdM, maxRevM, maxBidirM: Math.max(maxFwdM, maxRevM), maxFrechetM,
    perSegmentFwdM, perSegmentFwdLowerM, perSegmentRevM, perSegmentFrechetM,
    perSegmentEpsCurveM, perSegmentInconclusive,
  };
}

/** Exact continuous certification for Choreo's infinite-strip `StayInLane` (`reference: "chord"`). */
export function certifyChordLaneContinuous(
  collocationSamples: readonly GenerateSample[],
  segStartNode: readonly number[],
  segEndNode: readonly number[],
  exportedSamples: readonly TrajectorySample[],
  exportedWpArrivalIndices: readonly number[],
  exportedWpActionEndIndices: readonly number[],
  waypoints: readonly Waypoint[],
  rule: StayInLaneRule,
): number {
  const aWp = waypoints[rule.startWaypoint], bWp = waypoints[rule.endWaypoint];
  const len = Math.hypot(bWp.x - aWp.x, bWp.y - aWp.y);
  if (len < 1e-9) return Number.POSITIVE_INFINITY;
  const nx = -(bWp.y - aWp.y) / len, ny = (bWp.x - aWp.x) / len;
  const perp = (x: number, y: number) => (x - aWp.x) * nx + (y - aWp.y) * ny;

  let maxAbs = 0;
  for (let s = rule.startWaypoint; s < rule.endWaypoint; s += 1) {
    for (let k = segStartNode[s]; k < segEndNode[s]; k += 1) {
      const a = collocationSamples[k], b = collocationSamples[k + 1], dt = b.t - a.t;
      const e0 = perp(a.x, a.y);
      maxAbs = Math.max(maxAbs, Math.abs(e0), Math.abs(perp(b.x, b.y)));
      if (dt <= 1e-12) continue;
      const vn0 = a.vx * nx + a.vy * ny;
      const an = ((b.vx - a.vx) * nx + (b.vy - a.vy) * ny) / dt;
      if (Math.abs(an) > 1e-12) {
        const tauStar = -vn0 / an;
        if (tauStar > 0 && tauStar < dt) maxAbs = Math.max(maxAbs, Math.abs(e0 + vn0 * tauStar + 0.5 * an * tauStar * tauStar));
      }
    }
  }
  const eStart = exportedWpArrivalIndices[rule.startWaypoint];
  const eEnd = exportedWpActionEndIndices[rule.endWaypoint];
  if (eStart === undefined || eEnd === undefined || eStart < 0 || eEnd < eStart || eEnd >= exportedSamples.length) {
    return Number.POSITIVE_INFINITY;
  }
  for (let i = eStart; i <= eEnd; i += 1) maxAbs = Math.max(maxAbs, Math.abs(perp(exportedSamples[i].x, exportedSamples[i].y)));
  return maxAbs;
}

/**
 * Exact 1-Lipschitz continuous rotated-footprint certification for `KeepInRegion` (`circle` or `rect`)
 * across BOTH C1 quadratic collocation intervals AND exported linear chords (including stationary actions).
 */
export function certifyKeepInRegionContinuous(
  collocationSamples: readonly GenerateSample[],
  wpArrNode: readonly number[],
  segStartNode: readonly number[],
  segEndNode: readonly number[],
  exportedSamples: readonly TrajectorySample[],
  exportedWpArrivalIndices: readonly number[],
  exportedWpActionEndIndices: readonly number[],
  vertices: readonly ControlPoint[],
  rule: KeepInRegionRule,
  budget = { remaining: 65_536 },
): { maxViolationM: number; inconclusive: boolean } {
  const rMaxVert = Math.max(0, ...vertices.map((v) => Math.hypot(v.x, v.y)));
  const sh = rule.shape;
  const poseViolation = (x: number, y: number, h: number): number => {
    const co = Math.cos(h), sn = Math.sin(h);
    let worst = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < vertices.length; i += 1) {
      const vx = x + co * vertices[i].x - sn * vertices[i].y;
      const vy = y + sn * vertices[i].x + co * vertices[i].y;
      const viol = sh.kind === "circle"
        ? Math.hypot(vx - sh.centerM.x, vy - sh.centerM.y) - sh.radiusM
        : Math.max(sh.xMin - vx, vx - sh.xMax, sh.yMin - vy, vy - sh.yMax);
      if (viol > worst) worst = viol;
    }
    return worst;
  };

  const wStart = rule.startWaypoint;
  const wEnd = rule.endWaypoint ?? rule.startWaypoint;
  const e0 = exportedWpArrivalIndices[wStart];
  const e1 = exportedWpActionEndIndices[wEnd];
  if (e0 === undefined || e1 === undefined || e0 < 0 || e1 < e0 || e1 >= exportedSamples.length) {
    return { maxViolationM: Number.POSITIVE_INFINITY, inconclusive: true };
  }

  const state = { bestLower: Number.NEGATIVE_INFINITY, bestUpper: Number.NEGATIVE_INFINITY, inconclusive: false };
  const recordPt = (v: number, alsoUpper = false) => {
    if (v > state.bestLower) state.bestLower = v;
    if (alsoUpper && v > state.bestUpper) state.bestUpper = v;
  };
  for (const wn of [wStart, wEnd]) {
    const kArr = wpArrNode[wn];
    if (kArr !== undefined && collocationSamples[kArr]) {
      const s = collocationSamples[kArr];
      recordPt(poseViolation(s.x, s.y, s.h), true);
    }
  }
  for (let s = wStart; s < wEnd; s += 1) {
    for (let k = segStartNode[s]; k < segEndNode[s]; k += 1) {
      const a = collocationSamples[k], b = collocationSamples[k + 1];
      recordPt(poseViolation(a.x, a.y, a.h));
      recordPt(poseViolation(b.x, b.y, b.h));
      const mot = makeQuadPoseMotion(a, b);
      bisectPoseIntervalMax(
        mot,
        (x, y, h, ta, tb) => ({ val: poseViolation(x, y, h), slack: mot.halfDisp(ta, tb, rMaxVert) }),
        state,
        { maxDepth: 14, prec: 2e-5, safeThreshold: 0, budget },
      );
    }
  }
  const s0 = exportedSamples[e0];
  recordPt(poseViolation(s0.x, s0.y, s0.headingRad), true);
  for (let i = e0; i < e1; i += 1) {
    const a = exportedSamples[i], b = exportedSamples[i + 1];
    recordPt(poseViolation(a.x, a.y, a.headingRad));
    recordPt(poseViolation(b.x, b.y, b.headingRad));
    const mot = makeLinearPoseMotion(a, b);
    bisectPoseIntervalMax(
      mot,
      (x, y, h, u0, u1) => ({ val: poseViolation(x, y, h), slack: mot.halfDisp(u0, u1, rMaxVert) }),
      state,
      { maxDepth: 12, prec: 2e-5, safeThreshold: 0, budget },
    );
  }
  return { maxViolationM: Math.max(state.bestLower, state.bestUpper), inconclusive: state.inconclusive };
}
