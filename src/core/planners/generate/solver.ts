import { robotFootprintVertices } from "../../agent/robotFootprint";
import { planningRobotForPath } from "../../commandLoads";
import { buildModuleForces } from "../../export/moduleForces";
import { densifyRobotSamples } from "../../export/robotSamples";
import { ACTIVE_FIELD_REFERENCE } from "../../field/rebuilt2026";
import { movingTurnDelta, wrapRadians } from "../../math/angles";
import type { ControlPoint, FieldReference, PathDoc, PlannerResult, RobotConfig } from "../../types";
import { fixedGeometryFirstPassTime } from "../index";
import { buildCanonicalPathState } from "../pathState";
import { planPath } from "../planPath";
import { routeSafetyIssue } from "../routeSafety";
import { validateOptimizedTrajectory } from "../trajectoryValidation";
import { interpTable } from "./bisect";
import {
  certifyAimRulesContinuous,
  certifyGeneratedTrajectory,
  certifyPartRulesContinuous,
  checkElectricalBus,
  computeTrackingRisk,
  evaluateJerkDiagnostics,
  finalizeCertifiedCandidate,
  toGenerateSamples,
  type CertifiedTrajectoryOutput,
} from "./certify";
import {
  buildDrawnPolylines,
  certifyChordLaneContinuous,
  certifyKeepInRegionContinuous,
  type DrawnSegmentPolyline,
} from "./geometry";
import { compileHeadingPlan, LOOK_AT_DEFAULT_TOL_RAD, type CompiledHeadingPlan } from "./heading";
import {
  runCoreSolve,
  type CoreSolveOptions,
  type CoreSolveResult,
  type FrechetPin,
  type NormalizedSoftGuideConfig,
  type ObstacleWitnessPin,
  type PreparedSolveProblem,
} from "./nlpAssemble";
import {
  anyObstacleBetweenDrawnAndChord,
  buildHomotopySeeds,
  buildObstacleModel,
  certifyEuclideanClearanceSweepLinear,
  computeRouteSignature,
  findBlockedWaypoint,
  findProvenBlockedShapeSegment,
  footprintInscribedRadius,
  type ObstacleModel,
} from "./obstacles";
import { resolveDrivingStyle, resolvePhysics, type ResolvedPhysics } from "./physics";
import { buildCollocationMesh, measureAnchorShift, type CollocationMesh, type SegArcProfile } from "./ranges";
import { buildTimelineFromTrajectory, buildTimelineValidationInput } from "./stationary";
import type {
  AimPartAtPointRule,
  GenerateFailureKind,
  GenerateInput,
  GenerateProgressEvent,
  GenerateResult,
  GenerateSample,
  GenerateSoftGuideOptions,
  KeepInRegionRule,
  KeepPartNearPointRule,
  StayInLaneRule,
} from "./types";
import { MIN_SEGMENT_LENGTH_M, validateGeneratePreflight } from "./validation";

const DEG = Math.PI / 180;
const DEFAULT_SOFT_GUIDE_WEIGHT = 16.0;
const DEFAULT_SOFT_GUIDE_DELTA = 0.08;
const ROUTE_CLASS_HYSTERESIS_S = 0.025;
const DRAWN_DEADBAND_M = 0.020;
const MAX_REMAPPING_ROUNDS = 10;
const REMAPPING_FRAC_TOL = 2e-3;
const REMAPPING_DIST_TOL_M = 3e-3;

const monotoneZeroTol = (limitM: number, zeroTolM: number) => {
  const lim = Math.max(0, limitM);
  return lim >= 1e-3 ? lim : lim + zeroTolM * (1 - lim / 1e-3);
};

const evalSegProfileAt = (profile: SegArcProfile | undefined, segLenM: number, u: number) => {
  const uc = Math.max(0, Math.min(1, u));
  return profile && profile.uT.length >= 2 ? interpTable(profile.uT, profile.sM, uc) : uc * segLenM;
};

/** Knot-preserving relaxation of per-segment arc-length-vs-time profiles (alpha in (0, 1]). */
function blendArcProfiles(
  prevProfiles: readonly SegArcProfile[] | undefined,
  prevLens: readonly number[],
  nextProfiles: readonly SegArcProfile[],
  nextLens: readonly number[],
  alpha: number,
): { segLengthsM: number[]; segArcProfiles: SegArcProfile[] } {
  const a = Math.max(0, Math.min(1, alpha)), segCount = nextLens.length;
  const segLengthsM = new Array<number>(segCount), segArcProfiles = new Array<SegArcProfile>(segCount);
  for (let s = 0; s < segCount; s += 1) {
    const lNext = Math.max(1e-6, nextLens[s]), lPrev = Math.max(1e-6, prevLens[s] ?? lNext);
    if (Math.abs(a - 1) <= 1e-12 || !prevProfiles?.[s]) {
      segLengthsM[s] = lNext;
      segArcProfiles[s] = { uT: nextProfiles[s].uT.slice(), sM: nextProfiles[s].sM.slice() };
      continue;
    }
    const lBlend = Math.max(1e-6, (1 - a) * lPrev + a * lNext);
    segLengthsM[s] = lBlend;
    const pU = prevProfiles[s].uT, nU = nextProfiles[s].uT, uT: number[] = [0];
    for (let pi = 0, ni = 0; pi < pU.length || ni < nU.length;) {
      const takeP = ni >= nU.length || (pi < pU.length && !(pU[pi] > nU[ni]));
      const u = takeP ? pU[pi++] : nU[ni++];
      if (u < 1 - 1e-9 && u > uT[uT.length - 1] + 1e-5) uT.push(u);
    }
    uT.push(1);
    const sM = new Array<number>(uT.length);
    for (let i = 0; i < uT.length; i += 1) {
      const u = uT[i];
      const fBlend = (1 - a) * (evalSegProfileAt(prevProfiles[s], lPrev, u) / lPrev)
        + a * (evalSegProfileAt(nextProfiles[s], lNext, u) / lNext);
      sM[i] = i === 0 ? 0 : (i === uT.length - 1 ? lBlend : Math.max(sM[i - 1], Math.min(lBlend, fBlend * lBlend)));
    }
    segArcProfiles[s] = { uT, sM };
  }
  return { segLengthsM, segArcProfiles };
}

/** Interpolate a solved collocation trajectory onto an updated collocation mesh for remapping warm-starts. */
function remapCollocationSeed(
  prevX: Float64Array, prevT: Float64Array, prevMesh: CollocationMesh, nextMesh: CollocationMesh,
): { X: Float64Array; T: Float64Array } {
  const X = new Float64Array(6 * nextMesh.nNodes);
  const T = Float64Array.from(prevT);
  if (nextMesh.wpArrNode[0] !== nextMesh.wpDepNode[0]) {
    X.set(prevX.subarray(6 * prevMesh.wpArrNode[0], 6 * prevMesh.wpArrNode[0] + 6), 6 * nextMesh.wpArrNode[0]);
  }
  for (let s = 0; s < nextMesh.segCount; s += 1) {
    const pStart = prevMesh.segStartNode[s], pEnd = prevMesh.segEndNode[s];
    const nStart = nextMesh.segStartNode[s], nEnd = nextMesh.segEndNode[s];
    const prevU = (idx: number) => (idx === pEnd ? 1 : (idx === pStart ? 0 : prevMesh.nodeU[idx]));
    for (let k = nStart; k <= nEnd; k += 1) {
      const u = k === nEnd ? 1 : (k === nStart ? 0 : nextMesh.nodeU[k]);
      let lo = pStart, hi = pEnd;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (prevU(mid) <= u) lo = mid; else hi = mid; }
      const frac = Math.max(0, Math.min(1, (u - prevU(lo)) / Math.max(1e-12, prevU(hi) - prevU(lo))));
      const bA = 6 * lo, bB = 6 * hi, bOut = 6 * k;
      for (let d = 0; d < 6; d += 1) X[bOut + d] = prevX[bA + d] + (prevX[bB + d] - prevX[bA + d]) * frac;
    }
  }
  return { X, T };
}

export function normalizeSoftGuide(
  softGuideOpt: GenerateSoftGuideOptions | null | undefined,
  physicsMode: "bordeaux" | "matched-choreo",
): NormalizedSoftGuideConfig {
  if (softGuideOpt === null) {
    return { enabled: false, weight: DEFAULT_SOFT_GUIDE_WEIGHT, huberDelta: DEFAULT_SOFT_GUIDE_DELTA, scaleMode: "blend", skipPointRule: true };
  }
  const enabled = softGuideOpt?.enabled ?? (physicsMode === "bordeaux");
  const weight = softGuideOpt?.weight !== undefined && Number.isFinite(softGuideOpt.weight) && softGuideOpt.weight >= 0
    ? softGuideOpt.weight : DEFAULT_SOFT_GUIDE_WEIGHT;
  const huberDelta = softGuideOpt?.huberDelta !== undefined && softGuideOpt.huberDelta > 0
    ? softGuideOpt.huberDelta : DEFAULT_SOFT_GUIDE_DELTA;
  return { enabled: enabled && weight > 0, weight, huberDelta, scaleMode: softGuideOpt?.scaleMode === "leg" ? "leg" : "blend", skipPointRule: softGuideOpt?.skipPointRule ?? true };
}

/** Fast curvature- and acceleration-aware forward/backward speed profile along per-segment polylines. */
function computePolylineSpeedProfile(
  chains: readonly (readonly ControlPoint[])[],
  headingPlan: CompiledHeadingPlan,
  pathDoc: PathDoc,
  vCap: number, aLatCap: number, aPos: number, aNeg: number,
) {
  const segCount = chains.length;
  const flatV: number[] = [], flatDs: number[] = [], flatStop: boolean[] = [], segOff: number[] = [];
  const segGeom = chains.map((pts, s) => {
    const m = pts.length;
    const tx = new Float64Array(m), ty = new Float64Array(m), ds = new Float64Array(Math.max(1, m - 1));
    for (let i = 0; i < m - 1; i += 1) {
      const dx = pts[i + 1].x - pts[i].x, dy = pts[i + 1].y - pts[i].y, d = Math.hypot(dx, dy);
      ds[i] = d;
      tx[i] = d > 1e-9 ? dx / d : (i > 0 ? tx[i - 1] : 1);
      ty[i] = d > 1e-9 ? dy / d : (i > 0 ? ty[i - 1] : 0);
    }
    tx[m - 1] = m >= 2 ? tx[m - 2] : 1;
    ty[m - 1] = m >= 2 ? ty[m - 2] : 0;
    segOff.push(flatV.length);
    for (let i = 0; i < m; i += 1) {
      let vc = vCap;
      if (i > 0 && i < m - 1) {
        const ang = Math.acos(Math.max(-1, Math.min(1, tx[i - 1] * tx[i] + ty[i - 1] * ty[i])));
        if (ang > 1e-5) vc = Math.min(vc, Math.sqrt(aLatCap / (ang / Math.max(1e-4, 0.5 * (ds[i - 1] + ds[i])))));
      }
      const isStop = (i === 0 && headingPlan.waypoints[s].isStopped) || (i === m - 1 && headingPlan.waypoints[s + 1].isStopped);
      if (i === 0 && s === 0) vc = headingPlan.waypoints[0].isStopped ? 0 : Math.min(vc, pathDoc.startVel);
      if (i === m - 1 && s === segCount - 1) vc = headingPlan.waypoints[segCount].isStopped ? 0 : Math.min(vc, pathDoc.goalVel);
      if (isStop) vc = 0;
      flatV.push(vc); flatDs.push(i < m - 1 ? ds[i] : 0); flatStop.push(isStop);
    }
    return { pts, tx, ty, t: new Float64Array(m), v: new Float64Array(m) };
  });
  for (let i = 0; i + 1 < flatV.length; i += 1) if (!flatStop[i + 1]) flatV[i + 1] = Math.min(flatV[i + 1], Math.sqrt(flatV[i] * flatV[i] + 2 * aPos * flatDs[i]));
  for (let i = flatV.length - 2; i >= 0; i -= 1) if (!flatStop[i]) flatV[i] = Math.min(flatV[i], Math.sqrt(flatV[i + 1] * flatV[i + 1] + 2 * aNeg * flatDs[i]));
  for (let s = 0; s < segCount; s += 1) {
    const sg = segGeom[s], m = sg.pts.length, off = segOff[s];
    sg.v[0] = flatV[off];
    for (let i = 1; i < m; i += 1) {
      sg.v[i] = flatV[off + i];
      sg.t[i] = sg.t[i - 1] + flatDs[off + i - 1] / Math.max(0.08, 0.5 * (sg.v[i - 1] + sg.v[i]));
    }
  }
  return segGeom;
}

/**
 * Unified fast (~0.15 ms) warm-start builder:
 * - Smoothly interpolates unfixed (`thetaOn: false`) interior headings across moving spans (preventing false heading kinks).
 * - Uses curvature- and acceleration-aware forward/backward speed profiling on drawn curves, with exact tangent headings
 *   on `tangent` segments, or C2-smooth quintic profiles for hard-jerk / homotopy seeds.
 * - Applies rule-aware adjustments for `KeepPartNearPoint`, `KeepInRegion`, and `AimPartAtPoint`.
 */
function buildWarmStart(
  prob: PreparedSolveProblem,
  phys: ResolvedPhysics,
  homotopyChains: ControlPoint[][] | null,
  useDrawnGuess: boolean,
): { X: Float64Array; T: Float64Array } {
  const { pathDoc, mesh, headingPlan, polylines, pointRules, aimRules, regionRules, freePositions, robot } = prob;
  const { segCount, nNodes, segStartNode, segEndNode, wpArrNode, wpDepNode, nodeU, intervalsPerSeg, segMinT } = mesh;
  const rawWps = pathDoc.waypoints;
  const X = new Float64Array(6 * nNodes);
  const T = new Float64Array(segCount);

  const chains: (readonly ControlPoint[])[] = [];
  const cumChainS = new Float64Array(segCount + 1);
  for (let s = 0; s < segCount; s += 1) {
    const ch = homotopyChains ? homotopyChains[s]
      : (useDrawnGuess && polylines[s]?.points.length >= 2 ? polylines[s].points : [rawWps[s], rawWps[s + 1]]);
    chains.push(ch);
    let len = 0;
    for (let i = 1; i < ch.length; i += 1) len += Math.hypot(ch[i].x - ch[i - 1].x, ch[i].y - ch[i - 1].y);
    cumChainS[s + 1] = cumChainS[s] + len;
  }

  // Unwrap waypoint arrival/departure headings, smoothly interpolating across unfixed interior waypoints
  const arrHead = new Float64Array(rawWps.length);
  const depHead = new Float64Array(rawWps.length);
  arrHead[0] = headingPlan.waypoints[0].arrHeadingRad;
  depHead[0] = headingPlan.waypoints[0].hasStationaryHeadingBreak ? headingPlan.waypoints[0].depHeadingRad : arrHead[0];
  let wAnchor = 0;
  for (let w = 1; w <= segCount; w += 1) {
    const ws = headingPlan.waypoints[w];
    if (w < segCount && !ws.arrFixHeading && !ws.hasStationaryHeadingBreak) continue;
    const hStart = depHead[wAnchor];
    const hEnd = ws.arrFixHeading
      ? hStart + movingTurnDelta(hStart, ws.arrHeadingRad, ws.arrRotDir)
      : hStart + wrapRadians(ws.arrHeadingRad - hStart);
    const spanS = Math.max(1e-9, cumChainS[w] - cumChainS[wAnchor]);
    for (let k = wAnchor + 1; k < w; k += 1) {
      const hInterp = hStart + (hEnd - hStart) * ((cumChainS[k] - cumChainS[wAnchor]) / spanS);
      arrHead[k] = hInterp;
      depHead[k] = hInterp;
    }
    arrHead[w] = hEnd;
    if (w < segCount) depHead[w] = ws.hasStationaryHeadingBreak ? ws.depHeadingRad : hEnd;
    wAnchor = w;
  }
  if (wpArrNode[0] !== wpDepNode[0]) {
    const b0 = 6 * wpArrNode[0];
    X[b0] = rawWps[0].x; X[b0 + 1] = rawWps[0].y; X[b0 + 2] = arrHead[0];
  }

  const hardJerkActive = phys.hardMaxJerkMps3 > 0 || phys.hardMaxAngJerkRadps3 > 0;
  const useCurvProfile = !hardJerkActive && !homotopyChains && useDrawnGuess;

  if (useCurvProfile) {
    const segGeom = computePolylineSpeedProfile(chains, headingPlan, pathDoc, 0.96 * phys.vLim, 0.88 * phys.aLim, 0.88 * phys.aTanPosLim, 0.88 * phys.aTanNegLim);
    for (let s = 0; s < segCount; s += 1) {
      const sg = segGeom[s], m = sg.pts.length;
      const tTotal = sg.t[m - 1], dh = arrHead[s + 1] - depHead[s];
      T[s] = Math.max(Math.max(0.08, segMinT[s] * 2), tTotal, Math.abs(dh) / (0.65 * phys.wLim) + (Math.abs(dh) > 0.05 ? 0.08 : 0));
      const scaleV = tTotal > 1e-6 ? tTotal / T[s] : 1;
      const k0 = segStartNode[s], nInt = intervalsPerSeg[s];
      const isBreakStart = headingPlan.waypoints[s].hasStationaryHeadingBreak;
      const isTan = headingPlan.segTangent[s];
      for (let j = 0; j <= nInt; j += 1) {
        if (s > 0 && j === 0 && !isBreakStart) continue;
        const k = k0 + j, u = j === 0 ? 0 : (j === nInt ? 1 : nodeU[k]), tq = u * tTotal;
        let lo = 0, hi = m - 1;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (sg.t[mid] <= tq) lo = mid; else hi = mid; }
        const f = Math.max(0, Math.min(1, (tq - sg.t[lo]) / Math.max(1e-12, sg.t[hi] - sg.t[lo])));
        const tx = sg.tx[lo] + (sg.tx[hi] - sg.tx[lo]) * f, ty = sg.ty[lo] + (sg.ty[hi] - sg.ty[lo]) * f;
        const tn = Math.hypot(tx, ty) || 1, spd = (sg.v[lo] + (sg.v[hi] - sg.v[lo]) * f) * scaleV;
        X[6 * k] = sg.pts[lo].x + (sg.pts[hi].x - sg.pts[lo].x) * f;
        X[6 * k + 1] = sg.pts[lo].y + (sg.pts[hi].y - sg.pts[lo].y) * f;
        X[6 * k + 3] = (tx / tn) * spd;
        X[6 * k + 4] = (ty / tn) * spd;
        if (isTan) {
          const des = Math.atan2(ty, tx) + headingPlan.revRad;
          X[6 * k + 2] = j === 0 ? depHead[s] : X[6 * (k - 1) + 2] + wrapRadians(des - X[6 * (k - 1) + 2]);
        } else {
          X[6 * k + 2] = depHead[s] + dh * u;
        }
      }
      if (isBreakStart) {
        X[6 * k0] = rawWps[s].x; X[6 * k0 + 1] = rawWps[s].y; X[6 * k0 + 2] = depHead[s];
        X[6 * k0 + 3] = 0; X[6 * k0 + 4] = 0; X[6 * k0 + 5] = 0;
      }
    }
    // Smooth finite-difference omega across all nodes (continuous across non-stopped waypoints)
    for (let s = 0; s < segCount; s += 1) {
      const k0 = segStartNode[s], k1 = segEndNode[s];
      const segU = (idx: number) => (idx === k1 ? 1 : (idx === k0 ? 0 : nodeU[idx]));
      for (let k = k0; k <= k1; k += 1) {
        const dtL = k > k0 ? T[s] * (segU(k) - segU(k - 1)) : 0;
        const dtR = k < k1 ? T[s] * (segU(k + 1) - segU(k)) : 0;
        if (dtL > 1e-6 && dtR > 1e-6) X[6 * k + 5] = (X[6 * (k + 1) + 2] - X[6 * (k - 1) + 2]) / (dtL + dtR);
        else if (dtR > 1e-6) X[6 * k + 5] = (X[6 * (k + 1) + 2] - X[6 * k + 2]) / dtR;
        else if (dtL > 1e-6) X[6 * k + 5] = (X[6 * k + 2] - X[6 * (k - 1) + 2]) / dtL;
      }
    }
  } else {
    // C2 quintic / homotopy polyline seed
    for (let s = 0; s < segCount; s += 1) {
      const pts = chains[s], cum = [0];
      for (let i = 1; i < pts.length; i += 1) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
      const len = cum[cum.length - 1], dh = Math.abs(arrHead[s + 1] - depHead[s]);
      let tsEst = Math.max(Math.min(0.18, segMinT[s] * 3), len / (0.65 * phys.vLim) + Math.min(0.12, len / Math.max(1.0, 2 * phys.vLim)), dh / (0.65 * phys.wLim) + (dh > 0.05 ? 0.1 : 0));
      if (phys.hardMaxJerkMps3 > 0 && len > 1e-4) {
        tsEst = Math.max(tsEst, (1.875 * len) / Math.max(0.2, 0.92 * phys.vLim), Math.sqrt((5.78 * len) / Math.max(0.2, 0.92 * phys.aLim)), Math.cbrt((60 * len) / Math.max(0.2, 0.92 * phys.hardMaxJerkMps3)));
      }
      if (phys.hardMaxAngJerkRadps3 > 0 && dh > 1e-4) {
        tsEst = Math.max(tsEst, (1.875 * dh) / Math.max(0.1, 0.92 * phys.wLim), Math.sqrt((5.78 * dh) / Math.max(0.1, 0.92 * phys.alphaLim)), Math.cbrt((60 * dh) / Math.max(0.1, 0.92 * phys.hardMaxAngJerkRadps3)));
      }
      T[s] = tsEst;
      const stop0 = headingPlan.waypoints[s].isStopped, stop1 = headingPlan.waypoints[s + 1].isStopped;
      const k0 = segStartNode[s], nInt = intervalsPerSeg[s], isBreakStart = headingPlan.waypoints[s].hasStationaryHeadingBreak;
      for (let j = 0; j <= nInt; j += 1) {
        if (s > 0 && j === 0 && !isBreakStart) continue;
        const k = k0 + j, u = j === 0 ? 0 : (j === nInt ? 1 : nodeU[k]);
        let su = u, dsu = 1;
        if (stop0 && stop1) { const u2 = u * u, u3 = u2 * u; su = 10 * u3 - 15 * u3 * u + 6 * u3 * u2; dsu = 30 * u2 - 60 * u3 + 30 * u3 * u; }
        else if (stop0) { const u2 = u * u; su = 2 * u2 * u - u2 * u2; dsu = 6 * u2 - 4 * u2 * u; }
        else if (stop1) { const v = 1 - u, v2 = v * v; su = 1 - (2 * v2 * v - v2 * v2); dsu = 6 * v2 - 4 * v2 * v; }
        const target = su * len;
        let ci = 0;
        while (ci + 1 < cum.length - 1 && cum[ci + 1] < target) ci += 1;
        const segL = Math.max(1e-9, cum[ci + 1] - cum[ci]);
        const f = len > 1e-9 ? Math.max(0, Math.min(1, (target - cum[ci]) / segL)) : 0;
        const dx = pts[ci + 1] ? pts[ci + 1].x - pts[ci].x : 1, dy = pts[ci + 1] ? pts[ci + 1].y - pts[ci].y : 0;
        const spd = (len * dsu) / T[s];
        X[6 * k] = pts[ci].x + dx * f; X[6 * k + 1] = pts[ci].y + dy * f;
        X[6 * k + 2] = depHead[s] + (arrHead[s + 1] - depHead[s]) * su;
        X[6 * k + 3] = len > 1e-9 ? (dx / segL) * spd : 0;
        X[6 * k + 4] = len > 1e-9 ? (dy / segL) * spd : 0;
        X[6 * k + 5] = ((arrHead[s + 1] - depHead[s]) * dsu) / T[s];
      }
    }
  }

  for (let w = 0; w <= segCount; w += 1) {
    if (headingPlan.waypoints[w].isStopped) {
      for (const k of [wpArrNode[w], wpDepNode[w]]) { X[6 * k + 3] = 0; X[6 * k + 4] = 0; X[6 * k + 5] = 0; }
    }
  }

  // Rule-aware warm-start shifts: KeepPartNearPoint, KeepInRegion, AimPartAtPoint
  for (const pr of pointRules) {
    const w0 = pr.startWaypoint, w1 = pr.endWaypoint ?? pr.startWaypoint;
    if (w1 === w0) {
      const kArr = wpArrNode[w0];
      let h = X[6 * kArr + 2];
      if (w0 > 0 && !rawWps[w0].thetaOn && headingPlan.segTangent[w0 - 1]) {
        h = Math.atan2(pr.targetM.y - rawWps[w0 - 1].y, pr.targetM.x - rawWps[w0 - 1].x) + headingPlan.revRad;
        X[6 * kArr + 2] = h;
      }
      const co = Math.cos(h), sn = Math.sin(h);
      const tcx = pr.targetM.x - (co * pr.partOffsetM.x - sn * pr.partOffsetM.y);
      const tcy = pr.targetM.y - (sn * pr.partOffsetM.x + co * pr.partOffsetM.y);
      const dx = tcx - X[6 * kArr], dy = tcy - X[6 * kArr + 1];
      if (w0 > 0) {
        const kPrev = segStartNode[w0 - 1], span = Math.max(1, kArr - kPrev);
        for (let k = kPrev + 1; k <= kArr; k += 1) { const u = (k - kPrev) / span; X[6 * k] += dx * u; X[6 * k + 1] += dy * u; }
      } else { X[6 * kArr] = tcx; X[6 * kArr + 1] = tcy; }
      if (wpDepNode[w0] !== kArr) { X[6 * wpDepNode[w0]] = tcx; X[6 * wpDepNode[w0] + 1] = tcy; }
      if (w0 < segCount) {
        const kDep = segStartNode[w0], kNext = segEndNode[w0], span = Math.max(1, kNext - kDep);
        for (let k = kDep + 1; k < kNext; k += 1) { const u = 1 - (k - kDep) / span; X[6 * k] += dx * u; X[6 * k + 1] += dy * u; }
      }
    } else {
      const k0 = segStartNode[w0], k1 = segEndNode[w1 - 1];
      const h0 = X[6 * k0 + 2], dh = X[6 * k1 + 2] - h0;
      const totalT = Math.max(0.25, Math.abs(dh) / (0.6 * phys.wLim) + 0.15);
      for (let s = w0; s < w1; s += 1) T[s] = Math.max(T[s], totalT / (w1 - w0));
      const totalSpan = Math.max(1, k1 - k0), omega = dh / totalT;
      for (let s = w0; s < w1; s += 1) {
        for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
          const h = h0 + dh * ((k - k0) / totalSpan), co = Math.cos(h), sn = Math.sin(h);
          const offX = co * pr.partOffsetM.x - sn * pr.partOffsetM.y, offY = sn * pr.partOffsetM.x + co * pr.partOffsetM.y;
          X[6 * k] = pr.targetM.x - offX; X[6 * k + 1] = pr.targetM.y - offY; X[6 * k + 2] = h;
          X[6 * k + 3] = offY * omega; X[6 * k + 4] = -offX * omega; X[6 * k + 5] = omega;
        }
      }
    }
  }
  if (regionRules.length > 0) {
    const rInset = footprintInscribedRadius(robotFootprintVertices(robot)) + 0.02;
    const locked = new Set<number>();
    for (let w = 0; w <= segCount; w += 1) if (!freePositions.has(w)) { locked.add(wpArrNode[w]); locked.add(wpDepNode[w]); }
    for (const kr of regionRules) {
      for (let s = kr.startWaypoint; s < (kr.endWaypoint ?? kr.startWaypoint); s += 1) {
        for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
          if (locked.has(k)) continue;
          const x = X[6 * k], y = X[6 * k + 1];
          if (kr.shape.kind === "circle") {
            const dx = x - kr.shape.centerM.x, dy = y - kr.shape.centerM.y, d = Math.hypot(dx, dy);
            const maxD = Math.max(0, kr.shape.radiusM - rInset);
            if (d > maxD && d > 1e-9) { X[6 * k] = kr.shape.centerM.x + (dx / d) * maxD; X[6 * k + 1] = kr.shape.centerM.y + (dy / d) * maxD; }
          } else {
            const xm = 0.5 * (kr.shape.xMin + kr.shape.xMax), ym = 0.5 * (kr.shape.yMin + kr.shape.yMax);
            X[6 * k] = Math.max(Math.min(xm, kr.shape.xMin + rInset), Math.min(Math.max(xm, kr.shape.xMax - rInset), x));
            X[6 * k + 1] = Math.max(Math.min(ym, kr.shape.yMin + rInset), Math.min(Math.max(ym, kr.shape.yMax - rInset), y));
          }
        }
      }
    }
  }
  for (const ar of aimRules) {
    const rx = ar.partOffsetM?.x ?? 0, ry = ar.partOffsetM?.y ?? 0, yawOff = ar.yawOffsetRad ?? 0;
    for (let s = ar.startWaypoint; s < ar.endWaypoint; s += 1) {
      for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
        if (k === wpArrNode[0] || k === wpArrNode[segCount]) continue;
        const dx = ar.targetM.x - (X[6 * k] + Math.cos(X[6 * k + 2]) * rx - Math.sin(X[6 * k + 2]) * ry);
        const dy = ar.targetM.y - (X[6 * k + 1] + Math.sin(X[6 * k + 2]) * rx + Math.cos(X[6 * k + 2]) * ry);
        if (Math.hypot(dx, dy) < 0.20) continue;
        const desired = Math.atan2(dy, dx) - yawOff;
        X[6 * k + 2] = k === segStartNode[s] && s === 0 ? desired : X[6 * (k - 1) + 2] + wrapRadians(desired - X[6 * (k - 1) + 2]);
      }
    }
  }
  return { X, T };
}

/** Fully qualify `planPath` (Normal) before allowing the no-slower-than-Normal guard. */
function qualifyNormalIncumbent(
  normalTraj: PlannerResult | null, normalHasCollisions: boolean, pathDoc: PathDoc, robot: RobotConfig,
  field: FieldReference, phys: ResolvedPhysics, useObstacles: boolean, obstacleModel: ObstacleModel | null,
  clearanceMarginM: number, chordLaneRules: readonly StayInLaneRule[], regionRules: readonly KeepInRegionRule[],
  pointRules: readonly KeepPartNearPointRule[], aimRules: readonly AimPartAtPointRule[],
): { qualified: boolean; normalSamples: GenerateSample[] } {
  const fail = { qualified: false, normalSamples: [] as GenerateSample[] };
  if (!normalTraj || normalHasCollisions || normalTraj.samples.length < 2) return fail;
  const samples = normalTraj.samples, wpIdx = normalTraj.waypointSampleIndices;
  if (!wpIdx || wpIdx.length !== pathDoc.waypoints.length) return fail;
  try {
    if (useObstacles) {
      if (routeSafetyIssue(robot, normalTraj, field)) return fail;
      if (obstacleModel) {
        const reqClr = Math.max(0, clearanceMarginM), budget = { remaining: 65_536 };
        let prev = undefined;
        for (let i = 1; i < samples.length; i += 1) {
          const st = certifyEuclideanClearanceSweepLinear(samples[i - 1], samples[i], obstacleModel, reqClr, budget, prev);
          prev = st.endClearance;
          if (st.status !== "clear") return fail;
        }
      }
    }
    const segCount = pathDoc.waypoints.length - 1;
    const timeline = buildTimelineFromTrajectory(pathDoc, samples, wpIdx, normalTraj.stationaryActions);
    const { validationInput } = buildTimelineValidationInput(phys.physInput, timeline);
    if (validateOptimizedTrajectory(validationInput, samples, { angularKinematics: "sample", exportedTurns: true }).violations.length > 0) return fail;
    if (!evaluateJerkDiagnostics(pathDoc, normalTraj).valid) return fail;

    const plannedRobot = planningRobotForPath(robot, pathDoc);
    const canonical = buildCanonicalPathState(validationInput.path, samples);
    const tangents = canonical.points.map((p) => p.tangentRad);
    const normalGenSamples = toGenerateSamples(samples, tangents);
    const dense = densifyRobotSamples(samples, tangents, canonical.points.map((p) => p.curvatureInvM));
    const forces = buildModuleForces(plannedRobot, dense.samples, dense.travelHeadings, dense.curvatures);
    if (!checkElectricalBus(plannedRobot, toGenerateSamples(dense.samples, dense.travelHeadings), forces, phys.modRobot).valid) return fail;

    const segStartN = timeline.waypoints.slice(0, segCount).map((w) => w.departure.sampleIndex);
    const segEndN = timeline.waypoints.slice(1).map((w) => w.arrival.sampleIndex);
    for (const sr of chordLaneRules) {
      if (certifyChordLaneContinuous(normalGenSamples, segStartN, segEndN, samples, timeline, pathDoc.waypoints, sr) > monotoneZeroTol(sr.maxDistanceM, 1e-5)) return fail;
    }
    const verts = obstacleModel?.vertices ?? robotFootprintVertices(robot);
    for (const kr of regionRules) {
      const r = certifyKeepInRegionContinuous(normalGenSamples, wpIdx, segStartN, segEndN, samples, timeline, verts, kr);
      if (r.inconclusive || r.maxViolationM > 1e-9) return fail;
    }
    if (pointRules.length > 0) {
      const d = certifyPartRulesContinuous(normalGenSamples, wpIdx, segStartN, segEndN, samples, timeline, pointRules);
      if (pointRules.some((r, i) => d[i] > monotoneZeroTol(r.maxRadiusM, 1e-4))) return fail;
    }
    if (aimRules.length > 0) {
      const e = certifyAimRulesContinuous(normalGenSamples, wpIdx, segStartN, segEndN, samples, timeline, aimRules);
      if (aimRules.some((r, i) => e[i] > (r.toleranceRad ?? LOOK_AT_DEFAULT_TOL_RAD) / DEG)) return fail;
    }
    return { qualified: true, normalSamples: normalGenSamples };
  } catch {
    return fail;
  }
}

/** Find apex / Fréchet bottleneck pins on segments violating continuous StayInLane(drawn) Fréchet. */
function collectFrechetPins(
  core: CoreSolveResult, cert: CertifiedTrajectoryOutput, mesh: CollocationMesh,
  polylines: readonly DrawnSegmentPolyline[], segDrawnLaneLimit: readonly (number | null)[],
  freePositions: ReadonlySet<number>, existing: readonly FrechetPin[],
): FrechetPin[] {
  const out: FrechetPin[] = [...existing];
  for (let s = 0; s < mesh.segCount; s += 1) {
    const lim = segDrawnLaneLimit[s];
    if (lim === null || !Number.isFinite(lim) || lim <= 0 || cert.curveDeviation.perSegmentFrechetM[s] <= lim) continue;
    const poly = polylines[s].points, pinEffR = Math.max(0.0005, lim - Math.min(0.009, 0.16 * lim) - polylines[s].epsCurveM);
    const segInts: number[] = [];
    for (let e = 0; e < mesh.nIntervals; e += 1) if (mesh.intSeg[e] === s) segInts.push(e);
    if (segInts.length === 0) continue;
    const firstE = segInts[0], lastE = segInts[segInts.length - 1];
    const cands: Array<{ d: number; e: number; u: number; qx: number; qy: number }> = [];
    const jStart = freePositions.has(s) ? 0 : 1, jEnd = freePositions.has(s + 1) ? poly.length - 1 : poly.length - 2;
    for (let j = jStart; j <= jEnd; j += 1) {
      const qp = poly[j];
      let bestD2 = Number.POSITIVE_INFINITY, bestE = firstE, bestU = 0.5;
      for (const e of segInts) {
        const b0 = 6 * mesh.intNode0[e], b1 = 6 * mesh.intNode1[e];
        const x0 = core.X[b0], y0 = core.X[b0 + 1], dx = core.X[b1] - x0, dy = core.X[b1 + 1] - y0, l2 = dx * dx + dy * dy;
        let u = l2 > 1e-12 ? Math.max(0, Math.min(1, ((qp.x - x0) * dx + (qp.y - y0) * dy) / l2)) : 0.5;
        if (e === firstE && !freePositions.has(s) && u < 1) u = 1;
        if (e === lastE && !freePositions.has(s + 1) && u > 0) u = 0;
        const d2 = (x0 + u * dx - qp.x) ** 2 + (y0 + u * dy - qp.y) ** 2;
        if (d2 < bestD2) { bestD2 = d2; bestE = e; bestU = u; }
      }
      const d = Math.sqrt(bestD2);
      if (d > 0.94 * pinEffR) cands.push({ d, e: bestE, u: bestU, qx: qp.x, qy: qp.y });
    }
    let added = 0;
    const minSep = Math.max(0.06, 0.75 * pinEffR);
    for (const c of cands.sort((a, b) => b.d - a.d)) {
      if (added >= 3) break;
      if (out.some((p) => Math.hypot(p.qx - c.qx, p.qy - c.qy) < minSep)) continue;
      out.push({ e: c.e, u: c.u, qx: c.qx, qy: c.qy, effR: pinEffR });
      added += 1;
    }
    const k0 = mesh.segStartNode[s], k1 = mesh.segEndNode[s];
    if (added === 0 && k1 - k0 >= 2) {
      const mPoly = poly.length, mGen = k1 - k0 + 1;
      const dp = new Float64Array(mPoly * mGen), bt = new Uint8Array(mPoly * mGen);
      for (let i = 0; i < mPoly; i += 1) {
        for (let j = 0; j < mGen; j += 1) {
          const d = Math.hypot(poly[i].x - core.X[6 * (k0 + j)], poly[i].y - core.X[6 * (k0 + j) + 1]);
          if (i === 0 && j === 0) { dp[0] = d; continue; }
          let prev = Number.POSITIVE_INFINITY, dir = 0;
          if (i > 0 && dp[(i - 1) * mGen + j] < prev) { prev = dp[(i - 1) * mGen + j]; dir = 1; }
          if (j > 0 && dp[i * mGen + j - 1] < prev) { prev = dp[i * mGen + j - 1]; dir = 2; }
          if (i > 0 && j > 0 && dp[(i - 1) * mGen + j - 1] < prev) { prev = dp[(i - 1) * mGen + j - 1]; dir = 3; }
          dp[i * mGen + j] = Math.max(d, prev); bt[i * mGen + j] = dir;
        }
      }
      let ci = mPoly - 1, cj = mGen - 1, worstD = -1, worstI = 0, worstJ = 1;
      while (ci > 0 || cj > 0) {
        if ((cj > 0 || freePositions.has(s)) && (cj < mGen - 1 || freePositions.has(s + 1))) {
          const d = Math.hypot(poly[ci].x - core.X[6 * (k0 + cj)], poly[ci].y - core.X[6 * (k0 + cj) + 1]);
          if (d > worstD) { worstD = d; worstI = ci; worstJ = cj; }
        }
        const dir = bt[ci * mGen + cj];
        if (dir === 1) ci -= 1; else if (dir === 2) cj -= 1; else if (dir === 3) { ci -= 1; cj -= 1; } else break;
      }
      if (worstD > 0.94 * pinEffR) {
        const qx = poly[worstI].x, qy = poly[worstI].y;
        if (!out.some((p) => Math.hypot(p.qx - qx, p.qy - qy) < minSep)) {
          out.push({ e: worstJ === 0 ? firstE : firstE + Math.max(0, worstJ - 1), u: worstJ === 0 ? 0.0 : 1.0, qx, qy, effR: pinEffR });
        }
      }
    }
  }
  return out;
}

interface CandidateCheck { ok: boolean; failureKind?: GenerateFailureKind; reason?: string; conflictSegment?: number; }
interface EvaluatedCandidate { core: CoreSolveResult; cert: CertifiedTrajectoryOutput; chk: CandidateCheck; pins: FrechetPin[]; obsPins: ObstacleWitnessPin[]; score: number; meanY: number; }

/** Main production Generate solver entry point (PR 1 core, switched off and unreachable in the app). */
export function generateTrajectory(input: GenerateInput): GenerateResult {
  const tStart = performance.now();
  const safeInput = input && typeof input === "object" ? input : ({} as GenerateInput);
  const pathDoc = safeInput.path, robot = safeInput.robot;
  const field: FieldReference = safeInput.field ?? ACTIVE_FIELD_REFERENCE;
  const rawOpts = safeInput.options;
  const opts = rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {};
  const physicsMode = opts.physicsMode === "matched-choreo" ? "matched-choreo" : "bordeaux";
  const requestedDrivingStyle = opts.drivingStyle ?? "auto";
  const curveSmoothing = opts.curveSmoothing === "bounded-g2" ? "bounded-g2" : "legacy";
  const emitProgress = (ev: Omit<GenerateProgressEvent, "elapsedMs">) => {
    if (typeof opts.onProgress === "function") opts.onProgress({ ...ev, elapsedMs: performance.now() - tStart });
  };

  let resolvedStyle: { resolved: "balanced" | "fast" | "smooth"; isMaxAll: boolean } = {
    resolved: physicsMode === "matched-choreo" ? "fast" : "balanced", isMaxAll: false,
  };
  try { resolvedStyle = resolveDrivingStyle(requestedDrivingStyle, pathDoc, robot, physicsMode); } catch { /* reported by preflight */ }

  const emptyFailure = (failureKind: GenerateFailureKind, reason: string, extra: Partial<GenerateResult> = {}): GenerateResult => ({
    ok: false, reason, failureKind, physicsMode, requestedDrivingStyle,
    drivingStyle: resolvedStyle.resolved, isMaxAll: resolvedStyle.isMaxAll,
    totalTimeS: Number.NaN, movingDistanceM: Number.NaN, executedDistanceM: Number.NaN,
    solveMs: performance.now() - tStart, newtonIters: 0, remappingIterations: 0,
    maxKinematicResidual: Number.POSITIVE_INFINITY, maxConstraintViolation: Number.POSITIVE_INFINITY,
    routeSignature: "clear",
    shapeGuidance: { active: false, guideCostS: 0, perSegmentGuided: [], perSegmentScaleM: [], maxDeviationFromDrawnM: Number.NaN, perSegmentDeviationM: [] },
    curveDeviation: { maxFwdM: Number.NaN, maxRevM: Number.NaN, maxBidirM: Number.NaN, maxFrechetM: Number.NaN, perSegmentFwdM: [], perSegmentFwdLowerM: [], perSegmentRevM: [], perSegmentFrechetM: [], perSegmentEpsCurveM: [], perSegmentInconclusive: [] },
    laneRuleMaxDistM: [], regionRuleMaxViolationM: [], partRuleMaxDistM: [], aimRuleMaxErrDeg: [],
    bordeauxValidation: { valid: false, violationCount: 0, kinds: [] },
    jerkDiagnostics: { valid: false, maxLinearJerkMps3: Number.NaN, maxAngularJerkDegps3: Number.NaN, messages: [] },
    minWheelLoadFrac: Number.NaN, electricalValid: false, electricalEvaluated: false, exportedForcesValid: false,
    routeSafetyValid: false, subdivisionValid: false,
    trackingRisk: { peakLatAccelUtil: Number.NaN, rmsJerkMps3: Number.NaN, highLatTimeS: Number.NaN },
    usedNoSlowerGuard: false, samples: [], bordeauxSamples: [], waypointSampleIndices: [],
    stationaryActions: [], markers: [], diagnostics: [], solvedRollingForces: [], exportedModuleForces: [],
    ...extra,
  });

  emitProgress({ stage: "preflight" });
  const preflight = validateGeneratePreflight(pathDoc, robot, rawOpts, opts.curveSmoothing ?? "legacy");
  if (preflight.error) {
    return emptyFailure(preflight.error.failureKind, preflight.error.reason, {
      conflictSegment: preflight.error.conflictSegment, conflictWaypoint: preflight.error.conflictWaypoint,
    });
  }

  const respectRanges = opts.respectRanges ?? true;
  const effectivePathDoc: PathDoc = respectRanges ? pathDoc : { ...pathDoc, ranges: [] };

  let phys: ResolvedPhysics;
  try {
    phys = resolvePhysics(effectivePathDoc, robot, physicsMode, resolvedStyle.resolved, resolvedStyle.isMaxAll, opts.drivingStyleOverrides, opts.matchedChoreo);
  } catch (err) {
    return emptyFailure("unsupported", err instanceof Error ? err.message : String(err));
  }

  const segCount = effectivePathDoc.waypoints.length - 1;
  const polylines = buildDrawnPolylines(effectivePathDoc, 128, curveSmoothing);
  const headingPlan = compileHeadingPlan(effectivePathDoc);
  const freePositions = new Set<number>(opts.freeWaypointPositions ?? []);
  for (let s = 0; s < segCount; s += 1) {
    const pts = polylines[s].points;
    const drawnLen = pts.length >= 2 ? pts[pts.length - 1].s - pts[0].s : 0;
    if (!freePositions.has(s) && !freePositions.has(s + 1) && drawnLen < MIN_SEGMENT_LENGTH_M - 1e-9) {
      return emptyFailure("unsupported", `Segment ${s + 1} length (${(drawnLen * 1000).toFixed(3)} mm) is below the minimum supported length (1 mm).`, { conflictSegment: s });
    }
  }
  const softGuide = normalizeSoftGuide(opts.softGuide, physicsMode);
  const useDrawnGuess = opts.useDrawnGuess ?? true;

  const { stayInLane: stayInLaneRules, keepInRegion: regionRules, keepPartNearPoint: pointRules } = preflight.rules;
  const chordLaneRules = stayInLaneRules.filter((r) => r.reference === "chord");
  const aimRules: AimPartAtPointRule[] = [...preflight.rules.aimPartAtPoint, ...headingPlan.lookAtAimRules];
  const segDrawnLaneLimit: (number | null)[] = new Array(segCount).fill(null);
  for (const sr of stayInLaneRules) {
    if (sr.reference !== "drawn") continue;
    for (let s = sr.startWaypoint; s < sr.endWaypoint; s += 1) {
      segDrawnLaneLimit[s] = segDrawnLaneLimit[s] === null ? sr.maxDistanceM : Math.min(segDrawnLaneLimit[s]!, sr.maxDistanceM);
    }
  }

  const useObstacles = opts.obstacles?.enabled ?? (physicsMode === "bordeaux");
  const clearanceMarginM = opts.obstacles?.clearanceMarginM ?? 0.01;
  const obstacleModel = useObstacles ? buildObstacleModel(robot, opts.obstacles?.extraBoxes) : null;
  if (useObstacles && obstacleModel) {
    const blocked = findBlockedWaypoint(pathDoc, obstacleModel, freePositions);
    if (blocked) {
      return emptyFailure("infeasible-waypoint",
        blocked.tooTall ? `Waypoint ${blocked.waypoint + 1} lies inside ${blocked.obstacle}, which the robot is too tall to pass under.` : `Waypoint ${blocked.waypoint + 1} overlaps ${blocked.obstacle} and cannot be cleared.`,
        { conflictObstacle: blocked.obstacle, conflictWaypoint: blocked.waypoint });
    }
    const provenBlock = findProvenBlockedShapeSegment(polylines, segDrawnLaneLimit, obstacleModel, clearanceMarginM);
    if (provenBlock) {
      return emptyFailure("infeasible-shape-obstacle",
        provenBlock.tooTall ? `Segment ${provenBlock.segment + 1} cannot clear ${provenBlock.obstacle} (robot is too tall) within the StayInLane limit at any heading.` : `Segment ${provenBlock.segment + 1} cannot clear ${provenBlock.obstacle} within the StayInLane limit at any heading.`,
        { conflictObstacle: provenBlock.obstacle, conflictSegment: provenBlock.segment });
    }
  }

  // Fast direct check of drawn polyline against obstacles (avoids eager planPath)
  let drawnHitsObstacle = false, drawnNearObstacle = false;
  if (useObstacles && obstacleModel) {
    const budget = { remaining: 8_192 }, nearThresh = obstacleModel.radius + 0.50;
    for (let s = 0; s < segCount; s += 1) {
      const pts = polylines[s].points, nP = pts.length;
      const h0 = headingPlan.waypoints[s].hasStationaryHeadingBreak ? headingPlan.waypoints[s].depHeadingRad : headingPlan.waypoints[s].arrHeadingRad;
      const dh = wrapRadians(headingPlan.waypoints[s + 1].arrHeadingRad - h0);
      if (!drawnHitsObstacle) {
        let prev = undefined;
        for (let i = 1; i < nP; i += 1) {
          const st = certifyEuclideanClearanceSweepLinear(
            { x: pts[i - 1].x, y: pts[i - 1].y, headingRad: h0 + (dh * (i - 1)) / Math.max(1, nP - 1) },
            { x: pts[i].x, y: pts[i].y, headingRad: h0 + (dh * i) / Math.max(1, nP - 1) },
            obstacleModel, 0, budget, prev,
          );
          prev = st.endClearance;
          if (st.status !== "clear") { drawnHitsObstacle = true; break; }
        }
      }
      for (let i = 0; i < nP && !drawnNearObstacle; i += 4) {
        const p = pts[i];
        for (const obs of obstacleModel.obstacles) {
          if (Math.hypot(Math.max(0, obs.xMin - p.x, p.x - obs.xMax), Math.max(0, obs.yMin - p.y, p.y - obs.yMax)) < nearThresh) { drawnNearObstacle = true; break; }
        }
      }
    }
  }

  const straightChordHomotopic = Boolean(useObstacles && obstacleModel && freePositions.size === 0 && !drawnHitsObstacle && !anyObstacleBetweenDrawnAndChord(polylines, obstacleModel));
  const homoEntries = (useObstacles && obstacleModel && (drawnHitsObstacle || drawnNearObstacle))
    ? buildHomotopySeeds(pathDoc.waypoints, obstacleModel).map((chains) => {
      const isStraightChord = chains.every((ch) => ch.length === 2);
      return {
        chains,
        isStraightChord,
        homotopicToDrawn: isStraightChord && straightChordHomotopic,
        seedSig: computeRouteSignature(chains.flat(), obstacleModel),
      };
    }) : [];

  // Lazy cached Normal baseline (first-pass duration pre-bound skips full planPath when unbeatable)
  let normalCache: { computed: boolean; fastBoundS: number | null; traj: PlannerResult | null; hasCollisions: boolean; qual: ReturnType<typeof qualifyNormalIncumbent> | null } = { computed: false, fastBoundS: null, traj: null, hasCollisions: false, qual: null };
  const getLazyNormalBoundS = (): number => {
    if (normalCache.fastBoundS === null) {
      const fp = fixedGeometryFirstPassTime({ path: effectivePathDoc, robot, field, samplesPerSegment: 32 });
      if (fp !== null && Number.isFinite(fp)) {
        let waitS = 0;
        for (const wp of effectivePathDoc.waypoints) if (wp.stop && (wp.wait ?? 0) > 0) waitS += wp.wait!;
        normalCache.fastBoundS = 0.95 * (fp + waitS);
      } else {
        normalCache.fastBoundS = 0;
      }
    }
    return normalCache.fastBoundS;
  };
  const getLazyNormal = () => {
    if (!normalCache.computed) {
      normalCache.computed = true;
      try {
        const res = planPath({ path: effectivePathDoc, robot, field, samplesPerSegment: 32 });
        normalCache.traj = res.status === "ok" ? res.trajectory : null;
        normalCache.hasCollisions = Boolean(res.issues.some((iss) => iss.code === "field-collision"));
      } catch { normalCache.traj = null; }
    }
    return normalCache;
  };

  const checkAcceptable = (core: CoreSolveResult, cert: CertifiedTrajectoryOutput): CandidateCheck => {
    if (core.cancelled || opts.abortSignal?.aborted) return { ok: false, failureKind: "cancelled", reason: "Generate was cancelled." };
    if (cert.stationaryError) return { ok: false, failureKind: "infeasible-rules", reason: `Stationary action failed: ${cert.stationaryError}` };
    if (useObstacles && !cert.routeSafetyValid) return { ok: false, failureKind: cert.routeSafetyInconclusive ? "inconclusive" : "validation-failed", reason: cert.routeSafetyMessage ?? "Trajectory failed continuous obstacle clearance certification." };
    for (let s = 0; s < segCount; s += 1) {
      const lim = segDrawnLaneLimit[s];
      if (lim === null || !Number.isFinite(lim)) continue;
      if (cert.curveDeviation.perSegmentInconclusive[s]) return { ok: false, failureKind: "inconclusive", conflictSegment: s, reason: `Segment ${s + 1} continuous StayInLane bound was inconclusive within subdivision budget.` };
      const allowed = monotoneZeroTol(lim, 1e-5);
      if (cert.curveDeviation.perSegmentFwdM[s] > allowed) return { ok: false, failureKind: "infeasible-rules", conflictSegment: s, reason: `Segment ${s + 1} strayed ${(cert.curveDeviation.perSegmentFwdM[s] * 100).toFixed(2)} cm from the drawn curve (StayInLane limit ${(lim * 100).toFixed(1)} cm).` };
      if (cert.curveDeviation.perSegmentFrechetM[s] > allowed) return { ok: false, failureKind: "infeasible-rules", conflictSegment: s, reason: `Segment ${s + 1} violated ordered correspondence (continuous Fréchet ${(cert.curveDeviation.perSegmentFrechetM[s] * 100).toFixed(2)} cm > ${(lim * 100).toFixed(1)} cm).` };
    }
    for (let ci = 0; ci < stayInLaneRules.length; ci += 1) {
      const r = stayInLaneRules[ci];
      if (cert.laneRuleMaxDistM[ci] > monotoneZeroTol(r.maxDistanceM, 1e-5)) return { ok: false, failureKind: "infeasible-rules", conflictSegment: r.startWaypoint, reason: `${r.reference === "chord" ? "Chord" : "Drawn"} StayInLane "${r.label ?? `#${ci + 1}`}" strayed ${(cert.laneRuleMaxDistM[ci] * 100).toFixed(2)} cm (limit ${(r.maxDistanceM * 100).toFixed(1)} cm).` };
    }
    if (cert.regionRuleInconclusive) return { ok: false, failureKind: "inconclusive", reason: "KeepInRegion continuous rotated-footprint bound was inconclusive within subdivision budget." };
    for (let ri = 0; ri < regionRules.length; ri += 1) {
      if (cert.regionRuleMaxViolationM[ri] > 1e-9) return { ok: false, failureKind: "infeasible-rules", conflictSegment: regionRules[ri].startWaypoint, reason: `KeepInRegion "${regionRules[ri].label ?? `#${ri + 1}`}" exceeded boundary by ${(cert.regionRuleMaxViolationM[ri] * 100).toFixed(2)} cm.` };
    }
    for (let pi = 0; pi < pointRules.length; pi += 1) {
      if (cert.partRuleMaxDistM[pi] > monotoneZeroTol(pointRules[pi].maxRadiusM, 1e-4)) return { ok: false, failureKind: "infeasible-rules", reason: `Part rule "${pointRules[pi].label ?? `#${pi + 1}`}" exceeded radius (${(cert.partRuleMaxDistM[pi] * 100).toFixed(2)} cm > ${(pointRules[pi].maxRadiusM * 100).toFixed(1)} cm).` };
    }
    for (let ai = 0; ai < aimRules.length; ai += 1) {
      const limDeg = (aimRules[ai].toleranceRad ?? LOOK_AT_DEFAULT_TOL_RAD) / DEG;
      if (cert.aimRuleMaxErrDeg[ai] > limDeg) return { ok: false, failureKind: "infeasible-rules", reason: `Aim rule "${aimRules[ai].label ?? `#${ai + 1}`}" exceeded aim tolerance (${cert.aimRuleMaxErrDeg[ai].toFixed(2)} deg > ${limDeg.toFixed(2)} deg).` };
    }
    if (!core.converged) return { ok: false, failureKind: "non-convergent", reason: `Solver did not converge within tolerance (eq=${core.maxEq.toExponential(2)}, ineq=${core.maxIneq.toExponential(2)}).` };
    if (!cert.headingTargetsValid) return { ok: false, failureKind: "infeasible-rules", reason: cert.headingTargetsReason ?? "Final trajectory did not satisfy authored heading targets or directed rotation branches." };
    if (physicsMode === "bordeaux") {
      if (!cert.jerkDiagnostics.valid) return { ok: false, failureKind: "infeasible-rules", reason: cert.jerkDiagnostics.messages[0] ?? "Final trajectory exceeded authored maxJerk / maxAngJerk limits." };
      if (!cert.bordeauxValidation.valid) return { ok: false, failureKind: "validation-failed", reason: `Bordeaux validation failed (${cert.bordeauxValidation.kinds.join(", ")}).` };
      if (!cert.electricalValid) return { ok: false, failureKind: "validation-failed", reason: "Shared-bus electrical check (predictBus) failed on solver allocation." };
      if (phys.hasLoadTransfer && cert.minWheelLoadFrac < 0.03) return { ok: false, failureKind: "validation-failed", reason: `Full-contact wheel load check failed (minimum wheel load fraction ${(cert.minWheelLoadFrac * 100).toFixed(2)}% < 3.0%).` };
      if (!cert.exportedForcesValid) return { ok: false, failureKind: "validation-failed", reason: "Exported BDX module forces failed finiteness or shared-bus electrical check (predictBus)." };
    }
    if (!cert.kinematicValid) return { ok: false, failureKind: "validation-failed", reason: cert.kinematicReason ?? "Exported pose kinematics disagreed with reported values or exceeded limits." };
    if (!cert.subdivisionValid) return { ok: false, failureKind: "validation-failed", reason: cert.subdivisionError ?? "Export subdivision check failed." };
    return { ok: true };
  };

  let segLengthsM = polylines.map((p) => (p.points.length >= 2 ? Math.max(1e-6, p.points[p.points.length - 1].s - p.points[0].s) : 1e-6));
  let segArcProfiles: SegArcProfile[] | undefined;
  const previousSig = opts.previousSamples && opts.previousSamples.length >= 2 ? computeRouteSignature(opts.previousSamples, obstacleModel) : null;

  let totalIters = 0, remappingIterations = 0, usedNoSlowerGuard = false, remappingConverged = true;
  let winning: EvaluatedCandidate | null = null;
  let prevRemapSeed: { X: Float64Array; T: Float64Array; mesh: CollocationMesh } | null = null;
  let prevRemapRes: number[] | null = null;

  for (let remapRound = 0; remapRound < MAX_REMAPPING_ROUNDS; remapRound += 1) {
    if (opts.abortSignal?.aborted) return emptyFailure("cancelled", "Generate was cancelled.");
    remappingIterations = remapRound + 1;
    if (remapRound > 0) emitProgress({ stage: "remapping", remappingRound: remapRound + 1 });

    const meshBuild = buildCollocationMesh(
      effectivePathDoc, phys, headingPlan, polylines, segLengthsM, opts.intervalsPerSegment,
      segDrawnLaneLimit, pointRules, aimRules, respectRanges, segArcProfiles,
    );
    if (meshBuild.error || !meshBuild.mesh) {
      return emptyFailure(meshBuild.error?.failureKind ?? "infeasible-rules", meshBuild.error?.reason ?? "Failed to construct collocation mesh.", {
        conflictSegment: meshBuild.error?.conflictSegment, conflictWaypoint: meshBuild.error?.conflictWaypoint, remappingIterations,
      });
    }
    const mesh = meshBuild.mesh;
    const prob: PreparedSolveProblem = {
      pathDoc: effectivePathDoc, robot, mesh, headingPlan, polylines, segDrawnLaneLimit,
      chordLaneRules, regionRules, pointRules, aimRules, freePositions,
      obstacleModel, clearanceMarginM, useObstacles, softGuide, abortSignal: opts.abortSignal,
    };

    const evaluateCore = (core: CoreSolveResult, certPhys: ResolvedPhysics, pins: FrechetPin[], obsPins: ObstacleWitnessPin[], certMode: "intermediate" | "final"): EvaluatedCandidate => {
      const cert = certifyGeneratedTrajectory(
        core.X, core.T, core.Z, mesh, headingPlan, effectivePathDoc, robot, field, certPhys,
        polylines, segDrawnLaneLimit, stayInLaneRules, regionRules, pointRules, aimRules,
        useObstacles, obstacleModel, clearanceMarginM, certMode,
      );
      const meanY = cert.bordeauxSamples.length > 0 ? cert.bordeauxSamples.reduce((a, p) => a + p.y, 0) / cert.bordeauxSamples.length : 0;
      return { core, cert, chk: checkAcceptable(core, cert), pins, obsPins, score: cert.totalTimeS + core.guideCostS, meanY };
    };

    const attempt = (
      seed: { X: Float64Array; T: Float64Array; Z?: Float64Array }, solvePhys: ResolvedPhysics, certPhys: ResolvedPhysics,
      maxOuter: number, pins: FrechetPin[] = [], obsPins: ObstacleWitnessPin[] = [], solveOpts?: CoreSolveOptions,
    ): EvaluatedCandidate | null => {
      const core = runCoreSolve(prob, solvePhys, seed, maxOuter, pins, obsPins, solveOpts);
      totalIters += core.newtonIters;
      return core.cancelled ? null : evaluateCore(core, certPhys, pins, obsPins, "intermediate");
    };

    emitProgress({ stage: "seeding", remappingRound: remapRound + 1 });
    const seedsToTry: Array<{ seed: { X: Float64Array; T: Float64Array }; isStraightChord: boolean; homotopicToDrawn: boolean; seedSig: string | null }> = [];
    if (prevRemapSeed) seedsToTry.push({ seed: remapCollocationSeed(prevRemapSeed.X, prevRemapSeed.T, prevRemapSeed.mesh, mesh), isStraightChord: false, homotopicToDrawn: false, seedSig: null });
    else if (!drawnHitsObstacle) seedsToTry.push({ seed: buildWarmStart(prob, phys, null, useDrawnGuess), isStraightChord: false, homotopicToDrawn: false, seedSig: null });
    for (const h of homoEntries) seedsToTry.push({ seed: buildWarmStart(prob, phys, h.chains, useDrawnGuess), isStraightChord: h.isStraightChord, homotopicToDrawn: h.homotopicToDrawn, seedSig: h.seedSig });
    if (seedsToTry.length === 0) seedsToTry.push({ seed: buildWarmStart(prob, phys, null, useDrawnGuess), isStraightChord: false, homotopicToDrawn: false, seedSig: null });

    const certifiedCandidates: EvaluatedCandidate[] = [];
    let bestFailure: EvaluatedCandidate | null = null;
    const hardJerkActive = phys.hardMaxJerkMps3 > 0 || phys.hardMaxAngJerkRadps3 > 0;
    const maxOuterDefault = hardJerkActive ? 14 : 10;

    for (let cIdx = 0; cIdx < seedsToTry.length; cIdx += 1) {
      if (opts.abortSignal?.aborted) return emptyFailure("cancelled", "Generate was cancelled.");
      const { seed, isStraightChord, homotopicToDrawn, seedSig } = seedsToTry[cIdx];
      const needPrevClass = previousSig !== null && seedSig === previousSig && !certifiedCandidates.some((c) => c.cert.routeSignature === previousSig);
      if (cIdx > 0 && certifiedCandidates.length > 0 && isStraightChord && !needPrevClass
        && (homotopicToDrawn || (seedSig !== null && certifiedCandidates.some((c) => c.cert.routeSignature === seedSig)))) continue;
      emitProgress({ stage: "solving", candidateIndex: cIdx, candidateCount: seedsToTry.length, remappingRound: remapRound + 1 });

      let core: CoreSolveResult;
      if (cIdx > 0 && certifiedCandidates.length > 0 && !hardJerkActive) {
        const screen = runCoreSolve(prob, phys, seed, 4, [], [], { minOuter: 2, strictMaxOuter: true });
        totalIters += screen.newtonIters;
        if (screen.cancelled) return emptyFailure("cancelled", "Generate was cancelled.");
        const screenPts = Array.from({ length: mesh.nNodes }, (_, k) => ({ x: screen.X[6 * k], y: screen.X[6 * k + 1] }));
        const screenSig = computeRouteSignature(screenPts, obstacleModel);
        let screenT = 0;
        for (let s = 0; s < segCount; s += 1) screenT += screen.T[s];
        const screenScore = screenT + screen.guideCostS;
        const bestScore = Math.min(...certifiedCandidates.map((c) => c.score));
        const sameClass = certifiedCandidates.find((c) => c.cert.routeSignature === screenSig);
        const keepForPrev = previousSig !== null && screenSig === previousSig && !sameClass;
        if (!keepForPrev && ((sameClass && screenScore >= sameClass.score - 0.015) || (!sameClass && screenScore > bestScore + 0.30))) continue;
        core = screen.converged ? screen : runCoreSolve(prob, phys, { X: screen.X, T: screen.T, Z: screen.Z }, maxOuterDefault - 3, [], [], { minOuter: 2, warmDuals: screen.duals });
        if (!screen.converged) { totalIters += core.newtonIters; if (core.cancelled) return emptyFailure("cancelled", "Generate was cancelled."); }
      } else {
        core = runCoreSolve(prob, phys, seed, maxOuterDefault);
        totalIters += core.newtonIters;
        if (core.cancelled) return emptyFailure("cancelled", "Generate was cancelled.");
      }

      emitProgress({ stage: "certifying", candidateIndex: cIdx, candidateCount: seedsToTry.length });
      let ev = evaluateCore(core, phys, [], [], "intermediate");

      for (let oRound = 0; oRound < 3 && !ev.chk.ok && ev.core.converged && useObstacles && !ev.cert.routeSafetyValid && !ev.cert.routeSafetyInconclusive && ev.cert.obstacleWitness; oRound += 1) {
        if (opts.abortSignal?.aborted) return emptyFailure("cancelled", "Generate was cancelled.");
        const w = ev.cert.obstacleWitness;
        const nextObsPins = [...ev.obsPins, { e: w.e, u: w.u, obsIdx: w.obsIdx, isWall: w.isWall, marginM: Math.max(0.025, clearanceMarginM + 0.025 + oRound * 0.015) }];
        const pol = attempt({ X: ev.core.X, T: ev.core.T, Z: ev.core.Z }, phys, phys, maxOuterDefault, ev.pins, nextObsPins, { minOuter: 2, warmDuals: ev.core.duals });
        if (!pol) return emptyFailure("cancelled", "Generate was cancelled.");
        if (pol.chk.ok || (pol.core.converged && (pol.cert.routeSafetyValid || !pol.cert.obstacleWitness || pol.cert.obstacleWitness.minClearanceM > w.minClearanceM))) ev = pol;
        else break;
      }

      for (let fRound = 0; fRound < 2 && !ev.chk.ok && ev.core.converged && ev.chk.failureKind === "infeasible-rules"; fRound += 1) {
        if (opts.abortSignal?.aborted) return emptyFailure("cancelled", "Generate was cancelled.");
        const nextPins = collectFrechetPins(ev.core, ev.cert, mesh, polylines, segDrawnLaneLimit, freePositions, ev.pins);
        if (nextPins.length === ev.pins.length) break;
        const pol = attempt({ X: ev.core.X, T: ev.core.T, Z: ev.core.Z }, phys, phys, maxOuterDefault, nextPins, ev.obsPins, { minOuter: 2 });
        if (!pol) return emptyFailure("cancelled", "Generate was cancelled.");
        if (pol.chk.ok || (pol.core.converged && pol.cert.curveDeviation.maxFrechetM < ev.cert.curveDeviation.maxFrechetM)) ev = pol;
        else break;
      }

      if (!ev.chk.ok && (ev.chk.failureKind === "infeasible-rules" || ev.chk.failureKind === "non-convergent") && (stayInLaneRules.length > 0 || regionRules.length > 0)) {
        const relaxedOpts: CoreSolveOptions = { laneMarginScale: 0, regionPadScale: 0.15 };
        let relaxed = attempt(seed, phys, phys, maxOuterDefault, [], ev.obsPins, relaxedOpts);
        if (!relaxed) return emptyFailure("cancelled", "Generate was cancelled.");
        if (!relaxed.chk.ok && relaxed.core.converged && relaxed.chk.failureKind === "infeasible-rules" && stayInLaneRules.length > 0) {
          const nextPins = collectFrechetPins(relaxed.core, relaxed.cert, mesh, polylines, segDrawnLaneLimit, freePositions, relaxed.pins);
          if (nextPins.length > 0) {
            const pol = attempt({ X: relaxed.core.X, T: relaxed.core.T, Z: relaxed.core.Z }, phys, phys, maxOuterDefault, nextPins, relaxed.obsPins, { ...relaxedOpts, minOuter: 2 });
            if (!pol) return emptyFailure("cancelled", "Generate was cancelled.");
            if (pol.chk.ok) relaxed = pol;
          }
        }
        if (relaxed.chk.ok) ev = relaxed;
      }

      if (!ev.chk.ok && ev.core.converged && ev.chk.failureKind === "validation-failed" && physicsMode === "bordeaux" && (!useObstacles || ev.cert.routeSafetyValid)) {
        for (const sc of [0.92, 0.85]) {
          const tighterPhys: ResolvedPhysics = {
            ...phys, fTrac0: phys.fTrac0 * sc, invFTrac02: phys.invFTrac02 / (sc * sc), fMotorCap: phys.fMotorCap * sc,
            invFMotor2: phys.invFMotor2 / (sc * sc), fStallLine: phys.fStallLine * sc, fMotorCapElec: phys.fMotorCapElec * sc,
            invFMotorCapElec2: phys.invFMotorCapElec2 / (sc * sc), fBrakeCapElec: phys.fBrakeCapElec * sc,
            aMotorChassis: phys.aMotorChassis * sc, aLim: phys.aLim * sc, aTanPosLim: phys.aTanPosLim * sc,
            aTanNegLim: phys.aTanNegLim * sc, alphaLim: phys.alphaLim * sc,
          };
          const tight = attempt({ X: ev.core.X, T: ev.core.T, Z: ev.core.Z }, tighterPhys, phys, maxOuterDefault, ev.pins, ev.obsPins, { minOuter: 2, warmDuals: ev.core.duals });
          if (!tight) return emptyFailure("cancelled", "Generate was cancelled.");
          if (tight.chk.ok) { ev = tight; break; }
        }
      }

      if (ev.chk.ok) certifiedCandidates.push(ev);
      else if (!bestFailure) bestFailure = ev;
    }

    const checkRemapConverged = (cand: EvaluatedCandidate) => {
      const nextLens = cand.cert.movingSegLengthsM.map((l) => Math.max(1e-6, l));
      const nextProfiles = cand.cert.movingSegArcProfiles;
      const nextMeshCheck = buildCollocationMesh(
        effectivePathDoc, phys, headingPlan, polylines, nextLens, opts.intervalsPerSegment,
        segDrawnLaneLimit, pointRules, aimRules, respectRanges, nextProfiles,
      );
      if (nextMeshCheck.error || !nextMeshCheck.mesh) {
        return { converged: false, error: nextMeshCheck.error ?? { failureKind: "infeasible-rules" as const, reason: "Dynamic anchor remapping encountered conflicting heading targets." }, nextLens, nextProfiles, topologyChanged: true, residual: [] as number[] };
      }
      const shift = measureAnchorShift(mesh, nextMeshCheck.mesh);
      return { converged: !shift.topologyChanged && shift.maxFracShift < REMAPPING_FRAC_TOL && shift.maxDistShiftM < REMAPPING_DIST_TOL_M, nextLens, nextProfiles, topologyChanged: shift.topologyChanged, residual: shift.residual };
    };

    const advanceRemap = (remap: ReturnType<typeof checkRemapConverged>, cand: EvaluatedCandidate) => {
      let signDot = 0;
      const comparable = prevRemapRes !== null && !remap.topologyChanged && prevRemapRes.length === remap.residual.length;
      if (comparable) {
        for (let i = 0; i < remap.residual.length; i += 1) signDot += prevRemapRes![i] * remap.residual[i];
      }
      const oscillating = remap.topologyChanged || (comparable && signDot < 0);
      const alpha = remapRound === 0 || !oscillating ? 1.0 : (remapRound === 1 ? 0.85 : 0.55);
      const blended = blendArcProfiles(segArcProfiles, segLengthsM, remap.nextProfiles, remap.nextLens, alpha);
      segLengthsM = blended.segLengthsM; segArcProfiles = blended.segArcProfiles;
      prevRemapRes = remap.topologyChanged ? null : remap.residual;
      remappingConverged = false;
      return { X: cand.core.X, T: cand.core.T, mesh };
    };

    if (certifiedCandidates.length === 0) {
      if (mesh.hasDynamicAnchors && remapRound + 1 < MAX_REMAPPING_ROUNDS && bestFailure && bestFailure.core.converged) {
        const remap = checkRemapConverged(bestFailure);
        if (remap.error) return emptyFailure(remap.error.failureKind, remap.error.reason, { remappingIterations, newtonIters: totalIters });
        if (remap.converged) { winning = bestFailure; remappingConverged = true; break; }
        winning = bestFailure;
        prevRemapSeed = advanceRemap(remap, bestFailure);
        continue;
      }
      winning = bestFailure; remappingConverged = true;
      break;
    }

    const finalizeCandidate = (cand: EvaluatedCandidate): EvaluatedCandidate => {
      const cert = finalizeCertifiedCandidate(cand.cert, mesh, robot, field, polylines, segDrawnLaneLimit, useObstacles);
      return { ...cand, cert, chk: checkAcceptable(cand.core, cert) };
    };

    // Homotopy route-class selection (lowest T + J_guide per class, incumbent deadband + 25 ms switch hysteresis)
    const byClass = new Map<string, EvaluatedCandidate>();
    for (const c of certifiedCandidates) {
      const prev = byClass.get(c.cert.routeSignature);
      if (!prev || c.score < prev.score) byClass.set(c.cert.routeSignature, c);
    }
    const rawClasses = [...byClass.values()];
    let classes = rawClasses;
    let classesFinalized = false;
    if (rawClasses.length > 1) {
      // Exact continuous Fréchet + full route-safety check before drawn-side tie-breaking across multiple classes
      const finAll = rawClasses.map(finalizeCandidate);
      const validFin = finAll.filter((c) => c.chk.ok);
      classesFinalized = true;
      if (validFin.length === 0) {
        winning = finAll[0];
        if (!mesh.hasDynamicAnchors || remapRound + 1 >= MAX_REMAPPING_ROUNDS) { remappingConverged = true; break; }
        const remap = checkRemapConverged(finAll[0]);
        if (remap.error) return emptyFailure(remap.error.failureKind, remap.error.reason, { remappingIterations, newtonIters: totalIters });
        if (remap.converged) { remappingConverged = true; break; }
        prevRemapSeed = advanceRemap(remap, finAll[0]);
        continue;
      }
      classes = validFin;
    }
    const finByClass = new Map<string, EvaluatedCandidate>(classes.map((c) => [c.cert.routeSignature, c]));
    const incumbent: EvaluatedCandidate = (previousSig ? finByClass.get(previousSig) : null)
      ?? [...classes].sort((a, b) => {
        const dDiff = a.cert.curveDeviation.maxFrechetM - b.cert.curveDeviation.maxFrechetM;
        if (Math.abs(dDiff) > DRAWN_DEADBAND_M) return dDiff;
        const yDiff = b.meanY - a.meanY;
        return Math.abs(yDiff) > 1e-3 ? yDiff : a.cert.routeSignature.localeCompare(b.cert.routeSignature);
      })[0];
    let chosen = incumbent;
    for (const c of classes) {
      if (c.cert.routeSignature !== incumbent.cert.routeSignature
        && c.score < chosen.score - ROUTE_CLASS_HYSTERESIS_S && c.score < incumbent.score - ROUTE_CLASS_HYSTERESIS_S) {
        chosen = c;
      }
    }

    // Lazy fully-qualified Normal incumbent guard (fast first-pass lower bound skips full planPath when unbeatable)
    usedNoSlowerGuard = false;
    let chosenFinalized = classesFinalized;
    if (phys.noSlowerThanNormalGuard && pointRules.length === 0 && physicsMode === "bordeaux" && curveSmoothing === "legacy" && chosen.score > getLazyNormalBoundS() + 0.002) {
      const nc = getLazyNormal();
      if (nc.traj && !nc.hasCollisions && chosen.score > nc.traj.totalTimeS + 0.002) {
        if (!nc.qual) {
          nc.qual = qualifyNormalIncumbent(nc.traj, nc.hasCollisions, effectivePathDoc, robot, field, phys, useObstacles, obstacleModel, clearanceMarginM, chordLaneRules, regionRules, pointRules, aimRules);
        }
        if (nc.qual.qualified) {
          const normalRisk = computeTrackingRisk(nc.qual.normalSamples, phys.latEdgeARef, phys.latEdgeThresh);
          for (const scale of [0.3, 0.0]) {
            const lighterPhys: ResolvedPhysics = { ...phys, latEdgeWeight: phys.latEdgeWeight * scale, jerkWeight: phys.jerkWeight * scale };
            const retry = attempt({ X: chosen.core.X, T: chosen.core.T, Z: chosen.core.Z }, lighterPhys, lighterPhys, 7, chosen.pins, chosen.obsPins, { minOuter: 2, warmDuals: chosen.core.duals });
            if (!retry) return emptyFailure("cancelled", "Generate was cancelled.");
            if (!retry.chk.ok) continue;
            const scoreMargin = retry.cert.routeSignature !== chosen.cert.routeSignature ? ROUTE_CLASS_HYSTERESIS_S : 1e-4;
            const risk = retry.cert.trackingRisk;
            if (retry.score < chosen.score - scoreMargin
              && risk.peakLatAccelUtil <= Math.max(normalRisk.peakLatAccelUtil + 0.05, 0.92)
              && risk.rmsJerkMps3 <= Math.max(normalRisk.rmsJerkMps3 * 1.15, 22)) {
              const finRetry = finalizeCandidate(retry);
              if (finRetry.chk.ok) {
                chosen = finRetry;
                chosenFinalized = true;
                usedNoSlowerGuard = true;
                if (chosen.score <= nc.traj.totalTimeS + 0.001) break;
              }
            }
          }
        }
      }
    }

    if (!chosenFinalized) {
      chosen = finalizeCandidate(chosen);
      if (!chosen.chk.ok) {
        for (const alt of classes) {
          if (alt.core === chosen.core) continue;
          const finAlt = finalizeCandidate(alt);
          if (finAlt.chk.ok) { chosen = finAlt; break; }
        }
      }
    }
    winning = chosen;

    if (!mesh.hasDynamicAnchors) { remappingConverged = true; break; }
    const remap = checkRemapConverged(chosen);
    if (remap.error) return emptyFailure(remap.error.failureKind, remap.error.reason, { remappingIterations });
    if (remap.converged) { remappingConverged = true; break; }
    prevRemapSeed = advanceRemap(remap, chosen);
  }

  emitProgress({ stage: "done", remappingRound: remappingIterations });
  if (!winning) return emptyFailure("non-convergent", "No trajectory candidate was produced.", { remappingIterations });
  if (!remappingConverged) {
    return emptyFailure("non-convergent", `Dynamic dist/param range or rotation-target arc-length remapping did not converge within ${MAX_REMAPPING_ROUNDS} rounds.`, { remappingIterations, newtonIters: totalIters });
  }

  const { core: bestCore, cert: bestCert, chk: bestCheck } = winning;
  return {
    ok: bestCheck.ok, reason: bestCheck.reason, failureKind: bestCheck.failureKind, conflictSegment: bestCheck.conflictSegment,
    physicsMode, requestedDrivingStyle, drivingStyle: resolvedStyle.resolved, isMaxAll: resolvedStyle.isMaxAll,
    totalTimeS: bestCert.totalTimeS, movingDistanceM: bestCert.movingDistanceM, executedDistanceM: bestCert.executedDistanceM,
    solveMs: performance.now() - tStart, newtonIters: totalIters, remappingIterations,
    maxKinematicResidual: bestCore.maxEq, maxConstraintViolation: bestCore.maxIneq, routeSignature: bestCert.routeSignature,
    shapeGuidance: {
      active: bestCore.segGuideActive.some(Boolean), guideCostS: bestCore.guideCostS,
      perSegmentGuided: bestCore.segGuideActive, perSegmentScaleM: bestCore.segGuideScaleM,
      maxDeviationFromDrawnM: bestCert.curveDeviation.maxFwdM, perSegmentDeviationM: bestCert.curveDeviation.perSegmentFwdM,
    },
    curveDeviation: bestCert.curveDeviation, laneRuleMaxDistM: bestCert.laneRuleMaxDistM,
    regionRuleMaxViolationM: bestCert.regionRuleMaxViolationM, partRuleMaxDistM: bestCert.partRuleMaxDistM,
    aimRuleMaxErrDeg: bestCert.aimRuleMaxErrDeg, bordeauxValidation: bestCert.bordeauxValidation,
    jerkDiagnostics: bestCert.jerkDiagnostics, minWheelLoadFrac: bestCert.minWheelLoadFrac,
    electricalValid: bestCert.electricalValid, electricalEvaluated: bestCert.electricalEvaluated,
    exportedForcesValid: bestCert.exportedForcesValid, routeSafetyValid: bestCert.routeSafetyValid,
    routeSafetyMessage: bestCert.routeSafetyMessage, subdivisionValid: bestCert.subdivisionValid,
    subdivisionError: bestCert.subdivisionError, trackingRisk: bestCert.trackingRisk, usedNoSlowerGuard,
    samples: bestCert.samples, bordeauxSamples: bestCert.bordeauxSamples, waypointSampleIndices: bestCert.waypointSampleIndices,
    stationaryActions: bestCert.stationaryActions, markers: bestCert.markers, diagnostics: bestCert.diagnostics,
    solvedRollingForces: bestCert.solvedRollingForces, exportedModuleForces: bestCert.exportedModuleForces,
    ...(bestCheck.ok ? { plannerResult: bestCert.plannerResult } : {}),
  };
}
