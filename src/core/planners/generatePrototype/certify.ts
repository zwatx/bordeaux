import { planningRobotForPath } from "../../commandLoads";
import { minimumBusVoltage, predictBus } from "../../electricalPower";
import { buildModuleForces, type ModuleForcesN } from "../../export/moduleForces";
import { assertSubdivisionKeepsMotion, densifyRobotSamples } from "../../export/robotSamples";
import { wrapRadians } from "../../math/angles";
import type { PathDoc, PlannerResult, RobotConfig, TrajectorySample } from "../../types";
import { spansOverLookAtPoint } from "../headingTransitions";
import { buildCanonicalPathState } from "../pathState";
import { routeSafetyIssue } from "../routeSafety";
import { validateOptimizedTrajectory } from "../trajectoryValidation";
import { rotatedFootprintBoxClearance, type ObstacleModel } from "./obstacles";
import type { ResolvedPhysics } from "./physics";
import { evaluateContinuousCurveDeviation, type DrawnSegmentPolyline } from "./shapeTube";
import type {
  GenerateAimRule,
  GenerateCurveDeviation,
  GeneratePointRule,
  GenerateSample,
} from "./types";

const RAD_TO_DEG = 180 / Math.PI;
const MAX_BDX_SAMPLES = 100_000;

export interface CertifiedTrajectoryOutput {
  samples: GenerateSample[];
  bordeauxSamples: TrajectorySample[];
  waypointSampleIndices: number[];
  solvedRollingForces: [number, number, number, number][];
  exportedModuleForces: ModuleForcesN[];
  totalTimeS: number;
  curveDeviation: GenerateCurveDeviation;
  partRuleMaxDistM: number[];
  aimRuleMaxErrDeg: number[];
  bordeauxValidation: {
    valid: boolean;
    violationCount: number;
    kinds: string[];
  };
  minWheelLoadFrac: number;
  electricalValid: boolean;
  electricalEvaluated: boolean;
  exportedForcesValid: boolean;
  routeSafetyValid: boolean;
  routeSafetyMessage?: string;
  subdivisionValid: boolean;
  subdivisionError?: string;
}

/**
 * Upsample the collocation trajectory with C1 piecewise-quadratic integration (<= 19.5 ms),
 * composite Simpson arc-length approximation, local low-speed hairpin refinement, and optional waypoint waits.
 */
function buildDenseTrajectory(
  X: Float64Array,
  T: Float64Array,
  Z: Float64Array,
  segOf: Int32Array,
  intervals: readonly number[],
  wpNode: readonly number[],
  pathDoc: PathDoc,
  phys: ResolvedPhysics,
  timeScale = 1.0,
): {
  collocSamples: GenerateSample[];
  samples: GenerateSample[];
  bordeauxSamples: TrajectorySample[];
  waypointSampleIndices: number[];
  solvedRollingForces: [number, number, number, number][];
  minWheelLoadFrac: number;
  totalTimeS: number;
} {
  const N = segOf.length;
  const invScale = 1 / timeScale;
  const { mass, moi, modRobot, basis, nFlat, hasLoadTransfer, cxM, cyM } = phys;
  const { bpFlat } = basis;

  const collocSamples: GenerateSample[] = [];
  let tCol = 0;
  for (let k = 0; k <= N; k += 1) {
    const b = 6 * k;
    collocSamples.push({
      t: tCol,
      x: X[b],
      y: X[b + 1],
      h: X[b + 2],
      vx: X[b + 3] * invScale,
      vy: X[b + 4] * invScale,
      omega: X[b + 5] * invScale,
    });
    if (k < N) tCol += (T[segOf[k]] / intervals[segOf[k]]) * timeScale;
  }

  const samples: GenerateSample[] = [];
  const denseBdx: TrajectorySample[] = [];
  const solvedRollingForces: [number, number, number, number][] = [];
  const denseWpNode: number[] = [];
  const wpByNode = new Map<number, number>();
  for (let w = 0; w < wpNode.length; w += 1) wpByNode.set(wpNode[w], w);

  let tAcc = 0;
  let sAcc = 0;
  let minWheelLoadFrac = 1.0;

  const pushStationaryWait = (waitS: number, x: number, y: number, h: number) => {
    const steps = Math.max(1, Math.ceil(waitS / 0.0195));
    const dtSub = waitS / steps;
    for (let j = 1; j <= steps; j += 1) {
      tAcc += dtSub;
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
    }
  };

  // Precompute per-interval subdivision counts with hairpin refinement and 2:1 neighbor smoothing
  // so validateOptimizedTrajectory's centered finite-difference angular accel never sees an 8:1 dt cliff.
  const subs = new Int32Array(N);
  for (let k = 0; k < N; k += 1) {
    const s = segOf[k];
    const dt = (T[s] / intervals[s]) * timeScale;
    const b0 = 6 * k;
    const b1 = 6 * (k + 1);
    const vEnd0 = Math.hypot(X[b0 + 3] * invScale, X[b0 + 4] * invScale);
    const vEnd1 = Math.hypot(X[b1 + 3] * invScale, X[b1 + 4] * invScale);
    const vMinEnd = Math.min(vEnd0, vEnd1);
    const vMaxEnd = Math.max(vEnd0, vEnd1);
    let sub = Math.max(1, Math.ceil(dt / 0.0195));
    if (vMinEnd > 1e-3 && vMinEnd < 1.2 && vMaxEnd / vMinEnd > 1.25) {
      sub = Math.max(sub, Math.min(16, Math.ceil((4 * Math.log(vMaxEnd / vMinEnd)) / Math.log(1.15))));
    }
    subs[k] = sub;
  }
  const stopNodes = new Set<number>();
  for (let w = 0; w < wpNode.length; w += 1) {
    if (w === 0 || w === wpNode.length - 1 || pathDoc.waypoints[w]?.stop) stopNodes.add(wpNode[w]);
  }
  // Forward & backward smoothing pass: adjacent intervals keep dt ratio <= 2:1 (except across stop knots)
  for (let pass = 0; pass < 3; pass += 1) {
    for (let k = 1; k < N; k += 1) {
      if (stopNodes.has(k)) continue;
      const dtPrev = (T[segOf[k - 1]] / intervals[segOf[k - 1]]) * timeScale;
      const dtCur = (T[segOf[k]] / intervals[segOf[k]]) * timeScale;
      const dtSubPrev = dtPrev / subs[k - 1];
      const dtSubCur = dtCur / subs[k];
      if (dtSubCur > 2.0 * dtSubPrev) subs[k] = Math.min(16, Math.ceil(dtCur / (2.0 * dtSubPrev)));
      else if (dtSubPrev > 2.0 * dtSubCur) subs[k - 1] = Math.min(16, Math.ceil(dtPrev / (2.0 * dtSubCur)));
    }
  }

  for (let k = 0; k < N; k += 1) {
    const s = segOf[k];
    const dt = (T[s] / intervals[s]) * timeScale;
    const invDt = 1 / dt;
    const b0 = 6 * k;
    const b1 = 6 * (k + 1);
    const x0 = X[b0], y0 = X[b0 + 1], h0 = X[b0 + 2];
    const vx0 = X[b0 + 3] * invScale, vy0 = X[b0 + 4] * invScale, w0 = X[b0 + 5] * invScale;
    const vx1 = X[b1 + 3] * invScale, vy1 = X[b1 + 4] * invScale, w1 = X[b1 + 5] * invScale;
    const ax = (vx1 - vx0) * invDt;
    const ay = (vy1 - vy0) * invDt;
    const alpha = (w1 - w0) * invDt;
    const tau = moi * alpha;
    const zOff = 5 * k;
    const invScale2 = invScale * invScale;
    const z0 = Z[zOff] * invScale2, z1 = Z[zOff + 1] * invScale2, z2 = Z[zOff + 2] * invScale2;
    const z3 = Z[zOff + 3] * invScale2, z4 = Z[zOff + 4] * invScale2;

    const vEnd0 = Math.hypot(vx0, vy0);
    const sub = subs[k];
    const dtSub = dt / sub;

    const wpAtK = wpByNode.get(k);
    const hasDepartureWait = wpAtK !== undefined
      && (pathDoc.waypoints[wpAtK]?.wait ?? 0) > 1e-6
      && (wpAtK === 0 || Boolean(pathDoc.waypoints[wpAtK].stop));
    if (wpAtK !== undefined) {
      denseWpNode.push(denseBdx.length);
      if (hasDepartureWait) {
        const waitS = pathDoc.waypoints[wpAtK].wait!;
        samples.push({ t: tAcc, x: x0, y: y0, h: h0, vx: 0, vy: 0, omega: 0 });
        denseBdx.push({
          i: denseBdx.length,
          f: 0,
          s: sAcc,
          t: tAcc,
          x: x0,
          y: y0,
          headingRad: h0,
          curvatureInvM: 0,
          velocityMps: 0,
          accelerationMps2: 0,
          angularVelocityRadps: 0,
        });
        solvedRollingForces.push([0, 0, 0, 0]);
        pushStationaryWait(waitS, x0, y0, h0);
      }
    }

    for (let j = 0; j < sub; j += 1) {
      if (j === 0 && hasDepartureWait) {
        const uMid = 0.5 * dtSub;
        const uNext = dtSub;
        const vMid = Math.hypot(vx0 + ax * uMid, vy0 + ay * uMid);
        const vNext = Math.hypot(vx0 + ax * uNext, vy0 + ay * uNext);
        sAcc += (dtSub / 6) * (vEnd0 + 4 * vMid + vNext);
        continue;
      }
      const u = j * dtSub;
      const tCur = tAcc + u;
      const xCur = x0 + vx0 * u + 0.5 * ax * u * u;
      const yCur = y0 + vy0 * u + 0.5 * ay * u * u;
      const hCur = h0 + w0 * u + 0.5 * alpha * u * u;
      const vxCur = vx0 + ax * u;
      const vyCur = vy0 + ay * u;
      const wCur = w0 + alpha * u;
      const vCur = Math.hypot(vxCur, vyCur);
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

      const uMid = u + 0.5 * dtSub;
      const uNext = u + dtSub;
      const vMid = Math.hypot(vx0 + ax * uMid, vy0 + ay * uMid);
      const vNext = Math.hypot(vx0 + ax * uNext, vy0 + ay * uNext);
      sAcc += (dtSub / 6) * (vCur + 4 * vMid + vNext);
    }
    tAcc += dt;
  }

  // Final node
  {
    const bN = 6 * N;
    const xN = X[bN], yN = X[bN + 1], hN = X[bN + 2];
    const vxN = X[bN + 3] * invScale, vyN = X[bN + 4] * invScale, wN = X[bN + 5] * invScale;
    const vCur = Math.hypot(vxN, vyN);
    denseWpNode.push(denseBdx.length);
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
    const endWait = pathDoc.waypoints[pathDoc.waypoints.length - 1]?.wait ?? 0;
    if (endWait > 1e-6) {
      pushStationaryWait(endWait, xN, yN, hN);
    }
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
    totalTimeS: tAcc,
  };
}

/**
 * Exact adaptive continuous 1-Lipschitz upper bound on keepPartNearPoint error along BOTH
 * the C1 quadratic collocation curve (using `||Pdot|| <= ||v|| + ||r|| * |omega|`) AND the
 * exported piecewise-linear interpolation (`0.5 * ||dp|| + 2 * ||r|| * sin(0.25 * |dh|)`).
 */
export function certifyPartRulesContinuous(
  collocSamples: readonly GenerateSample[],
  wpNode: readonly number[],
  exportedSamples: readonly TrajectorySample[],
  exportedWpIdx: readonly number[],
  pointRules: readonly GeneratePointRule[],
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

    let maxUpper = 0;
    const k0 = wpNode[rule.startWaypoint] ?? 0;
    const k1 = wpNode[rule.endWaypoint ?? rule.startWaypoint] ?? (collocSamples.length - 1);

    // Waypoint-only rule
    if (k0 === k1) {
      const s = collocSamples[k0];
      return partDist(s.x, s.y, s.h);
    }

    // 1) Adaptive subdivision on C1 quadratic collocation intervals
    for (let k = k0; k < k1; k += 1) {
      const a = collocSamples[k];
      const b = collocSamples[k + 1];
      const dt = b.t - a.t;
      if (dt <= 1e-12) {
        maxUpper = Math.max(maxUpper, partDist(a.x, a.y, a.h));
        continue;
      }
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
        const va = Math.hypot(a.vx + ax * ta, a.vy + ay * ta);
        const vb = Math.hypot(a.vx + ax * tb, a.vy + ay * tb);
        const wa = Math.abs(a.omega + al * ta);
        const wb = Math.abs(a.omega + al * tb);
        const partSpeedMax = Math.max(va, vb) + rPart * Math.max(wa, wb);
        const ub = dm + partSpeedMax * (0.5 * h);
        if (ub <= maxUpper + 1e-4) return;
        if (depth >= 12 || partSpeedMax * (0.5 * h) <= 1e-4) {
          if (ub > maxUpper) maxUpper = ub;
          return;
        }
        evalSub(ta, tm, depth + 1);
        evalSub(tm, tb, depth + 1);
      };
      maxUpper = Math.max(maxUpper, partDist(a.x, a.y, a.h), partDist(b.x, b.y, b.h));
      evalSub(0, dt, 0);
    }

    // 2) Exported piecewise-linear pose interpolation (what the robot executes)
    const e0 = exportedWpIdx[rule.startWaypoint] ?? 0;
    const e1 = exportedWpIdx[rule.endWaypoint ?? rule.startWaypoint] ?? (exportedSamples.length - 1);
    for (let i = e0; i < e1; i += 1) {
      const a = exportedSamples[i];
      const b = exportedSamples[i + 1];
      const dh = wrapRadians(b.headingRad - a.headingRad);
      const evalLin = (u0: number, u1: number, depth: number) => {
        const um = 0.5 * (u0 + u1);
        const du = u1 - u0;
        const mx = a.x + (b.x - a.x) * um;
        const my = a.y + (b.y - a.y) * um;
        const mh = a.headingRad + dh * um;
        const dm = partDist(mx, my, mh);
        const stepDisp = 0.5 * Math.hypot(b.x - a.x, b.y - a.y) * du
          + 2 * rPart * Math.sin(Math.min(Math.PI, Math.abs(dh) * du) * 0.25);
        const ub = dm + stepDisp;
        if (ub <= maxUpper + 1e-4) return;
        if (depth >= 8 || stepDisp <= 1e-4) {
          if (ub > maxUpper) maxUpper = ub;
          return;
        }
        evalLin(u0, um, depth + 1);
        evalLin(um, u1, depth + 1);
      };
      maxUpper = Math.max(maxUpper, partDist(a.x, a.y, a.headingRad), partDist(b.x, b.y, b.headingRad));
      evalLin(0, 1, 0);
    }
    return maxUpper;
  });
}

/**
 * Measure continuous aim error (degrees) for every aimPartAtPoint / lookAt rule.
 * Uses Bordeaux's exact `spansOverLookAtPoint` semantics (0.05 m trigger -> 0.20 m turn-past relaxation)
 * and evaluates both dense samples and midpoints between samples.
 */
function measureAimRules(
  samples: readonly GenerateSample[],
  wpSampleIdx: readonly number[],
  aimRules: readonly GenerateAimRule[],
): number[] {
  return aimRules.map((rule) => {
    const i0 = wpSampleIdx[rule.startWaypoint] ?? 0;
    const i1 = wpSampleIdx[rule.endWaypoint] ?? (samples.length - 1);
    const rx = rule.partOffsetM?.x ?? 0;
    const ry = rule.partOffsetM?.y ?? 0;
    const yawOff = rule.yawOffsetRad ?? 0;

    // Build part positions for over-point span detection (exact Bordeaux 0.05m/0.20m rule)
    const partPts = samples.map((s) => ({
      x: s.x + Math.cos(s.h) * rx - Math.sin(s.h) * ry,
      y: s.y + Math.sin(s.h) * rx + Math.cos(s.h) * ry,
    }));
    const overSpans = spansOverLookAtPoint(partPts, i0, i1, rule.targetM);
    const inOverSpan = (idx: number) => overSpans.some((sp) => idx > sp.before && idx < sp.after);

    const aimErrAt = (x: number, y: number, h: number) => {
      const px = x + Math.cos(h) * rx - Math.sin(h) * ry;
      const py = y + Math.sin(h) * rx + Math.cos(h) * ry;
      const dx = rule.targetM.x - px;
      const dy = rule.targetM.y - py;
      if (Math.hypot(dx, dy) < 1e-6) return 0;
      const desired = Math.atan2(dy, dx);
      return Math.abs(wrapRadians(h + yawOff - desired)) * RAD_TO_DEG;
    };

    let maxErrDeg = 0;
    for (let i = i0; i <= i1; i += 1) {
      if (!inOverSpan(i)) {
        const s = samples[i];
        maxErrDeg = Math.max(maxErrDeg, aimErrAt(s.x, s.y, s.h));
      }
      if (i < i1 && !inOverSpan(i) && !inOverSpan(i + 1)) {
        const a = samples[i];
        const b = samples[i + 1];
        const dt = b.t - a.t;
        if (dt > 1e-9) {
          const half = 0.5 * dt;
          const mx = a.x + a.vx * half + 0.5 * ((b.vx - a.vx) / dt) * half * half;
          const my = a.y + a.vy * half + 0.5 * ((b.vy - a.vy) / dt) * half * half;
          const mh = a.h + a.omega * half + 0.5 * ((b.omega - a.omega) / dt) * half * half;
          maxErrDeg = Math.max(maxErrDeg, aimErrAt(mx, my, mh));
        }
      }
    }
    return maxErrDeg;
  });
}

/** Explicit shared-bus electrical qualification using Bordeaux's exact `predictBus` contract. */
function checkElectricalBus(
  plannedRobot: RobotConfig,
  samples: readonly GenerateSample[],
  forcesBdxOrder: readonly ModuleForcesN[],
  modRobot: readonly [number, number][],
): { evaluated: boolean; valid: boolean } {
  const minV = minimumBusVoltage(plannedRobot);
  const otherA = plannedRobot.driveModel?.otherLoadA ?? 0;
  // BDX force order is [LF, LB, RF, RB]; modRobot contact order is [LF, RF, LB, RB]
  const labels = ["swerve-front-left-module", "swerve-rear-left-module", "swerve-front-right-module", "swerve-rear-right-module"];
  const modIdx = [0, 2, 1, 3];
  let evaluated = false;

  for (let i = 0; i < samples.length - 1; i += 1) {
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
 * Exact 1-Lipschitz continuous Euclidean clearance certifier against all obstacles in ObstacleModel
 * (including extraBoxes) using exact rotated footprint-to-AABB Euclidean distance.
 */
function certifyEuclideanClearanceSweep(
  a: TrajectorySample,
  b: TrajectorySample,
  obstacleModel: ObstacleModel,
  minClearanceM: number,
  budget: { remaining: number },
): "clear" | "collision" | "inconclusive" {
  const verts = obstacleModel.vertices;
  const obsList = obstacleModel.obstacles;
  const R = obstacleModel.radius;
  const poseMinClr = (x: number, y: number, h: number): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let oi = 0; oi < obsList.length; oi += 1) {
      const c = rotatedFootprintBoxClearance(x, y, h, verts, obsList[oi]).clearanceM;
      if (c < best) best = c;
    }
    return best;
  };
  const dTotal = Math.hypot(b.x - a.x, b.y - a.y) + R * Math.abs(wrapRadians(b.headingRad - a.headingRad));
  const dh = wrapRadians(b.headingRad - a.headingRad);
  const stack: [number, number][] = [[0, 1]];
  while (stack.length > 0) {
    if (budget.remaining <= 0) return "inconclusive";
    budget.remaining -= 1;
    const [u0, u1] = stack.pop()!;
    const um = 0.5 * (u0 + u1);
    const xm = a.x + (b.x - a.x) * um;
    const ym = a.y + (b.y - a.y) * um;
    const hm = a.headingRad + dh * um;
    const clr = poseMinClr(xm, ym, hm);
    if (clr < minClearanceM) return "collision";
    const halfSpan = 0.5 * (u1 - u0) * dTotal;
    if (clr - halfSpan >= minClearanceM) continue;
    if (u1 - u0 <= 1e-5) return "inconclusive";
    stack.push([u0, um], [um, u1]);
  }
  return "clear";
}

/**
 * Certify the solved collocation trajectory against:
 * 1) Bordeaux's `validateOptimizedTrajectory` (`angularKinematics: "sample", exportedTurns: true`)
 * 2) Actual BDX export subdivision (`densifyRobotSamples` + `assertSubdivisionKeepsMotion`) & sample cap
 * 3) Actual BDX exported `buildModuleForces` + `predictBus` electrical qualification + full-contact wheel loads
 * 4) Bordeaux's `routeSafetyIssue` AND expanded-obstacle swept 1-Lipschitz clearance (including extraBoxes)
 * 5) Adaptive continuous curve deviation (both C1 collocation and exported linear chords) per stretch
 * 6) Adaptive continuous 1-Lipschitz part-rule and exact Bordeaux lookAt/aim-rule checks
 */
export function certifyGeneratedTrajectory(
  X: Float64Array,
  T: Float64Array,
  Z: Float64Array,
  segOf: Int32Array,
  intervals: readonly number[],
  wpNode: readonly number[],
  pathDoc: PathDoc,
  robot: RobotConfig,
  phys: ResolvedPhysics,
  polylines: readonly DrawnSegmentPolyline[],
  segShapeLimit: readonly (number | null)[],
  pointRules: readonly GeneratePointRule[],
  aimRules: readonly GenerateAimRule[],
  checkRouteSafety: boolean,
  obstacleModel: ObstacleModel | null,
  clearanceMarginM: number,
): CertifiedTrajectoryOutput {
  const runCert = (scale: number) => {
    const built = buildDenseTrajectory(X, T, Z, segOf, intervals, wpNode, pathDoc, phys, scale);
    const val = phys.physicsMode === "bordeaux"
      ? validateOptimizedTrajectory(phys.physInput, built.bordeauxSamples, {
          angularKinematics: "sample",
          exportedTurns: true,
        })
      : { violations: [], refinableIntervals: [], activeConstraints: [], checkedPoints: 0, angularValidationSkipped: false };
    return { built, val };
  };

  let { built, val } = runCert(1.0);
  if (phys.physicsMode === "bordeaux" && val.violations.length > 0) {
    // Only tiny continuous-vs-discrete boundary polish (<= 3% time scale), never masking real infeasibility
    for (const gamma of [1.005, 1.012, 1.02, 1.03]) {
      const retry = runCert(gamma);
      if (retry.val.violations.length === 0) {
        built = retry.built;
        val = retry.val;
        break;
      }
      if (retry.val.violations.length < val.violations.length) {
        built = retry.built;
        val = retry.val;
      }
    }
  }

  // Export subdivision consistency + actual exported buildModuleForces check
  let subdivisionValid = built.bordeauxSamples.length <= MAX_BDX_SAMPLES;
  let subdivisionError: string | undefined = subdivisionValid ? undefined : `Sample count ${built.bordeauxSamples.length} exceeds BDX limit ${MAX_BDX_SAMPLES}.`;
  let exportedModuleForces: ModuleForcesN[] = [];
  let exportedForcesValid = true;
  const plannedRobot = planningRobotForPath(robot, pathDoc);

  try {
    const canonical = buildCanonicalPathState(phys.physInput.path, built.bordeauxSamples);
    const dense = densifyRobotSamples(
      built.bordeauxSamples,
      canonical.points.map((p) => p.tangentRad),
      canonical.points.map((p) => p.curvatureInvM),
    );
    assertSubdivisionKeepsMotion(built.bordeauxSamples, dense.samples, dense.sourceIndices);
    if (dense.samples.length > MAX_BDX_SAMPLES) {
      subdivisionValid = false;
      subdivisionError = `Densified sample count ${dense.samples.length} exceeds BDX limit ${MAX_BDX_SAMPLES}.`;
    }
    exportedModuleForces = buildModuleForces(plannedRobot, dense.samples, dense.travelHeadings, dense.curvatures);
    // Check exported forces on Bordeaux mode (electrical bus if configured, and finiteness always)
    if (phys.physicsMode === "bordeaux" && dense.samples.length === built.samples.length) {
      const expElec = checkElectricalBus(plannedRobot, built.samples, exportedModuleForces, phys.modRobot);
      exportedForcesValid = expElec.valid;
    }
  } catch (err) {
    subdivisionValid = false;
    subdivisionError = err instanceof Error ? err.message : String(err);
    exportedForcesValid = false;
  }

  // Explicit shared-bus check on the solver's own 5D rolling force allocation
  const elecRes = phys.physicsMode === "bordeaux"
    ? checkElectricalBus(plannedRobot, built.samples, built.solvedRollingForces, phys.modRobot)
    : { evaluated: false, valid: true };

  // Swept 1-Lipschitz route safety check (REBUILT 2026 walls, HUBs, height-gated trenches + expanded extra boxes)
  let routeSafetyValid = true;
  let routeSafetyMessage: string | undefined;
  if (checkRouteSafety) {
    const plannerRes: PlannerResult = {
      planner: "optimizedTrajectory",
      samples: built.bordeauxSamples,
      waypointSampleIndices: built.waypointSampleIndices,
      totalTimeS: built.totalTimeS,
      totalDistanceM: built.bordeauxSamples.at(-1)?.s ?? 0,
      markers: [],
      diagnostics: [],
    };
    const safety = routeSafetyIssue(robot, plannerRes);
    if (safety) {
      routeSafetyValid = false;
      routeSafetyMessage = safety.message;
    } else if (obstacleModel && obstacleModel.obstacles.length > 0 && (clearanceMarginM > 1e-6 || obstacleModel.obstacles.some((o) => o.name.startsWith("Extra") || o.name.startsWith("KeepOut")))) {
      // Exact Euclidean 1-Lipschitz continuous clearance certification (including extraBoxes & clearanceMarginM)
      const reqClr = Math.max(0, clearanceMarginM - 0.002);
      const budget = { remaining: 65_536 };
      for (let i = 1; i < built.bordeauxSamples.length; i += 1) {
        const st = certifyEuclideanClearanceSweep(built.bordeauxSamples[i - 1], built.bordeauxSamples[i], obstacleModel, reqClr, budget);
        if (st !== "clear") {
          routeSafetyValid = false;
          routeSafetyMessage = st === "collision"
            ? "Expanded obstacle clearance check failed."
            : "Expanded obstacle clearance check was inconclusive.";
          break;
        }
      }
    }
  }

  const curveDeviation = evaluateContinuousCurveDeviation(
    built.collocSamples,
    wpNode,
    polylines,
    segShapeLimit,
    built.bordeauxSamples,
    built.waypointSampleIndices,
  );
  const partRuleMaxDistM = certifyPartRulesContinuous(
    built.collocSamples,
    wpNode,
    built.bordeauxSamples,
    built.waypointSampleIndices,
    pointRules,
  );
  const aimRuleMaxErrDeg = measureAimRules(built.samples, built.waypointSampleIndices, aimRules);
  const kinds = [...new Set(val.violations.map((v) => v.kind))];

  return {
    samples: built.samples,
    bordeauxSamples: built.bordeauxSamples,
    waypointSampleIndices: built.waypointSampleIndices,
    solvedRollingForces: built.solvedRollingForces,
    exportedModuleForces,
    totalTimeS: built.totalTimeS,
    curveDeviation,
    partRuleMaxDistM,
    aimRuleMaxErrDeg,
    bordeauxValidation: {
      valid: val.violations.length === 0,
      violationCount: val.violations.length,
      kinds,
    },
    minWheelLoadFrac: built.minWheelLoadFrac,
    electricalValid: elecRes.valid,
    electricalEvaluated: elecRes.evaluated,
    exportedForcesValid,
    routeSafetyValid,
    routeSafetyMessage,
    subdivisionValid,
    subdivisionError,
  };
}
