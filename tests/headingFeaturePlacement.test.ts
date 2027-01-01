import { describe, expect, it, vi } from "vitest";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import { PM } from "../src/core/math/pm";
import { wrapRadians } from "../src/core/math/angles";
import { effectiveRanges } from "../src/core/math/pathRanges";
import { densifyRobotSamples } from "../src/core/export/robotSamples";
import { canonicalPlanningInput, getPlanner } from "../src/core/planners";
import { addAngularLimitDiagnostics } from "../src/core/planners/angularConstraints";
import { validateOptimizedTrajectory } from "../src/core/planners/trajectoryValidation";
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

/** The samples of the robot file, which follow the planned ones at most 20 ms apart. */
const exportedSamples = ({ samples }: PlannerResult) => densifyRobotSamples(samples, samples.map((sample) => sample.headingRad)).samples;

function expectExportedTurnsWithinLimits(planned: PlannerInput) {
  const exported = exportedSamples(plan(planned));
  const { maxAngVel, maxAngAccel } = planned.path.constraints;
  exported.slice(1).forEach((sample, index) => {
    const previous = exported[index], durationS = sample.t - previous.t;
    expect(Math.abs(sample.angularVelocityRadps) / DEG).toBeLessThan(maxAngVel * 1.02);
    if (durationS > 1e-6) expect(Math.abs(sample.angularVelocityRadps - previous.angularVelocityRadps) / DEG / durationS).toBeLessThan(maxAngAccel * 1.03);
  });
}

function waypointAnchors(path: PathDoc, f0: number, f1: number) {
  const fractions = PM.waypointFracs(path, PM.sample(path.waypoints, 56, true));
  const [start, end] = [f0, f1].map((fraction) => {
    const waypoint = fraction < fractions[1] ? 0 : 1;
    return [waypoint, (fraction - fractions[waypoint]) / (fractions[waypoint + 1] - fractions[waypoint])];
  });
  return { w0: start[0], t0: start[1], w1: end[0], t1: end[1] };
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

  it("starts turning before a waypoint whose target differs from the path direction", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 2.5, y: 0, theta: 0 }, { x: 5, y: 0, theta: 90 }]);
    planned.path.waypoints[1].thetaOn = false;
    planned.path.waypoints[0].segmentHeadingMode = "tangent";
    planned.path.targets = [{ f: 0.5, deg: 90 }];
    // Turning only at the waypoint takes 8 s.
    expect(plan(planned).totalTimeS).toBeLessThan(4);
  });

  it("does not spin past a target when the next one turns back right after it", () => {
    const planned = input([{ x: -2, y: 0, theta: 0 }, { x: 0, y: 0, theta: 0 }, { x: 2, y: 0, theta: 0 }]);
    planned.path.waypoints[0].segmentHeadingMode = "tangent";
    planned.path.waypoints[1].thetaOn = false;
    planned.path.targets = [{ f: 0.5, deg: 90 }, { f: 0.505, deg: 0 }];
    const headings = plan(planned).samples.map((sample) => sample.headingRad / DEG);
    expect(Math.max(...headings)).toBeLessThan(100);
    expect(Math.min(...headings)).toBeGreaterThan(-10);
  });

  it("turns over a distance into a tangent-facing segment that leaves in another direction", () => {
    const planned = input([{ x: -2, y: 0, theta: 0 }, { x: 0, y: 0, theta: 0 }, { x: 0, y: 2, theta: 0 }], { headingMode: "manual" });
    planned.path.waypoints.forEach((waypoint) => { waypoint.segType = "line"; });
    planned.path.waypoints[1].segmentHeadingMode = "tangent";
    // Turning 90 degrees between two samples takes 7.4 s.
    expect(plan(planned).totalTimeS).toBeLessThan(4);
  });

  it.each([undefined, 60])("keeps the exported turn within the limits on arrival at a stop (turn limit %s)", (maxAngVel) => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 2, y: 0, theta: 0, stop: true }, { x: 2, y: 2, theta: 0 }]);
    planned.path.waypoints.forEach((waypoint) => { waypoint.segType = "line"; });
    Object.assign(planned.path.waypoints[1], { thetaOn: true, segmentHeadingMode: "tangent" });
    planned.path.targets = [{ f: 0.49975, deg: 60 }];
    if (maxAngVel) planned.path.constraints.maxAngVel = maxAngVel;
    expectExportedTurnsWithinLimits(planned);
  });

  it("keeps the exported turn within the limits when leaving a turn in place that ends a degree off the path", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 2, y: 0, theta: 0, stop: true }, { x: 2, y: 0.5, theta: 90 }], { headingMode: "tangent" });
    planned.path.waypoints.forEach((waypoint) => { waypoint.segType = "line"; });
    planned.path.waypoints[1].turnInPlace = { headingDeg: 89, direction: "shortest" };
    expectExportedTurnsWithinLimits(planned);
  });

  it("does not swing the exported heading away from the plan before a sudden turn", () => {
    const planned = input([{ x: -3, y: 0, theta: 0 }, { x: 0, y: 0.5, theta: 0 }, { x: 3, y: 0, theta: 0 }]);
    planned.path.waypoints[1].thetaOn = true;
    planned.path.targets = [{ f: waypointFraction(planned.path, 1, 0.01), deg: 90 }];
    // Every planned heading lies between 0 and 90 degrees. The robot file used to turn 60 degrees the other way first.
    const headings = exportedSamples(plan(planned)).map((sample) => sample.headingRad / DEG);
    expect(Math.min(...headings)).toBeGreaterThan(-1.5);
    expect(Math.max(...headings)).toBeLessThan(91.5);
  });

  it("turns to a target at a stop before turning to the next one", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 2, y: 0, stop: true }, { x: 4, y: 0, theta: 0 }], { targets: [{ f: 0.5, deg: 90 }, { f: 0.75, deg: 0 }] });
    planned.path.waypoints.forEach((waypoint) => { waypoint.segType = "line"; });
    planned.path.waypoints[0].segmentHeadingMode = "tangent";
    planned.path.waypoints[1].thetaOn = false;
    const { samples } = plan(planned);
    expect(Math.max(...samples.map((sample) => sample.headingRad / DEG))).toBeCloseTo(90, 0);
    expect(samples.at(-1)!.headingRad).toBeCloseTo(0, 6);
  });

  it("joins a Zone edge saved a hair past a waypoint to that waypoint", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 2, y: 0, theta: 70 }, { x: 4, y: 0, theta: 180 }]);
    planned.path.waypoints[1].thetaOn = true;
    const timeWith = (t0: number) => plan({ ...planned, path: { ...planned.path,
      ranges: [{ f0: 0.5, f1: 0.85, anchor: "wp", w0: 1, t0, w1: 1, t1: 0.7, maxAngAccel: 80 }] } }).totalTimeS;
    expect(timeWith(0.0000125)).toBeCloseTo(timeWith(0), 3);
  });

  it("plans a Zone saved as distances like the same one saved as fractions", () => {
    const planned = input([
      { x: 0, y: 0, theta: 40, prevC: { x: -0.3748170285326545, y: -0.46852128566581813 }, nextC: { x: 0.3748170285326545, y: 0.46852128566581813 } },
      { x: 1.2, y: 1.5, theta: -60, prevC: { x: 0.10799999999999987, y: 1.444 }, nextC: { x: 2.292, y: 1.556 } },
      { x: 3.9, y: 0.2, theta: -130, prevC: { x: 3.1439999999999997, y: 0.5640000000000001 }, nextC: { x: 4.656, y: -0.16400000000000003 } },
    ]);
    const { length } = PM.sample(planned.path.waypoints, 56, true);
    const [f0, f1] = [0.47, 0.74];
    const timeWith = (anchor: "dist" | "wp") => plan({ ...planned, path: { ...planned.path,
      ranges: [anchor === "dist"
        ? { f0, f1, d0: f0 * length, d1: f1 * length, anchor, maxAngAccel: 170 }
        : { f0, f1, ...waypointAnchors(planned.path, f0, f1), anchor, maxAngAccel: 170 }],
    } }).totalTimeS;
    expect(timeWith("dist")).toBeCloseTo(timeWith("wp"), 3);
  });

  it("reports a turn that enters a Zone faster than the Zone allows", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 4, y: 0, theta: 90 }]);
    const result = plan(planned);
    // Turns fastest where the Zone starts and has stopped turning at the Zone's next sample.
    const samples = [0, 1, 0].map((angularVelocityRadps, index) => ({ ...result.samples[0], f: index / 2, s: index * 2, t: index, angularVelocityRadps }));
    const errorsWith = (maxAngVel: number) => {
      const path = { ...planned.path, ranges: [{ f0: 0.5, f1: 1, anchor: "param" as const, maxAngVel }] };
      return addAngularLimitDiagnostics(path, { ...result, samples, waypointSampleIndices: undefined }).diagnostics.filter((issue) => issue.severity === "error");
    };
    expect(errorsWith(40)).toHaveLength(1);
    expect(errorsWith(60)).toEqual([]);
  });

  it("rejects samples that turn too fast on arrival at a stop with an automatic turn", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 1.5, y: 0, stop: true }, { x: 3.2, y: 0, theta: 60 }]);
    planned.path.waypoints[0].segmentHeadingMode = "tangent";
    planned.path.waypoints[1].thetaOn = false;
    // The validator checks the driven samples, before the turn is inserted at the stop.
    const driven = plan(planned).samples.filter((sample, index, all) => index === 0 || sample.s > all[index - 1].s);
    const arrival = driven.findIndex((sample) => Math.abs(sample.s - 1.5) < 1e-6);
    const violations = (samples: PlannerResult["samples"]) => validateOptimizedTrajectory(canonicalPlanningInput(planned).planningInput, samples, { angularKinematics: "sample" })
      .violations.filter((violation) => violation.message.startsWith("Angular velocity arriving at a stop"));
    expect(violations(driven)).toEqual([]);
    const jump = driven.map((sample, index) => index === arrival ? { ...sample, headingRad: sample.headingRad + 90 * DEG } : sample);
    expect(violations(jump)).toHaveLength(1);
  });

  it("rejects an exported turn that peaks above the limit between two samples", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 4, y: 0, theta: 90 }]);
    planned.path.constraints.maxAngAccel = 1e5;
    const { samples } = plan(planned);
    const middle = Math.floor(samples.length / 2);
    // Both ends turn slowly, so the whole turn between them has to peak at 1.5 times its average.
    const uneven = samples.map((sample, index) => ({ ...sample, t: sample.t + (index > middle ? 0.2 : 0),
      headingRad: index > middle ? 0.8 * planned.path.constraints.maxAngVel * DEG * 0.2 : 0, angularVelocityRadps: 0 }));
    const messages = validateOptimizedTrajectory(canonicalPlanningInput(planned).planningInput, uneven, { angularKinematics: "sample", exportedTurns: true })
      .violations.map((violation) => violation.message.split(" is ")[0]);
    expect(messages).toContain("Exported angular velocity");
  });

  it("keeps the previewed heading near the target when a law starts just before it", () => {
    const planned = input([{ x: 0, y: 0, theta: 0 }, { x: 2.5, y: 0, theta: 0 }, { x: 5, y: 0, theta: 90 }]);
    planned.path.waypoints[1].thetaOn = false;
    planned.path.waypoints[0].segmentHeadingMode = "tangent";
    planned.path.targets = [{ f: 0.500005, deg: 90 }];
    // The draft preview derives headings without aligning the target first.
    const { metrics } = PM.derivePath(planned.path, planned.robot, 32);
    for (const heading of metrics.head!) {
      expect(heading / DEG).toBeGreaterThan(-5);
      expect(heading / DEG).toBeLessThan(95);
    }
  });

  it.each([32, 56, 112])("turns in place at a sharp corner that a curve in the same direction follows (%i samples)", (samplesPerSegment) => {
    const planned = input([{ x: -2, y: 1, theta: 0 }, { x: 0, y: 1, theta: 0, stop: true }, { x: 1.5, y: 3, theta: 0 }], { headingMode: "tangent" });
    const [, corner, end] = planned.path.waypoints;
    corner.prevC = { x: -1, y: 1 };
    corner.nextC = { x: 0.2 * Math.cos(2 * DEG), y: 1 + 0.2 * Math.sin(2 * DEG) };
    end.prevC = { x: 0.2, y: 2.2 };
    expect(plan({ ...planned, samplesPerSegment }).stationaryActions?.map((action) => action.kind)).toEqual(["turn"]);
    // Without the corner, the same curve is driven from the stop.
    corner.nextC = { x: 0.2, y: 1 };
    expect(plan({ ...planned, samplesPerSegment }).stationaryActions ?? []).toEqual([]);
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
