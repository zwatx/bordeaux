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
import { jigglePositions } from "../jiggle";
import { MAX_TRAJECTORY_SAMPLES } from "../limits";
import { buildCanonicalPathState, isStationaryHeadingTransition } from "../pathState";
import { activeRanges, effectiveRanges, type EffectiveRange } from "../rotationPriority";
import { nextMovingSampleIndices, waypointTurnDelta } from "../stationaryActions";
import { interpTable } from "./bisect";
import type { ResolvedPhysics } from "./physics";

const DEG = Math.PI / 180;
const EPS = 1e-9;
const BOUNDARY_DIST_TOL_M = 1e-4;

/**
 * Resolve `ConstraintRange` spans against moving distance, snapping `dist` boundaries within 0.1 mm
 * of a waypoint's moving distance so stationary actions at a zone's start or end stay covered.
 */
export function resolveMovingEffectiveRanges(
  path: PathDoc, samples: readonly TrajectorySample[], movingDistanceM: number, wpIndices: readonly number[],
): EffectiveRange[] {
  const ranges = effectiveRanges(path, samples, movingDistanceM, wpIndices);
  if (ranges.length === 0 || samples.length === 0) return ranges;
  for (let i = 0; i < ranges.length; i += 1) {
    const rg = ranges[i];
    if (rg.anchor !== "dist") continue;
    const d0 = rg.d0 ?? rg.f0 * movingDistanceM, d1 = rg.d1 ?? rg.f1 * movingDistanceM;
    const sLo = Math.min(d0, d1), sHi = Math.max(d0, d1);
    let { start, end } = rg;
    for (let w = 0; w < wpIndices.length; w += 1) {
      const smp = samples[wpIndices[w]];
      if (!smp) continue;
      const wpS = smp.f * movingDistanceM;
      if (wpS >= sLo - BOUNDARY_DIST_TOL_M && wpS <= sHi + BOUNDARY_DIST_TOL_M) {
        if (smp.f < start) start = smp.f;
        if (smp.f > end) end = smp.f;
      }
    }
    if (start !== rg.start || end !== rg.end) ranges[i] = { ...rg, start, end };
  }
  return ranges;
}

// Bounded-jerk soft-turnaround half-stroke profile on u in [0, 1], symmetric around u = 0.5:
//   [0, U1]: constant small accel (RATIO * A_HIGH) over >= 3 ticks so 180-deg reversal ticks stay
//            well below chassis centripetal/motor/traction limits in buildCanonicalPathState & BDX export.
//   [U1, U2]: linear ramp RATIO*A_HIGH -> A_HIGH; [U2, U3]: constant A_HIGH; [U3, 0.5]: ramp A_HIGH -> 0.
const JIGGLE_U1 = 0.12;
const JIGGLE_U2 = 0.18;
const JIGGLE_U3 = 0.44;
const JIGGLE_RATIO = 0.075;

function evalJiggleHalfUnscaled(u: number): { p: number; v: number; a: number } {
  const r = JIGGLE_RATIO;
  if (u <= JIGGLE_U1) return { a: r, v: r * u, p: 0.5 * r * u * u };
  const v1 = r * JIGGLE_U1, p1 = 0.5 * r * JIGGLE_U1 * JIGGLE_U1;
  if (u <= JIGGLE_U2) {
    const dt = u - JIGGLE_U1, s = (1 - r) / (JIGGLE_U2 - JIGGLE_U1);
    return { a: r + s * dt, v: v1 + r * dt + 0.5 * s * dt * dt, p: p1 + v1 * dt + 0.5 * r * dt * dt + (s / 6) * dt * dt * dt };
  }
  const d12 = JIGGLE_U2 - JIGGLE_U1, s12 = (1 - r) / d12;
  const v2 = v1 + r * d12 + 0.5 * s12 * d12 * d12;
  const p2 = p1 + v1 * d12 + 0.5 * r * d12 * d12 + (s12 / 6) * d12 * d12 * d12;
  if (u <= JIGGLE_U3) {
    const dt = u - JIGGLE_U2;
    return { a: 1, v: v2 + dt, p: p2 + v2 * dt + 0.5 * dt * dt };
  }
  const d23 = JIGGLE_U3 - JIGGLE_U2, v3 = v2 + d23, p3 = p2 + v2 * d23 + 0.5 * d23 * d23;
  const dt = u - JIGGLE_U3, s = -1 / (0.5 - JIGGLE_U3);
  return { a: 1 + s * dt, v: v3 + dt + 0.5 * s * dt * dt, p: p3 + v3 * dt + 0.5 * dt * dt + (s / 6) * dt * dt * dt };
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
  const q = evalJiggleHalfUnscaled(1 - u);
  return { p: 1 - q.p * JIGGLE_A_HIGH, v: q.v * JIGGLE_A_HIGH, a: -q.a * JIGGLE_A_HIGH };
}

/** At least 26 ticks per half-stroke so >= 3 ticks lie inside the low-accel turnaround zone `[0, JIGGLE_U1]`. */
const jiggleHalfTicks = (strokeDurationS: number, samplePeriodS: number) =>
  Math.max(26, Math.ceil((0.5 * strokeDurationS) / Math.max(0.005, samplePeriodS) - EPS));

/** Quintic turn duration respecting maxAngVel, maxAngAccel/Decel, and optional maxAngJerk. */
function minQuinticTurnDuration(deltaRad: number, limits: { velocity: number; acceleration: number; jerk: number }): number {
  const absDelta = Math.abs(deltaRad);
  if (absDelta <= EPS) return 0;
  return Math.max(
    (1.875 * absDelta) / Math.max(EPS, limits.velocity),
    Math.sqrt((5.77351 * absDelta) / Math.max(EPS, limits.acceleration)),
    limits.jerk > EPS ? Math.cbrt((60 * absDelta) / limits.jerk) : 0,
  );
}

/** Build pre-action event markers anchored on moving-path arc length (matching `profiledSpline.ts`). */
export function buildPreActionMarkers(pathDoc: PathDoc, samples: readonly TrajectorySample[]): BdxMarker[] {
  const list = pathDoc.markers || [];
  if (list.length === 0) return [];
  const length = samples[samples.length - 1]?.s ?? 0;
  const ss = samples.map((p) => p.s), ts = samples.map((p) => p.t);
  return list.map((marker, index) => {
    const fraction = marker.anchor === "dist" && length > EPS
      ? Math.max(0, Math.min(1, (marker.d ?? marker.f * length) / length))
      : marker.f;
    const targetS = Math.max(0, Math.min(1, fraction)) * length;
    return {
      id: marker.id ?? `${pathDoc.id}:event:${index}`,
      name: marker.name,
      command: marker.cmd ?? null,
      ...(marker.invocation ? { invocation: exportedInvocation(marker.invocation) } : {}),
      group: marker.group ?? null,
      timeS: samples.length >= 2 ? interpTable(ss, ts, targetS) : 0,
      fraction,
    };
  });
}

export interface StationaryApplicationResult {
  plannerResult: PlannerResult;
  movingDistanceM: number;
  executedDistanceM: number;
  wpArrivalIndices: number[];
  wpActionEndIndices: number[];
  wpArrivalOrWaitEndIndices: number[];
  minJiggleWheelLoadFrac: number;
  stationaryActions: PlannerStationaryAction[];
  markers: BdxMarker[];
  diagnostics: ValidationIssue[];
  errorMessage?: string;
}

/** Worst-case wheel normal load fraction across all strokes of a soft-turnaround jiggle action. */
export function computeJiggleMinWheelLoadFrac(
  distanceM: number, strokeDurationS: number, strokes: number, startDeg: number, stepDeg: number, phys: ResolvedPhysics,
): number {
  if (!phys.hasLoadTransfer || strokeDurationS <= EPS) return 1.0;
  const halfDur = 0.5 * strokeDurationS;
  const aPeak = (JIGGLE_A_HIGH * distanceM) / (halfDur * halfDur);
  let minFrac = 1.0;
  for (let st = 0; st < strokes; st += 1) {
    const rel = (startDeg + stepDeg * st) * DEG, c = Math.cos(rel), s = Math.sin(rel);
    for (let m = 0; m < 4; m += 1) {
      const frac = 1.0 - phys.mass * aPeak * Math.abs(phys.cxM[m] * c + phys.cyM[m] * s);
      if (frac < minFrac) minFrac = frac;
    }
  }
  return minFrac;
}

/**
 * Exact physical feasibility check for a candidate jiggle stroke duration against Bordeaux
 * kinematics, traction/motor forces, shared electrical bus, lateral/linear ceilings, optional
 * hard jerk limits, and full-contact wheel loads (`>= minLoadFrac`).
 */
export function isJiggleStrokePhysicallyFeasible(
  distanceM: number, strokeDurationS: number, strokes: number, startDeg: number, stepDeg: number,
  jiggleHeadingRad: number, plannedRobot: RobotConfig, phys: ResolvedPhysics,
  minLoadFrac = 0.03, safetyScale = 1.0,
  linearLimits?: { velocity: number; acceleration: number; deceleration: number },
): boolean {
  if (!(strokeDurationS > EPS)) return false;
  const halfDur = 0.5 * strokeDurationS;
  const vPeak = (JIGGLE_V_PEAK * distanceM) / halfDur;
  const aPeak = (JIGGLE_A_HIGH * distanceM) / (halfDur * halfDur);
  if (phys.hasLoadTransfer && computeJiggleMinWheelLoadFrac(distanceM, strokeDurationS, strokes, startDeg, stepDeg, phys) < minLoadFrac) return false;

  const c = phys.physInput.path.constraints;
  const hardLimits = robotHardLimits(plannedRobot);
  const lateralLimit = (c.maxCentripetalAccel ?? c.maxAccel) * safetyScale;
  const linVelLim = Math.min(linearLimits?.velocity ?? c.maxVel, c.maxVel, plannedRobot.maxSpeed) * safetyScale;
  const linAccLim = Math.min(linearLimits?.acceleration ?? c.maxAccel, c.maxAccel) * safetyScale;
  const linDecLim = Math.min(linearLimits?.deceleration ?? (c.maxDecel ?? c.maxAccel), c.maxDecel ?? c.maxAccel) * safetyScale;
  if (vPeak > linVelLim + 1e-4 || aPeak > linDecLim + 2e-3 || aPeak > lateralLimit + 2e-3) return false;

  if (phys.hardMaxJerkMps3 > 0) {
    const jPeak = (JIGGLE_J_PEAK * distanceM) / (halfDur * halfDur * halfDur);
    const dtTick = halfDur / jiggleHalfTicks(strokeDurationS, 0.01);
    const jStep = ((JIGGLE_A_LOW * distanceM) / (halfDur * halfDur)) / Math.max(EPS, dtTick);
    if (Math.max(jPeak, jStep) > phys.hardMaxJerkMps3 * (safetyScale < 1 ? 0.85 : 0.98)) return false;
  }

  const freeSpeed = Math.max(EPS, plannedRobot.maxSpeed);
  const motorAcc = hardLimits?.motorAccelMps2 ?? c.maxAccel;
  if (aPeak > Math.min(linAccLim, motorAcc * Math.max(0, 1 - vPeak / freeSpeed) * safetyScale) + 2e-3) return false;

  const mechCurrent = plannedRobot.driveModel ? peakMechanismCurrent(plannedRobot.driveModel) : 0;
  const minBusV = minimumBusVoltage(plannedRobot);
  for (let st = 0; st < strokes; st += 1) {
    const angle = jiggleHeadingRad + (startDeg + stepDeg * st) * DEG, tx = Math.cos(angle), ty = Math.sin(angle);
    const point = { headingRad: jiggleHeadingRad, tangentX: tx, tangentY: ty, normalX: -ty, normalY: tx, curvatureInvM: 0, headingDerivativeRadPerM: 0, headingSecondDerivativeRadPerM2: 0 };
    for (const [vTest, aTest] of [[vPeak, aPeak], [vPeak, -aPeak], [0, aPeak], [0, -aPeak]] as const) {
      const kin = evaluateDrivetrainKinematics(point, plannedRobot, vTest, aTest, 0, 0, hardLimits);
      for (const m of kin) if (m.speedMps > plannedRobot.maxSpeed * safetyScale + 1e-3) return false;
      const forces = evaluateDrivetrainForces(point, plannedRobot, vTest, aTest, 0, 0, hardLimits);
      for (const m of forces) {
        if (m.requiredForceN > m.tractionForceLimitN * safetyScale + Math.max(0.05, m.tractionForceLimitN * 0.04)) return false;
        if (m.requiredMotorForceN > m.motorForceLimitN * safetyScale + Math.max(0.05, m.motorForceScaleN * 0.04)) return false;
      }
      const power = evaluateDrivetrainPower(point, plannedRobot, vTest, aTest, 0, 0, mechCurrent, forces, kin);
      if (power && Math.max(power.voltageUtilization, power.currentUtilization, minBusV / Math.max(0.01, power.busVoltageV)) > (safetyScale < 1 ? 0.99 : 1.01)) return false;
    }
  }
  return true;
}

function findSafeJiggleStrokeTimeS(
  requestedS: number, distanceM: number, strokes: number, startDeg: number, stepDeg: number,
  jiggleHeadingRad: number, plannedRobot: RobotConfig, phys: ResolvedPhysics,
  linearLimits?: { velocity: number; acceleration: number; deceleration: number },
): number {
  const minLoadTarget = phys.hasLoadTransfer ? 0.045 : 0;
  const check = (t: number) => isJiggleStrokePhysicallyFeasible(distanceM, t, strokes, startDeg, stepDeg, jiggleHeadingRad, plannedRobot, phys, minLoadTarget, 0.97, linearLimits);
  if (check(requestedS)) return requestedS;
  let lo = requestedS, hi = Math.max(requestedS, 0.2);
  while (hi < 20.0 && !check(hi)) hi *= 1.5;
  if (!check(hi)) return hi;
  for (let iter = 0; iter < 32; iter += 1) {
    const mid = 0.5 * (lo + hi);
    if (check(mid)) hi = mid; else lo = mid;
  }
  return hi;
}

/**
 * Single-pass stationary-action application (explicit/implicit turns, soft-turnaround jiggles, waits),
 * honoring `implicitHalfTurnClockwise`, non-stopped start `omega`, physical/bus/load limits,
 * exact executed arc length `s`, and event marker time shifts.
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
  const rev = pathDoc.driveBackward ? Math.PI : 0;

  const baseResult: PlannerResult = {
    planner: "optimizedTrajectory", totalTimeS: preTimeS, totalDistanceM: movingDistanceM,
    samples: preActionSamples, waypointSampleIndices: preActionWpIndices.slice(), markers: preMarkers, diagnostics: [],
  };
  const makeEarly = (diagnostics: ValidationIssue[] = [], errorMessage?: string): StationaryApplicationResult => ({
    plannerResult: diagnostics.length > 0 ? { ...baseResult, diagnostics } : baseResult,
    movingDistanceM, executedDistanceM: movingDistanceM,
    wpArrivalIndices: preActionWpIndices.slice(), wpActionEndIndices: preActionWpIndices.slice(),
    wpArrivalOrWaitEndIndices: preActionWpIndices.slice(), minJiggleWheelLoadFrac: 1,
    stationaryActions: [], markers: preMarkers, diagnostics, errorMessage,
  });
  if (preActionSamples.length === 0) return makeEarly();

  const rc = phys.physInput.path.constraints;
  const effPath: PathDoc = {
    ...phys.physInput.path,
    waypoints: pathDoc.waypoints,
    constraints: phys.physicsMode === "bordeaux"
      ? {
          ...rc,
          maxVel: Math.min(rc.maxVel, phys.vLim),
          maxAccel: Math.min(rc.maxAccel, phys.aLim, phys.aTanPosLim),
          maxDecel: Math.min(rc.maxDecel ?? rc.maxAccel, phys.aLim, phys.aTanNegLim),
          maxAngVel: Math.min(rc.maxAngVel, phys.wLim / DEG),
          maxAngAccel: Math.min(rc.maxAngAccel, phys.alphaLim / DEG),
          maxAngDecel: Math.min(rc.maxAngDecel ?? rc.maxAngAccel, phys.alphaLim / DEG),
        }
      : {
          ...rc,
          maxVel: phys.vLim,
          maxAccel: phys.aLim,
          maxDecel: phys.aLim,
          maxAngVel: phys.wLim / DEG,
          maxAngAccel: phys.alphaLim / DEG,
          maxAngDecel: phys.alphaLim / DEG,
          maxJerk: 0,
          maxAngJerk: 0,
        },
  };

  const effRanges = phys.physicsMode === "bordeaux"
    ? resolveMovingEffectiveRanges(effPath, preActionSamples, movingDistanceM, preActionWpIndices)
    : [];
  const hasImplicitCand = pathDoc.waypoints.some((wp, w) => !wp.turnInPlace && wp.stop && w > 0 && w < wpCount - 1);
  const nextMoving = (hasImplicitCand || pathDoc.waypoints.some((wp) => wp.turnInPlace)) ? nextMovingSampleIndices(preActionSamples) : null;
  const canonState = hasImplicitCand ? buildCanonicalPathState(effPath, preActionSamples) : null;

  let minDt = Infinity;
  for (let i = 1; i < preActionSamples.length; i += 1) {
    const dt = preActionSamples[i].t - preActionSamples[i - 1].t;
    if (dt > EPS && dt < minDt) minDt = dt;
  }
  const period = Number.isFinite(minDt) ? Math.max(0.01, Math.min(0.05, minDt)) : 0.02;
  const jigglePeriod = Number.isFinite(minDt) ? Math.max(0.008, Math.min(0.02, minDt)) : 0.015;

  const diagnostics: ValidationIssue[] = [];
  interface PlannedWpAction { hasTurn: boolean; delta: number; turnTicks: number; turnDur: number; jiggleValid: boolean; jiggleStrokeDur: number; jiggleHalfTicks: number; waitDur: number; waitTicks: number; }
  const planned = new Map<number, PlannedWpAction>();
  let projectedCount = preActionSamples.length;

  for (let w = 0; w < wpCount; w += 1) {
    const wp = pathDoc.waypoints[w], boundary = preActionWpIndices[w], arrival = preActionSamples[boundary];
    const movingIdx = nextMoving && nextMoving[boundary] >= 0 ? nextMoving[boundary] : -1;

    if (wp.turnInPlace && w < wpCount - 1) {
      const target = wp.turnInPlace.headingDeg * DEG + rev;
      const outgoing = movingIdx >= 0 ? preActionSamples[movingIdx].headingRad : null;
      if (outgoing === null || Math.abs(wrapRadians(outgoing - target)) > 2 * DEG) {
        const msg = "Interior turn heading must match the outgoing segment heading";
        return makeEarly([{ severity: "error", path: `paths.${pathDoc.name}.waypoints[${w}].turnInPlace`, message: msg }], msg);
      }
    }

    const isImplicit = Boolean(!wp.turnInPlace && canonState && movingIdx >= 0 && isStationaryHeadingTransition(effPath, canonState.points, boundary, movingIdx));
    const hasTurnSpec = Boolean(wp.turnInPlace) || isImplicit;
    const waitDur = wp.stop ? Math.max(0, wp.wait ?? 0) : 0;
    if (!hasTurnSpec && !wp.jiggle && waitDur <= EPS) continue;

    const startH = arrival.headingRad;
    const rawTargetH = wp.turnInPlace ? wp.turnInPlace.headingDeg * DEG + rev : (isImplicit ? (wpDepartureHeadings?.[w] ?? preActionSamples[movingIdx].headingRad) : startH);
    let delta = hasTurnSpec ? waypointTurnDelta(wp, startH, rawTargetH) : 0;
    if (!wp.turnInPlace && wp.implicitHalfTurnClockwise && delta > 0 && Math.abs(delta - Math.PI) <= 1.0 * DEG) delta -= 2 * Math.PI;
    const emitTurn = hasTurnSpec && Math.abs(delta) >= (wp.turnInPlace ? EPS : 1e-4);
    const turnTargetH = emitTurn ? startH + delta : startH;
    let turnTicks = 0, turnDur = 0;
    if (emitTurn) {
      let angVel = effPath.constraints.maxAngVel * DEG;
      let angAcc = Math.min(effPath.constraints.maxAngAccel, effPath.constraints.maxAngDecel ?? effPath.constraints.maxAngAccel) * DEG;
      for (const rg of activeRanges(effRanges, arrival.f)) {
        if (rg.maxAngVel !== undefined && rg.maxAngVel > 0) angVel = Math.min(angVel, rg.maxAngVel * DEG);
        if (rg.maxAngAccel !== undefined && rg.maxAngAccel > 0) angAcc = Math.min(angAcc, rg.maxAngAccel * DEG);
      }
      const reqDur = minQuinticTurnDuration(delta, {
        velocity: Math.max(angVel, EPS),
        acceleration: Math.max(angAcc, EPS),
        jerk: (effPath.constraints.maxAngJerk ?? 0) * DEG,
      });
      turnTicks = Math.max(Math.abs(delta) > 1e-3 ? 10 : 1, Math.ceil(reqDur / period - EPS));
      turnDur = Math.max(reqDur, turnTicks * period);
    }

    let jiggleValid = false, jiggleStrokeDur = 0, jHalfTicks = 0;
    if (wp.jiggle) {
      if (plannedRobot.drive === "tank") {
        diagnostics.push({ severity: "error", path: `paths.${pathDoc.name}.waypoints[${w}].jiggle`, message: "Arbitrary-direction jiggle requires a swerve drivetrain" });
      } else if (!jigglePositions({ ...wp, x: arrival.x, y: arrival.y }, turnTargetH, wp.jiggle)) {
        diagnostics.push({ severity: "error", path: `paths.${pathDoc.name}.waypoints[${w}].jiggle`, message: "Jiggle directions must be unique and every stroke must stay on the field" });
      } else {
        jiggleValid = true;
        let jVel = effPath.constraints.maxVel, jAcc = effPath.constraints.maxAccel, jDec = effPath.constraints.maxDecel ?? effPath.constraints.maxAccel;
        for (const rg of activeRanges(effRanges, arrival.f)) {
          if (rg.maxVel !== undefined && rg.maxVel > 0) jVel = Math.min(jVel, rg.maxVel);
          if (rg.maxAccel !== undefined && rg.maxAccel > 0) jAcc = Math.min(jAcc, rg.maxAccel);
          if (rg.maxDecel !== undefined && rg.maxDecel > 0) jDec = Math.min(jDec, rg.maxDecel);
        }
        jiggleStrokeDur = phys.physicsMode === "bordeaux"
          ? findSafeJiggleStrokeTimeS(wp.jiggle.strokeTimeS, wp.jiggle.distanceM, wp.jiggle.strokes, wp.jiggle.startDeg, wp.jiggle.stepDeg, turnTargetH, plannedRobot, phys, { velocity: jVel, acceleration: jAcc, deceleration: jDec })
          : Math.max(
              wp.jiggle.strokeTimeS,
              (2 * JIGGLE_V_PEAK * wp.jiggle.distanceM) / Math.max(EPS, 0.98 * phys.vLim),
              2 * Math.sqrt((JIGGLE_A_HIGH * wp.jiggle.distanceM) / Math.max(EPS, 0.98 * phys.aLim)),
            );
        jHalfTicks = jiggleHalfTicks(jiggleStrokeDur, jigglePeriod);
      }
    }

    const waitTicks = waitDur > EPS ? Math.max(1, Math.ceil(waitDur / period - EPS)) : 0;
    const addCount = turnTicks + (jiggleValid ? jHalfTicks * 2 * wp.jiggle!.strokes : 0) + waitTicks;
    projectedCount += addCount;
    if (projectedCount > MAX_TRAJECTORY_SAMPLES) {
      const msg = `Stationary actions require ${projectedCount} samples, exceeding the trajectory limit of ${MAX_TRAJECTORY_SAMPLES}`;
      return makeEarly([{ severity: "error", path: `paths.${pathDoc.name}.stationaryActions`, message: msg }], msg);
    }
    if (addCount > 0 || emitTurn) {
      planned.set(w, { hasTurn: emitTurn, delta, turnTicks, turnDur, jiggleValid, jiggleStrokeDur, jiggleHalfTicks: jHalfTicks, waitDur, waitTicks });
    }
  }
  if (planned.size === 0 && diagnostics.length === 0) return makeEarly();

  // Single forward pass emitting moving samples + turns + soft-turnaround jiggles + waits
  const wpByBaseIdx = new Map<number, number[]>();
  for (let w = 0; w < wpCount; w += 1) {
    const bi = preActionWpIndices[w];
    const list = wpByBaseIdx.get(bi);
    if (list) list.push(w); else wpByBaseIdx.set(bi, [w]);
  }

  const samples: TrajectorySample[] = [];
  const wpArrivalIndices = new Array<number>(wpCount).fill(0);
  const wpActionEndIndices = new Array<number>(wpCount).fill(0);
  const wpArrivalOrWaitEndIndices = new Array<number>(wpCount).fill(0);
  const stationaryActions: PlannerStationaryAction[] = [];
  const markerOffsets: Array<{ time: number; duration: number }> = [];
  let minJiggleWheelLoadFrac = 1.0, timeOffset = 0, cumJiggleDist = 0;

  for (let bi = 0; bi < preActionSamples.length; bi += 1) {
    const src = preActionSamples[bi];
    const cur: TrajectorySample = { ...src, i: samples.length, t: src.t + timeOffset, s: src.s + cumJiggleDist };
    if (samples.length > 0) cur.headingRad = samples[samples.length - 1].headingRad + wrapRadians(cur.headingRad - samples[samples.length - 1].headingRad);
    samples.push(cur);

    const wpsHere = wpByBaseIdx.get(bi);
    if (!wpsHere) continue;
    for (const w of wpsHere) {
      const arrIdx = samples.length - 1;
      wpArrivalIndices[w] = arrIdx;
      const act = planned.get(w);
      if (!act) { wpActionEndIndices[w] = arrIdx; wpArrivalOrWaitEndIndices[w] = arrIdx; continue; }

      const wp = pathDoc.waypoints[w], arrival = samples[arrIdx], startH = arrival.headingRad;
      arrival.velocityMps = 0; arrival.accelerationMps2 = 0; arrival.angularVelocityRadps = 0;
      let tCursor = arrival.t;

      if (act.hasTurn && act.turnTicks > 0) {
        const t0 = tCursor, dtTick = act.turnDur / act.turnTicks;
        for (let tick = 1; tick <= act.turnTicks; tick += 1) {
          const u = tick / act.turnTicks;
          tCursor = t0 + tick * dtTick;
          samples.push({
            ...arrival, i: samples.length, t: tCursor, s: arrival.s,
            headingRad: startH + act.delta * (10 * u ** 3 - 15 * u ** 4 + 6 * u ** 5),
            velocityMps: 0, accelerationMps2: 0,
            angularVelocityRadps: (act.delta * (30 * u ** 2 - 60 * u ** 3 + 30 * u ** 4)) / Math.max(EPS, act.turnDur),
          });
        }
        stationaryActions.push({ kind: "turn", waypointIndex: w, fraction: arrival.f, startTimeS: t0, endTimeS: tCursor });
      }
      const postTurnH = act.hasTurn ? startH + act.delta : startH;

      if (act.jiggleValid && wp.jiggle) {
        const t0 = tCursor, d = wp.jiggle.distanceM;
        const halfDur = 0.5 * act.jiggleStrokeDur, dtTick = halfDur / act.jiggleHalfTicks, anchorS = arrival.s;
        for (let stroke = 0; stroke < wp.jiggle.strokes; stroke += 1) {
          const angle = postTurnH + (wp.jiggle.startDeg + wp.jiggle.stepDeg * stroke) * DEG;
          const ca = Math.cos(angle), sa = Math.sin(angle);
          for (let leg = 0; leg < 2; leg += 1) {
            for (let tick = 1; tick <= act.jiggleHalfTicks; tick += 1) {
              const q = evalJiggleHalfStroke(tick / act.jiggleHalfTicks);
              const radial = leg === 0 ? d * q.p : d * (1 - q.p);
              const isFinal = stroke === wp.jiggle.strokes - 1 && leg === 1 && tick === act.jiggleHalfTicks;
              tCursor += dtTick;
              samples.push({
                ...arrival, i: samples.length, t: tCursor, s: anchorS + (stroke * 2 + leg) * d + d * q.p, f: arrival.f,
                x: arrival.x + ca * radial, y: arrival.y + sa * radial, headingRad: postTurnH,
                velocityMps: (d * q.v) / halfDur,
                accelerationMps2: isFinal ? 0 : ((leg === 0 ? 1 : -1) * d * q.a) / (halfDur * halfDur),
                angularVelocityRadps: 0, curvatureInvM: 0,
              });
            }
          }
        }
        cumJiggleDist += d * 2 * wp.jiggle.strokes;
        stationaryActions.push({ kind: "jiggle", waypointIndex: w, fraction: arrival.f, startTimeS: t0, endTimeS: tCursor, strokeDurationS: act.jiggleStrokeDur });
        minJiggleWheelLoadFrac = Math.min(minJiggleWheelLoadFrac, computeJiggleMinWheelLoadFrac(d, act.jiggleStrokeDur, wp.jiggle.strokes, wp.jiggle.startDeg, wp.jiggle.stepDeg, phys));
      }

      if (act.waitTicks > 0) {
        const t0 = tCursor, tEnd = t0 + act.waitDur, waitS = samples[samples.length - 1].s;
        for (let tick = 1; tick <= act.waitTicks; tick += 1) {
          tCursor = tick === act.waitTicks ? tEnd : t0 + tick * period;
          samples.push({ ...arrival, i: samples.length, t: tCursor, s: waitS, f: arrival.f, headingRad: postTurnH, velocityMps: 0, accelerationMps2: 0, angularVelocityRadps: 0, curvatureInvM: 0 });
        }
        stationaryActions.push({ kind: "wait", waypointIndex: w, fraction: arrival.f, startTimeS: t0, endTimeS: tCursor });
      }

      const addedDur = tCursor - arrival.t;
      if (addedDur > EPS) { timeOffset += addedDur; markerOffsets.push({ time: src.t, duration: timeOffset }); }
      wpActionEndIndices[w] = samples.length - 1;
      wpArrivalOrWaitEndIndices[w] = act.hasTurn || act.jiggleValid ? arrIdx : wpActionEndIndices[w];
    }
  }

  const totalTimeS = samples[samples.length - 1]?.t ?? preTimeS;
  const executedDistanceM = samples[samples.length - 1]?.s ?? movingDistanceM;
  const markers = preMarkers.map((m) => ({ ...m }));
  for (const mk of markers) {
    let lo = 0, hi = markerOffsets.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (markerOffsets[mid].time < mk.timeS - EPS) lo = mid + 1; else hi = mid; }
    if (lo > 0) mk.timeS += markerOffsets[lo - 1].duration;
    if (mk.fraction >= 1 - EPS) mk.timeS = totalTimeS;
  }

  const errors = diagnostics.filter((d) => d.severity === "error");
  return {
    plannerResult: { ...baseResult, totalTimeS, totalDistanceM: executedDistanceM, samples, waypointSampleIndices: wpArrivalIndices, markers, diagnostics, stationaryActions },
    movingDistanceM, executedDistanceM, wpArrivalIndices, wpActionEndIndices, wpArrivalOrWaitEndIndices,
    minJiggleWheelLoadFrac, stationaryActions, markers, diagnostics,
    errorMessage: errors.length > 0 ? errors.map((e) => e.message).join("; ") : undefined,
  };
}
