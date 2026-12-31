import { flipPath, type FieldFlipDirection } from "../../core/project/flipField";
import { createMarkerId, createPathId, createPathLinkId, createRoutineId } from "../../core/project/ids";
import { rekeyRoutineNodes, routineChildLists } from "../../core/routineChildren";
import { MAX_PROJECT_PATHS, MAX_PROJECT_ROUTINES } from "../../core/validation";
import { isRoutineMotion } from "../../core/routineMotion";
import type { AutonomousRoutine, BordeauxProject, PathDoc, RoutineNode } from "../../core/types";
import { uniqueItemName } from "./editorProject";
import { PathLinks } from "./pathLinks";

type PathSource = Pick<BordeauxProject, "paths">;

/** Calls `visit` for each step in flow order, including steps inside branches, routes, repeats, groups and fallbacks. */
function eachNode(nodes: readonly RoutineNode[], visit: (node: RoutineNode) => void) {
  for (const node of nodes) {
    visit(node);
    for (const list of routineChildLists(node)) eachNode(list.nodes, visit);
  }
}

/** What flipping `routine` would create: the paths its steps follow (each once, in flow order) and what keeps its old meaning. */
export function routineFlipSummary(project: PathSource, routine: AutonomousRoutine) {
  const byId = new Map(project.paths.map((path) => [path.id, path]));
  const paths = new Map<string, PathDoc>();
  let generated = 0, savedPreviews = 0;
  eachNode(routine.nodes, (node) => {
    const path = node.type === "path" ? byId.get(node.ref) : undefined;
    if (path) paths.set(path.id, path);
    if (node.type === "generatedTrajectory" || isRoutineMotion(node)) generated += 1;
    if (node.type === "function" && node.cat === "generate" && "preview" in node && node.preview) savedPreviews += 1;
  });
  const sources = [...paths.values()];
  return { paths: sources, generated, savedPreviews, needsReview: sources.filter((path) => path.optimizationNeedsReview).length };
}

/**
 * Copies paths with new path and marker ids. Shared positions stay shared among the copies under new group ids; a
 * point shared only with a path outside the set is no longer linked, so the copies never move the originals.
 */
export function copyPathsForFlip(sources: readonly PathDoc[], names: readonly string[],
  project: { paths: readonly PathDoc[]; pathLinks?: BordeauxProject["pathLinks"] } = { paths: sources }): PathDoc[] {
  const copies = sources.map((source, index) => {
    const copy = structuredClone(source);
    copy.id = createPathId();
    copy.name = names[index];
    copy.markers = copy.markers.map((marker) => ({ ...marker, id: createMarkerId() }));
    for (const point of copy.waypoints) delete point.positionLink;
    return copy;
  });
  const copyOf = new Map(sources.map((path, index) => [path.id, copies[index]]));
  const groups = new Map<string | object, PathDoc["waypoints"]>();
  for (const component of PathLinks.positionComponents(project)) {
    const members = component.map(({ pi, wi, waypoint }) => ({
      point: copyOf.get(project.paths[pi].id)?.waypoints[wi], positionLink: waypoint.positionLink,
    })).filter(({ point }) => point !== undefined);
    // An omitted member can bridge shared positions or endpoints that otherwise stayed linked.
    for (const { point, positionLink } of members) {
      const key = members.length < component.length ? component : positionLink;
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(point!);
    }
  }
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const id = createPathLinkId();
    members.forEach((point) => { point.positionLink = id; });
  }
  return copies;
}

/**
 * Returns `project` with a flipped copy of the routine named `name`, made active right after the original. Each path
 * the routine follows gets one flipped copy named "<path> flipped" right after it, and the new routine's steps (with
 * new ids) follow the copies. Endpoint links and shared positions between those paths carry over to their copies.
 * Commands, conditions, routes and the arguments of runtime motion steps are kept as they are. The original routine and
 * paths do not change. Throws an Error naming the path when a flip cannot be made.
 */
export function flipRoutine(project: BordeauxProject, routineId: string, direction: FieldFlipDirection, name: string): BordeauxProject {
  const source = project.routines.find((routine) => routine.id === routineId);
  if (!source) throw new Error("The routine is no longer in the project.");
  if (project.routines.length >= MAX_PROJECT_ROUTINES) throw new Error("A project can hold at most " + MAX_PROJECT_ROUTINES.toLocaleString() + " routines.");
  const { paths: sources } = routineFlipSummary(project, source);
  if (project.paths.length + sources.length > MAX_PROJECT_PATHS) throw new Error("Flipping this routine would exceed the project limit of " + MAX_PROJECT_PATHS.toLocaleString() + " paths.");
  const taken: { name: string }[] = [...project.paths];
  const names = sources.map((path) => {
    const copyName = uniqueItemName(taken, path.name + " flipped");
    taken.push({ name: copyName });
    return copyName;
  });
  // Applied curves are part of the path. Flip their waypoints along with the rest of each copy.
  const copies = copyPathsForFlip(sources, names, project).map((copy, index) => {
    try { return flipPath(copy, direction, project.robot); }
    catch (error) { throw new Error(sources[index].name + ": " + (error instanceof Error ? error.message : String(error))); }
  });
  const copyOf = new Map(sources.map((path, index) => [path.id, copies[index]]));
  const paths = project.paths.flatMap((path) => copyOf.has(path.id) ? [path, copyOf.get(path.id)!] : [path]);
  const pathLinks = [...project.pathLinks, ...project.pathLinks.flatMap((link) => {
    const from = copyOf.get(link.fromPathId), to = copyOf.get(link.toPathId);
    return from && to ? [{ id: createPathLinkId(), fromPathId: from.id, toPathId: to.id }] : [];
  })];

  const nodes = structuredClone(source.nodes);
  rekeyRoutineNodes(nodes);
  eachNode(nodes, (node) => {
    if (node.type === "path") node.ref = copyOf.get(node.ref)?.id ?? node.ref;
  });
  const flipped: AutonomousRoutine = { ...source, id: createRoutineId(), name, nodes };
  const at = project.routines.indexOf(source);
  const routines = [...project.routines.slice(0, at + 1), flipped, ...project.routines.slice(at + 1)];
  return { ...project, paths, pathLinks, routines, activeRoutineId: flipped.id };
}
