import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createHash, randomUUID } from "node:crypto";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import * as deploy from "../src/electron/systemcoreDeployTarget";
import * as links from "../src/electron/projectLabviewLink";
import * as bookmarks from "../src/electron/robotProjectBookmarks";
import { resolveLabviewProject, statLabviewLocalPath } from "../src/electron/labviewProjectDiscovery";
import { discoverLabviewProject, LABVIEW_CATALOG_SOURCE } from "../src/electron/labviewProject";
import { robotCatalogSemanticSignature } from "../src/core/agent/catalogSignature";
import { sameProjectContext, canonicalProjectDigest, ProjectSourcePersistence } from "../src/electron/projectSourcePersistence";
import { ProjectPersistence } from "../src/electron/projectPersistence";
import { ProjectRecoveryStore } from "../src/electron/projectRecoveryStore";
import { ProjectDepartureCoordinator } from "../src/electron/projectDeparture";
// @ts-expect-error The renderer lifecycle is a JavaScript module.
import { createPersistenceQueue, createCheckpointChannel, checkpointMatch } from "../src/renderer/lib/projectLifecycle";
import { choosingRobotCode, keepRobotCode, robotLinkNotice, withRobotLink } from "../src/renderer/lib/projectRobotLink";
import { createDemoProject } from "../src/core/project/defaults";
import { autosaveProjectFolder, openProjectFolder, projectWorkspacePath } from "../src/electron/projectFiles";
import { loadProjectSelection } from "../src/electron/projectOpening";
import { projectWriteFactFromMessage } from "../src/core/project/writeErrors";
import { projectCommandIds } from "../src/electron/usedCommands";
import { pathsToExport } from "../src/core/export/pathExports";

const practiceEndpoint = { target: "systemcore", host: "practice.local", port: 22, directory: "/home/systemcore/paths" } as const;
const matchEndpoint = { ...practiceEndpoint, host: "match.local" };
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => fs.promises.rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "bordeaux-main-link-"))); roots.push(root);
  const folder = path.join(root, "repo", "PathsProject"); await fs.promises.mkdir(folder, { recursive: true });
  const file = path.join(folder, "Robot.lvproj"); await fs.promises.writeFile(file, "<Project/>");
  let context = { windowEpoch: randomUUID(), documentSessionId: randomUUID(), targetGeneration: 1 };
  const handlers = new Map<string, (...args: any[]) => any>();
  const sandbox: Record<string, any> = {
    pathsToExport,
    ...links, ...bookmarks, ...deploy, fs, path, createHash, randomUUID, console, Error, Object,
    process: { platform: "win32" },
    resolveLabviewProject, statLabviewLocalPath, robotCatalogSemanticSignature, LABVIEW_CATALOG_SOURCE, sameProjectContext,
    projectContext: () => ({ ...context, targetGeneration: sandbox.projectTargetGeneration }), currentProjectFolder: folder, projectTargetGeneration: 1,
    currentProjectPath: projectWorkspacePath(folder), currentLegacyFile: null, recentFiles: [], rememberFile: vi.fn(async () => {}),
    currentRobotEditor: { labviewProjectPath: "Robot.lvproj" }, linkedRobotContext: null, suggestedRobotProject: null,
    linkedRobotProjectPath: null, linkedLabviewProjectFile: null, linkedRobotProjectBookmarkId: null, linkedRobotCatalog: null,
    robotConnectionGeneration: 0, robotProjectBookmarks: [],
    projectSources: { revalidateExports: vi.fn() }, agentSessions: { refreshRobotCatalog: vi.fn() },
    robotProjectBookmarksFile: () => path.join(root, "bookmarks.json"), labviewDiscoveryCacheDirectory: () => path.join(root, "cache"),
    discoverRobotProject: vi.fn(discoverLabviewProject),
    withCachedLabviewCommands: vi.fn(async (_selection, catalog) => catalog),
    withSessionLabviewCommands: vi.fn(async () => null),
    syncLabviewCommands: vi.fn(() => { throw new Error("Automatic restoration must not inspect NI"); }),
    // Restore schedules a quiet background read of changed commands; it never inspects inline.
    scheduleCommandSync: vi.fn(), refreshLinkedCommands: vi.fn(async () => null), projectCommandIds,
    robotFileDelivery: { settings: vi.fn(() => ({ endpoint: practiceEndpoint })), saveSettings: vi.fn(async () => {}), use: vi.fn(async () => {}), trust: vi.fn(async () => {}) },
    handle: (channel: string, listener: (...args: any[]) => any) => handlers.set(channel, listener),
    autosaveProjectFolder,
  };
  // Execute the real main functions/IPC listeners and write hook, not a copied implementation.
  const text = await fs.promises.readFile("src/electron/main.ts", "utf8"), ast = ts.createSourceFile("main.ts", text, ts.ScriptTarget.Latest, true);
  const evaluate = (text: string) => vm.runInNewContext(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
  for (const name of ["readableRobotProjectError", "activateProjectTarget", "clearLinkedRobotProject", "syncSystemcoreDeployTarget", "rememberLinkedRobotProject", "assertRobotProjectContext", "linkedProjectMatches", "connectRobotProject", "replaceRobotProject", "rememberExplicitRobotLink", "restoreProjectRobotCode", "captureLinkedProject", "exportSaved"]) {
    const node = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!node) throw new Error(`Missing actual main function ${name}`);
    evaluate(node.getText(ast));
  }
  for (const statement of ast.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    if (call.expression.getText(ast) === "handle" && ts.isStringLiteral(call.arguments[0]) && ["robotProject:restore", "robotProject:useSuggested", "robotProject:link", "robotProject:openRecent", "robotProject:refresh", "robotProject:buildCatalog", "robotFiles:systemcoreDeployTarget", "robotFiles:save", "robotFiles:use", "robotFiles:trust"].includes(call.arguments[0].text)) evaluate(statement.getText(ast));
  }
  const declaration = ast.statements.flatMap(node => ts.isVariableStatement(node) ? [...node.declarationList.declarations] : []).find(node => node.name.getText(ast) === "projectSources");
  const initializer = declaration?.initializer;
  if (!initializer || !ts.isNewExpression(initializer) || !initializer.arguments?.[0] || !ts.isObjectLiteralExpression(initializer.arguments[0])) throw new Error("Missing actual source persistence configuration");
  const write = initializer.arguments[0].properties.find(node => ts.isPropertyAssignment(node) && node.name.getText(ast) === "write");
  if (!write || !ts.isPropertyAssignment(write)) throw new Error("Missing actual source write hook");
  evaluate(`globalThis.writeSource = ${write.initializer.getText(ast)};`);
  const commit = initializer.arguments[0].properties.find(node => ts.isPropertyAssignment(node) && node.name.getText(ast) === "commit");
  if (!commit || !ts.isPropertyAssignment(commit)) throw new Error("Missing actual source commit hook");
  evaluate(`globalThis.commitSource = ${commit.initializer.getText(ast)};`);
  sandbox.projectLocation = () => ({ folderPath: sandbox.currentProjectFolder, projectPath: sandbox.currentProjectPath });
  const activate = (nextFolder = folder, editor = { labviewProjectPath: "Robot.lvproj" }) => {
    sandbox.clearLinkedRobotProject(); context = { ...context, documentSessionId: randomUUID(), targetGeneration: context.targetGeneration + 1 };
    sandbox.currentProjectFolder = nextFolder; sandbox.currentRobotEditor = editor; sandbox.projectTargetGeneration = context.targetGeneration;
  };
  return { root, folder, file, sandbox, handlers, activate, get context() { return sandbox.projectContext() as typeof context; } };
}

it("adopts a freshly inspected catalog without rediscovery but still checks the selected file", async () => {
  const f = await fixture();
  const catalog = await discoverLabviewProject(f.file);
  const result = await f.sandbox.connectRobotProject(f.file, "labview", catalog);
  expect(result.catalog.commands).toEqual(catalog.commands);
  expect(f.sandbox.discoverRobotProject).not.toHaveBeenCalled();
  expect(f.sandbox.withCachedLabviewCommands).not.toHaveBeenCalled();
  expect(f.sandbox.syncLabviewCommands).not.toHaveBeenCalled();
  await fs.promises.unlink(f.file);
  await expect(f.sandbox.connectRobotProject(f.file, "labview", catalog)).rejects.toThrow();
});

it("does not publish an inspected catalog when its project context is superseded", async () => {
  const f = await fixture(), catalog = await discoverLabviewProject(f.file);
  const pending = f.sandbox.connectRobotProject(f.file, "labview", catalog);
  f.activate();
  await expect(pending).rejects.toThrow(/project changed|superseded/);
  expect(f.sandbox.linkedRobotCatalog).toBeNull();
});

it("returns the inspection result of an explicit macOS link", async () => {
  const f = await fixture();
  f.sandbox.process.platform = "darwin";
  f.sandbox.syncLabviewCommands.mockImplementation(async (_file: string, _cache: string, catalog: object) => ({
    ...catalog, warnings: ["Open the selected project in LabVIEW 2026, then refresh commands."],
  }));
  const linked = await f.sandbox.replaceRobotProject(f.file, "labview");
  expect(linked.catalog.warnings).toContain("Open the selected project in LabVIEW 2026, then refresh commands.");
  expect(f.sandbox.syncLabviewCommands).toHaveBeenCalledTimes(1);
  expect(f.sandbox.scheduleCommandSync).not.toHaveBeenCalled();
});

it("adopts a modeled Link selection before the queued departure saves and grants an exact receipt", async () => {
  // Actual main/App/departure callbacks and storage; modeled dialog completion, no native UI claim.
  const f = await fixture(), project = createDemoProject(); project.name = "Before Link selection"; project.editor = {};
  f.sandbox.currentRobotEditor = {};
  await autosaveProjectFolder(f.folder, project, projectWorkspacePath(f.folder), { createProject: true });
  const selection = await loadProjectSelection(projectWorkspacePath(f.folder), { requireSource: true });
  const initial = (await openProjectFolder(f.folder)).project!;
  let location = { folderPath: f.folder, projectPath: projectWorkspacePath(f.folder) };
  let publish: (update: any) => void = () => {}, persistence!: ProjectPersistence;
  const recovery = new ProjectRecoveryStore(path.join(f.root, "departure-recovery"));
  const source = new ProjectSourcePersistence({ getContext: () => f.context, write: f.sandbox.writeSource,
    commit: (capture, saved, target) => { const result = f.sandbox.commitSource(capture, saved, target); location = result.location; return result; } });
  persistence = new ProjectPersistence({ source, recovery, getContext: () => f.context, getLocation: () => location, onUpdate: update => publish(update) });
  f.sandbox.projectSources = source; f.sandbox.projectPersistence = persistence;
  persistence.admitSource(f.context, selection.sourceEvidence, selection.legacyFile);
  const sender = {}, permits: any[] = [];
  const coordinator = new ProjectDepartureCoordinator({ getContext: () => f.context, getTransitionId: () => null,
    isRendererAlive: epoch => epoch === f.context.windowEpoch, isTrustedSender: value => value === sender,
    onRequest() {}, onCheckpoint: update => persistence.handleDepartureUpdate(update),
    onCancelled: id => persistence.handleDepartureCancelled(id), onContinue: permit => permits.push(permit),
    onFallback: vi.fn(), onDismissFallback() {}, onReopen() {} });
  persistence.attachDepartureCoordinator(coordinator);
  let completeSelection!: (value: any) => void, pickerStarted!: () => void;
  const picker = new Promise(resolve => { completeSelection = resolve; }), began = new Promise<void>(resolve => { pickerStarted = resolve; });
  f.sandbox.smokeDirectory = null; f.sandbox.mainWindow = {};
  f.sandbox.dialog = { showOpenDialog: vi.fn(() => { pickerStarted(); return picker; }) };
  const checkpointProject = vi.fn(request => persistence.checkpoint(request));
  const channel = createCheckpointChannel({ onProjectCheckpoint: (listener: typeof publish) => { publish = listener; return () => { publish = () => {}; }; } });
  const queue = createPersistenceQueue(), capture = vi.fn(() => ({ materialized: structuredClone(renderer.projectRef.current) }));
  const deps: any = { current: { enqueue: queue.enqueue, capture, checkpointTargetReady: () => true, nextRevision: () => 1, channel,
    stayedCurrent: (captured: any) => canonicalProjectDigest(captured.materialized) === canonicalProjectDigest(renderer.projectRef.current),
    api: { checkpointProject, respondProjectDeparture: async (response: any) => ({ accepted: coordinator.respond(sender, response) }) },
    applySavedSource: vi.fn(), sourceFailed: vi.fn() } };
  const renderer: Record<string, any> = { useCallback: (fn: any) => fn, withRobotLink, choosingRobotCode, keepRobotCode, checkpointMatch, deps,
    persistenceQueue: queue, robotRestoreGeneration: { current: 0 }, robotCodeLoading: { current: false }, sessionContext: { current: f.context },
    projectRef: { current: structuredClone(initial) }, robotProjectState: { status: "unlinked" },
    window: { bordeauxAPI: { linkRobotProject: (context: unknown) => f.handlers.get("robotProject:link")!(null, context) } },
    setExportError() {}, operationErrorMessage: (error: Error) => error.message,
    active: { current: null }, release: vi.fn(), choose: vi.fn(), update() {} };
  renderer.setProject = (value: any) => { renderer.projectRef.current = value; };
  renderer.setRobotProjectState = (value: any) => { renderer.robotProjectState = typeof value === "function" ? value(renderer.robotProjectState) : value; };
  // Extract callback bodies from their production declarations, as in the adjacent main ownership tests.
  for (const [file, names] of [
    ["src/renderer/app/App.jsx", ["applyRobotProjectConnection", "linkRobotProject"]],
    ["src/renderer/hooks/useProjectDeparture.js", ["reply", "receiptReply", "advance", "checkpoint", "approve", "drain"]],
  ] as const) {
    const text = await fs.promises.readFile(file, "utf8"), ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
    for (const name of names) {
      let declaration: ts.VariableDeclaration | undefined;
      const visit = (node: ts.Node) => { if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) declaration = node; ts.forEachChild(node, visit); };
      visit(ast); if (!declaration?.initializer) throw new Error(`Missing actual ${name}`);
      vm.runInNewContext(ts.transpileModule(`globalThis.${name} = ${declaration.initializer.getText(ast)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, renderer);
    }
  }
  try {
    renderer.projectRef.current.paths[0].waypoints[0].x = -1.17;
    const linking = renderer.linkRobotProject(); await began;
    const request = coordinator.request("close")!;
    expect(coordinator.respond(sender, { ...request, outcome: "draining" })).toBe(true);
    const entry = { request, phase: "draining" }; renderer.active.current = entry;
    const departing = renderer.drain(entry);
    await Promise.resolve();
    expect(capture).not.toHaveBeenCalled(); expect(checkpointProject).not.toHaveBeenCalled(); expect(permits).toEqual([]);
    expect(canonicalProjectDigest((await openProjectFolder(f.folder)).project!)).toBe(canonicalProjectDigest(initial));

    completeSelection({ canceled: false, filePaths: [f.file] }); await linking; await departing;
    expect(renderer.robotProjectState.status).toBe("ready");
    expect(capture).toHaveBeenCalledTimes(1); expect(checkpointProject).toHaveBeenCalledTimes(1);
    expect(checkpointProject.mock.calls[0][0].project.editor).toEqual({ labviewProjectPath: "Robot.lvproj" });
    expect(renderer.choose).not.toHaveBeenCalled(); expect(renderer.release).not.toHaveBeenCalled();
    expect(deps.current.sourceFailed).not.toHaveBeenCalled(); expect(permits).toHaveLength(1);
    const permit = permits[0], disk = (await openProjectFolder(f.folder)).project!;
    expect(disk.paths[0].waypoints[0].x).toBe(-1.17); expect(disk.editor).toEqual({ labviewProjectPath: "Robot.lvproj" });
    expect(permit.basis).toBe("source"); expect(permit.request.requestId).toBe(request.requestId);
    expect(permit.receipt.digest).toBe(canonicalProjectDigest(disk));
    expect(permit.receipt.context).toEqual(f.context);
    const stored = await recovery.readSnapshot(persistence.getSession().recoveryRecordId);
    expect(stored.project).toEqual(disk); expect(stored.receipt.digest).toBe(permit.receipt.digest);
    expect(f.sandbox.syncLabviewCommands).not.toHaveBeenCalled();
    expect((await fs.promises.readdir(path.join(f.folder, "Paths"))).some(name => name.endsWith(".bdx"))).toBe(false);
  } finally {
    coordinator.editingResumed(f.context.windowEpoch); channel.dispose();
  }
});

it("restores the portable project without changing its editor link or invoking NI, and binds export to that exact selection", async () => {
  const f = await fixture(), before = structuredClone(f.sandbox.currentRobotEditor);
  const result = await f.handlers.get("robotProject:restore")!(null, f.context);
  expect(result.catalog.projectName).toBe("Robot"); expect(result.editorLink).toBeUndefined();
  expect(f.sandbox.currentRobotEditor).toEqual(before); expect(f.sandbox.syncLabviewCommands).not.toHaveBeenCalled();
  const project = createDemoProject(); project.editor = before;
  expect(f.sandbox.captureLinkedProject(project).bindingOptions(new Set(["test"])).projectFile).toBe(f.file);
  project.editor = { labviewProjectPath: "Other.lvproj", robotProjectBookmarkId: result.bookmarkId };
  expect(() => f.sandbox.captureLinkedProject(project)).toThrow("does not match");
  const bindings = vi.fn(); f.sandbox.prepareBdxBindings = bindings;
  project.paths[0].markers = [{ id: "marker", invocation: { commandId: "test", arguments: {} } }] as any;
  await expect(f.sandbox.exportSaved({ canonicalProject: project, location: { folderPath: f.folder } }, { assertCurrent() {} })).rejects.toThrow("does not match");
  expect(bindings).not.toHaveBeenCalled();
});

it("proposes an opaque, explicitly accepted candidate and rejects an old context before filesystem work", async () => {
  const f = await fixture(); f.sandbox.currentRobotEditor = { labviewProjectPath: "Missing.lvproj" };
  const proposal = await f.sandbox.restoreProjectRobotCode(f.context);
  expect(proposal).toMatchObject({ status: "missing", error: "", suggestion: { name: "Robot.lvproj" } });
  expect(proposal.suggestion).not.toHaveProperty("file");
  expect(f.sandbox.linkedLabviewProjectFile).toBeNull();
  const accepted = await f.handlers.get("robotProject:useSuggested")!(null, f.context, proposal.suggestion.id);
  expect(accepted.editorLink).toEqual({ labviewProjectPath: "Robot.lvproj" });
  expect(accepted.editorLink).not.toHaveProperty("robotProjectBookmarkId");
  const old = f.context; f.activate();
  const stat = vi.spyOn(fs.promises, "lstat");
  await expect(f.handlers.get("robotProject:useSuggested")!(null, old, proposal.suggestion.id)).rejects.toThrow("changed");
  expect(stat).not.toHaveBeenCalled();
});

it("keeps a differently cased native selection linked through public Save and export on a case-insensitive host filesystem", async ({ skip }) => {
  const f = await fixture();
  const selected = path.join(path.dirname(f.folder), "pATHSpROJECT", "rOBOT.lvproj");
  // Actual host filesystem coverage, not Windows emulation. Case-sensitive hosts cannot admit this alias.
  try { await fs.promises.lstat(selected); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return skip(); throw error; }
  const project = createDemoProject(); project.editor = { labviewProjectPath: "../pATHSpROJECT/rOBOT.lvproj" };
  f.sandbox.currentRobotEditor = project.editor;
  await f.handlers.get("robotProject:restore")!(null, f.context);
  expect(f.sandbox.linkedLabviewProjectFile).toBe(selected);
  // Existing authored links keep their spelling even after explicit Refresh/Build; NI work is mocked here.
  f.sandbox.syncLabviewCommands = vi.fn(async (_file: string, _cache: string, catalog: unknown) => catalog);
  f.sandbox.buildLabviewCatalog = vi.fn(async () => {});
  for (const action of ["robotProject:refresh", "robotProject:buildCatalog"]) {
    const result = await f.handlers.get(action)!(null, f.context);
    expect(result.editorLink).toBeUndefined();
    expect(f.sandbox.captureLinkedProject(project).bindingOptions(new Set(["test"])).projectFile).toBe(selected);
    expect(project.editor.labviewProjectPath).toBe("../pATHSpROJECT/rOBOT.lvproj");
  }
  f.sandbox.syncLabviewCommands.mockClear();
  project.editor = {};
  project.paths[0].markers = [{ id: "marker", f: 0.5, name: "Test", invocation: { commandId: "test", arguments: {} } }];
  await autosaveProjectFolder(f.folder, project, projectWorkspacePath(f.folder), { createProject: true });
  const admitted = await loadProjectSelection(projectWorkspacePath(f.folder), { requireSource: true });
  f.sandbox.currentRobotEditor = project.editor;
  f.sandbox.smokeDirectory = null; f.sandbox.mainWindow = {};
  f.sandbox.dialog = { showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [selected] })) };
  const linked = await f.handlers.get("robotProject:link")!(null, f.context);
  expect(linked.editorLink).toEqual({ labviewProjectPath: "Robot.lvproj" });
  expect(f.sandbox.linkedLabviewProjectFile).toBe(f.file);
  project.editor = linked.editorLink;
  const source = new ProjectSourcePersistence({ getContext: () => f.context, write: f.sandbox.writeSource, commit: f.sandbox.commitSource });
  const persistence = new ProjectPersistence({ source, recovery: new ProjectRecoveryStore(path.join(f.root, "recovery")),
    getContext: () => f.context, getLocation: () => f.sandbox.projectLocation(), onUpdate() {} });
  f.sandbox.projectSources = source; f.sandbox.projectPersistence = persistence;
  persistence.admitSource(f.context, admitted.sourceEvidence, admitted.legacyFile);
  const bindings = vi.fn(async (options: { projectFile: string | null }) => {
    expect(options.projectFile).toBe(f.file);
    throw new Error("Reached canonical command binding");
  });
  f.sandbox.prepareBdxBindings = bindings;
  const request = { context: f.context, snapshotRevision: 1, project };
  const saved = await persistence.saveWithExport(request, { folderPath: f.folder, projectPath: projectWorkspacePath(f.folder) }, persistence.captureRequest(request),
    (result, scope) => f.sandbox.exportSaved(result, scope));
  expect(saved).toMatchObject({ saved: true, exportError: expect.stringContaining("Reached canonical command binding") });
  expect(bindings).toHaveBeenCalledOnce();
  expect(f.sandbox.linkedRobotCatalog).toBe(linked.catalog);
  const disk = (await openProjectFolder(f.folder)).project!;
  expect(disk.editor).toEqual(linked.editorLink);
  expect(f.sandbox.captureLinkedProject(disk).bindingOptions(new Set(["test"])).projectFile).toBe(f.file);
  expect(f.sandbox.syncLabviewCommands).not.toHaveBeenCalled();
});

it("rejects an A → B → A late catalog reply and keeps the new A export binding", async () => {
  const f = await fixture(); let release!: () => void, entered!: () => void, held = true;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  f.sandbox.discoverRobotProject = vi.fn(async (file: string) => { if (held) { held = false; entered(); await gate; } return discoverLabviewProject(file); });
  const first = f.sandbox.restoreProjectRobotCode(f.context); const rejected = expect(first).rejects.toThrow("changed"); await started;
  const b = path.join(f.root, "B"); await fs.promises.mkdir(b); await fs.promises.writeFile(path.join(b, "Robot.lvproj"), "<Project/>");
  f.activate(b); await f.sandbox.restoreProjectRobotCode(f.context);
  f.activate(f.folder); await f.sandbox.restoreProjectRobotCode(f.context);
  const project = createDemoProject(); project.editor = { labviewProjectPath: "Robot.lvproj" };
  const binding = f.sandbox.captureLinkedProject(project);
  release(); await rejected;
  expect(f.sandbox.linkedLabviewProjectFile).toBe(f.file); expect(binding.isCurrent()).toBe(true);
});

it("keeps read failure as Missing with a recovery action and no active catalog", async () => {
  const f = await fixture(); f.sandbox.discoverRobotProject.mockRejectedValue(new Error("Project XML could not be read"));
  expect(await f.sandbox.restoreProjectRobotCode(f.context)).toMatchObject({ status: "missing", error: "LabVIEW project: Project XML could not be read" });
  expect(f.sandbox.linkedLabviewProjectFile).toBeNull(); expect(f.sandbox.linkedRobotCatalog).toBeNull();
  expect(f.sandbox.suggestedRobotProject).toBeNull();
});

it("writes a copy through the real main hook and public persistence, keeping exact recovery, canonical source and export ownership distinct", async () => {
  const f = await fixture(), project = createDemoProject(); project.editor = { labviewProjectPath: "Robot.lvproj" };
  await autosaveProjectFolder(f.folder, project, projectWorkspacePath(f.folder), { createProject: true });
  const selection = await loadProjectSelection(projectWorkspacePath(f.folder), { requireSource: true });
  let location = { folderPath: f.folder, projectPath: projectWorkspacePath(f.folder) };
  const recovery = new ProjectRecoveryStore(path.join(f.root, "recovery")), updates: any[] = [];
  let persistence!: ProjectPersistence;
  await f.sandbox.restoreProjectRobotCode(f.context);
  const source = new ProjectSourcePersistence({ getContext: () => f.context, write: f.sandbox.writeSource,
    commit: (capture, saved, target) => { const result = f.sandbox.commitSource(capture, saved, target); location = result.location; return result; } });
  persistence = new ProjectPersistence({ source, recovery, getContext: () => f.context, getLocation: () => location, onUpdate: update => updates.push(structuredClone(update)) });
  f.sandbox.projectSources = source; f.sandbox.projectPersistence = persistence;
  persistence.admitSource(f.context, selection.sourceEvidence, selection.legacyFile);
  const to = path.join(f.root, "Copy"); await fs.promises.mkdir(to);
  // A same-named sibling is deliberately a different LabVIEW project.
  await fs.promises.writeFile(path.join(to, "Robot.lvproj"), "<Project/>");
  const request = { context: f.context, snapshotRevision: 1, project }, captured = persistence.captureRequest(request);
  const originalDigest = captured.digest;
  const saved = await persistence.saveWithExport(request, { folderPath: to, projectPath: projectWorkspacePath(to), createProject: true }, captured,
    async (result, scope) => {
      scope.assertCurrent(); expect(f.sandbox.linkedProjectMatches(result.canonicalProject, to)).toBe(true);
      expect(f.sandbox.captureLinkedProject(result.canonicalProject).bindingOptions(new Set(["test"])).projectFile).toBe(f.file);
      throw new Error("Injected export failure after source commit");
    });
  expect(saved).toMatchObject({ saved: true, exportError: expect.stringContaining("Injected export failure") });
  if (!("saved" in saved)) throw new Error("Expected source save");
  const canonical = (await openProjectFolder(to)).project!;
  expect(saved.canonicalProject).toEqual(canonical); expect(canonical.editor?.labviewProjectPath).toBe("../repo/PathsProject/Robot.lvproj");
  expect(captured.digest).toBe(originalDigest); expect(captured.project.editor).toEqual(project.editor);
  const kept = await recovery.readSnapshot(persistence.getSession().recoveryRecordId);
  expect(kept.project).toEqual(project); expect(kept.receipt.digest).toBe(canonicalProjectDigest(project));
  expect(persistence.getSession().latestSource?.digest).toBe(canonicalProjectDigest(canonical));
  expect(updates.find(update => update.source === "saved").canonicalProject).toEqual(canonical);
  await source.whenExportsSettled();
  // An ordinary subsequent Save is stable and does not reintroduce the old link.
  const again = { context: f.context, snapshotRevision: 2, project: canonical };
  expect((await persistence.checkpoint(again)).source).toBe("saved");
  expect((await openProjectFolder(to)).project?.editor).toEqual(canonical.editor);
});

it("shows a relative target absent from this checkout as plain Missing, never as a moved project folder", async () => {
  const f = await fixture();
  for (const labviewProjectPath of ["../Robot/Robot.lvproj", "Gone.lvproj"]) {
    f.sandbox.currentRobotEditor = { labviewProjectPath };
    const result = await f.sandbox.restoreProjectRobotCode(f.context);
    expect(result).toMatchObject({ status: "missing", error: "" });
    expect(f.sandbox.linkedRobotCatalog).toBeNull();
  }
});

it("reports a genuinely unreadable linked project as a readable robot-code failure", async () => {
  const f = await fixture(); await fs.promises.writeFile(f.file, "<Project>");
  const result = await f.sandbox.restoreProjectRobotCode(f.context);
  expect(result.status).toBe("missing"); expect(result.error).toMatch(/^LabVIEW project: /);
  expect(projectWriteFactFromMessage(result.error)).toBeNull();
  expect(f.sandbox.linkedRobotCatalog).toBeNull();
});

it("never scans or proposes robot code for a project that has never linked any", async () => {
  const f = await fixture(); f.sandbox.currentRobotEditor = {};
  const stat = vi.spyOn(fs.promises, "lstat"), list = vi.spyOn(fs.promises, "opendir");
  expect(await f.sandbox.restoreProjectRobotCode(f.context)).toEqual({ status: "unlinked", error: "" });
  expect(stat).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled();
  expect(f.sandbox.suggestedRobotProject).toBeNull();
});

it("proposes for an unresolved legacy bookmark and suppresses proposal lookup failures", async () => {
  const f = await fixture(); f.sandbox.currentRobotEditor = { robotProjectBookmarkId: "a".repeat(20) };
  expect(await f.sandbox.restoreProjectRobotCode(f.context)).toMatchObject({ status: "missing", error: "", suggestion: { name: "Robot.lvproj" } });
  f.sandbox.currentRobotEditor = { labviewProjectPath: "Gone.lvproj" };
  f.sandbox.suggestProjectLabviewLink = vi.fn(async () => { throw Object.assign(new Error("EACCES: permission denied, opendir"), { code: "EACCES" }); });
  const result = await f.sandbox.restoreProjectRobotCode(f.context);
  expect(result).toEqual({ status: "missing", error: "" }); expect(f.sandbox.suggestedRobotProject).toBeNull();
});

async function deployFixture() {
  const f = await fixture();
  const shared = path.join(f.folder, deploy.SHARED_INI), local = path.join(f.folder, deploy.LOCAL_INI);
  await fs.promises.writeFile(shared, "[robot]\ntarget = team.local\n");
  await f.sandbox.restoreProjectRobotCode(f.context);
  const sync = (endpoint: unknown = practiceEndpoint, context = f.context) => f.handlers.get("robotFiles:systemcoreDeployTarget")!(null, context, endpoint);
  return { ...f, shared, local, sync };
}

it("restores robot code and changes the global connection without writing a deploy target", async () => {
  const f = await deployFixture();
  await f.handlers.get("robotFiles:save")!(null, matchEndpoint);
  await f.handlers.get("robotFiles:use")!(null, matchEndpoint);
  await f.handlers.get("robotFiles:trust")!(null, "fingerprint");
  await expect(fs.promises.stat(f.local)).rejects.toMatchObject({ code: "ENOENT" });
  expect(f.sandbox.robotFileDelivery.settings).not.toHaveBeenCalled();
  expect(await f.sync()).toEqual({ target: "practice.local", file: f.local });
});

it("ignores a stale request and a link owned by a different project context", async () => {
  const f = await deployFixture();
  const stale = { ...f.context, documentSessionId: randomUUID() };
  expect(await f.sync(practiceEndpoint, stale)).toBeNull();
  f.sandbox.linkedRobotContext = stale;
  expect(await f.sync(practiceEndpoint, stale)).toBeNull();
  expect(await f.sync()).toBeNull();
  f.sandbox.linkedRobotContext = null;
  expect(await f.sync()).toBeNull();
  expect(f.sandbox.robotFileDelivery.settings).not.toHaveBeenCalled();
  await expect(fs.promises.stat(f.local)).rejects.toMatchObject({ code: "ENOENT" });
});

it("leaves projects without robot code or systemcore.ini alone", async () => {
  const f = await deployFixture();
  await fs.promises.unlink(f.shared);
  expect(await f.sync()).toBeNull();
  f.sandbox.linkedLabviewProjectFile = null;
  expect(await f.sync()).toBeNull();
  expect(f.sandbox.robotFileDelivery.settings).toHaveBeenCalledOnce();
  await expect(fs.promises.stat(f.local)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reads without writing for read-only requests, no address, or a different active host or robot type", async () => {
  const f = await deployFixture();
  const status = { target: "team.local", file: f.shared };
  const roboRio = { ...practiceEndpoint, target: "roborio" };
  const blank = { ...practiceEndpoint, host: "" };
  expect(await f.sync(null)).toEqual(status);
  expect(await f.sync(matchEndpoint)).toEqual(status);
  expect(await f.sync(roboRio)).toEqual(status);
  f.sandbox.robotFileDelivery.settings.mockReturnValue({ endpoint: roboRio });
  expect(await f.sync(practiceEndpoint)).toEqual(status);
  f.sandbox.robotFileDelivery.settings.mockReturnValue({ endpoint: blank });
  expect(await f.sync(blank)).toEqual(status);
  f.sandbox.robotFileDelivery.settings.mockReturnValue(null);
  expect(await f.sync()).toEqual(status);
  await expect(fs.promises.stat(f.local)).rejects.toMatchObject({ code: "ENOENT" });
});

it("returns the current target and a plain problem after a failed write, then retries", async () => {
  const f = await deployFixture();
  await fs.promises.writeFile(f.local, "[robot]\ntarget = old.local\n");
  const access = vi.spyOn(fs.promises, "access").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
  expect(await f.sync()).toEqual({ target: "old.local", file: f.local, problem: "Couldn’t update systemcore.local.ini. Check its permissions." });
  access.mockRestore();
  expect(await f.sync()).toEqual({ target: "practice.local", file: f.local });
});

it.each(["context", "link", "file", "generation", "endpoint"] as const)("refuses replacement when the captured %s changes during a write", async (changed) => {
  const f = await deployFixture();
  const writeFile = fs.promises.writeFile;
  vi.spyOn(fs.promises, "writeFile").mockImplementation(async (...args) => {
    await writeFile(...args);
    if (changed === "context") f.sandbox.projectTargetGeneration++;
    if (changed === "link") f.sandbox.linkedRobotContext = { ...f.context, documentSessionId: "new" };
    if (changed === "file") f.sandbox.linkedLabviewProjectFile = path.join(f.folder, "Other.lvproj");
    if (changed === "generation") f.sandbox.robotConnectionGeneration++;
    if (changed === "endpoint") f.sandbox.robotFileDelivery.settings.mockReturnValue({ endpoint: matchEndpoint });
  });
  await f.sync();
  expect(await fs.promises.readdir(f.folder)).not.toContain(deploy.LOCAL_INI);
  await expect(fs.promises.stat(f.local)).rejects.toMatchObject({ code: "ENOENT" });
});

it("writes the latest endpoint while an earlier request is stalled", async () => {
  const f = await deployFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.sandbox.findSystemcoreRoot = vi.fn(deploy.findSystemcoreRoot).mockImplementationOnce(async (file) => { await gate; return deploy.findSystemcoreRoot(file); });
  const stalled = f.sync();
  f.sandbox.robotFileDelivery.settings.mockReturnValue({ endpoint: matchEndpoint });
  expect(await f.sync(matchEndpoint)).toEqual({ target: "match.local", file: f.local });
  release();
  expect(await stalled).toEqual({ target: "match.local", file: f.local });
});

it("does not read an INI when the link is replaced during root search", async () => {
  const f = await deployFixture();
  f.sandbox.findSystemcoreRoot = vi.fn(async () => {
    f.sandbox.robotConnectionGeneration++;
    return f.folder;
  });
  f.sandbox.readDeployTarget = vi.fn(deploy.readDeployTarget);
  expect(await f.sync()).toBeNull();
  expect(f.sandbox.readDeployTarget).not.toHaveBeenCalled();
});

it("shows a shared-file lookup failure without trying to write", async () => {
  const f = await deployFixture();
  f.sandbox.findSystemcoreRoot = vi.fn(async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
  expect(await f.sync()).toEqual({ problem: "Couldn’t read systemcore.ini. Check its permissions." });
  await expect(fs.promises.stat(f.local)).rejects.toMatchObject({ code: "ENOENT" });
});

it("drops an old read reply after the linked project changes", async () => {
  const f = await deployFixture();
  f.sandbox.readDeployTarget = vi.fn(async (root: string) => {
    const result = await deploy.readDeployTarget(root);
    f.sandbox.linkedRobotContext = null;
    return result;
  });
  expect(await f.sync(null)).toBeNull();
});

it("does not clear a saved target when the active Systemcore has an empty address", async () => {
  const f = await deployFixture();
  const ini = "[robot]\ntarget = old.local\n";
  await fs.promises.writeFile(f.local, ini);
  const endpoint = { ...practiceEndpoint, host: "" };
  f.sandbox.robotFileDelivery.settings.mockReturnValue({ endpoint });
  expect(await f.sync(endpoint)).toEqual({ target: "old.local", file: f.local });
  expect(await fs.promises.readFile(f.local, "utf8")).toBe(ini);
});

/** The linked fixture, plus the renderer's real link callbacks over the real main handlers. */
async function linkedRenderer() {
  const f = await fixture(), project = createDemoProject(); project.editor = { labviewProjectPath: "Robot.lvproj" };
  f.sandbox.smokeDirectory = null; f.sandbox.mainWindow = {};
  let chosen: { canceled: boolean; filePaths: string[] } = { canceled: true, filePaths: [] };
  f.sandbox.dialog = { showOpenDialog: vi.fn(async () => chosen) };
  const restored = await f.handlers.get("robotProject:restore")!(null, f.context);
  const text = await fs.promises.readFile("src/renderer/app/App.jsx", "utf8"), ast = ts.createSourceFile("App.jsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  const renderer: Record<string, any> = { useCallback: (fn: any) => fn, withRobotLink, choosingRobotCode, keepRobotCode, hostCommandList: false, reloadHostCommands: undefined, withRefreshFailure: (catalog: unknown) => catalog,
    persistenceQueue: createPersistenceQueue(), robotRestoreGeneration: { current: 0 }, robotCodeLoading: { current: false }, sessionContext: { current: f.context }, projectRef: { current: project },
    robotProjectState: { status: "unlinked" }, setExportError() {}, setProject() {}, operationErrorMessage: (error: Error) => error.message,
    window: { bordeauxAPI: { linkRobotProject: (context: unknown) => f.handlers.get("robotProject:link")!(null, context),
      openRecentRobotProject: (id: string, context: unknown) => f.handlers.get("robotProject:openRecent")!(null, id, context),
      buildRobotCatalog: vi.fn(async () => { throw new Error("Link a LabVIEW project before building its command catalog"); }),
      refreshRobotProject: vi.fn(async () => { throw new Error("Link a LabVIEW project first"); }) } } };
  // As the app's render does.
  renderer.setRobotProjectState = (value: any) => { renderer.robotProjectState = typeof value === "function" ? value(renderer.robotProjectState) : value; renderer.robotCodeLoading.current = renderer.robotProjectState.status === "loading"; };
  for (const name of ["applyRobotProjectConnection", "linkRobotProject", "openRecentRobotProject", "refreshRobotProject", "buildRobotCatalog"]) {
    let declaration: ts.VariableDeclaration | undefined;
    const visit = (node: ts.Node) => { if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) declaration = node; ts.forEachChild(node, visit); };
    visit(ast); if (!declaration?.initializer) throw new Error(`Missing actual ${name}`);
    vm.runInNewContext(ts.transpileModule(`globalThis.${name} = ${declaration.initializer.getText(ast)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, renderer);
  }
  renderer.applyRobotProjectConnection(restored);
  return { f, renderer, restored, choose: (...filePaths: string[]) => { chosen = { canceled: !filePaths.length, filePaths }; return renderer.linkRobotProject(); } };
}

it("keeps the linked robot code when a chosen folder has no LabVIEW project, and says why", async () => {
  const { f, renderer, restored, choose } = await linkedRenderer();
  const wrong = path.join(f.root, "Wrong folder"); await fs.promises.mkdir(wrong);
  await choose(wrong);
  expect(f.sandbox.linkedLabviewProjectFile).toBe(f.file); expect(f.sandbox.linkedRobotCatalog).toMatchObject({ projectName: "Robot" });
  expect(f.sandbox.linkedProjectMatches(renderer.projectRef.current)).toBe(true);
  expect(f.sandbox.currentRobotEditor).toEqual({ labviewProjectPath: "Robot.lvproj" });
  expect(renderer.robotProjectState).toMatchObject({ status: "ready", operation: null, catalog: restored.catalog, bookmarkId: restored.bookmarkId, error: "" });
  expect(robotLinkNotice(renderer.robotProjectState)).toEqual({ label: "Robot code not changed. Choose a folder containing a LabVIEW .lvproj file",
    detail: "Still linked to Robot. Choose a folder containing a LabVIEW .lvproj file" });
  // A project that can't be read is refused the same way, and choosing nothing then leaves no message.
  const broken = path.join(wrong, "Broken.lvproj"); await fs.promises.writeFile(broken, "<Project>");
  await choose(broken);
  expect(f.sandbox.linkedLabviewProjectFile).toBe(f.file); expect(renderer.robotProjectState.status).toBe("ready");
  expect(renderer.robotProjectState.linkError).toMatch(/^Selected robot project: /);
  await choose();
  expect(renderer.robotProjectState.status).toBe("ready"); expect(robotLinkNotice(renderer.robotProjectState)).toBeNull();
});

it("keeps the linked robot code when a recent project is gone, and replaces it when the new one loads", async () => {
  const { f, renderer, choose } = await linkedRenderer();
  const other = path.join(f.root, "Other"), file = path.join(other, "Other.lvproj"); await fs.promises.mkdir(other); await fs.promises.writeFile(file, "<Project/>");
  f.sandbox.syncLabviewCommands = vi.fn(async (_file: string, _cache: string, catalog: unknown) => catalog);
  await choose(other);
  expect(f.sandbox.linkedLabviewProjectFile).toBe(file); expect(renderer.robotProjectState).toMatchObject({ status: "ready", catalog: { projectName: "Other" } });
  const recent = renderer.robotProjectState.recentProjects.find((item: { projectName: string }) => item.projectName === "Robot");
  await fs.promises.unlink(f.file);
  await renderer.openRecentRobotProject(recent.id);
  expect(f.sandbox.linkedLabviewProjectFile).toBe(file); expect(renderer.robotProjectState).toMatchObject({ status: "ready", catalog: { projectName: "Other" } });
  expect(robotLinkNotice(renderer.robotProjectState)).toMatchObject({ label: expect.stringMatching(/^Robot code not changed\. ./) });
  // The same failure while opening a project is that project's own missing link.
  await renderer.openRecentRobotProject(recent.id, renderer.robotRestoreGeneration.current);
  expect(renderer.robotProjectState).toMatchObject({ status: "error", catalog: null });
});

it("says a first choice was not linked without claiming a previous one", async () => {
  const { renderer, f, choose } = await linkedRenderer();
  f.sandbox.clearLinkedRobotProject(); renderer.robotProjectState = { status: "unlinked", operation: null, catalog: null, error: "", notice: "" };
  await choose(f.root);
  expect(renderer.robotProjectState).toMatchObject({ status: "unlinked", operation: null, catalog: null });
  expect(robotLinkNotice(renderer.robotProjectState)).toEqual({ label: "Robot code not linked. Choose a folder containing a LabVIEW .lvproj file", detail: "Choose a folder containing a LabVIEW .lvproj file" });
});

it("ignores a second choice while one is loading, so both sides end on the same project", async () => {
  const { f, renderer, choose } = await linkedRenderer();
  const other = path.join(f.root, "Other"), file = path.join(other, "Other.lvproj"); await fs.promises.mkdir(other); await fs.promises.writeFile(file, "<Project/>");
  f.sandbox.syncLabviewCommands = vi.fn(async (_file: string, _cache: string, catalog: unknown) => catalog);
  await Promise.all([choose(other), renderer.linkRobotProject()]);
  expect(f.sandbox.dialog.showOpenDialog).toHaveBeenCalledOnce();
  expect(f.sandbox.linkedLabviewProjectFile).toBe(file);
  expect(renderer.robotProjectState).toMatchObject({ status: "ready", catalog: { projectName: "Other" } });
});

it("leaves a saved link loading when the native menu asks for another choice", async () => {
  const { f, renderer, restored } = await linkedRenderer();
  renderer.setRobotProjectState({ status: "loading", operation: "scan", catalog: null, error: "", notice: "" });
  const generation = renderer.robotRestoreGeneration.current;
  // A build or refresh that fails now would mark the link as failed while main is still loading it.
  await renderer.buildRobotCatalog(); await renderer.refreshRobotProject();
  expect(renderer.window.bordeauxAPI.buildRobotCatalog).not.toHaveBeenCalled(); expect(renderer.window.bordeauxAPI.refreshRobotProject).not.toHaveBeenCalled();
  expect(renderer.robotProjectState.status).toBe("loading");
  await renderer.linkRobotProject(); await renderer.openRecentRobotProject(restored.bookmarkId);
  expect(f.sandbox.dialog.showOpenDialog).not.toHaveBeenCalled();
  expect(renderer.robotRestoreGeneration.current).toBe(generation);
});
