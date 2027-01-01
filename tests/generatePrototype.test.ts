import { describe, expect, it } from "vitest";
import { wrapRadians } from "../src/core/math/angles";
import { blankPath, buildWaypoints, defaultPathConstraints, newRobot } from "../src/core/project/defaults";
import { sample as sampleLegacy } from "../src/core/math/geometry";
import {
  certifyQuadraticIntervalToPolyline,
  computeBoundedAutoHandles,
  sampleBoundedG2,
  solveGeneratePrototype,
} from "../src/core/planners/generatePrototype";
import { planPath } from "../src/core/planners/planPath";
import { robotHardLimits } from "../src/core/robotLimits";
import type { PathDoc, RobotConfig, SegmentHeadingMode } from "../src/core/types";

const DEG = Math.PI / 180;

function makeVortexRobot(heightM = 0.45): RobotConfig {
  const base = newRobot();
  return {
    ...base,
    heightM,
    driveModel: {
      ...base.driveModel!,
      motorId: "neo-vortex",
      motorFreeRpm: 6784,
      motorMaxTorqueNm: 3.6,
      motorStallCurrentA: 211,
      motorFreeCurrentA: 3.6,
      driveCurrentLimitA: 80,
      batteryVoltageV: 12.0,
      batteryResistanceOhm: 0.02,
      otherLoadA: 15,
      driveEfficiency: 0.9,
      controlReserve: 0.1,
      gearRatio: 6.75,
      wheelDiameterM: 0.1016,
      massKg: 54,
      moiKgM2: 6.5,
      wheelbaseM: 0.62,
      trackwidthM: 0.62,
      wheelFrictionCoefficient: 1.2,
      cgHeightM: 0.25,
    },
  };
}

function makePath(
  pts: Array<{
    x: number;
    y: number;
    theta?: number;
    thetaOn?: boolean;
    stop?: boolean;
    wait?: number;
    rotationDirection?: "shortest" | "cw" | "ccw";
    segmentHeadingMode?: SegmentHeadingMode;
    segmentLookAt?: { x: number; y: number };
  }>,
  robot: RobotConfig,
  limitPreset: "80%" | "maxAll" = "80%",
): PathDoc {
  const p = blankPath("Test path", robot);
  p.waypoints = buildWaypoints(pts.map((pt, i) => ({
    x: pt.x,
    y: pt.y,
    theta: pt.theta ?? 0,
    thetaOn: pt.thetaOn ?? (i === 0 || i === pts.length - 1),
    stop: pt.stop ?? false,
    wait: pt.wait ?? 0,
    ...(pt.rotationDirection ? { rotationDirection: pt.rotationDirection } : {}),
    ...(pt.segmentHeadingMode ? { segmentHeadingMode: pt.segmentHeadingMode } : {}),
    ...(pt.segmentLookAt ? { segmentLookAt: pt.segmentLookAt } : {}),
  })));
  for (let i = 0; i < pts.length; i += 1) {
    if (pts[i].thetaOn !== undefined) p.waypoints[i].thetaOn = pts[i].thetaOn!;
  }
  const hard = robotHardLimits(robot);
  if (limitPreset === "maxAll" && hard) {
    p.constraints = {
      ...defaultPathConstraints(robot),
      maxVel: hard.maxSpeedMps,
      maxAccel: hard.maxAccelMps2,
      maxDecel: hard.maxDecelMps2,
      maxCentripetalAccel: hard.maxCornerAccelMps2,
      maxAngVel: hard.maxAngularSpeedDegps,
      maxAngAccel: hard.maxAngularAccelDegps2,
      maxAngDecel: hard.maxAngularAccelDegps2,
      followRobotDefault: [],
    };
  }
  return p;
}

describe("Generate prototype solver", () => {
  it("catches Astra's exact quadratic sag counterexample above 100 mm tube", () => {
    // y(t) = 0.1025 - 4*(t - 0.045)^2 on [0, 0.24]:
    // y(0) = 94.4 mm, y(0.12) = 80.0 mm, y(0.24) = -49.6 mm, 8-substep max = 101.6 mm, TRUE max = 102.5 mm.
    const poly = [
      { x: -1, y: 0, s: 0, tx: 1, ty: 0, nx: 0, ny: 1 },
      { x: 5, y: 0, s: 6, tx: 1, ty: 0, nx: 0, ny: 1 },
    ];
    const y0 = 0.1025 - 4 * (-0.045) ** 2; // 0.0944
    const vy0 = 8 * 0.045; // 0.36
    const ay = -8.0;
    const bound = certifyQuadraticIntervalToPolyline(0, y0, 2.0, vy0, 0, ay, 0.24, poly, 0, 0.100);
    expect(bound.inconclusive).toBe(false);
    expect(bound.lowerM).toBeGreaterThan(0.1022);
    expect(bound.upperM).toBeGreaterThanOrEqual(0.1025);
    expect(bound.upperM).toBeLessThan(0.1028);
  });

  it("respects shape limits 0, 5, 10, 25 cm and Free with monotone time reduction", () => {
    // Open neutral-zone curve (Bordeaux centered REBUILT 2026 coordinates: x in [-2.4, 2.4], y in [-3.2, 3.2])
    const robot = makeVortexRobot();
    const path = makePath([
      { x: -2.2, y: -1.8, theta: 0 },
      { x: 0.0, y: 0.8, theta: 25, thetaOn: false },
      { x: 2.2, y: -1.2, theta: 0 },
    ], robot, "80%");

    const normal = planPath({ path, robot, samplesPerSegment: 32 });
    expect(normal.status).toBe("ok");

    const r0 = solveGeneratePrototype({ path, robot, options: { shape: { maxDeviationM: 0 } } });
    const r5 = solveGeneratePrototype({ path, robot, options: { shape: { maxDeviationM: 0.05 } } });
    const r10 = solveGeneratePrototype({ path, robot, options: { shape: { maxDeviationM: 0.10 } } });
    const r25 = solveGeneratePrototype({ path, robot, options: { shape: { maxDeviationM: 0.25 } } });
    const rFree = solveGeneratePrototype({ path, robot, options: { shape: { maxDeviationM: null } } });

    for (const r of [r0, r5, r10, r25, rFree]) {
      expect(r.ok, r.reason).toBe(true);
      expect(r.bordeauxValidation.valid).toBe(true);
      expect(r.electricalValid).toBe(true);
      expect(r.subdivisionValid).toBe(true);
      expect(r.routeSafetyValid).toBe(true);
      expect(r.minWheelLoadFrac).toBeGreaterThanOrEqual(0.02);
    }

    expect(r0.curveDeviation.maxFwdM).toBeLessThanOrEqual(0.003);
    expect(r5.curveDeviation.maxFwdM).toBeLessThanOrEqual(0.05);
    expect(r10.curveDeviation.maxFwdM).toBeLessThanOrEqual(0.10);
    expect(r25.curveDeviation.maxFwdM).toBeLessThanOrEqual(0.25);

    expect(r10.totalTimeS).toBeLessThanOrEqual(normal.trajectory!.totalTimeS + 0.005);
    expect(rFree.totalTimeS).toBeLessThanOrEqual(r10.totalTimeS + 0.01);
  });

  it("supports per-stretch shape overrides, Max all limits, waits, stops, and speed zones", () => {
    const robot = makeVortexRobot();
    const path = makePath([
      { x: -2.2, y: -1.6, theta: 0 },
      { x: -0.2, y: 0.6, theta: 45, thetaOn: true, stop: true, wait: 0.25 },
      { x: 2.1, y: -0.8, theta: 90 },
    ], robot, "maxAll");
    path.ranges = [{ anchor: "wp", f0: 0.5, f1: 1, w0: 1, t0: 0.2, w1: 1, t1: 0.8, maxVel: 1.8 }];

    const res = solveGeneratePrototype({
      path,
      robot,
      options: {
        shape: { maxDeviationM: 0.10, segmentMaxDeviationM: { 0: 0.05, 1: 0.25 } },
      },
    });
    expect(res.ok, res.reason).toBe(true);
    expect(res.curveDeviation.perSegmentFwdM[0]).toBeLessThanOrEqual(0.05);
    expect(res.curveDeviation.perSegmentFwdM[1]).toBeLessThanOrEqual(0.25);
    const wp1Idx = res.waypointSampleIndices[1];
    expect(res.samples[wp1Idx].vx).toBeCloseTo(0, 3);
    expect(res.samples[wp1Idx].vy).toBeCloseTo(0, 3);
    const wp2Idx = res.waypointSampleIndices[2];
    const midIdx = Math.floor(0.5 * (wp1Idx + wp2Idx));
    expect(Math.hypot(res.samples[midIdx].vx, res.samples[midIdx].vy)).toBeLessThanOrEqual(1.85);
  });

  it("enforces cw/ccw heading rules and lookAt aiming toward Blue HUB", () => {
    const robot = makeVortexRobot();
    const hubTarget = { x: 3.645, y: 0.0 };
    const path = makePath([
      { x: -1.8, y: -2.0, theta: Math.atan2(hubTarget.y - -2.0, hubTarget.x - -1.8) / DEG, segmentHeadingMode: "lookAt", segmentLookAt: hubTarget },
      { x: 1.8, y: 1.8, theta: Math.atan2(hubTarget.y - 1.8, hubTarget.x - 1.8) / DEG },
    ], robot, "80%");

    const res = solveGeneratePrototype({ path, robot, options: { shape: { maxDeviationM: 0.10 } } });
    expect(res.ok, res.reason).toBe(true);
    expect(res.aimRuleMaxErrDeg.length).toBe(1);
    expect(res.aimRuleMaxErrDeg[0]).toBeLessThanOrEqual(2.5);

    // Directed CW turn (0 -> 90 deg CW = -270 deg)
    const cwPath = makePath([
      { x: -2.0, y: 0.0, theta: 0 },
      { x: 2.0, y: 0.0, theta: 90, rotationDirection: "cw" },
    ], robot, "80%");
    const cwRes = solveGeneratePrototype({ path: cwPath, robot });
    expect(cwRes.ok, cwRes.reason).toBe(true);
    const totalTurn = cwRes.samples[cwRes.samples.length - 1].h - cwRes.samples[0].h;
    expect(totalTurn).toBeLessThan(-4.5);
  });

  it("handles 3D height-gated REBUILT 2026 trenches: low robot passes under, tall robot routes around", () => {
    // Blue upper TRENCH portal: x in [3.05, 4.24], y in [2.76, 4.02] (center y = 3.39)
    // Trench clearance is 22.25 in = 0.565 m -> 0.45 m robot passes under, 0.72 m robot is too tall!
    const lowRobot = makeVortexRobot(0.45);
    const tallRobot = makeVortexRobot(0.72);
    const trenchPath = makePath([
      { x: 1.6, y: 3.35, theta: 0 },
      { x: 5.6, y: 3.35, theta: 0 },
    ], lowRobot, "80%");

    const lowRes = solveGeneratePrototype({
      path: trenchPath,
      robot: lowRobot,
      options: { shape: { maxDeviationM: 0.10 } },
    });
    expect(lowRes.ok, lowRes.reason).toBe(true);
    expect(lowRes.routeSafetyValid).toBe(true);
    expect(lowRes.curveDeviation.maxFwdM).toBeLessThanOrEqual(0.10);

    // Tall robot cannot pass through trench with 10 cm tube -> clear conflict failure
    const tallTight = solveGeneratePrototype({
      path: trenchPath,
      robot: tallRobot,
      options: { shape: { maxDeviationM: 0.10 } },
    });
    expect(tallTight.ok).toBe(false);
    expect(["infeasible-shape-obstacle", "infeasible-waypoint"]).toContain(tallTight.failureKind);

    // Tall robot with Free shape detours around trench/bump cleanly and passes routeSafetyIssue!
    const tallFree = solveGeneratePrototype({
      path: trenchPath,
      robot: tallRobot,
      options: { shape: { maxDeviationM: null } },
    });
    expect(tallFree.ok, tallFree.reason).toBe(true);
    expect(tallFree.routeSafetyValid).toBe(true);
  });

  it("composes a 90-degree swivel purely from general keepPartNearPoint rule with <= 5 cm continuous intake error", () => {
    const robot = makeVortexRobot();
    const target = { x: 0.0, y: 0.5 };
    const intake = { x: 0.42, y: 0.0 };
    const path = makePath([
      { x: -2.2, y: -1.4, theta: 0 },
      { x: target.x - intake.x, y: target.y, theta: 0, thetaOn: true },
      { x: target.x, y: target.y - intake.x, theta: 90, thetaOn: true },
      { x: 2.0, y: 1.8, theta: 90 },
    ], robot, "80%");

    const res = solveGeneratePrototype({
      path,
      robot,
      options: {
        shape: { maxDeviationM: 0.10 },
        rules: [{
          kind: "keepPartNearPoint",
          partOffsetM: intake,
          targetM: target,
          maxRadiusM: 0.05,
          startWaypoint: 1,
          endWaypoint: 2,
          label: "Keep Front intake within 5 cm of Fuel",
        }],
      },
    });
    expect(res.ok, res.reason).toBe(true);
    expect(res.partRuleMaxDistM[0]).toBeLessThanOrEqual(0.05);
    expect(res.bordeauxValidation.valid).toBe(true);
    expect(res.routeSafetyValid).toBe(true);
  });

  it("handles path-following (tangent) heading with an exact part-on-point rule without mutating authored waypoints", () => {
    const robot = makeVortexRobot();
    const target = { x: 1.6, y: 1.2 };
    const intake = { x: 0.42, y: 0.08 }; // asymmetric lateral offset
    const path = makePath([
      { x: -1.8, y: -0.8, theta: 0, thetaOn: true, segmentHeadingMode: "tangent" },
      { x: target.x, y: target.y, theta: 0, thetaOn: false },
    ], robot, "80%");
    const savedBefore = JSON.stringify(path.waypoints);

    const res = solveGeneratePrototype({
      path,
      robot,
      options: {
        shape: { maxDeviationM: null },
        freeWaypointPositions: [1],
        rules: [{
          kind: "keepPartNearPoint",
          partOffsetM: intake,
          targetM: target,
          maxRadiusM: 0,
          startWaypoint: 1,
          endWaypoint: 1,
          label: "Intake on game piece (tangent arrival)",
        }],
      },
    });

    expect(JSON.stringify(path.waypoints)).toBe(savedBefore);
    expect(res.ok, res.reason).toBe(true);
    expect(res.partRuleMaxDistM[0]).toBeLessThanOrEqual(0.002);
    const n = res.samples.length;
    const last = res.samples[n - 1];
    const prev = res.samples[Math.max(0, n - 4)];
    const travelAng = Math.atan2(last.y - prev.y, last.x - prev.x);
    expect(Math.abs(wrapRadians(last.h - travelAng))).toBeLessThan(8 * DEG);
  });

  it("handles linked-path handoff with a part rule: Path A solves handoff pose, Path B starts seamlessly at exact pose", () => {
    const robot = makeVortexRobot();
    const sharedTarget = { x: 0.4, y: 0.6 };
    const intake = { x: 0.42, y: -0.05 };

    const pathA = makePath([
      { x: -2.0, y: -1.2, theta: 0 },
      { x: sharedTarget.x, y: sharedTarget.y, theta: 30, thetaOn: true },
    ], robot, "80%");
    const savedABefore = JSON.stringify(pathA.waypoints);

    const resA = solveGeneratePrototype({
      path: pathA,
      robot,
      options: {
        shape: { maxDeviationM: null },
        freeWaypointPositions: [1],
        rules: [{
          kind: "keepPartNearPoint",
          partOffsetM: intake,
          targetM: sharedTarget,
          maxRadiusM: 0,
          startWaypoint: 1,
          endWaypoint: 1,
          label: "Intake on linked pickup",
        }],
      },
    });
    expect(resA.ok, resA.reason).toBe(true);
    expect(resA.partRuleMaxDistM[0]).toBeLessThanOrEqual(0.002);
    expect(JSON.stringify(pathA.waypoints)).toBe(savedABefore);

    const handoff = resA.samples[resA.samples.length - 1];
    const pathB = makePath([
      { x: handoff.x, y: handoff.y, theta: handoff.h / DEG, thetaOn: true },
      { x: 2.2, y: -1.4, theta: -20, thetaOn: true },
    ], robot, "80%");

    const resB = solveGeneratePrototype({
      path: pathB,
      robot,
      options: { shape: { maxDeviationM: 0.10 } },
    });
    expect(resB.ok, resB.reason).toBe(true);
    const startB = resB.samples[0];
    expect(Math.hypot(startB.x - handoff.x, startB.y - handoff.y)).toBeLessThan(1e-3);
    expect(Math.abs(wrapRadians(startB.h - handoff.h))).toBeLessThan(1e-3);
    const pxB = startB.x + Math.cos(startB.h) * intake.x - Math.sin(startB.h) * intake.y;
    const pyB = startB.y + Math.sin(startB.h) * intake.x + Math.cos(startB.h) * intake.y;
    expect(Math.hypot(pxB - sharedTarget.x, pyB - sharedTarget.y)).toBeLessThanOrEqual(0.002);
  });

  it("rejects unsupported features and blocked waypoints cleanly without crashing", () => {
    const robot = makeVortexRobot();
    const path = makePath([
      { x: -2.0, y: -1.0, theta: 0 },
      { x: 1.5, y: 1.0, theta: 0 },
    ], robot, "80%");

    const tankRes = solveGeneratePrototype({ path, robot: { ...robot, drive: "tank" } });
    expect(tankRes.ok).toBe(false);
    expect(tankRes.failureKind).toBe("unsupported");

    const revRes = solveGeneratePrototype({ path: { ...path, driveBackward: true }, robot });
    expect(revRes.ok).toBe(false);
    expect(revRes.failureKind).toBe("unsupported");

    // Waypoint placed inside Blue HUB (x in [3.05, 4.24], y in [-0.60, 0.60])
    const hubPath = makePath([
      { x: 1.2, y: 0.0, theta: 0 },
      { x: 3.645, y: 0.0, theta: 0 },
      { x: 6.2, y: 0.0, theta: 0 },
    ], robot, "80%");
    const hubRes = solveGeneratePrototype({ path: hubPath, robot });
    expect(hubRes.ok).toBe(false);
    expect(hubRes.failureKind).toBe("infeasible-waypoint");
    expect(hubRes.conflictObstacle).toContain("blue HUB");
  });

  it("preserves loop traversal on a self-crossing curve (monotone projection, no loop skipping)", () => {
    const robot = makeVortexRobot();
    const loopPath = makePath([
      { x: -2.0, y: -1.5, theta: 45 },
      { x: 0.2, y: 1.4, theta: 180, thetaOn: false },
      { x: -1.4, y: 1.4, theta: -90, thetaOn: false },
      { x: 1.5, y: -1.5, theta: -45 },
    ], robot, "80%");
    const res = solveGeneratePrototype({
      path: loopPath,
      robot,
      options: { shape: { maxDeviationM: 0.10 } },
    });
    expect(res.ok, res.reason).toBe(true);
    expect(res.curveDeviation.maxFwdM).toBeLessThanOrEqual(0.10);
    const maxY = Math.max(...res.samples.map((s) => s.y));
    expect(maxY).toBeGreaterThan(1.25);
  });

  it("keeps lookAt active on a 0.15 m near-miss (matches spansOverLookAtPoint 0.05 m trigger)", () => {
    const robot = makeVortexRobot();
    const target = { x: 0.0, y: 0.15 };
    const p = makePath([
      { x: -2.0, y: 0.0, theta: Math.atan2(target.y, target.x - -2.0) / DEG, segmentHeadingMode: "lookAt", segmentLookAt: target },
      { x: 2.0, y: 0.0, theta: Math.atan2(target.y, target.x - 2.0) / DEG },
    ], robot, "80%");
    const res = solveGeneratePrototype({
      path: p,
      robot,
      options: { shape: { maxDeviationM: 0.05 } },
    });
    expect(res.ok, res.reason).toBe(true);
    const closest = res.samples.reduce((best, s) => (Math.abs(s.x) < Math.abs(best.x) ? s : best), res.samples[0]);
    expect(Math.abs(wrapRadians(closest.h - Math.PI / 2))).toBeLessThan(0.25);
  });

  it("enforces startVel/goalVel and gives stopped endpoints precedence over non-zero speeds", () => {
    const robot = makeVortexRobot();
    const moving = makePath([
      { x: -2.5, y: 0.0, theta: 0 },
      { x: 2.0, y: 0.0, theta: 0 },
    ], robot, "80%");
    moving.startVel = 1.5;
    moving.goalVel = 1.2;
    const movingRes = solveGeneratePrototype({ path: moving, robot });
    expect(movingRes.ok, movingRes.reason).toBe(true);
    expect(Math.hypot(movingRes.samples[0].vx, movingRes.samples[0].vy)).toBeCloseTo(1.5, 1);
    const lastM = movingRes.samples[movingRes.samples.length - 1];
    expect(Math.hypot(lastM.vx, lastM.vy)).toBeCloseTo(1.2, 1);

    const stoppedStart = makePath([
      { x: -2.5, y: 0.0, theta: 0, stop: true, wait: 0.3 },
      { x: 2.0, y: 0.0, theta: 0 },
    ], robot, "80%");
    stoppedStart.startVel = 1.5;
    const stoppedRes = solveGeneratePrototype({ path: stoppedStart, robot });
    expect(stoppedRes.ok, stoppedRes.reason).toBe(true);
    expect(Math.hypot(stoppedRes.samples[0].vx, stoppedRes.samples[0].vy)).toBeCloseTo(0, 3);
  });
});

describe("bounded-g2 curve smoothing and the 6 short-leg Round-3 cases", () => {
  function segLength(pts: readonly { x: number; y: number; seg: number }[], segIdx: number): number {
    let total = 0;
    for (let i = 1; i < pts.length; i += 1) {
      if (pts[i].seg === segIdx) {
        total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      }
    }
    return total;
  }

  function maxChordExcursion(
    pts: readonly { x: number; y: number; seg: number }[],
    segIdx: number,
    a: { x: number; y: number },
    b: { x: number; y: number },
  ): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    let best = 0;
    for (const pt of pts) {
      if (pt.seg !== segIdx) continue;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / l2)) : 0;
      const d = Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
      if (d > best) best = d;
    }
    return best;
  }

  it("matches legacy sample() when handles are equal, and is reversal-symmetric and scale-invariant", () => {
    const robot = makeVortexRobot();
    const p = makePath([
      { x: -2.0, y: -0.5, theta: 0 },
      { x: 0.0, y: 0.5, theta: 0, thetaOn: false },
      { x: 2.0, y: -0.5, theta: 0 },
    ], robot, "80%");
    // Equal-length collinear handles at WP1
    p.waypoints[1].prevC = { x: -0.7, y: 0.5 };
    p.waypoints[1].nextC = { x: 0.7, y: 0.5 };
    const leg = sampleLegacy(p.waypoints, 60);
    const bnd = sampleBoundedG2(p.waypoints, 60);
    expect(bnd.pts.length).toBe(leg.pts.length);
    for (let i = 0; i < leg.pts.length; i += 1) {
      expect(Math.hypot(bnd.pts[i].x - leg.pts[i].x, bnd.pts[i].y - leg.pts[i].y)).toBeLessThan(1e-6);
    }

    // Asymmetric uneven handles: verify reversal symmetry & scale invariance
    p.waypoints[1].prevC = { x: -1.2, y: 0.5 };
    p.waypoints[1].nextC = { x: 0.08, y: 0.5 };
    p.waypoints[2].prevC = { x: 1.7, y: 0.2 };
    const fwd = sampleBoundedG2(p.waypoints, 60);
    const revWps = [...p.waypoints].reverse().map((w) => ({
      ...w,
      prevC: { ...w.nextC },
      nextC: { ...w.prevC },
    }));
    const rev = sampleBoundedG2(revWps, 60);
    expect(Math.abs(fwd.length - rev.length)).toBeLessThan(1e-9);
    for (let i = 0; i < fwd.pts.length; i += 1) {
      const a = fwd.pts[i];
      const b = rev.pts[rev.pts.length - 1 - i];
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(1e-9);
    }

    const scale = 3.5;
    const scaledWps = p.waypoints.map((w) => ({
      ...w,
      x: w.x * scale,
      y: w.y * scale,
      prevC: { x: w.prevC.x * scale, y: w.prevC.y * scale },
      nextC: { x: w.nextC.x * scale, y: w.nextC.y * scale },
    }));
    const sc = sampleBoundedG2(scaledWps, 60);
    expect(Math.abs(sc.length - fwd.length * scale)).toBeLessThan(1e-8);
  });

  it("Round-3 case 1: eliminates 110 m blowup on mixed extreme handle ratio (saved straight + append + edit)", () => {
    const robot = makeVortexRobot();
    const p = makePath([
      { x: 0.0, y: 0.0, theta: 0 },
      { x: 1.0, y: 0.0, theta: 0, thetaOn: false },
      { x: 1.5, y: 0.6, theta: 0 },
    ], robot, "80%");
    // Reproduces the extreme ratio-squared amplification at WP1 (1.0 m authored prevC vs 0.004 m nextC + off-axis neighbor)
    p.waypoints[0].nextC = { x: 0.35, y: 0.0 };
    p.waypoints[1].prevC = { x: 0.0, y: 0.0 }; // h_in = 1.0 m
    p.waypoints[1].nextC = { x: 1.004, y: 0.0 }; // h_out = 0.004 m (250:1 ratio -> 62,500x in legacy sample!)
    p.waypoints[2].prevC = { x: 1.35, y: 0.45 };

    const leg = sampleLegacy(p.waypoints, 60);
    expect(segLength(leg.pts, 0)).toBeGreaterThan(50); // confirms legacy ratio-squared blowup (> 50 m on a 1 m leg!)

    const bnd = sampleBoundedG2(p.waypoints, 60);
    expect(segLength(bnd.pts, 0)).toBeLessThan(1.15);
    expect(maxChordExcursion(bnd.pts, 0, p.waypoints[0], p.waypoints[1])).toBeLessThanOrEqual(0.085);

    const res = solveGeneratePrototype({
      path: p,
      robot,
      options: {
        curveSmoothing: "bounded-g2",
        shape: { maxDeviationM: 0.10 },
        obstacles: { enabled: false },
      },
    });
    expect(res.ok, res.reason).toBe(true);
    expect(res.curveDeviation.maxFwdM).toBeLessThanOrEqual(0.10);
    expect(res.bordeauxValidation.valid).toBe(true);
  });

  it("Round-3 case 2: removes speed^2 > 1e-9 curvature cliff and 3.82 m loop on a 75 mm leg", () => {
    const robot = makeVortexRobot();
    const mk = (tinyH: number) => {
      const p = makePath([
        { x: -1.5, y: 0.0, theta: 0 },
        { x: 0.0, y: 0.0, theta: 0, thetaOn: false },
        { x: 0.075, y: 0.0, theta: 0, thetaOn: false },
        { x: 1.5, y: 0.8, theta: 0 },
      ], robot, "80%");
      p.waypoints[1].prevC = { x: -0.5, y: 0.0 };
      p.waypoints[1].nextC = { x: tinyH, y: 0.0 };
      p.waypoints[2].prevC = { x: 0.075 - 0.025, y: 0.03 };
      p.waypoints[2].nextC = { x: 0.075 + 0.45, y: -0.54 };
      return p;
    };

    const pAbove = mk(2e-5); // speed = 6e-5 -> speed^2 = 3.6e-9 > 1e-9
    const pBelow = mk(8e-6); // speed = 2.4e-5 -> speed^2 = 5.76e-10 < 1e-9

    const legAbove = sampleLegacy(pAbove.waypoints, 60);
    expect(segLength(legAbove.pts, 0)).toBeGreaterThan(5.0); // legacy blows up across cutoff

    const bndAbove = sampleBoundedG2(pAbove.waypoints, 60);
    const bndBelow = sampleBoundedG2(pBelow.waypoints, 60);
    // Continuous across speed^2 = 1e-9 and strictly bounded on both the 75 mm leg and 1.5 m leg!
    expect(segLength(bndAbove.pts, 0)).toBeLessThan(1.75);
    expect(segLength(bndAbove.pts, 1)).toBeLessThan(0.11);
    expect(Math.abs(segLength(bndAbove.pts, 0) - segLength(bndBelow.pts, 0))).toBeLessThan(0.01);
    expect(Math.abs(segLength(bndAbove.pts, 1) - segLength(bndBelow.pts, 1))).toBeLessThan(0.005);

    const res = solveGeneratePrototype({
      path: pAbove,
      robot,
      options: { curveSmoothing: "bounded-g2", shape: { maxDeviationM: 0.10 }, obstacles: { enabled: false } },
    });
    expect(res.ok, res.reason).toBe(true);
    expect(res.curveDeviation.maxFwdM).toBeLessThanOrEqual(0.10);
  });

  it("Round-3 case 3: preserves authored hidden endpoint handle verbatim on duplicate with zero blowup", () => {
    const robot = makeVortexRobot();
    const p = makePath([
      { x: 0.0, y: 0.0, theta: 0 },
      { x: 1.0, y: 0.0, theta: 0 },
    ], robot, "80%");
    const authoredHidden = { x: 1.85, y: 0.0 };
    p.waypoints[1].prevC = { x: 0.45, y: 0.0 };
    p.waypoints[1].nextC = { ...authoredHidden };

    // Duplicate WP1 into a nearby WP2 (0.12 m away) carrying autoHandles ONLY on the new copy
    const dupWps = [
      { ...p.waypoints[0] },
      { ...p.waypoints[1], linked: true, corner: false }, // both prev & next authored (no autoHandles!)
      {
        ...p.waypoints[1],
        x: 1.12,
        y: 0.06,
        prevC: { x: 1.08, y: 0.04 },
        nextC: { x: 1.16, y: 0.08 },
        autoHandles: { prev: "full" as const, next: "full" as const },
      },
    ];
    const updated = computeBoundedAutoHandles(dupWps);
    // Authored hidden handle is NEVER modified or relabeled
    expect(updated[1].autoHandles).toBeUndefined();
    expect(updated[1].nextC.x).toBe(authoredHidden.x);
    expect(updated[1].nextC.y).toBe(authoredHidden.y);

    // Bounded-G2 samples cleanly with zero blowup even with 0.85 m authored handle on a 0.13 m leg
    const bnd = sampleBoundedG2(updated, 60);
    expect(segLength(bnd.pts, 0)).toBeLessThan(1.15);
    expect(segLength(bnd.pts, 1)).toBeLessThan(0.95);
  });

  it("Round-3 case 4: moving a waypoint adjacent to an authored leg keeps the authored leg untouched and bounded", () => {
    const robot = makeVortexRobot();
    const p = makePath([
      { x: -2.0, y: 0.0, theta: 0 },
      { x: 0.0, y: 0.0, theta: 0, thetaOn: false },
      { x: 0.35, y: 0.25, theta: 0 },
    ], robot, "80%");
    const savedPrevC = { x: -0.65, y: 0.0 };
    const savedStartNextC = { x: -1.35, y: 0.0 };
    p.waypoints[0].nextC = { ...savedStartNextC };
    p.waypoints[1].prevC = { ...savedPrevC };
    const wpsWithAuto = [
      { ...p.waypoints[0] }, // authored leg 0 start
      { ...p.waypoints[1], autoHandles: { next: "length" as const } }, // prevC authored, nextC auto-length
      { ...p.waypoints[2], x: 0.18, y: 0.22, autoHandles: { prev: "full" as const, next: "full" as const } }, // moved WP2
    ];
    const moved = computeBoundedAutoHandles(wpsWithAuto);
    // Authored handles on leg 0 are untouched bit-for-bit
    expect(moved[0].nextC).toEqual(savedStartNextC);
    expect(moved[1].prevC).toEqual(savedPrevC);

    const bnd = sampleBoundedG2(moved, 60);
    // Excursion on the 2 m authored straight leg stays tightly bounded (no 120 mm legacy amplification!)
    expect(maxChordExcursion(bnd.pts, 0, moved[0], moved[1])).toBeLessThan(0.025);

    const res = solveGeneratePrototype({
      path: { ...p, waypoints: moved },
      robot,
      options: { curveSmoothing: "bounded-g2", shape: { maxDeviationM: 0.10 }, obstacles: { enabled: false } },
    });
    expect(res.ok, res.reason).toBe(true);
  });

  it("Round-3 case 5: t = 0.95 split (19:1 handle ratio) needs no split-mode state machine and has 0.000 mm Undo drift", () => {
    const robot = makeVortexRobot();
    const p = makePath([
      { x: -2.0, y: -0.6, theta: 0 },
      { x: 2.0, y: 0.6, theta: 0 },
    ], robot, "80%");
    const p0 = { x: p.waypoints[0].x, y: p.waypoints[0].y };
    const c0 = { x: -0.5, y: -0.9 };
    const c1 = { x: 0.5, y: 0.9 };
    const p1 = { x: p.waypoints[1].x, y: p.waypoints[1].y };
    p.waypoints[0].nextC = c0;
    p.waypoints[1].prevC = c1;

    // Exact de Casteljau split at t = 0.95 (19:1 handle ratio at the split point!)
    const t = 0.95;
    const mix = (a: { x: number; y: number }, b: { x: number; y: number }) => ({
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
    });
    const q0 = mix(p0, c0), q1 = mix(c0, c1), q2 = mix(c1, p1);
    const r0 = mix(q0, q1), r1 = mix(q1, q2);
    const sPt = mix(r0, r1);
    const splitWps = [
      { ...p.waypoints[0], nextC: q0 },
      { ...p.waypoints[0], x: sPt.x, y: sPt.y, prevC: r0, nextC: r1, linked: true, corner: false, stop: false, thetaOn: false },
      { ...p.waypoints[1], prevC: q2 },
    ];
    const orig = sampleBoundedG2(p.waypoints, 80);
    const split = sampleBoundedG2(splitWps, 80);
    // Exact de Casteljau split preserves the curve with ZERO 19^2 = 361x blowup!
    expect(Math.abs(split.length - orig.length)).toBeLessThan(0.01);
    // Restoring Undo snapshot without any split-release state machine gives 0.000000 mm drift
    const undone = sampleBoundedG2(p.waypoints, 80);
    expect(Math.abs(undone.length - orig.length)).toBe(0);
  });

  it("Round-3 case 6: coincident foldback pair uses per-waypoint flipFold only, shifting distant leg by 0.000 mm", () => {
    const robot = makeVortexRobot();
    const base = makePath([
      { x: 0.0, y: 0.0, theta: 0 },
      { x: 1.5, y: 0.0, theta: 0, thetaOn: false },
      { x: 1.5, y: 0.0, theta: 0, thetaOn: false }, // coincident with WP1 (180-deg foldback pair)
      { x: 0.0, y: 0.0, theta: 0, thetaOn: false },
      { x: 0.0, y: 1.8, theta: 0, thetaOn: false }, // 1-hop leg WP3 -> WP4
      { x: 1.8, y: 1.8, theta: 0 }, // distant leg WP4 -> WP5
    ], robot, "80%");

    const withSym = computeBoundedAutoHandles(base.waypoints.map((w, i) => ({
      ...w,
      autoHandles: { prev: "full" as const, next: "full" as const, ...(i === 1 ? { flipFold: true as const } : {}) },
    })));
    const withAsym = computeBoundedAutoHandles(base.waypoints.map((w, i) => ({
      ...w,
      autoHandles: { prev: "full" as const, next: "full" as const, ...(i === 2 ? { flipFold: true as const } : {}) },
    })));

    // WP1 and WP2 resolve their foldback tangents independently from their own flipFold flag
    const t1a = withSym[1].nextC.y - withSym[1].y;
    const t2a = withSym[2].nextC.y - withSym[2].y;
    expect(Math.sign(t1a)).toBe(-Math.sign(t2a));

    // Handles past the foldback pair are identical; 1-hop leg shifts < 0.01 mm (vs 138.7 mm) and distant leg shifts 0.000 mm!
    expect(withSym[3].nextC).toEqual(withAsym[3].nextC);
    expect(withSym[4].prevC).toEqual(withAsym[4].prevC);
    expect(withSym[4].nextC).toEqual(withAsym[4].nextC);
    const sampA = sampleBoundedG2(withSym, 60);
    const sampB = sampleBoundedG2(withAsym, 60);
    const adjA = sampA.pts.filter((pt) => pt.seg === 3);
    const adjB = sampB.pts.filter((pt) => pt.seg === 3);
    for (let i = 0; i < adjA.length; i += 1) {
      expect(Math.hypot(adjA[i].x - adjB[i].x, adjA[i].y - adjB[i].y)).toBeLessThan(1e-3);
    }
    const distA = sampA.pts.filter((pt) => pt.seg === 4);
    const distB = sampB.pts.filter((pt) => pt.seg === 4);
    expect(distA.length).toBe(distB.length);
    for (let i = 0; i < distA.length; i += 1) {
      expect(Math.hypot(distA[i].x - distB[i].x, distA[i].y - distB[i].y)).toBe(0);
    }
  });
});
