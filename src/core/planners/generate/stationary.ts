import { minimumBusVoltage } from "../../electricalPower";
import { exportedInvocation } from "../../markerCommands";
import { wrapRadians } from "../../math/angles";
import { peakMechanismCurrent, robotHardLimits } from "../../robotLimits";
import type {
  BdxMarker,
  PathDoc,
  PlannerResult,
  PlannerStationaryAction,
  RobotConfig,
  TrajectorySample,
  ValidationIssue,
} from "../../types";
import {
  evaluateDrivetrainForces,
  evaluateDrivetrainKinematics,
  evaluateDrivetrainPower,
} from "../drivetrainProjection";
import { MAX_TRAJECTORY_SAMPLES } from "../limits";
import {
  activeAngularLimits,
  applyStationaryActions,
  waypointTurnDelta,
} from "../stationaryActions";
import type { ResolvedPhysics } from "./physics";

const DEG = Math.PI / 180;
const EPS = 1e-9;

// Bounded-jerk soft-turnaround half-stroke profile on u in [0, 1], symmetric around u = 0.5:
//   [0, U1]: constant small accel (RATIO * A_HIGH) over >= 3 ticks so 180-deg reversal ticks stay
//            well below chassis centripetal/motor/traction limits in buildCanonicalPathState & BDX export.
//   [U1, U2]: linear accel ramp RATIO*A_HIGH -> A_HIGH
//   [U2, U3]: constant A_HIGH
//   [U3, 0.5]: linear accel ramp A_HIGH -> 0 (C2 through midpoint, zero jerk spike)
const JIGGLE_U1 = 0.12;
const JIGGLE_U2 = 0.18;
const JIGGLE_U3 = 0.44;
const JIGGLE_RATIO = 0.075;

function evalJiggleHalfUnscaled(u: number): { p: number; v: number; a: number } {
  const r = JIGGLE_RATIO;
  if (u <= JIGGLE_U1) {
    return { a: r, v: r * u, p: 0.5 * r * u * u };
  }
  const v1 = r * JIGGLE_U1;
  const p1 = 0.5 * r * JIGGLE_U1 * JIGGLE_U1;
  if (u <= JIGGLE_U2) {
    const dt = u - JIGGLE_U1;
    const slope = (1 - r) / (JIGGLE_U2 - JIGGLE_U1);
    return {
      a: r + slope * dt,
      v: v1 + r * dt + 0.5 * slope * dt * dt,
      p: p1 + v1 * dt + 0.5 * r * dt * dt + (slope / 6) * dt * dt * dt,
    };
  }
  const d12 = JIGGLE_U2 - JIGGLE_U1;
  const s12 = (1 - r) / d12;
  const v2 = v1 + r * d12 + 0.5 * s12 * d12 * d12;
  const p2 = p1 + v1 * d12 + 0.5 * r * d12 * d12 + (s12 / 6) * d12 * d12 * d12;
  if (u <= JIGGLE_U3) {
    const dt = u - JIGGLE_U2;
    return {
      a: 1,
      v: v2 + dt,
      p: p2 + v2 * dt + 0.5 * dt * dt,
    };
  }
  const d23 = JIGGLE_U3 - JIGGLE_U2;
  const v3 = v2 + d23;
  const p3 = p2 + v2 * d23 + 0.5 * d23 * d23;
  const dt = u - JIGGLE_U3;
  const slope = -1 / (0.5 - JIGGLE_U3);
  return {
    a: 1 + slope * dt,
    v: v3 + dt + 0.5 * slope * dt * dt,
    p: p3 + v3 * dt + 0.5 * dt * dt + (slope / 6) * dt * dt * dt,
  };
}

const JIGGLE_UNSCALED_MID = evalJiggleHalfUnscaled(0.5);
const JIGGLE_A_HIGH = 0.5 / JIGGLE_UNSCALED_MID.p;
const JIGGLE_A_LOW = JIGGLE_RATIO * JIGGLE_A_HIGH;
const JIGGLE_V_PEAK = JIGGLE_UNSCALED_MID.v * JIGGLE_A_HIGH;
const JIGGLE_J_PEAK = Math.max((1 - JIGGLE_RATIO) / (JIGGLE_U2 - JIGGLE_U1), 1 / (0.5 - JIGGLE_U3)) * JIGGLE_A_HIGH;

function evalJiggleHalfStroke(uRaw: number): { p: number; v: number; a: number } {
  const u = Math.max(0, Math.min(1, uRaw));
  if (u <= 0.5) {
    const q = evalJiggleHalfUnscaled(u);
    return { p: q.p * JIGGLE_A_HIGH, v: q.v * JIGGLE_A_HIGH, a: q.a * JIGGLE_A_HIGH };
  }
  const w = 1 - u;
  const q = evalJiggleHalfUnscaled(w);
  return { p: 1 - q.p * JIGGLE_A_HIGH, v: q.v * JIGGLE_A_HIGH, a: -q.a * JIGGLE_A_HIGH };
}

function jiggleHalfTicks(strokeDurationS: number, samplePeriodS: number): number {
  const halfDur = 0.5 * strokeDurationS;
  // At least 26 ticks per half-stroke so JIGGLE_U1 * 26 = 3.12 >= 3 ticks lie inside the low-accel turnaround zone
  return Math.max(26, Math.ceil(halfDur / Math.max(0.005, samplePeriodS) - EPS));
}

function timeAtFraction(fraction: number, samples: readonly TrajectorySample[]): number {
  if (samples.length < 2) return 0;
  const total = samples[samples.length - 1].s || 0;
  const target = Math.max(0, Math.min(1, fraction)) * total;
  if (target <= 0) return samples[0]?.t ?? 0;
  if (target >= total) return samples[samples.length - 1]?.t ?? 0;
  for (let i = 1; i < samples.length; i += 1) {
    if (samples[i].s >= target) {
      const prev = samples[i - 1];
      const curr = samples[i];
      const span = Math.max(1e-9, curr.s - prev.s);
      const u = (target - prev.s) / span;
      return prev.t + (curr.t - prev.t) * u;
    }
  }
  return samples[samples.length - 1]?.t ?? 0;
}

/**
 * Build pre-action event markers anchored on moving-path arc length (matching `profiledSpline.ts`),
 * before `applyStationaryActions` inserts turn/jiggle/wait ticks and shifts downstream marker times.
 */
export function buildPreActionMarkers(
  pathDoc: PathDoc,
  samples: readonly TrajectorySample[],
): BdxMarker[] {
  const length = samples[samples.length - 1]?.s ?? 0;
  return (pathDoc.markers || []).map((marker, index) => {
    const fraction = marker.anchor === "dist" && length > 1e-9
      ? Math.max(0, Math.min(1, (marker.d ?? marker.f * length) / length))
      : marker.f;
    return {
      id: marker.id ?? `${pathDoc.id}:event:${index}`,
      name: marker.name,
      command: marker.cmd ?? null,
      ...(marker.invocation ? { invocation: exportedInvocation(marker.invocation) } : {}),
      group: marker.group ?? null,
      timeS: timeAtFraction(fraction, samples),
      fraction,
    };
  });
}

export interface JiggleActionSpan {
  waypointIndex: number;
  startIdx: number;
  endIdx: number;
  distanceM: number;
  strokes: number;
  strokeDurationS: number;
  startDeg: number;
  stepDeg: number;
  jiggleHeadingRad: number;
  fraction: number;
}

export interface StationaryApplicationResult {
  plannerResult: PlannerResult;
  movingDistanceM: number;
  executedDistanceM: number;
  /** Arrival sample index of each waypoint BEFORE any stationary actions at that waypoint. */
  wpArrivalIndices: number[];
  /** Last sample index of each waypoint AFTER all stationary actions (turn/jiggle/wait) at that waypoint. */
  wpActionEndIndices: number[];
  /**
   * Last sample index covered by a single-waypoint pose rule (`KeepPartNearPoint` / `AimPartAtPoint`):
   * equals `wpActionEndIndices[w]` when only a pure `wait` hold occurs at `w`, or `wpArrivalIndices[w]`
   * when a subsequent `turnInPlace` or `jiggle` intentionally moves away from the arrival pose.
   */
  wpArrivalOrWaitEndIndices: number[];
  jiggleSpans: JiggleActionSpan[];
  /** Exact worst wheel normal load fraction across every jiggle stroke (1.0 when no jiggles). */
  minJiggleWheelLoadFrac: number;
  stationaryActions: PlannerStationaryAction[];
  markers: BdxMarker[];
  diagnostics: ValidationIssue[];
  errorMessage?: string;
}

/**
 * Compute exact minimum wheel normal load fraction across all strokes of a jiggle action
 * under the soft-turnaround jiggle peak acceleration `aPeak = 4 * JIGGLE_A_HIGH * d / T^2`.
 */
export function computeJiggleMinWheelLoadFrac(
  distanceM: number,
  strokeDurationS: number,
  strokes: number,
  startDeg: number,
  stepDeg: number,
  phys: ResolvedPhysics,
): number {
  if (!phys.hasLoadTransfer || strokeDurationS <= EPS) return 1.0;
  const halfDur = 0.5 * strokeDurationS;
  const aPeak = (JIGGLE_A_HIGH * distanceM) / (halfDur * halfDur);
  let minFrac = 1.0;
  for (let st = 0; st < strokes; st += 1) {
    const rel = (startDeg + stepDeg * st) * DEG;
    const c = Math.cos(rel);
    const s = Math.sin(rel);
    for (let m = 0; m < 4; m += 1) {
      const shift = phys.mass * aPeak * Math.abs(phys.cxM[m] * c + phys.cyM[m] * s);
      const frac = 1.0 - shift;
      if (frac < minFrac) minFrac = frac;
    }
  }
  return minFrac;
}

/**
 * Check whether a jiggle stroke duration satisfies Bordeaux kinematics, traction/motor forces,
 * shared electrical bus, lateral/linear ceilings, optional hard jerk limits, and full-contact
 * wheel loads (`>= minLoadFrac`).
 */
export function isJiggleStrokePhysicallyFeasible(
  distanceM: number,
  strokeDurationS: number,
  strokes: number,
  startDeg: number,
  stepDeg: number,
  jiggleHeadingRad: number,
  plannedRobot: RobotConfig,
  phys: ResolvedPhysics,
  minLoadFrac = 0.03,
  safetyScale = 1.0,
): { feasible: boolean; minLoadFrac: number; violation?: string } {
  if (!(strokeDurationS > EPS)) {
    return { feasible: false, minLoadFrac: 0, violation: "Jiggle stroke duration must be positive." };
  }
  const halfDur = 0.5 * strokeDurationS;
  const vPeak = (JIGGLE_V_PEAK * distanceM) / halfDur;
  const aPeak = (JIGGLE_A_HIGH * distanceM) / (halfDur * halfDur);

  const loadFrac = computeJiggleMinWheelLoadFrac(distanceM, strokeDurationS, strokes, startDeg, stepDeg, phys);
  if (phys.hasLoadTransfer && loadFrac < minLoadFrac) {
    return {
      feasible: false,
      minLoadFrac: loadFrac,
      violation: `Jiggle stroke wheel load fraction ${(loadFrac * 100).toFixed(2)}% < ${(minLoadFrac * 100).toFixed(1)}%.`,
    };
  }

  const c = phys.physInput.path.constraints;
  const hardLimits = robotHardLimits(plannedRobot);
  const lateralLimit = (c.maxCentripetalAccel ?? c.maxAccel) * safetyScale;
  const linVelLim = Math.min(c.maxVel, plannedRobot.maxSpeed) * safetyScale;
  const linAccLim = c.maxAccel * safetyScale;
  const linDecLim = (c.maxDecel ?? c.maxAccel) * safetyScale;

  if (vPeak > linVelLim + 1e-4) {
    return { feasible: false, minLoadFrac: loadFrac, violation: `Jiggle velocity ${vPeak.toFixed(3)} exceeds ${linVelLim.toFixed(3)}.` };
  }
  if (aPeak > linDecLim + 2e-3 || aPeak > lateralLimit + 2e-3) {
    return { feasible: false, minLoadFrac: loadFrac, violation: `Jiggle acceleration ${aPeak.toFixed(3)} exceeds chassis limit.` };
  }
  if (phys.hardMaxJerkMps3 > 0) {
    const jPeak = (JIGGLE_J_PEAK * distanceM) / (halfDur * halfDur * halfDur);
    const halfTicksEst = jiggleHalfTicks(strokeDurationS, 0.01);
    const dtTick = halfDur / halfTicksEst;
    const jStep = ((JIGGLE_A_LOW * distanceM) / (halfDur * halfDur)) / Math.max(EPS, dtTick);
    const jerkLim = phys.hardMaxJerkMps3 * (safetyScale < 1 ? 0.85 : 0.98);
    if (Math.max(jPeak, jStep) > jerkLim) {
      return {
        feasible: false,
        minLoadFrac: loadFrac,
        violation: `Jiggle jerk ${Math.max(jPeak, jStep).toFixed(2)} exceeds maxJerk ${phys.hardMaxJerkMps3.toFixed(2)}.`,
      };
    }
  }
  const freeSpeed = Math.max(EPS, plannedRobot.maxSpeed);
  const motorAcc = hardLimits?.motorAccelMps2 ?? c.maxAccel;
  const backEmfCap = Math.min(linAccLim, motorAcc * Math.max(0, 1 - vPeak / freeSpeed) * safetyScale);
  if (aPeak > backEmfCap + 2e-3) {
    return { feasible: false, minLoadFrac: loadFrac, violation: `Jiggle acceleration ${aPeak.toFixed(3)} exceeds back-EMF cap ${backEmfCap.toFixed(3)}.` };
  }

  const mechCurrent = plannedRobot.driveModel ? peakMechanismCurrent(plannedRobot.driveModel) : 0;
  const minBusV = minimumBusVoltage(plannedRobot);
  for (let st = 0; st < strokes; st += 1) {
    const angle = jiggleHeadingRad + (startDeg + stepDeg * st) * DEG;
    const tx = Math.cos(angle);
    const ty = Math.sin(angle);
    const point = {
      headingRad: jiggleHeadingRad,
      tangentX: tx,
      tangentY: ty,
      normalX: -ty,
      normalY: tx,
      curvatureInvM: 0,
      headingDerivativeRadPerM: 0,
      headingSecondDerivativeRadPerM2: 0,
    };
    for (const [vTest, aTest] of [
      [vPeak, aPeak],
      [vPeak, -aPeak],
      [0, aPeak],
      [0, -aPeak],
    ] as const) {
      const kin = evaluateDrivetrainKinematics(point, plannedRobot, vTest, aTest, 0, 0, hardLimits);
      for (const m of kin) {
        if (m.speedMps > plannedRobot.maxSpeed * safetyScale + 1e-3) {
          return { feasible: false, minLoadFrac: loadFrac, violation: `Jiggle ${m.label} speed exceeded.` };
        }
      }
      const forces = evaluateDrivetrainForces(point, plannedRobot, vTest, aTest, 0, 0, hardLimits);
      for (const m of forces) {
        const tracLim = m.tractionForceLimitN * safetyScale + Math.max(0.05, m.tractionForceLimitN * 0.04);
        const motLim = m.motorForceLimitN * safetyScale + Math.max(0.05, m.motorForceScaleN * 0.04);
        if (m.requiredForceN > tracLim) {
          return { feasible: false, minLoadFrac: loadFrac, violation: `Jiggle ${m.label} traction force exceeded.` };
        }
        if (m.requiredMotorForceN > motLim) {
          return { feasible: false, minLoadFrac: loadFrac, violation: `Jiggle ${m.label} motor force exceeded.` };
        }
      }
      const power = evaluateDrivetrainPower(point, plannedRobot, vTest, aTest, 0, 0, mechCurrent, forces, kin);
      if (power) {
        const util = Math.max(
          power.voltageUtilization,
          power.currentUtilization,
          minBusV / Math.max(0.01, power.busVoltageV),
        );
        if (util > (safetyScale < 1 ? 0.99 : 1.01)) {
          return { feasible: false, minLoadFrac: loadFrac, violation: `Jiggle electrical bus utilization ${util.toFixed(3)} exceeded.` };
        }
      }
    }
  }
  return { feasible: true, minLoadFrac: loadFrac };
}

function findSafeJiggleStrokeTimeS(
  requestedS: number,
  distanceM: number,
  strokes: number,
  startDeg: number,
  stepDeg: number,
  jiggleHeadingRad: number,
  plannedRobot: RobotConfig,
  phys: ResolvedPhysics,
): number {
  const minLoadTarget = phys.hasLoadTransfer ? 0.045 : 0;
  const check = (t: number) =>
    isJiggleStrokePhysicallyFeasible(
      distanceM, t, strokes, startDeg, stepDeg, jiggleHeadingRad, plannedRobot, phys, minLoadTarget, 0.97,
    ).feasible;
  if (check(requestedS)) return requestedS;
  let lo = requestedS;
  let hi = Math.max(requestedS, 0.2);
  while (hi < 20.0 && !check(hi)) hi *= 1.5;
  if (!check(hi)) return hi;
  for (let iter = 0; iter < 32; iter += 1) {
    const mid = 0.5 * (lo + hi);
    if (check(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

function minQuinticTurnDuration(deltaRad: number, limits: { velocity: number; acceleration: number; jerk: number }): number {
  const dist = Math.abs(deltaRad);
  if (dist < EPS) return 0;
  return Math.max(
    (dist * 1.875) / Math.max(EPS, limits.velocity),
    Math.sqrt((dist * 5.77351) / Math.max(EPS, limits.acceleration)),
    limits.jerk > EPS ? Math.cbrt((dist * 60) / limits.jerk) : 0,
  );
}

/**
 * Apply Bordeaux's canonical `applyStationaryActions` post-pass using resolved physical limits:
 * - Preserves non-stopped start angular velocity when waypoint 0 has no stationary action.
 * - Preserves exact solved arrival heading into `turnInPlace` at `w > 0` instead of pulling
 *   the preceding moving sample's heading, regenerating smooth quintic turn ticks cleanly.
 * - Computes load-transfer, traction, motor, and shared-bus safe jiggle stroke timing.
 * - Computes exact 1-to-1 executed arc length `s` from pre-action moving progress + cumulative
 *   jiggle distance (no heuristic drop recovery), and exposes distinct `wpArrivalIndices`,
 *   `wpActionEndIndices`, and `wpArrivalOrWaitEndIndices`.
 */
export function applyGenerateStationaryActions(
  pathDoc: PathDoc,
  preActionSamples: TrajectorySample[],
  preActionWpIndices: number[],
  plannedRobot: RobotConfig,
  phys: ResolvedPhysics,
  wpDepartureHeadings?: readonly number[],
): StationaryApplicationResult {
  const movingDistanceM = preActionSamples[preActionSamples.length - 1]?.s ?? 0;
  const preTimeS = preActionSamples[preActionSamples.length - 1]?.t ?? 0;
  const preMarkers = buildPreActionMarkers(pathDoc, preActionSamples);
  const wpCount = pathDoc.waypoints.length;
  const preResult: PlannerResult = {
    planner: "optimizedTrajectory",
    totalTimeS: preTimeS,
    totalDistanceM: movingDistanceM,
    samples: preActionSamples,
    waypointSampleIndices: preActionWpIndices.slice(),
    markers: preMarkers,
    diagnostics: [],
  };

  // Build resolved-limits effective PathDoc so turnInPlace & jiggle obey physical ceilings & load transfer
  const resolvedC = phys.physInput.path.constraints;
  const effConstraints = phys.physicsMode === "bordeaux"
    ? {
        ...resolvedC,
        maxVel: Math.min(resolvedC.maxVel, phys.vLim),
        maxAccel: Math.min(resolvedC.maxAccel, phys.aLim, phys.aTanPosLim),
        maxDecel: Math.min(resolvedC.maxDecel ?? resolvedC.maxAccel, phys.aLim, phys.aTanNegLim),
        maxAngVel: Math.min(resolvedC.maxAngVel, phys.wLim / DEG),
        maxAngAccel: Math.min(resolvedC.maxAngAccel, phys.alphaLim / DEG),
        maxAngDecel: Math.min(resolvedC.maxAngDecel ?? resolvedC.maxAngAccel, phys.alphaLim / DEG),
      }
    : resolvedC;

  const rev = pathDoc.driveBackward ? Math.PI : 0;
  const effWaypoints = pathDoc.waypoints.map((wp, w) => {
    if (!wp.jiggle || phys.physicsMode !== "bordeaux") return wp;
    const arrSample = preActionSamples[preActionWpIndices[w] ?? 0];
    const jiggleHeading = wp.turnInPlace
      ? wp.turnInPlace.headingDeg * DEG + rev
      : (arrSample?.headingRad ?? wp.theta * DEG + rev);
    const safeStrokeS = findSafeJiggleStrokeTimeS(
      wp.jiggle.strokeTimeS,
      wp.jiggle.distanceM,
      wp.jiggle.strokes,
      wp.jiggle.startDeg,
      wp.jiggle.stepDeg,
      jiggleHeading,
      plannedRobot,
      phys,
    );
    return safeStrokeS > wp.jiggle.strokeTimeS + 1e-6
      ? { ...wp, jiggle: { ...wp.jiggle, strokeTimeS: safeStrokeS } }
      : wp;
  });

  const effectivePathDoc: PathDoc = {
    ...phys.physInput.path,
    constraints: effConstraints,
    waypoints: effWaypoints,
  };

  try {
    const finalResult = applyStationaryActions(effectivePathDoc, preResult, plannedRobot);
    const rawSamples = finalResult.samples.slice();
    const wpArrivalIndices = (finalResult.waypointSampleIndices ?? preActionWpIndices).slice();
    const insertedAt = new Array<number>(wpCount).fill(0);
    const wpActionEndIndices = new Array<number>(wpCount).fill(0);
    for (let w = 0; w < wpCount; w += 1) {
      const ins = w + 1 < wpCount
        ? (wpArrivalIndices[w + 1] - wpArrivalIndices[w]) - (preActionWpIndices[w + 1] - preActionWpIndices[w])
        : (rawSamples.length - 1 - wpArrivalIndices[w]) - (preActionSamples.length - 1 - preActionWpIndices[w]);
      insertedAt[w] = Math.max(0, ins);
      wpActionEndIndices[w] = wpArrivalIndices[w] + insertedAt[w];
    }

    const samples = rawSamples.map((s) => ({ ...s }));
    const stationaryActions = (finalResult.stationaryActions ?? []).map((a) => ({ ...a }));
    const markers = finalResult.markers.map((m) => ({ ...m }));

    // 1) Preserve solved starting angular velocity when waypoint 0 is non-stopped and has no action
    if (
      insertedAt[0] === 0
      && preActionSamples.length > 0
      && preActionSamples[0].velocityMps > 1e-6
      && samples.length > 0
    ) {
      samples[0].angularVelocityRadps = preActionSamples[0].angularVelocityRadps;
    }

    // 2) Restore exact solved arrival/departure headings across both explicit `turnInPlace` (at w > 0)
    //    and implicit stationary heading transitions (law changes / tangent corners):
    //    - `applyStationaryActions` reads `previous.headingRad` for `turnInPlace` at w > 0 (drifting
    //      arrival heading by one tick) and reads `samples[movingIndex].headingRad` for implicit turns
    //      (which is at `t_wp + dtSub`, drifting the target heading by `0.5 * alpha * dtSub^2` and
    //      triggering spurious micro-turns when solved arrival and departure headings are actually equal).
    for (let w = 1; w < wpCount; w += 1) {
      const wp = effectivePathDoc.waypoints[w];
      if (insertedAt[w] === 0) continue;
      const turnIdx = stationaryActions.findIndex((a) => a.waypointIndex === w && a.kind === "turn");
      if (turnIdx < 0) continue;
      const turnAct = stationaryActions[turnIdx];
      const arrIdx = wpArrivalIndices[w];
      const endActIdx = wpActionEndIndices[w];
      const truePreH = preActionSamples[preActionWpIndices[w]].headingRad;
      const prevH = samples[Math.max(0, arrIdx - 1)].headingRad;
      const trueStartH = prevH + wrapRadians(truePreH - prevH);
      const isExplicitTurn = Boolean(wp.turnInPlace);
      const targetH = isExplicitTurn
        ? wp.turnInPlace!.headingDeg * DEG + rev
        : (wpDepartureHeadings?.[w] ?? trueStartH);
      // Always use Bordeaux's canonical waypointTurnDelta so implicitHalfTurnClockwise is preserved too
      const delta = waypointTurnDelta(wp, trueStartH, targetH);

      // Locate exact slice of turn ticks (arrIdx + 1 .. turnEndIdx)
      let turnEndIdx = arrIdx;
      while (turnEndIdx + 1 <= endActIdx && samples[turnEndIdx + 1].t <= turnAct.endTimeS + 1e-6) {
        turnEndIdx += 1;
      }
      const turnTicks = turnEndIdx - arrIdx;
      if (turnTicks <= 0) continue;

      const curDur = samples[turnEndIdx].t - samples[arrIdx].t;

      // Strip spurious implicit turn when solved arrival and departure headings already agree
      if (!isExplicitTurn && Math.abs(delta) < 1e-4) {
        const origTurnEnd = turnAct.endTimeS;
        samples.splice(arrIdx + 1, turnTicks);
        rawSamples.splice(arrIdx + 1, turnTicks);
        for (let i = arrIdx + 1; i < samples.length; i += 1) {
          samples[i].t -= curDur;
        }
        stationaryActions.splice(turnIdx, 1);
        for (const a of stationaryActions) {
          if (a.startTimeS >= origTurnEnd - 1e-6) {
            a.startTimeS -= curDur;
            a.endTimeS -= curDur;
          }
        }
        for (const mk of markers) {
          if (mk.timeS >= origTurnEnd - 1e-6) mk.timeS -= curDur;
        }
        insertedAt[w] -= turnTicks;
        wpActionEndIndices[w] -= turnTicks;
        for (let u = w + 1; u < wpCount; u += 1) {
          wpArrivalIndices[u] -= turnTicks;
          wpActionEndIndices[u] -= turnTicks;
        }
        samples[arrIdx].headingRad = trueStartH;
        samples[arrIdx].angularVelocityRadps = 0;
        for (let i = arrIdx + 1; i < samples.length; i += 1) {
          const before = samples[i - 1];
          samples[i].headingRad = before.headingRad + wrapRadians(samples[i].headingRad - before.headingRad);
        }
        continue;
      }

      const limits = activeAngularLimits(effectivePathDoc, samples[arrIdx].f, w, movingDistanceM);
      const reqDur = minQuinticTurnDuration(delta, limits);
      const turnDur = Math.max(curDur, reqDur);
      const dtExtra = turnDur - curDur;
      if (dtExtra > 1e-7) {
        const dtTick = turnDur / turnTicks;
        for (let tick = 1; tick <= turnTicks; tick += 1) {
          samples[arrIdx + tick].t = samples[arrIdx].t + tick * dtTick;
        }
        for (let i = turnEndIdx + 1; i < samples.length; i += 1) {
          samples[i].t += dtExtra;
        }
        const origTurnEnd = turnAct.endTimeS;
        turnAct.endTimeS += dtExtra;
        for (const a of stationaryActions) {
          if (a === turnAct) continue;
          if (a.startTimeS >= origTurnEnd - 1e-6) {
            a.startTimeS += dtExtra;
            a.endTimeS += dtExtra;
          }
        }
        for (const mk of markers) {
          if (mk.timeS >= origTurnEnd - 1e-6) mk.timeS += dtExtra;
        }
      }

      samples[arrIdx].headingRad = trueStartH;
      samples[arrIdx].angularVelocityRadps = 0;
      for (let tick = 1; tick <= turnTicks; tick += 1) {
        const u = tick / turnTicks;
        const progress = 10 * u ** 3 - 15 * u ** 4 + 6 * u ** 5;
        samples[arrIdx + tick].headingRad = trueStartH + delta * progress;
        samples[arrIdx + tick].angularVelocityRadps =
          (delta * (30 * u ** 2 - 60 * u ** 3 + 30 * u ** 4)) / Math.max(EPS, turnDur);
      }
      // Keep subsequent headings continuously unwrapped across the repaired turn end
      for (let i = turnEndIdx + 1; i < samples.length; i += 1) {
        const before = samples[i - 1];
        samples[i].headingRad = before.headingRad + wrapRadians(samples[i].headingRad - before.headingRad);
      }
    }

    // 2b) Rewrite every jiggle action with the bounded-jerk soft-turnaround half-stroke profile
    //     so every exported tick — including 180-deg turnarounds — passes unfiltered Bordeaux
    //     validation and exported BDX motor/traction/electrical force checks without exemptions.
    let basePeriod = 0.015;
    for (let i = 1; i < preActionSamples.length; i += 1) {
      const dt = preActionSamples[i].t - preActionSamples[i - 1].t;
      if (dt > EPS && dt < basePeriod) basePeriod = dt;
    }
    basePeriod = Math.max(0.008, Math.min(0.02, basePeriod));

    for (let w = 0; w < wpCount; w += 1) {
      const wpJiggle = effectivePathDoc.waypoints[w].jiggle;
      if (!wpJiggle || insertedAt[w] === 0) continue;
      const jAct = stationaryActions.find((a) => a.waypointIndex === w && a.kind === "jiggle");
      if (!jAct) continue;

      const arrIdx = wpArrivalIndices[w];
      const endActIdx = wpActionEndIndices[w];
      const turnAct = stationaryActions.find((a) => a.waypointIndex === w && a.kind === "turn");
      // Locate original jiggle tick range [jStartIdx .. jEndIdx]
      let jAnchorIdx = arrIdx;
      if (turnAct) {
        while (jAnchorIdx + 1 <= endActIdx && samples[jAnchorIdx + 1].t <= turnAct.endTimeS + 1e-6) {
          jAnchorIdx += 1;
        }
      }
      let jEndIdx = jAnchorIdx;
      while (jEndIdx + 1 <= endActIdx && samples[jEndIdx + 1].t <= jAct.endTimeS + 1e-6) {
        jEndIdx += 1;
      }
      const origTicks = jEndIdx - jAnchorIdx;
      if (origTicks <= 0) continue;

      const anchor = samples[jAnchorIdx];
      const jHead = anchor.headingRad;
      const origStart = jAct.startTimeS;
      const origEnd = jAct.endTimeS;
      const origDur = origEnd - origStart;
      const strokeDur = Math.max(
        wpJiggle.strokeTimeS,
        jAct.strokeDurationS ?? (origDur / Math.max(1, wpJiggle.strokes)),
      );
      const halfDur = 0.5 * strokeDur;
      const halfTicks = jiggleHalfTicks(strokeDur, basePeriod);
      const newTicks = halfTicks * 2 * wpJiggle.strokes;
      if (samples.length - origTicks + newTicks > MAX_TRAJECTORY_SAMPLES) {
        throw new Error(
          `Stationary actions require ${samples.length - origTicks + newTicks} samples, exceeding the trajectory limit of ${MAX_TRAJECTORY_SAMPLES}`,
        );
      }

      const newDur = strokeDur * wpJiggle.strokes;
      const dtShift = newDur - origDur;
      const d = wpJiggle.distanceM;
      const dtTick = halfDur / halfTicks;
      const replacement: TrajectorySample[] = [];
      let tCursor = anchor.t;
      for (let stroke = 0; stroke < wpJiggle.strokes; stroke += 1) {
        const angle = jHead + (wpJiggle.startDeg + wpJiggle.stepDeg * stroke) * DEG;
        const ca = Math.cos(angle);
        const sa = Math.sin(angle);
        for (let leg = 0; leg < 2; leg += 1) {
          for (let tick = 1; tick <= halfTicks; tick += 1) {
            const u = tick / halfTicks;
            const q = evalJiggleHalfStroke(u);
            const radial = leg === 0 ? d * q.p : d * (1 - q.p);
            const vel = (d * q.v) / halfDur;
            const isFinal = stroke === wpJiggle.strokes - 1 && leg === 1 && tick === halfTicks;
            const acc = isFinal ? 0 : ((leg === 0 ? 1 : -1) * d * q.a) / (halfDur * halfDur);
            tCursor += dtTick;
            replacement.push({
              ...anchor,
              i: 0,
              t: tCursor,
              s: anchor.s + (stroke * 2 + leg) * d + d * q.p,
              f: anchor.f,
              x: anchor.x + ca * radial,
              y: anchor.y + sa * radial,
              headingRad: jHead,
              velocityMps: vel,
              accelerationMps2: acc,
              angularVelocityRadps: 0,
              curvatureInvM: 0,
            });
          }
        }
      }

      samples.splice(jAnchorIdx + 1, origTicks, ...replacement);
      rawSamples.splice(jAnchorIdx + 1, origTicks, ...replacement.map((r) => ({ ...r })));
      const tickDelta = newTicks - origTicks;
      for (let i = jAnchorIdx + 1 + newTicks; i < samples.length; i += 1) {
        samples[i].t += dtShift;
      }
      jAct.endTimeS = origStart + newDur;
      jAct.strokeDurationS = strokeDur;
      for (const a of stationaryActions) {
        if (a === jAct) continue;
        if (a.startTimeS >= origEnd - 1e-6) {
          a.startTimeS += dtShift;
          a.endTimeS += dtShift;
        }
      }
      for (const mk of markers) {
        if (mk.timeS >= origEnd - 1e-6) mk.timeS += dtShift;
      }
      insertedAt[w] += tickDelta;
      wpActionEndIndices[w] += tickDelta;
      for (let u = w + 1; u < wpCount; u += 1) {
        wpArrivalIndices[u] += tickDelta;
        wpActionEndIndices[u] += tickDelta;
      }
    }

    // 3) Compute exact 1-to-1 executed distance `s` from preActionSamples + cumulative jiggle travel
    //    and collect jiggle spans + single-waypoint arrival/wait coverage indices.
    let cumInsBefore = 0;
    let cumJiggleDist = 0;
    const jiggleSpans: JiggleActionSpan[] = [];
    const wpArrivalOrWaitEndIndices = new Array<number>(wpCount).fill(0);
    let minJiggleWheelLoadFrac = 1.0;

    for (let w = 0; w < wpCount; w += 1) {
      const moveStart = w === 0 ? 0 : wpActionEndIndices[w - 1] + 1;
      const arrIdx = wpArrivalIndices[w];
      const actEnd = wpActionEndIndices[w];

      // Moving samples up to and including arrival at waypoint w
      for (let idx = moveStart; idx <= arrIdx; idx += 1) {
        const baseIdx = idx - cumInsBefore;
        const baseS = preActionSamples[baseIdx]?.s ?? movingDistanceM;
        samples[idx].s = baseS + cumJiggleDist;
      }

      const wpActions = stationaryActions.filter((a) => a.waypointIndex === w);
      const turnAct = wpActions.find((a) => a.kind === "turn");
      const jiggleAct = wpActions.find((a) => a.kind === "jiggle");
      const hasTurnOrJiggle = Boolean(turnAct || jiggleAct);
      wpArrivalOrWaitEndIndices[w] = hasTurnOrJiggle ? arrIdx : actEnd;

      const baseArrivalS = preActionSamples[preActionWpIndices[w]]?.s ?? 0;
      const wpJiggle = effectivePathDoc.waypoints[w].jiggle;
      const jiggleAdded = jiggleAct && wpJiggle ? wpJiggle.distanceM * 2 * wpJiggle.strokes : 0;

      if (insertedAt[w] > 0) {
        let jStart = -1;
        let jEnd = -1;
        for (let idx = arrIdx + 1; idx <= actEnd; idx += 1) {
          const t = samples[idx].t;
          if (turnAct && t <= turnAct.endTimeS + 1e-6 && (!jiggleAct || t < jiggleAct.startTimeS + 1e-6)) {
            samples[idx].s = baseArrivalS + cumJiggleDist;
          } else if (jiggleAct && t >= jiggleAct.startTimeS - 1e-6 && t <= jiggleAct.endTimeS + 1e-6) {
            if (jStart < 0) jStart = idx;
            jEnd = idx;
            const anchorRawS = rawSamples[jStart - 1]?.s ?? (baseArrivalS + cumJiggleDist);
            const localTravel = Math.max(0, Math.min(jiggleAdded, rawSamples[idx].s - anchorRawS));
            samples[idx].s = baseArrivalS + cumJiggleDist + localTravel;
          } else {
            samples[idx].s = baseArrivalS + cumJiggleDist + jiggleAdded;
          }
        }
        if (jiggleAct && wpJiggle && jStart >= 0 && jEnd >= jStart) {
          const strokeDur = jiggleAct.strokeDurationS
            ?? ((jiggleAct.endTimeS - jiggleAct.startTimeS) / Math.max(1, wpJiggle.strokes));
          const jHead = samples[jStart].headingRad;
          jiggleSpans.push({
            waypointIndex: w,
            startIdx: jStart,
            endIdx: jEnd,
            distanceM: wpJiggle.distanceM,
            strokes: wpJiggle.strokes,
            strokeDurationS: strokeDur,
            startDeg: wpJiggle.startDeg,
            stepDeg: wpJiggle.stepDeg,
            jiggleHeadingRad: jHead,
            fraction: samples[arrIdx].f,
          });
          const lf = computeJiggleMinWheelLoadFrac(
            wpJiggle.distanceM,
            strokeDur,
            wpJiggle.strokes,
            wpJiggle.startDeg,
            wpJiggle.stepDeg,
            phys,
          );
          if (lf < minJiggleWheelLoadFrac) minJiggleWheelLoadFrac = lf;
        }
      }

      cumJiggleDist += jiggleAdded;
      cumInsBefore += insertedAt[w];
    }

    for (let i = 0; i < samples.length; i += 1) samples[i].i = i;
    const totalTimeS = samples[samples.length - 1]?.t ?? finalResult.totalTimeS;
    const executedDistanceM = samples[samples.length - 1]?.s ?? movingDistanceM;
    for (const mk of markers) {
      if (mk.fraction >= 1 - EPS) mk.timeS = totalTimeS;
    }

    const repairedResult: PlannerResult = {
      ...finalResult,
      totalTimeS,
      totalDistanceM: executedDistanceM,
      samples,
      waypointSampleIndices: wpArrivalIndices,
      markers,
      stationaryActions,
    };
    const errors = repairedResult.diagnostics.filter((d) => d.severity === "error");
    return {
      plannerResult: repairedResult,
      movingDistanceM,
      executedDistanceM,
      wpArrivalIndices,
      wpActionEndIndices,
      wpArrivalOrWaitEndIndices,
      jiggleSpans,
      minJiggleWheelLoadFrac,
      stationaryActions,
      markers,
      diagnostics: repairedResult.diagnostics,
      errorMessage: errors.length > 0 ? errors.map((e) => e.message).join("; ") : undefined,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const diag: ValidationIssue = {
      severity: "error",
      path: `paths.${pathDoc.name}.stationaryActions`,
      message: msg,
    };
    return {
      plannerResult: { ...preResult, diagnostics: [diag] },
      movingDistanceM,
      executedDistanceM: movingDistanceM,
      wpArrivalIndices: preActionWpIndices.slice(),
      wpActionEndIndices: preActionWpIndices.slice(),
      wpArrivalOrWaitEndIndices: preActionWpIndices.slice(),
      jiggleSpans: [],
      minJiggleWheelLoadFrac: 1.0,
      stationaryActions: [],
      markers: preMarkers,
      diagnostics: [diag],
      errorMessage: msg,
    };
  }
}
