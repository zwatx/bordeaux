import {
  foldbackAutoIndices,
  hasInvalidInteriorHandles,
  jointLiftComponents,
  recomputeAutoHandles,
  releaseSplitHandlesAround,
  setAutoHandleModes,
} from "../../core/math/autoHandles";
import { sample } from "../../core/math/geometry";
import { featureFraction, remapWaypointRange } from "../../core/math/pathRanges";
import { waypointHeadingSemantics } from "../../core/math/waypointHeading";
import { deriveHeadingGeometry } from "../../core/math/pm";
import { buildWaypoints, clampWorldPoint, clone } from "../../core/project/defaults";
import { alignedWaypointHandles } from "../../core/project/waypointHandles";
import { keepLookAt, pathLookAt } from "./pathLookAt";
import type { AutoHandleMode, ControlPoint, PathDoc, RotationDirection, Waypoint } from "../../core/types";

type EditablePath = PathDoc & { _selAfter?: number; _editRefused?: string };

const MIN_MANUAL_HANDLE_M = 1e-3;
const MIN_VALID_HANDLE_M = 1e-5;

function authoredLegIndices(wps: readonly Waypoint[]): number[] {
  const legs: number[] = [];
  for (let k = 0; k < wps.length - 1; k++) {
    if (!wps[k].autoHandles?.next && !wps[k + 1].autoHandles?.prev) legs.push(k);
  }
  return legs;
}

function exactZeroAmplifiesAuthoredJoint(
  beforeWps: readonly Waypoint[],
  afterWps: readonly Waypoint[],
  index: number,
  isNext: boolean,
): boolean {
  const afterLc = jointLiftComponents(afterWps, index);
  if (!afterLc) return false;
  const beforeLc = jointLiftComponents(beforeWps, index);
  const beforeLift = beforeLc ? Math.max(Math.abs(beforeLc.liftIn), Math.abs(beforeLc.liftOut)) : 0;
  const afterLift = Math.max(Math.abs(afterLc.liftIn), Math.abs(afterLc.liftOut));
  const w = afterWps[index], adj = isNext ? afterWps[index - 1] : afterWps[index + 1];
  const otherLeg = Math.hypot(w.x - adj.x, w.y - adj.y);
  return afterLift > Math.max(beforeLift + 1e-4, 0.05 * Math.max(otherLeg, 0.05));
}

function legacyMainAutoHandles(wps: readonly Waypoint[], i: number): { prevC: ControlPoint; nextC: ControlPoint } {
  const w = wps[i], prev = wps[i - 1] || w, next = wps[i + 1] || w;
  let dx = next.x - prev.x, dy = next.y - prev.y;
  const len = Math.hypot(dx, dy) || 1;
  dx /= len; dy /= len;
  const h = Math.max(0.6, len * 0.28);
  return { prevC: { x: w.x - dx * h, y: w.y - dy * h }, nextC: { x: w.x + dx * h, y: w.y + dy * h } };
}

function segmentSampleBounds(wps: readonly Waypoint[], steps = 32): {
  pts: ReadonlyArray<{ x: number; y: number; s: number }>;
  wpIdx: number[];
  segLens: number[];
  segExcursions: number[];
} {
  const g = sample(wps, steps, true);
  const wpIdx = g.wpIdx!;
  const segLens: number[] = [];
  const segExcursions: number[] = [];
  for (let i = 0; i < wps.length - 1; i++) {
    const a = wps[i], b = wps[i + 1];
    const start = wpIdx[i], end = wpIdx[i + 1];
    segLens.push(g.pts[end].s - g.pts[start].s);
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    let maxD = 0;
    for (let k = start; k <= end; k++) {
      const p = g.pts[k];
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
      const d = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
      if (d > maxD) maxD = d;
    }
    segExcursions.push(maxD);
  }
  return { pts: g.pts, wpIdx, segLens, segExcursions };
}

function maxSegmentDisplacement(
  before: ReturnType<typeof segmentSampleBounds>,
  beforeSeg: number,
  after: ReturnType<typeof segmentSampleBounds>,
  afterSeg: number,
): number {
  const bs = before.wpIdx[beforeSeg], be = before.wpIdx[beforeSeg + 1];
  const as = after.wpIdx[afterSeg], ae = after.wpIdx[afterSeg + 1];
  const count = Math.min(be - bs, ae - as);
  let maxD = 0;
  for (let k = 0; k <= count; k++) {
    const p = before.pts[bs + k], q = after.pts[as + k];
    const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d > maxD) maxD = d;
  }
  return maxD;
}

function autoWorsensLegacyBoundary(
  beforeWps: readonly Waypoint[],
  autoWps: readonly Waypoint[],
  mainWps: readonly Waypoint[],
  savedPairs: ReadonlyArray<[number, number]>,
  newSegs: readonly number[],
): boolean {
  const b = segmentSampleBounds(beforeWps);
  const a = segmentSampleBounds(autoWps);
  const m = segmentSampleBounds(mainWps);
  for (const [bSeg, aSeg] of savedPairs) {
    const dispA = maxSegmentDisplacement(b, bSeg, a, aSeg);
    const dispM = maxSegmentDisplacement(b, bSeg, m, aSeg);
    if (dispA > dispM + 1e-5) return true;
    const lenA = a.segLens[aSeg], lenM = m.segLens[aSeg], lenB = b.segLens[bSeg];
    if (lenA > lenM + 1e-5 || Math.abs(lenA - lenB) > Math.abs(lenM - lenB) + 1e-5) return true;
    if (a.segExcursions[aSeg] > m.segExcursions[aSeg] + 1e-5) return true;
  }
  for (const seg of newSegs) {
    const chord = Math.max(Math.hypot(autoWps[seg + 1].x - autoWps[seg].x, autoWps[seg + 1].y - autoWps[seg].y), 0.05);
    if (a.segLens[seg] > Math.max(m.segLens[seg] + 1e-4, chord * 1.35)) return true;
    if (a.segExcursions[seg] > Math.max(m.segExcursions[seg] + 1e-4, chord * 0.45)) return true;
  }
  return false;
}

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

function handleUnitDir(waypoint: Waypoint, key: TangentHandle, other: TangentHandle): ControlPoint {
  const dx = waypoint[key].x - waypoint.x, dy = waypoint[key].y - waypoint.y;
  const len = Math.hypot(dx, dy);
  if (len > 1e-9) return { x: dx / len, y: dy / len };
  const odx = waypoint.x - waypoint[other].x, ody = waypoint.y - waypoint[other].y;
  const olen = Math.hypot(odx, ody);
  if (olen > 1e-9) return { x: odx / olen, y: ody / olen };
  return { x: key === "prevC" ? -1 : 1, y: 0 };
}

function normalizeValidInteriorLinks(waypoints: Waypoint[]): void {
  for (let i = 1; i < waypoints.length - 1; i++) {
    const w = waypoints[i];
    if (w.stop) continue;
    const inX = w.x - w.prevC.x, inY = w.y - w.prevC.y;
    const outX = w.nextC.x - w.x, outY = w.nextC.y - w.y;
    const inL = Math.hypot(inX, inY), outL = Math.hypot(outX, outY);
    if (inL > 1e-6 && outL > 1e-6 && Math.abs(inX * outY - inY * outX) / (inL * outL) <= 1e-3 && inX * outX + inY * outY > 0) {
      w.linked = true;
      w.corner = false;
    }
  }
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
  const initialLength = lengthOf(waypoint[key]);
  place(key, initialLength || 0.1);
  const isInteriorSmooth = !waypoint.stop && index > 0 && index < path.waypoints.length - 1;
  if (isInteriorSmooth) {
    const other = key === "prevC" ? "nextC" : "prevC";
    place(other, lengthOf(waypoint[other]));
    waypoint.linked = true; waypoint.corner = false;
  }
  releaseSplitHandlesAround(path.waypoints, [index]);
  const prevMode = waypoint.autoHandles?.prev, nextMode = waypoint.autoHandles?.next;
  if (prevMode || nextMode) {
    const synthesized = initialLength <= 1e-9;
    if (isInteriorSmooth) {
      setAutoHandleModes(
        waypoint,
        key === "prevC" && synthesized ? undefined : prevMode ? "length" : undefined,
        key === "nextC" && synthesized ? undefined : nextMode ? "length" : undefined,
      );
    } else {
      setAutoHandleModes(
        waypoint,
        key === "prevC" ? (synthesized ? undefined : prevMode ? "length" : undefined) : prevMode,
        key === "nextC" ? (synthesized ? undefined : nextMode ? "length" : undefined) : nextMode,
      );
    }
  }
  recomputeAutoHandles(path.waypoints);
  return path;
}

export function moveWaypointHandle(path: PathDoc, index: number, which: 0 | 1 | boolean, point: ControlPoint): PathDoc {
  const waypoint = path.waypoints[index];
  if (!waypoint) return path;
  const isNext = Boolean(which);
  const key: TangentHandle = isNext ? "nextC" : "prevC";
  const other: TangentHandle = isNext ? "prevC" : "nextC";
  let dx = point.x - waypoint.x, dy = point.y - waypoint.y;
  const len = Math.hypot(dx, dy);
  const isExactZero = len <= 1e-9;
  const before = isExactZero ? clone(path.waypoints) : null;
  if (isExactZero) {
    const dir = handleUnitDir(waypoint, key, other);
    dx = dir.x * MIN_MANUAL_HANDLE_M;
    dy = dir.y * MIN_MANUAL_HANDLE_M;
  } else if (len < MIN_VALID_HANDLE_M) {
    dx = (dx / len) * MIN_VALID_HANDLE_M;
    dy = (dy / len) * MIN_VALID_HANDLE_M;
  }
  releaseSplitHandlesAround(path.waypoints, [index]);
  waypoint[key] = { x: waypoint.x + dx, y: waypoint.y + dy };
  const isInteriorSmooth = !waypoint.stop && index > 0 && index < path.waypoints.length - 1;
  if (isInteriorSmooth) {
    const rawOl = Math.hypot(waypoint[other].x - waypoint.x, waypoint[other].y - waypoint.y);
    const ol = rawOl > 1e-9 ? rawOl : MIN_MANUAL_HANDLE_M;
    const ang = Math.atan2(dy, dx) + Math.PI;
    waypoint[other] = { x: waypoint.x + Math.cos(ang) * ol, y: waypoint.y + Math.sin(ang) * ol };
    waypoint.linked = true; waypoint.corner = false;
  }
  const prevMode = waypoint.autoHandles?.prev, nextMode = waypoint.autoHandles?.next;
  if (prevMode || nextMode) {
    if (isNext) {
      setAutoHandleModes(waypoint, prevMode ? (isInteriorSmooth ? "length" : prevMode) : undefined, undefined);
    } else {
      setAutoHandleModes(waypoint, undefined, nextMode ? (isInteriorSmooth ? "length" : nextMode) : undefined);
    }
  }
  recomputeAutoHandles(path.waypoints);
  if (before && isInteriorSmooth && !(isNext ? waypoint.autoHandles?.prev : waypoint.autoHandles?.next)) {
    if (exactZeroAmplifiesAuthoredJoint(before, path.waypoints, index, isNext)) {
      path.waypoints = before;
    }
  }
  return path;
}

export function setWaypointHandleLength(path: PathDoc, index: number, key: TangentHandle, length: number): PathDoc {
  const waypoint = path.waypoints[index];
  if (!waypoint || !Number.isFinite(length)) return path;
  const isNext = key === "nextC";
  const other: TangentHandle = isNext ? "prevC" : "nextC";
  const isExactZero = length <= 1e-9;
  const before = isExactZero ? clone(path.waypoints) : null;
  const clamped = isExactZero ? MIN_MANUAL_HANDLE_M : Math.max(MIN_VALID_HANDLE_M, length);
  releaseSplitHandlesAround(path.waypoints, [index]);
  const dir = handleUnitDir(waypoint, key, other);
  waypoint[key] = { x: waypoint.x + dir.x * clamped, y: waypoint.y + dir.y * clamped };
  const isInteriorSmooth = !waypoint.stop && index > 0 && index < path.waypoints.length - 1;
  const prevMode = waypoint.autoHandles?.prev, nextMode = waypoint.autoHandles?.next;
  if (prevMode || nextMode) {
    if (isNext) {
      setAutoHandleModes(waypoint, prevMode ? (isInteriorSmooth ? "length" : prevMode) : undefined, undefined);
    } else {
      setAutoHandleModes(waypoint, undefined, nextMode ? (isInteriorSmooth ? "length" : nextMode) : undefined);
    }
  }
  recomputeAutoHandles(path.waypoints);
  if (before && isInteriorSmooth && !(isNext ? waypoint.autoHandles?.prev : waypoint.autoHandles?.next)) {
    if (exactZeroAmplifiesAuthoredJoint(before, path.waypoints, index, isNext)) {
      path.waypoints = before;
    }
  }
  return path;
}

export function setWaypointStop(path: EditablePath, index: number, on: boolean): EditablePath {
  const waypoint = path.waypoints[index];
  if (!waypoint) return path;
  if (on) {
    releaseSplitHandlesAround(path.waypoints, [index]);
    waypoint.stop = true;
    waypoint.linked = false;
    recomputeAutoHandles(path.waypoints);
    return path;
  }
  const before = clone(path.waypoints);
  releaseSplitHandlesAround(path.waypoints, [index]);
  waypoint.stop = false;
  delete waypoint.wait;
  delete waypoint.turnInPlace;
  const isInterior = index > 0 && index < path.waypoints.length - 1;
  const ah = waypoint.autoHandles;
  if (!isInterior) {
    if (!ah || (!ah.prev && !ah.next)) alignWaypointHandles(waypoint);
    else { waypoint.linked = true; waypoint.corner = false; }
  } else if (!ah || (!ah.prev && !ah.next)) {
    const inL = Math.hypot(waypoint.x - waypoint.prevC.x, waypoint.y - waypoint.prevC.y);
    const outL = Math.hypot(waypoint.nextC.x - waypoint.x, waypoint.nextC.y - waypoint.y);
    if (inL <= 1e-6 || outL <= 1e-6) {
      path.waypoints = before;
      path._editRefused = "Cannot remove Stop here because an authored handle has zero length.";
      return path;
    }
    alignWaypointHandles(waypoint);
  } else if (Boolean(ah.prev) !== Boolean(ah.next)) {
    const fixedLen = ah.prev
      ? Math.hypot(waypoint.nextC.x - waypoint.x, waypoint.nextC.y - waypoint.y)
      : Math.hypot(waypoint.x - waypoint.prevC.x, waypoint.y - waypoint.prevC.y);
    if (fixedLen <= 1e-6) {
      path.waypoints = before;
      path._editRefused = "Cannot remove Stop here because the authored handle has zero length.";
      return path;
    }
    waypoint.linked = true;
    waypoint.corner = false;
  } else {
    waypoint.linked = true;
    waypoint.corner = false;
  }
  recomputeAutoHandles(path.waypoints);
  normalizeValidInteriorLinks(path.waypoints);
  if (hasInvalidInteriorHandles(path.waypoints)) {
    path.waypoints = before;
    path._editRefused = "Cannot remove Stop here because the resulting interior handles are invalid.";
    return path;
  }
  return path;
}

export function insertOffPathWaypoint(path: EditablePath, segment: number, rawPoint: ControlPoint, template?: Partial<Waypoint>): EditablePath {
  const wps = path.waypoints, oldCount = wps.length;
  if (oldCount < 2) return path;
  const clampedSeg = Math.max(0, Math.min(oldCount - 2, segment));
  const insertAt = clampedSeg + 1;
  const point = clampWorldPoint(rawPoint);
  const originalType = (wps[clampedSeg] && wps[clampedSeg].segType) || "bezier";
  const authoredLegs = authoredLegIndices(wps);
  const beforeWps = authoredLegs.length > 0 ? clone(wps) : null;
  releaseSplitHandlesAround(wps, [clampedSeg, clampedSeg + 1]);
  const nw: Waypoint = {
    x: point.x,
    y: point.y,
    prevC: { x: point.x, y: point.y },
    nextC: { x: point.x, y: point.y },
    linked: true,
    thetaOn: false,
    theta: 0,
    stop: false,
    segType: originalType,
    ...(template ?? {}),
    autoHandles: { prev: "full", next: "full" },
  };
  if (!template) {
    if (wps[clampedSeg]?.segmentHeadingMode) nw.segmentHeadingMode = wps[clampedSeg].segmentHeadingMode;
    if (wps[clampedSeg]?.segmentFollowMode) nw.segmentFollowMode = wps[clampedSeg].segmentFollowMode;
    if (wps[clampedSeg]?.segmentLookAt) nw.segmentLookAt = { ...wps[clampedSeg].segmentLookAt };
  }
  wps.splice(insertAt, 0, nw);
  remapWaypointRanges(path, Array.from({ length: oldCount }, (_, index) => index < insertAt ? index : index + 1));
  recomputeAutoHandles(wps);
  if (beforeWps) {
    const isPureLegacy = !beforeWps.some((w) => Boolean(w.autoHandles));
    const savedPairs: Array<[number, number]> = [];
    for (const k of authoredLegs) {
      if (k < clampedSeg) savedPairs.push([k, k]);
      else if (k > clampedSeg) savedPairs.push([k, k + 1]);
    }
    if (isPureLegacy || savedPairs.length > 0) {
      const mainWps = clone(beforeWps);
      const mainNw = clone(nw);
      delete mainNw.autoHandles;
      mainWps.splice(insertAt, 0, mainNw);
      const hd = legacyMainAutoHandles(mainWps, insertAt);
      mainNw.prevC = hd.prevC;
      mainNw.nextC = hd.nextC;
      if (!isPureLegacy) recomputeAutoHandles(mainWps);
      const checkNewSegs = isPureLegacy ? [clampedSeg, clampedSeg + 1] : [];
      if (autoWorsensLegacyBoundary(beforeWps, wps, mainWps, savedPairs, checkNewSegs)) {
        path.waypoints = mainWps;
      }
    }
  }
  path._selAfter = insertAt;
  return path;
}

/**
 * Records de Casteljau split provenance on automatically owned handles (`"split"` /
 * `"split-length"`) without altering any control point coordinates at split time or on
 * distant edits, while allowing local edits touching the split to release and rebalance.
 */
export function freezeSplitHandles(path: PathDoc, segment: number): void {
  const wps = path.waypoints;
  const a = wps[segment], nw = wps[segment + 1], b = wps[segment + 2];
  const aHadAutoNext = Boolean(a?.autoHandles?.next);
  const bHadAutoPrev = Boolean(b?.autoHandles?.prev);
  const toSplit = (mode?: AutoHandleMode): AutoHandleMode | undefined =>
    mode === "full" || mode === "split" ? "split"
      : mode === "length" || mode === "split-length" ? "split-length"
        : undefined;
  if (a?.autoHandles) {
    setAutoHandleModes(a, a.stop ? a.autoHandles.prev : toSplit(a.autoHandles.prev), toSplit(a.autoHandles.next));
  }
  if (nw) {
    if (aHadAutoNext || bHadAutoPrev) setAutoHandleModes(nw, "split", "split");
    else delete nw.autoHandles;
  }
  if (b?.autoHandles) {
    setAutoHandleModes(b, toSplit(b.autoHandles.prev), b.stop ? b.autoHandles.next : toSplit(b.autoHandles.next));
  }
  recomputeAutoHandles(wps);
}

/** Settles automatic handles after inserting a waypoint on an existing segment (Bézier split or arc/clothoid preview). */
export function settleInsertedOnPathWaypoint(path: PathDoc, segment: number, didSplitBezier: boolean): void {
  if (didSplitBezier) {
    freezeSplitHandles(path, segment);
    return;
  }
  releaseSplitHandlesAround(path.waypoints, [segment, segment + 2]);
  recomputeAutoHandles(path.waypoints);
}

export function appendWaypointToPath(path: EditablePath, rawPoint: ControlPoint): EditablePath {
  const point = clampWorldPoint(rawPoint);
  const wps = path.waypoints, oldCount = wps.length;
  if (!oldCount) {
    wps.push(buildWaypoints([{ x: point.x, y: point.y, theta: 0, segType: "bezier" }])[0]);
    path._selAfter = 0;
    return path;
  }
  const end = wps[oldCount - 1], before = wps[oldCount - 2] || end, aim = pathLookAt(path);
  const dx = point.x - end.x, dy = point.y - end.y, distance = Math.hypot(dx, dy);
  if (distance < 0.05) return path;

  const ux = dx / distance, uy = dy / distance;
  const segmentType = end.segType || before.segType || "bezier";
  if (oldCount >= 2 && !end.stop && !end.autoHandles?.prev) {
    const inL = Math.hypot(end.x - end.prevC.x, end.y - end.prevC.y);
    if (inL <= 1e-6) {
      path._editRefused = "Cannot append here because the end waypoint has a zero-length authored handle.";
      return path;
    }
  }
  const authoredLegs = authoredLegIndices(wps);
  const beforeWps = authoredLegs.length > 0 ? clone(wps) : null;
  const hMain = Math.max(0.15, distance / 3);
  const inX = end.prevC ? end.x - end.prevC.x : end.x - before.x;
  const inY = end.prevC ? end.y - end.prevC.y : end.y - before.y;
  const inL = Math.hypot(inX, inY);
  const txMain = !end.stop && inL > 1e-6 ? inX / inL : ux;
  const tyMain = !end.stop && inL > 1e-6 ? inY / inL : uy;

  releaseSplitHandlesAround(wps, [oldCount - 1]);

  const endpointJiggle = end.jiggle ? { ...end.jiggle } : null;
  delete end.jiggle;
  end.segType = segmentType;
  if (before.segmentHeadingMode && !aim) end.segmentHeadingMode = before.segmentHeadingMode;
  else delete end.segmentHeadingMode;
  if (before.segmentFollowMode) end.segmentFollowMode = before.segmentFollowMode;
  else delete end.segmentFollowMode;
  if (before.segmentLookAt && !aim) end.segmentLookAt = { ...before.segmentLookAt };
  else delete end.segmentLookAt;
  if (!end.stop) { end.linked = true; end.corner = false; }

  setAutoHandleModes(end, end.autoHandles?.prev, "full");

  const next: Waypoint = {
    x: point.x,
    y: point.y,
    prevC: { x: point.x - ux * hMain, y: point.y - uy * hMain },
    nextC: { x: point.x + ux * hMain, y: point.y + uy * hMain },
    linked: true,
    thetaOn: true,
    theta: end.theta || 0,
    stop: false,
    autoHandles: { prev: "full", next: "full" },
  };
  if (endpointJiggle) next.jiggle = endpointJiggle;
  wps.push(next);
  keepLookAt(path, aim, end);
  remapWaypointRanges(path, Array.from({ length: oldCount }, (_, index) => index));
  recomputeAutoHandles(wps);
  if (beforeWps) {
    const isPureLegacy = !beforeWps.some((w) => Boolean(w.autoHandles));
    const savedPairs: Array<[number, number]> = authoredLegs.map((k) => [k, k]);
    if (isPureLegacy || savedPairs.length > 0) {
      const mainWps = clone(beforeWps);
      const mEnd = clone(wps[oldCount - 1]);
      mainWps[oldCount - 1] = mEnd;
      delete mEnd.autoHandles;
      mEnd.prevC = { ...beforeWps[oldCount - 1].prevC };
      mEnd.nextC = { x: mEnd.x + txMain * hMain, y: mEnd.y + tyMain * hMain };
      const mNext = clone(wps[oldCount]);
      delete mNext.autoHandles;
      mNext.prevC = { x: mNext.x - ux * hMain, y: mNext.y - uy * hMain };
      mNext.nextC = { x: mNext.x + ux * hMain, y: mNext.y + uy * hMain };
      mainWps.push(mNext);
      if (!isPureLegacy) recomputeAutoHandles(mainWps);
      const checkNewSegs = isPureLegacy ? [oldCount - 1] : [];
      if (autoWorsensLegacyBoundary(beforeWps, wps, mainWps, savedPairs, checkNewSegs)) {
        let resolved: Waypoint[] = mainWps;
        if (beforeWps[oldCount - 1].autoHandles?.prev) {
          const pinEndWps = clone(beforeWps);
          const pEnd = clone(wps[oldCount - 1]);
          pinEndWps[oldCount - 1] = pEnd;
          setAutoHandleModes(pEnd, undefined, "full");
          pEnd.prevC = { ...beforeWps[oldCount - 1].prevC };
          pinEndWps.push(clone(wps[oldCount]));
          recomputeAutoHandles(pinEndWps);
          if (!autoWorsensLegacyBoundary(beforeWps, pinEndWps, mainWps, savedPairs, checkNewSegs)) {
            resolved = pinEndWps;
          }
        }
        path.waypoints = resolved;
      }
    }
  }

  path._selAfter = oldCount;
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
  releaseSplitHandlesAround(path.waypoints, [index]);
  const next = clampWorldPoint(point), dx = next.x - waypoint.x, dy = next.y - waypoint.y;
  waypoint.x = next.x; waypoint.y = next.y;
  if (waypoint.prevC) { waypoint.prevC.x += dx; waypoint.prevC.y += dy; }
  if (waypoint.nextC) { waypoint.nextC.x += dx; waypoint.nextC.y += dy; }
  recomputeAutoHandles(path.waypoints);
  return path;
}

// These operations mutate the isolated draft owned by the editor's history commit.
// Endpoint actions and outgoing-segment metadata must follow their topology rules.
export function removeWaypoint(path: PathDoc, index: number): PathDoc {
  if (index < 0 || index >= path.waypoints.length) return path;
  releaseSplitHandlesAround(path.waypoints, [index - 1, index, index + 1]);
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
  recomputeAutoHandles(path.waypoints);
  return path;
}

export function duplicateWaypoint(path: EditablePath, index: number): EditablePath {
  const oldCount = path.waypoints.length;
  if (index < 0 || index >= oldCount) return path;
  const authoredLegs = authoredLegIndices(path.waypoints);
  const before = clone({ waypoints: path.waypoints, ranges: path.ranges });
  releaseSplitHandlesAround(path.waypoints, [index, index + 1]);
  const aim = pathLookAt(path), oldEnd = path.waypoints[oldCount - 1];
  const src = clone(path.waypoints[index]);
  delete src.headingTransition;
  delete src.positionName;
  delete src.positionLink; // A new, offset waypoint starts independent of the source.
  delete src.optimizerAdded; // The copy is a new waypoint the user placed; the original stays as Optimize left it.
  if (index === oldCount - 1) delete path.waypoints[index].jiggle;
  else delete src.jiggle;
  if (aim && index === oldCount - 1) delete path.waypoints[index].turnInPlace; // The copy is the end now and has it.
  const next = clampWorldPoint({ x: src.x + 0.4, y: src.y + 0.4 }); src.x = next.x; src.y = next.y;
  src.linked = !src.stop;
  src.corner = false;
  setAutoHandleModes(src, "full", "full", false);
  path.waypoints.splice(index + 1, 0, src);
  remapWaypointRanges(path, Array.from({ length: oldCount }, (_, oldIndex) => oldIndex <= index ? oldIndex : oldIndex + 1));
  path.waypoints[0].thetaOn = true; path.waypoints[path.waypoints.length - 1].thetaOn = true;
  keepLookAt(path, aim, oldEnd);
  recomputeAutoHandles(path.waypoints);
  normalizeValidInteriorLinks(path.waypoints);
  if (authoredLegs.length > 0 && !hasInvalidInteriorHandles(path.waypoints)) {
    const isPureLegacy = !before.waypoints.some((w) => Boolean(w.autoHandles));
    const savedPairs: Array<[number, number]> = [];
    for (const k of authoredLegs) {
      if (k < index) savedPairs.push([k, k]);
      else if (k > index) savedPairs.push([k, k + 1]);
    }
    if (isPureLegacy || savedPairs.length > 0) {
      const mainWps = clone(before.waypoints);
      const mOrig = clone(path.waypoints[index]);
      mainWps[index] = mOrig;
      if (isPureLegacy) {
        delete mOrig.autoHandles;
        mOrig.prevC = { ...before.waypoints[index].prevC };
        mOrig.nextC = { ...before.waypoints[index].nextC };
      } else if (index === oldCount - 1 && before.waypoints[index].autoHandles?.prev) {
        setAutoHandleModes(mOrig, undefined, "full");
        mOrig.prevC = { ...before.waypoints[index].prevC };
      }
      const mainSrc = clone(path.waypoints[index + 1]);
      delete mainSrc.autoHandles;
      mainWps.splice(index + 1, 0, mainSrc);
      const hd = legacyMainAutoHandles(mainWps, index + 1);
      mainSrc.prevC = hd.prevC;
      mainSrc.nextC = hd.nextC;
      mainWps[0].thetaOn = true; mainWps[mainWps.length - 1].thetaOn = true;
      if (!isPureLegacy) recomputeAutoHandles(mainWps);
      normalizeValidInteriorLinks(mainWps);
      if (!hasInvalidInteriorHandles(mainWps)) {
        const checkNewSegs = isPureLegacy ? (index + 1 < mainWps.length - 1 ? [index, index + 1] : [index]) : [];
        if (autoWorsensLegacyBoundary(before.waypoints, path.waypoints, mainWps, savedPairs, checkNewSegs)) {
          let resolved: Waypoint[] = mainWps;
          if (index === oldCount - 1 && before.waypoints[index].autoHandles?.prev) {
            const pinEndWps = clone(before.waypoints);
            const pOrig = clone(path.waypoints[index]);
            pinEndWps[index] = pOrig;
            setAutoHandleModes(pOrig, undefined, "full");
            pOrig.prevC = { ...before.waypoints[index].prevC };
            pinEndWps.push(clone(path.waypoints[index + 1]));
            recomputeAutoHandles(pinEndWps);
            normalizeValidInteriorLinks(pinEndWps);
            if (!hasInvalidInteriorHandles(pinEndWps)
              && !autoWorsensLegacyBoundary(before.waypoints, pinEndWps, mainWps, savedPairs, checkNewSegs)) {
              resolved = pinEndWps;
            }
          }
          path.waypoints = resolved;
        }
      }
    }
  }
  if (hasInvalidInteriorHandles(path.waypoints)) {
    path.waypoints = before.waypoints;
    path.ranges = before.ranges;
    delete path._selAfter;
    path._editRefused = "Cannot duplicate here because promoting the existing endpoint would leave non-collinear or zero-length authored handles.";
    return path;
  }
  path._selAfter = index + 1;
  return path;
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
  const foldSet = foldbackAutoIndices(path.waypoints);
  const w = path.waypoints.slice().reverse(); const n = w.length;
  w.forEach((x, j) => {
    const p = x.prevC; x.prevC = x.nextC; x.nextC = p;
    if (x.autoHandles) {
      const flip = foldSet.has(n - 1 - j) ? !x.autoHandles.flipFold : Boolean(x.autoHandles.flipFold);
      setAutoHandleModes(x, x.autoHandles.next, x.autoHandles.prev, flip);
    }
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
  const before = clone({ waypoints: path.waypoints, ranges: path.ranges });
  releaseSplitHandlesAround(w, [from - 1, from, from + 1]);
  const aim = pathLookAt(path);
  const lastWaypoint = w[w.length - 1];
  const endpointJiggle = lastWaypoint.jiggle ? { ...lastWaypoint.jiggle } : null;
  const order = Array.from({ length: w.length }, (_, index) => index);
  const [oldIndex] = order.splice(from, 1); order.splice(to, 0, oldIndex);
  const indexMap: number[] = []; order.forEach((value, index) => { indexMap[value] = index; });
  const [m] = w.splice(from, 1); w.splice(to, 0, m);
  releaseSplitHandlesAround(w, [to - 1, to, to + 1]);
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
  w[0].thetaOn = true; w[w.length - 1].thetaOn = true;
  recomputeAutoHandles(w);
  normalizeValidInteriorLinks(w);
  if (hasInvalidInteriorHandles(w)) {
    path.waypoints = before.waypoints;
    path.ranges = before.ranges;
    delete path._selAfter;
    path._editRefused = "Cannot reorder because moving an endpoint with authored handles into the middle would leave non-collinear or zero-length handles.";
    return path;
  }
  path._selAfter = to; return path;
}
