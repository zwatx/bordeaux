import { wrapRadians } from "../../math/angles";
import type { ConstraintRange, PathDoc, RotationDirection } from "../../types";
import type { DrawnSegmentPolyline } from "./geometry";
import type { CompiledHeadingPlan } from "./heading";
import type { ResolvedPhysics } from "./physics";
import type { AimPartAtPointRule, KeepPartNearPointRule } from "./types";
import { MAX_COLLOCATION_NODES, type PreflightError } from "./validation";

const DEG = Math.PI / 180;
const KNOT_EPS = 1e-4;
const CONFLICT_DIST_M = 1e-3;
const CONFLICT_ANGLE_RAD = 2 * DEG;

export interface SegArcProfile {
  /** Monotone segment time fractions in [0, 1]. */
  uT: number[];
  /** Cumulative moving arc length (meters) within segment s at each uT. */
  sM: number[];
}

export interface ResolvedTargetAnchor {
  targetIndex: number;
  segment: number;
  /** Time fraction in [0, 1] along segment s where this arc-length anchor falls. */
  u: number;
  f: number;
  sM: number;
  rad: number;
  rotDir?: RotationDirection;
  isDynamic: boolean;
  /** Whether this target currently falls on a segment whose active heading law is `"targets"`. */
  active: boolean;
}

export interface ResolvedRangeSpan {
  rangeIndex: number;
  f0: number;
  f1: number;
  s0M: number;
  s1M: number;
  seg0: number;
  /** Time fraction in [0, 1] along seg0 where s0M falls. */
  u0: number;
  seg1: number;
  /** Time fraction in [0, 1] along seg1 where s1M falls. */
  u1: number;
  range: ConstraintRange;
  isDynamic: boolean;
}

export interface CollocationMesh {
  segCount: number;
  nNodes: number;
  nIntervals: number;
  intervalsPerSeg: number[];
  /** Inclusive start collocation node of segment `s`. */
  segStartNode: number[];
  /** Inclusive end collocation node of segment `s`. */
  segEndNode: number[];
  /** Arrival collocation node of waypoint `w`. */
  wpArrNode: number[];
  /** Departure collocation node of waypoint `w` (`wpArrNode[w] + 1` at a stationary heading break). */
  wpDepNode: number[];
  /** Per-interval start node (`intNode1[e] === intNode0[e] + 1`). */
  intNode0: Int32Array;
  /** Per-interval end node. */
  intNode1: Int32Array;
  /** Segment index owning interval `e`. */
  intSeg: Int32Array;
  /** Fraction of segment `s` duration carried by interval `e` (`sum_{e in s} intDtFrac[e] = 1`). */
  intDtFrac: Float64Array;
  /** Segment index associated with each node `k` (for arrival/interior nodes; departure seam nodes use outgoing seg). */
  nodeSeg: Int32Array;
  /** Normalized `[0, 1]` local fraction along `nodeSeg[k]` for each node `k`. */
  nodeU: Float64Array;
  /** Minimum allowable segment duration `T[s]` (seconds). */
  segMinT: Float64Array;
  /** Active `RotationTarget` headings pinned at exact collocation nodes. */
  targetNodeHeadings: Map<number, { rad: number; rotDir?: RotationDirection }>;
  /** Per-node linear speed limit (m/s) after applying `path.ranges`. */
  nodeVLim: Float64Array;
  /** Per-node angular speed limit (rad/s) after applying `path.ranges`. */
  nodeWLim: Float64Array;
  /** Per-interval tangential accel limit (m/s^2) after applying `path.ranges`. */
  intATanPos: Float64Array;
  /** Per-interval tangential decel limit (m/s^2) after applying `path.ranges`. */
  intATanNeg: Float64Array;
  /** Per-interval angular accel limit (rad/s^2) after applying `path.ranges`. */
  intAlphaLim: Float64Array;
  /** True if any active `dist`/`param` range or `RotationTarget` depends on moving-path arc length. */
  hasDynamicAnchors: boolean;
  /** Snapshot of resolved dynamic target & range anchors for outer remapping convergence checks. */
  resolvedTargets: ResolvedTargetAnchor[];
  resolvedRanges: ResolvedRangeSpan[];
}

function evalArcProfile(profile: SegArcProfile | undefined, segLenM: number, uT: number): number {
  const u = Math.max(0, Math.min(1, uT));
  if (!profile || profile.uT.length < 2) return u * segLenM;
  const n = profile.uT.length;
  if (u <= profile.uT[0]) return profile.sM[0];
  if (u >= profile.uT[n - 1]) return profile.sM[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (profile.uT[mid] <= u) lo = mid;
    else hi = mid;
  }
  const span = Math.max(1e-12, profile.uT[hi] - profile.uT[lo]);
  const frac = (u - profile.uT[lo]) / span;
  return profile.sM[lo] + (profile.sM[hi] - profile.sM[lo]) * frac;
}

function invertArcProfile(profile: SegArcProfile | undefined, segLenM: number, sLocal: number): number {
  const s = Math.max(0, Math.min(segLenM, sLocal));
  if (!profile || profile.sM.length < 2) return segLenM > 1e-9 ? s / segLenM : 0;
  const n = profile.sM.length;
  if (s <= profile.sM[0]) return profile.uT[0];
  if (s >= profile.sM[n - 1]) return profile.uT[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (profile.sM[mid] <= s) lo = mid;
    else hi = mid;
  }
  const span = Math.max(1e-12, profile.sM[hi] - profile.sM[lo]);
  const frac = (s - profile.sM[lo]) / span;
  return profile.uT[lo] + (profile.uT[hi] - profile.uT[lo]) * frac;
}

function locateArcLength(
  sM: number,
  segLengthsM: readonly number[],
  totalLenM: number,
  segArcProfiles?: readonly SegArcProfile[],
): { segment: number; u: number; f: number } {
  const segCount = segLengthsM.length;
  const clamped = Math.max(0, Math.min(totalLenM, sM));
  let acc = 0;
  for (let s = 0; s < segCount; s += 1) {
    const sl = segLengthsM[s];
    if (clamped <= acc + sl + 1e-12 || s === segCount - 1) {
      const sLocal = Math.max(0, Math.min(sl, clamped - acc));
      const u = invertArcProfile(segArcProfiles?.[s], sl, sLocal);
      return { segment: s, u, f: totalLenM > 1e-9 ? clamped / totalLenM : 0 };
    }
    acc += sl;
  }
  return { segment: segCount - 1, u: 1, f: 1 };
}

function locateWpAnchor(
  wRaw: number | undefined,
  tRaw: number | undefined,
  segLengthsM: readonly number[],
  totalLenM: number,
  fallbackWp: number,
  segArcProfiles?: readonly SegArcProfile[],
): { segment: number; u: number; f: number; sM: number } {
  const segCount = segLengthsM.length;
  const wpCount = segCount + 1;
  let seg: number;
  let uArc: number;
  if (tRaw === undefined || tRaw === null) {
    const wp = Math.max(0, Math.min(wpCount - 1, Math.round(wRaw ?? fallbackWp)));
    if (wp >= segCount) {
      seg = segCount - 1;
      uArc = 1;
    } else {
      seg = wp;
      uArc = 0;
    }
  } else {
    seg = Math.max(0, Math.min(segCount - 1, Math.round(wRaw ?? fallbackWp)));
    uArc = Math.max(0, Math.min(1, tRaw));
  }
  let sM = 0;
  for (let i = 0; i < seg; i += 1) sM += segLengthsM[i];
  const sLocal = segLengthsM[seg] * uArc;
  sM += sLocal;
  const uTime = invertArcProfile(segArcProfiles?.[seg], segLengthsM[seg], sLocal);
  return { segment: seg, u: uTime, f: totalLenM > 1e-9 ? sM / totalLenM : 0, sM };
}

/**
 * Resolve `path.targets` and `path.ranges` against current per-segment moving-path arc lengths,
 * detect conflicting heading targets, insert exact collocation knots at every boundary, and
 * allocate coincident heading-break seam node pairs `(wpArrNode[w], wpDepNode[w])`.
 */
export function buildCollocationMesh(
  pathDoc: PathDoc,
  phys: ResolvedPhysics,
  headingPlan: CompiledHeadingPlan,
  polylines: readonly DrawnSegmentPolyline[],
  segLengthsM: readonly number[],
  baseIntervalsOpt: number | undefined,
  segDrawnLaneLimit: readonly (number | null)[],
  pointRules: readonly KeepPartNearPointRule[],
  aimRules: readonly AimPartAtPointRule[],
  respectRanges: boolean,
  segArcProfiles?: readonly SegArcProfile[],
): { mesh?: CollocationMesh; error?: PreflightError } {
  const segCount = pathDoc.waypoints.length - 1;
  const totalLenM = Math.max(1e-9, segLengthsM.reduce((a, b) => a + b, 0));
  const rev = headingPlan.revRad;

  // 1) Resolve ALL RotationTargets (retain inactive dynamic targets too so remapping detects activation changes!)
  const resolvedTargets: ResolvedTargetAnchor[] = [];
  const rawTargets = Array.isArray(pathDoc.targets) ? pathDoc.targets : [];
  for (let ti = 0; ti < rawTargets.length; ti += 1) {
    const tgt = rawTargets[ti];
    if (!tgt || !Number.isFinite(tgt.deg)) continue;
    let loc: { segment: number; u: number; f: number; sM: number };
    let isDynamic = false;
    if (tgt.anchor === "wp") {
      loc = locateWpAnchor(tgt.w, tgt.t, segLengthsM, totalLenM, 0, segArcProfiles);
      isDynamic = tgt.t !== undefined && tgt.t !== null;
    } else if (tgt.anchor === "dist") {
      const sReq = tgt.d !== undefined ? tgt.d : tgt.f * totalLenM;
      const p = locateArcLength(sReq, segLengthsM, totalLenM, segArcProfiles);
      loc = { ...p, sM: Math.max(0, Math.min(totalLenM, sReq)) };
      isDynamic = true;
    } else {
      const fReq = Math.max(0, Math.min(1, tgt.f));
      const sReq = fReq * totalLenM;
      const p = locateArcLength(sReq, segLengthsM, totalLenM, segArcProfiles);
      loc = { ...p, sM: sReq };
      isDynamic = true;
    }
    // Only constrain segments whose active law is "targets" (matches pathRanges.ts)
    const activeHere = headingPlan.segTargetsActive[loc.segment]
      || (loc.u <= KNOT_EPS && loc.segment > 0 && headingPlan.segTargetsActive[loc.segment - 1])
      || (loc.u >= 1 - KNOT_EPS && loc.segment + 1 < segCount && headingPlan.segTargetsActive[loc.segment + 1]);
    resolvedTargets.push({
      targetIndex: ti,
      segment: loc.segment,
      u: loc.u,
      f: loc.f,
      sM: loc.sM,
      rad: tgt.deg * DEG + rev,
      rotDir: tgt.rotationDirection,
      isDynamic,
      active: activeHere,
    });
  }

  const activeTargets = resolvedTargets.filter((t) => t.active);

  // Check for conflicting active targets (coincident targets with different headings, or target conflicting with fixed waypoint heading,
  // or directed cw/ccw anchor with zero distance span from predecessor)
  const sortedTargets = [...activeTargets].sort((a, b) => a.sM - b.sM);
  for (let i = 0; i < sortedTargets.length; i += 1) {
    const a = sortedTargets[i];
    // Conflict against another target within 1 mm
    for (let j = i + 1; j < sortedTargets.length; j += 1) {
      const b = sortedTargets[j];
      if (b.sM - a.sM > CONFLICT_DIST_M) break;
      const diff = Math.abs(wrapRadians(b.rad - a.rad));
      if (diff > CONFLICT_ANGLE_RAD) {
        return {
          error: {
            failureKind: "infeasible-rules",
            reason: `Conflicting rotation targets #${a.targetIndex + 1} and #${b.targetIndex + 1} at s = ${a.sM.toFixed(3)} m differ by ${(diff / DEG).toFixed(1)} deg.`,
          },
        };
      }
      if (b.rotDir === "cw" || b.rotDir === "ccw") {
        return {
          error: {
            failureKind: "infeasible-rules",
            reason: `Directed rotation target #${b.targetIndex + 1} (${b.rotDir}) needs distance from the previous heading anchor; use a stopped turn for an in-place rotation.`,
          },
        };
      }
    }
    // Conflict against a fixed waypoint arrival/departure heading within 1 mm
    let wpS = 0;
    for (let w = 0; w <= segCount; w += 1) {
      if (Math.abs(a.sM - wpS) <= CONFLICT_DIST_M) {
        const wSpec = headingPlan.waypoints[w];
        // Determine whether this boundary target binds to arrival or departure at a stationary break
        const bindsToArrival = !wSpec.hasStationaryHeadingBreak
          || (w > 0 && headingPlan.segTargetsActive[w - 1]);
        if (bindsToArrival && wSpec.arrFixHeading) {
          const diff = Math.abs(wrapRadians(a.rad - wSpec.arrHeadingRad));
          if (diff > CONFLICT_ANGLE_RAD) {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `Rotation target #${a.targetIndex + 1} conflicts with fixed heading at Waypoint ${w + 1} (diff ${(diff / DEG).toFixed(1)} deg).`,
                conflictWaypoint: w,
              },
            };
          }
          if (a.rotDir === "cw" || a.rotDir === "ccw") {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `Directed rotation target #${a.targetIndex + 1} (${a.rotDir}) coincides with Waypoint ${w + 1}; use a stopped turn for an in-place rotation.`,
                conflictWaypoint: w,
              },
            };
          }
        } else if (!bindsToArrival && wSpec.hasStationaryHeadingBreak && wSpec.depFixHeading) {
          const diff = Math.abs(wrapRadians(a.rad - wSpec.depHeadingRad));
          if (diff > CONFLICT_ANGLE_RAD) {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `Rotation target #${a.targetIndex + 1} conflicts with departure heading at Waypoint ${w + 1} (diff ${(diff / DEG).toFixed(1)} deg).`,
                conflictWaypoint: w,
              },
            };
          }
          if (a.rotDir === "cw" || a.rotDir === "ccw") {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `Directed rotation target #${a.targetIndex + 1} (${a.rotDir}) coincides with Waypoint ${w + 1}; use a stopped turn for an in-place rotation.`,
                conflictWaypoint: w,
              },
            };
          }
        }
      }
      if (w < segCount) wpS += segLengthsM[w];
    }
  }

  // Also check zero-length moving segments with directed waypoint heading change
  for (let s = 0; s < segCount; s += 1) {
    const wNext = headingPlan.waypoints[s + 1];
    if ((wNext.arrRotDir === "cw" || wNext.arrRotDir === "ccw") && segLengthsM[s] <= 1e-6) {
      return {
        error: {
          failureKind: "infeasible-rules",
          reason: `Directed moving turn at Waypoint ${s + 2} (${wNext.arrRotDir}) requires positive travel distance on segment ${s + 1}.`,
          conflictSegment: s,
        },
      };
    }
  }

  // 2) Resolve ConstraintRanges
  const resolvedRanges: ResolvedRangeSpan[] = [];
  if (respectRanges && Array.isArray(pathDoc.ranges) && phys.physicsMode === "bordeaux") {
    for (let ri = 0; ri < pathDoc.ranges.length; ri += 1) {
      const rg = pathDoc.ranges[ri];
      let p0: { segment: number; u: number; f: number; sM: number };
      let p1: { segment: number; u: number; f: number; sM: number };
      let isDynamic = false;
      if (rg.anchor === "wp") {
        p0 = locateWpAnchor(rg.w0, rg.t0, segLengthsM, totalLenM, 0, segArcProfiles);
        p1 = locateWpAnchor(rg.w1, rg.t1, segLengthsM, totalLenM, segCount, segArcProfiles);
        isDynamic = (rg.t0 !== undefined && rg.t0 !== null) || (rg.t1 !== undefined && rg.t1 !== null);
      } else if (rg.anchor === "dist") {
        const s0 = Math.max(0, Math.min(totalLenM, rg.d0 ?? rg.f0 * totalLenM));
        const s1 = Math.max(0, Math.min(totalLenM, rg.d1 ?? rg.f1 * totalLenM));
        const a = locateArcLength(s0, segLengthsM, totalLenM, segArcProfiles);
        const b = locateArcLength(s1, segLengthsM, totalLenM, segArcProfiles);
        p0 = { ...a, sM: s0 };
        p1 = { ...b, sM: s1 };
        isDynamic = true;
      } else {
        const f0 = Math.max(0, Math.min(1, rg.f0));
        const f1 = Math.max(0, Math.min(1, rg.f1));
        const s0 = f0 * totalLenM;
        const s1 = f1 * totalLenM;
        const a = locateArcLength(s0, segLengthsM, totalLenM, segArcProfiles);
        const b = locateArcLength(s1, segLengthsM, totalLenM, segArcProfiles);
        p0 = { ...a, sM: s0 };
        p1 = { ...b, sM: s1 };
        isDynamic = true;
      }
      if (p0.sM > p1.sM) {
        const tmp = p0;
        p0 = p1;
        p1 = tmp;
      }
      // Guard pad (6 mm) on dynamic speed-limited zones so tiny (< 3 mm) remapping residuals
      // never leave a single dense sample straddling an uncapped boundary tick.
      const padM = isDynamic && (rg.maxVel !== undefined || rg.maxAngVel !== undefined) ? 0.006 : 0;
      const s0Pad = Math.max(0, p0.sM - padM);
      const s1Pad = Math.min(totalLenM, p1.sM + padM);
      const loc0 = padM > 0 ? locateArcLength(s0Pad, segLengthsM, totalLenM, segArcProfiles) : p0;
      const loc1 = padM > 0 ? locateArcLength(s1Pad, segLengthsM, totalLenM, segArcProfiles) : p1;
      resolvedRanges.push({
        rangeIndex: ri,
        f0: loc0.f,
        f1: loc1.f,
        s0M: s0Pad,
        s1M: s1Pad,
        seg0: loc0.segment,
        u0: loc0.u,
        seg1: loc1.segment,
        u1: loc1.u,
        range: rg,
        isDynamic,
      });
    }
  }

  // 3) Choose base intervals per segment and insert exact interior knots for targets & range boundaries
  const baseInts = baseIntervalsOpt ?? 20;
  const hardJerkActive = phys.hardMaxJerkMps3 > 0 || phys.hardMaxAngJerkRadps3 > 0;
  const segKnots: number[][] = [];
  const segMinT = new Float64Array(segCount);

  for (let s = 0; s < segCount; s += 1) {
    const sLen = segLengthsM[s];
    const hasPointRule = pointRules.some((pr) => pr.startWaypoint <= s && (pr.endWaypoint ?? pr.startWaypoint) >= s + 1);
    const hasAimRule = aimRules.some((ar) => ar.startWaypoint <= s && ar.endWaypoint >= s + 1);
    let m = baseInts;
    if (headingPlan.segTangent[s]) m = Math.max(m, 10);
    if (segDrawnLaneLimit[s] === 0) m = Math.max(m, 28);
    if (sLen > 6.0) m = Math.max(m, Math.min(36, Math.ceil(sLen * 4)));
    if (hasAimRule) m = Math.max(m, 28);
    if (hasPointRule) m = Math.max(m, 24);
    if (hardJerkActive) {
      // Size collocation intervals so dt <= 19.5 ms (sub = 1), matching addJerkDiagnostics directly
      const estT = Math.max(0.35, sLen / Math.max(0.5, 0.55 * phys.vLim) + 0.55);
      m = Math.max(m, Math.min(140, Math.ceil(estT / 0.015)));
    }
    if (!hasPointRule && !hardJerkActive && phys.physicsMode === "bordeaux" && sLen < 0.45) {
      const dH = Math.abs(wrapRadians((pathDoc.waypoints[s + 1].theta - pathDoc.waypoints[s].theta) * DEG));
      const shortCap = Math.max(6, Math.ceil(sLen / 0.022), Math.ceil(dH / 0.15));
      m = Math.min(m, shortCap);
    }

    // Collect exact forced interior fractions in (0, 1):
    // Keep ALL distinct mandatory target knots (down to 1e-6) so nearby targets never overwrite each other;
    // deduplicate range boundary knots within 1e-3 against targets and other range boundaries.
    const targetForced: number[] = [];
    for (const t of activeTargets) {
      if (t.segment === s && t.u > KNOT_EPS && t.u < 1 - KNOT_EPS) targetForced.push(t.u);
    }
    targetForced.sort((a, b) => a - b);
    const dedupTargets: number[] = [];
    for (const f of targetForced) {
      if (dedupTargets.length === 0 || f - dedupTargets[dedupTargets.length - 1] > 1e-6) {
        dedupTargets.push(f);
      }
    }

    const rangeForced: number[] = [];
    for (const rg of resolvedRanges) {
      if (rg.seg0 === s && rg.u0 > KNOT_EPS && rg.u0 < 1 - KNOT_EPS) rangeForced.push(rg.u0);
      if (rg.seg1 === s && rg.u1 > KNOT_EPS && rg.u1 < 1 - KNOT_EPS) rangeForced.push(rg.u1);
    }
    // Insert a short initial ramp interval after any non-terminal jiggle so the outgoing departure
    // seam stays well within Bordeaux's canonical finite-difference curvature/force limits.
    if (phys.physicsMode === "bordeaux" && pathDoc.waypoints[s]?.jiggle) {
      rangeForced.push(Math.min(0.045, 0.5 / m));
    }
    rangeForced.sort((a, b) => a - b);
    const dedupForced: number[] = [...dedupTargets];
    for (const f of rangeForced) {
      if (!dedupForced.some((existing) => Math.abs(existing - f) <= 1e-3)) {
        dedupForced.push(f);
      }
    }
    dedupForced.sort((a, b) => a - b);

    const knots: number[] = [0];
    const minSnap = Math.min(0.35 / m, 0.015);
    for (let j = 1; j < m; j += 1) {
      const u = j / m;
      if (dedupForced.some((f) => Math.abs(f - u) < minSnap)) continue;
      knots.push(u);
    }
    for (const f of dedupForced) knots.push(f);
    knots.push(1);
    knots.sort((a, b) => a - b);
    segKnots.push(knots);

    const polyPts = polylines[s].points;
    const drawnLen = polyPts.length >= 2 ? polyPts[polyPts.length - 1].s - polyPts[0].s : sLen;
    segMinT[s] = Math.min(0.03, Math.max(0.005, (0.45 * Math.min(sLen, drawnLen)) / Math.max(0.5, phys.vLim)));
  }

  // 4) Allocate nodes with coincident heading-break seam pairs
  const wpArrNode: number[] = new Array(segCount + 1);
  const wpDepNode: number[] = new Array(segCount + 1);
  const segStartNode: number[] = new Array(segCount);
  const segEndNode: number[] = new Array(segCount);
  const intervalsPerSeg: number[] = new Array(segCount);

  let cursor = 0;
  wpArrNode[0] = cursor;
  if (headingPlan.waypoints[0].hasStationaryHeadingBreak) {
    cursor += 1;
    wpDepNode[0] = cursor;
  } else {
    wpDepNode[0] = cursor;
  }

  let totalIntervals = 0;
  for (let s = 0; s < segCount; s += 1) {
    segStartNode[s] = wpDepNode[s];
    const m = segKnots[s].length - 1;
    intervalsPerSeg[s] = m;
    totalIntervals += m;
    cursor += m;
    segEndNode[s] = cursor;
    wpArrNode[s + 1] = cursor;
    if (s + 1 < segCount && headingPlan.waypoints[s + 1].hasStationaryHeadingBreak) {
      cursor += 1;
      wpDepNode[s + 1] = cursor;
    } else {
      wpDepNode[s + 1] = cursor;
    }
  }
  const nNodes = cursor + 1;
  if (nNodes > MAX_COLLOCATION_NODES) {
    return {
      error: {
        failureKind: "unsupported",
        reason: `Path requires ${nNodes} collocation nodes, exceeding the limit of ${MAX_COLLOCATION_NODES}.`,
      },
    };
  }

  const intNode0 = new Int32Array(totalIntervals);
  const intNode1 = new Int32Array(totalIntervals);
  const intSeg = new Int32Array(totalIntervals);
  const intDtFrac = new Float64Array(totalIntervals);
  const nodeSeg = new Int32Array(nNodes);
  const nodeU = new Float64Array(nNodes);

  nodeSeg[wpArrNode[0]] = 0;
  nodeU[wpArrNode[0]] = 0;
  let eIdx = 0;
  for (let s = 0; s < segCount; s += 1) {
    const knots = segKnots[s];
    const k0 = segStartNode[s];
    for (let j = 0; j < knots.length; j += 1) {
      const k = k0 + j;
      nodeSeg[k] = s;
      nodeU[k] = knots[j];
      if (j + 1 < knots.length) {
        intNode0[eIdx] = k;
        intNode1[eIdx] = k + 1;
        intSeg[eIdx] = s;
        intDtFrac[eIdx] = knots[j + 1] - knots[j];
        eIdx += 1;
      }
    }
  }

  // 5) Map active RotationTargets onto exact collocation nodes (resolving stationary break seams & rejecting conflicts)
  const targetNodeHeadings = new Map<number, { rad: number; rotDir?: RotationDirection }>();
  const NODE_CONFLICT_RAD = 0.1 * DEG;
  for (const tgt of activeTargets) {
    let k: number;
    if (tgt.u <= KNOT_EPS) {
      const w = tgt.segment;
      if (w > 0 && wpArrNode[w] !== wpDepNode[w] && headingPlan.segTargetsActive[w - 1]) {
        k = wpArrNode[w];
      } else {
        k = wpDepNode[w];
      }
    } else if (tgt.u >= 1 - KNOT_EPS) {
      const w = tgt.segment + 1;
      if (headingPlan.segTargetsActive[tgt.segment]) {
        k = wpArrNode[w];
      } else if (w < segCount && headingPlan.segTargetsActive[w]) {
        k = wpDepNode[w];
      } else {
        k = wpArrNode[w];
      }
    } else {
      const knots = segKnots[tgt.segment];
      let bestJ = 0;
      let bestDiff = Number.POSITIVE_INFINITY;
      for (let j = 0; j < knots.length; j += 1) {
        const d = Math.abs(knots[j] - tgt.u);
        if (d < bestDiff) {
          bestDiff = d;
          bestJ = j;
        }
      }
      k = segStartNode[tgt.segment] + bestJ;
    }

    // Reject conflicting fixed waypoint heading at this exact node rather than silently skipping
    for (let w = 0; w <= segCount; w += 1) {
      const wSpec = headingPlan.waypoints[w];
      if (k === wpArrNode[w] && wSpec.arrFixHeading) {
        const diff = Math.abs(wrapRadians(tgt.rad - wSpec.arrHeadingRad));
        if (diff > NODE_CONFLICT_RAD || (tgt.rotDir && wSpec.arrRotDir && tgt.rotDir !== wSpec.arrRotDir)) {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `Rotation target #${tgt.targetIndex + 1} conflicts with fixed arrival heading at Waypoint ${w + 1}.`,
              conflictWaypoint: w,
            },
          };
        }
      }
      if (k === wpDepNode[w] && wSpec.hasStationaryHeadingBreak && wSpec.depFixHeading) {
        const diff = Math.abs(wrapRadians(tgt.rad - wSpec.depHeadingRad));
        if (diff > NODE_CONFLICT_RAD || tgt.rotDir === "cw" || tgt.rotDir === "ccw") {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `Rotation target #${tgt.targetIndex + 1} conflicts with fixed departure heading at Waypoint ${w + 1}.`,
              conflictWaypoint: w,
            },
          };
        }
      }
    }

    // Reject conflicting targets landing on the same collocation node rather than overwriting
    const existing = targetNodeHeadings.get(k);
    if (existing) {
      const diff = Math.abs(wrapRadians(existing.rad - tgt.rad));
      if (diff > NODE_CONFLICT_RAD || (tgt.rotDir && existing.rotDir && tgt.rotDir !== existing.rotDir)) {
        return {
          error: {
            failureKind: "infeasible-rules",
            reason: `Rotation target #${tgt.targetIndex + 1} conflicts with another target at the same collocation node (diff ${(diff / DEG).toFixed(2)} deg).`,
          },
        };
      }
      if (!existing.rotDir && tgt.rotDir) {
        targetNodeHeadings.set(k, { rad: existing.rad, rotDir: tgt.rotDir });
      }
    } else {
      targetNodeHeadings.set(k, { rad: tgt.rad, rotDir: tgt.rotDir });
    }
  }

  // 6) Populate per-node and per-interval limits from resolved ConstraintRanges
  const nodeVLim = new Float64Array(nNodes).fill(phys.vLim);
  const nodeWLim = new Float64Array(nNodes).fill(phys.wLim);
  const intATanPos = new Float64Array(totalIntervals).fill(phys.aTanPosLim);
  const intATanNeg = new Float64Array(totalIntervals).fill(phys.aTanNegLim);
  const intAlphaLim = new Float64Array(totalIntervals).fill(phys.alphaLim);

  if (resolvedRanges.length > 0) {
    // Compute cumulative moving-path arc length for each node and interval midpoint
    const segStartS = new Float64Array(segCount);
    let acc = 0;
    for (let s = 0; s < segCount; s += 1) {
      segStartS[s] = acc;
      acc += segLengthsM[s];
    }
    const nodeS = new Float64Array(nNodes);
    nodeS[wpArrNode[0]] = 0;
    for (let s = 0; s < segCount; s += 1) {
      const knots = segKnots[s];
      const k0 = segStartNode[s];
      for (let j = 0; j < knots.length; j += 1) {
        nodeS[k0 + j] = segStartS[s] + evalArcProfile(segArcProfiles?.[s], segLengthsM[s], knots[j]);
      }
    }
    for (const sp of resolvedRanges) {
      const rg = sp.range;
      for (let k = 0; k < nNodes; k += 1) {
        if (nodeS[k] >= sp.s0M - 1e-6 && nodeS[k] <= sp.s1M + 1e-6) {
          if (rg.maxVel !== undefined) nodeVLim[k] = Math.min(nodeVLim[k], rg.maxVel * 0.99);
          if (rg.maxAngVel !== undefined) nodeWLim[k] = Math.min(nodeWLim[k], rg.maxAngVel * DEG * 0.99);
        }
      }
      for (let e = 0; e < totalIntervals; e += 1) {
        const sA = nodeS[intNode0[e]];
        const sB = nodeS[intNode1[e]];
        const overlap = Math.min(sB, sp.s1M) - Math.max(sA, sp.s0M);
        if (overlap > 1e-7) {
          if (rg.maxAccel !== undefined) intATanPos[e] = Math.min(intATanPos[e], rg.maxAccel * 0.985);
          if (rg.maxDecel !== undefined) intATanNeg[e] = Math.min(intATanNeg[e], rg.maxDecel * 0.985);
          if (rg.maxAngAccel !== undefined) intAlphaLim[e] = Math.min(intAlphaLim[e], rg.maxAngAccel * DEG * 0.94);
        }
      }
    }
  }

  // Cap initial tangential acceleration on the first departing interval after any non-terminal jiggle
  // so canonical finite-difference curvature across the jiggle/wait->departure seam stays well inside limits.
  if (phys.physicsMode === "bordeaux") {
    const jiggleDepCap = Math.min(phys.aLim, phys.aTanPosLim) * 0.08;
    for (let s = 0; s < segCount; s += 1) {
      if (!pathDoc.waypoints[s]?.jiggle) continue;
      for (let e = 0; e < totalIntervals; e += 1) {
        if (intSeg[e] === s && intNode0[e] === segStartNode[s]) {
          intATanPos[e] = Math.min(intATanPos[e], jiggleDepCap);
          break;
        }
      }
    }
  }

  const hasDynamicAnchors = resolvedTargets.some((t) => t.isDynamic) || resolvedRanges.some((r) => r.isDynamic);

  return {
    mesh: {
      segCount,
      nNodes,
      nIntervals: totalIntervals,
      intervalsPerSeg,
      segStartNode,
      segEndNode,
      wpArrNode,
      wpDepNode,
      intNode0,
      intNode1,
      intSeg,
      intDtFrac,
      nodeSeg,
      nodeU,
      segMinT,
      targetNodeHeadings,
      nodeVLim,
      nodeWLim,
      intATanPos,
      intATanNeg,
      intAlphaLim,
      hasDynamicAnchors,
      resolvedTargets,
      resolvedRanges,
    },
  };
}

/** Measure maximum shift and topology/activation changes of dynamic anchors between two meshes. */
export function measureAnchorShift(
  prev: CollocationMesh,
  next: CollocationMesh,
): { maxFracShift: number; maxDistShiftM: number; topologyChanged: boolean } {
  let maxFracShift = 0;
  let maxDistShiftM = 0;
  let topologyChanged = prev.resolvedTargets.length !== next.resolvedTargets.length
    || prev.resolvedRanges.length !== next.resolvedRanges.length;

  const nextTargetsById = new Map<number, ResolvedTargetAnchor>();
  for (const b of next.resolvedTargets) nextTargetsById.set(b.targetIndex, b);
  for (const a of prev.resolvedTargets) {
    const b = nextTargetsById.get(a.targetIndex);
    if (!b) {
      topologyChanged = true;
      continue;
    }
    if (a.active !== b.active || (a.active && a.segment !== b.segment)) {
      topologyChanged = true;
    }
    if (!a.isDynamic) continue;
    maxFracShift = Math.max(maxFracShift, Math.abs(b.f - a.f), Math.abs(b.u - a.u));
    maxDistShiftM = Math.max(maxDistShiftM, Math.abs(b.sM - a.sM));
  }

  const nextRangesById = new Map<number, ResolvedRangeSpan>();
  for (const b of next.resolvedRanges) nextRangesById.set(b.rangeIndex, b);
  for (const a of prev.resolvedRanges) {
    const b = nextRangesById.get(a.rangeIndex);
    if (!b) {
      topologyChanged = true;
      continue;
    }
    if (!a.isDynamic) continue;
    if (a.seg0 !== b.seg0 || a.seg1 !== b.seg1) topologyChanged = true;
    maxFracShift = Math.max(
      maxFracShift,
      Math.abs(b.f0 - a.f0),
      Math.abs(b.f1 - a.f1),
      Math.abs(b.u0 - a.u0),
      Math.abs(b.u1 - a.u1),
    );
    maxDistShiftM = Math.max(maxDistShiftM, Math.abs(b.s0M - a.s0M), Math.abs(b.s1M - a.s1M));
  }
  return { maxFracShift, maxDistShiftM, topologyChanged };
}
