import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPathExports, noteReplacedFiles, settlePathExports } from "../src/core/export/pathExports";
import { buildRoutineRuntime } from "../src/core/export/routineRuntime";
import { blankPath, createDemoProject } from "../src/core/project/defaults";
import type { BordeauxProject, PathDoc } from "../src/core/types";
import { bdxBindingsFromCatalog } from "../src/electron/bdxBindings";
import { autosaveProjectFolder, openProjectFolder, writeProjectFolderBdx } from "../src/electron/projectFiles";
import { routineBindingsFromBinary } from "../src/electron/routineBindings";
import { forceExportRobot } from "./fixtures/forceExportRobot";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });
const bindings = bdxBindingsFromCatalog(null);

/** A straight drive at one height on the field, clear of everything unless told otherwise. */
function drive(name: string, y = 1.5, from = 1.2, to = -1.2): PathDoc {
  const path = { ...blankPath(name), id: name };
  const third = (to - from) / 3;
  path.waypoints = [
    { linked: true, thetaOn: true, theta: 0, stop: false, x: from, y, segType: "bezier", prevC: { x: from - third, y }, nextC: { x: from + third, y } },
    { linked: true, thetaOn: true, theta: 0, stop: false, x: to, y, prevC: { x: to - third, y }, nextC: { x: to + third, y } },
  ] as PathDoc["waypoints"];
  return path;
}
/** Must be at full speed 10 cm after starting still, so it can't be timed. */
const broken = (name: string): PathDoc => ({ ...drive(name, 1.5, 1.2, 1.1), goalVel: 3 });
function project(...paths: PathDoc[]): BordeauxProject {
  const value = createDemoProject();
  value.robot = { ...forceExportRobot(), heightM: 0.5 };
  value.paths = paths; value.pathLinks = []; value.routines = [];
  value.editor = { ...value.editor!, activePathId: paths[0].id };
  return value;
}
const routine = (name: string, ...refs: string[]) => ({ id: name, name, nodes: refs.map((ref, index) => ({ id: `${name}-${index}`, type: "path" as const, ref })) });
const settle = (value: BordeauxProject) => settlePathExports(value, buildPathExports(value, value.paths.map((item) => item.id), bindings));

describe("saving path files", () => {
  it("exports the good paths, and names the broken one, why, and the routines that use it", () => {
    const value = project(drive("Left"), broken("Broken"), drive("Right", -1.5));
    value.routines = [routine("Auto 1", "Left", "Broken"), routine("Auto 2", "Right")];
    const { files, report } = settle(value);
    expect(files.map((file) => file.fileName)).toEqual(["Left.bdx", "Right.bdx"]);
    expect(report).toMatchObject({ total: 3, exported: 2, collisions: [], leftOut: [{ id: "Broken", name: "Broken", routines: ["Auto 1"] }] });
    expect(report.leftOut[0].issue?.severity).toBe("error");
    expect(report.leftOut[0].reason).not.toMatch(/^Broken:/);
  });

  it("exports a path that hits the field, and says what it hits", () => {
    const { files, report } = settle(project(drive("Clear"), drive("Through", 0, 1.5, 5.5)));
    expect(files).toHaveLength(2);
    expect(report.leftOut).toEqual([]);
    expect(report.collisions).toMatchObject([{ id: "Through", issues: [{ code: "field-collision", obstacle: "blue HUB" }] }]);
  });

  it("leaves out paths that would overwrite each other, even when one of them is broken", () => {
    const { files, report } = settle(project(drive("Left side"), broken("Left-side"), drive("Right")));
    expect(files.map((file) => file.fileName)).toEqual(["Right.bdx"]);
    expect(report.leftOut.map((item) => item.name)).toEqual(["Left side", "Left-side"]);
    expect(report.leftOut[0].reason).toBe("Another path also saves as Left-side.bdx. Rename one of them.");
  });

  it("doesn't blame a routine for two paths sharing a file name, because it holds its own copy", () => {
    const value = project(drive("Left side"), broken("Left-side"));
    value.routines = [routine("Auto 1", "Left side"), routine("Auto 2", "Left-side")];
    expect(settle(value).report.leftOut.map((item) => item.routines)).toEqual([[], ["Auto 2"]]);
  });

  it("names a left-out path whose last good file another path now takes", () => {
    // "Left" exported, then broke and was renamed, and "Right" took its name.
    const value = project({ ...broken("left"), name: "Broken" }, { ...drive("right", -1.5), name: "Left" });
    const { files, report } = settle(value);
    noteReplacedFiles(report, files, (file) => ({ "Left.bdx": "left" })[file]);
    expect(report.replaced).toEqual([{ file: "Paths/Left.bdx", name: "Broken" }]);
    const ordinary = settle(value);
    noteReplacedFiles(ordinary.report, ordinary.files, () => "right");
    expect(ordinary.report.replaced).toBeUndefined();
  });

  it("leaves out only the paths that use a command that can't be read", () => {
    const value = project(drive("Plain"), drive("Shoots", -1.5));
    value.paths[1].markers = [{ id: "m", name: "Shoot", f: 0.5, invocation: { commandId: "shoot", arguments: {}, cancelOnPathEnd: false } }] as PathDoc["markers"];
    const outcomes = buildPathExports(value, ["Plain", "Shoots"], { ...bindings, unusable: { shoot: "Shoot (Shoot.vi) is no longer in the LabVIEW project." } });
    expect(settlePathExports(value, outcomes)).toMatchObject({ files: [{ fileName: "Plain.bdx" }],
      report: { leftOut: [{ name: "Shoots", reason: "Event Shoot: Shoot (Shoot.vi) is no longer in the LabVIEW project." }] } });
  });

  it("fails as one project problem when the robot isn't set up or isn't swerve", () => {
    const value = project(drive("Left"), drive("Right"));
    const { driveModel: _driveModel, ...unfinished } = value.robot;
    for (const robot of [{ ...value.robot, drive: "tank" as const }, unfinished]) {
      expect(() => settle({ ...value, robot })).toThrow("requires a complete, valid swerve drivetrain model");
    }
  });

  it("keeps a broken path's last good file, reports it, and cleans up after the next complete save", async () => {
    const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-partial-"))); roots.push(folder);
    const listed = async () => (await fs.readdir(path.join(folder, "Paths"))).filter((file) => file.endsWith(".bdx")).sort();
    const save = async (value: BordeauxProject) => {
      await autosaveProjectFolder(folder, value, null);
      const { files, report } = settle(value);
      return { report, kept: await writeProjectFolderBdx(folder, files, report.leftOut.length ? { mode: "selected" } : {}) };
    };
    expect((await save(project(drive("Left"), drive("Right", -1.5)))).kept).toEqual([]);
    const good = await fs.readFile(path.join(folder, "Paths", "Right.bdx"));
    const partial = await save(project(drive("Left", 1.8), broken("Right")));
    expect(partial.kept).toEqual(["Paths/Right.bdx"]);
    expect(await fs.readFile(path.join(folder, "Paths", "Right.bdx"))).toEqual(good);
    expect(await listed()).toEqual(["Left.bdx", "Right.bdx"]);
    // Still owned, so a later save may replace it, or remove it once the path is gone.
    await save(project(drive("Left"), drive("Right", -1.8)));
    expect(await fs.readFile(path.join(folder, "Paths", "Right.bdx"))).not.toEqual(good);
    await save(project(drive("Left")));
    expect(await listed()).toEqual(["Left.bdx"]);
    expect((await openProjectFolder(folder)).project?.paths).toHaveLength(1);
  });
});

describe("exporting a routine", () => {
  const build = (value: BordeauxProject) => buildRoutineRuntime(value, "Auto", routineBindingsFromBinary(bindings, new Set()));
  it("refuses one that uses a path that can't be exported, and names the path", () => {
    const value = project(drive("Left"), broken("Broken"));
    value.routines = [routine("Auto", "Left", "Broken")];
    expect(() => build(value)).toThrow(/^It uses Broken, which can't be exported yet: /);
  });
  it("reports what its paths hit", () => {
    const value = project(drive("Left"), drive("Through", 0, 1.5, 5.5));
    value.routines = [routine("Auto", "Left", "Through")];
    const built = build(value);
    expect(built.pathCount).toBe(2);
    expect(built.collisions).toMatchObject([{ id: "Through", issues: [{ obstacle: "blue HUB" }] }]);
  });
});
