import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planningRobotForPath } from "../src/core/commandLoads";
import { autoHandles, pairedAutoHandleLength, sample } from "../src/core/math/geometry";
import { getPlanner } from "../src/core/planners";
import { planPath } from "../src/core/planners/planPath";
import { optimizeRouteFinal } from "../src/core/planners/routeFinal";
import {
  blankPath,
  buildWaypoints,
  createDemoProject,
  createStarterProject,
  DEFAULT_CONSTRAINTS,
  defaultPathConstraints,
  defaultRobot,
  newRobot,
} from "../src/core/project/defaults";
import { encodeProjectFile } from "../src/core/project/fileFormat";
import { normalizeProject, normalizeWaypoints } from "../src/core/project/normalize";
import { limitsAboveRobot } from "../src/core/project/pathLimits";
import { validateProject } from "../src/core/validation";
import {
  DEFAULT_ANGULAR_ACCEL_CAP_DEGPS2,
  DEFAULT_ANGULAR_SPEED_CAP_DEGPS,
  DEFAULT_LIMIT_SCALE,
  effectivePathConstraints,
  FOLLOWABLE_LIMITS,
  physicalPlannerInput,
  robotHardLimits,
  robotLimitCeilings,
  setFollowAllRobotMax,
  setFollowRobotMax,
} from "../src/core/robotLimits";
import { blankProject } from "../src/renderer/lib/editorProject";
import { appendWaypointToPath, duplicateWaypoint, reorderWaypoint } from "../src/renderer/lib/pathEditing";
// @ts-expect-error Intentional renderer JS API.
import { PM as RendererPM } from "../src/renderer/lib/pathMath";
import type { BordeauxProject, PathConstraints, PathDoc, RobotConfig, Waypoint } from "../src/core/types";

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

function boundingOvershoot(waypoints: readonly Waypoint[], pts: readonly { x: number; y: number }[]): number {
  const minX = Math.min(...waypoints.map((w) => w.x));
  const maxX = Math.max(...waypoints.map((w) => w.x));
  const minY = Math.min(...waypoints.map((w) => w.y));
  const maxY = Math.max(...waypoints.map((w) => w.y));
  let worst = 0;
  for (const p of pts) {
    worst = Math.max(worst, minX - p.x, p.x - maxX, minY - p.y, p.y - maxY);
  }
  return worst;
}

function hasSelfIntersection(pts: readonly { x: number; y: number }[]): boolean {
  const ccw = (a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }) =>
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  for (let i = 0; i < pts.length - 3; i++) {
    for (let j = i + 2; j < pts.length - 1; j++) {
      const a = pts[i], b = pts[i + 1], c = pts[j], d = pts[j + 1];
      const d1 = ccw(a, b, c), d2 = ccw(a, b, d), d3 = ccw(c, d, a), d4 = ccw(c, d, b);
      if (((d1 > 1e-12 && d2 < -1e-12) || (d1 < -1e-12 && d2 > 1e-12))
        && ((d3 > 1e-12 && d4 < -1e-12) || (d3 < -1e-12 && d4 > 1e-12))) {
        return true;
      }
    }
  }
  return false;
}

function chordLength(waypoints: readonly { x: number; y: number }[]): number {
  let total = 0;
  for (let i = 1; i < waypoints.length; i++) {
    total += Math.hypot(waypoints[i].x - waypoints[i - 1].x, waypoints[i].y - waypoints[i - 1].y);
  }
  return total;
}

describe("short-leg auto handles and uneven neighboring legs", () => {
  it.each([0.05, 0.2, 0.5])("keeps straight %s m legs monotonic with zero overshoot and valid plans", (legM) => {
    const waypoints = buildWaypoints([
      { x: 2, y: 4, theta: 0, segType: "bezier" },
      { x: 2 + legM, y: 4, theta: 0, segType: "bezier" },
      { x: 2 + legM * 2, y: 4, theta: 0 },
    ]);
    const sampled = sample(waypoints, 56);
    expect(sampled.length).toBeCloseTo(legM * 2, 3);
    expect(boundingOvershoot(waypoints, sampled.pts)).toBeLessThan(1e-6);
    for (let i = 1; i < sampled.pts.length; i++) {
      expect(sampled.pts[i].x).toBeGreaterThanOrEqual(sampled.pts[i - 1].x - 1e-9);
    }

    const robot = electricalSwerveRobot();
    for (const headingMode of ["targets", "tangent"] as const) {
      const path = { ...blankPath("Short", robot), waypoints, headingMode };
      const planned = planPath({ path, robot });
      expect(planned.status).toBe("ok");
      expect(planned.trajectory!.totalTimeS).toBeGreaterThan(0);
    }
  });

  it("avoids hairpin loops on short L-turns, duplicate waypoints, and tiny legs", () => {
    const shortL = buildWaypoints([
      { x: 2, y: 2, segType: "bezier" },
      { x: 2.3, y: 2, segType: "bezier" },
      { x: 2.3, y: 2.3 },
    ]);
    const shortLSampled = sample(shortL, 56);
    expect(boundingOvershoot(shortL, shortLSampled.pts)).toBeLessThan(0.05);
    expect(shortLSampled.length / chordLength(shortL)).toBeLessThan(1.05);

    const dup = buildWaypoints([
      { x: 2, y: 2, segType: "bezier" },
      { x: 2, y: 2, segType: "bezier" },
      { x: 3.5, y: 2 },
    ]);
    const dupSampled = sample(dup, 56);
    expect(boundingOvershoot(dup, dupSampled.pts)).toBeLessThan(1e-6);
    expect(dupSampled.length).toBeCloseTo(1.5, 3);

    const tiny = buildWaypoints([
      { x: 2, y: 2, segType: "bezier" },
      { x: 2 + 1e-6, y: 2, segType: "bezier" },
      { x: 3, y: 2 },
    ]);
    const tinySampled = sample(tiny, 56);
    expect(tinySampled.pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    expect(boundingOvershoot(tiny, tinySampled.pts)).toBeLessThan(1e-4);
  });

  it("keeps uneven neighboring legs and Z-steps bounded with geometric-mean interior handles", () => {
    const cases: Array<{ name: string; pts: Array<{ x: number; y: number }>; maxOvershoot: number; maxRatio: number }> = [
      {
        name: "uneven 0.2 m + 2.2 m L-turn",
        pts: [{ x: 1, y: 1 }, { x: 1.2, y: 1 }, { x: 1.2, y: 3.2 }],
        maxOvershoot: 0.05,
        maxRatio: 1.05,
      },
      {
        name: "sharp 0.05 m + 1.2 m L-turn",
        pts: [{ x: 1, y: 1 }, { x: 1.05, y: 1 }, { x: 1.05, y: 2.2 }],
        maxOvershoot: 0.03,
        maxRatio: 1.03,
      },
      {
        name: "Z-step with short 0.15 m middle leg",
        pts: [{ x: 1, y: 1 }, { x: 3, y: 1 }, { x: 3, y: 1.15 }, { x: 5, y: 1.15 }],
        maxOvershoot: 0.03,
        maxRatio: 1.02,
      },
    ];

    for (const testCase of cases) {
      const waypoints = buildWaypoints(testCase.pts.map((pt, idx) => idx < testCase.pts.length - 1 ? { ...pt, segType: "bezier" } : pt));
      const sampled = sample(waypoints, 56);
      expect(boundingOvershoot(waypoints, sampled.pts), testCase.name).toBeLessThan(testCase.maxOvershoot);
      expect(sampled.length / chordLength(waypoints), testCase.name).toBeLessThan(testCase.maxRatio);

      for (let i = 1; i < waypoints.length - 1; i++) {
        const w = waypoints[i], prev = waypoints[i - 1], next = waypoints[i + 1];
        const prevLeg = Math.hypot(w.x - prev.x, w.y - prev.y);
        const nextLeg = Math.hypot(next.x - w.x, next.y - w.y);
        const prevLen = Math.hypot(w.x - w.prevC.x, w.y - w.prevC.y);
        const nextLen = Math.hypot(w.nextC.x - w.x, w.nextC.y - w.y);
        expect(prevLen, `${testCase.name} wp ${i} prev cap`).toBeLessThanOrEqual(prevLeg * 0.3 + 1e-9);
        expect(nextLen, `${testCase.name} wp ${i} next cap`).toBeLessThanOrEqual(nextLeg * 0.3 + 1e-9);
        if (prevLeg > nextLeg) expect(prevLen / nextLen, `${testCase.name} wp ${i}`).toBeLessThanOrEqual(Math.sqrt(prevLeg / nextLeg) + 1e-9);
        else expect(nextLen / prevLen, `${testCase.name} wp ${i}`).toBeLessThanOrEqual(Math.sqrt(nextLeg / prevLeg) + 1e-9);
      }
    }
  });

  it("prevents self-intersection and reversal on extreme long-bend-into-short-leg auto paths", () => {
    const forwardPts = [{ x: 0, y: -4 }, { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: -0.05 }];
    const reversePts = [...forwardPts].reverse();
    const builtFwd = buildWaypoints(forwardPts.map((pt, idx) => idx < 3 ? { ...pt, segType: "bezier" } : pt));
    const builtRev = buildWaypoints(reversePts.map((pt, idx) => idx < 3 ? { ...pt, segType: "bezier" } : pt));
    const appendedFwd = { ...blankPath("Append F1"), waypoints: [] as Waypoint[] };
    for (const pt of forwardPts) appendWaypointToPath(appendedFwd, pt);

    for (const [label, wps, shortSeg] of [
      ["build forward", builtFwd, 2],
      ["build reverse", builtRev, 0],
      ["append forward", appendedFwd.waypoints, 2],
    ] as const) {
      for (const perSeg of [56, 256, 1024]) {
        const sampled = sample(wps, perSeg, true);
        const a = wps[shortSeg], b = wps[shortSeg + 1];
        const dx = b.x - a.x, dy = b.y - a.y, chord = Math.hypot(dx, dy);
        const ux = dx / chord, uy = dy / chord;
        const i0 = sampled.wpIdx![shortSeg], i1 = sampled.wpIdx![shortSeg + 1];
        const segPts = sampled.pts.slice(i0, i1 + 1);
        const segLen = sampled.pts[i1].s - sampled.pts[i0].s;
        let maxLat = 0, prevProj = -Infinity, reversed = false;
        for (const p of segPts) {
          const rx = p.x - a.x, ry = p.y - a.y;
          const proj = rx * ux + ry * uy;
          maxLat = Math.max(maxLat, Math.abs(rx * uy - ry * ux));
          if (proj < prevProj - 1e-5) reversed = true;
          prevProj = proj;
        }
        expect(segLen, `${label} @ ${perSeg} length`).toBeLessThan(0.065);
        expect(maxLat, `${label} @ ${perSeg} lateral`).toBeLessThan(0.01);
        expect(reversed, `${label} @ ${perSeg} reversed`).toBe(false);
        expect(hasSelfIntersection(segPts), `${label} @ ${perSeg} self-intersection`).toBe(false);
      }
    }
  });

  it("avoids PR #193 single-authored-handle reversals and post-normalize curvature blowups", () => {
    // Collinear single-authored handle extending beyond the short incoming leg must not reverse it.
    const single = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 1, y: 0, segType: "bezier", nextC: { x: 2.5, y: 0 } },
      { x: 3, y: 0 },
    ]);
    expect(single[1].prevC.x).toBeGreaterThan(0);
    expect(single[1].prevC.x).toBeLessThan(1);
    const singleSampled = sample(single, 56);
    expect(boundingOvershoot(single, singleSampled.pts)).toBeLessThan(1e-6);
    for (let i = 1; i < singleSampled.pts.length; i++) {
      expect(singleSampled.pts[i].x).toBeGreaterThanOrEqual(singleSampled.pts[i - 1].x - 1e-9);
    }

    // Perpendicular single-authored handle (even with corner:true) must stay bounded after normalizeWaypoints.
    const cornerCases: Array<{ waypoints: Waypoint[]; maxRatio: number }> = [
      {
        waypoints: buildWaypoints([
          { x: 0, y: 0, segType: "bezier" },
          { x: 2.2, y: 0, corner: true, segType: "bezier", nextC: { x: 2.2, y: 0.5 } },
          { x: 2.4, y: 0 },
        ]),
        maxRatio: 1.35,
      },
      {
        // A user-authored 0.5 m perpendicular handle on a 0.2 m leg naturally arcs ~1.35 m over an 0.8 m chord (~1.69x),
        // whereas asymmetric curvature smoothing blew this case up past 4x.
        waypoints: buildWaypoints([
          { x: 0, y: 0, segType: "bezier" },
          { x: 0.6, y: 0, corner: true, segType: "bezier", nextC: { x: 0.6, y: 0.5 } },
          { x: 0.8, y: 0 },
        ]),
        maxRatio: 1.8,
      },
      {
        waypoints: buildWaypoints([
          { x: 0, y: 0, segType: "bezier" },
          { x: 2.2, y: 0, segType: "bezier", nextC: { x: 2.2, y: 0.05 } },
          { x: 2.4, y: 0 },
        ]),
        maxRatio: 1.35,
      },
    ];

    for (const { waypoints, maxRatio } of cornerCases) {
      const normalized = normalizeWaypoints(structuredClone(waypoints)) as Waypoint[];
      const sampled = sample(normalized, 56);
      expect(boundingOvershoot(normalized, sampled.pts)).toBeLessThan(0.3);
      expect(sampled.length / chordLength(normalized)).toBeLessThan(maxRatio);
    }
  });

  it("bounds single-authored handles against neighboring control curvature in both directions", () => {
    const forward = buildWaypoints([
      { x: 0, y: -2, segType: "bezier" },
      { x: 0, y: 0, segType: "bezier" },
      { x: 0.05, y: 0, corner: true, segType: "bezier", nextC: { x: 1.55, y: 0 } },
      { x: 5, y: 0 },
    ]);
    const reverse = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 4.95, y: 0, corner: true, segType: "bezier", prevC: { x: 3.45, y: 0 } },
      { x: 5, y: 0, segType: "bezier" },
      { x: 5, y: -2 },
    ]);

    for (const [label, wps, longSeg, shortSeg] of [["forward", forward, 2, 1], ["reverse", reverse, 0, 1]] as const) {
      const normalized = normalizeWaypoints(structuredClone(wps)) as Waypoint[];
      const demo = createDemoProject();
      const path = { ...blankPath(label), waypoints: normalized };
      const project = { ...demo, paths: [path], editor: { ...demo.editor, activePathId: path.id } };
      expect(validateProject(project).ok, label).toBe(true);
      const sampled = sample(normalized, 56, true);
      const i0 = sampled.wpIdx![longSeg], i1 = sampled.wpIdx![longSeg + 1];
      const segPts = sampled.pts.slice(i0, i1 + 1);
      const maxLateral = Math.max(...segPts.map((p) => Math.abs(p.y)));
      const segLen = sampled.pts[i1].s - sampled.pts[i0].s;
      expect(maxLateral, `${label} lateral excursion`).toBeLessThan(0.15);
      expect(segLen, `${label} long leg length`).toBeLessThan(5.05);
      const s0 = sampled.wpIdx![shortSeg], s1 = sampled.wpIdx![shortSeg + 1];
      expect(sampled.pts[s1].s - sampled.pts[s0].s, `${label} 5 cm middle leg`).toBeLessThan(0.06);
      expect(sampled.length / chordLength(normalized), `${label} total ratio`).toBeLessThan(1.03);
    }

    // Long authored handle into a short perpendicular leg must stay capped at 30% of the short leg.
    const longAuthFwd = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 4, y: 0, segType: "bezier", prevC: { x: 2.5, y: 0 } },
      { x: 4, y: 0.05 },
    ]);
    const longAuthRev = buildWaypoints([
      { x: 4, y: 0.05, segType: "bezier" },
      { x: 4, y: 0, segType: "bezier", nextC: { x: 2.5, y: 0 } },
      { x: 0, y: 0 },
    ]);
    for (const [label, wps, shortSeg, longSeg] of [
      ["long-auth forward", longAuthFwd, 1, 0],
      ["long-auth reverse", longAuthRev, 0, 1],
    ] as const) {
      const normalized = normalizeWaypoints(structuredClone(wps)) as Waypoint[];
      const demo = createDemoProject();
      const path = { ...blankPath(label), waypoints: normalized };
      const project = { ...demo, paths: [path], editor: { ...demo.editor, activePathId: path.id } };
      expect(validateProject(project).ok, label).toBe(true);
      const sampled = sample(normalized, 256, true);
      const s0 = sampled.wpIdx![shortSeg], s1 = sampled.wpIdx![shortSeg + 1];
      const l0 = sampled.wpIdx![longSeg], l1 = sampled.wpIdx![longSeg + 1];
      const shortPts = sampled.pts.slice(s0, s1 + 1);
      const longPts = sampled.pts.slice(l0, l1 + 1);
      expect(sampled.pts[s1].s - sampled.pts[s0].s, `${label} short leg`).toBeLessThan(0.065);
      expect(Math.max(...shortPts.map((p) => Math.abs(p.x - 4))), `${label} short lateral`).toBeLessThan(0.015);
      expect(Math.max(...longPts.map((p) => Math.abs(p.y))), `${label} long lateral`).toBeLessThan(0.1);
      expect(hasSelfIntersection(shortPts), `${label} self-intersection`).toBe(false);
    }

    // Short authored handle facing a long perpendicular leg must not pull a large bulge into the short leg.
    const shortAuth = normalizeWaypoints(structuredClone(buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 0.05, y: 0, segType: "bezier", prevC: { x: 0.03, y: 0 } },
      { x: 0.05, y: 4 },
    ]))) as Waypoint[];
    const shortAuthSampled = sample(shortAuth, 56, true);
    const shortSegPts = shortAuthSampled.pts.slice(0, shortAuthSampled.wpIdx![1] + 1);
    expect(shortAuthSampled.pts[shortAuthSampled.wpIdx![1]].s).toBeLessThan(0.06);
    expect(Math.max(...shortSegPts.map((p) => Math.abs(p.y)))).toBeLessThan(0.005);
  });

  it("appends uneven short and long legs cleanly in both orders while preserving manually authored handles", () => {
    const segMetrics = (waypoints: Waypoint[], segIndex: number) => {
      const normalized = normalizeWaypoints(structuredClone(waypoints)) as Waypoint[];
      const sampled = sample(normalized, 56, true);
      const a = normalized[segIndex], b = normalized[segIndex + 1];
      const dx = b.x - a.x, dy = b.y - a.y, ch = Math.hypot(dx, dy);
      const ux = dx / ch, uy = dy / ch;
      const i0 = sampled.wpIdx![segIndex], i1 = sampled.wpIdx![segIndex + 1];
      let maxDev = 0, prevProj = -Infinity, reversed = false;
      for (let k = i0; k <= i1; k++) {
        const rx = sampled.pts[k].x - a.x, ry = sampled.pts[k].y - a.y;
        const proj = rx * ux + ry * uy;
        maxDev = Math.max(maxDev, Math.abs(rx * uy - ry * ux));
        if (proj < prevProj - 1e-5) reversed = true;
        prevProj = proj;
      }
      return { length: sampled.pts[i1].s - sampled.pts[i0].s, maxDev, reversed, normalized };
    };

    const appendAll = (pts: Array<{ x: number; y: number }>) => {
      const path = { ...blankPath("Append"), waypoints: [] as Waypoint[] };
      for (const pt of pts) appendWaypointToPath(path, pt);
      return path;
    };

    // Short 5 cm leg then long 4 m perpendicular leg.
    const shortThenLong = appendAll([{ x: 0, y: 0 }, { x: 0.05, y: 0 }, { x: 0.05, y: 4 }]);
    const m0 = segMetrics(shortThenLong.waypoints, 0);
    expect(m0.length).toBeLessThan(0.07);
    expect(m0.maxDev).toBeLessThan(0.015);
    expect(m0.reversed).toBe(false);

    // Long 4 m leg then short 15 cm angled leg (must stay monotonic along chord).
    const longThenAngled = appendAll([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4.12, y: 0.09 }]);
    const m1 = segMetrics(longThenAngled.waypoints, 1);
    expect(m1.length).toBeLessThan(0.17);
    expect(m1.reversed).toBe(false);

    // Long 4 m leg then short 20 cm perpendicular leg.
    const longThenPerp = appendAll([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.2 }]);
    const m2 = segMetrics(longThenPerp.waypoints, 1);
    expect(m2.length).toBeLessThan(0.24);
    expect(m2.maxDev).toBeLessThan(0.04);
    expect(m2.reversed).toBe(false);

    // Manually authored incoming handle must be preserved verbatim while both legs stay bounded.
    const authoredLong = blankPath("Authored long");
    authoredLong.waypoints = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 4, y: 0, prevC: { x: 2.5, y: 0 }, nextC: { x: 5.5, y: 0 } },
    ]);
    const savedPrevC = structuredClone(authoredLong.waypoints[1].prevC);
    appendWaypointToPath(authoredLong, { x: 4, y: 0.2 });
    expect(authoredLong.waypoints[1].prevC).toEqual(savedPrevC);
    const maIn = segMetrics(authoredLong.waypoints, 0);
    const maOut = segMetrics(authoredLong.waypoints, 1);
    expect(maIn.maxDev).toBeLessThan(0.1);
    expect(maOut.length).toBeLessThan(0.25);
    expect(maOut.reversed).toBe(false);

    const authoredShort = blankPath("Authored short");
    authoredShort.waypoints = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 0.05, y: 0, prevC: { x: 0.02, y: -0.01 }, nextC: { x: 0.08, y: 0.01 } },
    ]);
    const savedShortPrevC = structuredClone(authoredShort.waypoints[1].prevC);
    appendWaypointToPath(authoredShort, { x: 0.05, y: 4 });
    expect(authoredShort.waypoints[1].prevC).toEqual(savedShortPrevC);
    const msIn = segMetrics(authoredShort.waypoints, 0);
    const msOut = segMetrics(authoredShort.waypoints, 1);
    expect(msIn.length).toBeLessThan(0.06);
    expect(msIn.maxDev).toBeLessThan(0.01);
    expect(msOut.length).toBeLessThan(4.1);
    expect(msOut.reversed).toBe(false);
    // Manually authored 30% incoming handle (close to auto 28% ratio) must also be preserved verbatim.
    const authoredNearAuto = blankPath("Authored 30%");
    authoredNearAuto.waypoints = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 4, y: 0 },
    ]);
    authoredNearAuto.waypoints[1].prevC = { x: 2.8, y: 0 };
    appendWaypointToPath(authoredNearAuto, { x: 4, y: 0.2 });
    expect(authoredNearAuto.waypoints[1].prevC).toEqual({ x: 2.8, y: 0 });
    expect(segMetrics(authoredNearAuto.waypoints, 0).maxDev).toBeLessThan(0.1);
    expect(segMetrics(authoredNearAuto.waypoints, 1).length).toBeLessThan(0.25);
  });

  it("keeps corner-clamped duplicateWaypoint, repeated duplication, reorder, and append valid and serializable", () => {
    const project = createDemoProject();
    const path = project.paths[0];
    path.waypoints = buildWaypoints([
      { x: 7, y: 4.0215, segType: "bezier" },
      { x: 8.259, y: 4.0215 },
    ]);
    duplicateWaypoint(path, 1);
    expect(validateProject(project).ok).toBe(true);

    // Repeating corner duplication promotes the coincident endpoint into an interior moving waypoint.
    duplicateWaypoint(path, 2);
    const afterRepeat = validateProject(project);
    expect(afterRepeat.ok, JSON.stringify(afterRepeat.issues)).toBe(true);
    expect(() => encodeProjectFile(project)).not.toThrow();

    // Moving a coincident endpoint into the interior via reorderWaypoint also stays valid.
    reorderWaypoint(path, path.waypoints.length - 1, 1);
    const afterReorder = validateProject(project);
    expect(afterReorder.ok, JSON.stringify(afterReorder.issues)).toBe(true);
    expect(() => encodeProjectFile(project)).not.toThrow();

    appendWaypointToPath(path, { x: 7, y: 3 });
    const validation = validateProject(project);
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);
    expect(() => encodeProjectFile(project)).not.toThrow();
  });

  it("computes pairedAutoHandleLength, coincident handles, and duplicateWaypoint cleanly", () => {
    expect(pairedAutoHandleLength(0, 0.5, 1)).toBeCloseTo(1e-8, 12);
    expect(pairedAutoHandleLength(1, 0, 1)).toBe(0);
    expect(pairedAutoHandleLength(1, 0.15, 0)).toBeCloseTo(0.15, 9);
    expect(pairedAutoHandleLength(0.2, 0.84, 0)).toBeCloseTo(0.06, 9);
    expect(pairedAutoHandleLength(0.2, 0.84, 0.2)).toBeCloseTo(Math.sqrt(0.2 * 0.84), 9);
    expect(pairedAutoHandleLength(4, 0.02, 2.88)).toBeCloseTo(Math.sqrt(2.88 * 0.02), 9);

    const handles = autoHandles([{ x: 1, y: 1 }, { x: 1.2, y: 1 }, { x: 2.2, y: 1 }], 1);
    expect(Math.hypot(1.2 - handles.prevC.x, 1 - handles.prevC.y)).toBeCloseTo(0.06, 9);
    expect(Math.hypot(handles.nextC.x - 1.2, handles.nextC.y - 1)).toBeCloseTo(0.06 * Math.sqrt(5), 9);

    // Coincident interior waypoints keep nonzero collinear handles so project validation passes.
    const dupWps = buildWaypoints([
      { x: 0, y: 0, segType: "bezier" },
      { x: 1, y: 0, segType: "bezier" },
      { x: 1, y: 0, segType: "bezier" },
    ]);
    const inX = dupWps[1].x - dupWps[1].prevC.x, inY = dupWps[1].y - dupWps[1].prevC.y;
    const outX = dupWps[1].nextC.x - dupWps[1].x, outY = dupWps[1].nextC.y - dupWps[1].y;
    expect(inX * outX + inY * outY).toBeGreaterThan(0);

    const path = blankPath("Dup");
    path.waypoints = buildWaypoints([{ x: 2, y: 2, segType: "bezier" }, { x: 2.5, y: 2 }]);
    duplicateWaypoint(path, 0);
    const sampled = sample(path.waypoints, 56);
    expect(boundingOvershoot(path.waypoints, sampled.pts)).toBeLessThan(0.15);
  });
});

describe("saved-path stability and route search", () => {
  it("keeps saved curves, limits, and timing bit-for-bit unchanged after editing elsewhere and re-normalizing", () => {
    const robot = electricalSwerveRobot();
    const hard = robotHardLimits(robot)!;
    // Construct a saved project containing corpus paths + a custom high-limit unequal-handle path.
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

    // Edit an unrelated path and add a marker on it, then re-normalize the whole project.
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

    // Custom saved path with full-envelope constraints must still plan at 100%, not 80%.
    expect(effectivePathConstraints(afterNormalize.paths[1].constraints, robot).maxVel).toBeCloseTo(hard.maxSpeedMps, 9);
    expect(effectivePathConstraints(afterNormalize.paths[1].constraints, robot).maxAngVel).toBeCloseTo(hard.maxAngularSpeedDegps, 9);
  });

  it("preserves corpus-red-away-trench route search", () => {
    const redTrench = structuredClone(corpus.paths.find((p) => p.id === "corpus-red-away-trench")!);
    const robot = createDemoProject().robot;
    const search = optimizeRouteFinal({ path: redTrench, robot });
    expect(search.candidate, JSON.stringify(search.statistics)).toBeDefined();
    expect(search.candidate!.totalTimeS).toBeGreaterThan(0);
  }, 20_000);
});

describe("safer default limits for new paths and Max all", () => {
  it("applies 80% linear headroom and 360/540 angular caps to new paths and starter projects", () => {
    const starter = createStarterProject();
    const starterHard = robotHardLimits(starter.robot)!;
    expect(starter.paths[0].constraints.maxVel).toBeCloseTo(starterHard.maxSpeedMps * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxAccel).toBeCloseTo(starterHard.maxAccelMps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxDecel).toBeCloseTo(starterHard.maxDecelMps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxCentripetalAccel).toBeCloseTo(starterHard.maxCornerAccelMps2 * DEFAULT_LIMIT_SCALE, 9);
    expect(starter.paths[0].constraints.maxAngVel).toBe(DEFAULT_ANGULAR_SPEED_CAP_DEGPS);
    expect(starter.paths[0].constraints.maxAngAccel).toBe(DEFAULT_ANGULAR_ACCEL_CAP_DEGPS2);
    expect(starter.paths[0].constraints.maxAngDecel).toBe(DEFAULT_ANGULAR_ACCEL_CAP_DEGPS2);

    const blank = blankProject();
    expect(blank.paths[0].constraints).toEqual(defaultPathConstraints(newRobot()));

    // createDemoProject stays the bare fixture.
    expect(createDemoProject().paths[0].constraints).toEqual(DEFAULT_CONSTRAINTS);

    // Slow robot where 80% of hard angular speed is below 360 deg/s scales below the cap.
    const slowRobot = electricalSwerveRobot({ gearRatio: 14 });
    const slowHard = robotHardLimits(slowRobot)!;
    expect(slowHard.maxAngularSpeedDegps * DEFAULT_LIMIT_SCALE).toBeLessThan(DEFAULT_ANGULAR_SPEED_CAP_DEGPS);
    const slowDefaults = defaultPathConstraints(slowRobot);
    expect(slowDefaults.maxAngVel).toBeCloseTo(slowHard.maxAngularSpeedDegps * DEFAULT_LIMIT_SCALE, 9);

    // Bare robot (no driveModel) scales speed by 80% and caps angular defaults to 360 / 540.
    const bare = { ...defaultRobot(), maxSpeed: 4.0 };
    const bareDefaults = defaultPathConstraints(bare);
    expect(bareDefaults.maxVel).toBeCloseTo(3.2, 9);
    expect(bareDefaults.maxAngVel).toBe(DEFAULT_ANGULAR_SPEED_CAP_DEGPS);
    expect(bareDefaults.maxAngAccel).toBe(DEFAULT_ANGULAR_ACCEL_CAP_DEGPS2);
    expect(bareDefaults.maxAngDecel).toBe(DEFAULT_ANGULAR_ACCEL_CAP_DEGPS2);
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
      maxAngVel: 450,
      maxAngAccel: 650,
      maxAngDecel: 650,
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

    // Customize stored numbers (including distinct maxDecel and maxAngDecel) to prove off restores them.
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

    // None -> all on: adds all 5 available limits without mutating stored numbers.
    const allOn = setFollowAllRobotMax(stored, true, ceilings);
    expect(allOn.followRobotMax).toEqual([...FOLLOWABLE_LIMITS]);
    expect({ ...allOn, followRobotMax: undefined }).toEqual({ ...stored, followRobotMax: undefined });
    expect(setFollowAllRobotMax(allOn, true, ceilings)).toBe(allOn);

    // Effective constraints in core and renderer agree at 100% of the planning robot's ceilings.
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

    // Some (mixed) -> all on: adds remaining limits without altering stored numbers.
    const partial = setFollowRobotMax(stored, "maxVel", true, ceilings);
    expect(partial.followRobotMax).toEqual(["maxVel"]);
    expect(setFollowAllRobotMax(partial, true, ceilings)).toEqual(allOn);

    // All on -> off: deletes followRobotMax and brings back the exact stored numbers including decels.
    const backOff = setFollowAllRobotMax(allOn, false, ceilings);
    expect(backOff).toEqual(stored);
    expect(backOff.followRobotMax).toBeUndefined();
    expect(setFollowAllRobotMax(backOff, false, ceilings)).toBe(backOff);

    // Only finite-ceiling limits are toggled (bare robot or partial ceilings).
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

    // Switching to Kraken before touching limits resolves to Kraken's safer defaults with zero warnings.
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

    // Max all on -> 100% Kraken; Max all off -> back to Kraken's safer defaults (followRobotDefault preserved).
    const maxOn = setFollowAllRobotMax(path.constraints, true, krakenCeilings);
    expect(effectivePathConstraints(maxOn, krakenRobot).maxVel).toBeCloseTo(krakenCeilings.maxVel!, 12);
    const maxOff = setFollowAllRobotMax(maxOn, false, krakenCeilings);
    expect(maxOff.followRobotDefault).toEqual([...FOLLOWABLE_LIMITS]);
    expect(effectivePathConstraints(maxOff, krakenRobot).maxVel).toBeCloseTo(krakenDefaults.maxVel, 12);

    // Individual Max off fixes that one limit at the robot's ceiling and removes it from followRobotDefault.
    const singleOff = setFollowRobotMax(maxOn, "maxVel", false, krakenCeilings);
    expect(singleOff.maxVel).toBeCloseTo(krakenCeilings.maxVel!, 12);
    expect(singleOff.followRobotDefault).not.toContain("maxVel");

    // Validation rejects invalid followRobotDefault arrays.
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
});
