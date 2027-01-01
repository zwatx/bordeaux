import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
// @ts-expect-error The production panel is an intentional JavaScript module.
import { OptimizationPanel } from "../src/renderer/components/OptimizationPanel";
import { PM } from "../src/core/math/pm";
import { buildWaypoints, createDemoProject } from "../src/core/project/defaults";
import { getPlanner } from "../src/core/planners";
import { routeCandidates } from "../src/core/planners/routeCandidates";
import { optimizeRouteFinal } from "../src/core/planners/routeFinal";
import { routePlanningPath, routeTask } from "../src/core/planners/routeGeometry";
import { routeCandidateIssue } from "../src/core/planners/routeValidation";
import type { PathDoc, PlannerInput, PlannerResult, RouteGeometry } from "../src/core/types";

const corpus = JSON.parse(readFileSync(new URL("../benchmarks/planner-corpus/v3/corpus.bordeaux.json", import.meta.url), "utf8")) as { paths: PathDoc[] };
// Math transcendental results differ by a few ULPs between supported Node versions.
// Keep all values and structure, ignoring only sub-nanounit noise in these regression fingerprints.
function trajectoryFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_key, item) =>
    typeof item === "number" && Number.isFinite(item) ? Number(item.toFixed(9)) : item)).digest("hex");
}

// Captured before extracting the anchor predicate. Four provisional PM timing
// fingerprints were updated after removing the local angular-braking oscillation;
// a pristine-PM comparison confirmed their Normal samples and geometry unchanged.
// All were updated again when angular velocity began to follow the heading change per
// metre; every other field was confirmed unchanged. The two moving changes to Tangent
// (manual-tangent, targets-tangent) then changed when that turn got a distance.
const normalHashes: Record<string, string> = {
  "corpus-blue-table-trench": "7987bd98ac652cfee384007004b3cc585e76969da270cb467ccf2f4961337a4e",
  "corpus-blue-away-bump": "1b6fbe6d6513834d9da712a7c0a9faca5c6a1a9fd617386ab3c64ddd179c1de4",
  "corpus-neutral-slalom": "55c85d1ee6659317df3d71dafa255a46cbc8ceb595c6468c0b7302b8ec25e2de",
  "corpus-red-away-trench": "f1b34e270f1f5edeab0ee485a8aaaa829a19abcb228f0a484e542f2766711f3e",
  "corpus-blue-table-bump": "637ef45b9ddcbdc2f5949150fa2521f6d9cb044568179071d4e2f0634ec97466"
};
const anchorHashes: Record<string, string> = {
  "manual-false": "39302fbf339926b57ce370c36c9675e3bf6217827aa2becd3c22b76f507cea31",
  "manual-true": "48cd08060529e992a00a1e5341cddc12f987b01d83c9a6e3215948db95e3d41b",
  "tangent-turn-manual": "e65f58b6a8ef97b36579976074fd7e8d59e927137566620e9abccecd3311fac8",
  "manual-tangent": "ac03aa1977d9cbd75f31a2905a7a869d88f406a70be68973c958adb64f20303e",
  "targets-false": "4423db41e56aa061a9b85e752f540ea7020a2fd33cab122bb49cb1854868dad4",
  "targets-true": "f70a91a6d062f5fbafa915f0644efde7c8cdc05e55c6fc68882916f63cc99d5a",
  "tangent-turn-targets": "e65f58b6a8ef97b36579976074fd7e8d59e927137566620e9abccecd3311fac8",
  "targets-tangent": "b3774101b30279bd5b54e04a5c3f1ee1d92044afd8b816ffa56b7bc8ee26b0ae"
};
const tangentPaths = corpus.paths.filter((p) => p.headingMode === "tangent");
const robot = createDemoProject().robot;
const corpusInput = (id: string): PlannerInput => ({ path: structuredClone(corpus.paths.find((p) => p.id === `corpus-${id}`)!), robot });

/** The current curve as a route candidate: its Normal plan, with the path Apply would write. */
function normal(input: PlannerInput): PlannerResult {
  const { task, seed } = routeTask(input.path);
  const path = routePlanningPath(task, seed);
  const raw = getPlanner("profiledSpline").generate({ ...input, path });
  return { ...raw, routeGeometry: seed, optimizedPath: path, optimization: {
    plannerUsed: raw.planner, totalTimeS: raw.totalTimeS, maxVelocityMps: 0, maxAccelerationMps2: 0,
    constraintViolations: 0, solveTimeMs: 0, fallback: false, ...raw.optimization, status: "feasible",
  } };
}

function straight(mode: PathDoc["headingMode"] = "manual", historical = false): PlannerInput {
  const path = createDemoProject().paths[0];
  path.waypoints = buildWaypoints(historical ? [
    { x: -1.5, y: 2, prevC: { x: -2.1, y: 2 }, nextC: { x: -0.9, y: 2 } },
    { x: 0, y: 2, prevC: { x: -0.9800000000000001, y: 2 }, nextC: { x: 0.9800000000000001, y: 2 } },
    { x: 2, y: 2, prevC: { x: 1.4, y: 2 }, nextC: { x: 2.6, y: 2 } },
  ] : [{ x: -1.5, y: 2 }, { x: 0, y: 2 }, { x: 2, y: 2 }]);
  if (historical) for (const waypoint of path.waypoints) {
    for (const point of [waypoint, waypoint.prevC, waypoint.nextC]) point.x += 8;
  }
  path.headingMode = mode;
  return { path, robot };
}

function panel(input: PlannerInput, result: PlannerResult, seedStatus: string, baselineTime: number) {
  return renderToStaticMarkup(React.createElement(OptimizationPanel, {
    path: input.path, paths: [input.path], state: { running: false, paths: { [input.path.id]: { status: "success" } } },
    candidate: { finalTrajectory: result, routeSearch: { seedStatus } }, baselineTime,
    unitSystem: "metric", mode: "selected",
  }));
}

describe("route heading semantics match Normal", () => {
  it("preserves Normal samples and PM derivation across the anchor refactor", () => {
    const inputs: Record<string, PlannerInput> = {};
    for (const mode of ["manual", "targets"] as const) {
      for (const reverse of [false, true]) {
        const input = straight(mode, true);
        input.path.driveBackward = reverse;
        input.path.waypoints.forEach((w, i) => { w.thetaOn = i === 1; w.theta = 15 + i * 30; });
        inputs[`${mode}-${reverse}`] = input;
      }
      const input = straight("tangent", true);
      Object.assign(input.path.waypoints[1], { stop: true, thetaOn: true, theta: 90, segmentHeadingMode: mode,
        turnInPlace: { headingDeg: 90, direction: "counterclockwise" } });
      input.path.waypoints.at(-1)!.theta = 90;
      inputs[`tangent-turn-${mode}`] = input;
      const moving = straight(mode, true);
      moving.path.waypoints.forEach((w) => { w.thetaOn = true; w.theta = 30; });
      moving.path.waypoints[1].segmentHeadingMode = "tangent";
      inputs[`${mode}-tangent`] = moving;
    }
    for (const [id, input] of Object.entries(inputs)) {
      const samples = normal(input).samples;
      const derived = PM.derivePath(input.path, input.robot, 56);
      expect(trajectoryFingerprint([samples, derived])).toBe(anchorHashes[id]);
      expect(samples.length).toBeGreaterThan(2);
    }
  });

  it("retains the pre-change pure timing fingerprints on the untouched v1 geometry", () => {
    const legacy = JSON.parse(readFileSync(new URL("../benchmarks/planner-corpus/v1/corpus.bordeaux.json", import.meta.url), "utf8")) as { paths: PathDoc[] };
    for (const path of legacy.paths.filter((p) => p.headingMode === "tangent")) {
      expect(trajectoryFingerprint(normal({ path, robot }).samples)).toBe(normalHashes[path.id]);
    }
  });

  it.each(tangentPaths.map((path) => [path.id, path] as const))("ignores hidden endpoint theta on unchanged %s", (_id, source) => {
    expect(tangentPaths).toHaveLength(5);
    const input = { path: structuredClone(source), robot };
    expect(input.path.waypoints[0].thetaOn).toBe(true);
    expect(input.path.waypoints.at(-1)!.thetaOn).toBe(true);
    const original = structuredClone(input.path);
    const actual = normal(input);
    const changed = structuredClone(input.path);
    const geometry = PM.sample(changed.waypoints, 56);
    changed.waypoints[0].theta = geometry.pts[0].heading * 180 / Math.PI;
    changed.waypoints.at(-1)!.theta = geometry.pts.at(-1)!.heading * 180 / Math.PI;
    const matching = normal({ ...input, path: changed });
    expect(matching.samples).toEqual(actual.samples);
    expect(input.path).toEqual(original);

    const issue = routeCandidateIssue(input, actual);
    expect(issue).toEqual(routeCandidateIssue({ ...input, path: changed }, matching));
    if (["corpus-blue-away-bump", "corpus-neutral-slalom", "corpus-blue-table-bump"].includes(source.id)) expect(issue).toBeUndefined();
    else expect(issue).toMatchObject({ concrete: true, message: expect.stringMatching(/clearance/) });
  });

  it.each(["blue-away-bump", "neutral-slalom", "blue-table-bump"])("compares stock %s to real Normal in the panel envelope", (id) => {
    const input = corpusInput(id), before = structuredClone(input.path);
    const expected = normal(input);
    const progress: PlannerResult[] = [];
    const search = optimizeRouteFinal(input, { onProgress: (p) => progress.push(p) });
    expect(search.seedStatus, JSON.stringify(search.statistics)).toBe("valid");
    expect(search.baseline!.samples).toEqual(expected.samples);
    expect(search.candidate).toBeDefined();
    expect(search.candidate!.totalTimeS).toBeLessThanOrEqual(expected.totalTimeS);
    for (const candidate of [...progress, search.candidate!]) {
      expect(routeCandidateIssue(input, candidate)).toBeUndefined();
      expect(candidate.optimization!.seedStatus).not.toBe("invalid");
      const markup = panel(input, candidate, candidate.optimization!.seedStatus!, expected.totalTimeS);
      expect(markup).not.toContain("Route found");
      if (candidate.totalTimeS > expected.totalTimeS - Math.max(0.02, expected.totalTimeS * 0.005)) {
        expect(markup).not.toContain("Apply new route");
      }
    }
    if (id === "neutral-slalom") {
      expect(search.candidate!.optimization!.gainS).toBeGreaterThan(0.18);
      expect(panel(input, search.candidate!, search.seedStatus, expected.totalTimeS)).toMatch(/faster, [\d.]+%/);
    }
    // Exact v1 timing remains covered by the untouched-geometry fingerprints above.
    // The current corpus has different physical dimensions and separate identities.
    expect(input.path).toEqual(before);
  }, 15_000);

  it("qualifies stock tank Normal without hidden theta handle constraints", () => {
    const input = corpusInput("blue-away-bump");
    input.robot = { ...robot, drive: "tank" };
    const original = normal(input);
    const mutated = structuredClone(input);
    mutated.path.waypoints.forEach((w) => { w.theta += 77; w.thetaOn = true; });
    expect(normal(mutated).samples).toEqual(original.samples);
    expect(routeCandidateIssue(input, original)).toBeUndefined();
    const search = optimizeRouteFinal(input);
    expect(search.seedStatus).toBe("valid");
    expect(search.candidate!.totalTimeS).toBeLessThanOrEqual(original.totalTimeS);
    expect(routeCandidates(input, () => false).next().value).toEqual(routeCandidates(mutated, () => false).next().value);
  }, 15_000);

  it("finds a route when the final leg looks at a point instead of the stored endpoint theta", () => {
    const input = corpusInput("blue-away-bump");
    input.path.headingMode = "manual";
    const lastLeg = input.path.waypoints.at(-2)!;
    lastLeg.segmentHeadingMode = "lookAt";
    lastLeg.segmentLookAt = { x: 0, y: 0 };
    const search = optimizeRouteFinal(input);
    expect(search.candidate, JSON.stringify(search.statistics)).toBeDefined();
    expect(routeCandidateIssue(input, search.candidate!)).toBeUndefined();
    expect(search.statistics.rejectionReasons.some((r) => /explicit required heading/.test(r.reason))).toBe(false);
    const end = search.candidate!.samples.at(-1)!;
    const delta = end.headingRad - Math.atan2(-end.y, -end.x);
    expect(Math.atan2(Math.sin(delta), Math.cos(delta))).toBeCloseTo(0, 4);
  }, 15_000);

  it.each(["tangent", "lookAt", "tank"])("keeps every generated handle variant independent of hidden %s theta", (law) => {
    const input = straight("tangent");
    if (law === "tank") {
      input.robot = { ...robot, drive: "tank" };
      input.path.headingMode = "manual";
      input.path.waypoints[0].segmentHeadingMode = "targets";
    }
    if (law === "lookAt") input.path.waypoints.slice(0, -1).forEach((w) => { w.segmentHeadingMode = "lookAt"; w.segmentLookAt = { x: 4, y: 4 }; });
    const changed = structuredClone(input);
    changed.path.waypoints.forEach((w, i) => { w.thetaOn = true; w.theta = 45 + 30 * i; });
    expect(normal(changed).samples).toEqual(normal(input).samples);
    const candidates = [...routeCandidates(input, () => false)];
    expect(candidates.length).toBeGreaterThan(8);
    expect([...routeCandidates(changed, () => false)]).toEqual(candidates);
  });

  it.each(["manual", "targets"] as const)("requires %s endpoint theta even with thetaOn false, including swerve reverse", (mode) => {
    const input = straight(mode);
    input.path.driveBackward = true;
    input.path.waypoints.forEach((w) => { w.theta = 90; w.thetaOn = false; });
    const result = normal(input);
    expect(routeCandidateIssue(input, result)).toBeUndefined();
    expect(result.samples[0].headingRad).toBeCloseTo(3 * Math.PI / 2, 5);
    for (const index of [0, result.samples.length - 1]) {
      const bad = structuredClone(result);
      bad.samples[index].headingRad += 0.1;
      expect(routeCandidateIssue(input, bad)).toEqual({ message: "An explicit required heading was not met.", concrete: true });
    }
  });

  it.each(["manual", "targets"] as const)("does not impose outgoing %s turn-anchor theta on incoming tangent arrival", (mode) => {
    const input = straight("tangent");
    const middle = input.path.waypoints[1];
    Object.assign(middle, { stop: true, thetaOn: true, theta: 90, segmentHeadingMode: mode,
      turnInPlace: { headingDeg: 90, direction: "counterclockwise" } });
    input.path.waypoints.at(-1)!.theta = 90;
    const result = normal(input);
    expect(result.stationaryActions?.some((a) => a.kind === "turn")).toBe(true);
    const turn = result.stationaryActions!.find((a) => a.kind === "turn")!;
    expect(result.samples.find((s) => s.t === turn.startTimeS)!.headingRad).toBeCloseTo(0, 5);
    expect(result.samples.find((s) => s.t === turn.endTimeS)!.headingRad).toBeCloseTo(Math.PI / 2, 5);
    expect(routeCandidateIssue(input, result)).toBeUndefined();
    const bad = structuredClone(result);
    bad.samples.find((s) => s.t === turn.endTimeS)!.headingRad += 0.1;
    expect(routeCandidateIssue(input, bad)).toBeDefined();
  });

  it.each(["manual", "targets"] as const)("preserves incoming %s heading at a transition to tangent", (mode) => {
    const input = straight(mode);
    input.path.waypoints.forEach((w) => { w.thetaOn = true; w.theta = 30; });
    input.path.waypoints[1].segmentHeadingMode = "tangent";
    // The final endpoint's hidden theta does not constrain its tangent arrival.
    const result = normal(input);
    const arrival = result.waypointSampleIndices![1];
    expect(result.samples[arrival].headingRad).toBeCloseTo(Math.PI / 6, 5);
    expect(routeCandidateIssue(input, result)).toBeUndefined();
    const bad = structuredClone(result);
    bad.samples[arrival].headingRad += 0.1;
    expect(routeCandidateIssue(input, bad)).toEqual({ message: "An explicit required heading was not met.", concrete: true });
    const geometry: RouteGeometry = routeCandidates(input, () => false).next().value!;
    expect(geometry.knots[1].prevC.y).toBe(2);
    expect(geometry.knots[1].nextC.y).toBe(2);
  });

  it.each([false, true])("preserves visible tangent turn departure in every handle family with thetaOn=%s", (thetaOn) => {
    const input = straight("tangent");
    input.path.waypoints = buildWaypoints([{ x: -1.5, y: 2 }, { x: 0, y: 2, stop: true }, { x: 0, y: 3.5 }]);
    input.path.waypoints[0].nextC = { x: -1, y: 2 };
    Object.assign(input.path.waypoints[1], { thetaOn, theta: 172, prevC: { x: -.5, y: 2 }, nextC: { x: 0, y: 2.6 },
      turnInPlace: { headingDeg: 90, direction: "counterclockwise" } });
    input.path.waypoints[2].prevC = { x: 0, y: 3.4 };
    const candidates: RouteGeometry[] = [...routeCandidates(input, () => false)];
    for (const candidate of candidates) {
      const knot = candidate.knots[candidate.requiredPointIndices[1]];
      expect(Math.atan2(knot.nextC.y - knot.y, knot.nextC.x - knot.x)).toBeCloseTo(Math.PI / 2, 6);
    }
    const result = normal(input);
    expect(routeCandidateIssue(input, result)).toBeUndefined();
    const bad = structuredClone(result);
    const turn = bad.stationaryActions!.find((a) => a.kind === "turn")!;
    bad.samples.find((s) => s.t === turn.endTimeS)!.headingRad += 0.1;
    expect(routeCandidateIssue(input, bad)).toBeDefined();
  });
});
