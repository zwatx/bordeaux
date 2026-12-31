import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import electron from "electron";
import fs from "node:fs/promises";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);

/** Seed an actual managed source before launch; first-use production startup intentionally has no demo. */
async function seedSmokeProject(directory) {
  const { createDemoProject } = require("../dist-electron/core/project/defaults.js");
  const { autosaveProjectFolder, projectWorkspacePath, readProject } = require("../dist-electron/electron/projectFiles.js");
  const { readRecentProjectFiles, writeRecentProjectFiles } = require("../dist-electron/electron/recentProjectFiles.js");
  const saved = await autosaveProjectFolder(directory, createDemoProject(), null, { createProject: true });
  const workspace = projectWorkspacePath(directory);
  const reopened = await readProject(workspace, { recordOpened: false });
  assert.deepEqual(reopened.project, saved, "Smoke seed must roundtrip through the real project codec");
  assert.ok(saved.paths.some(candidate => candidate.waypoints.length >= 2), "Smoke seed requires authored path geometry");
  const recents = path.join(directory, "recent-projects.json");
  await writeRecentProjectFiles(recents, [directory]);
  assert.deepEqual(await readRecentProjectFiles(recents), [directory], "Smoke startup must discover the actual seeded source");
  return workspace;
}

// The GUI smoke owns machine-wide desktop focus, even across separate clones.
const smokeLockPort = 24968;

async function acquireSmokeLock() {
  const deadline = Date.now() + 60000;
  while (true) {
    const server = net.createServer((socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        server.once("error", onError);
        server.listen({ host: "127.0.0.1", port: smokeLockPort, exclusive: true }, () => {
          server.off("error", onError);
          resolve();
        });
      });
      return server;
    } catch (error) {
      if (error?.code !== "EADDRINUSE" || Date.now() >= deadline) {
        throw new Error("Could not acquire the Bordeaux Electron smoke lock.", { cause: error });
      }
      await delay(100);
    }
  }
}

const smokeLock = await acquireSmokeLock();
let smokeDirectory;
try {
  smokeDirectory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-electron-smoke-")));
  await seedSmokeProject(smokeDirectory);
  await fs.copyFile(new URL("./electron-smoke-renderer.js", import.meta.url), path.join(smokeDirectory, "renderer.js"));
  // The smoke's userData is this folder. Two valid key rules reach the menu and renderer; the other three are dropped:
  // a plain key on a File menu command, an unknown command and a reserved key. The smoke presses only M and Escape.
  await fs.writeFile(path.join(smokeDirectory, "keybindings.json"), JSON.stringify([
    { key: "q", command: "tool.waypoint", when: "pathsPage" }, { key: "k", command: "project.save" },
    { key: "mod+alt+x", command: "no.such.command" }, { key: "escape", command: "view.fit" }, { key: "mod+shift+e", command: "export.bdx" },
  ]));
  const robotRoot = path.join(smokeDirectory, "robot-project");
  await fs.mkdir(robotRoot, { recursive: true });
  await fs.writeFile(path.join(robotRoot, "SmokeRobot.lvproj"), "<Project/>");
  // LabVIEW's Systemcore deploy settings, as systemcore-deploy init writes them. The local file starts with only this
  // computer's SSH key (CRLF, as Windows editors save it); switching robots must add the target and keep the key.
  await fs.writeFile(path.join(smokeDirectory, "systemcore.ini"), "[project]\nentry=robot-project/Robot Main.vi\n\n[robot]\n; Default deploy target\ntarget = robot.local\n");
  await fs.writeFile(path.join(smokeDirectory, "systemcore.local.ini"), "[auth]\r\nkey = C:\\Users\\me\\.ssh\\robot_key\r\n");
  const declaration = {
    schemaVersion: "bordeaux-labview-catalog/1", catalogId: "SmokeRobot",
    commands: [{ id: "frc.robot.SmokeCommand", label: "Smoke Command", vi: "SmokeCommand.vi", parameters: [
      { name: "count", label: "Count", defaultValue: 2, min: 1, max: 9, schema: { kind: "integer" } },
      { name: "sequence", label: "Sequence", defaultValue: "9007199254740993", min: "0", max: "9223372036854775807", schema: { kind: "integerString" } },
      { name: "tags", label: "Tags", defaultValue: ["auto"], schema: { kind: "array", element: { kind: "string" } } },
    ] }, { id: "frc.robot.LargeEnumCommand", label: "Choose Autonomous Mode", vi: "LargeEnumCommand.vi", parameters: [
      { name: "mode", label: "Autonomous mode", defaultValue: "MODE_001", schema: { kind: "enum", enumValues: Array.from({ length: 160 }, (_, index) => `MODE_${String(index + 1).padStart(3, "0")}`) } },
    ] }],
    conditions: [{ id: "frc.robot.SmokeConditions#ready", label: "Ready", vi: "Ready.vi" }],
  };
  // Declarative file fixtures only; these bytes are never opened or executed by NI.
  for (const vi of ["SmokeCommand.vi", "LargeEnumCommand.vi", "Ready.vi"]) await fs.writeFile(path.join(robotRoot, vi), "SMOKE TEST ONLY");
  await fs.writeFile(path.join(robotRoot, "bordeaux-catalog.json"), JSON.stringify(declaration));

  const packagedExecutable = process.env.BORDEAUX_SMOKE_EXECUTABLE;
  const childEnvironment = { ...process.env, BORDEAUX_SMOKE_TEST: "1", BORDEAUX_SMOKE_DIRECTORY: smokeDirectory };
  delete childEnvironment.ELECTRON_RUN_AS_NODE;
  const args = packagedExecutable ? ["--enable-mcp-access"] : ["dist-electron/electron/main.js", "--enable-mcp-access"];
  if (process.env.BORDEAUX_UI_DISABLE_GPU === "1") args.unshift("--disable-gpu");
  const child = spawn(packagedExecutable || electron, args, {
    cwd: process.cwd(),
    env: childEnvironment,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; process.stdout.write(chunk); });
  child.stderr.on("data", (chunk) => { output += chunk; process.stderr.write(chunk); });

  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 30000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      // Result output can still be buffered when exit fires; close waits for both output streams.
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
  }

  const resultLine = output.split(/\r?\n/).find((line) => line.startsWith("BORDEAUX_SMOKE_RESULT "));
  assert.ok(resultLine, "Electron smoke process did not return results");
  const result = JSON.parse(resultLine.slice("BORDEAUX_SMOKE_RESULT ".length));
  const { robotHardLimits } = require("../dist-electron/core/robotLimits.js");
  const presetLimits = robotHardLimits(result.motorPresetRobot);
  assert.ok(presetLimits?.electrical, "Preset autosave must use the electrical drive model");
  assert.ok(Math.abs(result.motorPresetRobot.maxSpeed - presetLimits.maxSpeedMps) <= 1e-9,
    "Preset autosave speed must match the shared electrical model");
  const presetModel = result.motorPresetRobot.driveModel;
  const unloadedSpeed = presetModel.motorFreeRpm / 60 * Math.PI * presetModel.wheelDiameterM / presetModel.gearRatio;
  assert.ok(result.motorPresetRobot.maxSpeed < unloadedSpeed,
    "Default voltage reserve and losses must reduce the unloaded preset speed");
  assert.deepEqual(result.unnamed, [], "All controls must have accessible names");
  assert.ok(result.main > 0, "Main landmark must exist");
  assert.ok(result.nav > 0, "Navigation landmark must exist");
  for (const check of [
    "api", "root", "startupAdopted", "validation", "motorPreset", "eventMarkerAutosave", "multiRoutineUi", "routineExportApi", "routinePushUi", "robotPushUi",
    "robotDiscovery", "robotBuilt", "robotRecent", "missingTypeEvidenceRejected", "eventlessBdxExported",
    "restored", "roundTrip", "editorRestored", "nodeGlobalsBlocked", "popupBlocked", "inlineScriptBlocked",
    "filesWritten", "invalidDraftBlockedClose", "closedWithExactSourceReceipt", "updaterIntegration", "updaterPopoverVisible", "unsavedDraftRetained", "folderBdxSaved", "sourceSavedOnBdxFailure",
  ]) assert.equal(result[check], true, check);
  for (const check of [
    "markerInspector", "linkAction", "commandEnabled", "commandSearch", "recentHiddenForSingleProject",
    "cancelSwitch", "parameter", "jsonShapeRejected", "jsonShapeAccepted", "longRangeRejected", "exactInteger",
    "largeEnumPicker", "accessible",
  ]) assert.equal(result.robotUi[check], true, `robotUi.${check}`);
  assert.equal(result.robotUi.commandOptions, declaration.commands.length + 1, "Declared LabVIEW commands plus No command option");
  assert.deepEqual(result.keyRules, [{ key: "q", command: "tool.waypoint", when: "pathsPage" }, { key: "mod+shift+e", command: "export.bdx" }],
    "Main keeps only the valid key rules from keybindings.json");
  assert.deepEqual(result.keyRulesMenu, { save: "CmdOrCtrl+S", export: "CmdOrCtrl+Shift+E" }, "The File menu follows keybindings.json");
  assert.equal(result.keyRulesDialog, "Q", "The shortcuts dialog shows the user's key");
  assert.deepEqual(result.keyRecordingMenu, { save: null, export: null }, "Recording a key pauses the File menu's keys");
  assert.deepEqual(result.keyRecordedMenu, { save: "CmdOrCtrl+S", export: "CmdOrCtrl+Shift+E" }, "The File menu's keys return after recording");
  const savedRules = [{ key: "mod+shift+e", command: "export.bdx" }, { key: "mod+shift+l", command: "project.saveCopy" }];
  assert.deepEqual(result.keyRulesSaved, savedRules, "Saving drops a second File menu command on one key");
  assert.deepEqual(result.keyRulesFile, savedRules, "keybindings.json holds the saved rules");
  assert.deepEqual(result.keyRulesSavedMenu, { save: "CmdOrCtrl+S", export: "CmdOrCtrl+Shift+E" }, "The File menu follows saved rules");
  // Keep the deploy target reported for each robot tab and the final file as evidence.
  const localIni = await fs.readFile(path.join(smokeDirectory, "systemcore.local.ini"), "utf8");
  await fs.mkdir(".ui-artifacts", { recursive: true });
  await fs.writeFile(path.join(".ui-artifacts", "systemcore-deploy-target.json"), JSON.stringify({ steps: result.deployTargetSteps, localIni }, null, 2) + "\n");
  assert.deepEqual(result.deployTargetSteps.map(({ step, target }) => [step, target]), [
    ["Practice bot address saved", "10.24.68.2"], ["Comp bot address saved", "[fe80::2]"], ["switched to Practice bot", "10.24.68.2"],
    ["robot without an address selected", "10.24.68.2"], ["Old roboRIO address saved", "10.24.68.2"], ["switched to Comp bot", "[fe80::2]"],
  ], "Robot tabs move LabVIEW's Systemcore deploy target");
  assert.equal(localIni, "[auth]\r\nkey = C:\\Users\\me\\.ssh\\robot_key\r\n\r\n[robot]\r\ntarget = [fe80::2]\r\n",
    "systemcore.local.ini keeps its SSH key and line endings");
  assert.match(await fs.readFile(path.join(smokeDirectory, "systemcore.ini"), "utf8"), /^target = robot\.local$/m, "The team's systemcore.ini stays as committed");
  const generatedPaths = await fs.readdir(path.join(smokeDirectory, "Paths"));
  assert.ok(generatedPaths.some(name => name.endsWith(".bdx")), "Save writes BDX into Paths");
  // Keep payload/feature assertions distinguishable from a platform shutdown failure. Both remain required.
  console.log("BORDEAUX_SMOKE_ASSERTIONS_OK");
  assert.equal(timedOut, false, "Electron smoke exceeded its 30-second deadline");
  assert.equal(code, 0, `Electron smoke process exited with code ${code}`);
  console.log("BORDEAUX_SMOKE_OK");
} finally {
  try {
    if (smokeDirectory) await fs.rm(smokeDirectory, { recursive: true, force: true });
  } finally {
    await new Promise((resolve, reject) => smokeLock.close((error) => error ? reject(error) : resolve()));
  }
}
