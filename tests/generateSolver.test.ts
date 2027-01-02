import { describe, expect, it } from "vitest";
import { robotFootprintAt, robotFootprintVertices } from "../src/core/agent/robotFootprint";
import { buildModuleForces } from "../src/core/export/moduleForces";
import { densifyRobotSamples } from "../src/core/export/robotSamples";
import { sample as legacySample } from "../src/core/math/geometry";
import { movingTurnDelta, wrapRadians } from "../src/core/math/angles";
import {
  computeBoundedAutoHandles,
  computeRouteSignature,
  detectIsMaxAll,
  evalDiscreteJerkTermForTest,
  evaluateSoftGuidePoint,
  generateTrajectory,
  resolveDrivingStyle,
  sampleBoundedG2,
  type BoundedAutoWaypoint,
  type GenerateProgressEvent,
  type GenerateRule,
} from "../src/core/planners/generate";
import { certifyExportedKinematics } from "../src/core/planners/generate/certify";
import {
  buildTimelineFromTrajectory,
  buildTimelineValidationInput,
  computeJiggleMinWheelLoadFrac,
  resolveTimelineMarkers,
  waypointSnapDistM,
} from "../src/core/planners/generate/stationary";
import { footprintInscribedRadius, rotatedFootprintBoxClearance } from "../src/core/planners/generate/obstacles";
import { resolvePhysics } from "../src/core/planners/generate/physics";
import { buildCanonicalPathState } from "../src/core/planners/pathState";
import { planPath } from "../src/core/planners/planPath";
import { validateOptimizedTrajectory } from "../src/core/planners/trajectoryValidation";
import { blankPath, buildWaypoints, defaultPathConstraints, newRobot } from "../src/core/project/defaults";
import { FOLLOWABLE_LIMITS, robotHardLimits } from "../src/core/robotLimits";
import type { PathDoc, RobotConfig, Waypoint } from "../src/core/types";

const DEG = Math.PI / 180;

function makeSwerveRobot(heightM = 0.45): RobotConfig {
  const base = newRobot();
  return {
    ...base,
    drive: "swerve",
    heightM,
    driveModel: {
      ...base.driveModel!,
      motorId: "rev-vortex",
      motorFreeRpm: 6784,
      motorMaxTorqueNm: 3.6,
      motorCount: 4,
      motorStallCurrentA: 211,
      motorFreeCurrentA: 3.6,
      driveCurrentLimitA: 80,
      batteryVoltageV: 12.0,
      batteryResistanceOhm: 0.02,
      driveEfficiency: 0.9,
      controlReserve: 0.1,
      otherLoadA: 5,
    },
  };
}

function makeKrakenRobot(heightM = 0.45): RobotConfig {
  const base = newRobot();
  return {
    ...base,
    drive: "swerve",
    heightM,
    driveModel: {
      ...base.driveModel!,
      motorId: "ctre-kraken-x60",
      motorFreeRpm: 6000,
      motorMaxTorqueNm: 7.09,
      motorCount: 4,
      motorStallCurrentA: 366,
      motorFreeCurrentA: 2.0,
      driveCurrentLimitA: 120,
      batteryVoltageV: 12.0,
      batteryResistanceOhm: 0.02,
      driveEfficiency: 0.9,
      controlReserve: 0.1,
      otherLoadA: 0,
    },
  };
}

function makePath(
  robot: RobotConfig,
  rawWps: Array<Partial<Waypoint> & { x: number; y: number }>,
  overrides: Partial<PathDoc> = {},
): PathDoc {
  const p = blankPath("test-path", robot);
  p.waypoints = buildWaypoints(rawWps);
  p.constraints = defaultPathConstraints(robot);
  p.headingMode = "targets";
  p.targets = [];
  p.ranges = [];
  p.markers = [];
  return { ...p, ...overrides };
}

describe("Generate production solver core (PR 1)", () => {
  describe("smart Choreo-style default shape behavior (no default corridor)", () => {
    it("omitted options impose no 10 cm corridor: leaves a big detour to save real time, stays close on a clean arc", () => {
      const robot = makeSwerveRobot();
      // 1) Big unnecessary detour via stretched Bézier handles between two waypoints
      const detour = makePath(robot, [
        { x: -2.0, y: 0.0, theta: 0, thetaOn: true, stop: true },
        { x: 2.0, y: 0.0, theta: 0, thetaOn: true, stop: true },
      ]);
      detour.waypoints[0].nextC = { x: -1.5, y: 2.6 };
      detour.waypoints[1].prevC = { x: 1.5, y: 2.6 };

      const resDefault = generateTrajectory({ path: detour, robot });
      const resTightLane = generateTrajectory({
        path: detour,
        robot,
        options: {
          rules: [{ kind: "stayInLane", reference: "drawn", maxDistanceM: 0.10, startWaypoint: 0, endWaypoint: 1 }],
        },
      });

      expect(resDefault.ok).toBe(true);
      expect(resTightLane.ok).toBe(true);
      expect(resDefault.shapeGuidance.active).toBe(true);
      expect(resDefault.bordeauxValidation.valid).toBe(true);
      expect(resDefault.exportedForcesValid).toBe(true);
      expect(resDefault.routeSafetyValid).toBe(true);
      // Leaves the big detour well past 10 cm and saves real time vs a 10 cm lane
      expect(resDefault.curveDeviation.maxFwdM).toBeGreaterThan(0.20);
      expect(resDefault.totalTimeS).toBeLessThan(resTightLane.totalTimeS - 0.10);

      // 2) Gentle, natural curve where wandering saves almost nothing -> stays close to the drawing
      const gentle = makePath(robot, [
        { x: -2.0, y: -0.6, theta: 0, thetaOn: true, stop: true },
        { x: 0.0, y: 0.3, theta: 0, thetaOn: false, stop: false },
        { x: 2.0, y: -0.6, theta: 0, thetaOn: true, stop: true },
      ]);
      const resGentle = generateTrajectory({ path: gentle, robot });
      expect(resGentle.ok).toBe(true);
      expect(resGentle.shapeGuidance.active).toBe(true);
      expect(resGentle.curveDeviation.maxFwdM).toBeLessThan(0.15);
    }, 30_000);

    it("supports softGuide: null for pure free minimum-time solving", () => {
      const robot = makeSwerveRobot();
      const path = makePath(robot, [
        { x: -1.8, y: -0.8, theta: 0, thetaOn: true, stop: true },
        { x: 1.8, y: 0.8, theta: 45, thetaOn: true, stop: true },
      ]);
      path.waypoints[0].nextC = { x: -1.0, y: 1.5 };
      path.waypoints[1].prevC = { x: 1.0, y: -1.5 };

      const res = generateTrajectory({ path, robot, options: { softGuide: null } });
      expect(res.ok).toBe(true);
      expect(res.shapeGuidance.active).toBe(false);
      expect(res.shapeGuidance.guideCostS).toBe(0);
    });

    it("matches finite-difference gradients for pseudo-Huber soft guide (interior & vertex) and discrete jerk", () => {
      const poly = [
        { x: 0, y: 0, s: 0, tx: 1, ty: 0, nx: 0, ny: 1 },
        { x: 1, y: 0, s: 1, tx: 0.7071067811865475, ty: 0.7071067811865475, nx: -0.7071067811865475, ny: 0.7071067811865475 },
        { x: 2, y: 1, s: 1 + Math.SQRT2, tx: 0.7071067811865475, ty: 0.7071067811865475, nx: -0.7071067811865475, ny: 0.7071067811865475 },
      ];
      const eps = 1e-6;
      // 1) Interior projection point
      {
        const px = 0.45, py = 0.22;
        const an = evaluateSoftGuidePoint(px, py, poly, 1.8, 16.0, 0.08, 0.05);
        expect(an.isVertex).toBe(false);
        const fxp = evaluateSoftGuidePoint(px + eps, py, poly, 1.8, 16.0, 0.08, 0.05).obj;
        const fxm = evaluateSoftGuidePoint(px - eps, py, poly, 1.8, 16.0, 0.08, 0.05).obj;
        const fyp = evaluateSoftGuidePoint(px, py + eps, poly, 1.8, 16.0, 0.08, 0.05).obj;
        const fym = evaluateSoftGuidePoint(px, py - eps, poly, 1.8, 16.0, 0.08, 0.05).obj;
        expect(Math.abs(an.gx - (fxp - fxm) / (2 * eps))).toBeLessThan(1e-9);
        expect(Math.abs(an.gy - (fyp - fym) / (2 * eps))).toBeLessThan(1e-9);
      }
      // 2) Vertex projection point (exact Euclidean distance + SPD Hessian!)
      {
        const px = 1.15, py = -0.35;
        const an = evaluateSoftGuidePoint(px, py, poly, 1.8, 16.0, 0.08, 0.05);
        expect(an.isVertex).toBe(true);
        const fxp = evaluateSoftGuidePoint(px + eps, py, poly, 1.8, 16.0, 0.08, 0.05).obj;
        const fxm = evaluateSoftGuidePoint(px - eps, py, poly, 1.8, 16.0, 0.08, 0.05).obj;
        const fyp = evaluateSoftGuidePoint(px, py + eps, poly, 1.8, 16.0, 0.08, 0.05).obj;
        const fym = evaluateSoftGuidePoint(px, py - eps, poly, 1.8, 16.0, 0.08, 0.05).obj;
        expect(Math.abs(an.gx - (fxp - fxm) / (2 * eps))).toBeLessThan(1e-9);
        expect(Math.abs(an.gy - (fyp - fym) / (2 * eps))).toBeLessThan(1e-9);
        // SPD Hessian check
        expect(an.hxx).toBeGreaterThan(0);
        expect(an.hxx * an.hyy - an.hxy * an.hxy).toBeGreaterThan(0);
      }
      // 3) Discrete jerk term analytical derivatives
      {
        const v0 = 1.2, v1 = 2.6, v2 = 3.1, T0 = 0.9, M0 = 12, T1 = 1.3, M1 = 16, w = 0.02;
        const an = evalDiscreteJerkTermForTest(v0, v1, v2, T0, M0, T1, M1, w, false);
        const fd = (dv0: number, dv1: number, dv2: number, dT0: number, dT1: number) =>
          (evalDiscreteJerkTermForTest(v0 + dv0, v1 + dv1, v2 + dv2, T0 + dT0, M0, T1 + dT1, M1, w, false).obj
            - evalDiscreteJerkTermForTest(v0 - dv0, v1 - dv1, v2 - dv2, T0 - dT0, M0, T1 - dT1, M1, w, false).obj) / (2 * eps);
        expect(Math.abs(an.dv0 - fd(eps, 0, 0, 0, 0))).toBeLessThan(1e-7);
        expect(Math.abs(an.dv1 - fd(0, eps, 0, 0, 0))).toBeLessThan(1e-7);
        expect(Math.abs(an.dv2 - fd(0, 0, eps, 0, 0))).toBeLessThan(1e-7);
        expect(Math.abs(an.dT0 - fd(0, 0, 0, eps, 0))).toBeLessThan(1e-7);
        expect(Math.abs(an.dT1 - fd(0, 0, 0, 0, eps))).toBeLessThan(1e-7);
      }
    });
  });

  describe("auto driving style (Balanced vs Smoothest at Max all)", () => {
    it("resolves auto to Balanced normally and Smoothest at Max all, while respecting manual overrides", () => {
      const robot = makeSwerveRobot();
      const normalPath = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);
      expect(detectIsMaxAll(normalPath, robot)).toBe(false);
      expect(resolveDrivingStyle("auto", normalPath, robot, "bordeaux")).toEqual({
        resolved: "balanced",
        isMaxAll: false,
      });

      const hard = robotHardLimits(robot)!;
      const maxAllPath: PathDoc = {
        ...normalPath,
        constraints: {
          ...normalPath.constraints,
          maxVel: hard.maxSpeedMps,
          maxAccel: hard.maxAccelMps2,
          maxDecel: hard.maxAccelMps2,
          maxCentripetalAccel: hard.maxAccelMps2,
          maxAngVel: hard.maxAngularSpeedDegps,
          maxAngAccel: hard.maxAngularAccelDegps2,
          maxAngDecel: hard.maxAngularAccelDegps2,
          followRobotMax: [...FOLLOWABLE_LIMITS],
        },
      };
      expect(detectIsMaxAll(maxAllPath, robot)).toBe(true);
      expect(resolveDrivingStyle("auto", maxAllPath, robot, "bordeaux")).toEqual({
        resolved: "smooth",
        isMaxAll: true,
      });
      // Partial followRobotMax is NOT Max all
      const partialPath: PathDoc = {
        ...maxAllPath,
        constraints: { ...maxAllPath.constraints, followRobotMax: ["maxVel", "maxAccel"] },
      };
      expect(detectIsMaxAll(partialPath, robot)).toBe(false);
      expect(resolveDrivingStyle("auto", partialPath, robot, "bordeaux").resolved).toBe("balanced");

      // Explicit manual override wins even at Max all
      expect(resolveDrivingStyle("balanced", maxAllPath, robot, "bordeaux")).toEqual({
        resolved: "balanced",
        isMaxAll: true,
      });
      expect(resolveDrivingStyle("fast", maxAllPath, robot, "bordeaux")).toEqual({
        resolved: "fast",
        isMaxAll: true,
      });

      const solved = generateTrajectory({ path: maxAllPath, robot });
      expect(solved.ok).toBe(true);
      expect(solved.isMaxAll).toBe(true);
      expect(solved.drivingStyle).toBe("smooth");
      expect(solved.requestedDrivingStyle).toBe("auto");
    });
  });

  describe("opt-in StayInLane, KeepInRegion, KeepPartNearPoint, and AimPartAtPoint rules", () => {
    it("certifies StayInLane(drawn) on curves and StayInLane(drawn, 0) only on exact straight segments", () => {
      const robot = makeSwerveRobot();
      const straight = makePath(robot, [
        { x: -1.8, y: 0.4, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1.8, y: 0.4, theta: 90, thetaOn: true, stop: true },
      ]);
      const resZeroStraight = generateTrajectory({
        path: straight,
        robot,
        options: {
          rules: [{ kind: "stayInLane", reference: "drawn", maxDistanceM: 0, startWaypoint: 0, endWaypoint: 1 }],
        },
      });
      expect(resZeroStraight.ok).toBe(true);
      expect(resZeroStraight.shapeGuidance.active).toBe(false);
      expect(resZeroStraight.curveDeviation.maxFrechetM).toBeLessThanOrEqual(0.002);

      // Curved drawn lane < 5 mm (including literal 0) must be explicitly refused as unsupported
      const curved = makePath(robot, [
        { x: -1.8, y: 0.0, theta: 0, thetaOn: true, stop: true },
        { x: 1.8, y: 0.0, theta: 0, thetaOn: true, stop: true },
      ]);
      curved.waypoints[0].nextC = { x: -0.8, y: 1.0 };
      curved.waypoints[1].prevC = { x: 0.8, y: 1.0 };

      for (const badLim of [0, 0.004]) {
        const ref = generateTrajectory({
          path: curved,
          robot,
          options: {
            rules: [{ kind: "stayInLane", reference: "drawn", maxDistanceM: badLim, startWaypoint: 0, endWaypoint: 1 }],
          },
        });
        expect(ref.ok).toBe(false);
        expect(ref.failureKind).toBe("unsupported");
      }

      // Curved StayInLane >= 5 mm (e.g. 8 cm) succeeds and certifies continuous Fréchet <= 8 cm
      const resCurved = generateTrajectory({
        path: curved,
        robot,
        options: {
          rules: [{ kind: "stayInLane", reference: "drawn", maxDistanceM: 0.08, startWaypoint: 0, endWaypoint: 1 }],
        },
      });
      expect(resCurved.ok).toBe(true);
      expect(resCurved.curveDeviation.maxFrechetM).toBeLessThanOrEqual(0.08);
      expect(resCurved.laneRuleMaxDistM[0]).toBeLessThanOrEqual(0.08);
    });

    it("certifies Choreo chord StayInLane (including 0 m) and rejects coincident chord endpoints", () => {
      const robot = makeSwerveRobot();
      const path = makePath(robot, [
        { x: -2.0, y: 0.0, theta: 0, thetaOn: true, stop: true },
        { x: 2.0, y: 0.0, theta: 45, thetaOn: true, stop: true },
      ]);
      path.waypoints[0].nextC = { x: -1.0, y: 1.2 };
      path.waypoints[1].prevC = { x: 1.0, y: 1.2 };

      const resChord = generateTrajectory({
        path,
        robot,
        options: {
          rules: [{ kind: "stayInLane", reference: "chord", maxDistanceM: 0.05, startWaypoint: 0, endWaypoint: 1 }],
        },
      });
      expect(resChord.ok).toBe(true);
      expect(resChord.laneRuleMaxDistM[0]).toBeLessThanOrEqual(0.05);
      expect(resChord.shapeGuidance.active).toBe(false);

      const resExactChord = generateTrajectory({
        path,
        robot,
        options: {
          rules: [{ kind: "stayInLane", reference: "chord", maxDistanceM: 0, startWaypoint: 0, endWaypoint: 1 }],
        },
      });
      expect(resExactChord.ok).toBe(true);
      expect(resExactChord.laneRuleMaxDistM[0]).toBeLessThanOrEqual(5e-4);

      // Coincident endpoints (< 1e-6 m) rejected cleanly
      const coinc = makePath(robot, [
        { x: 0.0, y: 0.0, theta: 0, thetaOn: true, stop: true },
        { x: 0.0, y: 0.0, theta: 90, thetaOn: true, stop: true },
      ]);
      const bad = generateTrajectory({
        path: coinc,
        robot,
        options: {
          rules: [{ kind: "stayInLane", reference: "chord", maxDistanceM: 0.1, startWaypoint: 0, endWaypoint: 1 }],
        },
      });
      expect(bad.ok).toBe(false);
      expect(bad.failureKind).toBe("infeasible-rules");
    });

    it("certifies KeepInRegion (rect & circle), keeps soft guide ON inside KeepInRegion, and intersects overlapping rules", () => {
      const robot = makeSwerveRobot();
      const path = makePath(robot, [
        { x: -1.4, y: 0.0, theta: 0, thetaOn: true, stop: true },
        { x: 1.4, y: 0.0, theta: 90, thetaOn: true, stop: true },
      ]);
      // Drawn curve bulges to y = +1.3 m, outside the rect yMax = 0.85 m
      path.waypoints[0].nextC = { x: -0.7, y: 1.8 };
      path.waypoints[1].prevC = { x: 0.7, y: 1.8 };

      const resRect = generateTrajectory({
        path,
        robot,
        options: {
          rules: [
            {
              kind: "keepInRegion",
              shape: { kind: "rect", xMin: -2.2, xMax: 2.2, yMin: -0.85, yMax: 0.85 },
              startWaypoint: 0,
              endWaypoint: 1,
              label: "Upper corridor box",
            },
          ],
        },
      });
      expect(resRect.ok).toBe(true);
      expect(resRect.regionRuleMaxViolationM[0]).toBeLessThanOrEqual(5e-4);
      // Soft drawing preference stays ON inside KeepInRegion when no StayInLane/KeepPartNearPoint overlaps
      expect(resRect.shapeGuidance.active).toBe(true);

      // Circle KeepInRegion + overlapping chord StayInLane intersection
      const resBoth = generateTrajectory({
        path,
        robot,
        options: {
          rules: [
            {
              kind: "keepInRegion",
              shape: { kind: "circle", centerM: { x: 0, y: 0 }, radiusM: 2.2 },
              startWaypoint: 0,
              endWaypoint: 1,
            },
            {
              kind: "stayInLane",
              reference: "chord",
              maxDistanceM: 0.12,
              startWaypoint: 0,
              endWaypoint: 1,
            },
          ],
        },
      });
      expect(resBoth.ok).toBe(true);
      expect(resBoth.regionRuleMaxViolationM[0]).toBeLessThanOrEqual(5e-4);
      expect(resBoth.laneRuleMaxDistM[0]).toBeLessThanOrEqual(0.12);
      // Soft guide turns OFF on the overlapping StayInLane stretch
      expect(resBoth.shapeGuidance.active).toBe(false);
    });

    it("certifies KeepPartNearPoint (PR #199 intake swivel & single-waypoint rule) and AimPartAtPoint / segmentLookAt", () => {
      const robot = makeSwerveRobot();
      const target = { x: 0.5, y: 0.2 };
      const intakeOffset = { x: 0.42, y: 0.0 };
      const h0 = 0;
      const h1 = 90 * DEG;
      const swivelPath = makePath(robot, [
        {
          x: target.x - Math.cos(h0) * intakeOffset.x,
          y: target.y - Math.sin(h0) * intakeOffset.x,
          theta: 0,
          thetaOn: true,
          stop: true,
        },
        {
          x: target.x - Math.cos(h1) * intakeOffset.x,
          y: target.y - Math.sin(h1) * intakeOffset.x,
          theta: 90,
          thetaOn: true,
          stop: true,
        },
      ]);

      const resSwivel = generateTrajectory({
        path: swivelPath,
        robot,
        options: {
          rules: [
            {
              kind: "keepPartNearPoint",
              partOffsetM: intakeOffset,
              targetM: target,
              maxRadiusM: 0.03,
              startWaypoint: 0,
              endWaypoint: 1,
              label: "Intake on fuel",
            },
          ],
        },
      });
      expect(resSwivel.ok).toBe(true);
      expect(resSwivel.partRuleMaxDistM[0]).toBeLessThanOrEqual(0.03);
      expect(resSwivel.shapeGuidance.active).toBe(false);
      expect(resSwivel.bordeauxValidation.valid).toBe(true);

      // segmentLookAt rule
      const lookTarget = { x: 0.0, y: 2.5 };
      const lookPath = makePath(robot, [
        { x: -1.8, y: -0.5, theta: Math.atan2(lookTarget.y + 0.5, lookTarget.x + 1.8) / DEG, thetaOn: true, stop: true, segmentHeadingMode: "lookAt", segmentLookAt: lookTarget },
        { x: 1.8, y: -0.5, theta: Math.atan2(lookTarget.y + 0.5, lookTarget.x - 1.8) / DEG, thetaOn: true, stop: true },
      ]);
      const resLook = generateTrajectory({ path: lookPath, robot });
      expect(resLook.ok).toBe(true);
      expect(resLook.aimRuleMaxErrDeg.length).toBe(1);
      expect(resLook.aimRuleMaxErrDeg[0]).toBeLessThanOrEqual(2.0);
    });
  });

  describe("obstacles, swept-corner certification, and homotopy route-class stability", () => {
    it("passes tall-robot trench detours obs_04 and obs_05 with continuous swept-corner certification", () => {
      const tallVortex = makeSwerveRobot(0.72);
      const obs04 = makePath(tallVortex, [
        { x: 1.6, y: 3.35, theta: 0, thetaOn: true, stop: true },
        { x: 5.6, y: 3.35, theta: 0, thetaOn: true, stop: true },
      ]);
      const res04 = generateTrajectory({ path: obs04, robot: tallVortex });
      expect(res04.ok).toBe(true);
      expect(res04.routeSafetyValid).toBe(true);
      expect(res04.bordeauxValidation.valid).toBe(true);
      expect(res04.exportedForcesValid).toBe(true);

      const tallKraken = makeKrakenRobot(0.72);
      const obs05 = makePath(tallKraken, [
        { x: -1.6, y: -3.35, theta: 180, thetaOn: true, stop: true },
        { x: -5.6, y: -3.35, theta: 180, thetaOn: true, stop: true },
      ]);
      const res05 = generateTrajectory({ path: obs05, robot: tallKraken });
      expect(res05.ok).toBe(true);
      expect(res05.routeSafetyValid).toBe(true);
      expect(res05.bordeauxValidation.valid).toBe(true);
      expect(res05.exportedForcesValid).toBe(true);
    }, 30_000);

    it("keeps symmetric pillar homotopy stable across +-1 mm perturbations with previousSamples and switches if blocked", () => {
      const robot = makeSwerveRobot();
      const pillar = { xMin: -0.25, xMax: 0.25, yMin: -0.25, yMax: 0.25, name: "center pillar" };
      const mkSym = (dy: number) =>
        makePath(robot, [
          { x: -2.0, y: dy, theta: 0, thetaOn: true, stop: true },
          { x: 2.0, y: dy, theta: 0, thetaOn: true, stop: true },
        ]);

      // Canonical tie-break chooses consistent side at exact symmetry
      const resNeg = generateTrajectory({
        path: mkSym(-0.001),
        robot,
        options: { obstacles: { enabled: true, extraBoxes: [pillar] } },
      });
      expect(resNeg.ok).toBe(true);
      expect(resNeg.routeSafetyValid).toBe(true);
      const sigInit = resNeg.routeSignature;

      // Perturbing y from -1 mm to +1 mm while passing previousSamples stays on the exact same route class (25 ms hysteresis)
      const resPosWithHint = generateTrajectory({
        path: mkSym(0.001),
        robot,
        options: {
          obstacles: { enabled: true, extraBoxes: [pillar] },
          previousSamples: resNeg.bordeauxSamples,
        },
      });
      expect(resPosWithHint.ok).toBe(true);
      expect(resPosWithHint.routeSignature).toBe(sigInit);

      // Blocking the incumbent side forces clean switch to the open side
      const meanYInit = resNeg.bordeauxSamples.reduce((a, p) => a + p.y, 0) / resNeg.bordeauxSamples.length;
      const blocker = meanYInit >= 0
        ? { xMin: -0.25, xMax: 0.25, yMin: 0.25, yMax: 3.9, name: "upper gate" }
        : { xMin: -0.25, xMax: 0.25, yMin: -3.9, yMax: -0.25, name: "lower gate" };
      const resSwitched = generateTrajectory({
        path: mkSym(0.001),
        robot,
        options: {
          obstacles: { enabled: true, extraBoxes: [pillar, blocker] },
          previousSamples: resNeg.bordeauxSamples,
        },
      });
      expect(resSwitched.ok).toBe(true);
      expect(resSwitched.routeSafetyValid).toBe(true);
      const meanYSwitched = resSwitched.bordeauxSamples.reduce((a, p) => a + p.y, 0) / resSwitched.bordeauxSamples.length;
      expect(Math.sign(meanYSwitched)).not.toBe(Math.sign(meanYInit));
    }, 30_000);

    it("does not allow Normal incumbent guard to fire when Normal violates extraBoxes", () => {
      const robot = makeSwerveRobot();
      const extraBox = { xMin: -0.2, xMax: 0.2, yMin: -0.2, yMax: 0.2, name: "test keep-out" };
      const path = makePath(robot, [
        { x: -1.8, y: 0, theta: 0, thetaOn: true, stop: true },
        { x: 1.8, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);
      // Normal planPath doesn't know about extraBoxes, so it drives straight through (0, 0)
      const normal = planPath({ path, robot });
      expect(normal.status).toBe("ok");

      const res = generateTrajectory({
        path,
        robot,
        options: { obstacles: { enabled: true, extraBoxes: [extraBox] } },
      });
      expect(res.ok).toBe(true);
      expect(res.routeSafetyValid).toBe(true);
      expect(res.usedNoSlowerGuard).toBe(false);
    });
  });

  describe("driveBackward, turnInPlace, jiggle, hard jerk limits, and dynamic ranges/targets", () => {
    it("supports driveBackward across tangent, manual, targets, lookAt, and turnInPlace", () => {
      const robot = makeSwerveRobot();
      // 1) driveBackward + tangent: heading must be +pi (180 deg) while driving in +X
      const tanBack = makePath(
        robot,
        [
          { x: -1.6, y: 0, theta: 0, thetaOn: false, stop: true },
          { x: 1.6, y: 0.4, theta: 0, thetaOn: false, stop: true },
        ],
        { headingMode: "tangent", driveBackward: true },
      );
      const resTan = generateTrajectory({ path: tanBack, robot });
      expect(resTan.ok).toBe(true);
      expect(resTan.bordeauxValidation.valid).toBe(true);
      const midSample = resTan.bordeauxSamples[Math.floor(resTan.bordeauxSamples.length / 2)];
      expect(Math.abs(wrapRadians(midSample.headingRad - Math.PI))).toBeLessThan(0.35);

      // 2) driveBackward + manual + turnInPlace
      const turnBack = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true },
          { x: 0.0, y: 0, theta: 0, thetaOn: true, stop: true, turnInPlace: { headingDeg: 90, direction: "counterclockwise" } },
          { x: 1.5, y: 0, theta: 90, thetaOn: true, stop: true },
        ],
        { headingMode: "manual", driveBackward: true },
      );
      const resTurn = generateTrajectory({ path: turnBack, robot });
      expect(resTurn.ok).toBe(true);
      expect(resTurn.bordeauxValidation.valid).toBe(true);
      expect(resTurn.stationaryActions.some((a) => a.kind === "turn")).toBe(true);
      expect(Math.abs(wrapRadians(resTurn.bordeauxSamples[0].headingRad - Math.PI))).toBeLessThan(0.05);
      expect(Math.abs(wrapRadians(resTurn.bordeauxSamples.at(-1)!.headingRad - (-Math.PI / 2)))).toBeLessThan(0.05);
    });

    it("supports start/interior/end turnInPlace, wait, and swerve jiggle with separated movingDistanceM vs executedDistanceM", () => {
      const robot = makeSwerveRobot();
      const path = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, turnInPlace: { headingDeg: 90, direction: "shortest" } },
          {
            x: 0.2,
            y: 0,
            theta: 90,
            thetaOn: true,
            stop: true,
            wait: 0.15,
            jiggle: { distanceM: 0.08, strokes: 2, startDeg: 0, stepDeg: 180, strokeTimeS: 0.25 },
          },
          { x: 1.5, y: 0, theta: 90, thetaOn: true, stop: true },
        ],
        { headingMode: "manual" },
      );

      const res = generateTrajectory({ path, robot });
      expect(res.ok).toBe(true);
      expect(res.bordeauxValidation.valid).toBe(true);
      expect(res.stationaryActions.some((a) => a.kind === "turn")).toBe(true);
      expect(res.stationaryActions.some((a) => a.kind === "jiggle")).toBe(true);
      expect(res.stationaryActions.some((a) => a.kind === "wait")).toBe(true);
      // Jiggle adds executed distance without changing movingDistanceM
      expect(res.executedDistanceM).toBeGreaterThan(res.movingDistanceM + 0.20);
      expect(res.plannerResult?.totalTimeS).toBeCloseTo(res.totalTimeS, 6);

      // wait > 0 without stop: true must be refused
      const badWait = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        { x: 0.0, y: 0, theta: 0, thetaOn: false, stop: false, wait: 0.2 },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);
      const resBadWait = generateTrajectory({ path: badWait, robot });
      expect(resBadWait.ok).toBe(false);
    });

    it("enforces hard maxJerk and maxAngJerk on final samples including bounded-jerk jiggle", () => {
      const robot = makeSwerveRobot();
      const jerkPath = makePath(
        robot,
        [
          { x: -1.8, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1.8, y: 0, theta: 90, thetaOn: true, stop: true },
        ],
        { headingMode: "manual" },
      );
      jerkPath.constraints = {
        ...jerkPath.constraints,
        maxVel: 3.0,
        maxAccel: 4.0,
        maxDecel: 4.0,
        maxJerk: 18.0,
        maxAngJerk: 600,
      };
      const resJerk = generateTrajectory({ path: jerkPath, robot });
      expect(resJerk.ok).toBe(true);
      expect(resJerk.jerkDiagnostics.valid).toBe(true);
      expect(resJerk.jerkDiagnostics.maxLinearJerkMps3).toBeLessThanOrEqual(18.0 + 1e-6);
      expect(resJerk.jerkDiagnostics.maxAngularJerkDegps3).toBeLessThanOrEqual(600 + 1e-6);

      // Bounded-jerk soft-turnaround jiggle stretches stroke timing to honor maxJerk: 10.0 m/s³
      const jiggleTight = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true },
          {
            x: 1.5,
            y: 0,
            theta: 0,
            thetaOn: true,
            stop: true,
            jiggle: { distanceM: 0.10, strokes: 2, startDeg: 0, stepDeg: 180, strokeTimeS: 0.25 },
          },
        ],
        { headingMode: "manual" },
      );
      jiggleTight.constraints = { ...jiggleTight.constraints, maxJerk: 10.0 };
      const resBoundedJiggle = generateTrajectory({ path: jiggleTight, robot });
      expect(resBoundedJiggle.ok).toBe(true);
      expect(resBoundedJiggle.jerkDiagnostics.valid).toBe(true);
      expect(resBoundedJiggle.jerkDiagnostics.maxLinearJerkMps3).toBeLessThanOrEqual(10.0 + 1e-6);
      expect(resBoundedJiggle.bordeauxValidation.valid).toBe(true);
      expect(resBoundedJiggle.exportedForcesValid).toBe(true);

      // Impossibly tight maxJerk refuses rather than certifying a violation
      const jiggleImpossible = {
        ...jiggleTight,
        constraints: { ...jiggleTight.constraints, maxJerk: 0.05 },
      };
      const resRefused = generateTrajectory({ path: jiggleImpossible, robot });
      expect(resRefused.ok).toBe(false);
    }, 30_000);

    it("converges dynamic dist/param ranges & RotationTargets, supports wp(t0, t1), and rejects conflicting targets", () => {
      const robot = makeSwerveRobot();
      const path = makePath(
        robot,
        [
          { x: -2.0, y: -0.5, theta: 0, thetaOn: true, stop: true },
          { x: 2.0, y: 0.5, theta: 90, thetaOn: true, stop: true },
        ],
        {
          headingMode: "targets",
          targets: [{ anchor: "param", f: 0.5, deg: 45 }],
          ranges: [
            { anchor: "dist", f0: 0, f1: 0.5, d0: 0.8, d1: 2.2, maxVel: 1.2 },
            { anchor: "wp", f0: 0.7, f1: 0.9, w0: 0, t0: 0.75, w1: 0, t1: 0.95, maxVel: 1.5 },
          ],
        },
      );
      const res = generateTrajectory({ path, robot });
      expect(res.ok).toBe(true);
      expect(res.remappingIterations).toBeGreaterThanOrEqual(1);
      expect(res.bordeauxValidation.valid).toBe(true);
      // Verify speed stayed <= 1.2 m/s inside the dist [0.8, 2.2] m zone
      const zoneSamples = res.bordeauxSamples.filter((s) => s.s >= 0.85 && s.s <= 2.15);
      expect(zoneSamples.length).toBeGreaterThan(0);
      for (const s of zoneSamples) {
        expect(s.velocityMps).toBeLessThanOrEqual(1.22);
      }

      // Conflicting targets at same anchor must be rejected cleanly
      const conflictPath = makePath(
        robot,
        [
          { x: -2.0, y: 0, theta: 0, thetaOn: true, stop: true },
          { x: 2.0, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        {
          headingMode: "targets",
          targets: [
            { anchor: "param", f: 0.5, deg: 0 },
            { anchor: "param", f: 0.5, deg: 90 },
          ],
        },
      );
      const resConflict = generateTrajectory({ path: conflictPath, robot });
      expect(resConflict.ok).toBe(false);
      expect(resConflict.failureKind).toBe("infeasible-rules");
    }, 30_000);
  });

  describe("bounded-g2 short-leg geometry (legacy sample untouched)", () => {
    it("eliminates short-leg blowup in bounded-g2 while keeping legacy sample() unchanged", () => {
      const robot = makeSwerveRobot();
      const raw: BoundedAutoWaypoint[] = buildWaypoints([
        { x: -2.0, y: 0.0, theta: 0, thetaOn: true, stop: true },
        { x: 1.5, y: 0.0, theta: 0, thetaOn: false, stop: false },
        { x: 1.5, y: 0.20, theta: 90, thetaOn: true, stop: true },
      ]).map((w, idx) => ({
        ...w,
        ...(idx === 1 ? { autoHandles: { prev: "full" as const, next: "full" as const } } : {}),
      }));

      // Create extreme handle imbalance on legacy vs bounded-g2
      const imbalanced = raw.map((w) => ({ ...w, prevC: { ...w.prevC }, nextC: { ...w.nextC } }));
      imbalanced[1].prevC = { x: 0.2, y: 0.0 };
      imbalanced[1].nextC = { x: 1.52, y: 0.0 };

      const legSample = legacySample(imbalanced, 60);
      const bndSample = sampleBoundedG2(imbalanced, 60);
      // Bounded-G2 caps lift on the 0.20 m short leg, whereas legacy G2 blows up
      expect(bndSample.length).toBeLessThan(legSample.length);
      expect(bndSample.length).toBeLessThan(4.2);

      // Pure 1-hop bounded autoHandles preserves authored handles & scales short leg proportionally
      const autoWps = computeBoundedAutoHandles(raw);
      const hOut = Math.hypot(autoWps[1].nextC.x - autoWps[1].x, autoWps[1].nextC.y - autoWps[1].y);
      expect(hOut).toBeCloseTo(0.20 / 3, 4);

      // Generate solves cleanly under curveSmoothing: "bounded-g2"
      const shortPath = makePath(robot, autoWps);
      const res = generateTrajectory({
        path: shortPath,
        robot,
        options: { curveSmoothing: "bounded-g2" },
      });
      expect(res.ok).toBe(true);
      expect(res.bordeauxValidation.valid).toBe(true);
    });
  });

  describe("clear refusals, cancellation, progress callbacks, and route signatures", () => {
    it("explicitly refuses tank drive, arc/clothoid, dynamic loadBursts, unknown rules, and cancelled AbortSignal", () => {
      const swerve = makeSwerveRobot();
      const basePath = makePath(swerve, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);

      // 1) Tank drive
      const tank: RobotConfig = { ...swerve, drive: "tank" };
      const rTank = generateTrajectory({ path: basePath, robot: tank });
      expect(rTank.ok).toBe(false);
      expect(rTank.failureKind).toBe("unsupported");

      // 2) arc & clothoid
      for (const segType of ["arc", "clothoid"] as const) {
        const p = makePath(swerve, [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ]);
        const r = generateTrajectory({ path: p, robot: swerve });
        expect(r.ok).toBe(false);
        expect(r.failureKind).toBe("unsupported");
      }

      // 3) dynamic loadBursts
      const burstRobot: RobotConfig = {
        ...swerve,
        driveModel: {
          ...swerve.driveModel!,
          loadBursts: [{ startTimeS: 0.2, endTimeS: 0.8, currentA: 40 }],
        },
      };
      const rBurst = generateTrajectory({ path: basePath, robot: burstRobot });
      expect(rBurst.ok).toBe(false);
      expect(rBurst.failureKind).toBe("unsupported");

      // 4) unknown rule kind
      const rUnknown = generateTrajectory({
        path: basePath,
        robot: swerve,
        options: {
          rules: [{ kind: "mysteryRule" } as unknown as GenerateRule],
        },
      });
      expect(rUnknown.ok).toBe(false);
      expect(rUnknown.failureKind).toBe("unsupported");

      // 5) AbortSignal cancelled
      const ac = new AbortController();
      ac.abort();
      const rCancel = generateTrajectory({ path: basePath, robot: swerve, options: { abortSignal: ac.signal } });
      expect(rCancel.ok).toBe(false);
      expect(rCancel.failureKind).toBe("cancelled");

      // 6) Blocked waypoint -> infeasible-waypoint
      const blockedWpPath = makePath(swerve, [
        { x: 3.65, y: 0.0, theta: 0, thetaOn: true, stop: true }, // inside blue HUB
        { x: 5.5, y: 0.0, theta: 0, thetaOn: true, stop: true },
      ]);
      const rBlocked = generateTrajectory({ path: blockedWpPath, robot: swerve });
      expect(rBlocked.ok).toBe(false);
      expect(rBlocked.failureKind).toBe("infeasible-waypoint");

      // 7) StayInLane through HUB -> infeasible-shape-obstacle
      const throughHub = makePath(swerve, [
        { x: 1.6, y: 0.0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 5.6, y: 0.0, theta: 0, thetaOn: true, stop: true },
      ]);
      const rHubLane = generateTrajectory({
        path: throughHub,
        robot: swerve,
        options: {
          rules: [{ kind: "stayInLane", reference: "drawn", maxDistanceM: 0.10, startWaypoint: 0, endWaypoint: 1 }],
        },
      });
      expect(rHubLane.ok).toBe(false);
      expect(rHubLane.failureKind).toBe("infeasible-shape-obstacle");

      // 8) Progress callback fires in order and ends with "done"
      const stages: GenerateProgressEvent[] = [];
      const rProg = generateTrajectory({
        path: basePath,
        robot: swerve,
        options: { onProgress: (ev) => stages.push(ev) },
      });
      expect(rProg.ok).toBe(true);
      expect(stages[0]?.stage).toBe("preflight");
      expect(stages.at(-1)?.stage).toBe("done");
      expect(computeRouteSignature(rProg.bordeauxSamples, null)).toBe("clear");
    });

    it("honors directed cw/ccw moving turns, implicit stopped tangent turns, and deterministic repeatability", () => {
      const swerve = makeSwerveRobot();

      // 1) Directed cw vs ccw from 0 deg to 90 deg: ccw rotates +90 deg, cw rotates -270 deg
      const ccwPath = makePath(
        swerve,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1.5, y: 0, theta: 90, thetaOn: true, stop: true, rotationDirection: "ccw" },
        ],
        { headingMode: "manual" },
      );
      const cwPath = makePath(
        swerve,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1.5, y: 0, theta: 90, thetaOn: true, stop: true, rotationDirection: "cw" },
        ],
        { headingMode: "manual" },
      );
      const rCcw = generateTrajectory({ path: ccwPath, robot: swerve });
      const rCw = generateTrajectory({ path: cwPath, robot: swerve });
      expect(rCcw.ok).toBe(true);
      expect(rCw.ok).toBe(true);
      const unwrappedDelta = (samples: readonly { headingRad: number }[]) => {
        let sum = 0;
        for (let i = 1; i < samples.length; i += 1) {
          sum += wrapRadians(samples[i].headingRad - samples[i - 1].headingRad);
        }
        return sum;
      };
      expect(unwrappedDelta(rCcw.bordeauxSamples)).toBeCloseTo(Math.PI / 2, 1);
      expect(unwrappedDelta(rCw.bordeauxSamples)).toBeCloseTo(-1.5 * Math.PI, 1);

      // 2) Implicit stationary turn at a stopped 90-deg tangent corner
      const lCorner = makePath(
        swerve,
        [
          { x: -1.5, y: -0.5, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0.0, y: -0.5, theta: 0, thetaOn: false, stop: true, segType: "line" },
          { x: 0.0, y: 1.2, theta: 90, thetaOn: true, stop: true },
        ],
        { headingMode: "tangent" },
      );
      const rCorner = generateTrajectory({ path: lCorner, robot: swerve });
      expect(rCorner.ok).toBe(true);
      expect(rCorner.bordeauxValidation.valid).toBe(true);
      expect(rCorner.stationaryActions.some((a) => a.kind === "turn" && a.waypointIndex === 1)).toBe(true);

      // 2b) Multi-segment tangent path crossing +-180 deg from rest to rest (no 360-deg jump or eps shrinkage)
      const westTangent = makePath(
        swerve,
        [
          { x: 2.5, y: 0.4, theta: 180, thetaOn: true, stop: true, segType: "bezier" },
          { x: 0.5, y: 0.7, theta: 180, thetaOn: false, stop: false, segType: "bezier" },
          { x: -1.6, y: 0.1, theta: 200, thetaOn: true, stop: true },
        ],
        { headingMode: "tangent" },
      );
      const rWest = generateTrajectory({ path: westTangent, robot: swerve });
      expect(rWest.ok).toBe(true);
      expect(rWest.bordeauxValidation.valid).toBe(true);
      expect(Math.abs(unwrappedDelta(rWest.bordeauxSamples))).toBeLessThan(Math.PI * 0.75);

      // 3) Deterministic repeatability: identical inputs produce bit-for-bit identical output
      const rA = generateTrajectory({ path: ccwPath, robot: swerve });
      const rB = generateTrajectory({ path: ccwPath, robot: swerve });
      expect(rA.ok).toBe(true);
      expect(rB.ok).toBe(true);
      expect(rA.totalTimeS).toBe(rB.totalTimeS);
      expect(rA.bordeauxSamples.length).toBe(rB.bordeauxSamples.length);
      for (let i = 0; i < rA.bordeauxSamples.length; i += 1) {
        expect(rA.bordeauxSamples[i].x).toBe(rB.bordeauxSamples[i].x);
        expect(rA.bordeauxSamples[i].y).toBe(rB.bordeauxSamples[i].y);
        expect(rA.bordeauxSamples[i].headingRad).toBe(rB.bordeauxSamples[i].headingRad);
      }
    }, 30_000);

    it("converges stably across ULP perturbations on free-waypoint part rules and refuses malformed lookAt", () => {
      const swerve = newRobot();
      const times: number[] = [];
      for (const eps of [0, 1e-14, -1e-14, 1e-12]) {
        const p = makePath(swerve, [
          { x: -1.6, y: -0.8, theta: 0, thetaOn: true, stop: true, segType: "bezier" },
          { x: 0.4 + eps, y: 0.4, theta: 35, thetaOn: false, stop: false, segType: "bezier" },
          { x: 1.8, y: -0.4, theta: 0, thetaOn: true, stop: true },
        ]);
        const r = generateTrajectory({
          path: p,
          robot: swerve,
          options: {
            drivingStyle: "auto",
            obstacles: { enabled: false },
            freeWaypointPositions: [1],
            rules: [
              {
                kind: "keepPartNearPoint",
                startWaypoint: 1,
                endWaypoint: 1,
                partOffsetM: { x: 0.42, y: 0 },
                targetM: { x: 0.85, y: 0.4 },
                maxRadiusM: 0.02,
              },
            ],
          },
        });
        expect(r.ok).toBe(true);
        expect(r.bordeauxValidation.valid).toBe(true);
        expect(r.exportedForcesValid).toBe(true);
        times.push(r.totalTimeS);
      }
      expect(Math.max(...times) - Math.min(...times)).toBeLessThan(1e-3);

      // Missing segmentLookAt must be refused cleanly at preflight
      const badLook = makePath(swerve, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segmentHeadingMode: "lookAt" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);
      const rBad = generateTrajectory({ path: badLook, robot: swerve, options: { obstacles: { enabled: false } } });
      expect(rBad.ok).toBe(false);
      expect(rBad.failureKind).toBe("infeasible-rules");
    }, 30_000);
  });

  describe("Round-1 review blocker regressions", () => {
    it("Blocker 1: validates final post-action samples (non-stopped startVel + terminal wait) and high-CG jiggle wheel loads", () => {
      const robot = newRobot();
      const pathA = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: false, segType: "line" },
          { x: 1.5, y: 0, theta: 90, thetaOn: true, stop: true, wait: 0.2 },
        ],
        { startVel: 1.0, goalVel: 0, headingMode: "manual" },
      );
      const resA = generateTrajectory({ path: pathA, robot });
      expect(resA.ok).toBe(true);
      expect(resA.bordeauxValidation.valid).toBe(true);
      const directVal = validateOptimizedTrajectory(
        { path: pathA, robot },
        resA.bordeauxSamples,
        { angularKinematics: "sample", exportedTurns: true },
      );
      expect(directVal.violations).toHaveLength(0);

      // High-CG diagonal jiggle must widen stroke duration so actual wheel load fraction stays >= 0.03
      const highCgRobot: RobotConfig = {
        ...robot,
        heightM: 1.2,
        driveModel: { ...robot.driveModel!, cgHeightM: 0.7 },
      };
      const pathB = makePath(
        highCgRobot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          {
            x: 1.5,
            y: 0,
            theta: 0,
            thetaOn: true,
            stop: true,
            jiggle: { distanceM: 0.1, strokes: 2, startDeg: 45, stepDeg: 180, strokeTimeS: 0.3 },
          },
        ],
        { headingMode: "manual" },
      );
      const resB = generateTrajectory({ path: pathB, robot: highCgRobot });
      expect(resB.ok).toBe(true);
      expect(resB.minWheelLoadFrac).toBeGreaterThanOrEqual(0.03);
      const jgAct = resB.stationaryActions.find((a) => a.kind === "jiggle");
      expect(jgAct).toBeDefined();
      const strokeDurationS = (jgAct!.endTimeS - jgAct!.startTimeS) / 2;
      const physB = resolvePhysics(pathB, highCgRobot, "bordeaux", resB.drivingStyle, resB.isMaxAll);
      const actualLoadFrac = computeJiggleMinWheelLoadFrac(0.1, strokeDurationS, 2, 45, 180, physB);
      expect(actualLoadFrac).toBeGreaterThanOrEqual(0.03);
      // Independent first-principles check at 45 deg diagonal: aPeak = 16*d/T^2
      const aPeak = (16 * 0.1) / (strokeDurationS * strokeDurationS);
      const halfL = highCgRobot.driveModel!.wheelbaseM! / 2;
      const halfW = highCgRobot.driveModel!.trackwidthM! / 2;
      const indepLoadFrac = 1 - (0.7 / 9.80665) * (Math.abs(aPeak * Math.SQRT1_2) / halfL + Math.abs(aPeak * Math.SQRT1_2) / halfW);
      expect(indepLoadFrac).toBeGreaterThanOrEqual(0.03);
    });

    it("Blocker 2: catches terminal KeepInRegion footprint violation during stationary turnInPlace", () => {
      const robot = newRobot();
      const path = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          {
            x: 1.5,
            y: 0,
            theta: 0,
            thetaOn: true,
            stop: true,
            turnInPlace: { headingDeg: 90, direction: "shortest" },
          },
        ],
        { headingMode: "manual" },
      );
      const res = generateTrajectory({
        path,
        robot,
        options: {
          rules: [
            {
              kind: "keepInRegion",
              shape: { kind: "rect", xMin: 1.0, xMax: 2.0, yMin: -0.5, yMax: 0.5 },
              startWaypoint: 1,
              endWaypoint: 1,
            },
          ],
        },
      });
      expect(res.ok).toBe(false);
      expect(res.failureKind).toBe("infeasible-rules");
      expect(res.regionRuleMaxViolationM[0]).toBeGreaterThan(0.09);
    });

    it("Blocker 3: activates dynamic param rotation target when an earlier manual Bézier shortens", () => {
      const robot = newRobot();
      const path = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "bezier", segmentHeadingMode: "manual" },
          { x: 0.0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", segmentHeadingMode: "targets" },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        {
          headingMode: "manual",
          targets: [{ anchor: "param", f: 0.6, deg: 90 }],
        },
      );
      path.waypoints[0].nextC = { x: -1.0, y: 2.0 };
      path.waypoints[1].prevC = { x: -0.5, y: 2.0 };

      const res = generateTrajectory({ path, robot, options: { obstacles: { enabled: false } } });
      expect(res.ok).toBe(true);
      expect(res.remappingIterations).toBeGreaterThanOrEqual(2);
      // Sample closest to f = 0.6 along the moving path must match 90 deg
      const targetS = 0.6 * res.movingDistanceM;
      let nearest = res.bordeauxSamples[0];
      for (const s of res.bordeauxSamples) {
        if (Math.abs(s.s - targetS) < Math.abs(nearest.s - targetS)) nearest = s;
      }
      expect(Math.abs(wrapRadians(nearest.headingRad - 90 * DEG))).toBeLessThan(2.5 * DEG);
    });

    it("Blocker 4: never silently drops close rotation targets and resolves boundary wp targets across stationary breaks", () => {
      const robot = newRobot();
      // 4A: Two close targets (2.4 mm apart) with 130 deg jump must never succeed while missing the 20 deg target
      const closePath = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        {
          headingMode: "targets",
          targets: [
            { anchor: "param", f: 0.5, deg: 20 },
            { anchor: "param", f: 0.5008, deg: 150 },
          ],
        },
      );
      const resClose = generateTrajectory({ path: closePath, robot, options: { obstacles: { enabled: false } } });
      if (resClose.ok) {
        const s0 = 0.5 * resClose.movingDistanceM;
        let near0 = resClose.bordeauxSamples[0];
        for (const s of resClose.bordeauxSamples) {
          if (Math.abs(s.s - s0) < Math.abs(near0.s - s0)) near0 = s;
        }
        expect(Math.abs(wrapRadians(near0.headingRad - 20 * DEG))).toBeLessThan(3.0 * DEG);
      } else {
        expect(resClose.ok).toBe(false);
      }

      // 4B: Boundary wp target {w:1, t:0, deg:45} on incoming targets seg arrives at 45 deg before turning in place to 90 deg
      const seamPath = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", segmentHeadingMode: "targets" },
          {
            x: 0.0,
            y: 0,
            theta: 0,
            thetaOn: false,
            stop: true,
            segType: "line",
            segmentHeadingMode: "targets",
            turnInPlace: { headingDeg: 90, direction: "shortest" },
          },
          { x: 1.5, y: 0, theta: 90, thetaOn: true, stop: true },
        ],
        {
          headingMode: "targets",
          targets: [{ anchor: "wp", w: 1, t: 0, f: 0.5, deg: 45 }],
        },
      );
      const resSeam = generateTrajectory({ path: seamPath, robot, options: { obstacles: { enabled: false } } });
      expect(resSeam.ok).toBe(true);
      const arrSample = resSeam.bordeauxSamples[resSeam.waypointSampleIndices[1]];
      expect(Math.abs(wrapRadians(arrSample.headingRad - 45 * DEG))).toBeLessThan(2.0 * DEG);
      expect(Math.abs(wrapRadians(resSeam.bordeauxSamples.at(-1)!.headingRad - 90 * DEG))).toBeLessThan(2.0 * DEG);

      // Conflict case: incoming seg is manual (not targets) while outgoing seg is targets with turnInPlace 90 deg
      const seamConflict = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", segmentHeadingMode: "manual" },
          {
            x: 0.0,
            y: 0,
            theta: 0,
            thetaOn: false,
            stop: true,
            segType: "line",
            segmentHeadingMode: "targets",
            turnInPlace: { headingDeg: 90, direction: "shortest" },
          },
          { x: 1.5, y: 0, theta: 90, thetaOn: true, stop: true },
        ],
        {
          headingMode: "targets",
          targets: [{ anchor: "wp", w: 1, t: 0, f: 0.5, deg: 45 }],
        },
      );
      const resSeamConflict = generateTrajectory({ path: seamConflict, robot, options: { obstacles: { enabled: false } } });
      expect(resSeamConflict.ok).toBe(false);
      expect(resSeamConflict.failureKind).toBe("infeasible-rules");
    }, 120_000);

    it("Blocker 5: unwraps chained directed rotations in anchor order (0 -> -90 cw -> -315 cw) without reversing", () => {
      const robot = newRobot();
      const path = makePath(
        robot,
        [
          { x: -2.0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 2.0, y: 0, theta: 45, thetaOn: true, stop: true, rotationDirection: "cw" },
        ],
        {
          headingMode: "targets",
          targets: [{ anchor: "param", f: 0.5, deg: -90, rotationDirection: "cw" }],
        },
      );
      const res = generateTrajectory({ path, robot, options: { obstacles: { enabled: false } } });
      expect(res.ok).toBe(true);
      const unwrapped: number[] = [res.bordeauxSamples[0].headingRad];
      for (let i = 1; i < res.bordeauxSamples.length; i += 1) {
        unwrapped.push(
          unwrapped[i - 1] + wrapRadians(res.bordeauxSamples[i].headingRad - res.bordeauxSamples[i - 1].headingRad),
        );
      }
      // Midpoint at f = 0.5 must be -90 deg (NOT -450 deg) and final heading must be -315 deg
      const midIdx = res.bordeauxSamples.findIndex((s) => s.s >= 0.5 * res.movingDistanceM);
      expect(unwrapped[midIdx] / DEG).toBeCloseTo(-90, 0);
      expect(unwrapped.at(-1)! / DEG).toBeCloseTo(-315, 0);
      // Must rotate clockwise throughout (never exceed +5 deg above previous minimum)
      let minSeen = unwrapped[0];
      for (const h of unwrapped) {
        expect(h - minSeen).toBeLessThan(5 * DEG);
        if (h < minSeen) minSeen = h;
      }
    });

    it("Blocker 6: handles interior jiggle without throwing in Normal qualification and computes exact multi-jiggle executedDistanceM", () => {
      const robot = newRobot();
      const jiggle = { distanceM: 0.08, strokes: 2, startDeg: 0, stepDeg: 180, strokeTimeS: 0.25 };
      const singleInterior = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0.0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        { headingMode: "manual" },
      );
      const resSingle = generateTrajectory({ path: singleInterior, robot });
      expect(resSingle.ok).toBe(true);
      expect(resSingle.movingDistanceM).toBeCloseTo(3.0, 3);
      expect(resSingle.executedDistanceM).toBeCloseTo(3.32, 3);

      const doubleJiggle = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle },
          { x: 0.0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        { headingMode: "manual" },
      );
      const resDouble = generateTrajectory({
        path: doubleJiggle,
        robot,
        options: { curveSmoothing: "bounded-g2" },
      });
      expect(resDouble.ok).toBe(true);
      expect(resDouble.movingDistanceM).toBeCloseTo(3.0, 3);
      // 3.0 m moving + 2 jiggles * (2 strokes * 2 * 0.08 m) = 3.640000 m exact
      expect(resDouble.executedDistanceM).toBeCloseTo(3.64, 3);
    });

    it("Blocker 7: certifies singleton terminal AimPartAtPoint with wait and preserves exact arrival heading into turnInPlace for zero-radius KeepPartNearPoint", () => {
      const robot = newRobot();
      // 7A: Singleton AimPartAtPoint at waypoint 1 with wait 0.2 s and 0.3 deg offset vs 0.1 deg tolerance
      const aimPath = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, wait: 0.2 },
        ],
        { headingMode: "manual" },
      );
      const resAim = generateTrajectory({
        path: aimPath,
        robot,
        options: {
          rules: [
            {
              kind: "aimPartAtPoint",
              startWaypoint: 1,
              endWaypoint: 1,
              targetM: { x: 2.5, y: Math.tan(0.3 * DEG) },
              toleranceRad: 0.1 * DEG,
            },
          ],
        },
      });
      expect(resAim.ok).toBe(false);
      expect(resAim.failureKind).toBe("infeasible-rules");
      expect(resAim.aimRuleMaxErrDeg[0]).toBeGreaterThanOrEqual(0.29);

      // 7B: 180 deg terminal arrival + turnInPlace to 90 deg + intervalsPerSegment: 3 + zero-radius part at (0.7, 0)
      const partPath = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          {
            x: 1.5,
            y: 0,
            theta: 180,
            thetaOn: true,
            stop: true,
            turnInPlace: { headingDeg: 90, direction: "shortest" },
          },
        ],
        { headingMode: "manual" },
      );
      const resPart = generateTrajectory({
        path: partPath,
        robot,
        options: {
          intervalsPerSegment: 3,
          rules: [
            {
              kind: "keepPartNearPoint",
              startWaypoint: 1,
              endWaypoint: 1,
              partOffsetM: { x: 0.8, y: 0 },
              targetM: { x: 0.7, y: 0 },
              maxRadiusM: 0,
            },
          ],
        },
      });
      expect(resPart.ok).toBe(true);
      const arr = resPart.bordeauxSamples[resPart.waypointSampleIndices[1]];
      const px = arr.x + Math.cos(arr.headingRad) * 0.8;
      const py = arr.y + Math.sin(arr.headingRad) * 0.8;
      expect(Math.hypot(px - 0.7, py)).toBeLessThan(1e-4);
    });

    it("Blocker 8: rejects malformed runtime enums, NaN anchors/markers, non-finite mesh/limits, and undersized circle KeepInRegion", () => {
      const robot = newRobot();
      const base = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);

      // Invalid physicsMode casing must never silently bypass Bordeaux checks
      const rMode = generateTrajectory({
        path: base,
        robot,
        options: { physicsMode: "Bordeaux" as unknown as "bordeaux" },
      });
      expect(rMode.ok).toBe(false);
      expect(rMode.failureKind).toBe("unsupported");

      // Target with NaN waypoint index
      const badTargetPath: PathDoc = {
        ...base,
        headingMode: "targets",
        targets: [{ anchor: "wp", w: Number.NaN, f: 0.5, deg: 90 }],
      };
      expect(generateTrajectory({ path: badTargetPath, robot }).ok).toBe(false);

      // Marker with NaN fraction
      const badMarkerPath: PathDoc = {
        ...base,
        markers: [{ name: "bad", anchor: "param", f: Number.NaN }],
      };
      expect(generateTrajectory({ path: badMarkerPath, robot }).ok).toBe(false);

      // Infinite intervalsPerSegment must fail immediately at preflight
      const rInfIps = generateTrajectory({
        path: base,
        robot,
        options: { intervalsPerSegment: Number.POSITIVE_INFINITY },
      });
      expect(rInfIps.ok).toBe(false);
      expect(rInfIps.failureKind).toBe("unsupported");

      // Infinite maxVel constraint
      const infVelPath: PathDoc = {
        ...base,
        constraints: { ...base.constraints, maxVel: Number.POSITIVE_INFINITY },
      };
      expect(generateTrajectory({ path: infVelPath, robot }).ok).toBe(false);

      // Circle KeepInRegion smaller than robot half-diagonal (~0.594 m)
      const rSmallCircle = generateTrajectory({
        path: base,
        robot,
        options: {
          rules: [
            {
              kind: "keepInRegion",
              shape: { kind: "circle", centerM: { x: 0, y: 0 }, radiusM: 0.4 },
              startWaypoint: 0,
              endWaypoint: 1,
            },
          ],
        },
      });
      expect(rSmallCircle.ok).toBe(false);
      expect(rSmallCircle.failureKind).toBe("infeasible-rules");
    });

    it("Blocker 9: rejects incompatible fixed waypoint on literal zero-width chord lane and certifies exact zero-width straight drawn lane", () => {
      const robot = newRobot();
      const offsetMid = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 0.0, y: 0.0004, theta: 0, thetaOn: true, stop: false, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);
      const rBad = generateTrajectory({
        path: offsetMid,
        robot,
        options: {
          rules: [{ kind: "stayInLane", reference: "chord", maxDistanceM: 0, startWaypoint: 0, endWaypoint: 2 }],
        },
      });
      expect(rBad.ok).toBe(false);
      expect(rBad.failureKind).toBe("infeasible-rules");

      const exactLine = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);
      const rGood = generateTrajectory({
        path: exactLine,
        robot,
        options: {
          rules: [{ kind: "stayInLane", reference: "drawn", maxDistanceM: 0, startWaypoint: 0, endWaypoint: 1 }],
        },
      });
      expect(rGood.ok).toBe(true);
      expect(rGood.curveDeviation.maxFwdM).toBeLessThanOrEqual(1e-5);
    });

    it("Non-blocking #1: rotating robot-edge separating axis clearance derivative matches central finite differences", () => {
      const verts = robotFootprintVertices(newRobot());
      const box = { xMin: 0.35, xMax: 0.55, yMin: 0.2, yMax: 0.4 };
      const h = 0.4;
      const eps = 1e-6;
      const c = rotatedFootprintBoxClearance(0, 0, h, verts, box);
      const cp = rotatedFootprintBoxClearance(0, 0, h + eps, verts, box);
      const cm = rotatedFootprintBoxClearance(0, 0, h - eps, verts, box);
      const fd = (cp.clearanceM - cm.clearanceM) / (2 * eps);
      const analytical = -c.nx * c.ryW + c.ny * c.rxW;
      expect(analytical).toBeCloseTo(fd, 4);
      expect(analytical).toBeGreaterThan(0.04);
    });
  });

  describe("Round-2 review blocker regressions", () => {
    const jig = (startDeg: number) => ({
      distanceM: 0.08,
      strokes: 2,
      startDeg,
      stepDeg: 180,
      strokeTimeS: 0.25,
    });

    it("R2-Blocker 1: qualifies exported jiggle module forces and post-action moving seams with zero direct validation violations", () => {
      const robot = newRobot();

      // Terminal angled jiggle: exported rolling forces stay well within motor limits
      const pTerm = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, jiggle: jig(15) },
        ],
        { headingMode: "manual" },
      );
      const rTerm = generateTrajectory({ path: pTerm, robot });
      expect(rTerm.ok).toBe(true);
      expect(rTerm.bordeauxValidation.valid).toBe(true);
      expect(rTerm.exportedForcesValid).toBe(true);
      const physTerm = resolvePhysics(pTerm, robot, "bordeaux", "balanced", false);
      const directTerm = validateOptimizedTrajectory(physTerm.physInput, rTerm.bordeauxSamples, {
        angularKinematics: "sample",
        exportedTurns: true,
      });
      expect(directTerm.violations).toHaveLength(0);
      const canon = buildCanonicalPathState(physTerm.physInput.path, rTerm.bordeauxSamples);
      const dense = densifyRobotSamples(
        rTerm.bordeauxSamples,
        canon.points.map((pt) => pt.tangentRad),
        canon.points.map((pt) => pt.curvatureInvM),
      );
      const modForces = buildModuleForces(physTerm.physInput.robot, dense.samples, dense.travelHeadings, dense.curvatures);
      let maxAbsRollN = 0;
      for (const row of modForces) {
        for (const f of row) maxAbsRollN = Math.max(maxAbsRollN, Math.abs(f));
      }
      expect(maxAbsRollN).toBeLessThan(340);

      // Interior jiggle + wait followed by departure: direct validation has zero seam violations
      const pSeam = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig(90), wait: 0.15 },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        { headingMode: "manual" },
      );
      const rSeam = generateTrajectory({ path: pSeam, robot });
      expect(rSeam.ok).toBe(true);
      expect(rSeam.bordeauxValidation.valid).toBe(true);
      expect(rSeam.exportedForcesValid).toBe(true);
      const physSeam = resolvePhysics(pSeam, robot, "bordeaux", "balanced", false);
      const directSeam = validateOptimizedTrajectory(physSeam.physInput, rSeam.bordeauxSamples, {
        angularKinematics: "sample",
        exportedTurns: true,
      });
      expect(directSeam.violations).toHaveLength(0);
    });

    it("R2-Blocker 2: directed cw and ccw spans prohibit local angular-velocity reversal", () => {
      const robot = newRobot();
      const pCw = makePath(
        robot,
        [
          { x: -2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 2, y: 0, theta: -170, thetaOn: true, stop: true, rotationDirection: "cw" },
        ],
        {
          targets: [{ anchor: "param", f: 0.5, deg: -5, rotationDirection: "cw" }],
        },
      );
      const rCw = generateTrajectory({ path: pCw, robot, options: { obstacles: { enabled: false } } });
      expect(rCw.ok).toBe(true);
      let minSoFar = rCw.bordeauxSamples[0].headingRad;
      for (const sm of rCw.bordeauxSamples) {
        expect(sm.angularVelocityRadps).toBeLessThanOrEqual(0.025);
        if (sm.headingRad < minSoFar) minSoFar = sm.headingRad;
        expect((sm.headingRad - minSoFar) / DEG).toBeLessThanOrEqual(0.35);
      }
      expect(rCw.bordeauxSamples.at(-1)!.headingRad / DEG).toBeCloseTo(-170, 0);

      const pCcw = makePath(
        robot,
        [
          { x: -2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 2, y: 0, theta: 170, thetaOn: true, stop: true, rotationDirection: "ccw" },
        ],
        {
          targets: [{ anchor: "param", f: 0.5, deg: 5, rotationDirection: "ccw" }],
        },
      );
      const rCcw = generateTrajectory({ path: pCcw, robot, options: { obstacles: { enabled: false } } });
      expect(rCcw.ok).toBe(true);
      let maxSoFar = rCcw.bordeauxSamples[0].headingRad;
      for (const sm of rCcw.bordeauxSamples) {
        expect(sm.angularVelocityRadps).toBeGreaterThanOrEqual(-0.025);
        if (sm.headingRad > maxSoFar) maxSoFar = sm.headingRad;
        expect((maxSoFar - sm.headingRad) / DEG).toBeLessThanOrEqual(0.35);
      }
      expect(rCcw.bordeauxSamples.at(-1)!.headingRad / DEG).toBeCloseTo(170, 0);
    });

    it("R2-Blocker 3: preflight cleanly refuses null waypoints/loadBursts/previousSamples, NaN heightM, and unknown options while accepting valid custom footprints", () => {
      const robot = newRobot();
      const base = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true },
      ]);

      const nullWpPath = { ...base, waypoints: [base.waypoints[0], null as unknown as Waypoint] };
      const rNullWp = generateTrajectory({ path: nullWpPath, robot, options: { obstacles: { enabled: false } } });
      expect(rNullWp.ok).toBe(false);
      expect(rNullWp.failureKind).toBe("infeasible-rules");

      const nullBurstRobot: RobotConfig = {
        ...robot,
        driveModel: { ...robot.driveModel!, loadBursts: [null as unknown as { startTimeS: number; endTimeS: number; currentA: number }] },
      };
      const rNullBurst = generateTrajectory({ path: base, robot: nullBurstRobot, options: { obstacles: { enabled: false } } });
      expect(rNullBurst.ok).toBe(false);
      expect(rNullBurst.failureKind).toBe("infeasible-rules");

      const rNullPrev = generateTrajectory({
        path: base,
        robot,
        options: {
          obstacles: { enabled: false },
          previousSamples: [null as unknown as { x: number; y: number }, null as unknown as { x: number; y: number }],
        },
      });
      expect(rNullPrev.ok).toBe(false);
      expect(rNullPrev.failureKind).toBe("infeasible-rules");

      const nanHeightRobot: RobotConfig = { ...robot, heightM: Number.NaN };
      const trenchPath = makePath(robot, [
        { x: 1.6, y: 3.35, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 5.6, y: 3.35, theta: 0, thetaOn: true, stop: true },
      ]);
      const rNanHeight = generateTrajectory({
        path: trenchPath,
        robot: nanHeightRobot,
        options: {
          rules: [{ kind: "stayInLane", reference: "chord", startWaypoint: 0, endWaypoint: 1, maxDistanceM: 0 }],
        },
      });
      expect(rNanHeight.ok).toBe(false);
      expect(rNanHeight.failureKind).toBe("infeasible-rules");

      const rUnknownOpt = generateTrajectory({
        path: base,
        robot,
        options: { obstacles: { enabled: false }, shapeMode: "invalid" } as unknown as Record<string, unknown>,
      });
      expect(rUnknownOpt.ok).toBe(false);
      expect(rUnknownOpt.failureKind).toBe("unsupported");

      const polyRobot: RobotConfig = {
        ...robot,
        footprint: {
          kind: "polygon",
          verticesM: [
            { x: -0.4, y: -0.4 },
            { x: 0.4, y: -0.4 },
            { x: 0.4, y: 0.4 },
            { x: -0.4, y: 0.4 },
          ],
        },
      };
      const rPoly = generateTrajectory({ path: base, robot: polyRobot, options: { obstacles: { enabled: false } } });
      expect(rPoly.ok).toBe(true);
    });

    it("R2-Blocker 4: drawn StayInLane certifies stationary jiggle actions at interior end and start waypoints", () => {
      const robot = newRobot();
      const pEndJig = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig(90) },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        { headingMode: "manual" },
      );
      const rEnd = generateTrajectory({
        path: pEndJig,
        robot,
        options: {
          obstacles: { enabled: false },
          rules: [{ kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 1, maxDistanceM: 0 }],
        },
      });
      expect(rEnd.ok).toBe(false);
      expect(rEnd.failureKind).toBe("infeasible-rules");

      const pStartJig = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig(90) },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        { headingMode: "manual" },
      );
      const rStart = generateTrajectory({
        path: pStartJig,
        robot,
        options: {
          obstacles: { enabled: false },
          rules: [{ kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 1, maxDistanceM: 0 }],
        },
      });
      expect(rStart.ok).toBe(false);
      expect(rStart.failureKind).toBe("infeasible-rules");
    });

    it("R2-Blocker 5: implicit 180-degree stationary turn honors implicitHalfTurnClockwise", () => {
      const robot = newRobot();
      const pHalf = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: false, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: false, stop: true, segType: "line", implicitHalfTurnClockwise: true },
          { x: -1.0, y: 0, theta: 0, thetaOn: false, stop: true },
        ],
        { headingMode: "tangent" },
      );
      const rHalf = generateTrajectory({ path: pHalf, robot, options: { obstacles: { enabled: false } } });
      expect(rHalf.ok).toBe(true);
      const minDeg = Math.min(...rHalf.bordeauxSamples.map((s) => s.headingRad / DEG));
      const maxDeg = Math.max(...rHalf.bordeauxSamples.map((s) => s.headingRad / DEG));
      expect(maxDeg).toBeLessThanOrEqual(1.0);
      expect(minDeg).toBeCloseTo(-180, 0);
      expect(rHalf.bordeauxSamples.at(-1)!.headingRad / DEG).toBeCloseTo(-180, 0);
    });

    it("R2-Blocker 6: starting turnInPlace(90) on a tangent segment curves along tangent heading even at intervalsPerSegment=3", () => {
      const robot = newRobot();
      const pTan = makePath(
        robot,
        [
          {
            x: -1.5,
            y: 0,
            theta: 0,
            thetaOn: true,
            stop: true,
            segType: "line",
            turnInPlace: { headingDeg: 90, direction: "shortest" },
          },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        { headingMode: "tangent" },
      );
      const rTan = generateTrajectory({
        path: pTan,
        robot,
        options: { obstacles: { enabled: false }, intervalsPerSegment: 3 },
      });
      expect(rTan.ok).toBe(true);
      const canon = buildCanonicalPathState(pTan, rTan.bordeauxSamples);
      let maxTanErrDeg = 0;
      for (let i = 0; i < rTan.bordeauxSamples.length; i += 1) {
        const sm = rTan.bordeauxSamples[i];
        if (sm.velocityMps > 0.25) {
          const errDeg = Math.abs(wrapRadians(sm.headingRad - canon.points[i].tangentRad)) / DEG;
          if (errDeg > maxTanErrDeg) maxTanErrDeg = errDeg;
        }
      }
      expect(maxTanErrDeg).toBeLessThan(3.0);
    });

    it("R2-Blocker 7: respectRanges: false ignores speed ranges consistently across solving and final certification", () => {
      const robot = newRobot();
      const pRng = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true },
        ],
        { ranges: [{ anchor: "param", f0: 0, f1: 1, maxVel: 1.2 }] },
      );
      const rIgnored = generateTrajectory({
        path: pRng,
        robot,
        options: { obstacles: { enabled: false }, respectRanges: false },
      });
      expect(rIgnored.ok).toBe(true);
      expect(rIgnored.bordeauxValidation.valid).toBe(true);
      const maxSpd = Math.max(...rIgnored.bordeauxSamples.map((s) => s.velocityMps));
      expect(maxSpd).toBeGreaterThan(2.5);
    });

    it("footprintInscribedRadius returns 0 for offset polygons excluding origin so valid paths are not falsely rejected", () => {
      const offsetPoly = [
        { x: 0.2, y: -0.2 },
        { x: 0.6, y: -0.2 },
        { x: 0.6, y: 0.2 },
        { x: 0.2, y: 0.2 },
      ];
      expect(footprintInscribedRadius(offsetPoly)).toBe(0);
      expect(footprintInscribedRadius([
        { x: -0.4, y: -0.3 },
        { x: 0.4, y: -0.3 },
        { x: 0.4, y: 0.3 },
        { x: -0.4, y: 0.3 },
      ])).toBeCloseTo(0.3, 6);
    });

    it("jiggle respects active ConstraintRange linear limits and freeWaypointPositions field bounds", () => {
      const robot = makeSwerveRobot();
      const slowPath = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: { distanceM: 0.08, strokes: 2, startDeg: 45, stepDeg: 180, strokeTimeS: 0.25 } },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      slowPath.headingMode = "manual";
      slowPath.ranges = [{ anchor: "param", f0: 0, f1: 1, maxVel: 0.4, maxAccel: 1.5 }];
      const rSlow = generateTrajectory({ path: slowPath, robot, options: { obstacles: { enabled: false } } });
      expect(rSlow.ok).toBe(true);
      expect(rSlow.bordeauxValidation.valid).toBe(true);
      expect(Math.max(...rSlow.bordeauxSamples.map((s) => s.velocityMps))).toBeLessThanOrEqual(0.41);

      const wallPath = makePath(robot, [
        { x: -2.0, y: 3.0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 0.0, y: 3.0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: { distanceM: 0.5, strokes: 2, startDeg: 90, stepDeg: 180, strokeTimeS: 0.4 } },
        { x: 2.0, y: 3.0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      wallPath.headingMode = "manual";
      const rWall = generateTrajectory({
        path: wallPath,
        robot,
        options: {
          obstacles: { enabled: false },
          freeWaypointPositions: [1],
          rules: [{ kind: "keepPartNearPoint", startWaypoint: 1, endWaypoint: 1, partOffsetM: { x: 0, y: 0 }, targetM: { x: 0, y: 3.9 }, maxRadiusM: 0.02 }],
        },
      });
      expect(rWall.ok).toBe(false);
    });

    it("preflight rejects negative driveModel numeric fields and malformed followRobotMax", () => {
      const robotNegCg = makeSwerveRobot();
      robotNegCg.driveModel!.cgHeightM = -0.1;
      const p = makePath(robotNegCg, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      expect(generateTrajectory({ path: p, robot: robotNegCg, options: { obstacles: { enabled: false } } }).ok).toBe(false);

      const robotNegMass = makeSwerveRobot();
      robotNegMass.driveModel!.massKg = -5;
      expect(generateTrajectory({ path: p, robot: robotNegMass, options: { obstacles: { enabled: false } } }).ok).toBe(false);

      const pBadFollow = makePath(makeSwerveRobot(), [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      (pBadFollow.constraints as unknown as Record<string, unknown>).followRobotMax = 42;
      expect(generateTrajectory({ path: pBadFollow, robot: makeSwerveRobot(), options: { obstacles: { enabled: false } } }).ok).toBe(false);
    });

    it("R3-Finding 6: preflight refuses malformed commandLoads, degenerate/offset footprints, and non-boolean safety switches", () => {
      const robot = newRobot();
      const base = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);

      // Null entry in driveModel.commandLoads with marker invocation must return a structured failure, never throw
      const badCmdRobot: RobotConfig = {
        ...robot,
        driveModel: { ...robot.driveModel!, commandLoads: [null as unknown as { commandId: string; currentA: number }] },
      };
      const withMarker: PathDoc = {
        ...base,
        markers: [{ id: "m1", f: 0.5, name: "A", invocation: { commandId: "take", arguments: {} } }],
      };
      const rCmd = generateTrajectory({ path: withMarker, robot: badCmdRobot, options: { obstacles: { enabled: false } } });
      expect(rCmd.ok).toBe(false);
      expect(rCmd.failureKind).toBe("infeasible-rules");

      // Malformed marker invocation / commandGroup
      const badMarkerPath: PathDoc = {
        ...base,
        markers: [{ id: "m2", f: 0.5, name: "B", invocation: 123 as unknown as NonNullable<PathDoc["markers"][number]["invocation"]> }],
      };
      expect(generateTrajectory({ path: badMarkerPath, robot, options: { obstacles: { enabled: false } } }).ok).toBe(false);

      // Degenerate zero-area footprint polygon must be rejected (cannot pass a 1 mm KeepInRegion circle)
      const degFootRobot: RobotConfig = {
        ...robot,
        footprint: { kind: "polygon", verticesM: [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }] },
      };
      const rDeg = generateTrajectory({
        path: base,
        robot: degFootRobot,
        options: {
          obstacles: { enabled: false },
          rules: [{ kind: "keepInRegion", startWaypoint: 0, endWaypoint: 0, shape: { kind: "circle", centerM: { x: -1.5, y: 0 }, radiusM: 0.001 } }],
        },
      });
      expect(rDeg.ok).toBe(false);
      expect(rDeg.failureKind).toBe("infeasible-rules");

      // Offset footprint excluding origin (0, 0) is rejected consistently for both chord and drawn lanes
      const offsetRobot: RobotConfig = {
        ...robot,
        footprint: { kind: "polygon", verticesM: [{ x: -0.2, y: 0.2 }, { x: 0.2, y: 0.2 }, { x: 0.2, y: 0.6 }, { x: -0.2, y: 0.6 }] },
      };
      for (const reference of ["chord", "drawn"] as const) {
        const rOff = generateTrajectory({
          path: base,
          robot: offsetRobot,
          options: { rules: [{ kind: "stayInLane", reference, startWaypoint: 0, endWaypoint: 1, maxDistanceM: 0 }] },
        });
        expect(rOff.ok).toBe(false);
        expect(rOff.failureKind).toBe("infeasible-rules");
      }

      // Non-boolean safety/behavior switches must never silently disable limits or obstacles
      const slowPath: PathDoc = { ...base, ranges: [{ anchor: "param", f0: 0, f1: 1, maxVel: 1.0 }] };
      const rBadRespect = generateTrajectory({
        path: slowPath,
        robot,
        options: { obstacles: { enabled: false }, respectRanges: 0 as unknown as boolean },
      });
      expect(rBadRespect.ok).toBe(false);
      expect(rBadRespect.failureKind).toBe("unsupported");

      const rBadObs = generateTrajectory({
        path: base,
        robot,
        options: {
          obstacles: {
            enabled: 0 as unknown as boolean,
            extraBoxes: [{ xMin: -0.1, xMax: 0.1, yMin: -0.1, yMax: 0.1, name: "blocker" }],
          },
        },
      });
      expect(rBadObs.ok).toBe(false);
      expect(rBadObs.failureKind).toBe("unsupported");

      for (const badOpts of [
        { obstacles: { enabled: false }, useDrawnGuess: 0 },
        { obstacles: { enabled: false }, softGuide: { enabled: 0 } },
        { obstacles: { enabled: false }, softGuide: { skipPointRule: 1 } },
        { obstacles: { enabled: false }, drivingStyleOverrides: { noSlowerThanNormalGuard: 0 } },
        { obstacles: { enabled: true, extraBoxes: [{ xMin: -0.1, xMax: 0.1, yMin: -0.1, yMax: 0.1, tooTall: 1 }] } },
      ]) {
        const r = generateTrajectory({ path: base, robot, options: badOpts as unknown as Record<string, unknown> });
        expect(r.ok).toBe(false);
        expect(r.failureKind).toBe("unsupported");
      }

      const badFlagPath: PathDoc = { ...base, driveBackward: 1 as unknown as boolean };
      expect(generateTrajectory({ path: badFlagPath, robot, options: { obstacles: { enabled: false } } }).failureKind).toBe("unsupported");
      const badWpFlagPath = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: 1 as unknown as boolean, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      expect(generateTrajectory({ path: badWpFlagPath, robot, options: { obstacles: { enabled: false } } }).failureKind).toBe("unsupported");
    });

    it("R3-Finding 4: multi-waypoint AimPartAtPoint certifies interior stationary actions while preserving single-waypoint & lookAt semantics", () => {
      const robot = newRobot();
      const aimRule = { kind: "aimPartAtPoint" as const, startWaypoint: 0, endWaypoint: 2, targetM: { x: 2, y: 0 } };

      // 30 cm and 8 cm perpendicular interior jiggles violate 2-deg aim tolerance -> refused clearly
      for (const distM of [0.3, 0.08]) {
        const pJig = makePath(
          robot,
          [
            { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
            { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: { ...jig(90), distanceM: distM } },
            { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          ],
          { headingMode: "manual" },
        );
        const r = generateTrajectory({ path: pJig, robot, options: { obstacles: { enabled: false }, rules: [aimRule] } });
        expect(r.ok).toBe(false);
        expect(r.failureKind).toBe("infeasible-rules");
        expect(r.reason).toMatch(/aim tolerance/i);
      }

      // Interior turnInPlace turning away from the target is also refused
      const pTurn = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 90, direction: "shortest" } },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ],
        { headingMode: "manual" },
      );
      const rTurn = generateTrajectory({ path: pTurn, robot, options: { obstacles: { enabled: false }, rules: [aimRule] } });
      expect(rTurn.ok).toBe(false);

      // Inline interior jiggle along aim axis keeps 0-deg aim error and succeeds
      const pInline = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: { ...jig(0), distanceM: 0.08 } },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ],
        { headingMode: "manual" },
      );
      const rInline = generateTrajectory({ path: pInline, robot, options: { obstacles: { enabled: false }, rules: [aimRule] } });
      expect(rInline.ok).toBe(true);
      expect(rInline.aimRuleMaxErrDeg[0]).toBeLessThan(2.0);

      // Synthesized segment lookAt still allows pre-departure turnInPlace at segment start
      const pLookTurn = makePath(
        robot,
        [
          { x: -1.5, y: 0, theta: 90, thetaOn: true, stop: true, segType: "line", segmentHeadingMode: "lookAt", segmentLookAt: { x: 2, y: 0 }, turnInPlace: { headingDeg: 0, direction: "shortest" } },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ],
        { headingMode: "manual" },
      );
      const rLookTurn = generateTrajectory({ path: pLookTurn, robot, options: { obstacles: { enabled: false } } });
      expect(rLookTurn.ok).toBe(true);
      expect(rLookTurn.aimRuleMaxErrDeg[0]).toBeLessThan(2.0);
    }, 20_000);

    it("R3-Finding 5: zero-width drawn StayInLane enforces start and end endpoint correspondence", () => {
      const robot = newRobot();
      const linePath = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);

      // Free end waypoint pulled 1 m short must be rejected by zero-width drawn StayInLane
      const rShortEnd = generateTrajectory({
        path: linePath,
        robot,
        options: {
          obstacles: { enabled: false },
          freeWaypointPositions: [1],
          rules: [
            { kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 1, maxDistanceM: 0 },
            { kind: "keepPartNearPoint", startWaypoint: 1, partOffsetM: { x: 0, y: 0 }, targetM: { x: 0.5, y: 0 }, maxRadiusM: 0 },
          ],
        },
      });
      expect(rShortEnd.ok).toBe(false);
      expect(rShortEnd.failureKind).toBe("infeasible-rules");

      // Free start waypoint shifted 1 m forward must also be rejected
      const rShortStart = generateTrajectory({
        path: linePath,
        robot,
        options: {
          obstacles: { enabled: false },
          freeWaypointPositions: [0],
          rules: [
            { kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 1, maxDistanceM: 0 },
            { kind: "keepPartNearPoint", startWaypoint: 0, partOffsetM: { x: 0, y: 0 }, targetM: { x: -0.5, y: 0 }, maxRadiusM: 0 },
          ],
        },
      });
      expect(rShortStart.ok).toBe(false);
      expect(rShortStart.failureKind).toBe("infeasible-rules");

      // Free end waypoint pinned at the exact authored endpoint still passes cleanly
      const rExact = generateTrajectory({
        path: linePath,
        robot,
        options: {
          obstacles: { enabled: false },
          freeWaypointPositions: [1],
          rules: [
            { kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 1, maxDistanceM: 0 },
            { kind: "keepPartNearPoint", startWaypoint: 1, partOffsetM: { x: 0, y: 0 }, targetM: { x: 1.5, y: 0 }, maxRadiusM: 0 },
          ],
        },
      });
      expect(rExact.ok).toBe(true);
      expect(rExact.curveDeviation.perSegmentFrechetM[0]).toBeLessThan(1e-4);
    });

    it("R3-Finding 3 & 7: shared heading chain enforces cw and ccw turns across tangent, look-at, fixed, turnInPlace, and driveBackward", () => {
      const robot = newRobot();
      const DEG = Math.PI / 180;
      const assertDirectedLeg = (
        res: ReturnType<typeof generateTrajectory>,
        startWp: number,
        endWp: number,
        dir: "cw" | "ccw",
        expectedDeltaDeg: number,
        label: string,
      ) => {
        expect(res.ok, `${label}: ${res.reason ?? ""}`).toBe(true);
        const startAct = res.stationaryActions.filter((a) => a.waypointIndex === startWp);
        const tStart = startAct.length > 0 ? startAct[startAct.length - 1].endTimeS : res.bordeauxSamples[res.waypointSampleIndices[startWp]].t;
        const tEnd = res.bordeauxSamples[res.waypointSampleIndices[endWp]].t;
        const leg = res.bordeauxSamples.filter((s) => s.t >= tStart - 1e-6 && s.t <= tEnd + 1e-6);
        expect(leg.length, `${label}: leg samples`).toBeGreaterThan(2);
        const actualDeltaDeg = (leg[leg.length - 1].headingRad - leg[0].headingRad) / DEG;
        expect(Math.abs(actualDeltaDeg - expectedDeltaDeg), `${label}: delta ${actualDeltaDeg.toFixed(1)} vs ${expectedDeltaDeg}`).toBeLessThan(3.0);
        const sign = dir === "ccw" ? 1 : -1;
        let maxSignedH = Number.NEGATIVE_INFINITY;
        for (const s of leg) {
          expect(sign * s.angularVelocityRadps, `${label}: omega=${(s.angularVelocityRadps / DEG).toFixed(1)} deg/s`).toBeGreaterThanOrEqual(-0.03);
          const sh = sign * s.headingRad;
          if (maxSignedH !== Number.NEGATIVE_INFINITY) {
            expect(sh, `${label}: heading reversal`).toBeGreaterThanOrEqual(maxSignedH - 0.5 * DEG);
          }
          if (sh > maxSignedH) maxSignedH = sh;
        }
      };

      // 1) Astra #3 repro: tangent -> stop:false -> targets(90 deg) in both cw (-270) and ccw (+90), forward & driveBackward
      for (const driveBackward of [false, true]) {
        for (const [dir, expDeg] of [["cw", -270], ["ccw", 90]] as const) {
          const p = makePath(
            robot,
            [
              { x: -2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", segmentHeadingMode: "tangent" },
              { x: 0, y: 0, theta: 0, thetaOn: false, stop: false, segType: "line" },
              { x: 2, y: 0, theta: 90, thetaOn: true, stop: true, segType: "line", rotationDirection: dir },
            ],
            { headingMode: "targets", driveBackward },
          );
          assertDirectedLeg(generateTrajectory({ path: p, robot, options: { obstacles: { enabled: false } } }), 1, 2, dir, expDeg, `tangent->targets ${dir} rev=${driveBackward}`);
        }
      }

      // 2) tangent -> stopped waypoint (thetaOn: false) -> manual(90 deg, cw) stays continuous and honors cw (-270)
      {
        const p = makePath(
          robot,
          [
            { x: -2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", segmentHeadingMode: "tangent" },
            { x: 0, y: 0, theta: 0, thetaOn: false, stop: true, segType: "line" },
            { x: 2, y: 0, theta: 90, thetaOn: true, stop: true, segType: "line", rotationDirection: "cw" },
          ],
          { headingMode: "manual" },
        );
        assertDirectedLeg(generateTrajectory({ path: p, robot, options: { obstacles: { enabled: false } } }), 1, 2, "cw", -270, "tangent->stop(thetaOn:false)->manual cw");
      }

      // 3) lookAt(0, 2) arriving at +90 deg (or -90 deg when reversed -> still +270/-90 relative to arrival) -> targets(0 deg) in both cw and ccw
      for (const driveBackward of [false, true]) {
        for (const [dir, expDeg] of [["cw", -90], ["ccw", 270]] as const) {
          const p = makePath(
            robot,
            [
              { x: -2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", segmentHeadingMode: "lookAt", segmentLookAt: { x: 0, y: 2 } },
              { x: 0, y: 0, theta: 0, thetaOn: false, stop: false, segType: "line" },
              { x: 2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", rotationDirection: dir },
            ],
            { headingMode: "targets", driveBackward },
          );
          assertDirectedLeg(generateTrajectory({ path: p, robot, options: { obstacles: { enabled: false } } }), 1, 2, dir, expDeg, `lookAt->targets ${dir} rev=${driveBackward}`);
        }
      }

      // 4) Fixed headings + RotationTarget after tangent, both cw and ccw, forward & driveBackward
      for (const driveBackward of [false, true]) {
        for (const [dir, expDeg] of [["cw", -270], ["ccw", 90]] as const) {
          const pFixed = makePath(
            robot,
            [
              { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
              { x: 1.5, y: 0, theta: 90, thetaOn: true, stop: true, segType: "line", rotationDirection: dir },
            ],
            { headingMode: "targets", driveBackward },
          );
          assertDirectedLeg(generateTrajectory({ path: pFixed, robot, options: { obstacles: { enabled: false } } }), 0, 1, dir, expDeg, `fixed ${dir} rev=${driveBackward}`);
        }
      }

      // 5) Astra #7 repro: start turnInPlace(90) -> wp2(0 deg) in both cw (-90) and ccw (+270), forward & driveBackward
      for (const driveBackward of [false, true]) {
        for (const [dir, expDeg] of [["cw", -90], ["ccw", 270]] as const) {
          const pStartTurn = makePath(
            robot,
            [
              { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 90, direction: "shortest" } },
              { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", rotationDirection: dir },
            ],
            { headingMode: "targets", driveBackward },
          );
          assertDirectedLeg(generateTrajectory({ path: pStartTurn, robot, options: { obstacles: { enabled: false } } }), 0, 1, dir, expDeg, `startTurn->wp2 ${dir} rev=${driveBackward}`);
        }
      }

      // 6) Interior turnInPlace(90) -> wp3(0 deg) in both cw (-90) and ccw (+270)
      for (const [dir, expDeg] of [["cw", -90], ["ccw", 270]] as const) {
        const pMidTurn = makePath(
          robot,
          [
            { x: -2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
            { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 90, direction: "shortest" } },
            { x: 2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", rotationDirection: dir },
          ],
          { headingMode: "targets" },
        );
        assertDirectedLeg(generateTrajectory({ path: pMidTurn, robot, options: { obstacles: { enabled: false } } }), 1, 2, dir, expDeg, `interiorTurn->wp3 ${dir}`);
      }

      // 7) RotationTarget on seg 1 after tangent seg 0, in both cw and ccw
      for (const [dir, midDeg] of [["cw", -90], ["ccw", 90]] as const) {
        const pTgt = makePath(
          robot,
          [
            { x: -2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", segmentHeadingMode: "tangent" },
            { x: 0, y: 0, theta: 0, thetaOn: false, stop: false, segType: "line" },
            { x: 2, y: 0, theta: 180, thetaOn: true, stop: true, segType: "line", rotationDirection: dir },
          ],
          {
            headingMode: "targets",
            targets: [{ anchor: "wp", w: 1, t: 0.5, f: 0.75, deg: midDeg, rotationDirection: dir }],
          },
        );
        const r = generateTrajectory({ path: pTgt, robot, options: { obstacles: { enabled: false } } });
        expect(r.ok, `tangent->RotTarget ${dir}: ${r.reason ?? ""}`).toBe(true);
        const s1 = r.bordeauxSamples[r.waypointSampleIndices[1]];
        const s2 = r.bordeauxSamples[r.waypointSampleIndices[2]];
        const sMid = 0.5 * (s1.s + s2.s);
        const iHi = r.bordeauxSamples.findIndex((s) => s.s >= sMid);
        const a = r.bordeauxSamples[Math.max(0, iHi - 1)], b = r.bordeauxSamples[Math.max(0, iHi)];
        const hMid = a.headingRad + (b.headingRad - a.headingRad) * ((sMid - a.s) / Math.max(1e-9, b.s - a.s));
        expect(Math.abs((hMid - s1.headingRad) - movingTurnDelta(s1.headingRad, midDeg * DEG, dir))).toBeLessThan(3.0 * DEG);
        expect(Math.abs((s2.headingRad - hMid) - movingTurnDelta(hMid, 180 * DEG, dir))).toBeLessThan(3.0 * DEG);
        const sign = dir === "ccw" ? 1 : -1;
        for (const s of r.bordeauxSamples.filter((q) => q.s >= s1.s - 1e-6 && q.s <= s2.s + 1e-6)) {
          expect(sign * s.angularVelocityRadps).toBeGreaterThanOrEqual(-0.03);
        }
      }
    }, 60_000);

    it("R3-Finding 1: short paths and fine meshes maintain exact pose-derived speed, accel, and distance without accumulated drift", () => {
      const robot = newRobot();
      const verifyExportedMotion = (res: ReturnType<typeof generateTrajectory>, expectedDistM: number, label: string) => {
        expect(res.ok, `${label}: ${res.reason ?? ""}`).toBe(true);
        const s = res.bordeauxSamples;
        expect(s.length).toBeGreaterThan(2);
        let chordSum = 0, peakChordV = 0, peakRepV = 0;
        for (let i = 1; i < s.length; i += 1) {
          const dt = s[i].t - s[i - 1].t;
          expect(dt, `${label}: dt`).toBeGreaterThanOrEqual(0);
          const ds = Math.hypot(s[i].x - s[i - 1].x, s[i].y - s[i - 1].y);
          chordSum += ds;
          if (dt > 1e-9) {
            const vc = ds / dt, vr = 0.5 * (s[i - 1].velocityMps + s[i].velocityMps);
            peakChordV = Math.max(peakChordV, vc);
            peakRepV = Math.max(peakRepV, vr);
            expect(Math.abs(vc - vr), `${label}: i=${i} vc=${vc} vr=${vr}`).toBeLessThan(Math.max(0.04, 0.05 * Math.max(vc, vr)));
          }
        }
        expect(Math.abs(chordSum - expectedDistM), `${label}: chordSum=${chordSum} vs ${expectedDistM}`).toBeLessThan(Math.max(1e-4, 0.015 * expectedDistM));
        expect(Math.abs(chordSum - res.executedDistanceM), `${label}: chord vs executed`).toBeLessThan(Math.max(1e-4, 0.015 * expectedDistM));
        expect(peakChordV, `${label}: peakChordV`).toBeGreaterThan(0.01);
        expect(peakRepV, `${label}: peakRepV`).toBeGreaterThan(0.01);
        expect(peakChordV, `${label}: within maxSpeed`).toBeLessThanOrEqual(robot.maxSpeed + 0.05);
      };

      // Very short paths (1 mm, 5 mm, 1 cm, 5 cm, 20 cm), intermediate, and fine meshes (50, 200, 600 ints)
      const cases: Array<[number, number | undefined, "bordeaux" | "matched-choreo"]> = [
        [0.001, undefined, "bordeaux"],
        [0.005, undefined, "bordeaux"],
        [0.01, undefined, "bordeaux"],
        [0.05, undefined, "bordeaux"],
        [0.2, 50, "bordeaux"],
        [1.0, 200, "bordeaux"],
        [1.0, 600, "bordeaux"],
        [0.01, undefined, "matched-choreo"],
        [1.0, 200, "matched-choreo"],
      ];
      for (const [dist, ints, physicsMode] of cases) {
        const p = makePath(robot, [
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: dist, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ]);
        const r = generateTrajectory({
          path: p,
          robot,
          options: { physicsMode, obstacles: { enabled: false }, ...(ints !== undefined ? { intervalsPerSegment: ints } : {}) },
        });
        verifyExportedMotion(r, dist, `d=${dist} ints=${ints ?? "def"} mode=${physicsMode}`);
      }

      // Direct negative checks on certifyExportedKinematics: teleport, accumulated drift, and speed-limit breach
      const basePath = makePath(robot, [
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      const baseRes = generateTrajectory({ path: basePath, robot, options: { obstacles: { enabled: false } } });
      expect(baseRes.ok).toBe(true);
      const phys = resolvePhysics(basePath, robot, "bordeaux", "balanced", false);
      const { effRanges } = buildTimelineValidationInput(phys.physInput, buildTimelineFromTrajectory(basePath, baseRes.bordeauxSamples, baseRes.waypointSampleIndices));

      // Zero-velocity teleport (1 cm across 10 steps in 5 ms)
      const teleport = Array.from({ length: 11 }, (_, i) => ({
        i, f: i / 10, s: 0, t: i * 0.0005, x: i * 0.001, y: 0,
        headingRad: 0, curvatureInvM: 0, velocityMps: 0, accelerationMps2: 0, angularVelocityRadps: 0,
      }));
      expect(certifyExportedKinematics(teleport, buildTimelineFromTrajectory(basePath, teleport, [0, 10]), phys, robot, effRanges).valid).toBe(false);

      // Sub-tolerance per-interval drift (0.08 mm/step) accumulating to 8 mm across 100 intervals
      const drift = Array.from({ length: 101 }, (_, i) => ({
        i, f: i / 100, s: i * 0.01, t: i * 0.01, x: i * 0.01008, y: 0,
        headingRad: 0, curvatureInvM: 0, velocityMps: 1.0, accelerationMps2: 0, angularVelocityRadps: 0,
      }));
      expect(certifyExportedKinematics(drift, buildTimelineFromTrajectory(basePath, drift, [0, 100]), phys, robot, effRanges).valid).toBe(false);

      // Speed-limit breach derived from positions (6 m/s > robot.maxSpeed)
      const fast = Array.from({ length: 21 }, (_, i) => ({
        i, f: i / 20, s: i * 0.06, t: i * 0.01, x: i * 0.06, y: 0,
        headingRad: 0, curvatureInvM: 0, velocityMps: 6.0, accelerationMps2: 0, angularVelocityRadps: 0,
      }));
      expect(certifyExportedKinematics(fast, buildTimelineFromTrajectory(basePath, fast, [0, 20]), phys, robot, effRanges).valid).toBe(false);
    }, 60_000);

    it("R3-Finding 2: distance-based slow zones use movingDistanceM consistently with start, middle, and end jiggles", () => {
      const robot = newRobot();
      const jig = { distanceM: 0.08, strokes: 2, startDeg: 90, stepDeg: 180, strokeTimeS: 0.25 };
      const checkCase = (wps: Parameters<typeof buildWaypoints>[0], ranges: PathDoc["ranges"], label: string) => {
        const p = makePath(robot, wps, { headingMode: "manual", ranges });
        const r = generateTrajectory({ path: p, robot, options: { obstacles: { enabled: false } } });
        expect(r.ok, `${label}: ${r.reason ?? ""}`).toBe(true);
        expect(r.executedDistanceM).toBeGreaterThan(r.movingDistanceM + 0.25);
        // Validate against movingDistanceM-normalized ranges (matching Bordeaux's sample.f definition)
        const phys = resolvePhysics(p, robot, "bordeaux", "balanced", false);
        const { validationInput } = buildTimelineValidationInput(phys.physInput, buildTimelineFromTrajectory(p, r.bordeauxSamples, r.waypointSampleIndices, r.stationaryActions));
        const directVal = validateOptimizedTrajectory(validationInput, r.bordeauxSamples, { angularKinematics: "sample", exportedTurns: true });
        expect(directVal.violations, `${label}: direct validation violations`).toEqual([]);
        // Independently verify every sample inside each distance zone [d0, d1] of movingDistanceM
        for (const rg of ranges) {
          const f0 = (rg.d0 ?? 0) / r.movingDistanceM, f1 = (rg.d1 ?? r.movingDistanceM) / r.movingDistanceM;
          for (let i = 1; i < r.bordeauxSamples.length; i += 1) {
            const a = r.bordeauxSamples[i - 1], b = r.bordeauxSamples[i];
            if (b.f < f0 + 1e-4 || a.f > f1 - 1e-4) continue;
            if (rg.maxVel !== undefined) expect(b.velocityMps, `${label}: maxVel at f=${b.f}`).toBeLessThanOrEqual(rg.maxVel + 0.02);
            if (rg.maxAccel !== undefined && b.t > a.t + 1e-6) {
              const aStep = (b.velocityMps - a.velocityMps) / (b.t - a.t);
              expect(aStep, `${label}: maxAccel at f=${b.f}`).toBeLessThanOrEqual(rg.maxAccel + 0.05);
            }
          }
        }
      };

      // End jiggle (Astra #2 repro): dist accel zone [0, 0.3 m]
      checkCase(
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig },
        ],
        [{ anchor: "dist", d0: 0, d1: 0.3, f0: 0, f1: 0.1, maxAccel: 1.0 }],
        "end-jiggle dist accel [0, 0.3]",
      );

      // Start jiggle: dist accel zone [0, 0.3 m] covers start jiggle & initial moving launch + dist vel zone [2.0, 3.0 m]
      checkCase(
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ],
        [
          { anchor: "dist", d0: 0, d1: 0.3, f0: 0, f1: 0.1, maxAccel: 1.0 },
          { anchor: "dist", d0: 2.0, d1: 3.0, f0: 0.67, f1: 1.0, maxVel: 1.2 },
        ],
        "start-jiggle dist accel [0,0.3] + vel [2,3]",
      );

      // Middle jiggle: dist accel zone [1.2, 1.8 m] spans interior jiggle at s=1.5 m, plus [2.2, 2.8 m] after it
      checkCase(
        [
          { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig },
          { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ],
        [
          { anchor: "dist", d0: 1.2, d1: 1.8, f0: 0.4, f1: 0.6, maxAccel: 1.0 },
          { anchor: "dist", d0: 2.2, d1: 2.8, f0: 0.73, f1: 0.93, maxVel: 1.1 },
        ],
        "middle-jiggle dist accel [1.2,1.8] + vel [2.2,2.8]",
      );
    }, 120_000);

    it("R4-Finding 5..8: reuses core marker validation, rejects coerced anchor/jiggle fields, bounds authored angles, and rejects star footprints", () => {
      const robot = newRobot();

      // #5: Negative per-use invocation.power and mixed invocation+commandGroup must fail preflight via core/validation.ts
      const er: RobotConfig = {
        ...robot,
        id: "R",
        driveModel: {
          ...robot.driveModel!,
          motorId: "rev-vortex", motorFreeRpm: 6784, motorMaxTorqueNm: 3.6, motorCount: 4,
          motorStallCurrentA: 211, motorFreeCurrentA: 3.6, driveCurrentLimitA: 80,
          batteryVoltageV: 12, batteryResistanceOhm: 0.02, driveEfficiency: 0.9, controlReserve: 0.1,
          otherLoadA: 5, commandLoads: [{ commandId: "shooter", currentA: 250 }],
        },
      };
      const pNegPow = makePath(er, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ], {
        markers: [{ id: "m", f: 0.5, name: "Shoot", invocation: { commandId: "shooter", arguments: {}, power: { R: { currentA: -250, inputKey: "x" } } } }],
      });
      const rNegPow = generateTrajectory({ path: pNegPow, robot: er, options: { obstacles: { enabled: false } } });
      expect(rNegPow.ok).toBe(false);
      expect(rNegPow.failureKind).toBe("infeasible-rules");

      const pMixed = makePath(er, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ], {
        markers: [{
          id: "m", f: 0.5, name: "Shoot",
          invocation: { commandId: "shooter", arguments: {} },
          commandGroup: { mode: "parallel", commands: [] },
        }],
      });
      const rMixed = generateTrajectory({ path: pMixed, robot: er, options: { obstacles: { enabled: false } } });
      expect(rMixed.ok).toBe(false);
      expect(rMixed.failureKind).toBe("infeasible-rules");

      // #6: Array-wrapped anchor and boolean jiggle strokeTimeS must not coerce past preflight
      const pArrAnchor = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ], {
        ranges: [{ anchor: ["dist"] as unknown as "dist", d0: 0.2, d1: 1.8, f0: 0, f1: 0.05, maxVel: 0.5 }],
      });
      const rArrAnchor = generateTrajectory({ path: pArrAnchor, robot, options: { obstacles: { enabled: false } } });
      expect(rArrAnchor.ok).toBe(false);
      expect(rArrAnchor.failureKind).toBe("unsupported");

      const pBoolJig = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: { distanceM: 0.12, strokes: 2, startDeg: 90, stepDeg: 180, strokeTimeS: true as unknown as number } },
      ]);
      const rBoolJig = generateTrajectory({ path: pBoolJig, robot, options: { obstacles: { enabled: false } } });
      expect(rBoolJig.ok).toBe(false);
      expect(rBoolJig.failureKind).toBe("infeasible-rules");

      // #7: Extreme finite headings (> MAX_AUTHORED_ANGLE_DEG) must fail immediately in preflight without hanging unwrap
      const t0 = performance.now();
      const pHugeTurn = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 1e20, direction: "shortest" } },
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      const rHugeTurn = generateTrajectory({ path: pHugeTurn, robot, options: { obstacles: { enabled: false }, drivingStyle: "fast" } });
      expect(rHugeTurn.ok).toBe(false);
      expect(rHugeTurn.failureKind).toBe("infeasible-rules");
      expect(performance.now() - t0).toBeLessThan(200);

      const pHugeWp = makePath(robot, [
        { x: -1, y: 0, theta: 1e12, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      expect(generateTrajectory({ path: pHugeWp, robot, options: { obstacles: { enabled: false } } }).ok).toBe(false);

      const pHugeTgt = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ], { headingMode: "targets", targets: [{ f: 0.5, deg: -1e9 }] });
      expect(generateTrajectory({ path: pHugeTgt, robot, options: { obstacles: { enabled: false } } }).ok).toBe(false);

      // #8: Self-intersecting 5-point star and double-wound triangle footprints rejected inside Generate
      const starVerts = Array.from({ length: 5 }, (_, k) => ({
        x: 0.4 * Math.cos((4 * Math.PI * k) / 5),
        y: 0.4 * Math.sin((4 * Math.PI * k) / 5),
      }));
      const pSimple = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      const rStar = generateTrajectory({ path: pSimple, robot: { ...robot, footprint: { kind: "polygon", verticesM: starVerts } } });
      expect(rStar.ok).toBe(false);
      expect(rStar.failureKind).toBe("infeasible-rules");

      const doubleTri = [
        { x: 0.3, y: 0 }, { x: -0.2, y: 0.25 }, { x: -0.2, y: -0.25 },
        { x: 0.3, y: 0 }, { x: -0.2, y: 0.25 }, { x: -0.2, y: -0.25 },
      ];
      expect(generateTrajectory({ path: pSimple, robot: { ...robot, footprint: { kind: "polygon", verticesM: doubleTri } } }).ok).toBe(false);
    });

    it("R4-Finding 2, 4 & Obs A: solves free-endpoint drawn lanes, refuses sub-1mm segments cleanly, and stops remapping when anchors settle", () => {
      const robot = newRobot();

      // #2: Feasible drawn StayInLane (0 cm and 2.5 cm) with movable start or end endpoint + wider KeepPartNearPoint
      for (const [maxDistanceM, maxRadiusM] of [[0, 0.1], [0.025, 0.2]] as const) {
        const pEnd = makePath(robot, [
          { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ]);
        const rEnd = generateTrajectory({
          path: pEnd, robot,
          options: {
            freeWaypointPositions: [1],
            rules: [
              { kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 1, maxDistanceM },
              { kind: "keepPartNearPoint", startWaypoint: 1, partOffsetM: { x: 0, y: 0 }, targetM: { x: 1, y: 0 }, maxRadiusM },
            ],
          },
        });
        expect(rEnd.ok, `free-end lane=${maxDistanceM}, ptR=${maxRadiusM}: ${rEnd.reason ?? ""}`).toBe(true);
        expect(rEnd.curveDeviation.perSegmentFrechetM[0]).toBeLessThanOrEqual(maxDistanceM + 1e-4);

        const pStart = makePath(robot, [
          { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ]);
        const rStart = generateTrajectory({
          path: pStart, robot,
          options: {
            freeWaypointPositions: [0],
            rules: [
              { kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 1, maxDistanceM },
              { kind: "keepPartNearPoint", startWaypoint: 0, partOffsetM: { x: 0, y: 0 }, targetM: { x: -1, y: 0 }, maxRadiusM },
            ],
          },
        });
        expect(rStart.ok, `free-start lane=${maxDistanceM}, ptR=${maxRadiusM}: ${rStart.reason ?? ""}`).toBe(true);
        expect(rStart.curveDeviation.perSegmentFrechetM[0]).toBeLessThanOrEqual(maxDistanceM + 1e-4);
      }

      // #4: Sub-1mm segment (10 um) refused clearly; collapsed free-endpoint segment also refused
      const pMicro = makePath(robot, [
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1e-5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      pMicro.constraints = { ...pMicro.constraints, followRobotDefault: [], maxAccel: 0.1, maxDecel: 0.1 };
      const rMicro = generateTrajectory({ path: pMicro, robot, options: { obstacles: { enabled: false } } });
      expect(rMicro.ok).toBe(false);
      expect(rMicro.failureKind).toBe("unsupported");
      expect(rMicro.reason).toContain("1 mm");

      const pCollapse = makePath(robot, [
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 0.2, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      const rCollapse = generateTrajectory({
        path: pCollapse, robot,
        options: {
          obstacles: { enabled: false },
          freeWaypointPositions: [1],
          rules: [{ kind: "keepPartNearPoint", startWaypoint: 1, partOffsetM: { x: 0, y: 0 }, targetM: { x: 0, y: 0 }, maxRadiusM: 0 }],
        },
      });
      expect(rCollapse.ok).toBe(false);

      // Obs A: Dynamic param/dist ranges stop remapping once anchors settle and report the actual infeasible-rules aim error
      const jig = { distanceM: 0.12, strokes: 2, startDeg: 90, stepDeg: 180, strokeTimeS: 0.5 };
      for (const anchor of ["wp", "param", "dist"] as const) {
        const pObsA = makePath(robot, [
          { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig },
          { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ], {
          ranges: [{ anchor, f0: 0, f1: 1, d0: 0, d1: 2, w0: 0, w1: 2, maxVel: 3 }],
        });
        const rObsA = generateTrajectory({
          path: pObsA, robot,
          options: { obstacles: { enabled: false }, rules: [{ kind: "aimPartAtPoint", startWaypoint: 0, endWaypoint: 2, targetM: { x: 2, y: 0 } }] },
        });
        expect(rObsA.ok).toBe(false);
        expect(rObsA.failureKind, `anchor=${anchor}`).toBe("infeasible-rules");
        expect(rObsA.reason, `anchor=${anchor}`).toContain("Aim rule");
        expect(rObsA.remappingIterations, `anchor=${anchor}`).toBeLessThanOrEqual(2);
      }
    }, 20_000);

    it("R4-Finding 1 & 3: enforces exact zone boundaries for turns, jiggles, and waits at start/mid/end (dist & wp) and matched-choreo stationary limits", () => {
      const robot = newRobot();
      const jig = { distanceM: 0.12, strokes: 2, startDeg: 0, stepDeg: 180, strokeTimeS: 0.1 };
      const measureActionSpan = (samples: readonly { t: number; x: number; y: number; headingRad: number }[], i0: number, i1: number) => {
        let maxW = 0, maxV = 0, maxA = 0, pV = 0, pDt = 0, hasPrev = false;
        for (let i = i0 + 1; i <= i1; i += 1) {
          const a = samples[i - 1], b = samples[i], dt = b.t - a.t;
          if (dt <= 1e-9) { hasPrev = false; continue; }
          const v = Math.hypot(b.x - a.x, b.y - a.y) / dt;
          const w = Math.abs(b.headingRad - a.headingRad) / dt;
          maxV = Math.max(maxV, v); maxW = Math.max(maxW, w);
          if (hasPrev) maxA = Math.max(maxA, Math.abs(v - pV) / (0.5 * (pDt + dt)));
          pV = v; pDt = dt; hasPrev = true;
        }
        return { maxWDeg: (maxW * 180) / Math.PI, maxV, maxA };
      };

      // #1a: Exact distance consistency + terminal dist [0, 2] turn & jiggle repros
      const pEndTurn = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 90 } },
      ], { ranges: [{ anchor: "dist", f0: 0, f1: 1, d0: 0, d1: 2, maxAngVel: 30 }] });
      const rEndTurn = generateTrajectory({ path: pEndTurn, robot });
      expect(rEndTurn.ok, rEndTurn.reason).toBe(true);
      expect(Math.abs(rEndTurn.movingDistanceM - 2)).toBeLessThan(1e-6);
      const endTurnPeak = measureActionSpan(rEndTurn.plannerResult!.samples, 0, rEndTurn.plannerResult!.samples.length - 1);
      expect(endTurnPeak.maxWDeg).toBeLessThanOrEqual(30.6);

      const pEndJig = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig },
      ], { ranges: [{ anchor: "dist", f0: 0, f1: 1, d0: 0, d1: 2, maxAccel: 1.5, maxDecel: 1.5 }] });
      const rEndJig = generateTrajectory({ path: pEndJig, robot });
      expect(rEndJig.ok, rEndJig.reason).toBe(true);
      const sEndJig = rEndJig.plannerResult!.samples;
      const jigStartIdx = rEndJig.plannerResult!.waypointSampleIndices![1];
      expect(measureActionSpan(sEndJig, jigStartIdx, sEndJig.length - 1).maxA).toBeLessThanOrEqual(1.65);

      // #1b: Matrix of turns, jiggles, and waits at start (wp 0), middle (wp 1), and end (wp 2),
      // with zones starting or ending exactly at that waypoint, for both dist and wp anchors.
      type ZoneCase = { label: string; wpIdx: 0 | 1 | 2; anchor: "dist" | "wp"; d0: number; d1: number; w0: number; w1: number };
      const zoneCases: ZoneCase[] = [
        { label: "start-starts-dist", wpIdx: 0, anchor: "dist", d0: 0, d1: 1, w0: 0, w1: 1 },
        { label: "start-starts-wp",   wpIdx: 0, anchor: "wp",   d0: 0, d1: 1, w0: 0, w1: 1 },
        { label: "mid-ends-dist",     wpIdx: 1, anchor: "dist", d0: 0, d1: 1, w0: 0, w1: 1 },
        { label: "mid-starts-dist",   wpIdx: 1, anchor: "dist", d0: 1, d1: 2, w0: 1, w1: 2 },
        { label: "mid-ends-wp",       wpIdx: 1, anchor: "wp",   d0: 0, d1: 1, w0: 0, w1: 1 },
        { label: "mid-starts-wp",     wpIdx: 1, anchor: "wp",   d0: 1, d1: 2, w0: 1, w1: 2 },
        { label: "end-ends-dist",     wpIdx: 2, anchor: "dist", d0: 1, d1: 2, w0: 1, w1: 2 },
        { label: "end-ends-wp",       wpIdx: 2, anchor: "wp",   d0: 1, d1: 2, w0: 1, w1: 2 },
      ];
      for (const zc of zoneCases) {
        const range = zc.anchor === "dist"
          ? { anchor: "dist" as const, f0: zc.d0 / 2, f1: zc.d1 / 2, d0: zc.d0, d1: zc.d1, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30 }
          : { anchor: "wp" as const, f0: zc.w0 / 2, f1: zc.w1 / 2, w0: zc.w0, w1: zc.w1, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30 };

        // Turn + Wait at wpIdx
        const wpsTurn = [
          { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" as const },
          { x: 0, y: 0, theta: zc.wpIdx === 0 ? 90 : 0, thetaOn: true, stop: true, segType: "line" as const },
          { x: 1, y: 0, theta: zc.wpIdx <= 1 ? 90 : 0, thetaOn: true, stop: true, segType: "line" as const },
        ];
        (wpsTurn[zc.wpIdx] as Record<string, unknown>).turnInPlace = { headingDeg: 90 };
        (wpsTurn[zc.wpIdx] as Record<string, unknown>).wait = 0.25;
        const rTurn = generateTrajectory({ path: makePath(robot, wpsTurn, { ranges: [range] }), robot, options: { obstacles: { enabled: false } } });
        expect(rTurn.ok, `turn+wait ${zc.label}: ${rTurn.reason ?? ""}`).toBe(true);
        const acts = rTurn.plannerResult!.stationaryActions ?? [];
        const turnAct = acts.find((a) => a.kind === "turn" && a.waypointIndex === zc.wpIdx);
        const waitAct = acts.find((a) => a.kind === "wait" && a.waypointIndex === zc.wpIdx);
        expect(turnAct, `turnAct ${zc.label}`).toBeDefined();
        expect(waitAct, `waitAct ${zc.label}`).toBeDefined();
        expect(waitAct!.endTimeS - waitAct!.startTimeS).toBeCloseTo(0.25, 2);
        const sTurn = rTurn.plannerResult!.samples;
        const iTurn0 = sTurn.findIndex((q) => q.t >= turnAct!.startTimeS - 1e-6);
        const iTurn1 = sTurn.findIndex((q) => q.t >= turnAct!.endTimeS - 1e-6);
        expect(measureActionSpan(sTurn, iTurn0, iTurn1).maxWDeg, `turn omega ${zc.label}`).toBeLessThanOrEqual(30.6);

        // Jiggle + Wait at wpIdx
        const wpsJig = [
          { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" as const },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" as const },
          { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" as const },
        ];
        (wpsJig[zc.wpIdx] as Record<string, unknown>).jiggle = jig;
        (wpsJig[zc.wpIdx] as Record<string, unknown>).wait = 0.25;
        const rJig = generateTrajectory({ path: makePath(robot, wpsJig, { ranges: [range] }), robot, options: { obstacles: { enabled: false } } });
        expect(rJig.ok, `jiggle+wait ${zc.label}: ${rJig.reason ?? ""}`).toBe(true);
        const jActs = rJig.plannerResult!.stationaryActions ?? [];
        const jigAct = jActs.find((a) => a.kind === "jiggle" && a.waypointIndex === zc.wpIdx);
        const jWaitAct = jActs.find((a) => a.kind === "wait" && a.waypointIndex === zc.wpIdx);
        expect(jigAct, `jigAct ${zc.label}`).toBeDefined();
        expect(jWaitAct, `jWaitAct ${zc.label}`).toBeDefined();
        expect(jWaitAct!.endTimeS - jWaitAct!.startTimeS).toBeCloseTo(0.25, 2);
        const sJig = rJig.plannerResult!.samples;
        const iJig0 = sJig.findIndex((q) => q.t >= jigAct!.startTimeS - 1e-6);
        const iJig1 = sJig.findIndex((q) => q.t >= jigAct!.endTimeS - 1e-6);
        const jigPeak = measureActionSpan(sJig, iJig0, iJig1);
        expect(jigPeak.maxV, `jiggle v ${zc.label}`).toBeLessThanOrEqual(0.415);
        expect(jigPeak.maxA, `jiggle a ${zc.label}`).toBeLessThanOrEqual(1.65);
      }

      // #3: Matched-choreo speed/force overrides enforced on stationary turns and jiggles
      const pChoreoTurn = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 90 } },
        { x: 1, y: 0, theta: 90, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 180 } },
      ]);
      const rChoreoTurn = generateTrajectory({
        path: pChoreoTurn, robot,
        options: { physicsMode: "matched-choreo", obstacles: { enabled: false }, matchedChoreo: { maxSpeedMps: 0.5, maxWheelForceN: 25 } },
      });
      expect(rChoreoTurn.ok, rChoreoTurn.reason).toBe(true);
      const halfL = (robot.driveModel!.wheelbaseM ?? 0.6) * 0.5, halfW = (robot.driveModel!.trackwidthM ?? 0.6) * 0.5;
      const rMod = Math.hypot(halfL, halfW);
      const maxChoreoW = 0.5 / rMod;
      const sCT = rChoreoTurn.plannerResult!.samples;
      let peakModSpeed = 0, peakChoreoW = 0;
      for (let i = 1; i < sCT.length; i += 1) {
        const dt = sCT[i].t - sCT[i - 1].t;
        if (dt <= 1e-9) continue;
        const vx = (sCT[i].x - sCT[i - 1].x) / dt, vy = (sCT[i].y - sCT[i - 1].y) / dt;
        const w = (sCT[i].headingRad - sCT[i - 1].headingRad) / dt;
        peakChoreoW = Math.max(peakChoreoW, Math.abs(w));
        const hMid = 0.5 * (sCT[i - 1].headingRad + sCT[i].headingRad);
        const vxR = Math.cos(hMid) * vx + Math.sin(hMid) * vy, vyR = -Math.sin(hMid) * vx + Math.cos(hMid) * vy;
        for (const [mx, my] of [[halfL, halfW], [halfL, -halfW], [-halfL, halfW], [-halfL, -halfW]]) {
          peakModSpeed = Math.max(peakModSpeed, Math.hypot(vxR - w * my, vyR + w * mx));
        }
      }
      expect(peakModSpeed).toBeLessThanOrEqual(0.51);
      expect(peakChoreoW).toBeLessThanOrEqual(maxChoreoW + 0.02);

      const pChoreoJig = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig },
      ]);
      const rChoreoJig = generateTrajectory({
        path: pChoreoJig, robot,
        options: { physicsMode: "matched-choreo", obstacles: { enabled: false }, matchedChoreo: { maxSpeedMps: 0.5, maxWheelForceN: 25 } },
      });
      expect(rChoreoJig.ok, rChoreoJig.reason).toBe(true);
      const sCJ = rChoreoJig.plannerResult!.samples;
      const cjPeak = measureActionSpan(sCJ, rChoreoJig.plannerResult!.waypointSampleIndices![1], sCJ.length - 1);
      expect(cjPeak.maxV).toBeLessThanOrEqual(0.51);
      expect(cjPeak.maxA).toBeLessThanOrEqual((4 * 25) / (robot.driveModel!.massKg ?? 55) + 0.15);
    }, 30_000);

    it("R5-Findings 1..9: fixes all nine Round-4 review findings at their cause", () => {
      const robot = newRobot();
      const jig = { distanceM: 0.12, strokes: 2, startDeg: 0, stepDeg: 180, strokeTimeS: 0.1 };
      const measureActions = (res: ReturnType<typeof generateTrajectory>) => {
        const s = res.bordeauxSamples;
        let maxDeg = 0, maxV = 0, maxA = 0;
        for (const action of res.stationaryActions) {
          let prev: number | undefined;
          let dt0 = 0;
          for (let i = 1; i < s.length; i += 1) {
            const a = s[i - 1], b = s[i];
            if (a.t < action.startTimeS - 1e-8 || b.t > action.endTimeS + 1e-8) continue;
            const dt = b.t - a.t;
            if (dt <= 1e-9) continue;
            const v = Math.hypot(b.x - a.x, b.y - a.y) / dt;
            if (action.kind === "turn") maxDeg = Math.max(maxDeg, (Math.abs(b.headingRad - a.headingRad) / dt) * (180 / Math.PI));
            if (action.kind === "jiggle") {
              maxV = Math.max(maxV, v);
              if (prev !== undefined) maxA = Math.max(maxA, (2 * Math.abs(v - prev)) / (dt + dt0));
              prev = v;
              dt0 = dt;
            }
          }
        }
        return { maxDeg, maxV, maxA };
      };

      // #1: param, dist, and wp zones ending at an interior waypoint all govern its turn/jiggle/wait
      for (const anchor of ["param", "dist", "wp"] as const) {
        const pZone = makePath(robot, [
          { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", wait: 0.16, turnInPlace: { headingDeg: 90 }, jiggle: jig },
          { x: 1, y: 0, theta: 90, thetaOn: true, stop: true, segType: "line" },
        ], {
          ranges: [{
            anchor, f0: 0, f1: 0.5,
            ...(anchor === "dist" ? { d0: 0, d1: 1 } : anchor === "wp" ? { w0: 0, w1: 1 } : {}),
            maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60,
          }],
        });
        const rZone = generateTrajectory({ path: pZone, robot });
        expect(rZone.ok, `zone ${anchor}: ${rZone.reason ?? ""}`).toBe(true);
        expect(rZone.bordeauxValidation.valid).toBe(true);
        const peak = measureActions(rZone);
        expect(peak.maxDeg, `zone ${anchor} deg/s`).toBeLessThanOrEqual(30.6);
        expect(peak.maxV, `zone ${anchor} m/s`).toBeLessThanOrEqual(0.415);
        expect(peak.maxA, `zone ${anchor} m/s^2`).toBeLessThanOrEqual(1.65);
      }

      // #2: param and dist markers at start/interior fire at arrival; at end fire at departure (Bordeaux semantics)
      const pEvt = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", wait: 0.2 },
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", wait: 0.16, turnInPlace: { headingDeg: 90 }, jiggle: jig },
        { x: 1, y: 0, theta: 90, thetaOn: true, stop: true, segType: "line", wait: 0.2 },
      ], {
        markers: [
          { name: "StartP", id: "sp", anchor: "param", f: 0 },
          { name: "StartD", id: "sd", anchor: "dist", f: 0, d: 0 },
          { name: "HalfP", id: "hp", anchor: "param", f: 0.5 },
          { name: "HalfD", id: "hd", anchor: "dist", f: 0.5, d: 1 },
          { name: "EndP", id: "ep", anchor: "param", f: 1 },
          { name: "EndD", id: "ed", anchor: "dist", f: 1, d: 2 },
        ],
        ranges: [{ anchor: "wp", f0: 0.5, f1: 1, w0: 1, w1: 2, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60 }],
      });
      const rEvt = generateTrajectory({ path: pEvt, robot });
      expect(rEvt.ok, rEvt.reason).toBe(true);
      const midArr = rEvt.stationaryActions.find((a) => a.waypointIndex === 1)!.startTimeS;
      expect(rEvt.markers[0].timeS).toBeCloseTo(0, 3);
      expect(rEvt.markers[1].timeS).toBeCloseTo(0, 3);
      expect(rEvt.markers[2].timeS).toBeCloseTo(midArr, 3);
      expect(rEvt.markers[3].timeS).toBeCloseTo(midArr, 3);
      expect(rEvt.markers[4].timeS).toBeCloseTo(rEvt.totalTimeS, 3);
      expect(rEvt.markers[5].timeS).toBeCloseTo(rEvt.totalTimeS, 3);

      const pWaitEvt = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", wait: 1.5 },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ], {
        markers: [
          { name: "Half", id: "a", anchor: "param", f: 0.5 },
          { name: "One metre", id: "b", anchor: "dist", f: 0.5, d: 1 },
        ],
        ranges: [{ anchor: "param", f0: 0.5, f1: 1, maxVel: 0.4 }],
      });
      const rWaitEvt = generateTrajectory({ path: pWaitEvt, robot, options: { obstacles: { enabled: false }, drivingStyle: "fast" } });
      expect(rWaitEvt.ok, rWaitEvt.reason).toBe(true);
      const waitArr = rWaitEvt.stationaryActions[0].startTimeS;
      expect(rWaitEvt.markers[0].timeS).toBeCloseTo(waitArr, 3);
      expect(rWaitEvt.markers[1].timeS).toBeCloseTo(waitArr, 3);

      // #3: Feasible free endpoint near StayInLane boundary (drawn & chord, 50mm & 60mm) solves; outside still refused
      const pLine = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      for (const reference of ["drawn", "chord"] as const) {
        for (const maxDistanceM of [0.05, 0.06]) {
          const rLane = generateTrajectory({
            path: pLine, robot,
            options: {
              freeWaypointPositions: [1],
              rules: [
                { kind: "stayInLane", reference, startWaypoint: 0, endWaypoint: 1, maxDistanceM },
                { kind: "keepPartNearPoint", startWaypoint: 1, partOffsetM: { x: 0.4, y: 0 }, targetM: { x: 1.4, y: 0.049 }, maxRadiusM: 0 },
              ],
            },
          });
          expect(rLane.ok, `lane ${reference} ${maxDistanceM}: ${rLane.reason ?? ""}`).toBe(true);
          expect(rLane.laneRuleMaxDistM[0]).toBeLessThanOrEqual(maxDistanceM + 1e-4);
          expect(rLane.partRuleMaxDistM[0]).toBeLessThanOrEqual(1e-4);
        }
      }
      const rLaneInfeas = generateTrajectory({
        path: pLine, robot,
        options: {
          freeWaypointPositions: [1],
          rules: [
            { kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 1, maxDistanceM: 0.05 },
            { kind: "keepPartNearPoint", startWaypoint: 1, partOffsetM: { x: 0.4, y: 0 }, targetM: { x: 1.4, y: 0.055 }, maxRadiusM: 0 },
          ],
        },
      });
      expect(rLaneInfeas.ok).toBe(false);

      // #4: Moved interior stop validates against solved waypoint positions with zero violations
      const pStop = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 0, y: 1, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ]);
      const rStop = generateTrajectory({
        path: pStop, robot,
        options: {
          obstacles: { enabled: false },
          freeWaypointPositions: [1],
          rules: [{ kind: "keepPartNearPoint", startWaypoint: 1, partOffsetM: { x: 0.4, y: 0 }, targetM: { x: 0.5, y: 0 }, maxRadiusM: 0 }],
        },
      });
      expect(rStop.ok, rStop.reason).toBe(true);
      expect(rStop.bordeauxValidation.valid).toBe(true);
      const kStop = rStop.waypointSampleIndices[1];
      expect(rStop.bordeauxSamples[kStop].x).toBeCloseTo(0.1, 3);
      const pSolved = structuredClone(pStop);
      pSolved.waypoints[1].x = rStop.bordeauxSamples[kStop].x;
      pSolved.waypoints[1].y = rStop.bordeauxSamples[kStop].y;
      expect(buildCanonicalPathState(pSolved, rStop.bordeauxSamples).waypointSampleIndices[1]).toBe(kStop);
      expect(validateOptimizedTrajectory({ robot, path: pSolved }, rStop.bordeauxSamples, { angularKinematics: "sample", exportedTurns: true }).violations).toHaveLength(0);

      // #5: KeepInRegion strictly enforces <= 0 boundary (fixed infeasible refused; free turn & jiggle stay strictly inside)
      const regBot = { ...robot, w: 0.83, l: 0.84 };
      const regShape = { kind: "rect" as const, xMin: 0.3, xMax: 1.59, yMin: -1, yMax: 1 };
      const pRegTurn = makePath(regBot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 90 } },
      ]);
      const rRegFixed = generateTrajectory({
        path: pRegTurn, robot: regBot,
        options: { rules: [{ kind: "keepInRegion", startWaypoint: 1, shape: regShape }] },
      });
      expect(rRegFixed.ok).toBe(false);
      expect(rRegFixed.failureKind).toBe("infeasible-rules");

      const rRegFree = generateTrajectory({
        path: pRegTurn, robot: regBot,
        options: { freeWaypointPositions: [1], rules: [{ kind: "keepInRegion", startWaypoint: 1, shape: regShape }] },
      });
      expect(rRegFree.ok, rRegFree.reason).toBe(true);
      expect(rRegFree.regionRuleMaxViolationM[0]).toBeLessThanOrEqual(1e-9);
      const peakX = Math.max(...rRegFree.bordeauxSamples.slice(rRegFree.waypointSampleIndices[1]).flatMap((s) => robotFootprintAt(regBot, s).map((v) => v.x)));
      expect(peakX).toBeLessThanOrEqual(regShape.xMax + 1e-9);

      const pRegJig = makePath(regBot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: { distanceM: 0.1, strokes: 2, startDeg: 0, stepDeg: 180, strokeTimeS: 0.12 } },
      ]);
      const rRegJig = generateTrajectory({
        path: pRegJig, robot: regBot,
        options: { obstacles: { enabled: false }, freeWaypointPositions: [1], rules: [{ kind: "keepInRegion", startWaypoint: 1, shape: regShape }] },
      });
      expect(rRegJig.ok, rRegJig.reason).toBe(true);
      expect(rRegJig.regionRuleMaxViolationM[0]).toBeLessThanOrEqual(1e-9);
      const peakJigX = Math.max(...rRegJig.bordeauxSamples.slice(rRegJig.waypointSampleIndices[1]).flatMap((s) => robotFootprintAt(regBot, s).map((v) => v.x)));
      expect(peakJigX).toBeLessThanOrEqual(regShape.xMax + 1e-9);

      // #6: matched-choreo exported module forces respect maxWheelForceN across moving & jiggle samples
      for (const maxWheelForceN of [25, 50]) {
        const pForce = makePath(robot, [
          { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", jiggle: jig },
        ]);
        const rForce = generateTrajectory({
          path: pForce, robot,
          options: { physicsMode: "matched-choreo", matchedChoreo: { maxSpeedMps: maxWheelForceN === 25 ? 0.5 : 4.5, maxWheelForceN } },
        });
        expect(rForce.ok, `force ${maxWheelForceN}: ${rForce.reason ?? ""}`).toBe(true);
        expect(rForce.exportedForcesValid).toBe(true);
        const peakN = Math.max(...rForce.exportedModuleForces.flat().map(Math.abs));
        expect(peakN).toBeLessThanOrEqual(maxWheelForceN + Math.max(1e-3, 1e-3 * maxWheelForceN));
      }
      // Curved matched-choreo path: exportedForcesValid may only be true when every exported force clears the cap
      const pCurvedChoreo = makePath(robot, [
        { x: -1.5, y: 0, theta: 0, thetaOn: true, stop: true, segType: "bezier", nextC: { x: -0.5, y: 1.2 } },
        { x: 1.5, y: 0.4, theta: 90, thetaOn: true, stop: true, segType: "line", prevC: { x: 0.5, y: 1.2 } },
      ]);
      const rCurvedChoreo = generateTrajectory({
        path: pCurvedChoreo, robot,
        options: { physicsMode: "matched-choreo", obstacles: { enabled: false }, matchedChoreo: { maxSpeedMps: 3.5, maxWheelForceN: 45 } },
      });
      expect(rCurvedChoreo.ok, rCurvedChoreo.reason).toBe(true);
      const curvedPeakN = Math.max(...rCurvedChoreo.exportedModuleForces.flat().map(Math.abs));
      expect(rCurvedChoreo.exportedForcesValid).toBe(curvedPeakN <= 45 + 0.045);

      // #7: Strict 1 mm floor on both fixed and free moving segments (0.995 mm refused)
      const pMicro = makePath(robot, [
        { x: 0, y: 0, theta: 0, thetaOn: true, stop: false, segType: "line" },
        { x: 0.000995, y: 0, theta: 0, thetaOn: true, stop: false, segType: "line" },
      ], { startVel: 0.197, goalVel: 0.197 });
      for (const free of [false, true]) {
        const rMicro = generateTrajectory({
          path: pMicro, robot,
          options: {
            obstacles: { enabled: false },
            intervalsPerSegment: 2,
            freeWaypointPositions: free ? [1] : [],
            rules: [{ kind: "keepPartNearPoint", startWaypoint: 1, partOffsetM: { x: 0, y: 0 }, targetM: { x: 0.000995, y: 0 }, maxRadiusM: 0 }],
          },
        });
        expect(rMicro.ok, `micro free=${free}`).toBe(false);
        expect(rMicro.reason).toContain("1 mm");
      }

      // #8: Strict boolean validation on waypoint corner, linked, and optimizerAdded flags
      for (const field of ["corner", "linked", "optimizerAdded"] as const) {
        const pFlag = makePath(robot, [
          { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        ]);
        (pFlag.waypoints[0] as unknown as Record<string, unknown>)[field] = "false";
        const rFlag = generateTrajectory({ path: pFlag, robot, options: { obstacles: { enabled: false } } });
        expect(rFlag.ok, `flag ${field}`).toBe(false);
        expect(rFlag.failureKind).toBe("unsupported");
      }

      // #9: Malformed marker metadata (id, name, cmd, group, schedule) rejected in preflight
      const pMeta = makePath(robot, [
        { x: -1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
        { x: 1, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
      ], {
        markers: [{
          id: [1], name: {}, cmd: 88, group: "bad", f: 0.5,
          schedule: { repeatEveryS: 0 },
          invocation: { commandId: "shoot", arguments: {} },
        } as unknown as PathDoc["markers"][number]],
      });
      const rMeta = generateTrajectory({ path: pMeta, robot, options: { obstacles: { enabled: false } } });
      expect(rMeta.ok).toBe(false);
      expect(rMeta.failureKind).toBe("infeasible-rules");
    }, 120_000);

    it("R5-SharedTimeline matrix: covers every zone & marker type across turns, jiggles, and waits at start/mid/end (on, before, after)", () => {
      const robot = newRobot();
      const L0 = 1.0, L1 = 1.5, totalD = L0 + L1, eps = 0.03;
      const wpDists = [0, L0, totalD] as const;
      const jig = { distanceM: 0.12, strokes: 2, startDeg: 0, stepDeg: 180, strokeTimeS: 0.1 };
      type ActionKind = "turn" | "jiggle" | "wait";
      type BoundSpec = {
        label: string; wpIdx: 0 | 1 | 2; relation: "on" | "before" | "after";
        d0: number; d1: number; w0: number; w1: number; t0?: number; t1?: number;
      };
      const configs: BoundSpec[] = [
        { label: "start-on",       wpIdx: 0, relation: "on",     d0: 0,         d1: L0,           w0: 0, w1: 1 },
        { label: "start-after",    wpIdx: 0, relation: "after",  d0: eps,       d1: L0,           w0: 0, t0: eps / L0, w1: 0, t1: 1 },
        { label: "mid-on-end",     wpIdx: 1, relation: "on",     d0: 0,         d1: L0,           w0: 0, w1: 1 },
        { label: "mid-on-start",   wpIdx: 1, relation: "on",     d0: L0,        d1: totalD,       w0: 1, w1: 2 },
        { label: "mid-before",     wpIdx: 1, relation: "before", d0: 0,         d1: L0 - eps,     w0: 0, t0: 0, w1: 0, t1: 1 - eps / L0 },
        { label: "mid-after",      wpIdx: 1, relation: "after",  d0: L0 + eps,  d1: totalD,       w0: 1, t0: eps / L1, w1: 1, t1: 1 },
        { label: "end-on",         wpIdx: 2, relation: "on",     d0: L0,        d1: totalD,       w0: 1, w1: 2 },
        { label: "end-before",     wpIdx: 2, relation: "before", d0: L0,        d1: totalD - eps, w0: 1, t0: 0, w1: 1, t1: 1 - eps / L1 },
      ];

      for (const cfg of configs) {
        const wpD = wpDists[cfg.wpIdx];
        const markers: PathDoc["markers"] = [
          { id: "on_p", name: "OnP", anchor: "param", f: wpD / totalD },
          { id: "on_d", name: "OnD", anchor: "dist", f: wpD / totalD, d: wpD },
        ];
        if (cfg.wpIdx > 0) {
          markers.push(
            { id: "pre_p", name: "PreP", anchor: "param", f: (wpD - eps) / totalD },
            { id: "pre_d", name: "PreD", anchor: "dist", f: (wpD - eps) / totalD, d: wpD - eps },
          );
        }
        if (cfg.wpIdx < 2) {
          markers.push(
            { id: "post_p", name: "PostP", anchor: "param", f: (wpD + eps) / totalD },
            { id: "post_d", name: "PostD", anchor: "dist", f: (wpD + eps) / totalD, d: wpD + eps },
          );
        }

        for (const anchor of ["dist", "param", "wp"] as const) {
          const range = anchor === "dist"
            ? { anchor: "dist" as const, d0: cfg.d0, d1: cfg.d1, f0: cfg.d0 / totalD, f1: cfg.d1 / totalD, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60 }
            : anchor === "param"
              ? { anchor: "param" as const, f0: cfg.d0 / totalD, f1: cfg.d1 / totalD, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60 }
              : {
                anchor: "wp" as const, w0: cfg.w0, w1: cfg.w1,
                ...(cfg.t0 !== undefined ? { t0: cfg.t0 } : {}),
                ...(cfg.t1 !== undefined ? { t1: cfg.t1 } : {}),
                f0: cfg.d0 / totalD, f1: cfg.d1 / totalD,
                maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60,
              };

          for (const actKind of ["turn", "jiggle", "wait"] as ActionKind[]) {
            const wps = [
              { x: -L0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" as const },
              { x: 0, y: 0, theta: cfg.wpIdx === 0 && actKind === "turn" ? 90 : 0, thetaOn: true, stop: true, segType: "line" as const },
              { x: L1, y: 0, theta: cfg.wpIdx <= 1 && actKind === "turn" ? 90 : 0, thetaOn: true, stop: true, segType: "line" as const },
            ];
            if (actKind === "turn") (wps[cfg.wpIdx] as Record<string, unknown>).turnInPlace = { headingDeg: 90 };
            else if (actKind === "jiggle") (wps[cfg.wpIdx] as Record<string, unknown>).jiggle = jig;
            else (wps[cfg.wpIdx] as Record<string, unknown>).wait = 0.25;

            const tag = `${cfg.label}/${anchor}/${actKind}`;
            const res = generateTrajectory({
              path: makePath(robot, wps, { ranges: [range], markers }),
              robot,
              options: { obstacles: { enabled: false } },
            });
            expect(res.ok, `${tag}: ${res.reason ?? ""}`).toBe(true);
            expect(res.remappingIterations, `${tag} remap headroom`).toBeLessThanOrEqual(5);
            const act = res.stationaryActions.find((a) => a.waypointIndex === cfg.wpIdx && a.kind === actKind);
            expect(act, `${tag} missing action`).toBeDefined();
            const s = res.bordeauxSamples;

            // Check zone inclusion / exclusion on the stationary action
            if (actKind === "wait") {
              expect(act!.endTimeS - act!.startTimeS, `${tag} wait dur`).toBeCloseTo(0.25, 2);
            } else {
              let peakDeg = 0, peakV = 0, peakA = 0, prevV: number | undefined, dt0 = 0;
              for (let i = 1; i < s.length; i += 1) {
                const a = s[i - 1], b = s[i];
                if (a.t < act!.startTimeS - 1e-8 || b.t > act!.endTimeS + 1e-8) continue;
                const dt = b.t - a.t;
                if (dt <= 1e-9) continue;
                const v = Math.hypot(b.x - a.x, b.y - a.y) / dt;
                if (actKind === "turn") peakDeg = Math.max(peakDeg, (Math.abs(b.headingRad - a.headingRad) / dt) * (180 / Math.PI));
                if (actKind === "jiggle") {
                  peakV = Math.max(peakV, v);
                  if (prevV !== undefined) peakA = Math.max(peakA, (2 * Math.abs(v - prevV)) / (dt + dt0));
                  prevV = v;
                  dt0 = dt;
                }
              }
              if (cfg.relation === "on") {
                if (actKind === "turn") expect(peakDeg, `${tag} on deg/s`).toBeLessThanOrEqual(30.6);
                if (actKind === "jiggle") {
                  expect(peakV, `${tag} on m/s`).toBeLessThanOrEqual(0.415);
                  expect(peakA, `${tag} on m/s^2`).toBeLessThanOrEqual(1.65);
                }
              } else {
                if (actKind === "turn") expect(peakDeg, `${tag} ${cfg.relation} unconstrained deg/s`).toBeGreaterThan(60);
                if (actKind === "jiggle") expect(peakA, `${tag} ${cfg.relation} unconstrained m/s^2`).toBeGreaterThan(2.5);
              }
            }

            // Check every marker (param & dist) for on, before, and after waypoint timing
            const pathDoc = makePath(robot, wps, { ranges: [range], markers });
            const tl = buildTimelineFromTrajectory(pathDoc, res.bordeauxSamples, res.waypointSampleIndices, res.stationaryActions);
            const wpEntry = tl.waypoints[cfg.wpIdx];
            const byId = new Map(res.markers.map((m) => [m.id, m.timeS]));
            const expOn = cfg.wpIdx === 2 ? res.totalTimeS : act!.startTimeS;
            const snapM = waypointSnapDistM(res.movingDistanceM);
            const checkOnMarker = (id: string, sReq: number) => {
              const tVal = byId.get(id)!;
              const diffM = sReq - wpEntry.arrival.movingDistanceM;
              if (Math.abs(diffM) <= snapM) expect(tVal, `${tag} ${id}`).toBeCloseTo(expOn, 3);
              else if (diffM < 0) expect(tVal, `${tag} ${id} before arrival`).toBeLessThan(act!.startTimeS - 1e-4);
              else expect(tVal, `${tag} ${id} after departure`).toBeGreaterThan(act!.endTimeS + 1e-4);
            };
            checkOnMarker("on_p", (wpD / totalD) * res.movingDistanceM);
            checkOnMarker("on_d", wpD);
            const exactSolved = resolveTimelineMarkers(
              {
                ...pathDoc,
                markers: [
                  { id: "exact_p", name: "ExactP", anchor: "param", f: wpEntry.arrival.fraction },
                  { id: "exact_d", name: "ExactD", anchor: "dist", f: wpEntry.arrival.fraction, d: wpEntry.arrival.movingDistanceM },
                ],
              },
              res.bordeauxSamples,
              tl,
            );
            expect(exactSolved[0].timeS, `${tag} exact_p`).toBeCloseTo(expOn, 6);
            expect(exactSolved[1].timeS, `${tag} exact_d`).toBeCloseTo(expOn, 6);
            if (cfg.wpIdx > 0) {
              expect(byId.get("pre_p")!, `${tag} pre_p < arrival`).toBeLessThan(act!.startTimeS - 1e-4);
              expect(byId.get("pre_d")!, `${tag} pre_d < arrival`).toBeLessThan(act!.startTimeS - 1e-4);
            }
            if (cfg.wpIdx < 2) {
              expect(byId.get("post_p")!, `${tag} post_p > departure`).toBeGreaterThan(act!.endTimeS + 1e-4);
              expect(byId.get("post_d")!, `${tag} post_d > departure`).toBeGreaterThan(act!.endTimeS + 1e-4);
            }
          }
        }
      }
      // Also confirm exact straight StayInLane(0) holds solved movingDistanceM == 2.500000 so both authored markers snap to arrival
      const pStraightTurn = makePath(
        robot,
        [
          { x: -L0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" },
          { x: 0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line", turnInPlace: { headingDeg: 90 } },
          { x: L1, y: 0, theta: 90, thetaOn: true, stop: true, segType: "line" },
        ],
        {
          ranges: [{ anchor: "dist", d0: L0 + eps, d1: totalD, f0: (L0 + eps) / totalD, f1: 1, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60 }],
          markers: [
            { id: "on_p", name: "OnP", anchor: "param", f: L0 / totalD },
            { id: "on_d", name: "OnD", anchor: "dist", f: L0 / totalD, d: L0 },
          ],
        },
      );
      const rStraightTurn = generateTrajectory({
        path: pStraightTurn,
        robot,
        options: { obstacles: { enabled: false }, rules: [{ kind: "stayInLane", reference: "drawn", startWaypoint: 0, endWaypoint: 2, maxDistanceM: 0 }] },
      });
      expect(rStraightTurn.ok, rStraightTurn.reason).toBe(true);
      expect(rStraightTurn.movingDistanceM).toBeCloseTo(totalD, 5);
      const stAct = rStraightTurn.stationaryActions.find((a) => a.waypointIndex === 1)!;
      expect(rStraightTurn.markers[0].timeS).toBeCloseTo(stAct.startTimeS, 5);
      expect(rStraightTurn.markers[1].timeS).toBeCloseTo(stAct.startTimeS, 5);
    }, 360_000);

    it("R6-RemapConvergence: interior dynamic zone boundaries settle reliably with headroom under 1e-12..1e-9 perturbations", () => {
      const perturbs = [-1e-9, -3.7e-11, 1e-12, 1e-9];
      const jig = { distanceM: 0.12, strokes: 2, startDeg: 0, stepDeg: 180, strokeTimeS: 0.1 };
      for (const epsP of perturbs) {
        const baseRobot = newRobot();
        const dm = baseRobot.driveModel!;
        const robot = {
          ...baseRobot,
          driveModel: {
            ...dm,
            massKg: (dm.massKg ?? 54) * (1 + epsP),
            moiKgM2: (dm.moiKgM2 ?? 6.35) * (1 - epsP),
            wheelFrictionCoefficient: (dm.wheelFrictionCoefficient ?? 1.2) * (1 + 0.5 * epsP),
          },
        };
        const L0 = 1.0 + epsP, L1 = 1.5 - 0.7 * epsP, totalD = L0 + L1, eps = 0.03 + 0.3 * epsP;
        const cases = [
          { label: "mid-before", wpIdx: 1, d0: 0, d1: L0 - eps, w0: 0, t0: 0, w1: 0, t1: 1 - eps / L0 },
          ...(Math.abs(epsP) === 1e-9 ? [
            { label: "start-after", wpIdx: 0, d0: eps, d1: L0, w0: 0, t0: eps / L0, w1: 0, t1: 1 },
            { label: "mid-after", wpIdx: 1, d0: L0 + eps, d1: totalD, w0: 1, t0: eps / L1, w1: 1, t1: 1 },
            { label: "end-before", wpIdx: 2, d0: L0, d1: totalD - eps, w0: 1, t0: 0, w1: 1, t1: 1 - eps / L1 },
          ] : []),
        ];
        for (const cfg of cases) {
          const actions = cfg.label === "mid-before" ? (["wait", "turn", "jiggle"] as const) : (["wait"] as const);
          for (const anchor of ["dist", "param", "wp"] as const) {
            const range = anchor === "dist"
              ? { anchor: "dist" as const, d0: cfg.d0, d1: cfg.d1, f0: cfg.d0 / totalD, f1: cfg.d1 / totalD, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60 }
              : anchor === "param"
                ? { anchor: "param" as const, f0: cfg.d0 / totalD, f1: cfg.d1 / totalD, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60 }
                : { anchor: "wp" as const, w0: cfg.w0, t0: cfg.t0, w1: cfg.w1, t1: cfg.t1, f0: cfg.d0 / totalD, f1: cfg.d1 / totalD, maxVel: 0.4, maxAccel: 1.5, maxDecel: 1.5, maxAngVel: 30, maxAngAccel: 60 };
            for (const actKind of actions) {
              const wps = [
                { x: -L0, y: 0, theta: 0, thetaOn: true, stop: true, segType: "line" as const },
                { x: 0, y: 0.5 * epsP, theta: cfg.wpIdx === 0 && actKind === "turn" ? 90 : 0, thetaOn: true, stop: true, segType: "line" as const },
                { x: L1, y: -0.5 * epsP, theta: cfg.wpIdx <= 1 && actKind === "turn" ? 90 : 0, thetaOn: true, stop: true, segType: "line" as const },
              ];
              if (actKind === "turn") (wps[cfg.wpIdx] as Record<string, unknown>).turnInPlace = { headingDeg: 90 };
              else if (actKind === "jiggle") (wps[cfg.wpIdx] as Record<string, unknown>).jiggle = jig;
              else (wps[cfg.wpIdx] as Record<string, unknown>).wait = 0.25;
              const res = generateTrajectory({ path: makePath(robot, wps, { ranges: [range] }), robot, options: { obstacles: { enabled: false } } });
              expect(res.ok, `eps=${epsP} ${cfg.label}/${anchor}/${actKind}: ${res.reason ?? ""}`).toBe(true);
              expect(res.remappingIterations, `eps=${epsP} ${cfg.label}/${anchor}/${actKind} rounds`).toBeLessThanOrEqual(5);
            }
          }
        }
      }
    }, 180_000);
  });
});
