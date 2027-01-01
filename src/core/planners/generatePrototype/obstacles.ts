import { officialToAppRect, REBUILT_2026_FIELD } from "../../field/rebuilt2026";
import { FIELD_H, FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../../math/fieldBounds";
import type { ControlPoint, PathDoc, RobotConfig } from "../../types";
import { segmentHeadingLaws } from "../headingTransitions";
import { routeFieldModel, routeLineClear, type RouteFieldModel, type RouteObstacle } from "../routeSafety";
import type { GenerateObstacleBox } from "./types";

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

/** Point-to-segment closest point. */
function closestPointOnSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): { x: number; y: number; d2: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 1e-14 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  const qx = ax + dx * t;
  const qy = ay + dy * t;
  const ex = px - qx;
  const ey = py - qy;
  return { x: qx, y: qy, d2: ex * ex + ey * ey };
}

/**
 * Exact signed clearance and analytical gradient lever arm between a rotated convex robot footprint
 * at pose (x, y, h) and an axis-aligned rectangular obstacle box [xMin, xMax] x [yMin, yMax].
 *
 * Returns positive Euclidean distance when separated (with exact closest-feature normal & lever arm),
 * or negative SAT minimum-penetration distance when overlapping (with exact push-out normal & deepest witness).
 */
export function rotatedFootprintBoxClearance(
  x: number,
  y: number,
  h: number,
  vertices: readonly ControlPoint[],
  box: { xMin: number; xMax: number; yMin: number; yMax: number },
): PolygonBoxClearance {
  const m = vertices.length;
  const co = Math.cos(h);
  const sn = Math.sin(h);

  // World-frame robot polygon vertices
  const wx = new Float64Array(m);
  const wy = new Float64Array(m);
  let rMinX = Number.POSITIVE_INFINITY;
  let rMaxX = Number.NEGATIVE_INFINITY;
  let rMinY = Number.POSITIVE_INFINITY;
  let rMaxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < m; i += 1) {
    const vx = x + co * vertices[i].x - sn * vertices[i].y;
    const vy = y + sn * vertices[i].x + co * vertices[i].y;
    wx[i] = vx;
    wy[i] = vy;
    if (vx < rMinX) rMinX = vx;
    if (vx > rMaxX) rMaxX = vx;
    if (vy < rMinY) rMinY = vy;
    if (vy > rMaxY) rMaxY = vy;
  }

  // Test SAT axes: 4 box cardinal normals (+X, -X, +Y, -Y) + m outward robot edge normals.
  // Each axis n points from box toward robot; separation = min_{p in R}(n.p) - max_{q in B}(n.q).
  let maxSep = Number.NEGATIVE_INFINITY;
  let bestNx = 1;
  let bestNy = 0;
  let bestWitnessX = x;
  let bestWitnessY = y;

  const evalAxis = (nx: number, ny: number) => {
    let minR = Number.POSITIVE_INFINITY;
    let witX = wx[0];
    let witY = wy[0];
    for (let i = 0; i < m; i += 1) {
      const proj = nx * wx[i] + ny * wy[i];
      if (proj < minR) {
        minR = proj;
        witX = wx[i];
        witY = wy[i];
      }
    }
    const bx = nx >= 0 ? box.xMax : box.xMin;
    const by = ny >= 0 ? box.yMax : box.yMin;
    const maxB = nx * bx + ny * by;
    const sep = minR - maxB;
    if (sep > maxSep) {
      maxSep = sep;
      bestNx = nx;
      bestNy = ny;
      bestWitnessX = witX;
      bestWitnessY = witY;
    }
  };

  evalAxis(1, 0);
  evalAxis(-1, 0);
  evalAxis(0, 1);
  evalAxis(0, -1);

  // Robot polygon edge normals (oriented from box toward robot)
  const bCx = 0.5 * (box.xMin + box.xMax);
  const bCy = 0.5 * (box.yMin + box.yMax);
  for (let i = 0; i < m; i += 1) {
    const j = (i + 1) % m;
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
    evalAxis(nx, ny);
  }

  // Overlapping (or touching): SAT minimum penetration axis gives smooth push-out gradient
  if (maxSep <= 0) {
    return {
      clearanceM: maxSep,
      nx: bestNx,
      ny: bestNy,
      rxW: bestWitnessX - x,
      ryW: bestWitnessY - y,
    };
  }

  // Separated: compute exact Euclidean closest pair between robot polygon and AABB
  let bestD2 = Number.POSITIVE_INFINITY;
  let cRx = x;
  let cRy = y;
  let cBx = bCx;
  let cBy = bCy;

  // 1) Each robot vertex vs AABB
  for (let i = 0; i < m; i += 1) {
    const vx = wx[i];
    const vy = wy[i];
    const qx = Math.max(box.xMin, Math.min(box.xMax, vx));
    const qy = Math.max(box.yMin, Math.min(box.yMax, vy));
    const d2 = (vx - qx) * (vx - qx) + (vy - qy) * (vy - qy);
    if (d2 < bestD2) {
      bestD2 = d2;
      cRx = vx;
      cRy = vy;
      cBx = qx;
      cBy = qy;
    }
  }

  // 2) Each AABB corner vs robot polygon edges
  const boxCorners: readonly [number, number][] = [
    [box.xMin, box.yMin],
    [box.xMax, box.yMin],
    [box.xMax, box.yMax],
    [box.xMin, box.yMax],
  ];
  for (let c = 0; c < 4; c += 1) {
    const [bx, by] = boxCorners[c];
    for (let i = 0; i < m; i += 1) {
      const j = (i + 1) % m;
      const cl = closestPointOnSegment(bx, by, wx[i], wy[i], wx[j], wy[j]);
      if (cl.d2 < bestD2) {
        bestD2 = cl.d2;
        cRx = cl.x;
        cRy = cl.y;
        cBx = bx;
        cBy = by;
      }
    }
  }

  const dist = Math.sqrt(Math.max(1e-18, bestD2));
  return {
    clearanceM: dist,
    nx: (cRx - cBx) / dist,
    ny: (cRy - cBy) / dist,
    rxW: cRx - x,
    ryW: cRy - y,
  };
}

/** Minimum inscribed disk radius of a convex robot footprint centered at the origin. */
export function footprintInscribedRadius(vertices: readonly ControlPoint[]): number {
  let minR = Number.POSITIVE_INFINITY;
  for (let i = 0; i < vertices.length; i += 1) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len <= 1e-9) continue;
    minR = Math.min(minR, Math.abs(a.x * b.y - a.y * b.x) / len);
  }
  return Number.isFinite(minR) ? minR : 0;
}

/**
 * Signed Euclidean distance from point (px, py) to axis-aligned box [xMin, xMax] x [yMin, yMax]:
 * positive outside, negative inside (depth to nearest box face). 1-Lipschitz everywhere in R^2.
 */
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
 * Rigorous geometric infeasibility witness for finite-leeway shape limits against obstacles:
 * because the inscribed disk B(0, rInscribed) fits inside the robot footprint at EVERY heading,
 * and every point q = P_j is an exact point on the reference curve C_s that must lie within d_max
 * of the generated curve under Fréchet/reverse distance, if signedDist(q, O) + d_max < rInscribed + clearance,
 * then NO trajectory of ANY heading can stay within d_max of C_s while clearing O.
 *
 * Never triggers for Free stretches (segShapeLimit[s] === null).
 */
export function findProvenBlockedShapeSegment(
  polylines: readonly { points: readonly { x: number; y: number }[] }[],
  segShapeLimit: readonly (number | null)[],
  model: ObstacleModel,
  clearanceMarginM: number,
): { segment: number; obstacle: string; tooTall?: boolean } | null {
  const rInscribed = footprintInscribedRadius(model.vertices);
  const reqClear = rInscribed + Math.max(0, clearanceMarginM) - 1e-6;
  for (let s = 0; s < polylines.length; s += 1) {
    const lim = segShapeLimit[s];
    if (lim === null || !Number.isFinite(lim)) continue;
    const effLim = lim === 0 ? 0.003 : lim;
    const pts = polylines[s].points;
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      const wallSigned = Math.min(
        p.x - FIELD_X_MIN,
        FIELD_X_MAX - p.x,
        p.y - FIELD_Y_MIN,
        FIELD_Y_MAX - p.y,
      );
      if (wallSigned + effLim < reqClear) {
        return { segment: s, obstacle: "field wall" };
      }
      for (const obs of model.obstacles) {
        if (signedDistPointToBox(p.x, p.y, obs) + effLim < reqClear) {
          return { segment: s, obstacle: obs.name, tooTall: obs.tooTall };
        }
      }
    }
  }
  return null;
}

/** Quick check whether a waypoint's fixed position can possibly clear all obstacles & walls at any heading. */
export function findBlockedWaypoint(
  pathDoc: PathDoc,
  model: ObstacleModel,
  freePositions: ReadonlySet<number>,
): { waypoint: number; obstacle: string; tooTall?: boolean } | null {
  const verts = model.vertices;
  const rInscribed = footprintInscribedRadius(verts);
  const segCount = pathDoc.waypoints.length - 1;
  const laws = segCount > 0 ? segmentHeadingLaws(pathDoc, false) : [];

  for (let w = 0; w < pathDoc.waypoints.length; w += 1) {
    if (freePositions.has(w)) continue;
    const wp = pathDoc.waypoints[w];
    const fixedH = (w === 0 && !(laws[0] === "tangent" && wp.thetaOn === false))
      || (w === pathDoc.waypoints.length - 1 && !(laws[segCount - 1] === "tangent" && wp.thetaOn === false))
      || Boolean(wp.thetaOn);
    if (fixedH) {
      const h = (wp.theta * Math.PI) / 180;
      const co = Math.cos(h);
      const sn = Math.sin(h);
      for (const v of verts) {
        const vx = wp.x + co * v.x - sn * v.y;
        const vy = wp.y + sn * v.x + co * v.y;
        if (vx < FIELD_X_MIN - 1e-6 || vx > FIELD_X_MAX + 1e-6 || vy < FIELD_Y_MIN - 1e-6 || vy > FIELD_Y_MAX + 1e-6) {
          return { waypoint: w, obstacle: "field wall" };
        }
      }
      for (const obs of model.obstacles) {
        const clr = rotatedFootprintBoxClearance(wp.x, wp.y, h, verts, obs);
        if (clr.clearanceM < -1e-6) return { waypoint: w, obstacle: obs.name, tooTall: obs.tooTall };
      }
    } else {
      if (
        Math.min(wp.x - FIELD_X_MIN, FIELD_X_MAX - wp.x, wp.y - FIELD_Y_MIN, FIELD_Y_MAX - wp.y) < rInscribed - 1e-6
      ) {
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
      for (const gy of [r.yMin - offset, r.yMax + offset]) {
        extraNodes.push({ x: gx, y: gy });
      }
    }
  }
  for (const barrier of REBUILT_2026_FIELD.crossingBarriers) {
    for (const portal of barrier.portals) {
      const b = officialToAppRect(portal.bounds);
      for (const gx of [b.xMin - offset, b.xMax + offset]) {
        extraNodes.push({ x: gx, y: 0.5 * (b.yMin + b.yMax) });
      }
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
      const n = nodes.length;
      const dist = new Float64Array(n).fill(Number.POSITIVE_INFINITY);
      const prev = new Int32Array(n).fill(-1);
      const visited = new Uint8Array(n);
      dist[startIdx] = 0;
      for (let step = 0; step < n; step += 1) {
        let cur = -1;
        for (let i = 0; i < n; i += 1) {
          if (!visited[i] && (cur < 0 || dist[i] < dist[cur])) cur = i;
        }
        if (cur < 0 || !Number.isFinite(dist[cur])) break;
        if (cur === goalIdx) break;
        visited[cur] = 1;
        for (let nxt = 0; nxt < n; nxt += 1) {
          if (visited[nxt] || nxt === cur) continue;
          if (nxt < waypoints.length && nxt !== goalIdx) continue;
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
      if (prev[goalIdx] < 0) {
        allOk = false;
        break;
      }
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
