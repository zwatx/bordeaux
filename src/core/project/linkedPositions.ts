import type { BordeauxProject, Waypoint } from "../types";

type LinkedProject = Pick<BordeauxProject, "paths"> & { pathLinks?: BordeauxProject["pathLinks"] | null };

/** A waypoint by its place in the project: path index and waypoint index. */
export interface LinkedMember { pi: number; wi: number; waypoint: Waypoint }

/** Which waypoints share a position, through a shared-position id or through the end of one path and the start of another. */
export interface PositionGraph {
  members: Map<string, LinkedMember>;
  adjacent: Map<string, Set<string>>;
  groups: Map<string, string[]>;
}

export const memberKey = (pi: number, wi: number): string => pi + ":" + wi;

export function positionGraph(project: LinkedProject): PositionGraph {
  const members: PositionGraph["members"] = new Map(), adjacent: PositionGraph["adjacent"] = new Map(), groups: PositionGraph["groups"] = new Map();
  const join = (a: string, b: string) => {
    if (!members.has(a) || !members.has(b)) return;
    if (!adjacent.has(a)) adjacent.set(a, new Set());
    if (!adjacent.has(b)) adjacent.set(b, new Set());
    adjacent.get(a)!.add(b); adjacent.get(b)!.add(a);
  };
  project.paths.forEach((path, pi) => path.waypoints.forEach((waypoint, wi) => {
    const key = memberKey(pi, wi);
    members.set(key, { pi, wi, waypoint });
    if (!waypoint.positionLink) return;
    const group = groups.get(waypoint.positionLink) || [];
    if (group.length) join(group[0], key);
    group.push(key); groups.set(waypoint.positionLink, group);
  }));
  const pathIndices = new Map(project.paths.map((path, index) => [path.id, index]));
  (project.pathLinks || []).forEach((link) => {
    const from = pathIndices.get(link.fromPathId) ?? -1;
    const to = pathIndices.get(link.toPathId) ?? -1;
    if (from >= 0 && to >= 0) join(memberKey(from, project.paths[from].waypoints.length - 1), memberKey(to, 0));
  });
  return { members, adjacent, groups };
}

export function connectedKeys(graph: PositionGraph, seeds: readonly string[]): Set<string> {
  const queue = seeds.slice(), visited = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const key = queue[cursor];
    if (visited.has(key) || !graph.members.has(key)) continue;
    visited.add(key);
    for (const next of graph.adjacent.get(key) || []) queue.push(next);
  }
  return visited;
}

/** Every set of waypoints that share a position, each in project order. */
export function linkedSets(graph: PositionGraph): LinkedMember[][] {
  const visited = new Set<string>(), sets: LinkedMember[][] = [];
  for (const key of graph.adjacent.keys()) {
    if (visited.has(key)) continue;
    const keys = connectedKeys(graph, [key]);
    for (const member of keys) visited.add(member);
    sets.push([...keys].map((member) => graph.members.get(member)!).sort((a, b) => a.pi - b.pi || a.wi - b.wi));
  }
  return sets;
}
