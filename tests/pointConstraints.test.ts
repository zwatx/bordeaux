import { describe, expect, it } from "vitest";
import { buildBdxExport } from "../src/core/export/bdx";
import { bdxBindingsFromDefinitions } from "../src/core/export/bdxBindings";
import { decodeBdx } from "../src/core/export/bdxReader";
import { buildRobotBinary } from "../src/core/export/robotBinary";
import { buildRobotTrajectory } from "../src/core/export/robotTrajectory";
import { optimizeDrawnShapeFinal, optimizeRouteFinal, optimizeRouteFinalParallel, type RouteCandidateEvaluator } from "../src/core/planners/routeFinal";
import { evaluateRouteCandidate, probeRouteCandidate, qualifyRouteSeed } from "../src/core/planners/routeCandidateEvaluation";
import { pathTrajectory } from "../src/core/planners/pathTrajectory";
import { certifyPointConstraintsOnSamples, measurePointConstraintsOnSamples, pointConstraintIssue } from "../src/core/planners/pointConstraints";
import { applyRoute, geometryFromPath, remapPointConstraintsToFine, routeGeometryShapeError, routeTask, routeTaskWithConstraints } from "../src/core/planners/routeGeometry";
import { routeSafetyFailure } from "../src/core/planners/routeSafety";
import { routeCandidateFailure } from "../src/core/planners/routeValidation";
import { orderedWaypointSampleIndices } from "../src/core/planners/waypointSamples";
import { blankPath, buildWaypoints, createDemoProject, newRobot } from "../src/core/project/defaults";
import { validateProject } from "../src/core/validation";
import type { ControlPoint, PathDoc, PointConstraint, RobotConfig } from "../src/core/types";

const R = Math.PI / 180;

function centerForPart(spot: ControlPoint, headingRad: number, part: ControlPoint): ControlPoint {
  return {
    x: spot.x - (part.x * Math.cos(headingRad) - part.y * Math.sin(headingRad)),
    y: spot.y - (part.x * Math.sin(headingRad) + part.y * Math.cos(headingRad)),
  };
}

interface AuthoredNode {
  x: number;
  y: number;
  hDeg?: number;
  stop?: boolean;
  part?: ControlPoint;
  arriveDeg?: number;
  leaveDeg?: number;
  tolM?: number;
}

function buildConstrainedPath(robot: RobotConfig, nodes: readonly AuthoredNode[], name = "constrained"): {
  path: PathDoc;
  constraints: PointConstraint[];
} {
  const pts: Array<{ x: number; y: number; h?: number; dir: number; a: number; b: number; stop: boolean; optimizerAdded?: boolean }> = [];
  const constraints: PointConstraint[] = [];
  const endPose = (node: AuthoredNode, which: "in" | "out"): ControlPoint => {
    if (!node.part) return { x: node.x, y: node.y };
    const h = ((which === "in" ? node.arriveDeg! : node.leaveDeg!) * R);
    return centerForPart(node, h, node.part);
  };
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const prev = nodes[i - 1];
    const next = nodes[i + 1];
    if (!node.part) {
      const to = next ? endPose(next, "in") : endPose(prev!, "out");
      const dir = next ? Math.atan2(to.y - node.y, to.x - node.x) : Math.atan2(node.y - to.y, node.x - to.x);
      const len = Math.max(0.05, Math.hypot(to.x - node.x, to.y - node.y) / 3);
      pts.push({
        x: node.x,
        y: node.y,
        h: node.hDeg !== undefined ? node.hDeg * R : undefined,
        dir,
        a: len,
        b: len,
        stop: i === 0 || i === nodes.length - 1 || Boolean(node.stop),
      });
      continue;
    }
    const hi = node.arriveDeg! * R;
    const ho = node.leaveDeg! * R;
    const turn = ho - hi;
    const dirSign = Math.sign(turn) || 1;
    const rad = Math.hypot(node.part.x, node.part.y);
    const n = Math.max(1, Math.ceil(Math.abs(turn) / (45 * R)));
    const kk = Math.max(0.01, (4 / 3) * Math.tan(Math.abs(turn) / n / 4) * rad);
    const tan = (c: ControlPoint) => Math.atan2(c.y - node.y, c.x - node.x) + dirSign * (Math.PI / 2);
    const startIdx = pts.length;
    for (let m = 0; m <= n; m += 1) {
      const h = hi + (turn * m) / n;
      const c = centerForPart(node, h, node.part);
      const pEnd = m === 0 && prev ? endPose(prev, "out") : null;
      const nEnd = m === n && next ? endPose(next, "in") : null;
      pts.push({
        ...c,
        h,
        dir: tan(c),
        a: pEnd ? Math.max(0.05, Math.hypot(pEnd.x - c.x, pEnd.y - c.y) / 3) : kk,
        b: nEnd ? Math.max(0.05, Math.hypot(nEnd.x - c.x, nEnd.y - c.y) / 3) : kk,
        stop: false,
        optimizerAdded: m > 0 && m < n,
      });
    }
    constraints.push({
      robotPoint: { ...node.part },
      fieldPoint: { x: node.x, y: node.y },
      maxDistanceM: node.tolM ?? 0.05,
      startWaypoint: startIdx,
      endWaypoint: pts.length - 1,
      flexibleWaypoints: true,
    });
  }
  const path = blankPath(name, robot);
  path.waypoints = buildWaypoints(
    pts.map((q) => ({
      x: q.x,
      y: q.y,
      theta: q.h !== undefined ? q.h / R : 0,
      thetaOn: q.h !== undefined,
      stop: q.stop,
      linked: true,
    })),
  );
  pts.forEach((q, i) => {
    const w = path.waypoints[i];
    w.prevC = { x: q.x - Math.cos(q.dir) * q.a, y: q.y - Math.sin(q.dir) * q.a };
    w.nextC = { x: q.x + Math.cos(q.dir) * q.b, y: q.y + Math.sin(q.dir) * q.b };
    w.linked = true;
    w.corner = false;
    if (q.optimizerAdded) w.optimizerAdded = true;
  });
  return { path, constraints };
}

function inProcessEvaluator(): RouteCandidateEvaluator {
  return {
    parallelism: 2,
    probe: async (source, geometry) => probeRouteCandidate(source, geometry),
    evaluate: async (source, geometry, limits) => evaluateRouteCandidate(source, geometry, limits),
    qualifySeed: async (source) => qualifyRouteSeed(source),
  };
}

describe("general point constraints in Optimize", () => {
  it("rejects malformed point constraint definitions and out-of-range knot headings", () => {
    const robot = newRobot();
    const path = blankPath("bad-constraint", robot);
    path.waypoints = buildWaypoints([
      { x: -1, y: 0, theta: 0, thetaOn: true, stop: true },
      { x: 1, y: 0, theta: 0, thetaOn: true, stop: true },
    ]);

    const badRange = optimizeRouteFinal({
      path,
      robot,
      pointConstraints: [{ robotPoint: { x: 0.4, y: 0 }, fieldPoint: { x: 0, y: 0 }, maxDistanceM: 0.05, startWaypoint: 0, endWaypoint: 5 }],
    });
    expect(badRange.status).toBe("unsupported");

    const badBand = optimizeRouteFinal({
      path,
      robot,
      pointConstraints: [{ robotPoint: { x: 0, y: 0 }, fieldPoint: { x: 0, y: 0 }, minDistanceM: 0.2, maxDistanceM: 0.1, startWaypoint: 0, endWaypoint: 1 }],
    });
    expect(badBand.status).toBe("unsupported");

    const badGeom = geometryFromPath(path);
    badGeom.knots[0].thetaOn = true;
    badGeom.knots[0].theta = 1e9;
    expect(routeGeometryShapeError(badGeom)).not.toBeNull();
  });

  it("rejects a trajectory that meets waypoints but exceeds maxDistanceM between samples", () => {
    const robot = newRobot();
    const part = { x: 0.47, y: 0 };
    const spot = { x: 0, y: 0 };
    const a = centerForPart(spot, 0, part);
    const b = centerForPart(spot, Math.PI / 2, part);
    // Deliberately pull handles way outward so endpoints match 0 cm but mid-segment bows far off the spot.
    const path = blankPath("bowed", robot);
    path.waypoints = buildWaypoints([
      { x: -2, y: -2, theta: 0, thetaOn: true, stop: true },
      { x: a.x, y: a.y, theta: 0, thetaOn: true, stop: false },
      { x: b.x, y: b.y, theta: 90, thetaOn: true, stop: false },
      { x: 2, y: 2, theta: 90, thetaOn: true, stop: true },
    ]);
    // Pull linked handles wide so endpoints sit at 0 cm error while the mid-segment bows far off the spot.
    path.waypoints[1].prevC = { x: a.x - 0.8, y: a.y - 0.8 };
    path.waypoints[1].nextC = { x: a.x + 0.8, y: a.y + 0.8 };
    path.waypoints[2].prevC = { x: b.x + 0.8, y: b.y - 0.8 };
    path.waypoints[2].nextC = { x: b.x - 0.8, y: b.y + 0.8 };
    const constraints: PointConstraint[] = [
      { robotPoint: part, fieldPoint: spot, maxDistanceM: 0.05, startWaypoint: 1, endWaypoint: 2, flexibleWaypoints: true },
    ];
    const geom = geometryFromPath(path);
    const applied = applyRoute(path, geom, constraints);
    const plan = pathTrajectory(applied, robot);
    const issue = pointConstraintIssue({ path: applied, robot, pointConstraints: constraints }, plan, constraints);
    expect(issue).toBeDefined();
    expect(issue!.concrete).toBe(true);
    expect(issue!.message).toMatch(/Point constraint 0 exceeded limit/);

    const candidate = { ...plan, routeGeometry: geom, optimizedPath: applied };
    expect(routeCandidateFailure({ path: applied, robot, pointConstraints: constraints }, candidate)).toMatch(/Point constraint 0/);
  });

  it("speeds up a 90-degree point-constrained turn and survives Apply, replan, export and second Optimize", () => {
    const robot = newRobot();
    const { path, constraints } = buildConstrainedPath(robot, [
      { x: -1.8, y: 2.2, hDeg: -15 },
      { x: 0, y: 0, part: { x: 0.47, y: 0 }, arriveDeg: -15, leaveDeg: 75, tolM: 0.05 },
      { x: 1.8, y: 2.2, hDeg: 75 },
    ], "swivel-roundtrip");
    const input = { path, robot, pointConstraints: constraints };
    const before = pathTrajectory(path, robot);

    const opt1 = optimizeRouteFinal(input, { budgetTier: "stress" });
    expect(opt1.status).toBe("feasible");
    expect(opt1.candidate).toBeDefined();
    const cand1 = opt1.candidate!;
    expect(cand1.totalTimeS).toBeLessThan(before.totalTimeS - 0.15);
    expect(routeCandidateFailure(input, cand1)).toBeUndefined();

    const { taskConstraints } = routeTaskWithConstraints(path, constraints);
    const fine1 = remapPointConstraintsToFine(taskConstraints, cand1.routeGeometry!.requiredPointIndices);
    const m1 = measurePointConstraintsOnSamples(cand1.samples, cand1.waypointSampleIndices!, fine1, 4, 0);
    expect(m1.maxDistancesM[0]).toBeLessThanOrEqual(0.05 + 1e-9);
    const i0 = cand1.waypointSampleIndices![fine1[0].startWaypoint];
    const i1 = cand1.waypointSampleIndices![fine1[0].endWaypoint];
    const vmin = Math.min(...cand1.samples.slice(i0, i1 + 1).map((s) => s.velocityMps));
    expect(vmin).toBeGreaterThanOrEqual(0.3);

    // Apply -> replan -> BDX & RobotTrajectory export
    const applied = applyRoute(path, cand1.routeGeometry!, constraints);
    const replan = pathTrajectory(applied, robot);
    expect(replan.totalTimeS).toBeCloseTo(cand1.totalTimeS, 6);
    expect(pointConstraintIssue({ path: applied, robot }, replan, fine1)).toBeUndefined();

    const project = createDemoProject();
    project.robot = robot;
    project.paths = [{ ...applied, id: "p1", name: "swivel-roundtrip" }];
    project.routines = [{ id: "r1", name: "Auto", nodes: [{ id: "n1", type: "path", ref: "p1" }] }];
    project.activeRoutineId = "r1";
    project.editor = { activePathId: "p1" };
    expect(validateProject(project).ok).toBe(true);
    const bdx = buildBdxExport(project);
    const rtraj = buildRobotTrajectory(project, null);
    for (const exportedSamples of [bdx.paths[0].samples, rtraj.document.paths[0].samples]) {
      const arrivals = orderedWaypointSampleIndices(applied.waypoints, exportedSamples);
      const measured = measurePointConstraintsOnSamples(exportedSamples, arrivals, fine1, 4, 0);
      expect(measured.maxDistancesM[0]).toBeLessThanOrEqual(0.05 + 1e-9);
    }

    // Optimize a second time starting from the applied path and remapped constraints
    const opt2 = optimizeRouteFinal({ path: applied, robot, pointConstraints: fine1 }, { budgetTier: "stress" });
    expect(opt2.status).toBe("feasible");
    expect(opt2.candidate).toBeDefined();
    expect(opt2.candidate!.totalTimeS).toBeLessThanOrEqual(cand1.totalTimeS + 0.01);
    expect(routeCandidateFailure({ path: applied, robot, pointConstraints: fine1 }, opt2.candidate!)).toBeUndefined();
  }, 45_000);

  it("handles a side intake and two sequential constraints in one path", () => {
    const robot = newRobot();
    const { path, constraints } = buildConstrainedPath(robot, [
      { x: -2.0, y: -2.6, hDeg: 110 },
      { x: -0.7, y: -0.8, part: { x: 0, y: -0.47 }, arriveDeg: 110, leaveDeg: 170, tolM: 0.05 },
      { x: 0.7, y: 0.8, part: { x: 0, y: -0.47 }, arriveDeg: 140, leaveDeg: 205, tolM: 0.05 },
      { x: 2.0, y: 2.6, hDeg: 205 },
    ], "two-side-swivels");
    const input = { path, robot, pointConstraints: constraints };
    const before = pathTrajectory(path, robot);
    const opt = optimizeRouteFinal(input, { budgetTier: "stress" });
    expect(opt.status).toBe("feasible");
    expect(opt.candidate).toBeDefined();
    expect(opt.candidate!.totalTimeS).toBeLessThan(before.totalTimeS);
    expect(routeCandidateFailure(input, opt.candidate!)).toBeUndefined();

    const { taskConstraints } = routeTaskWithConstraints(path, constraints);
    const fine = remapPointConstraintsToFine(taskConstraints, opt.candidate!.routeGeometry!.requiredPointIndices);
    const m = measurePointConstraintsOnSamples(opt.candidate!.samples, opt.candidate!.waypointSampleIndices!, fine, 4, 0);
    expect(m.maxDistancesM[0]).toBeLessThanOrEqual(0.05 + 1e-9);
    expect(m.maxDistancesM[1]).toBeLessThanOrEqual(0.05 + 1e-9);
  }, 45_000);

  it("supports general distance-band (annulus) and single-waypoint point constraints", () => {
    const robot = newRobot();
    // Distance band: keep center within [2.5, 2.9] m of Blue HUB center (3.645, 0)
    const hub = { x: 3.645, y: 0 };
    const rMid = 2.7;
    const a0 = Math.PI - 0.65;
    const a1 = Math.PI + 0.65;
    const bandPath = blankPath("annulus", robot);
    bandPath.waypoints = buildWaypoints([
      { x: -1.0, y: 2.2, theta: 0, thetaOn: true, stop: true },
      { x: hub.x + Math.cos(a0) * rMid, y: hub.y + Math.sin(a0) * rMid, theta: 0, thetaOn: true, stop: false },
      { x: hub.x + Math.cos(a1) * rMid, y: hub.y + Math.sin(a1) * rMid, theta: 0, thetaOn: true, stop: false },
      { x: -1.0, y: -2.2, theta: 0, thetaOn: true, stop: true },
    ]);
    const bandC: PointConstraint[] = [
      { robotPoint: { x: 0, y: 0 }, fieldPoint: hub, minDistanceM: 2.5, maxDistanceM: 2.9, startWaypoint: 1, endWaypoint: 2, flexibleWaypoints: true },
    ];
    const beforeBand = pathTrajectory(bandPath, robot);
    const optBand = optimizeRouteFinal({ path: bandPath, robot, pointConstraints: bandC }, { budgetTier: "stress" });
    expect(optBand.status).toBe("feasible");
    expect(optBand.candidate!.totalTimeS).toBeLessThan(beforeBand.totalTimeS - 0.2);
    expect(routeCandidateFailure({ path: bandPath, robot, pointConstraints: bandC }, optBand.candidate!)).toBeUndefined();
    const fineBand = remapPointConstraintsToFine(routeTaskWithConstraints(bandPath, bandC).taskConstraints, optBand.candidate!.routeGeometry!.requiredPointIndices);
    const mBand = measurePointConstraintsOnSamples(optBand.candidate!.samples, optBand.candidate!.waypointSampleIndices!, fineBand, 4, 0);
    expect(mBand.minDistancesM[0]).toBeGreaterThanOrEqual(2.5 - 1e-6);
    expect(mBand.maxDistancesM[0]).toBeLessThanOrEqual(2.9 + 1e-6);

    // Single-waypoint placement within 10 cm
    const dropPath = blankPath("dropoff", robot);
    dropPath.waypoints = buildWaypoints([
      { x: -2.0, y: -1.5, theta: 0, thetaOn: true, stop: true },
      { x: -0.45, y: 0.0, theta: 0, thetaOn: true, stop: false },
      { x: 2.0, y: 1.5, theta: 0, thetaOn: true, stop: true },
    ]);
    const dropC: PointConstraint[] = [
      { robotPoint: { x: 0.45, y: 0 }, fieldPoint: { x: 0, y: 0 }, maxDistanceM: 0.1, startWaypoint: 1, endWaypoint: 1, flexibleWaypoints: true },
    ];
    const optDrop = optimizeRouteFinal({ path: dropPath, robot, pointConstraints: dropC }, { budgetTier: "common" });
    expect(optDrop.status).toBe("feasible");
    expect(routeCandidateFailure({ path: dropPath, robot, pointConstraints: dropC }, optDrop.candidate!)).toBeUndefined();
  }, 45_000);

  it("detours around a solid HUB while keeping the constrained stretch within 5 cm", () => {
    const robot = newRobot();
    const { path, constraints } = buildConstrainedPath(robot, [
      { x: 5.6, y: 0.0, hDeg: 145 },
      { x: 1.6, y: 0.2, part: { x: 0.47, y: 0 }, arriveDeg: 145, leaveDeg: 225, tolM: 0.05 },
      { x: -0.5, y: 2.2, hDeg: 225 },
    ], "hub-detour-swivel");
    const input = { path, robot, pointConstraints: constraints };
    // Verify the unoptimized straight approach actually collides with the Blue HUB.
    expect(routeSafetyFailure(robot, pathTrajectory(path, robot))).toBeDefined();

    const opt = optimizeRouteFinal(input, { budgetTier: "stress" });
    expect(opt.status).toBe("feasible");
    expect(opt.candidate).toBeDefined();
    expect(routeSafetyFailure(robot, opt.candidate!)).toBeUndefined();
    expect(routeCandidateFailure(input, opt.candidate!)).toBeUndefined();
  }, 45_000);

  it("returns no-candidate honestly for unmeetable point constraints", () => {
    const robot = newRobot();
    // Contradictory simultaneous constraints 2 m apart on the same waypoint
    const p = blankPath("contradictory", robot);
    p.waypoints = buildWaypoints([
      { x: -2, y: -2, theta: 0, thetaOn: true, stop: true },
      { x: 0, y: 0, theta: 0, thetaOn: true, stop: false },
      { x: 2, y: 2, theta: 0, thetaOn: true, stop: true },
    ]);
    const contra = optimizeRouteFinal({
      path: p,
      robot,
      pointConstraints: [
        { robotPoint: { x: 0.47, y: 0 }, fieldPoint: { x: -1, y: 0 }, maxDistanceM: 0.05, startWaypoint: 1, endWaypoint: 1, flexibleWaypoints: true },
        { robotPoint: { x: 0.47, y: 0 }, fieldPoint: { x: 1, y: 0 }, maxDistanceM: 0.05, startWaypoint: 1, endWaypoint: 1, flexibleWaypoints: true },
      ],
    }, { budgetMs: 3000 });
    expect(contra.status).toBe("no-candidate");
    expect(contra.candidate).toBeUndefined();

    // Target inside the solid Blue HUB
    const { path: hubPath, constraints: hubC } = buildConstrainedPath(robot, [
      { x: 1.5, y: -1.5, hDeg: 0 },
      { x: 3.65, y: 0.0, part: { x: 0, y: 0 }, arriveDeg: 0, leaveDeg: 45, tolM: 0.05 },
      { x: 1.5, y: 1.5, hDeg: 45 },
    ], "inside-hub");
    const insideHub = optimizeRouteFinal({ path: hubPath, robot, pointConstraints: hubC }, { budgetMs: 3000 });
    expect(insideHub.status).toBe("no-candidate");
    expect(insideHub.candidate).toBeUndefined();
  }, 30_000);

  it("honors cancellation, tight time budgets, and parallel evaluator parity", async () => {
    const robot = newRobot();
    const { path, constraints } = buildConstrainedPath(robot, [
      { x: -1.8, y: -2.4, hDeg: -10 },
      { x: 0, y: 0, part: { x: 0.47, y: 0 }, arriveDeg: -10, leaveDeg: 50, tolM: 0.05 },
      { x: 1.8, y: 2.4, hDeg: 50 },
    ], "cancel-and-parallel");
    const input = { path, robot, pointConstraints: constraints };

    const cancelled = optimizeRouteFinal(input, { isCancelled: () => true });
    expect(cancelled).toMatchObject({ status: "cancelled", termination: "cancelled", candidate: undefined });

    const tight = optimizeRouteFinal(input, { budgetMs: 600 });
    expect(["feasible", "no-candidate"]).toContain(tight.status);
    if (tight.candidate) expect(routeCandidateFailure(input, tight.candidate)).toBeUndefined();

    const workLimited = optimizeRouteFinal(input, { budgetMs: 5000, maximumEvaluations: 1 });
    expect(workLimited.termination).toBe("work-budget");
    const workLimitedPar = await optimizeRouteFinalParallel(input, { budgetMs: 150, maximumEvaluations: 1 }, inProcessEvaluator());
    expect(workLimitedPar.termination).toBe("work-budget");

    const seq = optimizeRouteFinal(input, { budgetTier: "stress" });
    const par = await optimizeRouteFinalParallel(input, { budgetTier: "stress" }, inProcessEvaluator());
    expect(seq.status).toBe("feasible");
    expect(par.status).toBe("feasible");
    expect(par.candidate!.totalTimeS).toBeCloseTo(seq.candidate!.totalTimeS, 4);
    expect(routeCandidateFailure(input, par.candidate!)).toBeUndefined();

    // Drawn-shape search also preserves point constraints when present
    const shape = optimizeDrawnShapeFinal(input, 0.2, { budgetMs: 3000 });
    if (shape.candidate) expect(routeCandidateFailure(input, shape.candidate)).toBeUndefined();
  }, 45_000);

  it("ignores optimizerAdded headings on ordinary paths without pointConstraints", () => {
    const robot = newRobot();
    const path = blankPath("ordinary-opt-heading", robot);
    path.waypoints = buildWaypoints([
      { x: -1, y: 0, theta: 0, thetaOn: true, stop: true },
      { x: 0, y: 0, theta: 90, thetaOn: true, stop: false, optimizerAdded: true },
      { x: 1, y: 0, theta: 0, thetaOn: true, stop: true },
    ]);
    // Without pointConstraints, geometryFromPath and routeTask strip optimizerAdded headings just like main.
    const geom = geometryFromPath(path);
    expect(geom.knots[1].thetaOn).toBeUndefined();
    expect(geom.knots[1].theta).toBeUndefined();
    const { seed } = routeTask(path);
    expect(seed.knots[1].thetaOn).toBeUndefined();
    expect(seed.knots[1].theta).toBeUndefined();

    // Apply/Optimize without pointConstraints must not preserve that optimizerAdded heading.
    const applied = applyRoute(path, { ...seed, knots: seed.knots.map((k, i) => i === 1 ? { ...k, thetaOn: true, theta: 90 } : k) });
    expect(applied.waypoints[1].thetaOn).toBe(false);

    const routeRes = optimizeRouteFinal({ path, robot }, { budgetTier: "common" });
    expect(routeRes.status).toBe("feasible");
    const shapeRes = optimizeDrawnShapeFinal({ path, robot }, 0.35, { budgetTier: "common" });
    expect(shapeRes.status).toBe("feasible");
    // Straight 2 m path with 0 deg heading at both ends should not take a 90 deg detour turn.
    expect(shapeRes.candidate!.totalTimeS).toBeLessThan(0.95);
    expect(routeRes.candidate!.totalTimeS).toBeLessThan(0.95);
  }, 30_000);

  it("certifies continuous sample interpolation and rejects between-sample upper and lower violations", () => {
    // Counterexample 1: stationary 90-degree turn where all endpoints and quarter-steps stay
    // strictly inside 5.0 cm, while u = 1/8 reaches 5.00003 cm.
    const r = 0.025;
    const peakAngle = Math.PI / 16;
    const targetMax = {
      x: -(0.0500003 - r) * Math.cos(peakAngle),
      y: -(0.0500003 - r) * Math.sin(peakAngle),
    };
    const samplesTurn = [
      { x: 0, y: 0, headingRad: 0 },
      { x: 0, y: 0, headingRad: Math.PI / 2 },
    ];
    const turnC: PointConstraint[] = [
      { robotPoint: { x: r, y: 0 }, fieldPoint: targetMax, maxDistanceM: 0.05, startWaypoint: 0, endWaypoint: 1 },
    ];
    // Fixed quarter-step sampling misses this violation completely, while continuous certification catches it.
    expect(measurePointConstraintsOnSamples(samplesTurn, [0, 1], turnC, 4, 0).maxExcessM).toBe(0);
    const turnIssue = certifyPointConstraintsOnSamples(samplesTurn, [0, 1], turnC, "test-turn");
    expect(turnIssue).toBeDefined();
    expect(turnIssue!.concrete).toBe(true);

    // Counterexample 2: straight path from (-2, 0) to (2, 0) crossing (0.0024, 0) with minDistanceM = 0.002.
    const robot = newRobot();
    const straight = blankPath("min-dist-cross", robot);
    straight.waypoints = buildWaypoints([
      { x: -2, y: 0, theta: 0, thetaOn: true, stop: true },
      { x: 2, y: 0, theta: 0, thetaOn: true, stop: true },
    ]);
    const minBandC: PointConstraint[] = [
      { robotPoint: { x: 0, y: 0 }, fieldPoint: { x: 0.0024, y: 0 }, minDistanceM: 0.002, maxDistanceM: 3.0, startWaypoint: 0, endWaypoint: 1 },
    ];
    const plan = pathTrajectory(straight, robot);
    const minIssue = pointConstraintIssue({ path: straight, robot, pointConstraints: minBandC }, plan, minBandC);
    expect(minIssue).toBeDefined();
    expect(minIssue!.concrete).toBe(true);

    // Counterexample 3: non-finite singleton pose fails closed.
    const nanIssue = certifyPointConstraintsOnSamples(
      [{ x: 0, y: 0, headingRad: Number.NaN }],
      [0],
      [{ robotPoint: { x: 0.47, y: 0 }, fieldPoint: { x: 0.47, y: 0 }, maxDistanceM: 0.05, startWaypoint: 0, endWaypoint: 0 }],
      "nan-singleton",
    );
    expect(nanIssue).toBeDefined();
    expect(nanIssue!.concrete).toBe(false);

    // Counterexample 4: buildRobotBinary densification (densifyRobotSamples) can shift an
    // intermediate sample past maxDistanceM even when un-densified result.samples stays inside.
    const slowPath = blankPath("binary-densify-edge", robot);
    slowPath.constraints = {
      ...slowPath.constraints,
      maxVel: 0.06,
      followRobotMax: (slowPath.constraints.followRobotMax ?? []).filter((limit) => limit !== "maxVel"),
    };
    const p0 = { x: -0.16, y: 0 };
    const p1 = { x: -0.13856406460551018, y: -0.08 };
    const dx = (p1.x - p0.x) / 3;
    const dy = (p1.y - p0.y) / 3;
    slowPath.waypoints = buildWaypoints([
      { ...p0, theta: 0, thetaOn: true, stop: true, prevC: { x: p0.x - dx, y: p0.y - dy }, nextC: { x: p0.x + dx, y: p0.y + dy } },
      { ...p1, theta: 30, thetaOn: true, stop: true, prevC: { x: p1.x - dx, y: p1.y - dy }, nextC: { x: p1.x + dx, y: p1.y + dy } },
    ]);
    const slowC: PointConstraint[] = [
      {
        robotPoint: { x: 0.16, y: 0 },
        fieldPoint: { x: 0.048292626, y: 0.01293997 },
        maxDistanceM: 0.05,
        startWaypoint: 0,
        endWaypoint: 1,
      },
    ];
    const slowPlan = pathTrajectory(slowPath, robot);
    expect(certifyPointConstraintsOnSamples(slowPlan.samples, slowPlan.waypointSampleIndices!, slowC, "raw")).toBeUndefined();
    const binaryIssue = pointConstraintIssue({ path: slowPath, robot, pointConstraints: slowC }, slowPlan, slowC);
    expect(binaryIssue).toBeDefined();
    expect(binaryIssue!.concrete).toBe(true);
    expect(binaryIssue!.message).toContain("densified binary samples");
    // Confirm the actual decoded .bdx binary also reproduces the violation.
    const slowProj = createDemoProject();
    slowProj.robot = robot;
    slowProj.paths = [{ ...slowPath, id: "p1", name: "slow" }];
    slowProj.routines = [{ id: "r1", name: "Auto", nodes: [{ id: "n1", type: "path", ref: "p1" }] }];
    slowProj.activeRoutineId = "r1";
    slowProj.editor = { activePathId: "p1" };
    const decoded = decodeBdx(buildRobotBinary(slowProj, { kind: "path", id: "p1" }, bdxBindingsFromDefinitions(null, [], {})).bytes);
    expect(decoded.samples.length).toBeGreaterThan(slowPlan.samples.length);
    const decodedArrivals = orderedWaypointSampleIndices(slowPath.waypoints, decoded.samples);
    expect(certifyPointConstraintsOnSamples(decoded.samples, decodedArrivals, slowC, "decoded-bdx")).toBeDefined();
  }, 30_000);
});
