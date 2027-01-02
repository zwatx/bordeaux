import { wrapRadians } from "../../math/angles";
import type { ConstraintRange, PathDoc, RotationDirection } from "../../types";
import { interpTable } from "./bisect";
import type { DrawnSegmentPolyline } from "./geometry";
import type { CompiledHeadingPlan } from "./heading";
import type { ResolvedPhysics } from "./physics";
import { buildSegmentTimeline, resolveTimelineAnchor, waypointSnapDistM } from "./stationary";
import type { AimPartAtPointRule, KeepPartNearPointRule } from "./types";
import { MAX_COLLOCATION_NODES, type PreflightError } from "./validation";

const DEG = Math.PI / 180;
const KNOT_EPS = 1e-4;
const CONFLICT_DIST_M = 1e-3;
const CONFLICT_ANGLE_RAD = 2 * DEG;
const NODE_CONFLICT_RAD = 0.1 * DEG;

export interface SegArcProfile {
  /** Monotone segment time fractions in [0, 1]. */
  uT: number[];
  /** Cumulative moving arc length (meters) within segment s at each uT. */
  sM: number[];
}

export interface ResolvedTargetAnchor {
  targetIndex: number;
  segment: number;
  u: number;
  f: number;
  sM: number;
  rad: number;
  rotDir?: RotationDirection;
  isDynamic: boolean;
  active: boolean;
}

export interface ResolvedRangeSpan {
  rangeIndex: number;
  f0: number;
  f1: number;
  s0M: number;
  s1M: number;
  seg0: number;
  u0: number;
  seg1: number;
  u1: number;
  range: ConstraintRange;
  isDynamic: boolean;
}

export interface CollocationMesh {
  segCount: number;
  nNodes: number;
  nIntervals: number;
  intervalsPerSeg: number[];
  segStartNode: number[];
  segEndNode: number[];
  wpArrNode: number[];
  wpDepNode: number[];
  intNode0: Int32Array;
  intNode1: Int32Array;
  intSeg: Int32Array;
  intDtFrac: Float64Array;
  nodeSeg: Int32Array;
  nodeU: Float64Array;
  segMinT: Float64Array;
  targetNodeHeadings: Map<number, { rad: number; rotDir?: RotationDirection }>;
  nodeVLim: Float64Array;
  nodeWLim: Float64Array;
  intATanPos: Float64Array;
  intATanNeg: Float64Array;
  intAlphaLim: Float64Array;
  hasDynamicAnchors: boolean;
  resolvedTargets: ResolvedTargetAnchor[];
  resolvedRanges: ResolvedRangeSpan[];
}

const evalArc = (p: SegArcProfile | undefined, segLen: number, uT: number) =>
  p && p.uT.length >= 2 ? interpTable(p.uT, p.sM, Math.max(0, Math.min(1, uT))) : Math.max(0, Math.min(1, uT)) * segLen;

const invertArc = (p: SegArcProfile | undefined, segLen: number, sLocal: number) => {
  const s = Math.max(0, Math.min(segLen, sLocal));
  return p && p.sM.length >= 2 ? interpTable(p.sM, p.uT, s) : (segLen > 1e-9 ? s / segLen : 0);
};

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
  const segStartS = new Float64Array(segCount + 1);
  for (let s = 0; s < segCount; s += 1) segStartS[s + 1] = segStartS[s] + segLengthsM[s];
  const totalLenM = Math.max(1e-9, segStartS[segCount]);
  const rev = headingPlan.revRad;

  const segTimeline = buildSegmentTimeline(segStartS);
  const locateS = (sRaw: number) => {
    const sM = Math.max(0, Math.min(totalLenM, sRaw));
    let seg = segCount - 1;
    for (let s = 0; s < segCount; s += 1) {
      if (sM <= segStartS[s + 1] + 1e-12 || s === segCount - 1) { seg = s; break; }
    }
    const u = invertArc(segArcProfiles?.[seg], segLengthsM[seg], sM - segStartS[seg]);
    return { segment: seg, u, f: sM / totalLenM, sM };
  };

  const resolveAnchor = (
    anchor: string | undefined, f: number, d: number | undefined, w: number | undefined, t: number | null | undefined, fallbackWp: number,
  ) => {
    const loc = resolveTimelineAnchor(segTimeline, anchor, f, d, w, t, fallbackWp);
    const isDynamic = anchor !== "wp" || (t !== undefined && t !== null && t > 0 && t < 1);
    if (loc.waypointIndex !== null) {
      const seg = loc.waypointIndex >= segCount ? segCount - 1 : loc.waypointIndex;
      return { segment: seg, u: loc.waypointIndex >= segCount ? 1 : 0, f: loc.fraction, sM: loc.movingDistanceM, isDynamic };
    }
    return { ...locateS(loc.movingDistanceM), isDynamic };
  };

  const failRule = (reason: string, conflictWaypoint?: number, conflictSegment?: number): { error: PreflightError } => ({
    error: { failureKind: "infeasible-rules", reason, ...(conflictWaypoint !== undefined ? { conflictWaypoint } : {}), ...(conflictSegment !== undefined ? { conflictSegment } : {}) },
  });

  // 1) Resolve ALL RotationTargets (retain inactive dynamic targets so remapping detects activation changes)
  const resolvedTargets: ResolvedTargetAnchor[] = [];
  const rawTargets = Array.isArray(pathDoc.targets) ? pathDoc.targets : [];
  for (let ti = 0; ti < rawTargets.length; ti += 1) {
    const tgt = rawTargets[ti];
    if (!tgt || !Number.isFinite(tgt.deg)) continue;
    const loc = resolveAnchor(tgt.anchor, tgt.f, tgt.d, tgt.w, tgt.t, 0);
    const active = headingPlan.segTargetsActive[loc.segment]
      || (loc.u <= KNOT_EPS && loc.segment > 0 && headingPlan.segTargetsActive[loc.segment - 1])
      || (loc.u >= 1 - KNOT_EPS && loc.segment + 1 < segCount && headingPlan.segTargetsActive[loc.segment + 1]);
    resolvedTargets.push({
      targetIndex: ti, segment: loc.segment, u: loc.u, f: loc.f, sM: loc.sM,
      rad: tgt.deg * DEG + rev, rotDir: tgt.rotationDirection, isDynamic: loc.isDynamic, active,
    });
  }

  const activeTargets = resolvedTargets.filter((t) => t.active);
  const sortedTargets = [...activeTargets].sort((a, b) => a.sM - b.sM);
  for (let i = 0; i < sortedTargets.length; i += 1) {
    const a = sortedTargets[i];
    for (let j = i + 1; j < sortedTargets.length && sortedTargets[j].sM - a.sM <= CONFLICT_DIST_M; j += 1) {
      const b = sortedTargets[j];
      const diff = Math.abs(wrapRadians(b.rad - a.rad));
      if (diff > CONFLICT_ANGLE_RAD) {
        return failRule(`Conflicting rotation targets #${a.targetIndex + 1} and #${b.targetIndex + 1} at s = ${a.sM.toFixed(3)} m differ by ${(diff / DEG).toFixed(1)} deg.`);
      }
      if (b.rotDir === "cw" || b.rotDir === "ccw") {
        return failRule(`Directed rotation target #${b.targetIndex + 1} (${b.rotDir}) needs distance from the previous heading anchor; use a stopped turn for an in-place rotation.`);
      }
    }
    for (let w = 0; w <= segCount; w += 1) {
      if (Math.abs(a.sM - segStartS[w]) > CONFLICT_DIST_M) continue;
      const wSpec = headingPlan.waypoints[w];
      const bindsArr = !wSpec.hasStationaryHeadingBreak || (w > 0 && headingPlan.segTargetsActive[w - 1]);
      const fix = bindsArr ? wSpec.arrFixHeading : (wSpec.hasStationaryHeadingBreak && wSpec.depFixHeading);
      if (!fix) continue;
      const refRad = bindsArr ? wSpec.arrHeadingRad : wSpec.depHeadingRad;
      const diff = Math.abs(wrapRadians(a.rad - refRad));
      if (diff > CONFLICT_ANGLE_RAD) {
        return failRule(`Rotation target #${a.targetIndex + 1} conflicts with ${bindsArr ? "fixed" : "departure"} heading at Waypoint ${w + 1} (diff ${(diff / DEG).toFixed(1)} deg).`, w);
      }
      if (a.rotDir === "cw" || a.rotDir === "ccw") {
        return failRule(`Directed rotation target #${a.targetIndex + 1} (${a.rotDir}) coincides with Waypoint ${w + 1}; use a stopped turn for an in-place rotation.`, w);
      }
    }
  }
  for (let s = 0; s < segCount; s += 1) {
    const dir = headingPlan.waypoints[s + 1].arrRotDir;
    if ((dir === "cw" || dir === "ccw") && segLengthsM[s] <= 1e-6) {
      return failRule(`Directed moving turn at Waypoint ${s + 2} (${dir}) requires positive travel distance on segment ${s + 1}.`, undefined, s);
    }
  }

  // 2) Resolve ConstraintRanges (with 6 mm guard pad on dynamic speed-limited zones)
  const resolvedRanges: ResolvedRangeSpan[] = [];
  if (respectRanges && Array.isArray(pathDoc.ranges) && phys.physicsMode === "bordeaux") {
    for (let ri = 0; ri < pathDoc.ranges.length; ri += 1) {
      const rg = pathDoc.ranges[ri];
      let p0 = resolveAnchor(rg.anchor, rg.f0, rg.d0, rg.w0, rg.t0, 0);
      let p1 = resolveAnchor(rg.anchor, rg.f1, rg.d1, rg.w1, rg.t1, segCount);
      const isDynamic = p0.isDynamic || p1.isDynamic;
      if (p0.sM > p1.sM) { const tmp = p0; p0 = p1; p1 = tmp; }
      const padM = isDynamic ? 0.006 : 0;
      let s0Pad = p0.sM - padM, s1Pad = p1.sM + padM;
      if (padM > 0) {
        const snapM = waypointSnapDistM(totalLenM);
        for (let w = 0; w <= segCount; w += 1) {
          const ws = segStartS[w];
          if (Math.abs(p0.sM - ws) <= snapM || (headingPlan.waypoints[w].isStopped && p0.sM >= ws && s0Pad < ws)) s0Pad = Math.max(s0Pad, ws);
          if (Math.abs(p1.sM - ws) <= snapM || (headingPlan.waypoints[w].isStopped && p1.sM <= ws && s1Pad > ws)) s1Pad = Math.min(s1Pad, ws);
        }
      }
      const loc0 = padM > 0 ? locateS(s0Pad) : p0;
      const loc1 = padM > 0 ? locateS(s1Pad) : p1;
      resolvedRanges.push({
        rangeIndex: ri, f0: loc0.f, f1: loc1.f, s0M: loc0.sM, s1M: loc1.sM,
        seg0: loc0.segment, u0: loc0.u, seg1: loc1.segment, u1: loc1.u, range: rg, isDynamic,
      });
    }
  }

  // 3) Size per-segment intervals and insert exact forced knots for targets, ranges & jiggle departure ramp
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
      const estT = Math.max(0.35, sLen / Math.max(0.5, 0.55 * phys.vLim) + 0.55);
      m = Math.max(m, Math.min(140, Math.ceil(estT / 0.015)));
    } else if (!hasPointRule && phys.physicsMode === "bordeaux" && sLen < 0.45) {
      const dH = Math.abs(wrapRadians((pathDoc.waypoints[s + 1].theta - pathDoc.waypoints[s].theta) * DEG));
      m = Math.min(m, Math.max(6, Math.ceil(sLen / 0.022), Math.ceil(dH / 0.15)));
    }

    const dedupForced: number[] = [];
    const targetUs = activeTargets.filter((t) => t.segment === s && t.u > KNOT_EPS && t.u < 1 - KNOT_EPS).map((t) => t.u).sort((a, b) => a - b);
    for (const u of targetUs) {
      if (dedupForced.length === 0 || u - dedupForced[dedupForced.length - 1] > 1e-6) dedupForced.push(u);
    }
    const rangeUs: number[] = [];
    for (const rg of resolvedRanges) {
      if (rg.seg0 === s && rg.u0 > KNOT_EPS && rg.u0 < 1 - KNOT_EPS) rangeUs.push(rg.u0);
      if (rg.seg1 === s && rg.u1 > KNOT_EPS && rg.u1 < 1 - KNOT_EPS) rangeUs.push(rg.u1);
    }
    if (phys.physicsMode === "bordeaux" && pathDoc.waypoints[s]?.jiggle) rangeUs.push(Math.min(0.045, 0.5 / m));
    for (const u of rangeUs.sort((a, b) => a - b)) {
      if (!dedupForced.some((ex) => Math.abs(ex - u) <= 1e-3)) dedupForced.push(u);
    }
    dedupForced.sort((a, b) => a - b);

    const knots = [0];
    const minSnap = Math.min(0.35 / m, 0.015);
    for (let j = 1; j < m; j += 1) {
      const u = j / m;
      if (!dedupForced.some((f) => Math.abs(f - u) < minSnap)) knots.push(u);
    }
    knots.push(...dedupForced, 1);
    knots.sort((a, b) => a - b);
    segKnots.push(knots);

    const pts = polylines[s].points;
    const drawnLen = pts.length >= 2 ? pts[pts.length - 1].s - pts[0].s : sLen;
    segMinT[s] = Math.min(0.03, Math.max(0.005, (0.45 * Math.min(sLen, drawnLen)) / Math.max(0.5, phys.vLim)));
  }

  // 4) Allocate nodes with coincident heading-break seam pairs
  const wpArrNode = new Array<number>(segCount + 1);
  const wpDepNode = new Array<number>(segCount + 1);
  const segStartNode = new Array<number>(segCount);
  const segEndNode = new Array<number>(segCount);
  const intervalsPerSeg = new Array<number>(segCount);

  let cursor = 0;
  wpArrNode[0] = 0;
  wpDepNode[0] = headingPlan.waypoints[0].hasStationaryHeadingBreak ? ++cursor : 0;

  let totalIntervals = 0;
  for (let s = 0; s < segCount; s += 1) {
    segStartNode[s] = wpDepNode[s];
    const m = segKnots[s].length - 1;
    intervalsPerSeg[s] = m;
    totalIntervals += m;
    cursor += m;
    segEndNode[s] = cursor;
    wpArrNode[s + 1] = cursor;
    wpDepNode[s + 1] = s + 1 < segCount && headingPlan.waypoints[s + 1].hasStationaryHeadingBreak ? ++cursor : cursor;
  }
  const nNodes = cursor + 1;
  if (nNodes > MAX_COLLOCATION_NODES) {
    return { error: { failureKind: "unsupported", reason: `Path requires ${nNodes} collocation nodes, exceeding the limit of ${MAX_COLLOCATION_NODES}.` } };
  }

  const intNode0 = new Int32Array(totalIntervals), intNode1 = new Int32Array(totalIntervals);
  const intSeg = new Int32Array(totalIntervals), intDtFrac = new Float64Array(totalIntervals);
  const nodeSeg = new Int32Array(nNodes), nodeU = new Float64Array(nNodes);

  let eIdx = 0;
  for (let s = 0; s < segCount; s += 1) {
    const knots = segKnots[s], k0 = segStartNode[s];
    for (let j = 0; j < knots.length; j += 1) {
      const k = k0 + j;
      nodeSeg[k] = s;
      nodeU[k] = knots[j];
      if (j + 1 < knots.length) {
        intNode0[eIdx] = k; intNode1[eIdx] = k + 1; intSeg[eIdx] = s; intDtFrac[eIdx] = knots[j + 1] - knots[j];
        eIdx += 1;
      }
    }
  }

  // 5) Map active RotationTargets onto exact collocation nodes and reject conflicts
  const targetNodeHeadings = new Map<number, { rad: number; rotDir?: RotationDirection }>();
  for (const tgt of activeTargets) {
    let k: number;
    if (tgt.u <= KNOT_EPS) {
      const w = tgt.segment;
      k = w > 0 && wpArrNode[w] !== wpDepNode[w] && headingPlan.segTargetsActive[w - 1] ? wpArrNode[w] : wpDepNode[w];
    } else if (tgt.u >= 1 - KNOT_EPS) {
      const w = tgt.segment + 1;
      k = !headingPlan.segTargetsActive[tgt.segment] && w < segCount && headingPlan.segTargetsActive[w] ? wpDepNode[w] : wpArrNode[w];
    } else {
      const knots = segKnots[tgt.segment];
      let bestJ = 0, bestDiff = Number.POSITIVE_INFINITY;
      for (let j = 0; j < knots.length; j += 1) {
        const d = Math.abs(knots[j] - tgt.u);
        if (d < bestDiff) { bestDiff = d; bestJ = j; }
      }
      k = segStartNode[tgt.segment] + bestJ;
    }

    for (let w = 0; w <= segCount; w += 1) {
      const ws = headingPlan.waypoints[w];
      if (k === wpArrNode[w] && ws.arrFixHeading) {
        if (Math.abs(wrapRadians(tgt.rad - ws.arrHeadingRad)) > NODE_CONFLICT_RAD || (tgt.rotDir && ws.arrRotDir && tgt.rotDir !== ws.arrRotDir)) {
          return failRule(`Rotation target #${tgt.targetIndex + 1} conflicts with fixed arrival heading at Waypoint ${w + 1}.`, w);
        }
      }
      if (k === wpDepNode[w] && ws.hasStationaryHeadingBreak && ws.depFixHeading) {
        if (Math.abs(wrapRadians(tgt.rad - ws.depHeadingRad)) > NODE_CONFLICT_RAD || tgt.rotDir === "cw" || tgt.rotDir === "ccw") {
          return failRule(`Rotation target #${tgt.targetIndex + 1} conflicts with fixed departure heading at Waypoint ${w + 1}.`, w);
        }
      }
    }

    const existing = targetNodeHeadings.get(k);
    if (existing) {
      const diff = Math.abs(wrapRadians(existing.rad - tgt.rad));
      if (diff > NODE_CONFLICT_RAD || (tgt.rotDir && existing.rotDir && tgt.rotDir !== existing.rotDir)) {
        return failRule(`Rotation target #${tgt.targetIndex + 1} conflicts with another target at the same collocation node (diff ${(diff / DEG).toFixed(2)} deg).`);
      }
      if (!existing.rotDir && tgt.rotDir) targetNodeHeadings.set(k, { rad: existing.rad, rotDir: tgt.rotDir });
    } else {
      targetNodeHeadings.set(k, { rad: tgt.rad, rotDir: tgt.rotDir });
    }
  }

  // 6) Populate per-node and per-interval limits from resolved ConstraintRanges + jiggle departure seam cap
  const nodeVLim = new Float64Array(nNodes).fill(phys.vLim);
  const nodeWLim = new Float64Array(nNodes).fill(phys.wLim);
  const intATanPos = new Float64Array(totalIntervals).fill(phys.aTanPosLim);
  const intATanNeg = new Float64Array(totalIntervals).fill(phys.aTanNegLim);
  const intAlphaLim = new Float64Array(totalIntervals).fill(phys.alphaLim);

  if (resolvedRanges.length > 0) {
    const nodeS = new Float64Array(nNodes);
    for (let s = 0; s < segCount; s += 1) {
      const knots = segKnots[s], k0 = segStartNode[s];
      for (let j = 0; j < knots.length; j += 1) nodeS[k0 + j] = segStartS[s] + evalArc(segArcProfiles?.[s], segLengthsM[s], knots[j]);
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
        if (Math.min(nodeS[intNode1[e]], sp.s1M) - Math.max(nodeS[intNode0[e]], sp.s0M) > 1e-7) {
          if (rg.maxAccel !== undefined) intATanPos[e] = Math.min(intATanPos[e], rg.maxAccel * 0.985);
          if (rg.maxDecel !== undefined) intATanNeg[e] = Math.min(intATanNeg[e], rg.maxDecel * 0.985);
          if (rg.maxAngAccel !== undefined) intAlphaLim[e] = Math.min(intAlphaLim[e], rg.maxAngAccel * DEG * 0.94);
        }
      }
    }
  }

  if (phys.physicsMode === "bordeaux") {
    const jiggleDepCap = Math.min(phys.aLim, phys.aTanPosLim) * 0.08;
    for (let s = 0; s < segCount; s += 1) {
      if (!pathDoc.waypoints[s]?.jiggle) continue;
      for (let e = 0; e < totalIntervals; e += 1) {
        if (intSeg[e] === s && intNode0[e] === segStartNode[s]) { intATanPos[e] = Math.min(intATanPos[e], jiggleDepCap); break; }
      }
    }
  }

  return {
    mesh: {
      segCount, nNodes, nIntervals: totalIntervals, intervalsPerSeg, segStartNode, segEndNode, wpArrNode, wpDepNode,
      intNode0, intNode1, intSeg, intDtFrac, nodeSeg, nodeU, segMinT, targetNodeHeadings,
      nodeVLim, nodeWLim, intATanPos, intATanNeg, intAlphaLim,
      hasDynamicAnchors: resolvedTargets.some((t) => t.isDynamic) || resolvedRanges.some((r) => r.isDynamic),
      resolvedTargets, resolvedRanges,
    },
  };
}

/** Measure maximum shift, topology/activation changes, and signed residual of dynamic anchors between two meshes. */
export function measureAnchorShift(
  prev: CollocationMesh,
  next: CollocationMesh,
): { maxFracShift: number; maxDistShiftM: number; topologyChanged: boolean; residual: number[] } {
  let maxFracShift = 0, maxDistShiftM = 0;
  let topologyChanged = prev.resolvedTargets.length !== next.resolvedTargets.length
    || prev.resolvedRanges.length !== next.resolvedRanges.length;
  const residual: number[] = [];

  const nextT = new Map(next.resolvedTargets.map((b) => [b.targetIndex, b]));
  for (const a of prev.resolvedTargets) {
    const b = nextT.get(a.targetIndex);
    if (!b || a.active !== b.active || (a.active && a.segment !== b.segment)) { topologyChanged = true; if (!b) continue; }
    if (!a.isDynamic) continue;
    const df = b.f - a.f, du = b.u - a.u;
    residual.push(df, du);
    maxFracShift = Math.max(maxFracShift, Math.abs(df), Math.abs(du));
    maxDistShiftM = Math.max(maxDistShiftM, Math.abs(b.sM - a.sM));
  }

  const nextR = new Map(next.resolvedRanges.map((b) => [b.rangeIndex, b]));
  for (const a of prev.resolvedRanges) {
    const b = nextR.get(a.rangeIndex);
    if (!b) { topologyChanged = true; continue; }
    if (!a.isDynamic) continue;
    if (a.seg0 !== b.seg0 || a.seg1 !== b.seg1) topologyChanged = true;
    const df0 = b.f0 - a.f0, df1 = b.f1 - a.f1, du0 = b.u0 - a.u0, du1 = b.u1 - a.u1;
    residual.push(df0, df1, du0, du1);
    maxFracShift = Math.max(maxFracShift, Math.abs(df0), Math.abs(df1), Math.abs(du0), Math.abs(du1));
    maxDistShiftM = Math.max(maxDistShiftM, Math.abs(b.s0M - a.s0M), Math.abs(b.s1M - a.s1M));
  }
  return { maxFracShift, maxDistShiftM, topologyChanged, residual };
}
