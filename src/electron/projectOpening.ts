import fs from "node:fs/promises";
import path from "node:path";
import { createStarterProject } from "../core/project/defaults";
import { projectRobots, selectRobot } from "../core/project/robots";
import type { BordeauxProject } from "../core/types";
import { openProjectFolderSource, readProjectSource, saveTargetForOpenedProject, workspaceContinuesLegacyFile, PROJECT_WORKSPACE_FILE, type ProjectReadOptions, type ProjectSourceEvidence } from "./projectFiles";
export interface ProjectSelectionReadOptions extends ProjectReadOptions {
  /** Refuse a folder without a project source instead of starting a new one; "if-authored" still starts one in a folder that never held a project. */
  requireSource?: boolean | "if-authored";
}

export interface ProjectSelection {
  project: BordeauxProject;
  sourceEvidence: ProjectSourceEvidence;
  projectPath: string | null;
  folderPath: string;
  recentPath: string;
  /** Legacy project file whose contents were loaded; saves record it as the workspace source and refuse to replace an unproven existing workspace. */
  legacyFile: string | null;
}

async function lstatIfPresent(filePath: string) {
  try { return await fs.lstat(filePath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

async function holdsProjectDocuments(folder: string): Promise<boolean> {
  for (const [directory, extension] of [["Paths", ".path"], ["Routines", ".routine"], ["Robots", ".robot"]]) {
    const names = await fs.readdir(path.join(folder, directory)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOTDIR") throw new Error(`${directory} must be a regular directory`);
      if (error.code !== "ENOENT") throw error;
      return [] as string[];
    });
    if (names.some(name => name.toLowerCase().endsWith(extension))) return true;
  }
  return false;
}

export async function loadProjectFolderSelection(folder: string, options: ProjectSelectionReadOptions = {}): Promise<ProjectSelection> {
  const opened = await openProjectFolderSource(folder, options);
  options.assertCurrent?.();
  if (options.requireSource && !opened.project) {
    if (options.requireSource === true) throw Object.assign(new Error("The project source is no longer available"), { code: "ENOENT" });
    if (await holdsProjectDocuments(folder)) throw Object.assign(new Error(`This folder has path, routine or robot files but no ${PROJECT_WORKSPACE_FILE}, so it can't be opened as a project`), { code: "ENOENT" });
  }
  return { project: { ...(opened.project ?? createStarterProject()), name: path.basename(path.resolve(folder)) },
    sourceEvidence: opened.sourceEvidence, projectPath: opened.projectPath, folderPath: folder, recentPath: folder, legacyFile: opened.legacyFile ?? null };
}

// Loading never changes the active target, dirty state, recent list, or robot link.
// The caller commits a selection only after every read and parse has succeeded.
export async function loadProjectSelection(filePath: string, options: ProjectSelectionReadOptions = {}): Promise<ProjectSelection> {
  if ((await lstatIfPresent(filePath))?.isDirectory()) return loadProjectFolderSelection(filePath, options);
  if (path.basename(filePath) === PROJECT_WORKSPACE_FILE) return loadProjectFolderSelection(path.dirname(filePath), options);
  if (/\.(path|routine|robot)$/i.test(filePath) && ["Paths", "Routines", "Robots"].includes(path.basename(path.dirname(filePath)))) {
    const folder = path.dirname(path.dirname(filePath));
    if (await lstatIfPresent(path.join(folder, PROJECT_WORKSPACE_FILE))) {
      const stat = await fs.lstat(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) throw new Error("Managed project document must be a regular file under 16 MiB");
      const item: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
      // A robot file carries no project id; it opens its project with the robot of that name selected.
      if (/\.robot$/i.test(filePath)) {
        const name = item && typeof item === "object" && "name" in item && typeof item.name === "string" ? item.name.trim().toLowerCase() : null;
        if (!name) throw new Error("Managed robot document must have a robot name");
        const selection = await loadProjectFolderSelection(folder, options);
        // Selecting is a convenience: a robot list that won't select is left for the project's own validation to report.
        try {
          const robot = projectRobots(selection.project).find((entry) => entry.name.toLowerCase() === name);
          if (robot && !robot.selected) selection.project = selectRobot(selection.project, robot.id);
        } catch { /* Opens with the saved selection. */ }
        return selection;
      }
      if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string") throw new Error("Managed project document must have an item ID");
      const selection = await loadProjectFolderSelection(folder, options);
      if (selection.project.paths.some((entry) => entry.id === item.id)) selection.project.editor = { ...selection.project.editor, activePathId: item.id };
      if (selection.project.routines.some((entry) => entry.id === item.id)) selection.project.activeRoutineId = item.id;
      return selection;
    }
  }
  const folder = path.dirname(filePath);
  // Reopening an autosaved legacy file must not load its older contents over the
  // workspace. An unrelated legacy file in the same folder still opens as chosen,
  // but saving it cannot replace that workspace.
  if (await workspaceContinuesLegacyFile(filePath)) return loadProjectFolderSelection(folder, options);
  const decoded = await readProjectSource(filePath, options);
  return { project: decoded.project, sourceEvidence: decoded.sourceEvidence, projectPath: saveTargetForOpenedProject(filePath, decoded), folderPath: folder, recentPath: filePath, legacyFile: filePath };
}
