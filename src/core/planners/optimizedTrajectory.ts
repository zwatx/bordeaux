import type {
  PlannerInput,
  PlannerOptimizationDiagnostics,
  PlannerResult,
  TrajectoryPlanner,
  TrajectorySample,
  ValidationIssue,
} from "../types";
import { buildReachabilityInput, countLinearConstraintViolations, insertOptimizationBoundaries } from "./optimizationConstraints";
import { DEFAULT_SAMPLES_PER_SEGMENT, MAX_TRAJECTORY_SAMPLES } from "./limits";
import { profiledSplineOptimizationInputs, profiledSplineOptimizationSeed, profiledSplinePlanner } from "./profiledSpline";
import { solveReachabilityProfile, type ReachabilityInput, type ReachabilityStatus } from "./reachability";
import { validateOptimizedTrajectory, type TrajectoryValidationResult } from "./trajectoryValidation";
import { buildCanonicalPathState, isStationaryHeadingTransition } from "./pathState";
import { orderedWaypointSampleIndices } from "./waypointSamples";
import { resolveCgHeightM } from "../loadTransfer";
import { rememberByInput } from "./rememberByInput";
import { wrapRadians } from "../math/angles";
import { limitTurnRate } from "../math/turnRate";

const R = (value: number, places = 4) => Number(value.toFixed(places));
const MAX_REFINEMENT_PASSES = 2;

/** Retain authored boundaries when constraint knots are inserted into a refined seed. */
export function remapWaypointIndices(base: PlannerResult, samples: readonly TrajectorySample[]): number[] | undefined {
  if (!base.waypointSampleIndices) return undefined;
  const remapped = new Map<number, number>();
  const boundaries = new Set(base.waypointSampleIndices);
  let cursor = 0;
  base.samples.forEach((source, index) => {
    let match = cursor;
    while (match < samples.length && (samples[match].s !== source.s
      || samples[match].x !== source.x || samples[match].y !== source.y)) match += 1;
    if (match === samples.length) {
      // A constraint knot may take the place of the grid sample beside it, but never of a waypoint.
      if (boundaries.has(index)) throw new Error("Optimization lost a waypoint sample");
      return;
    }
    if (boundaries.has(index)) remapped.set(index, match);
    cursor = match + 1;
  });
  return base.waypointSampleIndices.map((index) => remapped.get(index)!);
}

/** Integrates a sample-aligned speed profile into timestamps and rates. */
export function remapTiming(samples: TrajectorySample[], velocities: number[], fullPrecision = false): TrajectorySample[] {
  if (samples.length < 2) return samples;

  const times = new Array(samples.length).fill(0);
  for (let i = 1; i < samples.length; i += 1) {
    const ds = Math.max(0, samples[i].s - samples[i - 1].s);
    const avgV = Math.max(1e-6, (velocities[i] + velocities[i - 1]) * 0.5);
    times[i] = times[i - 1] + ds / avgV;
  }

  // The robot's heading is planned along the path, so its angular velocity is the heading change per metre times the speed.
  const headingSlopes = samples.slice(1).map((sample, index) => wrapRadians(sample.headingRad - samples[index].headingRad)
    / Math.max(1e-6, sample.s - samples[index].s));
  const stopped = (index: number) => Math.abs(velocities[index]) <= 1e-6;
  const angularVelocities = samples.map((sample, index) => {
    if (stopped(index)) return 0;
    let slope: number;
    // An interval that touches a stop can hold a heading jump, so a sample beside one uses only the slope on its other side.
    if (index === 0 || (index < samples.length - 1 && stopped(index - 1))) slope = headingSlopes[index];
    else if (index === samples.length - 1 || stopped(index + 1)) slope = headingSlopes[index - 1];
    else {
      const before = Math.max(1e-6, sample.s - samples[index - 1].s);
      const after = Math.max(1e-6, samples[index + 1].s - sample.s);
      slope = (headingSlopes[index - 1] * after + headingSlopes[index] * before) / (before + after);
    }
    let rate = slope * velocities[index];
    for (const end of [index, index + 1]) {
      if (end === 0 || end === samples.length || times[end] <= times[end - 1]) continue;
      rate = limitTurnRate(rate, wrapRadians(samples[end].headingRad - samples[end - 1].headingRad), times[end] - times[end - 1]);
    }
    return rate;
  });

  return samples.map((sample, i) => {
    const dtPrev = i > 0 ? Math.max(1e-6, times[i] - times[i - 1]) : 0;
    const dtNext = i < samples.length - 1 ? Math.max(1e-6, times[i + 1] - times[i]) : dtPrev;
    const accel =
      i === 0
        ? 0
        : i === samples.length - 1
          ? 0
          : (velocities[i + 1] - velocities[i - 1]) / Math.max(1e-6, dtPrev + dtNext);
    return {
      ...sample,
      t: fullPrecision ? times[i] : R(times[i], 6),
      velocityMps: fullPrecision ? velocities[i] : R(velocities[i], 6),
      accelerationMps2: fullPrecision ? accel : R(accel, 6),
      angularVelocityRadps: fullPrecision ? angularVelocities[i] : R(angularVelocities[i], 7),
    };
  });
}

export function retimeTrajectoryWithVelocityLimits(
  input: PlannerInput,
  result: PlannerResult,
  requestedVelocityLimits: readonly number[],
): PlannerResult | null {
  if (requestedVelocityLimits.length !== result.samples.length) return null;
  const reachabilityInput = buildReachabilityInput(input, result.samples);
  const reachability = solveReachabilityProfile({
    ...reachabilityInput,
    velocityLimits: reachabilityInput.velocityLimits.map((limit, index) => (
      Math.min(limit, requestedVelocityLimits[index] ?? Number.POSITIVE_INFINITY)
    )),
  });
  if (reachability.status !== "optimal") return null;
  const samples = remapTiming(result.samples, reachability.velocities);
  const totalTimeS = samples.at(-1)?.t ?? result.totalTimeS;
  return {
    ...result,
    samples,
    totalTimeS,
    markers: result.markers.map((marker) => ({ ...marker, timeS: timeAtFraction(samples, marker.fraction) })),
    optimization: result.optimization ? {
      ...result.optimization,
      iterations: (result.optimization.iterations ?? 0) + reachability.iterations,
      totalTimeS,
      maxVelocityMps: Math.max(0, ...samples.map((sample) => Math.abs(sample.velocityMps))),
      maxAccelerationMps2: Math.max(0, ...samples.map((sample) => Math.abs(sample.accelerationMps2))),
    } : result.optimization,
  };
}

export function scaleTrajectoryTiming(result: PlannerResult, scale: number): PlannerResult {
  const safeScale = Math.max(Number.EPSILON, Math.min(1, scale));
  const lastIndex = result.samples.length - 1;
  const startVelocity = Math.abs(result.samples[0]?.velocityMps ?? 0);
  const goalVelocity = Math.abs(result.samples[lastIndex]?.velocityMps ?? 0);
  const totalDistance = Math.max(1e-9, result.samples[lastIndex]?.s ?? result.totalDistanceM);
  const velocities = result.samples.map((sample, index) => {
    if (index === 0 || index === lastIndex) return sample.velocityMps;
    const fraction = Math.max(0, Math.min(1, sample.s / totalDistance));
    const boundaryFloor = Math.max(startVelocity * (1 - fraction), goalVelocity * fraction);
    return Math.max(Math.abs(sample.velocityMps) * safeScale, boundaryFloor);
  });
  const samples = remapTiming(result.samples, velocities);
  const totalTimeS = samples.at(-1)?.t ?? result.totalTimeS;
  const maxVelocityMps = Math.max(0, ...samples.map((sample) => Math.abs(sample.velocityMps)));
  const maxAccelerationMps2 = Math.max(0, ...samples.map((sample) => Math.abs(sample.accelerationMps2)));
  return {
    ...result,
    totalTimeS,
    samples,
    markers: result.markers.map((marker) => ({ ...marker, timeS: timeAtFraction(samples, marker.fraction) })),
    optimization: result.optimization ? {
      ...result.optimization,
      totalTimeS,
      maxVelocityMps,
      maxAccelerationMps2,
    } : result.optimization,
  };
}

function remapProfileForValidation(
  input: PlannerInput,
  geometrySamples: TrajectorySample[],
  timedSamples: TrajectorySample[],
): TrajectorySample[] {
  const timedState = buildCanonicalPathState(input.path, timedSamples);
  // Integrated segment lengths change slightly with resolution. Anchor the
  // progress mapping at waypoints as well as shared heading/constraint knots
  // so required stops and authored fractions survive without projection jumps.
  const correspondence = new Map<number, number>();
  const denseWaypoints = orderedWaypointSampleIndices(input.path.waypoints, geometrySamples);
  let source = 0, leg = 0;
  geometrySamples.forEach((sample, index) => {
    while (leg < denseWaypoints.length - 2 && index > denseWaypoints[leg + 1]) leg += 1;
    while (source < timedSamples.length - 1 && timedSamples[source].f < sample.f - 1e-12) source += 1;
    // A fraction knot next to a waypoint can swap sides as lengths drift.
    // Never let that correspondence reverse progress across the waypoint.
    if (source >= timedState.waypointSampleIndices[leg]
      && source <= timedState.waypointSampleIndices[leg + 1]
      && Math.abs(timedSamples[source].f - sample.f) <= 1e-12) correspondence.set(index, source);
  });
  denseWaypoints.forEach((index, waypoint) => {
    correspondence.set(index, timedState.waypointSampleIndices[waypoint]);
  });
  const anchors = [...correspondence].sort(([left], [right]) => left - right);
  let anchorIndex = 0;
  const stationaryTurnAt = (index: number) => isStationaryHeadingTransition(input.path, timedState.points, index);
  let sourceIndex = 0;
  const profile = geometrySamples.map((sample, index) => {
    while (anchorIndex < anchors.length - 2 && anchors[anchorIndex + 1][0] < index) anchorIndex += 1;
    const [denseStart, timedStart] = anchors[anchorIndex];
    const [denseEnd, timedEnd] = anchors[Math.min(anchorIndex + 1, anchors.length - 1)];
    const span = geometrySamples[denseEnd].f - geometrySamples[denseStart].f;
    const progress = span > 1e-12 ? (sample.f - geometrySamples[denseStart].f) / span : 0;
    const fraction = timedSamples[timedStart].f + progress * (timedSamples[timedEnd].f - timedSamples[timedStart].f);
    // Integrated geometry (for example clothoids) can shift slightly with
    // resolution. Endpoint speeds are authored boundaries, not projections.
    const endpoint = sample.f <= 0 ? timedSamples[0] : sample.f >= 1 ? timedSamples.at(-1) : undefined;
    if (endpoint) return {
      sample: { ...sample, headingRad: endpoint.headingRad },
      velocity: Math.abs(endpoint.velocityMps),
    };
    while (sourceIndex < timedSamples.length - 2 && timedSamples[sourceIndex + 1].f < fraction) sourceIndex += 1;
    for (let candidate = Math.max(0, sourceIndex - 2); candidate <= Math.min(timedSamples.length - 1, sourceIndex + 3); candidate += 1) {
      // Authored heading and constraint knots retain their fraction even when
      // coarse and dense geometry place them on slightly different chords.
      if (Math.abs(timedSamples[candidate].f - fraction) <= 1e-12) {
        sourceIndex = candidate;
        return {
          sample: { ...sample, headingRad: timedSamples[candidate].headingRad },
          velocity: Math.abs(timedSamples[candidate].velocityMps),
        };
      }
    }
    const before = timedSamples[sourceIndex];
    const after = timedSamples[Math.min(timedSamples.length - 1, sourceIndex + 1)];
    // Select and interpolate intervals in the same arclength coordinate.
    // Chord projection disagrees with fraction at inserted heading knots and
    // creates artificial heading-rate jumps that trigger unnecessary braking.
    const ratio = Math.max(0, Math.min(1, (fraction - before.f) / Math.max(1e-9, after.f - before.f)));
    const speedSquared = before.velocityMps ** 2
      + (after.velocityMps ** 2 - before.velocityMps ** 2) * ratio;
    const headingDelta = stationaryTurnAt(sourceIndex) || stationaryTurnAt(sourceIndex + 1)
      ? 0
      : Math.atan2(
          Math.sin(after.headingRad - before.headingRad),
          Math.cos(after.headingRad - before.headingRad),
        );
    const distance = after.s - before.s;
    const startSlope = timedState.points[sourceIndex].headingDerivativeRadPerM;
    // The slope stored at a stop belongs to the path leaving it. Arrive with the incoming interval's own slope.
    const arrivesAtStop = sourceIndex + 1 < timedSamples.length - 1 && Math.abs(after.velocityMps) <= 1e-9;
    const endSlope = arrivesAtStop
      ? headingDelta / Math.max(1e-6, distance)
      : timedState.points[Math.min(timedState.points.length - 1, sourceIndex + 1)].headingDerivativeRadPerM;
    const t2 = ratio * ratio, t3 = t2 * ratio;
    // Preserve heading rate through sample boundaries. Linear densification
    // creates artificial rate jumps which validation mistakes for acceleration.
    const headingRad = stationaryTurnAt(sourceIndex + 1)
      ? before.headingRad
      : stationaryTurnAt(sourceIndex)
        ? after.headingRad
        : (2 * t3 - 3 * t2 + 1) * before.headingRad
          + (t3 - 2 * t2 + ratio) * distance * startSlope
          + (-2 * t3 + 3 * t2) * (before.headingRad + headingDelta)
          + (t3 - t2) * distance * endSlope;
    return {
      sample: { ...sample, headingRad },
      velocity: Math.sqrt(Math.max(0, speedSquared)),
    };
  });
  return remapTiming(
    profile.map((entry) => entry.sample),
    profile.map((entry) => entry.velocity),
    // Microsecond rounding before differentiation creates acceleration noise
    // as validation intervals become shorter. Round only returned trajectories.
    true,
  );
}

function buildDenseValidationGeometry(
  input: PlannerInput,
  samplesPerSegment = input.samplesPerSegment ?? DEFAULT_SAMPLES_PER_SEGMENT,
  validationMultiplier?: number,
): TrajectorySample[] {
  const segmentCount = Math.max(0, input.path.waypoints.length - 1);
  // Prefer a fine validation grid without shrinking the existing 2x input
  // budget. Explicit requests still fail rather than silently losing density.
  const multiplier = validationMultiplier ?? Math.max(2, Math.min(8,
    Math.floor((MAX_TRAJECTORY_SAMPLES - 1) / Math.max(1, segmentCount) / samplesPerSegment),
  ));
  const denseSamplesPerSegment = samplesPerSegment * multiplier;
  if (segmentCount > Math.floor((MAX_TRAJECTORY_SAMPLES - 1) / denseSamplesPerSegment)) {
    throw new Error(`Dense validation requires more than ${MAX_TRAJECTORY_SAMPLES} trajectory samples`);
  }
  return insertOptimizationBoundaries(
    input,
    profiledSplineOptimizationSeed({ ...input, samplesPerSegment: denseSamplesPerSegment }).samples,
  );
}

export function buildDenseValidationSamples(
  input: PlannerInput,
  timedSamples: TrajectorySample[],
  samplesPerSegment = input.samplesPerSegment ?? DEFAULT_SAMPLES_PER_SEGMENT,
  validationMultiplier?: number,
): TrajectorySample[] {
  return remapProfileForValidation(input,
    buildDenseValidationGeometry(input, samplesPerSegment, validationMultiplier), timedSamples);
}

function timeAtFraction(samples: TrajectorySample[], fraction: number): number {
  if (samples.length === 0) return 0;
  const target = Math.max(0, Math.min(1, fraction));
  if (target <= samples[0].f) return samples[0].t;
  for (let index = 1; index < samples.length; index += 1) {
    const current = samples[index];
    if (current.f >= target) {
      const previous = samples[index - 1];
      const span = Math.max(1e-9, current.f - previous.f);
      return previous.t + (current.t - previous.t) * ((target - previous.f) / span);
    }
  }
  return samples[samples.length - 1].t;
}

function nearestFractionIndex(samples: readonly TrajectorySample[], fraction: number): number {
  let low = 0;
  let high = samples.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (samples[middle].f < fraction) low = middle + 1;
    else high = middle;
  }
  if (low > 0 && Math.abs(samples[low - 1].f - fraction) < Math.abs(samples[low].f - fraction)) return low - 1;
  return low;
}

/**
 * The speed limit that repairs a violation for a sample near it, from `ratio` times the speed at the violation back to
 * the sample's own speed as `blend` goes from 0 to 1. A faster sample is scaled from its own speed instead, because
 * beside a stop the speed at the violation is almost zero.
 */
export function repairedSpeed(speed: number, centerSpeed: number, ratio: number, blend: number) {
  return Math.max(speed, centerSpeed) * ratio * (1 - blend) + speed * blend;
}

function locallyRetimeViolations(
  input: PlannerInput,
  geometrySamples: TrajectorySample[],
  initialSamples: TrajectorySample[],
  reachabilityInput: ReachabilityInput,
  samplesPerSegment: number,
  initialValidationSamples: TrajectorySample[],
  initialValidation: TrajectoryValidationResult,
  validationGeometry: TrajectorySample[],
): { samples: TrajectorySample[]; validation: TrajectoryValidationResult; iterations: number } | null {
  const velocityLimits = [...reachabilityInput.velocityLimits];
  let samples = initialSamples;
  let validationSamples = initialValidationSamples;
  let validation = initialValidation;
  let iterations = 0;

  for (let attempt = 0; attempt < 12; attempt += 1) {
    let changed = false;
    for (const violation of validation.violations) {
      if (!violation.refinable || violation.measured <= violation.limit + 1e-9) continue;
      const fraction = validationSamples[violation.sampleIndex]?.f;
      if (fraction === undefined) continue;
      const center = nearestFractionIndex(geometrySamples, fraction);
      const ratio = Math.max(0.05, Math.min(0.95, violation.limit / violation.measured));
      // A heading-law seam is spatial, so its repair window must not shrink
      // when dense validation raises the samples-per-segment count.
      const radius = violation.kind === "angular-acceleration"
        ? Math.max(8, Math.ceil(samplesPerSegment * 0.1))
        : 3;
      for (let offset = -radius; offset <= radius; offset += 1) {
        const index = center + offset;
        if (index <= 0 || index >= velocityLimits.length - 1) continue;
        const blend = Math.abs(offset) / (radius + 1);
        const localLimit = repairedSpeed(Math.abs(samples[index].velocityMps), Math.abs(samples[center].velocityMps), Math.sqrt(ratio) * 0.97, blend);
        const next = Math.max(0, localLimit);
        if (next < velocityLimits[index] - 1e-6) {
          velocityLimits[index] = next;
          changed = true;
        }
      }
    }
    if (!changed) return null;

    const reachability = solveReachabilityProfile({ ...reachabilityInput, velocityLimits });
    if (reachability.status !== "optimal") return null;
    iterations += reachability.iterations;
    samples = remapTiming(geometrySamples, reachability.velocities);
    validationSamples = remapProfileForValidation(input, validationGeometry, samples);
    validation = validateOptimizedTrajectory(input, validationSamples, {
      angularKinematics: "sample",
    });
    if (validation.violations.length === 0) return { samples, validation, iterations };
  }
  return null;
}

function diagnostics(
  input: PlannerInput,
  samples: TrajectorySample[],
  solveTimeMs: number,
  status: ReachabilityStatus | "feasible" | "equivalent" | "internal-error",
  iterations: number,
  fallbackReason?: string,
  validation?: TrajectoryValidationResult,
  refinementPasses = 0,
): PlannerOptimizationDiagnostics {
  const maxVelocityMps = samples.reduce((max, sample) => Math.max(max, Math.abs(sample.velocityMps)), 0);
  const maxAccelerationMps2 = samples.reduce((max, sample) => Math.max(max, Math.abs(sample.accelerationMps2)), 0);
  return {
    plannerUsed: "optimizedTrajectory",
    status,
    iterations,
    refinementPasses,
    validatedPoints: validation?.checkedPoints,
    activeConstraints: validation?.activeConstraints,
    solveTimeMs: R(solveTimeMs, 3),
    totalTimeS: R(samples[samples.length - 1]?.t ?? 0, 4),
    maxVelocityMps: R(maxVelocityMps, 4),
    maxAccelerationMps2: R(maxAccelerationMps2, 4),
    constraintViolations: validation?.violations.length
      ?? (status === "optimal" || status === "feasible" ? countLinearConstraintViolations(input, samples) : 0),
    fallback: Boolean(fallbackReason),
    fallbackReason,
  };
}

/** The spline seed and the first timing solve on it, shared between a first-pass probe and the full plan. */
const derivedSeed = rememberByInput(2, (input) => profiledSplineOptimizationInputs(input));
const firstPass = rememberByInput(2, (input) => solveTimingPass(input, derivedSeed(input).seed));

/** One timing solve on a seed's samples: the optimization grid, its limits, and the reachable speeds. */
function solveTimingPass(input: PlannerInput, seed: PlannerResult) {
  const optimizationSamples = insertOptimizationBoundaries(input, seed.samples);
  const reachabilityInput = buildReachabilityInput(input, optimizationSamples);
  return { optimizationSamples, reachabilityInput, reachability: solveReachabilityProfile(reachabilityInput) };
}

/**
 * Duration of the first timing solve the planner runs for a physical planning
 * input, or null when it is not optimal. Uses the same time integration as
 * remapTiming, unrounded.
 */
export function firstPassDuration(input: PlannerInput): number | null {
  if (derivedSeed(input).base.samples.length < 2 || (input.path.constraints.maxJerk ?? 0) > 0) return null;
  const { optimizationSamples, reachability } = firstPass(input);
  if (reachability.status !== "optimal") return null;
  let duration = 0;
  for (let index = 1; index < optimizationSamples.length; index += 1) {
    const distance = Math.max(0, optimizationSamples[index].s - optimizationSamples[index - 1].s);
    duration += distance / Math.max(1e-6, (reachability.velocities[index] + reachability.velocities[index - 1]) * 0.5);
  }
  return duration;
}

export const optimizedTrajectoryPlanner: TrajectoryPlanner = {
  id: "optimizedTrajectory",
  generate(input): PlannerResult {
    const started = performance.now();
    const { base, seed: optimizationSeed } = derivedSeed(input);
    const solveTimeMs = performance.now() - started;

    if (base.samples.length < 2) {
      const fallbackReason = "Profiled spline did not produce enough samples for optimization.";
      const issue: ValidationIssue = {
        severity: "warning",
        path: `paths.${input.path.name}.planner`,
        message: fallbackReason,
      };
      return {
        ...base,
        planner: "profiledSpline",
        diagnostics: [...base.diagnostics, issue],
        optimization: {
          ...diagnostics(input, base.samples, solveTimeMs, "invalid-input", 0, fallbackReason),
          plannerUsed: "profiledSpline",
        },
      };
    }

    if ((input.path.constraints.maxJerk ?? 0) > 0) {
      const reason = "Optimized trajectory does not yet support nonzero translational jerk.";
      return {
        ...base,
        planner: "optimizedTrajectory",
        diagnostics: [...base.diagnostics, {
          severity: "error",
          path: `paths.${input.path.name}.constraints.maxJerk`,
          message: reason,
        }],
        optimization: diagnostics(input, base.samples, performance.now() - started, "invalid-input", 0),
      };
    }

    try {
      let candidateBase = optimizationSeed;
      let samplesPerSegment = input.samplesPerSegment ?? DEFAULT_SAMPLES_PER_SEGMENT;
      let totalIterations = 0;
      for (let refinementPasses = 0; refinementPasses <= MAX_REFINEMENT_PASSES; refinementPasses += 1) {
        // A probe of this same input may already have solved the first pass.
        const { optimizationSamples, reachabilityInput, reachability } = refinementPasses > 0
          ? solveTimingPass(input, candidateBase)
          : firstPass(input);
        const waypointSampleIndices = remapWaypointIndices(candidateBase, optimizationSamples);
        totalIterations += reachability.iterations;
        if (reachability.status !== "optimal") {
          const reason = reachability.reason ?? "The fixed-path optimizer could not produce a trajectory.";
          const issue: ValidationIssue = {
            severity: "error",
            path: `paths.${input.path.name}.planner`,
            message: `Optimized trajectory is ${reachability.status}: ${reason}`,
          };
          return {
            ...candidateBase,
            planner: "optimizedTrajectory",
            diagnostics: [...candidateBase.diagnostics, issue],
            optimization: diagnostics(
              input,
              candidateBase.samples,
              performance.now() - started,
              reachability.status,
              totalIterations,
              undefined,
              undefined,
              refinementPasses,
            ),
          };
        }

        const samples = remapTiming(optimizationSamples, reachability.velocities);
        const segmentCount = Math.max(0, input.path.waypoints.length - 1);
        // Retiming changes speeds, not geometry. Share this refinement's dense
        // geometry while remapping and validating every newly solved profile.
        const validationGeometry = buildDenseValidationGeometry(input, samplesPerSegment);
        const validationSamples = remapProfileForValidation(input, validationGeometry, samples);
        const validation = validateOptimizedTrajectory(input, validationSamples, {
          angularKinematics: "sample",
        });
        if (validation.violations.length === 0) {
          const totalTimeS = samples[samples.length - 1]?.t ?? candidateBase.totalTimeS;
          return {
            planner: "optimizedTrajectory",
            totalTimeS,
            totalDistanceM: candidateBase.totalDistanceM,
            waypointSampleIndices,
            samples,
            markers: candidateBase.markers.map((marker) => ({ ...marker, timeS: R(timeAtFraction(samples, marker.fraction), 6) })),
            diagnostics: candidateBase.diagnostics,
            optimization: diagnostics(
              input,
              samples,
              performance.now() - started,
              "optimal",
              totalIterations,
              undefined,
              validation,
              refinementPasses,
            ),
          };
        }

        const allRefinable = validation.violations.every((violation) => violation.refinable);
        const nextSamplesPerSegment = samplesPerSegment * 2;
        const withinSampleLimit = segmentCount <= Math.floor((MAX_TRAJECTORY_SAMPLES - 1) / nextSamplesPerSegment);
        // Load-dependent traction can fail at a heading-law seam even on a
        // denser grid. Try a local timing repair before multiplying that grid.
        const repairTractionFirst = Boolean(input.robot.driveModel)
          && resolveCgHeightM(input.robot.driveModel).value > 0
          && validation.violations.every((violation) =>
          violation.refinable && (violation.kind === "drivetrain-acceleration" || violation.kind === "electrical-power"));
        const canRefine = allRefinable && refinementPasses < MAX_REFINEMENT_PASSES && withinSampleLimit;
        if (canRefine && !repairTractionFirst) {
          samplesPerSegment = nextSamplesPerSegment;
          candidateBase = profiledSplineOptimizationSeed({ ...input, samplesPerSegment });
          continue;
        }

        const locallyRetimed = locallyRetimeViolations(
          input,
          optimizationSamples,
          samples,
          reachabilityInput,
          samplesPerSegment,
          validationSamples,
          validation,
          validationGeometry,
        );
        if (locallyRetimed) {
          totalIterations += locallyRetimed.iterations;
          const totalTimeS = locallyRetimed.samples.at(-1)?.t ?? candidateBase.totalTimeS;
          return {
            planner: "optimizedTrajectory",
            totalTimeS,
            totalDistanceM: candidateBase.totalDistanceM,
            waypointSampleIndices,
            samples: locallyRetimed.samples,
            markers: candidateBase.markers.map((marker) => ({
              ...marker,
              timeS: R(timeAtFraction(locallyRetimed.samples, marker.fraction), 6),
            })),
            diagnostics: candidateBase.diagnostics,
            optimization: diagnostics(
              input,
              locallyRetimed.samples,
              performance.now() - started,
              "optimal",
              totalIterations,
              undefined,
              locallyRetimed.validation,
              refinementPasses,
            ),
          };
        }

        if (canRefine && repairTractionFirst) {
          samplesPerSegment = nextSamplesPerSegment;
          candidateBase = profiledSplineOptimizationSeed({ ...input, samplesPerSegment });
          continue;
        }

        const uniformlyRetimable = validation.violations.every((violation) => (
          violation.refinable && [
            "angular-velocity",
            "angular-acceleration",
            "centripetal-acceleration",
            "drivetrain-velocity",
            "drivetrain-acceleration",
            "electrical-power",
          ].includes(violation.kind)
        ));
        if (uniformlyRetimable) {
          for (let timingScale = 0.9; timingScale >= 0.35; timingScale *= 0.9) {
            const slowedSamples = scaleTrajectoryTiming({
              ...candidateBase,
              samples,
              totalTimeS: samples.at(-1)?.t ?? candidateBase.totalTimeS,
            }, timingScale).samples;
            const slowedValidationSamples = scaleTrajectoryTiming({
              ...candidateBase,
              samples: validationSamples,
              totalTimeS: validationSamples.at(-1)?.t ?? candidateBase.totalTimeS,
            }, timingScale).samples;
            const slowedValidation = validateOptimizedTrajectory(input, slowedValidationSamples, {
              angularKinematics: "sample",
            });
            const acceptedSamples = slowedValidation.violations.length === 0
              ? slowedSamples
              : undefined;
            const acceptedValidation = slowedValidation.violations.length === 0
              ? slowedValidation
              : undefined;
            if (acceptedSamples && acceptedValidation) {
              const totalTimeS = acceptedSamples.at(-1)?.t ?? candidateBase.totalTimeS;
              return {
                planner: "optimizedTrajectory",
                totalTimeS,
                totalDistanceM: candidateBase.totalDistanceM,
                waypointSampleIndices,
                samples: acceptedSamples,
                markers: candidateBase.markers.map((marker) => ({
                  ...marker,
                  timeS: R(timeAtFraction(acceptedSamples, marker.fraction), 6),
                })),
                diagnostics: candidateBase.diagnostics,
                optimization: diagnostics(
                  input,
                  acceptedSamples,
                  performance.now() - started,
                  "optimal",
                  totalIterations,
                  undefined,
                  acceptedValidation,
                  refinementPasses,
                ),
              };
            }
          }
        }

        const firstViolation = validation.violations[0];
        const fallbackReason = `Dense validation found ${validation.violations.length} constraint violation${validation.violations.length === 1 ? "" : "s"}: ${firstViolation.message}`;
        const issue: ValidationIssue = {
          severity: "warning",
          path: `paths.${input.path.name}.planner`,
          message: `Optimized trajectory fell back to profiled spline: ${fallbackReason}`,
        };
        const fallback = profiledSplinePlanner.generate({ ...input, samplesPerSegment });
        return {
          ...fallback,
          planner: "profiledSpline",
          diagnostics: [...fallback.diagnostics, issue],
          optimization: {
            ...diagnostics(
              input,
              fallback.samples,
              performance.now() - started,
              "internal-error",
              totalIterations,
              fallbackReason,
              validation,
              refinementPasses,
            ),
            plannerUsed: "profiledSpline",
          },
        };
      }
      throw new Error("Optimizer refinement loop ended without a result.");
    } catch (error) {
      const fallbackReason = error instanceof Error ? error.message : "Optimizer failed.";
      const issue: ValidationIssue = {
        severity: "warning",
        path: `paths.${input.path.name}.planner`,
        message: `Optimized trajectory fell back to profiled spline: ${fallbackReason}`,
      };
      return {
        ...base,
        planner: "profiledSpline",
        diagnostics: [...base.diagnostics, issue],
        optimization: {
          ...diagnostics(input, base.samples, performance.now() - started, "internal-error", 0, fallbackReason),
          plannerUsed: "profiledSpline",
        },
      };
    }
  },
};
