import { robotFootprintVertices } from "../../agent/robotFootprint";
import { movingTurnDelta, wrapRadians } from "../../math/angles";
import { FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../../math/fieldBounds";
import type { ControlPoint, PathDoc, RobotConfig } from "../../types";
import { spansOverLookAtPoint } from "../headingTransitions";
import { waypointTurnDelta } from "../stationaryActions";
import {
  closestOnPolylineInto,
  computeSoftGuideScales,
  evalSoftGuideScalar,
  type DrawnSegmentPolyline,
  type PolylineProjection,
} from "./geometry";
import { buildMovingHeadingChains, type ChainTargetInput, type CompiledHeadingPlan } from "./heading";
import { condense5x5, createBorderedBandedWorkspace, solveBorderedBanded } from "./linearAlgebra";
import { rotatedFootprintBoxClearanceInto, type ObstacleModel, type PolygonBoxClearance } from "./obstacles";
import type { ResolvedPhysics } from "./physics";
import type { CollocationMesh } from "./ranges";
import type {
  AimPartAtPointRule,
  KeepInRegionRule,
  KeepPartNearPointRule,
  StayInLaneRule,
} from "./types";

const DEG = Math.PI / 180;
const LOOK_AT_DEFAULT_TOL_RAD = 2.0 * DEG;

export interface FrechetPin { e: number; u: number; qx: number; qy: number; effR: number; }
export interface ObstacleWitnessPin { e: number; u: number; obsIdx: number; isWall: boolean; marginM: number; }
export interface NormalizedSoftGuideConfig {
  enabled: boolean; weight: number; huberDelta: number; scaleMode: "blend" | "leg"; skipPointRule: boolean;
}
export interface PreparedSolveProblem {
  pathDoc: PathDoc; robot: RobotConfig; mesh: CollocationMesh; headingPlan: CompiledHeadingPlan;
  polylines: DrawnSegmentPolyline[]; segDrawnLaneLimit: (number | null)[];
  chordLaneRules: StayInLaneRule[]; regionRules: KeepInRegionRule[];
  pointRules: KeepPartNearPointRule[]; aimRules: AimPartAtPointRule[];
  freePositions: Set<number>; obstacleModel: ObstacleModel | null;
  clearanceMarginM: number; useObstacles: boolean; softGuide: NormalizedSoftGuideConfig; abortSignal?: AbortSignal;
}
export interface CoreSolveDuals {
  rhoEq: number; rhoIneq: number; rhoQuad: number; lamEq: Float64Array; muIneq: Float64Array;
  nEq: number; nIneq: number; offObsPin: number; nObsPin: number; outerDone: number;
}
export interface CoreSolveOptions {
  minOuter?: number; strictMaxOuter?: boolean; warmDuals?: CoreSolveDuals;
  laneMarginScale?: number; regionPadScale?: number;
}
export interface CoreSolveResult {
  converged: boolean; cancelled: boolean; X: Float64Array; T: Float64Array; Z: Float64Array;
  newtonIters: number; maxEq: number; maxIneq: number; guideCostS: number;
  segGuideActive: boolean[]; segGuideScaleM: number[]; duals: CoreSolveDuals;
}
interface PoseSite { k: number; e: number; }

const OBS_SCAN_US = [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875] as const;
const OBS_SCAN_W: readonly [number, number, number, number][] = OBS_SCAN_US.map((u) => {
  const u2 = u * u, u3 = u2 * u;
  return [1 - 3 * u2 + 2 * u3, 3 * u2 - 2 * u3, u - 2 * u2 + u3, -u2 + u3];
});
const SHAPE_SUB_W: readonly [number, number, number][] = [
  [0.75, 0.25, 0.09375],
  [0.5, 0.5, 0.125],
  [0.25, 0.75, 0.09375],
];

const JERK_1D_SCRATCH = { obj: 0, j: 0, wJ: 0, c0: 0, c1: 0, c2: 0, tA: 0, tB: 0 };

/**
 * Exact 1D discrete-jerk objective and partial-derivative coefficients used directly inside
 * `runCoreSolve` and verified by finite-difference unit tests.
 */
export function evalDiscreteJerk1DInto(
  v0: number, v1: number, v2: number,
  dt: number, dtN: number, invTs: number, invTsN: number,
  effJerkW: number,
  out: typeof JERK_1D_SCRATCH,
): void {
  const invDt = 1 / dt;
  const invDtN = 1 / dtN;
  const ax = (v1 - v0) * invDt;
  const axN = (v2 - v1) * invDtN;
  const dtAvg = 0.5 * (dt + dtN);
  const invDtAvg = 1 / dtAvg;
  const j = (axN - ax) * invDtAvg;
  const wJ = effJerkW * dtAvg;
  out.obj = 0.5 * wJ * j * j;
  out.j = j;
  out.wJ = wJ;
  out.c0 = invDt * invDtAvg;
  out.c1 = -(invDt + invDtN) * invDtAvg;
  out.c2 = invDtN * invDtAvg;
  out.tA = (ax - 0.25 * j * dt) * invTs * invDtAvg;
  out.tB = (-axN - 0.25 * j * dtN) * invTsN * invDtAvg;
}

/** Finite-difference test entrypoint wrapping the real `evalDiscreteJerk1DInto` helper. */
export function evalDiscreteJerkTermForTest(
  v0: number, v1: number, v2: number,
  T0: number, M0: number, T1: number, M1: number,
  effJerkW: number,
  sameSegment: boolean,
): { obj: number; dv0: number; dv1: number; dv2: number; dT0: number; dT1: number } {
  const t1 = sameSegment ? T0 : T1;
  const out = { ...JERK_1D_SCRATCH };
  evalDiscreteJerk1DInto(v0, v1, v2, T0 / M0, t1 / M1, 1 / T0, 1 / t1, effJerkW, out);
  const wGj = out.wJ * out.j;
  return {
    obj: out.obj,
    dv0: wGj * out.c0,
    dv1: wGj * out.c1,
    dv2: wGj * out.c2,
    dT0: sameSegment ? wGj * (out.tA + out.tB) : wGj * out.tA,
    dT1: sameSegment ? 0 : wGj * out.tB,
  };
}

/**
 * Run the unified direct-collocation Augmented Lagrangian Newton solver for one warm start.
 */
export function runCoreSolve(
  prob: PreparedSolveProblem,
  phys: ResolvedPhysics,
  seedInit: { X: Float64Array; T: Float64Array; Z?: Float64Array },
  maxOuter = 10,
  frechetPins: readonly FrechetPin[] = [],
  obstaclePins: readonly ObstacleWitnessPin[] = [],
  solveOpts: CoreSolveOptions = {},
): CoreSolveResult {
  const {
    pathDoc, mesh, headingPlan, polylines, segDrawnLaneLimit, chordLaneRules,
    regionRules, pointRules, aimRules, freePositions, obstacleModel,
    clearanceMarginM, useObstacles, softGuide, abortSignal,
  } = prob;
  const {
    segCount, nNodes, nIntervals: N, intervalsPerSeg, segStartNode, segEndNode, wpArrNode, wpDepNode,
    intNode0, intNode1, intSeg, intDtFrac, nodeSeg, segMinT,
    targetNodeHeadings, nodeVLim, nodeWLim, intATanPos, intATanNeg, intAlphaLim,
  } = mesh;
  const segLenRef = new Float64Array(segCount);
  const segDynScale = new Float64Array(segCount);
  for (let s = 0; s < segCount; s += 1) {
    const pts = polylines[s].points;
    const sLen = pts.length >= 2 ? Math.max(1e-4, pts[pts.length - 1].s - pts[0].s) : 1e-4;
    segLenRef[s] = sLen;
    segDynScale[s] = Math.min(300, Math.max(1, 0.05 / Math.max(1e-4, sLen / Math.max(1, intervalsPerSeg[s]))));
  }
  const segDriftPos = new Float64Array(segCount);
  const segDriftH = new Float64Array(segCount);
  const {
    mass, moi, rMod2, modRobot, basis, nFlat, hasLoadTransfer, hasElectrical,
    cxM, cyM, vMax, rawFreeSpeedElec, invFTrac02, invFMotor2,
    fStallLine, fMotorCapElec, invFMotorCapElec2, fBrakeCapElec, aMotorChassis,
    aLim, hardMaxJerkMps3, hardMaxAngJerkRadps3,
    latEdgeThresh, latEdgeWeight, latEdgeARef, jerkWeight, jerkInvAScale2,
    regA, regAlpha, regZ,
  } = phys;
  const { bpFlat } = basis;
  const nX = 6 * nNodes;
  const nZ = 5 * N;
  const hasSoftJerk = jerkWeight > 0;
  const hasHardLinJerk = phys.physicsMode === "bordeaux" && hardMaxJerkMps3 > 0;
  const hasHardAngJerk = phys.physicsMode === "bordeaux" && hardMaxAngJerkRadps3 > 0;
  const bw = hasSoftJerk || hasHardLinJerk || hasHardAngJerk ? 17 : 11;
  const stride = bw + 1;

  // 1) Boundary condition flags, initial state projection, and heading chains
  const rawWps = pathDoc.waypoints;
  const fixed = new Uint8Array(nX);
  const seamPosTies: Array<{ kArr: number; kDep: number }> = [];
  const X = new Float64Array(seedInit.X);
  const T = new Float64Array(seedInit.T);
  const Z = seedInit.Z ? new Float64Array(seedInit.Z) : new Float64Array(nZ);

  for (let w = 0; w <= segCount; w += 1) {
    const wSpec = headingPlan.waypoints[w];
    const kArr = wpArrNode[w];
    const kDep = wpDepNode[w];
    if (!freePositions.has(w)) {
      fixed[6 * kArr] = 1; fixed[6 * kArr + 1] = 1;
      X[6 * kArr] = rawWps[w].x; X[6 * kArr + 1] = rawWps[w].y;
      if (kDep !== kArr) {
        fixed[6 * kDep] = 1; fixed[6 * kDep + 1] = 1;
        X[6 * kDep] = rawWps[w].x; X[6 * kDep + 1] = rawWps[w].y;
      }
    } else {
      if (!seedInit.Z) {
        const pr = pointRules.find((r) => r.startWaypoint <= w && (r.endWaypoint ?? r.startWaypoint) >= w);
        if (pr) {
          const h0 = X[6 * kArr + 2];
          const dx = X[6 * kArr] + Math.cos(h0) * pr.partOffsetM.x - Math.sin(h0) * pr.partOffsetM.y - pr.targetM.x;
          const dy = X[6 * kArr + 1] + Math.sin(h0) * pr.partOffsetM.x + Math.cos(h0) * pr.partOffsetM.y - pr.targetM.y;
          const dist = Math.hypot(dx, dy);
          if (dist > pr.maxRadiusM) {
            const shift = dist - pr.maxRadiusM * 0.5;
            X[6 * kArr] -= (dx / dist) * shift;
            X[6 * kArr + 1] -= (dy / dist) * shift;
          }
        }
      }
      if (kDep !== kArr) {
        seamPosTies.push({ kArr, kDep });
        X[6 * kDep] = X[6 * kArr]; X[6 * kDep + 1] = X[6 * kArr + 1];
      }
    }
    if (wSpec.arrFixHeading) fixed[6 * kArr + 2] = 1;
    if (kDep !== kArr && wSpec.depFixHeading) fixed[6 * kDep + 2] = 1;
    if (wSpec.isStopped) {
      for (const kn of kDep !== kArr ? [kArr, kDep] : [kArr]) {
        fixed[6 * kn + 3] = 1; fixed[6 * kn + 4] = 1; fixed[6 * kn + 5] = 1;
        X[6 * kn + 3] = 0; X[6 * kn + 4] = 0; X[6 * kn + 5] = 0;
      }
    }
  }

  // Non-zero endpoint velocity along drawn departure / arrival tangent
  const startTan = polylines[0].points[0];
  const lastPoly = polylines[segCount - 1].points;
  const endTan = lastPoly[lastPoly.length - 1];
  if (headingPlan.startVelReq > 1e-4) {
    const k0 = wpDepNode[0];
    X[6 * k0 + 3] = headingPlan.startVelReq * startTan.tx;
    X[6 * k0 + 4] = headingPlan.startVelReq * startTan.ty;
    X[6 * k0 + 5] = 0;
    fixed[6 * k0 + 3] = 1; fixed[6 * k0 + 4] = 1;
  }
  if (headingPlan.goalVelReq > 1e-4) {
    const kN = wpArrNode[segCount];
    X[6 * kN + 3] = headingPlan.goalVelReq * endTan.tx;
    X[6 * kN + 4] = headingPlan.goalVelReq * endTan.ty;
    X[6 * kN + 5] = 0;
    fixed[6 * kN + 3] = 1; fixed[6 * kN + 4] = 1;
  }

  // Seed unfixed tangent & lookAt segment headings smoothly so law-boundary anchors carry the incoming reference
  const seedLawSegment = (s: number, refStart?: number) => {
    const k0 = segStartNode[s], k1 = segEndNode[s];
    const isTan = headingPlan.segTangent[s], la = headingPlan.segmentLaws[s].startsWith("lookAt:") ? rawWps[s].segmentLookAt : undefined;
    if (!isTan && !la) return;
    for (let k = k0; k <= k1; k += 1) {
      if (fixed[6 * k + 2]) continue;
      let dx = 0, dy = 0;
      if (isTan) {
        dx = X[6 * k + 3]; dy = X[6 * k + 4];
        if (Math.hypot(dx, dy) < 1e-3) {
          if (k < k1) { dx = X[6 * (k + 1)] - X[6 * k]; dy = X[6 * (k + 1) + 1] - X[6 * k + 1]; }
          else if (k > k0) { dx = X[6 * k] - X[6 * (k - 1)]; dy = X[6 * k + 1] - X[6 * (k - 1) + 1]; }
        }
      } else if (la) {
        dx = la.x - X[6 * k]; dy = la.y - X[6 * k + 1];
      }
      if (Math.hypot(dx, dy) > 1e-6) {
        const desired = Math.atan2(dy, dx) + headingPlan.revRad;
        const hasContPrev = k > k0 || (s > 0 && k === k0 && segStartNode[s] === segEndNode[s - 1]);
        const ref = k === k0 && refStart !== undefined ? refStart : (hasContPrev ? X[6 * (k - 1) + 2] : X[6 * k + 2]);
        X[6 * k + 2] = ref + wrapRadians(desired - ref);
      }
    }
  };
  if (!seedInit.Z) for (let s = 0; s < segCount; s += 1) seedLawSegment(s);

  // Unwrap & pin authored heading anchors via the shared moving-heading chain builder
  if (headingPlan.waypoints[0].hasStationaryHeadingBreak && headingPlan.waypoints[0].arrFixHeading) {
    X[6 * wpArrNode[0] + 2] = headingPlan.waypoints[0].arrHeadingRad;
    fixed[6 * wpArrNode[0] + 2] = 1;
  }
  const nlpTargets: ChainTargetInput[] = [];
  for (const [k, tgt] of targetNodeHeadings.entries()) {
    nlpTargets.push({ coord: k, chainSegment: nodeSeg[k], rad: tgt.rad, rotDir: tgt.rotDir, label: `Target@${k}` });
  }
  const directedOmegaCons: Array<{ k: number; sign: -1 | 1 }> = [];
  const seenDirOmega = new Set<string>();
  const headingChains = buildMovingHeadingChains(headingPlan, wpDepNode, wpArrNode, nlpTargets, 0);
  for (const chain of headingChains) {
    const startNode = wpDepNode[chain.startWp], endNode = wpArrNode[chain.endWp], anchors = chain.anchors;
    if (anchors.length === 0) continue;
    const unwrapped = new Float64Array(anchors.length);
    for (let i = 0; i < anchors.length; i += 1) {
      const a = anchors[i];
      if (!a.fixed) {
        if (i > 0 && !seedInit.Z && a.incomingSegment >= 0) {
          let ref: number | undefined = unwrapped[i - 1];
          for (let s = Math.max(chain.startWp, nodeSeg[anchors[i - 1].coord]); s <= a.incomingSegment; s += 1) {
            if (!headingPlan.segTangent[s] && !headingPlan.segmentLaws[s].startsWith("lookAt:")) continue;
            seedLawSegment(s, ref);
            ref = undefined;
          }
        }
        unwrapped[i] = X[6 * a.coord + 2];
        continue;
      }
      unwrapped[i] = i === 0 ? a.rad : unwrapped[i - 1] + movingTurnDelta(unwrapped[i - 1], a.rad, a.rotDir);
      X[6 * a.coord + 2] = unwrapped[i];
      fixed[6 * a.coord + 2] = 1;
      if (i > 0 && (a.rotDir === "cw" || a.rotDir === "ccw")) {
        const sign: -1 | 1 = a.rotDir === "ccw" ? 1 : -1;
        for (let k = anchors[i - 1].coord; k <= a.coord; k += 1) {
          if (fixed[6 * k + 5]) continue;
          const key = `${k}:${sign}`;
          if (!seenDirOmega.has(key)) { seenDirOmega.add(key); directedOmegaCons.push({ k, sign }); }
          if (sign * X[6 * k + 5] < 0) X[6 * k + 5] = 0;
        }
      }
    }
    const placeUnfixed = (kFrom: number, kTo: number, hA: number, hB: number) => {
      const span = Math.max(1, kTo - kFrom);
      for (let k = kFrom; k <= kTo; k += 1) {
        const seg = nodeSeg[k];
        if (fixed[6 * k + 2] || (!headingPlan.segTargetsActive[seg] && !headingPlan.segManualActive[seg])) continue;
        const interp = hA + ((hB - hA) * (k - kFrom)) / span;
        if (!seedInit.Z || Math.abs(X[6 * k + 2] - interp) > Math.PI) X[6 * k + 2] = interp;
      }
    };
    placeUnfixed(startNode, anchors[0].coord - 1, unwrapped[0], unwrapped[0]);
    for (let i = 0; i + 1 < anchors.length; i += 1) placeUnfixed(anchors[i].coord + 1, anchors[i + 1].coord - 1, unwrapped[i], unwrapped[i + 1]);
    placeUnfixed(anchors[anchors.length - 1].coord + 1, endNode, unwrapped[anchors.length - 1], unwrapped[anchors.length - 1]);
  }

  // Tangent-segment stopped-endpoint velocity alignment and unwrapped re-alignment
  const isNodeStopped = (k: number) =>
    Boolean(fixed[6 * k + 3] && fixed[6 * k + 4] && X[6 * k + 3] === 0 && X[6 * k + 4] === 0);
  for (let s = 0; s < segCount; s += 1) {
    if (!headingPlan.segTangent[s]) continue;
    const k0 = segStartNode[s], k1 = segEndNode[s];
    for (const [kEndPt, kAdj] of [[k0, k0 + 1], [k1, k1 - 1]] as const) {
      if (kAdj > k0 && kAdj < k1 && fixed[6 * kEndPt + 2] && isNodeStopped(kEndPt) && !fixed[6 * kAdj + 3] && !fixed[6 * kAdj + 4]) {
        const hEnd = X[6 * kEndPt + 2];
        const desX = headingPlan.tangentSign * Math.cos(hEnd), desY = headingPlan.tangentSign * Math.sin(hEnd);
        const vx = X[6 * kAdj + 3], vy = X[6 * kAdj + 4], v = Math.hypot(vx, vy);
        if (v < 1e-3 || vx * desX + vy * desY < 0.7 * v) {
          const spd = Math.max(0.35, v);
          X[6 * kAdj + 3] = spd * desX; X[6 * kAdj + 4] = spd * desY;
          if (!fixed[6 * kAdj + 2]) X[6 * kAdj + 2] = hEnd;
        }
      }
    }
    seedLawSegment(s);
  }

  // 2) Drawn lane, chord lane, and soft drawing preference setup
  const laneScale = solveOpts.laneMarginScale ?? 1.0;
  const hasAnyDrawnLane = segDrawnLaneLimit.some((d) => d !== null && Number.isFinite(d));
  const segEffR = segDrawnLaneLimit.map((d, sIdx) => {
    if (d === null || !Number.isFinite(d)) return null;
    if (d <= 5e-5) return 0;
    const epsC = polylines[sIdx]?.epsCurveM ?? 0;
    return Math.max(1e-5, d - laneScale * Math.min(0.007, 0.14 * d) - epsC);
  });
  const drawnEndEqs: Array<{ k: number; px: number; py: number }> = [];
  const drawnEndIneqs: Array<{ k: number; px: number; py: number; invR2: number }> = [];
  const seenDrawnEndEq = new Set<number>();
  for (let s = 0; s < segCount; s += 1) {
    const rawD = segDrawnLaneLimit[s], effR = segEffR[s];
    if (rawD === null || effR === null) continue;
    const pts = polylines[s].points;
    if (pts.length < 2) continue;
    const endR = effR === 0 ? 0 : Math.max(1e-5, rawD - (polylines[s]?.epsCurveM ?? 0));
    for (const [k, pt] of [[segStartNode[s], pts[0]], [segEndNode[s], pts[pts.length - 1]]] as const) {
      if (fixed[6 * k]) continue;
      if (endR === 0) {
        if (!seenDrawnEndEq.has(k)) { seenDrawnEndEq.add(k); drawnEndEqs.push({ k, px: pt.x, py: pt.y }); }
      } else {
        drawnEndIneqs.push({ k, px: pt.x, py: pt.y, invR2: 1 / (endR * endR) });
      }
    }
  }

  const chordExactSites: Array<PoseSite & { ax: number; ay: number; nx: number; ny: number }> = [];
  const chordIneqSites: Array<PoseSite & { ax: number; ay: number; nx: number; ny: number; invR2: number }> = [];
  const segHasAnyLane = new Uint8Array(segCount);
  for (let s = 0; s < segCount; s += 1) if (segEffR[s] !== null) segHasAnyLane[s] = 1;
  for (const cr of chordLaneRules) {
    const aWp = rawWps[cr.startWaypoint], bWp = rawWps[cr.endWaypoint];
    const len = Math.hypot(bWp.x - aWp.x, bWp.y - aWp.y);
    if (len < 1e-9) continue;
    const nx = -(bWp.y - aWp.y) / len, ny = (bWp.x - aWp.x) / len;
    const isExact = cr.maxDistanceM < 5e-5;
    const effR = isExact ? 0 : Math.max(1e-5, cr.maxDistanceM - laneScale * Math.min(0.005, 0.10 * cr.maxDistanceM));
    const invR2 = isExact ? 0 : 1 / (effR * effR);
    const endInvR2 = isExact ? 0 : 1 / (cr.maxDistanceM * cr.maxDistanceM);
    for (let s = cr.startWaypoint; s < cr.endWaypoint; s += 1) {
      segHasAnyLane[s] = 1;
      for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
        if (fixed[6 * k] && fixed[6 * k + 1]) continue;
        const isEnd = k === wpArrNode[cr.startWaypoint] || k === wpDepNode[cr.startWaypoint]
          || k === wpArrNode[cr.endWaypoint] || k === wpDepNode[cr.endWaypoint];
        if (isExact) chordExactSites.push({ k, e: -1, ax: aWp.x, ay: aWp.y, nx, ny });
        else chordIneqSites.push({ k, e: -1, ax: aWp.x, ay: aWp.y, nx, ny, invR2: isEnd ? endInvR2 : invR2 });
      }
    }
    for (let e = 0; e < N; e += 1) {
      const s = intSeg[e];
      if (s < cr.startWaypoint || s >= cr.endWaypoint) continue;
      if (isExact) chordExactSites.push({ k: -1, e, ax: aWp.x, ay: aWp.y, nx, ny });
      else chordIneqSites.push({ k: -1, e, ax: aWp.x, ay: aWp.y, nx, ny, invR2 });
    }
  }

  const guideW = softGuide.enabled && softGuide.weight > 0 ? softGuide.weight : 0;
  const invGuideDelta2 = Number.isFinite(softGuide.huberDelta) && softGuide.huberDelta > 0
    ? 1 / (softGuide.huberDelta * softGuide.huberDelta)
    : 0;
  const guideScalesAll = computeSoftGuideScales(polylines, rawWps, softGuide.scaleMode);
  const segGuideActive = new Uint8Array(segCount);
  const segGuideScale = new Float64Array(segCount);
  if (guideW > 0) {
    for (let s = 0; s < segCount; s += 1) {
      if (segHasAnyLane[s]) continue;
      if (softGuide.skipPointRule && pointRules.some((pr) => pr.startWaypoint <= s && (pr.endWaypoint ?? pr.startWaypoint) >= s + 1)) continue;
      segGuideActive[s] = 1;
      segGuideScale[s] = guideScalesAll[s];
    }
  }
  const hasAnyGuide = segGuideActive.some((v) => v === 1);
  const nodeGuideDtFrac = new Float64Array(nNodes);
  for (let e = 0; e < N; e += 1) {
    const halfF = 0.5 * intDtFrac[e];
    nodeGuideDtFrac[intNode0[e]] += halfF;
    nodeGuideDtFrac[intNode1[e]] += halfF;
  }

  const gProjX = new Float64Array(nNodes);
  const gProjY = new Float64Array(nNodes);
  const gProjNx = new Float64Array(nNodes);
  const gProjNy = new Float64Array(nNodes);
  const gProjVertex = new Uint8Array(nNodes);
  const gProjHint = new Int32Array(nNodes);
  const projScratch: PolylineProjection = { x: 0, y: 0, d2: 0, idx: 0, tx: 1, ty: 0, nx: 0, ny: 1, isVertex: true };
  for (let s = 0; s < segCount; s += 1) {
    const lastIdx = polylines[s].points.length - 1;
    for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) gProjHint[k] = Math.round(lastIdx * mesh.nodeU[k]);
  }
  const updateGuideProjections = (curX: Float64Array) => {
    if (!hasAnyGuide) return;
    for (let s = 0; s < segCount; s += 1) {
      if (!segGuideActive[s]) continue;
      const { points: poly, chunkBounds } = polylines[s];
      const lastIdx = poly.length - 1;
      for (let k = segStartNode[s] + 1; k < segEndNode[s]; k += 1) {
        const cl = closestOnPolylineInto(poly, curX[6 * k], curX[6 * k + 1], 0, lastIdx, projScratch, chunkBounds, gProjHint[k]);
        gProjHint[k] = cl.idx;
        gProjX[k] = cl.x; gProjY[k] = cl.y;
        gProjNx[k] = cl.nx; gProjNy[k] = cl.ny;
        gProjVertex[k] = cl.isVertex ? 1 : 0;
      }
    }
  };
  updateGuideProjections(X);

  // Ordered monotone projections for StayInLane(drawn)
  const nodeProjX = new Float64Array(nNodes), nodeProjY = new Float64Array(nNodes);
  const nodeProjNx = new Float64Array(nNodes), nodeProjNy = new Float64Array(nNodes);
  const nodeProjEnd = new Uint8Array(nNodes), nodePolyIdx = new Int32Array(nNodes);
  const midProjX = new Float64Array(3 * N), midProjY = new Float64Array(3 * N);
  const midProjNx = new Float64Array(3 * N), midProjNy = new Float64Array(3 * N);
  const midProjEnd = new Uint8Array(3 * N);
  nodePolyIdx.set(gProjHint);

  const isEndpointProj = (poly: readonly { x: number; y: number }[], cl: PolylineProjection, lastIdx: number) =>
    (cl.idx === 0 && Math.hypot(cl.x - poly[0].x, cl.y - poly[0].y) < 1e-9)
    || (cl.idx >= lastIdx - 1 && Math.hypot(cl.x - poly[lastIdx].x, cl.y - poly[lastIdx].y) < 1e-9) ? 1 : 0;

  const updateShapeProjections = (curX: Float64Array, curT: Float64Array) => {
    if (!hasAnyDrawnLane) return;
    for (let s = 0; s < segCount; s += 1) {
      if (segEffR[s] === null) continue;
      const poly = polylines[s].points;
      const lastIdx = poly.length - 1;
      const k0 = segStartNode[s], k1 = segEndNode[s];
      const localWin = Math.max(10, Math.ceil((3.5 * poly.length) / Math.max(1, mesh.intervalsPerSeg[s])));
      nodePolyIdx[k0] = 0; nodeProjX[k0] = poly[0].x; nodeProjY[k0] = poly[0].y;
      nodeProjNx[k0] = poly[0].nx; nodeProjNy[k0] = poly[0].ny; nodeProjEnd[k0] = 1;
      nodePolyIdx[k1] = lastIdx; nodeProjX[k1] = poly[lastIdx].x; nodeProjY[k1] = poly[lastIdx].y;
      nodeProjNx[k1] = poly[lastIdx].nx; nodeProjNy[k1] = poly[lastIdx].ny; nodeProjEnd[k1] = 1;
      for (let k = k0 + 1; k < k1; k += 1) {
        const cl = closestOnPolylineInto(poly, curX[6 * k], curX[6 * k + 1], Math.max(nodePolyIdx[k - 1], nodePolyIdx[k] - localWin), Math.min(nodePolyIdx[k + 1], nodePolyIdx[k] + localWin), projScratch);
        nodePolyIdx[k] = cl.idx;
        nodeProjX[k] = cl.x; nodeProjY[k] = cl.y; nodeProjNx[k] = cl.nx; nodeProjNy[k] = cl.ny;
        nodeProjEnd[k] = isEndpointProj(poly, cl, lastIdx);
      }
    }
    for (let e = 0; e < N; e += 1) {
      const s = intSeg[e];
      if (segEffR[s] === null) continue;
      const poly = polylines[s].points;
      const lastIdx = poly.length - 1;
      const k0 = intNode0[e], k1 = intNode1[e], b0 = 6 * k0, b1 = 6 * k1;
      const dt = curT[s] * intDtFrac[e];
      const loM = nodePolyIdx[k0], hiM = Math.max(loM, nodePolyIdx[k1]);
      for (let q = 0; q < 3; q += 1) {
        const [w0q, w1q, wvq] = SHAPE_SUB_W[q];
        const mx = w0q * curX[b0] + w1q * curX[b1] + wvq * dt * (curX[b0 + 3] - curX[b1 + 3]);
        const my = w0q * curX[b0 + 1] + w1q * curX[b1 + 1] + wvq * dt * (curX[b0 + 4] - curX[b1 + 4]);
        const cl = closestOnPolylineInto(poly, mx, my, loM, hiM, projScratch);
        const slot = 3 * e + q;
        midProjX[slot] = cl.x; midProjY[slot] = cl.y; midProjNx[slot] = cl.nx; midProjNy[slot] = cl.ny;
        midProjEnd[slot] = isEndpointProj(poly, cl, lastIdx);
      }
    }
  };
  updateShapeProjections(X, T);

  // 3) Unified pose-site lists for KeepInRegion, KeepPartNearPoint, AimPartAtPoint, Tangent, and Hard-Jerk pairs
  const footprintVerts: readonly ControlPoint[] = obstacleModel?.vertices ?? robotFootprintVertices(prob.robot);
  const nFootVerts = footprintVerts.length;

  const regionSites: Array<PoseSite & {
    rule: KeepInRegionRule; padM: number; slotBase: number;
    wpIdx?: number; turnU?: number; turnDepH?: number; fixedH?: number; ox?: number; oy?: number;
  }> = [];
  let totalRegSlots = 0;
  const regPadM = Math.max(3e-4, 0.004 * (solveOpts.regionPadScale ?? 1.0));
  for (const kr of regionRules) {
    const w0 = kr.startWaypoint, w1 = kr.endWaypoint ?? kr.startWaypoint;
    const padM = regPadM;
    const count = kr.shape.kind === "circle" ? nFootVerts : 4 * nFootVerts;
    const pushReg = (k: number, e: number, extra?: { wpIdx?: number; turnU?: number; turnDepH?: number; fixedH?: number; ox?: number; oy?: number }) => {
      regionSites.push({ k, e, rule: kr, padM, slotBase: totalRegSlots, ...extra });
      totalRegSlots += count;
    };
    const seenK = new Set<number>();
    if (w0 < w1) {
      for (let s = w0; s < w1; s += 1) {
        for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) if (!seenK.has(k)) { seenK.add(k); pushReg(k, -1); }
      }
      for (let e = 0; e < N; e += 1) if (intSeg[e] >= w0 && intSeg[e] < w1) pushReg(-1, e);
    }
    for (let w = w0; w <= w1; w += 1) {
      const kArr = wpArrNode[w], kDep = wpDepNode[w], wp = rawWps[w], wSpec = headingPlan.waypoints[w];
      if (!seenK.has(kArr)) { seenK.add(kArr); pushReg(kArr, -1); }
      if (!seenK.has(kDep)) { seenK.add(kDep); pushReg(kDep, -1); }
      const hasTurn = Boolean(wp.turnInPlace || wSpec.hasStationaryHeadingBreak);
      const depH = wp.turnInPlace ? wp.turnInPlace.headingDeg * DEG + headingPlan.revRad : wSpec.depHeadingRad;
      if (hasTurn) {
        for (const turnU of [0.25, 0.5, 0.75]) pushReg(kArr, -1, { wpIdx: w, turnU, turnDepH: depH });
      }
      if (wp.jiggle) {
        const postH = hasTurn ? depH : wSpec.arrHeadingRad, d = wp.jiggle.distanceM;
        for (let st = 0; st < wp.jiggle.strokes; st += 1) {
          const ang = postH + (wp.jiggle.startDeg + wp.jiggle.stepDeg * st) * DEG;
          pushReg(kArr, -1, { fixedH: postH, ox: Math.cos(ang) * d, oy: Math.sin(ang) * d });
        }
      }
    }
  }

  const exactPointEqs: Array<{ k: number; rx: number; ry: number; tx: number; ty: number }> = [];
  const pointIneqSites: Array<PoseSite & { rx: number; ry: number; tx: number; ty: number; invR2: number }> = [];
  for (const pr of pointRules) {
    const w0 = pr.startWaypoint, w1 = pr.endWaypoint ?? pr.startWaypoint;
    const isExact = pr.maxRadiusM <= 0;
    const rEff = isExact ? 0 : Math.max(1e-6, pr.maxRadiusM - Math.min(0.003, 0.08 * pr.maxRadiusM));
    const basePt = { rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y, invR2: isExact ? 0 : 1 / (rEff * rEff) };
    if (w0 === w1) {
      const k = wpArrNode[w0];
      if (isExact) exactPointEqs.push({ k, ...basePt });
      else pointIneqSites.push({ k, e: -1, ...basePt });
    } else {
      const seenK = new Set<number>();
      for (let s = w0; s < w1; s += 1) {
        for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
          if (seenK.has(k)) continue;
          seenK.add(k);
          if (isExact) exactPointEqs.push({ k, ...basePt });
          else pointIneqSites.push({ k, e: -1, ...basePt });
        }
      }
      if (!isExact) {
        for (let e = 0; e < N; e += 1) if (intSeg[e] >= w0 && intSeg[e] < w1) pointIneqSites.push({ k: -1, e, ...basePt });
      }
    }
  }

  const aimSites: Array<PoseSite & { rx: number; ry: number; yawOff: number; tx: number; ty: number; sinTol: number; cosTol: number }> = [];
  for (const ar of aimRules) {
    const w0 = ar.startWaypoint, w1 = ar.endWaypoint;
    const rx = ar.partOffsetM?.x ?? 0, ry = ar.partOffsetM?.y ?? 0;
    const tolEff = Math.max(5e-5, 0.78 * Math.max(1e-4, ar.toleranceRad ?? LOOK_AT_DEFAULT_TOL_RAD));
    const baseAc = { rx, ry, yawOff: ar.yawOffsetRad ?? 0, tx: ar.targetM.x, ty: ar.targetM.y, sinTol: Math.sin(tolEff), cosTol: Math.cos(tolEff) };
    if (w0 === w1) { aimSites.push({ k: wpArrNode[w0], e: -1, ...baseAc }); continue; }
    const seedPartPts: ControlPoint[] = [];
    for (let k = 0; k < nNodes; k += 1) {
      const b = 6 * k, h = seedInit.X[b + 2];
      seedPartPts.push({ x: seedInit.X[b] + Math.cos(h) * rx - Math.sin(h) * ry, y: seedInit.X[b + 1] + Math.sin(h) * rx + Math.cos(h) * ry });
    }
    for (let s = w0; s < w1; s += 1) {
      const k0 = segStartNode[s], k1 = segEndNode[s];
      const overSpans = spansOverLookAtPoint(seedPartPts, k0, k1, ar.targetM);
      const inOver = (idx: number) => overSpans.some((sp) => idx > sp.before && idx < sp.after);
      for (let k = k0; k <= k1; k += 1) if (!inOver(k)) aimSites.push({ k, e: -1, ...baseAc });
      for (let e = 0; e < N; e += 1) if (intSeg[e] === s && !inOver(intNode0[e]) && !inOver(intNode1[e])) aimSites.push({ k: -1, e, ...baseAc });
    }
  }

  const tangentNodes: Array<{ k: number; dirSide: "self" | "prev" | "next" }> = [];
  const seenTanKey = new Set<string>();
  const addTan = (k: number, dirSide: "self" | "prev" | "next") => {
    const key = `${k}:${dirSide}`;
    if (!seenTanKey.has(key)) { seenTanKey.add(key); tangentNodes.push({ k, dirSide }); }
  };
  for (let s = 0; s < segCount; s += 1) {
    if (!headingPlan.segTangent[s]) continue;
    const kStart = segStartNode[s], kEnd = segEndNode[s];
    for (let k = kStart; k <= kEnd; k += 1) {
      if (!isNodeStopped(k)) addTan(k, "self");
      else {
        if (k === kStart && k < kEnd && !isNodeStopped(k + 1)) addTan(k, "next");
        if (k === kEnd && k > kStart && !isNodeStopped(k - 1)) addTan(k, "prev");
      }
    }
  }
  const tangentMids: number[] = [];
  for (let e = 0; e < N; e += 1) if (headingPlan.segTangent[intSeg[e]]) tangentMids.push(e);

  const stopNodeSet = new Set<number>();
  for (let w = 0; w <= segCount; w += 1) {
    if (headingPlan.waypoints[w].isStopped) { stopNodeSet.add(wpArrNode[w]); stopNodeSet.add(wpDepNode[w]); }
  }
  const connectedPairs: Array<{ e0: number; e1: number }> = [];
  for (let e = 0; e < N - 1; e += 1) {
    if (intNode1[e] === intNode0[e + 1] && !stopNodeSet.has(intNode1[e])) connectedPairs.push({ e0: e, e1: e + 1 });
  }
  const boundaryTaperIntervals: number[] = [];
  if (hasHardLinJerk || hasHardAngJerk) {
    for (let e = 0; e < N; e += 1) {
      if (stopNodeSet.has(intNode0[e]) || stopNodeSet.has(intNode1[e]) || e === 0 || e === N - 1) boundaryTaperIntervals.push(e);
    }
  }

  // 4) Unified flat equality & inequality multiplier slots + recorded residual buffers
  let eqOff = 0;
  const offEqDyn = eqOff; eqOff += 3 * N;
  const offEqSeam = eqOff; eqOff += 2 * seamPosTies.length;
  const offEqShapeNode = eqOff; eqOff += hasAnyDrawnLane ? nNodes : 0;
  const offEqShapeMid = eqOff; eqOff += hasAnyDrawnLane ? N : 0;
  const offEqDrawnEnd = eqOff; eqOff += 2 * drawnEndEqs.length;
  const offEqChord = eqOff; eqOff += chordExactSites.length;
  const offEqExactPt = eqOff; eqOff += 2 * exactPointEqs.length;
  const offEqTanNode = eqOff; eqOff += tangentNodes.length;
  const offEqTanMid = eqOff; eqOff += tangentMids.length;
  const nEq = eqOff;

  const nObs = useObstacles && obstacleModel ? obstacleModel.obstacles.length : 0;
  const nVerts = useObstacles && obstacleModel ? obstacleModel.vertices.length : 0;

  let curOff = 0;
  const offMod = curOff; curOff += 4 * nNodes;
  const offForce = curOff; curOff += (hasLoadTransfer ? 8 : 4) * N;
  const offMotorCap = curOff; curOff += !hasElectrical && phys.physicsMode === "bordeaux" ? (hasLoadTransfer ? 8 : 4) * N : 0;
  const offLift = curOff; curOff += hasLoadTransfer ? 12 * N : 0;
  const offElec = curOff; curOff += hasElectrical ? 34 * N : 0;
  const offEmf = curOff; curOff += N;
  const offVLim = curOff; curOff += nNodes;
  const offALim = curOff; curOff += N;
  const offATan = curOff; curOff += 2 * N;
  const offWLim = curOff; curOff += nNodes;
  const offAlphaLim = curOff; curOff += N;
  const offHardLinJerk = curOff; curOff += hasHardLinJerk ? connectedPairs.length : 0;
  const offHardAngJerk = curOff; curOff += hasHardAngJerk ? connectedPairs.length : 0;
  const offHardLinTaper = curOff; curOff += hasHardLinJerk ? boundaryTaperIntervals.length : 0;
  const offHardAngTaper = curOff; curOff += hasHardAngJerk ? boundaryTaperIntervals.length : 0;
  const offShapeNode = curOff; curOff += hasAnyDrawnLane ? nNodes : 0;
  const offShapeMid = curOff; curOff += hasAnyDrawnLane ? 3 * N : 0;
  const offDrawnEnd = curOff; curOff += drawnEndIneqs.length;
  const offChordIneq = curOff; curOff += chordIneqSites.length;
  const offReg = curOff; curOff += totalRegSlots;
  const offFrechetPin = curOff; curOff += frechetPins.length;
  const offPtIneq = curOff; curOff += pointIneqSites.length;
  const offAim = curOff; curOff += 3 * aimSites.length;
  const offTanDir = curOff; curOff += tangentNodes.length;
  const offTanMidDir = curOff; curOff += tangentMids.length;
  const offDirOmega = curOff; curOff += directedOmegaCons.length;
  const offObsNode = curOff; curOff += useObstacles ? nNodes * nObs : 0;
  const offObsMid = curOff; curOff += useObstacles ? 4 * N * nObs : 0;
  const offObsPin = curOff; curOff += useObstacles ? obstaclePins.length : 0;
  const offWall = curOff; curOff += useObstacles ? 4 * nVerts * nNodes : 0;
  const nIneq = curOff;

  const lamEqAll = new Float64Array(nEq);
  const lastEq = new Float64Array(nEq);
  const lastEqTouched = new Uint8Array(nEq);
  const muIneq = new Float64Array(nIneq).fill(0.04);
  const lastG = new Float64Array(nIneq);
  const lastGTouched = new Uint8Array(nIneq);

  let rhoEq = 80.0;
  let rhoIneq = 8.0;
  let rhoQuad = 25.0;
  let outerOffset = 0;

  if (solveOpts.warmDuals && solveOpts.warmDuals.nEq === nEq) {
    const wd = solveOpts.warmDuals;
    lamEqAll.set(wd.lamEq);
    if (wd.nIneq === nIneq) {
      muIneq.set(wd.muIneq);
    } else if (wd.offObsPin === offObsPin) {
      // Carry over all non-pin multipliers when reactive obstacle pins were added
      muIneq.set(wd.muIneq.subarray(0, offObsPin), 0);
      const wallCount = useObstacles ? 4 * nVerts * nNodes : 0;
      if (wallCount > 0 && wd.muIneq.length >= wd.offObsPin + wd.nObsPin + wallCount) {
        muIneq.set(wd.muIneq.subarray(wd.offObsPin + wd.nObsPin, wd.offObsPin + wd.nObsPin + wallCount), offWall);
      }
      const copyPins = Math.min(wd.nObsPin, obstaclePins.length);
      if (copyPins > 0) muIneq.set(wd.muIneq.subarray(wd.offObsPin, wd.offObsPin + copyPins), offObsPin);
    }
    rhoEq = Math.min(wd.rhoEq, 2500);
    rhoIneq = Math.min(wd.rhoIneq, 80);
    rhoQuad = Math.min(wd.rhoQuad, 1500);
    outerOffset = wd.outerDone;
  }

  // Sparse Hessian, gradient, and reusable scratch buffers
  const A = new Float64Array(nX * stride);
  const B = new Float64Array(nX * segCount);
  const Cmat = new Float64Array(segCount * segCount);
  const gX = new Float64Array(nX);
  const gT = new Float64Array(segCount);
  const savedV0 = new Float64Array(5 * N);
  const savedV = new Float64Array(45 * N);
  const savedGz = new Float64Array(5 * N);
  const bbWs = createBorderedBandedWorkspace(nX, bw, segCount);

  const JwM = new Float64Array(27), Jw0 = new Float64Array(27), Jw1 = new Float64Array(27);
  const JfM = new Float64Array(72), Jf0 = new Float64Array(72), Jf1 = new Float64Array(72);
  const Huu = new Float64Array(81), Hzu = new Float64Array(45), Hzz = new Float64Array(25);
  const gu = new Float64Array(9), gz = new Float64Array(5);
  const guM = new Float64Array(9), gzM = new Float64Array(5);
  const spA = new Float64Array(4), dxA = new Float64Array(4), dyA = new Float64Array(4);
  const fRollA = new Float64Array(4), dfMvxA = new Float64Array(4), dfMvyA = new Float64Array(4);
  const currA = new Float64Array(4), voltA = new Float64Array(4);
  const v0Tmp = new Float64Array(5), vTmp = new Float64Array(45);
  const uIdx = new Int32Array(8);
  const fVecM = new Float64Array(8), fVec0 = new Float64Array(8), fVec1 = new Float64Array(8);
  const tmpIdx = new Int32Array(12);
  const tmpValArr = new Float64Array(12);
  const clrScratch: PolygonBoxClearance = { clearanceM: 0, nx: 1, ny: 0, rxW: 0, ryW: 0 };

  const addGradHessN = (m: number, dtIdx: number, dtVal: number, wG: number, wH: number) => {
    for (let a = 0; a < m; a += 1) {
      const ia = tmpIdx[a];
      if (fixed[ia]) continue;
      const va = tmpValArr[a];
      gX[ia] += wG * va;
      const wva = wH * va;
      for (let b = 0; b <= a; b += 1) {
        const ib = tmpIdx[b];
        if (fixed[ib]) continue;
        const row = ia >= ib ? ia : ib;
        const col = ia >= ib ? ib : ia;
        A[row * stride + (row - col)] += wva * tmpValArr[b];
      }
      if (dtIdx >= 0 && dtVal !== 0) B[ia * segCount + dtIdx] += wva * dtVal;
    }
    if (dtIdx >= 0 && dtVal !== 0) {
      gT[dtIdx] += wG * dtVal;
      Cmat[dtIdx * segCount + dtIdx] += wH * dtVal * dtVal;
    }
  };

  const addGradHess2TN = (m: number, sA: number, vA: number, sB: number, vB: number, wG: number, wH: number) => {
    for (let a = 0; a < m; a += 1) {
      const ia = tmpIdx[a];
      if (fixed[ia]) continue;
      const va = tmpValArr[a];
      gX[ia] += wG * va;
      const wva = wH * va;
      for (let b = 0; b <= a; b += 1) {
        const ib = tmpIdx[b];
        if (fixed[ib]) continue;
        const row = ia >= ib ? ia : ib;
        const col = ia >= ib ? ib : ia;
        A[row * stride + (row - col)] += wva * tmpValArr[b];
      }
      if (vA !== 0) B[ia * segCount + sA] += wva * vA;
      if (vB !== 0) B[ia * segCount + sB] += wva * vB;
    }
    if (vA !== 0) { gT[sA] += wG * vA; Cmat[sA * segCount + sA] += wH * vA * vA; }
    if (vB !== 0) { gT[sB] += wG * vB; Cmat[sB * segCount + sB] += wH * vB * vB; }
    if (vA !== 0 && vB !== 0) {
      Cmat[sA * segCount + sB] += wH * vA * vB;
      if (sA !== sB) Cmat[sB * segCount + sA] += wH * vA * vB;
    }
  };

  const add2 = (i0: number, i1: number, v0: number, v1: number, dtIdx: number, dtVal: number, wG: number, wH: number) => {
    tmpIdx[0] = i0; tmpIdx[1] = i1; tmpValArr[0] = v0; tmpValArr[1] = v1;
    addGradHessN(2, dtIdx, dtVal, wG, wH);
  };
  const add3 = (i0: number, i1: number, i2: number, v0: number, v1: number, v2: number, dtIdx: number, dtVal: number, wG: number, wH: number) => {
    tmpIdx[0] = i0; tmpIdx[1] = i1; tmpIdx[2] = i2; tmpValArr[0] = v0; tmpValArr[1] = v1; tmpValArr[2] = v2;
    addGradHessN(3, dtIdx, dtVal, wG, wH);
  };
  const add4 = (i0: number, i1: number, i2: number, i3: number, v0: number, v1: number, v2: number, v3: number, dtIdx: number, dtVal: number, wG: number, wH: number) => {
    tmpIdx[0] = i0; tmpIdx[1] = i1; tmpIdx[2] = i2; tmpIdx[3] = i3;
    tmpValArr[0] = v0; tmpValArr[1] = v1; tmpValArr[2] = v2; tmpValArr[3] = v3;
    addGradHessN(4, dtIdx, dtVal, wG, wH);
  };

  // Unified pose-site pullback (node k OR Hermite subpoint (e, w00, w01, w10, w11))
  const pullbackPoseHermite = (
    curX: Float64Array, curT: Float64Array,
    e: number, w00: number, w01: number, w10: number, w11: number,
    gx: number, gy: number, gh: number, wG: number, wH: number,
  ) => {
    const s = intSeg[e], df = intDtFrac[e], dt = curT[s] * df;
    const b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
    const c10 = w10 * dt, c11 = w11 * dt;
    const dtc = df * (
      gx * (w10 * curX[b0 + 3] + w11 * curX[b1 + 3])
      + gy * (w10 * curX[b0 + 4] + w11 * curX[b1 + 4])
      + (gh !== 0 ? gh * (w10 * curX[b0 + 5] + w11 * curX[b1 + 5]) : 0)
    );
    if (gh === 0) {
      tmpIdx[0] = b0; tmpIdx[1] = b0 + 1; tmpIdx[2] = b0 + 3; tmpIdx[3] = b0 + 4;
      tmpIdx[4] = b1; tmpIdx[5] = b1 + 1; tmpIdx[6] = b1 + 3; tmpIdx[7] = b1 + 4;
      tmpValArr[0] = w00 * gx; tmpValArr[1] = w00 * gy; tmpValArr[2] = c10 * gx; tmpValArr[3] = c10 * gy;
      tmpValArr[4] = w01 * gx; tmpValArr[5] = w01 * gy; tmpValArr[6] = c11 * gx; tmpValArr[7] = c11 * gy;
      addGradHessN(8, s, dtc, wG, wH);
    } else {
      tmpIdx[0] = b0; tmpIdx[1] = b0 + 1; tmpIdx[2] = b0 + 2; tmpIdx[3] = b0 + 3; tmpIdx[4] = b0 + 4; tmpIdx[5] = b0 + 5;
      tmpIdx[6] = b1; tmpIdx[7] = b1 + 1; tmpIdx[8] = b1 + 2; tmpIdx[9] = b1 + 3; tmpIdx[10] = b1 + 4; tmpIdx[11] = b1 + 5;
      tmpValArr[0] = w00 * gx; tmpValArr[1] = w00 * gy; tmpValArr[2] = w00 * gh;
      tmpValArr[3] = c10 * gx; tmpValArr[4] = c10 * gy; tmpValArr[5] = c10 * gh;
      tmpValArr[6] = w01 * gx; tmpValArr[7] = w01 * gy; tmpValArr[8] = w01 * gh;
      tmpValArr[9] = c11 * gx; tmpValArr[10] = c11 * gy; tmpValArr[11] = c11 * gh;
      addGradHessN(12, s, dtc, wG, wH);
    }
  };

  const pullbackSite = (curX: Float64Array, curT: Float64Array, site: PoseSite, gx: number, gy: number, gh: number, wG: number, wH: number) => {
    if (site.e < 0) {
      const b = 6 * site.k;
      if (gh === 0) add2(b, b + 1, gx, gy, -1, 0, wG, wH);
      else add3(b, b + 1, b + 2, gx, gy, gh, -1, 0, wG, wH);
    } else {
      pullbackPoseHermite(curX, curT, site.e, 0.5, 0.5, 0.125, -0.125, gx, gy, gh, wG, wH);
    }
  };

  const sitePose = { x: 0, y: 0, h: 0 };
  const evalSitePose = (curX: Float64Array, curT: Float64Array, site: PoseSite) => {
    if (site.e < 0) {
      const b = 6 * site.k;
      sitePose.x = curX[b]; sitePose.y = curX[b + 1]; sitePose.h = curX[b + 2];
    } else {
      const dt = curT[intSeg[site.e]] * intDtFrac[site.e];
      const b0 = 6 * intNode0[site.e], b1 = 6 * intNode1[site.e];
      sitePose.x = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      sitePose.y = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      sitePose.h = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (curX[b0 + 5] - curX[b1 + 5]);
    }
  };

  const invVMax2 = 1 / (vMax * vMax);
  const invALim2 = 1 / (aLim * aLim);
  const invObsScale = 1 / 0.25;
  const wallMargin = Math.max(0.005, clearanceMarginM);
  const obsMargin = Math.max(0.025, clearanceMarginM + 0.020);
  const effJerkW = jerkWeight * jerkInvAScale2;
  const hardLinJerkEff = hardMaxJerkMps3 * 0.90;
  const hardAngJerkEff = hardMaxAngJerkRadps3 * 0.90;

  let tmpD1 = 0, tmpD2 = 0;
  let curObj = 0, curMaxEq = 0, curMaxIneq = 0, curRecord = false, curAssemble = false, invRhoIneq = 1 / rhoIneq;
  let jf0Ready = false, jf1Ready = false, jfMReady = false;
  const bus = phys.busModel;

  const recEq = (slot: number, r: number): number => {
    const absR = r < 0 ? -r : r;
    if (absR > curMaxEq) curMaxEq = absR;
    if (curRecord) { lastEq[slot] = r; lastEqTouched[slot] = 1; }
    const lam = lamEqAll[slot];
    curObj += lam * r + 0.5 * rhoEq * r * r;
    return lam + rhoEq * r;
  };
  const recIneq = (slot: number, g: number): boolean => {
    if (g > curMaxIneq) curMaxIneq = g;
    if (curRecord) { lastG[slot] = g; lastGTouched[slot] = 1; }
    const mu = muIneq[slot];
    if (g <= 0) {
      const z = rhoIneq * g;
      if (z < -28) { curObj -= mu * invRhoIneq; return false; }
      const ex = Math.exp(z);
      curObj += mu * invRhoIneq * (ex - 1);
      if (!curAssemble) return false;
      tmpD1 = mu * ex;
      tmpD2 = tmpD1 * rhoIneq;
      return tmpD1 > 1e-12;
    }
    const k = Math.min(25000, mu * Math.min(rhoIneq, 80) + rhoQuad);
    curObj += mu * g + 0.5 * k * g * g;
    if (!curAssemble) return false;
    tmpD1 = mu + k * g;
    tmpD2 = k;
    return true;
  };
  const recIneqFar = (slot: number) => {
    curObj -= muIneq[slot] * invRhoIneq;
    if (curRecord) { lastG[slot] = -28 * invRhoIneq; lastGTouched[slot] = 1; }
  };

  const accRank1 = (d1: number, d2: number) => {
    for (let a = 0; a < 9; a += 1) {
      const va = guM[a];
      gu[a] += d1 * va;
      const rva = d2 * va;
      for (let b = 0; b <= a; b += 1) Huu[a * 9 + b] += rva * guM[b];
    }
    for (let p = 0; p < 5; p += 1) {
      const vp = gzM[p];
      gz[p] += d1 * vp;
      const rvp = d2 * vp;
      for (let a = 0; a < 9; a += 1) Hzu[p * 9 + a] += rvp * guM[a];
      for (let q = 0; q <= p; q += 1) {
        const h = rvp * gzM[q];
        Hzz[p * 5 + q] += h;
        if (q !== p) Hzz[q * 5 + p] += h;
      }
    }
  };
  const fillJw = (outJw: Float64Array, cE: number, sE: number, fxE: number, fyE: number, wH0: number, wH1: number, invDt: number, invTs: number, tau: number) => {
    const mc = mass * cE * invDt, ms = mass * sE * invDt, iDt = moi * invDt;
    outJw[0] = wH0 * fyE; outJw[1] = -mc; outJw[2] = -ms; outJw[3] = 0;
    outJw[4] = wH1 * fyE; outJw[5] = mc; outJw[6] = ms; outJw[7] = 0; outJw[8] = -fxE * invTs;
    outJw[9] = -wH0 * fxE; outJw[10] = ms; outJw[11] = -mc; outJw[12] = 0;
    outJw[13] = -wH1 * fxE; outJw[14] = -ms; outJw[15] = mc; outJw[16] = 0; outJw[17] = -fyE * invTs;
    outJw[18] = 0; outJw[19] = 0; outJw[20] = 0; outJw[21] = -iDt;
    outJw[22] = 0; outJw[23] = 0; outJw[24] = 0; outJw[25] = iDt; outJw[26] = -tau * invTs;
  };
  const fillJf = (JwCur: Float64Array, JfOut: Float64Array) => {
    for (let r = 0; r < 8; r += 1) {
      const b00 = bpFlat[r * 3], b01 = bpFlat[r * 3 + 1], b02 = bpFlat[r * 3 + 2], rOff = r * 9;
      for (let a = 0; a < 9; a += 1) JfOut[rOff + a] = b00 * JwCur[a] + b01 * JwCur[9 + a] + b02 * JwCur[18 + a];
    }
  };
  const getJf = (ep: -1 | 0 | 1): Float64Array => {
    if (ep === 0) { if (!jf0Ready) { fillJf(Jw0, Jf0); jf0Ready = true; } return Jf0; }
    if (ep === 1) { if (!jf1Ready) { fillJf(Jw1, Jf1); jf1Ready = true; } return Jf1; }
    if (!jfMReady) { fillJf(JwM, JfM); jfMReady = true; }
    return JfM;
  };
  const accCircle = (ep: -1 | 0 | 1, m: number, fx: number, fy: number, invF2: number, dqFx: number, dqFy: number, d1: number, d2: number) => {
    const JwCur = ep === 0 ? Jw0 : ep === 1 ? Jw1 : JwM, Jf = getJf(ep);
    const dfx = 2 * fx * invF2, dfy = 2 * fy * invF2, r0 = 2 * m, r1 = r0 + 1, o0 = r0 * 9, o1 = r1 * 9;
    for (let a = 0; a < 9; a += 1) guM[a] = dfx * Jf[o0 + a] + dfy * Jf[o1 + a] + dqFx * JwCur[a] + dqFy * JwCur[9 + a];
    for (let p = 0; p < 5; p += 1) gzM[p] = dfx * nFlat[r0 * 5 + p] + dfy * nFlat[r1 * 5 + p];
    accRank1(d1, d2);
    const c2 = d1 * 2 * invF2;
    for (let a = 0; a < 9; a += 1) {
      const fxA = Jf[o0 + a], fyA = Jf[o1 + a];
      for (let b = 0; b <= a; b += 1) Huu[a * 9 + b] += c2 * (fxA * Jf[o0 + b] + fyA * Jf[o1 + b]);
    }
    for (let p = 0; p < 5; p += 1) {
      const np0 = nFlat[r0 * 5 + p], np1 = nFlat[r1 * 5 + p];
      for (let a = 0; a < 9; a += 1) Hzu[p * 9 + a] += c2 * (np0 * Jf[o0 + a] + np1 * Jf[o1 + a]);
      for (let q = 0; q <= p; q += 1) {
        const h = c2 * (np0 * nFlat[r0 * 5 + q] + np1 * nFlat[r1 * 5 + q]);
        Hzz[p * 5 + q] += h;
        if (q !== p) Hzz[q * 5 + p] += h;
      }
    }
  };
  const accLift = (m: number, d1: number, d2: number, JwCur: Float64Array) => {
    const cx = cxM[m], cy = cyM[m];
    for (let a = 0; a < 9; a += 1) {
      const va = cx * JwCur[a] + cy * JwCur[9 + a];
      guM[a] = va; gu[a] += d1 * va;
      const rva = d2 * va;
      for (let b = 0; b <= a; b += 1) Huu[a * 9 + b] += rva * guM[b];
    }
  };
  const accRoll = (
    ep: 0 | 1, m: number, eOff: number, cE: number, sE: number, vxR: number, vyR: number,
    dfx: number, dfy: number, dmvx: number, dmvy: number, d1: number, d2: number,
  ) => {
    const Jf = getJf(ep), r0 = 2 * m, r1 = r0 + 1, o0 = r0 * 9, o1 = r1 * 9;
    for (let a = 0; a < 9; a += 1) guM[a] = dfx * Jf[o0 + a] + dfy * Jf[o1 + a];
    guM[eOff + 0] += dmvx * vyR - dmvy * vxR;
    guM[eOff + 1] += dmvx * cE - dmvy * sE;
    guM[eOff + 2] += dmvx * sE + dmvy * cE;
    guM[eOff + 3] += -dmvx * modRobot[m][1] + dmvy * modRobot[m][0];
    for (let p = 0; p < 5; p += 1) gzM[p] = dfx * nFlat[r0 * 5 + p] + dfy * nFlat[r1 * 5 + p];
    accRank1(d1, d2);
  };
  const accBusConstraint = (ep: 0 | 1, eOff: number, cE: number, sE: number, vxRE: number, vyRE: number, selfM: number, kSag: number, d1: number, d2: number) => {
    const Jf = getJf(ep);
    guM.fill(0); gzM.fill(0);
    for (let j = 0; j < 4; j += 1) {
      let dF = 0, dSp = 0;
      if (j === selfM) { dF += (bus!.rW * bus!.cF) / bus!.vUnloaded; dSp += bus!.cSp / bus!.vUnloaded; }
      if (voltA[j] * currA[j] > 0) {
        dF += kSag * bus!.perContact * bus!.cF * (voltA[j] + bus!.rW * currA[j]);
        dSp += kSag * bus!.perContact * bus!.cSp * currA[j];
      }
      if (dF === 0 && dSp === 0) continue;
      const dfx = dF * dxA[j], dfy = dF * dyA[j];
      const dmvx = dF * dfMvxA[j] + dSp * dxA[j], dmvy = dF * dfMvyA[j] + dSp * dyA[j];
      const r0 = 2 * j, r1 = r0 + 1, o0 = r0 * 9, o1 = r1 * 9;
      for (let a = 0; a < 9; a += 1) guM[a] += dfx * Jf[o0 + a] + dfy * Jf[o1 + a];
      guM[eOff + 0] += dmvx * vyRE - dmvy * vxRE;
      guM[eOff + 1] += dmvx * cE - dmvy * sE;
      guM[eOff + 2] += dmvx * sE + dmvy * cE;
      guM[eOff + 3] += -dmvx * modRobot[j][1] + dmvy * modRobot[j][0];
      for (let p = 0; p < 5; p += 1) gzM[p] += dfx * nFlat[r0 * 5 + p] + dfy * nFlat[r1 * 5 + p];
    }
    accRank1(d1, d2);
  };
  const applySoft1D = (
    curX: Float64Array, b0: number, b1: number, b2: number, offDof: number, scale: number,
    dt: number, dtN: number, invTs: number, invTsN: number, s: number, sN: number, assemble: boolean,
  ) => {
    evalDiscreteJerk1DInto(curX[b0 + offDof], curX[b1 + offDof], curX[b2 + offDof], dt, dtN, invTs, invTsN, effJerkW * scale, JERK_1D_SCRATCH);
    curObj += JERK_1D_SCRATCH.obj;
    if (!assemble) return;
    tmpIdx[0] = b0 + offDof; tmpIdx[1] = b1 + offDof; tmpIdx[2] = b2 + offDof;
    tmpValArr[0] = JERK_1D_SCRATCH.c0; tmpValArr[1] = JERK_1D_SCRATCH.c1; tmpValArr[2] = JERK_1D_SCRATCH.c2;
    const wG = JERK_1D_SCRATCH.wJ * JERK_1D_SCRATCH.j;
    if (s === sN) addGradHessN(3, s, JERK_1D_SCRATCH.tA + JERK_1D_SCRATCH.tB, wG, JERK_1D_SCRATCH.wJ);
    else addGradHess2TN(3, s, JERK_1D_SCRATCH.tA, sN, JERK_1D_SCRATCH.tB, wG, JERK_1D_SCRATCH.wJ);
  };
  const applyTanMid = (b0: number, b1: number, s: number, df: number, dt: number, dw: number, gH: number, gVx: number, gVy: number, wG: number, wH: number) => {
    tmpIdx[0] = b0 + 2; tmpIdx[1] = b0 + 3; tmpIdx[2] = b0 + 4; tmpIdx[3] = b0 + 5;
    tmpIdx[4] = b1 + 2; tmpIdx[5] = b1 + 3; tmpIdx[6] = b1 + 4; tmpIdx[7] = b1 + 5;
    tmpValArr[0] = 0.5 * gH; tmpValArr[1] = 0.5 * gVx; tmpValArr[2] = 0.5 * gVy; tmpValArr[3] = 0.125 * dt * gH;
    tmpValArr[4] = 0.5 * gH; tmpValArr[5] = 0.5 * gVx; tmpValArr[6] = 0.5 * gVy; tmpValArr[7] = -0.125 * dt * gH;
    addGradHessN(8, s, 0.125 * df * dw * gH, wG, wH);
  };

  const evalAL = (curX: Float64Array, curT: Float64Array, curZ: Float64Array, assemble: boolean, record = false) => {
    if (hasAnyGuide) updateGuideProjections(curX);
    if (record) { lastEqTouched.fill(0); lastGTouched.fill(0); segDriftPos.fill(0); segDriftH.fill(0); }
    curObj = 0; curMaxEq = 0; curMaxIneq = 0; curRecord = record; curAssemble = assemble; invRhoIneq = 1 / rhoIneq;
    let sumGzV0 = 0, curMaxVelDef = 0, curMaxOmegaDef = 0;
    if (assemble) { A.fill(0); B.fill(0); Cmat.fill(0); gX.fill(0); gT.fill(0); }
    const exactCullR = obstacleModel ? obstacleModel.radius + obsMargin + 7.05 / rhoIneq : 0;
    const exactCullR2 = exactCullR * exactCullR;

    // Segment time objective + minimum-time barrier
    for (let s = 0; s < segCount; s += 1) {
      curObj += curT[s];
      if (assemble) gT[s] += 1.0;
      const tMinS = segMinT[s];
      if (curT[s] < tMinS) {
        const d = tMinS - curT[s];
        curObj += 500 * d * d;
        if (assemble) { gT[s] -= 1000 * d; Cmat[s * segCount + s] += 1000; }
      }
    }

    // Coincident seam-node XY ties
    for (let si = 0; si < seamPosTies.length; si += 1) {
      const bA = 6 * seamPosTies[si].kArr, bD = 6 * seamPosTies[si].kDep;
      const wx = recEq(offEqSeam + 2 * si, curX[bD] - curX[bA]);
      const wy = recEq(offEqSeam + 2 * si + 1, curX[bD + 1] - curX[bA + 1]);
      if (assemble) {
        add2(bA, bD, -1, 1, -1, 0, wx, rhoEq);
        add2(bA + 1, bD + 1, -1, 1, -1, 0, wy, rhoEq);
      }
    }

    // Per-interval kinematics, forces, physics, drawn lane, and obstacles
    for (let e = 0; e < N; e += 1) {
      const s = intSeg[e], df = intDtFrac[e], Ts = curT[s], dt = Ts * df;
      const invDt = 1 / dt, invTs = 1 / Ts;
      const b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
      const x0 = curX[b0], y0 = curX[b0 + 1], h0 = curX[b0 + 2], vx0 = curX[b0 + 3], vy0 = curX[b0 + 4], w0 = curX[b0 + 5];
      const x1 = curX[b1], y1 = curX[b1 + 1], h1 = curX[b1 + 2], vx1 = curX[b1 + 3], vy1 = curX[b1 + 4], w1 = curX[b1 + 5];

      // Trapezoidal kinematics (scaled on short segments / fine meshes so position error cannot accumulate)
      const vxAvg = 0.5 * (vx0 + vx1), vyAvg = 0.5 * (vy0 + vy1), wAvg = 0.5 * (w0 + w1);
      const sc = segDynScale[s];
      const rx = (x1 - x0) - vxAvg * dt, ry = (y1 - y0) - vyAvg * dt, rh = (h1 - h0) - wAvg * dt;
      if (record) {
        const dp = Math.hypot(rx, ry), dhAbs = Math.abs(rh);
        segDriftPos[s] += dp;
        segDriftH[s] += dhAbs;
        const vd = dp * invDt, wd = dhAbs * invDt;
        if (vd > curMaxVelDef) curMaxVelDef = vd;
        if (wd > curMaxOmegaDef) curMaxOmegaDef = wd;
      }
      const wEqX = recEq(offEqDyn + 3 * e, sc * rx);
      const wEqY = recEq(offEqDyn + 3 * e + 1, sc * ry);
      const wEqH = recEq(offEqDyn + 3 * e + 2, sc * rh);
      if (assemble) {
        const halfDtSc = -0.5 * dt * sc;
        add4(b0, b1, b0 + 3, b1 + 3, -sc, sc, halfDtSc, halfDtSc, s, -vxAvg * df * sc, wEqX, rhoEq);
        add4(b0 + 1, b1 + 1, b0 + 4, b1 + 4, -sc, sc, halfDtSc, halfDtSc, s, -vyAvg * df * sc, wEqY, rhoEq);
        add4(b0 + 2, b1 + 2, b0 + 5, b1 + 5, -sc, sc, halfDtSc, halfDtSc, s, -wAvg * df * sc, wEqH, rhoEq);
      }

      const ax = (vx1 - vx0) * invDt, ay = (vy1 - vy0) * invDt, alpha = (w1 - w0) * invDt;
      curObj += 0.5 * regA * (ax * ax + ay * ay) + 0.5 * regAlpha * alpha * alpha;
      if (assemble) {
        add2(b0 + 3, b1 + 3, -invDt, invDt, s, -ax * invTs, regA * ax, regA);
        add2(b0 + 4, b1 + 4, -invDt, invDt, s, -ay * invTs, regA * ay, regA);
        add2(b0 + 5, b1 + 5, -invDt, invDt, s, -alpha * invTs, regAlpha * alpha, regAlpha);
      }

      // Lateral-only edge-time penalty
      if (latEdgeWeight > 0) {
        const vAvg2 = vxAvg * vxAvg + vyAvg * vyAvg + 0.04;
        const cross = vxAvg * ay - vyAvg * ax;
        const aLatAbs = Math.sqrt((cross * cross) / vAvg2 + 1e-4);
        const util = aLatAbs / latEdgeARef;
        if (util > latEdgeThresh) {
          const ex = util - latEdgeThresh, wEff = latEdgeWeight * dt;
          curObj += 0.5 * wEff * ex * ex;
          if (assemble) {
            const dCross = cross / (vAvg2 * aLatAbs * latEdgeARef);
            const dV2 = -(cross * cross) / (2 * vAvg2 * vAvg2 * aLatAbs * latEdgeARef);
            add4(
              b0 + 3, b0 + 4, b1 + 3, b1 + 4,
              dCross * (0.5 * ay + vyAvg * invDt) + dV2 * vxAvg,
              dCross * (-vxAvg * invDt - 0.5 * ax) + dV2 * vyAvg,
              dCross * (0.5 * ay - vyAvg * invDt) + dV2 * vxAvg,
              dCross * (vxAvg * invDt - 0.5 * ax) + dV2 * vyAvg,
              s, dCross * (-cross * invTs), wEff * ex, wEff,
            );
            gT[s] += 0.5 * latEdgeWeight * df * ex * ex;
          }
        }
      }

      // 5D wheel-force nullspace allocation
      const hMid = 0.5 * (h0 + h1), co = Math.cos(hMid), sn = Math.sin(hMid);
      const FxR = mass * (co * ax + sn * ay), FyR = mass * (-sn * ax + co * ay), tau = moi * alpha;
      const zOff = 5 * e;
      const z0 = curZ[zOff], z1 = curZ[zOff + 1], z2 = curZ[zOff + 2], z3 = curZ[zOff + 3], z4 = curZ[zOff + 4];
      curObj += 0.5 * regZ * (z0 * z0 + z1 * z1 + z2 * z2 + z3 * z3 + z4 * z4);

      const needEp = hasLoadTransfer || hasElectrical;
      const c0 = needEp ? Math.cos(h0) : 0, s0 = needEp ? Math.sin(h0) : 0;
      const c1 = needEp ? Math.cos(h1) : 0, s1 = needEp ? Math.sin(h1) : 0;
      const FxR0 = needEp ? mass * (c0 * ax + s0 * ay) : 0, FyR0 = needEp ? mass * (-s0 * ax + c0 * ay) : 0;
      const FxR1 = needEp ? mass * (c1 * ax + s1 * ay) : 0, FyR1 = needEp ? mass * (-s1 * ax + c1 * ay) : 0;
      for (let r = 0; r < 8; r += 1) {
        const bp = r * 3, np = r * 5;
        const nt = bpFlat[bp + 2] * tau + nFlat[np] * z0 + nFlat[np + 1] * z1 + nFlat[np + 2] * z2 + nFlat[np + 3] * z3 + nFlat[np + 4] * z4;
        fVecM[r] = bpFlat[bp] * FxR + bpFlat[bp + 1] * FyR + nt;
        if (needEp) {
          fVec0[r] = bpFlat[bp] * FxR0 + bpFlat[bp + 1] * FyR0 + nt;
          fVec1[r] = bpFlat[bp] * FxR1 + bpFlat[bp + 1] * FyR1 + nt;
        }
      }

      let anyActive = false;
      jfMReady = false; jf0Ready = false; jf1Ready = false;
      if (assemble) {
        Huu.fill(0); Hzu.fill(0); Hzz.fill(0); gu.fill(0);
        gz[0] = regZ * z0; gz[1] = regZ * z1; gz[2] = regZ * z2; gz[3] = regZ * z3; gz[4] = regZ * z4;
        for (let p = 0; p < 5; p += 1) Hzz[p * 5 + p] = regZ;
        fillJw(JwM, co, sn, FxR, FyR, 0.5, 0.5, invDt, invTs, tau);
        if (needEp) {
          fillJw(Jw0, c0, s0, FxR0, FyR0, 1, 0, invDt, invTs, tau);
          fillJw(Jw1, c1, s1, FxR1, FyR1, 0, 1, invDt, invTs, tau);
        }
      }

      // Traction, load transfer, and non-electrical motor-cap wheel constraints
      const epCount = hasLoadTransfer ? 2 : 1;
      for (let m = 0; m < 4; m += 1) {
        for (let epIdx = 0; epIdx < epCount; epIdx += 1) {
          const ep: -1 | 0 | 1 = hasLoadTransfer ? (epIdx === 0 ? 0 : 1) : -1;
          const fV = ep === 0 ? fVec0 : ep === 1 ? fVec1 : fVecM;
          const fx = fV[2 * m], fy = fV[2 * m + 1];
          const fxW = ep === 0 ? FxR0 : ep === 1 ? FxR1 : FxR;
          const fyW = ep === 0 ? FyR0 : ep === 1 ? FyR1 : FyR;
          const qRaw = hasLoadTransfer ? 1.0 - cxM[m] * fxW - cyM[m] * fyW : 1.0;
          const qEff = qRaw > 0 ? qRaw : 0;
          const fSlot = offForce + (hasLoadTransfer ? (8 * e + 4 * epIdx + m) : (4 * e + m));
          if (recIneq(fSlot, (fx * fx + fy * fy) * invFTrac02 - qEff * qEff)) {
            anyActive = true;
            if (assemble) {
              const dqScale = hasLoadTransfer && qRaw > 0 ? 2 * qEff : 0;
              accCircle(ep, m, fx, fy, invFTrac02, dqScale * cxM[m], dqScale * cyM[m], tmpD1, tmpD2);
            }
          }
          if (!hasElectrical && phys.physicsMode === "bordeaux") {
            const mSlot = offMotorCap + (hasLoadTransfer ? 8 * e + 2 * m + epIdx : 4 * e + m);
            if (recIneq(mSlot, (fx * fx + fy * fy) * invFMotor2 - 1.0)) {
              anyActive = true;
              if (assemble) accCircle(ep, m, fx, fy, invFMotor2, 0, 0, tmpD1, tmpD2);
            }
          }
        }
        if (hasLoadTransfer) {
          const liftBase = offLift + 12 * e + 3 * m;
          if (recIneq(liftBase, cxM[m] * FxR + cyM[m] * FyR - 0.96)) { anyActive = true; if (assemble) accLift(m, tmpD1, tmpD2, JwM); }
          if (recIneq(liftBase + 1, cxM[m] * FxR0 + cyM[m] * FyR0 - 0.96)) { anyActive = true; if (assemble) accLift(m, tmpD1, tmpD2, Jw0); }
          if (recIneq(liftBase + 2, cxM[m] * FxR1 + cyM[m] * FyR1 - 0.96)) { anyActive = true; if (assemble) accLift(m, tmpD1, tmpD2, Jw1); }
        }
      }

      // Electrical & shared-bus constraints
      if (hasElectrical) {
        const isStop0 = Boolean(fixed[b0 + 3] && fixed[b0 + 4] && fixed[b0 + 5] && vx0 === 0 && vy0 === 0 && w0 === 0);
        const isStop1 = Boolean(fixed[b1 + 3] && fixed[b1 + 4] && fixed[b1 + 5] && vx1 === 0 && vy1 === 0 && w1 === 0);
        const vxR0 = c0 * vx0 + s0 * vy0, vyR0 = -s0 * vx0 + c0 * vy0;
        const vxR1 = c1 * vx1 + s1 * vy1, vyR1 = -s1 * vx1 + c1 * vy1;

        for (let epIdx = 0; epIdx < 2; epIdx += 1) {
          const ep: 0 | 1 = epIdx === 0 ? 0 : 1;
          const isStopE = ep === 0 ? isStop0 : isStop1;
          const eOff = ep === 0 ? 0 : 4;
          const cE = ep === 0 ? c0 : c1, sE = ep === 0 ? s0 : s1;
          const vxRE = ep === 0 ? vxR0 : vxR1, vyRE = ep === 0 ? vyR0 : vyR1, wE = ep === 0 ? w0 : w1;
          const fE = ep === 0 ? fVec0 : fVec1;
          if (isStopE) {
            for (let m = 0; m < 4; m += 1) {
              const fx = fE[2 * m], fy = fE[2 * m + 1];
              if (recIneq(offElec + 34 * e + 17 * ep + 4 * m + 1, (fx * fx + fy * fy) * invFMotorCapElec2 - 1.0)) {
                anyActive = true;
                if (assemble) accCircle(ep, m, fx, fy, invFMotorCapElec2, 0, 0, tmpD1, tmpD2);
              }
            }
            continue;
          }

          let pTot = 0;
          for (let m = 0; m < 4; m += 1) {
            const fx = fE[2 * m], fy = fE[2 * m + 1];
            const mvx = vxRE - wE * modRobot[m][1], mvy = vyRE + wE * modRobot[m][0];
            const sp = Math.sqrt(mvx * mvx + mvy * mvy + 4e-4), dx = mvx / sp, dy = mvy / sp;
            const fRoll = fx * dx + fy * dy;
            spA[m] = sp; dxA[m] = dx; dyA[m] = dy; fRollA[m] = fRoll;
            dfMvxA[m] = (fx - fRoll * dx) / sp; dfMvyA[m] = (fy - fRoll * dy) / sp;
            if (bus) {
              const cur = bus.cF * fRoll + bus.iFree;
              const vReq = bus.cSp * sp + bus.rW * cur;
              currA[m] = cur; voltA[m] = vReq;
              if (vReq * cur > 0) pTot += bus.perContact * vReq * cur;
            }
          }

          let vU = 1, sqrtDisc = 1, vBus = 0, vUsable = 0, kSag = 0;
          if (bus) {
            vU = bus.vUnloaded;
            const d0 = 0.16 * vU * vU;
            const rawDisc = vU * vU - 4 * bus.rBat * pTot;
            if (rawDisc >= d0) { sqrtDisc = Math.sqrt(rawDisc); vBus = 0.5 * (vU + sqrtDisc); }
            else { sqrtDisc = Math.sqrt(d0); vBus = 0.5 * (vU + sqrtDisc) - (bus.rBat / sqrtDisc) * (pTot - (vU * vU - d0) / (4 * bus.rBat)); }
            vUsable = 0.988 * bus.usableScale * vBus;
            kSag = (0.988 * bus.usableScale * bus.rBat) / (vU * sqrtDisc);
          }

          for (let m = 0; m < 4; m += 1) {
            const elecBase = offElec + 34 * e + 17 * ep + 4 * m;
            if (bus && recIneq(elecBase, (voltA[m] - vUsable) / vU)) {
              anyActive = true;
              if (assemble) accBusConstraint(ep, eOff, cE, sE, vxRE, vyRE, m, kSag, tmpD1, tmpD2);
            }
            if (recIneq(elecBase + 1, fRollA[m] / fMotorCapElec - 1.0)) {
              anyActive = true;
              if (assemble) accRoll(ep, m, eOff, cE, sE, vxRE, vyRE, dxA[m] / fMotorCapElec, dyA[m] / fMotorCapElec, dfMvxA[m] / fMotorCapElec, dfMvyA[m] / fMotorCapElec, tmpD1, tmpD2);
            }
            if (recIneq(elecBase + 2, -fRollA[m] / fBrakeCapElec - 1.0)) {
              anyActive = true;
              if (assemble) accRoll(ep, m, eOff, cE, sE, vxRE, vyRE, -dxA[m] / fBrakeCapElec, -dyA[m] / fBrakeCapElec, -dfMvxA[m] / fBrakeCapElec, -dfMvyA[m] / fBrakeCapElec, tmpD1, tmpD2);
            }
            const emfSlot = bus ? elecBase + 3 : elecBase;
            if (recIneq(emfSlot, fRollA[m] / fStallLine + spA[m] / rawFreeSpeedElec - 1.0)) {
              anyActive = true;
              if (assemble) accRoll(ep, m, eOff, cE, sE, vxRE, vyRE, dxA[m] / fStallLine, dyA[m] / fStallLine, dfMvxA[m] / fStallLine + dxA[m] / rawFreeSpeedElec, dfMvyA[m] / fStallLine + dyA[m] / rawFreeSpeedElec, tmpD1, tmpD2);
            }
          }
          if (bus && recIneq(offElec + 34 * e + 17 * ep + 16, (bus.minBusV / 0.988 - vBus) / vU)) {
            anyActive = true;
            if (assemble) accBusConstraint(ep, eOff, cE, sE, vxRE, vyRE, -1, bus.rBat / (vU * sqrtDisc), tmpD1, tmpD2);
          }
        }
      }

      if (assemble) {
        uIdx[0] = b0 + 2; uIdx[1] = b0 + 3; uIdx[2] = b0 + 4; uIdx[3] = b0 + 5;
        uIdx[4] = b1 + 2; uIdx[5] = b1 + 3; uIdx[6] = b1 + 4; uIdx[7] = b1 + 5;
        for (let a = 0; a < 8; a += 1) {
          if (fixed[uIdx[a]]) { gu[a] = 0; for (let p = 0; p < 5; p += 1) Hzu[p * 9 + a] = 0; }
        }
        if (anyActive) condense5x5(Hzz, gz, Hzu, v0Tmp, vTmp);
        else { v0Tmp[0] = z0; v0Tmp[1] = z1; v0Tmp[2] = z2; v0Tmp[3] = z3; v0Tmp[4] = z4; vTmp.fill(0); }
        for (let p = 0; p < 5; p += 1) {
          savedV0[5 * e + p] = v0Tmp[p];
          savedGz[5 * e + p] = gz[p];
          sumGzV0 += gz[p] * v0Tmp[p];
        }
        savedV.set(vTmp, 45 * e);
        if (anyActive) {
          for (let a = 0; a < 9; a += 1) {
            if (a < 8 && fixed[uIdx[a]]) continue;
            let ga = gu[a];
            for (let p = 0; p < 5; p += 1) ga -= Hzu[p * 9 + a] * v0Tmp[p];
            if (a < 8) gX[uIdx[a]] += ga; else gT[s] += ga;
            for (let b = 0; b <= a; b += 1) {
              if (b < 8 && fixed[uIdx[b]]) continue;
              let hab = Huu[a * 9 + b];
              for (let p = 0; p < 5; p += 1) hab -= Hzu[p * 9 + a] * vTmp[p * 9 + b];
              if (a < 8 && b < 8) {
                const ia = uIdx[a], ib = uIdx[b], row = ia >= ib ? ia : ib, col = ia >= ib ? ib : ia;
                A[row * stride + (row - col)] += hab;
              } else if (a === 8 && b < 8) B[uIdx[b] * segCount + s] += hab;
              else Cmat[s * segCount + s] += hab;
            }
          }
        }
      }

      // Bordeaux chassis limits
      if (phys.physicsMode === "bordeaux") {
        const v0 = Math.sqrt(vx0 * vx0 + vy0 * vy0 + 1e-4), v1 = Math.sqrt(vx1 * vx1 + vy1 * vy1 + 1e-4);
        const dv = v1 - v0, sm = Math.sqrt(dv * dv + 1e-4), vHi = 0.5 * (v0 + v1 + sm);
        const ux0 = vx0 / v0, uy0 = vy0 / v0, ux1 = vx1 / v1, uy1 = vy1 / v1;
        const aTan1 = ux1 * ax + uy1 * ay, aDec0 = -(ux0 * ax + uy0 * ay);

        if (recIneq(offEmf + e, aTan1 / aMotorChassis + vHi / rawFreeSpeedElec - 1.0) && assemble) {
          const cV0 = (0.5 * (1 - dv / sm)) / rawFreeSpeedElec, cV1 = (0.5 * (1 + dv / sm)) / rawFreeSpeedElec;
          add4(b0 + 3, b0 + 4, b1 + 3, b1 + 4,
            (-ux1 * invDt) / aMotorChassis + cV0 * ux0, (-uy1 * invDt) / aMotorChassis + cV0 * uy0,
            ((ax + vx1 * invDt - aTan1 * ux1) / v1) / aMotorChassis + cV1 * ux1,
            ((ay + vy1 * invDt - aTan1 * uy1) / v1) / aMotorChassis + cV1 * uy1,
            s, -aTan1 / (aMotorChassis * Ts), tmpD1, tmpD2);
        }
        if (recIneq(offALim + e, (ax * ax + ay * ay) * invALim2 - 1.0) && assemble) {
          const cAx = 2 * ax * invALim2, cAy = 2 * ay * invALim2;
          add4(b0 + 3, b0 + 4, b1 + 3, b1 + 4, -cAx * invDt, -cAy * invDt, cAx * invDt, cAy * invDt, s, -(cAx * ax + cAy * ay) * invTs, tmpD1, tmpD2);
        }
        const aTP = Math.min(intATanPos[e], phys.aTanPosLim);
        if (recIneq(offATan + 2 * e, aTan1 / aTP - 1.0) && assemble) {
          const invATP = 1 / aTP;
          add4(b0 + 3, b0 + 4, b1 + 3, b1 + 4,
            -ux1 * invDt * invATP, -uy1 * invDt * invATP,
            ((ax + vx1 * invDt - aTan1 * ux1) / v1) * invATP, ((ay + vy1 * invDt - aTan1 * uy1) / v1) * invATP,
            s, -aTan1 * invATP * invTs, tmpD1, tmpD2);
        }
        const aTN = Math.min(intATanNeg[e], phys.aTanNegLim);
        if (recIneq(offATan + 2 * e + 1, aDec0 / aTN - 1.0) && assemble) {
          const invATN = 1 / aTN;
          add4(b0 + 3, b0 + 4, b1 + 3, b1 + 4,
            ((vx0 * invDt - ax - aDec0 * ux0) / v0) * invATN, ((vy0 * invDt - ay - aDec0 * uy0) / v0) * invATN,
            -ux0 * invDt * invATN, -uy0 * invDt * invATN,
            s, -aDec0 * invATN * invTs, tmpD1, tmpD2);
        }
        const alL = Math.min(intAlphaLim[e], phys.alphaLim), invAl2 = 1 / (alL * alL);
        if (recIneq(offAlphaLim + e, alpha * alpha * invAl2 - 1.0) && assemble) {
          const cAl = 2 * alpha * invAl2;
          add2(b0 + 5, b1 + 5, -cAl * invDt, cAl * invDt, s, -cAl * alpha * invTs, tmpD1, tmpD2);
        }
      }

      // Interior quarter-point StayInLane(drawn)
      const effR = segEffR[s];
      if (effR !== null) {
        if (effR === 0) {
          const slot = 3 * e + 1;
          const mx = 0.5 * (x0 + x1) + 0.125 * dt * (vx0 - vx1), my = 0.5 * (y0 + y1) + 0.125 * dt * (vy0 - vy1);
          const nx = midProjNx[slot], ny = midProjNy[slot];
          const wG = recEq(offEqShapeMid + e, (mx - midProjX[slot]) * nx + (my - midProjY[slot]) * ny);
          if (assemble) pullbackPoseHermite(curX, curT, e, 0.5, 0.5, 0.125, -0.125, nx, ny, 0, wG, rhoEq);
        } else {
          const invR2 = 1 / (effR * effR);
          for (let q = 0; q < 3; q += 1) {
            const [w0q, w1q, wvq] = SHAPE_SUB_W[q];
            const slot = 3 * e + q;
            const mx = w0q * x0 + w1q * x1 + wvq * dt * (vx0 - vx1);
            const my = w0q * y0 + w1q * y1 + wvq * dt * (vy0 - vy1);
            const ex = mx - midProjX[slot], ey = my - midProjY[slot];
            if (midProjEnd[slot]) {
              if (recIneq(offShapeMid + slot, (ex * ex + ey * ey) * invR2 - 1.0) && assemble) {
                pullbackPoseHermite(curX, curT, e, w0q, w1q, wvq, -wvq, 2 * ex * invR2, 2 * ey * invR2, 0, tmpD1, tmpD2);
              }
            } else {
              const nx = midProjNx[slot], ny = midProjNy[slot], en = ex * nx + ey * ny;
              if (recIneq(offShapeMid + slot, en * en * invR2 - 1.0) && assemble) {
                const c2 = 2 * en * invR2;
                pullbackPoseHermite(curX, curT, e, w0q, w1q, wvq, -wvq, c2 * nx, c2 * ny, 0, tmpD1, tmpD2);
              }
            }
          }
        }
      }

      // Interior obstacle clearance: single 7-point zero-alloc pass with exact AABB-rhoIneq skip
      if (useObstacles && obstacleModel) {
        const cullDist = obstacleModel.radius + obsMargin + 0.35;
        const xMidApprox = 0.5 * (x0 + x1), yMidApprox = 0.5 * (y0 + y1);
        const spanHalf = 0.5 * Math.hypot(x1 - x0, y1 - y0) + 0.25;
        for (let oi = 0; oi < nObs; oi += 1) {
          const obs = obstacleModel.obstacles[oi];
          if (Math.max(0, obs.xMin - xMidApprox, xMidApprox - obs.xMax) > cullDist + spanHalf
            || Math.max(0, obs.yMin - yMidApprox, yMidApprox - obs.yMax) > cullDist + spanHalf) continue;

          let bestQi = -1, bestClr = Number.POSITIVE_INFINITY, bNx = 1, bNy = 0, bRx = 0, bRy = 0;
          for (let qi = 0; qi < 7; qi += 1) {
            const w = OBS_SCAN_W[qi];
            const mx = w[0] * x0 + w[1] * x1 + dt * (w[2] * vx0 + w[3] * vx1);
            const my = w[0] * y0 + w[1] * y1 + dt * (w[2] * vy0 + w[3] * vy1);
            const bdx = mx < obs.xMin ? obs.xMin - mx : (mx > obs.xMax ? mx - obs.xMax : 0);
            const bdy = my < obs.yMin ? obs.yMin - my : (my > obs.yMax ? my - obs.yMax : 0);
            if (bdx * bdx + bdy * bdy > exactCullR2) {
              if ((qi & 1) === 1) recIneqFar(offObsMid + (4 * e + (qi >>> 1)) * nObs + oi);
              continue;
            }
            const mh = w[0] * h0 + w[1] * h1 + dt * (w[2] * w0 + w[3] * w1);
            rotatedFootprintBoxClearanceInto(mx, my, mh, obstacleModel.vertices, obs, clrScratch);
            const clrM = clrScratch.clearanceM;
            if (clrM < bestClr) {
              bestClr = clrM; bestQi = qi;
              bNx = clrScratch.nx; bNy = clrScratch.ny; bRx = clrScratch.rxW; bRy = clrScratch.ryW;
            }
            if ((qi & 1) === 1) {
              const si = qi >>> 1;
              if (recIneq(offObsMid + (4 * e + si) * nObs + oi, (obsMargin - clrM) * invObsScale) && assemble) {
                pullbackPoseHermite(
                  curX, curT, e, w[0], w[1], w[2], w[3],
                  -clrScratch.nx * invObsScale, -clrScratch.ny * invObsScale,
                  -(clrScratch.nx * -clrScratch.ryW + clrScratch.ny * clrScratch.rxW) * invObsScale,
                  tmpD1, tmpD2,
                );
              }
            }
          }
          if (bestQi < 0) {
            recIneqFar(offObsMid + (4 * e + 3) * nObs + oi);
          } else {
            const wBest = OBS_SCAN_W[bestQi];
            if (recIneq(offObsMid + (4 * e + 3) * nObs + oi, (obsMargin - bestClr) * invObsScale) && assemble) {
              pullbackPoseHermite(
                curX, curT, e, wBest[0], wBest[1], wBest[2], wBest[3],
                -bNx * invObsScale, -bNy * invObsScale, -(bNx * -bRy + bNy * bRx) * invObsScale,
                tmpD1, tmpD2,
              );
            }
          }
        }
      }
    }

    // Reactive swept-obstacle witness pins
    if (useObstacles && obstacleModel) {
      for (let pi = 0; pi < obstaclePins.length; pi += 1) {
        const pin = obstaclePins[pi];
        const u = pin.u, u2 = u * u, u3 = u2 * u;
        const w00 = 1 - 3 * u2 + 2 * u3, w01 = 3 * u2 - 2 * u3, w10 = u - 2 * u2 + u3, w11 = -u2 + u3;
        const dt = curT[intSeg[pin.e]] * intDtFrac[pin.e];
        const b0 = 6 * intNode0[pin.e], b1 = 6 * intNode1[pin.e];
        const mx = w00 * curX[b0] + w01 * curX[b1] + dt * (w10 * curX[b0 + 3] + w11 * curX[b1 + 3]);
        const my = w00 * curX[b0 + 1] + w01 * curX[b1 + 1] + dt * (w10 * curX[b0 + 4] + w11 * curX[b1 + 4]);
        const mh = w00 * curX[b0 + 2] + w01 * curX[b1 + 2] + dt * (w10 * curX[b0 + 5] + w11 * curX[b1 + 5]);
        let gO = -1, gx = 0, gy = 0, gh = 0;
        if (pin.isWall) {
          const co = Math.cos(mh), sn = Math.sin(mh);
          let worstClr = Number.POSITIVE_INFINITY, wNx = 1, wNy = 0, wRx = 0, wRy = 0;
          for (let vi = 0; vi < nVerts; vi += 1) {
            const rxW = co * obstacleModel.vertices[vi].x - sn * obstacleModel.vertices[vi].y;
            const ryW = sn * obstacleModel.vertices[vi].x + co * obstacleModel.vertices[vi].y;
            const wx = mx + rxW, wy = my + ryW;
            if (wx - FIELD_X_MIN < worstClr) { worstClr = wx - FIELD_X_MIN; wNx = 1; wNy = 0; wRx = rxW; wRy = ryW; }
            if (FIELD_X_MAX - wx < worstClr) { worstClr = FIELD_X_MAX - wx; wNx = -1; wNy = 0; wRx = rxW; wRy = ryW; }
            if (wy - FIELD_Y_MIN < worstClr) { worstClr = wy - FIELD_Y_MIN; wNx = 0; wNy = 1; wRx = rxW; wRy = ryW; }
            if (FIELD_Y_MAX - wy < worstClr) { worstClr = FIELD_Y_MAX - wy; wNx = 0; wNy = -1; wRx = rxW; wRy = ryW; }
          }
          gO = (pin.marginM - worstClr) * invObsScale;
          gx = -wNx * invObsScale; gy = -wNy * invObsScale; gh = -(wNx * -wRy + wNy * wRx) * invObsScale;
        } else if (pin.obsIdx >= 0 && pin.obsIdx < nObs) {
          rotatedFootprintBoxClearanceInto(mx, my, mh, obstacleModel.vertices, obstacleModel.obstacles[pin.obsIdx], clrScratch);
          gO = (pin.marginM - clrScratch.clearanceM) * invObsScale;
          gx = -clrScratch.nx * invObsScale; gy = -clrScratch.ny * invObsScale;
          gh = -(clrScratch.nx * -clrScratch.ryW + clrScratch.ny * clrScratch.rxW) * invObsScale;
        } else continue;
        if (recIneq(offObsPin + pi, gO) && assemble) {
          pullbackPoseHermite(curX, curT, pin.e, w00, w01, w10, w11, gx, gy, gh, tmpD1, tmpD2);
        }
      }
    }

    // Soft jerk smoothness + Hard maxJerk / maxAngJerk across connected interval pairs (bw = 17)
    for (let pi = 0; pi < connectedPairs.length; pi += 1) {
      const { e0, e1 } = connectedPairs[pi];
      const s = intSeg[e0], sN = intSeg[e1];
      const dt = curT[s] * intDtFrac[e0], dtN = curT[sN] * intDtFrac[e1];
      const invDt = 1 / dt, invDtN = 1 / dtN, invTs = 1 / curT[s], invTsN = 1 / curT[sN];
      const b0 = 6 * intNode0[e0], b1 = 6 * intNode1[e0], b2 = 6 * intNode1[e1];
      const dtAvg = 0.5 * (dt + dtN);

      if (hasSoftJerk) {
        applySoft1D(curX, b0, b1, b2, 3, 1, dt, dtN, invTs, invTsN, s, sN, assemble);
        applySoft1D(curX, b0, b1, b2, 4, 1, dt, dtN, invTs, invTsN, s, sN, assemble);
        applySoft1D(curX, b0, b1, b2, 5, rMod2, dt, dtN, invTs, invTsN, s, sN, assemble);
      }

      if (hasHardLinJerk) {
        const ax = (curX[b1 + 3] - curX[b0 + 3]) * invDt, ay = (curX[b1 + 4] - curX[b0 + 4]) * invDt;
        const axN = (curX[b2 + 3] - curX[b1 + 3]) * invDtN, ayN = (curX[b2 + 4] - curX[b1 + 4]) * invDtN;
        const invDen = 1 / (hardLinJerkEff * dt);
        const dax = axN - ax, day = ayN - ay, nA = Math.hypot(dax, day, 1e-4);
        if (recIneq(offHardLinJerk + pi, nA * invDen - 1.0) && assemble) {
          const ux = (dax / nA) * invDen, uy = (day / nA) * invDen;
          tmpIdx[0] = b0 + 3; tmpIdx[1] = b1 + 3; tmpIdx[2] = b2 + 3;
          tmpIdx[3] = b0 + 4; tmpIdx[4] = b1 + 4; tmpIdx[5] = b2 + 4;
          tmpValArr[0] = ux * invDt; tmpValArr[1] = -ux * (invDt + invDtN); tmpValArr[2] = ux * invDtN;
          tmpValArr[3] = uy * invDt; tmpValArr[4] = -uy * (invDt + invDtN); tmpValArr[5] = uy * invDtN;
          const dT0 = (ux * ax + uy * ay - nA * invDen) * invTs;
          const dT1 = -(ux * axN + uy * ayN) * invTsN;
          if (s === sN) addGradHessN(6, s, dT0 + dT1, tmpD1, tmpD2);
          else addGradHess2TN(6, s, dT0, sN, dT1, tmpD1, tmpD2);
        }
      }

      if (hasHardAngJerk) {
        const al = (curX[b1 + 5] - curX[b0 + 5]) * invDt, alN = (curX[b2 + 5] - curX[b1 + 5]) * invDtN;
        const invDenA = 1 / (hardAngJerkEff * dtAvg);
        const dal = alN - al, nAl = Math.hypot(dal, 1e-4);
        if (recIneq(offHardAngJerk + pi, nAl * invDenA - 1.0) && assemble) {
          const ua = (dal / nAl) * invDenA;
          tmpIdx[0] = b0 + 5; tmpIdx[1] = b1 + 5; tmpIdx[2] = b2 + 5;
          tmpValArr[0] = ua * invDt; tmpValArr[1] = -ua * (invDt + invDtN); tmpValArr[2] = ua * invDtN;
          const dT0 = (ua * al - nAl * invDenA * (0.5 * dt / dtAvg)) * invTs;
          const dT1 = (-ua * alN - nAl * invDenA * (0.5 * dtN / dtAvg)) * invTsN;
          if (s === sN) addGradHessN(3, s, dT0 + dT1, tmpD1, tmpD2);
          else addGradHess2TN(3, s, dT0, sN, dT1, tmpD1, tmpD2);
        }
      }
    }

    // Hard jerk stop/endpoint boundary acceleration tapers
    for (let bi = 0; bi < boundaryTaperIntervals.length; bi += 1) {
      const e = boundaryTaperIntervals[bi], s = intSeg[e], dt = curT[s] * intDtFrac[e];
      const invDt = 1 / dt, invTs = 1 / curT[s], b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
      const taperScale = (e > 0 && stopNodeSet.has(intNode0[e])) || (e + 1 < N && stopNodeSet.has(intNode1[e])) ? 0.5 : 1.0;
      if (hasHardLinJerk) {
        const ax = (curX[b1 + 3] - curX[b0 + 3]) * invDt, ay = (curX[b1 + 4] - curX[b0 + 4]) * invDt;
        const invDen = 1 / (hardLinJerkEff * taperScale * dt), nA = Math.hypot(ax, ay, 1e-4);
        if (recIneq(offHardLinTaper + bi, nA * invDen - 1.0) && assemble) {
          const ux = (ax / nA) * invDen, uy = (ay / nA) * invDen;
          add4(b0 + 3, b0 + 4, b1 + 3, b1 + 4, -ux * invDt, -uy * invDt, ux * invDt, uy * invDt, s, (-ux * ax - uy * ay - nA * invDen) * invTs, tmpD1, tmpD2);
        }
      }
      if (hasHardAngJerk) {
        const alpha = (curX[b1 + 5] - curX[b0 + 5]) * invDt;
        const invDenA = 1 / (hardAngJerkEff * taperScale * dt), nAl = Math.hypot(alpha, 1e-4);
        if (recIneq(offHardAngTaper + bi, nAl * invDenA - 1.0) && assemble) {
          const ua = (alpha / nAl) * invDenA;
          add2(b0 + 5, b1 + 5, -ua * invDt, ua * invDt, s, (-ua * alpha - nAl * invDenA) * invTs, tmpD1, tmpD2);
        }
      }
    }

    // Unified pose-site rules: StayInLane(chord), KeepInRegion, KeepPartNearPoint, AimPartAtPoint
    for (let ci = 0; ci < chordExactSites.length; ci += 1) {
      const ce = chordExactSites[ci];
      evalSitePose(curX, curT, ce);
      const wG = recEq(offEqChord + ci, (sitePose.x - ce.ax) * ce.nx + (sitePose.y - ce.ay) * ce.ny);
      if (assemble) pullbackSite(curX, curT, ce, ce.nx, ce.ny, 0, wG, rhoEq);
      if (ce.e < 0) {
        const b = 6 * ce.k;
        if (!fixed[b + 3] && !fixed[b + 4]) {
          const vn = curX[b + 3] * ce.nx + curX[b + 4] * ce.ny;
          curObj += 0.04 * vn * vn;
          if (assemble) add2(b + 3, b + 4, ce.nx, ce.ny, -1, 0, 0.08 * vn, 0.08);
        }
      }
    }
    for (let ci = 0; ci < chordIneqSites.length; ci += 1) {
      const cn = chordIneqSites[ci];
      evalSitePose(curX, curT, cn);
      const en = (sitePose.x - cn.ax) * cn.nx + (sitePose.y - cn.ay) * cn.ny;
      if (recIneq(offChordIneq + ci, en * en * cn.invR2 - 1.0) && assemble) {
        const c2 = 2 * en * cn.invR2;
        pullbackSite(curX, curT, cn, c2 * cn.nx, c2 * cn.ny, 0, tmpD1, tmpD2);
      }
    }

    for (let ri = 0; ri < regionSites.length; ri += 1) {
      const rs = regionSites[ri];
      evalSitePose(curX, curT, rs);
      const h = rs.fixedH !== undefined ? rs.fixedH
        : (rs.turnU !== undefined ? sitePose.h + waypointTurnDelta(rawWps[rs.wpIdx!], sitePose.h, rs.turnDepH!) * rs.turnU : sitePose.h);
      const dhScale = rs.fixedH !== undefined ? 0 : (rs.turnU !== undefined ? 1 - rs.turnU : 1);
      const px = sitePose.x + (rs.ox ?? 0), py = sitePose.y + (rs.oy ?? 0);
      const co = Math.cos(h), sn = Math.sin(h);
      const baseSlot = offReg + rs.slotBase;
      const sh = rs.rule.shape;
      if (sh.kind === "circle") {
        const rEff = Math.max(0.01, sh.radiusM - rs.padM), invR2 = 1 / (rEff * rEff);
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const rxW = co * footprintVerts[vi].x - sn * footprintVerts[vi].y;
          const ryW = sn * footprintVerts[vi].x + co * footprintVerts[vi].y;
          const ex = px + rxW - sh.centerM.x, ey = py + ryW - sh.centerM.y;
          if (recIneq(baseSlot + vi, (ex * ex + ey * ey) * invR2 - 1.0) && assemble) {
            const gx = 2 * ex * invR2, gy = 2 * ey * invR2;
            pullbackSite(curX, curT, rs, gx, gy, (gx * -ryW + gy * rxW) * dhScale, tmpD1, tmpD2);
          }
        }
      } else {
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const rxW = co * footprintVerts[vi].x - sn * footprintVerts[vi].y;
          const ryW = sn * footprintVerts[vi].x + co * footprintVerts[vi].y;
          const wx = px + rxW, wy = py + ryW;
          const sB = baseSlot + 4 * vi;
          if (recIneq(sB, (sh.xMin + rs.padM - wx) * invObsScale) && assemble) pullbackSite(curX, curT, rs, -invObsScale, 0, ryW * invObsScale * dhScale, tmpD1, tmpD2);
          if (recIneq(sB + 1, (wx - (sh.xMax - rs.padM)) * invObsScale) && assemble) pullbackSite(curX, curT, rs, invObsScale, 0, -ryW * invObsScale * dhScale, tmpD1, tmpD2);
          if (recIneq(sB + 2, (sh.yMin + rs.padM - wy) * invObsScale) && assemble) pullbackSite(curX, curT, rs, 0, -invObsScale, -rxW * invObsScale * dhScale, tmpD1, tmpD2);
          if (recIneq(sB + 3, (wy - (sh.yMax - rs.padM)) * invObsScale) && assemble) pullbackSite(curX, curT, rs, 0, invObsScale, rxW * invObsScale * dhScale, tmpD1, tmpD2);
        }
      }
    }

    for (let fi = 0; fi < frechetPins.length; fi += 1) {
      const pin = frechetPins[fi];
      const b0 = 6 * intNode0[pin.e], b1 = 6 * intNode1[pin.e];
      const w0p = 1 - pin.u, w1p = pin.u, invR2 = 1 / (pin.effR * pin.effR);
      const ex = w0p * curX[b0] + w1p * curX[b1] - pin.qx;
      const ey = w0p * curX[b0 + 1] + w1p * curX[b1 + 1] - pin.qy;
      if (recIneq(offFrechetPin + fi, (ex * ex + ey * ey) * invR2 - 1.0) && assemble) {
        const fx2 = 2 * ex * invR2, fy2 = 2 * ey * invR2;
        add4(b0, b0 + 1, b1, b1 + 1, w0p * fx2, w0p * fy2, w1p * fx2, w1p * fy2, -1, 0, tmpD1, tmpD2);
      }
    }

    for (let ei = 0; ei < exactPointEqs.length; ei += 1) {
      const ep = exactPointEqs[ei], b = 6 * ep.k, h = curX[b + 2];
      const co = Math.cos(h), sn = Math.sin(h);
      const offX = co * ep.rx - sn * ep.ry, offY = sn * ep.rx + co * ep.ry;
      const wx = recEq(offEqExactPt + 2 * ei, curX[b] + offX - ep.tx);
      const wy = recEq(offEqExactPt + 2 * ei + 1, curX[b + 1] + offY - ep.ty);
      if (assemble) {
        add2(b, b + 2, 1, -offY, -1, 0, wx, rhoEq);
        add2(b + 1, b + 2, 1, offX, -1, 0, wy, rhoEq);
      }
    }
    for (let pi = 0; pi < pointIneqSites.length; pi += 1) {
      const pc = pointIneqSites[pi];
      evalSitePose(curX, curT, pc);
      const co = Math.cos(sitePose.h), sn = Math.sin(sitePose.h);
      const offX = co * pc.rx - sn * pc.ry, offY = sn * pc.rx + co * pc.ry;
      const ex = sitePose.x + offX - pc.tx, ey = sitePose.y + offY - pc.ty;
      if (recIneq(offPtIneq + pi, (ex * ex + ey * ey) * pc.invR2 - 1.0) && assemble) {
        const gx = 2 * ex * pc.invR2, gy = 2 * ey * pc.invR2;
        pullbackSite(curX, curT, pc, gx, gy, gx * -offY + gy * offX, tmpD1, tmpD2);
      }
    }
    for (let di = 0; di < drawnEndEqs.length; di += 1) {
      const dc = drawnEndEqs[di], b = 6 * dc.k;
      const wGx = recEq(offEqDrawnEnd + 2 * di, curX[b] - dc.px);
      const wGy = recEq(offEqDrawnEnd + 2 * di + 1, curX[b + 1] - dc.py);
      if (assemble) {
        tmpIdx[0] = b; tmpValArr[0] = 1; addGradHessN(1, -1, 0, wGx, rhoEq);
        tmpIdx[0] = b + 1; tmpValArr[0] = 1; addGradHessN(1, -1, 0, wGy, rhoEq);
      }
    }
    for (let di = 0; di < drawnEndIneqs.length; di += 1) {
      const dc = drawnEndIneqs[di], b = 6 * dc.k;
      const ex = curX[b] - dc.px, ey = curX[b + 1] - dc.py;
      if (recIneq(offDrawnEnd + di, (ex * ex + ey * ey) * dc.invR2 - 1.0) && assemble) {
        add2(b, b + 1, 2 * ex * dc.invR2, 2 * ey * dc.invR2, -1, 0, tmpD1, tmpD2);
      }
    }

    for (let ai = 0; ai < aimSites.length; ai += 1) {
      const ac = aimSites[ai];
      evalSitePose(curX, curT, ac);
      const co = Math.cos(sitePose.h), sn = Math.sin(sitePose.h);
      const offX = co * ac.rx - sn * ac.ry, offY = sn * ac.rx + co * ac.ry;
      const dx = ac.tx - (sitePose.x + offX), dy = ac.ty - (sitePose.y + offY);
      const r = Math.hypot(dx, dy);
      if (r < 1e-5) continue;
      const phi = sitePose.h + ac.yawOff, cp = Math.cos(phi), sp = Math.sin(phi);
      const ux = dx / r, uy = dy / r;
      const sinErr = ux * sp - uy * cp, cosErr = ux * cp + uy * sp;
      const dsDx = (-cosErr * uy) / r, dsDy = (cosErr * ux) / r, dsDh = cosErr + dsDx * -offY + dsDy * offX;
      const dcDx = (sinErr * uy) / r, dcDy = (-sinErr * ux) / r, dcDh = -sinErr + dcDx * -offY + dcDy * offX;
      const aBase = offAim + 3 * ai;
      if (recIneq(aBase, sinErr - ac.sinTol) && assemble) pullbackSite(curX, curT, ac, dsDx, dsDy, dsDh, tmpD1, tmpD2);
      if (recIneq(aBase + 1, -sinErr - ac.sinTol) && assemble) pullbackSite(curX, curT, ac, -dsDx, -dsDy, -dsDh, tmpD1, tmpD2);
      if (recIneq(aBase + 2, ac.cosTol - cosErr) && assemble) pullbackSite(curX, curT, ac, -dcDx, -dcDy, -dcDh, tmpD1, tmpD2);
    }

    // Per-node constraints (module speed, chassis limits, soft guide, drawn lane, obstacles & walls)
    for (let k = 0; k < nNodes; k += 1) {
      const b = 6 * k;
      const x = curX[b], y = curX[b + 1], h = curX[b + 2], vx = curX[b + 3], vy = curX[b + 4], w = curX[b + 5];
      const co = Math.cos(h), sn = Math.sin(h);
      const vxR = co * vx + sn * vy, vyR = -sn * vx + co * vy;

      for (let m = 0; m < 4; m += 1) {
        const mx = modRobot[m][0], my = modRobot[m][1];
        const mvx = vxR - w * my, mvy = vyR + w * mx;
        if (recIneq(offMod + 4 * k + m, (mvx * mvx + mvy * mvy) * invVMax2 - 1.0) && assemble) {
          const f2 = 2 * invVMax2;
          add4(b + 2, b + 3, b + 4, b + 5,
            f2 * (mvx * vyR - mvy * vxR), f2 * (mvx * co - mvy * sn), f2 * (mvx * sn + mvy * co), f2 * (-mvx * my + mvy * mx),
            -1, 0, tmpD1, tmpD2);
        }
      }

      if (phys.physicsMode === "bordeaux") {
        const invVL2 = 1 / (nodeVLim[k] * nodeVLim[k]);
        if (recIneq(offVLim + k, (vx * vx + vy * vy) * invVL2 - 1.0) && assemble) {
          add2(b + 3, b + 4, 2 * vx * invVL2, 2 * vy * invVL2, -1, 0, tmpD1, tmpD2);
        }
        const invWL2 = 1 / (nodeWLim[k] * nodeWLim[k]);
        if (recIneq(offWLim + k, w * w * invWL2 - 1.0) && assemble) {
          tmpIdx[0] = b + 5; tmpValArr[0] = 2 * w * invWL2;
          addGradHessN(1, -1, 0, tmpD1, tmpD2);
        }
      }

      // Unified pseudo-Huber soft drawing preference (zero-alloc inline scalar evaluation)
      const gSeg = nodeSeg[k];
      if (hasAnyGuide && segGuideActive[gSeg] && !fixed[b] && k > segStartNode[gSeg] && k < segEndNode[gSeg]) {
        const dtFrac = nodeGuideDtFrac[k], dtS = curT[gSeg] * dtFrac;
        const Ls = segGuideScale[gSeg], invL2 = 1 / (Ls * Ls);
        const ex = x - gProjX[k], ey = y - gProjY[k], d2 = ex * ex + ey * ey, r2 = d2 * invL2;
        const psi = invGuideDelta2 > 0 ? Math.sqrt(1 + r2 * invGuideDelta2) : 1;
        const phi = (guideW * r2) / (psi + 1);
        curObj += dtS * phi;
        if (assemble) {
          const coefG = (dtS * guideW * invL2) / psi;
          const coefRad = coefG / (psi * psi);
          if (gProjVertex[k]) {
            const d = Math.sqrt(d2);
            if (d > 1e-12 && invGuideDelta2 > 0) {
              const ux = ex / d, uy = ey / d;
              add2(b, b + 1, ux, uy, -1, 0, coefG * d, coefRad);
              add2(b, b + 1, -uy, ux, -1, 0, 0, coefG);
            } else {
              tmpIdx[0] = b; tmpValArr[0] = 1; addGradHessN(1, -1, 0, coefG * ex, coefG);
              tmpIdx[0] = b + 1; tmpValArr[0] = 1; addGradHessN(1, -1, 0, coefG * ey, coefG);
            }
          } else {
            const nx = gProjNx[k], ny = gProjNy[k];
            add2(b, b + 1, nx, ny, -1, 0, coefG * (ex * nx + ey * ny), coefRad);
          }
          gT[gSeg] += dtFrac * phi;
        }
      }

      // Node StayInLane(drawn)
      const effR = segEffR[gSeg];
      if (effR !== null && !fixed[b] && k > segStartNode[gSeg] && k < segEndNode[gSeg]) {
        const ex = x - nodeProjX[k], ey = y - nodeProjY[k];
        if (effR === 0) {
          const nx = nodeProjNx[k], ny = nodeProjNy[k];
          const wG = recEq(offEqShapeNode + k, ex * nx + ey * ny);
          if (assemble) add2(b, b + 1, nx, ny, -1, 0, wG, rhoEq);
          if (!fixed[b + 3] && !fixed[b + 4]) {
            const vn = vx * nx + vy * ny;
            curObj += 0.04 * vn * vn;
            if (assemble) add2(b + 3, b + 4, nx, ny, -1, 0, 0.08 * vn, 0.08);
          }
        } else {
          const invR2 = 1 / (effR * effR);
          if (nodeProjEnd[k]) {
            if (recIneq(offShapeNode + k, (ex * ex + ey * ey) * invR2 - 1.0) && assemble) {
              add2(b, b + 1, 2 * ex * invR2, 2 * ey * invR2, -1, 0, tmpD1, tmpD2);
            }
          } else {
            const nx = nodeProjNx[k], ny = nodeProjNy[k], en = ex * nx + ey * ny;
            if (recIneq(offShapeNode + k, en * en * invR2 - 1.0) && assemble) {
              const c2 = 2 * en * invR2;
              add2(b, b + 1, c2 * nx, c2 * ny, -1, 0, tmpD1, tmpD2);
            }
          }
        }
      }

      // Node obstacle + field wall clearances
      if (useObstacles && obstacleModel) {
        const cullDist = obstacleModel.radius + obsMargin + 0.35;
        for (let oi = 0; oi < nObs; oi += 1) {
          const obs = obstacleModel.obstacles[oi];
          if (Math.max(0, obs.xMin - x, x - obs.xMax) > cullDist || Math.max(0, obs.yMin - y, y - obs.yMax) > cullDist) continue;
          const bdx = x < obs.xMin ? obs.xMin - x : (x > obs.xMax ? x - obs.xMax : 0);
          const bdy = y < obs.yMin ? obs.yMin - y : (y > obs.yMax ? y - obs.yMax : 0);
          if (bdx * bdx + bdy * bdy > exactCullR2) { recIneqFar(offObsNode + k * nObs + oi); continue; }
          rotatedFootprintBoxClearanceInto(x, y, h, obstacleModel.vertices, obs, clrScratch);
          if (recIneq(offObsNode + k * nObs + oi, (obsMargin - clrScratch.clearanceM) * invObsScale) && assemble) {
            add3(b, b + 1, b + 2, -clrScratch.nx * invObsScale, -clrScratch.ny * invObsScale, -(clrScratch.nx * -clrScratch.ryW + clrScratch.ny * clrScratch.rxW) * invObsScale, -1, 0, tmpD1, tmpD2);
          }
        }
        if (x < FIELD_X_MIN + cullDist || x > FIELD_X_MAX - cullDist || y < FIELD_Y_MIN + cullDist || y > FIELD_Y_MAX - cullDist) {
          const verts = obstacleModel.vertices;
          const wBase = offWall + 4 * nVerts * k;
          for (let vi = 0; vi < nVerts; vi += 1) {
            const rxW = co * verts[vi].x - sn * verts[vi].y;
            const ryW = sn * verts[vi].x + co * verts[vi].y;
            const wx = x + rxW, wy = y + ryW;
            if (recIneq(wBase + 4 * vi, (FIELD_X_MIN + wallMargin - wx) * invObsScale) && assemble) add2(b, b + 2, -invObsScale, ryW * invObsScale, -1, 0, tmpD1, tmpD2);
            if (recIneq(wBase + 4 * vi + 1, (wx - (FIELD_X_MAX - wallMargin)) * invObsScale) && assemble) add2(b, b + 2, invObsScale, -ryW * invObsScale, -1, 0, tmpD1, tmpD2);
            if (recIneq(wBase + 4 * vi + 2, (FIELD_Y_MIN + wallMargin - wy) * invObsScale) && assemble) add2(b + 1, b + 2, -invObsScale, -rxW * invObsScale, -1, 0, tmpD1, tmpD2);
            if (recIneq(wBase + 4 * vi + 3, (wy - (FIELD_Y_MAX - wallMargin)) * invObsScale) && assemble) add2(b + 1, b + 2, invObsScale, rxW * invObsScale, -1, 0, tmpD1, tmpD2);
          }
        }
      }
    }

    // Tangent heading mode (nodes + midpoints)
    const tSign = headingPlan.tangentSign;
    for (let ti = 0; ti < tangentNodes.length; ti += 1) {
      const { k, dirSide } = tangentNodes[ti], b = 6 * k, h = curX[b + 2];
      const dirIdxX = dirSide === "prev" ? b - 3 : (dirSide === "next" ? b + 9 : b + 3);
      const dirIdxY = dirSide === "prev" ? b - 2 : (dirSide === "next" ? b + 10 : b + 4);
      const dirX = curX[dirIdxX], dirY = curX[dirIdxY];
      const v = Math.sqrt(dirX * dirX + dirY * dirY + 1e-8);
      const ux = (tSign * dirX) / v, uy = (tSign * dirY) / v;
      const ch = Math.cos(h), sh = Math.sin(h);
      const eT = ux * sh - uy * ch, cosE = ux * ch + uy * sh;
      const wG = recEq(offEqTanNode + ti, eT);
      if (assemble) add3(b + 2, dirIdxX, dirIdxY, cosE, (tSign * (sh - ux * eT)) / v, (tSign * (-ch - uy * eT)) / v, -1, 0, wG, rhoEq);
      if (recIneq(offTanDir + ti, 0.5 - cosE) && assemble) {
        add3(b + 2, dirIdxX, dirIdxY, eT, (-tSign * (ch - ux * cosE)) / v, (-tSign * (sh - uy * cosE)) / v, -1, 0, tmpD1, tmpD2);
      }
    }
    for (let ti = 0; ti < tangentMids.length; ti += 1) {
      const e = tangentMids[ti], s = intSeg[e], df = intDtFrac[e], dt = curT[s] * df;
      const b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
      const vxMid = 0.5 * (curX[b0 + 3] + curX[b1 + 3]), vyMid = 0.5 * (curX[b0 + 4] + curX[b1 + 4]);
      const dw = curX[b0 + 5] - curX[b1 + 5];
      const hMid = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * dw;
      const vMid = Math.sqrt(vxMid * vxMid + vyMid * vyMid + 1e-6);
      const ux = (tSign * vxMid) / vMid, uy = (tSign * vyMid) / vMid;
      const ch = Math.cos(hMid), sh = Math.sin(hMid);
      const eT = ux * sh - uy * ch, cosE = ux * ch + uy * sh;
      const wG = recEq(offEqTanMid + ti, eT);
      if (assemble) applyTanMid(b0, b1, s, df, dt, dw, cosE, (tSign * (sh - ux * eT)) / vMid, (tSign * (-ch - uy * eT)) / vMid, wG, rhoEq);
      if (recIneq(offTanMidDir + ti, 0.5 - cosE) && assemble) {
        applyTanMid(b0, b1, s, df, dt, dw, eT, (-tSign * (ch - ux * cosE)) / vMid, (-tSign * (sh - uy * cosE)) / vMid, tmpD1, tmpD2);
      }
    }

    // Monotone angular-velocity sign enforcement throughout directed (cw / ccw) spans
    for (let di = 0; di < directedOmegaCons.length; di += 1) {
      const { k, sign } = directedOmegaCons[di], b = 6 * k;
      const wScale = Math.max(1.0, nodeWLim[k]);
      if (recIneq(offDirOmega + di, (-sign * curX[b + 5]) / wScale) && assemble) {
        tmpIdx[0] = b + 5; tmpValArr[0] = -sign / wScale;
        addGradHessN(1, -1, 0, tmpD1, tmpD2);
      }
    }

    if (assemble) {
      for (let i = 0; i < nX; i += 1) {
        if (fixed[i]) { A[i * stride] = 1.0; gX[i] = 0.0; }
      }
    }
    let maxDriftNorm = 0, maxHDrift = 0;
    if (record) {
      for (let s = 0; s < segCount; s += 1) {
        const tol = Math.min(2e-3, Math.max(2e-5, 0.015 * segLenRef[s]));
        const dn = segDriftPos[s] / tol;
        if (dn > maxDriftNorm) maxDriftNorm = dn;
        if (segDriftH[s] > maxHDrift) maxHDrift = segDriftH[s];
      }
    }
    return { obj: curObj, maxEq: curMaxEq, maxIneq: curMaxIneq, maxVelDef: curMaxVelDef, maxOmegaDef: curMaxOmegaDef, maxDriftNorm, maxHDrift, sumGzV0 };
  };

  // 5) Augmented Lagrangian Newton loop (with recorded residual multiplier update)
  const negGX = new Float64Array(nX), negGT = new Float64Array(segCount), dZ = new Float64Array(nZ);
  const trialX = new Float64Array(nX), trialT = new Float64Array(segCount), trialZ = new Float64Array(nZ);
  let totalNewton = 0;
  let cancelled = false;
  let lastViol = {
    maxEq: Number.POSITIVE_INFINITY, maxIneq: Number.POSITIVE_INFINITY,
    maxVelDef: Number.POSITIVE_INFINITY, maxOmegaDef: Number.POSITIVE_INFINITY,
    maxDriftNorm: Number.POSITIVE_INFINITY, maxHDrift: Number.POSITIVE_INFINITY,
  };
  const minOuter = solveOpts.minOuter ?? 4;
  const adaptiveMaxOuter = solveOpts.strictMaxOuter ? maxOuter : Math.max(maxOuter, 16);
  let outerCompleted = 0;

  for (let outer = 0; outer < adaptiveMaxOuter; outer += 1) {
    if (abortSignal?.aborted) { cancelled = true; break; }
    let damp = 1e-3;
    const effOuter = outerOffset + outer;
    const innerGradTol = effOuter === 0 ? 0.04 : effOuter === 1 ? 0.012 : effOuter === 2 ? 0.004 : 1e-3;
    const maxInner = effOuter < 2 ? 8 : 12;
    for (let inner = 0; inner < maxInner; inner += 1) {
      const cur = evalAL(X, T, Z, true, false);
      let gradInf = 0;
      for (let i = 0; i < nX; i += 1) { const v = Math.abs(gX[i]); if (v > gradInf) gradInf = v; negGX[i] = -gX[i]; }
      for (let s = 0; s < segCount; s += 1) { const v = Math.abs(gT[s]); if (v > gradInf) gradInf = v; negGT[s] = -gT[s]; }
      for (let i = 0; i < nZ; i += 1) { const v = Math.abs(savedGz[i]); if (v > gradInf) gradInf = v; }
      if (gradInf < innerGradTol) break;

      let step: { dx: Float64Array; dT: Float64Array } | null = null;
      for (let tr = 0; tr < 9; tr += 1) {
        step = solveBorderedBanded(nX, bw, segCount, A, B, Cmat, negGX, negGT, damp, bbWs);
        if (step) {
          let maxRelT = 0;
          for (let s = 0; s < segCount; s += 1) maxRelT = Math.max(maxRelT, Math.abs(step.dT[s]) / Math.max(0.08, T[s]));
          if (maxRelT <= 0.45 || damp > 1e3) break;
        }
        damp = Math.max(1e-2, damp * 8);
      }
      if (!step) break;

      for (let e = 0; e < N; e += 1) {
        const s = intSeg[e], b0 = 6 * intNode0[e], b1 = 6 * intNode1[e], vOff = 45 * e, zOff = 5 * e;
        const du0 = step.dx[b0 + 2], du1 = step.dx[b0 + 3], du2 = step.dx[b0 + 4], du3 = step.dx[b0 + 5];
        const du4 = step.dx[b1 + 2], du5 = step.dx[b1 + 3], du6 = step.dx[b1 + 4], du7 = step.dx[b1 + 5], du8 = step.dT[s];
        for (let p = 0; p < 5; p += 1) {
          const row = vOff + 9 * p;
          dZ[zOff + p] = -(savedV0[zOff + p]
            + savedV[row] * du0 + savedV[row + 1] * du1 + savedV[row + 2] * du2 + savedV[row + 3] * du3
            + savedV[row + 4] * du4 + savedV[row + 5] * du5 + savedV[row + 6] * du6 + savedV[row + 7] * du7
            + savedV[row + 8] * du8);
        }
      }

      let gd = -cur.sumGzV0;
      for (let i = 0; i < nX; i += 1) gd += gX[i] * step.dx[i];
      for (let s = 0; s < segCount; s += 1) gd += gT[s] * step.dT[s];
      if (gd >= 0) { damp = Math.max(1e-2, damp * 10); continue; }

      let alpha = 1.0;
      for (let s = 0; s < segCount; s += 1) {
        const tMinS = segMinT[s];
        if (T[s] + alpha * step.dT[s] < tMinS) alpha = Math.min(alpha, (0.8 * (tMinS - T[s])) / step.dT[s]);
      }
      let accepted = false;
      let dObj = 0;
      for (let ls = 0; ls < 12; ls += 1) {
        for (let i = 0; i < nX; i += 1) trialX[i] = fixed[i] ? X[i] : X[i] + alpha * step.dx[i];
        for (let s = 0; s < segCount; s += 1) trialT[s] = T[s] + alpha * step.dT[s];
        for (let i = 0; i < nZ; i += 1) trialZ[i] = Z[i] + alpha * dZ[i];
        const next = evalAL(trialX, trialT, trialZ, false, false);
        if (next.obj <= cur.obj + 1e-4 * alpha * gd) {
          dObj = cur.obj - next.obj;
          X.set(trialX); T.set(trialT); Z.set(trialZ);
          accepted = true;
          break;
        }
        alpha *= 0.5;
      }
      totalNewton += 1;
      if (!accepted) { damp *= 10; if (damp > 1e5) break; }
      else {
        if (alpha >= 0.5) {
          damp = Math.max(1e-6, damp * 0.3);
          if (hasAnyDrawnLane && inner % 2 === 1) updateShapeProjections(X, T);
        } else if (alpha < 0.125) damp = Math.min(1e3, damp * 2.5);
        const objScale = Math.max(1, Math.abs(cur.obj));
        if ((effOuter < 3 && inner >= 5 && dObj <= 3e-5 * objScale)
          || (effOuter >= 4 && inner >= 6 && gradInf < 5e-3 && dObj <= 1e-5 * objScale)) break;
      }
    }

    // Refresh lane projections before final recorded evaluation so multiplier updates match exact post-projection residuals
    if (hasAnyDrawnLane) updateShapeProjections(X, T);
    const post = evalAL(X, T, Z, false, true);
    lastViol = post;
    outerCompleted = outer + 1;

    const muFloor = Math.max(2e-5, 0.02 * Math.pow(0.42, outerOffset + outer + 1));
    for (let i = 0; i < nEq; i += 1) {
      if (lastEqTouched[i]) lamEqAll[i] += rhoEq * lastEq[i];
    }
    for (let i = 0; i < nIneq; i += 1) {
      if (!lastGTouched[i]) continue;
      const oldMu = muIneq[i], g = lastG[i];
      const nextMu = g <= 0
        ? oldMu * Math.exp(Math.max(-28, rhoIneq * g))
        : Math.min(oldMu * 4 + 25 * g, oldMu + Math.min(25000, oldMu * Math.min(rhoIneq, 80) + rhoQuad) * g);
      muIneq[i] = Math.min(200, Math.max(muFloor, nextMu));
    }

    const hasExactPosEq = exactPointEqs.length > 0 || drawnEndEqs.length > 0 || chordExactSites.length > 0;
    const eqTightTol = hasExactPosEq ? 5e-5 : 2e-4;
    const eqLooseTol = hasExactPosEq ? 8e-5 : 2e-3;
    const kinTight = post.maxVelDef < 0.025 && post.maxOmegaDef < 0.05 && post.maxDriftNorm < 0.5 && post.maxHDrift < 0.25 * DEG;
    const kinOk = post.maxVelDef < 0.05 && post.maxOmegaDef < 0.10 && post.maxDriftNorm <= 1.0 && post.maxHDrift <= 0.6 * DEG;
    if (post.maxEq < eqTightTol && post.maxIneq < 2e-3 && kinTight && outer >= minOuter) break;
    if (outer + 1 >= maxOuter && (solveOpts.strictMaxOuter || (post.maxEq < eqLooseTol && post.maxIneq < 0.02 && kinOk))) break;
    rhoEq = Math.min(200000, rhoEq * 2.1);
    rhoIneq = Math.min(600, rhoIneq * 1.75);
    rhoQuad = Math.min(15000, rhoQuad * 2.0);
  }

  let guideCostS = 0;
  if (hasAnyGuide) {
    updateGuideProjections(X);
    for (let k = 0; k < nNodes; k += 1) {
      const gSeg = nodeSeg[k];
      if (!segGuideActive[gSeg] || fixed[6 * k] || k <= segStartNode[gSeg] || k >= segEndNode[gSeg]) continue;
      const Ls = segGuideScale[gSeg];
      const ex = X[6 * k] - gProjX[k], ey = X[6 * k + 1] - gProjY[k];
      const { phi } = evalSoftGuideScalar(ex * ex + ey * ey, 1 / (Ls * Ls), guideW, invGuideDelta2);
      guideCostS += T[gSeg] * nodeGuideDtFrac[k] * phi;
    }
  }

  const finalKinOk = lastViol.maxVelDef < 0.05 && lastViol.maxOmegaDef < 0.10 && lastViol.maxDriftNorm <= 1.0 && lastViol.maxHDrift <= 0.6 * DEG;
  return {
    converged: !cancelled && lastViol.maxEq < 2e-3 && lastViol.maxIneq < 0.02 && finalKinOk,
    cancelled,
    X, T, Z,
    newtonIters: totalNewton,
    maxEq: lastViol.maxEq,
    maxIneq: lastViol.maxIneq,
    guideCostS,
    segGuideActive: Array.from(segGuideActive, (v) => v === 1),
    segGuideScaleM: Array.from(segGuideScale),
    duals: {
      rhoEq, rhoIneq, rhoQuad,
      lamEq: lamEqAll,
      muIneq,
      nEq, nIneq,
      offObsPin,
      nObsPin: obstaclePins.length,
      outerDone: outerOffset + outerCompleted,
    },
  };
}
