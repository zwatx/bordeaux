import { officialToAppRect, REBUILT_2026_FIELD } from "../../field/rebuilt2026";
import { FIELD_H, FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../../math/fieldBounds";
import { waypointHeadingSemantics } from "../../math/waypointHeading";
import type { ControlPoint, PathDoc, RobotConfig, TrajectorySample } from "../../types";
import { segmentHeadingLaws } from "../headingTransitions";
import { routeFieldModel, routeLineClear, type RouteFieldModel, type RouteObstacle } from "../routeSafety";
import {
  certifyPoseMinClearance,
  makeLinearPoseMotion,
  makeQuadPoseMotion,
  type MinClearanceEval,
  type MinClearanceOutcome,
} from "./bisect";
import type { GenerateObstacleBox, GenerateSample } from "./types";

export interface ObstacleModel {
  obstacles: RouteObstacle[];
  vertices: ControlPoint[];
  radius: number;
  hasExtraBoxes: boolean;
  baseFieldModel: RouteFieldModel;
}

export interface PolygonBoxClearance {
  /** Exact signed clearance (meters): positive when separated, negative when overlapping. */
  clearanceM: number;
  /** Unit normal pointing from obstacle toward robot (direction that increases clearance). */
  nx: number;
  ny: number;
  /** World-frame lever arm from robot center to active witness point on robot footprint. */
  rxW: number;
  ryW: number;
}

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
  return {
    obstacles,
    vertices: base.vertices,
    radius: base.radius,
    hasExtraBoxes: extraBoxes.length > 0,
    baseFieldModel: { obstacles, radius: base.radius, vertices: base.vertices },
  };
}

/**
 * Zero-allocation exact signed clearance and analytical gradient lever arm between a rotated
 * convex robot footprint at pose `(x, y, h)` and an axis-aligned rectangular obstacle box.
 */
export function rotatedFootprintBoxClearanceInto(
  x: number,
  y: number,
  h: number,
  vertices: readonly ControlPoint[],
  box: { xMin: number; xMax: number; yMin: number; yMax: number },
  out: PolygonBoxClearance,
): PolygonBoxClearance {
  const m = vertices.length;
  if (m > SCRATCH_WX.length) {
    SCRATCH_WX = new Float64Array(m);
    SCRATCH_WY = new Float64Array(m);
  }
  const wx = SCRATCH_WX;
  const wy = SCRATCH_WY;
  const co = Math.cos(h);
  const sn = Math.sin(h);

  let minRx = Number.POSITIVE_INFINITY;
  let maxRx = Number.NEGATIVE_INFINITY;
  let minRy = Number.POSITIVE_INFINITY;
  let maxRy = Number.NEGATIVE_INFINITY;
  let iMinX = 0;
  let iMaxX = 0;
  let iMinY = 0;
  let iMaxY = 0;
  for (let i = 0; i < m; i += 1) {
    const v = vertices[i];
    const px = x + co * v.x - sn * v.y;
    const py = y + sn * v.x + co * v.y;
    wx[i] = px;
    wy[i] = py;
    if (px < minRx) { minRx = px; iMinX = i; }
    if (px > maxRx) { maxRx = px; iMaxX = i; }
    if (py < minRy) { minRy = py; iMinY = i; }
    if (py > maxRy) { maxRy = py; iMaxY = i; }
  }

  // Evaluate the 4 axis-aligned box axes in exact order (+x, -x, +y, -y)
  let maxSep = minRx - box.xMax;
  let bestNx = 1;
  let bestNy = 0;
  let bestWitnessX = wx[iMinX];
  let bestWitnessY = wy[iMinX];

  const sepNegX = box.xMin - maxRx;
  if (sepNegX > maxSep) {
    maxSep = sepNegX; bestNx = -1; bestNy = 0; bestWitnessX = wx[iMaxX]; bestWitnessY = wy[iMaxX];
  }
  const sepPosY = minRy - box.yMax;
  if (sepPosY > maxSep) {
    maxSep = sepPosY; bestNx = 0; bestNy = 1; bestWitnessX = wx[iMinY]; bestWitnessY = wy[iMinY];
  }
  const sepNegY = box.yMin - maxRy;
  if (sepNegY > maxSep) {
    maxSep = sepNegY; bestNx = 0; bestNy = -1; bestWitnessX = wx[iMaxY]; bestWitnessY = wy[iMaxY];
  }

  // Evaluate rotating robot-edge axes; on a rotating axis, d(sep)/dh uses the active box support corner
  const bCx = 0.5 * (box.xMin + box.xMax);
  const bCy = 0.5 * (box.yMin + box.yMax);
  for (let i = 0; i < m; i += 1) {
    const j = i + 1 < m ? i + 1 : 0;
    const ex = wx[j] - wx[i];
    const ey = wy[j] - wy[i];
    const len = Math.hypot(ex, ey);
    if (len <= 1e-12) continue;
    let nx = -ey / len;
    let ny = ex / len;
    if (nx * (x - bCx) + ny * (y - bCy) < 0) {
      nx = -nx;
      ny = -ny;
    }
    let minR = Number.POSITIVE_INFINITY;
    for (let k = 0; k < m; k += 1) {
      const proj = nx * wx[k] + ny * wy[k];
      if (proj < minR) minR = proj;
    }
    const bx = nx >= 0 ? box.xMax : box.xMin;
    const by = ny >= 0 ? box.yMax : box.yMin;
    const sep = minR - (nx * bx + ny * by);
    if (sep > maxSep) {
      maxSep = sep; bestNx = nx; bestNy = ny; bestWitnessX = bx; bestWitnessY = by;
    }
  }

  if (maxSep <= 0) {
    out.clearanceM = maxSep;
    out.nx = bestNx;
    out.ny = bestNy;
    out.rxW = bestWitnessX - x;
    out.ryW = bestWitnessY - y;
    return out;
  }

  let bestD2 = Number.POSITIVE_INFINITY;
  let cRx = x;
  let cRy = y;
  let cBx = bCx;
  let cBy = bCy;

  for (let i = 0; i < m; i += 1) {
    const vx = wx[i];
    const vy = wy[i];
    const qx = vx < box.xMin ? box.xMin : (vx > box.xMax ? box.xMax : vx);
    const qy = vy < box.yMin ? box.yMin : (vy > box.yMax ? box.yMax : vy);
    const dx = vx - qx;
    const dy = vy - qy;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2; cRx = vx; cRy = vy; cBx = qx; cBy = qy;
    }
  }

  for (let c = 0; c < 4; c += 1) {
    const bx = (c === 1 || c === 2) ? box.xMax : box.xMin;
    const by = c >= 2 ? box.yMax : box.yMin;
    for (let i = 0; i < m; i += 1) {
      const j = i + 1 < m ? i + 1 : 0;
      const ax = wx[i];
      const ay = wy[i];
      const dx = wx[j] - ax;
      const dy = wy[j] - ay;
      const l2 = dx * dx + dy * dy;
      let t = l2 > 1e-14 ? ((bx - ax) * dx + (by - ay) * dy) / l2 : 0;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const qx = ax + dx * t;
      const qy = ay + dy * t;
      const ex = bx - qx;
      const ey = by - qy;
      const d2 = ex * ex + ey * ey;
      if (d2 < bestD2) {
        bestD2 = d2; cRx = qx; cRy = qy; cBx = bx; cBy = by;
      }
    }
  }

  const dist = Math.sqrt(bestD2 > 1e-18 ? bestD2 : 1e-18);
  out.clearanceM = dist;
  out.nx = (cRx - cBx) / dist;
  out.ny = (cRy - cBy) / dist;
  out.rxW = cRx - x;
  out.ryW = cRy - y;
  return out;
}

/** Exact signed clearance and analytical gradient lever arm between a rotated convex footprint and an AABB. */
export function rotatedFootprintBoxClearance(
  x: number,
  y: number,
  h: number,
  vertices: readonly ControlPoint[],
  box: { xMin: number; xMax: number; yMin: number; yMax: number },
): PolygonBoxClearance {
  return rotatedFootprintBoxClearanceInto(x, y, h, vertices, box, {
    clearanceM: 0, nx: 1, ny: 0, rxW: 0, ryW: 0,
  });
}

/**
 * Radius of the largest disk centered at the robot origin that the convex footprint always covers.
 * Returns `0` when the footprint does not contain the robot origin (matches `routeSafety.ts:coveredRadius`).
 */
export function footprintInscribedRadius(vertices: readonly ControlPoint[]): number {
  if (vertices.length < 3) return 0;
  let minR = Number.POSITIVE_INFINITY;
  let sign = 0;
  for (let i = 0; i < vertices.length; i += 1) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len <= 1e-9) continue;
    const signedDist = (a.x * b.y - a.y * b.x) / len;
    const sgn = Math.sign(signedDist);
    if (sgn === 0) return 0;
    if (sign !== 0 && sgn !== sign) return 0;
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
      const dx = vertices[j].x - vertices[i].x;
      const dy = vertices[j].y - vertices[i].y;
      const d2 = dx * dx + dy * dy;
      if (d2 > maxD2) maxD2 = d2;
    }
  }
  return 0.5 * Math.sqrt(maxD2);
}

function signedDistPointToBox(
  px: number,
  py: number,
  box: { xMin: number; xMax: number; yMin: number; yMax: number },
): number {
  const dx = Math.max(0, box.xMin - px, px - box.xMax);
  const dy = Math.max(0, box.yMin - py, py - box.yMax);
  if (dx > 0 || dy > 0) return Math.hypot(dx, dy);
  return -Math.min(px - box.xMin, box.xMax - px, py - box.yMin, box.yMax - py);
}

/**
 * Rigorous geometric infeasibility witness for finite-leeway drawn-lane limits against obstacles.
 * Never triggers for uncorridored stretches (`segShapeLimit[s] === null`).
 */
export function findProvenBlockedShapeSegment(
  polylines: readonly { points: readonly { x: number; y: number }[] }[],
  segShapeLimit: readonly (number | null)[],
  model: ObstacleModel,
  clearanceMarginM: number,
): { segment: number; obstacle: string; tooTall?: boolean } | null {
  const reqClear = footprintInscribedRadius(model.vertices) + Math.max(0, clearanceMarginM) - 1e-6;
  for (let s = 0; s < polylines.length; s += 1) {
    const lim = segShapeLimit[s];
    if (lim === null || !Number.isFinite(lim)) continue;
    const effLim = lim === 0 ? 5e-4 : lim;
    for (const p of polylines[s].points) {
      const wallSigned = Math.min(p.x - FIELD_X_MIN, FIELD_X_MAX - p.x, p.y - FIELD_Y_MIN, FIELD_Y_MAX - p.y);
      if (wallSigned + effLim < reqClear) return { segment: s, obstacle: "field wall" };
      for (const obs of model.obstacles) {
        if (signedDistPointToBox(p.x, p.y, obs) + effLim < reqClear) {
          return { segment: s, obstacle: obs.name, tooTall: obs.tooTall };
        }
      }
    }
  }
  return null;
}

/** Check whether a waypoint's fixed position can clear all obstacles & walls (accounting for driveBackward & turnInPlace). */
export function findBlockedWaypoint(
  pathDoc: PathDoc,
  model: ObstacleModel,
  freePositions: ReadonlySet<number>,
): { waypoint: number; obstacle: string; tooTall?: boolean } | null {
  const verts = model.vertices;
  const rInscribed = footprintInscribedRadius(verts);
  const segCount = pathDoc.waypoints.length - 1;
  const laws = segCount > 0 ? segmentHeadingLaws(pathDoc, false) : [];
  const rev = pathDoc.driveBackward ? Math.PI : 0;

  const checkFixedPose = (x: number, y: number, h: number): { obstacle: string; tooTall?: boolean } | null => {
    const co = Math.cos(h);
    const sn = Math.sin(h);
    for (const v of verts) {
      const vx = x + co * v.x - sn * v.y;
      const vy = y + sn * v.x + co * v.y;
      if (vx < FIELD_X_MIN - 1e-6 || vx > FIELD_X_MAX + 1e-6 || vy < FIELD_Y_MIN - 1e-6 || vy > FIELD_Y_MAX + 1e-6) {
        return { obstacle: "field wall" };
      }
    }
    for (const obs of model.obstacles) {
      if (rotatedFootprintBoxClearanceInto(x, y, h, verts, obs, SCRATCH_CLR).clearanceM < -1e-6) {
        return { obstacle: obs.name, tooTall: obs.tooTall };
      }
    }
    return null;
  };

  for (let w = 0; w < pathDoc.waypoints.length; w += 1) {
    if (freePositions.has(w)) continue;
    const wp = pathDoc.waypoints[w];
    const sem = waypointHeadingSemantics(wp, w, laws);
    if (sem.arrival || (w === 0 && Boolean(wp.turnInPlace))) {
      const hit = checkFixedPose(wp.x, wp.y, (wp.theta * Math.PI) / 180 + rev);
      if (hit) return { waypoint: w, ...hit };
    } else if (rInscribed > 1e-6) {
      if (Math.min(wp.x - FIELD_X_MIN, FIELD_X_MAX - wp.x, wp.y - FIELD_Y_MIN, FIELD_Y_MAX - wp.y) < rInscribed - 1e-6) {
        return { waypoint: w, obstacle: "field wall" };
      }
      for (const obs of model.obstacles) {
        const dx = Math.max(0, obs.xMin - wp.x, wp.x - obs.xMax);
        const dy = Math.max(0, obs.yMin - wp.y, wp.y - obs.yMax);
        if (Math.hypot(dx, dy) < rInscribed - 1e-6) {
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
export function buildHomotopySeeds(
  waypoints: readonly ControlPoint[],
  model: ObstacleModel,
): ControlPoint[][][] {
  const segCount = waypoints.length - 1;
  const maxHalfAxis = Math.max(...model.vertices.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))));
  const offset = maxHalfAxis + 0.16;
  const extraNodes: ControlPoint[] = [];
  for (const r of model.obstacles) {
    for (const gx of [r.xMin - offset, r.xMax + offset]) {
      for (const gy of [r.yMin - offset, r.yMax + offset]) extraNodes.push({ x: gx, y: gy });
    }
  }
  for (const barrier of REBUILT_2026_FIELD.crossingBarriers) {
    for (const portal of barrier.portals) {
      const b = officialToAppRect(portal.bounds);
      for (const gx of [b.xMin - offset, b.xMax + offset]) extraNodes.push({ x: gx, y: 0.5 * (b.yMin + b.yMax) });
    }
  }
  const graphPts = extraNodes.filter((p, idx) =>
    p.x > FIELD_X_MIN + maxHalfAxis && p.x < FIELD_X_MAX - maxHalfAxis
    && p.y > FIELD_Y_MIN + maxHalfAxis && p.y < FIELD_Y_MAX - maxHalfAxis
    && extraNodes.findIndex((q) => Math.hypot(p.x - q.x, p.y - q.y) < 1e-5) === idx
    && routeLineClear(p, p, model.baseFieldModel),
  );

  const nodes: ControlPoint[] = [...waypoints, ...graphPts];
  const edgeCache = new Map<string, boolean>();
  const visible = (i: number, j: number): boolean => {
    const key = i < j ? `${i}:${j}` : `${j}:${i}`;
    let ok = edgeCache.get(key);
    if (ok === undefined) {
      ok = routeLineClear(nodes[i], nodes[j], model.baseFieldModel);
      edgeCache.set(key, ok);
    }
    return ok;
  };

  const results: ControlPoint[][][] = [];
  const seenKeys = new Set<string>();
  const n = nodes.length;
  const dist = new Float64Array(n);
  const prev = new Int32Array(n);
  const visited = new Uint8Array(n);

  for (const side of [0, 4, -4]) {
    const segRoutes: ControlPoint[][] = [];
    let allOk = true;
    for (let leg = 0; leg < segCount; leg += 1) {
      const startIdx = leg;
      const goalIdx = leg + 1;
      if (visible(startIdx, goalIdx)) {
        segRoutes.push([waypoints[startIdx], waypoints[goalIdx]]);
        continue;
      }
      dist.fill(Number.POSITIVE_INFINITY);
      prev.fill(-1);
      visited.fill(0);
      dist[startIdx] = 0;
      for (let step = 0; step < n; step += 1) {
        let cur = -1;
        for (let i = 0; i < n; i += 1) {
          if (!visited[i] && (cur < 0 || dist[i] < dist[cur])) cur = i;
        }
        if (cur < 0 || !Number.isFinite(dist[cur]) || cur === goalIdx) break;
        visited[cur] = 1;
        for (let nxt = 0; nxt < n; nxt += 1) {
          if (visited[nxt] || nxt === cur || (nxt < waypoints.length && nxt !== goalIdx)) continue;
          const len = Math.hypot(nodes[nxt].x - nodes[cur].x, nodes[nxt].y - nodes[cur].y);
          const yBias = 0.5 - (nodes[cur].y + nodes[nxt].y) / (2 * FIELD_H);
          const weight = 1 + (side > 0 ? yBias : side < 0 ? 1 - yBias : 0) * Math.abs(side);
          const cand = dist[cur] + len * weight;
          if (cand < dist[nxt] && visible(cur, nxt)) {
            dist[nxt] = cand;
            prev[nxt] = cur;
          }
        }
      }
      if (prev[goalIdx] < 0) { allOk = false; break; }
      const chain: ControlPoint[] = [];
      for (let c = goalIdx; c >= 0; c = prev[c]) {
        chain.push(nodes[c]);
        if (c === startIdx) break;
      }
      chain.reverse();
      segRoutes.push(chain);
    }
    if (allOk) {
      const sig = segRoutes
        .map((chain) => chain.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(">"))
        .join("|");
      if (!seenKeys.has(sig)) {
        seenKeys.add(sig);
        results.push(segRoutes);
      }
    }
  }
  return results;
}

/**
 * Compute discrete homotopy route-class signature recording which side of each nearby obstacle
 * (within 3 m) the trajectory passes. Used for deterministic tie-breaking and 25 ms hysteresis.
 */
export function computeRouteSignature(
  samples: readonly Pick<TrajectorySample, "x" | "y">[],
  obstacleModel: ObstacleModel | null,
): string {
  if (!obstacleModel || obstacleModel.obstacles.length === 0 || samples.length < 2) return "clear";
  const parts: string[] = [];
  for (let bi = 0; bi < obstacleModel.obstacles.length; bi += 1) {
    const box = obstacleModel.obstacles[bi];
    const cx = 0.5 * (box.xMin + box.xMax);
    const cy = 0.5 * (box.yMin + box.yMax);
    let bestD2 = Number.POSITIVE_INFINITY;
    let bestSign = 0;
    for (let i = 0; i < samples.length - 1; i += 1) {
      const ax = samples[i].x;
      const ay = samples[i].y;
      const dx = samples[i + 1].x - ax;
      const dy = samples[i + 1].y - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / l2)) : 0;
      const px = ax + t * dx - cx;
      const py = ay + t * dy - cy;
      const d2 = px * px + py * py;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestSign = dx * (cy - ay) - dy * (cx - ax) >= 0 ? -1 : 1;
      }
    }
    if (bestD2 < 9.0) parts.push(`${bi}:${bestSign}`);
  }
  return parts.join(",") || "clear";
}

function evalPoseMinClearanceWithWitness(
  x: number,
  y: number,
  h: number,
  obstacleModel: ObstacleModel,
): MinClearanceEval {
  const verts = obstacleModel.vertices;
  const obsList = obstacleModel.obstacles;
  const co = Math.cos(h);
  const sn = Math.sin(h);
  let best = Number.POSITIVE_INFINITY;
  let bestObsIdx = -1;
  let bestIsWall = false;
  for (let vi = 0; vi < verts.length; vi += 1) {
    const vx = x + co * verts[vi].x - sn * verts[vi].y;
    const vy = y + sn * verts[vi].x + co * verts[vi].y;
    const wc = Math.min(vx - FIELD_X_MIN, FIELD_X_MAX - vx, vy - FIELD_Y_MIN, FIELD_Y_MAX - vy);
    if (wc < best) {
      best = wc;
      bestObsIdx = -1;
      bestIsWall = true;
    }
  }
  for (let oi = 0; oi < obsList.length; oi += 1) {
    const obs = obsList[oi];
    const bdx = Math.max(0, obs.xMin - x, x - obs.xMax);
    const bdy = Math.max(0, obs.yMin - y, y - obs.yMax);
    if (Math.hypot(bdx, bdy) - obstacleModel.radius >= best) continue;
    const c = rotatedFootprintBoxClearanceInto(x, y, h, verts, obs, SCRATCH_CLR).clearanceM;
    if (c < best) {
      best = c;
      bestObsIdx = oi;
      bestIsWall = false;
    }
  }
  return { clearanceM: best, obsIdx: bestObsIdx, isWall: bestIsWall };
}

/** Exact 1-Lipschitz continuous Euclidean clearance certifier on an exported linear chord [a, b]. */
export function certifyEuclideanClearanceSweepLinear(
  a: Pick<TrajectorySample, "x" | "y" | "headingRad">,
  b: Pick<TrajectorySample, "x" | "y" | "headingRad">,
  obstacleModel: ObstacleModel,
  minClearanceM: number,
  budget: { remaining: number },
  startCached?: MinClearanceEval,
): ClearanceSweepOutcome {
  return certifyPoseMinClearance(
    makeLinearPoseMotion(a, b),
    obstacleModel.radius,
    (x, y, h) => evalPoseMinClearanceWithWitness(x, y, h, obstacleModel),
    minClearanceM,
    budget,
    startCached,
  );
}

/** Exact 1-Lipschitz continuous Euclidean clearance certifier on a C1 quadratic collocation interval [a, b]. */
export function certifyEuclideanClearanceSweepQuad(
  a: GenerateSample,
  b: GenerateSample,
  obstacleModel: ObstacleModel,
  minClearanceM: number,
  budget: { remaining: number },
  startCached?: MinClearanceEval,
): ClearanceSweepOutcome {
  return certifyPoseMinClearance(
    makeQuadPoseMotion(a, b),
    obstacleModel.radius,
    (x, y, h) => evalPoseMinClearanceWithWitness(x, y, h, obstacleModel),
    minClearanceM,
    budget,
    startCached,
  );
}
