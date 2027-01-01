import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planPath } from "../src/core/planners/planPath";
import { DEFAULT_CONSTRAINTS, blankPath, createStarterProject, newRobot } from "../src/core/project/defaults";
import { limitsAboveRobot, shownPathLimits } from "../src/core/project/pathLimits";
import { effectivePathConstraints, robotLimitCeilings } from "../src/core/robotLimits";
import { driveMotorPreset } from "../src/core/motorPresets";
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

const MOTORS = ["ctre-kraken-x60", "rev-neo"];
/** A robot too weak for any of the app's default limits, so these checks don't depend on what the defaults are. */
function weakRobot(): RobotConfig {
  const robot = newRobot();
  return { ...robot, driveModel: { ...robot.driveModel!, gearRatio: 30, wheelFrictionCoefficient: 0.2, motorMaxTorqueNm: 0.3 } };
}

describe("limits nobody has typed", () => {
  it("start at the app's defaults in the first path, and at the robot's own limits in later ones", () => {
    const { robot, paths } = createStarterProject();
    expect(paths[0].constraints).toEqual(DEFAULT_CONSTRAINTS);
    const later = blankPath("New path 2", robot).constraints;
    expect(later).toMatchObject(robotLimitCeilings(robot));
    expect(effectivePathConstraints(later, robot)).toMatchObject(robotLimitCeilings(robot));
  });

  it.each([...MOTORS.map((id) => [id, withMotor(newRobot(), id)] as const), ["a weak drivetrain", weakRobot()] as const])("are never marked after choosing %s, and nothing stored changes", (_name, robot) => {
    const project = createStarterProject();
    project.paths.push(blankPath("New path 2", project.robot));
    const stored = structuredClone(project.paths);
    expect(limitsAboveRobot({ ...project, robot })).toEqual([]);
    // The boxes show what planning uses.
    const [first] = project.paths, shown = shownPathLimits(first.constraints, robotLimitCeilings(robot)), planned = effectivePathConstraints(first.constraints, robot);
    expect(shown.maxVel).toBe(planned.maxVel); expect(shown.maxAngVel).toBe(planned.maxAngVel);
    expect(shown.maxAccel).toBe(Math.min(planned.maxAccel, planned.maxDecel!)); expect(shown.maxDecel).toBe(shown.maxAccel);
    expect(project.paths).toEqual(stored);
  });

  it("do lie above a weak drivetrain, so the check above means something", () => {
    const ceilings = robotLimitCeilings(weakRobot());
    for (const key of ["maxVel", "maxAccel", "maxAngVel", "maxAngAccel"] as const) expect(ceilings[key], key).toBeLessThan(DEFAULT_CONSTRAINTS[key]);
  });

  it("leave a typed limit alone when the robot changes, and still mark it", () => {
    const project = createStarterProject(), robot = weakRobot(), maxVel = DEFAULT_CONSTRAINTS.maxVel + 0.3;
    project.paths[0].constraints = { ...project.paths[0].constraints, maxVel };
    expect(limitsAboveRobot({ ...project, robot })).toEqual([{ pathId: project.paths[0].id, key: "maxVel", value: maxVel, ceiling: robotLimitCeilings(robot).maxVel }]);
    expect(shownPathLimits(project.paths[0].constraints, robotLimitCeilings(robot)).maxVel).toBe(maxVel);
    expect(project.paths[0].constraints.maxVel).toBe(maxVel);
  });
});
