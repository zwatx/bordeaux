import { partOnField, usesPlacement } from "../project/partPlacement";
import { robotParts } from "../robotParts";
import type { PathDoc, PlannerResult, RobotConfig, TrajectorySample } from "../types";
import { orderedWaypointSampleIndices } from "./waypointSamples";

/** Farthest a part may be from its point as the robot arrives. Below what a robot can follow, above what sampling adds. */
export const PLACEMENT_TOLERANCE_M = 0.01;

export interface PlacementMiss {
  waypoint: number;
  /** The part that misses. Absent when this robot doesn't have the part the waypoint names. */
  part?: string;
  missM?: number;
}

/** The sample the robot arrives at a waypoint with, before any turn in place there. */
function arrivalSample(result: PlannerResult, index: number, boundary: number): TrajectorySample | undefined {
  const turn = result.stationaryActions?.find((action) => action.kind === "turn" && action.waypointIndex === index);
  return (turn && result.samples.find((sample) => Math.abs(sample.t - turn.startTimeS) < 1e-6)) ?? result.samples[boundary];
}

/** How far each placed part is from its point in a planned trajectory, meters, by waypoint. Parts the robot lacks are left out. */
export function placementErrors(path: PathDoc, robot: RobotConfig, result: PlannerResult): Array<{ waypoint: number; part: string; missM: number }> {
  if (!usesPlacement(path) || !result.samples.length) return [];
  const parts = new Map(robotParts(robot).map((part) => [part.id, part]));
  const boundaries = result.waypointSampleIndices ?? orderedWaypointSampleIndices(path.waypoints, result.samples, { fallback: "full" });
  return path.waypoints.flatMap(({ place }, waypoint) => {
    const part = place && parts.get(place.part), sample = part && arrivalSample(result, waypoint, boundaries[waypoint]);
    if (!sample) return [];
    const at = partOnField(sample, sample.headingRad, part!.centerM);
    return [{ waypoint, part: part!.name, missM: Math.hypot(at.x - place!.point.x, at.y - place!.point.y) }];
  });
}

/** Every waypoint whose part is missing from this robot or not on its point in the finished plan. */
export function placementMisses(path: PathDoc, robot: RobotConfig, result: PlannerResult): PlacementMiss[] {
  if (!usesPlacement(path)) return [];
  const known = new Set(robotParts(robot).map((part) => part.id));
  const missing = path.waypoints.flatMap(({ place }, waypoint): PlacementMiss[] => place && !known.has(place.part) ? [{ waypoint }] : []);
  // A path with another problem has no trustworthy arrivals, and that problem comes first.
  const measurable = !result.diagnostics.some((issue) => issue.severity === "error" && !issue.path.endsWith(".place"));
  return [...missing, ...(measurable ? placementErrors(path, robot, result).filter(({ missM }) => missM > PLACEMENT_TOLERANCE_M) : [])]
    .sort((left, right) => left.waypoint - right.waypoint);
}

/** How planner messages name a waypoint. */
export const waypointLabel = (index: number, count: number) => index === 0 ? "the start" : index === count - 1 ? "the end" : `waypoint ${index}`;

/** Refuses a plan that doesn't put each part on its point, so no export, Push or Optimize result can. */
export function addPlacementDiagnostics(path: PathDoc, robot: RobotConfig, result: PlannerResult): PlannerResult {
  const misses = placementMisses(path, robot, result);
  if (!misses.length) return result;
  return { ...result, diagnostics: [...result.diagnostics, ...misses.map(({ waypoint, part, missM }) => ({
    severity: "error" as const,
    path: `paths.${path.name}.waypoints[${waypoint}].place`,
    message: part === undefined
      ? `The robot has no part for ${waypointLabel(waypoint, path.waypoints.length)} to put on its point`
      : `${part} misses its point at ${waypointLabel(waypoint, path.waypoints.length)} by ${(missM! * 100).toFixed(1)} cm`,
  }))] };
}
