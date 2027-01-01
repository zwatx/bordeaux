import { clampWorldPoint, FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../math/fieldBounds";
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
const MAX_PASSES = 80;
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

/**
 * Where the robot's center can be with a part on `point` while its front (its back when driving backward) faces
 * `target`. Two places when the target is between the center and the part, since the part can also be on the near side.
 * None when the part is further to the side than the target is from the point, or can only be reached facing away.
 */
function facingCenters(point: ControlPoint, target: ControlPoint, part: ControlPoint, center: ControlPoint, backward: boolean): ControlPoint[] {
  const away = { x: target.x - point.x, y: target.y - point.y }, side = backward ? -1 : 1;
  if (Math.hypot(away.x, away.y) < 1e-9) return Math.abs(part.y) < 1e-5 && side * part.x > 1e-6 ? centersAround(point, Math.abs(part.x), center) : [];
  const ahead2 = away.x ** 2 + away.y ** 2 - part.y ** 2;
  if (ahead2 < -1e-9) return [];
  const ahead = Math.sqrt(Math.max(0, ahead2));
  return [side * ahead, -side * ahead].filter((forward) => side * (part.x + forward) > 1e-6).map((forward) => {
    const offset = partOnField({ x: 0, y: 0 }, Math.atan2(away.y, away.x) - Math.atan2(-part.y, forward), part);
    return { x: point.x - offset.x, y: point.y - offset.y };
  });
}

/**
 * A part on the target itself faces it from anywhere around it, so the robot stays on the side it is on. Where that is
 * off the field, it can be wherever the circle around the point crosses the field's edge.
 */
function centersAround(point: ControlPoint, radius: number, center: ControlPoint): ControlPoint[] {
  const from = Math.atan2(center.y - point.y, center.x - point.x);
  const nearest = { x: point.x + radius * Math.cos(from), y: point.y + radius * Math.sin(from) };
  if (onField(nearest)) return [nearest];
  const across = (distance: number) => { const along = Math.sqrt(radius ** 2 - distance ** 2); return [along, -along]; };
  const crossings = [
    ...[FIELD_X_MIN, FIELD_X_MAX].flatMap((x) => across(x - point.x).map((along) => ({ x, y: point.y + along }))),
    ...[FIELD_Y_MIN, FIELD_Y_MAX].flatMap((y) => across(y - point.y).map((along) => ({ x: point.x + along, y }))),
  ].filter(onField);
  return crossings.length ? crossings : [nearest];
}

const between = (from: ControlPoint, to: ControlPoint) => Math.hypot(to.x - from.x, to.y - from.y);
/** How far a point is outside the field. */
const outside = (point: ControlPoint) => between(point, clampWorldPoint(point));
/** False for a point that isn't a number, which a circle that never reaches an edge gives. */
const onField = (point: ControlPoint) => outside(point) === 0;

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
 * Handles move with their waypoint, so the curve keeps its shape there. A set heading or one facing a point gives the
 * position directly. One that follows the curve depends on the position in turn, so those are solved together, and stay
 * put if they never agree. So does a waypoint whose part this robot doesn't have. A robot center that would leave the
 * field stops at its edge. The plan reports every part that is off its point (planners/placementIssues.ts).
 */
export function placeWaypoints(path: PathDoc, robot: RobotConfig): PathDoc {
  if (!usesPlacement(path)) return path;
  const parts = new Map(robotParts(robot).map((part) => [part.id, part.centerM]));
  // Runs while loading too, before the file is validated, so anything unreadable is left for validation to name.
  if (path.waypoints.some((waypoint) => !finitePoint(waypoint) || !finitePoint(waypoint.prevC) || !finitePoint(waypoint.nextC))) return path;
  const indices = path.waypoints.flatMap((waypoint, index) => waypoint.place && parts.has(waypoint.place.part) && finitePoint(waypoint.place.point)
    && Number.isFinite(waypoint.theta) ? [index] : []);

  const centerAt = (index: number, heading: number) => {
    const { part, point } = path.waypoints[index].place!, offset = partOnField({ x: 0, y: 0 }, heading, parts.get(part)!);
    return { x: point.x - offset.x, y: point.y - offset.y };
  };

  const waypoints = path.waypoints.slice(), onCurve: number[] = [];
  try {
    for (const index of indices) {
      const waypoint = waypoints[index], law = arrivalLaw(path, index, robot);
      const target = law.startsWith("lookAt:") ? path.waypoints[Math.max(0, index - 1)].segmentLookAt : undefined;
      if (!headingIgnoresCurve(path, index, robot) || (law.startsWith("lookAt:") && !target)) { onCurve.push(index); continue; }
      const centers = target ? facingCenters(waypoint.place!.point, target, parts.get(waypoint.place!.part)!, waypoint, path.driveBackward === true)
        : [centerAt(index, arrivalHeadings(path, robot, [index])[0])];
      if (!centers.length) continue;
      // The one on the field, and of two the one the robot is already closer to, so it never jumps across the target.
      const to = clampWorldPoint(centers.reduce((best, center) => (outside(center) - outside(best) || between(waypoint, center) - between(waypoint, best)) < 0 ? center : best));
      if (between(waypoint, to) > SETTLED_M) waypoints[index] = moved(waypoint, to.x, to.y);
    }
  } catch { return path; }
  const settled = waypoints.some((waypoint, index) => waypoint !== path.waypoints[index]) ? { ...path, waypoints } : path;
  if (!onCurve.length) return settled;

  let current = settled, bestError = Infinity, step = 1;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    let goals: ControlPoint[];
    try { goals = arrivalHeadings(current, robot, onCurve).map((heading, at) => clampWorldPoint(centerAt(onCurve[at], heading))); } catch { return settled; }
    const error = Math.max(...onCurve.map((index, at) => between(current.waypoints[index], goals[at])));
    if (error <= SETTLED_M) return current;
    if (!Number.isFinite(error)) return settled;
    // Not closing in: the heading swings further than the position moves. Smaller steps settle it.
    if (error >= bestError) step = Math.max(step / 2, 1 / 16);
    bestError = Math.min(bestError, error);
    const next = current.waypoints.slice();
    onCurve.forEach((index, at) => {
      const waypoint = next[index];
      next[index] = moved(waypoint, waypoint.x + (goals[at].x - waypoint.x) * step, waypoint.y + (goals[at].y - waypoint.y) * step);
    });
    current = { ...current, waypoints: next };
  }
  return settled;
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

/** Whether a waypoint shares its position, directly or through other links, with one that puts a part on a point. */
export function sharesPlacedPoint(project: Pick<BordeauxProject, "paths" | "pathLinks">, pathId: string, index: number): boolean {
  const byId = new Map(project.paths.map((path) => [path.id, path.waypoints]));
  const start = byId.get(pathId)?.[index];
  if (!start) return false;
  const shared = new Set([start]);
  // Iterating a set also visits what is added on the way.
  for (const waypoint of shared) {
    if (waypoint.positionLink) for (const other of project.paths.flatMap((path) => path.waypoints)) if (other.positionLink === waypoint.positionLink) shared.add(other);
    for (const link of project.pathLinks ?? []) {
      const ends = [byId.get(link.fromPathId)?.at(-1), byId.get(link.toPathId)?.[0]];
      if (ends[0] && ends[1] && ends.includes(waypoint)) { shared.add(ends[0]); shared.add(ends[1]); }
    }
  }
  return [...shared].some((waypoint) => waypoint.place);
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
