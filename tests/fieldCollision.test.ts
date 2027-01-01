import { describe, expect, it } from "vitest";
import { fieldCollisions } from "../src/core/planners/routeSafety";
import { planPath } from "../src/core/planners/planPath";
import { fieldCollisionIssues } from "../src/core/planners/fieldCollision";
import { ACTIVE_FIELD_REFERENCE } from "../src/core/field/rebuilt2026";
import { blankPath, createStarterProject } from "../src/core/project/defaults";
import type { RobotConfig } from "../src/core/types";

const robot = { ...createStarterProject().robot, w: 0.8, l: 0.8, heightM: 0.5 } as RobotConfig;
/** A straight drive between two points, facing +x. */
function drive(from: [number, number], to: [number, number], config: RobotConfig = robot) {
  const path = blankPath("Drive");
  const point = ([x, y]: [number, number]) => ({ linked: true, thetaOn: true, theta: 0, stop: false, x, y });
  const third = { x: (to[0] - from[0]) / 3, y: (to[1] - from[1]) / 3 };
  path.waypoints = [
    { ...point(from), segType: "bezier", prevC: { x: from[0] - third.x, y: from[1] - third.y }, nextC: { x: from[0] + third.x, y: from[1] + third.y } },
    { ...point(to), prevC: { x: to[0] - third.x, y: to[1] - third.y }, nextC: { x: to[0] + third.x, y: to[1] + third.y } },
  ] as typeof path.waypoints;
  const plan = planPath({ path, robot: config, samplesPerSegment: 56 });
  return { path, plan, hits: plan.issues.filter((issue) => issue.code === "field-collision") };
}

describe("field collisions name what the robot hits", () => {
  it("names each HUB, and stays a warning on a path that can still be driven", () => {
    const blue = drive([1.5, 0], [5.5, 0]), red = drive([-1.5, 0], [-5.5, 0]);
    expect(blue.plan.status).toBe("ok");
    expect(blue.hits).toMatchObject([{ severity: "warning", obstacle: "blue HUB", message: "Robot hits the blue HUB" }]);
    expect(blue.hits[0].blockedWaypoint).toBeUndefined();
    expect(blue.hits[0].f0).toBeGreaterThan(0); expect(blue.hits[0].f1).toBeLessThan(1);
    expect(red.hits).toMatchObject([{ obstacle: "red HUB" }]);
  });

  it("reports several obstacles separately, in path order", () => {
    expect(drive([5.5, 0], [-5.5, 0]).hits.map((hit) => hit.obstacle)).toEqual(["blue HUB", "red HUB"]);
  });

  it("names the field wall and the blocks beside a TRENCH", () => {
    expect(drive([0, 0], [0, 3.9]).hits).toMatchObject([{ message: "Robot hits the field wall", blockedWaypoint: 1 }]);
    expect(drive([1.5, 2.56], [5.5, 2.56]).hits).toMatchObject([{ message: "Robot hits the blue TRENCH wall" }]);
  });

  it("says a TRENCH is too low rather than solid", () => {
    expect(drive([1.5, 3.39], [5.5, 3.39]).hits).toEqual([]);
    expect(drive([1.5, 3.39], [5.5, 3.39], { ...robot, heightM: 0.9 }).hits).toMatchObject([{ tooTall: true, message: "Robot doesn’t fit under the blue TRENCH" }]);
    expect(drive([1.5, 3.39], [5.5, 3.39], { ...robot, heightM: undefined }).hits).toMatchObject([{ message: "Robot may not fit under the blue TRENCH" }]);
  });

  it("marks the placed waypoint that no route can clear, whichever way the robot faces", () => {
    expect(drive([1.5, 0], [3.6, 0]).hits).toMatchObject([{ obstacle: "blue HUB", blockedWaypoint: 1 }]);
    // Overlaps only because of the way it faces: another heading clears it, so it is not called blocked.
    const corner = drive([1.5, 1.5], [2.6, 0], { ...robot, l: 1.2 });
    expect(corner.hits).toMatchObject([{ obstacle: "blue HUB" }]);
    expect(corner.hits[0].blockedWaypoint).toBeUndefined();
    // A waypoint an earlier search added between the ends may move, so it never blocks a new search.
    const samples = drive([1.5, 0], [5.5, 0]).plan.trajectory!.samples, ends = [{ x: 1.5, y: 0 }, { x: 3.6, y: 0 }, { x: 5.5, y: 0 }];
    expect(fieldCollisions(robot, samples, ends)).toMatchObject([{ blockedWaypoint: 1 }]);
    expect(fieldCollisions(robot, samples, ends.map((point, index) => index === 1 ? { ...point, optimizerAdded: true as const } : point))[0].blockedWaypoint).toBeUndefined();
  });

  it("checks only the field it models, and never throws for an unreadable robot", () => {
    const { path, plan } = drive([1.5, 0], [5.5, 0]), samples = plan.trajectory!.samples;
    expect(fieldCollisionIssues({ path, robot, field: ACTIVE_FIELD_REFERENCE }, samples)).toHaveLength(1);
    expect(fieldCollisionIssues({ path, robot, field: { ...ACTIVE_FIELD_REFERENCE, revision: "other" } as never }, samples)).toEqual([]);
    expect(fieldCollisionIssues({ path, robot: { ...robot, footprint: { kind: "polygon" } } as never }, samples)).toEqual([]);
  });
});
