import { projectCommandIds } from "../src/electron/usedCommands";
import { bdxBindingsFromCatalog, usedCommandEvidence } from "../src/electron/bdxBindings";
import { decodeBdx } from "../src/core/export/bdxReader";
import { forceExportRobot } from "./fixtures/forceExportRobot";
import { loadProjectSelection } from "../src/electron/projectOpening";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectSourcePersistence } from "../src/electron/projectSourcePersistence";
import { ProjectPersistence } from "../src/electron/projectPersistence";
import { ProjectRecoveryStore } from "../src/electron/projectRecoveryStore";
import { buildPathExports, noteReplacedFiles, pathsToExport, settlePathExports } from "../src/core/export/pathExports";
import { ProjectBdxChangedError } from "../src/electron/projectBdxExport";
import { createDemoProject } from "../src/core/project/defaults";
import { validateProjectSource } from "../src/core/validation";
import { autosaveProjectFolder, exportedPathIds, openProjectFolder, projectWorkspacePath, writeProjectFolderBdx } from "../src/electron/projectFiles";
const roots: string[] = [];
function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
afterEach(async () => { vi.useRealTimers(); await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
it.each(["first-bindings", "worker", "second-bindings"])("actual extracted main Save fences %s before any BDX write while retaining successful source", async phase => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-main-bdx-"))); roots.push(root);
  const folder = path.join(root, "Autos"); await fs.mkdir(folder);
  let context = { windowEpoch: randomUUID(), documentSessionId: randomUUID(), targetGeneration: 1 }, location = { folderPath: folder, projectPath: null as string | null };
  const entered = gate(), release = gate(); let bindings = 0, workers = 0, writers = 0; let workerSignal: AbortSignal | undefined;
  // Inject only passive binding/worker boundaries. Production source, recovery, lease and folder writer are unchanged.
  const sandbox: Record<string, any> = { pathsToExport, exportedPathIds, validateProjectSource, ProjectBdxChangedError, projectCommandIds, usedCommandEvidence, refreshLinkedCommands: async () => null, projectTargetGeneration: 1, projectContext: () => context, compatibilitySnapshotRevision: 0,
    currentLegacyFile: null, currentProjectPath: null, currentProjectFolder: folder, smokeDirectory: null, path, projectWorkspacePath, openProjectFolder,
    robotConnectionGeneration: 0, linkedLabviewProjectFile: null, linkedRobotCatalog: null, linkedRobotProjectBookmarkId: null, labviewDiscoveryCacheDirectory: () => path.join(root, "cache"), MAX_BDX_BATCH: 64,
    prepareBdxBindings: async () => { bindings++; if ((phase === "first-bindings" && bindings === 1) || (phase === "second-bindings" && bindings === 2)) { entered.resolve(); await release.promise; } return { definitionJson: "fixture" }; },
    settlePathExports, buildBdxOutcomesOffThread: async (_job: unknown, signal: AbortSignal) => { workers++; workerSignal = signal; if (phase === "worker") { entered.resolve(); await release.promise; } return [{ id: "fixture", name: "Fixture", fileName: "Fixture.bdx", bytes: new Uint8Array([1]), sha256: "", collisions: [] }]; },
    writeProjectFolderBdx: async (...args: Parameters<typeof writeProjectFolderBdx>) => { writers++; return writeProjectFolderBdx(...args); } };
  let persistence!: ProjectPersistence;
  const source = new ProjectSourcePersistence({ getContext: () => context, commit: (capture, _project, target) => {
    context = { ...context, targetGeneration: context.targetGeneration + 1 }; location = { folderPath: folder, projectPath: target };
    sandbox.projectTargetGeneration = context.targetGeneration; sandbox.currentProjectPath = target;
    persistence.sourceTargetCommitted(capture.operationId, context); return { context, location };
  } });
  const recovery = new ProjectRecoveryStore(path.join(root, "recovery"));
  persistence = new ProjectPersistence({ source, recovery, getContext: () => context, getLocation: () => location, onUpdate: () => undefined, exportLimits: { phaseMs: 50, batchMs: 50 } });
  persistence.admitSource(context, (await loadProjectSelection(folder)).sourceEvidence);
  Object.assign(sandbox, { projectSources: source, projectPersistence: persistence });
  const text = await fs.readFile(path.resolve("src/electron/main.ts"), "utf8"), ast = ts.createSourceFile("main.ts", text, ts.ScriptTarget.Latest, true);
  for (const name of ["exportSaved", "captureBinding", "saveProjectWithSourceCheckpoint"]) {
    const statement = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)!;
    vm.runInNewContext(ts.transpileModule(statement.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, sandbox);
  }
  vi.useFakeTimers(); const project = createDemoProject(); project.paths[0].name = "Saved source";
  const pending = sandbox.saveProjectWithSourceCheckpoint(project, false); await entered.promise;
  expect(persistence.getSession().latestSource).toBeDefined(); expect((await openProjectFolder(folder)).project?.paths[0].name).toBe("Saved source");
  await vi.advanceTimersByTimeAsync(51); expect(await pending).toMatchObject({ saved: true, location: { folderPath: folder }, exportDetails: { code: "timed-out", partial: false } });
  expect(await source.isBusy(folder)).toBe(true); if (workerSignal) expect(workerSignal.aborted).toBe(true);
  const sourceReceipt = persistence.getSession().latestSource;
  release.resolve(); await source.whenExportsSettled(); expect(writers).toBe(0); expect(workers).toBe(phase === "first-bindings" ? 0 : 1);
  expect(persistence.getSession().latestSource).toEqual(sourceReceipt); expect(await source.isBusy(folder)).toBe(false);
});

/** The real desktop Save export over a real folder; only the worker thread is replaced, by the code it runs. */
async function partialSave(prepareBdxBindings: (options: { commandIds: Iterable<string> }) => Promise<unknown>) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-partial-save-"))); roots.push(folder);
  const project = createDemoProject(), [left] = project.paths;
  project.robot = { ...forceExportRobot(), heightM: 0.5 }; project.routines = []; project.pathLinks = [];
  const at = (x: number, end = false) => ({ linked: true, thetaOn: true, theta: 0, stop: false, x, y: 1.5, prevC: { x: x + 0.4, y: 1.5 }, nextC: { x: x - 0.4, y: 1.5 }, ...(end ? {} : { segType: "bezier" }) });
  Object.assign(left, { id: "left", name: "Left", markers: [], ranges: [], headingMode: "manual", waypoints: [at(1.2), at(-1.2, true)] });
  project.paths = [left, { ...structuredClone(left), id: "right", name: "Right" }];
  const sandbox: Record<string, any> = { fs: { promises: fs }, path, projectCommandIds, usedCommandEvidence, bdxBindingsFromCatalog, exportedPathIds, pathsToExport, noteReplacedFiles, settlePathExports, writeProjectFolderBdx, ProjectBdxChangedError,
    MAX_BDX_BATCH: 64, linkedLabviewProjectFile: "Robot.lvproj", linkedRobotCatalog: null, linkedProjectMatches: () => true, labviewDiscoveryCacheDirectory: () => folder, refreshLinkedCommands: async () => null, prepareBdxBindings,
    buildBdxOutcomesOffThread: async (job: { project: typeof project; outcomesFor: string[]; bindings: any }) => buildPathExports(job.project, job.outcomesFor, job.bindings) };
  const text = await fs.readFile(path.resolve("src/electron/main.ts"), "utf8"), ast = ts.createSourceFile("main.ts", text, ts.ScriptTarget.Latest, true);
  const statement = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "exportSaved")!;
  vm.runInNewContext(ts.transpileModule(statement.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, sandbox);
  return { folder, project, save: async () => {
    project.editor = { ...project.editor, activePathId: project.paths[0].id };
    await autosaveProjectFolder(folder, project, projectWorkspacePath(folder), { createProject: true });
    return sandbox.exportSaved({ canonicalProject: project, location: { folderPath: folder } }, { folderPath: folder, assertCurrent() {}, enterPhase() {}, markWriteStarted() {} });
  } };
}
const holds = async (folder: string, file: string) => decodeBdx(await fs.readFile(path.join(folder, "Paths", file))).id;

it.each(["one command is gone", "robot code can't be read"])("Save still exports the paths without commands when %s", async (reason) => {
  const fact = "Shoot is no longer in the LabVIEW project.";
  const f = await partialSave(async ({ commandIds }) => {
    if (![...commandIds].length) return bdxBindingsFromCatalog(null);
    if (reason !== "one command is gone") throw new Error(fact);
    return { ...bdxBindingsFromCatalog(null), unusable: { shoot: fact } };
  });
  f.project.paths[1].markers = [{ id: "m", name: "Shoot", f: 0.5, invocation: { commandId: "shoot", arguments: {}, cancelOnPathEnd: false } }] as any;
  expect(await f.save()).toMatchObject({ bdxCount: 1, exportReport: { exported: 1, leftOut: [{ name: "Right", reason: expect.stringContaining(fact) }] } });
  expect(await holds(f.folder, "Left.bdx")).toBe("left");
  f.project.paths.shift();
  if (reason !== "one command is gone") await expect(f.save()).rejects.toThrow(fact);
});

it("Save says when a good path's file takes the place of a broken path's last good one", async () => {
  const f = await partialSave(async () => bdxBindingsFromCatalog(null));
  expect(await f.save()).toMatchObject({ bdxCount: 2, exportReport: { leftOut: [] } });
  const [left, right] = f.project.paths;
  Object.assign(left, { name: "Broken", goalVel: 3 }); Object.assign(left.waypoints[1], { x: 1.1, prevC: { x: 1.13, y: 1.5 }, nextC: { x: 1.07, y: 1.5 } }); left.waypoints[0].nextC = { x: 1.17, y: 1.5 };
  right.name = "Left";
  expect(await f.save()).toMatchObject({ bdxCount: 1, exportReport: { leftOut: [{ name: "Broken" }], replaced: [{ file: "Paths/Left.bdx", name: "Broken" }], kept: ["Paths/Right.bdx"] } });
  expect(await holds(f.folder, "Left.bdx")).toBe("right");
});

it("Save keeps and names the last good file of a path that is now unfinished, but stays quiet about a new one", async () => {
  const f = await partialSave(async () => bdxBindingsFromCatalog(null));
  expect(await f.save()).toMatchObject({ bdxCount: 2 });
  const [left, right] = f.project.paths;
  f.project.paths.push({ ...structuredClone(left), id: "new", name: "New", waypoints: left.waypoints.slice(0, 1) });
  expect(await f.save()).toMatchObject({ bdxCount: 2, exportReport: { total: 2, leftOut: [] } });
  right.waypoints.pop();
  expect(await f.save()).toMatchObject({ bdxCount: 1, exportReport: { total: 2, leftOut: [{ name: "Right", reason: expect.stringMatching(/at least two waypoints/i) }], kept: ["Paths/Right.bdx"] } });
  expect(await holds(f.folder, "Right.bdx")).toBe("right");
  // Turning its export off is a choice, so its file goes.
  right.exportable = false;
  expect(await f.save()).toMatchObject({ exportReport: { leftOut: [] } });
  await expect(holds(f.folder, "Right.bdx")).rejects.toThrow("ENOENT");
});
