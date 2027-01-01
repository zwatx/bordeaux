import { REBUILT_2026_FIELD } from "../../core/field/rebuilt2026";
import { wrapDegrees } from "../../core/math/angles";
import { deriveHeadingGeometry } from "../../core/math/pm";
import { DEFAULT_SAMPLES_PER_SEGMENT } from "../../core/planners/limits";
import { clampWorldPoint } from "../../core/project/defaults";
import type { ControlPoint, HeadingMode, PathDoc, RobotConfig, Waypoint } from "../../core/types";

// Looking at a point for a whole path is stored as the existing per-segment "Look at" on every segment, all with the
// same point. The file format is unchanged. Older builds plan the same headings, or refuse to export a path that drives
// over its point.

/** A whole-path aim read back from a path's segments. */
export interface PathLookAt {
  point: ControlPoint;
  /** Segments that face the point. */
  segments: number[];
  /** Segments the user set to face something else. */
  others: number[];
}

const samePoint = (a: ControlPoint | undefined, b: ControlPoint | undefined) => Boolean(a && b) && a!.x === b!.x && a!.y === b!.y;

/**
 * The point a path looks at, or null. A segment that follows the path's own facing means the path is not aimed: looking
 * at a point is then only that segment's setting. With several points, the one most segments share is the path's, and
 * at least half of them have to.
 */
export function pathLookAt(path: Pick<PathDoc, "waypoints">): PathLookAt | null {
  const count = path.waypoints.length - 1;
  const groups: PathLookAt[] = [];
  for (let index = 0; index < count; index += 1) {
    const { segmentHeadingMode, segmentLookAt } = path.waypoints[index];
    if (!segmentHeadingMode) return null;
    if (segmentHeadingMode !== "lookAt" || !segmentLookAt) continue;
    const group = groups.find((candidate) => samePoint(candidate.point, segmentLookAt));
    if (group) group.segments.push(index);
    else groups.push({ point: { ...segmentLookAt }, segments: [index], others: [] });
  }
  const aim = groups.reduce<PathLookAt | null>((best, group) => !best || group.segments.length > best.segments.length ? group : best, null);
  if (!aim || aim.segments.length * 2 < count) return null;
  for (let index = 0; index < count; index += 1) if (!aim.segments.includes(index)) aim.others.push(index);
  return aim;
}

/** What aiming a path replaced, so the editor can say so. */
export interface LookAtReplaced {
  /** Segments that had their own facing, even one that matches the path's. */
  segments: number;
  /** Turns in place partway, which would turn the robot away from the point. */
  turns: number;
}

/**
 * Makes every segment look at `point`. Waypoint headings and rotation targets stay in the path, unused until the
 * facing changes again. A turn in place partway cannot stay: the next segment starts facing the point.
 */
export function lookAtPath(path: PathDoc, point: ControlPoint): LookAtReplaced {
  const before = pathLookAt(path);
  const replaced: LookAtReplaced = { segments: 0, turns: 0 };
  path.waypoints.slice(0, -1).forEach((waypoint, index) => {
    if (waypoint.segmentHeadingMode && !before?.segments.includes(index)) replaced.segments += 1;
    if (index > 0 && waypoint.turnInPlace) { delete waypoint.turnInPlace; replaced.turns += 1; }
    waypoint.segmentHeadingMode = "lookAt";
    waypoint.segmentLookAt = clampWorldPoint(point);
  });
  return replaced;
}

/** Sets the facing for the path. Segments that looked at the path's point follow it; ones set on their own do not. */
export function setPathFacing(path: PathDoc, mode: HeadingMode): PathDoc {
  pathLookAt(path)?.segments.forEach((index) => {
    delete path.waypoints[index].segmentHeadingMode;
    delete path.waypoints[index].segmentLookAt;
  });
  path.headingMode = mode;
  return path;
}

/**
 * After waypoints are added or reordered, a segment left without its own facing keeps looking at the path's point. A
 * turn in place that ended the path still ends it: partway, it would turn the robot away from the point. When the new
 * end has a turn of its own, both stay, and the segment after the earlier one is set by hand, as for any turn partway.
 */
export function keepLookAt(path: PathDoc, aim: PathLookAt | null, oldEnd: Waypoint): void {
  if (!aim) return;
  const end = path.waypoints[path.waypoints.length - 1];
  if (oldEnd.turnInPlace && end.turnInPlace && oldEnd !== end && oldEnd !== path.waypoints[0]) {
    Object.assign(oldEnd, { theta: oldEnd.turnInPlace.headingDeg, thetaOn: true, segmentHeadingMode: "manual" });
  } else if (oldEnd.turnInPlace && !end.turnInPlace) {
    end.turnInPlace = oldEnd.turnInPlace;
    end.stop = true; end.linked = false;
    delete oldEnd.turnInPlace;
  }
  path.waypoints.slice(0, -1).forEach((waypoint) => {
    if (waypoint.segmentHeadingMode) return;
    waypoint.segmentHeadingMode = "lookAt";
    waypoint.segmentLookAt = { ...aim.point };
  });
}

/** Moves the point these segments look at. A drag names them once, so passing over another point never picks it up. */
export function moveLookAt(path: PathDoc, segments: readonly number[], point: ControlPoint): PathDoc {
  segments.forEach((index) => { if (path.waypoints[index]?.segmentLookAt) path.waypoints[index].segmentLookAt = clampWorldPoint(point); });
  return path;
}

/** Samples per segment in the densest check the planner makes, so a point it drives over is not missed between samples. */
const PLANNER_CHECK_SAMPLES = DEFAULT_SAMPLES_PER_SEGMENT * 8;

/**
 * The way the robot faces when a path ends, in field degrees. One that ends looking at a point has no heading saved
 * there, so it comes from the planned end, or from the path's shape while the plan is not ready.
 */
export function endFacingDeg(path: PathDoc, robot: RobotConfig, plannedEnd?: { heading: number }): number {
  const end = path.waypoints[path.waypoints.length - 1], last = path.waypoints[path.waypoints.length - 2];
  if (robot.drive === "tank" || last?.segmentHeadingMode !== "lookAt") return end.theta || 0;
  if (plannedEnd) return wrapDegrees(plannedEnd.heading * 180 / Math.PI);
  const facing = end.turnInPlace?.headingDeg ?? deriveHeadingGeometry(path, robot, PLANNER_CHECK_SAMPLES).head.at(-1)! * 180 / Math.PI;
  return wrapDegrees(facing + (path.driveBackward ? 180 : 0));
}

// To a tenth of a millimeter, so a middle that computes as -1e-16 is 0.
const middle = (low: number, high: number) => Math.round((low + high) * 5000) / 10000 + 0;
const HUBS = REBUILT_2026_FIELD.landmarks.flatMap(({ id, name, bounds }) => bounds && (id === "blue-hub" || id === "red-hub")
  ? [{ name, bounds, center: { x: middle(bounds.xMin, bounds.xMax), y: middle(bounds.yMin, bounds.yMax) } }] : []);

/** A dragged point this close to the middle of a HUB snaps to it. */
const HUB_SNAP_M = 0.15;

/** A click anywhere on a HUB means the middle of it. */
export function pickedLookAt(point: ControlPoint): ControlPoint {
  const hub = HUBS.find(({ bounds }) => point.x >= bounds.xMin && point.x <= bounds.xMax && point.y >= bounds.yMin && point.y <= bounds.yMax);
  return hub ? { ...hub.center } : point;
}

export function draggedLookAt(point: ControlPoint): ControlPoint {
  const hub = HUBS.find(({ center }) => Math.hypot(center.x - point.x, center.y - point.y) <= HUB_SNAP_M);
  return hub ? { ...hub.center } : point;
}

/** The HUB on the side of the field where the path starts. */
export function nearestHub(path: Pick<PathDoc, "waypoints">): { name: string; center: ControlPoint } {
  const x = path.waypoints[0]?.x ?? 0;
  return HUBS.reduce((best, hub) => Math.abs(hub.center.x - x) < Math.abs(best.center.x - x) ? hub : best);
}

/** The name of a landmark at a look-at point, for display. */
export function lookAtName(point: ControlPoint): string | null {
  return HUBS.find(({ center }) => Math.hypot(center.x - point.x, center.y - point.y) < 0.005)?.name ?? null;
}
