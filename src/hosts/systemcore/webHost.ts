/**
 * The SystemCore host: the renderer's host calls answered by the robot's server.py over HTTP.
 *
 * It implements the simple project path (restore, save, autosave, open), which the renderer uses when the
 * desktop's checkpoint and recovery calls are absent, plus robot file push as a local copy on the robot and reading
 * pushed files back.
 * The browser builds every byte with src/core; the server only stores them in fixed folders.
 */
import type { BordeauxHost, PathExportResult, RobotProjectRestore } from "../contract";
import { version } from "../../../package.json";
import { OFFICIAL_RELEASES_URL, appUpdateChannel, type AppUpdateState } from "../../core/appUpdates";
import type { CreateNamedProjectRequest, OpenedProject, ProjectLocation, RecentProjectEntry } from "../../core/project/desktopProjects";
import type { RobotFileConnection, RobotFilePreview, RobotFileReading, RobotFileResult } from "../../core/robotFileDelivery";
import type { BordeauxProject } from "../../core/types";
import { prepareProjectFile } from "../../core/project/fileFormat";
import { createStarterProject, defaultPathConstraints } from "../../core/project/defaults";
import { PROJECT_NAME_RULE, isPortableProjectName } from "../../core/project/projectName";
import { MAX_FILE_NAME_BYTES, portableFileStem } from "../../core/portableFileName";
import { PROJECT_WORKSPACE_FILE, decodeWorkspace, projectDocuments, workspaceContents, type FolderState } from "../../core/project/folderLayout";
import { buildPathExports, exportCollisions, noteReplacedFiles, pathsToExport, settlePathExports, type PathExportReport } from "../../core/export/pathExports";
import { binaryFileName, buildRobotBinary, type BinaryBindings } from "../../core/export/robotBinary";
import { decodeCommandsFile } from "../../core/export/commandsFile";
import { bdxBindingsFromDefinitions } from "../../core/export/bdxBindings";
import { sanitizeUserKeyRules } from "../../core/keyBindings";
import { sha256Hex, utf8Bytes } from "../../core/bytes";
import { validateProject } from "../../core/validation";
import { projectRobots } from "../../core/project/robots";
import { robotFileContents, robotPushFileConflict, robotPushFileName } from "../../core/project/robotFile";

interface ServerInfo { projectsRoot: string; pushDirectory: string; defaultPushDirectory: string; lastProject: string | null }
interface Opened { name: string; state: FolderState; workspaceSha256: string }
/** `expectedSha256` is the hash Bordeaux last wrote to this file (null: no file yet); the server refuses other bytes. */
interface FileWrite { file: string; base64: string; expectedSha256: string | null }
interface CommitResult { workspaceSha256: string; keptBinaries?: string[] }
interface CommitRequest { name: string; create: boolean; expectedWorkspaceSha256: string | null; writes: FileWrite[];
  removes: { file: string; sha256: string }[]; workspace: string }

/** Without a command list from the desktop, the robot exports paths that use no commands. */
const NO_COMMANDS = bdxBindingsFromDefinitions(null, [], {});
/** Shown where the desktop shows an SSH host key; the robot writes to its own disk. */
const LOCAL_IDENTITY = "SystemCore local folder";

class RobotResponseError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, body === undefined ? { signal }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const value: unknown = await response.json().catch((error: unknown) => {
    if (response.ok) throw error; // The connection dropped partway through the answer.
    return null;
  });
  if (!response.ok) {
    const error = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : `The robot answered ${response.status}`;
    throw new RobotResponseError(error, response.status);
  }
  // Our own server's reply; its shapes are defined in server.py beside this file.
  return value as T;
}

const workspaceRoute = (name: string) => `/api/projects/${encodeURIComponent(name)}/workspace`;

async function commit(body: CommitRequest): Promise<CommitResult> {
  try {
    return await request<CommitResult>("/api/commit", body);
  } catch (error) {
    if (error instanceof RobotResponseError) throw error;
    // The server may have committed before its reply was lost.
    const checkBinaries = body.writes.some(({ file }) => /\.bdx$/i.test(file));
    const stored = await request<{ sha256: string; keptBinaries?: string[] }>(
      workspaceRoute(body.name) + (checkBinaries ? "?checkBinaries=1" : ""), undefined, AbortSignal.timeout(4_000)).catch(() => null);
    if (stored?.sha256 !== sha256Hex(body.workspace)) throw error;
    return { workspaceSha256: stored.sha256, keptBinaries: stored.keptBinaries };
  }
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

const bytesFromBase64 = (text: string) => Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

/** The server keeps projects in visible folders of at most 120 characters, as well as the desktop's rules. */
// The server also refuses U+0085 at either end, which Python's strip() removes and JavaScript's trim() keeps.
const robotProjectName = (name: string) => isPortableProjectName(name) && name.trim() === name && !name.startsWith(".") && name.length <= 120 && !/^\u0085|\u0085$/.test(name);

/** A folder name the server and the desktop accept, unused on the robot. */
function freeName(name: string, taken: readonly string[]): string {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "-").replace(/[\uD800-\uDFFF]/gu, "").trim().slice(0, 110);
  // Room for a " (n)" suffix within the byte limit; a device name gains a leading underscore.
  const stem = portableFileStem(cleaned.replace(/^[\s.\u0085]+|[\s.\u0085]+$/g, ""), MAX_FILE_NAME_BYTES - 8).replace(/[\s.\u0085]+$/, "");
  // Anything the strips above still leave unacceptable falls back to a plain name.
  const base = robotProjectName(stem) ? stem : "Robot paths";
  const used = new Set(taken.map((item) => item.toLowerCase()));
  let candidate = base;
  for (let number = 2; used.has(candidate.toLowerCase()); number++) candidate = `${base} (${number})`;
  return candidate;
}

/** The path each BDX Bordeaux last wrote holds, by its SHA-256. A project saved before this was recorded goes by file name. */
function generatedPathIds(state: FolderState | null): Record<string, string> {
  const named = new Map(state?.project.paths.map((path) => [`Paths/${binaryFileName(path.name)}`, path.id]));
  return Object.fromEntries(Object.entries(state?.generatedFiles ?? {}).flatMap(([file, sha256]) => {
    const id = state?.generatedPaths?.[sha256] ?? named.get(file);
    return id ? [[sha256, id]] : [];
  }));
}

function download(fileName: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: "application/octet-stream" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: fileName });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The first BDX filename that another file also uses, ignoring case, as the desktop's Save and Push reject. */
function sharedFileName(files: readonly { fileName: string }[]): string | undefined {
  const seen = new Set<string>();
  for (const { fileName } of files) {
    if (seen.has(fileName.toLowerCase())) return fileName;
    seen.add(fileName.toLowerCase());
  }
  return undefined;
}

export function createSystemcoreHost() {
  let info: Promise<ServerInfo> | null = null;
  let confirmedDirectory: string | undefined;
  let current: Opened | null = null;
  // A save whose reply was lost, and whether it reached the robot is still unknown.
  let unconfirmed: Opened | null = null;
  // Save and autosave run one at a time, in call order, so each commit sees the previous one's workspace.
  let tail: Promise<unknown> = Promise.resolve();
  const serially = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.catch(() => undefined).then(work);
    tail = next;
    return next;
  };
  // Reviews the server holds; confirm publishes the bytes it checked at review, never new ones from this page.
  const pending = new Map<string, { preview: RobotFilePreview; uploading: boolean }>();
  // The command list a desktop Push left in this page's push folder, the same folder its pushes go to. Each project load
  // reads it again, so the catalog and the export bindings both pick up a list pushed after the page opened.
  let commands: Promise<{ bindings: BinaryBindings } | { error: string } | null> | null = null;
  const robotCommands = () => {
    if (commands) return commands;
    const asked = commands = pushDirectory().then(async (directory) => {
      const value = await request<{ contents?: string }>(`/api/commands?directory=${encodeURIComponent(directory)}`);
      if (typeof value?.contents !== "string") return { error: "The robot did not return a command list" };
      try { return { bindings: decodeCommandsFile(value.contents) }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
    }).catch((error) => {
      if (!(error instanceof RobotResponseError)) throw error;
      return error.status === 404 ? null : { error: error.message };
    });
    // A dropped connection is not an answer, so the next use asks again.
    asked.catch(() => { if (commands === asked) commands = null; });
    return asked;
  };
  // Without a usable list, exports that need a command say why: nothing pushed yet, or the pushed list can't be read.
  const bindings = async (): Promise<BinaryBindings> => {
    const list = await robotCommands();
    if (list && "bindings" in list) return list.bindings;
    return { ...NO_COMMANDS, unavailable: list
      ? `The robot's command list can't be read: ${list.error}`
      : "Link the robot's LabVIEW project in the desktop app, then push from it to send the commands to this robot." };
  };

  const serverInfo = (refresh = false) => {
    if (info && !refresh) return info;
    const asked = info = request<ServerInfo>("/api/info").then((server) => {
      if (info === asked && (refresh || confirmedDirectory === undefined)) confirmedDirectory = server.pushDirectory;
      return server;
    });
    asked.catch(() => { if (info === asked) info = null; });
    return asked;
  };
  const location = async (name: string | null): Promise<ProjectLocation> => {
    if (!name) return { folderPath: null, projectPath: null };
    const folderPath = `${(await serverInfo()).projectsRoot}/${name}`;
    return { folderPath, projectPath: `${folderPath}/${PROJECT_WORKSPACE_FILE}` };
  };

  async function open(name: string): Promise<OpenedProject> {
    const workspace = await request<{ contents: string; sha256: string }>(workspaceRoute(name));
    const { state } = decodeWorkspace(workspace.contents);
    const where = await location(name);
    await request("/api/settings", { lastProject: name });
    // Last: a failed open leaves the earlier project on screen, and its next save must not land in this folder.
    current = { name, state, workspaceSha256: workspace.sha256 };
    return { project: { ...state.project, name }, location: where };
  }

  /** Continues from a save that did reach the robot, instead of mistaking it for another browser's. */
  async function settleUnconfirmed() {
    if (!unconfirmed) return;
    if (unconfirmed.name === current?.name) {
      const stored = await request<{ sha256: string }>(workspaceRoute(unconfirmed.name));
      if (stored.sha256 === unconfirmed.workspaceSha256) current = unconfirmed;
    }
    unconfirmed = null;
  }

  /**
   * Lays out the whole folder in the browser and commits it. Save also builds BDX files; a BDX failure keeps the
   * saved source and reports `exportError`, as the desktop does.
   */
  async function write(project: unknown, options: { bdx: boolean; copy?: boolean; name?: string }) {
    const prepared = prepareProjectFile(project);
    await settleUnconfirmed();
    const create = !current || options.copy === true || options.name !== undefined;
    const projects = create && options.name === undefined ? await request<Array<{ name: string }>>("/api/projects") : [];
    const name = options.name ?? (create ? freeName(options.copy ? `${prepared.name} copy` : prepared.name, projects.map((item) => item.name)) : current!.name);
    const canonical: BordeauxProject = { ...prepared, name };
    const previous = create ? null : current!.state;
    const where = await location(name);

    const documents = projectDocuments(canonical, previous?.documentFiles);
    const files = Object.fromEntries(documents.map((document) => [document.file, sha256Hex(document.contents)]));
    const writes: FileWrite[] = documents.map((document) => ({ file: document.file, base64: base64(utf8Bytes(document.contents)),
      expectedSha256: previous?.files[document.file] ?? null }));
    const removes = Object.entries(previous?.files ?? {}).filter(([file]) => !(file in files)).map(([file, sha256]) => ({ file, sha256 }));

    let generatedFiles = previous?.generatedFiles, bdxCount: number | undefined, exportError: string | undefined, exportReport: PathExportReport | undefined;
    const building = new Map<string, { id: string; name: string }>(), generatedPaths = generatedPathIds(previous);
    if (options.bdx) {
      try {
        const used = await bindings();
        const { files: built, report } = settlePathExports(canonical, buildPathExports(canonical, pathsToExport(canonical, new Set(Object.values(generatedPaths))), used));
        const next = Object.fromEntries(built.map((item) => [`Paths/${item.fileName}`, item.sha256]));
        // Like the sources, each BDX names the bytes Bordeaux last wrote there, so the server keeps any other file.
        writes.push(...built.map((item) => ({ file: `Paths/${item.fileName}`, base64: base64(item.bytes),
          expectedSha256: previous?.generatedFiles?.[`Paths/${item.fileName}`] ?? null })));
        const earlier = Object.entries(previous?.generatedFiles ?? {}).filter(([file]) => !(file in next));
        // A left-out path's last good file stays, along with any other earlier file, as on the desktop.
        if (report.leftOut.length) {
          report.kept = built.length ? earlier.map(([file]) => file) : [];
          generatedFiles = { ...previous?.generatedFiles, ...next };
        } else {
          removes.push(...earlier.map(([file, sha256]) => ({ file, sha256 })));
          generatedFiles = next;
        }
        noteReplacedFiles(report, built, (fileName) => generatedPaths[previous?.generatedFiles?.[`Paths/${fileName}`] ?? ""]);
        for (const item of built) {
          building.set(`Paths/${item.fileName}`, { id: item.id, name: canonical.paths.find((path) => path.id === item.id)!.name });
          generatedPaths[item.sha256] = item.id;
        }
        bdxCount = built.length; exportReport = report;
      } catch (error) {
        exportError = error instanceof Error ? error.message : String(error);
      }
    }
    const state: FolderState = { format: "bordeaux-folder/1", projectPath: where.projectPath, project: canonical, files,
      documentFiles: Object.fromEntries(documents.map((document) => [document.key, document.file])), ...(generatedFiles ? { generatedFiles, generatedPaths } : {}) };
    const workspace = workspaceContents(state);
    const committed = await commit({
      name, create, expectedWorkspaceSha256: create ? null : current!.workspaceSha256, writes, removes, workspace }).catch((error) => {
      if (!(error instanceof RobotResponseError)) unconfirmed = { name, state, workspaceSha256: sha256Hex(workspace) };
      throw error;
    });
    current = { name, state, workspaceSha256: committed.workspaceSha256 };
    // The server leaves a BDX alone when the robot's copy isn't the one Bordeaux wrote; the sources are saved regardless.
    const kept = committed.keptBinaries ?? [];
    if (kept.length) {
      // Bordeaux still owns only what it last wrote there, so record that hash again (none for a file it never wrote).
      // Restoring that copy then lets the next save replace it, and deleting the path removes it.
      const owned = { ...(state.generatedFiles ?? {}) };
      for (const file of kept) {
        const prior = previous?.generatedFiles?.[file];
        if (prior) owned[file] = prior; else delete owned[file];
      }
      const corrected: FolderState = { ...state, generatedFiles: owned };
      const recorded = await commit({
        name, create: false, expectedWorkspaceSha256: committed.workspaceSha256, writes: [], removes: [], workspace: workspaceContents(corrected) });
      current = { name, state: corrected, workspaceSha256: recorded.workspaceSha256 };
    }
    if (exportReport) {
      // A file the robot kept was not exported, so the report names its path as left out.
      const refused = [...building].filter(([file]) => kept.includes(file)).map(([file, { id, name }]) => ({ id, name, routines: [],
        reason: `${file.slice("Paths/".length)} on the robot isn't the file Bordeaux saved, so it was left as it is.` }));
      exportReport = { ...exportReport, exported: exportReport.exported - refused.length, leftOut: [...exportReport.leftOut, ...refused],
        collisions: exportReport.collisions.filter((item) => !refused.some((path) => path.id === item.id)),
        ...(exportReport.replaced ? { replaced: exportReport.replaced.filter((item) => !kept.includes(item.file)) } : {}) };
    }
    if (kept.length && !exportError) {
      exportError = `${kept.join(", ")} on the robot ${kept.length === 1 ? "isn't the file" : "aren't the files"} Bordeaux saved, so Bordeaux left `
        + `${kept.length === 1 ? "it" : "them"} as ${kept.length === 1 ? "it is" : "they are"}. Rename or remove ${kept.length === 1 ? "it" : "them"} on the robot, then save again.`;
      bdxCount = (bdxCount ?? kept.length) - kept.length;
    }
    return { location: where, canonicalProject: canonical, bdxCount, exportError, exportReport };
  }

  const connectionFor = (directory: string): RobotFileConnection => ({
    endpoint: { target: "systemcore", host: window.location.hostname, port: 22, directory }, hostKeyFingerprint: LOCAL_IDENTITY,
  });
  const pushDirectory = async () => confirmedDirectory ?? (await serverInfo()).pushDirectory;
  const connection = async () => connectionFor(await pushDirectory());
  async function useDirectory(directory: string): Promise<RobotFileConnection> {
    await request("/api/settings", { pushDirectory: directory.replace(/\/+$/, "") });
    commands = null; // The command list lives in the push folder; exports and pushes read the new folder's list.
    await serverInfo(true);
    return connection();
  }

  /** A new project on the robot under exactly the chosen name, like the desktop's New project. */
  async function createNamed(request: CreateNamedProjectRequest): Promise<OpenedProject> {
    const name = typeof request?.name === "string" ? request.name.trim() : "";
    if (!isPortableProjectName(name)) throw new Error(PROJECT_NAME_RULE);
    if (!robotProjectName(name)) throw new Error("Choose a project name of at most 120 characters that doesn't start with a dot");
    const project = createStarterProject();
    project.name = name;
    if (request.template) {
      project.robot = structuredClone(request.template.robot);
      project.paths[0].constraints = structuredClone(request.template.constraints ?? defaultPathConstraints(project.robot));
      if (!validateProject(project).ok) throw new Error("Project template robot or limits are invalid");
    }
    // The server refuses a name already on the robot, and the commit records it as the last project.
    const saved = await write(project, { bdx: false, name });
    return { project: saved.canonicalProject, location: saved.location };
  }

  // The robot has no updater. A new version arrives as a new ipk added in the SystemCore dashboard, so the update panel
  // shows the installed version (this page ships in the same package) and links to the releases, like a desktop build
  // that can't update itself.
  let updates: AppUpdateState = { phase: "unsupported", currentVersion: version, version: null, releaseNotes: "", progress: null,
    error: null, errorDetails: null, errorStage: null, projectDirty: false, channel: appUpdateChannel(version), visible: false };
  const updateListeners = new Set<(state: AppUpdateState) => void>();
  const showUpdates = async (visible: boolean) => {
    updates = { ...updates, visible };
    for (const listener of updateListeners) listener(updates);
  };

  return {
    platform: "web",

    getAppUpdateState: async () => updates,
    onAppUpdateState: (handler) => { updateListeners.add(handler); return () => { updateListeners.delete(handler); }; },
    checkAppUpdates: () => showUpdates(true),
    setAppUpdatesVisible: showUpdates,
    openAppUpdateReleases: async () => { window.open(OFFICIAL_RELEASES_URL, "_blank", "noopener"); },
    robotDeliveryCapabilities: Object.freeze({ pathPush: true, routinePush: false, fileTransfer: true, servedByRobot: true }),

    restoreLastProject: () => serially(async () => {
      const last = (await serverInfo()).lastProject;
      return last ? open(last).catch(() => null) : null;
    }),
    newProject: async () => { await serially(async () => { current = null; }); },
    getProjectLocation: () => location(current?.name ?? null),
    getProjectCreationDefaults: async () => ({ parentDirectory: (await serverInfo()).projectsRoot }),
    createNamedProject: (createRequest) => serially(() => createNamed(createRequest)),
    // Real locations let the list mark the open project as current instead of listing it twice.
    listRecentProjects: async () => Promise.all((await request<Array<{ name: string }>>("/api/projects")).map(async (project): Promise<RecentProjectEntry> => ({
      id: project.name, name: project.name, folderHint: "On this robot", status: "available", location: await location(project.name) }))),
    openRecentProjectById: (id) => serially(() => open(id)),
    saveProject: (project, saveAs) => serially(async () => ({ saved: true as const, ...await write(project, { bdx: true, copy: saveAs === true }) })),
    autosaveProject: (project) => serially(async () => {
      if (!current) return { saved: false, location: await location(null) };
      try { return { saved: true, location: (await write(project, { bdx: false })).location }; }
      catch (error) { return { saved: false, error: error instanceof Error ? error.message : String(error), location: await location(current.name) }; }
    }),
    validateProject: async (project) => validateProject(project),
    exportBdx: async (project, pathId): Promise<PathExportResult> => {
      const prepared = prepareProjectFile(project), built = buildRobotBinary(prepared, { kind: "path", id: pathId }, await bindings());
      const issues = exportCollisions(prepared, prepared.paths.find((path) => path.id === pathId)!, built);
      download(built.fileName, built.bytes);
      return { exported: true, relativePath: built.fileName, sha256: built.sha256, pathCount: built.pathCount, eventCount: built.eventCount, sampleCount: built.sampleCount,
        collisions: issues.length ? [{ id: pathId, name: built.name, issues }] : [] };
    },

    restoreProjectRobotCode: async (): Promise<RobotProjectRestore> => {
      commands = null;
      const list = await robotCommands();
      if (!list) return { status: "unlinked", error: "" };
      if ("error" in list) return { status: "error", error: list.error };
      return { catalog: list.bindings.catalog, bookmarkId: "systemcore", recentProjects: [],
        integration: { runtime: "labview", installed: true, generatedCatalog: false, buildFile: "bordeaux-catalog.json", wrapperAvailable: false } };
    },

    getRobotFileConnection: connection,
    // Asks the robot now; one that lost power never answers, so the wait is short. The push folder stays this page's
    // own, even after another browser changes the shared setting.
    checkRobotFileConnection: async () => {
      const server = await request<ServerInfo>("/api/info", undefined, AbortSignal.timeout(4_000));
      confirmedDirectory ??= server.pushDirectory;
      return connectionFor(confirmedDirectory);
    },
    getRobotFilePassword: async () => ({ custom: false, persistent: false }),
    saveRobotFileSettings: (endpoint) => useDirectory(endpoint.directory),
    // The robot serving this page is always the connection, so a project robot's address contributes only its push folder.
    useRobotFileEndpoint: (endpoint) => endpoint ? useDirectory(endpoint.directory) : connection(),
    probeRobotFiles: (endpoint) => useDirectory(endpoint.directory),
    trustRobotFiles: () => connection(),
    cancelRobotFileProbe: async () => undefined,
    prepareRobotFiles: async (project, pathIds, options) => {
      const prepared = prepareProjectFile(project), used = await bindings();
      const paths = pathIds.map((id) => ({ ...buildRobotBinary(prepared, { kind: "path", id }, used), id }));
      if (sharedFileName(paths)) throw new Error("Selected paths have matching BDX filenames. Rename them before pushing together");
      // The selected robot's details go beside the paths when the review includes them, as on the desktop.
      const robot = options?.robotFile === true ? projectRobots(prepared).find((entry) => entry.selected) : undefined;
      const conflict = robot && robotPushFileConflict(prepared, robot.id);
      if (conflict) throw new Error(conflict);
      const robotBytes = robot && utf8Bytes(robotFileContents(robot.name, robot.robot));
      const built = robot && robotBytes ? [...paths, { id: `robot:${robot.id}`, name: robot.name, fileName: robotPushFileName(robot.name), bytes: robotBytes, sha256: sha256Hex(robotBytes) }] : paths;
      const target = await connection();
      const held = await request<{ operationId: string; files: Array<{ fileName: string; size: number; sha256: string }> }>("/api/push/prepare", {
        directory: target.endpoint.directory, files: built.map((item) => ({ fileName: item.fileName, sha256: item.sha256, base64: base64(item.bytes) })) });
      if (held.files.length !== built.length || held.files.some((file, index) => file.fileName !== built[index].fileName || file.sha256 !== built[index].sha256)) {
        void request("/api/push/cancel", { operationId: held.operationId }).catch(() => undefined);
        throw new Error("The robot did not hold the files as built. Try again");
      }
      const preview: RobotFilePreview = { operationId: held.operationId, connection: target,
        files: built.map((item, index) => ({ pathId: item.id, name: item.name, fileName: item.fileName, size: held.files[index].size, sha256: held.files[index].sha256 })),
        collisions: paths.flatMap((item) => {
          const issues = exportCollisions(prepared, prepared.paths.find((path) => path.id === item.id)!, item);
          return issues.length ? [{ id: item.id, name: item.name, issues }] : [];
        }) };
      pending.set(preview.operationId, { preview, uploading: false });
      return preview;
    },
    prepareRobotRoutine: async () => { throw new Error("Routine push isn't available from the robot yet. Push routines from the desktop app."); },
    confirmRobotFiles: async (operationId): Promise<RobotFileResult> => {
      const operation = pending.get(operationId);
      if (!operation) throw new Error("Review the selected files again before pushing");
      operation.uploading = true;
      try {
        const result = await request<{ directory: string; directoryCreated: boolean }>("/api/push/confirm", { operationId });
        return { state: "transferred", files: operation.preview.files, directory: result.directory, directoryCreated: result.directoryCreated };
      } finally { pending.delete(operationId); }
    },
    // Reads this page's push folder, the one its pushes go to, even after another browser changes the shared setting.
    readRobotFiles: async (fileNames): Promise<RobotFileReading> => {
      const target = await connection();
      const query = new URLSearchParams([["directory", target.endpoint.directory], ...fileNames.map((name) => ["name", name])]);
      const read = await request<{ files: Array<{ fileName: string; base64: string | null }>; robotConfigs?: string[] }>(`/api/push/files?${query}`);
      return { connection: target, readAt: new Date().toISOString(),
        files: read.files.map((file) => ({ fileName: file.fileName, contents: file.base64 === null ? null : bytesFromBase64(file.base64) })),
        ...(Array.isArray(read.robotConfigs) ? { robotConfigs: read.robotConfigs } : {}) };
    },
    cancelRobotFiles: async (operationId) => {
      const operation = pending.get(operationId);
      if (!operation || operation.uploading) return { canceled: false };
      pending.delete(operationId);
      await request("/api/push/cancel", { operationId }).catch(() => undefined);
      return { canceled: true };
    },
    // Key rules belong to this browser, in its localStorage. Nothing about keys goes to the robot.
    getKeyRules: async () => {
      try { return sanitizeUserKeyRules(JSON.parse(localStorage.getItem("bordeaux.keyRules") ?? "[]")); } catch { return []; }
    },
    setKeyRules: async (rules) => {
      const kept = sanitizeUserKeyRules(rules);
      localStorage.setItem("bordeaux.keyRules", JSON.stringify(kept));
      return kept;
    },
  } satisfies Partial<BordeauxHost>;
}
