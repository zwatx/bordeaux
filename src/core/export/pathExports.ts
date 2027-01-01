import { fieldCollisionIssues } from "../planners/fieldCollision";
import { planPath, type PlanIssue } from "../planners/planPath";
import { routineChildLists } from "../routineChildren";
import type { BordeauxProject, AutonomousRoutine, PathDoc, RoutineNode } from "../types";
import { binaryFileName, buildRobotBinary, type BinaryBindings, type BuiltRobotBinary } from "./robotBinary";

/** What a path that did export hits. A collision never stops an export. */
export interface PathCollisions { id: string; name: string; issues: PlanIssue[] }
export interface LeftOutPath {
  id: string;
  name: string;
  /** Why, in the exporter's words. `issue` is the same problem as the editor lists it, when it lists it. */
  reason: string;
  issue?: PlanIssue;
  /** Routines that use this path, so they can't be exported either. */
  routines: string[];
}
/** What Save did with the project's path files. */
export interface PathExportReport {
  total: number;
  exported: number;
  leftOut: LeftOutPath[];
  collisions: PathCollisions[];
  /** Files from an earlier save that were kept because a path was left out, such as "Paths/Left.bdx". */
  kept: string[];
}

export type PathExportOutcome = { id: string; name: string; fileName: string } & (
  | { bytes: Uint8Array; sha256: string; collisions: PlanIssue[] }
  | { reason: string; issue?: PlanIssue });

export function exportCollisions(project: BordeauxProject, path: PathDoc, built: BuiltRobotBinary): PlanIssue[] {
  return fieldCollisionIssues({ path, robot: project.robot, field: project.field }, built.document.paths[0]?.samples);
}

/** The problem that stopped a path, as the editor shows it. A command or file problem has no editor issue. */
export function pathExportFailure(project: BordeauxProject, path: PathDoc, error: unknown): { reason: string; issue?: PlanIssue } {
  const message = error instanceof Error ? error.message : String(error), prefix = `${path.name}: `;
  const { status, issues } = planPath({ path, robot: project.robot, field: project.field });
  const issue = issues.find((item) => item.severity === "error") ?? issues.find((item) => item.code === "optimization-review")
    ?? (status === "ok" ? undefined : issues.find((item) => item.code !== "field-collision"));
  return { reason: message.startsWith(prefix) ? message.slice(prefix.length) : message, ...(issue ? { issue } : {}) };
}

/** Builds each path on its own, so one that can't be driven doesn't hold back the others. */
export function buildPathExports(project: BordeauxProject, pathIds: readonly string[], bindings: BinaryBindings): PathExportOutcome[] {
  // No path of a robot this format can't describe would export, which is a project problem.
  if (project.robot.drive !== "swerve" && pathIds.length) buildRobotBinary(project, { kind: "path", id: pathIds[0] }, bindings);
  return pathIds.map((id) => {
    const path = project.paths.find((item) => item.id === id);
    if (!path) throw new Error("Selected path is missing");
    const base = { id, name: path.name, fileName: binaryFileName(path.name) };
    try {
      const built = buildRobotBinary(project, { kind: "path", id }, bindings);
      return { ...base, bytes: built.bytes, sha256: built.sha256, collisions: exportCollisions(project, path, built) };
    } catch (error) {
      return { ...base, ...pathExportFailure(project, path, error) };
    }
  });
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

/** Splits outcomes into the files to write and a report. Paths that share a file name would overwrite each other, so neither is written. */
export function settlePathExports(project: BordeauxProject, outcomes: readonly PathExportOutcome[]): { files: Array<{ fileName: string; bytes: Uint8Array; sha256: string }>; report: PathExportReport } {
  const shared = new Map<string, number>();
  for (const { fileName } of outcomes) shared.set(fileName.toLowerCase(), (shared.get(fileName.toLowerCase()) ?? 0) + 1);
  const routines = (project.routines ?? []).map((routine) => ({ name: routine.name, ids: routinePathIds(routine) }));
  const files = [], leftOut: LeftOutPath[] = [], collisions: PathCollisions[] = [];
  for (const outcome of outcomes) {
    const { id, name, fileName } = outcome;
    const clash = shared.get(fileName.toLowerCase())! > 1;
    if ("bytes" in outcome && !clash) {
      files.push({ fileName, bytes: outcome.bytes, sha256: outcome.sha256 });
      if (outcome.collisions.length) collisions.push({ id, name, issues: outcome.collisions });
      continue;
    }
    leftOut.push({ id, name, ...("bytes" in outcome ? { reason: `Another path also saves as ${fileName}. Rename one of them.` }
      : { reason: outcome.reason, ...(outcome.issue ? { issue: outcome.issue } : {}) }),
    routines: routines.filter((routine) => routine.ids.has(id)).map((routine) => routine.name) });
  }
  return { files, report: { total: outcomes.length, exported: files.length, leftOut, collisions, kept: [] } };
}
