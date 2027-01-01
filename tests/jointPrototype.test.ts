import { describe, expect, it } from "vitest";
import { blankPath, newRobot } from "../src/core/project/defaults";
import { electricalConfigurationError, robotHardLimits } from "../src/core/robotLimits";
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
    // Verify rigid-body CG load transfer keeps all 4 wheels grounded at BOTH endpoints and midpoint
    // (no phantom suction load anywhere on [h0, h1])
    const dm = robot.driveModel!;
    const halfL = dm.wheelbaseM! / 2;
    const halfW = dm.trackwidthM! / 2;
    const cgH = 0.25;
    const staticN = (dm.massKg! * 9.80665) / 4;
    let worstLoadFrac = 1;
    for (let i = 0; i < bdxMode.samples.length - 1; i += 1) {
      const a = bdxMode.samples[i];
      const b = bdxMode.samples[i + 1];
      const dt = b.t - a.t;
      const ax = (b.vx - a.vx) / dt;
      const ay = (b.vy - a.vy) / dt;
      for (const h of [a.h, 0.5 * (a.h + b.h), b.h]) {
        const axR = Math.cos(h) * ax + Math.sin(h) * ay;
        const ayR = -Math.sin(h) * ax + Math.cos(h) * ay;
        const minLoadFrac = 1 - (cgH * dm.massKg! * Math.abs(axR)) / (4 * halfL * staticN)
          - (cgH * dm.massKg! * Math.abs(ayR)) / (4 * halfW * staticN);
        worstLoadFrac = Math.min(worstLoadFrac, minLoadFrac);
      }
    }
    expect(worstLoadFrac).toBeGreaterThan(0.01);
  });

  it("enforces endpoint non-lift and 0.85-derated angular acceleration on swivels in bordeaux mode", () => {
    const robot = newRobot();
    const hl = robotHardLimits(robot)!;
    const part = { x: 0.45, y: 0 };
    const note = { x: 0.2, y: 0.4 };
    const hi = -30 * DEG;
    const ho = 105 * DEG;
    const A = { x: note.x - Math.cos(hi) * part.x, y: note.y - Math.sin(hi) * part.x };
    const B = { x: note.x - Math.cos(ho) * part.x, y: note.y - Math.sin(ho) * part.x };
    const path = makeWaypointsPath(robot, [
      { x: -1.7, y: -1.2, theta: -30, thetaOn: true, stop: true },
      { x: A.x, y: A.y, theta: -30, thetaOn: true, stop: false },
      { x: B.x, y: B.y, theta: 105, thetaOn: true, stop: false },
      { x: -1.4, y: 2.0, theta: 105, thetaOn: true, stop: true },
    ]);
    const res = solveJointTrajectoryPrototype({
      robot,
      path,
      options: {
        physicsMode: "bordeaux",
        intervalsPerSegment: [20, 16, 20],
        pointConstraints: [{ fromWaypoint: 1, toWaypoint: 2, robotPointM: part, fieldPointM: note, maxDistanceM: 0.05 }],
      },
    });
    expect(res.ok).toBe(true);
    const dm = robot.driveModel!;
    const halfL = dm.wheelbaseM! / 2;
    const halfW = dm.trackwidthM! / 2;
    const staticN = (dm.massKg! * 9.80665) / 4;
    const alphaDeratedLim = hl.maxAngularAccelDegps2 * DEG * 0.85;
    let worstLoadFrac = 1;
    let maxAlpha = 0;
    for (let i = 0; i < res.samples.length - 1; i += 1) {
      const a = res.samples[i];
      const b = res.samples[i + 1];
      const dt = b.t - a.t;
      const ax = (b.vx - a.vx) / dt;
      const ay = (b.vy - a.vy) / dt;
      maxAlpha = Math.max(maxAlpha, Math.abs((b.omega - a.omega) / dt));
      for (const h of [a.h, 0.5 * (a.h + b.h), b.h]) {
        const axR = Math.cos(h) * ax + Math.sin(h) * ay;
        const ayR = -Math.sin(h) * ax + Math.cos(h) * ay;
        const minLoadFrac = 1 - (0.25 * dm.massKg! * Math.abs(axR)) / (4 * halfL * staticN)
          - (0.25 * dm.massKg! * Math.abs(ayR)) / (4 * halfW * staticN);
        worstLoadFrac = Math.min(worstLoadFrac, minLoadFrac);
      }
    }
    expect(worstLoadFrac).toBeGreaterThan(0.01);
    expect(maxAlpha).toBeLessThanOrEqual(alphaDeratedLim * 1.02 + 0.05);
  });

  it("enforces per-module electrical rolling power limits on REV NEO Vortex 80A", () => {
    const base = newRobot();
    const vortex: RobotConfig = {
      ...base,
      maxSpeed: (6784 / 60) * Math.PI * 0.1016 / 6.75,
      driveModel: {
        ...base.driveModel!,
        motorId: "rev-vortex",
        motorFreeRpm: 6784,
        motorMaxTorqueNm: 3.6,
        motorStallCurrentA: 211,
        motorFreeCurrentA: 3.6,
        driveCurrentLimitA: 80,
      },
    };
    const hl = robotHardLimits(vortex)!;
    expect(hl.electrical).not.toBeNull();
    const path = makeWaypointsPath(vortex, [
      { x: -1.8, y: -0.6, theta: 0, thetaOn: true, stop: true },
      { x: 0.3, y: 0.7, theta: 75, thetaOn: true, stop: false },
      { x: 2.0, y: -0.4, theta: 150, thetaOn: true, stop: true },
    ]);
    const normal = planPath({ path, robot: vortex }).trajectory!;
    const res = solveJointTrajectoryPrototype({
      robot: vortex,
      path,
      options: { physicsMode: "bordeaux", intervalsPerSegment: 20, warmStartFromPath: true },
    });
    expect(res.ok).toBe(true);
    expect(res.totalTimeS).toBeLessThan(normal.totalTimeS);

    // Independently check the necessary per-module mechanical power inequality at BOTH endpoints
    // of every interval: P_req = m*a.v + I*alpha*omega <= sum_m min(mu*N_m, fMotorCap, fStall*(1 - s_m/vFree)) * s_m
    const dm = vortex.driveModel!;
    const mass = dm.massKg!;
    const moi = dm.moiKgM2!;
    const halfL = dm.wheelbaseM! / 2;
    const halfW = dm.trackwidthM! / 2;
    const mods: Array<[number, number]> = [[halfL, halfW], [halfL, -halfW], [-halfL, halfW], [-halfL, -halfW]];
    const staticN = (mass * 9.80665) / 4;
    const fStallLine = (hl.motorAccelMps2 * mass) / 4;
    const fMotorCap = (hl.motorCapAccelMps2 * mass) / 4;
    let maxPowerRatio = 0;
    for (let i = 0; i < res.samples.length - 1; i += 1) {
      const a = res.samples[i];
      const b = res.samples[i + 1];
      const dt = b.t - a.t;
      const ax = (b.vx - a.vx) / dt;
      const ay = (b.vy - a.vy) / dt;
      const alpha = (b.omega - a.omega) / dt;
      for (const st of [a, b]) {
        const pReq = mass * (ax * st.vx + ay * st.vy) + moi * alpha * st.omega;
        if (pReq <= 1e-3) continue;
        const co = Math.cos(st.h);
        const sn = Math.sin(st.h);
        const axR = co * ax + sn * ay;
        const ayR = -sn * ax + co * ay;
        const vxR = co * st.vx + sn * st.vy;
        const vyR = -sn * st.vx + co * st.vy;
        let pMax = 0;
        for (const [mx, my] of mods) {
          const loadFrac = 1 - (0.25 * mass * (mx > 0 ? 1 : -1) * axR) / (4 * halfL * staticN)
            - (0.25 * mass * (my > 0 ? 1 : -1) * ayR) / (4 * halfW * staticN);
          expect(loadFrac).toBeGreaterThan(0.01);
          const fTrac = dm.wheelFrictionCoefficient! * staticN * loadFrac;
          const sMod = Math.hypot(vxR - st.omega * my, vyR + st.omega * mx);
          const fMot = Math.min(fMotorCap, fStallLine * Math.max(0, 1 - sMod / hl.maxSpeedMps));
          pMax += Math.min(fTrac, fMot) * sMod;
        }
        maxPowerRatio = Math.max(maxPowerRatio, pReq / Math.max(1e-9, pMax));
      }
    }
    expect(maxPowerRatio).toBeLessThanOrEqual(1.0);
  });

  it("rejects impossible electrical configurations in bordeaux physics mode", () => {
    const base = newRobot();
    const vortex: RobotConfig = {
      ...base,
      maxSpeed: (6784 / 60) * Math.PI * 0.1016 / 6.75,
      driveModel: {
        ...base.driveModel!,
        motorId: "rev-vortex",
        motorFreeRpm: 6784,
        motorMaxTorqueNm: 3.6,
        motorStallCurrentA: 211,
        motorFreeCurrentA: 3.6,
        driveCurrentLimitA: 80,
      },
    };
    const path = makeWaypointsPath(vortex, [
      { x: -1.5, y: -0.4, theta: 0, thetaOn: true, stop: true },
      { x: 1.5, y: 0.4, theta: 45, thetaOn: true, stop: true },
    ]);
    const impossiblePatches = [
      { driveCurrentLimitA: 3 },
      { otherLoadA: 250 },
      { motorFreeCurrentA: 211 },
    ];
    for (const patch of impossiblePatches) {
      const badRobot: RobotConfig = {
        ...vortex,
        driveModel: { ...vortex.driveModel!, ...patch },
      };
      const expectedErr = electricalConfigurationError(badRobot);
      expect(expectedErr).toBeTruthy();
      expect(planPath({ path, robot: badRobot }).trajectory).toBeFalsy();
      const res = solveJointTrajectoryPrototype({
        robot: badRobot,
        path,
        options: { physicsMode: "bordeaux", intervalsPerSegment: 16 },
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe(expectedErr);
      expect(res.samples).toHaveLength(0);
    }

    // Also verify missing hard limits (e.g. non-positive motorCount) fail closed in bordeaux mode
    const noLimitsRobot: RobotConfig = {
      ...base,
      driveModel: { ...base.driveModel!, motorCount: 0 },
    };
    expect(electricalConfigurationError(noLimitsRobot)).toBeNull();
    expect(robotHardLimits(noLimitsRobot)).toBeNull();
    const noLimitsRes = solveJointTrajectoryPrototype({
      robot: noLimitsRobot,
      path,
      options: { physicsMode: "bordeaux", intervalsPerSegment: 16 },
    });
    expect(noLimitsRes.ok).toBe(false);
    expect(noLimitsRes.reason).toMatch(/hard limits/i);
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
