import { createRoutineNodeId } from "./project/ids";
import type { AutonomousRoutine, RoutineNode } from './types';

export type RoutineListRef =
  | { kind: 'root' }
  | { kind: 'decision'; nodeId: string; route: 'then' | 'else' }
  | { kind: 'output'; nodeId: string; routeId: string }
  | { kind: 'repeat'; nodeId: string }
  | { kind: 'group'; nodeId: string }
  | { kind: 'fallback'; nodeId: string };

export interface RoutineChildList { ref: RoutineListRef; nodes: RoutineNode[]; label: string; readOnly?: boolean }
/** Known child topology; raw source shapes must be validated separately. */
export function routineChildLists(node: RoutineNode): RoutineChildList[] {
  if (!node || typeof node !== 'object') return [];
  if (node.type === 'repeat') return [{ ref: { kind: 'repeat', nodeId: node.id }, nodes: node.nodes || [], label: 'Repeat' }];
  if (node.type === 'group') return [{ ref: { kind: 'group', nodeId: node.id }, nodes: node.nodes || [], label: node.mode === 'sequential' ? 'Sequential group' : 'Parallel group' }];
  if (node.type === 'decision') return [
    { ref: { kind: 'decision', nodeId: node.id, route: 'then' }, nodes: node.then || [], label: node.thenLabel || 'True' },
    { ref: { kind: 'decision', nodeId: node.id, route: 'else' }, nodes: node.else || [], label: node.elseLabel || 'False' },
  ];
  if (node.type === 'generatedTrajectory' && node.fallback?.type === 'branch') return [
    { ref: { kind: 'fallback', nodeId: node.id }, nodes: node.fallback.nodes, label: 'Fallback', readOnly: true },
  ];
  if (node.type === 'generateAndFollow' && node.fallback) return [
    { ref: { kind: 'fallback', nodeId: node.id }, nodes: [node.fallback], label: 'If generation fails', readOnly: true },
  ];
  return node.type === 'function' ? (node.outputBranch?.routes || []).map(route => ({
    ref: { kind: 'output', nodeId: node.id, routeId: route.id } as RoutineListRef, nodes: route.nodes, label: route.label,
  })) : [];
}

/** Every path a routine can follow, including the fallback of a generated one. */
export function routinePathIds(routine: Pick<AutonomousRoutine, "nodes"> | undefined): Set<string> {
  const ids = new Set<string>(), pending: RoutineNode[][] = [routine?.nodes ?? []];
  while (pending.length) {
    for (const node of pending.pop()!) {
      if (node.type === "path" && typeof node.ref === "string") ids.add(node.ref);
      for (const list of routineChildLists(node)) pending.push(list.nodes);
    }
  }
  return ids;
}

/** Reassigns IDs in a copied tree, including references to steps within the copy. */
export function rekeyRoutineNodes(nodes: RoutineNode[]): void {
  const copy = [...nodes];
  for (let index = 0; index < copy.length; index++) {
    for (const list of routineChildLists(copy[index])) copy.push(...list.nodes);
  }
  const ids = new Map(copy.map((node) => [node.id, createRoutineNodeId()]));
  for (const node of copy) {
    node.id = ids.get(node.id)!;
    if (node.type === "repeat" && node.until?.source === "output") {
      node.until.nodeId = ids.get(node.until.nodeId) ?? node.until.nodeId;
    }
    if (node.type === "function") {
      node.outputBranch?.routes.forEach((route) => { route.id = createRoutineNodeId(); });
    }
  }
}

/** What a group may hold, in words. Shown in the group inspector and for steps no specific message covers. */
export const ROUTINE_GROUP_CHILD_RULE = 'A group holds commands, waits and other groups. Paths, repeats and commands that branch stay outside it.';

/**
 * Why `node` cannot sit directly inside a group, or null. Groups never branch, follow paths or change control flow:
 * their children are command steps without output branches, waits, and nested groups.
 */
export function routineGroupChildError(node: unknown): string | null {
  if (!node || typeof node !== 'object') return ROUTINE_GROUP_CHILD_RULE;
  const value = node as { type?: unknown; cat?: unknown; builtinId?: unknown; outputBranch?: unknown };
  if (value.type === 'group' || value.type === 'driveCommand') return null;
  if (value.type === 'builtin' && value.builtinId === 'bordeaux.wait') return null;
  if (value.type === 'function' && value.cat === 'command') {
    return value.outputBranch === undefined ? null : 'A command in a group cannot branch on its output.';
  }
  if (value.type === 'path') return "Paths cannot run inside a group. Add the path before or after the group.";
  if (value.type === 'generateAndFollow') return 'Generate and follow cannot run inside a group.';
  if (value.type === 'repeat') return 'Repeats cannot go inside a group.';
  if (value.type === 'end') return 'End routine and Exit repeat cannot go inside a group.';
  return ROUTINE_GROUP_CHILD_RULE;
}
