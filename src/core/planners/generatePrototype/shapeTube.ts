import { bez, bezD, lerp, sample as sampleGeometry, type GeometryPoint, type SampledPath } from "../../math/geometry";
import type { ControlPoint, PathDoc, TrajectorySample, Waypoint } from "../../types";
import type { GenerateCurveDeviation, GenerateCurveSmoothing, GenerateSample } from "./types";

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
}

/**
 * Sample each drawn stretch using Bordeaux's authoritative geometry sampler (including quintic Hermite lifts)
 * and compute a conservative curve-to-polyline approximation bound `epsCurveM` per stretch by comparing
 * a 2x refined sampling against the polyline chords.
 */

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
const BOUNDED_G2_MIN_SPEED = 1e-6;
const BOUNDED_AUTO_FACTOR = 1 / 3;
const BOUNDED_MIN_HANDLE_M = 1e-4;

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

function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function applyDeltaNormalAccel(d: ControlPoint, dd: ControlPoint, deltaAn: number): ControlPoint {
  const s = Math.hypot(d.x, d.y);
  if (s <= BOUNDED_G2_MIN_SPEED) return dd;
  const tx = d.x / s, ty = d.y / s;
  const nx = -ty, ny = tx;
  return { x: dd.x + nx * deltaAn, y: dd.y + ny * deltaAn };
}

/**
 * Bounded-G2 geometry sampler for new-version paths (isolated in prototype; never alters legacy sample()).
 *
 * Replaces sample()'s unbounded 0.5*(kIn + kOut) with:
 * 1. h^2-weighted G2 joint curvature: kJoint = (sIn^2 * kIn + sOut^2 * kOut) / (sIn^2 + sOut^2),
 *    which reduces to 0.5*(kIn + kOut) when h_in == h_out and algebraically cancels (h_long/h_short)^2.
 * 2. Per-span geometric lift cap: each endpoint normal-acceleration shift |Delta a_n| <= (0.04 * L_span) / 0.01728,
 *    guaranteeing <= 0.08 * L_span combined quintic lift on every span even for extreme manual handles.
 * 3. Single continuous derivative guard (|d| > 1e-6), removing geometry.ts's speed^2 > 1e-9 curvature cliff.
 *
 * Exact G2 when both span caps overlap; smooth G1 and strictly bounded otherwise; bit-for-bit reversal-symmetric
 * and scale-invariant. Non-Bezier segments delegate to legacy sampleGeometry.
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

  // Per-segment endpoint normal-acceleration adjustments (endDeltaAn[s] = delta at end of seg s; startDeltaAn[s] = delta at start of seg s)
  const startDeltaAn = new Float64Array(segs);
  const endDeltaAn = new Float64Array(segs);
  const hasJointLift = new Uint8Array(segs);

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
    if (sIn <= BOUNDED_G2_MIN_SPEED || sOut <= BOUNDED_G2_MIN_SPEED) continue;

    const sIn2 = sIn * sIn;
    const sOut2 = sOut * sOut;
    const kIn = (dIn.x * ddIn.y - dIn.y * ddIn.x) / (sIn2 * sIn);
    const kOut = (dOut.x * ddOut.y - dOut.y * ddOut.x) / (sOut2 * sOut);

    // h^2-weighted G2 joint curvature
    const kJoint = (sIn2 * kIn + sOut2 * kOut) / (sIn2 + sOut2);

    const lIn = Math.hypot(pCur.x - pPrev.x, pCur.y - pPrev.y);
    const lOut = Math.hypot(pNext.x - pCur.x, pNext.y - pCur.y);
    const maxDaIn = (BOUNDED_G2_MAX_ENDPOINT_LIFT_FRAC * lIn) / QUINTIC_ENDPOINT_PEAK;
    const maxDaOut = (BOUNDED_G2_MAX_ENDPOINT_LIFT_FRAC * lOut) / QUINTIC_ENDPOINT_PEAK;

    const dkIn = maxDaIn / sIn2;
    const dkOut = maxDaOut / sOut2;
    const lo = Math.max(kIn - dkIn, kOut - dkOut);
    const hi = Math.min(kIn + dkIn, kOut + dkOut);

    let dAnIn: number;
    let dAnOut: number;
    if (lo <= hi) {
      const kSafe = clampNum(kJoint, lo, hi);
      dAnIn = (kSafe - kIn) * sIn2;
      dAnOut = (kSafe - kOut) * sOut2;
    } else {
      dAnIn = clampNum((kJoint - kIn) * sIn2, -maxDaIn, maxDaIn);
      dAnOut = clampNum((kJoint - kOut) * sOut2, -maxDaOut, maxDaOut);
    }

    endDeltaAn[i - 1] = dAnIn;
    startDeltaAn[i] = dAnOut;
    hasJointLift[i - 1] = 1;
    hasJointLift[i] = 1;
  }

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
        curv = speed > BOUNDED_G2_MIN_SPEED ? Math.abs(d.x * dd.y - d.y * dd.x) / (speed * speed * speed) : 0;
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
 * Purely 1-hop local automatic handles for bounded-G2 paths (no liftGuard, no neighbor cascade,
 * no split-mode state machine, no multi-waypoint coincident foldback OR-combination).
 *
 * Authored handles (`autoHandles?.[side] === undefined`) are never modified.
 * Each waypoint resolves its own unit-vector bisector (or stored authored/"length" direction) and
 * proportional handle length `(1/3) * L_side` independently.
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

  const nearestNonZeroLeg = (idx: number, dir: -1 | 1) => {
    for (let j = idx; j >= 0 && j < n - 1; j += dir) {
      const lv = legVec(j);
      if (lv.len > 1e-9) return lv;
    }
    return null;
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

    // Interior moving waypoint: strictly 1-hop local, per-waypoint flipFold only.
    w.linked = true;
    w.corner = false;
    const uInLeg = inLeg && inLeg.len > 1e-9 ? inLeg : nearestNonZeroLeg(i - 1, -1);
    const uOutLeg = outLeg && outLeg.len > 1e-9 ? outLeg : nearestNonZeroLeg(i, 1);

    // Tangent direction precedence: authored > "length" > unit-vector bisector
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
        // Pure per-waypoint 180-degree foldback orientation using ONLY this waypoint's own flipFold flag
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

export function buildDrawnPolylines(
  pathDoc: PathDoc,
  samplesPerSegment = 128,
  curveSmoothing: GenerateCurveSmoothing = "legacy",
): DrawnSegmentPolyline[] {
  const sampler = curveSmoothing === "bounded-g2" ? sampleBoundedG2 : sampleGeometry;
  const coarse = sampler(pathDoc.waypoints, samplesPerSegment, true);
  const fine = sampler(pathDoc.waypoints, samplesPerSegment * 2, true);
  const segCount = pathDoc.waypoints.length - 1;
  const coarseWpIdx = coarse.wpIdx ?? [];
  const fineWpIdx = fine.wpIdx ?? [];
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

    // Estimate chord error from exact midpoint samples of the 2x refined spline (Richardson factor + 2x safety)
    const f0 = fineWpIdx[s] ?? 0;
    const f1 = fineWpIdx[s + 1] ?? (fine.pts.length - 1);
    let maxMidErr = 0;
    const nEdges = pts.length - 1;
    for (let e = 0; e < nEdges; e += 1) {
      const midIdx = f0 + 2 * e + 1;
      if (midIdx >= f1) break;
      const mPt = fine.pts[midIdx];
      const a = pts[e];
      const b = pts[e + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-14 ? Math.max(0, Math.min(1, ((mPt.x - a.x) * dx + (mPt.y - a.y) * dy) / l2)) : 0;
      const qx = a.x + dx * t;
      const qy = a.y + dy * t;
      const err = Math.hypot(mPt.x - qx, mPt.y - qy);
      if (err > maxMidErr) maxMidErr = err;
    }
    // For smooth curves, midpoint sag is 3/4 of full chord sag -> (4/3)*maxMidErr, doubled for conservative safety
    const epsCurveM = maxMidErr * 2.7 + 1e-5;
    segments.push({ points: pts, epsCurveM });
  }
  return segments;
}

/** Closest point on a polyline within index window [loIdx, hiIdx]. */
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
    return { x: q.x, y: q.y, d2: ex * ex + ey * ey, idx: lo, tx: q.tx, ty: q.ty, nx: q.nx, ny: q.ny };
  }
  let bestD2 = Number.POSITIVE_INFINITY;
  let bestX = poly[lo].x;
  let bestY = poly[lo].y;
  let bestIdx = lo;
  let bestTx = poly[lo].tx;
  let bestTy = poly[lo].ty;
  for (let i = lo; i < hi; i += 1) {
    const a = poly[i];
    const b = poly[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 1e-14 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2)) : 0;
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
  return { x: bestX, y: bestY, d2: bestD2, idx: bestIdx, tx: bestTx, ty: bestTy, nx: -bestTy, ny: bestTx };
}

export interface AdaptiveIntervalBound {
  lowerM: number;
  upperM: number;
  inconclusive: boolean;
}

/**
 * Adaptive interval subdivision with conservative mathematical upper bound on
 * `sup_{tau in [0, dt]} dist(p(tau), C)` for a constant-acceleration quadratic segment
 * `p(tau) = p0 + v0*tau + 0.5*a*tau^2`.
 *
 * On any subinterval `[ta, tb]` of duration `h = tb - ta` centered at `tm = 0.5*(ta+tb)`:
 *   `||p(t) - p(tm)|| <= ||v(tm)||*(h/2) + ||a||*(h^2/8)`
 * By triangle inequality, for every `t in [ta, tb]`:
 *   `d(p(t), C) <= d(p(tm), poly) + epsCurveM + ||v(tm)||*(h/2) + ||a||*(h^2/8)`.
 *
 * Subdivides whenever an interval's upper bound exceeds `max(bestLower + precM, limitM)`.
 * Exhausting the budget or depth limit marks `inconclusive: true` (never false pass).
 */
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
    const vx = vx0 + ax * tau;
    const vy = vy0 + ay * tau;
    const cl = closestOnPolyline(poly, px, py, 0, lastPoly);
    return { d: Math.sqrt(cl.d2), idx: cl.idx, vMag: Math.hypot(vx, vy) };
  };

  interface SubBox { ta: number; tb: number; ub: number; depth: number; pIdx: number }
  const evStart = evalFull(0);
  const evEnd = evalFull(dt);
  const dStart = evStart.d;
  const dEnd = evEnd.d;
  let bestLower = Math.max(knownLowerM, Math.max(dStart, dEnd) - epsCurveM);

  // Certified local-window upper bound: dist(p, poly[lo..hi]) >= dist(p, poly) always, so ub is
  // mathematically rigorous; whenever dLocal could tighten bestLower or exceed limitM, evaluate full poly.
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
      // Only run full scan when local distance could raise bestLower or threaten limitM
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
    // Exact O(h^2) convex-edge upper bound: for any single polyline edge E subset of poly,
    // d(., E) is convex and 1-Lipschitz, and ||Q(t) - chord(t)|| <= 0.125 * aMag * h^2.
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
  // Fast prune if entire interval is already below the running lower bound (+ precision)
  if (root.ub <= bestLower + precM) {
    return { lowerM: Math.max(0, Math.max(dStart, dEnd) - epsCurveM), upperM: root.ub, inconclusive: false };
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

    // Resolved if within precision of the best observed lower bound (globally or locally)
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
  wpNode: readonly number[],
  segments: readonly DrawnSegmentPolyline[],
  segLimits?: readonly (number | null)[],
  exportedSamples?: readonly TrajectorySample[],
  exportedWpIndices?: readonly number[],
): GenerateCurveDeviation {
  let maxFwdM = 0;
  let maxRevM = 0;
  const perSegmentFwdM: number[] = [];
  const perSegmentFwdLowerM: number[] = [];
  const perSegmentRevM: number[] = [];
  const perSegmentEpsCurveM: number[] = [];
  const perSegmentInconclusive: boolean[] = [];

  for (let s = 0; s < segments.length; s += 1) {
    const { points: poly, epsCurveM } = segments[s];
    const k0 = wpNode[s];
    const k1 = wpNode[s + 1];
    const lim = segLimits?.[s] ?? undefined;
    const limNum = lim !== null && lim !== undefined && Number.isFinite(lim)
      ? (lim === 0 ? 0.003 : lim)
      : undefined;

    let segFwdUpper = 0;
    let segFwdLower = 0;
    let segInconclusive = false;
    const denseGen: DrawnPolylinePoint[] = [];

    // Seed segFwdLower from collocation nodes + midpoints first so non-binding intervals prune in 1 eval
    for (let k = k0; k <= k1; k += 1) {
      const p = collocationSamples[k];
      const d = Math.sqrt(closestOnPolyline(poly, p.x, p.y, 0, poly.length - 1).d2);
      if (d - epsCurveM > segFwdLower) segFwdLower = d - epsCurveM;
    }

    for (let k = k0; k < k1; k += 1) {
      const a = collocationSamples[k];
      const b = collocationSamples[k + 1];
      const dt = b.t - a.t;
      if (dt <= 1e-12) continue;
      const ax = (b.vx - a.vx) / dt;
      const ay = (b.vy - a.vy) / dt;

      const bound = certifyQuadraticIntervalToPolyline(
        a.x, a.y, a.vx, a.vy, ax, ay, dt, poly, epsCurveM, limNum, 2e-4, 2048, segFwdLower,
      );
      if (bound.upperM > segFwdUpper) segFwdUpper = bound.upperM;
      if (bound.lowerM > segFwdLower) segFwdLower = bound.lowerM;
      if (bound.inconclusive) segInconclusive = true;

      for (let m = 0; m < 8; m += 1) {
        const tau = (dt * m) / 8;
        denseGen.push({
          x: a.x + a.vx * tau + 0.5 * ax * tau * tau,
          y: a.y + a.vy * tau + 0.5 * ay * tau * tau,
          s: 0, tx: 1, ty: 0, nx: 0, ny: 1,
        });
      }
    }
    const endNode = collocationSamples[k1];
    denseGen.push({ x: endNode.x, y: endNode.y, s: 0, tx: 1, ty: 0, nx: 0, ny: 1 });

    // Also certify exported piecewise-linear chords (which is what the robot actually interpolates!)
    if (exportedSamples && exportedWpIndices && exportedWpIndices.length > s + 1) {
      const e0 = exportedWpIndices[s];
      const e1 = exportedWpIndices[s + 1];
      for (let i = e0; i < e1; i += 1) {
        const pA = exportedSamples[i];
        const pB = exportedSamples[i + 1];
        const dx = pB.x - pA.x;
        const dy = pB.y - pA.y;
        const chordLen = Math.hypot(dx, dy);
        if (chordLen <= 1e-12) continue;
        // Fast triangle-inequality screen before calling full adaptive branch-and-bound
        const mx = 0.5 * (pA.x + pB.x);
        const my = 0.5 * (pA.y + pB.y);
        const dMid = Math.sqrt(closestOnPolyline(poly, mx, my, 0, poly.length - 1).d2);
        const quickUb = dMid + epsCurveM + 0.5 * chordLen;
        if (quickUb <= segFwdLower + 2e-4) {
          if (quickUb > segFwdUpper) segFwdUpper = quickUb;
          continue;
        }
        const bLin = certifyQuadraticIntervalToPolyline(
          pA.x, pA.y, dx, dy, 0, 0, 1.0, poly, epsCurveM, limNum, 2e-4, 128, segFwdLower,
        );
        if (bLin.upperM > segFwdUpper) segFwdUpper = bLin.upperM;
        if (bLin.lowerM > segFwdLower) segFwdLower = bLin.lowerM;
        if (bLin.inconclusive) segInconclusive = true;
      }
    }

    // Per-stretch reverse deviation upper bound: every point on stretch s of the drawn curve
    // is within (dist(midpoint, denseGen) + halfEdgeLen + epsCurveM) of the generated stretch s.
    let segRevUpper = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const q = poly[i];
      const d = Math.sqrt(closestOnPolyline(denseGen, q.x, q.y, 0, denseGen.length - 1).d2);
      if (d + epsCurveM > segRevUpper) segRevUpper = d + epsCurveM;
      if (i + 1 < poly.length) {
        const qn = poly[i + 1];
        const halfEdge = 0.5 * Math.hypot(qn.x - q.x, qn.y - q.y);
        const mx = 0.5 * (q.x + qn.x);
        const my = 0.5 * (q.y + qn.y);
        const dm = Math.sqrt(closestOnPolyline(denseGen, mx, my, 0, denseGen.length - 1).d2);
        const revEdgeUb = dm + halfEdge + epsCurveM;
        if (revEdgeUb > segRevUpper) segRevUpper = revEdgeUb;
      }
    }

    perSegmentFwdM.push(segFwdUpper);
    perSegmentFwdLowerM.push(segFwdLower);
    perSegmentRevM.push(segRevUpper);
    perSegmentEpsCurveM.push(epsCurveM);
    perSegmentInconclusive.push(segInconclusive);
    if (segFwdUpper > maxFwdM) maxFwdM = segFwdUpper;
    if (segRevUpper > maxRevM) maxRevM = segRevUpper;
  }

  return {
    maxFwdM,
    maxRevM,
    maxBidirM: Math.max(maxFwdM, maxRevM),
    perSegmentFwdM,
    perSegmentFwdLowerM,
    perSegmentRevM,
    perSegmentEpsCurveM,
    perSegmentInconclusive,
  };
}
