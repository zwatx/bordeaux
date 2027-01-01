import { AUTO_HANDLE_LEG_CAP, AUTO_HANDLE_SPAN_RATIO, autoHandles, clampAutoControlForJoint, pairedAutoHandleLength, sample } from "../../core/math/geometry";
import { featureFraction, remapWaypointRange } from "../../core/math/pathRanges";
import { waypointHeadingSemantics } from "../../core/math/waypointHeading";
import { deriveHeadingGeometry } from "../../core/math/pm";
import { buildWaypoints, clampWorldPoint, clone } from "../../core/project/defaults";
import { alignedWaypointHandles } from "../../core/project/waypointHandles";
import { keepLookAt, pathLookAt } from "./pathLookAt";
import type { ControlPoint, PathDoc, RotationDirection, SegmentType, Waypoint } from "../../core/types";

type EditablePath = PathDoc & { _selAfter?: number };

export function alignWaypointHandles(waypoint: Waypoint): void {
  Object.assign(waypoint, alignedWaypointHandles(waypoint), { linked: true, corner: false });
}

export type TangentHandle = "prevC" | "nextC";

/**
 * Which parts of a waypoint's tangent handle shape the adjacent segment: the
 * incoming handle (prevC) belongs to the segment before the waypoint and the
 * outgoing handle (nextC) to the segment after it. Straight segments ignore both
 * handles and an arc follows only its start direction. A clothoid can fall
 * back to a Bézier, which uses both handle lengths.
 */
export function tangentHandleUse(waypoints: readonly Waypoint[], index: number, key: TangentHandle): { direction: boolean; length: boolean } {
  const segment = key === "prevC" ? index - 1 : index;
  if (segment < 0 || segment >= waypoints.length - 1) return { direction: false, length: false };
  const type = waypoints[segment].segType || "bezier";
  if (type === "line") return { direction: false, length: false };
  if (type === "arc") return { direction: key === "nextC", length: false };
  return { direction: true, length: true };
}

/** Travel direction through a handle in degrees, (-180, 180]: incoming runs prevC→waypoint, outgoing waypoint→nextC. */
export function tangentDirectionDeg(waypoint: Pick<Waypoint, "x" | "y" | "prevC" | "nextC">, key: TangentHandle): number {
  const handle = waypoint[key], sign = key === "prevC" ? -1 : 1;
  const degrees = Math.atan2(sign * (handle.y - waypoint.y), sign * (handle.x - waypoint.x)) * 180 / Math.PI;
  return degrees <= -180 ? 180 : degrees === 0 ? 0 : degrees;
}

/**
 * Points one handle along a travel direction, keeping its length. Interior
 * waypoints that do not stop keep both handles collinear, as dragging a handle
 * on the field does, so the opposite handle turns with it at its own length.
 */
export function setTangentDirection(path: PathDoc, index: number, key: TangentHandle, degrees: number): PathDoc {
  const waypoint = path.waypoints[index];
  if (!waypoint || !Number.isFinite(degrees)) return path;
  const radians = (degrees % 360) * Math.PI / 180, ux = Math.cos(radians), uy = Math.sin(radians);
  const lengthOf = (handle: ControlPoint) => Math.hypot(handle.x - waypoint.x, handle.y - waypoint.y);
  // A zero-length handle has no direction, so it takes the inspector's minimum length.
  const place = (handle: TangentHandle, length: number) => {
    const sign = handle === "prevC" ? -1 : 1;
    waypoint[handle] = { x: waypoint.x + sign * ux * length, y: waypoint.y + sign * uy * length };
  };
  place(key, lengthOf(waypoint[key]) || 0.1);
  if (!waypoint.stop && index > 0 && index < path.waypoints.length - 1) {
    const other = key === "prevC" ? "nextC" : "prevC";
    place(other, lengthOf(waypoint[other]));
    waypoint.linked = true; waypoint.corner = false;
  }
  return path;
}

export function remapWaypointRanges(path: PathDoc, oldToNew: Array<number | null>, removedIndex?: number): void {
  path.ranges = (path.ranges || []).map((range) => remapWaypointRange(range, oldToNew, removedIndex, path.waypoints.length));
}

export function setWaypointFacing(path: PathDoc, index: number, degrees: number): PathDoc {
  const waypoint = path.waypoints[index];
  if (!waypoint) return path;
  waypoint.theta = degrees;
  waypoint.thetaOn = true;
  // A start-facing edit must become an authored anchor, rather than being ignored
  // by a tangent or look-at law. Other segments keep their own heading modes.
  const mode = waypoint.segmentHeadingMode || path.headingMode || "targets";
  if (index === 0 && (mode === "tangent" || mode === "lookAt")) waypoint.segmentHeadingMode = "manual";
  return path;
}

/** Degrees from a saved Start or End heading to the robot's facing: driving backward turns it around. */
export function facingOffsetDeg(path: Pick<PathDoc, "driveBackward" | "waypoints">, index: number): number {
  return path.driveBackward && (index === 0 || index === path.waypoints.length - 1) ? 180 : 0;
}

/** The first waypoint has no arrival to stop at, so a turn in place there would block export from a hidden setting. */
function clearStartTurn(path: PathDoc): void {
  if (path.waypoints[0]) delete path.waypoints[0].turnInPlace;
}

export function moveWaypointTo(path: PathDoc, index: number, point: ControlPoint): PathDoc {
  const waypoint = path.waypoints[index];
  if (!waypoint) return path;
  const next = clampWorldPoint(point), dx = next.x - waypoint.x, dy = next.y - waypoint.y;
  waypoint.x = next.x; waypoint.y = next.y;
  if (waypoint.prevC) { waypoint.prevC.x += dx; waypoint.prevC.y += dy; }
  if (waypoint.nextC) { waypoint.nextC.x += dx; waypoint.nextC.y += dy; }
  return path;
}

// These operations mutate the isolated draft owned by the editor's history commit.
// Endpoint actions and outgoing-segment metadata must follow their topology rules.
export function removeWaypoint(path: PathDoc, index: number): PathDoc {
  if (index < 0 || index >= path.waypoints.length) return path;
  const oldCount = path.waypoints.length;
  const endpointJiggle = index === oldCount - 1 && path.waypoints[index].jiggle ? { ...path.waypoints[index].jiggle } : null;
  const indexMap = Array.from({ length: oldCount }, (_, oldIndex) => oldIndex === index ? null : oldIndex < index ? oldIndex : oldIndex - 1);
  path.waypoints.splice(index, 1);
  const last = path.waypoints.length - 1;
  remapWaypointRanges(path, indexMap, index);
  if (!path.waypoints.length) return path;
  delete path.waypoints[last].segmentHeadingMode;
  delete path.waypoints[last].segmentLookAt;
  delete path.waypoints[0].headingTransition;
  delete path.waypoints[last].headingTransition;
  if (endpointJiggle) path.waypoints[last].jiggle = endpointJiggle;
  clearStartTurn(path);
  path.waypoints[0].thetaOn = true; path.waypoints[last].thetaOn = true;
  return path;
}

function repairInteriorWaypointHandles(waypoints: Waypoint[], index: number): void {
  const w = waypoints[index];
  if (!w || w.stop || index <= 0 || index >= waypoints.length - 1) return;
  const inLen = Math.hypot(w.x - w.prevC.x, w.y - w.prevC.y);
  const outLen = Math.hypot(w.nextC.x - w.x, w.nextC.y - w.y);
  if (inLen <= 1e-9 || outLen <= 1e-9) {
    const hd = autoHandles(waypoints, index);
    w.prevC = hd.prevC;
    w.nextC = hd.nextC;
    w.linked = true;
    w.corner = false;
  } else if (!w.linked || w.corner) {
    alignWaypointHandles(w);
  }
}

export function duplicateWaypoint(path: EditablePath, index: number): EditablePath {
  const oldCount = path.waypoints.length, aim = pathLookAt(path), oldEnd = path.waypoints[oldCount - 1];
  const src = clone(path.waypoints[index]);
  delete src.headingTransition;
  delete src.positionName;
  delete src.positionLink; // A new, offset waypoint starts independent of the source.
  if (index === oldCount - 1) delete path.waypoints[index].jiggle;
  else delete src.jiggle;
  if (aim && index === oldCount - 1) delete path.waypoints[index].turnInPlace; // The copy is the end now and has it.
  const next = clampWorldPoint({ x: src.x + 0.4, y: src.y + 0.4 }); src.x = next.x; src.y = next.y;
  path.waypoints.splice(index + 1, 0, src);
  remapWaypointRanges(path, Array.from({ length: oldCount }, (_, oldIndex) => oldIndex <= index ? oldIndex : oldIndex + 1));
  const hd = autoHandles(path.waypoints, index + 1); src.prevC = hd.prevC; src.nextC = hd.nextC;
  repairInteriorWaypointHandles(path.waypoints, index);
  repairInteriorWaypointHandles(path.waypoints, index + 1);
  path.waypoints[0].thetaOn = true; path.waypoints[path.waypoints.length - 1].thetaOn = true;
  keepLookAt(path, aim, oldEnd);
  path._selAfter = index + 1; return path;
}

export function reversePath(path: PathDoc): PathDoc {
  if (path.waypoints.length < 2) return path;
  // Direction belongs to the incoming anchor, so reversing a path transfers
  // the opposite direction to the previous anchor, including rotation targets.
  const geometry = sample(path.waypoints, 56, true);
  const modes = path.waypoints.slice(0, -1).map((w) => w.segmentHeadingMode || path.headingMode || 'targets');
  // Capture before mutating any anchors. This is the same heading-only
  // derivation the planner uses, including acquisition at a mode boundary.
  const needsBoundaryHeading = modes.some((mode, index) => index > 0 && mode !== modes[index - 1])
    && [...path.waypoints, ...(path.targets || [])].some(anchor => anchor.rotationDirection === 'cw' || anchor.rotationDirection === 'ccw');
  const originalHeadings = needsBoundaryHeading ? deriveHeadingGeometry(path, null, 56) : null;
  type Anchor = { f: number; owner: { rotationDirection?: RotationDirection }; direction?: RotationDirection };
  const manual: Anchor[] = [], targets: Anchor[] = [];
  path.waypoints.forEach((w, index) => {
    const semantics = waypointHeadingSemantics(w, index, modes);
    const anchor = { f: geometry.pts[geometry.wpIdx![index]]?.s / (geometry.length || 1), owner: w, direction: w.rotationDirection };
    if (semantics.manual) manual.push(anchor);
    if (semantics.targets) targets.push(anchor);
    // The outgoing law starts here even when it has no incoming anchor yet.
    // After reversal this boundary becomes the arrival anchor of that law.
    if (index > 0 && modes[index] !== modes[index - 1]) {
      if (modes[index] === 'manual' && !semantics.manual) manual.push({ ...anchor, direction: undefined });
      if (modes[index] === 'targets' && !semantics.targets) targets.push({ ...anchor, direction: undefined });
    }
  });
  path.targets.forEach((target) => targets.push({ f: featureFraction(target, geometry), owner: target, direction: target.rotationDirection }));
  const reversed = (anchors: Anchor[]) => {
    anchors.sort((a, b) => a.f - b.f);
    return new Map(anchors.map((anchor, index) => {
      const next = anchors[index + 1]?.direction;
      return [anchor.owner, next === 'ccw' ? 'cw' : next === 'cw' ? 'ccw' : next] as const;
    }));
  };
  const manualDirections = reversed(manual), targetDirections = reversed(targets);
  path.waypoints.forEach((w, index) => {
    const direction = (modes[index] === 'manual' ? manualDirections : targetDirections).get(w);
    if (direction) {
      w.rotationDirection = direction;
      if (direction !== 'shortest' && index > 0 && modes[index] !== modes[index - 1]) {
        w.thetaOn = true;
        if (originalHeadings) w.theta = originalHeadings.head[originalHeadings.wpIdx[index]] * 180 / Math.PI;
      }
    }
    else delete w.rotationDirection;
  });
  path.targets.forEach((target) => {
    const direction = targetDirections.get(target);
    if (direction) target.rotationDirection = direction;
    else delete target.rotationDirection;
  });
  const lastWaypoint = path.waypoints[path.waypoints.length - 1];
  const endpointJiggle = lastWaypoint.jiggle ? { ...lastWaypoint.jiggle } : null;
  const oldSeg = path.waypoints.map((w) => w.segType);
  const oldHeading = path.waypoints.map((w) => w.segmentHeadingMode);
  const oldFollow = path.waypoints.map((w) => w.segmentFollowMode);
  const oldLookAt = path.waypoints.map((w) => w.segmentLookAt && { ...w.segmentLookAt });
  const oldLaws = path.waypoints.slice(0, -1).map((waypoint) => {
    const mode = waypoint.segmentHeadingMode || path.headingMode || 'targets';
    return mode === 'lookAt' ? 'lookAt:' + (waypoint.segmentLookAt ? waypoint.segmentLookAt.x + ':' + waypoint.segmentLookAt.y : '') : mode;
  });
  const oldTransitions = path.waypoints.map((waypoint, index) => index > 0 && index < path.waypoints.length - 1
    && oldLaws[index] !== oldLaws[index - 1] && !waypoint.turnInPlace
    ? { placement: 'after' as const, rotationPriority: 'heading' as const, distanceM: 0.75, ...(waypoint.headingTransition || {}) }
    : null);
  const w = path.waypoints.slice().reverse(); const n = w.length;
  w.forEach((x) => {
    const p = x.prevC; x.prevC = x.nextC; x.nextC = p;
    if (x.turnInPlace && x.turnInPlace.direction === 'clockwise') x.turnInPlace.direction = 'counterclockwise';
    else if (x.turnInPlace && x.turnInPlace.direction === 'counterclockwise') x.turnInPlace.direction = 'clockwise';
    delete x.implicitHalfTurnClockwise;
  });
  for (let j = 0; j < n; j++) {
    if (j < n - 1) {
      w[j].segType = oldSeg[n - 2 - j];
      if (oldHeading[n - 2 - j]) w[j].segmentHeadingMode = oldHeading[n - 2 - j];
      else delete w[j].segmentHeadingMode;
      if (oldFollow[n - 2 - j]) w[j].segmentFollowMode = oldFollow[n - 2 - j];
      else delete w[j].segmentFollowMode;
      const lookAt = oldLookAt[n - 2 - j];
      if (lookAt) w[j].segmentLookAt = { ...lookAt };
      else delete w[j].segmentLookAt;
    } else {
      delete w[j].segType;
      delete w[j].segmentHeadingMode;
      delete w[j].segmentFollowMode;
      delete w[j].segmentLookAt;
    }
    delete w[j].headingTransition;
  }
  for (let oldIndex = 1; oldIndex < n - 1; oldIndex++) {
    const transition = oldTransitions[oldIndex]; if (!transition) continue;
    w[n - 1 - oldIndex].headingTransition = { ...transition,
      placement: transition.placement === 'before' ? 'after' : transition.placement === 'split' ? 'split' : 'before' };
  }
  path.waypoints = w; remapWaypointRanges(path, Array.from({ length: n }, (_, index) => n - 1 - index));
  w.forEach((waypoint) => delete waypoint.jiggle);
  if (endpointJiggle) w[n - 1].jiggle = endpointJiggle;
  const sv = path.startVel, gv = path.goalVel; path.startVel = gv; path.goalVel = sv;
  if (endpointJiggle) path.goalVel = 0;
  clearStartTurn(path);
  w[0].thetaOn = true; w[n - 1].thetaOn = true; return path;
}

export function reorderWaypoint(path: EditablePath, from: number, to: number): EditablePath {
  const w = path.waypoints; if (to < 0 || to >= w.length || from === to) return path;
  const aim = pathLookAt(path);
  const lastWaypoint = w[w.length - 1];
  const endpointJiggle = lastWaypoint.jiggle ? { ...lastWaypoint.jiggle } : null;
  const order = Array.from({ length: w.length }, (_, index) => index);
  const [oldIndex] = order.splice(from, 1); order.splice(to, 0, oldIndex);
  const indexMap: number[] = []; order.forEach((value, index) => { indexMap[value] = index; });
  const [m] = w.splice(from, 1); w.splice(to, 0, m);
  w.forEach((waypoint) => delete waypoint.jiggle);
  if (endpointJiggle) w[w.length - 1].jiggle = endpointJiggle;
  delete w[w.length - 1].segmentHeadingMode;
  delete w[w.length - 1].segmentFollowMode;
  delete w[w.length - 1].segmentLookAt;
  delete w[0].headingTransition;
  delete w[w.length - 1].headingTransition;
  remapWaypointRanges(path, indexMap);
  keepLookAt(path, aim, lastWaypoint);
  clearStartTurn(path);
  repairInteriorWaypointHandles(w, to);
  repairInteriorWaypointHandles(w, from);
  w[0].thetaOn = true; w[w.length - 1].thetaOn = true; path._selAfter = to; return path;
}

/**
 * True when an endpoint's incoming handle still matches an automatically generated endpoint handle
 * (collinear with the incoming chord at the auto handle ratio, or degenerate/coincident).
 */
function isAutoEndpointHandle(before: Waypoint, end: Waypoint): boolean {
  if (!end.prevC) return true;
  const inX = end.x - end.prevC.x, inY = end.y - end.prevC.y;
  const inLen = Math.hypot(inX, inY);
  if (inLen <= 1e-6) return true;
  const chX = end.x - before.x, chY = end.y - before.y;
  const chLen = Math.hypot(chX, chY);
  if (chLen <= 1e-6) return true;
  const cos = (inX * chX + inY * chY) / (inLen * chLen);
  if (cos < 0.9999) return false;
  return Math.abs(inLen - chLen * AUTO_HANDLE_SPAN_RATIO) <= Math.max(1e-5, chLen * 1e-5);
}

/**
 * Appends a new endpoint at `rawPoint` onto `path`. Recomputes both handles at the promoted
 * endpoint when it still carries an unedited auto endpoint handle (or a degenerate duplicate
 * handle), while preserving manually authored incoming handles and keeping both adjacent segments
 * bounded in progress and curvature.
 */
export function appendWaypointToPath(
  path: EditablePath,
  rawPoint: ControlPoint,
): { appended: boolean; index: number; segmentType: SegmentType } {
  const point = clampWorldPoint(rawPoint);
  const wps = path.waypoints, oldCount = wps.length;
  if (!oldCount) {
    wps.push(buildWaypoints([{ x: point.x, y: point.y, theta: 0, segType: "bezier" }])[0]);
    path._selAfter = 0;
    return { appended: true, index: 0, segmentType: "bezier" };
  }
  const end = wps[oldCount - 1], before = wps[oldCount - 2] || end, aim = pathLookAt(path);
  const dx = point.x - end.x, dy = point.y - end.y, distance = Math.hypot(dx, dy);
  if (distance < 0.05) return { appended: false, index: oldCount - 1, segmentType: end.segType || before.segType || "bezier" };

  const ux = dx / distance, uy = dy / distance;
  const segmentType: SegmentType = end.segType || before.segType || "bezier";
  const endpointJiggle = end.jiggle ? { ...end.jiggle } : null;
  delete end.jiggle;
  end.segType = segmentType;
  // The new segment continues the last one's facing, unless the path looks at a point: then that one (keepLookAt).
  if (before.segmentHeadingMode && !aim) end.segmentHeadingMode = before.segmentHeadingMode;
  else delete end.segmentHeadingMode;
  if (before.segmentFollowMode) end.segmentFollowMode = before.segmentFollowMode;
  else delete end.segmentFollowMode;
  if (before.segmentLookAt && !aim) end.segmentLookAt = { ...before.segmentLookAt };
  else delete end.segmentLookAt;

  const next: Waypoint = {
    x: point.x,
    y: point.y,
    prevC: { x: point.x, y: point.y },
    nextC: { x: point.x, y: point.y },
    linked: true,
    thetaOn: true,
    theta: end.theta || 0,
    stop: false,
  };
  if (endpointJiggle) next.jiggle = endpointJiggle;
  wps.push(next);

  const nextHandles = autoHandles(wps, oldCount);
  next.prevC = nextHandles.prevC;
  next.nextC = nextHandles.nextC;

  if (oldCount === 1 || (!end.stop && isAutoEndpointHandle(before, end))) {
    const endHandles = autoHandles(wps, oldCount - 1);
    end.prevC = endHandles.prevC;
    end.nextC = endHandles.nextC;
    if (!end.stop) { end.linked = true; end.corner = false; }
  } else if (end.stop) {
    const handle = distance * AUTO_HANDLE_SPAN_RATIO;
    end.nextC = { x: end.x + ux * handle, y: end.y + uy * handle };
  } else {
    // Preserve manually authored end.prevC while bounding both the new leg's progress
    // and any curvature averaged back into the incoming authored segment by sample().
    const inX = end.x - end.prevC.x, inY = end.y - end.prevC.y;
    const inLen = Math.hypot(inX, inY);
    const tx = inX / inLen, ty = inY / inLen;
    const newPerp = Math.abs(tx * (next.prevC.y - end.y) - ty * (next.prevC.x - end.x));
    const beforeCtrl = before.nextC ?? before;
    const inPerp = Math.abs(tx * (beforeCtrl.y - end.y) - ty * (beforeCtrl.x - end.x));
    const cap = distance * AUTO_HANDLE_LEG_CAP;
    const endHandle = inLen <= cap
      ? pairedAutoHandleLength(distance, inLen, newPerp, inPerp)
      : cap;
    end.nextC = { x: end.x + tx * endHandle, y: end.y + ty * endHandle };
    end.linked = true;
    end.corner = false;

    if (endHandle < inLen) {
      const candidate = clampAutoControlForJoint(end, tx, ty, next, next.prevC, endHandle, inLen, distance);
      if (candidate) {
        const ax = next.x - candidate.x, ay = next.y - candidate.y;
        next.prevC = candidate;
        next.nextC = { x: next.x + ax, y: next.y + ay };
      }
    }
  }

  keepLookAt(path, aim, end);
  remapWaypointRanges(path, Array.from({ length: oldCount }, (_, index) => index));
  path._selAfter = oldCount;
  return { appended: true, index: oldCount, segmentType };
}
