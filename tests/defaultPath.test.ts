import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planPath } from "../src/core/planners/planPath";
import { DEFAULT_CONSTRAINTS, blankPath, createDemoProject, createStarterProject, defaultPathConstraints, newRobot } from "../src/core/project/defaults";
import { limitsAboveRobot } from "../src/core/project/pathLimits";
import { effectivePathConstraints, FOLLOWABLE_LIMITS, robotLimitCeilings } from "../src/core/robotLimits";
import { DRIVE_MOTOR_PRESETS, driveMotorPreset } from "../src/core/motorPresets";
import { createNamedProjectSelection } from "../src/electron/projectCreation";
import type { BordeauxProject, RobotConfig } from "../src/core/types";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const plan = (project: BordeauxProject) => planPath({ path: project.paths[0], robot: project.robot, field: project.field, samplesPerSegment: 56 });
/** What the Robot page's motor picker writes: the preset's motor on the same drivetrain. */
function withMotor(robot: RobotConfig, motorId: string): RobotConfig {
  const motor = driveMotorPreset(motorId)!;
  return { ...robot, driveModel: { ...robot.driveModel!, motorId, motorFreeRpm: motor.freeRpm, motorMaxTorqueNm: motor.stallTorqueNm,
    motorStallCurrentA: motor.stallCurrentA, motorFreeCurrentA: motor.freeCurrentA } };
}

describe("the path a new project starts with", () => {
  it("plans with no problems in a project made by New project", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bordeaux-default-path-")); roots.push(root);
    const { project } = await createNamedProjectSelection({ name: "First", parentDirectory: root });
    expect(plan(project)).toMatchObject({ status: "ok", issues: [] });
  });

  it("stays clear of the field for a larger robot, at any heading", () => {
    const robot = { ...newRobot(), w: 1, l: 1 };
    for (const theta of [0, 45, 90, 180]) {
      const doc = blankPath("New path", robot);
      doc.waypoints.forEach((waypoint) => { waypoint.theta = theta; });
      expect(planPath({ path: doc, robot, samplesPerSegment: 56 }).issues, `heading ${theta}`).toEqual([]);
    }
  });

  it("drives forward from the blue side", () => {
    const [start, end] = blankPath().waypoints;
    expect(start.x).toBeGreaterThan(0); // +X is the blue side.
    expect(end.x).toBeLessThan(start.x);
    expect(end.y).toBe(start.y);
  });
});

const MOTORS = DRIVE_MOTOR_PRESETS.map((preset) => preset.id);
/** A robot too weak for any of the app's default limits, so these checks don't depend on what the defaults are. */
function weakRobot(): RobotConfig {
  const robot = newRobot();
  return { ...robot, driveModel: { ...robot.driveModel!, gearRatio: 30, wheelFrictionCoefficient: 0.2, motorMaxTorqueNm: 0.3 } };
}

describe("limits nobody has typed", () => {
  it("start at the robot's safer defaults in both the first path and later ones", () => {
    const { robot, paths } = createStarterProject();
    const expected = defaultPathConstraints(robot);
    expect(paths[0].constraints).toEqual(expected);
    expect(paths[0].constraints.followRobotDefault).toEqual([...FOLLOWABLE_LIMITS]);
    expect(paths[0].constraints.followRobotMax).toBeUndefined();
    const later = blankPath("New path 2", robot).constraints;
    expect(later).toEqual(expected);
    expect(effectivePathConstraints(later, robot)).toMatchObject({
      maxVel: expected.maxVel,
      maxAccel: expected.maxAccel,
      maxDecel: expected.maxDecel,
      maxCentripetalAccel: expected.maxCentripetalAccel,
      maxAngVel: expected.maxAngVel,
      maxAngAccel: expected.maxAngAccel,
    });
  });

  it.each([...MOTORS.map((id) => [id, withMotor(newRobot(), id)] as const), ["a weak drivetrain", weakRobot()] as const])("are never marked after choosing %s, adapt to its safer defaults, and mutate nothing stored", (_name, robot) => {
    const project = createStarterProject();
    project.paths.push(blankPath("New path 2", project.robot));
    const stored = structuredClone(project.paths);
    expect(limitsAboveRobot({ ...project, robot })).toEqual([]);
    expect(project.paths).toEqual(stored);
    const expected = defaultPathConstraints(robot);
    for (const doc of project.paths) {
      expect(effectivePathConstraints(doc.constraints, robot)).toMatchObject({
        maxVel: expected.maxVel,
        maxAccel: expected.maxAccel,
        maxDecel: expected.maxDecel,
        maxCentripetalAccel: expected.maxCentripetalAccel,
        maxAngVel: expected.maxAngVel,
        maxAngAccel: expected.maxAngAccel,
      });
    }
  });

  it("never mark older projects still holding the legacy DEFAULT_CONSTRAINTS on a weaker robot", () => {
    const olderProject = { ...createDemoProject(), robot: weakRobot() };
    expect(olderProject.paths[0].constraints).toEqual(DEFAULT_CONSTRAINTS);
    const stored = structuredClone(olderProject.paths);
    expect(limitsAboveRobot(olderProject)).toEqual([]);
    expect(olderProject.paths).toEqual(stored);
  });

  it("do lie above a weak drivetrain, so the check above means something", () => {
    const ceilings = robotLimitCeilings(weakRobot());
    const starter = defaultPathConstraints(newRobot());
    for (const key of ["maxVel", "maxAccel", "maxAngVel", "maxAngAccel"] as const) {
      expect(ceilings[key], key).toBeLessThan(DEFAULT_CONSTRAINTS[key]);
      expect(ceilings[key], `starter ${key}`).toBeLessThan(starter[key]);
    }
  });

  it("leave a typed limit alone when the robot changes, and still mark it", () => {
    const project = createStarterProject(), robot = weakRobot(), maxVel = DEFAULT_CONSTRAINTS.maxVel + 0.3;
    project.paths[0].constraints = {
      ...project.paths[0].constraints,
      maxVel,
      followRobotDefault: (project.paths[0].constraints.followRobotDefault ?? []).filter((key) => key !== "maxVel"),
    };
    expect(limitsAboveRobot({ ...project, robot })).toEqual([{ pathId: project.paths[0].id, key: "maxVel", value: maxVel, ceiling: robotLimitCeilings(robot).maxVel }]);
    expect(project.paths[0].constraints.maxVel).toBe(maxVel);
  });
});
