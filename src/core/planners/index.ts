import type { PlannerInput, PlannerResult, TrajectoryPlanner, TrajectoryPlannerId } from "../types";
import {
  firstPassDuration,
  optimizedTrajectoryPlanner,
  repairedSpeed,
  retimeTrajectoryWithVelocityLimits,
  scaleTrajectoryTiming,
} from "./optimizedTrajectory";
import { profiledSplinePlanner } from "./profiledSpline";
import { addJerkDiagnostics } from "./jerkDiagnostics";
import { addAngularLimitDiagnostics } from "./angularConstraints";
import { applyStationaryActions } from "./stationaryActions";
import { applyRotationPriority, headingTransitionIntervalMask } from "./rotationPriority";
import { physicalPlannerInput, electricalConfigurationError } from "../robotLimits";
import { planningRobotForPath } from "../commandLoads";
import { validateOptimizedTrajectory } from "./trajectoryValidation";
import { assertSampleBudget, DEFAULT_SAMPLES_PER_SEGMENT } from "./limits";
import { rememberByInput } from "./rememberByInput";
import { effectiveRanges, featureFraction, KNOT_MERGE_DISTANCE_M, waypointAnchorFraction, waypointFracs } from "../math/pathRanges";
import { PM } from "../math/pm";
import { wrapDegrees } from "../math/angles";
import { waypointHeadingSemantics } from "../math/waypointHeading";
import { isDirected, segmentHeadingLaws } from "./headingTransitions";

const EPSILON = 1e-9;

/** The physics-aware fixed-geometry timing that both planner families start from. */
const sharedFixedGeometryTiming = rememberByInput(4, (input) => optimizedTrajectoryPlanner.generate(input));

function withoutLegacyTimingPriority(path: PlannerInput["path"]): PlannerInput["path"] {
  const hasLegacyPriority = path.waypoints.some((waypoint) => waypoint.headingTransition !== undefined)
    || path.ranges.some((range) => range.rotationPriority !== undefined);
  if (!hasLegacyPriority) return path;
  return {
    ...path,
    waypoints: path.waypoints.map((waypoint) => {
      if (waypoint.headingTransition === undefined) return waypoint;
      const { headingTransition: _legacyTransition, ...rest } = waypoint;
      return rest;
    }),
    ranges: path.ranges.map((range) => {
      if (range.rotationPriority === undefined) return range;
      const { rotationPriority: _legacyPriority, ...rest } = range;
      return rest;
    }),
  };
}

/** A tank robot always faces along its path, so heading modes and targets left over from a swerve do not apply to it. */
function withDrivableHeadings(path: PlannerInput["path"], robot: PlannerInput["robot"]): PlannerInput["path"] {
  if (robot.drive !== "tank") return path;
  return {
    ...path,
    headingMode: "tangent",
    targets: [],
    waypoints: path.waypoints.map(({ segmentHeadingMode: _mode, segmentLookAt: _lookAt, ...waypoint }) => waypoint),
  };
}

/**
 * Heading targets and Zone edges that sit within a hair of a waypoint, or of each other, share one position. Left
 * apart, they would create an interval too short to time accurately, and the false acceleration there would slow the
 * whole path.
 *
 * A turn with a required direction needs distance to turn in, so its anchor stays where it was placed.
 */
function alignCloseFeatures(path: PlannerInput["path"], samplesPerSegment: number): PlannerInput["path"] {
  if (path.targets.length === 0 && path.ranges.length === 0) return path;
  assertSampleBudget(path.waypoints.length, samplesPerSegment);
  const sampled = PM.sample(path.waypoints, samplesPerSegment, true);
  if (!(sampled.length > EPSILON)) return path;
  const waypointFractions = waypointFracs(path, sampled);
  const positions: Array<{ fraction: number; waypoint: number; local?: number; directed: boolean }> = waypointFractions
    .map((fraction, waypoint) => ({ fraction, waypoint, directed: isDirected(path.waypoints[waypoint]) }));
  const laws = segmentHeadingLaws(path, false);
  // A target acts only in its own segment. One just past a stop is where the robot turns next, not how it arrives.
  const mayJoinWaypoint = (index: number, offset: number, target: PlannerInput["path"]["targets"][number]) => {
    const waypoint = path.waypoints[index], incoming = laws[index - 1], outgoing = laws[index];
    if (Math.abs(offset) <= EPSILON) return true;
    // Sharing a position would drop one of two different headings.
    if (waypointHeadingSemantics(waypoint, index, laws).targets && Math.abs(wrapDegrees(target.deg - waypoint.theta)) > EPSILON) return false;
    if (incoming === undefined || outgoing === undefined) return true;
    if (incoming !== outgoing && (offset < 0 ? incoming : outgoing) !== "targets") return false;
    return offset < 0 || !waypoint.stop || !(waypoint.turnInPlace || (waypoint.thetaOn && waypoint.theta !== target.deg));
  };
  // Distances shift with sampling density in the same way, so they are anchored to the waypoints too.
  let shared = [...path.targets, ...path.ranges].some((feature) => feature.anchor === "dist");
  path.ranges.forEach((range) => {
    if (range.anchor !== "wp") return;
    for (const [waypoint, local] of [[range.w0, range.t0], [range.w1, range.t1]]) {
      if (waypoint === undefined || local === undefined) continue;
      positions.push({ fraction: waypointAnchorFraction(waypointFractions, waypoint, local), waypoint, local, directed: false });
    }
  });
  const place = (fraction: number, target?: PlannerInput["path"]["targets"][number]) => {
    const directed = target !== undefined && isDirected(target);
    const near = positions.filter((position) => Math.abs(position.fraction - fraction) * sampled.length <= KNOT_MERGE_DISTANCE_M);
    if (near.length > 0) shared = true;
    const joined = near.find((position) => !target || (!directed && !position.directed
      && (position.local !== undefined || mayJoinWaypoint(position.waypoint, fraction - position.fraction, target))));
    if (joined) return joined;
    let waypoint = 0;
    while (waypoint < waypointFractions.length - 2 && waypointFractions[waypoint + 1] <= fraction) waypoint += 1;
    const start = waypointFractions[waypoint];
    const local = (fraction - start) / Math.max(EPSILON, waypointFractions[waypoint + 1] - start);
    const position = { fraction, waypoint, local, directed };
    positions.push(position);
    return position;
  };
  // A waypoint's fraction shifts slightly with sampling density, so anchor every position to the waypoints. Fixed
  // fractions would drift apart again on the finer grids that the planner validates on.
  // Targets that share a position cannot ask for different headings, so the last one along the path decides.
  const targetByPosition = new Map(path.targets
    .map((target) => ({ target, fraction: featureFraction(target, sampled, waypointFractions) }))
    .sort((first, second) => first.fraction - second.fraction)
    .map(({ target, fraction }) => [place(fraction, target), target] as const));
  const targets = [...targetByPosition].map(([{ fraction, waypoint, local }, { d: _distance, ...target }]) => (
    { ...target, anchor: "wp" as const, f: fraction, w: waypoint, t: local }
  ));
  const resolved = effectiveRanges(path, sampled);
  const ranges = path.ranges.map((range, index) => {
    if (range.anchor === "wp") return range;
    const { f0, f1 } = resolved[index];
    // Each edge can move by the merge distance, so a Zone too short to stay a Zone keeps both of its edges.
    if (Math.abs(f1 - f0) * sampled.length <= 3 * KNOT_MERGE_DISTANCE_M) return range;
    const start = place(f0), end = place(f1);
    const { d0: _start, d1: _end, ...rest } = range;
    return {
      ...rest, anchor: "wp" as const, f0: start.fraction, f1: end.fraction,
      w0: start.waypoint, t0: start.local, w1: end.waypoint, t1: end.local,
    };
  });
  return shared ? { ...path, targets, ranges } : path;
}

function nearestFractionIndex(samples: PlannerResult["samples"], fraction: number): number {
  return samples.reduce((nearest, sample, index) => (
    Math.abs(sample.f - fraction) < Math.abs(samples[nearest].f - fraction) ? index : nearest
  ), 0);
}

function localVelocityLimitsForViolations(
  path: PlannerInput["path"],
  base: PlannerResult,
  checked: PlannerResult,
  validation: ReturnType<typeof validateOptimizedTrajectory>,
  rotationError?: boolean,
): number[] | null {
  const limits = base.samples.map((sample) => Math.abs(sample.velocityMps));
  let changed = false;
  for (const violation of validation.violations) {
    const sample = checked.samples[violation.sampleIndex];
    if (!sample || violation.measured <= violation.limit + EPSILON) continue;
    if (!["drivetrain-velocity", "drivetrain-acceleration", "electrical-power", "angular-velocity", "angular-acceleration"].includes(violation.kind)) continue;
    const center = nearestFractionIndex(base.samples, sample.f);
    const exponent = violation.kind === "angular-acceleration" ? 0.5 : 1;
    const safetyFactor = violation.kind === "angular-acceleration" ? 0.95 : 0.99;
    const ratio = Math.max(0.05, Math.min(0.99,
      (violation.limit / violation.measured) ** exponent * safetyFactor,
    ));
    const radius = violation.kind === "drivetrain-acceleration" || violation.kind === "angular-acceleration" || violation.kind === "electrical-power"
      ? 8
      : 3;
    for (let offset = -radius; offset <= radius; offset += 1) {
      const index = center + offset;
      if (index <= 0 || index >= limits.length - 1) continue;
      const blend = Math.abs(offset) / (radius + 1);
      const localLimit = repairedSpeed(Math.abs(base.samples[index].velocityMps), Math.abs(base.samples[center].velocityMps), ratio, blend);
      if (localLimit < limits[index] - 1e-6) {
        limits[index] = Math.max(0, localLimit);
        changed = true;
      }
    }
  }
  if (rotationError) {
    const transitions = headingTransitionIntervalMask(path, base.samples, base.totalDistanceM);
    for (let index = 0; index < transitions.length; index += 1) {
      if (!transitions[index]) continue;
      for (const sampleIndex of [index, index + 1]) {
        if (sampleIndex <= 0 || sampleIndex >= limits.length - 1) continue;
        const recoveryLimit = Math.abs(base.samples[sampleIndex].velocityMps) * 0.9;
        if (recoveryLimit < limits[sampleIndex] - 1e-6) {
          limits[sampleIndex] = recoveryLimit;
          changed = true;
        }
      }
    }
  }
  return changed ? limits : null;
}

export function fixedPathSamples(result: PlannerResult) {
  let end = result.samples.length;
  while (end > 1
    && result.samples[end - 1].s - result.samples[end - 2].s <= EPSILON
    && result.samples[end - 1].t - result.samples[end - 2].t > EPSILON) {
    end -= 1;
  }
  return result.samples.slice(0, end);
}

export const planners: Record<TrajectoryPlannerId, TrajectoryPlanner> = {
  profiledSpline: profiledSplinePlanner,
  optimizedTrajectory: optimizedTrajectoryPlanner,
};

/**
 * Shared front end of fixed-path planning: drops legacy timing priority,
 * drops heading modes that a tank robot cannot follow, aligns targets and Zone edges that all but touch,
 * clamps limits to the robot's physical capability, and removes waits from
 * the moving solve (stationary actions re-insert them afterwards).
 */
export function canonicalPlanningInput(input: PlannerInput): {
  physicalInput: PlannerInput;
  planningInput: PlannerInput;
} {
  const canonicalPath = alignCloseFeatures(
    withDrivableHeadings(withoutLegacyTimingPriority(input.path), input.robot),
    input.samplesPerSegment ?? DEFAULT_SAMPLES_PER_SEGMENT,
  );
  const physicalInput = physicalPlannerInput(canonicalPath === input.path ? input : { ...input, path: canonicalPath });
  const { path } = physicalInput;
  const hasStationaryPause = path.waypoints.some((waypoint) => waypoint.turnInPlace || (waypoint.wait ?? 0) > 0);
  const planningInput = hasStationaryPause
    ? {
        ...physicalInput,
        path: {
          ...path,
          waypoints: path.waypoints.map((waypoint) => (waypoint.wait ?? 0) > 0 ? { ...waypoint, wait: 0 } : waypoint),
        },
      }
    : physicalInput;
  return { physicalInput, planningInput };
}

/**
 * How long the path takes after the planner's first timing solve: the base sample
 * grid under every constraint, before dense validation, repair, or refinement.
 * It costs a fraction of a full plan and lands within a few percent of the final
 * duration, so a search can use it to drop curves that are clearly too slow.
 * Returns null when that solve fails; the full planner then reports why.
 */
export function fixedGeometryFirstPassTime(input: PlannerInput): number | null {
  if (electricalConfigurationError(planningRobotForPath(input.robot, input.path))) return null;
  try {
    return firstPassDuration(canonicalPlanningInput(input).planningInput);
  } catch {
    return null;
  }
}

const rememberedPlans: Record<TrajectoryPlannerId, (input: PlannerInput) => PlannerResult> = {
  profiledSpline: rememberByInput(4, (input) => validatedPlanner("profiledSpline").generate(input)),
  optimizedTrajectory: rememberByInput(4, (input) => validatedPlanner("optimizedTrajectory").generate(input)),
};

/**
 * A planner family with coupled-drivetrain validation. Repeated plans of one
 * input share a solve, and every caller gets its own copy of the result to change.
 */
export function getPlanner(id: TrajectoryPlannerId): TrajectoryPlanner {
  return { id: planners[id].id, generate: (input) => structuredClone(rememberedPlans[id](input)) };
}

function validatedPlanner(id: TrajectoryPlannerId): TrajectoryPlanner {
  const planner = planners[id];
  return {
    id: planner.id,
    generate(input) {
      const electricalError = electricalConfigurationError(planningRobotForPath(input.robot, input.path));
      if (electricalError) throw new Error(electricalError);
      const maxAngDecel = input.path.constraints.maxAngDecel;
      if (maxAngDecel !== undefined && !Number.isFinite(maxAngDecel)) throw new Error("maxAngDecel must be a finite number");
      if (maxAngDecel !== undefined && maxAngDecel <= 0) throw new Error("maxAngDecel must be greater than zero");
      const { physicalInput, planningInput } = canonicalPlanningInput(input);
      const { path, robot } = physicalInput;
      // Both planner families need the same physics-aware fixed-geometry timing.
      // The optimized family may subsequently improve the corridor, while the
      // profiled family stops here. The legacy spline timing is still used as
      // the reachability seed inside optimizedTrajectoryPlanner.
      const generated = planner.id === "profiledSpline"
        ? {
            ...sharedFixedGeometryTiming(planningInput),
            planner: "profiledSpline" as const,
          }
        : sharedFixedGeometryTiming(planningInput);
      let rotated = applyRotationPriority(path, generated, robot);
      let timingBase = generated;
      const validatesRotatedTrajectory = planner.id === "profiledSpline"
        || (rotated.optimization?.status === "optimal"
          || rotated.optimization?.status === "feasible"
          || rotated.optimization?.status === "equivalent");
      if (validatesRotatedTrajectory) {
        let validation = validateOptimizedTrajectory(planningInput, rotated.samples, {
          angularKinematics: "sample", exportedTurns: true,
        });
        let rotationError = rotated.diagnostics.find((issue) => issue.severity === "error");
        for (let attempt = 0; attempt < 10 && (validation.violations.length > 0 || rotationError); attempt += 1) {
          const localLimits = localVelocityLimitsForViolations(
            path,
            timingBase,
            rotated,
            validation,
            Boolean(rotationError),
          );
          if (!localLimits) break;
          const retimed = retimeTrajectoryWithVelocityLimits(planningInput, timingBase, localLimits);
          if (!retimed) break;
          timingBase = retimed;
          rotated = applyRotationPriority(path, timingBase, robot);
          validation = validateOptimizedTrajectory(planningInput, rotated.samples, {
            angularKinematics: "sample", exportedTurns: true,
          });
          rotationError = rotated.diagnostics.find((issue) => issue.severity === "error");
        }
        const permitsBoundedWholePathRecovery = (path.startVel ?? 0) > EPSILON
          || (path.goalVel ?? 0) > EPSILON
          || (path.constraints.maxAngJerk ?? 0) > 0;
        if (permitsBoundedWholePathRecovery && (validation.violations.length > 0 || rotationError)) {
          const minimumScale = (path.constraints.maxAngJerk ?? 0) > 0 ? 0.01 : 0.4;
          for (let timingScale = 0.9; timingScale >= minimumScale; timingScale *= 0.9) {
            const slowed = applyRotationPriority(path, scaleTrajectoryTiming(timingBase, timingScale), robot);
            const slowedValidation = validateOptimizedTrajectory(planningInput, slowed.samples, {
              angularKinematics: "sample", exportedTurns: true,
            });
            const slowedRotationError = slowed.diagnostics.find((issue) => issue.severity === "error");
            if (slowedValidation.violations.length === 0 && !slowedRotationError) {
              rotated = slowed;
              validation = slowedValidation;
              rotationError = undefined;
              break;
            }
          }
        }
        const failureReason = rotationError?.message
          ?? (validation.violations.length > 0
            ? `Coupled trajectory validation found ${validation.violations.length} constraint violation${validation.violations.length === 1 ? "" : "s"}: ${validation.violations[0].message}`
            : undefined);
        if (planner.id === "profiledSpline") {
          if (failureReason) {
            rotated = {
              ...rotated,
              diagnostics: [...rotated.diagnostics, {
                severity: "error",
                path: `paths.${path.name}.planner`,
                message: failureReason,
              }],
            };
          }
          return addAngularLimitDiagnostics(path, addJerkDiagnostics(path, applyStationaryActions(path, rotated, robot)));
        }

        const optimization = rotated.optimization ?? generated.optimization!;
        if (validation.violations.length > 0 || rotationError) {
          const reason = failureReason!;
          const fallback = applyRotationPriority(path, profiledSplinePlanner.generate(planningInput), robot);
          rotated = {
            ...fallback,
            diagnostics: [...fallback.diagnostics, {
              severity: "warning",
              path: `paths.${path.name}.planner`,
              message: `Optimized trajectory fell back to profiled spline: ${reason}`,
            }],
            optimization: {
              ...optimization,
              plannerUsed: "profiledSpline",
              status: "internal-error",
              totalTimeS: fallback.totalTimeS,
              constraintViolations: validation.violations.length,
              fallback: true,
              fallbackReason: reason,
              validatedPoints: Math.max(optimization.validatedPoints ?? 0, validation.checkedPoints),
              activeConstraints: validation.activeConstraints,
            },
          };
        } else {
          rotated = {
            ...rotated,
            optimization: {
              ...optimization,
              status: optimization.status,
              constraintViolations: 0,
              validatedPoints: Math.max(optimization.validatedPoints ?? 0, validation.checkedPoints),
              activeConstraints: [...new Set([
                ...(optimization.activeConstraints ?? []),
                ...validation.activeConstraints,
              ])].sort(),
            },
          };
          if (!path.waypoints.some((waypoint) => waypoint.turnInPlace || waypoint.jiggle)) {
            const profiled = getPlanner("profiledSpline").generate({
              ...planningInput,
              samplesPerSegment: (planningInput.samplesPerSegment ?? DEFAULT_SAMPLES_PER_SEGMENT) * 2,
            });
            const profiledValidation = validateOptimizedTrajectory(
              physicalInput,
              fixedPathSamples(profiled),
              { angularKinematics: "sample" },
            );
            if (profiled.totalTimeS < rotated.totalTimeS - EPSILON
              && profiledValidation.violations.length === 0
              && !profiled.diagnostics.some((issue) => issue.severity === "error")) {
              rotated = {
                ...profiled,
                optimization: {
                  ...rotated.optimization!,
                  ...profiled.optimization,
                  // This candidate started at twice the caller's resolution.
                  refinementPasses: (profiled.optimization?.refinementPasses ?? 0) + 1,
                  plannerUsed: "profiledSpline",
                  status: "equivalent",
                  totalTimeS: profiled.totalTimeS,
                  maxVelocityMps: Math.max(...profiled.samples.map((sample) => Math.abs(sample.velocityMps))),
                  maxAccelerationMps2: Math.max(...profiled.samples.map((sample) => Math.abs(sample.accelerationMps2))),
                  constraintViolations: 0,
                  fallback: false,
                  fallbackReason: undefined,
                },
              };
            }
          }
        }
      }
      return addAngularLimitDiagnostics(path, addJerkDiagnostics(path, applyStationaryActions(path, rotated, robot)));
    },
  };
}
