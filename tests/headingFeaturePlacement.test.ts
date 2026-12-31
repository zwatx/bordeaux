import { describe, expect, it } from "vitest";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import { PM } from "../src/core/math/pm";
import { wrapRadians } from "../src/core/math/angles";
import { getPlanner } from "../src/core/planners";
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
});
