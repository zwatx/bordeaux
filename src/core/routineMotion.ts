import type { AutonomousRoutine, RoutineDriveCommandNode, RoutineGenerateAndFollowNode, RoutineGroupNode, RoutineNode, RoutineStartPoseCheck } from "./types";

export const ROUTINE_MOTION_TIMEOUT = { min: 0.02, max: 15 };
export const DEFAULT_START_POSE_CHECK: RoutineStartPoseCheck = { distanceM: 0.1, headingRad: Math.PI / 18 };
export const ROUTINE_MOTION_EXPORT_ERROR = "This routine uses runtime motion or a start-pose check. Save it as a draft until the robot runtime supports these steps.";

export function isRoutineMotion(node: { type?: unknown }): node is RoutineDriveCommandNode | RoutineGenerateAndFollowNode {
  return node.type === "driveCommand" || node.type === "generateAndFollow";
}

const DRIVE = 1;
const UNDECLARED = 2;

function driveUse(node: RoutineNode, depth = 0): number {
  if (node.type === "driveCommand") return DRIVE;
  if (node.type === "function" && node.cat === "command") return node.driveUsage === "none" ? 0 : UNDECLARED;
  if (node.type !== "group" || !Array.isArray(node.nodes) || depth >= 64) return 0;
  return node.nodes.reduce((use, child) => use | driveUse(child, depth + 1), 0);
}

export function groupHasDrive(group: RoutineGroupNode): boolean {
  return Boolean(driveUse(group) & DRIVE);
}

/** A group in sequence can contain several drive commands; parallel siblings cannot share drive authority. */
export function parallelDriveConflict(group: RoutineGroupNode): "owners" | "undeclared" | null {
  if (group.mode !== "parallel" || !Array.isArray(group.nodes)) return null;
  const uses = group.nodes.map(child => driveUse(child));
  const owners = uses.filter(use => use & DRIVE);
  if (owners.length > 1) return "owners";
  return owners.length === 1 && uses.some(use => !(use & DRIVE) && (use & UNDECLARED)) ? "undeclared" : null;
}

/** Find fixed paths that can be reached with an unknown pose, including through a branch or the next repeat pass. */
export function pathsAfterRuntimeMotion(routine: AutonomousRoutine | null | undefined): Set<string> {
  type Pose = boolean | null; // null means this route does not reach the next step.
  type Flow = { next: Pose; exit: Pose };
  const required = new Set<string>();
  const known = new WeakMap<RoutineNode[], Flow>(), unknown = new WeakMap<RoutineNode[], Flow>();
  const merge = (a: Pose, b: Pose): Pose => a === null ? b : b === null ? a : a || b;
  function list(nodes: RoutineNode[], start: boolean, depth: number): Flow {
    if (!Array.isArray(nodes) || depth > 64) return { next: start, exit: null };
    const cache = start ? unknown : known;
    const saved = cache.get(nodes);
    if (saved) return saved;
    let next: Pose = start, exit: Pose = null;
    for (const node of nodes) {
      if (next === null) break;
      if (node.type === "path") {
        if (next) required.add(node.id);
        next = false;
      } else if (isRoutineMotion(node) || (node.type === "group" && groupHasDrive(node))) {
        next = true;
      } else if (node.type === "end") {
        if (node.scope === "repeat") exit = merge(exit, next);
        next = null;
      } else if (node.type === "repeat") {
        const first = list(node.nodes, next, depth + 1);
        const later = (node.times === undefined || node.times > 1) && first.next === true ? list(node.nodes, true, depth + 1) : first;
        next = merge(merge(first.next, first.exit), merge(later.next, later.exit));
      } else {
        const routes = node.type === "decision" ? [node.then, node.else]
          : node.type === "function" && node.outputBranch ? node.outputBranch.routes.map(route => route.nodes) : null;
        if (!routes) continue;
        const entry: boolean = next;
        next = null;
        for (const route of routes) {
          const outcome = list(route, entry, depth + 1);
          next = merge(next, outcome.next);
          exit = merge(exit, outcome.exit);
        }
      }
    }
    const result = { next, exit };
    cache.set(nodes, result);
    return result;
  }
  if (routine) list(routine.nodes, false, 0);
  return required;
}
