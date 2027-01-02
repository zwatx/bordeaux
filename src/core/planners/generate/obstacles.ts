import { officialToAppRect, REBUILT_2026_FIELD } from "../../field/rebuilt2026";
import { FIELD_H, FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../../math/fieldBounds";
import { waypointHeadingSemantics } from "../../math/waypointHeading";
import type { ControlPoint, PathDoc, RobotConfig, TrajectorySample } from "../../types";
import { segmentHeadingLaws } from "../headingTransitions";
import { routeFieldModel, routeLineClear, type RouteFieldModel, type RouteObstacle } from "../routeSafety";
import {
  certifyPoseMinClearance, makeLinearPoseMotion, makeQuadPoseMotion,
  type MinClearanceEval, type MinClearanceOutcome,
} from "./bisect";
import type { GenerateObstacleBox, GenerateSample } from "./types";

export interface ObstacleModel {
  obstacles: RouteObstacle[];
  vertices: ControlPoint[];
  radius: number;
  hasExtraBoxes: boolean;
  baseFieldModel: RouteFieldModel;
}

export interface PolygonBoxClearance { clearanceM: number; nx: number; ny: number; rxW: number; ryW: number; }
export type ClearanceSweepOutcome = MinClearanceOutcome;

let SCRATCH_WX = new Float64Array(32);
let SCRATCH_WY = new Float64Array(32);
const SCRATCH_CLR: PolygonBoxClearance = { clearanceM: 0, nx: 1, ny: 0, rxW: 0, ryW: 0 };

/** Build combined REBUILT 2026 + optional extra-box obstacle model for the robot. */
export function buildObstacleModel(robot: RobotConfig, extraBoxes: readonly GenerateObstacleBox[] = []): ObstacleModel {
  const base = routeFieldModel(robot);
  const obstacles: RouteObstacle[] = [
    ...base.obstacles,
    ...extraBoxes.map((b) => ({ xMin: b.xMin, xMax: b.xMax, yMin: b.yMin, yMax: b.yMax, name: b.name, tooTall: b.tooTall })),
  ];
  return { obstacles, vertices: base.vertices, radius: base.radius, hasExtraBoxes: extraBoxes.length > 0, baseFieldModel: { obstacles, radius: base.radius, vertices: base.vertices } };
}

/** Zero-allocation exact signed clearance & lever arm between rotated convex footprint and AABB. */
export function rotatedFootprintBoxClearanceInto(
  x: number, y: number, h: number, vertices: readonly ControlPoint[],
  box: { xMin: number; xMax: number; yMin: number; yMax: number }, out: PolygonBoxClearance,
): PolygonBoxClearance {
  const m = vertices.length;
  if (m > SCRATCH_WX.length) { SCRATCH_WX = new Float64Array(m); SCRATCH_WY = new Float64Array(m); }
  const wx = SCRATCH_WX, wy = SCRATCH_WY, co = Math.cos(h), sn = Math.sin(h);
  let minRx = Number.POSITIVE_INFINITY, maxRx = Number.NEGATIVE_INFINITY;
  let minRy = Number.POSITIVE_INFINITY, maxRy = Number.NEGATIVE_INFINITY;
  let iMinX = 0, iMaxX = 0, iMinY = 0, iMaxY = 0;
  for (let i = 0; i < m; i += 1) {
    const v = vertices[i], px = x + co * v.x - sn * v.y, py = y + sn * v.x + co * v.y;
    wx[i] = px; wy[i] = py;
    if (px < minRx) { minRx = px; iMinX = i; }
    if (px > maxRx) { maxRx = px; iMaxX = i; }
    if (py < minRy) { minRy = py; iMinY = i; }
    if (py > maxRy) { maxRy = py; iMaxY = i; }
  }

  let maxSep = minRx - box.xMax, bestNx = 1, bestNy = 0, bestWitnessX = wx[iMinX], bestWitnessY = wy[iMinX];
  if (box.xMin - maxRx > maxSep) { maxSep = box.xMin - maxRx; bestNx = -1; bestNy = 0; bestWitnessX = wx[iMaxX]; bestWitnessY = wy[iMaxX]; }
  if (minRy - box.yMax > maxSep) { maxSep = minRy - box.yMax; bestNx = 0; bestNy = 1; bestWitnessX = wx[iMinY]; bestWitnessY = wy[iMinY]; }
  if (box.yMin - maxRy > maxSep) { maxSep = box.yMin - maxRy; bestNx = 0; bestNy = -1; bestWitnessX = wx[iMaxY]; bestWitnessY = wy[iMaxY]; }

  const bCx = 0.5 * (box.xMin + box.xMax), bCy = 0.5 * (box.yMin + box.yMax);
  for (let i = 0; i < m; i += 1) {
    const j = i + 1 < m ? i + 1 : 0, ex = wx[j] - wx[i], ey = wy[j] - wy[i], len = Math.hypot(ex, ey);
    if (len <= 1e-12) continue;
    let nx = -ey / len, ny = ex / len;
    if (nx * (x - bCx) + ny * (y - bCy) < 0) { nx = -nx; ny = -ny; }
    let minR = Number.POSITIVE_INFINITY;
    for (let k = 0; k < m; k += 1) { const proj = nx * wx[k] + ny * wy[k]; if (proj < minR) minR = proj; }
    const bx = nx >= 0 ? box.xMax : box.xMin, by = ny >= 0 ? box.yMax : box.yMin;
    const sep = minR - (nx * bx + ny * by);
    if (sep > maxSep) { maxSep = sep; bestNx = nx; bestNy = ny; bestWitnessX = bx; bestWitnessY = by; }
  }
  if (maxSep <= 0) {
    out.clearanceM = maxSep; out.nx = bestNx; out.ny = bestNy; out.rxW = bestWitnessX - x; out.ryW = bestWitnessY - y;
    return out;
  }

  let bestD2 = Number.POSITIVE_INFINITY, cRx = x, cRy = y, cBx = bCx, cBy = bCy;
  for (let i = 0; i < m; i += 1) {
    const vx = wx[i], vy = wy[i];
    const qx = vx < box.xMin ? box.xMin : (vx > box.xMax ? box.xMax : vx);
    const qy = vy < box.yMin ? box.yMin : (vy > box.yMax ? box.yMax : vy);
    const d2 = (vx - qx) * (vx - qx) + (vy - qy) * (vy - qy);
    if (d2 < bestD2) { bestD2 = d2; cRx = vx; cRy = vy; cBx = qx; cBy = qy; }
  }
  for (let c = 0; c < 4; c += 1) {
    const bx = c === 1 || c === 2 ? box.xMax : box.xMin, by = c >= 2 ? box.yMax : box.yMin;
    for (let i = 0; i < m; i += 1) {
      const j = i + 1 < m ? i + 1 : 0, ax = wx[i], ay = wy[i], dx = wx[j] - ax, dy = wy[j] - ay, l2 = dx * dx + dy * dy;
      let t = l2 > 1e-14 ? ((bx - ax) * dx + (by - ay) * dy) / l2 : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      const qx = ax + dx * t, qy = ay + dy * t, d2 = (bx - qx) * (bx - qx) + (by - qy) * (by - qy);
      if (d2 < bestD2) { bestD2 = d2; cRx = qx; cRy = qy; cBx = bx; cBy = by; }
    }
  }
  const dist = Math.sqrt(bestD2 > 1e-18 ? bestD2 : 1e-18);
  out.clearanceM = dist; out.nx = (cRx - cBx) / dist; out.ny = (cRy - cBy) / dist; out.rxW = cRx - x; out.ryW = cRy - y;
  return out;
}

/** Exact signed clearance and analytical gradient lever arm between a rotated convex footprint and an AABB. */
export function rotatedFootprintBoxClearance(
  x: number, y: number, h: number, vertices: readonly ControlPoint[],
  box: { xMin: number; xMax: number; yMin: number; yMax: number },
): PolygonBoxClearance {
  return rotatedFootprintBoxClearanceInto(x, y, h, vertices, box, { clearanceM: 0, nx: 1, ny: 0, rxW: 0, ryW: 0 });
}

/** Inscribed disk radius around robot origin (`0` when origin lies outside or on boundary of footprint). */
export function footprintInscribedRadius(vertices: readonly ControlPoint[]): number {
  if (vertices.length < 3) return 0;
  let minR = Number.POSITIVE_INFINITY, sign = 0;
  for (let i = 0; i < vertices.length; i += 1) {
    const a = vertices[i], b = vertices[(i + 1) % vertices.length], len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len <= 1e-9) continue;
    const signedDist = (a.x * b.y - a.y * b.x) / len, sgn = Math.sign(signedDist);
    if (sgn === 0 || (sign !== 0 && sgn !== sign)) return 0;
    sign = sgn;
    minR = Math.min(minR, Math.abs(signedDist));
  }
  return Number.isFinite(minR) ? minR : 0;
}

/** Half the Euclidean diameter of the robot footprint polygon. */
export function footprintHalfDiameter(vertices: readonly ControlPoint[]): number {
  let maxD2 = 0;
  for (let i = 0; i < vertices.length; i += 1) {
    for (let j = i + 1; j < vertices.length; j += 1) {
      const d2 = (vertices[j].x - vertices[i].x) ** 2 + (vertices[j].y - vertices[i].y) ** 2;
      if (d2 > maxD2) maxD2 = d2;
    }
  }
  return 0.5 * Math.sqrt(maxD2);
}

function signedDistPointToBox(px: number, py: number, box: { xMin: number; xMax: number; yMin: number; yMax: number }): number {
  const dx = Math.max(0, box.xMin - px, px - box.xMax), dy = Math.max(0, box.yMin - py, py - box.yMax);
  return dx > 0 || dy > 0 ? Math.hypot(dx, dy) : -Math.min(px - box.xMin, box.xMax - px, py - box.yMin, box.yMax - py);
}

/** Rigorous geometric infeasibility witness for finite-leeway drawn-lane limits against obstacles. */
export function findProvenBlockedShapeSegment(
  polylines: readonly { points: readonly { x: number; y: number }[] }[],
  segShapeLimit: readonly (number | null)[], model: ObstacleModel, clearanceMarginM: number,
): { segment: number; obstacle: string; tooTall?: boolean } | null {
  const reqClear = footprintInscribedRadius(model.vertices) + Math.max(0, clearanceMarginM) - 1e-6;
  for (let s = 0; s < polylines.length; s += 1) {
    const lim = segShapeLimit[s];
    if (lim === null || !Number.isFinite(lim)) continue;
    const effLim = lim === 0 ? 5e-4 : lim;
    for (const p of polylines[s].points) {
      if (Math.min(p.x - FIELD_X_MIN, FIELD_X_MAX - p.x, p.y - FIELD_Y_MIN, FIELD_Y_MAX - p.y) + effLim < reqClear) {
        return { segment: s, obstacle: "field wall" };
      }
      for (const obs of model.obstacles) {
        if (signedDistPointToBox(p.x, p.y, obs) + effLim < reqClear) return { segment: s, obstacle: obs.name, tooTall: obs.tooTall };
      }
    }
  }
  return null;
}

/** Check whether a waypoint's fixed position can clear all obstacles & walls (accounting for driveBackward & turnInPlace). */
export function findBlockedWaypoint(
  pathDoc: PathDoc, model: ObstacleModel, freePositions: ReadonlySet<number>,
): { waypoint: number; obstacle: string; tooTall?: boolean } | null {
  const verts = model.vertices, rInscribed = footprintInscribedRadius(verts);
  const segCount = pathDoc.waypoints.length - 1, laws = segCount > 0 ? segmentHeadingLaws(pathDoc, false) : [];
  const rev = pathDoc.driveBackward ? Math.PI : 0;

  const checkFixedPose = (x: number, y: number, h: number): { obstacle: string; tooTall?: boolean } | null => {
    const co = Math.cos(h), sn = Math.sin(h);
    for (const v of verts) {
      const vx = x + co * v.x - sn * v.y, vy = y + sn * v.x + co * v.y;
      if (vx < FIELD_X_MIN - 1e-6 || vx > FIELD_X_MAX + 1e-6 || vy < FIELD_Y_MIN - 1e-6 || vy > FIELD_Y_MAX + 1e-6) return { obstacle: "field wall" };
    }
    for (const obs of model.obstacles) {
      if (rotatedFootprintBoxClearanceInto(x, y, h, verts, obs, SCRATCH_CLR).clearanceM < -1e-6) return { obstacle: obs.name, tooTall: obs.tooTall };
    }
    return null;
  };

  for (let w = 0; w < pathDoc.waypoints.length; w += 1) {
    if (freePositions.has(w)) continue;
    const wp = pathDoc.waypoints[w], sem = waypointHeadingSemantics(wp, w, laws);
    if (sem.arrival || (w === 0 && Boolean(wp.turnInPlace))) {
      const hit = checkFixedPose(wp.x, wp.y, (wp.theta * Math.PI) / 180 + rev);
      if (hit) return { waypoint: w, ...hit };
    } else if (rInscribed > 1e-6) {
      if (Math.min(wp.x - FIELD_X_MIN, FIELD_X_MAX - wp.x, wp.y - FIELD_Y_MIN, FIELD_Y_MAX - wp.y) < rInscribed - 1e-6) return { waypoint: w, obstacle: "field wall" };
      for (const obs of model.obstacles) {
        if (Math.hypot(Math.max(0, obs.xMin - wp.x, wp.x - obs.xMax), Math.max(0, obs.yMin - wp.y, wp.y - obs.yMax)) < rInscribed - 1e-6) {
          return { waypoint: w, obstacle: obs.name, tooTall: obs.tooTall };
        }
      }
    }
    if (wp.turnInPlace) {
      const turnHit = checkFixedPose(wp.x, wp.y, (wp.turnInPlace.headingDeg * Math.PI) / 180 + rev);
      if (turnHit) return { waypoint: w, ...turnHit };
    }
  }
  return null;
}

/** Generate collision-free visibility-graph homotopy polylines per segment (neutral, +Y, -Y sides). */
export function buildHomotopySeeds(waypoints: readonly ControlPoint[], model: ObstacleModel): ControlPoint[][][] {
  const segCount = waypoints.length - 1;
  const maxHalfAxis = Math.max(...model.vertices.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))));
  const offset = maxHalfAxis + 0.16, extraNodes: ControlPoint[] = [];
  for (const r of model.obstacles) {
    for (const gx of [r.xMin - offset, r.xMax + offset]) for (const gy of [r.yMin - offset, r.yMax + offset]) extraNodes.push({ x: gx, y: gy });
  }
  for (const barrier of REBUILT_2026_FIELD.crossingBarriers) {
    for (const portal of barrier.portals) {
      const b = officialToAppRect(portal.bounds);
      for (const gx of [b.xMin - offset, b.xMax + offset]) extraNodes.push({ x: gx, y: 0.5 * (b.yMin + b.yMax) });
    }
  }
  const graphPts = extraNodes.filter((p, idx) =>
    p.x > FIELD_X_MIN + maxHalfAxis && p.x < FIELD_X_MAX - maxHalfAxis && p.y > FIELD_Y_MIN + maxHalfAxis && p.y < FIELD_Y_MAX - maxHalfAxis
    && extraNodes.findIndex((q) => Math.hypot(p.x - q.x, p.y - q.y) < 1e-5) === idx && routeLineClear(p, p, model.baseFieldModel),
  );
  const nodes: ControlPoint[] = [...waypoints, ...graphPts];
  const edgeCache = new Map<string, boolean>();
  const visible = (i: number, j: number): boolean => {
    const key = i < j ? `${i}:${j}` : `${j}:${i}`;
    let ok = edgeCache.get(key);
    if (ok === undefined) { ok = routeLineClear(nodes[i], nodes[j], model.baseFieldModel); edgeCache.set(key, ok); }
    return ok;
  };
  const results: ControlPoint[][][] = [], seenKeys = new Set<string>(), n = nodes.length;
  const dist = new Float64Array(n), prev = new Int32Array(n), visited = new Uint8Array(n);

  for (const side of [0, 4, -4]) {
    const segRoutes: ControlPoint[][] = [];
    let allOk = true;
    for (let leg = 0; leg < segCount; leg += 1) {
      const startIdx = leg, goalIdx = leg + 1;
      if (visible(startIdx, goalIdx)) { segRoutes.push([waypoints[startIdx], waypoints[goalIdx]]); continue; }
      dist.fill(Number.POSITIVE_INFINITY); prev.fill(-1); visited.fill(0); dist[startIdx] = 0;
      for (let step = 0; step < n; step += 1) {
        let cur = -1;
        for (let i = 0; i < n; i += 1) if (!visited[i] && (cur < 0 || dist[i] < dist[cur])) cur = i;
        if (cur < 0 || !Number.isFinite(dist[cur]) || cur === goalIdx) break;
        visited[cur] = 1;
        for (let nxt = 0; nxt < n; nxt += 1) {
          if (visited[nxt] || nxt === cur || (nxt < waypoints.length && nxt !== goalIdx)) continue;
          const len = Math.hypot(nodes[nxt].x - nodes[cur].x, nodes[nxt].y - nodes[cur].y);
          const yBias = 0.5 - (nodes[cur].y + nodes[nxt].y) / (2 * FIELD_H);
          const cand = dist[cur] + len * (1 + (side > 0 ? yBias : side < 0 ? 1 - yBias : 0) * Math.abs(side));
          if (cand < dist[nxt] && visible(cur, nxt)) { dist[nxt] = cand; prev[nxt] = cur; }
        }
      }
      if (prev[goalIdx] < 0) { allOk = false; break; }
      const chain: ControlPoint[] = [];
      for (let c = goalIdx; c >= 0; c = prev[c]) { chain.push(nodes[c]); if (c === startIdx) break; }
      chain.reverse(); segRoutes.push(chain);
    }
    if (allOk) {
      const sig = segRoutes.map((ch) => ch.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(">")).join("|");
      if (!seenKeys.has(sig)) { seenKeys.add(sig); results.push(segRoutes); }
    }
  }
  return results;
}

/** Exact winding-number check: true iff any obstacle center lies inside the closed loop (drawn polyline + closing chord). */
export function anyObstacleBetweenDrawnAndChord(
  polylines: readonly { readonly points: readonly ControlPoint[] }[],
  model: ObstacleModel,
): boolean {
  for (let s = 0; s < polylines.length; s += 1) {
    const pts = polylines[s].points, m = pts.length;
    if (m < 3) continue;
    for (let oi = 0; oi < model.obstacles.length; oi += 1) {
      const obs = model.obstacles[oi];
      const px = 0.5 * (obs.xMin + obs.xMax), py = 0.5 * (obs.yMin + obs.yMax);
      let wn = 0;
      for (let i = 0; i < m; i += 1) {
        const a = pts[i], b = pts[i + 1 < m ? i + 1 : 0];
        if (a.y <= py) {
          if (b.y > py && (b.x - a.x) * (py - a.y) - (px - a.x) * (b.y - a.y) > 0) wn += 1;
        } else if (b.y <= py && (b.x - a.x) * (py - a.y) - (px - a.x) * (b.y - a.y) < 0) {
          wn -= 1;
        }
      }
      if (wn !== 0) return true;
    }
  }
  return false;
}

/** Discrete homotopy route-class signature recording which side of each nearby obstacle (within 3 m) the path passes. */
export function computeRouteSignature(samples: readonly Pick<TrajectorySample, "x" | "y">[], obstacleModel: ObstacleModel | null): string {
  if (!obstacleModel || obstacleModel.obstacles.length === 0 || samples.length < 2) return "clear";
  const parts: string[] = [];
  for (let bi = 0; bi < obstacleModel.obstacles.length; bi += 1) {
    const box = obstacleModel.obstacles[bi], cx = 0.5 * (box.xMin + box.xMax), cy = 0.5 * (box.yMin + box.yMax);
    let bestD2 = Number.POSITIVE_INFINITY, bestSign = 0;
    for (let i = 0; i < samples.length - 1; i += 1) {
      const ax = samples[i].x, ay = samples[i].y, dx = samples[i + 1].x - ax, dy = samples[i + 1].y - ay, l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / l2)) : 0;
      const px = ax + t * dx - cx, py = ay + t * dy - cy, d2 = px * px + py * py;
      if (d2 < bestD2) { bestD2 = d2; bestSign = dx * (cy - ay) - dy * (cx - ax) >= 0 ? -1 : 1; }
    }
    if (bestD2 < 9.0) parts.push(`${bi}:${bestSign}`);
  }
  return parts.join(",") || "clear";
}

function evalPoseMinClearanceWithWitness(x: number, y: number, h: number, obstacleModel: ObstacleModel): MinClearanceEval {
  const verts = obstacleModel.vertices, obsList = obstacleModel.obstacles, co = Math.cos(h), sn = Math.sin(h);
  let best = Number.POSITIVE_INFINITY, bestObsIdx = -1, bestIsWall = false;
  for (let vi = 0; vi < verts.length; vi += 1) {
    const vx = x + co * verts[vi].x - sn * verts[vi].y, vy = y + sn * verts[vi].x + co * verts[vi].y;
    const wc = Math.min(vx - FIELD_X_MIN, FIELD_X_MAX - vx, vy - FIELD_Y_MIN, FIELD_Y_MAX - vy);
    if (wc < best) { best = wc; bestObsIdx = -1; bestIsWall = true; }
  }
  for (let oi = 0; oi < obsList.length; oi += 1) {
    const obs = obsList[oi];
    if (Math.hypot(Math.max(0, obs.xMin - x, x - obs.xMax), Math.max(0, obs.yMin - y, y - obs.yMax)) - obstacleModel.radius >= best) continue;
    const c = rotatedFootprintBoxClearanceInto(x, y, h, verts, obs, SCRATCH_CLR).clearanceM;
    if (c < best) { best = c; bestObsIdx = oi; bestIsWall = false; }
  }
  return { clearanceM: best, obsIdx: bestObsIdx, isWall: bestIsWall };
}

/** Exact 1-Lipschitz continuous Euclidean clearance certifier on an exported linear chord [a, b]. */
export function certifyEuclideanClearanceSweepLinear(
  a: Pick<TrajectorySample, "x" | "y" | "headingRad">, b: Pick<TrajectorySample, "x" | "y" | "headingRad">,
  obstacleModel: ObstacleModel, minClearanceM: number, budget: { remaining: number }, startCached?: MinClearanceEval,
): ClearanceSweepOutcome {
  return certifyPoseMinClearance(makeLinearPoseMotion(a, b), obstacleModel.radius, (x, y, h) => evalPoseMinClearanceWithWitness(x, y, h, obstacleModel), minClearanceM, budget, startCached);
}

/** Exact 1-Lipschitz continuous Euclidean clearance certifier on a C1 quadratic collocation interval [a, b]. */
export function certifyEuclideanClearanceSweepQuad(
  a: GenerateSample, b: GenerateSample, obstacleModel: ObstacleModel, minClearanceM: number,
  budget: { remaining: number }, startCached?: MinClearanceEval,
): ClearanceSweepOutcome {
  return certifyPoseMinClearance(makeQuadPoseMotion(a, b), obstacleModel.radius, (x, y, h) => evalPoseMinClearanceWithWitness(x, y, h, obstacleModel), minClearanceM, budget, startCached);
}
