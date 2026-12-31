import { describe, expect, it, vi } from "vitest";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import { PM } from "../src/core/math/pm";
import { wrapRadians } from "../src/core/math/angles";
import { effectiveRanges } from "../src/core/math/pathRanges";
import { densifyRobotSamples } from "../src/core/export/robotSamples";
import { canonicalPlanningInput, getPlanner } from "../src/core/planners";
import type { PathDoc, PlannerInput, PlannerResult } from "../src/core/types";

const DEG = Math.PI / 180;

function input(waypoints: Parameters<typeof buildWaypoints>[0], changes: Partial<PathDoc> = {}): PlannerInput {
  const project = createDemoProject();
  const path = Object.assign(project.paths[0], {
    headingMode: "targets", markers: [], targets: [], ranges: [], waypoints: buildWaypoints(waypoints),
  }, changes);
  return { path, robot: project.robot };
}

function plan(planned: PlannerInput): PlannerResult {
  const result = getPlanner("profiledSpline").generate(planned);
  expect(result.diagnostics.filter((issue) => issue.severity === "error")).toEqual([]);
  return result;
}

function waypointFraction(path: PathDoc, index: number, offsetM = 0): number {
  const geometry = PM.sample(path.waypoints, 56, true);
  return PM.waypointFracs(path, geometry)[index] + offsetM / geometry.length;
}

/** Fastest average turn between two samples while driving, in degrees per second. */
function fastestTurn(result: PlannerResult): number {
  return Math.max(...result.samples.slice(1).map((sample, index) => {
    const before = result.samples[index];
    return sample.s - before.s > 1e-6 && sample.t > before.t
      ? Math.abs(wrapRadians(sample.headingRad - before.headingRad)) / (sample.t - before.t) / DEG : 0;
  }));
}

describe("heading targets and Zones", () => {
  it.each([-0.00008, 0, 0.001, 0.005])("accepts a Zone angular acceleration limit when its edge is %s m from a sample", (offsetM) => {
    const planned = input([{ x: 0, y: 0, theta: -146 }, { x: 2.2, y: -0.85, theta: 130 }]);
    const geometry = PM.sample(planned.path.waypoints, 56, true);
    const start = (geometry.pts[33].s + offsetM) / geometry.length;
    planned.path.ranges = [{ f0: start, f1: start + 0.3, anchor: "param", maxVel: 0.98, maxAngAccel: 264 }];
    expect(plan(planned).totalTimeS).toBeLessThan(2);
  });

  it("turns to a target the same way when driving backward", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 4, y: 0, theta: 40 }], { targets: [{ f: 0.513, deg: 20 }] });
    const forward = plan(planned);
    const backward = plan({ ...planned, path: { ...planned.path, driveBackward: true } });
    expect(backward.totalTimeS).toBeCloseTo(forward.totalTimeS, 3);
    const atTarget = backward.samples.find((sample) => Math.abs(sample.f - 0.513) < 1e-6)!;
    expect(wrapRadians(atTarget.headingRad - 200 * DEG)).toBeCloseTo(0, 4);
  });

  it("keeps a tank robot facing along its path when swerve targets remain in the file", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 2, y: 0.6, theta: 0 }, { x: 4, y: 0, theta: 0 }]);
    planned.robot.drive = "tank";
    const plain = plan(planned);
    const withTarget = plan({ ...planned, path: { ...planned.path, targets: [{ f: 0.3, deg: 120 }] } });
    expect(withTarget.totalTimeS).toBeCloseTo(plain.totalTimeS, 6);
  });

  it.each([-0.00005, 0, 0.00005])("arrives at a stop with the incoming heading when a target is %s m away", (offsetM) => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 1.5, y: 0, stop: true }, { x: 3.2, y: 0.6, theta: 60 }]);
    planned.path.waypoints[0].segmentHeadingMode = "tangent";
    planned.path.waypoints[1].thetaOn = false;
    planned.path.targets = [{ f: waypointFraction(planned.path, 1, offsetM), deg: 60 }];
    const result = plan(planned);
    expect(result.stationaryActions?.map((action) => action.kind)).toEqual(["turn"]);
    expect(fastestTurn(result)).toBeLessThan(planned.path.constraints.maxAngVel);
  });

  it("does not turn faster than the limit just before a stop with its own heading", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 1.5, y: 0, theta: 0, stop: true }, { x: 3.2, y: 0.6, theta: 60 }]);
    planned.path.targets = [{ f: waypointFraction(planned.path, 1, -0.0003), deg: 60 }];
    expect(fastestTurn(plan(planned))).toBeLessThan(planned.path.constraints.maxAngVel);
  });

  it("gives one heading to targets that share a position", () => {
    const planned = input([{ x: 0, y: 0, theta: 33 }, { x: 0.8, y: 0.2, theta: -102 }], {
      targets: [{ f: 0.4354, deg: 65 }, { f: 0.4354 + 1e-5, deg: -129 }],
    });
    const single = plan({ ...planned, path: { ...planned.path, targets: [{ f: 0.4354, deg: -129 }] } });
    expect(plan(planned).totalTimeS).toBeCloseTo(single.totalTimeS, 3);
  });

  it.each([
    ["the start", 0.00005, 0],
    ["the end", -0.00005, 1],
  ] as const)("keeps the heading of %s when a different target is a hair away", (_name, offsetM, end) => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 4, y: 0, theta: 0 }]);
    planned.path.targets = [{ f: waypointFraction(planned.path, end, offsetM), deg: 90 }];
    const { samples } = plan(planned);
    expect(wrapRadians(samples.at(-end)!.headingRad)).toBeCloseTo(0, 6);
  });

  it("keeps both edges of a Zone barely longer than the distance at which edges join a waypoint", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 2, y: 0, theta: 0 }, { x: 4, y: 0, theta: 90 }]);
    const start = waypointFraction(planned.path, 1, -0.00006);
    planned.path.ranges = [{ f0: start, f1: waypointFraction(planned.path, 1, 0.00006), anchor: "param", maxAngAccel: 1 }];
    // A target at the waypoint makes the planner align nearby features.
    planned.path.targets = [{ f: waypointFraction(planned.path, 1), deg: 0 }];
    const { path } = canonicalPlanningInput(planned).planningInput;
    const geometry = PM.sample(path.waypoints, 56, true);
    const [zone] = effectiveRanges(path, geometry);
    expect((zone.f1 - zone.f0) * geometry.length).toBeCloseTo(0.00012, 7);
  });

  it("refuses a path too long to sample before sampling it", () => {
    const planned = input(Array.from({ length: 5000 }, (_, i) => ({ x: i, y: 0, theta: 0 })), { targets: [{ f: 0.5, deg: 90 }] });
    const sample = vi.spyOn(PM, "sample");
    expect(() => canonicalPlanningInput(planned)).toThrow("Path requires more than 250000 trajectory samples");
    expect(sample).not.toHaveBeenCalled();
    sample.mockRestore();
  });
});

/** The largest angular acceleration between two samples of the robot file, in degrees per second squared. */
function exportedAngularAcceleration({ samples }: PlannerResult): number {
  const exported = densifyRobotSamples(samples, samples.map((sample) => sample.headingRad)).samples;
  return Math.max(...exported.slice(1).map((sample, index) => {
    const before = exported[index], duration = sample.t - before.t;
    return duration > 1e-9 ? Math.abs(sample.angularVelocityRadps - before.angularVelocityRadps) / duration / DEG : 0;
  }));
}

it("slows only a little to repair a turn that is slightly too sharp beside a stop", () => {
  const planned = input([
    { x: 1, y: 3, theta: -163 }, { x: 2.52, y: 3.74, theta: -56 }, { x: 4.07, y: 3.94, theta: -169 },
    { x: 6.61, y: 3.26, theta: 151, stop: true },
  ], { targets: [{ f: 0.966, deg: -72 }, { f: 0.628, deg: 80 }] });
  // The repair used to pull every sample beside the stop almost to a standstill, which took this path to 8.5 s.
  expect(plan(planned).totalTimeS).toBeLessThan(5);
});

describe("angular acceleration in the robot file", () => {
  // Handles a third of the leg long, so that a short path does not double back on itself.
  const straight = (lengthM: number, endHeading: number, changes: Partial<PathDoc> = {}) => {
    const planned = input([{ x: 0, y: 2, theta: 0, stop: true }, { x: lengthM, y: 2, theta: endHeading, stop: true }], changes);
    planned.path.waypoints[0].nextC = { x: lengthM / 3, y: 2 };
    planned.path.waypoints[1].prevC = { x: lengthM * 2 / 3, y: 2 };
    return planned;
  };

  it.each([
    ["a short path with a large turn", straight(0.5, 135, { headingMode: "manual" })],
    ["a target just after the start", straight(4, 0, { targets: [{ f: 0.0003 / 4, deg: 90 }] })],
    ["a short path that doubles back", input([{ x: 0, y: 2, theta: 0, stop: true }, { x: 0.5, y: 2, theta: 135, stop: true }], { headingMode: "manual" })],
  ])("stays within the limit on %s", (_name, planned) => {
    expect(exportedAngularAcceleration(plan(planned))).toBeLessThanOrEqual(planned.path.constraints.maxAngAccel * 1.02);
  });
});
