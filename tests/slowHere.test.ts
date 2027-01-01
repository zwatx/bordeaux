import { describe, expect, it } from "vitest";
import { planPath } from "../src/core/planners/planPath";
import { findSlowZone } from "../src/core/planners/slowHere";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import type { PathDoc } from "../src/core/types";
// @ts-expect-error The renderer module is intentional JavaScript.
import { plainProblem, slowAdvice } from "../src/renderer/components/planProblems";

/** A path in field coordinates whose first problem offers a speed fix. */
function problem(points: Array<[x: number, y: number]>, patch: Partial<PathDoc> = {}) {
  const { robot, field, paths: [base] } = createDemoProject();
  const path: PathDoc = { ...base, waypoints: buildWaypoints(points.map(([x, y]) => ({ x, y }))), ...patch };
  const input = { path, robot, field }, { issues } = planPath(input);
  const issue = issues.find((candidate) => plainProblem(candidate).fixable);
  if (!issue) throw new Error("No speed problem: " + issues.map((candidate) => candidate.code).join());
  return { input, issue, issues };
}
const withSlowZone = (input: ReturnType<typeof problem>["input"], f0: number, f1: number, maxVel: number) =>
  planPath({ ...input, path: { ...input.path, ranges: [...(input.path.ranges ?? []), { anchor: "param", f0, f1, maxVel, name: "Slow" }] } }).issues;

// A tangent-heading path whose tight second bend turns the robot faster than it can at the speed it arrives with.
const FIXABLE: Partial<PathDoc> = { headingMode: "tangent", startVel: 2.28, constraints: { ...createDemoProject().paths[0].constraints, maxCentripetalAccel: 1.46 },
  waypoints: [[5.83, -2.94, 68.36, 5.99, -2.12], [5.94, 0.75, -175.24, 5.99, 1.17], [7.23, 2.81, -59.96, 7.67, 3.12], [6.91, 2.44, -140.18, 7.16, 2.66]].map(([x, y, theta, nx, ny]) => ({
    ...createDemoProject().paths[0].waypoints[0], x, y, theta, prevC: { x: 2 * x - nx, y: 2 * y - ny }, nextC: { x: nx, y: ny } })) };

describe("Slow here", () => {
  it("names the exit speed when the robot has no room to reach it, which slowing down can't fix", () => {
    const { input, issue } = problem([[7.37, 1.53], [7.07, 1.53]], { goalVel: 4 });
    expect(issue.code).toBe("unreachable-acceleration");
    // What the action used to add: 0.7 of the speed there. The problem stays.
    expect(withSlowZone(input, issue.f0 - 0.03, issue.f1 + 0.03, 2.7).map(({ code }) => code)).toContain(issue.code);
    expect(findSlowZone(input, issue)).toEqual({ cause: "exit" });
    expect(slowAdvice("exit")).toBe("Slowing down here won’t fix this. Lower the exit speed.");
  });

  it("names the entry speed instead of adding a zone that would silently override it", () => {
    const waypoints = buildWaypoints([{ x: 7.37, y: 1.53 }, { x: 7.07, y: 1.53, stop: true }, { x: 5.87, y: 1.53 }]);
    const { input, issue } = problem([], { waypoints, startVel: 4 });
    expect(issue.f0).toBe(0);
    // A zone over the start does clear the problem, but only by changing the speed the path was given to start at.
    expect(withSlowZone(input, 0, issue.f1, 1.4)).toEqual([]);
    expect(findSlowZone(input, issue)).toEqual({ cause: "entry" });
    expect(input.path.startVel).toBe(4);
  });

  it("names only the exit speed when matching the entry speed is enough, though there is no room to stop", () => {
    // Half a meter of straight line: 3 m/s can't reach 4 m/s, and can't stop either.
    const { robot, field, paths: [base] } = createDemoProject();
    const waypoints = buildWaypoints([{ x: 7.37, y: 1.53, segType: "line" }, { x: 6.87, y: 1.53 }]);
    const input = { path: { ...base, waypoints, startVel: 3, goalVel: 4 }, robot, field }, [issue] = planPath(input).issues;
    expect(planPath({ ...input, path: { ...input.path, goalVel: 3 } }).issues).toEqual([]);
    expect(planPath({ ...input, path: { ...input.path, goalVel: 0 } }).issues).not.toEqual([]);
    expect(findSlowZone(input, issue)).toEqual({ cause: "exit" });
  });

  it("offers only a zone that clears the problem and brings no new one", () => {
    const { input, issue, issues } = problem([], FIXABLE);
    const result = findSlowZone(input, issue);
    if (!("zone" in result)) throw new Error("No zone: " + result.cause);
    const { f0, f1, maxVel } = result.zone, after = withSlowZone(input, f0, f1, maxVel);
    expect(f0).toBeLessThanOrEqual(issue.f0); expect(f1).toBeGreaterThanOrEqual(issue.f1);
    expect(after.filter((candidate) => candidate.code === issue.code && candidate.f0 <= f1 && candidate.f1 >= f0)).toEqual([]);
    expect(after.length).toBeLessThan(issues.length);
  });
});
