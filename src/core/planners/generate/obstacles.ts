import { officialToAppRect, REBUILT_2026_FIELD } from "../../field/rebuilt2026";
import { wrapRadians } from "../../math/angles";
import { FIELD_H, FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../../math/fieldBounds";
import { waypointHeadingSemantics } from "../../math/waypointHeading";
import type { ControlPoint, PathDoc, RobotConfig, TrajectorySample } from "../../types";
import { segmentHeadingLaws } from "../headingTransitions";
import { routeFieldModel, routeLineClear, type RouteFieldModel, type RouteObstacle } from "../routeSafety";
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

export interface ClearanceSweepOutcome {
  status: "clear" | "collision" | "inconclusive";
  minClearanceM: number;
  worstU?: number;
  worstObsIdx?: number;
  worstIsWall?: boolean;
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

  const wx = new Float64Array(m);
  const wy = new Float64Array(m);
  for (let i = 0; i < m; i += 1) {
    wx[i] = x + co * vertices[i].x - sn * vertices[i].y;
    wy[i] = y + sn * vertices[i].x + co * vertices[i].y;
  }

  let maxSep = Number.NEGATIVE_INFINITY;
  let bestNx = 1;
  let bestNy = 0;
  let bestWitnessX = x;
  let bestWitnessY = y;

  const evalAxis = (nx: number, ny: number, isRobotEdgeAxis: boolean) => {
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
      // On a fixed box axis, sep = n.(x + R(h)v) - n.b => d(sep)/dh = (-nx*ryW + ny*rxW) using robot vertex v.
      // On a rotating robot-edge axis, n(h).R(h)v is constant in h, so sep = const + n(h).(x - b) =>
      // d(sep)/dh = dn/dh.(x - b) = ny*(bx - x) - nx*(by - y), which uses the active box support corner b.
      bestWitnessX = isRobotEdgeAxis ? bx : witX;
      bestWitnessY = isRobotEdgeAxis ? by : witY;
    }
  };

  evalAxis(1, 0, false);
  evalAxis(-1, 0, false);
  evalAxis(0, 1, false);
  evalAxis(0, -1, false);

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
    evalAxis(nx, ny, true);
  }

  if (maxSep <= 0) {
    return {
      clearanceM: maxSep,
      nx: bestNx,
      ny: bestNy,
      rxW: bestWitnessX - x,
      ryW: bestWitnessY - y,
    };
  }

  let bestD2 = Number.POSITIVE_INFINITY;
  let cRx = x;
  let cRy = y;
  let cBx = bCx;
  let cBy = bCy;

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
 * Half the Euclidean diameter of the robot footprint polygon: a universal lower bound
 * on the radius of any enclosing circle at any pose.
 */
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
  const rInscribed = footprintInscribedRadius(model.vertices);
  const reqClear = rInscribed + Math.max(0, clearanceMarginM) - 1e-6;
  for (let s = 0; s < polylines.length; s += 1) {
    const lim = segShapeLimit[s];
    if (lim === null || !Number.isFinite(lim)) continue;
    const effLim = lim === 0 ? 5e-4 : lim;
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
      const clr = rotatedFootprintBoxClearance(x, y, h, verts, obs);
      if (clr.clearanceM < -1e-6) return { obstacle: obs.name, tooTall: obs.tooTall };
    }
    return null;
  };

  for (let w = 0; w < pathDoc.waypoints.length; w += 1) {
    if (freePositions.has(w)) continue;
    const wp = pathDoc.waypoints[w];
    const sem = waypointHeadingSemantics(wp, w, laws);
    const fixedH = sem.arrival || (w === 0 && Boolean(wp.turnInPlace));
    if (fixedH) {
      const hit = checkFixedPose(wp.x, wp.y, (wp.theta * Math.PI) / 180 + rev);
      if (hit) return { waypoint: w, ...hit };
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
      const bx = samples[i + 1].x;
      const by = samples[i + 1].y;
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / l2)) : 0;
      const px = ax + t * dx;
      const py = ay + t * dy;
      const d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
      if (d2 < bestD2) {
        bestD2 = d2;
        const cross = dx * (cy - ay) - dy * (cx - ax);
        bestSign = cross >= 0 ? -1 : 1;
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
): { clearanceM: number; obsIdx: number; isWall: boolean } {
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
    // Sound conservative lower bound: exact Euclidean distance >= hypot(bdx, bdy) - radius
    if (Math.hypot(bdx, bdy) - obstacleModel.radius >= best) continue;
    const c = rotatedFootprintBoxClearance(x, y, h, verts, obs).clearanceM;
    if (c < best) {
      best = c;
      bestObsIdx = oi;
      bestIsWall = false;
    }
  }
  return { clearanceM: best, obsIdx: bestObsIdx, isWall: bestIsWall };
}

/**
 * Exact 1-Lipschitz continuous Euclidean clearance certifier on an exported linear chord [a, b]
 * (including stationary turns and jiggle strokes), reporting worst collision witness `(worstU, worstObsIdx)`.
 */
export function certifyEuclideanClearanceSweepLinear(
  a: Pick<TrajectorySample, "x" | "y" | "headingRad">,
  b: Pick<TrajectorySample, "x" | "y" | "headingRad">,
  obstacleModel: ObstacleModel,
  minClearanceM: number,
  budget: { remaining: number },
): ClearanceSweepOutcome {
  const cA = evalPoseMinClearanceWithWitness(a.x, a.y, a.headingRad, obstacleModel);
  if (cA.clearanceM < minClearanceM) {
    return { status: "collision", minClearanceM: cA.clearanceM, worstU: 0, worstObsIdx: cA.obsIdx, worstIsWall: cA.isWall };
  }
  const cB = evalPoseMinClearanceWithWitness(b.x, b.y, b.headingRad, obstacleModel);
  if (cB.clearanceM < minClearanceM) {
    return { status: "collision", minClearanceM: cB.clearanceM, worstU: 1, worstObsIdx: cB.obsIdx, worstIsWall: cB.isWall };
  }
  const dh = wrapRadians(b.headingRad - a.headingRad);
  const chordLen = Math.hypot(b.x - a.x, b.y - a.y);
  const R = obstacleModel.radius;
  const dTotal = chordLen + R * Math.abs(dh);
  let minSeen = Math.min(cA.clearanceM, cB.clearanceM);

  const stack: [number, number][] = [[0, 1]];
  while (stack.length > 0) {
    if (budget.remaining <= 0) {
      return { status: "inconclusive", minClearanceM: minSeen };
    }
    budget.remaining -= 1;
    const [u0, u1] = stack.pop()!;
    const um = 0.5 * (u0 + u1);
    const xm = a.x + (b.x - a.x) * um;
    const ym = a.y + (b.y - a.y) * um;
    const hm = a.headingRad + dh * um;
    const cm = evalPoseMinClearanceWithWitness(xm, ym, hm, obstacleModel);
    if (cm.clearanceM < minSeen) minSeen = cm.clearanceM;
    if (cm.clearanceM < minClearanceM) {
      return { status: "collision", minClearanceM: cm.clearanceM, worstU: um, worstObsIdx: cm.obsIdx, worstIsWall: cm.isWall };
    }
    const halfSpan = 0.5 * (u1 - u0) * dTotal;
    if (cm.clearanceM - halfSpan >= minClearanceM) continue;
    if (u1 - u0 <= 1e-5) {
      return { status: "inconclusive", minClearanceM: minSeen };
    }
    stack.push([u0, um], [um, u1]);
  }
  return { status: "clear", minClearanceM: minSeen };
}

/**
 * Exact 1-Lipschitz continuous Euclidean clearance certifier on a C1 quadratic collocation interval [a, b],
 * reporting worst collision witness `(worstU, worstObsIdx)` for reactive swept-obstacle witness pinning.
 */
export function certifyEuclideanClearanceSweepQuad(
  a: GenerateSample,
  b: GenerateSample,
  obstacleModel: ObstacleModel,
  minClearanceM: number,
  budget: { remaining: number },
): ClearanceSweepOutcome {
  const dt = b.t - a.t;
  const cA = evalPoseMinClearanceWithWitness(a.x, a.y, a.h, obstacleModel);
  if (cA.clearanceM < minClearanceM) {
    return { status: "collision", minClearanceM: cA.clearanceM, worstU: 0, worstObsIdx: cA.obsIdx, worstIsWall: cA.isWall };
  }
  const cB = evalPoseMinClearanceWithWitness(b.x, b.y, b.h, obstacleModel);
  if (cB.clearanceM < minClearanceM) {
    return { status: "collision", minClearanceM: cB.clearanceM, worstU: 1, worstObsIdx: cB.obsIdx, worstIsWall: cB.isWall };
  }
  if (dt <= 1e-12) {
    return { status: "clear", minClearanceM: Math.min(cA.clearanceM, cB.clearanceM) };
  }
  const ax = (b.vx - a.vx) / dt;
  const ay = (b.vy - a.vy) / dt;
  const al = (b.omega - a.omega) / dt;
  const R = obstacleModel.radius;
  let minSeen = Math.min(cA.clearanceM, cB.clearanceM);

  const stack: [number, number][] = [[0, 1]];
  while (stack.length > 0) {
    if (budget.remaining <= 0) {
      return { status: "inconclusive", minClearanceM: minSeen };
    }
    budget.remaining -= 1;
    const [u0, u1] = stack.pop()!;
    const um = 0.5 * (u0 + u1);
    const tau0 = u0 * dt;
    const tau1 = u1 * dt;
    const tauM = um * dt;
    const hSub = tau1 - tau0;
    const xm = a.x + a.vx * tauM + 0.5 * ax * tauM * tauM;
    const ym = a.y + a.vy * tauM + 0.5 * ay * tauM * tauM;
    const hm = a.h + a.omega * tauM + 0.5 * al * tauM * tauM;
    const cm = evalPoseMinClearanceWithWitness(xm, ym, hm, obstacleModel);
    if (cm.clearanceM < minSeen) minSeen = cm.clearanceM;
    if (cm.clearanceM < minClearanceM) {
      return { status: "collision", minClearanceM: cm.clearanceM, worstU: um, worstObsIdx: cm.obsIdx, worstIsWall: cm.isWall };
    }
    const vMaxSub = Math.max(
      Math.hypot(a.vx + ax * tau0, a.vy + ay * tau0),
      Math.hypot(a.vx + ax * tau1, a.vy + ay * tau1),
    );
    const wMaxSub = Math.max(Math.abs(a.omega + al * tau0), Math.abs(a.omega + al * tau1));
    const halfDisp = (vMaxSub + R * wMaxSub) * (0.5 * hSub);
    if (cm.clearanceM - halfDisp >= minClearanceM) continue;
    if (u1 - u0 <= 1e-5) {
      return { status: "inconclusive", minClearanceM: minSeen };
    }
    stack.push([u0, um], [um, u1]);
  }
  return { status: "clear", minClearanceM: minSeen };
}
