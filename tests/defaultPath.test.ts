import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planPath } from "../src/core/planners/planPath";
import { blankPath, createStarterProject, defaultRobot, newRobot } from "../src/core/project/defaults";
import { limitsAboveRobot } from "../src/core/project/pathLimits";
import { effectivePathConstraints, robotLimitCeilings } from "../src/core/robotLimits";
import { driveMotorPreset } from "../src/core/motorPresets";
import { createNamedProjectSelection } from "../src/electron/projectCreation";
import { validateProject } from "../src/core/validation";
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

describe("limits nobody has typed", () => {
  it("use the new robot's own limits from the start", () => {
    const { robot, paths } = createStarterProject();
    expect(effectivePathConstraints(paths[0].constraints, robot)).toMatchObject(robotLimitCeilings(robot));
    expect(validateProject(createStarterProject()).ok).toBe(true);
  });

  it.each(["ctre-kraken-x60", "rev-neo"])("never sit above the robot after choosing %s, in the first path or a later one", (motorId) => {
    const project = createStarterProject();
    project.paths.push(blankPath("New path 2", project.robot));
    const robot = withMotor(project.robot, motorId);
    expect(robotLimitCeilings(robot).maxVel).not.toBeCloseTo(robotLimitCeilings(project.robot).maxVel!, 2);
    expect(limitsAboveRobot({ ...project, robot })).toEqual([]);
    for (const doc of project.paths) expect(effectivePathConstraints(doc.constraints, robot)).toMatchObject(robotLimitCeilings(robot));
  });

  it("leave a typed limit alone when the motor changes, and still mark it", () => {
    const project = createStarterProject(), robot = withMotor(project.robot, "ctre-kraken-x60");
    const { followRobotMax, ...numbers } = project.paths[0].constraints;
    project.paths[0].constraints = { ...numbers, maxVel: 4.8, followRobotMax: followRobotMax!.filter((key) => key !== "maxVel") };
    expect(limitsAboveRobot({ ...project, robot })).toEqual([{ pathId: project.paths[0].id, key: "maxVel", value: 4.8, ceiling: robotLimitCeilings(robot).maxVel }]);
    expect(project.paths[0].constraints.maxVel).toBe(4.8);
  });

  it("follow the top speed of a robot saved without a drivetrain, and its motor once chosen", () => {
    const robot = defaultRobot(), project = { ...createStarterProject(), robot, paths: [blankPath("New path", robot)] };
    expect(effectivePathConstraints(project.paths[0].constraints, robot).maxVel).toBe(robot.maxSpeed);
    expect(limitsAboveRobot({ ...project, robot: withMotor(newRobot(), "ctre-kraken-x60") })).toEqual([]);
  });
});
