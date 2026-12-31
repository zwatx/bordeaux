import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoProject } from "../src/core/project/defaults";
import { autosaveProjectFolder, readProject, projectWorkspacePath } from "../src/electron/projectFiles";
import { projectFolderIdentity } from "../src/electron/projectFolderIdentity";
import { loadProjectFolderSelection, loadProjectSelection } from "../src/electron/projectOpening";

const directories: string[] = [];
async function folder() { const result = await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-opening-")); directories.push(result); return result; }
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true }))); });

describe("project selection before activation", () => {
  it.each(["path", "routine"])("rejects a malformed managed .%s without switching destination or changing another project", async (extension) => {
    const a = await folder(), b = await folder();
    const projectA = createDemoProject(), projectB = createDemoProject();
    projectA.name = "Project A"; projectB.name = "Project B";
    const targetA = projectWorkspacePath(a), targetB = projectWorkspacePath(b);
    await autosaveProjectFolder(a, projectA, targetA);
    await autosaveProjectFolder(b, projectB, targetB);
    const directory = path.join(b, extension === "path" ? "Paths" : "Routines");
    const selected = path.join(directory, (await fs.readdir(directory))[0]);
    await fs.writeFile(selected, "invalid JSON");
    const beforeProject = await fs.readFile(targetB, "utf8"), beforeRecovery = await fs.readFile(path.join(b, ".bordeaux-workspace.json"), "utf8");
    const active = { project: projectA, target: targetA, folder: a, dirty: true, robotLink: "robot-A", recent: [a] };
    const open = async () => {
      const selection = await loadProjectSelection(selected);
      Object.assign(active, { project: selection.project, target: selection.projectPath, folder: selection.folderPath, dirty: false, robotLink: null, recent: [selection.recentPath] });
    };
    await expect(open()).rejects.toThrow();
    expect(active).toEqual({ project: projectA, target: targetA, folder: a, dirty: true, robotLink: "robot-A", recent: [a] });
    projectA.paths[0].name = "Still editing A";
    await autosaveProjectFolder(active.folder, active.project, active.target);
    expect((await readProject(targetA)).project.paths[0].name).toBe("Still editing A");
    expect(await fs.readFile(targetB, "utf8")).toBe(beforeProject);
    expect(await fs.readFile(path.join(b, ".bordeaux-workspace.json"), "utf8")).toBe(beforeRecovery);
    expect(await fs.readFile(selected, "utf8")).toBe("invalid JSON");
  });

  it.each(["path", "routine"])("loads a valid managed .%s and selects its item before activation", async (extension) => {
    const directory = await folder(), project = createDemoProject();
    await autosaveProjectFolder(directory, project, path.join(directory, "Project.bordeaux"));
    const mirrorDirectory = path.join(directory, extension === "path" ? "Paths" : "Routines");
    const result = await loadProjectSelection(path.join(mirrorDirectory, (await fs.readdir(mirrorDirectory))[0]));
    expect(result.folderPath).toBe(directory);
    expect(extension === "path" ? result.project.editor?.activePathId : result.project.activeRoutineId).toBe(extension === "path" ? project.paths[0].id : project.routines[0].id);
  });
});

it.each(["activateProjectFolder", "openProjectFile", "restoreLast"].flatMap(door =>
  ["authored", "blocked directory", "empty"].map(kind => [door, kind])))("%s handles missing workspace (%s)", async (door, kind) => {
  const directory = await folder();
  if (kind === "authored") {
    await autosaveProjectFolder(directory, createDemoProject(), null);
    await fs.unlink(projectWorkspacePath(directory));
  } else if (kind === "blocked directory") await fs.writeFile(path.join(directory, "Routines"), "not a directory");
  const source = ts.createSourceFile("main.ts", await fs.readFile("src/electron/main.ts", "utf8"), ts.ScriptTarget.Latest, true);
  const bodies = source.statements.filter(node => ts.isFunctionDeclaration(node) && ["activateProjectFolder", "openProjectFile"].includes(node.name?.text ?? "")
    || ts.isExpressionStatement(node) && node.getText(source).startsWith('handle("project:restoreLast",'));
  const sandbox: Record<string, unknown> = { projectSources: { assertReadable() {} }, projectFolderIdentity, loadProjectFolderSelection, loadProjectSelection,
    captureProjectActivation: () => () => {}, assertProjectSourceReadable: (file: string) => file,
    activateProjectSelection: (selection: unknown) => selection, recentFiles: [directory], console: { warn() {} },
    handle: (_name: string, handler: unknown) => { sandbox.restoreLast = handler; } };
  const activate = vm.runInNewContext(ts.transpileModule(bodies.map(node => node.getText(source)).join("\n"), {}).outputText + "\n" + door, sandbox);
  const reading = activate(directory, () => {});
  if (kind === "empty") await expect(reading).resolves.toMatchObject({ projectPath: null });
  else if (door === "restoreLast") await expect(reading).resolves.toBeNull();
  else await expect(reading).rejects.toThrow(kind === "authored" ? "project source is no longer available" : "Routines must be a regular directory");
});
