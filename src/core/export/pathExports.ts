import { fieldCollisionIssues } from "../planners/fieldCollision";
import { planPath, type PlanIssue } from "../planners/planPath";
import { routinePathIds } from "../routineChildren";
import type { BordeauxProject, PathDoc } from "../types";
import { assertForceModel } from "./moduleForces";
import { binaryFileName, buildRobotBinary, type BinaryBindings, type BuiltRobotBinary } from "./robotBinary";

/** What a path that did export hits. A collision never stops an export. */
export interface PathCollisions { id: string; name: string; issues: PlanIssue[] }
export interface LeftOutPath {
  id: string;
  name: string;
  /** Why, in the exporter's words. `issue` is the same problem as the editor lists it, when it lists it. */
  reason: string;
  issue?: PlanIssue;
  /** Routines that can't be exported either, because they use this path. */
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
  /** Files that held a left-out path's last good export until another path took its name. */
  replaced?: Array<{ file: string; name: string }>;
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
    ?? (status === "ok" ? undefined : issues.find((item) => !["field-collision", "look-at", "look-at-speed"].includes(item.code)));
  return { reason: message.startsWith(prefix) ? message.slice(prefix.length) : message, ...(issue ? { issue } : {}) };
}

/**
 * The paths a save exports. One still being drawn is skipped quietly, unless it exported before (`exported`, by ID):
 * then it is reported as left out, so its last good file is kept rather than cleaned up.
 */
export function pathsToExport(project: BordeauxProject, exported: ReadonlySet<string>): string[] {
  return project.paths.filter((path) => path.exportable !== false && (path.waypoints.length >= 2 || exported.has(path.id))).map((path) => path.id);
}

/** Builds each path on its own, so one that can't be driven doesn't hold back the others. */
export function buildPathExports(project: BordeauxProject, pathIds: readonly string[], bindings: BinaryBindings): PathExportOutcome[] {
  // No path exports for a robot that isn't set up or isn't swerve. That is one problem with the robot, not one per path.
  if (pathIds.length) assertForceModel(project.robot);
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

/** Splits outcomes into the files to write and a report. Paths that share a file name would overwrite each other, so neither is written. */
export function settlePathExports(project: BordeauxProject, outcomes: readonly PathExportOutcome[]): { files: Array<{ id: string; fileName: string; bytes: Uint8Array; sha256: string }>; report: PathExportReport } {
  const shared = new Map<string, number>();
  for (const { fileName } of outcomes) shared.set(fileName.toLowerCase(), (shared.get(fileName.toLowerCase()) ?? 0) + 1);
  const routines = (project.routines ?? []).map((routine) => ({ name: routine.name, ids: routinePathIds(routine) }));
  const files = [], leftOut: LeftOutPath[] = [], collisions: PathCollisions[] = [];
  for (const outcome of outcomes) {
    const { id, name, fileName } = outcome;
    const clash = shared.get(fileName.toLowerCase())! > 1;
    if ("bytes" in outcome && !clash) {
      files.push({ id, fileName, bytes: outcome.bytes, sha256: outcome.sha256 });
      if (outcome.collisions.length) collisions.push({ id, name, issues: outcome.collisions });
      continue;
    }
    leftOut.push({ id, name, ...("bytes" in outcome ? { reason: `Another path also saves as ${fileName}. Rename one of them.` }
      : { reason: outcome.reason, ...(outcome.issue ? { issue: outcome.issue } : {}) }),
    // A routine holds its own copy of each path, so sharing a file name doesn't stop it.
    routines: "bytes" in outcome ? [] : routines.filter((routine) => routine.ids.has(id)).map((routine) => routine.name) });
  }
  return { files, report: { total: outcomes.length, exported: files.length, leftOut, collisions, kept: [] } };
}

/**
 * Notes each file about to be written over a left-out path's last good export. The name now belongs to another path and
 * robot code finds paths by name, so the file is still written. `holder` is the ID of the path the file holds now.
 */
export function noteReplacedFiles(report: PathExportReport, files: ReadonlyArray<{ id: string; fileName: string }>, holder: (fileName: string) => string | undefined): void {
  const replaced = files.flatMap(({ id, fileName }) => {
    const owner = holder(fileName), lost = owner === id ? undefined : report.leftOut.find((path) => path.id === owner);
    return lost ? [{ file: `Paths/${fileName}`, name: lost.name }] : [];
  });
  if (replaced.length) report.replaced = replaced;
}
