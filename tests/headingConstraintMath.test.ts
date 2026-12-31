import { describe, expect, it } from "vitest";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import { profiledSplineOptimizationSeed } from "../src/core/planners/profiledSpline";
import { buildReachabilityInput, insertOptimizationBoundaries } from "../src/core/planners/optimizationConstraints";
import { buildCanonicalPathState } from "../src/core/planners/pathState";
import type { PlannerInput, TrajectorySample } from "../src/core/types";
import { buildDenseValidationSamples, remapTiming } from "../src/core/planners/optimizedTrajectory";
import { solveReachabilityProfile } from "../src/core/planners/reachability";
import { PM } from "../src/core/math/pm";
import { getPlanner } from "../src/core/planners";
import { optimizeFixedGeometryFinal } from "../src/core/planners/fixedGeometryFinal";
import { validateOptimizedTrajectory } from "../src/core/planners/trajectoryValidation";
import turnFixture from "./fixtures/rotation-target-turn.json";

describe("heading constraint math", () => {
  it("preserves endpoint speed and heading despite integrated geometry drift", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.waypoints = buildWaypoints([
      { x: 0, y: 0, theta: 0, segType: "line" },
      { x: 4, y: 0, theta: 90 },
    ]);
    const samples: TrajectorySample[] = [0, 2, 4].map((s, i) => ({
      i, s, f: s / 4, x: s + (i === 2 ? 0.00005 : 0), y: 0, t: i,
      headingRad: s / 4, velocityMps: i === 1 ? 2 : 0, accelerationMps2: 0,
      angularVelocityRadps: 0, curvatureInvM: 0,
    }));
    const dense = buildDenseValidationSamples({ path, robot: project.robot }, samples, 8);
    expect(dense.at(-1)?.velocityMps).toBe(0);
    expect(dense.at(-1)?.headingRad).toBe(samples.at(-1)?.headingRad);
  });

  it("preserves interior stops when segment lengths shift at higher resolution", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.waypoints = buildWaypoints([
      { x: 1, y: 1, theta: 0 },
      { x: 3, y: 3, theta: 0, stop: true },
      { x: 8, y: 4, theta: 0 },
    ]);
    const input = { path, robot: project.robot, samplesPerSegment: 8 };
    const seed = profiledSplineOptimizationSeed(input);
    const stop = seed.samples[seed.waypointSampleIndices![1]];
    const dense = buildDenseValidationSamples(input, seed.samples, 8);
    const denseStop = dense.find((sample) => sample.x === 3 && sample.y === 3)!;
    expect(Math.abs(denseStop.f - stop.f)).toBeGreaterThan(1e-6);
    expect(denseStop.velocityMps).toBe(0);
    expect(denseStop.headingRad).toBe(stop.headingRad);
  });

  it("keeps progress monotone when a nearby target and waypoint change order across resolutions", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.waypoints = buildWaypoints([{ x: 1, y: 1 }, { x: 3, y: 3 }, { x: 8, y: 4 }]);
    const input = { path, robot: project.robot, samplesPerSegment: 8 };
    const coarse = profiledSplineOptimizationSeed(input);
    const fine = profiledSplineOptimizationSeed({ ...input, samplesPerSegment: 64 });
    const coarseFraction = coarse.samples[coarse.waypointSampleIndices![1]].f;
    const fineFraction = fine.samples[fine.waypointSampleIndices![1]].f;
    path.targets = [{ f: (coarseFraction + fineFraction) / 2, deg: 0 }];
    const samples = profiledSplineOptimizationSeed(input).samples.map((sample) => ({
      ...sample, headingRad: sample.s, velocityMps: 1,
    }));
    const dense = buildDenseValidationSamples(input, samples, 8);
    expect(dense.every((sample, index) => !index || sample.headingRad >= dense[index - 1].headingRad)).toBe(true);
  });

  it("does not manufacture angular acceleration while densifying a smooth heading curve", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.waypoints = buildWaypoints([
      { x: 0, y: 0, theta: 0, segType: "line" },
      { x: 4, y: 0, theta: 90 },
    ]);
    const samples: TrajectorySample[] = Array.from({ length: 9 }, (_, i) => {
      const s = i / 2;
      return { i, s, f: s / 4, x: s, y: 0, t: s, headingRad: 0.1 * s * s,
        velocityMps: 1, accelerationMps2: 0, angularVelocityRadps: 0.2 * s, curvatureInvM: 0 };
    });
    for (const multiplier of [2, 4, 8]) {
      const dense = buildDenseValidationSamples({ path, robot: project.robot }, samples, 8, multiplier);
      for (let index = 1; index < dense.length; index += 1) {
        const before = dense[index - 1], after = dense[index];
        if (before.s < 1 || after.s > 3) continue;
        const acceleration = (after.angularVelocityRadps - before.angularVelocityRadps) / (after.t - before.t);
        expect(acceleration).toBeCloseTo(0.2, 5);
      }
    }
  });

  it("keeps the captured turn moving without relaxing its authored limits", () => {
    const input: PlannerInput = { ...structuredClone(turnFixture) as Pick<PlannerInput, "path" | "robot">, samplesPerSegment: 56 };
    const result = getPlanner("profiledSpline").generate(input);
    const minimum = Math.min(...result.samples.filter((sample) => sample.f > 0.48 && sample.f < 0.64)
      .map((sample) => sample.velocityMps / 0.3048));
    expect(minimum).toBeGreaterThan(4.5);
    // Bounding swerve body-frame velocity rotation v^2*|kappa - theta'| on the
    // rapid f=0.80-0.95 spin adds ~0.21 s while cutting closed-loop peak tracking
    // error in simulation from 163 mm to 134 mm.
    expect(result.totalTimeS).toBeLessThan(5.1);
    expect(result.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]);
    for (const multiplier of [2, 4, 8]) {
      const dense = buildDenseValidationSamples(input, result.samples,
        56 * 2 ** (result.optimization?.refinementPasses ?? 0), multiplier);
      expect(validateOptimizedTrajectory(input, dense, { angularKinematics: "sample" }).violations).toEqual([]);
    }
  });
  it("does not brake for projection artifacts at directed-turn subdivision knots", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    // Curved geometry and an off-grid target put inserted turn knots on
    // different chords at planning and validation resolutions.
    path.waypoints = buildWaypoints([
      { x: -2.8, y: 0, theta: 0, nextC: { x: -1.31, y: -0.87 } },
      { x: 3.17, y: 2.04, theta: 0, rotationDirection: "ccw", prevC: { x: 2.39, y: 2.04 } },
    ]);
    path.targets = [{ f: 0.486366, deg: 81.7 }];
    const input = { path, robot: project.robot, samplesPerSegment: 56 };
    const geometry = insertOptimizationBoundaries(input, profiledSplineOptimizationSeed(input).samples);
    const profile = solveReachabilityProfile(buildReachabilityInput(input, geometry));
    expect(profile.status).toBe("optimal");
    const timed = remapTiming(geometry, profile.velocities);
    for (const multiplier of [2, 4, 8]) {
      const dense = buildDenseValidationSamples(input, timed, 56, multiplier);
      expect(validateOptimizedTrajectory(input, dense, { angularKinematics: "sample" }).violations).toEqual([]);
    }
    const result = getPlanner("profiledSpline").generate(input);
    expect(result.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(result.totalTimeS).toBeCloseTo(timed.at(-1)!.t, 5);
    const braking = result.samples.filter((sample) => sample.f > 0.85);
    expect(braking.every((sample, index) => !index || sample.velocityMps <= braking[index - 1].velocityMps)).toBe(true);
    expect(result.samples.at(-1)!.headingRad).toBeCloseTo(2 * Math.PI, 6);
  });

  it("plans the angular velocity beside a stop for the speed there, not for a heading jump at the stop", () => {
    // 1 rad of turn per metre, accelerating from rest and braking to rest at 2 m/s².
    const speeds = [0, 1, Math.SQRT2, 1, 0];
    const samples: TrajectorySample[] = [0, 0.25, 0.5, 0.75, 1].map((s, i) => ({
      i, s, f: s, x: s, y: 0, t: 0, headingRad: s, velocityMps: 0, accelerationMps2: 0, angularVelocityRadps: 0, curvatureInvM: 0,
    }));
    for (const jump of [0, 1.2]) {
      const jumped = samples.map((sample, index) => index === 0 ? { ...sample, headingRad: -jump } : sample);
      const timed = remapTiming(jumped, speeds);
      expect(timed[1].angularVelocityRadps).toBeCloseTo(1, 12);
      expect(timed[3].angularVelocityRadps).toBeCloseTo(1, 12);
      expect(timed[0].angularVelocityRadps).toBe(0);
      expect(timed[4].angularVelocityRadps).toBe(0);
    }
  });

  it.each([
    ["a grid sample", 20],
    ["a waypoint", 56],
  ])("plans the same time when a heading target or Zone edge all but touches %s", (_place, sampleIndex) => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.headingMode = "targets";
    path.waypoints = buildWaypoints([{ x: -3, y: 0, theta: 0 }, { x: 0, y: 1 }, { x: 3, y: 0, theta: 90 }]);
    path.waypoints[1].thetaOn = false;
    path.markers = [];
    const duration = (targets: typeof path.targets, ranges: typeof path.ranges) => {
      const result = getPlanner("profiledSpline").generate({ path: { ...path, targets, ranges }, robot: project.robot });
      expect(result.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]);
      return result.totalTimeS;
    };
    const geometry = PM.sample(path.waypoints, 56, true);
    const fraction = geometry.pts[sampleIndex].s / geometry.length;
    const target = (f: number) => duration([{ f, deg: 40 }], []);
    const zone = (f0: number) => duration([], [{ f0, f1: 0.8, anchor: "param", maxVel: 1.5 }]);
    for (const offsetM of [-3e-5, -2e-6, -1e-8, 1e-8, 5e-7, 2e-6, 1e-5, 3e-5]) {
      const near = fraction + offsetM / geometry.length;
      expect(target(near), `target ${offsetM} m away`).toBeCloseTo(target(fraction), 3);
      expect(zone(near), `Zone ${offsetM} m away`).toBeCloseTo(zone(fraction), 3);
    }
  });

  it("does not slow down for a heading target on a waypoint, whose fraction shifts with sampling density", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.headingMode = "targets";
    path.waypoints = buildWaypoints([
      { x: -3.73, y: 0.92, theta: 32 }, { x: -1.81, y: -0.31, theta: 0 }, { x: -0.28, y: 0.97, theta: -177 },
    ]);
    path.waypoints[0].rotationDirection = "cw";
    path.waypoints[1].thetaOn = false;
    path.markers = [];
    path.ranges = [];
    const geometry = PM.sample(path.waypoints, 56, true);
    const duration = (offsetM: number) => {
      path.targets = [{ f: (geometry.pts[56].s + offsetM) / geometry.length, deg: -58 }];
      return getPlanner("profiledSpline").generate({ path, robot: project.robot }).totalTimeS;
    };
    for (const offsetM of [-5e-5, 0, 2e-6, 5e-5]) expect(duration(offsetM)).toBeLessThan(duration(0.003) * 1.03);
  });

  it.each([-9e-5, -3e-5, -5e-6, 3e-5, 9e-5])("accepts the final plan when a target or Zone edge is %s m from a waypoint", (offsetM) => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.headingMode = "targets";
    path.waypoints = buildWaypoints([{ x: -3, y: 0, theta: 0 }, { x: 0, y: 1 }, { x: 3, y: 0, theta: 90 }]);
    path.waypoints[1].thetaOn = false;
    path.markers = [];
    const geometry = PM.sample(path.waypoints, 56, true);
    const near = (geometry.pts[56].s + offsetM) / geometry.length;
    const features: Array<Pick<typeof path, "targets" | "ranges">> = [
      { targets: [{ f: near, deg: 40 }], ranges: [] },
      { targets: [], ranges: [{ f0: near, f1: 0.8, anchor: "param", maxVel: 1 }] },
      { targets: [], ranges: [{ f0: 0.2, f1: near, anchor: "param", maxVel: 1 }] },
    ];
    for (const feature of features) {
      const result = optimizeFixedGeometryFinal({ path: { ...path, ...feature }, robot: project.robot });
      expect(result.optimization?.fallback).toBe(false);
      expect(result.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]);
    }
  });

  it.each(["cw", "ccw"] as const)("still plans a %s target just before a waypoint", (rotationDirection) => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.headingMode = "targets";
    path.waypoints = buildWaypoints([{ x: -3, y: 0, theta: 0 }, { x: 0, y: 1, theta: 40 }, { x: 3, y: 0, theta: 90 }]);
    path.markers = [];
    path.ranges = [];
    const geometry = PM.sample(path.waypoints, 56, true);
    path.targets = [{ f: (geometry.pts[56].s - 5e-5) / geometry.length, deg: 40, rotationDirection }];
    const result = getPlanner("profiledSpline").generate({ path, robot: project.robot });
    expect(result.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(result.totalTimeS).toBeLessThan(3.5);
  });

  it("does not mistake the curve leaving a tangent stop for a heading jump on arrival", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.headingMode = "manual";
    path.markers = [];
    path.targets = [];
    path.ranges = [];
    path.waypoints = buildWaypoints([{ x: 0, y: 0, theta: 0 }, { x: 1, y: 0, theta: 0, stop: true }, { x: 2, y: 0, theta: 60 }]);
    // Facing holds still up to the stop and turns only after it.
    const heading = (s: number) => s <= 1 ? 0 : s - 1;
    const samples = remapTiming(
      Array.from({ length: 21 }, (_, i): TrajectorySample => ({
        i, s: i / 10, f: i / 20, x: i / 10, y: 0, t: 0, headingRad: heading(i / 10), velocityMps: 0,
        accelerationMps2: 0, angularVelocityRadps: 0, curvatureInvM: 0,
      })),
      Array.from({ length: 21 }, (_, i) => Math.sqrt(4 * Math.min(i % 10, 10 - (i % 10)) / 10) * (i % 10 ? 1 : 0)),
    );
    const dense = buildDenseValidationSamples({ path, robot: project.robot }, samples, 10, 8);
    for (const sample of dense.filter((candidate) => candidate.s <= 1)) expect(sample.headingRad).toBeCloseTo(0, 9);
  });

  it.each([45, 90, 175])("turns %s degrees into a tangent segment without stopping", (jump) => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.headingMode = "manual";
    path.markers = [];
    path.targets = [];
    path.ranges = [];
    path.waypoints = buildWaypoints([{ x: -2, y: 0, theta: jump }, { x: 0, y: 0, theta: jump }, { x: 2, y: 0, theta: 0 }]);
    path.waypoints[1].segmentHeadingMode = "tangent";
    const result = getPlanner("profiledSpline").generate({ path, robot: project.robot });
    expect(result.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(Math.min(...result.samples.slice(5, -5).map((sample) => sample.velocityMps))).toBeGreaterThan(0.2);
    expect(result.totalTimeS).toBeLessThan(4);
  });

  it("does not time a robot that keeps turning through a stop as if it turned in place there", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.headingMode = "manual";
    path.markers = [];
    path.waypoints = buildWaypoints([
      { x: -3, y: 0, theta: 0 }, { x: 0, y: 0, theta: 45, stop: true }, { x: 3, y: 0, theta: 90 },
    ]);
    const timed = (theta: number) => {
      path.waypoints[1].theta = theta;
      path.waypoints[2].theta = theta * 2;
      return getPlanner("profiledSpline").generate({ path, robot: project.robot });
    };
    const turning = timed(45), straight = timed(0);
    expect(turning.stationaryActions ?? []).toEqual([]);
    expect(turning.optimization?.refinementPasses).toBe(0);
    expect(turning.totalTimeS).toBeLessThan(straight.totalTimeS * 1.05);
  });

  it("preserves an already exact heading law when inserting optimization boundaries", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.headingMode = "targets";
    path.waypoints = buildWaypoints([
      { x: 0, y: 0, theta: 0, segType: "line" },
      { x: 8, y: 0, theta: 100 },
    ]);
    path.targets = [{ f: 0.301, deg: 20 }, { f: 0.607, deg: 65 }];
    const input = { path, robot: project.robot, samplesPerSegment: 56 };
    const seed = profiledSplineOptimizationSeed(input);
    const samples = insertOptimizationBoundaries(input, seed.samples);
    for (const sample of seed.samples) {
      const actual = samples.find((candidate) => candidate.f === sample.f)!;
      expect(actual.headingRad).toBeCloseTo(sample.headingRad, 10);
    }
  });

  it("differentiates heading at the sample position on an uneven distance grid", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.waypoints = buildWaypoints([
      { x: 0, y: 0, theta: 0, segType: "line" },
      { x: 4, y: 0, theta: 0 },
    ]);
    const samples: TrajectorySample[] = [0, 0.5, 0.99, 1, 1.5, 2, 3, 4].map((s, i) => ({
      i, s, f: s / 4, x: s, y: 0, t: s,
      headingRad: 0.1 * s * s, velocityMps: 1, accelerationMps2: 0,
      angularVelocityRadps: 0.2 * s, curvatureInvM: 0,
    }));
    const state = buildCanonicalPathState(path, samples);
    for (const point of state.points.slice(2, -2)) {
      expect(point.headingDerivativeRadPerM).toBeCloseTo(0.2 * point.s, 10);
      expect(point.headingSecondDerivativeRadPerM2).toBeCloseTo(0.2, 10);
    }
  });
});
