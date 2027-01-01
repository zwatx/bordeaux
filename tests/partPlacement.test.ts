/**
 * A waypoint can put a part of the robot, rather than its center, on a field point. These cover what has to hold for
 * the user to trust it: the part is where they said in the plan and in the file the robot runs, it stays there when
 * anything it depends on changes, and nothing changes for a project that doesn't use it.
 */
import { describe, expect, it } from "vitest";
import { buildBdxExport } from "../src/core/export/bdx";
import { decodeBdx } from "../src/core/export/bdxReader";
import { buildPathExports, settlePathExports } from "../src/core/export/pathExports";
import { FIELD_X_MAX } from "../src/core/math/fieldBounds";
import { getPlanner } from "../src/core/planners";
import { PLACEMENT_TOLERANCE_M, placementErrors } from "../src/core/planners/placementIssues";
import { pathPlanningKey } from "../src/core/planners/planningKey";
import { planPath } from "../src/core/planners/planPath";
import { applyRoute, geometryFromPath, routeTask, routeUnsupportedReason } from "../src/core/planners/routeGeometry";
import { blankPath, buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import { decodeProjectValue, encodeProjectFile } from "../src/core/project/fileFormat";
import { flipPath, type FieldFlipDirection } from "../src/core/project/flipField";
import { projectDocuments } from "../src/core/project/folderLayout";
import { partOnField, placeWaypoints, setWaypointPart as choosePart, sharesPlacedPoint } from "../src/core/project/partPlacement";
import { addPart, removePart, robotParts, updatePart } from "../src/core/robotParts";
import type { BordeauxProject, ControlPoint, PathDoc, RobotConfig, Waypoint } from "../src/core/types";
import { validateProject } from "../src/core/validation";
import { bdxBindingsFromCatalog } from "../src/electron/bdxBindings";
import { forceExportRobot } from "./fixtures/forceExportRobot";

/** Chooses a part, then moves its point as dragging does. */
function setWaypointPart(path: PathDoc, index: number, part: string | null, on: RobotConfig, point?: ControlPoint): PathDoc {
  const chosen = choosePart(path, index, part, on);
  return point ? placeWaypoints({ ...chosen, waypoints: chosen.waypoints.map((waypoint, at) => at === index ? { ...waypoint, place: { ...waypoint.place!, point } } : waypoint) }, on) : chosen;
}
/** Off to one side, so a mirrored path can't be right by luck. */
const CLAW = { id: "part_claw", name: "Claw", centerM: { x: 0.45, y: 0.2 } };
const SPOT = { x: 0.1, y: 1.9 };
const robotWith = (...parts: NonNullable<RobotConfig["parts"]>): RobotConfig => ({ ...forceExportRobot(), heightM: 0.5, ...(parts.length ? { parts } : {}) });
const robot = robotWith(CLAW);

/** Open field on the blue side of center, clear of every element. */
function drive(change: (path: PathDoc) => void = () => {}): PathDoc {
  const path = { ...blankPath("Collect"), id: "collect", headingMode: "targets" as const };
  path.waypoints = buildWaypoints([{ x: -1.5, y: 1.3, theta: 0, stop: true }, { x: -0.1, y: 1.5, theta: 30 }, { x: 1.5, y: 1.3, theta: 0, stop: true }]);
  path.waypoints.forEach((waypoint) => { waypoint.thetaOn = true; });
  change(path);
  return path;
}
const placed = (change?: (path: PathDoc) => void, on = robot) => setWaypointPart(drive(change), 1, "part_claw", on, SPOT);
function project(path: PathDoc, on = robot): BordeauxProject {
  const value = createDemoProject();
  Object.assign(value, { robot: on, paths: [path], pathLinks: [], routines: [{ id: "auto", name: "Auto", nodes: [{ id: "step", type: "path", ref: path.id }] }], activeRoutineId: "auto" });
  value.editor = { ...value.editor!, activePathId: path.id };
  return value;
}
const plan = (path: PathDoc, on = robot) => getPlanner("profiledSpline").generate({ path, robot: on, field: createDemoProject().field! });
const distance = (a: ControlPoint, b: ControlPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const errorsOf = (path: PathDoc, on = robot) => { const result = plan(path, on); expect(result.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]); return placementErrors(path, on, result).map(({ missM }) => missM); };
/** How close the part comes to a point anywhere in a list of robot poses. */
const closest = (samples: ReadonlyArray<ControlPoint & { headingRad: number }>, point: ControlPoint, part = CLAW.centerM) =>
  Math.min(...samples.map((sample) => distance(partOnField(sample, sample.headingRad, part), point)));
const partAt = (waypoint: Waypoint, headingDeg = waypoint.theta, part = CLAW.centerM) => partOnField(waypoint, headingDeg * Math.PI / 180, part);

describe("where the robot goes", () => {
  it("puts the part on its point with the heading set there, and keeps it there when heading, point or part changes", () => {
    const path = placed();
    expect(distance(partAt(path.waypoints[1]), SPOT)).toBeLessThan(1e-6);

    const turned = placeWaypoints({ ...path, waypoints: path.waypoints.map((waypoint, index) => index === 1 ? { ...waypoint, theta: -75 } : waypoint) }, robot);
    expect(distance(partAt(turned.waypoints[1]), SPOT)).toBeLessThan(1e-6);
    expect(distance(turned.waypoints[1], path.waypoints[1])).toBeGreaterThan(0.3);

    const moved = { x: 0.3, y: 2.1 };
    const elsewhere = placeWaypoints({ ...path, waypoints: path.waypoints.map((waypoint) => waypoint.place ? { ...waypoint, place: { ...waypoint.place, point: moved } } : waypoint) }, robot);
    expect(distance(partAt(elsewhere.waypoints[1]), moved)).toBeLessThan(1e-6);

    const longer = updatePart(robot, CLAW.id, { centerM: { x: 0.6, y: -0.1 } });
    expect(distance(partAt(placeWaypoints(path, longer).waypoints[1], 30, { x: 0.6, y: -0.1 }), SPOT)).toBeLessThan(1e-6);
  });

  it("carries the handles along, so the curve keeps its shape there", () => {
    const before = drive().waypoints[1], after = placed().waypoints[1];
    for (const key of ["prevC", "nextC"] as const) {
      expect(after[key].x - after.x).toBeCloseTo(before[key].x - before.x, 9);
      expect(after[key].y - after.y).toBeCloseTo(before[key].y - before.y, 9);
    }
  });

  it("settles once: working it out again moves nothing, and a path without a part is returned untouched", () => {
    const path = placed(), plain = drive();
    expect(placeWaypoints(path, robot)).toBe(path);
    expect(placeWaypoints(plain, robot)).toBe(plain);
  });

  it("sets the heading the robot only passed through, and gives the point back to the center when the part is taken off", () => {
    const free = drive((path) => { path.waypoints[1].thetaOn = false; path.waypoints[2].theta = 90; });
    const on = setWaypointPart(free, 1, CLAW.id, robot);
    expect(on.waypoints[1].thetaOn).toBe(true);
    expect(on.waypoints[1].place!.point).toEqual({ x: free.waypoints[1].x, y: free.waypoints[1].y });
    const off = setWaypointPart(on, 1, null, robot);
    expect(off.waypoints[1]).not.toHaveProperty("place");
    expect(distance(off.waypoints[1], free.waypoints[1])).toBeLessThan(1e-9);
  });

  // Each of these gets its heading from somewhere other than an angle set at the waypoint.
  it.each<[string, (path: PathDoc) => void]>([
    ["looking at a point", (path) => path.waypoints.forEach((waypoint) => { waypoint.segmentHeadingMode = "lookAt"; waypoint.segmentLookAt = { x: 0.4, y: 3.4 }; })],
    ["following the path", (path) => { path.headingMode = "tangent"; }],
    ["a facing that changes at the waypoint", (path) => { path.waypoints[0].segmentHeadingMode = "tangent"; path.waypoints[1].segmentHeadingMode = "manual"; }],
    ["a stop", (path) => { path.waypoints[1].stop = true; path.waypoints[1].wait = 0.5; }],
    ["a turn in place", (path) => { path.waypoints[1].stop = true; path.waypoints[1].theta = 120; path.waypoints[1].turnInPlace = { headingDeg: 120 }; }],
    ["driving backward", (path) => { path.driveBackward = true; path.waypoints.forEach((waypoint) => { waypoint.theta = 180; }); }],
  ])("keeps the part on its point in the plan with %s", (_label, change) => {
    const [miss] = errorsOf(placed(change));
    expect(miss).toBeLessThan(0.005);
  });

  it.each([
    ["beside the target, as far out as the part", { x: 1.5, y: 1.5 }, false],
    ["close to the target", { x: 1.72, y: 1.42 }, false],
    ["close to the target, driving backward", { x: 2.3, y: 1.5 }, true],
  ])("settles at once when looking at a point from %s", (_label, target, backward) => {
    const path = setWaypointPart(drive((value) => { value.driveBackward = backward; value.waypoints.forEach((waypoint) => { waypoint.segmentHeadingMode = "lookAt"; waypoint.segmentLookAt = target; }); }), 2, CLAW.id, robot, { x: 1.5, y: 1.3 });
    expect(placeWaypoints(path, robot)).toBe(path);
    const stored = encodeProjectFile(project(path)).project;
    expect(encodeProjectFile(decodeProjectValue(JSON.parse(encodeProjectFile(stored).contents)).project).contents).toBe(encodeProjectFile(stored).contents);
    const end = path.waypoints[2], facing = Math.atan2(target.y - end.y, target.x - end.x) + (backward ? Math.PI : 0);
    expect(distance(partOnField(end, facing, CLAW.centerM), end.place!.point)).toBeLessThan(1e-6);
  });

  it("keeps a robot that already faces a target between its center and the part", () => {
    const claw = { ...CLAW, centerM: { x: 0.8, y: 0 } }, reaching = { ...robot, parts: [claw] };
    const path = drive((value) => value.waypoints.forEach((waypoint) => { waypoint.segmentHeadingMode = "lookAt"; waypoint.segmentLookAt = { x: 7.8, y: 1.3 }; }));
    Object.assign(path.waypoints[2], { x: 7.2, y: 1.3, place: { part: claw.id, point: { x: 8, y: 1.3 } } });
    expect(placeWaypoints(path, reaching)).toBe(path);
  });

  it("stays put over saves when looking at the part's own point beside the field's edge", () => {
    const length = (x: number) => ({ ...robot, parts: [{ ...CLAW, centerM: { x, y: 0 } }] }), point = { x: 8, y: 1.3 };
    const path = drive((value) => value.waypoints.forEach((waypoint) => { waypoint.segmentHeadingMode = "lookAt"; waypoint.segmentLookAt = point; }));
    Object.assign(path.waypoints[2], { x: 8.2, y: 1.45, place: { part: CLAW.id, point } });
    const longer = placeWaypoints(placeWaypoints(path, length(0.25)), length(0.5)), end = longer.waypoints[2];
    expect(distance(end, point)).toBeCloseTo(0.5, 9);
    expect(end.x).toBe(FIELD_X_MAX);
    const saved = encodeProjectFile({ ...project(longer), robot: length(0.5) }), reopened = decodeProjectValue(JSON.parse(saved.contents)).project;
    expect(reopened.paths[0].waypoints[2]).toMatchObject({ x: end.x, y: end.y });
    expect(encodeProjectFile(reopened).contents).toBe(saved.contents);
  });

  it("leaves the robot alone, and says so, when no heading both faces the target and reaches the point", () => {
    const look = drive((value) => value.waypoints.forEach((waypoint) => { waypoint.segmentHeadingMode = "lookAt"; waypoint.segmentLookAt = { x: 1.5, y: 1.4 }; }));
    const path = setWaypointPart(look, 2, CLAW.id, robot, { x: 1.5, y: 1.3 });
    expect([path.waypoints[2].x, path.waypoints[2].y]).toEqual([look.waypoints[2].x, look.waypoints[2].y]);
    expect(planPath({ path, robot, field: createDemoProject().field! }).issues).toContainEqual(expect.objectContaining({ code: "robot-part", waypoint: 2, part: "Claw" }));
  });

  it("works at the start and the end", () => {
    const start = { x: -1.3, y: 1.7 }, end = { x: 1.6, y: 1.8 };
    const path = setWaypointPart(setWaypointPart(drive(), 0, CLAW.id, robot, start), 2, CLAW.id, robot, end);
    expect(Math.max(...errorsOf(path))).toBeLessThan(1e-6);
  });
});

describe("the other side of the field", () => {
  it.each<FieldFlipDirection>(["horizontal", "vertical", "rotate"])("puts the part on the %s-flipped point, where flipping the robot alone would miss", (direction) => {
    const path = placed(), flipped = flipPath(path, direction, robot), point = flipped.waypoints[1].place!.point;
    expect(point).toEqual({ x: direction === "vertical" ? SPOT.x : -SPOT.x, y: direction === "horizontal" ? SPOT.y : -SPOT.y });
    expect(errorsOf(flipped)[0]).toBeLessThan(1e-6);
    const naive = { ...flipped.waypoints[1], x: direction === "vertical" ? path.waypoints[1].x : -path.waypoints[1].x, y: direction === "horizontal" ? path.waypoints[1].y : -path.waypoints[1].y };
    const miss = distance(partAt(naive), point);
    if (direction === "rotate") expect(miss).toBeLessThan(1e-6); else expect(miss).toBeGreaterThan(0.39);
    const back = flipPath(flipped, direction, robot);
    expect(distance(back.waypoints[1], path.waypoints[1])).toBeLessThan(1e-6);
  });
});

describe("what the robot is given", () => {
  const robotFile = (value: BordeauxProject) => settlePathExports(value, buildPathExports(value, [value.paths[0].id], bdxBindingsFromCatalog(null))).files[0].bytes;

  it.each([["as drawn", false], ["mirrored", true]])("reaches the point in the exported files, %s", (_label, mirrored) => {
    const path = mirrored ? flipPath(placed(), "horizontal", robot) : placed(), value = project(path), point = path.waypoints[1].place!.point;
    const document = buildBdxExport(value).paths[0];
    expect(closest(document.samples as never, point)).toBeLessThan(0.005);
    const binary = decodeBdx(robotFile(value));
    expect(binary.minor).toBeLessThan(2);
    expect(closest(binary.samples, point)).toBeLessThan(0.005);
  });

  it("exports exactly what the same path without the rule would", () => {
    const path = placed(), plain = { ...path, waypoints: path.waypoints.map(({ place: _place, ...waypoint }) => waypoint) };
    expect(Buffer.from(robotFile(project(path))).equals(Buffer.from(robotFile(project(plain))))).toBe(true);
  });

  it("refuses a part the robot doesn't have, naming the waypoint, and doesn't move anything", () => {
    const path = placed(), without = removePart(robot, CLAW.id);
    expect(without).not.toHaveProperty("parts");
    expect(placeWaypoints(path, without)).toBe(path);
    expect(plan(path, without).diagnostics).toContainEqual(expect.objectContaining({ severity: "error", message: "The robot has no part for waypoint 1 to put on its point" }));
    expect(planPath({ path, robot: without, field: createDemoProject().field! }).issues).toContainEqual(expect.objectContaining({ code: "robot-part", waypoint: 1 }));
    expect(() => buildBdxExport(project(path, without))).toThrow();
  });

  it("refuses a point the part can't reach because the robot would leave the field", () => {
    const path = setWaypointPart(drive((value) => { value.waypoints[2].theta = 180; }), 2, CLAW.id, robot, { x: 8.2, y: 1.3 });
    const result = plan(path), miss = placementErrors(path, robot, result).at(-1)!;
    expect(miss.missM).toBeGreaterThan(PLACEMENT_TOLERANCE_M);
    expect(result.diagnostics.some((issue) => issue.severity === "error")).toBe(true);
  });

  it("keeps the same plan when the part is renamed, and makes a new one when it moves", () => {
    const path = placed(), key = (on: RobotConfig) => pathPlanningKey(path, on);
    expect(key(updatePart(robot, CLAW.id, { centerM: { x: 0.5, y: 0.2 } }))).not.toBe(key(robot));
    expect(key(addPart(robot))).toBe(key(robot));
    expect(pathPlanningKey(drive(), robot)).toBe(pathPlanningKey(drive(), robotWith()));
  });
});

describe("Optimize and Find a way around", () => {
  const input = (path: PathDoc) => ({ path, robot, field: createDemoProject().field! });

  it("keeps the robot where the part needs it when a route is applied", () => {
    const path = placed(), geometry = geometryFromPath(path);
    expect(routeUnsupportedReason(input(path))).toBeUndefined();
    const reshaped = applyRoute(path, structuredClone(geometry));
    expect(reshaped.waypoints[1].place).toEqual(path.waypoints[1].place);
    expect(distance(partAt(reshaped.waypoints[1]), SPOT)).toBeLessThan(1e-6);
  });

  it("never drops a waypoint Optimize added once it has a part on its point", () => {
    const path = placed();
    path.waypoints[1].optimizerAdded = true;
    expect(routeTask(path).task.waypoints).toHaveLength(3);
    expect(decodeProjectValue(JSON.parse(encodeProjectFile(project(path)).contents)).project.paths[0].waypoints[1]).not.toHaveProperty("optimizerAdded");
  });

  it("holds a waypoint linked to a placed one, through other links too, when a repair would move it", () => {
    const link = (path: PathDoc, id: string, index: number, positionLink: string): PathDoc => ({ ...path, id, waypoints: path.waypoints.map((waypoint, at) => at === index ? { ...waypoint, positionLink } : waypoint) });
    const value = { paths: [link(drive(), "a", 1, "one"), link(drive(), "b", 2, "one"), link(setWaypointPart(drive(), 0, CLAW.id, robot), "c", 1, "two")], pathLinks: [{ id: "link", fromPathId: "b", toPathId: "c" }] } as unknown as BordeauxProject;
    expect(sharesPlacedPoint(value, "a", 1)).toBe(true);
    expect(sharesPlacedPoint(value, "a", 0)).toBe(false);
    expect(sharesPlacedPoint({ ...value, pathLinks: [] }, "a", 1)).toBe(false);
  });

  it.each<[string, (path: PathDoc) => void]>([
    ["follows the path", (path) => { path.headingMode = "tangent"; }],
    ["was freed", (path) => { path.waypoints[1].thetaOn = false; }],
  ])("says it can't when the heading there %s, because a new curve would swing the part away", (_label, change) => {
    const path = placed();
    change(path);
    expect(routeUnsupportedReason(input(path))).toMatch(/can't keep the robot part on its point at waypoint 1.*Set a heading there first/);
  });
});

describe("saved files", () => {
  const version = (value: BordeauxProject) => JSON.parse(encodeProjectFile(value).contents).schemaVersion;

  it("reopens on the same point, and works the robot's position out again rather than trusting the file", () => {
    const value = project(placed()), stored = JSON.parse(encodeProjectFile(value).contents);
    expect(decodeProjectValue(stored).project.paths[0].waypoints).toEqual(encodeProjectFile(value).project.paths[0].waypoints);
    stored.robot.parts[0].centerM = { x: 0.3, y: 0 };
    const [, waypoint] = decodeProjectValue(stored).project.paths[0].waypoints;
    expect(waypoint.place!.point).toEqual(SPOT);
    expect(distance(partAt(waypoint, 30, { x: 0.3, y: 0 }), SPOT)).toBeLessThan(1e-6);
  });

  it("needs a newer Bordeaux only while a waypoint uses a part", () => {
    const before = version(project(drive(), robotWith()));
    expect(before).not.toBe("1.5");
    expect(version(project(drive()))).toBe(before);
    expect(version(project(placed()))).toBe("1.5");
    expect(version({ ...project(drive()), schemaVersion: "1.5" })).toBe(before);
    const fileVersion = (value: BordeauxProject) => projectDocuments(value).flatMap(({ contents }) => { const file = JSON.parse(contents); return file.waypoints || file.path?.waypoints ? [file.version] : []; });
    expect(fileVersion(project(placed()))).toEqual(["2.2"]);
    expect(fileVersion(project(drive()))).toEqual(fileVersion(project(drive(), robotWith())));
    expect(fileVersion(project(drive()))).not.toEqual(["2.2"]);
  });

  it("accepts a missing part, so the project still opens, but not a malformed one", () => {
    const errors = (value: BordeauxProject) => validateProject(value).issues.filter((issue) => issue.severity === "error").map((issue) => issue.path);
    expect(errors({ ...project(placed(), robotWith()), schemaVersion: "1.5" })).toEqual([]);
    const broken = project(placed());
    broken.schemaVersion = "1.5";
    broken.paths[0].waypoints[1].place = { part: "", point: { x: NaN, y: 0 } };
    expect(errors(broken).every((at) => at.includes(".place"))).toBe(true);
    expect(errors(broken).length).toBeGreaterThan(0);
    for (const parts of [[CLAW, CLAW], [{ ...CLAW, id: "intake" }], [{ ...CLAW, name: "" }], [{ ...CLAW, centerM: { x: 9, y: 0 } }]]) {
      expect(errors(project(drive(), robotWith(...parts))).some((at) => at.includes("parts"))).toBe(true);
    }
  });
});

describe("the robot's parts", () => {
  it("lists the intake first and the robot's own parts after it", () => {
    const withIntake: RobotConfig = { ...robot, planning: { intake: { name: "Front intake", centerM: { x: 0.4, y: 0 }, directionDeg: 0, captureWidthM: 0.5, maxCollectSpeedMps: 2 } } as RobotConfig["planning"] };
    expect(robotParts(withIntake).map((part) => part.name)).toEqual(["Front intake", "Claw"]);
    expect(robotParts(robotWith())).toEqual([]);
  });

  it("names new parts apart and refuses a name another part has", () => {
    const two = addPart(addPart(robotWith()));
    expect(two.parts!.map((part) => part.name)).toEqual(["Part 1", "Part 2"]);
    expect(updatePart(two, two.parts![1].id, { name: " part 1 " })).toBe(two);
    expect(updatePart(two, two.parts![1].id, { name: " Hook " }).parts![1]).toEqual({ ...two.parts![1], name: "Hook" });
  });
});
