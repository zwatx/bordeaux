import { interpolateHeading } from "../agent/robotFootprint";
import { densifyRobotSamples } from "../export/robotSamples";
import { movingTurnDelta, wrapDegrees, wrapRadians } from "../math/angles";
import { FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../math/fieldBounds";
import { bez, D2R, R2D } from "../math/geometry";
import { deriveHeadingGeometry, PM } from "../math/pm";
import { waypointHeadingSemantics } from "../math/waypointHeading";
import type {
  ControlPoint,
  PathDoc,
  PlannerInput,
  PlannerResult,
  PointConstraint,
  RobotConfig,
  RouteGeometry,
  TrajectorySample,
} from "../types";
import { segmentHeadingLaws } from "./headingTransitions";
import { canonicalPlanningInput, fixedPathSamples } from "./index";
import { DEFAULT_SAMPLES_PER_SEGMENT } from "./limits";
import { buildDenseValidationSamples } from "./optimizedTrajectory";
import { buildCanonicalPathState } from "./pathState";
import { graphRoute } from "./routeCandidates";
import {
  MAX_ROUTE_KNOTS,
  remapPointConstraintsToFine,
  routePlanningPath,
  routeTaskWithConstraints,
  stable,
} from "./routeGeometry";
import { pointBoxClear, poseClearance, routeFieldModel, routeLineClear, routeSweepStatus, type RouteFieldModel } from "./routeSafety";
import { orderedWaypointSampleIndices } from "./waypointSamples";

const CONSTRAINT_EPSILON_M = 1e-9;
const CERTIFY_SUBDIVISION_DEPTH = 16;
const CERTIFY_WORK_BUDGET = 131_072;
const FIELD_MARGIN_M = 0.02;
const CLEARANCE_SEARCH_MARGIN_M = 0.004;
const POINT_SEARCH_MARGIN_M = 0.0008;
const MINIMUM_PROBE_GAIN_S = 1e-4;
const MINIMUM_HANDLE_M = 0.005;

const SEGMENT_HANDLE_MOVES: ReadonlyArray<readonly [number, number]> = [
  [-1, 0], [0, -1], [-1, -1], [1, 0], [0, 1], [1, 1], [-1, 1], [1, -1],
];

export interface PointConstraintMeasurement {
  maxExcessM: number;
  rmsExcessM: number;
  maxDistancesM: number[];
  minDistancesM: number[];
  worstConstraintIndex: number;
}

/** Transforms a robot-frame point (+X forward, +Y left) into field coordinates at `pose`. */
export function robotPointOnField(
  pose: { x: number; y: number; headingRad: number },
  robotPoint: ControlPoint,
): ControlPoint {
  const cosine = Math.cos(pose.headingRad);
  const sine = Math.sin(pose.headingRad);
  return {
    x: pose.x + robotPoint.x * cosine - robotPoint.y * sine,
    y: pose.y + robotPoint.x * sine + robotPoint.y * cosine,
  };
}

function pointExcessAtPose(
  pose: { x: number; y: number; headingRad: number },
  constraint: PointConstraint,
  marginM = 0,
): { distanceM: number; excessM: number } {
  const onField = robotPointOnField(pose, constraint.robotPoint);
  const distanceM = Math.hypot(onField.x - constraint.fieldPoint.x, onField.y - constraint.fieldPoint.y);
  const minD = constraint.minDistanceM ?? 0;
  const effMargin = marginM > 0
    ? Math.min(marginM, Math.max(0, (constraint.maxDistanceM - minD) * 0.15))
    : 0;
  const hiLimit = constraint.maxDistanceM - effMargin;
  const loLimit = constraint.minDistanceM !== undefined ? minD + effMargin : 0;
  const hiExcess = Math.max(0, distanceM - hiLimit);
  const loExcess = constraint.minDistanceM !== undefined ? Math.max(0, loLimit - distanceM) : 0;
  return { distanceM, excessM: Math.max(hiExcess, loExcess) };
}

/**
 * Evaluates all `constraints` over every sample inside `[arrivals[start], arrivals[end]]`
 * plus `subSteps - 1` interpolated sub-poses per consecutive sample interval.
 */
export function measurePointConstraintsOnSamples(
  samples: readonly Pick<TrajectorySample, "x" | "y" | "headingRad">[],
  waypointSampleIndices: readonly number[],
  constraints: readonly PointConstraint[],
  subSteps = 4,
  marginM = 0,
): PointConstraintMeasurement {
  const maxDistancesM = constraints.map(() => 0);
  const minDistancesM = constraints.map(() => Number.POSITIVE_INFINITY);
  let maxExcessM = 0;
  let sumExcessSq = 0;
  let excessSamples = 0;
  let worstConstraintIndex = -1;

  for (let cIndex = 0; cIndex < constraints.length; cIndex += 1) {
    const c = constraints[cIndex];
    const start = waypointSampleIndices[c.startWaypoint];
    const end = waypointSampleIndices[c.endWaypoint];
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= samples.length) {
      maxExcessM = Number.POSITIVE_INFINITY;
      worstConstraintIndex = cIndex;
      continue;
    }
    for (let i = start; i <= end; i += 1) {
      const a = samples[i];
      const hit = pointExcessAtPose(a, c, marginM);
      if (hit.distanceM > maxDistancesM[cIndex]) maxDistancesM[cIndex] = hit.distanceM;
      if (hit.distanceM < minDistancesM[cIndex]) minDistancesM[cIndex] = hit.distanceM;
      excessSamples += 1;
      if (hit.excessM > 0) sumExcessSq += hit.excessM * hit.excessM;
      if (hit.excessM > maxExcessM) {
        maxExcessM = hit.excessM;
        worstConstraintIndex = cIndex;
      }
      if (i < end && subSteps > 1) {
        const b = samples[i + 1];
        for (let step = 1; step < subSteps; step += 1) {
          const u = step / subSteps;
          const pose = {
            x: a.x + (b.x - a.x) * u,
            y: a.y + (b.y - a.y) * u,
            headingRad: interpolateHeading(a.headingRad, b.headingRad, u),
          };
          const subHit = pointExcessAtPose(pose, c, marginM);
          if (subHit.distanceM > maxDistancesM[cIndex]) maxDistancesM[cIndex] = subHit.distanceM;
          if (subHit.distanceM < minDistancesM[cIndex]) minDistancesM[cIndex] = subHit.distanceM;
          excessSamples += 1;
          if (subHit.excessM > 0) sumExcessSq += subHit.excessM * subHit.excessM;
          if (subHit.excessM > maxExcessM) {
            maxExcessM = subHit.excessM;
            worstConstraintIndex = cIndex;
          }
        }
      }
    }
  }

  return {
    maxExcessM,
    rmsExcessM: excessSamples > 0 ? Math.sqrt(sumExcessSq / excessSamples) : 0,
    maxDistancesM,
    minDistancesM,
    worstConstraintIndex,
  };
}

type IntervalCertification =
  | { status: "clear" }
  | { status: "violation"; distanceM: number }
  | { status: "unknown" };

/**
 * Conservative Lipschitz interval certifier for a single `PointConstraint` over linear
 * `(x, y)` and shortest-angle heading interpolation between poses `a` and `b`.
 *
 * At the midpoint `m`, every point at radius `r = |robotPoint|` from robot center moves from
 * `P(m)` by at most `|b - a|/2 + 2 r sin(|deltaHeading|/4)` over the entire interval `[0, 1]`.
 * By the triangle inequality, distance to `fieldPoint` is 1-Lipschitz in `P(u)`, so
 * `d(m) + motion <= maxDistanceM` (and `d(m) - motion >= minDistanceM` when set) certifies
 * the entire continuous interval. Subdivision tightens `motion`; exhausting depth or budget
 * returns `unknown` (never silently accepted).
 */
function poseIsFinite(
  pose: Pick<TrajectorySample, "x" | "y" | "headingRad"> | undefined,
): pose is Pick<TrajectorySample, "x" | "y" | "headingRad"> {
  return Boolean(pose && Number.isFinite(pose.x) && Number.isFinite(pose.y) && Number.isFinite(pose.headingRad));
}

function certifyConstraintInterval(
  a: Pick<TrajectorySample, "x" | "y" | "headingRad">,
  b: Pick<TrajectorySample, "x" | "y" | "headingRad">,
  constraint: PointConstraint,
  radiusM: number,
  budget: { remaining: number },
): IntervalCertification {
  if (!poseIsFinite(a) || !poseIsFinite(b) || !Number.isFinite(radiusM)) return { status: "unknown" };
  const minD = constraint.minDistanceM;
  const maxD = constraint.maxDistanceM;
  const distanceAt = (pose: Pick<TrajectorySample, "x" | "y" | "headingRad">) => {
    const onField = robotPointOnField(pose, constraint.robotPoint);
    return Math.hypot(onField.x - constraint.fieldPoint.x, onField.y - constraint.fieldPoint.y);
  };
  const violated = (d: number) => d > maxD + CONSTRAINT_EPSILON_M
    || (minD !== undefined && d < minD - CONSTRAINT_EPSILON_M);
  const da = distanceAt(a);
  if (!Number.isFinite(da)) return { status: "unknown" };
  if (violated(da)) return { status: "violation", distanceM: da };
  const db = distanceAt(b);
  if (!Number.isFinite(db)) return { status: "unknown" };
  if (violated(db)) return { status: "violation", distanceM: db };

  const visit = (
    first: Pick<TrajectorySample, "x" | "y" | "headingRad">,
    second: Pick<TrajectorySample, "x" | "y" | "headingRad">,
    depth: number,
  ): IntervalCertification => {
    if (--budget.remaining < 0) return { status: "unknown" };
    const mid = {
      x: (first.x + second.x) / 2,
      y: (first.y + second.y) / 2,
      headingRad: interpolateHeading(first.headingRad, second.headingRad, 0.5),
    };
    const dm = distanceAt(mid);
    if (!Number.isFinite(dm)) return { status: "unknown" };
    if (violated(dm)) return { status: "violation", distanceM: dm };
    const dHeading = Math.abs(wrapRadians(second.headingRad - first.headingRad));
    const motion = Math.hypot(second.x - first.x, second.y - first.y) / 2
      + 2 * radiusM * Math.sin(dHeading / 4);
    if (!Number.isFinite(motion)) return { status: "unknown" };
    const upperClear = dm + motion <= maxD + CONSTRAINT_EPSILON_M;
    const lowerClear = minD === undefined || dm - motion >= minD - CONSTRAINT_EPSILON_M;
    if (upperClear && lowerClear) return { status: "clear" };
    if (depth >= CERTIFY_SUBDIVISION_DEPTH) return { status: "unknown" };
    const left = visit(first, mid, depth + 1);
    if (left.status === "violation") return left;
    const right = visit(mid, second, depth + 1);
    if (right.status === "violation") return right;
    return left.status === "clear" && right.status === "clear" ? { status: "clear" } : { status: "unknown" };
  };

  return visit(a, b, 0);
}

/** Certifies all `constraints` continuously over every interval inside `[arrivals[start], arrivals[end]]`. */
export function certifyPointConstraintsOnSamples(
  samples: readonly Pick<TrajectorySample, "x" | "y" | "headingRad">[],
  waypointSampleIndices: readonly number[],
  constraints: readonly PointConstraint[],
  label: string,
): { message: string; concrete: boolean } | undefined {
  const budget = { remaining: CERTIFY_WORK_BUDGET };
  for (let cIndex = 0; cIndex < constraints.length; cIndex += 1) {
    const c = constraints[cIndex];
    const start = waypointSampleIndices[c.startWaypoint];
    const end = waypointSampleIndices[c.endWaypoint];
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= samples.length) {
      return { message: `Waypoint arrival indices are invalid for point constraint ${cIndex} (${label}).`, concrete: false };
    }
    if (!poseIsFinite(samples[start])) {
      return { message: `Non-finite sample pose at waypoint ${c.startWaypoint} for point constraint ${cIndex} (${label}).`, concrete: false };
    }
    const radiusM = Math.hypot(c.robotPoint.x, c.robotPoint.y);
    const atStart = pointExcessAtPose(samples[start], c, 0);
    if (!Number.isFinite(atStart.distanceM)) {
      return { message: `Non-finite constraint distance for point constraint ${cIndex} (${label}).`, concrete: false };
    }
    if (atStart.excessM > CONSTRAINT_EPSILON_M) {
      return {
        message: `Point constraint ${cIndex} exceeded limit on ${label} (measured ${(atStart.distanceM * 100).toFixed(2)} cm, limit ${(c.maxDistanceM * 100).toFixed(2)} cm${c.minDistanceM !== undefined ? `, min ${(c.minDistanceM * 100).toFixed(2)} cm` : ""}).`,
        concrete: true,
      };
    }
    for (let i = start; i < end; i += 1) {
      const cert = certifyConstraintInterval(samples[i], samples[i + 1], c, radiusM, budget);
      if (cert.status === "violation") {
        return {
          message: `Point constraint ${cIndex} exceeded limit on ${label} (measured ${(cert.distanceM * 100).toFixed(2)} cm, limit ${(c.maxDistanceM * 100).toFixed(2)} cm${c.minDistanceM !== undefined ? `, min ${(c.minDistanceM * 100).toFixed(2)} cm` : ""}).`,
          concrete: true,
        };
      }
      if (cert.status === "unknown") {
        return {
          message: `Point constraint ${cIndex} continuous interpolation check was inconclusive on ${label} (numerical margin or subdivision budget).`,
          concrete: false,
        };
      }
    }
  }
  return undefined;
}

/**
 * Authoritative zero-slack check of `fineConstraints` against exported samples,
 * densified binary `.bdx` samples, and dense validation samples using conservative
 * continuous interval certification.
 */
export function pointConstraintIssue(
  planningInput: PlannerInput,
  result: PlannerResult,
  fineConstraints: readonly PointConstraint[],
): { message: string; concrete: boolean } | undefined {
  if (fineConstraints.length === 0) return undefined;
  const arrivals = result.waypointSampleIndices;
  if (!arrivals || arrivals.length !== planningInput.path.waypoints.length) {
    return { message: "Waypoint arrival indices are missing for point constraint validation.", concrete: false };
  }
  const exportedIssue = certifyPointConstraintsOnSamples(result.samples, arrivals, fineConstraints, "exported samples");
  if (exportedIssue) return exportedIssue;
  if (result.samples.length >= 2) {
    try {
      const canonical = buildCanonicalPathState(planningInput.path, result.samples);
      const densified = densifyRobotSamples(
        result.samples,
        canonical.points.map((point) => point.tangentRad),
        canonical.points.map((point) => point.curvatureInvM),
      );
      const densifiedArrivals = arrivals.map((index) => densified.sourceIndices[index]);
      const binaryIssue = certifyPointConstraintsOnSamples(
        densified.samples,
        densifiedArrivals,
        fineConstraints,
        "densified binary samples",
      );
      if (binaryIssue) return binaryIssue;
    } catch (error) {
      return {
        message: `Binary sample densification failed for point constraint validation: ${error instanceof Error ? error.message : String(error)}`,
        concrete: false,
      };
    }
  }
  const movingResult = result.stationaryActions?.length
    ? {
        ...result,
        samples: result.samples.filter((sample) => !result.stationaryActions!.some((action) => (
          sample.t > action.startTimeS + 1e-4 && sample.t <= action.endTimeS + 1e-4
        ))),
      }
    : result;
  const timedSamples = fixedPathSamples(movingResult);
  const samplesPerSegment = (planningInput.samplesPerSegment ?? DEFAULT_SAMPLES_PER_SEGMENT)
    * (2 ** (result.optimization?.refinementPasses ?? 0));
  const { physicalInput } = canonicalPlanningInput(planningInput);
  const denseSamples = buildDenseValidationSamples(physicalInput, timedSamples, samplesPerSegment);
  const denseArrivals = orderedWaypointSampleIndices(physicalInput.path.waypoints, denseSamples);
  if (denseArrivals.length !== physicalInput.path.waypoints.length) {
    return { message: "Dense validation waypoint arrivals are missing for point constraint validation.", concrete: false };
  }
  return certifyPointConstraintsOnSamples(denseSamples, denseArrivals, fineConstraints, "dense samples");
}

/** Quick point-constraint check on geometry alone (for drawnShapeDescent or pre-filtering). */
export function pointConstraintGeometryExcess(
  path: PathDoc,
  robot: RobotConfig,
  fineConstraints: readonly PointConstraint[],
  marginM = 0,
): number {
  if (fineConstraints.length === 0) return 0;
  const derived = deriveHeadingGeometry(path, robot, DEFAULT_SAMPLES_PER_SEGMENT);
  const rev = path.driveBackward ? Math.PI : 0;
  const poses = derived.sample.pts.map((pt, i) => ({ x: pt.x, y: pt.y, headingRad: derived.head[i] + rev }));
  return measurePointConstraintsOnSamples(poses, derived.wpIdx, fineConstraints, 2, marginM).maxExcessM;
}

// ---------------------------------------------------------------------------
// General Constrained-Geometry Optimization (no move-specific special cases)
// ---------------------------------------------------------------------------

interface KnotSpec {
  required: boolean;
  taskLeg: number;
  stop: boolean;
  collinear: boolean;
  freePos: boolean;
  freeInDir: boolean;
  freeOutDir: boolean;
  freeTheta: boolean;
  posScaleM: number;
  activeConstraints: PointConstraint[];
}

interface KnotState {
  x: number;
  y: number;
  inDir: number;
  outDir: number;
  a: number;
  b: number;
  smooth: boolean;
  theta?: number;
  thetaOn?: boolean;
  rotationDirection?: RouteGeometry["knots"][number]["rotationDirection"];
}

interface FastEvaluation {
  rawExcessM: number;
  marginExcessM: number;
  marginRmsM: number;
  obstaclePenM: number;
  surrogateTimeS: number;
}

interface Stage1Result {
  feasible: boolean;
  strictMargin: boolean;
  geometry: RouteGeometry;
  specs: KnotSpec[];
  state: KnotState[];
  requiredPointIndices: number[];
  eval: FastEvaluation;
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const dist = (a: ControlPoint, b: ControlPoint) => Math.hypot(a.x - b.x, a.y - b.y);

function targetCenterForConstraint(constraint: PointConstraint, headingRad: number): ControlPoint {
  const c = Math.cos(headingRad);
  const s = Math.sin(headingRad);
  return {
    x: constraint.fieldPoint.x - (constraint.robotPoint.x * c - constraint.robotPoint.y * s),
    y: constraint.fieldPoint.y - (constraint.robotPoint.x * s + constraint.robotPoint.y * c),
  };
}

function projectPointForConstraints(
  initial: ControlPoint,
  headingRad: number,
  constraints: readonly PointConstraint[],
  preferCenter: boolean,
): ControlPoint {
  let point = { x: initial.x, y: initial.y };
  const passes = constraints.length > 1 ? 4 : 1;
  for (let pass = 0; pass < passes; pass += 1) {
    for (const c of constraints) {
      const center = targetCenterForConstraint(c, headingRad);
      const minD = c.minDistanceM ?? 0;
      const maxD = c.maxDistanceM;
      if (preferCenter && minD <= 1e-9 && constraints.length === 1) {
        point = { ...center };
        continue;
      }
      const dx = point.x - center.x;
      const dy = point.y - center.y;
      const d = Math.hypot(dx, dy);
      if (preferCenter && minD > 1e-9) {
        const targetR = (minD + maxD) / 2;
        const ux = d > 1e-9 ? dx / d : 1;
        const uy = d > 1e-9 ? dy / d : 0;
        point = { x: center.x + ux * targetR, y: center.y + uy * targetR };
        continue;
      }
      const pad = Math.min(POINT_SEARCH_MARGIN_M * 2, Math.max(0, (maxD - minD) * 0.2));
      if (d > maxD - pad) {
        const targetR = Math.max(minD, maxD - pad);
        if (d > 1e-9) {
          point = { x: center.x + (dx / d) * targetR, y: center.y + (dy / d) * targetR };
        } else {
          point = { ...center };
        }
      } else if (c.minDistanceM !== undefined && d < minD + pad) {
        const targetR = Math.min(maxD, minD + pad);
        const ux = d > 1e-9 ? dx / d : 1;
        const uy = d > 1e-9 ? dy / d : 0;
        point = { x: center.x + ux * targetR, y: center.y + uy * targetR };
      }
    }
  }
  return {
    x: clamp(point.x, FIELD_X_MIN + FIELD_MARGIN_M, FIELD_X_MAX - FIELD_MARGIN_M),
    y: clamp(point.y, FIELD_Y_MIN + FIELD_MARGIN_M, FIELD_Y_MAX - FIELD_MARGIN_M),
  };
}

/** Circular-arc tangent and cubic Bézier handle fit through three ordered points. */
function fitArcHandles(p0: ControlPoint, pMid: ControlPoint, p1: ControlPoint): {
  t0: number;
  tMid: number;
  t1: number;
  k01: number;
  k12: number;
  k02: number;
} {
  const c01 = dist(p0, pMid);
  const c12 = dist(pMid, p1);
  const c02 = dist(p0, p1);
  const ax = pMid.x - p0.x;
  const ay = pMid.y - p0.y;
  const bx = p1.x - p0.x;
  const by = p1.y - p0.y;
  const cross = ax * by - ay * bx;
  const denom = 2 * cross;
  if (Math.abs(cross) > 1e-6 * Math.max(1e-6, c01 * c12) && c01 > 1e-5 && c12 > 1e-5 && c02 > 1e-5) {
    const a2 = ax * ax + ay * ay;
    const b2 = bx * bx + by * by;
    const ox = p0.x + (by * a2 - ay * b2) / denom;
    const oy = p0.y + (ax * b2 - bx * a2) / denom;
    const radius = Math.hypot(p0.x - ox, p0.y - oy);
    if (Number.isFinite(radius) && radius > 1e-4 && radius < 50) {
      const sign = Math.sign(cross);
      const a0 = Math.atan2(p0.y - oy, p0.x - ox);
      const aM = Math.atan2(pMid.y - oy, pMid.x - ox);
      const a1 = Math.atan2(p1.y - oy, p1.x - ox);
      const positiveAngle = (from: number, to: number) => {
        let delta = wrapRadians(to - from);
        if (sign > 0 && delta < 0) delta += 2 * Math.PI;
        if (sign < 0 && delta > 0) delta -= 2 * Math.PI;
        return Math.abs(delta);
      };
      const phi01 = positiveAngle(a0, aM);
      const phi12 = positiveAngle(aM, a1);
      const phi02 = phi01 + phi12;
      if (phi02 < Math.PI * 1.9) {
        const k = (phi: number) => Math.max(MINIMUM_HANDLE_M, (4 / 3) * Math.tan(Math.min(Math.PI * 0.9, phi) / 4) * radius);
        return {
          t0: a0 + sign * (Math.PI / 2),
          tMid: aM + sign * (Math.PI / 2),
          t1: a1 + sign * (Math.PI / 2),
          k01: k(phi01),
          k12: k(phi12),
          k02: k(phi02),
        };
      }
    }
  }
  const fallback = c02 > 1e-6 ? Math.atan2(p1.y - p0.y, p1.x - p0.x) : 0;
  return {
    t0: c01 > 1e-6 ? Math.atan2(pMid.y - p0.y, pMid.x - p0.x) : fallback,
    tMid: fallback,
    t1: c12 > 1e-6 ? Math.atan2(p1.y - pMid.y, p1.x - pMid.x) : fallback,
    k01: Math.max(MINIMUM_HANDLE_M, c01 / 3),
    k12: Math.max(MINIMUM_HANDLE_M, c12 / 3),
    k02: Math.max(MINIMUM_HANDLE_M, c02 / 3),
  };
}

function buildSpecs(
  task: PathDoc,
  taskConstraints: readonly PointConstraint[],
  requiredPointIndices: readonly number[],
  knotCount: number,
  tankDrive: boolean,
): KnotSpec[] {
  const laws = segmentHeadingLaws(task, tankDrive);
  const fineConstraints = remapPointConstraintsToFine(taskConstraints, requiredPointIndices);
  const reqMap = new Map<number, number>(requiredPointIndices.map((knotIdx, leg) => [knotIdx, leg]));
  const flexibleLegs = new Set<number>();
  for (const c of taskConstraints) {
    if (!c.flexibleWaypoints) continue;
    for (let w = c.startWaypoint; w <= c.endWaypoint; w += 1) {
      if (w > 0 && w < task.waypoints.length - 1 && !task.waypoints[w].stop) flexibleLegs.add(w);
    }
  }
  const specs: KnotSpec[] = [];
  for (let k = 0; k < knotCount; k += 1) {
    const taskLeg = reqMap.get(k) ?? -1;
    const required = taskLeg >= 0;
    const wp = required ? task.waypoints[taskLeg] : undefined;
    const stop = k === 0 || k === knotCount - 1 || Boolean(wp?.stop);
    const collinear = k > 0 && k < knotCount - 1 && !stop;
    const activeConstraints = fineConstraints.filter((c) => k >= c.startWaypoint && k <= c.endWaypoint);
    const freePos = !required || (k > 0 && k < knotCount - 1 && !stop && flexibleLegs.has(taskLeg));
    const departure = required && wp ? waypointHeadingSemantics(wp, taskLeg, laws).tangentDepartureDeg : undefined;
    const freeInDir = k > 0 && (!collinear || departure === undefined);
    const freeOutDir = k < knotCount - 1 && departure === undefined;
    const freeTheta = !required && activeConstraints.length > 0 && !tankDrive;
    const minTol = activeConstraints.length > 0
      ? Math.min(...activeConstraints.map((c) => c.maxDistanceM - (c.minDistanceM ?? 0)))
      : 0.5;
    const posScaleM = activeConstraints.length > 0
      ? clamp(minTol * 0.55, 0.008, 0.35)
      : 0.35;
    specs.push({
      required,
      taskLeg,
      stop,
      collinear,
      freePos,
      freeInDir,
      freeOutDir,
      freeTheta,
      posScaleM,
      activeConstraints,
    });
  }
  return specs;
}

function geometryToState(geometry: RouteGeometry, specs: readonly KnotSpec[]): KnotState[] {
  const n = geometry.knots.length;
  return geometry.knots.map((knot, k) => {
    const spec = specs[k];
    const inDx = knot.x - knot.prevC.x;
    const inDy = knot.y - knot.prevC.y;
    const outDx = knot.nextC.x - knot.x;
    const outDy = knot.nextC.y - knot.y;
    const aRaw = Math.hypot(inDx, inDy);
    const bRaw = Math.hypot(outDx, outDy);
    const prev = geometry.knots[Math.max(0, k - 1)];
    const next = geometry.knots[Math.min(n - 1, k + 1)];
    let inDir = aRaw > 1e-6 ? Math.atan2(inDy, inDx) : Math.atan2(knot.y - prev.y, knot.x - prev.x);
    let outDir = bRaw > 1e-6 ? Math.atan2(outDy, outDx) : Math.atan2(next.y - knot.y, next.x - knot.x);
    if (spec.collinear) {
      const dir = bRaw > 1e-6 ? outDir : inDir;
      inDir = dir;
      outDir = dir;
    }
    const prevChord = k > 0 ? dist(prev, knot) : dist(knot, next);
    const nextChord = k < n - 1 ? dist(knot, next) : dist(prev, knot);
    const a = Math.max(MINIMUM_HANDLE_M, aRaw > 1e-6 ? aRaw : Math.max(MINIMUM_HANDLE_M, prevChord / 3));
    const b = Math.max(MINIMUM_HANDLE_M, bRaw > 1e-6 ? bRaw : Math.max(MINIMUM_HANDLE_M, nextChord / 3));
    return {
      x: knot.x,
      y: knot.y,
      inDir,
      outDir,
      a,
      b,
      smooth: spec.collinear ? true : Boolean(knot.smooth),
      ...(knot.thetaOn === true && Number.isFinite(knot.theta)
        ? { thetaOn: true, theta: knot.theta, ...(knot.rotationDirection ? { rotationDirection: knot.rotationDirection } : {}) }
        : {}),
    };
  });
}

function stateToGeometry(
  state: readonly KnotState[],
  specs: readonly KnotSpec[],
  requiredPointIndices: readonly number[],
): RouteGeometry {
  const n = state.length;
  const knots = state.map((s, k) => {
    const spec = specs[k];
    const inDir = spec.collinear ? s.outDir : (k === 0 ? s.outDir : s.inDir);
    const outDir = spec.collinear ? s.outDir : (k === n - 1 ? s.inDir : s.outDir);
    const a = k === 0 ? s.b : Math.max(MINIMUM_HANDLE_M, s.a);
    const b = k === n - 1 ? s.a : Math.max(MINIMUM_HANDLE_M, s.b);
    return {
      x: s.x,
      y: s.y,
      prevC: { x: s.x - Math.cos(inDir) * a, y: s.y - Math.sin(inDir) * a },
      nextC: { x: s.x + Math.cos(outDir) * b, y: s.y + Math.sin(outDir) * b },
      smooth: spec.collinear ? true : s.smooth,
      ...(s.thetaOn === true && Number.isFinite(s.theta)
        ? { thetaOn: true, theta: s.theta, ...(s.rotationDirection ? { rotationDirection: s.rotationDirection } : {}) }
        : {}),
    };
  });
  return { version: 1, knots, requiredPointIndices: [...requiredPointIndices] };
}

function cloneState(state: readonly KnotState[]): KnotState[] {
  return state.map((k) => ({ ...k }));
}

function segmentHandleBounds(state: readonly KnotState[], segment: number): { minM: number; maxM: number } {
  const chord = dist(state[segment], state[segment + 1]);
  // Keep cubic handles proportional to chord length so short segments do not form cusps and long
  // segments do not inflate handles that create curvature spikes invisible to coarse timing grids.
  const minM = Math.max(MINIMUM_HANDLE_M, Math.min(0.12, chord * 0.20));
  const maxM = Math.max(minM * 2, chord * 0.70);
  return { minM, maxM };
}

function evaluateGeometryFast(
  task: PathDoc,
  taskConstraints: readonly PointConstraint[],
  robot: RobotConfig,
  model: RouteFieldModel,
  geometry: RouteGeometry,
  withTiming: boolean,
  marginM: number,
  checkSweep = false,
): FastEvaluation {
  for (const knot of geometry.knots) {
    if (knot.x < FIELD_X_MIN + 1e-4 || knot.x > FIELD_X_MAX - 1e-4
      || knot.y < FIELD_Y_MIN + 1e-4 || knot.y > FIELD_Y_MAX - 1e-4) {
      return { rawExcessM: 10, marginExcessM: 10, marginRmsM: 10, obstaclePenM: 10, surrogateTimeS: Number.POSITIVE_INFINITY };
    }
  }
  let path: PathDoc;
  try {
    path = routePlanningPath(task, geometry, taskConstraints);
  } catch {
    return { rawExcessM: 10, marginExcessM: 10, marginRmsM: 10, obstaclePenM: 10, surrogateTimeS: Number.POSITIVE_INFINITY };
  }
  const rev = path.driveBackward ? Math.PI : 0;
  let pts: ReadonlyArray<{ x: number; y: number }>;
  let head: readonly number[];
  let wpIdx: readonly number[];
  let surrogateTimeS = Number.POSITIVE_INFINITY;
  if (withTiming) {
    const derived = PM.derivePath(path, robot, DEFAULT_SAMPLES_PER_SEGMENT, { skipStationaryActions: true });
    pts = derived.sample.pts;
    head = derived.metrics.head;
    wpIdx = derived.wpIdx;
    surrogateTimeS = Number.isFinite(derived.prof.totalTime) && derived.prof.totalTime > 0
      ? derived.prof.totalTime
      : Number.POSITIVE_INFINITY;
  } else {
    const derived = deriveHeadingGeometry(path, robot, DEFAULT_SAMPLES_PER_SEGMENT);
    pts = derived.sample.pts;
    head = derived.head;
    wpIdx = derived.wpIdx;
  }
  const poses = pts.map((pt, i) => ({ x: pt.x, y: pt.y, headingRad: head[i] + rev }));
  const fineConstraints = remapPointConstraintsToFine(taskConstraints, geometry.requiredPointIndices);
  const rawM = measurePointConstraintsOnSamples(poses, wpIdx, fineConstraints, 2, 0);
  const marginMResult = marginM > 0
    ? measurePointConstraintsOnSamples(poses, wpIdx, fineConstraints, 2, marginM)
    : rawM;

  let obstaclePenM = 0;
  const sweepBudget = { remaining: 8192 };
  for (let i = 0; i < poses.length; i += 1) {
    const pose = poses[i];
    if (pointBoxClear(pose, model)) continue;
    const gap = poseClearance(pose, model);
    if (gap <= CLEARANCE_SEARCH_MARGIN_M) {
      obstaclePenM = Math.max(obstaclePenM, CLEARANCE_SEARCH_MARGIN_M - gap);
    } else if (checkSweep && i > 0 && gap < 0.08 && obstaclePenM === 0) {
      const status = routeSweepStatus(poses[i - 1], pose, model, sweepBudget);
      if (status !== "clear") obstaclePenM = Math.max(obstaclePenM, 0.004);
    }
  }
  return {
    rawExcessM: rawM.maxExcessM,
    marginExcessM: marginMResult.maxExcessM,
    marginRmsM: marginMResult.rmsExcessM,
    obstaclePenM,
    surrogateTimeS,
  };
}

/** Builds a clean base geometry on `task`, optionally fitting circular arcs on constrained segments and splitting them. */
function buildStructuredGeometry(
  task: PathDoc,
  seed: RouteGeometry,
  taskConstraints: readonly PointConstraint[],
  robot: RobotConfig,
  splitsPerConstrainedSegment: number,
  fitArcs: boolean,
): RouteGeometry | undefined {
  const tankDrive = robot.drive === "tank";
  const laws = segmentHeadingLaws(task, tankDrive);
  const rev = task.driveBackward ? Math.PI : 0;
  // Start from the required knots of `seed` so existing handles on unconstrained legs are preserved when possible.
  const baseKnots = seed.requiredPointIndices.map((idx) => ({ ...seed.knots[idx] }));
  const baseGeom: RouteGeometry = {
    version: 1,
    knots: baseKnots,
    requiredPointIndices: baseKnots.map((_, i) => i),
  };
  const basePath = routePlanningPath(task, baseGeom, taskConstraints);
  const derived = deriveHeadingGeometry(basePath, robot, DEFAULT_SAMPLES_PER_SEGMENT);
  const knotHeadings = derived.wpIdx.map((idx) => derived.head[idx] + rev);

  const constrainedLegs = new Map<number, PointConstraint[]>();
  for (const c of taskConstraints) {
    for (let leg = c.startWaypoint; leg < c.endWaypoint; leg += 1) {
      const list = constrainedLegs.get(leg) ?? [];
      list.push(c);
      constrainedLegs.set(leg, list);
    }
  }

  // First project flexible required knots into their constraint sets if they violate them.
  const positions = baseKnots.map((k, leg) => {
    const active = taskConstraints.filter((c) => c.flexibleWaypoints && leg >= c.startWaypoint && leg <= c.endWaypoint);
    if (leg === 0 || leg === baseKnots.length - 1 || task.waypoints[leg].stop || active.length === 0) {
      return { x: k.x, y: k.y };
    }
    const check = active.some((c) => pointExcessAtPose({ x: k.x, y: k.y, headingRad: knotHeadings[leg] }, c, 0).excessM > 0);
    return check ? projectPointForConstraints(k, knotHeadings[leg], active, false) : { x: k.x, y: k.y };
  });

  const points: Array<{
    x: number;
    y: number;
    required: boolean;
    taskLeg: number;
    headingRad: number;
    thetaOn?: boolean;
    theta?: number;
  }> = [];
  const requiredIndices: number[] = [];

  for (let leg = 0; leg < task.waypoints.length; leg += 1) {
    requiredIndices.push(points.length);
    points.push({
      x: positions[leg].x,
      y: positions[leg].y,
      required: true,
      taskLeg: leg,
      headingRad: knotHeadings[leg],
    });
    if (leg === task.waypoints.length - 1) break;
    const segConstraints = constrainedLegs.get(leg);
    if (segConstraints && splitsPerConstrainedSegment > 0) {
      const h0 = knotHeadings[leg];
      const h1 = knotHeadings[leg + 1];
      const dH = movingTurnDelta(h0, h1, task.waypoints[leg + 1].rotationDirection);
      const p0 = positions[leg];
      const p1 = positions[leg + 1];
      const c1 = baseKnots[leg].nextC;
      const c2 = baseKnots[leg + 1].prevC;
      const count = splitsPerConstrainedSegment;
      for (let m = 1; m <= count; m += 1) {
        const u = m / (count + 1);
        const hM = h0 + dH * u;
        const bezPt = bez(p0, c1, c2, p1, u);
        const projected = projectPointForConstraints(bezPt, hM, segConstraints, true);
        points.push({
          x: projected.x,
          y: projected.y,
          required: false,
          taskLeg: -1,
          headingRad: hM,
          thetaOn: !tankDrive,
          theta: !tankDrive ? wrapDegrees((hM - rev) * R2D) : undefined,
        });
      }
    }
  }
  if (points.length > MAX_ROUTE_KNOTS) return undefined;

  const n = points.length;
  const fineConstraints = remapPointConstraintsToFine(taskConstraints, requiredIndices);
  const segArcFit = new Map<number, ReturnType<typeof fitArcHandles>>();
  if (fitArcs) {
    for (let k = 0; k < n - 1; k += 1) {
      const segC = fineConstraints.filter((c) => k >= c.startWaypoint && k + 1 <= c.endWaypoint);
      if (segC.length === 0) continue;
      const p0 = points[k];
      const p1 = points[k + 1];
      const hMid = p0.headingRad + movingTurnDelta(p0.headingRad, p1.headingRad) * 0.5;
      const midPt = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
      const projectedMid = projectPointForConstraints(midPt, hMid, segC, true);
      segArcFit.set(k, fitArcHandles(p0, projectedMid, p1));
    }
  }

  const knots: RouteGeometry["knots"] = points.map((pt, k) => {
    const prev = points[Math.max(0, k - 1)];
    const next = points[Math.min(n - 1, k + 1)];
    const wp = pt.required ? task.waypoints[pt.taskLeg] : undefined;
    const stop = k === 0 || k === n - 1 || Boolean(wp?.stop);
    const inArc = segArcFit.get(k - 1);
    const outArc = segArcFit.get(k);
    let inDir = k > 0 ? Math.atan2(pt.y - prev.y, pt.x - prev.x) : Math.atan2(next.y - pt.y, next.x - pt.x);
    let outDir = k < n - 1 ? Math.atan2(next.y - pt.y, next.x - pt.x) : inDir;
    let a = k > 0 ? Math.max(MINIMUM_HANDLE_M, dist(prev, pt) / 3) : Math.max(MINIMUM_HANDLE_M, dist(pt, next) / 3);
    let b = k < n - 1 ? Math.max(MINIMUM_HANDLE_M, dist(pt, next) / 3) : a;

    if (inArc && outArc) {
      const ux = Math.cos(inArc.t1) + Math.cos(outArc.t0);
      const uy = Math.sin(inArc.t1) + Math.sin(outArc.t0);
      const avg = Math.hypot(ux, uy) > 1e-6 ? Math.atan2(uy, ux) : outArc.t0;
      inDir = avg;
      outDir = avg;
      a = inArc.k02;
      b = outArc.k02;
    } else if (outArc) {
      inDir = outArc.t0;
      outDir = outArc.t0;
      b = outArc.k02;
      if (k > 0) a = Math.max(MINIMUM_HANDLE_M, Math.min(dist(prev, pt) * 0.28, 0.45));
    } else if (inArc) {
      inDir = inArc.t1;
      outDir = inArc.t1;
      a = inArc.k02;
      if (k < n - 1) b = Math.max(MINIMUM_HANDLE_M, Math.min(dist(pt, next) * 0.28, 0.45));
    } else if (!stop) {
      const ux = Math.cos(inDir) + Math.cos(outDir);
      const uy = Math.sin(inDir) + Math.sin(outDir);
      const bis = Math.hypot(ux, uy) > 1e-6 ? Math.atan2(uy, ux) : Math.atan2(next.y - prev.y, next.x - prev.x);
      inDir = bis;
      outDir = bis;
    } else if (k === 0 && segArcFit.has(1)) {
      const firstHandle = { x: next.x - Math.cos(segArcFit.get(1)!.t0) * Math.min(dist(pt, next) * 0.35, 0.7), y: next.y - Math.sin(segArcFit.get(1)!.t0) * Math.min(dist(pt, next) * 0.35, 0.7) };
      outDir = Math.atan2(firstHandle.y - pt.y, firstHandle.x - pt.x);
      inDir = outDir;
    } else if (k === n - 1 && segArcFit.has(n - 3)) {
      const prevHandle = { x: prev.x + Math.cos(segArcFit.get(n - 3)!.t1) * Math.min(dist(prev, pt) * 0.35, 0.7), y: prev.y + Math.sin(segArcFit.get(n - 3)!.t1) * Math.min(dist(prev, pt) * 0.35, 0.7) };
      inDir = Math.atan2(pt.y - prevHandle.y, pt.x - prevHandle.x);
      outDir = inDir;
    }

    const departure = pt.required && wp ? waypointHeadingSemantics(wp, pt.taskLeg, laws).tangentDepartureDeg : undefined;
    if (departure !== undefined) {
      outDir = departure * D2R;
      if (!stop) inDir = outDir;
    }
    return {
      x: pt.x,
      y: pt.y,
      prevC: { x: pt.x - Math.cos(inDir) * a, y: pt.y - Math.sin(inDir) * a },
      nextC: { x: pt.x + Math.cos(outDir) * b, y: pt.y + Math.sin(outDir) * b },
      smooth: !stop,
      ...(pt.thetaOn && Number.isFinite(pt.theta) ? { thetaOn: true, theta: pt.theta } : {}),
    };
  });

  return { version: 1, knots, requiredPointIndices: requiredIndices };
}

/** Grafts visibility-graph detours onto unconstrained legs that collide with obstacles. */
function buildDetourGeometries(
  task: PathDoc,
  seed: RouteGeometry,
  taskConstraints: readonly PointConstraint[],
  robot: RobotConfig,
  model: RouteFieldModel,
  giveUp: () => boolean,
): RouteGeometry[] {
  const constrainedLegs = new Set<number>();
  for (const c of taskConstraints) {
    for (let leg = c.startWaypoint; leg < c.endWaypoint; leg += 1) constrainedLegs.add(leg);
  }
  // Nudge any flexible waypoint that sits inside/grazing an obstacle so visibility edges can connect to it.
  const nudgedTaskWaypoints = task.waypoints.map((w, leg) => {
    const active = taskConstraints.filter((c) => c.flexibleWaypoints && leg >= c.startWaypoint && leg <= c.endWaypoint);
    if (leg === 0 || leg === task.waypoints.length - 1 || w.stop || active.length === 0) return w;
    if (pointBoxClear(w, model)) return w;
    const hRad = w.theta * D2R + (task.driveBackward ? Math.PI : 0);
    let bestPt = { x: w.x, y: w.y };
    let bestGap = poseClearance({ ...bestPt, headingRad: hRad }, model);
    if (bestGap > CLEARANCE_SEARCH_MARGIN_M) return w;
    const step = Math.min(0.05, ...active.map((c) => c.maxDistanceM));
    for (let angle = 0; angle < Math.PI * 2; angle += Math.PI / 6) {
      const candidate = projectPointForConstraints(
        { x: w.x + Math.cos(angle) * step, y: w.y + Math.sin(angle) * step },
        hRad,
        active,
        false,
      );
      const gap = poseClearance({ ...candidate, headingRad: hRad }, model);
      if (gap > bestGap) {
        bestGap = gap;
        bestPt = candidate;
      }
    }
    return { ...w, x: bestPt.x, y: bestPt.y };
  });
  const graphTask: PathDoc = { ...task, waypoints: nudgedTaskWaypoints };

  const out: RouteGeometry[] = [];
  const seenRoutes = new Set<string>();
  let uniqueRoutes = 0;
  const hasStretch = taskConstraints.some((c) => c.endWaypoint > c.startWaypoint);
  for (const side of [0, 4, -4]) {
    if (giveUp() || uniqueRoutes >= 2) break;
    const route = graphRoute(graphTask, model, side, giveUp, () => {}, constrainedLegs);
    if (!route || route.points.length <= task.waypoints.length) continue;
    const sig = route.points.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(";");
    if (seenRoutes.has(sig)) continue;
    seenRoutes.add(sig);
    uniqueRoutes += 1;

    const splitList = uniqueRoutes === 1 && hasStretch ? [0, 1] : [0];
    for (const splits of splitList) {
      const base = buildStructuredGeometry(graphTask, seed, taskConstraints, robot, splits, true);
      if (!base) continue;
      // Merge outer detour points from `route` with `base`'s constrained segments.
      const mergedKnots: RouteGeometry["knots"] = [];
      const mergedReq: number[] = [];
      for (let leg = 0; leg < task.waypoints.length; leg += 1) {
        const baseStart = base.requiredPointIndices[leg];
        mergedReq.push(mergedKnots.length);
        mergedKnots.push({ ...base.knots[baseStart] });
        if (leg === task.waypoints.length - 1) break;
        if (constrainedLegs.has(leg)) {
          const baseEnd = base.requiredPointIndices[leg + 1];
          for (let k = baseStart + 1; k < baseEnd; k += 1) mergedKnots.push({ ...base.knots[k] });
        } else {
          const rStart = route.indices[leg];
          const rEnd = route.indices[leg + 1];
          for (let k = rStart + 1; k < rEnd; k += 1) {
            const p = route.points[k];
            const prev = route.points[k - 1];
            const next = route.points[k + 1];
            const inDir = Math.atan2(p.y - prev.y, p.x - prev.x);
            const outDir = Math.atan2(next.y - p.y, next.x - p.x);
            const ux = Math.cos(inDir) + Math.cos(outDir);
            const uy = Math.sin(inDir) + Math.sin(outDir);
            const dir = Math.hypot(ux, uy) > 1e-6 ? Math.atan2(uy, ux) : Math.atan2(next.y - prev.y, next.x - prev.x);
            const a = Math.max(MINIMUM_HANDLE_M, dist(prev, p) * 0.25);
            const b = Math.max(MINIMUM_HANDLE_M, dist(p, next) * 0.25);
            mergedKnots.push({
              x: p.x,
              y: p.y,
              prevC: { x: p.x - Math.cos(dir) * a, y: p.y - Math.sin(dir) * a },
              nextC: { x: p.x + Math.cos(dir) * b, y: p.y + Math.sin(dir) * b },
              smooth: true,
            });
          }
        }
      }
      if (mergedKnots.length > MAX_ROUTE_KNOTS) continue;
      // Align handles on unconstrained endpoints that now connect to detour knots.
      for (let leg = 0; leg < task.waypoints.length - 1; leg += 1) {
        if (constrainedLegs.has(leg)) continue;
        const k0 = mergedReq[leg];
        const k1 = mergedReq[leg + 1];
        if (k1 - k0 <= 1) continue;
        const startPt = mergedKnots[k0];
        const firstDetour = mergedKnots[k0 + 1];
        const lastDetour = mergedKnots[k1 - 1];
        const endPt = mergedKnots[k1];
        if (k0 === 0 || task.waypoints[leg].stop) {
          const dir = Math.atan2(firstDetour.y - startPt.y, firstDetour.x - startPt.x);
          const len = Math.max(MINIMUM_HANDLE_M, dist(startPt, firstDetour) * 0.28);
          startPt.nextC = { x: startPt.x + Math.cos(dir) * len, y: startPt.y + Math.sin(dir) * len };
          if (k0 === 0) startPt.prevC = { x: startPt.x - Math.cos(dir) * len, y: startPt.y - Math.sin(dir) * len };
        }
        if (k1 === mergedKnots.length - 1 || task.waypoints[leg + 1].stop) {
          const dir = Math.atan2(endPt.y - lastDetour.y, endPt.x - lastDetour.x);
          const len = Math.max(MINIMUM_HANDLE_M, dist(lastDetour, endPt) * 0.28);
          endPt.prevC = { x: endPt.x - Math.cos(dir) * len, y: endPt.y - Math.sin(dir) * len };
          if (k1 === mergedKnots.length - 1) endPt.nextC = { x: endPt.x + Math.cos(dir) * len, y: endPt.y + Math.sin(dir) * len };
        }
      }
      out.push({ version: 1, knots: mergedKnots, requiredPointIndices: mergedReq });
    }
  }
  return out;
}

interface StateMove {
  group: string;
  apply: (state: KnotState[], fraction: number) => void;
}

function enumerateMoves(
  specs: readonly KnotSpec[],
  fineConstraints: readonly PointConstraint[],
  scale: number,
  includeDiagonals: boolean,
): StateMove[] {
  const moves: StateMove[] = [];
  const n = specs.length;
  const angStep = 0.32 * scale;
  const lenRatio = 1 + 0.42 * scale;
  const thetaStep = 14 * scale;

  for (let k = 0; k < n; k += 1) {
    const spec = specs[k];
    if (spec.freePos) {
      const step = spec.posScaleM * scale;
      const pushPos = (tangentMul: number, normalMul: number) => {
        moves.push({
          group: `pos:${k}`,
          apply: (st, f) => {
            const dir = st[k].outDir;
            const c = Math.cos(dir);
            const s = Math.sin(dir);
            const dx = (tangentMul * c - normalMul * s) * step * f;
            const dy = (tangentMul * s + normalMul * c) * step * f;
            st[k].x = clamp(st[k].x + dx, FIELD_X_MIN + FIELD_MARGIN_M, FIELD_X_MAX - FIELD_MARGIN_M);
            st[k].y = clamp(st[k].y + dy, FIELD_Y_MIN + FIELD_MARGIN_M, FIELD_Y_MAX - FIELD_MARGIN_M);
          },
        });
      };
      pushPos(1, 0);
      pushPos(-1, 0);
      pushPos(0, 1);
      pushPos(0, -1);
      if (includeDiagonals) {
        const d = Math.SQRT1_2;
        pushPos(d, d);
        pushPos(d, -d);
        pushPos(-d, d);
        pushPos(-d, -d);
      }
    }
    if (spec.collinear) {
      if (spec.freeOutDir) {
        for (const sign of [1, -1]) {
          moves.push({
            group: `dir:${k}`,
            apply: (st, f) => {
              st[k].inDir += sign * angStep * f;
              st[k].outDir = st[k].inDir;
            },
          });
        }
      }
    } else {
      if (spec.freeInDir) {
        for (const sign of [1, -1]) {
          moves.push({
            group: `inDir:${k}`,
            apply: (st, f) => { st[k].inDir += sign * angStep * f; },
          });
        }
      }
      if (spec.freeOutDir) {
        for (const sign of [1, -1]) {
          moves.push({
            group: `outDir:${k}`,
            apply: (st, f) => { st[k].outDir += sign * angStep * f; },
          });
        }
      }
    }
    if (spec.freeTheta) {
      for (const sign of [1, -1]) {
        moves.push({
          group: `theta:${k}`,
          apply: (st, f) => {
            if (st[k].thetaOn && Number.isFinite(st[k].theta)) {
              st[k].theta = wrapDegrees(st[k].theta! + sign * thetaStep * f);
            }
          },
        });
      }
    }
  }

  // Coupled handle moves per segment (matching drawnShapeDescent's segment moves).
  for (let seg = 0; seg < n - 1; seg += 1) {
    for (const [m0, m1] of SEGMENT_HANDLE_MOVES) {
      moves.push({
        group: `seg:${seg}`,
        apply: (st, f) => {
          const { minM, maxM } = segmentHandleBounds(st, seg);
          if (m0 !== 0) st[seg].b = clamp(st[seg].b * (lenRatio ** (m0 * f)), minM, maxM);
          if (m1 !== 0) st[seg + 1].a = clamp(st[seg + 1].a * (lenRatio ** (m1 * f)), minM, maxM);
        },
      });
    }
  }

  // General coupled moves across each multi-waypoint constrained stretch: expand/contract endpoints along tangents,
  // symmetric tangent rotation, and shifting all flexible knots inside the stretch together.
  fineConstraints.forEach((c, cIdx) => {
    if (c.endWaypoint <= c.startWaypoint) return;
    const movable: number[] = [];
    for (let k = c.startWaypoint; k <= c.endWaypoint; k += 1) {
      if (specs[k].freePos) movable.push(k);
    }
    if (movable.length < 2) return;
    const step = clamp((c.maxDistanceM - (c.minDistanceM ?? 0)) * 0.55, 0.008, 0.25) * scale;
    const first = c.startWaypoint;
    const last = c.endWaypoint;
    if (specs[first].freePos && specs[last].freePos) {
      for (const sign of [1, -1]) {
        moves.push({
          group: `stretch:${cIdx}`,
          apply: (st, f) => {
            const d0 = st[first].outDir;
            const d1 = st[last].outDir;
            st[first].x = clamp(st[first].x - sign * Math.cos(d0) * step * f, FIELD_X_MIN + FIELD_MARGIN_M, FIELD_X_MAX - FIELD_MARGIN_M);
            st[first].y = clamp(st[first].y - sign * Math.sin(d0) * step * f, FIELD_Y_MIN + FIELD_MARGIN_M, FIELD_Y_MAX - FIELD_MARGIN_M);
            st[last].x = clamp(st[last].x + sign * Math.cos(d1) * step * f, FIELD_X_MIN + FIELD_MARGIN_M, FIELD_X_MAX - FIELD_MARGIN_M);
            st[last].y = clamp(st[last].y + sign * Math.sin(d1) * step * f, FIELD_Y_MIN + FIELD_MARGIN_M, FIELD_Y_MAX - FIELD_MARGIN_M);
          },
        });
      }
      // Symmetric opposite tangent rotation at stretch ends (helps symmetric two-lobe curves).
      if (specs[first].freeOutDir && specs[last].freeOutDir) {
        for (const sign of [1, -1]) {
          moves.push({
            group: `stretchDir:${cIdx}`,
            apply: (st, f) => {
              st[first].inDir += sign * angStep * f;
              st[first].outDir = st[first].inDir;
              st[last].inDir -= sign * angStep * f;
              st[last].outDir = st[last].inDir;
            },
          });
        }
      }
    }
    for (const [tx, ty] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      moves.push({
        group: `stretch:${cIdx}`,
        apply: (st, f) => {
          const baseDir = Math.atan2(st[last].y - st[first].y, st[last].x - st[first].x);
          const cos = Math.cos(baseDir);
          const sin = Math.sin(baseDir);
          const dx = (tx * cos - ty * sin) * step * f;
          const dy = (tx * sin + ty * cos) * step * f;
          for (const k of movable) {
            st[k].x = clamp(st[k].x + dx, FIELD_X_MIN + FIELD_MARGIN_M, FIELD_X_MAX - FIELD_MARGIN_M);
            st[k].y = clamp(st[k].y + dy, FIELD_Y_MIN + FIELD_MARGIN_M, FIELD_Y_MAX - FIELD_MARGIN_M);
          }
        },
      });
    }
  });

  return moves;
}

function violationOf(ev: FastEvaluation, useMargin: boolean): number {
  return Math.max(useMargin ? ev.marginExcessM : ev.rawExcessM, ev.obstaclePenM);
}

/** Runs fast geometry repair + `PM.derivePath` surrogate descent on one starting topology.
 * Uses deterministic evaluation caps so sequential and parallel runs reach the same curves. */
function runFastStage1(
  task: PathDoc,
  taskConstraints: readonly PointConstraint[],
  robot: RobotConfig,
  model: RouteFieldModel,
  initial: RouteGeometry,
  giveUp: () => boolean,
  stage1DeadlineMs: number,
): Stage1Result {
  const specs = buildSpecs(task, taskConstraints, initial.requiredPointIndices, initial.knots.length, robot.drive === "tank");
  const fineConstraints = remapPointConstraintsToFine(taskConstraints, initial.requiredPointIndices);
  let state = geometryToState(initial, specs);
  // Enforce smooth handle floors immediately so no starting curve has a near-zero handle cusp.
  for (let seg = 0; seg < state.length - 1; seg += 1) {
    const { minM, maxM } = segmentHandleBounds(state, seg);
    state[seg].b = clamp(state[seg].b, minM, maxM);
    state[seg + 1].a = clamp(state[seg + 1].a, minM, maxM);
  }
  let geom = stateToGeometry(state, specs, initial.requiredPointIndices);
  let fastEvals = 0;
  const maxFastEvals = 1600;
  const expired = () => giveUp() || fastEvals >= maxFastEvals || performance.now() >= stage1DeadlineMs;

  let cur = evaluateGeometryFast(task, taskConstraints, robot, model, geom, true, POINT_SEARCH_MARGIN_M, false);
  fastEvals += 1;
  // Combine peak violation with RMS excess so symmetric two-lobe curves don't stall minimax repair.
  const repairScore = (ev: FastEvaluation) => Math.max(ev.marginExcessM, ev.obstaclePenM) + 0.35 * ev.marginRmsM;
  const isBetterRepair = (a: FastEvaluation, b: FastEvaluation) => {
    const aFeas = violationOf(a, true) <= 0;
    const bFeas = violationOf(b, true) <= 0;
    if (aFeas !== bFeas) return aFeas;
    const sa = repairScore(a);
    const sb = repairScore(b);
    if (sa < sb - 1e-6) return true;
    if (sa > sb + 1e-6) return false;
    const ra = Math.max(a.rawExcessM, a.obstaclePenM);
    const rb = Math.max(b.rawExcessM, b.obstaclePenM);
    if (ra < rb - 1e-6) return true;
    if (ra > rb + 1e-6) return false;
    return a.surrogateTimeS < b.surrogateTimeS - 1e-4;
  };

  // Phase 1a: Repair constraint or obstacle violations using cheap geometry-only evaluations.
  if (violationOf(cur, true) > 0) {
    for (const scale of [1.2, 0.55, 0.25, 0.1, 0.04]) {
      if (expired() || violationOf(cur, true) <= 0) break;
      const moves = enumerateMoves(specs, fineConstraints, scale, true);
      for (let round = 0; round < 3 && violationOf(cur, true) > 0 && !expired(); round += 1) {
        let improved = false;
        for (const move of moves) {
          if (expired() || violationOf(cur, true) <= 0) break;
          const next = cloneState(state);
          move.apply(next, 1);
          const nextGeom = stateToGeometry(next, specs, initial.requiredPointIndices);
          const ev = evaluateGeometryFast(task, taskConstraints, robot, model, nextGeom, false, POINT_SEARCH_MARGIN_M, false);
          fastEvals += 1;
          if (isBetterRepair(ev, cur)) {
            state = next;
            geom = nextGeom;
            cur = ev;
            improved = true;
          }
        }
        if (!improved) break;
      }
    }
    cur = evaluateGeometryFast(task, taskConstraints, robot, model, geom, true, POINT_SEARCH_MARGIN_M, false);
    fastEvals += 1;
  }

  const strictMargin = violationOf(cur, true) <= 0;
  const rawFeasible = Math.max(cur.rawExcessM, cur.obstaclePenM) <= 0;
  if (!strictMargin && !rawFeasible) {
    return {
      feasible: false,
      strictMargin: false,
      geometry: geom,
      specs,
      state,
      requiredPointIndices: initial.requiredPointIndices,
      eval: cur,
    };
  }
  const activeMargin = strictMargin ? POINT_SEARCH_MARGIN_M : 0.0002;
  if (!strictMargin) {
    cur = evaluateGeometryFast(task, taskConstraints, robot, model, geom, true, activeMargin, false);
    fastEvals += 1;
  }
  const isFeasible = (ev: FastEvaluation) => (
    strictMargin
      ? ev.marginExcessM <= 0 && ev.obstaclePenM <= 0
      : ev.rawExcessM <= 0 && ev.obstaclePenM <= 0
  );

  // Reach helper: check cheap geometry feasibility first; pay PM.derivePath only when feasible.
  const reachState = (base: readonly KnotState[], move: StateMove): { next: KnotState[]; nextGeom: RouteGeometry; ev: FastEvaluation } | null => {
    const full = cloneState(base);
    move.apply(full, 1);
    const fullGeom = stateToGeometry(full, specs, initial.requiredPointIndices);
    const fullGeo = evaluateGeometryFast(task, taskConstraints, robot, model, fullGeom, false, activeMargin, false);
    fastEvals += 1;
    if (isFeasible(fullGeo)) {
      const fullEv = evaluateGeometryFast(task, taskConstraints, robot, model, fullGeom, true, activeMargin, false);
      fastEvals += 1;
      return { next: full, nextGeom: fullGeom, ev: fullEv };
    }
    let lo = 0;
    let hi = 1;
    let bestHit: { next: KnotState[]; nextGeom: RouteGeometry; ev: FastEvaluation } | null = null;
    for (let iter = 0; iter < 4; iter += 1) {
      const mid = (lo + hi) / 2;
      const cand = cloneState(base);
      move.apply(cand, mid);
      const candGeom = stateToGeometry(cand, specs, initial.requiredPointIndices);
      const ev = evaluateGeometryFast(task, taskConstraints, robot, model, candGeom, false, activeMargin, false);
      fastEvals += 1;
      if (isFeasible(ev)) {
        lo = mid;
        bestHit = { next: cand, nextGeom: candGeom, ev };
      } else {
        hi = mid;
      }
    }
    if (!bestHit) return null;
    bestHit.ev = evaluateGeometryFast(task, taskConstraints, robot, model, bestHit.nextGeom, true, activeMargin, false);
    fastEvals += 1;
    return isFeasible(bestHit.ev) ? bestHit : null;
  };

  // Phase 1b: Fast surrogate timing descent with strict feasibility.
  for (const scale of [1.0, 0.5, 0.25, 0.12]) {
    if (expired()) break;
    const moves = enumerateMoves(specs, fineConstraints, scale, scale >= 0.5);
    for (let round = 0; round < 2 && !expired(); round += 1) {
      let improved = false;
      for (const move of moves) {
        if (expired()) break;
        const hit = reachState(state, move);
        if (hit && hit.ev.surrogateTimeS < cur.surrogateTimeS - MINIMUM_PROBE_GAIN_S) {
          state = hit.next;
          geom = hit.nextGeom;
          cur = hit.ev;
          improved = true;
        }
      }
      if (!improved) break;
    }
  }

  // Final sweep-checked obstacle verification so Stage 2 starts strictly clear.
  const finalEv = evaluateGeometryFast(task, taskConstraints, robot, model, geom, true, activeMargin, true);
  if (finalEv.obstaclePenM > 0) {
    let sweepCur = finalEv;
    const repairMoves = enumerateMoves(specs, fineConstraints, 0.25, false);
    for (let r = 0; r < 2 && sweepCur.obstaclePenM > 0 && !giveUp(); r += 1) {
      let improved = false;
      for (const move of repairMoves) {
        if (giveUp() || sweepCur.obstaclePenM <= 0) break;
        const next = cloneState(state);
        move.apply(next, 1);
        const nextGeom = stateToGeometry(next, specs, initial.requiredPointIndices);
        const ev = evaluateGeometryFast(task, taskConstraints, robot, model, nextGeom, false, activeMargin, true);
        if (isBetterRepair(ev, sweepCur)) {
          state = next;
          geom = nextGeom;
          sweepCur = ev;
          improved = true;
        }
      }
      if (!improved) break;
    }
    cur = evaluateGeometryFast(task, taskConstraints, robot, model, geom, true, activeMargin, true);
  } else {
    cur = finalEv;
  }

  return {
    feasible: Math.max(cur.rawExcessM, cur.obstaclePenM) <= 0,
    strictMargin: violationOf(cur, true) <= 0,
    geometry: geom,
    specs,
    state,
    requiredPointIndices: initial.requiredPointIndices,
    eval: cur,
  };
}

export interface ConstrainedDescentPace {
  enough: () => boolean;
  giveUp: () => boolean;
  remainingMs: () => number;
  markBudgetHit: () => void;
}

/**
 * General constrained-geometry descent over `PointConstraint[]`.
 *
 * Stage 1 builds candidate topologies (existing curve, 0-split and 1-split constrained stretches,
 * visibility-graph detours on colliding outer legs, and 2-split fallback if needed), repairs any
 * constraint/obstacle violation, and performs fast `PM.derivePath` surrogate descent.
 *
 * Stage 2 refines the winning feasible topology directly against real `probeRouteCandidate`
 * (`fixedGeometryFirstPassTime`) batches via `yield`, so sequential and parallel Optimize execute
 * the exact same search and return the same curve whenever both complete.
 */
export function* constrainedRouteDescent(
  input: PlannerInput,
  pace: ConstrainedDescentPace,
  batchCurves: number,
): Generator<RouteGeometry[], RouteGeometry[], number[]> {
  const constraints = input.pointConstraints;
  if (!constraints || constraints.length === 0) return [];
  const { task, seed, taskConstraints } = routeTaskWithConstraints(input.path, constraints);
  const robot = input.robot;
  const model = routeFieldModel(robot);

  // Build candidate starting topologies (all general, no move-specific logic).
  const starts: RouteGeometry[] = [];
  const seenStart = new Set<string>();
  const addStart = (geom: RouteGeometry | undefined) => {
    if (!geom) return;
    const key = stable(geom);
    if (seenStart.has(key)) return;
    seenStart.add(key);
    starts.push(geom);
  };

  addStart(seed);
  addStart(buildStructuredGeometry(task, seed, taskConstraints, robot, 0, true));
  const hasStretch = taskConstraints.some((c) => c.endWaypoint > c.startWaypoint);
  if (hasStretch) {
    addStart(buildStructuredGeometry(task, seed, taskConstraints, robot, 1, true));
  }

  // Check if any unconstrained leg collides with obstacles; if so, add visibility-graph detour topologies.
  const constrainedLegs = new Set<number>();
  for (const c of taskConstraints) {
    for (let leg = c.startWaypoint; leg < c.endWaypoint; leg += 1) constrainedLegs.add(leg);
  }
  const directNeedDetour = task.waypoints.slice(0, -1).some((w, leg) => (
    !constrainedLegs.has(leg) && !routeLineClear(w, task.waypoints[leg + 1], model)
  )) || starts.some((g) => evaluateGeometryFast(task, taskConstraints, robot, model, g, false, 0).obstaclePenM > 0);

  if (directNeedDetour && !pace.giveUp()) {
    for (const detour of buildDetourGeometries(task, seed, taskConstraints, robot, model, pace.giveUp)) {
      addStart(detour);
    }
  }

  // Rank starts so obstacle-clear and lower-violation topologies run first.
  const rankedStarts = starts
    .map((geom, index) => ({
      geom,
      index,
      init: evaluateGeometryFast(task, taskConstraints, robot, model, geom, false, 0, false),
    }))
    .sort((a, b) => {
      const obsDiff = a.init.obstaclePenM - b.init.obstaclePenM;
      if (Math.abs(obsDiff) > 0.01) return obsDiff;
      const excDiff = a.init.rawExcessM - b.init.rawExcessM;
      if (Math.abs(excDiff) > 0.01) return excDiff;
      return a.index - b.index;
    });

  // Stage 1: run fast repair + surrogate descent on candidate topologies inside a bounded time share.
  const stage1TotalDeadlineMs = performance.now() + Math.min(4800, pace.remainingMs() * 0.45);
  const stage1Results: Stage1Result[] = [];
  for (let i = 0; i < rankedStarts.length; i += 1) {
    const item = rankedStarts[i];
    if (pace.giveUp()) {
      pace.markBudgetHit();
      break;
    }
    // Once we have two feasible topologies, skip remaining starts deeply embedded in obstacles.
    if (stage1Results.length >= 2 && item.init.obstaclePenM > 0.15) continue;
    if (stage1Results.length > 0 && performance.now() >= stage1TotalDeadlineMs) break;
    const perStartDeadlineMs = stage1Results.length === 0
      ? performance.now() + Math.min(4800, Math.max(100, pace.remainingMs() * 0.5))
      : stage1TotalDeadlineMs;
    const res = runFastStage1(task, taskConstraints, robot, model, item.geom, pace.giveUp, perStartDeadlineMs);
    if (res.feasible) stage1Results.push(res);
  }

  // If no 0-split or 1-split topology achieved feasibility on a multi-waypoint stretch, try 2 interior knots.
  if (stage1Results.length === 0 && hasStretch && !pace.giveUp()) {
    const split2 = buildStructuredGeometry(task, seed, taskConstraints, robot, 2, true);
    if (split2) {
      const res = runFastStage1(task, taskConstraints, robot, model, split2, pace.giveUp, performance.now() + Math.min(3500, Math.max(100, pace.remainingMs() * 0.4)));
      if (res.feasible) stage1Results.push(res);
    }
  }

  if (stage1Results.length === 0) return [];

  // Deduplicate feasible Stage 1 winners by topology and rank by fast surrogate time.
  const byTopology = new Map<string, Stage1Result>();
  for (const res of stage1Results) {
    const key = `${res.requiredPointIndices.join(",")}:${res.geometry.knots.length}`;
    const prev = byTopology.get(key);
    if (!prev || res.eval.surrogateTimeS < prev.eval.surrogateTimeS) byTopology.set(key, res);
  }
  const finalists = [...byTopology.values()]
    .sort((a, b) => a.eval.surrogateTimeS - b.eval.surrogateTimeS)
    .slice(0, 3);

  // Stage 2: time finalists and refine the best topology directly on real probeRouteCandidate.
  const timed = new Map<string, number>();
  const timeOf = (geom: RouteGeometry) => timed.get(stable(geom)) ?? Number.POSITIVE_INFINITY;
  function* probeBatch(candidates: readonly RouteGeometry[], stop: () => boolean): Generator<RouteGeometry[], boolean, number[]> {
    const unique: RouteGeometry[] = [];
    const seen = new Set<string>();
    for (const g of candidates) {
      const key = stable(g);
      if (timed.has(key) || seen.has(key)) continue;
      seen.add(key);
      unique.push(g);
    }
    for (let from = 0; from < unique.length; from += batchCurves) {
      if (stop()) {
        pace.markBudgetHit();
        return false;
      }
      const batch = unique.slice(from, from + batchCurves);
      const times = yield batch;
      batch.forEach((g, idx) => {
        const t = times[idx];
        timed.set(stable(g), Number.isFinite(t) && t > 0 ? t : Number.POSITIVE_INFINITY);
      });
    }
    return true;
  }

  if (!(yield* probeBatch(finalists.map((f) => f.geometry), pace.giveUp))) {
    return finalists.map((f) => f.geometry);
  }

  finalists.sort((a, b) => timeOf(a.geometry) - timeOf(b.geometry));
  const winner = finalists[0];
  let bestState = cloneState(winner.state);
  let bestGeom = winner.geometry;
  let bestTimeS = timeOf(bestGeom);
  const specs = winner.specs;
  const reqIdx = winner.requiredPointIndices;
  const fineConstraints = remapPointConstraintsToFine(taskConstraints, reqIdx);
  const activeMargin = winner.strictMargin ? POINT_SEARCH_MARGIN_M : 0.0002;
  const checkpoints: RouteGeometry[] = [bestGeom];

  const evalFeasibleGeom = (geom: RouteGeometry, withTiming: boolean): FastEvaluation | null => {
    const ev = evaluateGeometryFast(task, taskConstraints, robot, model, geom, withTiming, activeMargin, true);
    const ok = winner.strictMargin
      ? ev.marginExcessM <= 0 && ev.obstaclePenM <= 0
      : ev.rawExcessM <= 0 && ev.obstaclePenM <= 0;
    return ok ? ev : null;
  };

  const reachFeasible = (base: readonly KnotState[], move: StateMove): { state: KnotState[]; geom: RouteGeometry; frac: number; surrogateTimeS: number } | null => {
    const full = cloneState(base);
    move.apply(full, 1);
    const fullGeom = stateToGeometry(full, specs, reqIdx);
    const fullGeo = evalFeasibleGeom(fullGeom, false);
    if (fullGeo) {
      const fullEv = evalFeasibleGeom(fullGeom, true);
      if (fullEv) return { state: full, geom: fullGeom, frac: 1, surrogateTimeS: fullEv.surrogateTimeS };
    }
    let lo = 0;
    let hi = 1;
    let hit: { state: KnotState[]; geom: RouteGeometry; frac: number } | null = null;
    for (let iter = 0; iter < 4; iter += 1) {
      const mid = (lo + hi) / 2;
      const cand = cloneState(base);
      move.apply(cand, mid);
      const candGeom = stateToGeometry(cand, specs, reqIdx);
      if (evalFeasibleGeom(candGeom, false)) {
        lo = mid;
        hit = { state: cand, geom: candGeom, frac: mid };
      } else {
        hi = mid;
      }
    }
    if (!hit) return null;
    const hitEv = evalFeasibleGeom(hit.geom, true);
    return hitEv ? { ...hit, surrogateTimeS: hitEv.surrogateTimeS } : null;
  };

  // Pre-screen each move group by cheap surrogate time (0.4 ms) before sending to expensive coupled probes (~23 ms).
  const MAX_TRIALS_PER_GROUP = 2;
  const MAX_TRIALS_PER_ROUND = 16;
  stage2: for (const scale of [0.55, 0.24]) {
    if (pace.enough()) {
      pace.markBudgetHit();
      break;
    }
    const allMoves = enumerateMoves(specs, fineConstraints, scale, false);
    let activeGroups: Set<string> | null = null;
    for (let round = 0; round < 2; round += 1) {
      if (pace.enough()) {
        pace.markBudgetHit();
        break stage2;
      }
      const grouped = new Map<string, Array<{ move: StateMove; state: KnotState[]; geom: RouteGeometry; frac: number; surrogateTimeS: number }>>();
      for (const move of allMoves) {
        if (activeGroups && !activeGroups.has(move.group)) continue;
        if (pace.enough()) {
          pace.markBudgetHit();
          break stage2;
        }
        const hit = reachFeasible(bestState, move);
        if (!hit) continue;
        const list = grouped.get(move.group) ?? [];
        list.push({ move, ...hit });
        grouped.set(move.group, list);
      }
      const primary: Array<{ move: StateMove; state: KnotState[]; geom: RouteGeometry; frac: number; surrogateTimeS: number }> = [];
      const secondary: Array<{ move: StateMove; state: KnotState[]; geom: RouteGeometry; frac: number; surrogateTimeS: number }> = [];
      for (const list of grouped.values()) {
        list.sort((a, b) => a.surrogateTimeS - b.surrogateTimeS);
        if (list[0]) primary.push(list[0]);
        for (let idx = 1; idx < Math.min(list.length, MAX_TRIALS_PER_GROUP); idx += 1) secondary.push(list[idx]);
      }
      primary.sort((a, b) => a.surrogateTimeS - b.surrogateTimeS);
      secondary.sort((a, b) => a.surrogateTimeS - b.surrogateTimeS);
      const trials = [...primary, ...secondary].slice(0, MAX_TRIALS_PER_ROUND);
      if (trials.length === 0) break;
      if (!(yield* probeBatch(trials.map((t) => t.geom), pace.enough))) break stage2;

      // Best improving trial per independent move group.
      const bestByGroup = new Map<string, typeof trials[number] & { timeS: number }>();
      for (const trial of trials) {
        const t = timeOf(trial.geom);
        if (!(t < bestTimeS - MINIMUM_PROBE_GAIN_S)) continue;
        const prev = bestByGroup.get(trial.move.group);
        if (!prev || t < prev.timeS) bestByGroup.set(trial.move.group, { ...trial, timeS: t });
      }
      const improving = [...bestByGroup.values()].sort((a, b) => a.timeS - b.timeS);
      if (improving.length === 0) break;

      let chosen = { state: improving[0].state, geom: improving[0].geom, timeS: improving[0].timeS };
      if (improving.length > 1) {
        // Combine non-conflicting improving moves greedily while staying feasible.
        const combined = cloneState(bestState);
        let applied = 0;
        for (const item of improving) {
          const attempt = cloneState(combined);
          item.move.apply(attempt, item.frac);
          if (evalFeasibleGeom(stateToGeometry(attempt, specs, reqIdx), false)) {
            attempt.forEach((k, idx) => { combined[idx] = k; });
            applied += 1;
          }
        }
        if (applied > 1) {
          const unionGeom = stateToGeometry(combined, specs, reqIdx);
          if (yield* probeBatch([unionGeom], pace.giveUp)) {
            const unionTime = timeOf(unionGeom);
            if (unionTime < chosen.timeS - MINIMUM_PROBE_GAIN_S) {
              chosen = { state: combined, geom: unionGeom, timeS: unionTime };
            }
          }
        }
      }
      const gainS = bestTimeS - chosen.timeS;
      bestState = chosen.state;
      bestGeom = chosen.geom;
      bestTimeS = chosen.timeS;
      checkpoints.push(bestGeom);
      if (gainS < 0.005) break;
      activeGroups = new Set(improving.map((item) => item.move.group));
    }
  }

  // Return best first, followed by checkpoints (finest to coarsest) and other topology winners as fallbacks.
  const ordered = [bestGeom, ...checkpoints.reverse(), ...finalists.slice(1).map((f) => f.geometry)];
  const uniqueOut: RouteGeometry[] = [];
  const outSeen = new Set<string>();
  for (const g of ordered) {
    const key = stable(g);
    if (!outSeen.has(key)) {
      outSeen.add(key);
      uniqueOut.push(g);
    }
  }
  return uniqueOut;
}
