import { bez, bezD, lerp, sample as sampleGeometry, type GeometryPoint, type SampledPath } from "../../math/geometry";
import { wrapRadians } from "../../math/angles";
import type { ControlPoint, PathDoc, TrajectorySample, Waypoint } from "../../types";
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

function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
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
  return {
    x: coeff(p0.x, d0.x, dd0.x, p1.x, d1.x, dd1.x),
    y: coeff(p0.y, d0.y, dd0.y, p1.y, d1.y, dd1.y),
  };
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
  return {
    pos: { x: x.v, y: y.v },
    derivative: { x: x.d, y: y.d },
    secondDerivative: { x: x.dd, y: y.dd },
  };
}

function applyDeltaNormalAccel(d: ControlPoint, dd: ControlPoint, deltaAn: number): ControlPoint {
  const s = Math.hypot(d.x, d.y);
  if (s <= BOUNDED_G2_ZERO_EPS) return dd;
  const tx = d.x / s, ty = d.y / s;
  const nx = -ty, ny = tx;
  return { x: dd.x + nx * deltaAn, y: dd.y + ny * deltaAn };
}

function legacySignedCurvature(d: ControlPoint, dd: ControlPoint): number {
  const speed2 = d.x * d.x + d.y * d.y;
  return speed2 > 1e-9 ? (d.x * dd.y - d.y * dd.x) / Math.pow(speed2, 1.5) : 0;
}

function legacyAccelAtCurvature(d: ControlPoint, dd: ControlPoint, curvature: number): ControlPoint {
  const speed = Math.hypot(d.x, d.y);
  if (speed < 1e-6) return dd;
  const tx = d.x / speed, ty = d.y / speed;
  const tangentAcceleration = dd.x * tx + dd.y * ty;
  const normalAcceleration = curvature * speed * speed;
  return {
    x: tx * tangentAcceleration - ty * normalAcceleration,
    y: ty * tangentAcceleration + tx * normalAcceleration,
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
  const segTypeAt = (i: number) => waypoints[i]?.segType || "bezier";

  for (let i = 1; i < segs; i += 1) {
    const wp = waypoints[i];
    if (!wp.linked || wp.stop || wp.corner || segTypeAt(i - 1) !== "bezier" || segTypeAt(i) !== "bezier") continue;
    const prev = waypoints[i - 1];
    const next = waypoints[i + 1];
    const pPrev = { x: prev.x, y: prev.y };
    const pCur = { x: wp.x, y: wp.y };
    const pNext = { x: next.x, y: next.y };

    const dIn = bezD(pPrev, prev.nextC, wp.prevC, pCur, 1);
    const ddIn = bezDDLocal(pPrev, prev.nextC, wp.prevC, pCur, 1);
    const dOut = bezD(pCur, wp.nextC, next.prevC, pNext, 0);
    const ddOut = bezDDLocal(pCur, wp.nextC, next.prevC, pNext, 0);

    const sIn = Math.hypot(dIn.x, dIn.y);
    const sOut = Math.hypot(dOut.x, dOut.y);
    if (sIn <= BOUNDED_G2_ZERO_EPS || sOut <= BOUNDED_G2_ZERO_EPS) continue;

    const lIn = Math.hypot(pCur.x - pPrev.x, pCur.y - pPrev.y);
    const lOut = Math.hypot(pNext.x - pCur.x, pNext.y - pCur.y);
    const rampSpeed = BOUNDED_G2_RAMP_FRAC * Math.max(1e-6, Math.min(lIn, lOut));
    const wRamp = smoothstep01(sIn / rampSpeed) * smoothstep01(sOut / rampSpeed);
    if (wRamp <= 0) continue;

    const sIn2 = sIn * sIn;
    const sOut2 = sOut * sOut;
    const kIn = (dIn.x * ddIn.y - dIn.y * ddIn.x) / (sIn2 * sIn);
    const kOut = (dOut.x * ddOut.y - dOut.y * ddOut.x) / (sOut2 * sOut);
    const kJoint = (sIn2 * kIn + sOut2 * kOut) / (sIn2 + sOut2);

    const maxDaIn = (BOUNDED_G2_MAX_ENDPOINT_LIFT_FRAC * lIn) / QUINTIC_ENDPOINT_PEAK;
    const maxDaOut = (BOUNDED_G2_MAX_ENDPOINT_LIFT_FRAC * lOut) / QUINTIC_ENDPOINT_PEAK;
    const dAnIn = clampNum((kJoint - kIn) * sIn2, -maxDaIn, maxDaIn);
    const dAnOut = clampNum((kJoint - kOut) * sOut2, -maxDaOut, maxDaOut);

    endDeltaAn[i - 1] = wRamp * dAnIn;
    startDeltaAn[i] = wRamp * dAnOut;
    hasJointLift[i - 1] = 1;
    hasJointLift[i] = 1;
  }

  return { startDeltaAn, endDeltaAn, hasJointLift };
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

  const checkHandleCollinear = (c: ControlPoint): boolean => {
    const rx = c.x - w0.x;
    const ry = c.y - w0.y;
    const perp = Math.abs(rx * uy - ry * ux);
    const along = rx * ux + ry * uy;
    return perp <= 1e-7 && along >= -1e-7 && along <= len + 1e-7;
  };
  if (!checkHandleCollinear(w0.nextC) || !checkHandleCollinear(w1.prevC)) return false;

  // Ensure no nonzero quintic Hermite joint curvature lift bends this segment
  if (curveSmoothing === "bounded-g2") {
    const lifts = computeBoundedG2JointLifts(waypoints);
    return Math.abs(lifts.startDeltaAn[segIdx]) <= 1e-7 && Math.abs(lifts.endDeltaAn[segIdx]) <= 1e-7;
  }
  const segTypeAt = (i: number) => waypoints[i]?.segType || "bezier";
  for (const joint of [segIdx, segIdx + 1]) {
    if (joint <= 0 || joint >= segCount) continue;
    const wp = waypoints[joint];
    if (!wp.linked || wp.stop || wp.corner || segTypeAt(joint - 1) !== "bezier" || segTypeAt(joint) !== "bezier") continue;
    const prev = waypoints[joint - 1];
    const next = waypoints[joint + 1];
    const pCur = { x: wp.x, y: wp.y };
    const dIn = bezD({ x: prev.x, y: prev.y }, prev.nextC, wp.prevC, pCur, 1);
    const ddIn = bezDDLocal({ x: prev.x, y: prev.y }, prev.nextC, wp.prevC, pCur, 1);
    const dOut = bezD(pCur, wp.nextC, next.prevC, { x: next.x, y: next.y }, 0);
    const ddOut = bezDDLocal(pCur, wp.nextC, next.prevC, { x: next.x, y: next.y }, 0);
    if (Math.hypot(dIn.x, dIn.y) < 1e-6 || Math.hypot(dOut.x, dOut.y) < 1e-6) continue;
    const kMean = 0.5 * (legacySignedCurvature(dIn, ddIn) + legacySignedCurvature(dOut, ddOut));
    if (Math.abs(kMean) > 1e-7) return false;
  }
  return true;
}

/**
 * Bounded-G2 geometry sampler for new-version paths (never modifies legacy `sample()`).
 */
export function sampleBoundedG2(
  waypoints: readonly Waypoint[],
  perSeg = 60,
  trackWaypointIndices = false,
): SampledPath {
  const segs = waypoints.length - 1;
  if (segs < 1) {
    return trackWaypointIndices ? { pts: [], length: 0, segs: 0, wpIdx: [] } : { pts: [], length: 0, segs: 0 };
  }
  const segTypeAt = (i: number) => waypoints[i]?.segType || "bezier";
  const hasNonBezierOrLine = waypoints.slice(0, segs).some((w) => w.segType === "arc" || w.segType === "clothoid");
  if (hasNonBezierOrLine) {
    return sampleGeometry(waypoints, perSeg, trackWaypointIndices);
  }

  const { startDeltaAn, endDeltaAn, hasJointLift } = computeBoundedG2JointLifts(waypoints);
  const pts: GeometryPoint[] = [];
  const wpIdx: number[] = [0];
  let accumS = 0;

  for (let i = 0; i < segs; i += 1) {
    const w0 = waypoints[i];
    const w1 = waypoints[i + 1];
    const p0 = { x: w0.x, y: w0.y };
    const p1 = { x: w1.x, y: w1.y };
    const type = segTypeAt(i);
    let smoothQuintic: { x: number[]; y: number[] } | null = null;
    if (type === "bezier" && hasJointLift[i]) {
      const d0 = bezD(p0, w0.nextC, w1.prevC, p1, 0);
      const d1 = bezD(p0, w0.nextC, w1.prevC, p1, 1);
      const dd0Raw = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 0);
      const dd1Raw = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 1);
      const dd0 = startDeltaAn[i] !== 0 ? applyDeltaNormalAccel(d0, dd0Raw, startDeltaAn[i]) : dd0Raw;
      const dd1 = endDeltaAn[i] !== 0 ? applyDeltaNormalAccel(d1, dd1Raw, endDeltaAn[i]) : dd1Raw;
      smoothQuintic = quinticHermiteLocal(p0, d0, dd0, p1, d1, dd1);
    }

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

  return trackWaypointIndices
    ? { pts, length: accumS, segs, wpIdx }
    : { pts, length: accumS, segs };
}

/**
 * Purely 1-hop local automatic handles for bounded-G2 paths.
 * Authored handles (`autoHandles?.[side] === undefined`) are never modified.
 */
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
    return { dx, dy, len, ux: len > 1e-9 ? dx / len : 0, uy: len > 1e-9 ? dy / len : 0 };
  };

  for (let i = 0; i < n; i += 1) {
    const w = out[i];
    const ah = w.autoHandles;
    if (!ah || (!ah.prev && !ah.next)) continue;
    if (w.optimizerAdded) continue;

    const isEnd = i === 0 || i === n - 1 || Boolean(w.stop);
    const inLeg = i > 0 ? legVec(i - 1) : null;
    const outLeg = i < n - 1 ? legVec(i) : null;

    if (isEnd) {
      if (ah.prev) {
        const ref = inLeg && inLeg.len > 1e-9 ? inLeg : outLeg && outLeg.len > 1e-9 ? outLeg : null;
        const len = inLeg ? (inLeg.len > 1e-9 ? Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * inLeg.len) : 0)
          : (outLeg && outLeg.len > 1e-9 ? Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * outLeg.len) : 0);
        let dx = w.x - w.prevC.x;
        let dy = w.y - w.prevC.y;
        const dLen = Math.hypot(dx, dy);
        if (ah.prev === "full" || dLen <= 1e-9) {
          dx = ref ? ref.ux : 1;
          dy = ref ? ref.uy : 0;
        } else {
          dx /= dLen;
          dy /= dLen;
        }
        const effLen = ah.prev === "length" && len === 0 ? BOUNDED_MIN_HANDLE_M : len;
        w.prevC = { x: w.x - dx * effLen, y: w.y - dy * effLen };
      }
      if (ah.next) {
        const ref = outLeg && outLeg.len > 1e-9 ? outLeg : inLeg && inLeg.len > 1e-9 ? inLeg : null;
        const len = outLeg ? (outLeg.len > 1e-9 ? Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * outLeg.len) : 0)
          : (inLeg && inLeg.len > 1e-9 ? Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * inLeg.len) : 0);
        let dx = w.nextC.x - w.x;
        let dy = w.nextC.y - w.y;
        const dLen = Math.hypot(dx, dy);
        if (ah.next === "full" || dLen <= 1e-9) {
          dx = ref ? ref.ux : 1;
          dy = ref ? ref.uy : 0;
        } else {
          dx /= dLen;
          dy /= dLen;
        }
        const effLen = ah.next === "length" && len === 0 ? BOUNDED_MIN_HANDLE_M : len;
        w.nextC = { x: w.x + dx * effLen, y: w.y + dy * effLen };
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
    if (!ah.prev) {
      const dx = w.x - w.prevC.x;
      const dy = w.y - w.prevC.y;
      const dl = Math.hypot(dx, dy);
      if (dl > 1e-9) { tx = dx / dl; ty = dy / dl; }
    } else if (!ah.next) {
      const dx = w.nextC.x - w.x;
      const dy = w.nextC.y - w.y;
      const dl = Math.hypot(dx, dy);
      if (dl > 1e-9) { tx = dx / dl; ty = dy / dl; }
    } else if (ah.prev === "length" || ah.next === "length") {
      const dx = ah.prev === "length" && ah.next === "length"
        ? w.nextC.x - w.prevC.x
        : (ah.prev === "length" ? w.x - w.prevC.x : w.nextC.x - w.x);
      const dy = ah.prev === "length" && ah.next === "length"
        ? w.nextC.y - w.prevC.y
        : (ah.prev === "length" ? w.y - w.prevC.y : w.nextC.y - w.y);
      const dl = Math.hypot(dx, dy);
      if (dl > 1e-9) { tx = dx / dl; ty = dy / dl; }
    } else if (uInLeg && uOutLeg) {
      dotInOut = uInLeg.ux * uOutLeg.ux + uInLeg.uy * uOutLeg.uy;
      const bx = uInLeg.ux + uOutLeg.ux;
      const by = uInLeg.uy + uOutLeg.uy;
      const bl = Math.hypot(bx, by);
      if (bl > 1e-6) {
        tx = bx / bl;
        ty = by / bl;
      } else {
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
      const lIn = inLeg ? inLeg.len : 0;
      const hIn = Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * foldScale * lIn);
      w.prevC = { x: w.x - tx * hIn, y: w.y - ty * hIn };
    }
    if (ah.next) {
      const lOut = outLeg ? outLeg.len : 0;
      const hOut = Math.max(BOUNDED_MIN_HANDLE_M, BOUNDED_AUTO_FACTOR * foldScale * lOut);
      w.nextC = { x: w.x + tx * hOut, y: w.y + ty * hOut };
    }
  }

  return out;
}

function exactQuinticChordBoundM(q: { x: number[]; y: number[] }, samplesPerSegment: number): number {
  const h = 1 / samplesPerSegment;
  const h2 = h * h;
  const h3 = h2 * h;
  const bx0 = 2 * q.x[2], bx1 = 6 * q.x[3], bx2 = 12 * q.x[4], bx3 = 20 * q.x[5];
  const by0 = 2 * q.y[2], by1 = 6 * q.y[3], by2 = 12 * q.y[4], by3 = 20 * q.y[5];
  let maxDD = 0;
  for (let j = 0; j < samplesPerSegment; j += 1) {
    const t = j * h;
    const t2 = t * t;
    const t3 = t2 * t;
    const dx0 = bx0 + bx1 * t + bx2 * t2 + bx3 * t3;
    const dx1 = h * (bx1 + 2 * bx2 * t + 3 * bx3 * t2);
    const dx2 = h2 * (bx2 + 3 * bx3 * t);
    const dx3 = h3 * bx3;

    const dy0 = by0 + by1 * t + by2 * t2 + by3 * t3;
    const dy1 = h * (by1 + 2 * by2 * t + 3 * by3 * t2);
    const dy2 = h2 * (by2 + 3 * by3 * t);
    const dy3 = h3 * by3;

    const n0 = Math.hypot(dx0, dy0);
    const n1 = Math.hypot(dx0 + dx1 / 3, dy0 + dy1 / 3);
    const n2 = Math.hypot(dx0 + (2 * dx1 + dx2) / 3, dy0 + (2 * dy1 + dy2) / 3);
    const n3 = Math.hypot(dx0 + dx1 + dx2 + dx3, dy0 + dy1 + dy2 + dy3);
    const subMax = Math.max(n0, n1, n2, n3);
    if (subMax > maxDD) maxDD = subMax;
  }
  return 0.125 * h2 * maxDD + 1e-12;
}

function exactCubicChordBoundM(
  p0: ControlPoint,
  c0: ControlPoint,
  c1: ControlPoint,
  p1: ControlPoint,
  samplesPerSegment: number,
): number {
  const h = 1 / samplesPerSegment;
  const dd0 = bezDDLocal(p0, c0, c1, p1, 0);
  const dd1 = bezDDLocal(p0, c0, c1, p1, 1);
  const maxDD = Math.max(Math.hypot(dd0.x, dd0.y), Math.hypot(dd1.x, dd1.y));
  return 0.125 * h * h * maxDD + 1e-12;
}

export function buildDrawnPolylines(
  pathDoc: PathDoc,
  samplesPerSegment = 128,
  curveSmoothing: GenerateCurveSmoothing = "legacy",
): DrawnSegmentPolyline[] {
  const wps = pathDoc.waypoints;
  const segCount = wps.length - 1;
  const sampler = curveSmoothing === "bounded-g2" ? sampleBoundedG2 : sampleGeometry;
  const coarse = sampler(wps, samplesPerSegment, true);
  const coarseWpIdx = coarse.wpIdx ?? [];
  const segTypeAt = (i: number) => wps[i]?.segType || "bezier";

  const legacySmoothCurv = new Map<number, number>();
  let boundedLifts: ReturnType<typeof computeBoundedG2JointLifts> | null = null;
  if (curveSmoothing === "bounded-g2") {
    boundedLifts = computeBoundedG2JointLifts(wps);
  } else {
    for (let i = 1; i < segCount; i += 1) {
      const wp = wps[i];
      if (!wp.linked || wp.stop || wp.corner || segTypeAt(i - 1) !== "bezier" || segTypeAt(i) !== "bezier") continue;
      const prev = wps[i - 1];
      const next = wps[i + 1];
      const pCur = { x: wp.x, y: wp.y };
      const dIn = bezD({ x: prev.x, y: prev.y }, prev.nextC, wp.prevC, pCur, 1);
      const ddIn = bezDDLocal({ x: prev.x, y: prev.y }, prev.nextC, wp.prevC, pCur, 1);
      const dOut = bezD(pCur, wp.nextC, next.prevC, { x: next.x, y: next.y }, 0);
      const ddOut = bezDDLocal(pCur, wp.nextC, next.prevC, { x: next.x, y: next.y }, 0);
      if (Math.hypot(dIn.x, dIn.y) < 1e-6 || Math.hypot(dOut.x, dOut.y) < 1e-6) continue;
      legacySmoothCurv.set(i, 0.5 * (legacySignedCurvature(dIn, ddIn) + legacySignedCurvature(dOut, ddOut)));
    }
  }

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
    const p0 = { x: w0.x, y: w0.y };
    const p1 = { x: w1.x, y: w1.y };
    const type = segTypeAt(s);
    let epsCurveM = 0;
    if (type === "line" || isSegmentExactStraight(wps, s, curveSmoothing)) {
      epsCurveM = 0;
    } else if (type === "bezier") {
      if (boundedLifts && boundedLifts.hasJointLift[s]) {
        const d0 = bezD(p0, w0.nextC, w1.prevC, p1, 0);
        const d1 = bezD(p0, w0.nextC, w1.prevC, p1, 1);
        const dd0Raw = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 0);
        const dd1Raw = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 1);
        const dd0 = boundedLifts.startDeltaAn[s] !== 0 ? applyDeltaNormalAccel(d0, dd0Raw, boundedLifts.startDeltaAn[s]) : dd0Raw;
        const dd1 = boundedLifts.endDeltaAn[s] !== 0 ? applyDeltaNormalAccel(d1, dd1Raw, boundedLifts.endDeltaAn[s]) : dd1Raw;
        const q = quinticHermiteLocal(p0, d0, dd0, p1, d1, dd1);
        epsCurveM = exactQuinticChordBoundM(q, samplesPerSegment);
      } else if (!boundedLifts && (legacySmoothCurv.has(s) || legacySmoothCurv.has(s + 1))) {
        const d0 = bezD(p0, w0.nextC, w1.prevC, p1, 0);
        const d1 = bezD(p0, w0.nextC, w1.prevC, p1, 1);
        let dd0 = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 0);
        let dd1 = bezDDLocal(p0, w0.nextC, w1.prevC, p1, 1);
        const kStart = legacySmoothCurv.get(s);
        if (kStart !== undefined) dd0 = legacyAccelAtCurvature(d0, dd0, kStart);
        const kEnd = legacySmoothCurv.get(s + 1);
        if (kEnd !== undefined) dd1 = legacyAccelAtCurvature(d1, dd1, kEnd);
        const q = quinticHermiteLocal(p0, d0, dd0, p1, d1, dd1);
        epsCurveM = exactQuinticChordBoundM(q, samplesPerSegment);
      } else {
        epsCurveM = exactCubicChordBoundM(p0, w0.nextC, w1.prevC, p1, samplesPerSegment);
      }
    } else {
      let maxChord = 0;
      for (let i = 0; i + 1 < pts.length; i += 1) {
        const c = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
        if (c > maxChord) maxChord = c;
      }
      epsCurveM = 0.5 * maxChord;
    }
    segments.push({ points: pts, epsCurveM });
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
    const base = scaleMode === "leg" ? effLens[s] : 0.70 * effLens[s] + 0.30 * pathScale;
    out[s] = Math.max(0.35, base);
  }
  return out;
}

/**
 * Closest point on a polyline within index window `[loIdx, hiIdx]`, also reporting whether
 * the closest point lies at a polyline vertex (for exact Euclidean vs. segment-normal Hessian).
 */
export function closestOnPolyline(
  poly: readonly DrawnPolylinePoint[],
  px: number,
  py: number,
  loIdx = 0,
  hiIdx = poly.length - 1,
): PolylineProjection {
  const lo = Math.max(0, Math.min(poly.length - 1, loIdx));
  const hi = Math.max(lo, Math.min(poly.length - 1, hiIdx));
  if (hi === lo) {
    const q = poly[lo];
    const ex = px - q.x;
    const ey = py - q.y;
    return { x: q.x, y: q.y, d2: ex * ex + ey * ey, idx: lo, tx: q.tx, ty: q.ty, nx: q.nx, ny: q.ny, isVertex: true };
  }
  let bestD2 = Number.POSITIVE_INFINITY;
  let bestX = poly[lo].x;
  let bestY = poly[lo].y;
  let bestIdx = lo;
  let bestTx = poly[lo].tx;
  let bestTy = poly[lo].ty;
  let bestIsVertex = true;
  for (let i = lo; i < hi; i += 1) {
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
    if (d2 < bestD2) {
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
  return {
    x: bestX,
    y: bestY,
    d2: bestD2,
    idx: bestIdx,
    tx: bestTx,
    ty: bestTy,
    nx: -bestTy,
    ny: bestTx,
    isVertex: bestIsVertex,
  };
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
  const r2 = d2 * invL2;

  if (!Number.isFinite(huberDelta)) {
    const phi = 0.5 * weight * r2;
    const coef = dtS * weight * invL2;
    if (cl.isVertex) {
      return { obj: dtS * phi, gx: coef * ex, gy: coef * ey, hxx: coef, hxy: 0, hyy: coef, isVertex: true, d };
    }
    return {
      obj: dtS * phi,
      gx: coef * ex,
      gy: coef * ey,
      hxx: coef * cl.nx * cl.nx,
      hxy: coef * cl.nx * cl.ny,
      hyy: coef * cl.ny * cl.ny,
      isVertex: false,
      d,
    };
  }

  const dlt2 = huberDelta * huberDelta;
  const psi = Math.sqrt(1 + r2 / dlt2);
  const phi = weight * dlt2 * (psi - 1);
  const coefG = (dtS * weight * invL2) / psi;
  const coefRad = coefG / (psi * psi);
  const gx = coefG * ex;
  const gy = coefG * ey;
  if (cl.isVertex) {
    if (d > 1e-12) {
      const ux = ex / d;
      const uy = ey / d;
      const tx = -uy;
      const ty = ux;
      return {
        obj: dtS * phi,
        gx,
        gy,
        hxx: coefRad * ux * ux + coefG * tx * tx,
        hxy: coefRad * ux * uy + coefG * tx * ty,
        hyy: coefRad * uy * uy + coefG * ty * ty,
        isVertex: true,
        d,
      };
    }
    return { obj: dtS * phi, gx, gy, hxx: coefG, hxy: 0, hyy: coefG, isVertex: true, d };
  }
  return {
    obj: dtS * phi,
    gx,
    gy,
    hxx: coefRad * cl.nx * cl.nx,
    hxy: coefRad * cl.nx * cl.ny,
    hyy: coefRad * cl.ny * cl.ny,
    isVertex: false,
    d,
  };
}

function segmentCircleInterval(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  px: number,
  py: number,
  eps2: number,
): [number, number] | null {
  const dx = bx - ax;
  const dy = by - ay;
  const fx = ax - px;
  const fy = ay - py;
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

/**
 * Exact Alt & Godau (1995) Free-Space Diagram decision procedure for the continuous Fréchet
 * distance between two polylines P and Q.
 */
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
  const d2 = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return dx * dx + dy * dy;
  };
  if (d2(P[0], Q[0]) > eps2 || d2(P[m], Q[n]) > eps2) return false;
  if (m === 0 && n === 0) return true;
  if (m === 0) {
    for (let j = 0; j <= n; j += 1) if (d2(P[0], Q[j]) > eps2) return false;
    return true;
  }
  if (n === 0) {
    for (let i = 0; i <= m; i += 1) if (d2(P[i], Q[0]) > eps2) return false;
    return true;
  }

  const topLo = new Float64Array(m);
  const topHi = new Float64Array(m);
  topLo.fill(2);
  topHi.fill(-1);

  let botReachable = true;
  for (let i = 0; i < m; i += 1) {
    if (!botReachable) break;
    const iv = segmentCircleInterval(P[i].x, P[i].y, P[i + 1].x, P[i + 1].y, Q[0].x, Q[0].y, eps2);
    if (iv && iv[0] <= 0) {
      topLo[i] = 0;
      topHi[i] = iv[1];
      botReachable = iv[1] >= 1;
    } else {
      botReachable = false;
    }
  }

  let leftColReachable = true;
  let lastRightHi = -1;

  for (let j = 0; j < n; j += 1) {
    const q0 = Q[j];
    const q1 = Q[j + 1];
    let rightLo = 2;
    let rightHi = -1;
    if (leftColReachable) {
      const iv0 = segmentCircleInterval(q0.x, q0.y, q1.x, q1.y, P[0].x, P[0].y, eps2);
      if (iv0 && iv0[0] <= 0) {
        rightLo = 0;
        rightHi = iv0[1];
        leftColReachable = iv0[1] >= 1;
      } else {
        leftColReachable = false;
      }
    }

    for (let i = 0; i < m; i += 1) {
      const bLo = topLo[i];
      const bHi = topHi[i];
      const hasBottom = bLo <= bHi;
      const hasLeft = rightLo <= rightHi;

      if (!hasBottom && !hasLeft) {
        topLo[i] = 2;
        topHi[i] = -1;
        rightLo = 2;
        rightHi = -1;
        continue;
      }

      const fTop = segmentCircleInterval(P[i].x, P[i].y, P[i + 1].x, P[i + 1].y, q1.x, q1.y, eps2);
      const fRight = segmentCircleInterval(q0.x, q0.y, q1.x, q1.y, P[i + 1].x, P[i + 1].y, eps2);

      if (fTop) {
        if (hasLeft) {
          topLo[i] = fTop[0];
          topHi[i] = fTop[1];
        } else {
          const nLo = Math.max(fTop[0], bLo);
          if (nLo <= fTop[1]) {
            topLo[i] = nLo;
            topHi[i] = fTop[1];
          } else {
            topLo[i] = 2;
            topHi[i] = -1;
          }
        }
      } else {
        topLo[i] = 2;
        topHi[i] = -1;
      }

      if (fRight) {
        if (hasBottom) {
          rightLo = fRight[0];
          rightHi = fRight[1];
        } else {
          const nLo = Math.max(fRight[0], rightLo);
          if (nLo <= fRight[1]) {
            rightLo = nLo;
            rightHi = fRight[1];
          } else {
            rightLo = 2;
            rightHi = -1;
          }
        }
      } else {
        rightLo = 2;
        rightHi = -1;
      }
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
  for (let k = 0; k < 24 && !frechetPolylinesWithin(P, Q, hi); k += 1) {
    lo = hi;
    hi *= 2;
  }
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

export function certifyQuadraticIntervalToPolyline(
  x0: number,
  y0: number,
  vx0: number,
  vy0: number,
  ax: number,
  ay: number,
  dt: number,
  poly: readonly DrawnPolylinePoint[],
  epsCurveM: number,
  limitM?: number,
  precM = 2e-4,
  maxSplits = 512,
  knownLowerM = 0,
): AdaptiveIntervalBound {
  if (dt <= 1e-12) {
    const d = Math.sqrt(closestOnPolyline(poly, x0, y0, 0, poly.length - 1).d2);
    return { lowerM: Math.max(0, d - epsCurveM), upperM: d + epsCurveM, inconclusive: false };
  }
  const aMag = Math.hypot(ax, ay);
  const lastPoly = poly.length - 1;
  const evalFull = (tau: number) => {
    const px = x0 + vx0 * tau + 0.5 * ax * tau * tau;
    const py = y0 + vy0 * tau + 0.5 * ay * tau * tau;
    const cl = closestOnPolyline(poly, px, py, 0, lastPoly);
    return { d: Math.sqrt(cl.d2), idx: cl.idx };
  };

  interface SubBox { ta: number; tb: number; ub: number; depth: number; pIdx: number }
  const evStart = evalFull(0);
  const evEnd = evalFull(dt);
  let bestLower = Math.max(knownLowerM, Math.max(evStart.d, evEnd.d) - epsCurveM);

  const makeBox = (ta: number, tb: number, depth: number, hintIdx: number): SubBox => {
    const tm = 0.5 * (ta + tb);
    const h = tb - ta;
    const px = x0 + vx0 * tm + 0.5 * ax * tm * tm;
    const py = y0 + vy0 * tm + 0.5 * ay * tm * tm;
    const vx = vx0 + ax * tm;
    const vy = vy0 + ay * tm;
    const vMag = Math.hypot(vx, vy);
    const dispBound = vMag * (0.5 * h) + aMag * (0.125 * h * h);

    let d: number;
    let pIdx: number;
    if (hintIdx >= 0) {
      const lo = Math.max(0, hintIdx - 14);
      const hi = Math.min(lastPoly, hintIdx + 14);
      const clLoc = closestOnPolyline(poly, px, py, lo, hi);
      d = Math.sqrt(clLoc.d2);
      pIdx = clLoc.idx;
      if (d - epsCurveM > bestLower || (limitM !== undefined && Number.isFinite(limitM) && d + epsCurveM + dispBound > limitM && (pIdx <= lo + 1 || pIdx >= hi - 1))) {
        const clFull = closestOnPolyline(poly, px, py, 0, lastPoly);
        d = Math.sqrt(clFull.d2);
        pIdx = clFull.idx;
        const lb = Math.max(0, d - epsCurveM);
        if (lb > bestLower) bestLower = lb;
      }
    } else {
      const clFull = closestOnPolyline(poly, px, py, 0, lastPoly);
      d = Math.sqrt(clFull.d2);
      pIdx = clFull.idx;
      const lb = Math.max(0, d - epsCurveM);
      if (lb > bestLower) bestLower = lb;
    }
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
        const p0 = poly[ei];
        const p1 = poly[ei + 1];
        const dA = Math.sqrt(closestOnPolyline([p0, p1], axP, ayP, 0, 1).d2);
        const dB = Math.sqrt(closestOnPolyline([p0, p1], bxP, byP, 0, 1).d2);
        const ubEdge = Math.max(dA, dB) + sag + epsCurveM;
        if (ubEdge < ub) ub = ubEdge;
      }
    }
    return { ta, tb, ub, depth, pIdx };
  };

  const root = makeBox(0, dt, 0, -1);
  if (root.ub <= bestLower + precM) {
    return { lowerM: Math.max(0, Math.max(evStart.d, evEnd.d) - epsCurveM), upperM: root.ub, inconclusive: false };
  }

  const stack: SubBox[] = [root];
  let splits = 0;
  let maxResolvedUb = 0;
  let inconclusive = false;

  while (stack.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < stack.length; i += 1) {
      if (stack[i].ub > stack[bestIdx].ub) bestIdx = i;
    }
    const cur = stack[bestIdx];
    stack[bestIdx] = stack[stack.length - 1];
    stack.pop();

    if (cur.ub <= bestLower + precM) {
      if (cur.ub > maxResolvedUb) maxResolvedUb = cur.ub;
      continue;
    }
    if (splits >= maxSplits || cur.depth >= 16) {
      if (cur.ub > maxResolvedUb) maxResolvedUb = cur.ub;
      if (limitM !== undefined && Number.isFinite(limitM) && bestLower <= limitM && cur.ub > limitM) {
        inconclusive = true;
      }
      continue;
    }
    splits += 1;
    const tm = 0.5 * (cur.ta + cur.tb);
    stack.push(makeBox(cur.ta, tm, cur.depth + 1, cur.pIdx));
    stack.push(makeBox(tm, cur.tb, cur.depth + 1, cur.pIdx));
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
    const { points: poly, epsCurveM } = segments[s];
    const k0 = segStartNode[s];
    const k1 = segEndNode[s];
    const lim = segLimits?.[s] ?? undefined;
    const limNum = lim !== null && lim !== undefined && Number.isFinite(lim)
      ? lim
      : undefined;
    const precFwd = limNum === 0 ? 1e-6 : 2e-4;
    const precFrechet = limNum === 0 ? 1e-6 : 2e-4;

    let segFwdUpper = 0;
    let segFwdLower = 0;
    let segInconclusive = false;
    const denseGen: DrawnPolylinePoint[] = [];
    const denseGenEdgeSag: number[] = [];
    let maxGenSagM = 0;
    let maxJumpHalfM = 0;

    for (let k = k0; k <= k1; k += 1) {
      const p = collocationSamples[k];
      const d = Math.sqrt(closestOnPolyline(poly, p.x, p.y, 0, poly.length - 1).d2);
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
        a.x, a.y, a.vx, a.vy, ax, ay, dt, poly, epsCurveM, limNum, precFwd, 2048, segFwdLower,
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
        denseGen.push({
          x: a.x + a.vx * tau + 0.5 * ax * tau * tau,
          y: a.y + a.vy * tau + 0.5 * ay * tau * tau,
          s: 0, tx: 1, ty: 0, nx: 0, ny: 1,
        });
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
        const pA = exportedSamples[i];
        const pB = exportedSamples[i + 1];
        const dx = pB.x - pA.x;
        const dy = pB.y - pA.y;
        const chordLen = Math.hypot(dx, dy);
        if (chordLen <= 1e-12) continue;
        const mx = 0.5 * (pA.x + pB.x);
        const my = 0.5 * (pA.y + pB.y);
        const dMid = Math.sqrt(closestOnPolyline(poly, mx, my, 0, poly.length - 1).d2);
        const quickUb = dMid + epsCurveM + 0.5 * chordLen;
        if (quickUb <= segFwdLower + precFwd) {
          if (quickUb > segFwdUpper) segFwdUpper = quickUb;
          continue;
        }
        const bLin = certifyQuadraticIntervalToPolyline(
          pA.x, pA.y, dx, dy, 0, 0, 1.0, poly, epsCurveM, limNum, precFwd, 128, segFwdLower,
        );
        if (bLin.upperM > segFwdUpper) segFwdUpper = bLin.upperM;
        if (bLin.lowerM > segFwdLower) segFwdLower = bLin.lowerM;
        if (bLin.inconclusive) segInconclusive = true;
      }
    }

    let segRevUpper = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const q = poly[i];
      const clV = closestOnPolyline(denseGen, q.x, q.y, 0, denseGen.length - 1);
      const sagV = denseGenEdgeSag[Math.min(clV.idx, Math.max(0, denseGenEdgeSag.length - 1))] ?? 0;
      const dV = Math.sqrt(clV.d2) + sagV + epsCurveM;
      if (dV > segRevUpper) segRevUpper = dV;
      if (i + 1 < poly.length) {
        const qn = poly[i + 1];
        const halfEdge = 0.5 * Math.hypot(qn.x - q.x, qn.y - q.y);
        const mx = 0.5 * (q.x + qn.x);
        const my = 0.5 * (q.y + qn.y);
        const clM = closestOnPolyline(denseGen, mx, my, 0, denseGen.length - 1);
        const sagM = denseGenEdgeSag[Math.min(clM.idx, Math.max(0, denseGenEdgeSag.length - 1))] ?? 0;
        const revEdgeUb = Math.sqrt(clM.d2) + sagM + halfEdge + epsCurveM;
        if (revEdgeUb > segRevUpper) segRevUpper = revEdgeUb;
      }
    }

    const collocMarginM = epsCurveM + maxGenSagM + maxJumpHalfM;
    const frechetColloc = certifyContinuousFrechetUpperBound(
      poly,
      denseGen,
      collocMarginM,
      Math.max(0, segFwdLower - collocMarginM),
      Math.max(segFwdUpper, segRevUpper, limNum ?? 0.05),
      precFrechet,
    );
    const frechetExported = expSegSlice && expSegSlice.length >= 2
      ? certifyContinuousFrechetUpperBound(
          poly,
          expSegSlice,
          epsCurveM,
          Math.max(0, segFwdLower - epsCurveM),
          Math.max(frechetColloc, limNum ?? 0.05),
          precFrechet,
        )
      : frechetColloc;
    let segFrechetUpper = Math.max(frechetColloc, frechetExported);

    // Exact analytical line-segment certification for literal 0-cm straight drawn lanes
    if (limNum === 0 && epsCurveM <= 1e-12 && poly.length >= 2) {
      const p0 = poly[0];
      const p1 = poly[poly.length - 1];
      const sdx = p1.x - p0.x;
      const sdy = p1.y - p0.y;
      const sLen = Math.hypot(sdx, sdy);
      if (sLen > 1e-12) {
        const tx = sdx / sLen;
        const ty = sdy / sLen;
        const nx = -ty;
        const ny = tx;
        const segPtDist = (x: number, y: number) => {
          const along = (x - p0.x) * tx + (y - p0.y) * ty;
          const perp = (x - p0.x) * nx + (y - p0.y) * ny;
          const over = along < 0 ? -along : (along > sLen ? along - sLen : 0);
          return Math.hypot(perp, over);
        };
        let exactMax = 0;
        let maxBackwardM = 0;
        let maxAlongSoFar = 0;
        const visit = (x: number, y: number) => {
          const d = segPtDist(x, y);
          if (d > exactMax) exactMax = d;
          const along = Math.max(0, Math.min(sLen, (x - p0.x) * tx + (y - p0.y) * ty));
          if (along > maxAlongSoFar) maxAlongSoFar = along;
          else if (maxAlongSoFar - along > maxBackwardM) maxBackwardM = maxAlongSoFar - along;
        };
        for (let k = k0; k < k1; k += 1) {
          const a = collocationSamples[k];
          const b = collocationSamples[k + 1];
          const dt = b.t - a.t;
          visit(a.x, a.y);
          if (dt > 1e-12) {
            const ax = (b.vx - a.vx) / dt;
            const ay = (b.vy - a.vy) / dt;
            const vn0 = a.vx * nx + a.vy * ny;
            const an = ax * nx + ay * ny;
            if (Math.abs(an) > 1e-12) {
              const tau = -vn0 / an;
              if (tau > 0 && tau < dt) {
                visit(a.x + a.vx * tau + 0.5 * ax * tau * tau, a.y + a.vy * tau + 0.5 * ay * tau * tau);
              }
            }
            const vt0 = a.vx * tx + a.vy * ty;
            const at = ax * tx + ay * ty;
            if (Math.abs(at) > 1e-12) {
              const tau = -vt0 / at;
              if (tau > 0 && tau < dt) {
                visit(a.x + a.vx * tau + 0.5 * ax * tau * tau, a.y + a.vy * tau + 0.5 * ay * tau * tau);
              }
            }
          }
          visit(b.x, b.y);
        }
        if (expSegSlice) {
          maxAlongSoFar = 0;
          for (let i = 0; i < expSegSlice.length; i += 1) {
            visit(expSegSlice[i].x, expSegSlice[i].y);
          }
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
    if (segFwdUpper > maxFwdM) maxFwdM = segFwdUpper;
    if (segRevUpper > maxRevM) maxRevM = segRevUpper;
    if (segFrechetUpper > maxFrechetM) maxFrechetM = segFrechetUpper;
  }

  return {
    maxFwdM,
    maxRevM,
    maxBidirM: Math.max(maxFwdM, maxRevM),
    maxFrechetM,
    perSegmentFwdM,
    perSegmentFwdLowerM,
    perSegmentRevM,
    perSegmentFrechetM,
    perSegmentEpsCurveM,
    perSegmentInconclusive,
  };
}

/**
 * Exact continuous certification for Choreo's infinite-strip `StayInLane` (`reference: "chord"`):
 * evaluates the exact 1D quadratic extremum on every collocation interval and exact linear endpoints
 * on every exported sample span (including any stationary jiggle displacements).
 */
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
  const aWp = waypoints[rule.startWaypoint];
  const bWp = waypoints[rule.endWaypoint];
  const dx = bWp.x - aWp.x;
  const dy = bWp.y - aWp.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return Number.POSITIVE_INFINITY;
  const nx = -dy / len;
  const ny = dx / len;
  const perp = (x: number, y: number) => (x - aWp.x) * nx + (y - aWp.y) * ny;

  let maxAbs = 0;
  for (let s = rule.startWaypoint; s < rule.endWaypoint; s += 1) {
    const k0 = segStartNode[s];
    const k1 = segEndNode[s];
    for (let k = k0; k < k1; k += 1) {
      const a = collocationSamples[k];
      const b = collocationSamples[k + 1];
      const dt = b.t - a.t;
      const e0 = perp(a.x, a.y);
      const e1 = perp(b.x, b.y);
      if (Math.abs(e0) > maxAbs) maxAbs = Math.abs(e0);
      if (Math.abs(e1) > maxAbs) maxAbs = Math.abs(e1);
      if (dt <= 1e-12) continue;
      const ax = (b.vx - a.vx) / dt;
      const ay = (b.vy - a.vy) / dt;
      const vn0 = a.vx * nx + a.vy * ny;
      const an = ax * nx + ay * ny;
      if (Math.abs(an) > 1e-12) {
        const tauStar = -vn0 / an;
        if (tauStar > 0 && tauStar < dt) {
          const eStar = e0 + vn0 * tauStar + 0.5 * an * tauStar * tauStar;
          if (Math.abs(eStar) > maxAbs) maxAbs = Math.abs(eStar);
        }
      }
    }
  }
  const eStart = exportedWpArrivalIndices[rule.startWaypoint];
  const eEnd = exportedWpActionEndIndices[rule.endWaypoint];
  if (
    eStart === undefined || eEnd === undefined
    || eStart < 0 || eEnd < eStart || eEnd >= exportedSamples.length
  ) {
    return Number.POSITIVE_INFINITY;
  }
  for (let i = eStart; i <= eEnd; i += 1) {
    const d = Math.abs(perp(exportedSamples[i].x, exportedSamples[i].y));
    if (d > maxAbs) maxAbs = d;
  }
  return maxAbs;
}

/**
 * Exact 1-Lipschitz continuous rotated-footprint certification for `KeepInRegion` (`circle` or `rect`)
 * across BOTH C1 quadratic collocation intervals AND exported linear chords (including every stationary
 * turn, jiggle, and wait interval at single waypoints and stretch endpoints).
 * Returns signed violation upper bound `maxViolationM` (`<= 0` means strictly inside region) and `inconclusive`.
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
  const poseViolation = (x: number, y: number, h: number): number => {
    const co = Math.cos(h);
    const sn = Math.sin(h);
    let worst = Number.NEGATIVE_INFINITY;
    const sh = rule.shape;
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
  if (
    e0 === undefined || e1 === undefined
    || e0 < 0 || e1 < e0 || e1 >= exportedSamples.length
  ) {
    return { maxViolationM: Number.POSITIVE_INFINITY, inconclusive: true };
  }

  let bestLower = Number.NEGATIVE_INFINITY;
  let bestUpper = Number.NEGATIVE_INFINITY;
  let inconclusive = false;
  const PREC_M = 2e-5;

  for (const wn of [wStart, wEnd]) {
    const kArr = wpArrNode[wn];
    if (kArr !== undefined && collocationSamples[kArr]) {
      const s = collocationSamples[kArr];
      const v = poseViolation(s.x, s.y, s.h);
      if (v > bestLower) bestLower = v;
      if (v > bestUpper) bestUpper = v;
    }
  }

  // 1) C1 quadratic collocation intervals across [wStart, wEnd - 1]
  for (let s = wStart; s < wEnd; s += 1) {
    const k0 = segStartNode[s];
    const k1 = segEndNode[s];
    for (let k = k0; k < k1; k += 1) {
      const a = collocationSamples[k];
      const b = collocationSamples[k + 1];
      const dt = b.t - a.t;
      const vA = poseViolation(a.x, a.y, a.h);
      const vB = poseViolation(b.x, b.y, b.h);
      if (vA > bestLower) bestLower = vA;
      if (vB > bestLower) bestLower = vB;
      if (dt <= 1e-12) continue;
      const ax = (b.vx - a.vx) / dt;
      const ay = (b.vy - a.vy) / dt;
      const al = (b.omega - a.omega) / dt;

      const evalQuad = (ta: number, tb: number, depth: number) => {
        if (budget.remaining <= 0) {
          inconclusive = true;
          return;
        }
        budget.remaining -= 1;
        const tm = 0.5 * (ta + tb);
        const h = tb - ta;
        const px = a.x + a.vx * tm + 0.5 * ax * tm * tm;
        const py = a.y + a.vy * tm + 0.5 * ay * tm * tm;
        const ph = a.h + a.omega * tm + 0.5 * al * tm * tm;
        const vm = poseViolation(px, py, ph);
        if (vm > bestLower) bestLower = vm;
        const va = Math.hypot(a.vx + ax * ta, a.vy + ay * ta);
        const vb = Math.hypot(a.vx + ax * tb, a.vy + ay * tb);
        const wa = Math.abs(a.omega + al * ta);
        const wb = Math.abs(a.omega + al * tb);
        const halfDisp = (Math.max(va, vb) + rMaxVert * Math.max(wa, wb)) * (0.5 * h);
        const ub = vm + halfDisp;
        if (ub <= 0 && ub <= bestUpper) {
          if (ub > bestUpper) bestUpper = ub;
          return;
        }
        if (ub <= bestLower && ub <= bestUpper) return;
        if (ub <= 0) {
          if (ub > bestUpper) bestUpper = ub;
          return;
        }
        if (depth >= 14 || halfDisp <= PREC_M) {
          if (ub > bestUpper) bestUpper = ub;
          if (bestLower <= 0 && ub > 0) inconclusive = true;
          return;
        }
        evalQuad(ta, tm, depth + 1);
        evalQuad(tm, tb, depth + 1);
      };
      evalQuad(0, dt, 0);
    }
  }

  // 2) Exported linear chords from arrival of wStart through end of stationary actions at wEnd
  //    (covers single-waypoint turns/jiggles/waits AND stretch interior/terminal turns/jiggles!)
  {
    const s0 = exportedSamples[e0];
    const v0 = poseViolation(s0.x, s0.y, s0.headingRad);
    if (v0 > bestLower) bestLower = v0;
    if (v0 > bestUpper) bestUpper = v0;
  }
  for (let i = e0; i < e1; i += 1) {
    const a = exportedSamples[i];
    const b = exportedSamples[i + 1];
    const vA = poseViolation(a.x, a.y, a.headingRad);
    const vB = poseViolation(b.x, b.y, b.headingRad);
    if (vA > bestLower) bestLower = vA;
    if (vB > bestLower) bestLower = vB;
    const dh = wrapRadians(b.headingRad - a.headingRad);
    const chordLen = Math.hypot(b.x - a.x, b.y - a.y);

    const evalLin = (u0: number, u1: number, depth: number) => {
      if (budget.remaining <= 0) {
        inconclusive = true;
        return;
      }
      budget.remaining -= 1;
      const um = 0.5 * (u0 + u1);
      const du = u1 - u0;
      const mx = a.x + (b.x - a.x) * um;
      const my = a.y + (b.y - a.y) * um;
      const mh = a.headingRad + dh * um;
      const vm = poseViolation(mx, my, mh);
      if (vm > bestLower) bestLower = vm;
      const stepDisp = 0.5 * chordLen * du + 2 * rMaxVert * Math.sin(Math.min(Math.PI, Math.abs(dh) * du) * 0.25);
      const ub = vm + stepDisp;
      if (ub <= 0) {
        if (ub > bestUpper) bestUpper = ub;
        return;
      }
      if (ub <= bestLower && ub <= bestUpper) return;
      if (depth >= 12 || stepDisp <= PREC_M) {
        if (ub > bestUpper) bestUpper = ub;
        if (bestLower <= 0 && ub > 0) inconclusive = true;
        return;
      }
      evalLin(u0, um, depth + 1);
      evalLin(um, u1, depth + 1);
    };
    evalLin(0, 1, 0);
  }

  return { maxViolationM: Math.max(bestLower, bestUpper), inconclusive };
}
