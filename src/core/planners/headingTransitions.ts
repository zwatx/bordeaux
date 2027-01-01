import type { ControlPoint, PathDoc, Waypoint } from "../types";
import { movingTurnDelta, wrapRadians } from "../math/angles";
import { KNOT_MERGE_DISTANCE_M } from "../math/pathRanges";

const EPSILON = 1e-9;

export interface HeadingTransitionWindow {
  rotationPriority: "heading" | "translation";
  waypointIndex: number;
  start: number;
  end: number;
}

export interface HeadingLawAnchor {
  f: number;
  heading: number;
  rotationDirection?: Waypoint["rotationDirection"];
}

export interface HeadingTransitionGoal {
  segmentIndex: number;
  distanceM: number;
  heading: number;
  spanEndIndex: number;
  rotationDirection?: Waypoint["rotationDirection"];
}

/** Whether an anchor asks for a clockwise or counterclockwise turn rather than the shortest one. */
export function isDirected(anchor: { rotationDirection?: Waypoint["rotationDirection"] }): boolean {
  return anchor.rotationDirection === "cw" || anchor.rotationDirection === "ccw";
}

const TANGENT_JOINT_BLEND_DISTANCE_M = 0.18;
const HEADING_JUMP_RAD = Math.PI / 180;
/** Larger jumps get proportionally more than one blend distance, so the turn does not have to stop the robot. */
const HEADING_JUMP_PER_BLEND_RAD = 20 * Math.PI / 180;

function hermite(t: number, span: number, start: number, startSlope: number, end: number, endSlope: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * start
    + (t3 - 2 * t2 + t) * span * startSlope
    + (-2 * t3 + 3 * t2) * end
    + (t3 - t2) * span * endSlope;
}

/**
 * A moving robot cannot jump to the heading that the outgoing law asks for at its waypoint. Turn there over a short
 * distance instead; within one sample, the planner has to slow almost to a stop.
 */
function blendIntoOutgoingLaw(headings: number[], points: readonly { s: number }[], start: number, last: number, jump: number): void {
  const distance = jumpBlendDistance(jump, points[last].s - points[start].s);
  let end = start;
  while (end < last && points[end].s - points[start].s < distance - EPSILON) end += 1;
  blendHeadings(headings, points, start, end);
}

/** Turns from the incoming law onto an anchor at the waypoint where that law ends. */
function blendOntoAnchor(headings: number[], points: readonly { s: number }[], first: number, anchor: number, jump: number): void {
  const distance = jumpBlendDistance(jump, points[anchor].s - points[first].s);
  let start = anchor;
  while (start > first && points[anchor].s - points[start].s < distance - EPSILON) start -= 1;
  blendHeadings(headings, points, start, anchor);
}

/** The heading at a sample, continued backward from the two samples after it. */
function extrapolate(headings: readonly number[], points: readonly { s: number }[], index: number): number {
  const spacing = points[index + 2].s - points[index + 1].s;
  const slope = spacing > EPSILON ? (headings[index + 2] - headings[index + 1]) / spacing : 0;
  return headings[index + 1] - slope * (points[index + 1].s - points[index].s);
}

function jumpBlendDistance(jump: number, segmentLength: number): number {
  return Math.min(TANGENT_JOINT_BLEND_DISTANCE_M * Math.max(1, jump / HEADING_JUMP_PER_BLEND_RAD), segmentLength / 2);
}

/**
 * Replaces the headings between two samples with a smooth turn that keeps the turn rate on either side, as far as that
 * does not carry the robot well past either heading.
 */
function blendHeadings(headings: number[], points: readonly { s: number }[], start: number, end: number): void {
  if (end <= start + 1) return;
  const slope = (first: number, second: number) => {
    const travelled = points[second].s - points[first].s;
    return travelled > EPSILON ? (headings[second] - headings[first]) / travelled : 0;
  };
  const span = points[end].s - points[start].s;
  const startHeading = headings[start], endHeading = headings[end];
  const average = (endHeading - startHeading) / span;
  const bounded = (value: number) => Math.sign(value) * Math.min(Math.abs(value), Math.abs(average) * (value * average > 0 ? 3 : 1));
  const startSlope = bounded(start > 0 ? slope(start - 1, start) : 0);
  const endSlope = bounded(end < headings.length - 1 ? slope(end, end + 1) : slope(end - 1, end));
  for (let index = start + 1; index < end; index += 1) {
    headings[index] = hermite((points[index].s - points[start].s) / span, span, startHeading, startSlope, endHeading, endSlope);
  }
}

/**
 * A path whose samples come this close to its look-at point drives over it: the point's direction flips faster than the
 * robot can follow, or does not exist. Builds before turning smoothly past was added refuse to export exactly these
 * paths, and face the point all along every other one, so no build plans different headings from the same file.
 */
const LOOK_AT_OVER_M = 0.05;
/** On a path that drives over the point, the robot turns past it within this distance. */
const LOOK_AT_TURN_PAST_M = 0.2;

/** Nearest distance from a point to the path between two samples. */
function distanceToInterval(a: ControlPoint, b: ControlPoint, point: ControlPoint): number {
  const dx = b.x - a.x, dy = b.y - a.y, lengthSquared = dx * dx + dy * dy;
  const along = lengthSquared > 0 ? clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared, 0, 1) : 0;
  return Math.hypot(a.x + dx * along - point.x, a.y + dy * along - point.y);
}

/** Sample spans inside `first..last` where the robot drives over and turns past `point`, each with the samples just outside it. */
export function spansOverLookAtPoint(points: readonly ControlPoint[], first: number, last: number, point: ControlPoint): { before: number; after: number }[] {
  const spans: { before: number; after: number }[] = [];
  for (let index = first; index < last; index += 1) {
    if (distanceToInterval(points[index], points[index + 1], point) >= LOOK_AT_TURN_PAST_M) continue;
    const previous = spans.at(-1);
    if (previous?.after === index) previous.after = index + 1;
    else spans.push({ before: index, after: index + 1 });
  }
  return spans.filter(({ before, after }) => points.slice(before, after + 1).some(({ x, y }) => Math.hypot(x - point.x, y - point.y) < LOOK_AT_OVER_M));
}

/**
 * Headings that face `point` from samples `first..last`, written into `headings`. Where the robot drives over the
 * point, it turns smoothly from facing the point ahead to facing it behind; where the path starts or ends over the
 * point, it holds the facing it has on the way out or in.
 */
export function faceLookAtPoint(headings: number[], points: readonly { x: number; y: number; s: number }[], first: number, last: number, point: ControlPoint): void {
  const clear = (index: number) => Math.hypot(point.x - points[index].x, point.y - points[index].y) >= LOOK_AT_TURN_PAST_M;
  for (let index = first; index <= last; index += 1) headings[index] = Math.atan2(point.y - points[index].y, point.x - points[index].x);
  for (const { before, after } of spansOverLookAtPoint(points, first, last, point)) {
    if (!clear(before) || !clear(after)) {
      // With the whole stretch over the point there is no facing to hold, so the robot keeps its direction of travel.
      const held = clear(before) ? headings[before] : clear(after) ? headings[after]
        : Math.atan2(points[after].y - points[before].y, points[after].x - points[before].x);
      for (let index = before; index <= after; index += 1) if (!clear(index)) headings[index] = held;
      continue;
    }
    // Unwrapped from just before the span to just after it, so the turn takes the short way around.
    const start = Math.max(first, before - 1), end = Math.min(last, after + 1);
    const local: number[] = [headings[start]];
    for (let index = start + 1; index <= end; index += 1) {
      local.push(index > before && index < after ? local[index - start - 1] : unwrapFrom(local[index - start - 1], headings[index]));
    }
    blendHeadings(local, points.slice(start, end + 1), before - start, after - start);
    for (let index = before + 1; index < after; index += 1) headings[index] = local[index - start];
  }
}

function smoothSwerveTangentJoints(
  headings: number[],
  segmentLaws: readonly string[],
  transitionBreaks: readonly boolean[],
  waypointIndices: readonly number[],
  points: readonly { s: number; heading?: number }[],
): void {
  // An all-tangent path uses tank-style facing and must retain the exact path tangent.
  // Mixed laws are swerve-facing, so a linked C1 Bézier joint may smooth its facing
  // derivative instead of manufacturing an implicit stop at the authored waypoint.
  if (!segmentLaws.some((law) => law !== "tangent")) return;
  const slope = (first: number, second: number) => {
    const distance = points[second].s - points[first].s;
    return Math.abs(distance) > EPSILON ? (headings[second] - headings[first]) / distance : 0;
  };

  for (let segment = 1; segment < segmentLaws.length; segment += 1) {
    if (segmentLaws[segment - 1] !== "tangent"
      || segmentLaws[segment] !== "tangent"
      || transitionBreaks[segment]) continue;
    const boundary = clamp(waypointIndices[segment], 1, headings.length - 2);
    const previousBoundary = clamp(waypointIndices[segment - 1], 0, boundary - 1);
    const nextBoundary = clamp(waypointIndices[segment + 1], boundary + 1, headings.length - 1);
    const startDistance = Math.max(points[previousBoundary].s, points[boundary].s - TANGENT_JOINT_BLEND_DISTANCE_M);
    const endDistance = Math.min(points[nextBoundary].s, points[boundary].s + TANGENT_JOINT_BLEND_DISTANCE_M);
    let start = previousBoundary;
    while (start < boundary && points[start].s < startDistance - EPSILON) start += 1;
    let end = boundary;
    while (end < nextBoundary && points[end].s < endDistance - EPSILON) end += 1;
    const span = points[end].s - points[start].s;
    if (start >= boundary || end <= boundary || span <= EPSILON) continue;
    const startNeighbor = start > previousBoundary ? start - 1 : start + 1;
    const endNeighbor = end < nextBoundary ? end + 1 : end - 1;
    const startSlope = slope(startNeighbor, start);
    const endSlope = slope(end, endNeighbor);
    const startHeading = headings[start];
    const endHeading = headings[end];
    for (let index = start; index <= end; index += 1) {
      const t = clamp((points[index].s - points[start].s) / span, 0, 1);
      headings[index] = hermite(t, span, startHeading, startSlope, endHeading, endSlope);
    }
  }
}

export function firstHeadingAnchorInDistanceRange<T extends { f: number }>(
  anchors: readonly T[],
  totalDistanceM: number,
  startDistanceM: number,
  endDistanceM: number,
): T | undefined {
  let low = 0;
  let high = anchors.length;
  const minimum = startDistanceM - EPSILON;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const distance = clamp(anchors[middle].f, 0, 1) * totalDistanceM;
    if (distance < minimum) low = middle + 1;
    else high = middle;
  }
  const anchor = anchors[low];
  return anchor && clamp(anchor.f, 0, 1) * totalDistanceM <= endDistanceM + EPSILON
    ? anchor
    : undefined;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function unwrapFrom(previous: number, next: number): number {
  return previous + wrapRadians(next - previous);
}

function smootherStep(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

export function segmentHeadingLaws(path: PathDoc, tankDrive: boolean): string[] {
  return path.waypoints.slice(0, -1).map((waypoint) => {
    const mode = tankDrive ? "tangent" : waypoint.segmentHeadingMode ?? path.headingMode ?? "targets";
    if (mode !== "lookAt") return mode;
    return `lookAt:${waypoint.segmentLookAt?.x ?? ""}:${waypoint.segmentLookAt?.y ?? ""}`;
  });
}

export function headingTransitionWindows(
  _waypoints: readonly Waypoint[],
  segmentLaws: readonly string[],
  transitionBreaks: readonly boolean[],
  waypointFractions: readonly number[],
  _totalDistanceM: number,
  rotationPriority: HeadingTransitionWindow["rotationPriority"] = "translation",
): HeadingTransitionWindow[] {
  const windows: HeadingTransitionWindow[] = [];
  let previousEnd = 0;
  for (let segment = 1; segment < segmentLaws.length; segment += 1) {
    if (segmentLaws[segment] === segmentLaws[segment - 1] || transitionBreaks[segment]) continue;
    const boundary = clamp(waypointFractions[segment] ?? 0, 0, 1);
    // The outgoing heading law owns the path beginning at its waypoint. Legacy
    // priority metadata is ignored; translation and heading are planned as one
    // coupled motion.
    const start = Math.max(previousEnd, boundary);
    const end = clamp(waypointFractions[segment + 1] ?? boundary, boundary, 1);
    // The spline seed constrains heading first; the coupled planner pursues the
    // heading anchor while retiming translation. Neither reads legacy UI policy.
    windows.push({ rotationPriority, waypointIndex: segment, start, end });
    previousEnd = end;
  }
  return windows;
}

/**
 * Finds the first authored heading anchor after a transition into Manual or
 * Targets mode. Those laws are interpolated path-wide, including while another
 * law is active; acquiring their hidden boundary value can therefore point the
 * robot past the next real anchor before reversing back to it.
 */
export function headingTransitionGoals(
  segmentLaws: readonly string[],
  transitionBreaks: readonly boolean[],
  waypointIndices: readonly number[],
  points: readonly { s: number; heading?: number }[],
  anchorsByLaw: {
    manual: readonly HeadingLawAnchor[];
    targets: readonly HeadingLawAnchor[];
  },
): HeadingTransitionGoal[] {
  const totalDistanceM = points.at(-1)?.s ?? 0;
  const goals: HeadingTransitionGoal[] = [];
  for (let segment = 1; segment < segmentLaws.length; segment += 1) {
    const law = segmentLaws[segment];
    if ((law !== "manual" && law !== "targets")
      || segmentLaws[segment - 1] === law
      || transitionBreaks[segment]) continue;

    let spanEndSegment = segment;
    while (spanEndSegment + 1 < segmentLaws.length
      && segmentLaws[spanEndSegment + 1] === law
      && !transitionBreaks[spanEndSegment + 1]) spanEndSegment += 1;

    const boundaryIndex = clamp(waypointIndices[segment], 0, Math.max(0, points.length - 1));
    const spanEndIndex = clamp(waypointIndices[spanEndSegment + 1], boundaryIndex, Math.max(boundaryIndex, points.length - 1));
    const boundaryDistance = points[boundaryIndex]?.s ?? 0;
    const spanEndDistance = points[spanEndIndex]?.s ?? boundaryDistance;
    const anchor = firstHeadingAnchorInDistanceRange(
      anchorsByLaw[law], totalDistanceM, boundaryDistance, spanEndDistance,
    );
    if (!anchor) continue;
    goals.push({
      segmentIndex: segment,
      distanceM: Math.max(boundaryDistance, clamp(anchor.f, 0, 1) * totalDistanceM),
      heading: anchor.heading,
      rotationDirection: anchor.rotationDirection,
      spanEndIndex,
    });
  }
  return goals;
}

export function smoothHeadingTransitions(
  rawHeadings: readonly number[],
  segmentLaws: readonly string[],
  transitionBreaks: readonly boolean[],
  waypointIndices: readonly number[],
  points: readonly { s: number; heading?: number }[],
  waypoints: readonly Waypoint[],
  transitionGoals: readonly HeadingTransitionGoal[] = [],
  incomingBoundaryHeadings: readonly (number | undefined)[] = [],
): number[] {
  if (rawHeadings.length === 0) return [];
  const unwrappedRaw = [rawHeadings[0]];
  for (let index = 1; index < rawHeadings.length; index += 1) {
    unwrappedRaw.push(unwrapFrom(unwrappedRaw[index - 1], rawHeadings[index]));
  }
  const headings = [...unwrappedRaw];
  smoothSwerveTangentJoints(headings, segmentLaws, transitionBreaks, waypointIndices, points);
  const protectedAnchorIndices = new Set<number>();

  for (let segment = 1; segment < segmentLaws.length; segment += 1) {
    if (segmentLaws[segment] === segmentLaws[segment - 1] || transitionBreaks[segment]) continue;
    const boundaryIndex = clamp(waypointIndices[segment], 1, headings.length - 1);
    const nextBoundary = clamp(waypointIndices[segment + 1], boundaryIndex, headings.length - 1);
    let outgoingStart = Math.min(boundaryIndex + 1, nextBoundary);
    while (outgoingStart < nextBoundary && points[outgoingStart].s - points[boundaryIndex].s <= EPSILON) outgoingStart += 1;

    let protectedBefore = -1;
    protectedAnchorIndices.forEach((index) => {
      if (index <= boundaryIndex) protectedBefore = Math.max(protectedBefore, index);
    });
    const boundaryProtected = protectedBefore === boundaryIndex;
    const sampledIncomingTangent = points[boundaryIndex].heading;
    const incomingWaypoint = waypoints[segment];
    const incomingLawHasWaypointAnchor = incomingWaypoint?.thetaOn
      && (segmentLaws[segment - 1] === "manual" || segmentLaws[segment - 1] === "targets");
    const incoming = boundaryProtected
      ? headings[boundaryIndex]
      : incomingLawHasWaypointAnchor
        ? unwrapFrom(headings[boundaryIndex - 1], incomingWaypoint.theta * (Math.PI / 180))
      : Number.isFinite(incomingBoundaryHeadings[segment])
        ? unwrapFrom(headings[boundaryIndex - 1], incomingBoundaryHeadings[segment]!)
      : segmentLaws[segment - 1] === "tangent" && Number.isFinite(sampledIncomingTangent)
        ? unwrapFrom(headings[boundaryIndex - 1], sampledIncomingTangent!)
        : headings[boundaryIndex - 1];

    const transitionGoal = transitionGoals.find((goal) => goal.segmentIndex === segment);
    // With no distance left to reach the first anchor, a robot that stops here turns in place after arriving. A moving
    // one has to finish the turn on the way in.
    const goalAtWaypoint = transitionGoal && !isDirected(transitionGoal)
      && transitionGoal.distanceM - points[boundaryIndex].s <= KNOT_MERGE_DISTANCE_M;
    if (transitionGoal && !(goalAtWaypoint && incomingWaypoint?.stop)) {
      const startIndex = boundaryIndex;
      let anchorIndex = boundaryIndex;
      while (anchorIndex < transitionGoal.spanEndIndex && points[anchorIndex].s < transitionGoal.distanceM - EPSILON) anchorIndex += 1;
      const goalIndex = anchorIndex;

      const startHeading = incoming;
      // Off-grid targets join the outgoing law at the next sample; only exact
      // sampled anchors may replace that sample's heading with the target angle.
      const sampledGoal = Math.abs(points[goalIndex].s - transitionGoal.distanceM) <= EPSILON
        ? transitionGoal.heading
        : unwrappedRaw[goalIndex];
      const goalHeading = startHeading + movingTurnDelta(startHeading, sampledGoal, transitionGoal.rotationDirection);
      const startDistance = points[startIndex].s;
      const endDistance = points[goalIndex].s;
      const span = endDistance - startDistance;
      const secant = span > EPSILON ? (goalHeading - startHeading) / span : 0;
      const limitSlope = (slope: number) => {
        if (Math.abs(secant) <= EPSILON || slope * secant <= 0) return 0;
        return Math.sign(secant) * Math.min(Math.abs(slope), Math.abs(secant) * 3);
      };
      const startDistanceDelta = startIndex > 0 ? points[startIndex].s - points[startIndex - 1].s : 0;
      // Preserve the incoming angular velocity law at the waypoint. If it is
      // initially moving away from the next anchor, the physically continuous
      // solution briefly overshoots and reverses; zeroing that slope creates an
      // infinite angular-acceleration corner and forces translation to stop.
      const startSlope = startDistanceDelta > EPSILON
        ? (startHeading - headings[startIndex - 1]) / startDistanceDelta
        : secant;
      const endDistanceDelta = goalIndex < transitionGoal.spanEndIndex ? points[goalIndex + 1].s - points[goalIndex].s : 0;
      const endSlope = endDistanceDelta > EPSILON
        ? limitSlope((unwrappedRaw[goalIndex + 1] - unwrappedRaw[goalIndex])
          / endDistanceDelta)
        : secant;
      for (let index = startIndex; index <= goalIndex; index += 1) {
        const progress = span > EPSILON
          ? (points[index].s - startDistance) / span
          : 1;
        headings[index] = hermite(clamp(progress, 0, 1), span, startHeading, startSlope, goalHeading, endSlope);
      }

      if (goalIndex < transitionGoal.spanEndIndex) {
        const nextIndex = goalIndex + 1;
        const branchOffset = unwrapFrom(goalHeading, rawHeadings[nextIndex]) - unwrappedRaw[nextIndex];
        for (let index = nextIndex; index <= transitionGoal.spanEndIndex; index += 1) {
          headings[index] = unwrappedRaw[index] + branchOffset;
        }
      }
      // With the goal on a later sample, the slope past the waypoint would be the jump itself.
      if (goalAtWaypoint && goalIndex === boundaryIndex) {
        const previousBoundary = clamp(waypointIndices[segment - 1], 0, boundaryIndex);
        const turn = Math.abs(goalHeading - headings[boundaryIndex - 1]);
        if (turn > HEADING_JUMP_RAD) blendOntoAnchor(headings, points, previousBoundary, boundaryIndex, turn);
      }
      protectedAnchorIndices.add(goalIndex);
      continue;
    }

    const outgoingLaw = segmentLaws[segment];
    if (goalAtWaypoint || outgoingLaw === "tangent" || outgoingLaw.startsWith("lookAt:")) {
      // Tangent and LookAt are continuous heading laws, not a single terminal
      // angle. The incoming law owns the waypoint sample; moving samples after
      // it follow the outgoing law on the nearest unwrapped branch.
      headings[boundaryIndex] = incoming;
      let previous = incoming;
      for (let index = boundaryIndex + 1; index <= nextBoundary; index += 1) {
        headings[index] = unwrapFrom(previous, rawHeadings[index]);
        previous = headings[index];
      }
      // A stopped robot turns in place instead.
      // The path direction at the waypoint is the arriving segment's, so take the departing one from the samples after it.
      const outgoing = outgoingLaw === "tangent" && boundaryIndex + 2 <= nextBoundary
        ? extrapolate(headings, points, boundaryIndex) : rawHeadings[boundaryIndex];
      const jump = Math.abs(wrapRadians(outgoing - incoming));
      if (!incomingWaypoint?.stop && jump > HEADING_JUMP_RAD) {
        blendIntoOutgoingLaw(headings, points, boundaryIndex, nextBoundary, jump);
      }
      continue;
    }

    const outgoing = unwrapFrom(incoming, rawHeadings[outgoingStart]);
    const boundaryHeading = incoming;
    const afterDistance = Math.max(0, points[nextBoundary].s - points[boundaryIndex].s);
    let previous = boundaryHeading;
    const afterStartIndex = boundaryProtected ? boundaryIndex + 1 : boundaryIndex;
    for (let index = afterStartIndex; index <= nextBoundary; index += 1) {
      const base = unwrapFrom(previous, rawHeadings[index === boundaryIndex ? outgoingStart : index]);
      const progress = afterDistance > EPSILON ? (points[index].s - points[boundaryIndex].s) / afterDistance : 1;
      headings[index] = base + (boundaryHeading - outgoing) * (1 - smootherStep(progress));
      previous = headings[index];
    }
  }
  return headings;
}
