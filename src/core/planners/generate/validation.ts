import { planningRobotForPath } from "../../commandLoads";
import { robotFootprintVertices } from "../../agent/robotFootprint";
import { electricalConfigurationError } from "../../robotLimits";
import type { PathDoc, RobotConfig } from "../../types";
import { isSegmentExactStraight } from "./geometry";
import { footprintHalfDiameter, footprintInscribedRadius } from "./obstacles";
import type {
  AimPartAtPointRule,
  GenerateCurveSmoothing,
  GenerateFailureKind,
  GenerateOptions,
  GenerateRule,
  KeepInRegionRule,
  KeepPartNearPointRule,
  StayInLaneRule,
} from "./types";

export interface PreflightError {
  failureKind: GenerateFailureKind;
  reason: string;
  conflictSegment?: number;
  conflictWaypoint?: number;
}

export interface ValidatedRules {
  stayInLane: StayInLaneRule[];
  keepInRegion: KeepInRegionRule[];
  keepPartNearPoint: KeepPartNearPointRule[];
  aimPartAtPoint: AimPartAtPointRule[];
}

export const MIN_CURVED_DRAWN_LANE_M = 0.005;
export const MIN_CHORD_LANE_SPAN_M = 1e-6;
export const MAX_COLLOCATION_NODES = 1200;

const ALLOWED_OPTION_KEYS = new Set<string>([
  "physicsMode",
  "drivingStyle",
  "drivingStyleOverrides",
  "rules",
  "softGuide",
  "useDrawnGuess",
  "obstacles",
  "intervalsPerSegment",
  "respectRanges",
  "matchedChoreo",
  "freeWaypointPositions",
  "curveSmoothing",
  "previousSamples",
  "abortSignal",
  "onProgress",
]);

/**
 * Preflight validation for Generate inputs:
 * explicitly refuses unsupported drive types, segment types, dynamic loadBursts,
 * curved `StayInLane < 5 mm` (including literal `0`), unknown rules/options, degenerate
 * chord lanes, impossible regions, and non-finite/malformed inputs instead of throwing or solving wrongly.
 */
export function validateGeneratePreflight(
  pathDoc: PathDoc,
  robot: RobotConfig,
  rawOptions: GenerateOptions | undefined,
  curveSmoothing: GenerateCurveSmoothing,
): { error?: PreflightError; rules: ValidatedRules } {
  const emptyRules: ValidatedRules = {
    stayInLane: [],
    keepInRegion: [],
    keepPartNearPoint: [],
    aimPartAtPoint: [],
  };

  if (rawOptions !== undefined && (!rawOptions || typeof rawOptions !== "object" || Array.isArray(rawOptions))) {
    return { error: { failureKind: "unsupported", reason: "options must be a plain object." }, rules: emptyRules };
  }
  const options: GenerateOptions = rawOptions ?? {};

  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTION_KEYS.has(key) && (options as Record<string, unknown>)[key] !== undefined) {
      return {
        error: { failureKind: "unsupported", reason: `Unsupported Generate option "${key}".` },
        rules: emptyRules,
      };
    }
  }

  if (options.onProgress !== undefined && typeof options.onProgress !== "function") {
    return { error: { failureKind: "unsupported", reason: "options.onProgress must be a function." }, rules: emptyRules };
  }
  if (options.abortSignal?.aborted) {
    return { error: { failureKind: "cancelled", reason: "Generate was cancelled before starting." }, rules: emptyRules };
  }

  // Validate runtime option enums, shapes, and resource bounds before any computation or allocation
  if (
    options.physicsMode !== undefined
    && options.physicsMode !== "bordeaux"
    && options.physicsMode !== "matched-choreo"
  ) {
    return {
      error: {
        failureKind: "unsupported",
        reason: `Unsupported physicsMode "${String(options.physicsMode)}" (expected "bordeaux" or "matched-choreo").`,
      },
      rules: emptyRules,
    };
  }
  if (
    options.drivingStyle !== undefined
    && options.drivingStyle !== "auto"
    && options.drivingStyle !== "balanced"
    && options.drivingStyle !== "fast"
    && options.drivingStyle !== "smooth"
  ) {
    return {
      error: {
        failureKind: "unsupported",
        reason: `Unsupported drivingStyle "${String(options.drivingStyle)}".`,
      },
      rules: emptyRules,
    };
  }
  if (curveSmoothing !== "legacy" && curveSmoothing !== "bounded-g2") {
    return {
      error: {
        failureKind: "unsupported",
        reason: `Unsupported curveSmoothing "${String(curveSmoothing)}".`,
      },
      rules: emptyRules,
    };
  }
  if (options.rules !== undefined && !Array.isArray(options.rules)) {
    return {
      error: { failureKind: "unsupported", reason: "options.rules must be an array." },
      rules: emptyRules,
    };
  }
  if (options.softGuide !== undefined && options.softGuide !== null) {
    const sg = options.softGuide;
    if (typeof sg !== "object") {
      return { error: { failureKind: "unsupported", reason: "options.softGuide must be an object or null." }, rules: emptyRules };
    }
    if (sg.weight !== undefined && (!Number.isFinite(sg.weight) || sg.weight < 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "softGuide.weight must be a finite non-negative number." }, rules: emptyRules };
    }
    if (sg.huberDelta !== undefined && sg.huberDelta !== Number.POSITIVE_INFINITY && (!Number.isFinite(sg.huberDelta) || sg.huberDelta <= 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "softGuide.huberDelta must be positive (or Infinity)." }, rules: emptyRules };
    }
    if (sg.scaleMode !== undefined && sg.scaleMode !== "blend" && sg.scaleMode !== "leg") {
      return { error: { failureKind: "unsupported", reason: `Unsupported softGuide.scaleMode "${String(sg.scaleMode)}".` }, rules: emptyRules };
    }
  }
  if (options.obstacles !== undefined) {
    const obs = options.obstacles;
    if (!obs || typeof obs !== "object") {
      return { error: { failureKind: "unsupported", reason: "options.obstacles must be an object." }, rules: emptyRules };
    }
    if (obs.clearanceMarginM !== undefined && (!Number.isFinite(obs.clearanceMarginM) || obs.clearanceMarginM < 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "obstacles.clearanceMarginM must be finite and >= 0." }, rules: emptyRules };
    }
    if (obs.extraBoxes !== undefined) {
      if (!Array.isArray(obs.extraBoxes)) {
        return { error: { failureKind: "unsupported", reason: "obstacles.extraBoxes must be an array." }, rules: emptyRules };
      }
      for (let bi = 0; bi < obs.extraBoxes.length; bi += 1) {
        const b = obs.extraBoxes[bi];
        if (
          !b
          || !Number.isFinite(b.xMin) || !Number.isFinite(b.xMax)
          || !Number.isFinite(b.yMin) || !Number.isFinite(b.yMax)
          || b.xMin >= b.xMax || b.yMin >= b.yMax
        ) {
          return {
            error: { failureKind: "infeasible-rules", reason: `obstacles.extraBoxes[${bi}] must have finite bounds with xMin < xMax and yMin < yMax.` },
            rules: emptyRules,
          };
        }
      }
    }
  }
  if (options.drivingStyleOverrides !== undefined) {
    const ov = options.drivingStyleOverrides;
    if (!ov || typeof ov !== "object") {
      return { error: { failureKind: "unsupported", reason: "options.drivingStyleOverrides must be an object." }, rules: emptyRules };
    }
    if (ov.latEdgeThresh !== undefined && (!Number.isFinite(ov.latEdgeThresh) || ov.latEdgeThresh < 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "drivingStyleOverrides.latEdgeThresh must be finite and >= 0." }, rules: emptyRules };
    }
    if (ov.latEdgeWeight !== undefined && (!Number.isFinite(ov.latEdgeWeight) || ov.latEdgeWeight < 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "drivingStyleOverrides.latEdgeWeight must be finite and >= 0." }, rules: emptyRules };
    }
    if (ov.jerkWeight !== undefined && (!Number.isFinite(ov.jerkWeight) || ov.jerkWeight < 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "drivingStyleOverrides.jerkWeight must be finite and >= 0." }, rules: emptyRules };
    }
    if (ov.tractionScale !== undefined && (!Number.isFinite(ov.tractionScale) || ov.tractionScale <= 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "drivingStyleOverrides.tractionScale must be finite and > 0." }, rules: emptyRules };
    }
  }
  if (options.matchedChoreo !== undefined) {
    const mc = options.matchedChoreo;
    if (!mc || typeof mc !== "object") {
      return { error: { failureKind: "unsupported", reason: "options.matchedChoreo must be an object." }, rules: emptyRules };
    }
    if (mc.maxSpeedMps !== undefined && (!Number.isFinite(mc.maxSpeedMps) || mc.maxSpeedMps <= 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "matchedChoreo.maxSpeedMps must be finite and > 0." }, rules: emptyRules };
    }
    if (mc.maxWheelForceN !== undefined && (!Number.isFinite(mc.maxWheelForceN) || mc.maxWheelForceN <= 0)) {
      return { error: { failureKind: "infeasible-rules", reason: "matchedChoreo.maxWheelForceN must be finite and > 0." }, rules: emptyRules };
    }
  }

  if (options.previousSamples !== undefined) {
    if (!Array.isArray(options.previousSamples)) {
      return { error: { failureKind: "unsupported", reason: "options.previousSamples must be an array of { x, y } samples." }, rules: emptyRules };
    }
    for (let pi = 0; pi < options.previousSamples.length; pi += 1) {
      const ps = options.previousSamples[pi];
      if (!ps || typeof ps !== "object" || !Number.isFinite(ps.x) || !Number.isFinite(ps.y)) {
        return {
          error: { failureKind: "infeasible-rules", reason: `options.previousSamples[${pi}] must be an object with finite x and y.` },
          rules: emptyRules,
        };
      }
    }
  }

  if (!robot || typeof robot !== "object" || robot.drive !== "swerve") {
    return {
      error: {
        failureKind: "unsupported",
        reason: "Generate supports swerve robots only (tank drive stays on Normal planning and Optimize).",
      },
      rules: emptyRules,
    };
  }

  if (!Number.isFinite(robot.l) || robot.l <= 0 || !Number.isFinite(robot.w) || robot.w <= 0 || !Number.isFinite(robot.maxSpeed) || robot.maxSpeed <= 0) {
    return {
      error: { failureKind: "infeasible-rules", reason: "Robot length, width, and maxSpeed must be finite positive numbers." },
      rules: emptyRules,
    };
  }
  if (robot.heightM !== undefined && (!Number.isFinite(robot.heightM) || robot.heightM <= 0)) {
    return {
      error: { failureKind: "infeasible-rules", reason: "Robot heightM must be finite and > 0 (or omitted when unknown)." },
      rules: emptyRules,
    };
  }
  if (robot.footprint !== undefined) {
    if (
      !robot.footprint
      || typeof robot.footprint !== "object"
      || robot.footprint.kind !== "polygon"
      || !Array.isArray(robot.footprint.verticesM)
      || robot.footprint.verticesM.length < 3
    ) {
      return {
        error: {
          failureKind: "infeasible-rules",
          reason: 'Robot custom footprint must be { kind: "polygon", verticesM } with at least 3 finite vertices.',
        },
        rules: emptyRules,
      };
    }
    for (let vi = 0; vi < robot.footprint.verticesM.length; vi += 1) {
      const v = robot.footprint.verticesM[vi];
      if (!v || typeof v !== "object" || !Number.isFinite(v.x) || !Number.isFinite(v.y)) {
        return {
          error: { failureKind: "infeasible-rules", reason: `Robot footprint vertex #${vi + 1} must have finite x and y.` },
          rules: emptyRules,
        };
      }
    }
  }
  if (robot.driveModel !== undefined && robot.driveModel !== null) {
    if (typeof robot.driveModel !== "object") {
      return {
        error: { failureKind: "unsupported", reason: "robot.driveModel must be an object." },
        rules: emptyRules,
      };
    }
    const dm = robot.driveModel;
    const numericDriveFields: Array<[string, unknown]> = [
      ["motorFreeRpm", dm.motorFreeRpm],
      ["motorMaxTorqueNm", dm.motorMaxTorqueNm],
      ["motorCount", dm.motorCount],
      ["gearRatio", dm.gearRatio],
      ["wheelDiameterM", dm.wheelDiameterM],
      ["massKg", dm.massKg],
      ["moiKgM2", dm.moiKgM2],
      ["wheelbaseM", dm.wheelbaseM],
      ["trackwidthM", dm.trackwidthM],
      ["wheelFrictionCoefficient", dm.wheelFrictionCoefficient],
      ["cgHeightM", dm.cgHeightM],
      ["motorStallCurrentA", dm.motorStallCurrentA],
      ["motorFreeCurrentA", dm.motorFreeCurrentA],
      ["driveCurrentLimitA", dm.driveCurrentLimitA],
      ["batteryVoltageV", dm.batteryVoltageV],
      ["batteryResistanceOhm", dm.batteryResistanceOhm],
      ["otherLoadA", dm.otherLoadA],
      ["driveEfficiency", dm.driveEfficiency],
      ["controlReserve", dm.controlReserve],
      ["minimumBusVoltageV", dm.minimumBusVoltageV],
    ];
    for (const [field, val] of numericDriveFields) {
      if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val))) {
        return {
          error: { failureKind: "infeasible-rules", reason: `robot.driveModel.${field} must be a finite number.` },
          rules: emptyRules,
        };
      }
    }
  }

  if (!pathDoc || typeof pathDoc !== "object" || !Array.isArray(pathDoc.waypoints) || pathDoc.waypoints.length < 2) {
    return {
      error: { failureKind: "unsupported", reason: "Path requires at least 2 waypoints." },
      rules: emptyRules,
    };
  }

  const wps = pathDoc.waypoints;
  const segCount = wps.length - 1;

  if (options.intervalsPerSegment !== undefined) {
    const ips = options.intervalsPerSegment;
    if (!Number.isInteger(ips) || ips < 2 || ips > MAX_COLLOCATION_NODES) {
      return {
        error: {
          failureKind: "unsupported",
          reason: `intervalsPerSegment must be an integer in [2, ${MAX_COLLOCATION_NODES}] (got ${String(ips)}).`,
        },
        rules: emptyRules,
      };
    }
    if (segCount * ips + 1 > MAX_COLLOCATION_NODES) {
      return {
        error: {
          failureKind: "unsupported",
          reason: `Requested ${segCount} segments x ${ips} intervalsPerSegment exceeds the ${MAX_COLLOCATION_NODES}-node limit.`,
        },
        rules: emptyRules,
      };
    }
  }

  const freePositions = new Set<number>();
  if (options.freeWaypointPositions !== undefined) {
    if (!Array.isArray(options.freeWaypointPositions)) {
      return {
        error: { failureKind: "unsupported", reason: "options.freeWaypointPositions must be an array of waypoint indices." },
        rules: emptyRules,
      };
    }
    for (const idx of options.freeWaypointPositions) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= wps.length) {
        return {
          error: {
            failureKind: "infeasible-rules",
            reason: `freeWaypointPositions contains invalid waypoint index ${String(idx)}.`,
          },
          rules: emptyRules,
        };
      }
      freePositions.add(idx);
    }
  }

  if (
    pathDoc.headingMode !== undefined
    && pathDoc.headingMode !== "manual"
    && pathDoc.headingMode !== "tangent"
    && pathDoc.headingMode !== "targets"
  ) {
    return {
      error: {
        failureKind: "unsupported",
        reason: `Path uses unsupported headingMode "${String(pathDoc.headingMode)}".`,
      },
      rules: emptyRules,
    };
  }

  // Reject malformed or active time-varying loadBursts explicitly rather than crashing or silently dropping them
  if (robot.driveModel?.loadBursts !== undefined) {
    if (!Array.isArray(robot.driveModel.loadBursts)) {
      return {
        error: { failureKind: "unsupported", reason: "robot.driveModel.loadBursts must be an array." },
        rules: emptyRules,
      };
    }
    for (let bi = 0; bi < robot.driveModel.loadBursts.length; bi += 1) {
      const b = robot.driveModel.loadBursts[bi];
      if (!b || typeof b !== "object" || !Number.isFinite(b.currentA) || !Number.isFinite(b.startTimeS) || !Number.isFinite(b.endTimeS)) {
        return {
          error: { failureKind: "infeasible-rules", reason: `robot.driveModel.loadBursts[${bi}] is malformed or has non-finite fields.` },
          rules: emptyRules,
        };
      }
      if (b.currentA > 0 && b.endTimeS > b.startTimeS) {
        return {
          error: {
            failureKind: "unsupported",
            reason: "Generate does not yet support time-varying driveModel.loadBursts; move steady loads to command power estimates or otherLoadA.",
          },
          rules: emptyRules,
        };
      }
    }
  }

  // Validate waypoint objects, finiteness, handles, segment types, and stationary action fields
  for (let w = 0; w < wps.length; w += 1) {
    const wp = wps[w];
    if (!wp || typeof wp !== "object") {
      return {
        error: {
          failureKind: "infeasible-rules",
          reason: `Waypoint ${w + 1} is malformed.`,
          conflictWaypoint: w,
        },
        rules: emptyRules,
      };
    }
    if (!Number.isFinite(wp.x) || !Number.isFinite(wp.y) || !Number.isFinite(wp.theta)) {
      return {
        error: {
          failureKind: "infeasible-rules",
          reason: `Waypoint ${w + 1} has non-finite position or heading.`,
          conflictWaypoint: w,
        },
        rules: emptyRules,
      };
    }
    if (!wp.prevC || typeof wp.prevC !== "object" || !Number.isFinite(wp.prevC.x) || !Number.isFinite(wp.prevC.y)) {
      return {
        error: { failureKind: "infeasible-rules", reason: `Waypoint ${w + 1} has malformed prevC handle.`, conflictWaypoint: w },
        rules: emptyRules,
      };
    }
    if (!wp.nextC || typeof wp.nextC !== "object" || !Number.isFinite(wp.nextC.x) || !Number.isFinite(wp.nextC.y)) {
      return {
        error: { failureKind: "infeasible-rules", reason: `Waypoint ${w + 1} has malformed nextC handle.`, conflictWaypoint: w },
        rules: emptyRules,
      };
    }
    if (w < segCount) {
      const st = wp.segType ?? "bezier";
      if (st === "arc" || st === "clothoid") {
        return {
          error: {
            failureKind: "unsupported",
            reason: `Segment ${w + 1} uses "${st}" geometry; Generate currently supports bezier and line segments only.`,
            conflictSegment: w,
          },
          rules: emptyRules,
        };
      }
      if (st !== "bezier" && st !== "line") {
        return {
          error: {
            failureKind: "unsupported",
            reason: `Segment ${w + 1} uses unsupported segment type "${String(st)}".`,
            conflictSegment: w,
          },
          rules: emptyRules,
        };
      }
      if (
        wp.segmentHeadingMode !== undefined
        && wp.segmentHeadingMode !== "manual"
        && wp.segmentHeadingMode !== "tangent"
        && wp.segmentHeadingMode !== "targets"
        && wp.segmentHeadingMode !== "lookAt"
      ) {
        return {
          error: {
            failureKind: "unsupported",
            reason: `Segment ${w + 1} uses unsupported segmentHeadingMode "${String(wp.segmentHeadingMode)}".`,
            conflictSegment: w,
          },
          rules: emptyRules,
        };
      }
      if (wp.segmentHeadingMode === "lookAt") {
        if (!wp.segmentLookAt || !Number.isFinite(wp.segmentLookAt.x) || !Number.isFinite(wp.segmentLookAt.y)) {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `Segment ${w + 1} uses lookAt heading mode without a finite segmentLookAt target point.`,
              conflictSegment: w,
            },
            rules: emptyRules,
          };
        }
      }
    }
    if (wp.wait !== undefined && (!Number.isFinite(wp.wait) || wp.wait < 0)) {
      return {
        error: {
          failureKind: "infeasible-rules",
          reason: `Waypoint ${w + 1} has an invalid wait duration.`,
          conflictWaypoint: w,
        },
        rules: emptyRules,
      };
    }
    if ((wp.wait ?? 0) > 0 && !wp.stop) {
      return {
        error: {
          failureKind: "infeasible-rules",
          reason: `Waypoint ${w + 1} wait requires a stopped waypoint (stop: true).`,
          conflictWaypoint: w,
        },
        rules: emptyRules,
      };
    }
    if (wp.rotationDirection !== undefined && wp.rotationDirection !== "shortest" && wp.rotationDirection !== "cw" && wp.rotationDirection !== "ccw") {
      return {
        error: {
          failureKind: "unsupported",
          reason: `Waypoint ${w + 1} uses unsupported rotationDirection "${String(wp.rotationDirection)}".`,
          conflictWaypoint: w,
        },
        rules: emptyRules,
      };
    }
    if (wp.turnInPlace !== undefined) {
      if (!wp.turnInPlace || typeof wp.turnInPlace !== "object" || !Number.isFinite(wp.turnInPlace.headingDeg)) {
        return {
          error: {
            failureKind: "infeasible-rules",
            reason: `Waypoint ${w + 1} turnInPlace heading must be finite.`,
            conflictWaypoint: w,
          },
          rules: emptyRules,
        };
      }
      if (
        wp.turnInPlace.direction !== undefined
        && wp.turnInPlace.direction !== "shortest"
        && wp.turnInPlace.direction !== "clockwise"
        && wp.turnInPlace.direction !== "counterclockwise"
      ) {
        return {
          error: {
            failureKind: "unsupported",
            reason: `Waypoint ${w + 1} turnInPlace uses unsupported direction "${String(wp.turnInPlace.direction)}".`,
            conflictWaypoint: w,
          },
          rules: emptyRules,
        };
      }
    }
    if (wp.jiggle !== undefined) {
      const jg = wp.jiggle;
      if (!jg || typeof jg !== "object") {
        return {
          error: { failureKind: "infeasible-rules", reason: `Waypoint ${w + 1} jiggle configuration is malformed.`, conflictWaypoint: w },
          rules: emptyRules,
        };
      }
      const strokes = Number(jg.strokes);
      if (
        !(Number(jg.distanceM) >= 0.03)
        || !(Number(jg.distanceM) <= 1.5)
        || !(Number(jg.strokeTimeS) >= 0.08)
        || !(Number(jg.strokeTimeS) <= 5.0)
        || !Number.isInteger(strokes)
        || strokes < 2
        || strokes > 12
        || !Number.isFinite(jg.startDeg)
        || !Number.isFinite(jg.stepDeg)
      ) {
        return {
          error: {
            failureKind: "infeasible-rules",
            reason: `Waypoint ${w + 1} jiggle parameters are invalid (requires distanceM in [0.03, 1.5], integer strokes in 2..12, strokeTimeS in [0.08, 5]).`,
            conflictWaypoint: w,
          },
          rules: emptyRules,
        };
      }
      const seenDirs = new Set<number>();
      for (let st = 0; st < strokes; st += 1) {
        const rel = jg.startDeg + jg.stepDeg * st;
        const key = Math.round((((rel % 360) + 360) % 360) * 1000) / 1000;
        if (seenDirs.has(key)) {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `Waypoint ${w + 1} jiggle directions must be unique.`,
              conflictWaypoint: w,
            },
            rules: emptyRules,
          };
        }
        seenDirs.add(key);
      }
    }
  }

  // Validate constraints (must be finite and positive, rejecting Infinity and NaN)
  const isFinitePos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  const c = pathDoc.constraints;
  if (
    !c
    || !isFinitePos(c.maxVel)
    || !isFinitePos(c.maxAccel)
    || !isFinitePos(c.maxDecel)
    || !isFinitePos(c.maxAngVel)
    || !isFinitePos(c.maxAngAccel)
    || (c.maxCentripetalAccel !== undefined && !isFinitePos(c.maxCentripetalAccel))
    || (c.maxAngDecel !== undefined && !isFinitePos(c.maxAngDecel))
    || (c.maxJerk !== undefined && (!Number.isFinite(c.maxJerk) || c.maxJerk < 0))
    || (c.maxAngJerk !== undefined && (!Number.isFinite(c.maxAngJerk) || c.maxAngJerk < 0))
  ) {
    return {
      error: { failureKind: "infeasible-rules", reason: "Path constraints must be finite positive limits." },
      rules: emptyRules,
    };
  }
  if (!Number.isFinite(pathDoc.startVel) || pathDoc.startVel < 0 || !Number.isFinite(pathDoc.goalVel) || pathDoc.goalVel < 0) {
    return {
      error: { failureKind: "infeasible-rules", reason: "Path startVel and goalVel must be finite non-negative numbers." },
      rules: emptyRules,
    };
  }

  // Validate ranges (anchor coordinates, waypoint indices, and limits)
  if (pathDoc.ranges !== undefined && !Array.isArray(pathDoc.ranges)) {
    return { error: { failureKind: "unsupported", reason: "path.ranges must be an array." }, rules: emptyRules };
  }
  for (let ri = 0; ri < (pathDoc.ranges ?? []).length; ri += 1) {
    const rg = pathDoc.ranges[ri];
    if (!rg || typeof rg !== "object") {
      return { error: { failureKind: "unsupported", reason: `Constraint range #${ri + 1} is malformed.` }, rules: emptyRules };
    }
    if (rg.anchor !== "param" && rg.anchor !== "dist" && rg.anchor !== "wp") {
      return {
        error: { failureKind: "unsupported", reason: `Constraint range #${ri + 1} uses unsupported anchor "${String(rg.anchor)}".` },
        rules: emptyRules,
      };
    }
    if (rg.anchor === "param") {
      if (!Number.isFinite(rg.f0) || rg.f0 < 0 || rg.f0 > 1 || !Number.isFinite(rg.f1) || rg.f1 < 0 || rg.f1 > 1) {
        return { error: { failureKind: "infeasible-rules", reason: `Constraint range #${ri + 1} has invalid param fractions.` }, rules: emptyRules };
      }
    } else if (rg.anchor === "dist") {
      const ok0 = rg.d0 !== undefined ? (Number.isFinite(rg.d0) && rg.d0 >= 0) : (Number.isFinite(rg.f0) && rg.f0 >= 0 && rg.f0 <= 1);
      const ok1 = rg.d1 !== undefined ? (Number.isFinite(rg.d1) && rg.d1 >= 0) : (Number.isFinite(rg.f1) && rg.f1 >= 0 && rg.f1 <= 1);
      if (!ok0 || !ok1) {
        return { error: { failureKind: "infeasible-rules", reason: `Constraint range #${ri + 1} has invalid dist bounds.` }, rules: emptyRules };
      }
    } else {
      if (rg.w0 !== undefined && (!Number.isInteger(rg.w0) || rg.w0 < 0 || rg.w0 >= wps.length)) {
        return { error: { failureKind: "infeasible-rules", reason: `Constraint range #${ri + 1} has invalid start waypoint index w0.` }, rules: emptyRules };
      }
      if (rg.w1 !== undefined && (!Number.isInteger(rg.w1) || rg.w1 < 0 || rg.w1 >= wps.length)) {
        return { error: { failureKind: "infeasible-rules", reason: `Constraint range #${ri + 1} has invalid end waypoint index w1.` }, rules: emptyRules };
      }
      if (rg.t0 !== undefined && rg.t0 !== null && (!Number.isFinite(rg.t0) || rg.t0 < 0 || rg.t0 > 1 || (rg.w0 ?? 0) >= segCount)) {
        return { error: { failureKind: "infeasible-rules", reason: `Constraint range #${ri + 1} has invalid local fraction t0.` }, rules: emptyRules };
      }
      if (rg.t1 !== undefined && rg.t1 !== null && (!Number.isFinite(rg.t1) || rg.t1 < 0 || rg.t1 > 1 || (rg.w1 ?? segCount) >= segCount)) {
        return { error: { failureKind: "infeasible-rules", reason: `Constraint range #${ri + 1} has invalid local fraction t1.` }, rules: emptyRules };
      }
    }
    const checkPosOpt = (v: number | undefined, label: string) =>
      v !== undefined && (!Number.isFinite(v) || v <= 0) ? label : null;
    const bad = checkPosOpt(rg.maxVel, "maxVel")
      ?? checkPosOpt(rg.maxAccel, "maxAccel")
      ?? checkPosOpt(rg.maxDecel, "maxDecel")
      ?? checkPosOpt(rg.maxAngVel, "maxAngVel")
      ?? checkPosOpt(rg.maxAngAccel, "maxAngAccel");
    if (bad) {
      return {
        error: { failureKind: "infeasible-rules", reason: `Constraint range #${ri + 1} has non-positive or non-finite ${bad}.` },
        rules: emptyRules,
      };
    }
  }

  // Validate rotation targets (anchor coordinates, waypoint indices, heading, direction)
  if (pathDoc.targets !== undefined && !Array.isArray(pathDoc.targets)) {
    return { error: { failureKind: "unsupported", reason: "path.targets must be an array." }, rules: emptyRules };
  }
  for (let ti = 0; ti < (pathDoc.targets ?? []).length; ti += 1) {
    const tgt = pathDoc.targets[ti];
    if (!tgt || typeof tgt !== "object" || !Number.isFinite(tgt.deg)) {
      return {
        error: { failureKind: "infeasible-rules", reason: `Rotation target #${ti + 1} has non-finite heading.` },
        rules: emptyRules,
      };
    }
    if (tgt.anchor !== undefined && tgt.anchor !== "param" && tgt.anchor !== "dist" && tgt.anchor !== "wp") {
      return {
        error: { failureKind: "unsupported", reason: `Rotation target #${ti + 1} uses unsupported anchor "${String(tgt.anchor)}".` },
        rules: emptyRules,
      };
    }
    if (
      tgt.rotationDirection !== undefined
      && tgt.rotationDirection !== "shortest"
      && tgt.rotationDirection !== "cw"
      && tgt.rotationDirection !== "ccw"
    ) {
      return {
        error: { failureKind: "unsupported", reason: `Rotation target #${ti + 1} uses unsupported rotationDirection "${String(tgt.rotationDirection)}".` },
        rules: emptyRules,
      };
    }
    if (tgt.anchor === "wp") {
      if (!Number.isInteger(tgt.w) || (tgt.w as number) < 0 || (tgt.w as number) >= wps.length) {
        return {
          error: { failureKind: "infeasible-rules", reason: `Rotation target #${ti + 1} has invalid waypoint index w (${String(tgt.w)}).` },
          rules: emptyRules,
        };
      }
      if (tgt.t !== undefined && tgt.t !== null && (!Number.isFinite(tgt.t) || tgt.t < 0 || tgt.t > 1 || (tgt.w as number) >= segCount)) {
        return {
          error: { failureKind: "infeasible-rules", reason: `Rotation target #${ti + 1} has invalid local fraction t (${String(tgt.t)}).` },
          rules: emptyRules,
        };
      }
    } else if (tgt.anchor === "dist") {
      const okDist = tgt.d !== undefined ? (Number.isFinite(tgt.d) && tgt.d >= 0) : (Number.isFinite(tgt.f) && tgt.f >= 0 && tgt.f <= 1);
      if (!okDist) {
        return {
          error: { failureKind: "infeasible-rules", reason: `Rotation target #${ti + 1} has invalid dist anchor coordinate.` },
          rules: emptyRules,
        };
      }
    } else {
      if (!Number.isFinite(tgt.f) || tgt.f < 0 || tgt.f > 1) {
        return {
          error: { failureKind: "infeasible-rules", reason: `Rotation target #${ti + 1} has invalid param fraction f (${String(tgt.f)}).` },
          rules: emptyRules,
        };
      }
    }
  }

  // Validate event markers (anchor type and finite coordinates)
  if (pathDoc.markers !== undefined && !Array.isArray(pathDoc.markers)) {
    return { error: { failureKind: "unsupported", reason: "path.markers must be an array." }, rules: emptyRules };
  }
  for (let mi = 0; mi < (pathDoc.markers ?? []).length; mi += 1) {
    const mk = pathDoc.markers[mi];
    if (!mk || typeof mk !== "object") {
      return { error: { failureKind: "unsupported", reason: `Marker #${mi + 1} is malformed.` }, rules: emptyRules };
    }
    if (mk.anchor !== undefined && mk.anchor !== "param" && mk.anchor !== "dist") {
      return {
        error: { failureKind: "unsupported", reason: `Marker #${mi + 1} uses unsupported anchor "${String(mk.anchor)}".` },
        rules: emptyRules,
      };
    }
    if (mk.anchor === "dist") {
      const okDist = mk.d !== undefined ? (Number.isFinite(mk.d) && mk.d >= 0) : (Number.isFinite(mk.f) && mk.f >= 0 && mk.f <= 1);
      if (!okDist) {
        return {
          error: { failureKind: "infeasible-rules", reason: `Marker #${mi + 1} has invalid dist coordinate.` },
          rules: emptyRules,
        };
      }
    } else if (!Number.isFinite(mk.f) || mk.f < 0 || mk.f > 1) {
      return {
        error: { failureKind: "infeasible-rules", reason: `Marker #${mi + 1} has invalid fraction f (${String(mk.f)}).` },
        rules: emptyRules,
      };
    }
  }

  // Electrical feasibility check (after path ranges/targets/markers have been structurally validated)
  const plannedRobot = planningRobotForPath(robot, pathDoc);
  const elecErr = electricalConfigurationError(plannedRobot);
  if (elecErr) {
    return {
      error: { failureKind: "infeasible-rules", reason: elecErr },
      rules: emptyRules,
    };
  }

  // Validate explicit rules (never drop unknown rules silently)
  const rules: ValidatedRules = {
    stayInLane: [],
    keepInRegion: [],
    keepPartNearPoint: [],
    aimPartAtPoint: [],
  };
  const footVerts = robotFootprintVertices(robot);
  const rInscribed = footprintInscribedRadius(footVerts);
  const rHalfDiag = footprintHalfDiameter(footVerts);
  const rawRules: readonly unknown[] = options.rules ?? [];

  for (let idx = 0; idx < rawRules.length; idx += 1) {
    const rule = rawRules[idx] as (Partial<GenerateRule> & Record<string, unknown>) | null | undefined;
    if (!rule || typeof rule !== "object" || typeof rule.kind !== "string") {
      return {
        error: { failureKind: "unsupported", reason: `Rule #${idx + 1} is malformed or missing a rule kind.` },
        rules: emptyRules,
      };
    }
    switch (rule.kind) {
      case "stayInLane": {
        const sr = rule as StayInLaneRule;
        if (sr.reference !== "drawn" && sr.reference !== "chord") {
          return {
            error: {
              failureKind: "unsupported",
              reason: `StayInLane rule #${idx + 1} uses unsupported reference "${String(sr.reference)}".`,
            },
            rules: emptyRules,
          };
        }
        if (
          !Number.isInteger(sr.startWaypoint)
          || !Number.isInteger(sr.endWaypoint)
          || sr.startWaypoint < 0
          || sr.endWaypoint >= wps.length
          || sr.startWaypoint >= sr.endWaypoint
        ) {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `StayInLane rule "${sr.label ?? `#${idx + 1}`}" has invalid waypoint span [${sr.startWaypoint}, ${sr.endWaypoint}].`,
            },
            rules: emptyRules,
          };
        }
        if (!Number.isFinite(sr.maxDistanceM) || sr.maxDistanceM < 0) {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `StayInLane rule "${sr.label ?? `#${idx + 1}`}" requires finite maxDistanceM >= 0.`,
            },
            rules: emptyRules,
          };
        }
        if (sr.reference === "chord") {
          const a = wps[sr.startWaypoint];
          const b = wps[sr.endWaypoint];
          const chordLen = Math.hypot(b.x - a.x, b.y - a.y);
          if (chordLen < MIN_CHORD_LANE_SPAN_M) {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `Chord StayInLane rule "${sr.label ?? `#${idx + 1}`}" has coincident start and end waypoints (< 1e-6 m).`,
                conflictSegment: sr.startWaypoint,
              },
              rules: emptyRules,
            };
          }
          // Reject fixed interior waypoints that lie outside the chord lane
          const nx = -(b.y - a.y) / chordLen;
          const ny = (b.x - a.x) / chordLen;
          for (let w = sr.startWaypoint + 1; w < sr.endWaypoint; w += 1) {
            if (freePositions.has(w)) continue;
            const dPerp = Math.abs((wps[w].x - a.x) * nx + (wps[w].y - a.y) * ny);
            if (dPerp > sr.maxDistanceM + 1e-6) {
              return {
                error: {
                  failureKind: "infeasible-rules",
                  reason: `Fixed Waypoint ${w + 1} lies ${(dPerp * 1000).toFixed(2)} mm outside chord StayInLane "${sr.label ?? `#${idx + 1}`}" (limit ${(sr.maxDistanceM * 1000).toFixed(2)} mm).`,
                  conflictSegment: sr.startWaypoint,
                  conflictWaypoint: w,
                },
                rules: emptyRules,
              };
            }
          }
        } else {
          // reference === "drawn"
          if (sr.maxDistanceM < MIN_CURVED_DRAWN_LANE_M) {
            for (let s = sr.startWaypoint; s < sr.endWaypoint; s += 1) {
              if (!isSegmentExactStraight(wps, s, curveSmoothing)) {
                return {
                  error: {
                    failureKind: "unsupported",
                    reason: `StayInLane on drawn curves requires maxDistanceM >= 5 mm (segment ${s + 1} is curved; 0 cm drawn lane is supported only on straight segments).`,
                    conflictSegment: s,
                  },
                  rules: emptyRules,
                };
              }
            }
          }
        }
        rules.stayInLane.push(sr);
        break;
      }

      case "keepInRegion": {
        const kr = rule as KeepInRegionRule;
        const endWp = kr.endWaypoint ?? kr.startWaypoint;
        if (
          !Number.isInteger(kr.startWaypoint)
          || !Number.isInteger(endWp)
          || kr.startWaypoint < 0
          || endWp >= wps.length
          || kr.startWaypoint > endWp
        ) {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `KeepInRegion rule "${kr.label ?? `#${idx + 1}`}" has invalid waypoint span [${kr.startWaypoint}, ${endWp}].`,
            },
            rules: emptyRules,
          };
        }
        const sh = kr.shape;
        if (!sh || (sh.kind !== "circle" && sh.kind !== "rect")) {
          return {
            error: {
              failureKind: "unsupported",
              reason: `KeepInRegion rule "${kr.label ?? `#${idx + 1}`}" uses unsupported shape "${String((sh as { kind?: unknown })?.kind)}".`,
            },
            rules: emptyRules,
          };
        }
        if (sh.kind === "circle") {
          if (!Number.isFinite(sh.centerM?.x) || !Number.isFinite(sh.centerM?.y) || !Number.isFinite(sh.radiusM) || sh.radiusM <= 0) {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `KeepInRegion circle "${kr.label ?? `#${idx + 1}`}" must have finite center and positive radius.`,
              },
              rules: emptyRules,
            };
          }
          if (sh.radiusM < Math.max(rInscribed, rHalfDiag) - 1e-6) {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `KeepInRegion circle "${kr.label ?? `#${idx + 1}`}" radius (${sh.radiusM.toFixed(3)} m) is smaller than the robot footprint enclosing radius (${Math.max(rInscribed, rHalfDiag).toFixed(3)} m).`,
              },
              rules: emptyRules,
            };
          }
        } else {
          if (
            !Number.isFinite(sh.xMin) || !Number.isFinite(sh.xMax)
            || !Number.isFinite(sh.yMin) || !Number.isFinite(sh.yMax)
            || sh.xMin >= sh.xMax || sh.yMin >= sh.yMax
          ) {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `KeepInRegion rectangle "${kr.label ?? `#${idx + 1}`}" must have xMin < xMax and yMin < yMax.`,
              },
              rules: emptyRules,
            };
          }
          if (0.5 * (sh.xMax - sh.xMin) < rInscribed - 1e-6 || 0.5 * (sh.yMax - sh.yMin) < rInscribed - 1e-6) {
            return {
              error: {
                failureKind: "infeasible-rules",
                reason: `KeepInRegion rectangle "${kr.label ?? `#${idx + 1}`}" is narrower than the robot footprint.`,
              },
              rules: emptyRules,
            };
          }
        }
        rules.keepInRegion.push({ ...kr, endWaypoint: endWp });
        break;
      }

      case "keepPartNearPoint": {
        const pr = rule as KeepPartNearPointRule;
        const endWp = pr.endWaypoint ?? pr.startWaypoint;
        if (
          !Number.isInteger(pr.startWaypoint)
          || !Number.isInteger(endWp)
          || pr.startWaypoint < 0
          || endWp >= wps.length
          || pr.startWaypoint > endWp
          || !Number.isFinite(pr.partOffsetM?.x)
          || !Number.isFinite(pr.partOffsetM?.y)
          || !Number.isFinite(pr.targetM?.x)
          || !Number.isFinite(pr.targetM?.y)
          || !Number.isFinite(pr.maxRadiusM)
          || pr.maxRadiusM < 0
        ) {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `KeepPartNearPoint rule "${pr.label ?? `#${idx + 1}`}" has invalid parameters or waypoint span.`,
            },
            rules: emptyRules,
          };
        }
        rules.keepPartNearPoint.push({ ...pr, endWaypoint: endWp });
        break;
      }

      case "aimPartAtPoint": {
        const ar = rule as AimPartAtPointRule;
        if (
          !Number.isInteger(ar.startWaypoint)
          || !Number.isInteger(ar.endWaypoint)
          || ar.startWaypoint < 0
          || ar.endWaypoint >= wps.length
          || ar.startWaypoint > ar.endWaypoint
          || !Number.isFinite(ar.targetM?.x)
          || !Number.isFinite(ar.targetM?.y)
          || (ar.partOffsetM && (!Number.isFinite(ar.partOffsetM.x) || !Number.isFinite(ar.partOffsetM.y)))
          || (ar.yawOffsetRad !== undefined && !Number.isFinite(ar.yawOffsetRad))
          || (ar.toleranceRad !== undefined && (!Number.isFinite(ar.toleranceRad) || ar.toleranceRad <= 0))
        ) {
          return {
            error: {
              failureKind: "infeasible-rules",
              reason: `AimPartAtPoint rule "${ar.label ?? `#${idx + 1}`}" has invalid parameters or waypoint span.`,
            },
            rules: emptyRules,
          };
        }
        rules.aimPartAtPoint.push(ar);
        break;
      }

      default:
        return {
          error: {
            failureKind: "unsupported",
            reason: `Rule #${idx + 1} has unsupported rule kind "${String((rule as { kind?: unknown }).kind)}".`,
          },
          rules: emptyRules,
        };
    }
  }

  return { rules };
}
