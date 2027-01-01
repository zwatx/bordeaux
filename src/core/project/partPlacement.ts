import { clampWorldPoint, FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../math/fieldBounds";
import { wrapRadians } from "../math/angles";
import { deriveHeadingGeometry } from "../math/pm";
import { waypointHeadingSemantics } from "../math/waypointHeading";
import { DEFAULT_SAMPLES_PER_SEGMENT } from "../planners/limits";
import { segmentHeadingLaws } from "../planners/headingTransitions";
import { robotParts } from "../robotParts";
import type { BordeauxProject, ControlPoint, PathDoc, RobotConfig, Waypoint } from "../types";
import { connectedKeys, memberKey, positionGraph } from "./linkedPositions";

/*
 * A waypoint with `place` keeps a part of the robot on a field point. What the user chose is the part and the point;
 * the waypoint's x and y are worked out here from them, the part's place on the robot and the heading the robot arrives
 * with, and worked out again whenever one of those changes. Everything downstream (planning, export, Optimize, older
 * files) goes on reading x and y.
 *
 * Waypoints linked to one position hold one part between them. The others are where the robot is with that part on its
 * point, and follow it.
 */

/** A waypoint this close to where its part puts it is left alone, so saving, reopening and undoing never creep. */
const SETTLED_M = 1e-7;
const MAX_PASSES = 80;
const MAX_STALLED = 12;
const MAX_ROUNDS = 4;
const SEARCH_STEPS = 72;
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

const same = (a: ControlPoint, b: ControlPoint) => a.x === b.x && a.y === b.y;
const between = (from: ControlPoint, to: ControlPoint) => Math.hypot(to.x - from.x, to.y - from.y);
/** How far a point is outside the field. One worked out to be on the edge can come out a rounding error past it. */
const outside = (point: ControlPoint) => { const past = between(point, clampWorldPoint(point)); return past < 1e-9 ? 0 : past; };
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
/** Runs while loading too, before the file is validated, so anything unreadable is left for validation to name. */
const readable = (path: PathDoc): boolean => Array.isArray(path?.waypoints)
  && path.waypoints.every((waypoint) => finitePoint(waypoint) && finitePoint(waypoint.prevC) && finitePoint(waypoint.nextC));

/** A placed waypoint, by path and waypoint index, and the waypoints that share its position. */
interface Spot { pi: number; wi: number; part: ControlPoint; followers: ReadonlyArray<{ pi: number; wi: number }> }

/** `paths` with the robot of a spot at `to`, and every waypoint that follows it at exactly the same place, so an edit can't mistake one for moved. */
function moveSpot(paths: readonly PathDoc[], spot: Spot, to: ControlPoint): PathDoc[] {
  const next = paths.slice(), copied = new Set<number>();
  for (const { pi, wi } of [spot, ...spot.followers]) {
    const waypoint = next[pi].waypoints[wi];
    if (same(waypoint, to)) continue;
    if (!copied.has(pi)) { next[pi] = { ...next[pi], waypoints: next[pi].waypoints.slice() }; copied.add(pi); }
    next[pi].waypoints[wi] = moved(waypoint, to.x, to.y);
  }
  return next;
}

const centerAt = (paths: readonly PathDoc[], spot: Spot, heading: number): ControlPoint => {
  const { point } = paths[spot.pi].waypoints[spot.wi].place!, offset = partOnField({ x: 0, y: 0 }, heading, spot.part);
  return { x: point.x - offset.x, y: point.y - offset.y };
};

/** Where a heading that stays put when the curve changes puts the robot. Null when its heading follows the curve. */
function fixedCenter(paths: readonly PathDoc[], spot: Spot, robot: RobotConfig): ControlPoint | null {
  const path = paths[spot.pi], waypoint = path.waypoints[spot.wi];
  const target = lookAtTarget(path, spot.wi, robot);
  if (!headingIgnoresCurve(path, spot.wi, robot) || target === null) return null;
  const centers = target ? facingCenters(waypoint.place!.point, target, spot.part, waypoint, path.driveBackward === true)
    : [centerAt(paths, spot, arrivalHeadings(path, robot, [spot.wi])[0])];
  // None means no heading both faces the target and reaches the point: the robot stays, and the plan reports the part.
  // Of two, the one on the field, then the one the robot is already closer to, so it never jumps across the target.
  return centers.length ? clampWorldPoint(centers.reduce((best, center) => (outside(center) - outside(best) || between(waypoint, center) - between(waypoint, best)) < 0 ? center : best)) : waypoint;
}

/** The point the robot arrives facing: undefined when it doesn't face one, null when the path doesn't say which. */
function lookAtTarget(path: PathDoc, index: number, robot: Pick<RobotConfig, "drive">): ControlPoint | null | undefined {
  return arrivalLaw(path, index, robot).startsWith("lookAt:") ? path.waypoints[Math.max(0, index - 1)].segmentLookAt ?? null : undefined;
}

/**
 * The spots whose heading follows the curve, which their own position shapes in turn. Steps toward where each heading
 * puts the robot, which settles at once on most curves. Null when they don't agree.
 */
function stepToAgreement(start: readonly PathDoc[], spots: readonly Spot[], robot: RobotConfig): readonly PathDoc[] | null {
  let current = start, bestError = Infinity, step = 1, stalled = 0;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const goals = spots.map((spot) => clampWorldPoint(centerAt(current, spot, arrivalHeadings(current[spot.pi], robot, [spot.wi])[0])));
    const error = Math.max(...spots.map((spot, at) => between(current[spot.pi].waypoints[spot.wi], goals[at])));
    if (error <= SETTLED_M) return current;
    if (!Number.isFinite(error)) return null;
    // Not closing in: the heading swings further than the position moves. Smaller steps settle it.
    if (error >= bestError) step = Math.max(step / 2, 1 / 16);
    stalled = error < bestError * 0.99 ? 0 : stalled + 1;
    if (stalled > MAX_STALLED) return null;
    bestError = Math.min(bestError, error);
    spots.forEach((spot, at) => {
      const waypoint = current[spot.pi].waypoints[spot.wi];
      current = moveSpot(current, spot, { x: waypoint.x + (goals[at].x - waypoint.x) * step, y: waypoint.y + (goals[at].y - waypoint.y) * step });
    });
  }
  return null;
}

/**
 * Where the robot of one spot can be when stepping there fails, as on a straight stretch shorter than the part reaches:
 * every heading is tried in turn, and where the curve answers with that same heading, the robot fits. The nearest on the
 * field is used, or null when there is none.
 */
function searchHeadings(paths: readonly PathDoc[], spot: Spot, robot: RobotConfig): ControlPoint | null {
  const here = paths[spot.pi].waypoints[spot.wi];
  const off = (heading: number) => wrapRadians(arrivalHeadings(moveSpot(paths, spot, centerAt(paths, spot, heading))[spot.pi], robot, [spot.wi])[0] - heading);
  let best: ControlPoint | null = null, from = -Math.PI, offFrom = off(from);
  for (let index = 1; index <= SEARCH_STEPS; index += 1) {
    const to = -Math.PI + index * 2 * Math.PI / SEARCH_STEPS, offTo = off(to);
    // A jump of half a turn changes sign too, without passing zero.
    if (offFrom * offTo <= 0 && Math.abs(offFrom - offTo) < Math.PI) {
      let low = from, high = to, offLow = offFrom;
      for (let halving = 0; halving < 48; halving += 1) {
        const middle = (low + high) / 2, offMiddle = off(middle);
        if (Math.abs(offMiddle) < 1e-10) { low = high = middle; break; }
        if (offLow * offMiddle <= 0) high = middle; else { low = middle; offLow = offMiddle; }
      }
      const heading = (low + high) / 2, center = centerAt(paths, spot, heading);
      if (Math.abs(off(heading)) < 1e-7 && outside(center) === 0 && (!best || between(here, center) < between(here, best))) best = center;
    }
    from = to; offFrom = offTo;
  }
  return best && clampWorldPoint(best);
}

/**
 * Spots whose headings follow the curve, settled together. One with no answer keeps its robot where it is, so working it
 * out again, as saving and reopening do, gives the same paths.
 */
function settleOnCurve(start: readonly PathDoc[], spots: readonly Spot[], robot: RobotConfig): readonly PathDoc[] {
  let current = start;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const agreed = stepToAgreement(current, spots, robot);
    if (agreed) return agreed;
    const before = current;
    for (const spot of spots) {
      // One that already agrees with its curve needs no search. The others may still pull it along in the next round.
      if (between(current[spot.pi].waypoints[spot.wi], clampWorldPoint(centerAt(current, spot, arrivalHeadings(current[spot.pi], robot, [spot.wi])[0]))) <= SETTLED_M) continue;
      const center = searchHeadings(current, spot, robot);
      if (center && between(current[spot.pi].waypoints[spot.wi], center) > SETTLED_M) current = moveSpot(current, spot, center);
    }
    if (current === before) return current;
  }
  return start;
}

/** `paths` with every spot's part on its point and its followers at the robot. Returns `paths` when nothing moves. */
function settleSpots(paths: readonly PathDoc[], spots: readonly Spot[], robot: RobotConfig): readonly PathDoc[] {
  let current = paths;
  const onCurve: Spot[] = [];
  for (const spot of spots) {
    const waypoint = current[spot.pi].waypoints[spot.wi], center = fixedCenter(current, spot, robot);
    if (!center) onCurve.push(spot);
    const to = center && between(waypoint, center) > SETTLED_M ? center : waypoint;
    if (to !== waypoint || spot.followers.some(({ pi, wi }) => !same(current[pi].waypoints[wi], to))) current = moveSpot(current, spot, to);
  }
  // Paths that share a position shape each other's curves, so their spots settle together, apart from everyone else's.
  const neighbors = spots.map(({ pi, followers }) => new Set([pi, ...followers.map((follower) => follower.pi)]));
  for (const pending = new Set(onCurve); pending.size;) {
    const [first] = pending, reached = new Set([first.pi]);
    for (let size = 0; size !== reached.size;) {
      size = reached.size;
      for (const near of neighbors) if ([...near].some((pi) => reached.has(pi))) near.forEach((pi) => reached.add(pi));
    }
    const together = [...pending].filter((spot) => reached.has(spot.pi));
    together.forEach((spot) => pending.delete(spot));
    current = settleOnCurve(current, together, robot);
  }
  return current;
}

/** Placed waypoints this robot has the part for. One it doesn't have leaves its waypoint, and any linked to it, alone. */
function findSpots(paths: readonly PathDoc[], robot: RobotConfig, pathLinks?: BordeauxProject["pathLinks"]): Spot[] {
  const parts = new Map(robotParts(robot).map((part) => [part.id, part.centerM]));
  const graph = pathLinks && positionGraph({ paths: paths as PathDoc[], pathLinks });
  return paths.flatMap((path, pi) => path.waypoints.flatMap(({ place, theta }, wi): Spot[] => {
    const part = place && finitePoint(place.point) && Number.isFinite(theta) ? parts.get(place.part) : undefined;
    if (!part) return [];
    const others = graph ? [...connectedKeys(graph, [memberKey(pi, wi)])].map((key) => graph.members.get(key)!).filter((member) => member.pi !== pi || member.wi !== wi) : [];
    // A spot with two parts, which only a file from a development build can have, moves no one until it is separated.
    return [{ pi, wi, part, followers: others.some(({ waypoint }) => waypoint.place) ? [] : others }];
  }));
}

/**
 * The path with every placed waypoint where its part is on its point, on its own: waypoints linked from other paths
 * follow when the project settles (placeProjectWaypoints). Returns `path` itself when nothing has to move. Handles move
 * with their waypoint, so the curve keeps its shape there. A robot that would leave the field stops at its edge, and one
 * with no answer stays where it is. The plan reports every part that is off its point (planners/placementIssues.ts).
 */
export function placeWaypoints(path: PathDoc, robot: RobotConfig): PathDoc {
  if (!usesPlacement(path) || !readable(path)) return path;
  try { return settleSpots([path], findSpots([path], robot), robot)[0]; } catch { return path; }
}

/**
 * The project with every placed part on its point for the selected robot, and every waypoint linked to one where that
 * robot is. Returns `project` itself when nothing moves, which is always so without a placed part.
 */
export function placeProjectWaypoints<T extends Pick<BordeauxProject, "paths" | "robot"> & { pathLinks?: BordeauxProject["pathLinks"] }>(project: T): T {
  if (!project.paths.some(usesPlacement) || !project.paths.every(readable)) return project;
  const pathLinks = Array.isArray(project.pathLinks) ? project.pathLinks.filter(Boolean) : [];
  try {
    const paths = settleSpots(project.paths, findSpots(project.paths, project.robot, pathLinks), project.robot);
    return paths === project.paths ? project : { ...project, paths: paths as PathDoc[] };
  } catch { return project; }
}

/**
 * The point a placed waypoint's part is on with the robot where the waypoint is now, for moves that are about the robot,
 * such as linking or dragging a waypoint linked to this one.
 */
export function partPointAt(path: PathDoc, index: number, robot: RobotConfig): ControlPoint | null {
  const waypoint = path.waypoints[index], part = robotParts(robot).find(({ id }) => id === waypoint?.place?.part);
  if (!part) return null;
  const target = lookAtTarget(path, index, robot);
  const heading = target ? Math.atan2(target.y - waypoint.y, target.x - waypoint.x) + (path.driveBackward ? Math.PI : 0) : arrivalHeadings(path, robot, [index])[0];
  return partOnField(waypoint, heading, part.centerM);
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
  const graph = positionGraph(project), key = memberKey(project.paths.findIndex((path) => path.id === pathId), index);
  return [...connectedKeys(graph, [key])].some((member) => graph.members.get(member)!.waypoint.place);
}

/**
 * Puts a part of the robot on the waypoint's point, or its center when `part` is null. The point stays and the robot
 * moves. A heading the robot only passed through is set as it is, so an edit elsewhere can't swing the part's approach;
 * it can be freed again like any heading.
 */
export function setWaypointPart(path: PathDoc, index: number, part: string | null, robot: RobotConfig): PathDoc {
  const waypoint = path.waypoints[index];
  if (!waypoint || part === (waypoint.place?.part ?? null)) return path;
  const { x, y } = waypointPoint(waypoint), point = { x, y };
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
