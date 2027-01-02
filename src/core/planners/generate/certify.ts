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
import type { EffectiveRange } from "../rotationPriority";
import { routeSafetyIssue } from "../routeSafety";
import { validateOptimizedTrajectory, type TrajectoryValidationResult } from "../trajectoryValidation";
import {
  bisectPoseIntervalMax,
  makeLinearPoseMotion,
  makeQuadPoseMotion,
  type MaxCertifyState,
  type MinClearanceEval,
  type PoseIntervalMotion,
} from "./bisect";
import {
  certifyChordLaneContinuous,
  certifyKeepInRegionContinuous,
  certifyQuadraticIntervalToPolyline,
  closestOnPolyline,
  closestOnPolylineInto,
  evaluateContinuousCurveDeviation,
  type DrawnSegmentPolyline,
} from "./geometry";
import { buildMovingHeadingChains, type ChainTargetInput, type CompiledHeadingPlan } from "./heading";
import {
  certifyEuclideanClearanceSweepLinear,
  certifyEuclideanClearanceSweepQuad,
  computeRouteSignature,
  type ObstacleModel,
} from "./obstacles";
import type { ResolvedPhysics } from "./physics";
import type { CollocationMesh, SegArcProfile } from "./ranges";
import { applyGenerateStationaryActions, resolveMovingEffectiveRanges } from "./stationary";
import { MIN_SEGMENT_LENGTH_M } from "./validation";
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
const PROJ_SCRATCH = { x: 0, y: 0, tx: 1, ty: 0, nx: 0, ny: 1, d2: 0, idx: 0, segIdx: 0, u: 0, isVertex: false };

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
  curveDeviationExact: boolean;
  laneRuleMaxDistM: number[];
  regionRuleMaxViolationM: number[];
  regionRuleInconclusive: boolean;
  partRuleMaxDistM: number[];
  aimRuleMaxErrDeg: number[];
  bordeauxValidation: { valid: boolean; violationCount: number; kinds: string[] };
  jerkDiagnostics: GenerateJerkDiagnostics;
  minWheelLoadFrac: number;
  electricalValid: boolean;
  electricalEvaluated: boolean;
  exportedForcesValid: boolean;
  routeSafetyValid: boolean;
  routeSafetyInconclusive: boolean;
  routeSafetyCheckedFull: boolean;
  routeSafetyMessage?: string;
  obstacleWitness?: ObstacleCollisionWitness;
  headingTargetsValid: boolean;
  headingTargetsReason?: string;
  kinematicValid: boolean;
  kinematicReason?: string;
  subdivisionValid: boolean;
  subdivisionError?: string;
  trackingRisk: GenerateTrackingRisk;
  plannerResult: PlannerResult;
  exportedSegStartIdx: number[];
  exportedSegEndIdx: number[];
}

/** Convert Bordeaux `TrajectorySample`s + travel tangents into `GenerateSample`s. */
export function toGenerateSamples(samples: readonly TrajectorySample[], tangents: readonly number[]): GenerateSample[] {
  return samples.map((s, i) => {
    const tan = tangents[i] ?? s.headingRad;
    return { t: s.t, x: s.x, y: s.y, h: s.headingRad, vx: s.velocityMps * Math.cos(tan), vy: s.velocityMps * Math.sin(tan), omega: s.angularVelocityRadps };
  });
}

const makeBdxSample = (
  i: number, f: number, s: number, t: number, x: number, y: number,
  headingRad: number, curvatureInvM: number, velocityMps: number, accelerationMps2: number, angularVelocityRadps: number,
): TrajectorySample => ({ i, f, s, t, x, y, headingRad, curvatureInvM, velocityMps, accelerationMps2, angularVelocityRadps });

/** Upsample solved collocation mesh into pre-action dense C1 piecewise-quadratic samples (`<= 19.5 ms`). */
function buildPreActionDenseTrajectory(
  X: Float64Array, T: Float64Array, Z: Float64Array, mesh: CollocationMesh,
  headingPlan: CompiledHeadingPlan, phys: ResolvedPhysics, pathDoc: PathDoc, timeScale = 1.0,
) {
  const { segCount, nNodes, nIntervals: N, segStartNode, segEndNode, wpArrNode, wpDepNode, intNode0, intNode1, intSeg, intDtFrac } = mesh;
  const invScale = 1 / timeScale, invScale2 = invScale * invScale;
  const { mass, moi, modRobot, basis: { bpFlat }, nFlat, hasLoadTransfer, cxM, cyM } = phys;
  const hardJerkActive = phys.hardMaxJerkMps3 > 0 || phys.hardMaxAngJerkRadps3 > 0;

  const collocSamples: GenerateSample[] = new Array(nNodes);
  const setColloc = (k: number, t: number) => {
    const b = 6 * k;
    collocSamples[k] = { t, x: X[b], y: X[b + 1], h: X[b + 2], vx: X[b + 3] * invScale, vy: X[b + 4] * invScale, omega: X[b + 5] * invScale };
  };
  let tCol = 0;
  setColloc(wpArrNode[0], 0);
  const segFirstInt = new Int32Array(segCount).fill(-1), segLastInt = new Int32Array(segCount).fill(-1);
  for (let e = 0; e < N; e += 1) { const s = intSeg[e]; if (segFirstInt[s] < 0) segFirstInt[s] = e; segLastInt[s] = e; }
  for (let s = 0; s < segCount; s += 1) {
    if (segStartNode[s] !== wpArrNode[s]) setColloc(segStartNode[s], tCol);
    for (let e = segFirstInt[s]; e >= 0 && e <= segLastInt[s]; e += 1) { tCol += T[s] * intDtFrac[e] * timeScale; setColloc(intNode1[e], tCol); }
    if (!collocSamples[segEndNode[s]]) setColloc(segEndNode[s], tCol);
  }

  const subs = new Int32Array(N);
  for (let e = 0; e < N; e += 1) {
    const s = intSeg[e], dt = T[s] * intDtFrac[e] * timeScale;
    const k0 = intNode0[e], k1 = intNode1[e], b0 = 6 * k0, b1 = 6 * k1;
    const vx0 = X[b0 + 3] * invScale, vy0 = X[b0 + 4] * invScale;
    const vx1 = X[b1 + 3] * invScale, vy1 = X[b1 + 4] * invScale;
    const v0 = Math.hypot(vx0, vy0), v1 = Math.hypot(vx1, vy1);
    const alpha = Math.abs((X[b1 + 5] - X[b0 + 5]) * invScale) / Math.max(1e-9, dt);
    const vMin = Math.min(v0, v1), vMax = Math.max(v0, v1);
    let sub = Math.max(1, Math.ceil(dt / 0.0195));
    if (!hardJerkActive && vMin > 1e-3 && vMin < 1.2 && vMax / vMin > 1.25) sub = Math.max(sub, Math.min(16, Math.ceil((4 * Math.log(vMax / vMin)) / Math.log(1.15))));
    if (!hardJerkActive && v0 > 1e-3 && v1 > 1e-3 && vx0 * vx1 + vy0 * vy1 < 0.85 * v0 * v1) {
      const dvx = vx1 - vx0, dvy = vy1 - vy0, dv2 = dvx * dvx + dvy * dvy;
      if (dv2 > 1e-8) {
        const uMin = Math.max(0, Math.min(1, -(vx0 * dvx + vy0 * dvy) / dv2));
        const vApex = Math.max(0.015, Math.hypot(vx0 + uMin * dvx, vy0 + uMin * dvy));
        sub = Math.max(sub, Math.min(48, Math.ceil((Math.abs(vx0 * dvy - vy0 * dvx) / (vApex * vApex)) / 0.28)));
      }
    }
    if (k0 === wpDepNode[s] && headingPlan.waypoints[s].hasStationaryHeadingBreak && alpha > 1e-4) {
      const maxDt = Math.sqrt((2 * 0.6 * DEG) / alpha);
      if (dt / sub > maxDt) sub = Math.max(sub, Math.min(32, Math.ceil(dt / maxDt)));
    }
    if (k1 === wpArrNode[s + 1] && s + 1 < segCount && headingPlan.waypoints[s + 1].hasStationaryHeadingBreak && alpha > 1e-4) {
      const maxDt = Math.sqrt((2 * 0.25 * DEG) / alpha);
      if (dt / sub > maxDt) sub = Math.max(sub, Math.min(32, Math.ceil(dt / maxDt)));
    }
    if (phys.physicsMode === "bordeaux" && e === segFirstInt[s] && pathDoc.waypoints[s]?.jiggle) sub = Math.max(sub, 3);
    subs[e] = sub;
  }
  for (let pass = 0; pass < 3; pass += 1) {
    const cap = hardJerkActive ? 8 : 16;
    for (let e = 1; e < N; e += 1) {
      if (intNode0[e] !== intNode1[e - 1]) continue;
      const sPrev = intSeg[e - 1], sCur = intSeg[e];
      if (sPrev !== sCur && headingPlan.waypoints[sCur].isStopped) continue;
      const dtP = T[sPrev] * intDtFrac[e - 1] * timeScale, dtC = T[sCur] * intDtFrac[e] * timeScale;
      const subP = dtP / subs[e - 1], subC = dtC / subs[e];
      if (subC > 2.0 * subP) subs[e] = Math.min(cap, Math.ceil(dtC / (2.0 * subP)));
      else if (subP > 2.0 * subC) subs[e - 1] = Math.min(cap, Math.ceil(dtP / (2.0 * subC)));
    }
  }

  const samples: GenerateSample[] = [], denseBdx: TrajectorySample[] = [], solvedRollingForces: [number, number, number, number][] = [];
  const denseWpNode = new Array<number>(segCount + 1).fill(0), movingSegLengthsM = new Array<number>(segCount).fill(0), movingSegArcProfiles: SegArcProfile[] = [];
  let tAcc = 0, sAcc = 0, minWheelLoadFrac = 1.0;

  const appendDistance = (x: number, y: number) => {
    const prev = denseBdx[denseBdx.length - 1];
    if (prev) sAcc += Math.hypot(x - prev.x, y - prev.y);
  };
  const pushStationary = (nodeIdx: number, wpIdx: number, zeroVel: boolean) => {
    const b = 6 * nodeIdx;
    appendDistance(X[b], X[b + 1]);
    const vx = zeroVel ? 0 : X[b + 3] * invScale, vy = zeroVel ? 0 : X[b + 4] * invScale, w = zeroVel ? 0 : X[b + 5] * invScale;
    denseWpNode[wpIdx] = denseBdx.length;
    samples.push({ t: tAcc, x: X[b], y: X[b + 1], h: X[b + 2], vx, vy, omega: w });
    denseBdx.push(makeBdxSample(denseBdx.length, 0, sAcc, tAcc, X[b], X[b + 1], X[b + 2], 0, Math.hypot(vx, vy), 0, w));
    solvedRollingForces.push([0, 0, 0, 0]);
  };
  if (headingPlan.waypoints[0].hasStationaryHeadingBreak) pushStationary(wpArrNode[0], 0, true);

  let segEndS = 0;
  for (let s = 0; s < segCount; s += 1) {
    const segS0 = segEndS, eFirst = segFirstInt[s], eLast = segLastInt[s], depHasBreak = headingPlan.waypoints[s].hasStationaryHeadingBreak;
    const profUT = [0], profSM = [0];
    let segFracAcc = 0;
    for (let e = eFirst; e <= eLast; e += 1) {
      const dt = T[s] * intDtFrac[e] * timeScale, invDt = 1 / dt, b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
      const x0 = X[b0], y0 = X[b0 + 1], h0 = X[b0 + 2];
      const vx0 = X[b0 + 3] * invScale, vy0 = X[b0 + 4] * invScale, w0 = X[b0 + 5] * invScale;
      const vx1 = X[b1 + 3] * invScale, vy1 = X[b1 + 4] * invScale, w1 = X[b1 + 5] * invScale;
      const ax = (vx1 - vx0) * invDt, ay = (vy1 - vy0) * invDt, alpha = (w1 - w0) * invDt, tau = moi * alpha;

      if (hasLoadTransfer) {
        const h1 = h0 + w0 * dt + 0.5 * alpha * dt * dt;
        let hMin = Math.min(h0, h1), hMax = Math.max(h0, h1);
        if (Math.abs(alpha) > 1e-12) {
          const uStar = -w0 / alpha;
          if (uStar > 0 && uStar < dt) { const hs = h0 + w0 * uStar + 0.5 * alpha * uStar * uStar; hMin = Math.min(hMin, hs); hMax = Math.max(hMax, hs); }
        }
        const cMin = Math.cos(hMin), sMin = Math.sin(hMin), cMax = Math.cos(hMax), sMax = Math.sin(hMax);
        for (let m = 0; m < 4; m += 1) {
          const Am = mass * (cxM[m] * ax + cyM[m] * ay), Bm = mass * (cxM[m] * ay - cyM[m] * ax);
          let loadInf = Math.min(1.0 - (Am * cMin + Bm * sMin), 1.0 - (Am * cMax + Bm * sMax));
          const Rm = Math.hypot(Am, Bm);
          if (Rm > 1e-12) {
            const phi = Math.atan2(Bm, Am);
            if (phi + 2 * Math.PI * Math.ceil((hMin - phi) / (2 * Math.PI)) <= hMax) loadInf = Math.min(loadInf, 1.0 - Rm);
          }
          if (loadInf < minWheelLoadFrac) minWheelLoadFrac = loadInf;
        }
      }

      const zOff = 5 * e;
      const z0 = Z[zOff] * invScale2, z1 = Z[zOff + 1] * invScale2, z2 = Z[zOff + 2] * invScale2, z3 = Z[zOff + 3] * invScale2, z4 = Z[zOff + 4] * invScale2;
      const sub = subs[e], dtSub = dt / sub, skipJ0 = e === eFirst && depHasBreak;
      const rx = (X[b1] - x0) - 0.5 * (vx0 + vx1) * dt, ry = (X[b1 + 1] - y0) - 0.5 * (vy0 + vy1) * dt, rh = (X[b1 + 2] - h0) - 0.5 * (w0 + w1) * dt;
      if (e === eFirst && !depHasBreak) denseWpNode[s] = denseBdx.length;

      for (let j = 0; j < sub; j += 1) {
        if (j === 0 && skipJ0) continue;
        const u = j * dtSub, uFrac = j / sub;
        const vxC = vx0 + ax * u, vyC = vy0 + ay * u, vC = Math.hypot(vxC, vyC);
        const tC = tAcc + u, xC = x0 + vx0 * u + 0.5 * ax * u * u + rx * uFrac, yC = y0 + vy0 * u + 0.5 * ay * u * u + ry * uFrac;
        const hC = h0 + w0 * u + 0.5 * alpha * u * u + rh * uFrac, wC = w0 + alpha * u;
        const aTanC = vC > 1e-4 ? (vxC * ax + vyC * ay) / vC : Math.hypot(ax, ay);
        const curvC = vC > 1e-3 ? (vxC * ay - vyC * ax) / (vC * vC * vC) : 0;

        appendDistance(xC, yC);
        samples.push({ t: tC, x: xC, y: yC, h: hC, vx: vxC, vy: vyC, omega: wC });
        denseBdx.push(makeBdxSample(denseBdx.length, 0, sAcc, tC, xC, yC, hC, curvC, vC, aTanC, wC));

        const co = Math.cos(hC), sn = Math.sin(hC);
        const FxR = mass * (co * ax + sn * ay), FyR = mass * (-sn * ax + co * ay);
        const vxR = co * vxC + sn * vyC, vyR = -sn * vxC + co * vyC;
        const rc = [0, 0, 0, 0];
        for (let m = 0; m < 4; m += 1) {
          if (hasLoadTransfer) minWheelLoadFrac = Math.min(minWheelLoadFrac, 1.0 - cxM[m] * FxR - cyM[m] * FyR);
          const r0 = 2 * m, r1 = r0 + 1;
          const fx = bpFlat[r0 * 3] * FxR + bpFlat[r0 * 3 + 1] * FyR + bpFlat[r0 * 3 + 2] * tau + nFlat[r0 * 5] * z0 + nFlat[r0 * 5 + 1] * z1 + nFlat[r0 * 5 + 2] * z2 + nFlat[r0 * 5 + 3] * z3 + nFlat[r0 * 5 + 4] * z4;
          const fy = bpFlat[r1 * 3] * FxR + bpFlat[r1 * 3 + 1] * FyR + bpFlat[r1 * 3 + 2] * tau + nFlat[r1 * 5] * z0 + nFlat[r1 * 5 + 1] * z1 + nFlat[r1 * 5 + 2] * z2 + nFlat[r1 * 5 + 3] * z3 + nFlat[r1 * 5 + 4] * z4;
          const mvx = vxR - wC * modRobot[m][1], mvy = vyR + wC * modRobot[m][0], ms = Math.hypot(mvx, mvy);
          rc[m] = ms > 1e-6 ? (fx * mvx + fy * mvy) / ms : 0;
        }
        solvedRollingForces.push([rc[0], rc[2], rc[1], rc[3]]);
      }
      tAcc += dt; segFracAcc += intDtFrac[e];
      const endPrev = denseBdx[denseBdx.length - 1];
      segEndS = sAcc + (endPrev ? Math.hypot(X[b1] - endPrev.x, X[b1 + 1] - endPrev.y) : 0);
      profUT.push(Math.min(1, segFracAcc)); profSM.push(segEndS - segS0);
    }
    movingSegLengthsM[s] = segEndS - segS0;
    if (profUT.length >= 2) profUT[profUT.length - 1] = 1;
    movingSegArcProfiles.push({ uT: profUT, sM: profSM });
    if (s + 1 < segCount && headingPlan.waypoints[s + 1].hasStationaryHeadingBreak) pushStationary(wpArrNode[s + 1], s + 1, true);
  }
  pushStationary(wpArrNode[segCount], segCount, false);
  const totalS = Math.max(1e-9, sAcc);
  for (let i = 0; i < denseBdx.length; i += 1) denseBdx[i].f = i === denseBdx.length - 1 ? 1 : denseBdx[i].s / totalS;
  return { collocSamples, samples, bordeauxSamples: denseBdx, waypointSampleIndices: denseWpNode, solvedRollingForces, minWheelLoadFrac, movingDistanceM: sAcc, movingSegLengthsM, movingSegArcProfiles };
}

/** Compute trajectory tracking-risk metrics used by the Normal incumbent guard gate. */
export function computeTrackingRisk(samples: readonly GenerateSample[], latEdgeARef: number, latEdgeThresh: number): GenerateTrackingRisk {
  if (samples.length < 2) return { peakLatAccelUtil: 0, rmsJerkMps3: 0, highLatTimeS: 0 };
  let peakLatAccelUtil = 0, highLatTimeS = 0, jerkSqTime = 0, totalTime = 0;
  let prevAx = 0, prevAy = 0, prevDt = 0, hasPrev = false;
  const invRef = 1 / Math.max(1.0, latEdgeARef);
  for (let i = 1; i < samples.length; i += 1) {
    const a = samples[i - 1], b = samples[i], dt = b.t - a.t;
    if (dt <= 1e-6) { hasPrev = false; continue; }
    const ax = (b.vx - a.vx) / dt, ay = (b.vy - a.vy) / dt;
    const vmx = 0.5 * (a.vx + b.vx), vmy = 0.5 * (a.vy + b.vy), vm = Math.hypot(vmx, vmy);
    if (vm > 0.05) {
      const util = (Math.abs(vmx * ay - vmy * ax) / vm) * invRef;
      if (util > peakLatAccelUtil) peakLatAccelUtil = util;
      if (util > latEdgeThresh) highLatTimeS += dt;
    }
    if (hasPrev) { const dtAvg = 0.5 * (prevDt + dt), jx = (ax - prevAx) / dtAvg, jy = (ay - prevAy) / dtAvg; jerkSqTime += (jx * jx + jy * jy) * dtAvg; totalTime += dtAvg; }
    prevAx = ax; prevAy = ay; prevDt = dt; hasPrev = true;
  }
  return { peakLatAccelUtil, rmsJerkMps3: totalTime > 1e-9 ? Math.sqrt(jerkSqTime / totalTime) : 0, highLatTimeS };
}

function evaluateJerkWithDiag(pathDoc: PathDoc, result: PlannerResult): { jerk: GenerateJerkDiagnostics; resultWithJerk: PlannerResult } {
  const linearLimit = pathDoc.constraints.maxJerk ?? 0, angularLimitRad = (pathDoc.constraints.maxAngJerk ?? 0) * DEG;
  let maxLinear = 0, maxAngular = 0, prevAngAcc: number | undefined, prevAngDt: number | undefined;
  for (let i = 1; i < result.samples.length; i += 1) {
    const s = result.samples[i], p = result.samples[i - 1], dt = s.t - p.t;
    if (dt <= 1e-9) { prevAngAcc = undefined; prevAngDt = undefined; continue; }
    maxLinear = Math.max(maxLinear, Math.abs(s.accelerationMps2 - p.accelerationMps2) / dt);
    const angAcc = (s.angularVelocityRadps - p.angularVelocityRadps) / dt;
    if (prevAngAcc !== undefined && prevAngDt !== undefined) maxAngular = Math.max(maxAngular, Math.abs(angAcc - prevAngAcc) / (0.5 * (prevAngDt + dt)));
    prevAngAcc = angAcc; prevAngDt = dt;
  }
  const prevDiagCount = result.diagnostics.length;
  const resultWithJerk = addJerkDiagnostics(pathDoc, result);
  const jerkErrors = resultWithJerk.diagnostics.slice(prevDiagCount).filter((d) => d.severity === "error");
  const valid = jerkErrors.length === 0 && (linearLimit <= 0 || maxLinear <= linearLimit + 1e-9) && (angularLimitRad <= 0 || maxAngular <= angularLimitRad + 1e-9);
  return { jerk: { valid, maxLinearJerkMps3: maxLinear, maxAngularJerkDegps3: maxAngular * RAD_TO_DEG, messages: jerkErrors.map((d) => d.message) }, resultWithJerk };
}

export function evaluateJerkDiagnostics(pathDoc: PathDoc, result: PlannerResult): GenerateJerkDiagnostics {
  return evaluateJerkWithDiag(pathDoc, { ...result, diagnostics: [] }).jerk;
}

/** Shared continuous 1-Lipschitz span maximizer across C1 collocation intervals and exported linear chords. */
function certifyPoseSpanMax(
  collocSamples: readonly GenerateSample[],
  wpArrNode: readonly number[], segStartNode: readonly number[], segEndNode: readonly number[],
  exportedSamples: readonly TrajectorySample[],
  wStart: number, wEnd: number, expStart: number | undefined, expEnd: number | undefined,
  evalPose: (x: number, y: number, h: number) => number,
  evalSlack: (motion: PoseIntervalMotion, x: number, y: number, h: number, u0: number, u1: number) => number,
  prec: number,
  skipColloc?: (seg: number, k: number) => boolean,
  skipExported?: (i: number) => boolean,
): number {
  const state: MaxCertifyState = { bestLower: 0, bestUpper: 0, inconclusive: false };
  const checkLinear = (i0: number, i1: number) => {
    for (let i = i0; i <= i1; i += 1) {
      if (skipExported?.(i)) continue;
      const s = exportedSamples[i];
      state.bestLower = Math.max(state.bestLower, evalPose(s.x, s.y, s.headingRad));
      if (i < i1 && !skipExported?.(i + 1)) {
        const motion = makeLinearPoseMotion(s, exportedSamples[i + 1]);
        bisectPoseIntervalMax(motion, (x, y, h, u0, u1) => ({ val: evalPose(x, y, h), slack: evalSlack(motion, x, y, h, u0, u1) }), state, { maxDepth: 10, prec });
      }
    }
  };
  if (expStart === undefined || expEnd === undefined || expStart < 0 || expEnd < expStart || expEnd >= exportedSamples.length) return Number.POSITIVE_INFINITY;
  if (wStart === wEnd) {
    const kArr = wpArrNode[wStart];
    if (kArr === undefined || !collocSamples[kArr]) return Number.POSITIVE_INFINITY;
    const c = collocSamples[kArr];
    state.bestLower = evalPose(c.x, c.y, c.h);
    checkLinear(expStart, expEnd);
    return Math.max(state.bestLower, state.bestUpper);
  }
  for (let s = wStart; s < wEnd; s += 1) {
    for (let k = segStartNode[s]; k < segEndNode[s]; k += 1) {
      if (skipColloc?.(s, k)) continue;
      const a = collocSamples[k], b = collocSamples[k + 1];
      state.bestLower = Math.max(state.bestLower, evalPose(a.x, a.y, a.h), evalPose(b.x, b.y, b.h));
      const motion = makeQuadPoseMotion(a, b);
      bisectPoseIntervalMax(motion, (x, y, h, u0, u1) => ({ val: evalPose(x, y, h), slack: evalSlack(motion, x, y, h, u0, u1) }), state, { maxDepth: 14, prec });
    }
  }
  checkLinear(expStart, expEnd);
  return Math.max(state.bestLower, state.bestUpper);
}

export function certifyPartRulesContinuous(
  collocSamples: readonly GenerateSample[], wpArrNode: readonly number[], segStartNode: readonly number[], segEndNode: readonly number[],
  exportedSamples: readonly TrajectorySample[], exportedWpArrivalIndices: readonly number[], exportedWpArrivalOrWaitEndIndices: readonly number[],
  pointRules: readonly KeepPartNearPointRule[],
): number[] {
  return pointRules.map((rule) => {
    const rx = rule.partOffsetM.x, ry = rule.partOffsetM.y, rPart = Math.hypot(rx, ry);
    const tx = rule.targetM.x, ty = rule.targetM.y;
    const w0 = rule.startWaypoint, w1 = rule.endWaypoint ?? rule.startWaypoint;
    return certifyPoseSpanMax(
      collocSamples, wpArrNode, segStartNode, segEndNode, exportedSamples,
      w0, w1, exportedWpArrivalIndices[w0], w0 === w1 ? exportedWpArrivalOrWaitEndIndices[w0] : exportedWpArrivalIndices[w1],
      (x, y, h) => { const co = Math.cos(h), sn = Math.sin(h); return Math.hypot(x + co * rx - sn * ry - tx, y + sn * rx + co * ry - ty); },
      (mot, _x, _y, _h, u0, u1) => mot.halfDisp(u0, u1, rPart),
      2e-5,
    );
  });
}

export function certifyAimRulesContinuous(
  collocSamples: readonly GenerateSample[], wpArrNode: readonly number[], segStartNode: readonly number[], segEndNode: readonly number[],
  exportedSamples: readonly TrajectorySample[], exportedWpArrivalIndices: readonly number[], exportedWpArrivalOrWaitEndIndices: readonly number[],
  exportedWpActionEndIndices: readonly number[], movingSegStartIdx: readonly number[], movingSegEndIdx: readonly number[], aimRules: readonly AimPartAtPointRule[],
): number[] {
  return aimRules.map((rule) => {
    const rx = rule.partOffsetM?.x ?? 0, ry = rule.partOffsetM?.y ?? 0, rPart = Math.hypot(rx, ry);
    const yawOff = rule.yawOffsetRad ?? 0, tx = rule.targetM.x, ty = rule.targetM.y;
    const aimErr = (x: number, y: number, h: number) => {
      const co = Math.cos(h), sn = Math.sin(h);
      const dx = tx - (x + co * rx - sn * ry), dy = ty - (y + sn * rx + co * ry);
      return Math.hypot(dx, dy) < 1e-6 ? 0 : Math.abs(wrapRadians(h + yawOff - Math.atan2(dy, dx)));
    };
    const aimSlack = (mot: PoseIntervalMotion, x: number, y: number, h: number, u0: number, u1: number) => {
      const co = Math.cos(h), sn = Math.sin(h);
      const rMid = Math.hypot(tx - (x + co * rx - sn * ry), ty - (y + sn * rx + co * ry));
      const disp = mot.halfDisp(u0, u1, rPart), dH = mot.halfDh(u0, u1);
      return rMid <= disp + 1e-4 ? Math.PI : dH + Math.asin(Math.min(1, disp / rMid));
    };
    const w0 = rule.startWaypoint, w1 = rule.endWaypoint;
    if (w0 === w1) {
      return certifyPoseSpanMax(collocSamples, wpArrNode, segStartNode, segEndNode, exportedSamples, w0, w0, exportedWpArrivalIndices[w0], exportedWpArrivalOrWaitEndIndices[w0], aimErr, aimSlack, 1e-4) * RAD_TO_DEG;
    }
    const collocPartPts = collocSamples.map((s) => ({ x: s.x + Math.cos(s.h) * rx - Math.sin(s.h) * ry, y: s.y + Math.sin(s.h) * rx + Math.cos(s.h) * ry }));
    const expPartPts = exportedSamples.map((s) => ({ x: s.x + Math.cos(s.headingRad) * rx - Math.sin(s.headingRad) * ry, y: s.y + Math.sin(s.headingRad) * rx + Math.cos(s.headingRad) * ry }));
    let worstRad = 0;
    for (let s = w0; s < w1; s += 1) {
      const k0 = segStartNode[s], k1 = segEndNode[s];
      const cOver = spansOverLookAtPoint(collocPartPts, k0, k1, rule.targetM);
      const e0 = movingSegStartIdx[s], e1 = movingSegEndIdx[s];
      const eOver = e0 !== undefined && e1 !== undefined && e0 >= 0 && e1 >= e0 && e1 < exportedSamples.length
        ? spansOverLookAtPoint(expPartPts, e0, e1, rule.targetM) : [];
      worstRad = Math.max(worstRad, certifyPoseSpanMax(
        collocSamples, wpArrNode, segStartNode, segEndNode, exportedSamples, s, s + 1, e0, e1, aimErr, aimSlack, 1e-4,
        (_seg, k) => cOver.some((sp) => (k > sp.before && k < sp.after) || (k + 1 > sp.before && k + 1 < sp.after)),
        (i) => eOver.some((sp) => i > sp.before && i < sp.after),
      ));
    }
    for (let w = w0 + 1; w < w1; w += 1) {
      const a0 = exportedWpArrivalIndices[w], a1 = exportedWpActionEndIndices[w];
      if (a0 === undefined || a1 === undefined || a0 < 0 || a1 < a0 || a1 >= exportedSamples.length) return Number.POSITIVE_INFINITY;
      if (a1 === a0) continue;
      const aOver = spansOverLookAtPoint(expPartPts, a0, a1, rule.targetM);
      worstRad = Math.max(worstRad, certifyPoseSpanMax(
        collocSamples, wpArrNode, segStartNode, segEndNode, exportedSamples, w, w, a0, a1, aimErr, aimSlack, 1e-4,
        undefined, (i) => aOver.some((sp) => i > sp.before && i < sp.after),
      ));
    }
    return worstRad * RAD_TO_DEG;
  });
}

/** Normalize all ConstraintRanges (`dist`, `wp`, `param`) into moving-distance `param` spans. */
export function normalizeMovingRangesInput(
  physInput: ResolvedPhysics["physInput"], samples: readonly TrajectorySample[], movingDistanceM: number, wpIndices: readonly number[],
): { effRanges: EffectiveRange[]; validationInput: ResolvedPhysics["physInput"] } {
  const effRanges = resolveMovingEffectiveRanges(physInput.path, samples, movingDistanceM, wpIndices);
  if (effRanges.length === 0) return { effRanges, validationInput: physInput };
  return {
    effRanges,
    validationInput: {
      ...physInput,
      path: { ...physInput.path, ranges: effRanges.map((rg) => ({ ...rg, anchor: "param" as const, f0: rg.start, f1: rg.end, d0: undefined, d1: undefined, w0: undefined, t0: undefined, w1: undefined, t1: undefined })) },
    },
  };
}

/** Independently verify distance, speed, acceleration, and limits directly from exported poses and timestamps. */
export function certifyExportedKinematics(
  samples: readonly TrajectorySample[], wpArrivalIndices: readonly number[], wpActionEndIndices: readonly number[],
  phys: ResolvedPhysics, plannedRobot: RobotConfig, effRanges: readonly EffectiveRange[],
): { valid: boolean; reason?: string } {
  const n = samples.length;
  if (n < 2) return { valid: false, reason: "Exported trajectory has fewer than 2 samples." };
  for (let i = 0; i < n; i += 1) {
    const q = samples[i];
    if (!Number.isFinite(q.t) || !Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.s)
      || !Number.isFinite(q.f) || !Number.isFinite(q.headingRad) || !Number.isFinite(q.velocityMps)
      || !Number.isFinite(q.accelerationMps2) || !Number.isFinite(q.angularVelocityRadps)) {
      return { valid: false, reason: `Non-finite exported sample at index ${i}.` };
    }
  }
  const isBdx = phys.physicsMode === "bordeaux", rc = phys.physInput.path.constraints;
  const baseV = isBdx ? Math.min(rc.maxVel, plannedRobot.maxSpeed) : phys.vMax, baseW = isBdx ? rc.maxAngVel * DEG : phys.wLim;
  const baseAcc = isBdx ? rc.maxAccel : phys.aLim, baseDec = isBdx ? (rc.maxDecel ?? rc.maxAccel) : phys.aLim;
  const baseCent = isBdx ? (rc.maxCentripetalAccel ?? rc.maxAccel) : phys.aLim;
  const baseAngAcc = isBdx ? rc.maxAngAccel * DEG : phys.alphaLim, baseAngDec = isBdx ? (rc.maxAngDecel ?? rc.maxAngAccel) * DEG : phys.alphaLim;
  const overlaps = (rg: EffectiveRange, fLo: number, fHi: number) =>
    fHi - fLo > 1e-9 ? Math.min(fHi, rg.end) - Math.max(fLo, rg.start) > 1e-9 : (fLo >= rg.start - 1e-9 && fLo <= rg.end + 1e-9);
  const accTol = (L: number) => Math.max(0.25, 0.08 * L);

  let totalChord = 0, totalRep = 0, totalExcess = 0, totalAbsDh = 0, totalHeadErr = 0;
  let hasPrev = false, pDt = 0, pVx = 0, pVy = 0, pV = 0, pW = 0, pVRep = 0, pWRep = 0, pFLo = 0, pFHi = 0;
  for (let i = 1; i < n; i += 1) {
    const a = samples[i - 1], b = samples[i], dt = b.t - a.t;
    const dx = b.x - a.x, dy = b.y - a.y, dh = b.headingRad - a.headingRad, dsChord = Math.hypot(dx, dy), dsRep = b.s - a.s;
    if (dt < -1e-9) return { valid: false, reason: `Exported timestamp moved backward at sample ${i}.` };
    if (dt <= 1e-9) {
      if (dsChord > 1e-6 || Math.abs(dh) > 1e-5 || Math.abs(dsRep) > 1e-6) return { valid: false, reason: `Non-zero motion across zero-duration step at sample ${i}.` };
      hasPrev = false; continue;
    }
    if (dsRep < -1e-7 || dsChord - dsRep > Math.max(2e-4, 0.015 * dsRep) || dsRep - dsChord > Math.max(5e-4, 0.04 * dsRep)) {
      return { valid: false, reason: `Exported position step (${dsChord.toFixed(5)} m) disagrees with reported distance (${dsRep.toFixed(5)} m) at sample ${i}.` };
    }
    totalChord += dsChord; totalRep += dsRep;
    if (dsChord > dsRep) totalExcess += dsChord - dsRep;

    const vx = dx / dt, vy = dy / dt, vChord = dsChord / dt, wChord = dh / dt;
    const vRep = 0.5 * (a.velocityMps + b.velocityMps), wRep = 0.5 * (a.angularVelocityRadps + b.angularVelocityRadps);
    totalAbsDh += Math.abs(dh); totalHeadErr += Math.abs(dh - wRep * dt);
    if (vChord - vRep > Math.max(0.035, 0.03 * Math.max(vChord, vRep)) || vRep - vChord > Math.max(0.05, 0.06 * Math.max(vChord, vRep))) {
      return { valid: false, reason: `Position-derived speed (${vChord.toFixed(3)} m/s) disagrees with reported speed (${vRep.toFixed(3)} m/s) at sample ${i}.` };
    }
    if (Math.abs(wChord - wRep) > Math.max(0.08, 0.06 * Math.max(Math.abs(wChord), Math.abs(wRep)))) {
      return { valid: false, reason: `Pose-derived angular rate (${(wChord * RAD_TO_DEG).toFixed(1)} deg/s) disagrees with reported rate (${(wRep * RAD_TO_DEG).toFixed(1)} deg/s) at sample ${i}.` };
    }
    const fLo = Math.min(a.f, b.f), fHi = Math.max(a.f, b.f);
    let vLim = baseV, wLim = baseW;
    if (isBdx) {
      for (const rg of effRanges) {
        if (!overlaps(rg, fLo, fHi)) continue;
        if (rg.maxVel !== undefined && rg.maxVel > 0) vLim = Math.min(vLim, rg.maxVel);
        if (rg.maxAngVel !== undefined && rg.maxAngVel > 0) wLim = Math.min(wLim, rg.maxAngVel * DEG);
      }
    }
    const maxModSpeed = isBdx ? plannedRobot.maxSpeed : phys.rawFreeSpeed;
    const hMid = 0.5 * (a.headingRad + b.headingRad), co = Math.cos(hMid), sn = Math.sin(hMid);
    const vxR = co * vx + sn * vy, vyR = -sn * vx + co * vy, mCap = maxModSpeed + Math.max(0.03, 0.02 * maxModSpeed);
    for (let m = 0; m < 4; m += 1) {
      const ms = Math.hypot(vxR - wChord * phys.modRobot[m][1], vyR + wChord * phys.modRobot[m][0]);
      if (ms > mCap) return { valid: false, reason: `Pose-derived module speed (${ms.toFixed(3)} m/s) exceeds robot limit (${maxModSpeed.toFixed(3)} m/s) at sample ${i}.` };
    }
    if (Math.abs(wChord) > wLim + Math.max(0.05, 0.02 * wLim)) return { valid: false, reason: `Pose-derived angular rate (${(Math.abs(wChord) * RAD_TO_DEG).toFixed(1)} deg/s) exceeds limit at sample ${i}.` };
    if (vChord > vLim + Math.max(0.02, 0.015 * vLim)) return { valid: false, reason: `Position-derived speed (${vChord.toFixed(3)} m/s) exceeds limit (${vLim.toFixed(3)} m/s) at sample ${i}.` };

    if (hasPrev) {
      const dtMid = 0.5 * (pDt + dt), ax = (vx - pVx) / dtMid, ay = (vy - pVy) / dtMid, aMag = Math.hypot(ax, ay);
      const aTan = (vChord - pV) / dtMid, aRepV = (vRep - pVRep) / dtMid, alpha = (wChord - pW) / dtMid, alphaRepW = (wRep - pWRep) / dtMid;
      if (Math.abs(aTan - aRepV) > Math.max(0.6, 0.012 / dtMid, 0.12 * Math.max(Math.abs(aTan), Math.abs(aRepV), 1.0))) {
        return { valid: false, reason: `Position-derived acceleration (${aTan.toFixed(2)} m/s^2) disagrees with reported rate (${aRepV.toFixed(2)} m/s^2) at sample ${i - 1}.` };
      }
      if (Math.abs(alpha - alphaRepW) > Math.max(0.9, 0.025 / dtMid, 0.15 * Math.max(Math.abs(alpha), Math.abs(alphaRepW), 1.0))) {
        return { valid: false, reason: `Pose-derived angular acceleration (${(alpha * RAD_TO_DEG).toFixed(1)} deg/s^2) disagrees with reported rate at sample ${i - 1}.` };
      }
      if (isBdx) {
        let aAccLim = baseAcc, aDecLim = baseDec, aAngAccLim = baseAngAcc, aAngDecLim = baseAngDec;
        for (const rg of effRanges) {
          if (!(overlaps(rg, pFLo, pFHi) && overlaps(rg, fLo, fHi))) continue;
          if (rg.maxAccel !== undefined && rg.maxAccel > 0) aAccLim = Math.min(aAccLim, rg.maxAccel);
          if (rg.maxDecel !== undefined && rg.maxDecel > 0) aDecLim = Math.min(aDecLim, rg.maxDecel);
          if (rg.maxAngAccel !== undefined && rg.maxAngAccel > 0) { aAngAccLim = Math.min(aAngAccLim, rg.maxAngAccel * DEG); aAngDecLim = Math.min(aAngDecLim, rg.maxAngAccel * DEG); }
        }
        const vmx = 0.5 * (pVx + vx), vmy = 0.5 * (pVy + vy), vm = Math.hypot(vmx, vmy);
        if (aTan > aAccLim + accTol(aAccLim)) return { valid: false, reason: `Position-derived acceleration (${aTan.toFixed(2)} m/s^2) exceeds limit (${aAccLim.toFixed(2)} m/s^2) at sample ${i - 1}.` };
        if (-aTan > aDecLim + accTol(aDecLim)) return { valid: false, reason: `Position-derived deceleration (${(-aTan).toFixed(2)} m/s^2) exceeds limit (${aDecLim.toFixed(2)} m/s^2) at sample ${i - 1}.` };
        if (vm > 0.05 ? Math.abs(vmx * ay - vmy * ax) / vm > baseCent + accTol(baseCent) : aMag > Math.max(aAccLim, aDecLim) + accTol(Math.max(aAccLim, aDecLim))) {
          return { valid: false, reason: `Position-derived lateral/chassis acceleration exceeds limit at sample ${i - 1}.` };
        }
        const aAngLim = Math.abs(wChord) >= Math.abs(pW) ? aAngAccLim : aAngDecLim;
        if (Math.abs(alpha) > aAngLim + Math.max(0.6, 0.12 * aAngLim)) return { valid: false, reason: `Pose-derived angular acceleration exceeds limit at sample ${i - 1}.` };
      } else {
        if (aMag > 1.25 * baseAcc + 0.5) {
          return { valid: false, reason: `Position-derived acceleration (${aMag.toFixed(2)} m/s^2) exceeds drivetrain limit (${baseAcc.toFixed(2)} m/s^2) at sample ${i - 1}.` };
        }
        if (Math.abs(alpha) > 1.25 * baseAngAcc + 0.6) {
          return { valid: false, reason: `Pose-derived angular acceleration (${(Math.abs(alpha) * RAD_TO_DEG).toFixed(1)} deg/s^2) exceeds drivetrain limit at sample ${i - 1}.` };
        }
      }
    }
    hasPrev = true; pDt = dt; pVx = vx; pVy = vy; pV = vChord; pW = wChord; pVRep = vRep; pWRep = wRep; pFLo = fLo; pFHi = fHi;
  }

  const totalRef = Math.max(totalChord, totalRep);
  if (totalExcess > Math.min(1e-3, Math.max(3e-5, 0.01 * totalRef)) || Math.abs(totalChord - totalRep) > Math.max(5e-5, 0.015 * totalRef)) {
    return { valid: false, reason: `Position-derived distance (${totalChord.toFixed(4)} m) disagrees with reported distance (${totalRep.toFixed(4)} m; excess ${(totalExcess * 1000).toFixed(2)} mm).` };
  }
  if (totalHeadErr > Math.max(1.5 * DEG, 0.03 * totalAbsDh)) return { valid: false, reason: `Accumulated heading-rate integration drift (${(totalHeadErr * RAD_TO_DEG).toFixed(2)} deg) exceeds tolerance.` };
  for (let s = 0; s + 1 < wpArrivalIndices.length; s += 1) {
    const i0 = wpActionEndIndices[s] ?? 0, i1 = wpArrivalIndices[s + 1] ?? (n - 1);
    let legChord = 0, legRep = 0, legExcess = 0;
    for (let i = i0 + 1; i <= i1 && i < n; i += 1) {
      const ds = Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y), dr = samples[i].s - samples[i - 1].s;
      legChord += ds; legRep += dr; if (ds > dr) legExcess += ds - dr;
    }
    if (legChord < MIN_SEGMENT_LENGTH_M - 1e-5) {
      return { valid: false, reason: `Segment ${s + 1} moving length (${(legChord * 1000).toFixed(3)} mm) is below the minimum supported length (1 mm).` };
    }
    const legRef = Math.max(legChord, legRep);
    if (legExcess > Math.min(5e-4, Math.max(3e-5, 0.01 * legRef)) || Math.abs(legChord - legRep) > Math.max(5e-5, 0.02 * legRef)) {
      return { valid: false, reason: `Segment ${s + 1} position distance (${legChord.toFixed(4)} m) disagrees with reported distance (${legRep.toFixed(4)} m).` };
    }
  }
  return { valid: true };
}

/** Independently certify all active RotationTargets, directed `cw`/`ccw` monotonicity, and moving tangent alignment. */
function certifyHeadingTargetsAndBranches(
  pathDoc: PathDoc, headingPlan: CompiledHeadingPlan, collocSamples: readonly GenerateSample[], wpDepNode: readonly number[],
  movingSamples: readonly TrajectorySample[], movingWpIdx: readonly number[], movingSegLengthsM: readonly number[],
  exportedSamples: readonly TrajectorySample[], exportedTangents: readonly number[],
  movingSegStartIdx: readonly number[], movingSegEndIdx: readonly number[],
): { valid: boolean; reason?: string } {
  const segCount = pathDoc.waypoints.length - 1, totalLenM = movingSamples[movingSamples.length - 1]?.s ?? 0;
  if (movingSamples.length < 2 || totalLenM <= 1e-9) return { valid: true };
  const rev = headingPlan.revRad;
  const segStartS = new Float64Array(segCount + 1);
  for (let s = 0; s < segCount; s += 1) segStartS[s + 1] = segStartS[s] + (movingSegLengthsM[s] ?? 0);

  const headingAtMovingS = (seg: number, sQuery: number): number => {
    const i0 = movingWpIdx[seg] ?? 0, i1 = movingWpIdx[seg + 1] ?? (movingSamples.length - 1);
    const hasBreak = headingPlan.waypoints[seg].hasStationaryHeadingBreak;
    const startH = hasBreak ? (collocSamples[wpDepNode[seg]]?.h ?? movingSamples[i0].headingRad) : movingSamples[i0].headingRad;
    if (sQuery <= movingSamples[i0].s + 1e-9) return startH;
    if (sQuery >= movingSamples[i1].s - 1e-9) return movingSamples[i1].headingRad;
    for (let i = i0; i < i1; i += 1) {
      const a = movingSamples[i], b = movingSamples[i + 1];
      if (sQuery <= b.s + 1e-9) {
        const u = Math.max(0, Math.min(1, (sQuery - a.s) / Math.max(1e-12, b.s - a.s)));
        const aH = i === i0 && hasBreak ? startH : a.headingRad;
        return aH + (b.headingRad - aH) * u;
      }
    }
    return movingSamples[i1].headingRad;
  };

  const rawTargets = Array.isArray(pathDoc.targets) ? pathDoc.targets : [];
  const certTargets: ChainTargetInput[] = [];
  for (let ti = 0; ti < rawTargets.length; ti += 1) {
    const tgt = rawTargets[ti];
    if (!tgt || !Number.isFinite(tgt.deg)) continue;
    let sReq: number, seg = segCount - 1;
    if (tgt.anchor === "wp") {
      const wIdx = Math.max(0, Math.min(segCount, Math.round(tgt.w ?? 0)));
      if (tgt.t === undefined || tgt.t === null) { seg = wIdx >= segCount ? segCount - 1 : wIdx; sReq = segStartS[wIdx]; }
      else { seg = Math.max(0, Math.min(segCount - 1, wIdx)); sReq = segStartS[seg] + movingSegLengthsM[seg] * Math.max(0, Math.min(1, tgt.t)); }
    } else {
      sReq = tgt.anchor === "dist" ? Math.max(0, Math.min(totalLenM, tgt.d ?? tgt.f * totalLenM)) : Math.max(0, Math.min(1, tgt.f)) * totalLenM;
      for (let s = 0; s < segCount; s += 1) if (sReq <= segStartS[s + 1] + 1e-9 || s === segCount - 1) { seg = s; break; }
    }
    const epsS = 1e-4 * Math.max(1, movingSegLengthsM[seg]);
    let owner = -1;
    if (Math.abs(sReq - segStartS[seg]) <= epsS && seg > 0 && headingPlan.segTargetsActive[seg - 1]) owner = seg - 1;
    else if (Math.abs(sReq - segStartS[seg + 1]) <= epsS && headingPlan.segTargetsActive[seg]) owner = seg;
    else if (Math.abs(sReq - segStartS[seg + 1]) <= epsS && seg + 1 < segCount && headingPlan.segTargetsActive[seg + 1]) owner = seg + 1;
    else if (headingPlan.segTargetsActive[seg]) owner = seg;
    if (owner < 0) continue;
    const rad = tgt.deg * DEG + rev, actualH = headingAtMovingS(owner, sReq), err = Math.abs(wrapRadians(actualH - rad));
    if (err > 2.0 * DEG) return { valid: false, reason: `Rotation target #${ti + 1} (${tgt.deg.toFixed(1)} deg at s=${sReq.toFixed(3)} m) missed by ${(err * RAD_TO_DEG).toFixed(2)} deg on final trajectory.` };
    certTargets.push({ coord: sReq, chainSegment: owner, rad, rotDir: tgt.rotationDirection, label: `Rotation target #${ti + 1}` });
  }

  const headingChains = buildMovingHeadingChains(headingPlan, segStartS, segStartS, certTargets, 1e-5);
  for (const chain of headingChains) {
    const dedup = chain.anchors;
    if (dedup.length < 2) continue;
    const actualAtChainS = (sQuery: number): number => {
      if (sQuery <= segStartS[chain.startWp] + 1e-9) return headingAtMovingS(chain.startWp, segStartS[chain.startWp]);
      for (let s = chain.startWp; s < chain.endWp; s += 1) {
        if (sQuery <= segStartS[s + 1] + 1e-9 || s === chain.endWp - 1) return headingAtMovingS(s, sQuery);
      }
      return headingAtMovingS(chain.endWp - 1, sQuery);
    };
    const actuals = dedup.map((a) => actualAtChainS(a.coord));
    let expectedH = actuals[0];
    const cIdx0 = movingWpIdx[chain.startWp] ?? 0, cIdx1 = movingWpIdx[chain.endWp] ?? (movingSamples.length - 1);
    for (let i = 1; i < dedup.length; i += 1) {
      const prevA = dedup[i - 1], a = dedup[i];
      if (!prevA.fixed) expectedH = actuals[i - 1];
      if (!a.fixed) { expectedH = actuals[i]; continue; }
      const expectedDelta = movingTurnDelta(expectedH, a.rad, a.rotDir), actualDelta = actuals[i] - actuals[i - 1];
      expectedH += expectedDelta;
      if (a.rotDir !== "cw" && a.rotDir !== "ccw") continue;
      const sign = a.rotDir === "ccw" ? 1 : -1;
      const nearZeroWrap = !prevA.fixed && Math.abs(wrapRadians(a.rad - actuals[i - 1])) <= 2.0 * DEG;
      const branchOk = Math.abs(actualDelta - expectedDelta) <= 3.0 * DEG
        || (nearZeroWrap && Math.abs(actualDelta - (expectedDelta + sign * 2 * Math.PI)) <= 3.0 * DEG);
      if (!branchOk) return { valid: false, reason: `Directed rotation (${a.rotDir}) to ${a.label} took wrong branch (delta ${(actualDelta * RAD_TO_DEG).toFixed(1)} deg vs expected ${(expectedDelta * RAD_TO_DEG).toFixed(1)} deg).` };
      if ((a.rotDir === "cw" && actualDelta >= -1e-4) || (a.rotDir === "ccw" && actualDelta <= 1e-4)) return { valid: false, reason: `Directed rotation (${a.rotDir}) to ${a.label} reversed direction.` };
      let maxSignedH = Number.NEGATIVE_INFINITY;
      for (let idx = cIdx0; idx <= cIdx1; idx += 1) {
        const smp = movingSamples[idx];
        if (smp.s < prevA.coord - 1e-5 || smp.s > a.coord + 1e-5) continue;
        const atBreakDep = idx === cIdx0 && chain.startsAtHeadingBreak;
        const hVal = atBreakDep ? (collocSamples[wpDepNode[chain.startWp]]?.h ?? smp.headingRad) : smp.headingRad;
        const wVal = atBreakDep ? (collocSamples[wpDepNode[chain.startWp]]?.omega ?? 0) : smp.angularVelocityRadps;
        if (sign * wVal < -0.025) return { valid: false, reason: `Directed rotation (${a.rotDir}) to ${a.label} reversed angular velocity at s=${smp.s.toFixed(3)} m.` };
        const sh = sign * hVal;
        if (maxSignedH !== Number.NEGATIVE_INFINITY && sh < maxSignedH - 0.35 * DEG) return { valid: false, reason: `Directed rotation (${a.rotDir}) to ${a.label} rotated backwards by ${((maxSignedH - sh) * RAD_TO_DEG).toFixed(2)} deg at s=${smp.s.toFixed(3)} m.` };
        if (sh > maxSignedH) maxSignedH = sh;
      }
    }
  }

  for (let s = 0; s < segCount; s += 1) {
    if (!headingPlan.segTangent[s]) continue;
    const i0 = movingSegStartIdx[s], i1 = movingSegEndIdx[s];
    if (i0 === undefined || i1 === undefined || i0 < 0 || i1 < i0 || i1 >= exportedSamples.length) continue;
    for (let i = i0; i <= i1; i += 1) {
      const smp = exportedSamples[i];
      if (smp.velocityMps > 0.05 && Number.isFinite(exportedTangents[i])) {
        const err = Math.abs(wrapRadians(smp.headingRad - (exportedTangents[i] + rev)));
        if (err > 3.0 * DEG) return { valid: false, reason: `Tangent heading on segment ${s + 1} drifted ${(err * RAD_TO_DEG).toFixed(2)} deg from travel direction at sample ${i}.` };
      }
      if (i < i1) {
        const nxt = exportedSamples[i + 1], dx = nxt.x - smp.x, dy = nxt.y - smp.y;
        if (Math.hypot(dx, dy) > 1e-3 && Math.max(smp.velocityMps, nxt.velocityMps) > 0.08) {
          const err = Math.abs(wrapRadians(smp.headingRad + 0.5 * wrapRadians(nxt.headingRad - smp.headingRad) - (Math.atan2(dy, dx) + rev)));
          if (err > 3.5 * DEG) return { valid: false, reason: `Tangent heading on segment ${s + 1} differed ${(err * RAD_TO_DEG).toFixed(2)} deg from chord motion.` };
        }
      }
    }
  }
  return { valid: true };
}

/** Explicit shared-bus electrical qualification using Bordeaux's exact `predictBus` contract. */
export function checkElectricalBus(
  plannedRobot: RobotConfig, samples: readonly GenerateSample[], forcesBdxOrder: readonly ModuleForcesN[], modRobot: readonly [number, number][],
): { evaluated: boolean; valid: boolean } {
  const minV = minimumBusVoltage(plannedRobot), otherA = plannedRobot.driveModel?.otherLoadA ?? 0;
  const modIdx = [0, 2, 1, 3];
  const demands = ["swerve-front-left-module", "swerve-rear-left-module", "swerve-front-right-module", "swerve-rear-right-module"].map((label) => ({ label, speedMps: 0, forceN: 0 }));
  let evaluated = false;
  for (let i = 0; i < Math.min(samples.length, forcesBdxOrder.length); i += 1) {
    const s = samples[i], co = Math.cos(s.h), sn = Math.sin(s.h);
    const vxR = co * s.vx + sn * s.vy, vyR = -sn * s.vx + co * s.vy, fRow = forcesBdxOrder[i];
    for (let j = 0; j < 4; j += 1) {
      const m = modRobot[modIdx[j]];
      demands[j].speedMps = Math.hypot(vxR - s.omega * m[1], vyR + s.omega * m[0]);
      demands[j].forceN = fRow[j];
    }
    const bus = predictBus(plannedRobot, demands, otherA);
    if (!bus) return { evaluated: false, valid: true };
    evaluated = true;
    if (bus.collapsed || bus.busVoltageV < minV - 1e-6 || bus.voltageUtilization > 1.01 || bus.currentUtilization > 1.01) return { evaluated: true, valid: false };
  }
  return { evaluated, valid: true };
}

/** Fast collocation-node proxy for curve deviation when no drawn lane rule is active (upgraded to exact on winner). */
function computeApproxCurveDeviation(
  collocSamples: readonly GenerateSample[], segStartNode: readonly number[], segEndNode: readonly number[], polylines: readonly DrawnSegmentPolyline[],
): GenerateCurveDeviation {
  const segCount = polylines.length, perSeg = new Array<number>(segCount).fill(0);
  let maxFwd = 0;
  for (let s = 0; s < segCount; s += 1) {
    const poly = polylines[s];
    let worst = 0, hint = 0;
    for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
      closestOnPolylineInto(poly.points, collocSamples[k].x, collocSamples[k].y, 0, poly.points.length - 1, PROJ_SCRATCH, poly.chunkBounds, hint);
      hint = PROJ_SCRATCH.idx;
      worst = Math.max(worst, Math.sqrt(PROJ_SCRATCH.d2) + poly.epsCurveM);
    }
    perSeg[s] = worst; maxFwd = Math.max(maxFwd, worst);
  }
  return {
    maxFwdM: maxFwd, maxRevM: maxFwd, maxBidirM: maxFwd, maxFrechetM: maxFwd,
    perSegmentFwdM: perSeg, perSegmentFwdLowerM: perSeg, perSegmentRevM: perSeg,
    perSegmentFrechetM: perSeg, perSegmentEpsCurveM: polylines.map((p) => p.epsCurveM), perSegmentInconclusive: new Array<boolean>(segCount).fill(false),
  };
}

/** Complete deferred final checks (`routeSafetyIssue` + exact continuous Fréchet) on a winning `"intermediate"` candidate. */
export function finalizeCertifiedCandidate(
  cert: CertifiedTrajectoryOutput, mesh: CollocationMesh, robot: RobotConfig, field: FieldReference,
  polylines: readonly DrawnSegmentPolyline[], segDrawnLaneLimit: readonly (number | null)[], checkRouteSafety: boolean,
): CertifiedTrajectoryOutput {
  let out = cert;
  if (checkRouteSafety && !out.routeSafetyCheckedFull) {
    const safety = routeSafetyIssue(robot, out.plannerResult, field ?? ACTIVE_FIELD_REFERENCE);
    out = { ...out, routeSafetyCheckedFull: true, ...(safety ? { routeSafetyValid: false, routeSafetyInconclusive: !safety.concrete, routeSafetyMessage: safety.message } : {}) };
  }
  if (!out.curveDeviationExact) {
    out = { ...out, curveDeviation: evaluateContinuousCurveDeviation(out.collocSamples, mesh.segStartNode, mesh.segEndNode, polylines, segDrawnLaneLimit, out.bordeauxSamples, out.exportedSegStartIdx, out.exportedSegEndIdx), curveDeviationExact: true };
  }
  return out;
}

/** Certify solved collocation trajectory after Bordeaux stationary actions (`"intermediate"` defers `routeSafetyIssue` & uncorridored Fréchet to `finalizeCertifiedCandidate`). */
export function certifyGeneratedTrajectory(
  X: Float64Array, T: Float64Array, Z: Float64Array, mesh: CollocationMesh, headingPlan: CompiledHeadingPlan,
  pathDoc: PathDoc, robot: RobotConfig, field: FieldReference, phys: ResolvedPhysics,
  polylines: readonly DrawnSegmentPolyline[], segDrawnLaneLimit: readonly (number | null)[],
  stayInLaneRules: readonly StayInLaneRule[], regionRules: readonly KeepInRegionRule[],
  pointRules: readonly KeepPartNearPointRule[], aimRules: readonly AimPartAtPointRule[],
  checkRouteSafety: boolean, obstacleModel: ObstacleModel | null, clearanceMarginM: number,
  mode: "intermediate" | "final" = "final",
): CertifiedTrajectoryOutput {
  const plannedRobot = planningRobotForPath(robot, pathDoc);
  const hardLimits = robotHardLimits(plannedRobot);
  const wpDepartureHeadings = mesh.wpDepNode.map((kDep) => X[6 * kDep + 2]);

  const evaluateExported = (postSamples: readonly TrajectorySample[], fallbackSamples: GenerateSample[]) => {
    let subdivisionValid = postSamples.length <= MAX_BDX_SAMPLES;
    let subdivisionError: string | undefined = subdivisionValid ? undefined : `Sample count ${postSamples.length} exceeds BDX limit ${MAX_BDX_SAMPLES}.`;
    let exportedModuleForces: ModuleForcesN[] = [], exportedForcesValid = false;
    let finalSamples: GenerateSample[] = fallbackSamples, exportedTangents: number[] = [];
    try {
      const canonical = buildCanonicalPathState(phys.physInput.path, postSamples);
      exportedTangents = canonical.points.map((p) => p.tangentRad);
      finalSamples = toGenerateSamples(postSamples, exportedTangents);
      const dense = densifyRobotSamples(postSamples, exportedTangents, canonical.points.map((p) => p.curvatureInvM));
      assertSubdivisionKeepsMotion(postSamples, dense.samples, dense.sourceIndices);
      if (dense.samples.length > MAX_BDX_SAMPLES) { subdivisionValid = false; subdivisionError = `Densified sample count ${dense.samples.length} exceeds BDX limit ${MAX_BDX_SAMPLES}.`; }
      exportedModuleForces = buildModuleForces(plannedRobot, dense.samples, dense.travelHeadings, dense.curvatures);
      const allFinite = exportedModuleForces.length === dense.samples.length && exportedModuleForces.every((row) => row.every(Number.isFinite));
      if (allFinite) {
        if (phys.physicsMode === "bordeaux") {
          let ok = checkElectricalBus(plannedRobot, toGenerateSamples(dense.samples, dense.travelHeadings), exportedModuleForces, phys.modRobot).valid;
          if (ok && hardLimits) {
            const nextDistinct = new Array<number>(dense.samples.length);
            for (let idx = dense.samples.length - 1; idx >= 0; idx -= 1) {
              nextDistinct[idx] = idx + 1 < dense.samples.length && dense.samples[idx + 1].t === dense.samples[idx].t ? nextDistinct[idx + 1] : idx + 1;
            }
            const speedTol = plannedRobot.maxSpeed + Math.max(1e-3, Math.abs(plannedRobot.maxSpeed) * 0.005);
            for (let idx = 0; idx < dense.samples.length && ok; idx += 1) {
              const nxt = dense.samples[nextDistinct[idx]];
              if (!nxt) continue;
              const smp = dense.samples[idx], dt = nxt.t - smp.t;
              if (!(dt > 0 && Number.isFinite(dt))) { ok = false; break; }
              const tan = dense.travelHeadings[idx], tx = Math.cos(tan), ty = Math.sin(tan);
              const aLin = (nxt.velocityMps - smp.velocityMps) / dt, alpha = (nxt.angularVelocityRadps - smp.angularVelocityRadps) / dt;
              const pt = { tangentX: tx, tangentY: ty, normalX: -ty, normalY: tx, curvatureInvM: dense.curvatures[idx], headingRad: smp.headingRad };
              if (evaluateDrivetrainKinematics(pt, plannedRobot, smp.velocityMps, aLin, smp.angularVelocityRadps, alpha, hardLimits).some((mk) => mk.speedMps > speedTol)) { ok = false; break; }
              for (const mf of evaluateDrivetrainForces(pt, plannedRobot, smp.velocityMps, aLin, smp.angularVelocityRadps, alpha, hardLimits)) {
                if (mf.requiredForceN > mf.tractionForceLimitN + Math.max(0.05, Math.abs(mf.tractionForceLimitN) * 0.06)
                  || mf.requiredMotorForceN > mf.motorForceLimitN + Math.max(0.05, Math.abs(mf.motorForceScaleN) * 0.06)) { ok = false; break; }
              }
            }
          }
          exportedForcesValid = ok;
        } else exportedForcesValid = true;
      }
    } catch (err) {
      subdivisionValid = false; subdivisionError = err instanceof Error ? err.message : String(err); exportedForcesValid = false;
    }
    return { finalSamples, exportedTangents, exportedModuleForces, subdivisionValid, subdivisionError, exportedForcesValid };
  };

  type RunCertResult = {
    built: ReturnType<typeof buildPreActionDenseTrajectory>;
    stat: ReturnType<typeof applyGenerateStationaryActions>;
    effRanges: EffectiveRange[];
    val: TrajectoryValidationResult;
    jerk: GenerateJerkDiagnostics;
    resultWithJerk: PlannerResult;
    minWheelLoadFrac: number;
    exp: ReturnType<typeof evaluateExported> | null;
  };
  const runCert = (scale: number, deferExportOnFail: boolean): RunCertResult => {
    const built = buildPreActionDenseTrajectory(X, T, Z, mesh, headingPlan, phys, pathDoc, scale);
    const stat = applyGenerateStationaryActions(pathDoc, built.bordeauxSamples, built.waypointSampleIndices, plannedRobot, phys, wpDepartureHeadings);
    const minWheelLoadFrac = Math.min(built.minWheelLoadFrac, stat.minJiggleWheelLoadFrac);
    const { effRanges, validationInput } = phys.physicsMode === "bordeaux"
      ? normalizeMovingRangesInput(phys.physInput, built.bordeauxSamples, stat.movingDistanceM, built.waypointSampleIndices)
      : { effRanges: [] as EffectiveRange[], validationInput: phys.physInput };
    const val: TrajectoryValidationResult = phys.physicsMode !== "bordeaux"
      ? { violations: [], refinableIntervals: [], activeConstraints: [], checkedPoints: 0, angularValidationSkipped: false }
      : validateOptimizedTrajectory(validationInput, stat.plannerResult.samples, { angularKinematics: "sample", exportedTurns: true });
    const { jerk, resultWithJerk } = phys.physicsMode === "bordeaux"
      ? evaluateJerkWithDiag(pathDoc, stat.plannerResult)
      : { jerk: { valid: true, maxLinearJerkMps3: 0, maxAngularJerkDegps3: 0, messages: [] }, resultWithJerk: stat.plannerResult };
    const preOk = val.violations.length === 0 && jerk.valid && (!phys.hasLoadTransfer || minWheelLoadFrac >= 0.03);
    return { built, stat, effRanges, val, jerk, resultWithJerk, minWheelLoadFrac, exp: deferExportOnFail && !preOk ? null : evaluateExported(stat.plannerResult.samples, built.samples) };
  };
  const needsPolish = (r: RunCertResult) =>
    phys.physicsMode === "bordeaux" && !r.stat.errorMessage
    && (r.val.violations.length > 0 || !r.jerk.valid || (phys.hasLoadTransfer && r.minWheelLoadFrac < 0.03) || (r.exp !== null && !r.exp.exportedForcesValid));

  let cur = runCert(1.0, false);
  if (needsPolish(cur)) {
    const canExtend = cur.val.violations.every((v) => v.refinable);
    const errScore = (r: RunCertResult) =>
      r.val.violations.length * 4 + (r.jerk.valid ? 0 : 4)
      + (phys.hasLoadTransfer && r.minWheelLoadFrac < 0.03 ? 2 : 0)
      + (r.exp?.exportedForcesValid === false ? 1 : 0);
    const tryGamma = (g: number) => {
      const r = runCert(g, true);
      if (!needsPolish(r)) { cur = r; return true; }
      const ce = errScore(cur), re = errScore(r);
      if (re < ce || (re === ce && r.minWheelLoadFrac > cur.minWheelLoadFrac)) cur = r;
      return false;
    };
    if (!tryGamma(1.005) && !tryGamma(1.015) && !tryGamma(1.03) && canExtend && tryGamma(1.08)) {
      const mid = runCert(1.05, true);
      if (!needsPolish(mid)) cur = mid;
    }
  }

  const { built, stat, effRanges, val, jerk, resultWithJerk, minWheelLoadFrac } = cur;
  const exp = cur.exp ?? evaluateExported(stat.plannerResult.samples, built.samples);
  const finalBordeauxSamples = stat.plannerResult.samples, segCount = mesh.segCount;
  const { finalSamples, exportedTangents, exportedModuleForces, subdivisionValid, subdivisionError, exportedForcesValid } = exp;
  const elecRes = phys.physicsMode === "bordeaux" ? checkElectricalBus(plannedRobot, built.samples, built.solvedRollingForces, phys.modRobot) : { evaluated: false, valid: true };

  let routeSafetyValid = true, routeSafetyInconclusive = false, routeSafetyCheckedFull = !checkRouteSafety;
  let routeSafetyMessage: string | undefined, obstacleWitness: ObstacleCollisionWitness | undefined;
  if (checkRouteSafety) {
    if (mode === "final") {
      routeSafetyCheckedFull = true;
      const safety = routeSafetyIssue(robot, stat.plannerResult, field ?? ACTIVE_FIELD_REFERENCE);
      if (safety) { routeSafetyValid = false; routeSafetyInconclusive = !safety.concrete; routeSafetyMessage = safety.message; }
    }
    if (obstacleModel) {
      const reqClr = Math.max(0, clearanceMarginM), quadBudget = { remaining: 65_536 };
      let prevQ: MinClearanceEval | undefined;
      for (let e = 0; e < mesh.nIntervals; e += 1) {
        if (e > 0 && mesh.intNode0[e] !== mesh.intNode1[e - 1]) prevQ = undefined;
        const st = certifyEuclideanClearanceSweepQuad(built.collocSamples[mesh.intNode0[e]], built.collocSamples[mesh.intNode1[e]], obstacleModel, reqClr, quadBudget, prevQ);
        prevQ = st.endClearance;
        if (st.status === "collision") {
          routeSafetyValid = false; routeSafetyInconclusive = false;
          routeSafetyMessage ??= "Continuous quadratic swept obstacle clearance failed.";
          if (!obstacleWitness || st.minClearanceM < obstacleWitness.minClearanceM) {
            obstacleWitness = { e, u: st.worstU ?? 0.5, obsIdx: st.worstObsIdx ?? -1, isWall: Boolean(st.worstIsWall), minClearanceM: st.minClearanceM };
          }
        } else if (st.status === "inconclusive" && routeSafetyValid) {
          routeSafetyValid = false; routeSafetyInconclusive = true; routeSafetyMessage = "Continuous quadratic swept obstacle clearance was inconclusive.";
        }
      }
      if (routeSafetyValid || !obstacleWitness) {
        const linBudget = { remaining: 65_536 };
        let prevL: MinClearanceEval | undefined;
        for (let i = 1; i < finalBordeauxSamples.length; i += 1) {
          const st = certifyEuclideanClearanceSweepLinear(finalBordeauxSamples[i - 1], finalBordeauxSamples[i], obstacleModel, reqClr, linBudget, prevL);
          prevL = st.endClearance;
          if (st.status === "collision") {
            routeSafetyValid = false; routeSafetyInconclusive = false;
            routeSafetyMessage ??= "Continuous exported-pose obstacle clearance failed.";
            if (!obstacleWitness) {
              const tHit = finalBordeauxSamples[i - 1].t + (finalBordeauxSamples[i].t - finalBordeauxSamples[i - 1].t) * (st.worstU ?? 0.5);
              let bestE = 0, bestU = 0.5;
              for (let e = 0; e < mesh.nIntervals; e += 1) {
                const ta = built.collocSamples[mesh.intNode0[e]].t, tb = built.collocSamples[mesh.intNode1[e]].t;
                if (tHit >= ta - 1e-6 && tHit <= tb + 1e-6) { bestE = e; bestU = tb > ta + 1e-9 ? Math.max(0.05, Math.min(0.95, (tHit - ta) / (tb - ta))) : 0.5; break; }
              }
              obstacleWitness = { e: bestE, u: bestU, obsIdx: st.worstObsIdx ?? -1, isWall: Boolean(st.worstIsWall), minClearanceM: st.minClearanceM };
            }
            break;
          }
          if (st.status === "inconclusive") {
            if (routeSafetyValid) { routeSafetyValid = false; routeSafetyInconclusive = true; routeSafetyMessage = "Continuous exported-pose obstacle clearance was inconclusive."; }
            break;
          }
        }
      }
    }
  }

  const { wpArrivalIndices, wpActionEndIndices, wpArrivalOrWaitEndIndices } = stat;
  const exportedSegStartIdx = new Array<number>(segCount), exportedSegEndIdx = new Array<number>(segCount);
  const movingSegStartIdx = new Array<number>(segCount), movingSegEndIdx = new Array<number>(segCount);
  for (let s = 0; s < segCount; s += 1) {
    exportedSegStartIdx[s] = wpArrivalIndices[s] ?? 0;
    exportedSegEndIdx[s] = s === segCount - 1 ? (wpActionEndIndices[segCount] ?? (finalBordeauxSamples.length - 1)) : (wpArrivalIndices[s + 1] ?? (finalBordeauxSamples.length - 1));
    movingSegStartIdx[s] = wpActionEndIndices[s] ?? exportedSegStartIdx[s];
    movingSegEndIdx[s] = wpArrivalIndices[s + 1] ?? exportedSegEndIdx[s];
  }

  const needExactCurve = mode === "final" || segDrawnLaneLimit.some((l) => l !== null);
  const curveDeviation = needExactCurve
    ? evaluateContinuousCurveDeviation(built.collocSamples, mesh.segStartNode, mesh.segEndNode, polylines, segDrawnLaneLimit, finalBordeauxSamples, exportedSegStartIdx, exportedSegEndIdx)
    : computeApproxCurveDeviation(built.collocSamples, mesh.segStartNode, mesh.segEndNode, polylines);

  const laneRuleMaxDistM = stayInLaneRules.map((rule) => {
    if (rule.reference === "chord") return certifyChordLaneContinuous(built.collocSamples, mesh.segStartNode, mesh.segEndNode, finalBordeauxSamples, wpArrivalIndices, wpActionEndIndices, pathDoc.waypoints, rule);
    let worst = 0;
    for (let s = rule.startWaypoint; s < rule.endWaypoint; s += 1) worst = Math.max(worst, curveDeviation.perSegmentFwdM[s] ?? 0, curveDeviation.perSegmentFrechetM[s] ?? 0);
    const distDrawn = (px: number, py: number) => {
      let best = Number.POSITIVE_INFINITY;
      for (let s = rule.startWaypoint; s < rule.endWaypoint; s += 1) {
        const poly = polylines[s];
        if (poly?.points.length) best = Math.min(best, Math.sqrt(closestOnPolyline(poly.points, px, py, 0, poly.points.length - 1).d2) + poly.epsCurveM);
      }
      return best;
    };
    for (let w = rule.startWaypoint; w <= rule.endWaypoint; w += 1) {
      const wArr = wpArrivalIndices[w], wAct = wpActionEndIndices[w];
      if (wArr === undefined || wAct === undefined || wArr < 0 || wAct < wArr || wAct >= finalBordeauxSamples.length) return Number.POSITIVE_INFINITY;
      for (let i = wArr; wAct > wArr && i <= wAct; i += 1) {
        const smp = finalBordeauxSamples[i];
        worst = Math.max(worst, distDrawn(smp.x, smp.y));
        if (i < wAct) {
          const nxt = finalBordeauxSamples[i + 1], dx = nxt.x - smp.x, dy = nxt.y - smp.y, chord = Math.hypot(dx, dy);
          if (chord > 1e-12) {
            let ub = distDrawn(0.5 * (smp.x + nxt.x), 0.5 * (smp.y + nxt.y)) + 0.5 * chord;
            if (ub > rule.maxDistanceM) {
              let bestSeg = Number.POSITIVE_INFINITY;
              for (let s = rule.startWaypoint; s < rule.endWaypoint; s += 1) {
                const poly = polylines[s];
                if (poly?.points.length) bestSeg = Math.min(bestSeg, certifyQuadraticIntervalToPolyline(smp.x, smp.y, dx, dy, 0, 0, 1, poly.points, poly.epsCurveM, rule.maxDistanceM, 2e-4, 64, 0, poly.chunkBounds).upperM);
              }
              ub = Math.min(ub, bestSeg);
            }
            worst = Math.max(worst, ub);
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
    const res = certifyKeepInRegionContinuous(built.collocSamples, mesh.wpArrNode, mesh.segStartNode, mesh.segEndNode, finalBordeauxSamples, wpArrivalIndices, wpActionEndIndices, footprintVerts, rule);
    if (res.inconclusive) regionRuleInconclusive = true;
    return res.maxViolationM;
  });

  const partRuleMaxDistM = certifyPartRulesContinuous(built.collocSamples, mesh.wpArrNode, mesh.segStartNode, mesh.segEndNode, finalBordeauxSamples, wpArrivalIndices, wpArrivalOrWaitEndIndices, pointRules);
  const aimRuleMaxErrDeg = certifyAimRulesContinuous(built.collocSamples, mesh.wpArrNode, mesh.segStartNode, mesh.segEndNode, finalBordeauxSamples, wpArrivalIndices, wpArrivalOrWaitEndIndices, wpActionEndIndices, movingSegStartIdx, movingSegEndIdx, aimRules);
  const headingTargetCheck = certifyHeadingTargetsAndBranches(pathDoc, headingPlan, built.collocSamples, mesh.wpDepNode, built.bordeauxSamples, built.waypointSampleIndices, built.movingSegLengthsM, finalBordeauxSamples, exportedTangents, movingSegStartIdx, movingSegEndIdx);
  const kinematicCheck = certifyExportedKinematics(finalBordeauxSamples, wpArrivalIndices, wpActionEndIndices, phys, plannedRobot, effRanges);

  return {
    collocSamples: built.collocSamples, samples: finalSamples, bordeauxSamples: finalBordeauxSamples,
    waypointSampleIndices: wpArrivalIndices, stationaryActions: stat.stationaryActions, markers: stat.markers,
    diagnostics: resultWithJerk.diagnostics, stationaryError: stat.errorMessage, solvedRollingForces: built.solvedRollingForces,
    exportedModuleForces, totalTimeS: stat.plannerResult.totalTimeS, movingDistanceM: stat.movingDistanceM,
    executedDistanceM: stat.executedDistanceM, movingSegLengthsM: built.movingSegLengthsM, movingSegArcProfiles: built.movingSegArcProfiles,
    routeSignature: computeRouteSignature(finalBordeauxSamples, obstacleModel), curveDeviation, curveDeviationExact: needExactCurve,
    laneRuleMaxDistM, regionRuleMaxViolationM, regionRuleInconclusive, partRuleMaxDistM, aimRuleMaxErrDeg,
    bordeauxValidation: { valid: val.violations.length === 0, violationCount: val.violations.length, kinds: [...new Set(val.violations.map((v) => v.kind))] },
    jerkDiagnostics: jerk, minWheelLoadFrac, electricalValid: elecRes.valid, electricalEvaluated: elecRes.evaluated,
    exportedForcesValid, routeSafetyValid, routeSafetyInconclusive, routeSafetyCheckedFull, routeSafetyMessage, obstacleWitness,
    headingTargetsValid: headingTargetCheck.valid, headingTargetsReason: headingTargetCheck.reason,
    kinematicValid: kinematicCheck.valid, kinematicReason: kinematicCheck.reason,
    subdivisionValid, subdivisionError, trackingRisk: computeTrackingRisk(finalSamples, phys.latEdgeARef, phys.latEdgeThresh),
    plannerResult: resultWithJerk, exportedSegStartIdx, exportedSegEndIdx,
  };
}
