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
import { activeRanges, type EffectiveRange } from "../rotationPriority";
import { nextMovingSampleIndices, waypointTurnDelta } from "../stationaryActions";
import type { ResolvedPhysics } from "./physics";

const DEG = Math.PI / 180;
const EPS = 1e-9;

export interface TimelinePoint { sampleIndex: number; timeS: number; movingDistanceM: number; executedDistanceM: number; fraction: number; }
export interface WaypointTimelineEntry {
  waypointIndex: number; x: number; y: number;
  arrival: TimelinePoint; turnEnd: TimelinePoint; jiggleEnd: TimelinePoint; waitEnd: TimelinePoint; departure: TimelinePoint;
  /** `arrival` when turn or jiggle leaves the arrival pose; otherwise `departure` (including stationary waits). */
  poseHoldEnd: TimelinePoint;
}
export interface WaypointTimeline { waypoints: WaypointTimelineEntry[]; movingDistanceM: number; executedDistanceM: number; totalTimeS: number; }
export interface ResolvedTimelineAnchor { waypointIndex: number | null; segment: number; movingDistanceM: number; fraction: number; }

/** Shared moving-distance snap tolerance (<= 0.05 mm) catching solver arc drift while leaving deliberate offsets unsnapped. */
export const waypointSnapDistM = (movingDistanceM: number): number =>
  Math.min(5e-5, Math.max(1e-6, 2.5e-5 * Math.max(0, movingDistanceM)));

/** Lightweight moving-distance timeline from cumulative segment lengths (used by pre-solve mesh construction). */
export function buildSegmentTimeline(segStartS: ArrayLike<number>): WaypointTimeline {
  const n = segStartS.length, L = n > 0 ? segStartS[n - 1] : 0;
  const waypoints: WaypointTimelineEntry[] = [];
  for (let w = 0; w < n; w += 1) {
    const s = segStartS[w], pt: TimelinePoint = { sampleIndex: w, timeS: 0, movingDistanceM: s, executedDistanceM: s, fraction: L > EPS ? s / L : (w === n - 1 ? 1 : 0) };
    waypoints.push({ waypointIndex: w, x: 0, y: 0, arrival: pt, turnEnd: pt, jiggleEnd: pt, waitEnd: pt, departure: pt, poseHoldEnd: pt });
  }
  return { waypoints, movingDistanceM: L, executedDistanceM: L, totalTimeS: 0 };
}

function buildPreActionTimeline(samples: readonly TrajectorySample[], wpIndices: readonly number[]): WaypointTimeline {
  const n = samples.length;
  if (n === 0 || wpIndices.length === 0) return { waypoints: [], movingDistanceM: 0, executedDistanceM: 0, totalTimeS: 0 };
  const movingDistanceM = samples[n - 1].s;
  const waypoints: WaypointTimelineEntry[] = wpIndices.map((rawIdx, w) => {
    const idx = Math.max(0, Math.min(n - 1, rawIdx));
    const s = samples[idx];
    const pt: TimelinePoint = { sampleIndex: idx, timeS: s.t, movingDistanceM: s.s, executedDistanceM: s.s, fraction: s.f };
    return { waypointIndex: w, x: s.x, y: s.y, arrival: pt, turnEnd: pt, jiggleEnd: pt, waitEnd: pt, departure: pt, poseHoldEnd: pt };
  });
  return { waypoints, movingDistanceM, executedDistanceM: movingDistanceM, totalTimeS: samples[n - 1].t };
}

/** Reconstruct a shared `WaypointTimeline` from any post-action trajectory (for Normal qualification and tests). */
export function buildTimelineFromTrajectory(
  pathDoc: PathDoc,
  samples: readonly TrajectorySample[],
  wpArrivalIndices: readonly number[],
  stationaryActions?: readonly PlannerStationaryAction[],
): WaypointTimeline {
  const n = samples.length, wpCount = pathDoc.waypoints.length;
  if (n === 0 || wpCount === 0) return { waypoints: [], movingDistanceM: 0, executedDistanceM: 0, totalTimeS: 0 };
  const arrIdx = new Array<number>(wpCount), depIdx = new Array<number>(wpCount);
  for (let w = 0; w < wpCount; w += 1) {
    const a = Math.max(0, Math.min(n - 1, wpArrivalIndices[w] ?? 0));
    arrIdx[w] = a;
    if (w === wpCount - 1) depIdx[w] = n - 1;
    else {
      const nextArr = Math.max(a, Math.min(n - 1, wpArrivalIndices[w + 1] ?? (n - 1)));
      let end = a;
      const f0 = samples[a].f;
      while (end + 1 < nextArr && Math.abs(samples[end + 1].f - f0) <= 1e-7) end += 1;
      depIdx[w] = end;
    }
  }
  const wpMovS = new Array<number>(wpCount).fill(0);
  for (let s = 0; s + 1 < wpCount; s += 1) {
    wpMovS[s + 1] = wpMovS[s] + Math.max(0, samples[arrIdx[s + 1]].s - samples[depIdx[s]].s);
  }
  const makePt = (idx: number, movS: number): TimelinePoint => {
    const s = samples[idx];
    return { sampleIndex: idx, timeS: s.t, movingDistanceM: movS, executedDistanceM: s.s, fraction: s.f };
  };
  const findIdxAtTime = (lo: number, hi: number, targetT: number): number => {
    let best = lo, bestErr = Math.abs(samples[lo].t - targetT);
    for (let i = lo + 1; i <= hi; i += 1) {
      const err = Math.abs(samples[i].t - targetT);
      if (err <= bestErr) { bestErr = err; best = i; }
    }
    return best;
  };
  const waypoints: WaypointTimelineEntry[] = [];
  for (let w = 0; w < wpCount; w += 1) {
    const a = arrIdx[w], d = depIdx[w], movS = wpMovS[w];
    const arrival = makePt(a, movS), departure = makePt(d, movS);
    let turnEnd = arrival, jiggleEnd = arrival, waitEnd = departure;
    let hasTurnOrJiggle = Boolean(pathDoc.waypoints[w]?.turnInPlace || pathDoc.waypoints[w]?.jiggle);
    if (stationaryActions) {
      for (const act of stationaryActions) {
        if (act.waypointIndex !== w) continue;
        const pt = makePt(findIdxAtTime(a, d, act.endTimeS), movS);
        if (act.kind === "turn") { turnEnd = pt; jiggleEnd = pt; hasTurnOrJiggle = true; }
        else if (act.kind === "jiggle") { jiggleEnd = pt; hasTurnOrJiggle = true; }
        else if (act.kind === "wait") waitEnd = pt;
      }
    }
    waypoints.push({
      waypointIndex: w, x: samples[a].x, y: samples[a].y,
      arrival, turnEnd, jiggleEnd, waitEnd, departure,
      poseHoldEnd: hasTurnOrJiggle ? arrival : departure,
    });
  }
  return { waypoints, movingDistanceM: wpMovS[wpCount - 1], executedDistanceM: samples[n - 1].s, totalTimeS: samples[n - 1].t };
}

/** Replace waypoint coordinates with solved timeline positions (preserving relative Bezier handle offsets). */
export function pathWithTimelineWaypoints(path: PathDoc, timeline: WaypointTimeline): PathDoc {
  let changed = false;
  const waypoints = path.waypoints.map((wp, w) => {
    const entry = timeline.waypoints[w];
    if (!entry) return wp;
    const dx = entry.x - wp.x, dy = entry.y - wp.y;
    if (Math.abs(dx) <= EPS && Math.abs(dy) <= EPS) return wp;
    changed = true;
    return {
      ...wp,
      x: entry.x,
      y: entry.y,
      ...(wp.prevC ? { prevC: { x: wp.prevC.x + dx, y: wp.prevC.y + dy } } : {}),
      ...(wp.nextC ? { nextC: { x: wp.nextC.x + dx, y: wp.nextC.y + dy } } : {}),
    };
  });
  return changed ? { ...path, waypoints } : path;
}

/** Single shared anchor resolver for `wp`, `dist`, and `param` spans, markers, and heading targets. */
export function resolveTimelineAnchor(
  timeline: WaypointTimeline,
  anchor: string | undefined,
  f: number,
  d: number | undefined,
  w: number | undefined,
  t: number | null | undefined,
  fallbackWp: number,
): ResolvedTimelineAnchor {
  const wps = timeline.waypoints, wpCount = wps.length, segCount = Math.max(1, wpCount - 1);
  const L = timeline.movingDistanceM;
  const atWp = (idx: number): ResolvedTimelineAnchor => {
    const wi = Math.max(0, Math.min(wpCount - 1, idx)), entry = wps[wi];
    return { waypointIndex: wi, segment: Math.min(segCount - 1, wi), movingDistanceM: entry?.arrival.movingDistanceM ?? 0, fraction: entry?.arrival.fraction ?? 0 };
  };
  if (wpCount === 0) return { waypointIndex: null, segment: 0, movingDistanceM: 0, fraction: 0 };
  if (anchor === "wp") {
    if (t === undefined || t === null) return atWp(Math.round(w ?? fallbackWp));
    const seg = Math.max(0, Math.min(segCount - 1, Math.round(w ?? fallbackWp)));
    const u = Math.max(0, Math.min(1, t));
    if (u <= EPS) return atWp(seg);
    if (u >= 1 - EPS) return atWp(seg + 1);
    const sA = wps[seg].arrival.movingDistanceM, sB = wps[seg + 1].arrival.movingDistanceM;
    const s = sA + (sB - sA) * u;
    return { waypointIndex: null, segment: seg, movingDistanceM: s, fraction: L > EPS ? s / L : 0 };
  }
  const fClamped = Math.max(0, Math.min(1, f));
  if (L <= EPS) return atWp(fClamped >= 1 - EPS ? wpCount - 1 : 0);
  const sRaw = anchor === "dist" ? Math.max(0, Math.min(L, d !== undefined ? d : fClamped * L)) : fClamped * L;
  const snapM = waypointSnapDistM(L);
  let bestW = -1, bestErr = snapM;
  for (let wi = 0; wi < wpCount; wi += 1) {
    const err = Math.abs(sRaw - wps[wi].arrival.movingDistanceM);
    if (err <= bestErr) { bestErr = err; bestW = wi; }
  }
  if (bestW >= 0) return atWp(bestW);
  let seg = segCount - 1;
  for (let s = 0; s < segCount; s += 1) {
    if (sRaw <= wps[s + 1].arrival.movingDistanceM + EPS || s === segCount - 1) { seg = s; break; }
  }
  return { waypointIndex: null, segment: seg, movingDistanceM: sRaw, fraction: sRaw / L };
}

/** Resolve every `ConstraintRange` (`dist`, `param`, `wp`) against the shared `WaypointTimeline`. */
export function resolveTimelineRanges(path: PathDoc, timeline: WaypointTimeline): EffectiveRange[] {
  const list = path.ranges ?? [];
  if (list.length === 0 || timeline.waypoints.length === 0) return [];
  const lastWp = timeline.waypoints.length - 1;
  return list.map((range) => {
    const a0 = resolveTimelineAnchor(timeline, range.anchor, range.f0, range.d0, range.w0, range.t0, 0);
    const a1 = resolveTimelineAnchor(timeline, range.anchor, range.f1, range.d1, range.w1, range.t1, lastWp);
    return {
      ...range,
      start: Math.max(0, Math.min(1, Math.min(a0.fraction, a1.fraction))),
      end: Math.max(0, Math.min(1, Math.max(a0.fraction, a1.fraction))),
    };
  });
}

/** Build Bordeaux validation input carrying solved waypoint positions and timeline-resolved `param` ranges. */
export function buildTimelineValidationInput(
  physInput: ResolvedPhysics["physInput"],
  timeline: WaypointTimeline,
): { effRanges: EffectiveRange[]; validationInput: ResolvedPhysics["physInput"] } {
  const pathWithWps = pathWithTimelineWaypoints(physInput.path, timeline);
  const effRanges = resolveTimelineRanges(pathWithWps, timeline);
  if (pathWithWps === physInput.path && effRanges.length === 0) return { effRanges, validationInput: physInput };
  const path: PathDoc = effRanges.length > 0
    ? {
        ...pathWithWps,
        ranges: effRanges.map((rg) => ({
          ...rg, anchor: "param" as const, f0: rg.start, f1: rg.end,
          d0: undefined, d1: undefined, w0: undefined, t0: undefined, w1: undefined, t1: undefined,
        })),
      }
    : pathWithWps;
  return { effRanges, validationInput: { ...physInput, path } };
}

function interpSegmentTime(samples: readonly TrajectorySample[], i0: number, i1: number, targetS: number): number {
  if (i0 >= i1) return samples[i0]?.t ?? 0;
  if (targetS <= samples[i0].s) return samples[i0].t;
  if (targetS >= samples[i1].s) return samples[i1].t;
  let lo = i0, hi = i1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].s <= targetS) lo = mid; else hi = mid;
  }
  const a = samples[lo], b = samples[hi], ds = b.s - a.s;
  return ds > EPS ? a.t + ((targetS - a.s) / ds) * (b.t - a.t) : a.t;
}

/** Resolve all event markers (`dist`, `param`) directly against the shared `WaypointTimeline` (Bordeaux firing semantics). */
export function resolveTimelineMarkers(
  pathDoc: PathDoc,
  samples: readonly TrajectorySample[],
  timeline: WaypointTimeline,
): BdxMarker[] {
  const list = pathDoc.markers || [];
  if (list.length === 0) return [];
  const wpCount = timeline.waypoints.length;
  return list.map((marker, index) => {
    const anchor = resolveTimelineAnchor(timeline, marker.anchor, marker.f, marker.d, undefined, undefined, 0);
    let timeS = 0;
    if (samples.length > 0 && wpCount > 0) {
      if (anchor.waypointIndex !== null) {
        const entry = timeline.waypoints[anchor.waypointIndex];
        timeS = anchor.waypointIndex === wpCount - 1 ? entry.departure.timeS : entry.arrival.timeS;
      } else {
        const wpA = timeline.waypoints[anchor.segment];
        const wpB = timeline.waypoints[anchor.segment + 1] ?? wpA;
        const targetExecS = wpA.departure.executedDistanceM + (anchor.movingDistanceM - wpA.departure.movingDistanceM);
        timeS = interpSegmentTime(samples, wpA.departure.sampleIndex, wpB.arrival.sampleIndex, targetExecS);
      }
    }
    return {
      id: marker.id ?? `${pathDoc.id}:event:${index}`,
      name: marker.name,
      command: marker.cmd ?? null,
      ...(marker.invocation ? { invocation: exportedInvocation(marker.invocation) } : {}),
      group: marker.group ?? null,
      timeS,
      fraction: anchor.waypointIndex === wpCount - 1 ? 1 : anchor.fraction,
    };
  });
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

export interface StationaryApplicationResult {
  plannerResult: PlannerResult;
  timeline: WaypointTimeline;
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
  const preTimeline = buildPreActionTimeline(preActionSamples, preActionWpIndices);
  const movingDistanceM = preTimeline.movingDistanceM;
  const preTimeS = preTimeline.totalTimeS;
  const preMarkers = resolveTimelineMarkers(pathDoc, preActionSamples, preTimeline);
  const wpCount = pathDoc.waypoints.length;
  const rev = pathDoc.driveBackward ? Math.PI : 0;

  const baseResult: PlannerResult = {
    planner: "optimizedTrajectory", totalTimeS: preTimeS, totalDistanceM: movingDistanceM,
    samples: preActionSamples, waypointSampleIndices: preActionWpIndices.slice(), markers: preMarkers, diagnostics: [],
  };
  const makeEarly = (diagnostics: ValidationIssue[] = [], errorMessage?: string): StationaryApplicationResult => ({
    plannerResult: diagnostics.length > 0 ? { ...baseResult, diagnostics } : baseResult,
    timeline: preTimeline, minJiggleWheelLoadFrac: 1,
    stationaryActions: [], markers: preMarkers, diagnostics, errorMessage,
  });
  if (preActionSamples.length === 0) return makeEarly();

  const rc = phys.physInput.path.constraints;
  const effPath: PathDoc = pathWithTimelineWaypoints({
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
  }, preTimeline);

  const effRanges = phys.physicsMode === "bordeaux" ? resolveTimelineRanges(effPath, preTimeline) : [];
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
  const timelineEntries = new Array<WaypointTimelineEntry>(wpCount);
  const stationaryActions: PlannerStationaryAction[] = [];
  let minJiggleWheelLoadFrac = 1.0, timeOffset = 0, cumJiggleDist = 0;
  const makePt = (idx: number, movS: number): TimelinePoint => {
    const s = samples[idx];
    return { sampleIndex: idx, timeS: s.t, movingDistanceM: movS, executedDistanceM: s.s, fraction: s.f };
  };

  for (let bi = 0; bi < preActionSamples.length; bi += 1) {
    const src = preActionSamples[bi];
    const cur: TrajectorySample = { ...src, i: samples.length, t: src.t + timeOffset, s: src.s + cumJiggleDist };
    if (samples.length > 0) cur.headingRad = samples[samples.length - 1].headingRad + wrapRadians(cur.headingRad - samples[samples.length - 1].headingRad);
    samples.push(cur);

    const wpsHere = wpByBaseIdx.get(bi);
    if (!wpsHere) continue;
    for (const w of wpsHere) {
      const arrIdx = samples.length - 1, movS = preTimeline.waypoints[w].arrival.movingDistanceM;
      const arrival = samples[arrIdx], startH = arrival.headingRad;
      const arrivalPt = makePt(arrIdx, movS);
      const act = planned.get(w);
      if (!act) {
        timelineEntries[w] = { waypointIndex: w, x: arrival.x, y: arrival.y, arrival: arrivalPt, turnEnd: arrivalPt, jiggleEnd: arrivalPt, waitEnd: arrivalPt, departure: arrivalPt, poseHoldEnd: arrivalPt };
        continue;
      }

      const wp = pathDoc.waypoints[w];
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
      const turnEndPt = makePt(samples.length - 1, movS);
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
      const jiggleEndPt = makePt(samples.length - 1, movS);

      if (act.waitTicks > 0) {
        const t0 = tCursor, tEnd = t0 + act.waitDur, waitS = samples[samples.length - 1].s;
        for (let tick = 1; tick <= act.waitTicks; tick += 1) {
          tCursor = tick === act.waitTicks ? tEnd : t0 + tick * period;
          samples.push({ ...arrival, i: samples.length, t: tCursor, s: waitS, f: arrival.f, headingRad: postTurnH, velocityMps: 0, accelerationMps2: 0, angularVelocityRadps: 0, curvatureInvM: 0 });
        }
        stationaryActions.push({ kind: "wait", waypointIndex: w, fraction: arrival.f, startTimeS: t0, endTimeS: tCursor });
      }
      const waitEndPt = makePt(samples.length - 1, movS);

      const addedDur = tCursor - arrival.t;
      if (addedDur > EPS) timeOffset += addedDur;
      timelineEntries[w] = {
        waypointIndex: w, x: arrival.x, y: arrival.y,
        arrival: arrivalPt, turnEnd: turnEndPt, jiggleEnd: jiggleEndPt, waitEnd: waitEndPt,
        departure: waitEndPt, poseHoldEnd: act.hasTurn || act.jiggleValid ? arrivalPt : waitEndPt,
      };
    }
  }

  const totalTimeS = samples[samples.length - 1]?.t ?? preTimeS;
  const executedDistanceM = samples[samples.length - 1]?.s ?? movingDistanceM;
  const timeline: WaypointTimeline = { waypoints: timelineEntries, movingDistanceM, executedDistanceM, totalTimeS };
  const wpArrivalIndices = timelineEntries.map((e) => e.arrival.sampleIndex);
  const markers = resolveTimelineMarkers(pathDoc, samples, timeline);

  const errors = diagnostics.filter((d) => d.severity === "error");
  return {
    plannerResult: { ...baseResult, totalTimeS, totalDistanceM: executedDistanceM, samples, waypointSampleIndices: wpArrivalIndices, markers, diagnostics, stationaryActions },
    timeline, minJiggleWheelLoadFrac, stationaryActions, markers, diagnostics,
    errorMessage: errors.length > 0 ? errors.map((e) => e.message).join("; ") : undefined,
  };
}
