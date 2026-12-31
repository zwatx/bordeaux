import { describe, expect, it } from "vitest";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import type { PathDoc } from "../src/core/types";
import { facingOffsetDeg, removeWaypoint, reorderWaypoint, reversePath } from "../src/renderer/lib/pathEditing";
// @ts-expect-error Intentional renderer JS API.
import { stepFraction, tAtF } from "../src/renderer/components/pathTimelineModel";

/** Three stopped waypoints; those listed also turn in place. */
function path(turns: number[]): PathDoc {
  const doc = createDemoProject().paths[0];
  doc.waypoints = buildWaypoints([{ x: 1, y: 2, theta: 0 }, { x: 4, y: 2, theta: 0 }, { x: 6, y: 4, theta: 0 }]);
  doc.ranges = []; doc.targets = []; doc.markers = [];
  for (const index of turns) Object.assign(doc.waypoints[index], { stop: true, turnInPlace: { headingDeg: 90, direction: "clockwise" } });
  return doc;
}
const turning = (doc: PathDoc) => doc.waypoints.map((waypoint) => Boolean(waypoint.turnInPlace));

describe("turns in place when the first waypoint changes", () => {
  it("drops only the turn that becomes the start, where it would block export unseen", () => {
    const reversed = reversePath(path([1, 2]));
    expect(turning(reversed)).toEqual([false, true, false]);
    expect(reversed.waypoints[1].turnInPlace?.direction).toBe("counterclockwise");
    expect(turning(reorderWaypoint(path([1, 2]), 1, 0))).toEqual([false, false, true]);
    expect(turning(removeWaypoint(path([1, 2]), 0))).toEqual([false, true]);
  });
});

describe("robot facing on a path driven backward", () => {
  it("turns the start and end around, and leaves other waypoints and forward paths alone", () => {
    const doc = path([]);
    expect([0, 1, 2].map((index) => facingOffsetDeg(doc, index))).toEqual([0, 0, 0]);
    doc.driveBackward = true;
    expect([0, 1, 2].map((index) => facingOffsetDeg(doc, index))).toEqual([180, 0, 180]);
  });
});

describe("stepping a command in time", () => {
  // Creeps up to half way by 1 s, waits until 3 s, and finishes at 4 s.
  const tl = { points: [{ t: 0, f: 0 }, { t: 0.99, f: 0.4999 }, { t: 1, f: 0.5 }, { t: 3, f: 0.5 }, { t: 4, f: 1 }] };
  it("passes a stop's wait with every press forward, even from just before the stop", () => {
    expect(stepFraction(tl, 0.5, 0.5)).toBeCloseTo(0.75, 9);
    expect(stepFraction(tl, 0.49995, 0.5)).toBeCloseTo(0.75, 9);
    expect(stepFraction(tl, 0.5, 0.05)).toBeCloseTo(0.525, 9);
  });
  it("stops at the stop on the way in, from either side, and stays within the path", () => {
    expect(stepFraction(tl, 0.4, 0.5)).toBe(0.5);
    expect(stepFraction(tl, 0.6, -0.5)).toBe(0.5);
    expect(tAtF(tl, stepFraction(tl, 0.5, -0.5))).toBeCloseTo(0.5, 9);
    expect(stepFraction(tl, 1, 0.5)).toBe(1);
    expect(stepFraction(tl, 0, -0.5)).toBe(0);
  });
});
