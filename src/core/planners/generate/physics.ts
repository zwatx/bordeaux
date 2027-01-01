import { planningRobotForPath } from "../../commandLoads";
import { minimumBusVoltage } from "../../electricalPower";
import { driveContacts, GRAVITY_MPS2, resolveCgHeightM } from "../../loadTransfer";
import {
  FOLLOWABLE_LIMITS,
  peakMechanismCurrent,
  physicalPlannerInput,
  resolveElectricalDriveInputs,
  robotHardLimits,
  robotLimitCeilings,
} from "../../robotLimits";
import type { PathDoc, RobotConfig } from "../../types";
import { buildModuleBasis, type ModuleForceBasis } from "./linearAlgebra";
import type {
  GenerateDrivingStyle,
  GenerateDrivingStyleOverrides,
  GeneratePhysicsMode,
  GenerateResolvedDrivingStyle,
  MatchedChoreoOverrides,
} from "./types";

const DEG = Math.PI / 180;

export interface SharedBusModel {
  perContact: number;
  rW: number;
  cSp: number;
  cF: number;
  iFree: number;
  rBat: number;
  vUnloaded: number;
  usableScale: number;
  minBusV: number;
}

export interface ResolvedPhysics {
  physicsMode: GeneratePhysicsMode;
  drivingStyle: GenerateResolvedDrivingStyle;
  isMaxAll: boolean;
  physInput: { path: PathDoc; robot: RobotConfig };
  mass: number;
  moi: number;
  halfL: number;
  halfW: number;
  rMod2: number;
  modRobot: [number, number][];
  basis: ModuleForceBasis;
  nFlat: Float64Array;
  hasLoadTransfer: boolean;
  hasElectrical: boolean;
  busModel: SharedBusModel | null;
  cxM: number[];
  cyM: number[];
  vMax: number;
  rawFreeSpeed: number;
  rawFreeSpeedElec: number;
  fTrac0: number;
  invFTrac02: number;
  fMotorCap: number;
  invFMotor2: number;
  fStallLine: number;
  fMotorCapElec: number;
  invFMotorCapElec2: number;
  fBrakeCapElec: number;
  aMotorChassis: number;
  vLim: number;
  aLim: number;
  aTanPosLim: number;
  aTanNegLim: number;
  wLim: number;
  alphaLim: number;
  /** Authored hard linear jerk limit (m/s^3), 0 if unset. */
  hardMaxJerkMps3: number;
  /** Authored hard angular jerk limit (rad/s^3), 0 if unset. */
  hardMaxAngJerkRadps3: number;
  /** Driving-style followability terms */
  latEdgeThresh: number;
  latEdgeWeight: number;
  latEdgeARef: number;
  jerkWeight: number;
  /** Scale-invariant jerk denominator: 1 / aRef^2 */
  jerkInvAScale2: number;
  regA: number;
  regAlpha: number;
  regZ: number;
  noSlowerThanNormalGuard: boolean;
}

/**
 * Exact match to Bordeaux's `App.jsx` `Max all` predicate:
 * `ceilings = robotLimitCeilings(planningRobotForPath(robot, path))`,
 * `available = FOLLOWABLE_LIMITS.filter(k => Number.isFinite(ceilings[k]))`,
 * `available.length >= 2 && available.every(k => followed.includes(k))`.
 */
export function detectIsMaxAll(pathDoc: PathDoc, robot: RobotConfig): boolean {
  const plannedRobot = planningRobotForPath(robot, pathDoc);
  const ceilings = robotLimitCeilings(plannedRobot);
  const available = FOLLOWABLE_LIMITS.filter((k) => Number.isFinite(ceilings[k]));
  const followed = pathDoc.constraints.followRobotMax ?? [];
  return available.length >= 2 && available.every((k) => followed.includes(k));
}

/**
 * Resolve driving style from explicit override or `"auto"`:
 * - Explicit `"balanced" | "fast" | "smooth"` is always preserved.
 * - `"auto"` (or omitted) resolves to `"fast"` in `"matched-choreo"` mode,
 *   `"smooth"` (`Smoothest`) at `Max all` in `"bordeaux"` mode, and `"balanced"` otherwise.
 */
export function resolveDrivingStyle(
  requested: GenerateDrivingStyle | undefined,
  pathDoc: PathDoc,
  robot: RobotConfig,
  physicsMode: GeneratePhysicsMode,
): { resolved: GenerateResolvedDrivingStyle; isMaxAll: boolean } {
  const isMaxAll = detectIsMaxAll(pathDoc, robot);
  if (requested === "balanced" || requested === "fast" || requested === "smooth") {
    return { resolved: requested, isMaxAll };
  }
  if (physicsMode === "matched-choreo") {
    return { resolved: "fast", isMaxAll };
  }
  return { resolved: isMaxAll ? "smooth" : "balanced", isMaxAll };
}

/** Resolve unified solver physics parameters for either Bordeaux physics or matched-choreo parity mode. */
export function resolvePhysics(
  pathDoc: PathDoc,
  robot: RobotConfig,
  physicsMode: GeneratePhysicsMode,
  drivingStyle: GenerateResolvedDrivingStyle,
  isMaxAll: boolean,
  overrides: GenerateDrivingStyleOverrides = {},
  matchedChoreo?: MatchedChoreoOverrides,
): ResolvedPhysics {
  const dm = robot.driveModel;
  if (!dm || !dm.massKg || !dm.moiKgM2 || !dm.wheelbaseM || !dm.trackwidthM) {
    throw new Error("Generate requires a complete swerve driveModel (massKg, moiKgM2, wheelbaseM, trackwidthM).");
  }
  const plannedRobot = planningRobotForPath(robot, pathDoc);
  const contacts = driveContacts(plannedRobot);
  if (contacts.length !== 4) {
    throw new Error(`Generate requires a 4-module swerve drivetrain (found ${contacts.length} drive contacts).`);
  }
  const modRobot: [number, number][] = contacts.map((c) => [c.x, c.y]);
  const basis = buildModuleBasis(modRobot);
  const physInput = physicalPlannerInput({ path: pathDoc, robot: plannedRobot });
  const hardLimits = robotHardLimits(physInput.robot);
  if (!hardLimits) {
    throw new Error("Generate could not resolve robotHardLimits for this robot.");
  }

  const mass = dm.massKg;
  const moi = dm.moiKgM2;
  const halfL = dm.wheelbaseM * 0.5;
  const halfW = dm.trackwidthM * 0.5;
  const rMod2 = halfL * halfL + halfW * halfW;
  const staticN = (mass * GRAVITY_MPS2) / 4;

  const isChoreo = physicsMode === "matched-choreo";
  const cgH = isChoreo ? 0 : resolveCgHeightM(dm).value;
  const hasLoadTransfer = !isChoreo && cgH > 0;
  const hasElectrical = !isChoreo && Boolean(hardLimits.electrical);

  let busModel: SharedBusModel | null = null;
  if (hasElectrical && plannedRobot.driveModel) {
    const resolvedElec = resolveElectricalDriveInputs(plannedRobot.driveModel);
    if (resolvedElec) {
      const ev = resolvedElec.values;
      const pm = plannedRobot.driveModel;
      const perContact = (pm.motorCount ?? 4) / 4;
      const rW = 12 / ev.motorStallCurrentA;
      const kt = pm.motorMaxTorqueNm! / ev.motorStallCurrentA;
      const kv = (pm.motorFreeRpm * 2 * Math.PI / 60) / (12 - ev.motorFreeCurrentA * rW);
      const wheelRadius = pm.wheelDiameterM / 2;
      const vUnloaded = ev.batteryVoltageV - ev.batteryResistanceOhm * peakMechanismCurrent(pm);
      if (kt > 0 && kv > 0 && wheelRadius > 0 && perContact > 0 && vUnloaded > 0) {
        busModel = {
          perContact,
          rW,
          cSp: pm.gearRatio / (wheelRadius * kv),
          cF: wheelRadius / (pm.gearRatio * ev.driveEfficiency * kt * perContact),
          iFree: ev.motorFreeCurrentA,
          rBat: ev.batteryResistanceOhm,
          vUnloaded,
          usableScale: 0.992 * (1 - Math.min(0.5, ev.controlReserve)),
          minBusV: minimumBusVoltage(plannedRobot),
        };
      }
    }
  }

  const cxM = modRobot.map(([mx]) => (hasLoadTransfer ? (cgH / (4 * halfL * staticN)) * (mx > 0 ? 1 : -1) : 0));
  const cyM = modRobot.map(([, my]) => (hasLoadTransfer ? (cgH / (4 * halfW * staticN)) * (my > 0 ? 1 : -1) : 0));

  const tractionScale = overrides.tractionScale ?? (drivingStyle === "smooth" && !isChoreo ? 0.85 : 1.0);
  const hullSafety = isChoreo ? 0.999 : 0.996;
  const rawFreeSpeed = isChoreo
    ? (matchedChoreo?.maxSpeedMps ?? Math.min(physInput.robot.maxSpeed, hardLimits.maxSpeedMps))
    : Math.min(physInput.robot.maxSpeed, hardLimits.maxSpeedMps);
  const vMax = rawFreeSpeed * (isChoreo ? 0.999 : 0.992);
  const rawFreeSpeedElec = hasElectrical ? rawFreeSpeed * 0.99 : rawFreeSpeed;

  const elecSafety = hasElectrical ? (busModel ? 0.985 : 0.935) : 0.955;
  const forceSafety = isChoreo ? 0.999 : 0.955 * tractionScale;

  let fMotorCap: number;
  let fTrac0: number;
  if (isChoreo) {
    const fWheel = matchedChoreo?.maxWheelForceN
      ?? Math.min(
        (hardLimits.motorAccelMps2 * mass) / 4,
        ((dm.wheelFrictionCoefficient ?? 1.2) * mass * GRAVITY_MPS2) / 4,
      );
    fMotorCap = fWheel * hullSafety;
    fTrac0 = fWheel * hullSafety;
  } else {
    const fMotorRaw = (Math.min(hardLimits.motorCapAccelMps2, hardLimits.brakingCapAccelMps2) * mass) / 4;
    fMotorCap = fMotorRaw * forceSafety * hullSafety;
    fTrac0 = (((dm.wheelFrictionCoefficient ?? 1.2) * mass * GRAVITY_MPS2) / 4) * forceSafety * hullSafety;
  }

  const fStallLine = ((hardLimits.motorAccelMps2 * mass) / 4) * elecSafety * hullSafety;
  const fMotorCapElec = ((hardLimits.motorCapAccelMps2 * mass) / 4) * elecSafety * hullSafety;
  const fBrakeCapElec = ((hardLimits.brakingCapAccelMps2 * mass) / 4) * elecSafety * hullSafety;
  const aMotorChassis = hardLimits.motorAccelMps2 * 0.985 * hullSafety;
  const fMaxBase = Math.min(fMotorCap, fTrac0);

  const nFlat = new Float64Array(40);
  for (let i = 0; i < 40; i += 1) nFlat[i] = basis.nFlatUnit[i] * fMaxBase;

  const c = physInput.path.constraints;
  const vLim = isChoreo ? vMax : Math.min(vMax, c.maxVel * 0.995);
  // Match Bordeaux's trajectoryValidation.ts (`chassisTractionConstraint(point, maxCentripetalAccel ?? accel)`)
  // and optimizationConstraints.ts, where maxCentripetalAccel bounds the total COM friction-circle acceleration.
  const cornerCeiling = c.maxCentripetalAccel ?? c.maxAccel;
  const aLim = isChoreo
    ? (4 * fMaxBase) / mass
    : cornerCeiling * 0.958 * tractionScale;
  const aTanPosLim = isChoreo ? (4 * fMaxBase) / mass : c.maxAccel * 0.985;
  const aTanNegLim = isChoreo ? (4 * fMaxBase) / mass : (c.maxDecel ?? c.maxAccel) * 0.985;
  const wLim = isChoreo
    ? vMax / Math.hypot(halfL, halfW)
    : Math.min(c.maxAngVel, hardLimits.maxAngularSpeedDegps) * DEG * 0.992;
  const alphaLim = isChoreo
    ? (4 * fMaxBase * Math.hypot(halfL, halfW)) / moi
    : Math.min(c.maxAngAccel, c.maxAngDecel || c.maxAngAccel, hardLimits.maxAngularAccelDegps2) * DEG * 0.94;

  const hardMaxJerkMps3 = !isChoreo && (c.maxJerk ?? 0) > 0 ? c.maxJerk! : 0;
  const hardMaxAngJerkRadps3 = !isChoreo && (c.maxAngJerk ?? 0) > 0 ? c.maxAngJerk! * DEG : 0;

  // Driving style defaults (scale-invariant jerk + lateral-only edge-time)
  let latEdgeThresh = 0.56;
  let latEdgeWeight = 0;
  let jerkWeight = 0;
  if (!isChoreo) {
    if (drivingStyle === "balanced") {
      latEdgeThresh = 0.56;
      latEdgeWeight = 9.0;
      jerkWeight = 0.0195;
    } else if (drivingStyle === "smooth") {
      latEdgeThresh = 0.50;
      latEdgeWeight = 14.0;
      jerkWeight = 0.035;
    } else if (drivingStyle === "fast") {
      jerkWeight = 0.0006;
    }
  }
  if (overrides.latEdgeThresh !== undefined) latEdgeThresh = overrides.latEdgeThresh;
  if (overrides.latEdgeWeight !== undefined) latEdgeWeight = overrides.latEdgeWeight;
  if (overrides.jerkWeight !== undefined) jerkWeight = overrides.jerkWeight;

  const latEdgeARef = Math.max(1.0, cornerCeiling);
  const jerkScaleA = Math.max(2.0, cornerCeiling);

  return {
    physicsMode,
    drivingStyle,
    isMaxAll,
    physInput,
    mass,
    moi,
    halfL,
    halfW,
    rMod2,
    modRobot,
    basis,
    nFlat,
    hasLoadTransfer,
    hasElectrical,
    busModel,
    cxM,
    cyM,
    vMax,
    rawFreeSpeed,
    rawFreeSpeedElec,
    fTrac0,
    invFTrac02: 1 / (fTrac0 * fTrac0),
    fMotorCap,
    invFMotor2: 1 / (fMotorCap * fMotorCap),
    fStallLine,
    fMotorCapElec,
    invFMotorCapElec2: 1 / (fMotorCapElec * fMotorCapElec),
    fBrakeCapElec,
    aMotorChassis,
    vLim,
    aLim,
    aTanPosLim,
    aTanNegLim,
    wLim,
    alphaLim,
    hardMaxJerkMps3,
    hardMaxAngJerkRadps3,
    latEdgeThresh,
    latEdgeWeight,
    latEdgeARef,
    jerkWeight,
    jerkInvAScale2: 1 / (jerkScaleA * jerkScaleA),
    regA: isChoreo ? 5e-7 : 2e-6,
    regAlpha: isChoreo ? 1e-7 : 2e-7,
    regZ: 1e-5,
    noSlowerThanNormalGuard:
      overrides.noSlowerThanNormalGuard ?? (!isChoreo && drivingStyle === "balanced"),
  };
}
