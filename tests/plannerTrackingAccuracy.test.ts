import { describe, expect, it } from "vitest";
import { densifyRobotSamples } from "../src/core/export/robotSamples";
import { wrapRadians } from "../src/core/math/angles";
import { autoHandles, sample as sampleGeometry } from "../src/core/math/geometry";
import { canonicalPlanningInput, getPlanner } from "../src/core/planners";
import { buildReachabilityInput, insertOptimizationBoundaries } from "../src/core/planners/optimizationConstraints";
import { buildCanonicalPathState } from "../src/core/planners/pathState";
import { profiledSplineOptimizationSeed } from "../src/core/planners/profiledSpline";
import { solveReachabilityProfile } from "../src/core/planners/reachability";
import { validateOptimizedTrajectory } from "../src/core/planners/trajectoryValidation";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import type { PlannerInput, RobotConfig } from "../src/core/types";

function swerveRobotWithDriveModel(): RobotConfig {
  const demo = createDemoProject();
  return {
    ...demo.robot,
    drive: "swerve",
    maxSpeed: 5.04,
    driveModel: {
      motorId: "kraken-x60",
      motorFreeRpm: 6000,
      motorMaxTorqueNm: 7.09,
      motorCount: 4,
      gearRatio: 6.12,
      wheelDiameterM: 0.1016,
      massKg: 60,
      moiKgM2: 6.0,
      wheelbaseM: 0.584,
      trackwidthM: 0.584,
      wheelFrictionCoefficient: 1.2,
      driveCurrentLimitA: 60,
      driveEfficiency: 0.9,
    },
  };
}

function maxBodyFrameAccel(input: PlannerInput, samples: ReturnType<ReturnType<typeof getPlanner>["generate"]>["samples"]): number {
  const state = buildCanonicalPathState(input.path, samples);
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i].velocityMps;
    const rate = Math.abs(state.points[i].curvatureInvM - state.points[i].headingDerivativeRadPerM);
    peak = Math.max(peak, v * v * rate);
  }
  return peak;
}

describe("planner tracking accuracy", () => {
  it("bounds swerve body-frame velocity rotation during straight spin-while-translating", () => {
    const demo = createDemoProject();
    const robot = swerveRobotWithDriveModel();
    const path = {
      ...demo.paths[0],
      headingMode: "targets" as const,
      waypoints: buildWaypoints([
        { x: -1.5, y: 0, theta: 0, thetaOn: true, segType: "line" },
        { x: 1.5, y: 0, theta: -90, thetaOn: true, segType: "line" },
      ]),
      targets: [{ f: 0.5, deg: -90 }],
      ranges: [],
      markers: [],
      constraints: {
        ...demo.paths[0].constraints,
        maxVel: 5.04,
        maxAccel: 6.37,
        maxDecel: 6.37,
        maxCentripetalAccel: 11.77,
        maxAngVel: 540,
        maxAngAccel: 720,
      },
    };
    const input: PlannerInput = { path, robot, samplesPerSegment: 56 };
    const result = getPlanner("profiledSpline").generate(input);

    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(validateOptimizedTrajectory(canonicalPlanningInput(input).physicalInput, result.samples, {
      angularKinematics: "sample",
      exportedTurns: true,
    }).violations).toEqual([]);

    // Without the swerve body-frame cap, v^2*|kappa - theta'| exceeds 10 m/s^2 here.
    expect(maxBodyFrameAccel(input, result.samples)).toBeLessThanOrEqual(path.constraints.maxAccel + 0.05);

    // Exported heading integration stays tightly on plan.
    const dense = densifyRobotSamples(result.samples, result.samples.map((s) => s.headingRad));
    let integratedHeading = dense.samples[0].headingRad;
    let maxHeadingErrorDeg = 0;
    for (let i = 1; i < dense.samples.length; i += 1) {
      const dt = dense.samples[i].t - dense.samples[i - 1].t;
      integratedHeading += 0.5 * (dense.samples[i - 1].angularVelocityRadps + dense.samples[i].angularVelocityRadps) * dt;
      maxHeadingErrorDeg = Math.max(
        maxHeadingErrorDeg,
        Math.abs(wrapRadians(integratedHeading - dense.samples[i].headingRad)) * (180 / Math.PI),
      );
    }
    expect(maxHeadingErrorDeg).toBeLessThan(0.5);
  });

  it("bounds fixed-heading swerve cornering without slowing tangent curves or tank drives", () => {
    const demo = createDemoProject();
    const swerve = swerveRobotWithDriveModel();
    const tank: RobotConfig = { ...swerve, drive: "tank" };
    const makeCurve = (headingMode: "manual" | "tangent") => ({
      ...demo.paths[0],
      headingMode,
      waypoints: buildWaypoints([
        { x: -2.5, y: -1.5, theta: 0, thetaOn: true, segType: "bezier", nextC: { x: 0.5, y: -1.5 } },
        { x: 1.5, y: 1.5, theta: 0, thetaOn: true, segType: "bezier", prevC: { x: 1.5, y: -1.0 } },
      ]),
      targets: [],
      ranges: [],
      markers: [],
      constraints: {
        ...demo.paths[0].constraints,
        maxVel: 5.0,
        maxAccel: 5.5,
        maxDecel: 5.5,
        maxCentripetalAccel: 11.77,
        maxAngVel: 540,
        maxAngAccel: 720,
      },
    });

    const fixedInput: PlannerInput = { path: makeCurve("manual"), robot: swerve, samplesPerSegment: 56 };
    const tangentInput: PlannerInput = { path: makeCurve("tangent"), robot: swerve, samplesPerSegment: 56 };
    const tankInput: PlannerInput = { path: makeCurve("tangent"), robot: tank, samplesPerSegment: 56 };

    const fixedResult = getPlanner("profiledSpline").generate(fixedInput);
    const tangentResult = getPlanner("profiledSpline").generate(tangentInput);
    const tankResult = getPlanner("profiledSpline").generate(tankInput);

    for (const [inp, res] of [[fixedInput, fixedResult], [tangentInput, tangentResult], [tankInput, tankResult]] as const) {
      expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(validateOptimizedTrajectory(canonicalPlanningInput(inp).physicalInput, res.samples, {
        angularKinematics: "sample",
        exportedTurns: true,
      }).violations).toEqual([]);
    }

    // Fixed-heading swerve cornering has theta' = 0, so v^2*|kappa - theta'| = v^2*|kappa| <= maxAccel.
    expect(maxBodyFrameAccel(fixedInput, fixedResult.samples)).toBeLessThanOrEqual(5.55);

    // On a tangent-aligned curve (kappa == theta'), the body-frame rate cancels, so the robot
    // can still corner up into its higher centripetal envelope (> maxAccel).
    const tangentPeakCentripetal = Math.max(...tangentResult.samples.map((s) => s.velocityMps ** 2 * Math.abs(s.curvatureInvM)));
    expect(tangentPeakCentripetal).toBeGreaterThan(7.0);
    expect(tangentResult.totalTimeS).toBeLessThan(fixedResult.totalTimeS);
    expect(tankResult.totalTimeS).toBeLessThan(fixedResult.totalTimeS);
  });

  it("keeps rolling swerve endpoints feasible under coupled friction while still capping interior body-frame rate", () => {
    const demo = createDemoProject();
    const robot = swerveRobotWithDriveModel();
    const makeQuarterCircle = (startVel: number, goalVel: number) => ({
      ...demo.paths[0],
      headingMode: "manual" as const,
      startVel,
      goalVel,
      waypoints: buildWaypoints([
        { x: 0, y: 0, theta: 0, thetaOn: true, segType: "bezier", nextC: { x: 0.55228475, y: 0 } },
        { x: 1, y: 1, theta: 0, thetaOn: true, segType: "bezier", prevC: { x: 1, y: 0.44771525 } },
      ]),
      targets: [],
      ranges: [],
      markers: [],
      constraints: {
        ...demo.paths[0].constraints,
        maxVel: 4.5,
        maxAccel: 6.37,
        maxDecel: 6.37,
        maxCentripetalAccel: 11.77,
        maxAngVel: 540,
        maxAngAccel: 720,
      },
    });

    for (const [startVel, goalVel] of [[2.6, 0], [0, 2.6], [2.6, 2.6]] as const) {
      const input: PlannerInput = { path: makeQuarterCircle(startVel, goalVel), robot, samplesPerSegment: 56 };
      const { physicalInput, planningInput } = canonicalPlanningInput(input);

      // Prove the coupled relaxation is genuinely exercised: applying preferredVelocityLimits
      // as unrelaxed hard limits fails reachability on this rolling quarter-circle.
      const seed = profiledSplineOptimizationSeed(planningInput);
      const optSamples = insertOptimizationBoundaries(planningInput, seed.samples);
      const reachInput = buildReachabilityInput(planningInput, optSamples);
      expect(reachInput.preferredVelocityLimits).toBeDefined();
      const unrelaxed = solveReachabilityProfile({
        ...reachInput,
        preferredVelocityLimits: undefined,
        velocityLimits: reachInput.velocityLimits.map((v, i) => Math.min(v, reachInput.preferredVelocityLimits![i])),
      });
      expect(unrelaxed.status).not.toBe("optimal");

      const result = getPlanner("optimizedTrajectory").generate(input);
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(result.optimization?.fallback).toBe(false);
      expect(result.samples[0].velocityMps).toBeCloseTo(startVel, 4);
      expect(result.samples.at(-1)!.velocityMps).toBeCloseTo(goalVel, 4);
      // Interior arc is still bounded by the swerve body-frame cap (~2.47 m/s vs ~2.74+ m/s unthrottled).
      const midVelocity = result.samples[Math.floor(result.samples.length / 2)].velocityMps;
      expect(midVelocity).toBeLessThan(2.5);
      expect(validateOptimizedTrajectory(physicalInput, result.samples, {
        angularKinematics: "sample",
        exportedTurns: true,
      }).violations).toEqual([]);
    }
  });

  it("keeps short default-handle paths monotonic without doubling back", () => {
    const demo = createDemoProject();
    for (const distance of [0.05, 0.1, 0.2, 0.4, 0.55]) {
      const waypoints = buildWaypoints([
        { x: 0, y: 0, segType: "bezier" },
        { x: distance, y: 0, segType: "bezier" },
      ]);
      const sampled = sampleGeometry(waypoints, 60);
      expect(sampled.length).toBeCloseTo(distance, 4);
      for (let i = 1; i < sampled.pts.length; i += 1) {
        expect(sampled.pts[i].x).toBeGreaterThanOrEqual(sampled.pts[i - 1].x - 1e-9);
      }
      for (const headingMode of ["targets", "tangent"] as const) {
        const path = {
          ...demo.paths[0],
          headingMode,
          waypoints,
          targets: [],
          ranges: [],
          markers: [],
        };
        const result = getPlanner("profiledSpline").generate({ path, robot: demo.robot });
        expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        expect(validateOptimizedTrajectory({ path, robot: demo.robot }, result.samples, {
          angularKinematics: "sample",
          exportedTurns: true,
        }).violations).toEqual([]);
      }
    }
  });

  it("caps handles on unequal-leg segments while preserving collinear handles on duplicate waypoints", () => {
    const demo = createDemoProject();
    const unequal = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 0.2, y: 0, segType: "bezier" },
      { x: 2.2, y: 0, segType: "bezier" },
    ]);
    const sampled = sampleGeometry(unequal, 60);
    expect(sampled.length).toBeCloseTo(2.2, 3);
    for (let i = 1; i < sampled.pts.length; i += 1) {
      expect(sampled.pts[i].x).toBeGreaterThanOrEqual(sampled.pts[i - 1].x - 1e-9);
    }
    const plan = getPlanner("profiledSpline").generate({
      path: { ...demo.paths[0], headingMode: "tangent", waypoints: unequal, targets: [], ranges: [], markers: [] },
      robot: demo.robot,
    });
    expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const duplicate = [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 0 }];
    const handles = autoHandles(duplicate, 1);
    const inX = duplicate[1].x - handles.prevC.x;
    const inY = duplicate[1].y - handles.prevC.y;
    const outX = handles.nextC.x - duplicate[1].x;
    const outY = handles.nextC.y - duplicate[1].y;
    expect(inX * outX + inY * outY).toBeGreaterThan(0);
    expect(Math.abs(inX * outY - inY * outX)).toBeLessThan(1e-9);
  });

  it("keeps sharp unequal-leg linked Beziers bounded without quintic curvature blow-up", () => {
    const sharpL = buildWaypoints([
      { x: -6, y: 0, segType: "bezier" },
      { x: -6, y: 0.05, segType: "bezier" },
      { x: 6, y: 0.05, segType: "bezier" },
    ]);
    const sampledL = sampleGeometry(sharpL, 56);
    const ysL = sampledL.pts.map((p) => p.y);
    const xsL = sampledL.pts.map((p) => p.x);
    expect(Math.min(...ysL)).toBeGreaterThanOrEqual(-0.01);
    expect(Math.max(...ysL)).toBeLessThanOrEqual(0.06);
    expect(Math.min(...xsL)).toBeGreaterThanOrEqual(-6.05);
    expect(Math.max(...xsL)).toBeLessThanOrEqual(6.01);

    const stepZ = buildWaypoints([
      { x: -6, y: 0, segType: "bezier" },
      { x: 0, y: 0, segType: "bezier" },
      { x: 0, y: 0.05, segType: "bezier" },
      { x: 6, y: 0.05, segType: "bezier" },
    ]);
    const sampledZ = sampleGeometry(stepZ, 56);
    const ysZ = sampledZ.pts.map((p) => p.y);
    expect(Math.min(...ysZ)).toBeGreaterThanOrEqual(-0.01);
    expect(Math.max(...ysZ)).toBeLessThanOrEqual(0.06);
  });

  it("keeps mixed authored/auto linked handles bounded without curvature amplification", () => {
    const cases: { raw: Parameters<typeof buildWaypoints>[0]; maxY: number }[] = [
      {
        raw: [
          { x: -4, y: 0, segType: "bezier" as const },
          { x: -4, y: 0.05, segType: "bezier" as const, nextC: { x: -1.76, y: 0.064 } },
          { x: 4, y: 0.05, segType: "bezier" as const },
        ],
        maxY: 0.06,
      },
      {
        raw: [
          { x: -4, y: 0, segType: "bezier" as const },
          { x: -4, y: 0.01, segType: "bezier" as const, nextC: { x: -1.76, y: 0.0128 } },
          { x: 4, y: 0.01, segType: "bezier" as const },
        ],
        maxY: 0.02,
      },
      {
        raw: [
          { x: -4, y: 0.05, segType: "bezier" as const },
          { x: 4, y: 0.05, segType: "bezier" as const, prevC: { x: 1.76, y: 0.064 } },
          { x: 4, y: 0, segType: "bezier" as const },
        ],
        maxY: 0.06,
      },
    ];
    for (const { raw, maxY } of cases) {
      const waypoints = buildWaypoints(raw);
      // Authored handle must be preserved verbatim.
      if (raw[1].nextC) expect(waypoints[1].nextC).toEqual(raw[1].nextC);
      if (raw[1].prevC) expect(waypoints[1].prevC).toEqual(raw[1].prevC);
      const sampled = sampleGeometry(waypoints, 56);
      const ys = sampled.pts.map((p) => p.y);
      expect(Math.min(...ys)).toBeGreaterThanOrEqual(-0.01);
      expect(Math.max(...ys)).toBeLessThanOrEqual(maxY);
    }

    // Even tiny positive separations (e.g. 1e-6 m) stay bounded without threshold jump.
    const tiny = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 1e-6, y: 0, segType: "bezier" },
    ]);
    expect(sampleGeometry(tiny, 16).length).toBeCloseTo(1e-6, 9);
  });

  it("validates physical reachability limits even when preferredVelocityLimits are set", () => {
    const malformed = solveReachabilityProfile({
      positions: [0, 1, 2],
      velocityLimits: [10, Number.POSITIVE_INFINITY, 10],
      preferredVelocityLimits: [1, 1, 1],
      accelerationLimits: [5, 5],
      decelerationLimits: [5, 5],
      freeSpeeds: [10, 10],
      startVelocity: 0,
      goalVelocity: 0,
    });
    expect(malformed.status).toBe("invalid-input");
    const wrongLength = solveReachabilityProfile({
      positions: [0, 1, 2],
      velocityLimits: [4, 4, 4],
      preferredVelocityLimits: [1, 1],
      accelerationLimits: [5, 5],
      decelerationLimits: [5, 5],
      freeSpeeds: [10, 10],
      startVelocity: 0,
      goalVelocity: 0,
    });
    expect(wrongLength.status).toBe("invalid-input");
  });
});
