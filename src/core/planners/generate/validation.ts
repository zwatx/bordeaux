import { planningRobotForPath } from "../../commandLoads";
import { robotFootprintVertices } from "../../agent/robotFootprint";
import { ACTIVE_FIELD_REFERENCE } from "../../field/rebuilt2026";
import { electricalConfigurationError } from "../../robotLimits";
import type { PathDoc, RobotConfig } from "../../types";
import { validateProject, validateRobotDetails } from "../../validation";
import { MAX_AUTHORED_ANGLE_DEG } from "../limits";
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
export const MIN_SEGMENT_LENGTH_M = 1e-3;
export const MAX_COLLOCATION_NODES = 1200;

const ALLOWED_OPTION_KEYS = new Set<string>([
  "physicsMode", "drivingStyle", "drivingStyleOverrides", "rules", "softGuide", "useDrawnGuess",
  "obstacles", "intervalsPerSegment", "respectRanges", "matchedChoreo", "freeWaypointPositions",
  "curveSmoothing", "previousSamples", "abortSignal", "onProgress",
]);

const MAX_AUTHORED_ANGLE_RAD = MAX_AUTHORED_ANGLE_DEG * (Math.PI / 180);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isOptBool = (v: unknown): boolean => v === undefined || typeof v === "boolean";
const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isAngleDeg = (v: unknown): v is number => isFin(v) && Math.abs(v) <= MAX_AUTHORED_ANGLE_DEG;
const isPos = (v: unknown): v is number => isFin(v) && v > 0;
const isNonNeg = (v: unknown): v is number => isFin(v) && v >= 0;
const isFrac = (v: unknown): v is number => isFin(v) && v >= 0 && v <= 1;
const isPt = (v: unknown): v is { x: number; y: number } => isObj(v) && isFin(v.x) && isFin(v.y);
const isDir = (v: unknown): boolean => v === undefined || v === "shortest" || v === "cw" || v === "ccw";
const isStrArr = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((s) => typeof s === "string"));

/** Verify a polygon is simple (winding number +/-1, no self-intersection) and convex with positive area. */
function isSimpleConvexPolygon(verts: readonly { x: number; y: number }[]): boolean {
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < verts.length; i += 1) {
    const cur = verts[i], prev = pts[pts.length - 1];
    if (!prev || Math.hypot(cur.x - prev.x, cur.y - prev.y) > 1e-9) pts.push(cur);
  }
  if (pts.length > 1 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) <= 1e-9) pts.pop();
  const n = pts.length;
  if (n < 3) return false;
  let winding = 0, totalTurn = 0;
  for (let i = 0; i < n; i += 1) {
    const a = pts[i], b = pts[(i + 1) % n], c = pts[(i + 2) % n];
    const e1x = b.x - a.x, e1y = b.y - a.y, e2x = c.x - b.x, e2y = c.y - b.y;
    const cross = e1x * e2y - e1y * e2x, dot = e1x * e2x + e1y * e2y;
    if (Math.abs(cross) <= 1e-9 && dot < 0) return false;
    if (Math.abs(cross) > 1e-9) {
      const s = Math.sign(cross);
      if (winding === 0) winding = s;
      else if (s !== winding) return false;
    }
    totalTurn += Math.atan2(cross, dot);
  }
  if (winding === 0 || Math.abs(Math.abs(totalTurn) - 2 * Math.PI) > 1e-4) return false;
  for (let i = 0; i < n; i += 1) {
    const a = pts[i], b = pts[(i + 1) % n], ex = b.x - a.x, ey = b.y - a.y, tol = 1e-9 * Math.hypot(ex, ey);
    for (let k = 0; k < n; k += 1) {
      if (winding * (ex * (pts[k].y - a.y) - ey * (pts[k].x - a.x)) < -tol) return false;
    }
  }
  return true;
}

/**
 * Preflight validation for Generate inputs: explicitly refuses unsupported drive/segment types,
 * dynamic loadBursts, curved StayInLane < 5 mm (including 0), unknown rules/options, degenerate
 * chord lanes, impossible regions, and non-finite or malformed inputs.
 */
export function validateGeneratePreflight(
  pathDoc: PathDoc,
  robot: RobotConfig,
  rawOptions: GenerateOptions | undefined,
  curveSmoothing: GenerateCurveSmoothing,
): { error?: PreflightError; rules: ValidatedRules } {
  const emptyRules: ValidatedRules = { stayInLane: [], keepInRegion: [], keepPartNearPoint: [], aimPartAtPoint: [] };
  const fail = (failureKind: GenerateFailureKind, reason: string, extra?: { conflictSegment?: number; conflictWaypoint?: number }) =>
    ({ error: { failureKind, reason, ...extra }, rules: emptyRules });

  if (rawOptions !== undefined && !isObj(rawOptions)) return fail("unsupported", "options must be a plain object.");
  const options: GenerateOptions = rawOptions ?? {};

  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTION_KEYS.has(key) && (options as Record<string, unknown>)[key] !== undefined) {
      return fail("unsupported", `Unsupported Generate option "${key}".`);
    }
  }
  if (options.onProgress !== undefined && typeof options.onProgress !== "function") return fail("unsupported", "options.onProgress must be a function.");
  if (options.abortSignal !== undefined) {
    if (!options.abortSignal || typeof options.abortSignal !== "object" || !isOptBool(options.abortSignal.aborted)) {
      return fail("unsupported", "options.abortSignal must be an AbortSignal-like object.");
    }
    if (options.abortSignal.aborted) return fail("cancelled", "Generate was cancelled before starting.");
  }
  if (!isOptBool(options.respectRanges)) return fail("unsupported", "options.respectRanges must be a boolean.");
  if (!isOptBool(options.useDrawnGuess)) return fail("unsupported", "options.useDrawnGuess must be a boolean.");
  if (options.physicsMode !== undefined && options.physicsMode !== "bordeaux" && options.physicsMode !== "matched-choreo") {
    return fail("unsupported", `Unsupported physicsMode "${String(options.physicsMode)}" (expected "bordeaux" or "matched-choreo").`);
  }
  if (options.drivingStyle !== undefined && !["auto", "balanced", "fast", "smooth"].includes(options.drivingStyle)) {
    return fail("unsupported", `Unsupported drivingStyle "${String(options.drivingStyle)}".`);
  }
  if (curveSmoothing !== "legacy" && curveSmoothing !== "bounded-g2") return fail("unsupported", `Unsupported curveSmoothing "${String(curveSmoothing)}".`);
  if (options.rules !== undefined && !Array.isArray(options.rules)) return fail("unsupported", "options.rules must be an array.");

  if (options.softGuide !== undefined && options.softGuide !== null) {
    const sg = options.softGuide;
    if (!isObj(sg)) return fail("unsupported", "options.softGuide must be a plain object or null.");
    if (!isOptBool(sg.enabled)) return fail("unsupported", "softGuide.enabled must be a boolean.");
    if (!isOptBool(sg.skipPointRule)) return fail("unsupported", "softGuide.skipPointRule must be a boolean.");
    if (sg.weight !== undefined && !isNonNeg(sg.weight)) return fail("infeasible-rules", "softGuide.weight must be a finite non-negative number.");
    if (sg.huberDelta !== undefined && sg.huberDelta !== Number.POSITIVE_INFINITY && !isPos(sg.huberDelta)) return fail("infeasible-rules", "softGuide.huberDelta must be positive (or Infinity).");
    if (sg.scaleMode !== undefined && sg.scaleMode !== "blend" && sg.scaleMode !== "leg") return fail("unsupported", `Unsupported softGuide.scaleMode "${String(sg.scaleMode)}".`);
  }

  if (options.obstacles !== undefined) {
    const obs = options.obstacles;
    if (!isObj(obs)) return fail("unsupported", "options.obstacles must be a plain object.");
    if (!isOptBool(obs.enabled)) return fail("unsupported", "options.obstacles.enabled must be a boolean.");
    if (obs.clearanceMarginM !== undefined && !isNonNeg(obs.clearanceMarginM)) return fail("infeasible-rules", "obstacles.clearanceMarginM must be finite and >= 0.");
    if (obs.extraBoxes !== undefined) {
      if (!Array.isArray(obs.extraBoxes)) return fail("unsupported", "options.obstacles.extraBoxes must be an array.");
      for (let bi = 0; bi < obs.extraBoxes.length; bi += 1) {
        const b = obs.extraBoxes[bi];
        if (!isObj(b) || !isFin(b.xMin) || !isFin(b.xMax) || !isFin(b.yMin) || !isFin(b.yMax) || b.xMin >= b.xMax || b.yMin >= b.yMax) {
          return fail("infeasible-rules", `obstacles.extraBoxes[${bi}] must have finite bounds with xMin < xMax and yMin < yMax.`);
        }
        if (!isOptBool(b.tooTall)) return fail("unsupported", `obstacles.extraBoxes[${bi}].tooTall must be a boolean.`);
        if (b.name !== undefined && typeof b.name !== "string") return fail("unsupported", `obstacles.extraBoxes[${bi}].name must be a string.`);
      }
    }
  }

  if (options.drivingStyleOverrides !== undefined) {
    const ov = options.drivingStyleOverrides;
    if (!isObj(ov)) return fail("unsupported", "options.drivingStyleOverrides must be a plain object.");
    if (!isOptBool(ov.noSlowerThanNormalGuard)) return fail("unsupported", "drivingStyleOverrides.noSlowerThanNormalGuard must be a boolean.");
    for (const [k, v] of [["latEdgeThresh", ov.latEdgeThresh], ["latEdgeWeight", ov.latEdgeWeight], ["jerkWeight", ov.jerkWeight]] as const) {
      if (v !== undefined && !isNonNeg(v)) return fail("infeasible-rules", `drivingStyleOverrides.${k} must be finite and >= 0.`);
    }
    if (ov.tractionScale !== undefined && !isPos(ov.tractionScale)) return fail("infeasible-rules", "drivingStyleOverrides.tractionScale must be finite and > 0.");
  }

  if (options.matchedChoreo !== undefined) {
    const mc = options.matchedChoreo;
    if (!isObj(mc)) return fail("unsupported", "options.matchedChoreo must be a plain object.");
    if (mc.maxSpeedMps !== undefined && !isPos(mc.maxSpeedMps)) return fail("infeasible-rules", "matchedChoreo.maxSpeedMps must be finite and > 0.");
    if (mc.maxWheelForceN !== undefined && !isPos(mc.maxWheelForceN)) return fail("infeasible-rules", "matchedChoreo.maxWheelForceN must be finite and > 0.");
  }

  if (options.previousSamples !== undefined) {
    if (!Array.isArray(options.previousSamples)) return fail("unsupported", "options.previousSamples must be an array of { x, y } samples.");
    for (let pi = 0; pi < options.previousSamples.length; pi += 1) {
      if (!isPt(options.previousSamples[pi])) return fail("infeasible-rules", `options.previousSamples[${pi}] must be an object with finite x and y.`);
    }
  }

  // Robot validation (reuses Bordeaux's shared validateRobotDetails for driveModel, commandLoads, and footprint geometry)
  if (!isObj(robot) || robot.drive !== "swerve") {
    return fail("unsupported", "Generate supports swerve robots only (tank drive stays on Normal planning and Optimize).");
  }
  const robotIssues = validateRobotDetails(robot);
  if (robotIssues.length > 0) return fail("infeasible-rules", `${robotIssues[0].path}: ${robotIssues[0].message}`);
  if (robot.footprint?.kind === "polygon" && !isSimpleConvexPolygon(robot.footprint.verticesM)) {
    return fail("infeasible-rules", "$.footprint.verticesM: Robot footprint must be a non-self-intersecting convex polygon.");
  }
  if (robot.driveModel?.loadBursts?.some((b) => b.currentA > 0 && b.endTimeS > b.startTimeS)) {
    return fail("unsupported", "Generate does not yet support time-varying driveModel.loadBursts; move steady loads to command power estimates or otherLoadA.");
  }

  // Path & waypoints
  if (!isObj(pathDoc) || !Array.isArray(pathDoc.waypoints) || pathDoc.waypoints.length < 2) {
    return fail("unsupported", "Path requires at least 2 waypoints.");
  }
  if (!isOptBool(pathDoc.driveBackward)) return fail("unsupported", "path.driveBackward must be a boolean.");
  const wps = pathDoc.waypoints, segCount = wps.length - 1;
  if (options.intervalsPerSegment !== undefined) {
    const ips = options.intervalsPerSegment;
    if (!Number.isInteger(ips) || ips < 2 || ips > MAX_COLLOCATION_NODES) return fail("unsupported", `intervalsPerSegment must be an integer in [2, ${MAX_COLLOCATION_NODES}] (got ${String(ips)}).`);
    if (segCount * ips + 1 > MAX_COLLOCATION_NODES) return fail("unsupported", `Requested ${segCount} segments x ${ips} intervalsPerSegment exceeds the ${MAX_COLLOCATION_NODES}-node limit.`);
  }

  const freePositions = new Set<number>();
  if (options.freeWaypointPositions !== undefined) {
    if (!Array.isArray(options.freeWaypointPositions)) return fail("unsupported", "options.freeWaypointPositions must be an array of waypoint indices.");
    for (const idx of options.freeWaypointPositions) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= wps.length) return fail("infeasible-rules", `freeWaypointPositions contains invalid waypoint index ${String(idx)}.`);
      freePositions.add(idx);
    }
  }
  if (pathDoc.headingMode !== undefined && !["manual", "tangent", "targets"].includes(pathDoc.headingMode)) {
    return fail("unsupported", `Path uses unsupported headingMode "${String(pathDoc.headingMode)}".`);
  }

  for (let w = 0; w < wps.length; w += 1) {
    const wp = wps[w];
    if (!isObj(wp)) return fail("infeasible-rules", `Waypoint ${w + 1} is malformed.`, { conflictWaypoint: w });
    if (!isOptBool(wp.stop) || !isOptBool(wp.thetaOn) || !isOptBool(wp.implicitHalfTurnClockwise)) {
      return fail("unsupported", `Waypoint ${w + 1} boolean flags (stop, thetaOn, implicitHalfTurnClockwise) must be booleans.`, { conflictWaypoint: w });
    }
    if (!isFin(wp.x) || !isFin(wp.y) || !isAngleDeg(wp.theta)) {
      return fail("infeasible-rules", `Waypoint ${w + 1} has non-finite position or out-of-range heading (|deg| <= ${MAX_AUTHORED_ANGLE_DEG}).`, { conflictWaypoint: w });
    }
    if (!isPt(wp.prevC)) return fail("infeasible-rules", `Waypoint ${w + 1} has malformed prevC handle.`, { conflictWaypoint: w });
    if (!isPt(wp.nextC)) return fail("infeasible-rules", `Waypoint ${w + 1} has malformed nextC handle.`, { conflictWaypoint: w });
    if (w < segCount) {
      const st = wp.segType ?? "bezier";
      if (st === "arc" || st === "clothoid") return fail("unsupported", `Segment ${w + 1} uses "${st}" geometry; Generate currently supports bezier and line segments only.`, { conflictSegment: w });
      if (st !== "bezier" && st !== "line") return fail("unsupported", `Segment ${w + 1} uses unsupported segment type "${String(st)}".`, { conflictSegment: w });
      if (wp.segmentHeadingMode !== undefined && !["manual", "tangent", "targets", "lookAt"].includes(wp.segmentHeadingMode)) {
        return fail("unsupported", `Segment ${w + 1} uses unsupported segmentHeadingMode "${String(wp.segmentHeadingMode)}".`, { conflictSegment: w });
      }
      if (wp.segmentHeadingMode === "lookAt" && !isPt(wp.segmentLookAt)) {
        return fail("infeasible-rules", `Segment ${w + 1} uses lookAt heading mode without a finite segmentLookAt target point.`, { conflictSegment: w });
      }
    }
    if (wp.wait !== undefined && !isNonNeg(wp.wait)) return fail("infeasible-rules", `Waypoint ${w + 1} has an invalid wait duration.`, { conflictWaypoint: w });
    if ((wp.wait ?? 0) > 0 && !wp.stop) return fail("infeasible-rules", `Waypoint ${w + 1} wait requires a stopped waypoint (stop: true).`, { conflictWaypoint: w });
    if (!isDir(wp.rotationDirection)) return fail("unsupported", `Waypoint ${w + 1} uses unsupported rotationDirection "${String(wp.rotationDirection)}".`, { conflictWaypoint: w });
    if (wp.turnInPlace !== undefined) {
      if (!isObj(wp.turnInPlace) || !isAngleDeg(wp.turnInPlace.headingDeg)) {
        return fail("infeasible-rules", `Waypoint ${w + 1} turnInPlace heading must be finite within +/-${MAX_AUTHORED_ANGLE_DEG} deg.`, { conflictWaypoint: w });
      }
      if (wp.turnInPlace.direction !== undefined && !["shortest", "clockwise", "counterclockwise"].includes(wp.turnInPlace.direction)) {
        return fail("unsupported", `Waypoint ${w + 1} turnInPlace uses unsupported direction "${String(wp.turnInPlace.direction)}".`, { conflictWaypoint: w });
      }
    }
    if (wp.jiggle !== undefined) {
      const jg = wp.jiggle;
      if (!isObj(jg)) return fail("infeasible-rules", `Waypoint ${w + 1} jiggle configuration is malformed.`, { conflictWaypoint: w });
      if (!(isFin(jg.distanceM) && jg.distanceM >= 0.03 && jg.distanceM <= 1.5
        && isFin(jg.strokeTimeS) && jg.strokeTimeS >= 0.08 && jg.strokeTimeS <= 5.0
        && typeof jg.strokes === "number" && Number.isInteger(jg.strokes) && jg.strokes >= 2 && jg.strokes <= 12
        && isAngleDeg(jg.startDeg) && isAngleDeg(jg.stepDeg))) {
        return fail("infeasible-rules", `Waypoint ${w + 1} jiggle parameters are invalid (requires finite distanceM in [0.03, 1.5], integer strokes in 2..12, strokeTimeS in [0.08, 5], angles within +/-${MAX_AUTHORED_ANGLE_DEG} deg).`, { conflictWaypoint: w });
      }
      const seen = new Set<number>();
      for (let st = 0; st < jg.strokes; st += 1) {
        const key = Math.round(((((jg.startDeg + jg.stepDeg * st) % 360) + 360) % 360) * 1000) / 1000;
        if (seen.has(key)) return fail("infeasible-rules", `Waypoint ${w + 1} jiggle directions must be unique.`, { conflictWaypoint: w });
        seen.add(key);
      }
    }
  }

  // Constraints, velocities, ranges, targets, markers
  const c = pathDoc.constraints;
  if (!isObj(c) || !isPos(c.maxVel) || !isPos(c.maxAccel) || !isPos(c.maxDecel) || !isPos(c.maxAngVel) || !isPos(c.maxAngAccel)
    || (c.maxCentripetalAccel !== undefined && !isPos(c.maxCentripetalAccel)) || (c.maxAngDecel !== undefined && !isPos(c.maxAngDecel))
    || (c.maxJerk !== undefined && !isNonNeg(c.maxJerk)) || (c.maxAngJerk !== undefined && !isNonNeg(c.maxAngJerk))
    || !isStrArr(c.followRobotMax) || !isStrArr(c.followRobotDefault)) {
    return fail("infeasible-rules", "Path constraints must be finite positive limits.");
  }
  if (!isNonNeg(pathDoc.startVel) || !isNonNeg(pathDoc.goalVel)) return fail("infeasible-rules", "Path startVel and goalVel must be finite non-negative numbers.");

  const validateAnchorPoint = (
    anchor: unknown, allowWp: boolean, requireExplicit: boolean,
    f: unknown, d: unknown, w: unknown, t: unknown, defaultW: number, requireW: boolean, label: string,
  ): PreflightError | null => {
    const allowed = allowWp ? ["param", "dist", "wp"] : ["param", "dist"];
    if ((requireExplicit || anchor !== undefined) && (typeof anchor !== "string" || !allowed.includes(anchor))) {
      return { failureKind: "unsupported", reason: `${label} uses unsupported anchor "${String(anchor)}".` };
    }
    if (anchor === "wp") {
      if ((requireW || w !== undefined) && (!Number.isInteger(w) || (w as number) < 0 || (w as number) >= wps.length)) {
        return { failureKind: "infeasible-rules", reason: `${label} has invalid waypoint index (${String(w)}).` };
      }
      if (t !== undefined && t !== null && (!isFrac(t) || ((w as number | undefined) ?? defaultW) >= segCount)) {
        return { failureKind: "infeasible-rules", reason: `${label} has invalid local fraction (${String(t)}).` };
      }
    } else if (anchor === "dist") {
      if (!(d !== undefined ? isNonNeg(d) : isFrac(f))) return { failureKind: "infeasible-rules", reason: `${label} has invalid dist coordinate.` };
    } else if (!isFrac(f)) {
      return { failureKind: "infeasible-rules", reason: `${label} has invalid param fraction (${String(f)}).` };
    }
    return null;
  };

  if (pathDoc.ranges !== undefined && !Array.isArray(pathDoc.ranges)) return fail("unsupported", "path.ranges must be an array.");
  for (let ri = 0; ri < (pathDoc.ranges ?? []).length; ri += 1) {
    const rg = pathDoc.ranges[ri], label = `Constraint range #${ri + 1}`;
    if (!isObj(rg)) return fail("unsupported", `${label} is malformed.`);
    const e0 = validateAnchorPoint(rg.anchor, true, true, rg.f0, rg.d0, rg.w0, rg.t0, 0, false, label);
    if (e0) return { error: e0, rules: emptyRules };
    const e1 = validateAnchorPoint(rg.anchor, true, true, rg.f1, rg.d1, rg.w1, rg.t1, segCount, false, label);
    if (e1) return { error: e1, rules: emptyRules };
    for (const [k, v] of [["maxVel", rg.maxVel], ["maxAccel", rg.maxAccel], ["maxDecel", rg.maxDecel], ["maxAngVel", rg.maxAngVel], ["maxAngAccel", rg.maxAngAccel]] as const) {
      if (v !== undefined && !isPos(v)) return fail("infeasible-rules", `${label} has non-positive or non-finite ${k}.`);
    }
  }

  if (pathDoc.targets !== undefined && !Array.isArray(pathDoc.targets)) return fail("unsupported", "path.targets must be an array.");
  for (let ti = 0; ti < (pathDoc.targets ?? []).length; ti += 1) {
    const tgt = pathDoc.targets[ti], label = `Rotation target #${ti + 1}`;
    if (!isObj(tgt) || !isAngleDeg(tgt.deg)) return fail("infeasible-rules", `${label} has non-finite or out-of-range heading (|deg| <= ${MAX_AUTHORED_ANGLE_DEG}).`);
    if (!isDir(tgt.rotationDirection)) return fail("unsupported", `${label} uses unsupported rotationDirection "${String(tgt.rotationDirection)}".`);
    const err = validateAnchorPoint(tgt.anchor, true, false, tgt.f, tgt.d, tgt.w, tgt.t, 0, true, label);
    if (err) return { error: err, rules: emptyRules };
  }

  if (pathDoc.markers !== undefined && !Array.isArray(pathDoc.markers)) return fail("unsupported", "path.markers must be an array.");
  const rawMarkers = pathDoc.markers ?? [];
  for (let mi = 0; mi < rawMarkers.length; mi += 1) {
    const mk = rawMarkers[mi], label = `Marker #${mi + 1}`;
    if (!isObj(mk)) return fail("unsupported", `${label} is malformed.`);
    const err = validateAnchorPoint(mk.anchor, false, false, mk.f, mk.d, undefined, undefined, 0, false, label);
    if (err) return { error: err, rules: emptyRules };
  }
  if (rawMarkers.some((mk) => isObj(mk) && (mk.invocation !== undefined || mk.commandGroup !== undefined))) {
    const projCheck = validateProject({
      schemaVersion: "1.4",
      field: ACTIVE_FIELD_REFERENCE,
      name: "generate",
      plannerId: "optimizedTrajectory",
      robot,
      paths: [{
        id: "generate", name: "generate", startVel: 0, goalVel: 0, waypoints: [], targets: [], ranges: [],
        constraints: { maxVel: 1, maxAccel: 1, maxDecel: 1, maxAngVel: 1, maxAngAccel: 1 },
        markers: rawMarkers.map((mk, mi) => ({
          id: `m${mi}`, name: `m${mi}`, f: 0, anchor: "param",
          ...(mk.invocation !== undefined ? { invocation: mk.invocation } : {}),
          ...(mk.commandGroup !== undefined ? { commandGroup: mk.commandGroup } : {}),
        })),
      }],
    });
    const mkIssue = projCheck.issues.find((iss) => iss.severity === "error" && iss.path.startsWith("$.paths[0].markers"));
    if (mkIssue) return fail("infeasible-rules", `${mkIssue.path}: ${mkIssue.message}`);
  }

  const elecErr = electricalConfigurationError(planningRobotForPath(robot, pathDoc));
  if (elecErr) return fail("infeasible-rules", elecErr);

  // Explicit Generate rules (never drop unknown rules silently)
  const rules: ValidatedRules = { stayInLane: [], keepInRegion: [], keepPartNearPoint: [], aimPartAtPoint: [] };
  const footVerts = robotFootprintVertices(robot);
  const rInscribed = footprintInscribedRadius(footVerts);
  const rHalfDiag = footprintHalfDiameter(footVerts);
  const validSpan = (a: number, b: number, strict: boolean) =>
    Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b < wps.length && (strict ? a < b : a <= b);

  const rawRules: readonly unknown[] = options.rules ?? [];
  for (let idx = 0; idx < rawRules.length; idx += 1) {
    const rule = rawRules[idx] as (Partial<GenerateRule> & Record<string, unknown>) | null | undefined;
    if (!isObj(rule) || typeof rule.kind !== "string") return fail("unsupported", `Rule #${idx + 1} is malformed or missing a rule kind.`);
    if (rule.label !== undefined && typeof rule.label !== "string") return fail("unsupported", `Rule #${idx + 1} label must be a string.`);
    const label = (rule.label as string | undefined) ?? `#${idx + 1}`;
    if (rule.kind === "stayInLane") {
      const sr = rule as StayInLaneRule;
      if (sr.reference !== "drawn" && sr.reference !== "chord") return fail("unsupported", `StayInLane rule #${idx + 1} uses unsupported reference "${String(sr.reference)}".`);
      if (!validSpan(sr.startWaypoint, sr.endWaypoint, true)) return fail("infeasible-rules", `StayInLane rule "${label}" has invalid waypoint span [${sr.startWaypoint}, ${sr.endWaypoint}].`);
      if (!isNonNeg(sr.maxDistanceM)) return fail("infeasible-rules", `StayInLane rule "${label}" requires finite maxDistanceM >= 0.`);
      if (sr.reference === "chord") {
        const a = wps[sr.startWaypoint], b = wps[sr.endWaypoint], chordLen = Math.hypot(b.x - a.x, b.y - a.y);
        if (chordLen < MIN_CHORD_LANE_SPAN_M) return fail("infeasible-rules", `Chord StayInLane rule "${label}" has coincident start and end waypoints (< 1e-6 m).`, { conflictSegment: sr.startWaypoint });
        const nx = -(b.y - a.y) / chordLen, ny = (b.x - a.x) / chordLen;
        for (let w = sr.startWaypoint + 1; w < sr.endWaypoint; w += 1) {
          if (freePositions.has(w)) continue;
          const dPerp = Math.abs((wps[w].x - a.x) * nx + (wps[w].y - a.y) * ny);
          if (dPerp > sr.maxDistanceM + 1e-6) {
            return fail("infeasible-rules", `Fixed Waypoint ${w + 1} lies ${(dPerp * 1000).toFixed(2)} mm outside chord StayInLane "${label}" (limit ${(sr.maxDistanceM * 1000).toFixed(2)} mm).`, { conflictSegment: sr.startWaypoint, conflictWaypoint: w });
          }
        }
      } else if (sr.maxDistanceM < MIN_CURVED_DRAWN_LANE_M) {
        for (let s = sr.startWaypoint; s < sr.endWaypoint; s += 1) {
          if (!isSegmentExactStraight(wps, s, curveSmoothing)) {
            return fail("unsupported", `StayInLane on drawn curves requires maxDistanceM >= 5 mm (segment ${s + 1} is curved; 0 cm drawn lane is supported only on straight segments).`, { conflictSegment: s });
          }
        }
      }
      rules.stayInLane.push(sr);
    } else if (rule.kind === "keepInRegion") {
      const kr = rule as KeepInRegionRule, endWp = kr.endWaypoint ?? kr.startWaypoint;
      if (!validSpan(kr.startWaypoint, endWp, false)) return fail("infeasible-rules", `KeepInRegion rule "${label}" has invalid waypoint span [${kr.startWaypoint}, ${endWp}].`);
      const sh = kr.shape;
      if (!isObj(sh) || (sh.kind !== "circle" && sh.kind !== "rect")) return fail("unsupported", `KeepInRegion rule "${label}" uses unsupported shape "${String((sh as { kind?: unknown })?.kind)}".`);
      if (sh.kind === "circle") {
        if (!isPt(sh.centerM) || !isPos(sh.radiusM)) return fail("infeasible-rules", `KeepInRegion circle "${label}" must have finite center and positive radius.`);
        const minR = Math.max(rInscribed, rHalfDiag);
        if (sh.radiusM < minR - 1e-6) return fail("infeasible-rules", `KeepInRegion circle "${label}" radius (${sh.radiusM.toFixed(3)} m) is smaller than the robot footprint enclosing radius (${minR.toFixed(3)} m).`);
      } else {
        if (!isFin(sh.xMin) || !isFin(sh.xMax) || !isFin(sh.yMin) || !isFin(sh.yMax) || sh.xMin >= sh.xMax || sh.yMin >= sh.yMax) return fail("infeasible-rules", `KeepInRegion rectangle "${label}" must have xMin < xMax and yMin < yMax.`);
        if (0.5 * (sh.xMax - sh.xMin) < rInscribed - 1e-6 || 0.5 * (sh.yMax - sh.yMin) < rInscribed - 1e-6) return fail("infeasible-rules", `KeepInRegion rectangle "${label}" is narrower than the robot footprint.`);
      }
      rules.keepInRegion.push({ ...kr, endWaypoint: endWp });
    } else if (rule.kind === "keepPartNearPoint") {
      const pr = rule as KeepPartNearPointRule, endWp = pr.endWaypoint ?? pr.startWaypoint;
      if (!validSpan(pr.startWaypoint, endWp, false) || !isPt(pr.partOffsetM) || !isPt(pr.targetM) || !isNonNeg(pr.maxRadiusM)) {
        return fail("infeasible-rules", `KeepPartNearPoint rule "${label}" has invalid parameters or waypoint span.`);
      }
      rules.keepPartNearPoint.push({ ...pr, endWaypoint: endWp });
    } else if (rule.kind === "aimPartAtPoint") {
      const ar = rule as AimPartAtPointRule;
      if (!validSpan(ar.startWaypoint, ar.endWaypoint, false) || !isPt(ar.targetM)
        || (ar.partOffsetM !== undefined && !isPt(ar.partOffsetM))
        || (ar.yawOffsetRad !== undefined && (!isFin(ar.yawOffsetRad) || Math.abs(ar.yawOffsetRad) > MAX_AUTHORED_ANGLE_RAD))
        || (ar.toleranceRad !== undefined && !isPos(ar.toleranceRad))) {
        return fail("infeasible-rules", `AimPartAtPoint rule "${label}" has invalid parameters or waypoint span.`);
      }
      rules.aimPartAtPoint.push(ar);
    } else {
      return fail("unsupported", `Rule #${idx + 1} has unsupported rule kind "${String((rule as { kind?: unknown }).kind)}".`);
    }
  }
  return { rules };
}
