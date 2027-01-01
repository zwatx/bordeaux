import { robotFootprintVertices } from "../../agent/robotFootprint";
import { planningRobotForPath } from "../../commandLoads";
import { minimumBusVoltage, predictBus } from "../../electricalPower";
import { buildModuleForces, type ModuleForcesN } from "../../export/moduleForces";
import { assertSubdivisionKeepsMotion, densifyRobotSamples } from "../../export/robotSamples";
import { ACTIVE_FIELD_REFERENCE } from "../../field/rebuilt2026";
import { movingTurnDelta, wrapRadians } from "../../math/angles";
import { robotHardLimits } from "../../robotLimits";
import type {
  BdxMarker,
  FieldReference,
  PathDoc,
  PlannerResult,
  PlannerStationaryAction,
  RobotConfig,
  TrajectorySample,
  ValidationIssue,
} from "../../types";
import { evaluateDrivetrainForces, evaluateDrivetrainKinematics } from "../drivetrainProjection";
import { spansOverLookAtPoint } from "../headingTransitions";
import { addJerkDiagnostics } from "../jerkDiagnostics";
import { buildCanonicalPathState } from "../pathState";
import { routeSafetyIssue } from "../routeSafety";
import { validateOptimizedTrajectory, type TrajectoryValidationResult } from "../trajectoryValidation";
import {
  certifyChordLaneContinuous,
  certifyKeepInRegionContinuous,
  closestOnPolyline,
  evaluateContinuousCurveDeviation,
  type DrawnSegmentPolyline,
} from "./geometry";
import type { CompiledHeadingPlan } from "./heading";
import {
  certifyEuclideanClearanceSweepLinear,
  certifyEuclideanClearanceSweepQuad,
  computeRouteSignature,
  type ObstacleModel,
} from "./obstacles";
import type { ResolvedPhysics } from "./physics";
import type { CollocationMesh, SegArcProfile } from "./ranges";
import { applyGenerateStationaryActions } from "./stationary";
import type {
  AimPartAtPointRule,
  GenerateCurveDeviation,
  GenerateJerkDiagnostics,
  GenerateSample,
  GenerateTrackingRisk,
  KeepInRegionRule,
  KeepPartNearPointRule,
  StayInLaneRule,
} from "./types";

const DEG = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const MAX_BDX_SAMPLES = 100_000;

export interface ObstacleCollisionWitness {
  e: number;
  u: number;
  obsIdx: number;
  isWall: boolean;
  minClearanceM: number;
}

export interface CertifiedTrajectoryOutput {
  collocSamples: GenerateSample[];
  samples: GenerateSample[];
  bordeauxSamples: TrajectorySample[];
  waypointSampleIndices: number[];
  stationaryActions: PlannerStationaryAction[];
  markers: BdxMarker[];
  diagnostics: ValidationIssue[];
  stationaryError?: string;
  solvedRollingForces: [number, number, number, number][];
  exportedModuleForces: ModuleForcesN[];
  totalTimeS: number;
  movingDistanceM: number;
  executedDistanceM: number;
  movingSegLengthsM: number[];
  movingSegArcProfiles: SegArcProfile[];
  routeSignature: string;
  curveDeviation: GenerateCurveDeviation;
  laneRuleMaxDistM: number[];
  regionRuleMaxViolationM: number[];
  regionRuleInconclusive: boolean;
  partRuleMaxDistM: number[];
  aimRuleMaxErrDeg: number[];
  bordeauxValidation: {
    valid: boolean;
    violationCount: number;
    kinds: string[];
  };
  jerkDiagnostics: GenerateJerkDiagnostics;
  minWheelLoadFrac: number;
  electricalValid: boolean;
  electricalEvaluated: boolean;
  exportedForcesValid: boolean;
  routeSafetyValid: boolean;
  routeSafetyInconclusive: boolean;
  routeSafetyMessage?: string;
  obstacleWitness?: ObstacleCollisionWitness;
  headingTargetsValid: boolean;
  headingTargetsReason?: string;
  subdivisionValid: boolean;
  subdivisionError?: string;
  trackingRisk: GenerateTrackingRisk;
  plannerResult: PlannerResult;
}

/**
 * Upsample the solved collocation mesh into pre-action dense C1 piecewise-quadratic samples
 * (`<= 19.5 ms`), respecting coincident seam nodes `(wpArrNode[w], wpDepNode[w])` for
 * stationary heading breaks so `applyStationaryActions` sees exact arrival/departure headings.
 */
function buildPreActionDenseTrajectory(
  X: Float64Array,
  T: Float64Array,
  Z: Float64Array,
  mesh: CollocationMesh,
  headingPlan: CompiledHeadingPlan,
  phys: ResolvedPhysics,
  pathDoc: PathDoc,
  timeScale = 1.0,
): {
  collocSamples: GenerateSample[];
  samples: GenerateSample[];
  bordeauxSamples: TrajectorySample[];
  waypointSampleIndices: number[];
  solvedRollingForces: [number, number, number, number][];
  minWheelLoadFrac: number;
  movingDistanceM: number;
  movingSegLengthsM: number[];
  movingSegArcProfiles: SegArcProfile[];
} {
  const {
    segCount, nNodes, nIntervals: N, segStartNode, segEndNode, wpArrNode, wpDepNode,
    intNode0, intNode1, intSeg, intDtFrac,
  } = mesh;
  const invScale = 1 / timeScale;
  const invScale2 = invScale * invScale;
  const { mass, moi, modRobot, basis, nFlat, hasLoadTransfer, cxM, cyM } = phys;
  const { bpFlat } = basis;
  const hardJerkActive = phys.hardMaxJerkMps3 > 0 || phys.hardMaxAngJerkRadps3 > 0;

  // Build collocation sample array aligned with node indices 0 .. nNodes - 1
  const collocSamples: GenerateSample[] = new Array(nNodes);
  let tCol = 0;
  {
    const k0 = wpArrNode[0];
    const b = 6 * k0;
    collocSamples[k0] = {
      t: 0,
      x: X[b],
      y: X[b + 1],
      h: X[b + 2],
      vx: X[b + 3] * invScale,
      vy: X[b + 4] * invScale,
      omega: X[b + 5] * invScale,
    };
  }
  for (let s = 0; s < segCount; s += 1) {
    const kStart = segStartNode[s];
    const kEnd = segEndNode[s];
    if (kStart !== wpArrNode[s]) {
      const b = 6 * kStart;
      collocSamples[kStart] = {
        t: tCol,
        x: X[b],
        y: X[b + 1],
        h: X[b + 2],
        vx: X[b + 3] * invScale,
        vy: X[b + 4] * invScale,
        omega: X[b + 5] * invScale,
      };
    }
    for (let e = 0; e < N; e += 1) {
      if (intSeg[e] !== s) continue;
      tCol += T[s] * intDtFrac[e] * timeScale;
      const k1 = intNode1[e];
      const b1 = 6 * k1;
      collocSamples[k1] = {
        t: tCol,
        x: X[b1],
        y: X[b1 + 1],
        h: X[b1 + 2],
        vx: X[b1 + 3] * invScale,
        vy: X[b1 + 4] * invScale,
        omega: X[b1 + 5] * invScale,
      };
    }
    if (!collocSamples[kEnd]) {
      const bEnd = 6 * kEnd;
      collocSamples[kEnd] = {
        t: tCol,
        x: X[bEnd],
        y: X[bEnd + 1],
        h: X[bEnd + 2],
        vx: X[bEnd + 3] * invScale,
        vy: X[bEnd + 4] * invScale,
        omega: X[bEnd + 5] * invScale,
      };
    }
  }

  // Per-interval subdivision count with seam-turn refinement and 2:1 neighbor smoothing
  const subs = new Int32Array(N);
  const segFirstInt = new Int32Array(segCount).fill(-1);
  const segLastInt = new Int32Array(segCount).fill(-1);
  for (let e = 0; e < N; e += 1) {
    const s = intSeg[e];
    if (segFirstInt[s] < 0) segFirstInt[s] = e;
    segLastInt[s] = e;
    const dt = T[s] * intDtFrac[e] * timeScale;
    const k0 = intNode0[e];
    const k1 = intNode1[e];
    const b0 = 6 * k0;
    const b1 = 6 * k1;
    const vEnd0 = Math.hypot(X[b0 + 3] * invScale, X[b0 + 4] * invScale);
    const vEnd1 = Math.hypot(X[b1 + 3] * invScale, X[b1 + 4] * invScale);
    const w0 = X[b0 + 5] * invScale;
    const w1 = X[b1 + 5] * invScale;
    const alpha = Math.abs(w1 - w0) / Math.max(1e-9, dt);
    const vMinEnd = Math.min(vEnd0, vEnd1);
    const vMaxEnd = Math.max(vEnd0, vEnd1);
    let sub = Math.max(1, Math.ceil(dt / 0.0195));
    if (!hardJerkActive && vMinEnd > 1e-3 && vMinEnd < 1.2 && vMaxEnd / vMinEnd > 1.25) {
      sub = Math.max(sub, Math.min(16, Math.ceil((4 * Math.log(vMaxEnd / vMinEnd)) / Math.log(1.15))));
    }
    // Keep departure from stationary heading break within 0.6 deg of depHeadingRad on first moving tick
    if (k0 === wpDepNode[s] && headingPlan.waypoints[s].hasStationaryHeadingBreak && alpha > 1e-4) {
      const maxDtDep = Math.sqrt((2 * 0.6 * DEG) / alpha);
      if (dt / sub > maxDtDep) {
        sub = Math.max(sub, Math.min(32, Math.ceil(dt / maxDtDep)));
      }
    }
    // Keep arrival into interior stationary heading break within 0.25 deg of arrHeadingRad on preceding tick
    if (k1 === wpArrNode[s + 1] && s + 1 < segCount && headingPlan.waypoints[s + 1].hasStationaryHeadingBreak && alpha > 1e-4) {
      const maxDtArr = Math.sqrt((2 * 0.25 * DEG) / alpha);
      if (dt / sub > maxDtArr) {
        sub = Math.max(sub, Math.min(32, Math.ceil(dt / maxDtArr)));
      }
    }
    // Keep at least 3 low-accel ramp ticks leaving a non-terminal jiggle so Bordeaux's canonical seam
    // curvature and exported forces stay well below chassis limits.
    if (phys.physicsMode === "bordeaux" && e === segFirstInt[s] && pathDoc.waypoints[s]?.jiggle) {
      sub = Math.max(sub, 3);
    }
    subs[e] = sub;
  }

  // Forward/backward 2:1 neighbor dtSub smoothing across continuous non-stop, non-break interior knots
  for (let pass = 0; pass < 3; pass += 1) {
    for (let e = 1; e < N; e += 1) {
      if (intNode0[e] !== intNode1[e - 1]) continue; // seam break
      const sPrev = intSeg[e - 1];
      const sCur = intSeg[e];
      if (sPrev !== sCur && headingPlan.waypoints[sCur].isStopped) continue;
      const dtPrev = T[sPrev] * intDtFrac[e - 1] * timeScale;
      const dtCur = T[sCur] * intDtFrac[e] * timeScale;
      const dtSubPrev = dtPrev / subs[e - 1];
      const dtSubCur = dtCur / subs[e];
      const cap = hardJerkActive ? 8 : 16;
      if (dtSubCur > 2.0 * dtSubPrev) subs[e] = Math.min(cap, Math.ceil(dtCur / (2.0 * dtSubPrev)));
      else if (dtSubPrev > 2.0 * dtSubCur) subs[e - 1] = Math.min(cap, Math.ceil(dtPrev / (2.0 * dtSubCur)));
    }
  }

  const samples: GenerateSample[] = [];
  const denseBdx: TrajectorySample[] = [];
  const solvedRollingForces: [number, number, number, number][] = [];
  const denseWpNode: number[] = new Array(segCount + 1).fill(0);
  const movingSegLengthsM: number[] = new Array(segCount).fill(0);
  const movingSegArcProfiles: SegArcProfile[] = [];

  let tAcc = 0;
  let sAcc = 0;
  let minWheelLoadFrac = 1.0;

  const pushStationaryArrival = (nodeIdx: number, wpIdx: number) => {
    const b = 6 * nodeIdx;
    const x = X[b];
    const y = X[b + 1];
    const h = X[b + 2];
    denseWpNode[wpIdx] = denseBdx.length;
    samples.push({ t: tAcc, x, y, h, vx: 0, vy: 0, omega: 0 });
    denseBdx.push({
      i: denseBdx.length,
      f: 0,
      s: sAcc,
      t: tAcc,
      x,
      y,
      headingRad: h,
      curvatureInvM: 0,
      velocityMps: 0,
      accelerationMps2: 0,
      angularVelocityRadps: 0,
    });
    solvedRollingForces.push([0, 0, 0, 0]);
  };

  if (headingPlan.waypoints[0].hasStationaryHeadingBreak) {
    pushStationaryArrival(wpArrNode[0], 0);
  }

  for (let s = 0; s < segCount; s += 1) {
    const segS0 = sAcc;
    const eFirst = segFirstInt[s];
    const eLast = segLastInt[s];
    const depHasBreak = headingPlan.waypoints[s].hasStationaryHeadingBreak;
    const profUT: number[] = [0];
    const profSM: number[] = [0];
    let segFracAcc = 0;

    for (let e = eFirst; e <= eLast; e += 1) {
      const dt = T[s] * intDtFrac[e] * timeScale;
      const invDt = 1 / dt;
      const k0 = intNode0[e];
      const k1 = intNode1[e];
      const b0 = 6 * k0;
      const b1 = 6 * k1;
      const x0 = X[b0], y0 = X[b0 + 1], h0 = X[b0 + 2];
      const vx0 = X[b0 + 3] * invScale, vy0 = X[b0 + 4] * invScale, w0 = X[b0 + 5] * invScale;
      const vx1 = X[b1 + 3] * invScale, vy1 = X[b1 + 4] * invScale, w1 = X[b1 + 5] * invScale;
      const ax = (vx1 - vx0) * invDt;
      const ay = (vy1 - vy0) * invDt;
      const alpha = (w1 - w0) * invDt;
      const tau = moi * alpha;

      // Exact analytical continuous infimum of wheel normal load fraction over h(u) on [0, dt]
      if (hasLoadTransfer) {
        const h1 = h0 + w0 * dt + 0.5 * alpha * dt * dt;
        let hMin = Math.min(h0, h1);
        let hMax = Math.max(h0, h1);
        if (Math.abs(alpha) > 1e-12) {
          const uStar = -w0 / alpha;
          if (uStar > 0 && uStar < dt) {
            const hStar = h0 + w0 * uStar + 0.5 * alpha * uStar * uStar;
            if (hStar < hMin) hMin = hStar;
            if (hStar > hMax) hMax = hStar;
          }
        }
        const cMin = Math.cos(hMin), sMin = Math.sin(hMin);
        const cMax = Math.cos(hMax), sMax = Math.sin(hMax);
        for (let m = 0; m < 4; m += 1) {
          const Am = mass * (cxM[m] * ax + cyM[m] * ay);
          const Bm = mass * (cxM[m] * ay - cyM[m] * ax);
          const lMin = 1.0 - (Am * cMin + Bm * sMin);
          const lMax = 1.0 - (Am * cMax + Bm * sMax);
          let loadInf = lMin < lMax ? lMin : lMax;
          const Rm = Math.hypot(Am, Bm);
          if (Rm > 1e-12) {
            const phi = Math.atan2(Bm, Am);
            const kInt = Math.ceil((hMin - phi) / (2 * Math.PI));
            if (phi + 2 * Math.PI * kInt <= hMax) {
              const lPeak = 1.0 - Rm;
              if (lPeak < loadInf) loadInf = lPeak;
            }
          }
          if (loadInf < minWheelLoadFrac) minWheelLoadFrac = loadInf;
        }
      }

      const zOff = 5 * e;
      const z0 = Z[zOff] * invScale2, z1 = Z[zOff + 1] * invScale2, z2 = Z[zOff + 2] * invScale2;
      const z3 = Z[zOff + 3] * invScale2, z4 = Z[zOff + 4] * invScale2;
      const sub = subs[e];
      const dtSub = dt / sub;
      const skipJ0 = e === eFirst && depHasBreak;

      if (e === eFirst && !depHasBreak) {
        denseWpNode[s] = denseBdx.length;
      }

      for (let j = 0; j < sub; j += 1) {
        const u = j * dtSub;
        const uMid = u + 0.5 * dtSub;
        const uNext = u + dtSub;
        const vxCur = vx0 + ax * u;
        const vyCur = vy0 + ay * u;
        const vCur = Math.hypot(vxCur, vyCur);

        if (j === 0 && skipJ0) {
          const vMid = Math.hypot(vx0 + ax * uMid, vy0 + ay * uMid);
          const vNext = Math.hypot(vx0 + ax * uNext, vy0 + ay * uNext);
          sAcc += (dtSub / 6) * (vCur + 4 * vMid + vNext);
          continue;
        }

        const tCur = tAcc + u;
        const xCur = x0 + vx0 * u + 0.5 * ax * u * u;
        const yCur = y0 + vy0 * u + 0.5 * ay * u * u;
        const hCur = h0 + w0 * u + 0.5 * alpha * u * u;
        const wCur = w0 + alpha * u;
        const aTanCur = vCur > 1e-4 ? (vxCur * ax + vyCur * ay) / vCur : Math.hypot(ax, ay);
        const curvCur = vCur > 1e-3 ? (vxCur * ay - vyCur * ax) / (vCur * vCur * vCur) : 0;

        samples.push({ t: tCur, x: xCur, y: yCur, h: hCur, vx: vxCur, vy: vyCur, omega: wCur });
        denseBdx.push({
          i: denseBdx.length,
          f: 0,
          s: sAcc,
          t: tCur,
          x: xCur,
          y: yCur,
          headingRad: hCur,
          curvatureInvM: curvCur,
          velocityMps: vCur,
          accelerationMps2: aTanCur,
          angularVelocityRadps: wCur,
        });

        const co = Math.cos(hCur);
        const sn = Math.sin(hCur);
        const FxR = mass * (co * ax + sn * ay);
        const FyR = mass * (-sn * ax + co * ay);
        const vxR = co * vxCur + sn * vyCur;
        const vyR = -sn * vxCur + co * vyCur;
        const rollContact = [0, 0, 0, 0];
        for (let m = 0; m < 4; m += 1) {
          if (hasLoadTransfer) {
            const loadFrac = 1.0 - cxM[m] * FxR - cyM[m] * FyR;
            if (loadFrac < minWheelLoadFrac) minWheelLoadFrac = loadFrac;
          }
          const r0 = 2 * m;
          const r1 = r0 + 1;
          const fx = bpFlat[r0 * 3] * FxR + bpFlat[r0 * 3 + 1] * FyR + bpFlat[r0 * 3 + 2] * tau
            + nFlat[r0 * 5] * z0 + nFlat[r0 * 5 + 1] * z1 + nFlat[r0 * 5 + 2] * z2 + nFlat[r0 * 5 + 3] * z3 + nFlat[r0 * 5 + 4] * z4;
          const fy = bpFlat[r1 * 3] * FxR + bpFlat[r1 * 3 + 1] * FyR + bpFlat[r1 * 3 + 2] * tau
            + nFlat[r1 * 5] * z0 + nFlat[r1 * 5 + 1] * z1 + nFlat[r1 * 5 + 2] * z2 + nFlat[r1 * 5 + 3] * z3 + nFlat[r1 * 5 + 4] * z4;
          const mvx = vxR - wCur * modRobot[m][1];
          const mvy = vyR + wCur * modRobot[m][0];
          const ms = Math.hypot(mvx, mvy);
          rollContact[m] = ms > 1e-6 ? (fx * mvx + fy * mvy) / ms : 0;
        }
        solvedRollingForces.push([rollContact[0], rollContact[2], rollContact[1], rollContact[3]]);

        const vMid = Math.hypot(vx0 + ax * uMid, vy0 + ay * uMid);
        const vNext = Math.hypot(vx0 + ax * uNext, vy0 + ay * uNext);
        sAcc += (dtSub / 6) * (vCur + 4 * vMid + vNext);
      }
      tAcc += dt;
      segFracAcc += intDtFrac[e];
      profUT.push(Math.min(1, segFracAcc));
      profSM.push(sAcc - segS0);
    }

    movingSegLengthsM[s] = sAcc - segS0;
    if (profUT.length >= 2) profUT[profUT.length - 1] = 1;
    movingSegArcProfiles.push({ uT: profUT, sM: profSM });
    if (s + 1 < segCount && headingPlan.waypoints[s + 1].hasStationaryHeadingBreak) {
      pushStationaryArrival(wpArrNode[s + 1], s + 1);
    }
  }

  // Final arrival node
  {
    const kN = wpArrNode[segCount];
    const bN = 6 * kN;
    const xN = X[bN], yN = X[bN + 1], hN = X[bN + 2];
    const vxN = X[bN + 3] * invScale, vyN = X[bN + 4] * invScale, wN = X[bN + 5] * invScale;
    const vCur = Math.hypot(vxN, vyN);
    denseWpNode[segCount] = denseBdx.length;
    samples.push({ t: tAcc, x: xN, y: yN, h: hN, vx: vxN, vy: vyN, omega: wN });
    denseBdx.push({
      i: denseBdx.length,
      f: 1,
      s: sAcc,
      t: tAcc,
      x: xN,
      y: yN,
      headingRad: hN,
      curvatureInvM: 0,
      velocityMps: vCur,
      accelerationMps2: 0,
      angularVelocityRadps: wN,
    });
    solvedRollingForces.push([0, 0, 0, 0]);
  }

  const totalS = Math.max(1e-9, sAcc);
  for (let i = 0; i < denseBdx.length; i += 1) {
    denseBdx[i].f = i === denseBdx.length - 1 ? 1 : denseBdx[i].s / totalS;
  }

  return {
    collocSamples,
    samples,
    bordeauxSamples: denseBdx,
    waypointSampleIndices: denseWpNode,
    solvedRollingForces,
    minWheelLoadFrac,
    movingDistanceM: sAcc,
    movingSegLengthsM,
    movingSegArcProfiles,
  };
}

/** Compute trajectory tracking-risk metrics used by the Normal incumbent guard gate. */
export function computeTrackingRisk(
  samples: readonly GenerateSample[],
  latEdgeARef: number,
  latEdgeThresh: number,
): GenerateTrackingRisk {
  if (samples.length < 2) {
    return { peakLatAccelUtil: 0, rmsJerkMps3: 0, highLatTimeS: 0 };
  }
  let peakLatAccelUtil = 0;
  let highLatTimeS = 0;
  let jerkSqTime = 0;
  let totalTime = 0;
  let prevAx = 0;
  let prevAy = 0;
  let prevDt = 0;
  let hasPrev = false;
  const invRef = 1 / Math.max(1.0, latEdgeARef);

  for (let i = 1; i < samples.length; i += 1) {
    const a = samples[i - 1];
    const b = samples[i];
    const dt = b.t - a.t;
    if (dt <= 1e-6) {
      hasPrev = false;
      continue;
    }
    const ax = (b.vx - a.vx) / dt;
    const ay = (b.vy - a.vy) / dt;
    const vmx = 0.5 * (a.vx + b.vx);
    const vmy = 0.5 * (a.vy + b.vy);
    const vm = Math.hypot(vmx, vmy);
    if (vm > 0.05) {
      const aLat = Math.abs(vmx * ay - vmy * ax) / vm;
      const util = aLat * invRef;
      if (util > peakLatAccelUtil) peakLatAccelUtil = util;
      if (util > latEdgeThresh) highLatTimeS += dt;
    }
    if (hasPrev) {
      const dtAvg = 0.5 * (prevDt + dt);
      const jx = (ax - prevAx) / dtAvg;
      const jy = (ay - prevAy) / dtAvg;
      jerkSqTime += (jx * jx + jy * jy) * dtAvg;
      totalTime += dtAvg;
    }
    prevAx = ax;
    prevAy = ay;
    prevDt = dt;
    hasPrev = true;
  }

  return {
    peakLatAccelUtil,
    rmsJerkMps3: totalTime > 1e-9 ? Math.sqrt(jerkSqTime / totalTime) : 0,
    highLatTimeS,
  };
}

/** Exact Bordeaux `addJerkDiagnostics` contract summary on final post-action samples. */
export function evaluateJerkDiagnostics(pathDoc: PathDoc, result: PlannerResult): GenerateJerkDiagnostics {
  const linearLimit = pathDoc.constraints.maxJerk ?? 0;
  const angularLimitRad = (pathDoc.constraints.maxAngJerk ?? 0) * DEG;
  let maxLinear = 0;
  let maxAngular = 0;
  let prevAngAcc: number | undefined;
  let prevAngDt: number | undefined;

  for (let i = 1; i < result.samples.length; i += 1) {
    const s = result.samples[i];
    const p = result.samples[i - 1];
    const dt = s.t - p.t;
    if (dt <= 1e-9) {
      prevAngAcc = undefined;
      prevAngDt = undefined;
      continue;
    }
    maxLinear = Math.max(maxLinear, Math.abs(s.accelerationMps2 - p.accelerationMps2) / dt);
    const angAcc = (s.angularVelocityRadps - p.angularVelocityRadps) / dt;
    if (prevAngAcc !== undefined && prevAngDt !== undefined) {
      maxAngular = Math.max(maxAngular, Math.abs(angAcc - prevAngAcc) / (0.5 * (prevAngDt + dt)));
    }
    prevAngAcc = angAcc;
    prevAngDt = dt;
  }

  const withDiag = addJerkDiagnostics(pathDoc, { ...result, diagnostics: [] });
  const jerkErrors = withDiag.diagnostics.filter((d) => d.severity === "error");
  const valid = jerkErrors.length === 0
    && (linearLimit <= 0 || maxLinear <= linearLimit + 1e-9)
    && (angularLimitRad <= 0 || maxAngular <= angularLimitRad + 1e-9);
  return {
    valid,
    maxLinearJerkMps3: maxLinear,
    maxAngularJerkDegps3: maxAngular * RAD_TO_DEG,
    messages: jerkErrors.map((d) => d.message),
  };
}

/**
 * Exact adaptive continuous 1-Lipschitz upper bound on keepPartNearPoint error along BOTH
 * the C1 quadratic collocation curve AND the exported piecewise-linear post-action samples.
 */
export function certifyPartRulesContinuous(
  collocSamples: readonly GenerateSample[],
  wpArrNode: readonly number[],
  segStartNode: readonly number[],
  segEndNode: readonly number[],
  exportedSamples: readonly TrajectorySample[],
  exportedWpArrivalIndices: readonly number[],
  exportedWpArrivalOrWaitEndIndices: readonly number[],
  pointRules: readonly KeepPartNearPointRule[],
): number[] {
  return pointRules.map((rule) => {
    const rx = rule.partOffsetM.x;
    const ry = rule.partOffsetM.y;
    const rPart = Math.hypot(rx, ry);
    const tx = rule.targetM.x;
    const ty = rule.targetM.y;
    const partDist = (x: number, y: number, h: number) => {
      const co = Math.cos(h);
      const sn = Math.sin(h);
      return Math.hypot(x + co * rx - sn * ry - tx, y + sn * rx + co * ry - ty);
    };

    const wStart = rule.startWaypoint;
    const wEnd = rule.endWaypoint ?? rule.startWaypoint;
    let bestLower = 0;
    let bestUpper = 0;
    const PREC_M = 2e-5;

    if (wStart === wEnd) {
      const kArr = wpArrNode[wStart];
      const eStart = exportedWpArrivalIndices[wStart];
      const eEnd = exportedWpArrivalOrWaitEndIndices[wStart];
      if (
        kArr === undefined || !collocSamples[kArr]
        || eStart === undefined || eEnd === undefined
        || eStart < 0 || eEnd < eStart || eEnd >= exportedSamples.length
      ) {
        return Number.POSITIVE_INFINITY;
      }
      const c = collocSamples[kArr];
      bestLower = Math.max(bestLower, partDist(c.x, c.y, c.h));
      for (let i = eStart; i <= eEnd; i += 1) {
        const s = exportedSamples[i];
        bestLower = Math.max(bestLower, partDist(s.x, s.y, s.headingRad));
      }
      for (let i = eStart; i < eEnd; i += 1) {
        const a = exportedSamples[i];
        const b = exportedSamples[i + 1];
        const dh = wrapRadians(b.headingRad - a.headingRad);
        const chordLen = Math.hypot(b.x - a.x, b.y - a.y);
        const evalLin = (u0: number, u1: number, depth: number) => {
          const um = 0.5 * (u0 + u1);
          const du = u1 - u0;
          const mx = a.x + (b.x - a.x) * um;
          const my = a.y + (b.y - a.y) * um;
          const mh = a.headingRad + dh * um;
          const dm = partDist(mx, my, mh);
          if (dm > bestLower) bestLower = dm;
          const stepDisp = 0.5 * chordLen * du
            + 2 * rPart * Math.sin(Math.min(Math.PI, Math.abs(dh) * du) * 0.25);
          const ub = dm + stepDisp;
          if (ub <= bestLower || ub <= bestUpper) return;
          if (depth >= 10 || stepDisp <= PREC_M) {
            if (ub > bestUpper) bestUpper = ub;
            return;
          }
          evalLin(u0, um, depth + 1);
          evalLin(um, u1, depth + 1);
        };
        evalLin(0, 1, 0);
      }
      return Math.max(bestLower, bestUpper);
    }

    for (let s = wStart; s < wEnd; s += 1) {
      const k0 = segStartNode[s];
      const k1 = segEndNode[s];
      for (let k = k0; k < k1; k += 1) {
        const a = collocSamples[k];
        const b = collocSamples[k + 1];
        const dt = b.t - a.t;
        const dA = partDist(a.x, a.y, a.h);
        const dB = partDist(b.x, b.y, b.h);
        if (dA > bestLower) bestLower = dA;
        if (dB > bestLower) bestLower = dB;
        if (dt <= 1e-12) continue;
        const ax = (b.vx - a.vx) / dt;
        const ay = (b.vy - a.vy) / dt;
        const al = (b.omega - a.omega) / dt;

        const evalSub = (ta: number, tb: number, depth: number) => {
          const tm = 0.5 * (ta + tb);
          const h = tb - ta;
          const px = a.x + a.vx * tm + 0.5 * ax * tm * tm;
          const py = a.y + a.vy * tm + 0.5 * ay * tm * tm;
          const ph = a.h + a.omega * tm + 0.5 * al * tm * tm;
          const dm = partDist(px, py, ph);
          if (dm > bestLower) bestLower = dm;
          const va = Math.hypot(a.vx + ax * ta, a.vy + ay * ta);
          const vb = Math.hypot(a.vx + ax * tb, a.vy + ay * tb);
          const wa = Math.abs(a.omega + al * ta);
          const wb = Math.abs(a.omega + al * tb);
          const halfDisp = (Math.max(va, vb) + rPart * Math.max(wa, wb)) * (0.5 * h);
          const ub = dm + halfDisp;
          if (ub <= bestLower || ub <= bestUpper) return;
          if (depth >= 14 || halfDisp <= PREC_M) {
            if (ub > bestUpper) bestUpper = ub;
            return;
          }
          evalSub(ta, tm, depth + 1);
          evalSub(tm, tb, depth + 1);
        };
        evalSub(0, dt, 0);
      }
    }

    const e0 = exportedWpArrivalIndices[wStart];
    const e1 = exportedWpArrivalIndices[wEnd];
    if (
      e0 === undefined || e1 === undefined
      || e0 < 0 || e1 < e0 || e1 >= exportedSamples.length
    ) {
      return Number.POSITIVE_INFINITY;
    }
    for (let i = e0; i < e1; i += 1) {
      const a = exportedSamples[i];
      const b = exportedSamples[i + 1];
      const dA = partDist(a.x, a.y, a.headingRad);
      const dB = partDist(b.x, b.y, b.headingRad);
      if (dA > bestLower) bestLower = dA;
      if (dB > bestLower) bestLower = dB;
      const dh = wrapRadians(b.headingRad - a.headingRad);
      const chordLen = Math.hypot(b.x - a.x, b.y - a.y);
      const evalLin = (u0: number, u1: number, depth: number) => {
        const um = 0.5 * (u0 + u1);
        const du = u1 - u0;
        const mx = a.x + (b.x - a.x) * um;
        const my = a.y + (b.y - a.y) * um;
        const mh = a.headingRad + dh * um;
        const dm = partDist(mx, my, mh);
        if (dm > bestLower) bestLower = dm;
        const stepDisp = 0.5 * chordLen * du
          + 2 * rPart * Math.sin(Math.min(Math.PI, Math.abs(dh) * du) * 0.25);
        const ub = dm + stepDisp;
        if (ub <= bestLower || ub <= bestUpper) return;
        if (depth >= 10 || stepDisp <= PREC_M) {
          if (ub > bestUpper) bestUpper = ub;
          return;
        }
        evalLin(u0, um, depth + 1);
        evalLin(um, u1, depth + 1);
      };
      evalLin(0, 1, 0);
    }
    return Math.max(bestLower, bestUpper);
  });
}

/**
 * Rigorous continuous upper bound on aim error (degrees) for every aimPartAtPoint / lookAt rule.
 * Evaluates both C1 quadratic collocation intervals and final exported linear spans, always
 * evaluating actual exported arrival poses (+ pure wait holds) for singleton rules and rejecting
 * empty or invalid index ranges.
 */
export function certifyAimRulesContinuous(
  collocSamples: readonly GenerateSample[],
  wpArrNode: readonly number[],
  segStartNode: readonly number[],
  segEndNode: readonly number[],
  exportedSamples: readonly TrajectorySample[],
  exportedWpArrivalIndices: readonly number[],
  exportedWpArrivalOrWaitEndIndices: readonly number[],
  movingSegStartIdx: readonly number[],
  movingSegEndIdx: readonly number[],
  aimRules: readonly AimPartAtPointRule[],
): number[] {
  const PREC_RAD = 0.02 * DEG;
  return aimRules.map((rule) => {
    const rx = rule.partOffsetM?.x ?? 0;
    const ry = rule.partOffsetM?.y ?? 0;
    const rPart = Math.hypot(rx, ry);
    const yawOff = rule.yawOffsetRad ?? 0;

    const aimEval = (x: number, y: number, h: number): { errRad: number; rM: number } => {
      const px = x + Math.cos(h) * rx - Math.sin(h) * ry;
      const py = y + Math.sin(h) * rx + Math.cos(h) * ry;
      const dx = rule.targetM.x - px;
      const dy = rule.targetM.y - py;
      const rM = Math.hypot(dx, dy);
      if (rM <= 1e-15) return { errRad: Math.PI, rM: 0 };
      const desired = Math.atan2(dy, dx);
      return { errRad: Math.abs(wrapRadians(h + yawOff - desired)), rM };
    };

    const isSingleton = rule.startWaypoint === rule.endWaypoint;
    const i0 = isSingleton
      ? exportedWpArrivalIndices[rule.startWaypoint]
      : movingSegStartIdx[rule.startWaypoint];
    const i1 = isSingleton
      ? exportedWpArrivalOrWaitEndIndices[rule.startWaypoint]
      : movingSegEndIdx[rule.endWaypoint - 1];

    if (
      i0 === undefined || i1 === undefined
      || i0 < 0 || i1 < i0 || i1 >= exportedSamples.length
    ) {
      return 180;
    }

    const partPts = exportedSamples.map((s) => ({
      x: s.x + Math.cos(s.headingRad) * rx - Math.sin(s.headingRad) * ry,
      y: s.y + Math.sin(s.headingRad) * rx + Math.cos(s.headingRad) * ry,
    }));
    const overSpans = spansOverLookAtPoint(partPts, i0, i1, rule.targetM);
    const inOverSpan = (idx: number) => overSpans.some((sp) => idx > sp.before && idx < sp.after);

    let bestLower = 0;
    let bestUpper = 0;

    if (isSingleton) {
      const kArr = wpArrNode[rule.startWaypoint];
      if (kArr === undefined || !collocSamples[kArr]) return 180;
      const c = collocSamples[kArr];
      const cErr = aimEval(c.x, c.y, c.h).errRad;
      if (cErr > bestLower) bestLower = cErr;
    }

    // 1) C1 quadratic collocation intervals (excluding over-point collocation intervals)
    const collocPartPts = collocSamples.map((s) => ({
      x: s.x + Math.cos(s.h) * rx - Math.sin(s.h) * ry,
      y: s.y + Math.sin(s.h) * rx + Math.cos(s.h) * ry,
    }));
    for (let s = rule.startWaypoint; s < rule.endWaypoint; s += 1) {
      const k0 = segStartNode[s];
      const k1 = segEndNode[s];
      const cOver = spansOverLookAtPoint(collocPartPts, k0, k1, rule.targetM);
      const cInOver = (k: number) => cOver.some((sp) => k > sp.before && k < sp.after);
      for (let k = k0; k < k1; k += 1) {
        if (cInOver(k) || cInOver(k + 1)) continue;
        const a = collocSamples[k];
        const b = collocSamples[k + 1];
        const dt = b.t - a.t;
        if (dt <= 1e-12) continue;
        const ax = (b.vx - a.vx) / dt;
        const ay = (b.vy - a.vy) / dt;
        const al = (b.omega - a.omega) / dt;
        const evalQuad = (ta: number, tb: number, depth: number) => {
          const tm = 0.5 * (ta + tb);
          const h = tb - ta;
          const px = a.x + a.vx * tm + 0.5 * ax * tm * tm;
          const py = a.y + a.vy * tm + 0.5 * ay * tm * tm;
          const ph = a.h + a.omega * tm + 0.5 * al * tm * tm;
          const ev = aimEval(px, py, ph);
          if (ev.errRad > bestLower) bestLower = ev.errRad;
          const va = Math.hypot(a.vx + ax * ta, a.vy + ay * ta);
          const vb = Math.hypot(a.vx + ax * tb, a.vy + ay * tb);
          const wa = Math.abs(a.omega + al * ta);
          const wb = Math.abs(a.omega + al * tb);
          const wMax = Math.max(wa, wb);
          const delta = (Math.max(va, vb) + rPart * wMax) * (0.5 * h);
          const dhBound = wMax * (0.5 * h);
          const bearBound = delta < ev.rM ? Math.asin(delta / ev.rM) : Math.PI;
          const errSlack = dhBound + bearBound;
          const ub = Math.min(Math.PI, ev.errRad + errSlack);
          if (ub <= bestLower || ub <= bestUpper) return;
          if (depth >= 12 || errSlack <= PREC_RAD) {
            if (ub > bestUpper) bestUpper = ub;
            return;
          }
          evalQuad(ta, tm, depth + 1);
          evalQuad(tm, tb, depth + 1);
        };
        evalQuad(0, dt, 0);
      }
    }

    // 2) Exported piecewise-linear intervals
    let evaluatedAnyExported = false;
    for (let i = i0; i <= i1; i += 1) {
      if (!inOverSpan(i)) {
        const s = exportedSamples[i];
        const e = aimEval(s.x, s.y, s.headingRad).errRad;
        if (e > bestLower) bestLower = e;
        evaluatedAnyExported = true;
      }
      if (i < i1 && !inOverSpan(i) && !inOverSpan(i + 1)) {
        const ea = exportedSamples[i];
        const eb = exportedSamples[i + 1];
        const dh = wrapRadians(eb.headingRad - ea.headingRad);
        const chordLen = Math.hypot(eb.x - ea.x, eb.y - ea.y);
        const evalLin = (u0: number, u1: number, depth: number) => {
          const um = 0.5 * (u0 + u1);
          const du = u1 - u0;
          const mx = ea.x + (eb.x - ea.x) * um;
          const my = ea.y + (eb.y - ea.y) * um;
          const mh = ea.headingRad + dh * um;
          const ev = aimEval(mx, my, mh);
          if (ev.errRad > bestLower) bestLower = ev.errRad;
          const delta = 0.5 * chordLen * du
            + 2 * rPart * Math.sin(Math.min(Math.PI, Math.abs(dh) * du) * 0.25);
          const dhBound = 0.5 * Math.abs(dh) * du;
          const bearBound = delta < ev.rM ? Math.asin(delta / ev.rM) : Math.PI;
          const errSlack = dhBound + bearBound;
          const ub = Math.min(Math.PI, ev.errRad + errSlack);
          if (ub <= bestLower || ub <= bestUpper) return;
          if (depth >= 10 || errSlack <= PREC_RAD) {
            if (ub > bestUpper) bestUpper = ub;
            return;
          }
          evalLin(u0, um, depth + 1);
          evalLin(um, u1, depth + 1);
        };
        evalLin(0, 1, 0);
      }
    }
    if (!evaluatedAnyExported && overSpans.length === 0) return 180;
    return Math.max(bestLower, bestUpper) * RAD_TO_DEG;
  });
}

/**
 * Independently certify all active RotationTargets and directed (`cw`/`ccw`) moving heading branches
 * against the final solved moving-path arc length and unwrapped heading profile.
 */
function certifyHeadingTargetsAndBranches(
  pathDoc: PathDoc,
  headingPlan: CompiledHeadingPlan,
  collocSamples: readonly GenerateSample[],
  wpDepNode: readonly number[],
  movingSamples: readonly TrajectorySample[],
  movingWpIdx: readonly number[],
  movingSegLengthsM: readonly number[],
  exportedSamples: readonly TrajectorySample[],
  exportedTangents: readonly number[],
  movingSegStartIdx: readonly number[],
  movingSegEndIdx: readonly number[],
): { valid: boolean; reason?: string } {
  const segCount = pathDoc.waypoints.length - 1;
  const totalLenM = movingSamples[movingSamples.length - 1]?.s ?? 0;
  if (movingSamples.length < 2 || totalLenM <= 1e-9) return { valid: true };
  const rev = headingPlan.revRad;

  const segStartS = new Float64Array(segCount + 1);
  for (let s = 0; s < segCount; s += 1) {
    segStartS[s + 1] = segStartS[s] + (movingSegLengthsM[s] ?? 0);
  }

  // Helper: evaluate unwrapped moving heading at exact moving arc length `sQuery` inside segment `seg`
  const headingAtMovingS = (seg: number, sQuery: number): number => {
    const i0 = movingWpIdx[seg] ?? 0;
    const i1 = movingWpIdx[seg + 1] ?? (movingSamples.length - 1);
    const hasBreak = headingPlan.waypoints[seg].hasStationaryHeadingBreak;
    const startH = hasBreak ? (collocSamples[wpDepNode[seg]]?.h ?? movingSamples[i0].headingRad) : movingSamples[i0].headingRad;
    if (sQuery <= movingSamples[i0].s + 1e-9) return startH;
    if (sQuery >= movingSamples[i1].s - 1e-9) return movingSamples[i1].headingRad;
    for (let i = i0; i < i1; i += 1) {
      const a = movingSamples[i];
      const b = movingSamples[i + 1];
      if (sQuery <= b.s + 1e-9) {
        const span = Math.max(1e-12, b.s - a.s);
        const u = Math.max(0, Math.min(1, (sQuery - a.s) / span));
        const aH = i === i0 && hasBreak ? startH : a.headingRad;
        return aH + (b.headingRad - aH) * u;
      }
    }
    return movingSamples[i1].headingRad;
  };

  interface FinalAnchor {
    sM: number;
    seg: number;
    rad: number;
    rotDir?: "shortest" | "cw" | "ccw";
    actualH: number;
    label: string;
  }

  // Build chains between stationary heading breaks
  const chains: Array<{ startWp: number; endWp: number }> = [];
  let cStart = 0;
  for (let w = 1; w <= segCount; w += 1) {
    if (w === segCount || headingPlan.waypoints[w].hasStationaryHeadingBreak) {
      chains.push({ startWp: cStart, endWp: w });
      cStart = w;
    }
  }

  const rawTargets = Array.isArray(pathDoc.targets) ? pathDoc.targets : [];
  const ANGLE_TOL_RAD = 2.0 * DEG;

  for (const chain of chains) {
    const anchors: FinalAnchor[] = [];
    const w0Spec = headingPlan.waypoints[chain.startWp];
    if (chain.startWp === 0 && !w0Spec.hasStationaryHeadingBreak) {
      if (w0Spec.arrFixHeading) {
        anchors.push({
          sM: segStartS[0],
          seg: 0,
          rad: w0Spec.arrHeadingRad,
          actualH: headingAtMovingS(0, segStartS[0]),
          label: "Waypoint 1",
        });
      }
    } else if (w0Spec.hasStationaryHeadingBreak && w0Spec.depFixHeading) {
      anchors.push({
        sM: segStartS[chain.startWp],
        seg: chain.startWp,
        rad: w0Spec.depHeadingRad,
        actualH: headingAtMovingS(chain.startWp, segStartS[chain.startWp]),
        label: `Waypoint ${chain.startWp + 1} departure`,
      });
    }

    for (let w = chain.startWp + 1; w <= chain.endWp; w += 1) {
      const wSpec = headingPlan.waypoints[w];
      if (wSpec.arrFixHeading) {
        anchors.push({
          sM: segStartS[w],
          seg: w - 1,
          rad: wSpec.arrHeadingRad,
          rotDir: wSpec.arrRotDir,
          actualH: headingAtMovingS(w - 1, segStartS[w]),
          label: `Waypoint ${w + 1}`,
        });
      }
    }

    for (let ti = 0; ti < rawTargets.length; ti += 1) {
      const tgt = rawTargets[ti];
      if (!tgt || !Number.isFinite(tgt.deg)) continue;
      let sReq: number;
      let seg = 0;
      if (tgt.anchor === "wp") {
        const wIdx = Math.max(0, Math.min(segCount, Math.round(tgt.w ?? 0)));
        if (tgt.t === undefined || tgt.t === null) {
          seg = wIdx >= segCount ? segCount - 1 : wIdx;
          sReq = segStartS[wIdx];
        } else {
          seg = Math.max(0, Math.min(segCount - 1, wIdx));
          sReq = segStartS[seg] + movingSegLengthsM[seg] * Math.max(0, Math.min(1, tgt.t));
        }
      } else {
        sReq = tgt.anchor === "dist"
          ? Math.max(0, Math.min(totalLenM, tgt.d ?? tgt.f * totalLenM))
          : Math.max(0, Math.min(1, tgt.f)) * totalLenM;
        seg = segCount - 1;
        for (let s = 0; s < segCount; s += 1) {
          if (sReq <= segStartS[s + 1] + 1e-9 || s === segCount - 1) {
            seg = s;
            break;
          }
        }
      }
      // Match target activation rules on final moving arc length
      const atSegStart = Math.abs(sReq - segStartS[seg]) <= 1e-4 * Math.max(1, movingSegLengthsM[seg]);
      const atSegEnd = Math.abs(sReq - segStartS[seg + 1]) <= 1e-4 * Math.max(1, movingSegLengthsM[seg]);
      let ownerSeg = -1;
      if (atSegStart && seg > 0 && headingPlan.segTargetsActive[seg - 1]) ownerSeg = seg - 1;
      else if (atSegEnd && headingPlan.segTargetsActive[seg]) ownerSeg = seg;
      else if (atSegEnd && seg + 1 < segCount && headingPlan.segTargetsActive[seg + 1]) ownerSeg = seg + 1;
      else if (headingPlan.segTargetsActive[seg]) ownerSeg = seg;
      if (ownerSeg < 0) continue;
      if (ownerSeg < chain.startWp || ownerSeg >= chain.endWp) continue;

      const rad = tgt.deg * DEG + rev;
      const actualH = headingAtMovingS(ownerSeg, sReq);
      const err = Math.abs(wrapRadians(actualH - rad));
      if (err > ANGLE_TOL_RAD) {
        return {
          valid: false,
          reason: `Rotation target #${ti + 1} (${tgt.deg.toFixed(1)} deg at s=${sReq.toFixed(3)} m) missed by ${(err * RAD_TO_DEG).toFixed(2)} deg on final trajectory.`,
        };
      }
      anchors.push({
        sM: sReq,
        seg: ownerSeg,
        rad,
        rotDir: tgt.rotationDirection,
        actualH,
        label: `Rotation target #${ti + 1}`,
      });
    }

    anchors.sort((a, b) => a.sM - b.sM);
    // Deduplicate coincident anchors at identical sM before checking directed branches
    const dedupAnchors: FinalAnchor[] = [];
    for (const a of anchors) {
      if (dedupAnchors.length > 0 && Math.abs(a.sM - dedupAnchors[dedupAnchors.length - 1].sM) <= 1e-5) {
        if (!dedupAnchors[dedupAnchors.length - 1].rotDir && a.rotDir) {
          dedupAnchors[dedupAnchors.length - 1].rotDir = a.rotDir;
        }
        continue;
      }
      dedupAnchors.push(a);
    }

    if (dedupAnchors.length >= 2) {
      let expectedH = dedupAnchors[0].actualH;
      const chainStartIdx = movingWpIdx[chain.startWp] ?? 0;
      const chainEndIdx = movingWpIdx[chain.endWp] ?? (movingSamples.length - 1);
      for (let i = 1; i < dedupAnchors.length; i += 1) {
        const prevA = dedupAnchors[i - 1];
        const a = dedupAnchors[i];
        const expectedDelta = movingTurnDelta(expectedH, a.rad, a.rotDir);
        const actualDelta = a.actualH - prevA.actualH;
        expectedH += expectedDelta;
        if (a.rotDir === "cw" || a.rotDir === "ccw") {
          if (Math.abs(actualDelta - expectedDelta) > 3.0 * DEG) {
            return {
              valid: false,
              reason: `Directed rotation (${a.rotDir}) to ${a.label} took wrong branch (delta ${(actualDelta * RAD_TO_DEG).toFixed(1)} deg vs expected ${(expectedDelta * RAD_TO_DEG).toFixed(1)} deg).`,
            };
          }
          if ((a.rotDir === "cw" && actualDelta >= -1e-4) || (a.rotDir === "ccw" && actualDelta <= 1e-4)) {
            return {
              valid: false,
              reason: `Directed rotation (${a.rotDir}) to ${a.label} reversed direction (delta ${(actualDelta * RAD_TO_DEG).toFixed(1)} deg).`,
            };
          }
          const sign = a.rotDir === "ccw" ? 1 : -1;
          let extremeSignedH = Number.NEGATIVE_INFINITY;
          for (let idx = chainStartIdx; idx <= chainEndIdx; idx += 1) {
            const smp = movingSamples[idx];
            if (smp.s < prevA.sM - 1e-5 || smp.s > a.sM + 1e-5) continue;
            if (sign * smp.angularVelocityRadps < -0.025) {
              return {
                valid: false,
                reason: `Directed rotation (${a.rotDir}) to ${a.label} reversed angular velocity (${(smp.angularVelocityRadps * RAD_TO_DEG).toFixed(1)} deg/s at s=${smp.s.toFixed(3)} m).`,
              };
            }
            const signedH = sign * smp.headingRad;
            if (extremeSignedH === Number.NEGATIVE_INFINITY) {
              extremeSignedH = signedH;
            } else if (signedH < extremeSignedH - 0.35 * DEG) {
              return {
                valid: false,
                reason: `Directed rotation (${a.rotDir}) to ${a.label} rotated backwards by ${((extremeSignedH - signedH) * RAD_TO_DEG).toFixed(2)} deg at s=${smp.s.toFixed(3)} m.`,
              };
            } else if (signedH > extremeSignedH) {
              extremeSignedH = signedH;
            }
          }
        }
      }
    }
  }

  // Independently certify outgoing/interior tangent alignment on every moving tangent segment
  for (let s = 0; s < segCount; s += 1) {
    if (!headingPlan.segTangent[s]) continue;
    const i0 = movingSegStartIdx[s];
    const i1 = movingSegEndIdx[s];
    if (i0 === undefined || i1 === undefined || i0 < 0 || i1 < i0 || i1 >= exportedSamples.length) continue;
    for (let i = i0; i <= i1; i += 1) {
      const smp = exportedSamples[i];
      if (smp.velocityMps > 0.05 && Number.isFinite(exportedTangents[i])) {
        const err = Math.abs(wrapRadians(smp.headingRad - (exportedTangents[i] + rev)));
        if (err > 3.0 * DEG) {
          return {
            valid: false,
            reason: `Tangent heading on segment ${s + 1} drifted ${(err * RAD_TO_DEG).toFixed(2)} deg from travel direction at sample ${i}.`,
          };
        }
      }
      if (i < i1) {
        const nxt = exportedSamples[i + 1];
        const dx = nxt.x - smp.x;
        const dy = nxt.y - smp.y;
        const stepDist = Math.hypot(dx, dy);
        if (stepDist > 1e-3 && Math.max(smp.velocityMps, nxt.velocityMps) > 0.08) {
          const chordAng = Math.atan2(dy, dx);
          const hMid = smp.headingRad + 0.5 * wrapRadians(nxt.headingRad - smp.headingRad);
          const err = Math.abs(wrapRadians(hMid - (chordAng + rev)));
          if (err > 3.5 * DEG) {
            return {
              valid: false,
              reason: `Tangent heading on segment ${s + 1} differed ${(err * RAD_TO_DEG).toFixed(2)} deg from chord motion between samples ${i} and ${i + 1}.`,
            };
          }
        }
      }
    }
  }
  return { valid: true };
}

/** Explicit shared-bus electrical qualification using Bordeaux's exact `predictBus` contract. */
export function checkElectricalBus(
  plannedRobot: RobotConfig,
  samples: readonly GenerateSample[],
  forcesBdxOrder: readonly ModuleForcesN[],
  modRobot: readonly [number, number][],
): { evaluated: boolean; valid: boolean } {
  const minV = minimumBusVoltage(plannedRobot);
  const otherA = plannedRobot.driveModel?.otherLoadA ?? 0;
  const labels = [
    "swerve-front-left-module",
    "swerve-rear-left-module",
    "swerve-front-right-module",
    "swerve-rear-right-module",
  ];
  const modIdx = [0, 2, 1, 3];
  let evaluated = false;

  const count = Math.min(samples.length, forcesBdxOrder.length);
  for (let i = 0; i < count; i += 1) {
    const s = samples[i];
    const co = Math.cos(s.h);
    const sn = Math.sin(s.h);
    const vxR = co * s.vx + sn * s.vy;
    const vyR = -sn * s.vx + co * s.vy;
    const fRow = forcesBdxOrder[i];
    const demands = [0, 1, 2, 3].map((j) => {
      const m = modRobot[modIdx[j]];
      const mvx = vxR - s.omega * m[1];
      const mvy = vyR + s.omega * m[0];
      return { label: labels[j], speedMps: Math.hypot(mvx, mvy), forceN: fRow[j] };
    });
    const bus = predictBus(plannedRobot, demands, otherA);
    if (!bus) return { evaluated: false, valid: true };
    evaluated = true;
    if (bus.collapsed || bus.busVoltageV < minV - 1e-6 || bus.voltageUtilization > 1.01 || bus.currentUtilization > 1.01) {
      return { evaluated: true, valid: false };
    }
  }
  return { evaluated, valid: true };
}

/**
 * Certify the solved collocation trajectory after applying Bordeaux's canonical stationary actions
 * (`turnInPlace`, implicit stationary heading transitions, swerve-only `jiggle`, `wait`):
 * 1) `validateOptimizedTrajectory` (`angularKinematics: "sample", exportedTurns: true`)
 * 2) Exact `addJerkDiagnostics` contract on final post-action samples
 * 3) Actual BDX export subdivision (`densifyRobotSamples` + `assertSubdivisionKeepsMotion`)
 * 4) Actual BDX exported `buildModuleForces` + `predictBus` electrical qualification + continuous wheel loads
 * 5) Bordeaux `routeSafetyIssue` + 1-Lipschitz Euclidean clearance on BOTH collocation quadratics & final chords
 * 6) Continuous `StayInLane` (`drawn` Fréchet + `chord`), `KeepInRegion`, `KeepPartNearPoint`, `AimPartAtPoint`
 */
export function certifyGeneratedTrajectory(
  X: Float64Array,
  T: Float64Array,
  Z: Float64Array,
  mesh: CollocationMesh,
  headingPlan: CompiledHeadingPlan,
  pathDoc: PathDoc,
  robot: RobotConfig,
  field: FieldReference,
  phys: ResolvedPhysics,
  polylines: readonly DrawnSegmentPolyline[],
  segDrawnLaneLimit: readonly (number | null)[],
  stayInLaneRules: readonly StayInLaneRule[],
  regionRules: readonly KeepInRegionRule[],
  pointRules: readonly KeepPartNearPointRule[],
  aimRules: readonly AimPartAtPointRule[],
  checkRouteSafety: boolean,
  obstacleModel: ObstacleModel | null,
  clearanceMarginM: number,
): CertifiedTrajectoryOutput {
  const plannedRobot = planningRobotForPath(robot, pathDoc);
  const hardLimits = robotHardLimits(plannedRobot);
  const wpDepartureHeadings = mesh.wpDepNode.map((kDep) => X[6 * kDep + 2]);

  const evaluateExported = (
    postSamples: readonly TrajectorySample[],
    fallbackSamples: GenerateSample[],
  ) => {
    let subdivisionValid = postSamples.length <= MAX_BDX_SAMPLES;
    let subdivisionError: string | undefined = subdivisionValid
      ? undefined
      : `Sample count ${postSamples.length} exceeds BDX limit ${MAX_BDX_SAMPLES}.`;
    let exportedModuleForces: ModuleForcesN[] = [];
    let exportedForcesValid = false;
    let finalSamples: GenerateSample[] = fallbackSamples;
    let exportedTangents: number[] = [];

    try {
      const canonical = buildCanonicalPathState(phys.physInput.path, postSamples);
      exportedTangents = canonical.points.map((p) => p.tangentRad);
      finalSamples = postSamples.map((s, idx) => {
        const tan = canonical.points[idx]?.tangentRad ?? s.headingRad;
        return {
          t: s.t,
          x: s.x,
          y: s.y,
          h: s.headingRad,
          vx: s.velocityMps * Math.cos(tan),
          vy: s.velocityMps * Math.sin(tan),
          omega: s.angularVelocityRadps,
        };
      });
      const dense = densifyRobotSamples(
        postSamples,
        exportedTangents,
        canonical.points.map((p) => p.curvatureInvM),
      );
      assertSubdivisionKeepsMotion(postSamples, dense.samples, dense.sourceIndices);
      if (dense.samples.length > MAX_BDX_SAMPLES) {
        subdivisionValid = false;
        subdivisionError = `Densified sample count ${dense.samples.length} exceeds BDX limit ${MAX_BDX_SAMPLES}.`;
      }
      exportedModuleForces = buildModuleForces(plannedRobot, dense.samples, dense.travelHeadings, dense.curvatures);
      const allFinite = exportedModuleForces.length === dense.samples.length
        && exportedModuleForces.every((row) => row.every(Number.isFinite));
      if (allFinite) {
        if (phys.physicsMode === "bordeaux") {
          const denseGenSamples: GenerateSample[] = dense.samples.map((s, idx) => ({
            t: s.t,
            x: s.x,
            y: s.y,
            h: s.headingRad,
            vx: s.velocityMps * Math.cos(dense.travelHeadings[idx]),
            vy: s.velocityMps * Math.sin(dense.travelHeadings[idx]),
            omega: s.angularVelocityRadps,
          }));
          let denseForcesOk = checkElectricalBus(plannedRobot, denseGenSamples, exportedModuleForces, phys.modRobot).valid;
          if (denseForcesOk && hardLimits) {
            const nextDistinct = new Array<number>(dense.samples.length);
            for (let idx = dense.samples.length - 1; idx >= 0; idx -= 1) {
              nextDistinct[idx] = idx + 1 < dense.samples.length && dense.samples[idx + 1].t === dense.samples[idx].t
                ? nextDistinct[idx + 1]
                : idx + 1;
            }
            const speedLimitTol = plannedRobot.maxSpeed + Math.max(1e-3, Math.abs(plannedRobot.maxSpeed) * 0.005);
            for (let idx = 0; idx < dense.samples.length && denseForcesOk; idx += 1) {
              const nxt = dense.samples[nextDistinct[idx]];
              if (!nxt) continue;
              const smp = dense.samples[idx];
              const dt = nxt.t - smp.t;
              if (!(dt > 0 && Number.isFinite(dt))) {
                denseForcesOk = false;
                break;
              }
              const tan = dense.travelHeadings[idx];
              const tx = Math.cos(tan);
              const ty = Math.sin(tan);
              const aLin = (nxt.velocityMps - smp.velocityMps) / dt;
              const alpha = (nxt.angularVelocityRadps - smp.angularVelocityRadps) / dt;
              const pt = {
                tangentX: tx,
                tangentY: ty,
                normalX: -ty,
                normalY: tx,
                curvatureInvM: dense.curvatures[idx],
                headingRad: smp.headingRad,
              };
              const modsKin = evaluateDrivetrainKinematics(
                pt,
                plannedRobot,
                smp.velocityMps,
                aLin,
                smp.angularVelocityRadps,
                alpha,
                hardLimits,
              );
              for (const mk of modsKin) {
                if (mk.speedMps > speedLimitTol) {
                  denseForcesOk = false;
                  break;
                }
              }
              if (!denseForcesOk) break;
              const modsF = evaluateDrivetrainForces(
                pt,
                plannedRobot,
                smp.velocityMps,
                aLin,
                smp.angularVelocityRadps,
                alpha,
                hardLimits,
              );
              for (const mf of modsF) {
                const tracTol = Math.max(0.05, Math.abs(mf.tractionForceLimitN) * 0.06);
                const motorTol = Math.max(0.05, Math.abs(mf.motorForceScaleN) * 0.06);
                if (mf.requiredForceN > mf.tractionForceLimitN + tracTol
                  || mf.requiredMotorForceN > mf.motorForceLimitN + motorTol) {
                  denseForcesOk = false;
                  break;
                }
              }
            }
          }
          exportedForcesValid = denseForcesOk;
        } else {
          exportedForcesValid = true;
        }
      }
    } catch (err) {
      subdivisionValid = false;
      subdivisionError = err instanceof Error ? err.message : String(err);
      exportedForcesValid = false;
    }

    return { finalSamples, exportedTangents, exportedModuleForces, subdivisionValid, subdivisionError, exportedForcesValid };
  };

  const runCert = (scale: number) => {
    const built = buildPreActionDenseTrajectory(X, T, Z, mesh, headingPlan, phys, pathDoc, scale);
    const stat = applyGenerateStationaryActions(
      pathDoc,
      built.bordeauxSamples,
      built.waypointSampleIndices,
      plannedRobot,
      phys,
      wpDepartureHeadings,
    );
    const minWheelLoadFrac = Math.min(built.minWheelLoadFrac, stat.minJiggleWheelLoadFrac);
    // Validate the exact returned post-action samples unconditionally (covers moving legs, turns, jiggles, waits, and seams)
    const val: TrajectoryValidationResult = phys.physicsMode !== "bordeaux"
      ? { violations: [], refinableIntervals: [], activeConstraints: [], checkedPoints: 0, angularValidationSkipped: false }
      : validateOptimizedTrajectory(phys.physInput, stat.plannerResult.samples, {
          angularKinematics: "sample",
          exportedTurns: true,
        });
    const jerk = phys.physicsMode === "bordeaux"
      ? evaluateJerkDiagnostics(pathDoc, stat.plannerResult)
      : { valid: true, maxLinearJerkMps3: 0, maxAngularJerkDegps3: 0, messages: [] };
    const exp = evaluateExported(stat.plannerResult.samples, built.samples);
    return { built, stat, val, jerk, minWheelLoadFrac, exp };
  };

  let { built, stat, val, jerk, minWheelLoadFrac, exp } = runCert(1.0);
  const needsBoundaryPolish = (r: ReturnType<typeof runCert>) =>
    phys.physicsMode === "bordeaux"
    && !r.stat.errorMessage
    && (
      r.val.violations.length > 0
      || !r.exp.exportedForcesValid
      || (phys.hasLoadTransfer && r.minWheelLoadFrac < 0.03)
      || !r.jerk.valid
    );

  if (needsBoundaryPolish({ built, stat, val, jerk, minWheelLoadFrac, exp })) {
    const canExtendScale = val.violations.every((v) => v.refinable);
    const gammas = canExtendScale
      ? [1.005, 1.012, 1.02, 1.03, 1.045, 1.06, 1.08]
      : [1.005, 1.012, 1.02, 1.03];
    for (const gamma of gammas) {
      const retry = runCert(gamma);
      if (!needsBoundaryPolish(retry)) {
        built = retry.built;
        stat = retry.stat;
        val = retry.val;
        jerk = retry.jerk;
        minWheelLoadFrac = retry.minWheelLoadFrac;
        exp = retry.exp;
        break;
      }
      const curErr = val.violations.length + (jerk.valid ? 0 : 1) + (exp.exportedForcesValid ? 0 : 1);
      const retryErr = retry.val.violations.length + (retry.jerk.valid ? 0 : 1) + (retry.exp.exportedForcesValid ? 0 : 1);
      if (
        retryErr < curErr
        || (retryErr === curErr && retry.minWheelLoadFrac > minWheelLoadFrac)
      ) {
        built = retry.built;
        stat = retry.stat;
        val = retry.val;
        jerk = retry.jerk;
        minWheelLoadFrac = retry.minWheelLoadFrac;
        exp = retry.exp;
      }
    }
  }

  const finalBordeauxSamples = stat.plannerResult.samples;
  const segCount = mesh.segCount;
  const {
    finalSamples,
    exportedTangents,
    exportedModuleForces,
    subdivisionValid,
    subdivisionError,
    exportedForcesValid,
  } = exp;

  const elecRes = phys.physicsMode === "bordeaux"
    ? checkElectricalBus(plannedRobot, built.samples, built.solvedRollingForces, phys.modRobot)
    : { evaluated: false, valid: true };

  // Swept 1-Lipschitz route safety check on BOTH collocation quadratic intervals AND final post-action chords
  let routeSafetyValid = true;
  let routeSafetyInconclusive = false;
  let routeSafetyMessage: string | undefined;
  let obstacleWitness: ObstacleCollisionWitness | undefined;

  if (checkRouteSafety) {
    const safety = routeSafetyIssue(robot, stat.plannerResult, field ?? ACTIVE_FIELD_REFERENCE);
    if (safety) {
      routeSafetyValid = false;
      routeSafetyInconclusive = !safety.concrete;
      routeSafetyMessage = safety.message;
    }

    if (obstacleModel) {
      const reqClr = Math.max(0, clearanceMarginM);
      const quadBudget = { remaining: 65_536 };
      for (let e = 0; e < mesh.nIntervals; e += 1) {
        const st = certifyEuclideanClearanceSweepQuad(
          built.collocSamples[mesh.intNode0[e]],
          built.collocSamples[mesh.intNode1[e]],
          obstacleModel,
          reqClr,
          quadBudget,
        );
        if (st.status === "collision") {
          routeSafetyValid = false;
          routeSafetyInconclusive = false;
          if (!routeSafetyMessage) routeSafetyMessage = "Continuous quadratic swept obstacle clearance failed.";
          if (!obstacleWitness || st.minClearanceM < obstacleWitness.minClearanceM) {
            obstacleWitness = {
              e,
              u: st.worstU ?? 0.5,
              obsIdx: st.worstObsIdx ?? -1,
              isWall: Boolean(st.worstIsWall),
              minClearanceM: st.minClearanceM,
            };
          }
        } else if (st.status === "inconclusive") {
          if (routeSafetyValid) {
            routeSafetyValid = false;
            routeSafetyInconclusive = true;
            routeSafetyMessage = "Continuous quadratic swept obstacle clearance was inconclusive.";
          }
        }
      }

      if (routeSafetyValid || !obstacleWitness) {
        const linBudget = { remaining: 65_536 };
        for (let i = 1; i < finalBordeauxSamples.length; i += 1) {
          const st = certifyEuclideanClearanceSweepLinear(
            finalBordeauxSamples[i - 1],
            finalBordeauxSamples[i],
            obstacleModel,
            reqClr,
            linBudget,
          );
          if (st.status === "collision") {
            routeSafetyValid = false;
            routeSafetyInconclusive = false;
            if (!routeSafetyMessage) {
              routeSafetyMessage = "Continuous exported-pose obstacle clearance failed.";
            }
            // Map linear sample collision back to nearest collocation interval if quad did not catch it
            if (!obstacleWitness) {
              const tHit = finalBordeauxSamples[i - 1].t + (finalBordeauxSamples[i].t - finalBordeauxSamples[i - 1].t) * (st.worstU ?? 0.5);
              let bestE = 0;
              let bestU = 0.5;
              for (let e = 0; e < mesh.nIntervals; e += 1) {
                const ta = built.collocSamples[mesh.intNode0[e]].t;
                const tb = built.collocSamples[mesh.intNode1[e]].t;
                if (tHit >= ta - 1e-6 && tHit <= tb + 1e-6) {
                  bestE = e;
                  bestU = tb > ta + 1e-9 ? Math.max(0.05, Math.min(0.95, (tHit - ta) / (tb - ta))) : 0.5;
                  break;
                }
              }
              obstacleWitness = {
                e: bestE,
                u: bestU,
                obsIdx: st.worstObsIdx ?? -1,
                isWall: Boolean(st.worstIsWall),
                minClearanceM: st.minClearanceM,
              };
            }
            break;
          }
          if (st.status === "inconclusive") {
            if (routeSafetyValid) {
              routeSafetyValid = false;
              routeSafetyInconclusive = true;
              routeSafetyMessage = "Continuous exported-pose obstacle clearance was inconclusive.";
            }
            break;
          }
        }
      }
    }
  }

  const wpArrivalIndices = stat.wpArrivalIndices;
  const wpActionEndIndices = stat.wpActionEndIndices;
  const wpArrivalOrWaitEndIndices = stat.wpArrivalOrWaitEndIndices;

  // Segment slices in final post-action samples (using explicit arrival vs action-end indices)
  const exportedSegStartIdx: number[] = new Array(segCount);
  const exportedSegEndIdx: number[] = new Array(segCount);
  const movingSegStartIdx: number[] = new Array(segCount);
  const movingSegEndIdx: number[] = new Array(segCount);
  for (let s = 0; s < segCount; s += 1) {
    exportedSegStartIdx[s] = wpArrivalIndices[s] ?? 0;
    exportedSegEndIdx[s] = s === segCount - 1
      ? (wpActionEndIndices[segCount] ?? (finalBordeauxSamples.length - 1))
      : (wpArrivalIndices[s + 1] ?? (finalBordeauxSamples.length - 1));
    // Moving segment starts right after waypoint s's stationary actions and ends at arrival of waypoint s + 1
    movingSegStartIdx[s] = wpActionEndIndices[s] ?? exportedSegStartIdx[s];
    movingSegEndIdx[s] = wpArrivalIndices[s + 1] ?? exportedSegEndIdx[s];
  }

  const curveDeviation = evaluateContinuousCurveDeviation(
    built.collocSamples,
    mesh.segStartNode,
    mesh.segEndNode,
    polylines,
    segDrawnLaneLimit,
    finalBordeauxSamples,
    exportedSegStartIdx,
    exportedSegEndIdx,
  );

  const laneRuleMaxDistM = stayInLaneRules.map((rule) => {
    if (rule.reference === "chord") {
      return certifyChordLaneContinuous(
        built.collocSamples,
        mesh.segStartNode,
        mesh.segEndNode,
        finalBordeauxSamples,
        wpArrivalIndices,
        wpActionEndIndices,
        pathDoc.waypoints,
        rule,
      );
    }
    let worst = 0;
    for (let s = rule.startWaypoint; s < rule.endWaypoint; s += 1) {
      worst = Math.max(worst, curveDeviation.perSegmentFwdM[s] ?? 0, curveDeviation.perSegmentFrechetM[s] ?? 0);
    }
    // Include stationary actions at all span waypoints (start, interior, end — e.g., interior waypoint jiggle)
    // consistently with chord StayInLane
    const distToRuleDrawn = (px: number, py: number) => {
      let best = Number.POSITIVE_INFINITY;
      for (let s = rule.startWaypoint; s < rule.endWaypoint; s += 1) {
        const poly = polylines[s];
        if (!poly || poly.points.length === 0) continue;
        const d = Math.sqrt(closestOnPolyline(poly.points, px, py, 0, poly.points.length - 1).d2) + poly.epsCurveM;
        if (d < best) best = d;
      }
      return best;
    };
    for (let w = rule.startWaypoint; w <= rule.endWaypoint; w += 1) {
      const wArr = wpArrivalIndices[w];
      const wAct = wpActionEndIndices[w];
      if (
        wArr === undefined || wAct === undefined
        || wArr < 0 || wAct < wArr || wAct >= finalBordeauxSamples.length
      ) {
        return Number.POSITIVE_INFINITY;
      }
      if (wAct > wArr) {
        for (let i = wArr; i <= wAct; i += 1) {
          const smp = finalBordeauxSamples[i];
          const d = distToRuleDrawn(smp.x, smp.y);
          if (d > worst) worst = d;
          if (i < wAct) {
            const nxt = finalBordeauxSamples[i + 1];
            const dm = distToRuleDrawn(0.5 * (smp.x + nxt.x), 0.5 * (smp.y + nxt.y));
            if (dm > worst) worst = dm;
          }
        }
      }
    }
    return worst;
  });

  let regionRuleInconclusive = false;
  const footprintVerts = obstacleModel?.vertices ?? robotFootprintVertices(robot);
  const regionRuleMaxViolationM = regionRules.map((rule) => {
    if (footprintVerts.length === 0) return Number.POSITIVE_INFINITY;
    const res = certifyKeepInRegionContinuous(
      built.collocSamples,
      mesh.wpArrNode,
      mesh.segStartNode,
      mesh.segEndNode,
      finalBordeauxSamples,
      wpArrivalIndices,
      wpActionEndIndices,
      footprintVerts,
      rule,
    );
    if (res.inconclusive) regionRuleInconclusive = true;
    return res.maxViolationM;
  });

  const partRuleMaxDistM = certifyPartRulesContinuous(
    built.collocSamples,
    mesh.wpArrNode,
    mesh.segStartNode,
    mesh.segEndNode,
    finalBordeauxSamples,
    wpArrivalIndices,
    wpArrivalOrWaitEndIndices,
    pointRules,
  );

  const aimRuleMaxErrDeg = certifyAimRulesContinuous(
    built.collocSamples,
    mesh.wpArrNode,
    mesh.segStartNode,
    mesh.segEndNode,
    finalBordeauxSamples,
    wpArrivalIndices,
    wpArrivalOrWaitEndIndices,
    movingSegStartIdx,
    movingSegEndIdx,
    aimRules,
  );

  const headingTargetCheck = certifyHeadingTargetsAndBranches(
    pathDoc,
    headingPlan,
    built.collocSamples,
    mesh.wpDepNode,
    built.bordeauxSamples,
    built.waypointSampleIndices,
    built.movingSegLengthsM,
    finalBordeauxSamples,
    exportedTangents,
    movingSegStartIdx,
    movingSegEndIdx,
  );

  const trackingRisk = computeTrackingRisk(finalSamples, phys.latEdgeARef, phys.latEdgeThresh);
  const routeSignature = computeRouteSignature(finalBordeauxSamples, obstacleModel);
  const kinds = [...new Set(val.violations.map((v) => v.kind))];
  const finalResultWithJerk = addJerkDiagnostics(pathDoc, stat.plannerResult);

  return {
    collocSamples: built.collocSamples,
    samples: finalSamples,
    bordeauxSamples: finalBordeauxSamples,
    waypointSampleIndices: wpArrivalIndices,
    stationaryActions: stat.stationaryActions,
    markers: stat.markers,
    diagnostics: finalResultWithJerk.diagnostics,
    stationaryError: stat.errorMessage,
    solvedRollingForces: built.solvedRollingForces,
    exportedModuleForces,
    totalTimeS: stat.plannerResult.totalTimeS,
    movingDistanceM: stat.movingDistanceM,
    executedDistanceM: stat.executedDistanceM,
    movingSegLengthsM: built.movingSegLengthsM,
    movingSegArcProfiles: built.movingSegArcProfiles,
    routeSignature,
    curveDeviation,
    laneRuleMaxDistM,
    regionRuleMaxViolationM,
    regionRuleInconclusive,
    partRuleMaxDistM,
    aimRuleMaxErrDeg,
    bordeauxValidation: {
      valid: val.violations.length === 0,
      violationCount: val.violations.length,
      kinds,
    },
    jerkDiagnostics: jerk,
    minWheelLoadFrac,
    electricalValid: elecRes.valid,
    electricalEvaluated: elecRes.evaluated,
    exportedForcesValid,
    routeSafetyValid,
    routeSafetyInconclusive,
    routeSafetyMessage,
    obstacleWitness,
    headingTargetsValid: headingTargetCheck.valid,
    headingTargetsReason: headingTargetCheck.reason,
    subdivisionValid,
    subdivisionError,
    trackingRisk,
    plannerResult: finalResultWithJerk,
  };
}
