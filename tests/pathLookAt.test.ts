import { describe, expect, it } from "vitest";
import { buildRobotTrajectory } from "../src/core/export/robotTrajectory";
import { REBUILT_2026_FIELD } from "../src/core/field/rebuilt2026";
import { planPath } from "../src/core/planners/planPath";
import { settleOptimizerWaypoints } from "../src/core/planners/routeGeometry";
import { blankPath, buildWaypoints, clone, createDemoProject, newRobot } from "../src/core/project/defaults";
import { decodeProjectFile, encodeProjectFile } from "../src/core/project/fileFormat";
import { flipPath } from "../src/core/project/flipField";
import type { ControlPoint, PathDoc } from "../src/core/types";
import { duplicateWaypoint, removeWaypoint, reorderWaypoint, reversePath } from "../src/renderer/lib/pathEditing";
import { draggedLookAt, endFacingDeg, lookAtName, lookAtPath, moveLookAt, nearestHub, pathLookAt, pickedLookAt, setPathFacing } from "../src/renderer/lib/pathLookAt";
// @ts-expect-error The editor is a JavaScript component.
import { duplicatePathForLibrary } from "../src/renderer/app/App.jsx";
// @ts-expect-error Problem wording is a JavaScript module.
import { plainProblem } from "../src/renderer/components/planProblems";

const hubCenter = (id: string) => {
  const { xMin, xMax, yMin, yMax } = REBUILT_2026_FIELD.landmarks.find((item) => item.id === id)!.bounds!;
  const middle = (low: number, high: number) => Math.round((low + high) * 5000) / 10000 + 0;
  return { x: middle(xMin, xMax), y: middle(yMin, yMax) };
};
const BLUE = hubCenter("blue-hub"), RED = hubCenter("red-hub");
const robot = newRobot();

/** A curve around the blue HUB with one rotation target. */
function curve(): PathDoc {
  const path = blankPath("Around the hub", robot);
  path.waypoints = buildWaypoints([
    { x: BLUE.x + 2.4, y: BLUE.y + 2.6, theta: 180, stop: true },
    { x: BLUE.x, y: BLUE.y + 2.9, theta: 200 },
    { x: BLUE.x - 2.2, y: BLUE.y + 1.6, theta: 220 },
    { x: BLUE.x - 2.4, y: BLUE.y - 1.2, theta: 300, stop: true },
  ]);
  path.targets = [{ f: 0.4, deg: 33 }];
  return path;
}
const straight = (point: ControlPoint) => {
  const path = blankPath("Straight", robot);
  path.waypoints = buildWaypoints([{ x: 5, y: 2, theta: 180, segType: "line", stop: true }, { x: 1, y: 2, theta: 180, stop: true }]);
  lookAtPath(path, point);
  return path;
};

const wrapped = (radians: number) => Math.atan2(Math.sin(radians), Math.cos(radians));
type Pose = { x: number; y: number; headingRad: number };
/** Degrees between where the robot faces and the point, at every exported sample and halfway between each pair. */
function aimErrors(samples: readonly Pose[], point: ControlPoint, offset = 0) {
  const poses = samples.flatMap((pose, index) => {
    const next = samples[index + 1];
    return next ? [pose, { x: (pose.x + next.x) / 2, y: (pose.y + next.y) / 2, headingRad: pose.headingRad + wrapped(next.headingRad - pose.headingRad) / 2 }] : [pose];
  });
  return poses.map((pose) => ({ distance: Math.hypot(point.x - pose.x, point.y - pose.y),
    error: Math.abs(wrapped(Math.atan2(point.y - pose.y, point.x - pose.x) + offset - pose.headingRad)) * 180 / Math.PI }));
}
const worst = (errors: { error: number }[]) => Math.max(...errors.map(({ error }) => error));
function planned(path: PathDoc, on = robot) {
  const result = planPath({ path, robot: on });
  expect(result.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  expect(result.status).toBe("ok");
  return { ...result, samples: result.trajectory!.samples };
}
/** The demo project with this path in place of its first. */
function projectWith(path: PathDoc) {
  const project = createDemoProject();
  project.robot = robot;
  project.paths[0] = { ...path, id: project.paths[0].id };
  return project;
}
function exported(path: PathDoc) {
  const project = projectWith(path);
  return buildRobotTrajectory(project, null).document.paths[0].samples as Pose[];
}

describe("looking at a point for a whole path", () => {
  it("faces the point all along the path in the exported trajectory", () => {
    const path = curve();
    lookAtPath(path, BLUE);
    const errors = aimErrors(exported(path), BLUE);
    expect(errors.length).toBeGreaterThan(200);
    expect(worst(errors)).toBeLessThan(0.1);
  });

  it("keeps the back of the robot on the point when driving backward", () => {
    const path = curve();
    path.driveBackward = true;
    lookAtPath(path, BLUE);
    expect(worst(aimErrors(exported(path), BLUE, Math.PI))).toBeLessThan(0.1);
  });

  it("keeps waypoint headings and rotation targets, and restores them exactly when turned off", () => {
    for (const mode of ["targets", "manual", "tangent"] as const) {
      const path = curve(), before = clone(Object.assign(path, { headingMode: mode }));
      expect(lookAtPath(path, BLUE)).toEqual({ segments: 0, turns: 0 });
      expect(path.targets).toEqual(before.targets);
      expect(path.waypoints.map(({ theta }) => theta)).toEqual(before.waypoints.map(({ theta }) => theta));
      expect(setPathFacing(path, mode)).toEqual(before);
    }
  });

  it("reports the facings and turns in place it replaces", () => {
    const path = curve();
    path.waypoints[0].segmentHeadingMode = "tangent";
    Object.assign(path.waypoints[1], { stop: true, turnInPlace: { headingDeg: -90, direction: "shortest" }, segmentHeadingMode: "manual" });
    expect(lookAtPath(path, BLUE)).toEqual({ segments: 2, turns: 1 });
    expect(path.waypoints[1]).toMatchObject({ stop: true, theta: 200 });
    expect(path.waypoints[1].turnInPlace).toBeUndefined();
    planned(path);
    expect(lookAtPath(path, RED)).toEqual({ segments: 0, turns: 0 });
  });

  it("reports a facing set on a segment even when it matches the path's", () => {
    const path = curve();
    lookAtPath(path, BLUE);
    path.waypoints[1].segmentHeadingMode = "targets";
    expect(path.headingMode).toBe("targets");
    expect(lookAtPath(path, BLUE).segments).toBe(1);
  });

  it("keeps a turn in place at the end, which happens after the path has arrived", () => {
    const path = curve(), turn = { headingDeg: 90, direction: "shortest" as const };
    path.waypoints[3].turnInPlace = { ...turn };
    expect(lookAtPath(path, BLUE).turns).toBe(0);
    expect(path.waypoints[3].turnInPlace).toEqual(turn);
    planned(path);
  });

  it("reads a path as aimed only when no segment follows another path-wide facing", () => {
    const path = curve();
    Object.assign(path.waypoints[1], { segmentHeadingMode: "lookAt", segmentLookAt: { ...BLUE } });
    expect(pathLookAt(path)).toBeNull();
    lookAtPath(path, BLUE);
    path.waypoints[2].segmentHeadingMode = "manual";
    expect(pathLookAt(path)).toEqual({ point: BLUE, segments: [0, 1], others: [2] });
    path.waypoints[1].segmentHeadingMode = "manual";
    expect(pathLookAt(path)).toBeNull();
  });

  it("leaves segments with their own facing alone when the point moves or the aim is turned off", () => {
    const path = curve(), own = { x: 1, y: 1 };
    lookAtPath(path, BLUE);
    path.waypoints[1].segmentLookAt = { ...own };
    const aim = pathLookAt(path)!;
    // The drag passes exactly over the other segment's point on its way.
    moveLookAt(path, aim.segments, own);
    moveLookAt(path, aim.segments, { x: 2, y: 3 });
    expect(path.waypoints.slice(0, 3).map(({ segmentLookAt }) => segmentLookAt)).toEqual([{ x: 2, y: 3 }, own, { x: 2, y: 3 }]);
    setPathFacing(path, "targets");
    expect(path.waypoints.map(({ segmentHeadingMode }) => segmentHeadingMode)).toEqual([undefined, "lookAt", undefined, undefined]);
  });

  it("keeps the whole path aimed through duplicate, reorder, reverse and delete", () => {
    const edits: Record<string, (path: PathDoc) => PathDoc> = {
      "duplicate the first": (path) => duplicateWaypoint(path, 0),
      "duplicate one partway": (path) => duplicateWaypoint(path, 1),
      "duplicate the end": (path) => duplicateWaypoint(path, 3),
      "move the end earlier": (path) => reorderWaypoint(path, 3, 1),
      "move the start later": (path) => reorderWaypoint(path, 0, 2),
      "move one to the end": (path) => reorderWaypoint(path, 1, 3),
      reverse: reversePath,
      "delete the start": (path) => removeWaypoint(path, 0),
      "delete one partway": (path) => removeWaypoint(path, 2),
      "delete the end": (path) => removeWaypoint(path, 3),
    };
    for (const [name, edit] of Object.entries(edits)) {
      const path = curve();
      lookAtPath(path, BLUE);
      const after = edit(path), count = after.waypoints.length - 1;
      expect(pathLookAt(after), name).toEqual({ point: BLUE, segments: Array.from({ length: count }, (_, index) => index), others: [] });
    }
  });

  it("keeps a turn that ends the path at its end when waypoints are added or moved there", () => {
    const turn = { headingDeg: -90, direction: "shortest" as const };
    const edits: Record<string, (path: PathDoc) => PathDoc> = {
      "duplicate the end": (path) => duplicateWaypoint(path, 3),
      "move the end earlier": (path) => reorderWaypoint(path, 3, 1),
      "move one to the end": (path) => reorderWaypoint(path, 1, 3),
    };
    for (const [name, edit] of Object.entries(edits)) {
      const path = curve();
      path.waypoints[3].turnInPlace = { ...turn };
      lookAtPath(path, BLUE);
      const after = edit(path);
      expect(after.waypoints.map((waypoint) => waypoint.turnInPlace), name).toEqual([...after.waypoints.slice(1).map(() => undefined), turn]);
      expect(planned(after).samples.at(-1)!.headingRad, name).toBeCloseTo(-Math.PI / 2, 3);
    }
  });

  it("keeps both turns when a waypoint with its own turn is moved to the end", () => {
    for (const backward of [false, true]) {
      const path = curve(), middle = { headingDeg: 90, direction: "shortest" as const }, last = { headingDeg: -90, direction: "shortest" as const };
      path.driveBackward = backward;
      lookAtPath(path, BLUE);
      Object.assign(path.waypoints[2], { stop: true, linked: false, turnInPlace: middle, theta: 90, thetaOn: true, segmentHeadingMode: "manual" });
      path.waypoints[3].turnInPlace = last;
      const after = reorderWaypoint(path, 2, 3);
      expect(after.waypoints.map((waypoint) => waypoint.turnInPlace)).toEqual([undefined, undefined, last, middle]);
      expect(pathLookAt(after)).toEqual({ point: BLUE, segments: [0, 1], others: [2] });
      planned(after);
    }
  });

  it("leaves a turn at the end where it was on a path that is not aimed", () => {
    const path = curve();
    path.waypoints[3].turnInPlace = { headingDeg: -90 };
    expect(reorderWaypoint(path, 3, 1).waypoints[1].turnInPlace).toEqual({ headingDeg: -90 });
  });

  it("keeps waypoints added by Optimize as its own", () => {
    const before = curve();
    before.waypoints[1].optimizerAdded = true;
    const after = clone(before);
    lookAtPath(after, BLUE);
    expect(settleOptimizerWaypoints(before, after).waypoints[1]).toMatchObject({ optimizerAdded: true, segmentHeadingMode: "lookAt", segmentLookAt: BLUE });
  });

  it("aims a flipped or mirrored path at the matching point on the other side", () => {
    for (const direction of ["horizontal", "vertical", "rotate"] as const) {
      const path = curve();
      lookAtPath(path, BLUE);
      const flipped = flipPath(path, direction, robot), aim = pathLookAt(flipped)!;
      expect(aim.others).toEqual([]);
      // Flipping top to bottom stays on the blue side; the others cross to red.
      expect(lookAtName(aim.point)).toBe(lookAtName(direction === "vertical" ? BLUE : RED));
      expect(worst(aimErrors(planned(flipped).samples, aim.point))).toBeLessThan(0.1);
    }
  });

  it("survives saving, reopening and copying the path, using only fields older versions read", () => {
    const fields = (value: PathDoc) => new Set(value.waypoints.flatMap((waypoint) => Object.keys(waypoint)));
    const reopen = (value: PathDoc) => decodeProjectFile(encodeProjectFile(projectWith(value)).contents).project.paths[0];
    const path = curve(), known = fields(reopen(path)).add("segmentHeadingMode").add("segmentLookAt");
    lookAtPath(path, BLUE);
    const reopened = reopen(path);
    expect(encodeProjectFile(projectWith(path)).project.schemaVersion).toBe(encodeProjectFile(projectWith(curve())).project.schemaVersion);
    expect(fields(reopened)).toEqual(known);
    expect(reopened.headingMode).toBe("targets");
    expect(reopened.targets).toEqual(path.targets);
    expect(pathLookAt(reopened)).toEqual({ point: BLUE, segments: [0, 1, 2], others: [] });
    expect(planned(reopened).samples).toEqual(planned(path).samples);
    expect(pathLookAt(duplicatePathForLibrary(path, "Copy"))).toEqual(pathLookAt(path));
  });

  it("starts a path added at the end facing the way the robot arrived", () => {
    const path = curve();
    expect(endFacingDeg(path, robot)).toBe(300);
    const turned = curve();
    turned.waypoints[3].turnInPlace = { headingDeg: -90, direction: "shortest" };
    lookAtPath(path, BLUE); lookAtPath(turned, BLUE);
    // The last one ends on the point, where the robot holds the facing it arrived with.
    for (const source of [path, turned, straight({ x: 1, y: 2 })]) for (const backward of [false, true]) {
      source.driveBackward = backward;
      const last = planned(source).samples.at(-1)!;
      expect(Math.abs(wrapped(last.headingRad - endFacingDeg(source, robot) * Math.PI / 180))).toBeLessThan(0.001);
    }
    expect(endFacingDeg(path, { ...robot, drive: "tank" })).toBe(300);
  });
});

describe("a point the robot can't keep facing", () => {
  it.each([0, 0.01, 0.03, 0.045])("still plans and says so when the path passes %s m from it", (offset) => {
    const point = { x: 3, y: 2 + offset }, result = planned(straight(point));
    expect(result.issues.map((issue) => issue.code)).toContain("look-at");
    const problem = plainProblem(result.issues.find((issue) => issue.code === "look-at"), 2);
    expect(problem.text).toBe("Drives over the point it looks at");
    expect(problem.advice).toContain("turns smoothly past");
    // Only the stretch over the point is off it.
    expect(worst(aimErrors(result.samples, point).filter(({ distance }) => distance > 0.3))).toBeLessThan(0.5);
  });

  // Older builds export these paths facing the point all along, so the same file has to mean the same headings here.
  it.each([0.055, 0.1, 0.19])("faces it all along, as older versions do, when the path passes %s m from it", (offset) => {
    const point = { x: 3, y: 2 + offset }, result = planned(straight(point));
    expect(worst(aimErrors(result.samples, point).filter((_, index) => index % 2 === 0))).toBeLessThan(0.01);
    expect(result.issues.map((issue) => issue.code)).toContain("look-at-speed");
    expect(result.issues.map((issue) => issue.code)).not.toContain("look-at");
  });

  it("faces it to the end, as older versions do, when the path ends near it", () => {
    const path = straight({ x: -1.92, y: 2.06 });
    Object.assign(path.waypoints[0], { x: 2 }); Object.assign(path.waypoints[1], { x: -2 });
    expect(planned(path).samples.at(-1)!.headingRad * 180 / Math.PI).toBeCloseTo(36.87, 1);
  });

  it("still plans when the path starts or ends on it", () => {
    for (const x of [5, 1]) expect(planned(straight({ x, y: 2 })).issues.map((issue) => issue.code)).toContain("look-at");
  });

  it("slows down instead of losing the point, and says so", () => {
    const path = curve();
    lookAtPath(path, BLUE);
    path.constraints.maxAngVel = 30;
    delete path.constraints.followRobotMax;
    delete path.constraints.followRobotDefault;
    const result = planned(path), issue = result.issues.find((item) => item.code === "look-at-speed");
    expect(issue).toMatchObject({ severity: "warning" });
    expect(plainProblem(issue, 4)).toMatchObject({ text: "Slows down to keep looking at the point" });
    expect(worst(aimErrors(result.samples, BLUE))).toBeLessThan(0.1);
  });

  it("does not blame the point for a speed zone, so Slow here stays available on an aimed path", () => {
    const codes = (maxVel?: number) => {
      const path = straight({ x: 3, y: 2.8 });
      path.constraints.maxAngVel = 200;
      delete path.constraints.followRobotMax;
      delete path.constraints.followRobotDefault;
      if (maxVel) path.ranges = [{ f0: 0.35, f1: 0.65, anchor: "param", maxVel, name: "Slow" }];
      return planned(path).issues.map((issue) => issue.code);
    };
    expect(codes()).toContain("look-at-speed");
    for (const maxVel of [2, 1, 0.5]) expect(codes(maxVel)).not.toContain("look-at-speed");
  });

  it("says nothing on an ordinary path around the HUB", () => {
    const path = curve();
    lookAtPath(path, BLUE);
    expect(planned(path).issues.filter((issue) => issue.code.startsWith("look-at"))).toEqual([]);
  });

  it("ignores a point on a tank drive, which faces where it drives", () => {
    const tank = { ...newRobot(), drive: "tank" as const }, path = curve(), plain = curve();
    lookAtPath(path, BLUE);
    plain.headingMode = "tangent";
    const result = planned(path, tank);
    expect(result.issues.filter((issue) => issue.code.startsWith("look-at"))).toEqual([]);
    expect(result.samples.map((sample) => sample.headingRad)).toEqual(planned(plain, tank).samples.map((sample) => sample.headingRad));
  });
});

describe("picking the point", () => {
  it("takes the middle of a HUB for a click anywhere on it, and snaps a drag near the middle", () => {
    expect(pickedLookAt({ x: BLUE.x + 0.4, y: BLUE.y - 0.4 })).toEqual(BLUE);
    expect(pickedLookAt({ x: BLUE.x + 2, y: 0 })).toEqual({ x: BLUE.x + 2, y: 0 });
    expect(draggedLookAt({ x: RED.x + 0.1, y: RED.y })).toEqual(RED);
    expect(draggedLookAt({ x: RED.x + 0.3, y: RED.y })).toEqual({ x: RED.x + 0.3, y: RED.y });
    expect(lookAtName(BLUE)).toMatch(/blue/i);
    expect(lookAtName({ x: 1, y: 1 })).toBeNull();
  });

  it("offers the HUB on the side the path starts from", () => {
    expect(nearestHub(curve()).center).toEqual(BLUE);
    expect(nearestHub({ waypoints: [{ ...curve().waypoints[0], x: RED.x + 2 }] }).center).toEqual(RED);
  });
});
