import { clampWorldPoint } from "../math/fieldBounds";
import { wrapRadians } from "../math/angles";
import { deriveHeadingGeometry } from "../math/pm";
import { waypointHeadingSemantics } from "../math/waypointHeading";
import { DEFAULT_SAMPLES_PER_SEGMENT } from "../planners/limits";
import { segmentHeadingLaws } from "../planners/headingTransitions";
import { robotParts } from "../robotParts";
import type { BordeauxProject, ControlPoint, PathDoc, RobotConfig, Waypoint } from "../types";

/*
 * A waypoint with `place` keeps a part of the robot on a field point. What the user chose is the part and the point;
 * the waypoint's x and y are worked out here from them, the part's place on the robot and the heading the robot arrives
 * with, and worked out again whenever one of those changes. Everything downstream (planning, export, Optimize, older
 * files) goes on reading x and y.
 */

/** A waypoint this close to where its part puts it is left alone, so saving, reopening and undoing never creep. */
const SETTLED_M = 1e-7;
const MAX_PASSES = 40;
const DEG = Math.PI / 180;

/** Whether a waypoint puts a part of the robot, rather than its center, on its point. */
export const usesPlacement = (path: Pick<PathDoc, "waypoints">): boolean => Array.isArray(path?.waypoints) && path.waypoints.some((waypoint) => waypoint?.place !== undefined);

/** Where a robot-local point is on the field. */
export function partOnField(center: ControlPoint, headingRad: number, part: ControlPoint): ControlPoint {
  const cos = Math.cos(headingRad), sin = Math.sin(headingRad);
  return { x: center.x + part.x * cos - part.y * sin, y: center.y + part.x * sin + part.y * cos };
}

/** The facing the robot arrives at a waypoint with: a segment heading law. */
const arrivalLaw = (path: PathDoc, index: number, robot: Pick<RobotConfig, "drive">) => segmentHeadingLaws(path, robot.drive === "tank")[Math.max(0, index - 1)] ?? "";

/**
 * Whether the heading at a waypoint stays put when only the curve around it changes: one set there, or one that faces
 * a point. Following the path, or passing through on the way between two headings, does not.
 */
export function headingIgnoresCurve(path: PathDoc, index: number, robot: Pick<RobotConfig, "drive">): boolean {
  return arrivalLaw(path, index, robot).startsWith("lookAt:")
    || waypointHeadingSemantics(path.waypoints[index], index, segmentHeadingLaws(path, robot.drive === "tank")).arrival;
}

/** The heading the robot arrives at each listed waypoint with, radians, including the half turn of driving backward. */
function arrivalHeadings(path: PathDoc, robot: RobotConfig, indices: readonly number[]): number[] {
  const laws = segmentHeadingLaws(path, robot.drive === "tank"), reverse = path.driveBackward ? Math.PI : 0;
  const curves = new Map<number, ReturnType<typeof deriveHeadingGeometry>>();
  return indices.map((index) => {
    const waypoint = path.waypoints[index];
    // A set heading needs no curve, which keeps dragging such a waypoint as cheap as any other.
    if (path.waypoints.length < 2 || waypointHeadingSemantics(waypoint, index, laws).arrival) return waypoint.theta * DEG + reverse;
    // Where the facing changes, the robot arrives with the heading of the last step before the waypoint, so small steps.
    const changes = index > 0 && index < laws.length && (laws[index - 1] !== laws[index] || waypoint.turnInPlace !== undefined);
    // A corner between two stretches that follow the path is rounded off over the steps around it, so those are small too.
    const density = DEFAULT_SAMPLES_PER_SEGMENT * (changes || (index > 0 && laws[index] === "tangent") ? 8 : 1);
    const curve = curves.get(density) ?? deriveHeadingGeometry(path, robot, density);
    curves.set(density, curve);
    return curve.head[curve.wpIdx[index] - (changes ? 1 : 0)] + reverse;
  });
}

const moved = (waypoint: Waypoint, x: number, y: number): Waypoint => {
  const dx = x - waypoint.x, dy = y - waypoint.y;
  return { ...waypoint, x, y,
    prevC: { x: waypoint.prevC.x + dx, y: waypoint.prevC.y + dy }, nextC: { x: waypoint.nextC.x + dx, y: waypoint.nextC.y + dy } };
};

const finitePoint = (point: ControlPoint | undefined): boolean => Number.isFinite(point?.x) && Number.isFinite(point?.y);

/**
 * The path with every placed waypoint where its part is on its point. Returns `path` itself when nothing has to move.
 * Handles move with their waypoint, so the curve keeps its shape there. Where the heading depends on the position, as
 * when looking at a point, the position is solved for. A waypoint whose part this robot doesn't have stays put, and a
 * robot center that would leave the field stops at its edge; the plan reports both (planners/placementIssues.ts).
 */
export function placeWaypoints(path: PathDoc, robot: RobotConfig): PathDoc {
  if (!usesPlacement(path)) return path;
  const parts = new Map(robotParts(robot).map((part) => [part.id, part.centerM]));
  // Runs while loading too, before the file is validated, so anything unreadable is left for validation to name.
  const indices = path.waypoints.flatMap((waypoint, index) => waypoint?.place && parts.has(waypoint.place.part) && finitePoint(waypoint.place.point)
    && finitePoint(waypoint) && finitePoint(waypoint.prevC) && finitePoint(waypoint.nextC) && Number.isFinite(waypoint.theta) ? [index] : []);
  if (!indices.length || path.waypoints.some((waypoint) => !finitePoint(waypoint) || !finitePoint(waypoint.prevC) || !finitePoint(waypoint.nextC))) return path;

  let current = path, best = path, bestError = Infinity, step = 1;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    let headings: number[];
    try { headings = arrivalHeadings(current, robot, indices); } catch { return path; }
    const goals = indices.map((index, at) => {
      const { part, point } = current.waypoints[index].place!, offset = partOnField({ x: 0, y: 0 }, headings[at], parts.get(part)!);
      return clampWorldPoint({ x: point.x - offset.x, y: point.y - offset.y });
    });
    const error = Math.max(...indices.map((index, at) => Math.hypot(goals[at].x - current.waypoints[index].x, goals[at].y - current.waypoints[index].y)));
    if (!Number.isFinite(error)) return path;
    if (error < bestError) { best = current; bestError = error; }
    // Not closing in: the heading swings further than the position moves. Smaller steps settle it.
    else step = Math.max(step / 2, 1 / 16);
    if (error <= SETTLED_M) break;
    const waypoints = current.waypoints.slice();
    indices.forEach((index, at) => {
      const waypoint = waypoints[index];
      waypoints[index] = moved(waypoint, waypoint.x + (goals[at].x - waypoint.x) * step, waypoint.y + (goals[at].y - waypoint.y) * step);
    });
    current = { ...current, waypoints };
  }
  return best;
}

/** The project with every path's placed waypoints settled for its selected robot. Returns `project` itself when nothing moves. */
export function placeProjectWaypoints<T extends Pick<BordeauxProject, "paths" | "robot">>(project: T): T {
  let changed = false;
  const paths = project.paths.map((path) => {
    const next = placeWaypoints(path, project.robot);
    if (next !== path) changed = true;
    return next;
  });
  return changed ? { ...project, paths } : project;
}

/**
 * The point a waypoint is about, which the field marker, dragging and typed X and Y all use: its part's point when it
 * has one, otherwise the robot center.
 */
export const waypointPoint = (waypoint: Waypoint): ControlPoint => waypoint.place?.point ?? waypoint;

/** How many waypoints put each part on their point, by part id. */
export function countPartUses(paths: readonly PathDoc[]): Record<string, number> {
  const uses: Record<string, number> = {};
  for (const { place } of paths.flatMap((path) => path.waypoints)) if (place) uses[place.part] = (uses[place.part] ?? 0) + 1;
  return uses;
}

/** Moves a waypoint and the point its part is on together, so the part stays on the same place relative to it. */
export function shiftPlacement(waypoint: Waypoint, dx: number, dy: number): void {
  if (waypoint.place) waypoint.place = { ...waypoint.place, point: { x: waypoint.place.point.x + dx, y: waypoint.place.point.y + dy } };
}

/**
 * Puts a part of the robot on the waypoint's point, or its center when `part` is null. The point stays and the robot
 * moves. A heading the robot only passed through is set as it is, so an edit elsewhere can't swing the part's approach;
 * it can be freed again like any heading. `at` puts the part on another point.
 */
export function setWaypointPart(path: PathDoc, index: number, part: string | null, robot: RobotConfig, at?: ControlPoint): PathDoc {
  const waypoint = path.waypoints[index];
  if (!waypoint || part === (waypoint.place?.part ?? null)) return path;
  const { x, y } = at ?? waypointPoint(waypoint), point = { x, y };
  let next = { ...waypoint };
  if (part === null) {
    delete next.place;
    next = moved(next, point.x, point.y);
  } else {
    if (path.waypoints.length > 1 && !headingIgnoresCurve(path, index, robot) && arrivalLaw(path, index, robot) !== "tangent") {
      const degrees = (arrivalHeadings(path, robot, [index])[0] - (path.driveBackward ? Math.PI : 0)) / DEG;
      next.theta = Math.round(wrapRadians(degrees * DEG) / DEG * 10) / 10;
      next.thetaOn = true;
    }
    next.place = { part, point };
  }
  const waypoints = path.waypoints.slice();
  waypoints[index] = next;
  return placeWaypoints({ ...path, waypoints }, robot);
}
