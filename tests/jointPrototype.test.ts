import { describe, expect, it } from "vitest";
import { blankPath, newRobot } from "../src/core/project/defaults";
import { planPath } from "../src/core/planners/planPath";
import { optimizeRouteFinal } from "../src/core/planners/routeFinal";
import { solveJointTrajectoryPrototype, type JointTrajectorySample } from "../src/core/planners/jointPrototype";
import type { PathDoc, RobotConfig } from "../src/core/types";

const DEG = Math.PI / 180;
const wrapRad = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

function makeWaypointsPath(
  robot: RobotConfig,
  pts: Array<{ x: number; y: number; theta: number; thetaOn?: boolean; stop?: boolean }>,
): PathDoc {
  const base = blankPath("joint-proto-test", robot);
  base.headingMode = "targets";
  base.constraints = { ...base.constraints, followRobotMax: ["maxVel", "maxAccel", "maxAngVel", "maxAngAccel"] };
  base.waypoints = pts.map((p, i) => {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const tx = next.x - prev.x;
    const ty = next.y - prev.y;
    const len = Math.hypot(tx, ty) || 1;
    const hLen = 0.35;
    return {
      x: p.x,
      y: p.y,
      theta: p.theta,
      thetaOn: p.thetaOn ?? (i === 0 || i === pts.length - 1),
      stop: p.stop ?? (i === 0 || i === pts.length - 1),
      linked: true,
      segType: "bezier" as const,
      prevC: { x: p.x - (tx / len) * hLen, y: p.y - (ty / len) * hLen },
      nextC: { x: p.x + (tx / len) * hLen, y: p.y + (ty / len) * hLen },
    };
  });
  return base;
}

/** Independent check of kinematics, wheel speed, and 4-module force-circle feasibility. */
function maxDiscreteResiduals(samples: readonly JointTrajectorySample[], robot: RobotConfig, gAcc: number) {
  const dm = robot.driveModel!;
  const halfL = dm.wheelbaseM! / 2;
  const halfW = dm.trackwidthM! / 2;
  const mods: Array<[number, number]> = [[halfL, halfW], [halfL, -halfW], [-halfL, halfW], [-halfL, -halfW]];
  const fMotor = (dm.motorMaxTorqueNm! * dm.gearRatio) / (dm.wheelDiameterM / 2);
  const fTrac = (dm.wheelFrictionCoefficient! * dm.massKg! * gAcc) / 4;
  const fCap = Math.min(fMotor, fTrac);

  let maxWheelSpeed = 0;
  let maxKinPos = 0;
  let maxKinHead = 0;
  let maxTotalForceRatio = 0;

  for (const s of samples) {
    const co = Math.cos(s.h);
    const sn = Math.sin(s.h);
    const vxR = co * s.vx + sn * s.vy;
    const vyR = -sn * s.vx + co * s.vy;
    for (const [mx, my] of mods) {
      maxWheelSpeed = Math.max(maxWheelSpeed, Math.hypot(vxR - s.omega * my, vyR + s.omega * mx));
    }
  }
  for (let i = 0; i < samples.length - 1; i += 1) {
    const a = samples[i];
    const b = samples[i + 1];
    const dt = b.t - a.t;
    maxKinPos = Math.max(maxKinPos, Math.hypot((b.x - a.x) - 0.5 * (a.vx + b.vx) * dt, (b.y - a.y) - 0.5 * (a.vy + b.vy) * dt));
    maxKinHead = Math.max(maxKinHead, Math.abs(wrapRad(b.h - a.h) - 0.5 * (a.omega + b.omega) * dt));
    const ax = (b.vx - a.vx) / dt;
    const ay = (b.vy - a.vy) / dt;
    const alpha = (b.omega - a.omega) / dt;
    const fReq = dm.massKg! * Math.hypot(ax, ay);
    const tauReq = Math.abs(dm.moiKgM2! * alpha);
    const rMod = Math.hypot(halfL, halfW);
    // Necessary bound: sum ||f_i|| >= max(fReq, tauReq / rMod) <= 4 * fCap
    maxTotalForceRatio = Math.max(maxTotalForceRatio, fReq / (4 * fCap), tauReq / (4 * rMod * fCap));
  }
  return { maxWheelSpeed, maxKinPos, maxKinHead, maxTotalForceRatio };
}

/** Continuous 1-Lipschitz branch-and-bound max distance of a robot point to a field point along [i0..i1]. */
function continuousMaxPointDist(
  samples: readonly JointTrajectorySample[],
  i0: number,
  i1: number,
  part: { x: number; y: number },
  target: { x: number; y: number },
): number {
  const rad = Math.hypot(part.x, part.y);
  const ptDist = (p: { x: number; y: number; h: number }) => {
    const co = Math.cos(p.h);
    const sn = Math.sin(p.h);
    return Math.hypot(p.x + co * part.x - sn * part.y - target.x, p.y + sn * part.x + co * part.y - target.y);
  };
  let worst = 0;
  const visit = (p0: { x: number; y: number; h: number }, p1: { x: number; y: number; h: number }, depth: number) => {
    const dh = wrapRad(p1.h - p0.h);
    const mid = { x: 0.5 * (p0.x + p1.x), y: 0.5 * (p0.y + p1.y), h: p0.h + 0.5 * dh };
    const dm = ptDist(mid);
    if (dm > worst) worst = dm;
    const bound = 0.5 * Math.hypot(p1.x - p0.x, p1.y - p0.y) + 2 * rad * Math.sin(Math.abs(dh) / 4);
    if (dm + bound <= worst + 1e-5 || depth >= 10) return;
    visit(p0, mid, depth + 1);
    visit(mid, p1, depth + 1);
  };
  for (let i = i0; i < i1; i += 1) {
    worst = Math.max(worst, ptDist(samples[i]), ptDist(samples[i + 1]));
    visit(samples[i], samples[i + 1], 0);
  }
  return worst;
}

describe("joint trajectory optimizer prototype (opt-in)", () => {
  it("leaves ordinary planPath and optimizeRouteFinal untouched", () => {
    const robot = newRobot();
    const path = makeWaypointsPath(robot, [
      { x: -1.5, y: -0.4, theta: 0, thetaOn: true, stop: true },
      { x: 0.2, y: 0.8, theta: 45, thetaOn: true, stop: false },
      { x: 1.8, y: -0.3, theta: 90, thetaOn: true, stop: true },
    ]);
    const normal1 = planPath({ path, robot }).trajectory!;
    const opt1 = optimizeRouteFinal({ path, robot });
    // Calling the opt-in prototype must not mutate path, robot, or subsequent ordinary planning
    const proto = solveJointTrajectoryPrototype({ robot, path, options: { physicsMode: "matched-choreo" } });
    expect(proto.ok).toBe(true);
    const normal2 = planPath({ path, robot }).trajectory!;
    const opt2 = optimizeRouteFinal({ path, robot });
    expect(normal2.totalTimeS).toBe(normal1.totalTimeS);
    expect(normal2.samples.length).toBe(normal1.samples.length);
    expect(opt2.candidate?.totalTimeS).toBe(opt1.candidate?.totalTimeS);
  });

  it("solves multi-waypoint ordinary paths faster than fixed-curve Normal while meeting matched physics", () => {
    const robot = newRobot();
    const path = makeWaypointsPath(robot, [
      { x: -2.0, y: -1.0, theta: 0, thetaOn: true, stop: true },
      { x: 0.0, y: 0.6, theta: 60, thetaOn: true, stop: false },
      { x: 2.2, y: -0.5, theta: 135, thetaOn: true, stop: true },
    ]);
    const normal = planPath({ path, robot }).trajectory!;
    const res = solveJointTrajectoryPrototype({
      robot,
      path,
      options: { physicsMode: "matched-choreo", intervalsPerSegment: 20, warmStartFromPath: true },
    });
    expect(res.ok).toBe(true);
    expect(res.totalTimeS).toBeLessThan(normal.totalTimeS * 0.9);
    expect(res.bordeauxSamples.length).toBe(res.samples.length);
    const check = maxDiscreteResiduals(res.samples, robot, 9.8);
    expect(check.maxWheelSpeed).toBeLessThanOrEqual(robot.maxSpeed * 1.005);
    expect(check.maxKinPos).toBeLessThan(5e-3);
    expect(check.maxKinHead).toBeLessThan(5e-3);
    expect(check.maxTotalForceRatio).toBeLessThanOrEqual(1.005);
  });

  it("enforces general pointConstraints continuously across a swivel span", () => {
    const robot = newRobot();
    const part = { x: 0.45, y: 0 };
    const note = { x: 0.2, y: 0.4 };
    const hi = -25 * DEG;
    const ho = 70 * DEG;
    const A = { x: note.x - Math.cos(hi) * part.x, y: note.y - Math.sin(hi) * part.x };
    const B = { x: note.x - Math.cos(ho) * part.x, y: note.y - Math.sin(ho) * part.x };
    const path = makeWaypointsPath(robot, [
      { x: -1.6, y: -1.1, theta: -25, thetaOn: true, stop: true },
      { x: A.x, y: A.y, theta: -25, thetaOn: true, stop: false },
      { x: B.x, y: B.y, theta: 70, thetaOn: true, stop: false },
      { x: -1.2, y: 1.9, theta: 70, thetaOn: true, stop: true },
    ]);
    const tolM = 0.05;
    const res = solveJointTrajectoryPrototype({
      robot,
      path,
      options: {
        physicsMode: "matched-choreo",
        intervalsPerSegment: [20, 16, 20],
        pointConstraints: [{ fromWaypoint: 1, toWaypoint: 2, robotPointM: part, fieldPointM: note, maxDistanceM: tolM }],
      },
    });
    expect(res.ok).toBe(true);
    const i0 = res.waypointSampleIndices[1];
    const i1 = res.waypointSampleIndices[2];
    const contErr = continuousMaxPointDist(res.samples, i0, i1, part, note);
    expect(contErr).toBeLessThanOrEqual(tolM);
    const check = maxDiscreteResiduals(res.samples, robot, 9.8);
    expect(check.maxWheelSpeed).toBeLessThanOrEqual(robot.maxSpeed * 1.005);
    expect(check.maxKinPos).toBeLessThan(5e-3);
  });

  it("enforces Bordeaux CG load transfer and back-EMF in bordeaux physics mode and still beats Normal", () => {
    const robot = newRobot();
    const path = makeWaypointsPath(robot, [
      { x: -1.8, y: -0.7, theta: 0, thetaOn: true, stop: true },
      { x: 0.1, y: 0.5, theta: 90, thetaOn: true, stop: false },
      { x: 1.9, y: -0.6, theta: 180, thetaOn: true, stop: true },
    ]);
    const normal = planPath({ path, robot }).trajectory!;
    const bdxMode = solveJointTrajectoryPrototype({
      robot,
      path,
      options: { physicsMode: "bordeaux", intervalsPerSegment: 20, warmStartFromPath: true },
    });
    const choreoMode = solveJointTrajectoryPrototype({
      robot,
      path,
      options: { physicsMode: "matched-choreo", intervalsPerSegment: 20, warmStartFromPath: true },
    });
    expect(bdxMode.ok).toBe(true);
    expect(choreoMode.ok).toBe(true);
    // Bordeaux mode enforces extra physics (load transfer + safety factors + back-EMF), so it is slower than flat-load Choreo mode...
    expect(bdxMode.totalTimeS).toBeGreaterThan(choreoMode.totalTimeS * 1.02);
    // ...yet still significantly faster than Bordeaux's current fixed-curve equal-split planner!
    expect(bdxMode.totalTimeS).toBeLessThan(normal.totalTimeS * 0.94);
    const check = maxDiscreteResiduals(bdxMode.samples, robot, 9.80665);
    expect(check.maxWheelSpeed).toBeLessThanOrEqual(robot.maxSpeed * 0.995);
    // Verify rigid-body CG load transfer keeps all 4 wheels grounded (no phantom suction load)
    const dm = robot.driveModel!;
    const halfL = dm.wheelbaseM! / 2;
    const halfW = dm.trackwidthM! / 2;
    const cgH = 0.25;
    const staticN = (dm.massKg! * 9.80665) / 4;
    for (let i = 0; i < bdxMode.samples.length - 1; i += 1) {
      const a = bdxMode.samples[i];
      const b = bdxMode.samples[i + 1];
      const dt = b.t - a.t;
      const ax = (b.vx - a.vx) / dt;
      const ay = (b.vy - a.vy) / dt;
      const hMid = 0.5 * (a.h + b.h);
      const axR = Math.cos(hMid) * ax + Math.sin(hMid) * ay;
      const ayR = -Math.sin(hMid) * ax + Math.cos(hMid) * ay;
      const minLoadFrac = 1 - (cgH * dm.massKg! * Math.abs(axR)) / (4 * halfL * staticN)
        - (cgH * dm.massKg! * Math.abs(ayR)) / (4 * halfW * staticN);
      expect(minLoadFrac).toBeGreaterThanOrEqual(-0.01);
    }
  });

  it("refuses unsupported drivetrains and invalid pointConstraints cleanly", () => {
    const tankRobot: RobotConfig = { ...newRobot(), drive: "tank" };
    const path = blankPath("tank-test", tankRobot);
    const tankRes = solveJointTrajectoryPrototype({ robot: tankRobot, path });
    expect(tankRes.ok).toBe(false);
    expect(tankRes.reason).toMatch(/swerve/i);

    const swerve = newRobot();
    const badPcRes = solveJointTrajectoryPrototype({
      robot: swerve,
      path: blankPath("bad-pc", swerve),
      options: {
        pointConstraints: [{ fromWaypoint: 1, toWaypoint: 1, robotPointM: { x: 0.4, y: 0 }, fieldPointM: { x: 0, y: 0 }, maxDistanceM: 0.05 }],
      },
    });
    expect(badPcRes.ok).toBe(false);
    expect(badPcRes.reason).toMatch(/pointConstraint/i);
  });
});
