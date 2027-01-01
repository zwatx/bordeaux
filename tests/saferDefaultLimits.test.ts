import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planningRobotForPath } from "../src/core/commandLoads";
import { sample } from "../src/core/math/geometry";
import { getPlanner } from "../src/core/planners";
import {
  DEFAULT_CONSTRAINTS,
  blankPath,
  buildWaypoints,
  createDemoProject,
  createStarterProject,
  defaultPathConstraints,
  defaultRobot,
  newRobot,
} from "../src/core/project/defaults";
import { normalizeProject } from "../src/core/project/normalize";
import { limitsAboveRobot } from "../src/core/project/pathLimits";
import {
  DEFAULT_LIMIT_SCALE,
  FOLLOWABLE_LIMITS,
  effectivePathConstraints,
  physicalPlannerInput,
  robotHardLimits,
  robotLimitCeilings,
  setFollowAllRobotMax,
  setFollowRobotMax,
} from "../src/core/robotLimits";
import type { BordeauxProject, PathConstraints, PathDoc, RobotConfig } from "../src/core/types";
import { validateProject } from "../src/core/validation";
import { blankProject } from "../src/renderer/lib/editorProject";
// @ts-expect-error Intentional renderer JS API.
import { PM as RendererPM } from "../src/renderer/lib/pathMath";

const corpus = JSON.parse(
  readFileSync(new URL("../benchmarks/planner-corpus/v3/corpus.bordeaux.json", import.meta.url), "utf8"),
) as { paths: PathDoc[] };

function electricalSwerveRobot(extra: Partial<NonNullable<RobotConfig["driveModel"]>> = {}): RobotConfig {
  return {
    ...defaultRobot(),
    driveModel: {
      motorId: "kraken-x60",
      motorFreeRpm: 6000,
      motorMaxTorqueNm: 7.09,
      motorCount: 4,
      gearRatio: 6.75,
      wheelDiameterM: 0.1016,
      massKg: 54,
      moiKgM2: 6,
      wheelbaseM: 0.62,
      trackwidthM: 0.62,
      wheelFrictionCoefficient: 1.2,
      cgHeightM: 0.25,
      motorStallCurrentA: 366,
      motorFreeCurrentA: 2,
      driveCurrentLimitA: 60,
      batteryVoltageV: 12,
      batteryResistanceOhm: 0.02,
      driveEfficiency: 0.9,
      controlReserve: 0.1,
      otherLoadA: 0,
      ...extra,
    },
  };
}

describe("saved-path stability", () => {
  it("keeps saved curves, limits, and timing bit-for-bit unchanged after editing elsewhere and re-normalizing", () => {
    const robot = electricalSwerveRobot();
    const hard = robotHardLimits(robot)!;
    const customSaved: PathDoc = {
      ...blankPath("Custom saved"),
      id: "saved-custom",
      waypoints: [
        { x: 1.5, y: 2.0, prevC: { x: 0.9, y: 2.0 }, nextC: { x: 2.3, y: 2.1 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
        { x: 2.0, y: 2.2, prevC: { x: 1.4, y: 2.15 }, nextC: { x: 2.9, y: 2.275 }, linked: true, thetaOn: false, theta: 0, stop: false, segType: "bezier" },
        { x: 4.4, y: 2.8, prevC: { x: 3.6, y: 2.6 }, nextC: { x: 5.2, y: 3.0 }, linked: true, thetaOn: true, theta: 45, stop: false },
      ],
      constraints: {
        maxVel: hard.maxSpeedMps,
        maxAccel: hard.maxAccelMps2,
        maxDecel: hard.maxDecelMps2,
        maxCentripetalAccel: hard.maxCornerAccelMps2,
        maxAngVel: hard.maxAngularSpeedDegps,
        maxAngAccel: hard.maxAngularAccelDegps2,
        maxAngDecel: hard.maxAngularAccelDegps2,
        maxJerk: 0,
        maxAngJerk: 0,
      },
    };
    const redTrench = structuredClone(corpus.paths.find((p) => p.id === "corpus-red-away-trench")!);
    const project: BordeauxProject = {
      ...createDemoProject(),
      robot,
      paths: [redTrench, customSaved, blankPath("Unrelated", robot)],
    };

    const beforeNormalize = normalizeProject(structuredClone(project)) as BordeauxProject;
    const beforeSamples = beforeNormalize.paths.slice(0, 2).map((path) => sample(path.waypoints, 56));
    const beforePlans = beforeNormalize.paths.slice(0, 2).map((path) => getPlanner("profiledSpline").generate({ path, robot: beforeNormalize.robot }));

    const edited = structuredClone(beforeNormalize);
    edited.paths[2].name = "Edited elsewhere";
    edited.paths[2].markers.push({ id: "m-other", f: 0.5, name: "event1" });
    const afterNormalize = normalizeProject(edited) as BordeauxProject;

    for (let i = 0; i < 2; i++) {
      expect(afterNormalize.paths[i].waypoints).toEqual(beforeNormalize.paths[i].waypoints);
      expect(afterNormalize.paths[i].constraints).toEqual(beforeNormalize.paths[i].constraints);
      expect(sample(afterNormalize.paths[i].waypoints, 56)).toEqual(beforeSamples[i]);
      const afterPlan = getPlanner("profiledSpline").generate({ path: afterNormalize.paths[i], robot: afterNormalize.robot });
      expect(afterPlan.totalTimeS).toBe(beforePlans[i].totalTimeS);
      expect(afterPlan.samples).toEqual(beforePlans[i].samples);
    }

    expect(effectivePathConstraints(afterNormalize.paths[1].constraints, robot).maxVel).toBeCloseTo(hard.maxSpeedMps, 9);
    expect(effectivePathConstraints(afterNormalize.paths[1].constraints, robot).maxAngVel).toBeCloseTo(hard.maxAngularSpeedDegps, 9);
  });
});

describe("safer default limits for new paths and Max all", () => {
  it("applies 80% of all robot limits to new paths and starter projects without extra turning caps", () => {
    const starter = createStarterProject();
    const starterHard = robotHardLimits(starter.robot)!;
    expect(starter.paths[0].constraints.maxVel).toBeCloseTo(starterHard.maxSpeedMps * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxAccel).toBeCloseTo(starterHard.maxAccelMps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxDecel).toBeCloseTo(starterHard.maxDecelMps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxCentripetalAccel).toBeCloseTo(starterHard.maxCornerAccelMps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxAngVel).toBeCloseTo(starterHard.maxAngularSpeedDegps * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxAngAccel).toBeCloseTo(starterHard.maxAngularAccelDegps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxAngDecel).toBeCloseTo(starterHard.maxAngularAccelDegps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxAngVel).toBeGreaterThan(360);
    expect(starter.paths[0].constraints.maxAngAccel).toBeGreaterThan(540);

    const blank = blankProject();
    expect(blank.paths[0].constraints).toEqual(defaultPathConstraints(newRobot()));

    // createDemoProject stays the bare fixture.
    expect(createDemoProject().paths[0].constraints).toEqual(DEFAULT_CONSTRAINTS);

    // Slower drivetrains also scale angular defaults directly to 80% of their hard limits.
    const slowRobot = electricalSwerveRobot({ gearRatio: 14 });
    const slowHard = robotHardLimits(slowRobot)!;
    const slowDefaults = defaultPathConstraints(slowRobot);
    expect(slowDefaults.maxAngVel).toBeCloseTo(slowHard.maxAngularSpeedDegps * DEFAULT_LIMIT_SCALE, 9);
    expect(slowDefaults.maxAngAccel).toBeCloseTo(slowHard.maxAngularAccelDegps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(slowDefaults.maxAngDecel).toBeCloseTo(slowHard.maxAngularAccelDegps2 * DEFAULT_LIMIT_SCALE, 9);

    // Bare robot (no driveModel) scales speed by 80% and keeps DEFAULT_CONSTRAINTS for non-drivetrain limits.
    const bare = { ...defaultRobot(), maxSpeed: 4.0 };
    const bareDefaults = defaultPathConstraints(bare);
    expect(bareDefaults.maxVel).toBeCloseTo(3.2, 9);
    expect(bareDefaults.maxAccel).toBe(DEFAULT_CONSTRAINTS.maxAccel);
    expect(bareDefaults.maxDecel).toBe(DEFAULT_CONSTRAINTS.maxDecel);
    expect(bareDefaults.maxAngVel).toBe(DEFAULT_CONSTRAINTS.maxAngVel);
    expect(bareDefaults.maxAngAccel).toBe(DEFAULT_CONSTRAINTS.maxAngAccel);
    expect(bareDefaults.maxAngDecel).toBe(DEFAULT_CONSTRAINTS.maxAngDecel);
  });

  it("keeps typed limits up to 100% of the robot envelope", () => {
    const robot = electricalSwerveRobot();
    const hard = robotHardLimits(robot)!;
    const typed: PathConstraints = {
      ...defaultPathConstraints(robot),
      followRobotDefault: undefined,
      maxVel: hard.maxSpeedMps * 0.95,
      maxAccel: hard.maxAccelMps2 * 0.95,
      maxDecel: hard.maxDecelMps2 * 0.95,
      maxCentripetalAccel: hard.maxCornerAccelMps2 * 0.95,
      maxAngVel: hard.maxAngularSpeedDegps * 0.95,
      maxAngAccel: hard.maxAngularAccelDegps2 * 0.95,
      maxAngDecel: hard.maxAngularAccelDegps2 * 0.95,
    };
    expect(effectivePathConstraints(typed, robot)).toEqual(typed);
    expect(RendererPM.effectiveConstraints(typed, robot)).toEqual(typed);
  });

  it("toggles Max all across none, some, and all states and restores stored numbers including decels", () => {
    const robot = electricalSwerveRobot({ commandLoads: [{ commandId: "shoot", currentA: 120 }] });
    const path = blankPath("Max all test", robot);
    path.markers = [{ id: "m1", f: 0.5, name: "Shoot", invocation: { commandId: "shoot", arguments: {} } }];
    const planningRobot = planningRobotForPath(robot, path);
    const ceilings = robotLimitCeilings(planningRobot);

    const stored: PathConstraints = {
      ...path.constraints,
      followRobotDefault: undefined,
      maxVel: 2.5,
      maxAccel: 4.0,
      maxDecel: 3.5,
      maxCentripetalAccel: 5.0,
      maxAngVel: 240,
      maxAngAccel: 360,
      maxAngDecel: 300,
    };

    const allOn = setFollowAllRobotMax(stored, true, ceilings);
    expect(allOn.followRobotMax).toEqual([...FOLLOWABLE_LIMITS]);
    expect({ ...allOn, followRobotMax: undefined }).toEqual({ ...stored, followRobotMax: undefined });
    expect(setFollowAllRobotMax(allOn, true, ceilings)).toBe(allOn);

    const effCore = effectivePathConstraints(allOn, planningRobot);
    const effPreview = RendererPM.effectiveConstraints(allOn, robot, path);
    for (const key of ["maxVel", "maxAccel", "maxDecel", "maxCentripetalAccel", "maxAngVel", "maxAngAccel", "maxAngDecel"] as const) {
      expect(effPreview[key]).toBeCloseTo(effCore[key]!, 12);
    }
    expect(effCore.maxVel).toBeCloseTo(ceilings.maxVel!, 12);
    expect(effCore.maxAccel).toBeCloseTo(ceilings.maxAccel!, 12);
    expect(effCore.maxDecel).toBeCloseTo(ceilings.maxDecel!, 12);
    expect(effCore.maxCentripetalAccel).toBeCloseTo(ceilings.maxCentripetalAccel!, 12);
    expect(effCore.maxAngVel).toBeCloseTo(ceilings.maxAngVel!, 12);
    expect(effCore.maxAngAccel).toBeCloseTo(ceilings.maxAngAccel!, 12);
    expect(effCore.maxAngDecel).toBeCloseTo(ceilings.maxAngAccel!, 12);
    expect(physicalPlannerInput({ path: { ...path, constraints: allOn }, robot }).path.constraints).toEqual(effCore);

    const partial = setFollowRobotMax(stored, "maxVel", true, ceilings);
    expect(partial.followRobotMax).toEqual(["maxVel"]);
    expect(setFollowAllRobotMax(partial, true, ceilings)).toEqual(allOn);

    const backOff = setFollowAllRobotMax(allOn, false, ceilings);
    expect(backOff).toEqual(stored);
    expect(backOff.followRobotMax).toBeUndefined();
    expect(setFollowAllRobotMax(backOff, false, ceilings)).toBe(backOff);

    const bareCeilings = robotLimitCeilings(defaultRobot());
    const bareOn = setFollowAllRobotMax(stored, true, bareCeilings);
    expect(bareOn.followRobotMax).toEqual(["maxVel"]);
    expect(setFollowAllRobotMax(bareOn, false, bareCeilings)).toEqual(stored);
    expect(setFollowAllRobotMax(stored, true, {})).toBe(stored);
  });

  it("keeps untouched new-path limits following robot defaults across Max all and robot switches, and validates followRobotDefault", () => {
    const starter = createStarterProject();
    const path = starter.paths[0];
    const krakenRobot = electricalSwerveRobot();
    const krakenDefaults = defaultPathConstraints(krakenRobot);
    const krakenCeilings = robotLimitCeilings(krakenRobot);

    expect(limitsAboveRobot({ ...starter, robot: krakenRobot })).toEqual([]);
    expect(effectivePathConstraints(path.constraints, krakenRobot)).toMatchObject({
      maxVel: krakenDefaults.maxVel,
      maxAccel: krakenDefaults.maxAccel,
      maxDecel: krakenDefaults.maxDecel,
      maxCentripetalAccel: krakenDefaults.maxCentripetalAccel,
      maxAngVel: krakenDefaults.maxAngVel,
      maxAngAccel: krakenDefaults.maxAngAccel,
    });
    expect(RendererPM.shownConstraints(path.constraints, krakenRobot, path).maxVel).toBeCloseTo(krakenDefaults.maxVel, 12);

    const maxOn = setFollowAllRobotMax(path.constraints, true, krakenCeilings);
    expect(effectivePathConstraints(maxOn, krakenRobot).maxVel).toBeCloseTo(krakenCeilings.maxVel!, 12);
    const maxOff = setFollowAllRobotMax(maxOn, false, krakenCeilings);
    expect(maxOff.followRobotDefault).toEqual([...FOLLOWABLE_LIMITS]);
    expect(effectivePathConstraints(maxOff, krakenRobot).maxVel).toBeCloseTo(krakenDefaults.maxVel, 12);

    const singleOff = setFollowRobotMax(maxOn, "maxVel", false, krakenCeilings);
    expect(singleOff.maxVel).toBeCloseTo(krakenCeilings.maxVel!, 12);
    expect(singleOff.followRobotDefault).not.toContain("maxVel");

    // Switching an untouched equipped-robot path to a bare robot matches a new path on that bare robot.
    const bareRobot = defaultRobot();
    const bareFresh = blankPath("Bare fresh", bareRobot);
    expect(effectivePathConstraints(path.constraints, bareRobot)).toEqual(bareFresh.constraints);
    expect(RendererPM.shownConstraints(path.constraints, bareRobot, path)).toEqual(bareFresh.constraints);
    expect(RendererPM.effectiveConstraints(path.constraints, bareRobot, path)).toEqual(bareFresh.constraints);
    const switchedPlan = getPlanner("profiledSpline").generate({ path, robot: bareRobot });
    const freshPlan = getPlanner("profiledSpline").generate({ path: { ...path, constraints: bareFresh.constraints }, robot: bareRobot });
    expect(switchedPlan.totalTimeS).toBeCloseTo(freshPlan.totalTimeS, 9);

    const project = createStarterProject();
    const check = (followRobotDefault: unknown) => {
      project.paths[0].constraints = { ...project.paths[0].constraints, followRobotDefault: followRobotDefault as PathConstraints["followRobotDefault"] };
      return validateProject(project).issues.filter((i) => i.path.endsWith("followRobotDefault")).length;
    };
    expect(check([...FOLLOWABLE_LIMITS])).toBe(0);
    expect(check([])).toBe(0);
    expect(check(["maxDecel"])).toBe(1);
    expect(check(["maxVel", "maxVel"])).toBe(1);
    expect(check("maxVel")).toBe(1);
  });

  it("updates both angular acceleration and deceleration when editing the paired Max alpha limit", () => {
    const robot = newRobot();
    const hard = robotHardLimits(robot)!;
    const base = blankPath("Turn", robot);
    // 0.6 m clean straight bezier exercises paired angular accel/decel timing directly without
    // relying on the old 0.4 m hairpin loop (where 0.6 m handles folded back on themselves).
    base.waypoints = buildWaypoints([
      { x: -1.5, y: -2.0, theta: 0, thetaOn: true, stop: true, segType: "bezier" },
      { x: -0.9, y: -2.0, theta: 180, thetaOn: true, stop: true, segType: "bezier" },
    ]);
    const defaultPlan = getPlanner("profiledSpline").generate({ path: base, robot });

    const onlyAccelRaised: PathDoc = {
      ...base,
      constraints: {
        ...base.constraints,
        maxAngAccel: hard.maxAngularAccelDegps2,
        followRobotDefault: (base.constraints.followRobotDefault ?? []).filter((k) => k !== "maxAngAccel"),
      },
    };
    const pairedRaised: PathDoc = {
      ...base,
      constraints: {
        ...base.constraints,
        maxAngAccel: hard.maxAngularAccelDegps2,
        maxAngDecel: hard.maxAngularAccelDegps2,
        followRobotDefault: (base.constraints.followRobotDefault ?? []).filter((k) => k !== "maxAngAccel"),
      },
    };
    const onlyAccelPlan = getPlanner("profiledSpline").generate({ path: onlyAccelRaised, robot });
    const pairedPlan = getPlanner("profiledSpline").generate({ path: pairedRaised, robot });
    expect(pairedPlan.totalTimeS).toBeLessThan(onlyAccelPlan.totalTimeS);
    expect(onlyAccelPlan.totalTimeS).toBeLessThan(defaultPlan.totalTimeS);
  });
});
