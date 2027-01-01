import { FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../../math/fieldBounds";
import { movingTurnDelta, wrapRadians } from "../../math/angles";
import type { ControlPoint, PathDoc, RobotConfig, TrajectorySample } from "../../types";
import { planPath } from "../planPath";
import { segmentHeadingLaws, spansOverLookAtPoint } from "../headingTransitions";
import { routeSafetyIssue, routeSweepStatus } from "../routeSafety";
import { validateOptimizedTrajectory } from "../trajectoryValidation";
import { certifyGeneratedTrajectory } from "./certify";
import { condense5x5, solveBorderedBanded } from "./linearAlgebra";
import {
  buildHomotopySeeds,
  buildObstacleModel,
  findBlockedWaypoint,
  findProvenBlockedShapeSegment,
  rotatedFootprintBoxClearance,
  type ObstacleModel,
} from "./obstacles";
import { resolvePhysics, type ResolvedPhysics } from "./physics";
import { buildDrawnPolylines, closestOnPolyline, type DrawnSegmentPolyline } from "./shapeTube";
import type {
  GenerateAimRule,
  GeneratePointRule,
  GeneratePrototypeInput,
  GeneratePrototypeResult,
} from "./types";

const DEG = Math.PI / 180;
const LOOK_AT_DEFAULT_TOL_RAD = 2.0 * DEG;

interface SeedPoint {
  t: number;
  x: number;
  y: number;
  h: number;
  vx: number;
  vy: number;
  omega: number;
}

function samplesFromBordeaux(samples: readonly TrajectorySample[]): SeedPoint[] {
  const n = samples.length;
  const out: SeedPoint[] = [];
  for (let i = 0; i < n; i += 1) {
    const s = samples[i];
    let a = Math.max(0, i - 1);
    let b = Math.min(n - 1, i + 1);
    while (a > 0 && Math.hypot(s.x - samples[a].x, s.y - samples[a].y) < 1e-9) a -= 1;
    while (b < n - 1 && Math.hypot(samples[b].x - s.x, samples[b].y - s.y) < 1e-9) b += 1;
    const dx = samples[b].x - samples[a].x;
    const dy = samples[b].y - samples[a].y;
    const dir = Math.hypot(dx, dy) > 1e-12 ? Math.atan2(dy, dx) : s.headingRad;
    out.push({
      t: s.t,
      x: s.x,
      y: s.y,
      h: s.headingRad,
      vx: s.velocityMps * Math.cos(dir),
      vy: s.velocityMps * Math.sin(dir),
      omega: s.angularVelocityRadps,
    });
  }
  return out;
}

function interpSeedAt(samples: readonly SeedPoint[], tQuery: number): SeedPoint {
  if (tQuery <= samples[0].t) return samples[0];
  const last = samples[samples.length - 1];
  if (tQuery >= last.t) return last;
  let lo = 1;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= tQuery) lo = mid + 1;
    else hi = mid;
  }
  const a = samples[lo - 1];
  const b = samples[lo];
  const u = (tQuery - a.t) / Math.max(1e-9, b.t - a.t);
  return {
    t: tQuery,
    x: a.x + (b.x - a.x) * u,
    y: a.y + (b.y - a.y) * u,
    h: a.h + wrapRadians(b.h - a.h) * u,
    vx: a.vx + (b.vx - a.vx) * u,
    vy: a.vy + (b.vy - a.vy) * u,
    omega: a.omega + (b.omega - a.omega) * u,
  };
}

/** Sample a polyline chain uniformly by arc length at u in [0, 1]. */
function sampleChainAt(chain: readonly ControlPoint[], u: number): { x: number; y: number; tx: number; ty: number; len: number } {
  if (chain.length < 2) {
    return { x: chain[0]?.x ?? 0, y: chain[0]?.y ?? 0, tx: 1, ty: 0, len: 0 };
  }
  const cum: number[] = [0];
  for (let i = 1; i < chain.length; i += 1) {
    cum.push(cum[i - 1] + Math.hypot(chain[i].x - chain[i - 1].x, chain[i].y - chain[i - 1].y));
  }
  const total = cum[cum.length - 1];
  if (total <= 1e-9) return { x: chain[0].x, y: chain[0].y, tx: 1, ty: 0, len: 0 };
  const target = Math.max(0, Math.min(total, u * total));
  let idx = 0;
  while (idx < chain.length - 2 && cum[idx + 1] < target) idx += 1;
  const segLen = Math.max(1e-9, cum[idx + 1] - cum[idx]);
  const f = Math.max(0, Math.min(1, (target - cum[idx]) / segLen));
  const a = chain[idx];
  const b = chain[idx + 1];
  return {
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
    tx: (b.x - a.x) / segLen,
    ty: (b.y - a.y) / segLen,
    len: total,
  };
}

interface CoreSolveResult {
  converged: boolean;
  X: Float64Array;
  T: Float64Array;
  Z: Float64Array;
  newtonIters: number;
  maxEq: number;
  maxIneq: number;
}

interface PreparedProblem {
  pathDoc: PathDoc;
  robot: RobotConfig;
  segCount: number;
  intervals: number[];
  wpNode: number[];
  N: number;
  nNodes: number;
  segOf: Int32Array;
  polylines: DrawnSegmentPolyline[];
  segShapeLimit: (number | null)[];
  segMinT: Float64Array;
  pointRules: GeneratePointRule[];
  aimRules: GenerateAimRule[];
  freePositions: Set<number>;
  obstacleModel: ObstacleModel | null;
  clearanceMarginM: number;
  useObstacles: boolean;
  respectRanges: boolean;
}

interface FrechetPin {
  k: number;
  u: number;
  qx: number;
  qy: number;
  effR: number;
}

/** Run the unified direct-collocation Augmented Lagrangian Newton solver for one warm start & physics config. */
function runCoreSolve(
  prob: PreparedProblem,
  phys: ResolvedPhysics,
  seedInit: { X: Float64Array; T: Float64Array; Z?: Float64Array },
  maxOuter = 13,
  frechetPins: readonly FrechetPin[] = [],
): CoreSolveResult {
  const {
    pathDoc, segCount, intervals, wpNode, N, nNodes, segOf,
    polylines, segShapeLimit, pointRules, aimRules, freePositions,
    obstacleModel, clearanceMarginM, useObstacles, respectRanges,
  } = prob;
  const {
    mass, moi, rMod2, modRobot, basis, nFlat, hasLoadTransfer, hasElectrical,
    cxM, cyM, vMax, rawFreeSpeedElec, invFTrac02, invFMotor2,
    fStallLine, fMotorCapElec, invFMotorCapElec2, fBrakeCapElec, aMotorChassis,
    vLim, aLim, aTanPosLim, aTanNegLim, wLim, alphaLim,
    latEdgeThresh, latEdgeWeight, latEdgeARef, jerkWeight, jerkInvAScale2,
    regA, regAlpha, regZ,
  } = phys;
  const { bpFlat } = basis;
  const nX = 6 * nNodes;
  const nZ = 5 * N;
  const hasJerk = jerkWeight > 0;
  const bw = hasJerk ? 17 : 11;
  const stride = bw + 1;

  // Waypoint boundary conditions & heading branches (including cw/ccw)
  const rawWps = pathDoc.waypoints;
  const laws = segmentHeadingLaws(pathDoc, false);
  const segTangent = laws.map((l) => l === "tangent");
  const wps = rawWps.map((w, idx) => ({
    x: w.x,
    y: w.y,
    h: w.theta * DEG,
    rotDir: w.rotationDirection,
    fixPos: !freePositions.has(idx),
    fixHeading: (idx === 0 && !(segTangent[0] && w.thetaOn === false))
      || (idx === rawWps.length - 1 && !(segTangent[segCount - 1] && w.thetaOn === false))
      || Boolean(w.thetaOn),
    stop: idx === 0 || idx === rawWps.length - 1 || Boolean(w.stop),
  }));

  // Respect startVel / goalVel only when the endpoint is not explicitly stopped
  const startVelReq = rawWps[0].stop ? 0 : Math.max(0, pathDoc.startVel || 0);
  const goalVelReq = rawWps[rawWps.length - 1].stop ? 0 : Math.max(0, pathDoc.goalVel || 0);
  if (startVelReq > 1e-4) wps[0].stop = false;
  if (goalVelReq > 1e-4) wps[wps.length - 1].stop = false;

  const fixed = new Uint8Array(nX);
  const wpHead = new Float64Array(wps.length);
  wpHead[0] = wps[0].h;
  for (let w = 1; w < wps.length; w += 1) {
    wpHead[w] = wpHead[w - 1] + movingTurnDelta(wpHead[w - 1], wps[w].h, wps[w].rotDir);
  }
  for (let w = 0; w < wps.length; w += 1) {
    const k = wpNode[w];
    if (wps[w].fixPos) {
      fixed[6 * k] = 1;
      fixed[6 * k + 1] = 1;
    }
    if (wps[w].fixHeading) fixed[6 * k + 2] = 1;
    if (wps[w].stop) {
      fixed[6 * k + 3] = 1;
      fixed[6 * k + 4] = 1;
      fixed[6 * k + 5] = 1;
    }
  }

  // Rotation targets mapped to collocation nodes
  const targetFixedH = new Map<number, number>();
  if (Array.isArray(pathDoc.targets) && pathDoc.targets.length > 0) {
    const totalLen = polylines.reduce((acc, p) => acc + (p.points[p.points.length - 1].s - p.points[0].s), 0);
    const segStarts: number[] = [];
    let accS = 0;
    for (let s = 0; s < segCount; s += 1) {
      segStarts.push(accS);
      accS += polylines[s].points[polylines[s].points.length - 1].s - polylines[s].points[0].s;
    }
    for (const tgt of pathDoc.targets) {
      let nodeIdx = -1;
      if (tgt.anchor === "wp" && tgt.w !== undefined) {
        const s = Math.max(0, Math.min(segCount - 1, Math.floor(tgt.w)));
        const frac = Math.max(0, Math.min(1, tgt.t ?? 0));
        nodeIdx = wpNode[s] + Math.round(frac * intervals[s]);
      } else {
        const sTarget = tgt.anchor === "dist" && tgt.d !== undefined ? tgt.d : tgt.f * totalLen;
        for (let s = 0; s < segCount; s += 1) {
          const sLen = polylines[s].points[polylines[s].points.length - 1].s - polylines[s].points[0].s;
          if (sTarget <= segStarts[s] + sLen + 1e-6 || s === segCount - 1) {
            const frac = sLen > 1e-9 ? Math.max(0, Math.min(1, (sTarget - segStarts[s]) / sLen)) : 0;
            nodeIdx = wpNode[s] + Math.round(frac * intervals[s]);
            break;
          }
        }
      }
      if (nodeIdx > 0 && nodeIdx < N && !fixed[6 * nodeIdx + 2]) {
        const prevH = seedInit.X[6 * nodeIdx + 2];
        const targetH = prevH + movingTurnDelta(prevH, tgt.deg * DEG, tgt.rotationDirection);
        targetFixedH.set(nodeIdx, targetH);
        fixed[6 * nodeIdx + 2] = 1;
      }
    }
  }

  // Per-node and per-interval limits (applying path.ranges speed zones if enabled)
  const nodeVLim = new Float64Array(nNodes).fill(vLim);
  const nodeWLim = new Float64Array(nNodes).fill(wLim);
  const intATanPos = new Float64Array(N).fill(aTanPosLim);
  const intATanNeg = new Float64Array(N).fill(aTanNegLim);
  const intAlphaLim = new Float64Array(N).fill(alphaLim);

  if (respectRanges && Array.isArray(pathDoc.ranges) && pathDoc.ranges.length > 0 && phys.physicsMode === "bordeaux") {
    const totalLen = Math.max(1e-9, polylines.reduce((acc, p) => acc + (p.points[p.points.length - 1].s - p.points[0].s), 0));
    const nodeFrac = new Float64Array(nNodes);
    let accS = 0;
    for (let s = 0; s < segCount; s += 1) {
      const sLen = polylines[s].points[polylines[s].points.length - 1].s - polylines[s].points[0].s;
      for (let j = 0; j <= intervals[s]; j += 1) {
        const k = wpNode[s] + j;
        nodeFrac[k] = (accS + (sLen * j) / intervals[s]) / totalLen;
      }
      accS += sLen;
    }
    for (const rg of pathDoc.ranges) {
      let kStart = 0;
      let kEnd = N;
      if (rg.anchor === "wp" && rg.w0 !== undefined && rg.w1 !== undefined) {
        const s0 = Math.max(0, Math.min(segCount - 1, rg.w0));
        const s1 = Math.max(0, Math.min(segCount - 1, rg.w1));
        kStart = wpNode[s0] + Math.round((rg.t0 ?? 0) * intervals[s0]);
        kEnd = wpNode[s1] + Math.round((rg.t1 ?? 1) * intervals[s1]);
      } else {
        const f0 = rg.anchor === "dist" && rg.d0 !== undefined ? rg.d0 / totalLen : rg.f0;
        const f1 = rg.anchor === "dist" && rg.d1 !== undefined ? rg.d1 / totalLen : rg.f1;
        kStart = 0;
        while (kStart < N && nodeFrac[kStart] < f0 - 1e-6) kStart += 1;
        kEnd = N;
        while (kEnd > kStart && nodeFrac[kEnd] > f1 + 1e-6) kEnd -= 1;
      }
      for (let k = kStart; k <= kEnd; k += 1) {
        if (rg.maxVel !== undefined) nodeVLim[k] = Math.min(nodeVLim[k], rg.maxVel * 0.995);
        if (rg.maxAngVel !== undefined) nodeWLim[k] = Math.min(nodeWLim[k], rg.maxAngVel * DEG * 0.992);
      }
      for (let k = kStart; k < kEnd; k += 1) {
        if (rg.maxAccel !== undefined) intATanPos[k] = Math.min(intATanPos[k], rg.maxAccel * 0.985);
        if (rg.maxDecel !== undefined) intATanNeg[k] = Math.min(intATanNeg[k], rg.maxDecel * 0.985);
        if (rg.maxAngAccel !== undefined) intAlphaLim[k] = Math.min(intAlphaLim[k], rg.maxAngAccel * DEG * 0.94);
      }
    }
  }

  // Copy working state from seed and enforce exact boundary conditions
  const X = new Float64Array(seedInit.X);
  const T = new Float64Array(seedInit.T);
  const Z = seedInit.Z ? new Float64Array(seedInit.Z) : new Float64Array(nZ);

  for (let w = 0; w < wps.length; w += 1) {
    const k = wpNode[w];
    if (wps[w].fixPos) {
      X[6 * k] = wps[w].x;
      X[6 * k + 1] = wps[w].y;
    }
    if (wps[w].fixHeading) {
      X[6 * k + 2] = w === 0
        ? wpHead[0]
        : X[6 * (k - 1) + 2] + movingTurnDelta(X[6 * (k - 1) + 2], wps[w].h, wps[w].rotDir);
    }
    if (wps[w].stop) {
      X[6 * k + 3] = 0;
      X[6 * k + 4] = 0;
      X[6 * k + 5] = 0;
    }
  }
  for (const [k, th] of targetFixedH.entries()) X[6 * k + 2] = th;
  // On tangent-heading segments, initialize unfixed interior headings along the seed's travel tangent
  for (let s = 0; s < segCount; s += 1) {
    if (!segTangent[s]) continue;
    for (let k = wpNode[s]; k <= wpNode[s + 1]; k += 1) {
      if (fixed[6 * k + 2]) continue;
      let dx = X[6 * k + 3], dy = X[6 * k + 4];
      if (Math.hypot(dx, dy) < 1e-3) {
        if (k < N) { dx = X[6 * (k + 1)] - X[6 * k]; dy = X[6 * (k + 1) + 1] - X[6 * k + 1]; }
        else if (k > 0) { dx = X[6 * k] - X[6 * (k - 1)]; dy = X[6 * k + 1] - X[6 * (k - 1) + 1]; }
      }
      if (Math.hypot(dx, dy) > 1e-6) {
        const ref = k > 0 ? X[6 * (k - 1) + 2] : wpHead[0];
        X[6 * k + 2] = ref + wrapRadians(Math.atan2(dy, dx) - ref);
      }
    }
  }

  // Enforce non-zero startVel / goalVel along drawn departure/arrival tangent
  const startTan = polylines[0].points[0];
  const lastPoly = polylines[segCount - 1].points;
  const endTan = lastPoly[lastPoly.length - 1];
  if (startVelReq > 1e-4) {
    X[3] = startVelReq * startTan.tx;
    X[4] = startVelReq * startTan.ty;
    X[5] = 0;
    fixed[3] = 1; fixed[4] = 1;
  }
  if (goalVelReq > 1e-4) {
    const bN = 6 * N;
    X[bN + 3] = goalVelReq * endTan.tx;
    X[bN + 4] = goalVelReq * endTan.ty;
    X[bN + 5] = 0;
    fixed[bN + 3] = 1; fixed[bN + 4] = 1;
  }

  // Shape tube setup (spend numerical tolerance strictly INSIDE requested budget)
  const hasAnyShape = segShapeLimit.some((d) => d !== null && Number.isFinite(d));
  const segEffR = segShapeLimit.map((d, sIdx) => {
    if (d === null || !Number.isFinite(d)) return null;
    if (d === 0) return 0;
    const epsC = polylines[sIdx]?.epsCurveM ?? 0;
    const sagPad = Math.min(0.007, 0.14 * d) + epsC;
    return Math.max(0.0005, d - sagPad);
  });
  const nodeProjX = new Float64Array(nNodes);
  const nodeProjY = new Float64Array(nNodes);
  const nodeProjNx = new Float64Array(nNodes);
  const nodeProjNy = new Float64Array(nNodes);
  const nodeProjEnd = new Uint8Array(nNodes);
  const nodePolyIdx = new Int32Array(nNodes);
  const midProjX = new Float64Array(3 * N);
  const midProjY = new Float64Array(3 * N);
  const midProjNx = new Float64Array(3 * N);
  const midProjNy = new Float64Array(3 * N);
  const midProjEnd = new Uint8Array(3 * N);
  const shapeSubW: readonly [number, number, number][] = [
    [0.75, 0.25, 0.09375],
    [0.5, 0.5, 0.125],
    [0.25, 0.75, 0.09375],
  ];
  const nodeSeg = new Int32Array(nNodes);
  for (let s = 0; s < segCount; s += 1) {
    const polyLen = polylines[s].points.length;
    const m = intervals[s];
    for (let j = 0; j <= m; j += 1) {
      const k = wpNode[s] + j;
      nodeSeg[k] = s;
      nodePolyIdx[k] = Math.round(((polyLen - 1) * j) / m);
    }
  }

  // Ordered monotone projection: each node stays inside [prevNodeIdx, nextNodeIdx] and a bounded
  // local reassignment window so self-crossing curves cannot skip a loop or jump branches.
  const updateShapeProjections = (curX: Float64Array, curT: Float64Array) => {
    if (!hasAnyShape) return;
    for (let s = 0; s < segCount; s += 1) {
      if (segEffR[s] === null) continue;
      const poly = polylines[s].points;
      const lastIdx = poly.length - 1;
      const k0 = wpNode[s];
      const k1 = wpNode[s + 1];
      const dt = curT[s] / intervals[s];
      const localWin = Math.max(10, Math.ceil((3.5 * poly.length) / intervals[s]));

      nodePolyIdx[k0] = 0;
      nodeProjX[k0] = poly[0].x;
      nodeProjY[k0] = poly[0].y;
      nodeProjNx[k0] = poly[0].nx;
      nodeProjNy[k0] = poly[0].ny;
      nodeProjEnd[k0] = 1;

      nodePolyIdx[k1] = lastIdx;
      nodeProjX[k1] = poly[lastIdx].x;
      nodeProjY[k1] = poly[lastIdx].y;
      nodeProjNx[k1] = poly[lastIdx].nx;
      nodeProjNy[k1] = poly[lastIdx].ny;
      nodeProjEnd[k1] = 1;

      for (let k = k0 + 1; k < k1; k += 1) {
        const lo = Math.max(nodePolyIdx[k - 1], nodePolyIdx[k] - localWin);
        const hi = Math.min(nodePolyIdx[k + 1], nodePolyIdx[k] + localWin);
        const cl = closestOnPolyline(poly, curX[6 * k], curX[6 * k + 1], lo, hi);
        nodePolyIdx[k] = cl.idx;
        nodeProjX[k] = cl.x;
        nodeProjY[k] = cl.y;
        nodeProjNx[k] = cl.nx;
        nodeProjNy[k] = cl.ny;
        nodeProjEnd[k] = (cl.idx === 0 && Math.hypot(cl.x - poly[0].x, cl.y - poly[0].y) < 1e-9)
          || (cl.idx >= lastIdx - 1 && Math.hypot(cl.x - poly[lastIdx].x, cl.y - poly[lastIdx].y) < 1e-9) ? 1 : 0;
      }
      for (let k = k0; k < k1; k += 1) {
        const b0 = 6 * k;
        const b1 = 6 * (k + 1);
        const loM = nodePolyIdx[k];
        const hiM = Math.max(loM, nodePolyIdx[k + 1]);
        for (let q = 0; q < 3; q += 1) {
          const [w0q, w1q, wvq] = shapeSubW[q];
          const mx = w0q * curX[b0] + w1q * curX[b1] + wvq * dt * (curX[b0 + 3] - curX[b1 + 3]);
          const my = w0q * curX[b0 + 1] + w1q * curX[b1 + 1] + wvq * dt * (curX[b0 + 4] - curX[b1 + 4]);
          const cl = closestOnPolyline(poly, mx, my, loM, hiM);
          const slot = 3 * k + q;
          midProjX[slot] = cl.x;
          midProjY[slot] = cl.y;
          midProjNx[slot] = cl.nx;
          midProjNy[slot] = cl.ny;
          midProjEnd[slot] = (cl.idx === 0 && Math.hypot(cl.x - poly[0].x, cl.y - poly[0].y) < 1e-9)
            || (cl.idx >= lastIdx - 1 && Math.hypot(cl.x - poly[lastIdx].x, cl.y - poly[lastIdx].y) < 1e-9) ? 1 : 0;
        }
      }
    }
  };
  updateShapeProjections(X, T);

  // Pre-expand pointRules (exact full-rank coordinate equalities for 0-radius; tight ball for >0), aimRules, and tangent nodes
  interface ExactPointEq {
    k: number;
    rx: number;
    ry: number;
    tx: number;
    ty: number;
  }
  interface NodePointConstraint {
    k: number;
    rx: number;
    ry: number;
    tx: number;
    ty: number;
    invR2: number;
  }
  interface MidPointConstraint {
    k: number;
    rx: number;
    ry: number;
    tx: number;
    ty: number;
    invR2: number;
  }
  const exactPointEqs: ExactPointEq[] = [];
  const nodePointCons: NodePointConstraint[] = [];
  const midPointCons: MidPointConstraint[] = [];
  for (const pr of pointRules) {
    const k0 = wpNode[pr.startWaypoint];
    const k1 = wpNode[pr.endWaypoint ?? pr.startWaypoint];
    const isExact = pr.maxRadiusM <= 0;
    if (isExact) {
      for (let k = k0; k <= k1; k += 1) {
        exactPointEqs.push({ k, rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y });
      }
    } else {
      const rEff = Math.max(1e-6, pr.maxRadiusM - Math.min(0.003, 0.08 * pr.maxRadiusM));
      const invR2 = 1 / (rEff * rEff);
      for (let k = k0; k <= k1; k += 1) {
        nodePointCons.push({ k, rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y, invR2 });
      }
      for (let k = k0; k < k1; k += 1) {
        midPointCons.push({ k, rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y, invR2 });
      }
    }
  }

  // Exact Bordeaux over-point detection (0.05 m trigger -> 0.20 m turn-past relaxation) per aim rule
  interface NodeAimConstraint {
    k: number;
    rx: number;
    ry: number;
    yawOff: number;
    tx: number;
    ty: number;
    sinTol: number;
    cosTol: number;
  }
  const nodeAimCons: NodeAimConstraint[] = [];
  const midAimCons: NodeAimConstraint[] = [];
  for (const ar of aimRules) {
    const k0 = wpNode[ar.startWaypoint];
    const k1 = wpNode[ar.endWaypoint];
    const rx = ar.partOffsetM?.x ?? 0;
    const ry = ar.partOffsetM?.y ?? 0;
    const tol = Math.max(0.5 * DEG, ar.toleranceRad ?? LOOK_AT_DEFAULT_TOL_RAD);
    const tolEff = Math.max(0.35 * DEG, 0.78 * tol);
    const seedPartPts: ControlPoint[] = [];
    for (let k = 0; k < nNodes; k += 1) {
      const b = 6 * k;
      const h = seedInit.X[b + 2];
      seedPartPts.push({
        x: seedInit.X[b] + Math.cos(h) * rx - Math.sin(h) * ry,
        y: seedInit.X[b + 1] + Math.sin(h) * rx + Math.cos(h) * ry,
      });
    }
    const overSpans = spansOverLookAtPoint(seedPartPts, k0, k1, ar.targetM);
    const inOver = (idx: number) => overSpans.some((sp) => idx > sp.before && idx < sp.after);
    const baseAc = {
      rx,
      ry,
      yawOff: ar.yawOffsetRad ?? 0,
      tx: ar.targetM.x,
      ty: ar.targetM.y,
      sinTol: Math.sin(tolEff),
      cosTol: Math.cos(tolEff),
    };
    for (let k = k0; k <= k1; k += 1) {
      if (inOver(k)) continue;
      nodeAimCons.push({ k, ...baseAc });
    }
    for (let k = k0; k < k1; k += 1) {
      if (inOver(k) || inOver(k + 1)) continue;
      midAimCons.push({ k, ...baseAc });
    }
  }

  const tangentNodes: number[] = [];
  for (let s = 0; s < segCount; s += 1) {
    if (!segTangent[s]) continue;
    // Include endpoints if their heading is not explicitly fixed (e.g., tangent heading at a part-placed endpoint)
    for (let k = wpNode[s]; k <= wpNode[s + 1]; k += 1) {
      if (!fixed[6 * k + 2] && !tangentNodes.includes(k)) tangentNodes.push(k);
    }
  }

  // Multiplier allocations
  const lamEq = new Float64Array(3 * N);
  const lamShapeNode = new Float64Array(nNodes);
  const lamShapeMid = new Float64Array(N);
  const lamExactPt = new Float64Array(2 * exactPointEqs.length);
  const lamTangent = new Float64Array(tangentNodes.length);

  const nObs = useObstacles && obstacleModel ? obstacleModel.obstacles.length : 0;
  const nVerts = useObstacles && obstacleModel ? obstacleModel.vertices.length : 0;

  const offMod = 0;
  const offForce = offMod + 4 * nNodes;
  const offForce1 = offForce + (hasLoadTransfer ? 4 * N : 0);
  const offMotorCap = offForce1 + 4 * N;
  const offLift = offMotorCap + (!hasElectrical ? (hasLoadTransfer ? 8 * N : 4 * N) : 0);
  const offElec = offLift + (hasLoadTransfer ? 12 * N : 0);
  const offEmf = offElec + (hasElectrical ? 34 * N : 0);
  const offVLim = offEmf + N;
  const offALim = offVLim + nNodes;
  const offATan = offALim + N;
  const offWLim = offATan + 2 * N;
  const offAlphaLim = offWLim + N;
  const offShapeNode = offAlphaLim + N;
  const offShapeMid = offShapeNode + (hasAnyShape ? nNodes : 0);
  const offFrechetPin = offShapeMid + (hasAnyShape ? 3 * N : 0);
  const offPtNode = offFrechetPin + frechetPins.length;
  const offPtMid = offPtNode + nodePointCons.length;
  const offAim = offPtMid + midPointCons.length;
  const offAimMid = offAim + 3 * nodeAimCons.length;
  const offTanDir = offAimMid + 3 * midAimCons.length;
  const offObsNode = offTanDir + tangentNodes.length;
  const offObsMid = offObsNode + (useObstacles ? nNodes * nObs : 0);
  const offWall = offObsMid + (useObstacles ? 3 * N * nObs : 0);
  const nIneq = offWall + (useObstacles ? 4 * nVerts * nNodes : 0);

  const muIneq = new Float64Array(nIneq);
  muIneq.fill(0.04);

  // Sparse Hessian & gradient buffers
  const A = new Float64Array(nX * stride);
  const B = new Float64Array(nX * segCount);
  const Cmat = new Float64Array(segCount * segCount);
  const gX = new Float64Array(nX);
  const gT = new Float64Array(segCount);
  const savedV0 = new Float64Array(5 * N);
  const savedV = new Float64Array(45 * N);
  const savedGz = new Float64Array(5 * N);

  const Jw = new Float64Array(27);
  const Jw0 = new Float64Array(27);
  const Jw1 = new Float64Array(27);
  const Huu = new Float64Array(81);
  const Hzu = new Float64Array(45);
  const Hzz = new Float64Array(25);
  const gu = new Float64Array(9);
  const gz = new Float64Array(5);
  const guM = new Float64Array(9);
  const spA = new Float64Array(4), dxA = new Float64Array(4), dyA = new Float64Array(4);
  const fRollA = new Float64Array(4), dfMvxA = new Float64Array(4), dfMvyA = new Float64Array(4);
  const currA = new Float64Array(4), voltA = new Float64Array(4);
  const guBus = new Float64Array(9), gzBus = new Float64Array(5);
  const gzM = new Float64Array(5);
  const uFx = new Float64Array(9);
  const uFy = new Float64Array(9);
  const v0Tmp = new Float64Array(5);
  const vTmp = new Float64Array(45);
  const uIdx = new Int32Array(8);
  const fVec = new Float64Array(8);
  const fVec0 = new Float64Array(8);
  const fVec1 = new Float64Array(8);

  const addGradHess = (
    idxs: readonly number[],
    vals: readonly number[],
    dtIdx: number,
    dtVal: number,
    wG: number,
    wH: number,
  ) => {
    const m = idxs.length;
    for (let a = 0; a < m; a += 1) {
      const ia = idxs[a];
      if (fixed[ia]) continue;
      const va = vals[a];
      gX[ia] += wG * va;
      const wva = wH * va;
      for (let b = 0; b <= a; b += 1) {
        const ib = idxs[b];
        if (fixed[ib]) continue;
        const row = ia >= ib ? ia : ib;
        const col = ia >= ib ? ib : ia;
        A[row * stride + (row - col)] += wva * vals[b];
      }
      if (dtIdx >= 0 && dtVal !== 0) B[ia * segCount + dtIdx] += wva * dtVal;
    }
    if (dtIdx >= 0 && dtVal !== 0) {
      gT[dtIdx] += wG * dtVal;
      Cmat[dtIdx * segCount + dtIdx] += wH * dtVal * dtVal;
    }
  };

  const addGradHess2T = (
    idxs: readonly number[],
    vals: readonly number[],
    sA: number,
    vA: number,
    sB: number,
    vB: number,
    wG: number,
    wH: number,
  ) => {
    const m = idxs.length;
    for (let a = 0; a < m; a += 1) {
      const ia = idxs[a];
      if (fixed[ia]) continue;
      const va = vals[a];
      gX[ia] += wG * va;
      const wva = wH * va;
      for (let b = 0; b <= a; b += 1) {
        const ib = idxs[b];
        if (fixed[ib]) continue;
        const row = ia >= ib ? ia : ib;
        const col = ia >= ib ? ib : ia;
        A[row * stride + (row - col)] += wva * vals[b];
      }
      if (vA !== 0) B[ia * segCount + sA] += wva * vA;
      if (vB !== 0) B[ia * segCount + sB] += wva * vB;
    }
    if (vA !== 0) {
      gT[sA] += wG * vA;
      Cmat[sA * segCount + sA] += wH * vA * vA;
    }
    if (vB !== 0) {
      gT[sB] += wG * vB;
      Cmat[sB * segCount + sB] += wH * vB * vB;
    }
    if (vA !== 0 && vB !== 0) {
      Cmat[sA * segCount + sB] += wH * vA * vB;
      if (sA !== sB) Cmat[sB * segCount + sA] += wH * vA * vB;
    }
  };

  let rhoEq = 80.0;
  let rhoIneq = 8.0;
  let rhoQuad = 25.0;
  const invVMax2 = 1 / (vMax * vMax);
  const invALim2 = 1 / (aLim * aLim);
  const invObsScale = 1 / 0.25; // normalize obstacle clearance in 25 cm units for smooth conditioning
  const wallMargin = Math.max(0.005, clearanceMarginM);
  const obsMargin = Math.max(0.025, clearanceMarginM + 0.020);
  const effJerkW = jerkWeight * jerkInvAScale2;

  let tmpVal = 0;
  let tmpD1 = 0;
  let tmpD2 = 0;
  const evalIneq = (g: number, mu: number): boolean => {
    if (g <= 0) {
      const z = rhoIneq * g;
      if (z < -28) {
        tmpVal = -mu / rhoIneq;
        tmpD1 = 0;
        tmpD2 = 0;
        return false;
      }
      const e = Math.exp(z);
      tmpVal = (mu / rhoIneq) * (e - 1);
      tmpD1 = mu * e;
      tmpD2 = mu * rhoIneq * e;
      return tmpD1 > 1e-12;
    }
    const k = mu * rhoIneq + rhoQuad;
    tmpVal = mu * g + 0.5 * k * g * g;
    tmpD1 = mu + k * g;
    tmpD2 = k;
    return true;
  };

  const evalAL = (curX: Float64Array, curT: Float64Array, curZ: Float64Array, assemble: boolean) => {
    let obj = 0;
    let maxEq = 0;
    let maxIneq = 0;
    let sumGzV0 = 0;
    if (assemble) {
      A.fill(0);
      B.fill(0);
      Cmat.fill(0);
      gX.fill(0);
      gT.fill(0);
    }

    for (let s = 0; s < segCount; s += 1) {
      obj += curT[s];
      if (assemble) gT[s] += 1.0;
      const tMinS = prob.segMinT[s];
      if (curT[s] < tMinS) {
        const d = tMinS - curT[s];
        obj += 500 * d * d;
        if (assemble) {
          gT[s] -= 1000 * d;
          Cmat[s * segCount + s] += 1000;
        }
      }
    }

    for (let k = 0; k < N; k += 1) {
      const s = segOf[k];
      const invM = 1 / intervals[s];
      const Ts = curT[s];
      const dt = Ts * invM;
      const invDt = 1 / dt;
      const invTs = 1 / Ts;
      const b0 = 6 * k;
      const b1 = 6 * (k + 1);
      const x0 = curX[b0], y0 = curX[b0 + 1], h0 = curX[b0 + 2], vx0 = curX[b0 + 3], vy0 = curX[b0 + 4], w0 = curX[b0 + 5];
      const x1 = curX[b1], y1 = curX[b1 + 1], h1 = curX[b1 + 2], vx1 = curX[b1 + 3], vy1 = curX[b1 + 4], w1 = curX[b1 + 5];

      // Trapezoidal kinematics
      const vxAvg = 0.5 * (vx0 + vx1);
      const vyAvg = 0.5 * (vy0 + vy1);
      const wAvg = 0.5 * (w0 + w1);
      const cx = (x1 - x0) - vxAvg * dt;
      const cy = (y1 - y0) - vyAvg * dt;
      const ch = (h1 - h0) - wAvg * dt;
      maxEq = Math.max(maxEq, Math.abs(cx), Math.abs(cy), Math.abs(ch));
      const eBase = 3 * k;
      const lx = lamEq[eBase], ly = lamEq[eBase + 1], lh = lamEq[eBase + 2];
      obj += lx * cx + 0.5 * rhoEq * cx * cx + ly * cy + 0.5 * rhoEq * cy * cy + lh * ch + 0.5 * rhoEq * ch * ch;
      if (assemble) {
        const halfDt = -0.5 * dt;
        addGradHess([b0, b1, b0 + 3, b1 + 3], [-1, 1, halfDt, halfDt], s, -vxAvg * invM, lx + rhoEq * cx, rhoEq);
        addGradHess([b0 + 1, b1 + 1, b0 + 4, b1 + 4], [-1, 1, halfDt, halfDt], s, -vyAvg * invM, ly + rhoEq * cy, rhoEq);
        addGradHess([b0 + 2, b1 + 2, b0 + 5, b1 + 5], [-1, 1, halfDt, halfDt], s, -wAvg * invM, lh + rhoEq * ch, rhoEq);
      }

      const ax = (vx1 - vx0) * invDt;
      const ay = (vy1 - vy0) * invDt;
      const alpha = (w1 - w0) * invDt;
      obj += 0.5 * regA * (ax * ax + ay * ay) + 0.5 * regAlpha * alpha * alpha;
      if (assemble) {
        addGradHess([b0 + 3, b1 + 3], [-invDt, invDt], s, -ax * invTs, regA * ax, regA);
        addGradHess([b0 + 4, b1 + 4], [-invDt, invDt], s, -ay * invTs, regA * ay, regA);
        addGradHess([b0 + 5, b1 + 5], [-invDt, invDt], s, -alpha * invTs, regAlpha * alpha, regAlpha);
      }

      // Followability Lever A: Lateral-only edge-time penalty
      if (latEdgeWeight > 0) {
        const vAvg2 = vxAvg * vxAvg + vyAvg * vyAvg + 0.04;
        const cross = vxAvg * ay - vyAvg * ax;
        const aLatAbs = Math.sqrt((cross * cross) / vAvg2 + 1e-4);
        const util = aLatAbs / latEdgeARef;
        if (util > latEdgeThresh) {
          const ex = util - latEdgeThresh;
          const wEff = latEdgeWeight * dt;
          obj += 0.5 * wEff * ex * ex;
          if (assemble) {
            const dCross = cross / (vAvg2 * aLatAbs * latEdgeARef);
            const dV2 = -(cross * cross) / (2 * vAvg2 * vAvg2 * aLatAbs * latEdgeARef);
            const dvx0 = dCross * (0.5 * ay + vyAvg * invDt) + dV2 * vxAvg;
            const dvy0 = dCross * (-vxAvg * invDt - 0.5 * ax) + dV2 * vyAvg;
            const dvx1 = dCross * (0.5 * ay - vyAvg * invDt) + dV2 * vxAvg;
            const dvy1 = dCross * (vxAvg * invDt - 0.5 * ax) + dV2 * vyAvg;
            const dTs = dCross * (-cross * invTs);
            addGradHess([b0 + 3, b0 + 4, b1 + 3, b1 + 4], [dvx0, dvy0, dvx1, dvy1], s, dTs, wEff * ex, wEff);
            gT[s] += 0.5 * latEdgeWeight * invM * ex * ex;
          }
        }
      }

      // Followability Lever B: Scale-invariant jerk smoothness (bw = 17)
      // J_k = 0.5 * effJerkW * (||Delta a||^2 / dtAvg), exact gradient includes d(1/dtAvg)/dT (-3*J/T when s === sN)
      if (hasJerk && k < N - 1) {
        const sN = segOf[k + 1];
        const dtN = curT[sN] / intervals[sN];
        const invDtN = 1 / dtN;
        const invTsN = 1 / curT[sN];
        const b2 = 6 * (k + 2);
        const axN = (curX[b2 + 3] - vx1) * invDtN;
        const ayN = (curX[b2 + 4] - vy1) * invDtN;
        const alN = (curX[b2 + 5] - w1) * invDtN;
        const dtAvg = 0.5 * (dt + dtN);
        const invDtAvg = 1 / dtAvg;
        const jx = (axN - ax) * invDtAvg;
        const jy = (ayN - ay) * invDtAvg;
        const ja = (alN - alpha) * invDtAvg;
        const wJ = effJerkW * dtAvg;
        obj += 0.5 * wJ * (jx * jx + jy * jy + rMod2 * ja * ja);
        if (assemble) {
          const c0 = invDt * invDtAvg;
          const c1 = -(invDt + invDtN) * invDtAvg;
          const c2 = invDtN * invDtAvg;
          const tA = (ax - 0.25 * jx * dt) * invTs * invDtAvg;
          const tB = (-axN - 0.25 * jx * dtN) * invTsN * invDtAvg;
          const tAy = (ay - 0.25 * jy * dt) * invTs * invDtAvg;
          const tBy = (-ayN - 0.25 * jy * dtN) * invTsN * invDtAvg;
          const tAa = (alpha - 0.25 * ja * dt) * invTs * invDtAvg;
          const tBa = (-alN - 0.25 * ja * dtN) * invTsN * invDtAvg;
          if (s === sN) {
            addGradHess([b0 + 3, b1 + 3, b2 + 3], [c0, c1, c2], s, tA + tB, wJ * jx, wJ);
            addGradHess([b0 + 4, b1 + 4, b2 + 4], [c0, c1, c2], s, tAy + tBy, wJ * jy, wJ);
            addGradHess([b0 + 5, b1 + 5, b2 + 5], [c0, c1, c2], s, tAa + tBa, wJ * rMod2 * ja, wJ * rMod2);
          } else {
            addGradHess2T([b0 + 3, b1 + 3, b2 + 3], [c0, c1, c2], s, tA, sN, tB, wJ * jx, wJ);
            addGradHess2T([b0 + 4, b1 + 4, b2 + 4], [c0, c1, c2], s, tAy, sN, tBy, wJ * jy, wJ);
            addGradHess2T([b0 + 5, b1 + 5, b2 + 5], [c0, c1, c2], s, tAa, sN, tBa, wJ * rMod2 * ja, wJ * rMod2);
          }
        }
      }

      // 5D wheel-force nullspace allocation
      const hMid = 0.5 * (h0 + h1);
      const co = Math.cos(hMid);
      const sn = Math.sin(hMid);
      const FxR = mass * (co * ax + sn * ay);
      const FyR = mass * (-sn * ax + co * ay);
      const tau = moi * alpha;
      const zOff = 5 * k;
      const z0 = curZ[zOff], z1 = curZ[zOff + 1], z2 = curZ[zOff + 2], z3 = curZ[zOff + 3], z4 = curZ[zOff + 4];
      obj += 0.5 * regZ * (z0 * z0 + z1 * z1 + z2 * z2 + z3 * z3 + z4 * z4);

      for (let r = 0; r < 8; r += 1) {
        const bp = r * 3;
        const np = r * 5;
        fVec[r] = bpFlat[bp] * FxR + bpFlat[bp + 1] * FyR + bpFlat[bp + 2] * tau
          + nFlat[np] * z0 + nFlat[np + 1] * z1 + nFlat[np + 2] * z2 + nFlat[np + 3] * z3 + nFlat[np + 4] * z4;
      }

      const needEp = hasLoadTransfer || hasElectrical;
      let c0 = 0, s0 = 0, c1 = 0, s1 = 0, FxR0 = 0, FyR0 = 0, FxR1 = 0, FyR1 = 0;
      if (needEp) {
        c0 = Math.cos(h0); s0 = Math.sin(h0);
        c1 = Math.cos(h1); s1 = Math.sin(h1);
        FxR0 = mass * (c0 * ax + s0 * ay); FyR0 = mass * (-s0 * ax + c0 * ay);
        FxR1 = mass * (c1 * ax + s1 * ay); FyR1 = mass * (-s1 * ax + c1 * ay);
        for (let r = 0; r < 8; r += 1) {
          const bp = r * 3;
          const np = r * 5;
          const nt = bpFlat[bp + 2] * tau + nFlat[np] * z0 + nFlat[np + 1] * z1 + nFlat[np + 2] * z2 + nFlat[np + 3] * z3 + nFlat[np + 4] * z4;
          fVec0[r] = bpFlat[bp] * FxR0 + bpFlat[bp + 1] * FyR0 + nt;
          fVec1[r] = bpFlat[bp] * FxR1 + bpFlat[bp + 1] * FyR1 + nt;
        }
      }

      let anyActive = false;
      if (assemble) {
        Huu.fill(0); Hzu.fill(0); Hzz.fill(0); gu.fill(0);
        gz[0] = regZ * z0; gz[1] = regZ * z1; gz[2] = regZ * z2; gz[3] = regZ * z3; gz[4] = regZ * z4;
        for (let p = 0; p < 5; p += 1) Hzz[p * 5 + p] = regZ;
        const mcDt = mass * co * invDt, msDt = mass * sn * invDt, iDt = moi * invDt;
        Jw[0] = 0.5 * FyR; Jw[1] = -mcDt; Jw[2] = -msDt; Jw[3] = 0; Jw[4] = 0.5 * FyR; Jw[5] = mcDt; Jw[6] = msDt; Jw[7] = 0; Jw[8] = -FxR * invTs;
        Jw[9] = -0.5 * FxR; Jw[10] = msDt; Jw[11] = -mcDt; Jw[12] = 0; Jw[13] = -0.5 * FxR; Jw[14] = -msDt; Jw[15] = mcDt; Jw[16] = 0; Jw[17] = -FyR * invTs;
        Jw[18] = 0; Jw[19] = 0; Jw[20] = 0; Jw[21] = -iDt; Jw[22] = 0; Jw[23] = 0; Jw[24] = 0; Jw[25] = iDt; Jw[26] = -tau * invTs;
        if (needEp) {
          const mc0Dt = mass * c0 * invDt, ms0Dt = mass * s0 * invDt;
          Jw0[0] = FyR0; Jw0[1] = -mc0Dt; Jw0[2] = -ms0Dt; Jw0[3] = 0; Jw0[4] = 0; Jw0[5] = mc0Dt; Jw0[6] = ms0Dt; Jw0[7] = 0; Jw0[8] = -FxR0 * invTs;
          Jw0[9] = -FxR0; Jw0[10] = ms0Dt; Jw0[11] = -mc0Dt; Jw0[12] = 0; Jw0[13] = 0; Jw0[14] = -ms0Dt; Jw0[15] = mc0Dt; Jw0[16] = 0; Jw0[17] = -FyR0 * invTs;
          Jw0[18] = 0; Jw0[19] = 0; Jw0[20] = 0; Jw0[21] = -iDt; Jw0[22] = 0; Jw0[23] = 0; Jw0[24] = 0; Jw0[25] = iDt; Jw0[26] = -tau * invTs;
          const mc1Dt = mass * c1 * invDt, ms1Dt = mass * s1 * invDt;
          Jw1[0] = 0; Jw1[1] = -mc1Dt; Jw1[2] = -ms1Dt; Jw1[3] = 0; Jw1[4] = FyR1; Jw1[5] = mc1Dt; Jw1[6] = ms1Dt; Jw1[7] = 0; Jw1[8] = -FxR1 * invTs;
          Jw1[9] = 0; Jw1[10] = ms1Dt; Jw1[11] = -mc1Dt; Jw1[12] = 0; Jw1[13] = -FxR1; Jw1[14] = -ms1Dt; Jw1[15] = mc1Dt; Jw1[16] = 0; Jw1[17] = -FyR1 * invTs;
          Jw1[18] = 0; Jw1[19] = 0; Jw1[20] = 0; Jw1[21] = -iDt; Jw1[22] = 0; Jw1[23] = 0; Jw1[24] = 0; Jw1[25] = iDt; Jw1[26] = -tau * invTs;
        }
      }

      const accCircle = (m: number, fx: number, fy: number, invF2: number, dqFx: number, dqFy: number, d1: number, d2: number, JwCur: Float64Array) => {
        const dfx = 2 * fx * invF2;
        const dfy = 2 * fy * invF2;
        const r0 = 2 * m;
        const r1 = r0 + 1;
        const b00 = bpFlat[r0 * 3], b01 = bpFlat[r0 * 3 + 1], b02 = bpFlat[r0 * 3 + 2];
        const b10 = bpFlat[r1 * 3], b11 = bpFlat[r1 * 3 + 1], b12 = bpFlat[r1 * 3 + 2];
        for (let a = 0; a < 9; a += 1) {
          const fxA = b00 * JwCur[a] + b01 * JwCur[9 + a] + b02 * JwCur[18 + a];
          const fyA = b10 * JwCur[a] + b11 * JwCur[9 + a] + b12 * JwCur[18 + a];
          uFx[a] = fxA; uFy[a] = fyA;
          guM[a] = dfx * fxA + dfy * fyA + dqFx * JwCur[a] + dqFy * JwCur[9 + a];
        }
        for (let p = 0; p < 5; p += 1) gzM[p] = dfx * nFlat[r0 * 5 + p] + dfy * nFlat[r1 * 5 + p];
        const c2 = d1 * 2 * invF2;
        for (let a = 0; a < 9; a += 1) {
          const va = guM[a], fxA = uFx[a], fyA = uFy[a];
          gu[a] += d1 * va;
          const rva = d2 * va;
          for (let b = 0; b <= a; b += 1) Huu[a * 9 + b] += rva * guM[b] + c2 * (fxA * uFx[b] + fyA * uFy[b]);
        }
        for (let p = 0; p < 5; p += 1) {
          const vp = gzM[p], np0 = nFlat[r0 * 5 + p], np1 = nFlat[r1 * 5 + p];
          gz[p] += d1 * vp;
          const rvp = d2 * vp;
          for (let a = 0; a < 9; a += 1) Hzu[p * 9 + a] += rvp * guM[a] + c2 * (np0 * uFx[a] + np1 * uFy[a]);
          for (let q = 0; q <= p; q += 1) {
            const h = rvp * gzM[q] + c2 * (np0 * nFlat[r0 * 5 + q] + np1 * nFlat[r1 * 5 + q]);
            Hzz[p * 5 + q] += h;
            if (q !== p) Hzz[q * 5 + p] += h;
          }
        }
      };

      const accLift = (m: number, d1: number, d2: number, JwCur: Float64Array) => {
        for (let a = 0; a < 9; a += 1) guM[a] = cxM[m] * JwCur[a] + cyM[m] * JwCur[9 + a];
        for (let a = 0; a < 9; a += 1) {
          const va = guM[a];
          gu[a] += d1 * va;
          const rva = d2 * va;
          for (let b = 0; b <= a; b += 1) Huu[a * 9 + b] += rva * guM[b];
        }
      };

      const accRoll = (
        m: number, eOff: number, cE: number, sE: number, vxR: number, vyR: number,
        dfx: number, dfy: number, dmvx: number, dmvy: number, d1: number, d2: number, JwCur: Float64Array,
      ) => {
        const r0 = 2 * m, r1 = r0 + 1;
        const b00 = bpFlat[r0 * 3], b01 = bpFlat[r0 * 3 + 1], b02 = bpFlat[r0 * 3 + 2];
        const b10 = bpFlat[r1 * 3], b11 = bpFlat[r1 * 3 + 1], b12 = bpFlat[r1 * 3 + 2];
        for (let a = 0; a < 9; a += 1) {
          const fxA = b00 * JwCur[a] + b01 * JwCur[9 + a] + b02 * JwCur[18 + a];
          const fyA = b10 * JwCur[a] + b11 * JwCur[9 + a] + b12 * JwCur[18 + a];
          guM[a] = dfx * fxA + dfy * fyA;
        }
        guM[eOff + 0] += dmvx * vyR - dmvy * vxR;
        guM[eOff + 1] += dmvx * cE - dmvy * sE;
        guM[eOff + 2] += dmvx * sE + dmvy * cE;
        guM[eOff + 3] += -dmvx * modRobot[m][1] + dmvy * modRobot[m][0];
        for (let p = 0; p < 5; p += 1) gzM[p] = dfx * nFlat[r0 * 5 + p] + dfy * nFlat[r1 * 5 + p];
        for (let a = 0; a < 9; a += 1) {
          const va = guM[a];
          gu[a] += d1 * va;
          const rva = d2 * va;
          for (let b = 0; b <= a; b += 1) Huu[a * 9 + b] += rva * guM[b];
        }
        for (let p = 0; p < 5; p += 1) {
          const vp = gzM[p];
          gz[p] += d1 * vp;
          const rvp = d2 * vp;
          for (let a = 0; a < 9; a += 1) Hzu[p * 9 + a] += rvp * guM[a];
          for (let q = 0; q <= p; q += 1) {
            const h = rvp * gzM[q];
            Hzz[p * 5 + q] += h;
            if (q !== p) Hzz[q * 5 + p] += h;
          }
        }
      };

      const fBase = offForce + 4 * k;
      for (let m = 0; m < 4; m += 1) {
        if (hasLoadTransfer) {
          const fx0 = fVec0[2 * m], fy0 = fVec0[2 * m + 1];
          const qRaw0 = 1.0 - cxM[m] * FxR0 - cyM[m] * FyR0;
          const qEff0 = qRaw0 > 0 ? qRaw0 : 0;
          const g0 = (fx0 * fx0 + fy0 * fy0) * invFTrac02 - qEff0 * qEff0;
          if (g0 > maxIneq) maxIneq = g0;
          if (evalIneq(g0, muIneq[fBase + m])) {
            anyActive = true;
            if (assemble) accCircle(m, fx0, fy0, invFTrac02, qRaw0 > 0 ? 2 * qEff0 * cxM[m] : 0, qRaw0 > 0 ? 2 * qEff0 * cyM[m] : 0, tmpD1, tmpD2, Jw0);
          }
          obj += tmpVal;

          const fx1 = fVec1[2 * m], fy1 = fVec1[2 * m + 1];
          const qRaw1 = 1.0 - cxM[m] * FxR1 - cyM[m] * FyR1;
          const qEff1 = qRaw1 > 0 ? qRaw1 : 0;
          const g1 = (fx1 * fx1 + fy1 * fy1) * invFTrac02 - qEff1 * qEff1;
          if (g1 > maxIneq) maxIneq = g1;
          if (evalIneq(g1, muIneq[offForce1 + 4 * k + m])) {
            anyActive = true;
            if (assemble) accCircle(m, fx1, fy1, invFTrac02, qRaw1 > 0 ? 2 * qEff1 * cxM[m] : 0, qRaw1 > 0 ? 2 * qEff1 * cyM[m] : 0, tmpD1, tmpD2, Jw1);
          }
          obj += tmpVal;

          const liftBase = offLift + 12 * k + 3 * m;
          const gLM = cxM[m] * FxR + cyM[m] * FyR - 0.96; if (gLM > maxIneq) maxIneq = gLM;
          if (evalIneq(gLM, muIneq[liftBase])) { anyActive = true; if (assemble) accLift(m, tmpD1, tmpD2, Jw); } obj += tmpVal;
          const gL0 = cxM[m] * FxR0 + cyM[m] * FyR0 - 0.96; if (gL0 > maxIneq) maxIneq = gL0;
          if (evalIneq(gL0, muIneq[liftBase + 1])) { anyActive = true; if (assemble) accLift(m, tmpD1, tmpD2, Jw0); } obj += tmpVal;
          const gL1 = cxM[m] * FxR1 + cyM[m] * FyR1 - 0.96; if (gL1 > maxIneq) maxIneq = gL1;
          if (evalIneq(gL1, muIneq[liftBase + 2])) { anyActive = true; if (assemble) accLift(m, tmpD1, tmpD2, Jw1); } obj += tmpVal;


        } else {
          const fx = fVec[2 * m], fy = fVec[2 * m + 1];
          const g = (fx * fx + fy * fy) * invFTrac02 - 1.0; if (g > maxIneq) maxIneq = g;
          if (evalIneq(g, muIneq[fBase + m])) { anyActive = true; if (assemble) accCircle(m, fx, fy, invFTrac02, 0, 0, tmpD1, tmpD2, Jw); }
          obj += tmpVal;
        }

        if (!hasElectrical && phys.physicsMode === "bordeaux") {
          const mOff = offMotorCap + (hasLoadTransfer ? 8 : 4) * k + (hasLoadTransfer ? 2 : 1) * m;
          if (hasLoadTransfer) {
            const gm0 = (fVec0[2 * m] ** 2 + fVec0[2 * m + 1] ** 2) * invFMotor2 - 1.0; if (gm0 > maxIneq) maxIneq = gm0;
            if (evalIneq(gm0, muIneq[mOff])) { anyActive = true; if (assemble) accCircle(m, fVec0[2 * m], fVec0[2 * m + 1], invFMotor2, 0, 0, tmpD1, tmpD2, Jw0); } obj += tmpVal;
            const gm1 = (fVec1[2 * m] ** 2 + fVec1[2 * m + 1] ** 2) * invFMotor2 - 1.0; if (gm1 > maxIneq) maxIneq = gm1;
            if (evalIneq(gm1, muIneq[mOff + 1])) { anyActive = true; if (assemble) accCircle(m, fVec1[2 * m], fVec1[2 * m + 1], invFMotor2, 0, 0, tmpD1, tmpD2, Jw1); } obj += tmpVal;
          } else {
            const gm = (fVec[2 * m] ** 2 + fVec[2 * m + 1] ** 2) * invFMotor2 - 1.0; if (gm > maxIneq) maxIneq = gm;
            if (evalIneq(gm, muIneq[mOff])) { anyActive = true; if (assemble) accCircle(m, fVec[2 * m], fVec[2 * m + 1], invFMotor2, 0, 0, tmpD1, tmpD2, Jw); } obj += tmpVal;
          }
        }
      }

      if (hasElectrical) {
        const isStop0 = Boolean(fixed[b0 + 3] && fixed[b0 + 4] && fixed[b0 + 5] && vx0 === 0 && vy0 === 0 && w0 === 0);
        const isStop1 = Boolean(fixed[b1 + 3] && fixed[b1 + 4] && fixed[b1 + 5] && vx1 === 0 && vy1 === 0 && w1 === 0);
        const vxR0 = c0 * vx0 + s0 * vy0, vyR0 = -s0 * vx0 + c0 * vy0;
        const vxR1 = c1 * vx1 + s1 * vy1, vyR1 = -s1 * vx1 + c1 * vy1;
        const bus = phys.busModel;

        const accBusConstraint = (
          eOff: number, cE: number, sE: number, vxRE: number, vyRE: number,
          JwE: Float64Array, selfM: number, kSag: number, d1: number, d2: number,
        ) => {
          guBus.fill(0);
          gzBus.fill(0);
          for (let j = 0; j < 4; j += 1) {
            let dF = 0;
            let dSp = 0;
            if (j === selfM) {
              dF += (bus!.rW * bus!.cF) / bus!.vUnloaded;
              dSp += bus!.cSp / bus!.vUnloaded;
            }
            if (voltA[j] * currA[j] > 0) {
              dF += kSag * bus!.perContact * bus!.cF * (voltA[j] + bus!.rW * currA[j]);
              dSp += kSag * bus!.perContact * bus!.cSp * currA[j];
            }
            if (dF === 0 && dSp === 0) continue;
            const dfx = dF * dxA[j];
            const dfy = dF * dyA[j];
            const dmvx = dF * dfMvxA[j] + dSp * dxA[j];
            const dmvy = dF * dfMvyA[j] + dSp * dyA[j];
            const r0 = 2 * j, r1 = r0 + 1;
            const b00 = bpFlat[r0 * 3], b01 = bpFlat[r0 * 3 + 1], b02 = bpFlat[r0 * 3 + 2];
            const b10 = bpFlat[r1 * 3], b11 = bpFlat[r1 * 3 + 1], b12 = bpFlat[r1 * 3 + 2];
            for (let a = 0; a < 9; a += 1) {
              const fxA = b00 * JwE[a] + b01 * JwE[9 + a] + b02 * JwE[18 + a];
              const fyA = b10 * JwE[a] + b11 * JwE[9 + a] + b12 * JwE[18 + a];
              guBus[a] += dfx * fxA + dfy * fyA;
            }
            guBus[eOff + 0] += dmvx * vyRE - dmvy * vxRE;
            guBus[eOff + 1] += dmvx * cE - dmvy * sE;
            guBus[eOff + 2] += dmvx * sE + dmvy * cE;
            guBus[eOff + 3] += -dmvx * modRobot[j][1] + dmvy * modRobot[j][0];
            for (let p = 0; p < 5; p += 1) {
              gzBus[p] += dfx * nFlat[r0 * 5 + p] + dfy * nFlat[r1 * 5 + p];
            }
          }
          for (let a = 0; a < 9; a += 1) {
            const va = guBus[a];
            gu[a] += d1 * va;
            const rva = d2 * va;
            for (let b = 0; b <= a; b += 1) Huu[a * 9 + b] += rva * guBus[b];
          }
          for (let p = 0; p < 5; p += 1) {
            const vp = gzBus[p];
            gz[p] += d1 * vp;
            const rvp = d2 * vp;
            for (let a = 0; a < 9; a += 1) Hzu[p * 9 + a] += rvp * guBus[a];
            for (let q = 0; q <= p; q += 1) {
              const h = rvp * gzBus[q];
              Hzz[p * 5 + q] += h;
              if (q !== p) Hzz[q * 5 + p] += h;
            }
          }
        };

        for (let e = 0; e < 2; e += 1) {
          const isStopE = e === 0 ? isStop0 : isStop1;
          const eOff = e === 0 ? 0 : 4;
          const cE = e === 0 ? c0 : c1, sE = e === 0 ? s0 : s1;
          const vxRE = e === 0 ? vxR0 : vxR1, vyRE = e === 0 ? vyR0 : vyR1, wE = e === 0 ? w0 : w1;
          const fE = e === 0 ? fVec0 : fVec1, JwE = e === 0 ? Jw0 : Jw1;
          if (isStopE) {
            for (let m = 0; m < 4; m += 1) {
              const elecBase = offElec + 34 * k + 17 * e + 4 * m;
              const fx = fE[2 * m], fy = fE[2 * m + 1];
              const gs = (fx * fx + fy * fy) * invFMotorCapElec2 - 1.0; if (gs > maxIneq) maxIneq = gs;
              if (evalIneq(gs, muIneq[elecBase + 1])) { anyActive = true; if (assemble) accCircle(m, fx, fy, invFMotorCapElec2, 0, 0, tmpD1, tmpD2, JwE); }
              obj += tmpVal;
            }
            continue;
          }

          let pTot = 0;
          for (let m = 0; m < 4; m += 1) {
            const fx = fE[2 * m], fy = fE[2 * m + 1];
            const mvx = vxRE - wE * modRobot[m][1], mvy = vyRE + wE * modRobot[m][0];
            const sp = Math.sqrt(mvx * mvx + mvy * mvy + 4e-4), dx = mvx / sp, dy = mvy / sp;
            const fRoll = fx * dx + fy * dy;
            spA[m] = sp; dxA[m] = dx; dyA[m] = dy; fRollA[m] = fRoll;
            dfMvxA[m] = (fx - fRoll * dx) / sp;
            dfMvyA[m] = (fy - fRoll * dy) / sp;
            if (bus) {
              const cur = bus.cF * fRoll + bus.iFree;
              const vReq = bus.cSp * sp + bus.rW * cur;
              currA[m] = cur;
              voltA[m] = vReq;
              if (vReq * cur > 0) pTot += bus.perContact * vReq * cur;
            }
          }

          if (bus) {
            const vU = bus.vUnloaded;
            const d0 = 0.16 * vU * vU;
            const rawDisc = vU * vU - 4 * bus.rBat * pTot;
            let sqrtDisc: number;
            let vBus: number;
            if (rawDisc >= d0) {
              sqrtDisc = Math.sqrt(rawDisc);
              vBus = 0.5 * (vU + sqrtDisc);
            } else {
              sqrtDisc = Math.sqrt(d0);
              const p0 = (vU * vU - d0) / (4 * bus.rBat);
              vBus = 0.5 * (vU + sqrtDisc) - (bus.rBat / sqrtDisc) * (pTot - p0);
            }
            const vUsable = 0.988 * bus.usableScale * vBus;
            const kSag = (0.988 * bus.usableScale * bus.rBat) / (vU * sqrtDisc);
            for (let m = 0; m < 4; m += 1) {
              const elecBase = offElec + 34 * k + 17 * e + 4 * m;
              const gBusM = (voltA[m] - vUsable) / vU; if (gBusM > maxIneq) maxIneq = gBusM;
              if (evalIneq(gBusM, muIneq[elecBase])) {
                anyActive = true;
                if (assemble) accBusConstraint(eOff, cE, sE, vxRE, vyRE, JwE, m, kSag, tmpD1, tmpD2);
              }
              obj += tmpVal;
              const gMCap = fRollA[m] / fMotorCapElec - 1.0; if (gMCap > maxIneq) maxIneq = gMCap;
              if (evalIneq(gMCap, muIneq[elecBase + 1])) {
                anyActive = true;
                if (assemble) accRoll(m, eOff, cE, sE, vxRE, vyRE, dxA[m] / fMotorCapElec, dyA[m] / fMotorCapElec, dfMvxA[m] / fMotorCapElec, dfMvyA[m] / fMotorCapElec, tmpD1, tmpD2, JwE);
              }
              obj += tmpVal;
              const gBCap = -fRollA[m] / fBrakeCapElec - 1.0; if (gBCap > maxIneq) maxIneq = gBCap;
              if (evalIneq(gBCap, muIneq[elecBase + 2])) {
                anyActive = true;
                if (assemble) accRoll(m, eOff, cE, sE, vxRE, vyRE, -dxA[m] / fBrakeCapElec, -dyA[m] / fBrakeCapElec, -dfMvxA[m] / fBrakeCapElec, -dfMvyA[m] / fBrakeCapElec, tmpD1, tmpD2, JwE);
              }
              obj += tmpVal;
              const gEmfM = fRollA[m] / fStallLine + spA[m] / rawFreeSpeedElec - 1.0; if (gEmfM > maxIneq) maxIneq = gEmfM;
              if (evalIneq(gEmfM, muIneq[elecBase + 3])) {
                anyActive = true;
                if (assemble) accRoll(m, eOff, cE, sE, vxRE, vyRE, dxA[m] / fStallLine, dyA[m] / fStallLine, dfMvxA[m] / fStallLine + dxA[m] / rawFreeSpeedElec, dfMvyA[m] / fStallLine + dyA[m] / rawFreeSpeedElec, tmpD1, tmpD2, JwE);
              }
              obj += tmpVal;
            }
            const gMinBus = (bus.minBusV / 0.988 - vBus) / vU; if (gMinBus > maxIneq) maxIneq = gMinBus;
            if (evalIneq(gMinBus, muIneq[offElec + 34 * k + 17 * e + 16])) {
              anyActive = true;
              if (assemble) accBusConstraint(eOff, cE, sE, vxRE, vyRE, JwE, -1, bus.rBat / (vU * sqrtDisc), tmpD1, tmpD2);
            }
            obj += tmpVal;
          } else {
            for (let m = 0; m < 4; m += 1) {
              const elecBase = offElec + 34 * k + 17 * e + 4 * m;
              const gEmfM = fRollA[m] / fStallLine + spA[m] / rawFreeSpeedElec - 1.0; if (gEmfM > maxIneq) maxIneq = gEmfM;
              if (evalIneq(gEmfM, muIneq[elecBase])) {
                anyActive = true;
                if (assemble) accRoll(m, eOff, cE, sE, vxRE, vyRE, dxA[m] / fStallLine, dyA[m] / fStallLine, dfMvxA[m] / fStallLine + dxA[m] / rawFreeSpeedElec, dfMvyA[m] / fStallLine + dyA[m] / rawFreeSpeedElec, tmpD1, tmpD2, JwE);
              }
              obj += tmpVal;
              const gMCap = fRollA[m] / fMotorCapElec - 1.0; if (gMCap > maxIneq) maxIneq = gMCap;
              if (evalIneq(gMCap, muIneq[elecBase + 1])) {
                anyActive = true;
                if (assemble) accRoll(m, eOff, cE, sE, vxRE, vyRE, dxA[m] / fMotorCapElec, dyA[m] / fMotorCapElec, dfMvxA[m] / fMotorCapElec, dfMvyA[m] / fMotorCapElec, tmpD1, tmpD2, JwE);
              }
              obj += tmpVal;
              const gBCap = -fRollA[m] / fBrakeCapElec - 1.0; if (gBCap > maxIneq) maxIneq = gBCap;
              if (evalIneq(gBCap, muIneq[elecBase + 2])) {
                anyActive = true;
                if (assemble) accRoll(m, eOff, cE, sE, vxRE, vyRE, -dxA[m] / fBrakeCapElec, -dyA[m] / fBrakeCapElec, -dfMvxA[m] / fBrakeCapElec, -dfMvyA[m] / fBrakeCapElec, tmpD1, tmpD2, JwE);
              }
              obj += tmpVal;
            }
          }
        }
      }

      if (assemble) {
        uIdx[0] = b0 + 2; uIdx[1] = b0 + 3; uIdx[2] = b0 + 4; uIdx[3] = b0 + 5;
        uIdx[4] = b1 + 2; uIdx[5] = b1 + 3; uIdx[6] = b1 + 4; uIdx[7] = b1 + 5;
        for (let a = 0; a < 8; a += 1) {
          if (fixed[uIdx[a]]) {
            gu[a] = 0;
            for (let p = 0; p < 5; p += 1) Hzu[p * 9 + a] = 0;
          }
        }
        if (anyActive) condense5x5(Hzz, gz, Hzu, v0Tmp, vTmp);
        else {
          v0Tmp[0] = z0; v0Tmp[1] = z1; v0Tmp[2] = z2; v0Tmp[3] = z3; v0Tmp[4] = z4;
          vTmp.fill(0);
        }
        for (let p = 0; p < 5; p += 1) {
          savedV0[5 * k + p] = v0Tmp[p];
          savedGz[5 * k + p] = gz[p];
          sumGzV0 += gz[p] * v0Tmp[p];
        }
        savedV.set(vTmp, 45 * k);
        if (anyActive) {
          for (let a = 0; a < 9; a += 1) {
            if (a < 8 && fixed[uIdx[a]]) continue;
            let ga = gu[a];
            for (let p = 0; p < 5; p += 1) ga -= Hzu[p * 9 + a] * v0Tmp[p];
            if (a < 8) gX[uIdx[a]] += ga; else gT[s] += ga;
            for (let b = 0; b <= a; b += 1) {
              if (b < 8 && fixed[uIdx[b]]) continue;
              let hab = Huu[a * 9 + b];
              for (let p = 0; p < 5; p += 1) hab -= Hzu[p * 9 + a] * vTmp[p * 9 + b];
              if (a < 8 && b < 8) {
                const ia = uIdx[a], ib = uIdx[b], row = ia >= ib ? ia : ib, col = ia >= ib ? ib : ia;
                A[row * stride + (row - col)] += hab;
              } else if (a === 8 && b < 8) {
                B[uIdx[b] * segCount + s] += hab;
              } else {
                Cmat[s * segCount + s] += hab;
              }
            }
          }
        }
      }

      // Chassis EMF, corner/total accel, exact continuous tangential accel/decel, angular accel (Bordeaux mode)
      if (phys.physicsMode === "bordeaux") {
        const v0 = Math.sqrt(vx0 * vx0 + vy0 * vy0 + 1e-4);
        const v1 = Math.sqrt(vx1 * vx1 + vy1 * vy1 + 1e-4);
        const dv = v1 - v0;
        const sm = Math.sqrt(dv * dv + 1e-4);
        const vHi = 0.5 * (v0 + v1 + sm);
        // On constant-accel intervals, d/dt[(v.a)/|v|] = |v x a|^2 / |v|^3 >= 0,
        // so max tangential accel occurs at t=dt (aTan1) and max decel occurs at t=0 (aDec0).
        const ux0 = vx0 / v0, uy0 = vy0 / v0;
        const ux1 = vx1 / v1, uy1 = vy1 / v1;
        const aTan1 = ux1 * ax + uy1 * ay;
        const aDec0 = -(ux0 * ax + uy0 * ay);
        const dAT1_vx0 = -ux1 * invDt;
        const dAT1_vy0 = -uy1 * invDt;
        const dAT1_vx1 = (ax + vx1 * invDt - aTan1 * ux1) / v1;
        const dAT1_vy1 = (ay + vy1 * invDt - aTan1 * uy1) / v1;
        const dAD0_vx0 = (vx0 * invDt - ax - aDec0 * ux0) / v0;
        const dAD0_vy0 = (vy0 * invDt - ay - aDec0 * uy0) / v0;
        const dAD0_vx1 = -ux0 * invDt;
        const dAD0_vy1 = -uy0 * invDt;

        const gEmf = aTan1 / aMotorChassis + vHi / rawFreeSpeedElec - 1.0;
        if (gEmf > maxIneq) maxIneq = gEmf;
        if (evalIneq(gEmf, muIneq[offEmf + k]) && assemble) {
          const cV0 = (0.5 * (1 - dv / sm)) / rawFreeSpeedElec;
          const cV1 = (0.5 * (1 + dv / sm)) / rawFreeSpeedElec;
          addGradHess(
            [b0 + 3, b0 + 4, b1 + 3, b1 + 4],
            [
              dAT1_vx0 / aMotorChassis + cV0 * ux0,
              dAT1_vy0 / aMotorChassis + cV0 * uy0,
              dAT1_vx1 / aMotorChassis + cV1 * ux1,
              dAT1_vy1 / aMotorChassis + cV1 * uy1,
            ],
            s,
            -aTan1 / (aMotorChassis * Ts),
            tmpD1,
            tmpD2,
          );
        }
        obj += tmpVal;

        const gA = (ax * ax + ay * ay) * invALim2 - 1.0;
        if (gA > maxIneq) maxIneq = gA;
        if (evalIneq(gA, muIneq[offALim + k]) && assemble) {
          const cAx = 2 * ax * invALim2, cAy = 2 * ay * invALim2;
          addGradHess([b0 + 3, b0 + 4, b1 + 3, b1 + 4], [-cAx * invDt, -cAy * invDt, cAx * invDt, cAy * invDt], s, -(cAx * ax + cAy * ay) * invTs, tmpD1, tmpD2);
        }
        obj += tmpVal;

        const aTP = intATanPos[k];
        const gTP = aTan1 / aTP - 1.0;
        if (gTP > maxIneq) maxIneq = gTP;
        if (evalIneq(gTP, muIneq[offATan + 2 * k]) && assemble) {
          const invATP = 1 / aTP;
          addGradHess(
            [b0 + 3, b0 + 4, b1 + 3, b1 + 4],
            [dAT1_vx0 * invATP, dAT1_vy0 * invATP, dAT1_vx1 * invATP, dAT1_vy1 * invATP],
            s,
            -aTan1 * invATP * invTs,
            tmpD1,
            tmpD2,
          );
        }
        obj += tmpVal;

        const aTN = intATanNeg[k];
        const gTN = aDec0 / aTN - 1.0;
        if (gTN > maxIneq) maxIneq = gTN;
        if (evalIneq(gTN, muIneq[offATan + 2 * k + 1]) && assemble) {
          const invATN = 1 / aTN;
          addGradHess(
            [b0 + 3, b0 + 4, b1 + 3, b1 + 4],
            [dAD0_vx0 * invATN, dAD0_vy0 * invATN, dAD0_vx1 * invATN, dAD0_vy1 * invATN],
            s,
            -aDec0 * invATN * invTs,
            tmpD1,
            tmpD2,
          );
        }
        obj += tmpVal;

        const alL = intAlphaLim[k];
        const invAl2 = 1 / (alL * alL);
        const gAl = alpha * alpha * invAl2 - 1.0;
        if (gAl > maxIneq) maxIneq = gAl;
        if (evalIneq(gAl, muIneq[offAlphaLim + k]) && assemble) {
          const cAl = 2 * alpha * invAl2;
          addGradHess([b0 + 5, b1 + 5], [-cAl * invDt, cAl * invDt], s, -cAl * alpha * invTs, tmpD1, tmpD2);
        }
        obj += tmpVal;
      }

      // Interior quarter-point shape tube (u=0.25,0.50,0.75 for effR>0; midpoint u=0.50 equality for effR===0)
      const effR = segEffR[s];
      if (effR !== null) {
        if (effR === 0) {
          const slot = 3 * k + 1;
          const mx = 0.5 * (x0 + x1) + 0.125 * dt * (vx0 - vx1);
          const my = 0.5 * (y0 + y1) + 0.125 * dt * (vy0 - vy1);
          const ex = mx - midProjX[slot];
          const ey = my - midProjY[slot];
          const en = ex * midProjNx[slot] + ey * midProjNy[slot];
          if (Math.abs(en) > maxEq) maxEq = Math.abs(en);
          const lm = lamShapeMid[k];
          obj += lm * en + 0.5 * rhoEq * en * en;
          if (assemble) {
            const nx = midProjNx[slot], ny = midProjNy[slot];
            const vc = 0.125 * dt;
            const dtc = 0.125 * invM * (nx * (vx0 - vx1) + ny * (vy0 - vy1));
            addGradHess(
              [b0, b0 + 1, b0 + 3, b0 + 4, b1, b1 + 1, b1 + 3, b1 + 4],
              [0.5 * nx, 0.5 * ny, vc * nx, vc * ny, 0.5 * nx, 0.5 * ny, -vc * nx, -vc * ny],
              s, dtc, lm + rhoEq * en, rhoEq,
            );
          }
        } else {
          const invR2 = 1 / (effR * effR);
          for (let q = 0; q < 3; q += 1) {
            const [w0q, w1q, wvq] = shapeSubW[q];
            const slot = 3 * k + q;
            const mx = w0q * x0 + w1q * x1 + wvq * dt * (vx0 - vx1);
            const my = w0q * y0 + w1q * y1 + wvq * dt * (vy0 - vy1);
            const ex = mx - midProjX[slot];
            const ey = my - midProjY[slot];
            if (midProjEnd[slot]) {
              const gS = (ex * ex + ey * ey) * invR2 - 1.0;
              if (gS > maxIneq) maxIneq = gS;
              if (evalIneq(gS, muIneq[offShapeMid + slot]) && assemble) {
                const fx2 = 2 * ex * invR2, fy2 = 2 * ey * invR2;
                const vc = wvq * dt;
                const dtc = wvq * invM * (fx2 * (vx0 - vx1) + fy2 * (vy0 - vy1));
                addGradHess(
                  [b0, b0 + 1, b0 + 3, b0 + 4, b1, b1 + 1, b1 + 3, b1 + 4],
                  [w0q * fx2, w0q * fy2, vc * fx2, vc * fy2, w1q * fx2, w1q * fy2, -vc * fx2, -vc * fy2],
                  s, dtc, tmpD1, tmpD2,
                );
              }
            } else {
              // Pure normal-slab distance on regular interiors: zero tangential drag!
              const nx = midProjNx[slot], ny = midProjNy[slot];
              const en = ex * nx + ey * ny;
              const gS = (en * en) * invR2 - 1.0;
              if (gS > maxIneq) maxIneq = gS;
              if (evalIneq(gS, muIneq[offShapeMid + slot]) && assemble) {
                const c2 = 2 * en * invR2;
                const fx2 = c2 * nx, fy2 = c2 * ny;
                const vc = wvq * dt;
                const dtc = wvq * invM * (fx2 * (vx0 - vx1) + fy2 * (vy0 - vy1));
                addGradHess(
                  [b0, b0 + 1, b0 + 3, b0 + 4, b1, b1 + 1, b1 + 3, b1 + 4],
                  [w0q * fx2, w0q * fy2, vc * fx2, vc * fy2, w1q * fx2, w1q * fy2, -vc * fx2, -vc * fy2],
                  s, dtc, tmpD1, tmpD2,
                );
              }
            }
            obj += tmpVal;
          }
        }
      }

      // Interior quarter-point & midpoint obstacle clearance (u = 0.25, 0.50, 0.75) prevents sharp-corner clipping
      if (useObstacles && obstacleModel) {
        const cullDist = obstacleModel.radius + obsMargin + 0.35;
        const obsSubWeights: readonly [number, number, number, number][] = [
          [0.84375, 0.15625, 0.140625, -0.046875],
          [0.5, 0.5, 0.125, -0.125],
          [0.15625, 0.84375, 0.046875, -0.140625],
        ];
        for (let si = 0; si < 3; si += 1) {
          const [w00, w01, w10, w11] = obsSubWeights[si];
          const mx = w00 * x0 + w01 * x1 + dt * (w10 * vx0 + w11 * vx1);
          const my = w00 * y0 + w01 * y1 + dt * (w10 * vy0 + w11 * vy1);
          const mh = w00 * h0 + w01 * h1 + dt * (w10 * w0 + w11 * w1);
          const slotBase = offObsMid + (3 * k + si) * nObs;
          for (let oi = 0; oi < nObs; oi += 1) {
            const obs = obstacleModel.obstacles[oi];
            const bdx = Math.max(0, obs.xMin - mx, mx - obs.xMax);
            const bdy = Math.max(0, obs.yMin - my, my - obs.yMax);
            if (bdx > cullDist || bdy > cullDist) continue;
            const clr = rotatedFootprintBoxClearance(mx, my, mh, obstacleModel.vertices, obs);
            const gO = (obsMargin - clr.clearanceM) * invObsScale;
            if (gO > maxIneq) maxIneq = gO;
            if (evalIneq(gO, muIneq[slotBase + oi]) && assemble) {
              const gx = -clr.nx * invObsScale;
              const gy = -clr.ny * invObsScale;
              const gh = -(clr.nx * -clr.ryW + clr.ny * clr.rxW) * invObsScale;
              const c10 = w10 * dt;
              const c11 = w11 * dt;
              const dtc = invM * (
                gx * (w10 * vx0 + w11 * vx1)
                + gy * (w10 * vy0 + w11 * vy1)
                + gh * (w10 * w0 + w11 * w1)
              );
              addGradHess(
                [b0, b0 + 1, b0 + 2, b0 + 3, b0 + 4, b0 + 5, b1, b1 + 1, b1 + 2, b1 + 3, b1 + 4, b1 + 5],
                [w00 * gx, w00 * gy, w00 * gh, c10 * gx, c10 * gy, c10 * gh, w01 * gx, w01 * gy, w01 * gh, c11 * gx, c11 * gy, c11 * gh],
                s, dtc, tmpD1, tmpD2,
              );
            }
            obj += tmpVal;
          }
        }
      }
    }

    // Post-solve Fréchet corner-apex pins (empty on pass 1; added only when a sharp bend or loop exceeded Fréchet)
    for (let fi = 0; fi < frechetPins.length; fi += 1) {
      const pin = frechetPins[fi];
      const b0 = 6 * pin.k, b1 = 6 * (pin.k + 1);
      const w0p = 1 - pin.u, w1p = pin.u;
      const mx = w0p * curX[b0] + w1p * curX[b1];
      const my = w0p * curX[b0 + 1] + w1p * curX[b1 + 1];
      const ex = mx - pin.qx, ey = my - pin.qy;
      const invR2 = 1 / (pin.effR * pin.effR);
      const gF = (ex * ex + ey * ey) * invR2 - 1.0;
      if (gF > maxIneq) maxIneq = gF;
      if (evalIneq(gF, muIneq[offFrechetPin + fi]) && assemble) {
        const fx2 = 2 * ex * invR2, fy2 = 2 * ey * invR2;
        addGradHess([b0, b0 + 1, b1, b1 + 1], [w0p * fx2, w0p * fy2, w1p * fx2, w1p * fy2], -1, 0, tmpD1, tmpD2);
      }
      obj += tmpVal;
    }

    // Midpoint KeepPartNearPoint constraints (continuous 1-Lipschitz guarantee between nodes)
    for (let pi = 0; pi < midPointCons.length; pi += 1) {
      const pc = midPointCons[pi];
      const k = pc.k;
      const s = segOf[k];
      const invM = 1 / intervals[s];
      const dt = curT[s] * invM;
      const b0 = 6 * k, b1 = 6 * (k + 1);
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const mh = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (curX[b0 + 5] - curX[b1 + 5]);
      const cm = Math.cos(mh), sm = Math.sin(mh);
      const offX = cm * pc.rx - sm * pc.ry;
      const offY = sm * pc.rx + cm * pc.ry;
      const ex = mx + offX - pc.tx;
      const ey = my + offY - pc.ty;
      const gP = (ex * ex + ey * ey) * pc.invR2 - 1.0;
      if (gP > maxIneq) maxIneq = gP;
      if (evalIneq(gP, muIneq[offPtMid + pi]) && assemble) {
        const gx = 2 * ex * pc.invR2;
        const gy = 2 * ey * pc.invR2;
        const gh = gx * -offY + gy * offX;
        const vc = 0.125 * dt;
        const dtc = 0.125 * invM * (gx * (curX[b0 + 3] - curX[b1 + 3]) + gy * (curX[b0 + 4] - curX[b1 + 4]) + gh * (curX[b0 + 5] - curX[b1 + 5]));
        addGradHess(
          [b0, b0 + 1, b0 + 2, b0 + 3, b0 + 4, b0 + 5, b1, b1 + 1, b1 + 2, b1 + 3, b1 + 4, b1 + 5],
          [0.5 * gx, 0.5 * gy, 0.5 * gh, vc * gx, vc * gy, vc * gh, 0.5 * gx, 0.5 * gy, 0.5 * gh, -vc * gx, -vc * gy, -vc * gh],
          s, dtc, tmpD1, tmpD2,
        );
      }
      obj += tmpVal;
    }

    // Per-node constraints
    for (let k = 0; k < nNodes; k += 1) {
      const b = 6 * k;
      const x = curX[b], y = curX[b + 1], h = curX[b + 2], vx = curX[b + 3], vy = curX[b + 4], w = curX[b + 5];
      const co = Math.cos(h), sn = Math.sin(h);
      const vxR = co * vx + sn * vy, vyR = -sn * vx + co * vy;

      for (let m = 0; m < 4; m += 1) {
        const mx = modRobot[m][0], my = modRobot[m][1];
        const mvx = vxR - w * my, mvy = vyR + w * mx;
        const g = (mvx * mvx + mvy * mvy) * invVMax2 - 1.0;
        if (g > maxIneq) maxIneq = g;
        if (evalIneq(g, muIneq[offMod + 4 * k + m]) && assemble) {
          const f2 = 2 * invVMax2;
          addGradHess(
            [b + 2, b + 3, b + 4, b + 5],
            [f2 * (mvx * vyR - mvy * vxR), f2 * (mvx * co - mvy * sn), f2 * (mvx * sn + mvy * co), f2 * (-mvx * my + mvy * mx)],
            -1, 0, tmpD1, tmpD2,
          );
        }
        obj += tmpVal;
      }

      if (phys.physicsMode === "bordeaux") {
        const invVL2 = 1 / (nodeVLim[k] * nodeVLim[k]);
        const gV = (vx * vx + vy * vy) * invVL2 - 1.0;
        if (gV > maxIneq) maxIneq = gV;
        if (evalIneq(gV, muIneq[offVLim + k]) && assemble) {
          addGradHess([b + 3, b + 4], [2 * vx * invVL2, 2 * vy * invVL2], -1, 0, tmpD1, tmpD2);
        }
        obj += tmpVal;

        const invWL2 = 1 / (nodeWLim[k] * nodeWLim[k]);
        const gW = w * w * invWL2 - 1.0;
        if (gW > maxIneq) maxIneq = gW;
        if (evalIneq(gW, muIneq[offWLim + k]) && assemble) {
          addGradHess([b + 5], [2 * w * invWL2], -1, 0, tmpD1, tmpD2);
        }
        obj += tmpVal;
      }

      // Node shape tube / 0 cm normal + tangent-velocity equality
      const effR = segEffR[nodeSeg[k]];
      if (effR !== null && !fixed[b]) {
        const ex = x - nodeProjX[k], ey = y - nodeProjY[k];
        if (effR === 0) {
          const en = ex * nodeProjNx[k] + ey * nodeProjNy[k];
          if (Math.abs(en) > maxEq) maxEq = Math.abs(en);
          const ln = lamShapeNode[k];
          obj += ln * en + 0.5 * rhoEq * en * en;
          if (assemble) {
            addGradHess([b, b + 1], [nodeProjNx[k], nodeProjNy[k]], -1, 0, ln + rhoEq * en, rhoEq);
          }
          // Mild normal-velocity regularizer (never a hard equality, which overconstrains asymmetric cubics)
          if (!fixed[b + 3] && !fixed[b + 4]) {
            const vn = vx * nodeProjNx[k] + vy * nodeProjNy[k];
            const wVn = 0.08;
            obj += 0.5 * wVn * vn * vn;
            if (assemble) {
              addGradHess([b + 3, b + 4], [nodeProjNx[k], nodeProjNy[k]], -1, 0, wVn * vn, wVn);
            }
          }
        } else {
          const invR2 = 1 / (effR * effR);
          if (nodeProjEnd[k]) {
            const gS = (ex * ex + ey * ey) * invR2 - 1.0;
            if (gS > maxIneq) maxIneq = gS;
            if (evalIneq(gS, muIneq[offShapeNode + k]) && assemble) {
              addGradHess([b, b + 1], [2 * ex * invR2, 2 * ey * invR2], -1, 0, tmpD1, tmpD2);
            }
          } else {
            const nx = nodeProjNx[k], ny = nodeProjNy[k];
            const en = ex * nx + ey * ny;
            const gS = (en * en) * invR2 - 1.0;
            if (gS > maxIneq) maxIneq = gS;
            if (evalIneq(gS, muIneq[offShapeNode + k]) && assemble) {
              const c2 = 2 * en * invR2;
              addGradHess([b, b + 1], [c2 * nx, c2 * ny], -1, 0, tmpD1, tmpD2);
            }
          }
          obj += tmpVal;
        }
      }

      // Node obstacle + field wall clearances
      if (useObstacles && obstacleModel) {
        const cullDist = obstacleModel.radius + obsMargin + 0.35;
        for (let oi = 0; oi < nObs; oi += 1) {
          const obs = obstacleModel.obstacles[oi];
          const bdx = Math.max(0, obs.xMin - x, x - obs.xMax);
          const bdy = Math.max(0, obs.yMin - y, y - obs.yMax);
          if (bdx > cullDist || bdy > cullDist) continue;
          const clr = rotatedFootprintBoxClearance(x, y, h, obstacleModel.vertices, obs);
          const gO = (obsMargin - clr.clearanceM) * invObsScale;
          if (gO > maxIneq) maxIneq = gO;
          if (evalIneq(gO, muIneq[offObsNode + k * nObs + oi]) && assemble) {
            const gx = -clr.nx * invObsScale;
            const gy = -clr.ny * invObsScale;
            const gh = -(clr.nx * -clr.ryW + clr.ny * clr.rxW) * invObsScale;
            addGradHess([b, b + 1, b + 2], [gx, gy, gh], -1, 0, tmpD1, tmpD2);
          }
          obj += tmpVal;
        }
        // Field perimeter walls (only active near boundaries)
        if (
          x < FIELD_X_MIN + cullDist || x > FIELD_X_MAX - cullDist
          || y < FIELD_Y_MIN + cullDist || y > FIELD_Y_MAX - cullDist
        ) {
          const verts = obstacleModel.vertices;
          const wBase = offWall + 4 * nVerts * k;
          for (let vi = 0; vi < nVerts; vi += 1) {
            const rxW = co * verts[vi].x - sn * verts[vi].y;
            const ryW = sn * verts[vi].x + co * verts[vi].y;
            const wx = x + rxW, wy = y + ryW;
            const g1 = (FIELD_X_MIN + wallMargin - wx) * invObsScale;
            if (g1 > maxIneq) maxIneq = g1;
            if (evalIneq(g1, muIneq[wBase + 4 * vi]) && assemble) addGradHess([b, b + 2], [-invObsScale, ryW * invObsScale], -1, 0, tmpD1, tmpD2);
            obj += tmpVal;
            const g2 = (wx - (FIELD_X_MAX - wallMargin)) * invObsScale;
            if (g2 > maxIneq) maxIneq = g2;
            if (evalIneq(g2, muIneq[wBase + 4 * vi + 1]) && assemble) addGradHess([b, b + 2], [invObsScale, -ryW * invObsScale], -1, 0, tmpD1, tmpD2);
            obj += tmpVal;
            const g3 = (FIELD_Y_MIN + wallMargin - wy) * invObsScale;
            if (g3 > maxIneq) maxIneq = g3;
            if (evalIneq(g3, muIneq[wBase + 4 * vi + 2]) && assemble) addGradHess([b + 1, b + 2], [-invObsScale, -rxW * invObsScale], -1, 0, tmpD1, tmpD2);
            obj += tmpVal;
            const g4 = (wy - (FIELD_Y_MAX - wallMargin)) * invObsScale;
            if (g4 > maxIneq) maxIneq = g4;
            if (evalIneq(g4, muIneq[wBase + 4 * vi + 3]) && assemble) addGradHess([b + 1, b + 2], [invObsScale, rxW * invObsScale], -1, 0, tmpD1, tmpD2);
            obj += tmpVal;
          }
        }
      }
    }

    // Exact KeepPartNearPoint coordinate equalities (full-rank Jacobian even at zero error)
    for (let ei = 0; ei < exactPointEqs.length; ei += 1) {
      const ep = exactPointEqs[ei];
      const b = 6 * ep.k;
      const h = curX[b + 2], co = Math.cos(h), sn = Math.sin(h);
      const offX = co * ep.rx - sn * ep.ry;
      const offY = sn * ep.rx + co * ep.ry;
      const ex = curX[b] + offX - ep.tx;
      const ey = curX[b + 1] + offY - ep.ty;
      maxEq = Math.max(maxEq, Math.abs(ex), Math.abs(ey));
      const lx = lamExactPt[2 * ei];
      const ly = lamExactPt[2 * ei + 1];
      obj += lx * ex + 0.5 * rhoEq * ex * ex + ly * ey + 0.5 * rhoEq * ey * ey;
      if (assemble) {
        addGradHess([b, b + 2], [1, -offY], -1, 0, lx + rhoEq * ex, rhoEq);
        addGradHess([b + 1, b + 2], [1, offX], -1, 0, ly + rhoEq * ey, rhoEq);
      }
    }

    // Node KeepPartNearPoint finite-radius ball constraints
    for (let pi = 0; pi < nodePointCons.length; pi += 1) {
      const pc = nodePointCons[pi];
      const b = 6 * pc.k;
      const h = curX[b + 2], co = Math.cos(h), sn = Math.sin(h);
      const offX = co * pc.rx - sn * pc.ry;
      const offY = sn * pc.rx + co * pc.ry;
      const ex = curX[b] + offX - pc.tx;
      const ey = curX[b + 1] + offY - pc.ty;
      const gP = (ex * ex + ey * ey) * pc.invR2 - 1.0;
      if (gP > maxIneq) maxIneq = gP;
      if (evalIneq(gP, muIneq[offPtNode + pi]) && assemble) {
        const gx = 2 * ex * pc.invR2;
        const gy = 2 * ey * pc.invR2;
        const gh = gx * -offY + gy * offX;
        addGradHess([b, b + 1, b + 2], [gx, gy, gh], -1, 0, tmpD1, tmpD2);
      }
      obj += tmpVal;
    }

    // Node AimPartAtPoint / LookAt constraints (exact signed forward cone; over-point spans already excluded)
    for (let ai = 0; ai < nodeAimCons.length; ai += 1) {
      const ac = nodeAimCons[ai];
      const b = 6 * ac.k;
      const h = curX[b + 2], co = Math.cos(h), sn = Math.sin(h);
      const offX = co * ac.rx - sn * ac.ry;
      const offY = sn * ac.rx + co * ac.ry;
      const px = curX[b] + offX, py = curX[b + 1] + offY;
      const dx = ac.tx - px, dy = ac.ty - py;
      const r = Math.hypot(dx, dy);
      if (r < 1e-5) continue;
      const phi = h + ac.yawOff;
      const cp = Math.cos(phi), sp = Math.sin(phi);
      const ux = dx / r, uy = dy / r;
      const sinErr = ux * sp - uy * cp; // exact sin(phi - desired)
      const cosErr = ux * cp + uy * sp; // exact cos(phi - desired)

      const dsDx = (cosErr * -uy) / r;
      const dsDy = (cosErr * ux) / r;
      const dsDh = cosErr + dsDx * -offY + dsDy * offX;

      const dcDx = (sinErr * uy) / r;
      const dcDy = (sinErr * -ux) / r;
      const dcDh = -sinErr + dcDx * -offY + dcDy * offX;

      const aBase = offAim + 3 * ai;
      const gPos = sinErr - ac.sinTol;
      if (gPos > maxIneq) maxIneq = gPos;
      if (evalIneq(gPos, muIneq[aBase]) && assemble) addGradHess([b, b + 1, b + 2], [dsDx, dsDy, dsDh], -1, 0, tmpD1, tmpD2);
      obj += tmpVal;

      const gNeg = -sinErr - ac.sinTol;
      if (gNeg > maxIneq) maxIneq = gNeg;
      if (evalIneq(gNeg, muIneq[aBase + 1]) && assemble) addGradHess([b, b + 1, b + 2], [-dsDx, -dsDy, -dsDh], -1, 0, tmpD1, tmpD2);
      obj += tmpVal;

      const gFront = ac.cosTol - cosErr;
      if (gFront > maxIneq) maxIneq = gFront;
      if (evalIneq(gFront, muIneq[aBase + 2]) && assemble) addGradHess([b, b + 1, b + 2], [-dcDx, -dcDy, -dcDh], -1, 0, tmpD1, tmpD2);
      obj += tmpVal;
    }

    // Midpoint AimPartAtPoint / LookAt constraints (prevents chord lag on close near-misses)
    for (let ai = 0; ai < midAimCons.length; ai += 1) {
      const ac = midAimCons[ai];
      const k = ac.k;
      const s = segOf[k];
      const invM = 1 / intervals[s];
      const dt = curT[s] * invM;
      const b0 = 6 * k, b1 = 6 * (k + 1);
      const x0 = curX[b0], y0 = curX[b0 + 1], h0 = curX[b0 + 2], vx0 = curX[b0 + 3], vy0 = curX[b0 + 4], w0 = curX[b0 + 5];
      const x1 = curX[b1], y1 = curX[b1 + 1], h1 = curX[b1 + 2], vx1 = curX[b1 + 3], vy1 = curX[b1 + 4], w1 = curX[b1 + 5];
      const mx = 0.5 * (x0 + x1) + 0.125 * dt * (vx0 - vx1);
      const my = 0.5 * (y0 + y1) + 0.125 * dt * (vy0 - vy1);
      const mh = 0.5 * (h0 + h1) + 0.125 * dt * (w0 - w1);
      const co = Math.cos(mh), sn = Math.sin(mh);
      const offX = co * ac.rx - sn * ac.ry;
      const offY = sn * ac.rx + co * ac.ry;
      const px = mx + offX, py = my + offY;
      const dx = ac.tx - px, dy = ac.ty - py;
      const r = Math.hypot(dx, dy);
      if (r < 1e-5) continue;
      const phi = mh + ac.yawOff;
      const ux = dx / r, uy = dy / r;
      const cPhi = Math.cos(phi), sPhi = Math.sin(phi);
      const sinErr = ux * sPhi - uy * cPhi;
      const cosErr = ux * cPhi + uy * sPhi;
      const dsDx = (-cosErr * uy) / r, dsDy = (cosErr * ux) / r, dsDh = cosErr + dsDx * -offY + dsDy * offX;
      const dcDx = (sinErr * uy) / r, dcDy = (sinErr * -ux) / r, dcDh = -sinErr + dcDx * -offY + dcDy * offX;
      const vc = 0.125 * dt;
      const idxs = [b0, b0 + 1, b0 + 2, b0 + 3, b0 + 4, b0 + 5, b1, b1 + 1, b1 + 2, b1 + 3, b1 + 4, b1 + 5];
      const applyMid = (gx: number, gy: number, gh: number, d1: number, d2: number) => {
        const dtc = 0.125 * invM * (gx * (vx0 - vx1) + gy * (vy0 - vy1) + gh * (w0 - w1));
        addGradHess(
          idxs,
          [0.5 * gx, 0.5 * gy, 0.5 * gh, vc * gx, vc * gy, vc * gh, 0.5 * gx, 0.5 * gy, 0.5 * gh, -vc * gx, -vc * gy, -vc * gh],
          s, dtc, d1, d2,
        );
      };
      const aBase = offAimMid + 3 * ai;
      const gPos = sinErr - ac.sinTol; if (gPos > maxIneq) maxIneq = gPos;
      if (evalIneq(gPos, muIneq[aBase]) && assemble) applyMid(dsDx, dsDy, dsDh, tmpD1, tmpD2);
      obj += tmpVal;
      const gNeg = -sinErr - ac.sinTol; if (gNeg > maxIneq) maxIneq = gNeg;
      if (evalIneq(gNeg, muIneq[aBase + 1]) && assemble) applyMid(-dsDx, -dsDy, -dsDh, tmpD1, tmpD2);
      obj += tmpVal;
      const gCos = ac.cosTol - cosErr; if (gCos > maxIneq) maxIneq = gCos;
      if (evalIneq(gCos, muIneq[aBase + 2]) && assemble) applyMid(-dcDx, -dcDy, -dcDh, tmpD1, tmpD2);
      obj += tmpVal;
    }

    // Tangent heading mode: sine equality + forward dot-product inequality (prevents 180-deg flip)
    for (let ti = 0; ti < tangentNodes.length; ti += 1) {
      const k = tangentNodes[ti];
      const b = 6 * k;
      const h = curX[b + 2];
      // At a stopped endpoint/waypoint, use adjacent segment vector for limiting travel direction
      let dirX = curX[b + 3];
      let dirY = curX[b + 4];
      const isStopped = Boolean(fixed[b + 3] && fixed[b + 4] && dirX === 0 && dirY === 0);
      if (isStopped) {
        if (k > 0) {
          dirX = curX[b] - curX[b - 6];
          dirY = curX[b + 1] - curX[b - 5];
        } else if (k < N) {
          dirX = curX[b + 6] - curX[b];
          dirY = curX[b + 7] - curX[b + 1];
        }
      }
      const v = Math.sqrt(dirX * dirX + dirY * dirY + 1e-4);
      const ux = dirX / v, uy = dirY / v;
      const ch = Math.cos(h), sh = Math.sin(h);
      const eT = ux * sh - uy * ch;
      const cosE = ux * ch + uy * sh;
      if (Math.abs(eT) > maxEq) maxEq = Math.abs(eT);
      const lt = lamTangent[ti];
      obj += lt * eT + 0.5 * rhoEq * eT * eT;
      if (assemble) {
        if (!isStopped) {
          addGradHess([b + 2, b + 3, b + 4], [cosE, (cosE * uy) / v, (-cosE * ux) / v], -1, 0, lt + rhoEq * eT, rhoEq);
        } else if (k > 0) {
          addGradHess([b + 2, b, b + 1, b - 6, b - 5], [cosE, (cosE * uy) / v, (-cosE * ux) / v, -(cosE * uy) / v, (cosE * ux) / v], -1, 0, lt + rhoEq * eT, rhoEq);
        } else if (k < N) {
          addGradHess([b + 2, b + 6, b + 7, b, b + 1], [cosE, (cosE * uy) / v, (-cosE * ux) / v, -(cosE * uy) / v, (cosE * ux) / v], -1, 0, lt + rhoEq * eT, rhoEq);
        }
      }
      const gFwd = 0.5 - cosE;
      if (gFwd > maxIneq) maxIneq = gFwd;
      if (evalIneq(gFwd, muIneq[offTanDir + ti]) && assemble) {
        if (!isStopped) {
          addGradHess([b + 2, b + 3, b + 4], [eT, (eT * uy) / v, (-eT * ux) / v], -1, 0, tmpD1, tmpD2);
        } else if (k > 0) {
          addGradHess([b + 2, b, b + 1, b - 6, b - 5], [eT, (eT * uy) / v, (-eT * ux) / v, (-eT * uy) / v, (eT * ux) / v], -1, 0, tmpD1, tmpD2);
        } else if (k < N) {
          addGradHess([b + 2, b + 6, b + 7, b, b + 1], [eT, (eT * uy) / v, (-eT * ux) / v, (-eT * uy) / v, (eT * ux) / v], -1, 0, tmpD1, tmpD2);
        }
      }
      obj += tmpVal;
    }

    if (assemble) {
      for (let i = 0; i < nX; i += 1) {
        if (fixed[i]) {
          A[i * stride] = 1.0;
          gX[i] = 0.0;
        }
      }
    }
    return { obj, maxEq, maxIneq, sumGzV0 };
  };

  const updMu = (oldMu: number, g: number, muFloor: number) =>
    Math.min(1e4, Math.max(muFloor, g <= 0 ? oldMu * Math.exp(Math.max(-28, rhoIneq * g)) : oldMu + (oldMu * rhoIneq + rhoQuad) * g));

  const updateMultipliers = (curX: Float64Array, curT: Float64Array, curZ: Float64Array, muFloor: number) => {
    updateShapeProjections(curX, curT);
    for (let k = 0; k < N; k += 1) {
      const s = segOf[k];
      const dt = curT[s] / intervals[s];
      const invDt = 1 / dt;
      const b0 = 6 * k, b1 = 6 * (k + 1);
      lamEq[3 * k] += rhoEq * ((curX[b1] - curX[b0]) - 0.5 * (curX[b0 + 3] + curX[b1 + 3]) * dt);
      lamEq[3 * k + 1] += rhoEq * ((curX[b1 + 1] - curX[b0 + 1]) - 0.5 * (curX[b0 + 4] + curX[b1 + 4]) * dt);
      lamEq[3 * k + 2] += rhoEq * ((curX[b1 + 2] - curX[b0 + 2]) - 0.5 * (curX[b0 + 5] + curX[b1 + 5]) * dt);

      const ax = (curX[b1 + 3] - curX[b0 + 3]) * invDt;
      const ay = (curX[b1 + 4] - curX[b0 + 4]) * invDt;
      const alpha = (curX[b1 + 5] - curX[b0 + 5]) * invDt;
      const h0 = curX[b0 + 2], h1 = curX[b1 + 2], hMid = 0.5 * (h0 + h1);
      const co = Math.cos(hMid), sn = Math.sin(hMid);
      const FxR = mass * (co * ax + sn * ay), FyR = mass * (-sn * ax + co * ay), tau = moi * alpha;
      const zOff = 5 * k;
      const z0 = curZ[zOff], z1 = curZ[zOff + 1], z2 = curZ[zOff + 2], z3 = curZ[zOff + 3], z4 = curZ[zOff + 4];
      const needEp = hasLoadTransfer || hasElectrical;
      const c0 = needEp ? Math.cos(h0) : 0, s0 = needEp ? Math.sin(h0) : 0;
      const c1 = needEp ? Math.cos(h1) : 0, s1 = needEp ? Math.sin(h1) : 0;
      const FxR0 = needEp ? mass * (c0 * ax + s0 * ay) : 0, FyR0 = needEp ? mass * (-s0 * ax + c0 * ay) : 0;
      const FxR1 = needEp ? mass * (c1 * ax + s1 * ay) : 0, FyR1 = needEp ? mass * (-s1 * ax + c1 * ay) : 0;

      for (let m = 0; m < 4; m += 1) {
        const r0 = 2 * m, r1 = r0 + 1;
        const nT0 = nFlat[r0 * 5] * z0 + nFlat[r0 * 5 + 1] * z1 + nFlat[r0 * 5 + 2] * z2 + nFlat[r0 * 5 + 3] * z3 + nFlat[r0 * 5 + 4] * z4;
        const nT1 = nFlat[r1 * 5] * z0 + nFlat[r1 * 5 + 1] * z1 + nFlat[r1 * 5 + 2] * z2 + nFlat[r1 * 5 + 3] * z3 + nFlat[r1 * 5 + 4] * z4;
        const fxM = bpFlat[r0 * 3] * FxR + bpFlat[r0 * 3 + 1] * FyR + bpFlat[r0 * 3 + 2] * tau + nT0;
        const fyM = bpFlat[r1 * 3] * FxR + bpFlat[r1 * 3 + 1] * FyR + bpFlat[r1 * 3 + 2] * tau + nT1;
        const fx0 = needEp ? bpFlat[r0 * 3] * FxR0 + bpFlat[r0 * 3 + 1] * FyR0 + bpFlat[r0 * 3 + 2] * tau + nT0 : fxM;
        const fy0 = needEp ? bpFlat[r1 * 3] * FxR0 + bpFlat[r1 * 3 + 1] * FyR0 + bpFlat[r1 * 3 + 2] * tau + nT1 : fyM;
        const fx1 = needEp ? bpFlat[r0 * 3] * FxR1 + bpFlat[r0 * 3 + 1] * FyR1 + bpFlat[r0 * 3 + 2] * tau + nT0 : fxM;
        const fy1 = needEp ? bpFlat[r1 * 3] * FxR1 + bpFlat[r1 * 3 + 1] * FyR1 + bpFlat[r1 * 3 + 2] * tau + nT1 : fyM;

        if (hasLoadTransfer) {
          const q0 = Math.max(0, 1.0 - cxM[m] * FxR0 - cyM[m] * FyR0);
          muIneq[offForce + 4 * k + m] = updMu(muIneq[offForce + 4 * k + m], (fx0 * fx0 + fy0 * fy0) * invFTrac02 - q0 * q0, muFloor);
          const q1 = Math.max(0, 1.0 - cxM[m] * FxR1 - cyM[m] * FyR1);
          muIneq[offForce1 + 4 * k + m] = updMu(muIneq[offForce1 + 4 * k + m], (fx1 * fx1 + fy1 * fy1) * invFTrac02 - q1 * q1, muFloor);
          const lB = offLift + 12 * k + 3 * m;
          muIneq[lB] = updMu(muIneq[lB], cxM[m] * FxR + cyM[m] * FyR - 0.96, muFloor);
          muIneq[lB + 1] = updMu(muIneq[lB + 1], cxM[m] * FxR0 + cyM[m] * FyR0 - 0.96, muFloor);
          muIneq[lB + 2] = updMu(muIneq[lB + 2], cxM[m] * FxR1 + cyM[m] * FyR1 - 0.96, muFloor);

        } else {
          muIneq[offForce + 4 * k + m] = updMu(muIneq[offForce + 4 * k + m], (fxM * fxM + fyM * fyM) * invFTrac02 - 1.0, muFloor);
        }

        if (!hasElectrical && phys.physicsMode === "bordeaux") {
          const mOff = offMotorCap + (hasLoadTransfer ? 8 : 4) * k + (hasLoadTransfer ? 2 : 1) * m;
          if (hasLoadTransfer) {
            muIneq[mOff] = updMu(muIneq[mOff], (fx0 * fx0 + fy0 * fy0) * invFMotor2 - 1.0, muFloor);
            muIneq[mOff + 1] = updMu(muIneq[mOff + 1], (fx1 * fx1 + fy1 * fy1) * invFMotor2 - 1.0, muFloor);
          } else {
            muIneq[mOff] = updMu(muIneq[mOff], (fxM * fxM + fyM * fyM) * invFMotor2 - 1.0, muFloor);
          }
        }
      }

      if (hasElectrical) {
        const isStop0 = Boolean(fixed[b0 + 3] && fixed[b0 + 4] && fixed[b0 + 5] && curX[b0 + 3] === 0 && curX[b0 + 4] === 0 && curX[b0 + 5] === 0);
        const isStop1 = Boolean(fixed[b1 + 3] && fixed[b1 + 4] && fixed[b1 + 5] && curX[b1 + 3] === 0 && curX[b1 + 4] === 0 && curX[b1 + 5] === 0);
        const vxR0 = c0 * curX[b0 + 3] + s0 * curX[b0 + 4], vyR0 = -s0 * curX[b0 + 3] + c0 * curX[b0 + 4];
        const vxR1 = c1 * curX[b1 + 3] + s1 * curX[b1 + 4], vyR1 = -s1 * curX[b1 + 3] + c1 * curX[b1 + 4];
        const bus = phys.busModel;
        for (let e = 0; e < 2; e += 1) {
          const isStopE = e === 0 ? isStop0 : isStop1;
          const FxRE = e === 0 ? FxR0 : FxR1, FyRE = e === 0 ? FyR0 : FyR1;
          const vxRE = e === 0 ? vxR0 : vxR1, vyRE = e === 0 ? vyR0 : vyR1, wE = e === 0 ? curX[b0 + 5] : curX[b1 + 5];
          if (isStopE) {
            for (let m = 0; m < 4; m += 1) {
              const r0 = 2 * m, r1 = r0 + 1;
              const nT0 = nFlat[r0 * 5] * z0 + nFlat[r0 * 5 + 1] * z1 + nFlat[r0 * 5 + 2] * z2 + nFlat[r0 * 5 + 3] * z3 + nFlat[r0 * 5 + 4] * z4;
              const nT1 = nFlat[r1 * 5] * z0 + nFlat[r1 * 5 + 1] * z1 + nFlat[r1 * 5 + 2] * z2 + nFlat[r1 * 5 + 3] * z3 + nFlat[r1 * 5 + 4] * z4;
              const fxE = bpFlat[r0 * 3] * FxRE + bpFlat[r0 * 3 + 1] * FyRE + bpFlat[r0 * 3 + 2] * tau + nT0;
              const fyE = bpFlat[r1 * 3] * FxRE + bpFlat[r1 * 3 + 1] * FyRE + bpFlat[r1 * 3 + 2] * tau + nT1;
              const eB = offElec + 34 * k + 17 * e + 4 * m;
              muIneq[eB + 1] = updMu(muIneq[eB + 1], (fxE * fxE + fyE * fyE) * invFMotorCapElec2 - 1.0, muFloor);
            }
            continue;
          }
          const spU = [0, 0, 0, 0], fRU = [0, 0, 0, 0], vUArr = [0, 0, 0, 0];
          let pTot = 0;
          for (let m = 0; m < 4; m += 1) {
            const r0 = 2 * m, r1 = r0 + 1;
            const nT0 = nFlat[r0 * 5] * z0 + nFlat[r0 * 5 + 1] * z1 + nFlat[r0 * 5 + 2] * z2 + nFlat[r0 * 5 + 3] * z3 + nFlat[r0 * 5 + 4] * z4;
            const nT1 = nFlat[r1 * 5] * z0 + nFlat[r1 * 5 + 1] * z1 + nFlat[r1 * 5 + 2] * z2 + nFlat[r1 * 5 + 3] * z3 + nFlat[r1 * 5 + 4] * z4;
            const fxE = bpFlat[r0 * 3] * FxRE + bpFlat[r0 * 3 + 1] * FyRE + bpFlat[r0 * 3 + 2] * tau + nT0;
            const fyE = bpFlat[r1 * 3] * FxRE + bpFlat[r1 * 3 + 1] * FyRE + bpFlat[r1 * 3 + 2] * tau + nT1;
            const mvx = vxRE - wE * modRobot[m][1], mvy = vyRE + wE * modRobot[m][0];
            const sp = Math.sqrt(mvx * mvx + mvy * mvy + 4e-4);
            const fRoll = (fxE * mvx + fyE * mvy) / sp;
            spU[m] = sp; fRU[m] = fRoll;
            if (bus) {
              const cur = bus.cF * fRoll + bus.iFree;
              const vReq = bus.cSp * sp + bus.rW * cur;
              vUArr[m] = vReq;
              if (vReq * cur > 0) pTot += bus.perContact * vReq * cur;
            }
          }
          if (bus) {
            const vU = bus.vUnloaded;
            const d0 = 0.16 * vU * vU;
            const rawDisc = vU * vU - 4 * bus.rBat * pTot;
            let vBus: number;
            if (rawDisc >= d0) {
              vBus = 0.5 * (vU + Math.sqrt(rawDisc));
            } else {
              const s0 = Math.sqrt(d0);
              const p0 = (vU * vU - d0) / (4 * bus.rBat);
              vBus = 0.5 * (vU + s0) - (bus.rBat / s0) * (pTot - p0);
            }
            const vUsable = 0.988 * bus.usableScale * vBus;
            for (let m = 0; m < 4; m += 1) {
              const eB = offElec + 34 * k + 17 * e + 4 * m;
              muIneq[eB] = updMu(muIneq[eB], (vUArr[m] - vUsable) / vU, muFloor);
              muIneq[eB + 1] = updMu(muIneq[eB + 1], fRU[m] / fMotorCapElec - 1.0, muFloor);
              muIneq[eB + 2] = updMu(muIneq[eB + 2], -fRU[m] / fBrakeCapElec - 1.0, muFloor);
              muIneq[eB + 3] = updMu(muIneq[eB + 3], fRU[m] / fStallLine + spU[m] / rawFreeSpeedElec - 1.0, muFloor);
            }
            const minIdx = offElec + 34 * k + 17 * e + 16;
            muIneq[minIdx] = updMu(muIneq[minIdx], (bus.minBusV / 0.988 - vBus) / vU, muFloor);
          } else {
            for (let m = 0; m < 4; m += 1) {
              const eB = offElec + 34 * k + 17 * e + 4 * m;
              muIneq[eB] = updMu(muIneq[eB], fRU[m] / fStallLine + spU[m] / rawFreeSpeedElec - 1.0, muFloor);
              muIneq[eB + 1] = updMu(muIneq[eB + 1], fRU[m] / fMotorCapElec - 1.0, muFloor);
              muIneq[eB + 2] = updMu(muIneq[eB + 2], -fRU[m] / fBrakeCapElec - 1.0, muFloor);
            }
          }
        }
      }

      if (phys.physicsMode === "bordeaux") {
        const vx0 = curX[b0 + 3], vy0 = curX[b0 + 4], vx1 = curX[b1 + 3], vy1 = curX[b1 + 4];
        const v0 = Math.sqrt(vx0 * vx0 + vy0 * vy0 + 1e-4);
        const v1 = Math.sqrt(vx1 * vx1 + vy1 * vy1 + 1e-4);
        const dv = v1 - v0, sm = Math.sqrt(dv * dv + 1e-4), vHi = 0.5 * (v0 + v1 + sm);
        const aTan1 = (vx1 * ax + vy1 * ay) / v1;
        const aDec0 = -(vx0 * ax + vy0 * ay) / v0;
        muIneq[offEmf + k] = updMu(muIneq[offEmf + k], aTan1 / aMotorChassis + vHi / rawFreeSpeedElec - 1.0, muFloor);
        muIneq[offALim + k] = updMu(muIneq[offALim + k], (ax * ax + ay * ay) * invALim2 - 1.0, muFloor);
        muIneq[offATan + 2 * k] = updMu(muIneq[offATan + 2 * k], aTan1 / intATanPos[k] - 1.0, muFloor);
        muIneq[offATan + 2 * k + 1] = updMu(muIneq[offATan + 2 * k + 1], aDec0 / intATanNeg[k] - 1.0, muFloor);
        const alL = intAlphaLim[k];
        muIneq[offAlphaLim + k] = updMu(muIneq[offAlphaLim + k], (alpha * alpha) / (alL * alL) - 1.0, muFloor);
      }

      const effR = segEffR[s];
      if (effR !== null) {
        if (effR === 0) {
          const slot = 3 * k + 1;
          const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
          const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
          const ex = mx - midProjX[slot], ey = my - midProjY[slot];
          lamShapeMid[k] += rhoEq * (ex * midProjNx[slot] + ey * midProjNy[slot]);
        } else {
          const invR2 = 1 / (effR * effR);
          for (let q = 0; q < 3; q += 1) {
            const [w0q, w1q, wvq] = shapeSubW[q];
            const slot = 3 * k + q;
            const mx = w0q * curX[b0] + w1q * curX[b1] + wvq * dt * (curX[b0 + 3] - curX[b1 + 3]);
            const my = w0q * curX[b0 + 1] + w1q * curX[b1 + 1] + wvq * dt * (curX[b0 + 4] - curX[b1 + 4]);
            const ex = mx - midProjX[slot], ey = my - midProjY[slot];
            if (midProjEnd[slot]) muIneq[offShapeMid + slot] = updMu(muIneq[offShapeMid + slot], (ex * ex + ey * ey) * invR2 - 1.0, muFloor);
            else {
              const en = ex * midProjNx[slot] + ey * midProjNy[slot];
              muIneq[offShapeMid + slot] = updMu(muIneq[offShapeMid + slot], (en * en) * invR2 - 1.0, muFloor);
            }
          }
        }
      }

      if (useObstacles && obstacleModel) {
        const cullDist = obstacleModel.radius + obsMargin + 0.35;
        const obsSubWeights: readonly [number, number, number, number][] = [
          [0.84375, 0.15625, 0.140625, -0.046875],
          [0.5, 0.5, 0.125, -0.125],
          [0.15625, 0.84375, 0.046875, -0.140625],
        ];
        for (let si = 0; si < 3; si += 1) {
          const [w00, w01, w10, w11] = obsSubWeights[si];
          const mx = w00 * curX[b0] + w01 * curX[b1] + dt * (w10 * curX[b0 + 3] + w11 * curX[b1 + 3]);
          const my = w00 * curX[b0 + 1] + w01 * curX[b1 + 1] + dt * (w10 * curX[b0 + 4] + w11 * curX[b1 + 4]);
          const mh = w00 * curX[b0 + 2] + w01 * curX[b1 + 2] + dt * (w10 * curX[b0 + 5] + w11 * curX[b1 + 5]);
          const slotBase = offObsMid + (3 * k + si) * nObs;
          for (let oi = 0; oi < nObs; oi += 1) {
            const obs = obstacleModel.obstacles[oi];
            if (Math.max(0, obs.xMin - mx, mx - obs.xMax) > cullDist || Math.max(0, obs.yMin - my, my - obs.yMax) > cullDist) continue;
            const clr = rotatedFootprintBoxClearance(mx, my, mh, obstacleModel.vertices, obs);
            muIneq[slotBase + oi] = updMu(muIneq[slotBase + oi], (obsMargin - clr.clearanceM) * invObsScale, muFloor);
          }
        }
      }
    }

    for (let fi = 0; fi < frechetPins.length; fi += 1) {
      const pin = frechetPins[fi];
      const b0 = 6 * pin.k, b1 = 6 * (pin.k + 1);
      const w0p = 1 - pin.u, w1p = pin.u;
      const ex = w0p * curX[b0] + w1p * curX[b1] - pin.qx;
      const ey = w0p * curX[b0 + 1] + w1p * curX[b1 + 1] - pin.qy;
      muIneq[offFrechetPin + fi] = updMu(muIneq[offFrechetPin + fi], (ex * ex + ey * ey) / (pin.effR * pin.effR) - 1.0, muFloor);
    }

    for (let pi = 0; pi < midPointCons.length; pi += 1) {
      const pc = midPointCons[pi], k = pc.k, s = segOf[k], dt = curT[s] / intervals[s];
      const b0 = 6 * k, b1 = 6 * (k + 1);
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const mh = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (curX[b0 + 5] - curX[b1 + 5]);
      const ex = mx + Math.cos(mh) * pc.rx - Math.sin(mh) * pc.ry - pc.tx;
      const ey = my + Math.sin(mh) * pc.rx + Math.cos(mh) * pc.ry - pc.ty;
      muIneq[offPtMid + pi] = updMu(muIneq[offPtMid + pi], (ex * ex + ey * ey) * pc.invR2 - 1.0, muFloor);
    }

    for (let k = 0; k < nNodes; k += 1) {
      const b = 6 * k;
      const x = curX[b], y = curX[b + 1], h = curX[b + 2], vx = curX[b + 3], vy = curX[b + 4], w = curX[b + 5];
      const co = Math.cos(h), sn = Math.sin(h), vxR = co * vx + sn * vy, vyR = -sn * vx + co * vy;
      for (let m = 0; m < 4; m += 1) {
        const mvx = vxR - w * modRobot[m][1], mvy = vyR + w * modRobot[m][0];
        muIneq[offMod + 4 * k + m] = updMu(muIneq[offMod + 4 * k + m], (mvx * mvx + mvy * mvy) * invVMax2 - 1.0, muFloor);
      }
      if (phys.physicsMode === "bordeaux") {
        muIneq[offVLim + k] = updMu(muIneq[offVLim + k], (vx * vx + vy * vy) / (nodeVLim[k] * nodeVLim[k]) - 1.0, muFloor);
        muIneq[offWLim + k] = updMu(muIneq[offWLim + k], (w * w) / (nodeWLim[k] * nodeWLim[k]) - 1.0, muFloor);
      }
      const effR = segEffR[nodeSeg[k]];
      if (effR !== null && !fixed[b]) {
        const ex = x - nodeProjX[k], ey = y - nodeProjY[k];
        if (effR === 0) {
          lamShapeNode[k] += rhoEq * (ex * nodeProjNx[k] + ey * nodeProjNy[k]);
        } else if (nodeProjEnd[k]) {
          muIneq[offShapeNode + k] = updMu(muIneq[offShapeNode + k], (ex * ex + ey * ey) / (effR * effR) - 1.0, muFloor);
        } else {
          const en = ex * nodeProjNx[k] + ey * nodeProjNy[k];
          muIneq[offShapeNode + k] = updMu(muIneq[offShapeNode + k], (en * en) / (effR * effR) - 1.0, muFloor);
        }
      }
      if (useObstacles && obstacleModel) {
        const cullDist = obstacleModel.radius + obsMargin + 0.35;
        for (let oi = 0; oi < nObs; oi += 1) {
          const obs = obstacleModel.obstacles[oi];
          if (Math.max(0, obs.xMin - x, x - obs.xMax) > cullDist || Math.max(0, obs.yMin - y, y - obs.yMax) > cullDist) continue;
          const clr = rotatedFootprintBoxClearance(x, y, h, obstacleModel.vertices, obs);
          muIneq[offObsNode + k * nObs + oi] = updMu(muIneq[offObsNode + k * nObs + oi], (obsMargin - clr.clearanceM) * invObsScale, muFloor);
        }
        if (x < FIELD_X_MIN + cullDist || x > FIELD_X_MAX - cullDist || y < FIELD_Y_MIN + cullDist || y > FIELD_Y_MAX - cullDist) {
          const verts = obstacleModel.vertices;
          const wBase = offWall + 4 * nVerts * k;
          for (let vi = 0; vi < nVerts; vi += 1) {
            const wx = x + co * verts[vi].x - sn * verts[vi].y;
            const wy = y + sn * verts[vi].x + co * verts[vi].y;
            muIneq[wBase + 4 * vi] = updMu(muIneq[wBase + 4 * vi], (FIELD_X_MIN + wallMargin - wx) * invObsScale, muFloor);
            muIneq[wBase + 4 * vi + 1] = updMu(muIneq[wBase + 4 * vi + 1], (wx - (FIELD_X_MAX - wallMargin)) * invObsScale, muFloor);
            muIneq[wBase + 4 * vi + 2] = updMu(muIneq[wBase + 4 * vi + 2], (FIELD_Y_MIN + wallMargin - wy) * invObsScale, muFloor);
            muIneq[wBase + 4 * vi + 3] = updMu(muIneq[wBase + 4 * vi + 3], (wy - (FIELD_Y_MAX - wallMargin)) * invObsScale, muFloor);
          }
        }
      }
    }

    for (let ei = 0; ei < exactPointEqs.length; ei += 1) {
      const ep = exactPointEqs[ei], b = 6 * ep.k, h = curX[b + 2];
      lamExactPt[2 * ei] += rhoEq * (curX[b] + Math.cos(h) * ep.rx - Math.sin(h) * ep.ry - ep.tx);
      lamExactPt[2 * ei + 1] += rhoEq * (curX[b + 1] + Math.sin(h) * ep.rx + Math.cos(h) * ep.ry - ep.ty);
    }

    for (let pi = 0; pi < nodePointCons.length; pi += 1) {
      const pc = nodePointCons[pi], b = 6 * pc.k, h = curX[b + 2];
      const ex = curX[b] + Math.cos(h) * pc.rx - Math.sin(h) * pc.ry - pc.tx;
      const ey = curX[b + 1] + Math.sin(h) * pc.rx + Math.cos(h) * pc.ry - pc.ty;
      muIneq[offPtNode + pi] = updMu(muIneq[offPtNode + pi], (ex * ex + ey * ey) * pc.invR2 - 1.0, muFloor);
    }

    for (let ai = 0; ai < nodeAimCons.length; ai += 1) {
      const ac = nodeAimCons[ai], b = 6 * ac.k, h = curX[b + 2];
      const px = curX[b] + Math.cos(h) * ac.rx - Math.sin(h) * ac.ry;
      const py = curX[b + 1] + Math.sin(h) * ac.rx + Math.cos(h) * ac.ry;
      const dx = ac.tx - px, dy = ac.ty - py;
      const r = Math.hypot(dx, dy);
      if (r < 1e-5) continue;
      const phi = h + ac.yawOff;
      const sinErr = (dx * Math.sin(phi) - dy * Math.cos(phi)) / r;
      const cosErr = (dx * Math.cos(phi) + dy * Math.sin(phi)) / r;
      const aBase = offAim + 3 * ai;
      muIneq[aBase] = updMu(muIneq[aBase], sinErr - ac.sinTol, muFloor);
      muIneq[aBase + 1] = updMu(muIneq[aBase + 1], -sinErr - ac.sinTol, muFloor);
      muIneq[aBase + 2] = updMu(muIneq[aBase + 2], ac.cosTol - cosErr, muFloor);
    }

    for (let ai = 0; ai < midAimCons.length; ai += 1) {
      const ac = midAimCons[ai], k = ac.k, s = segOf[k], dt = curT[s] / intervals[s];
      const b0 = 6 * k, b1 = 6 * (k + 1);
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const mh = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (curX[b0 + 5] - curX[b1 + 5]);
      const px = mx + Math.cos(mh) * ac.rx - Math.sin(mh) * ac.ry;
      const py = my + Math.sin(mh) * ac.rx + Math.cos(mh) * ac.ry;
      const dx = ac.tx - px, dy = ac.ty - py;
      const r = Math.hypot(dx, dy);
      if (r < 1e-5) continue;
      const phi = mh + ac.yawOff;
      const sinErr = (dx * Math.sin(phi) - dy * Math.cos(phi)) / r;
      const cosErr = (dx * Math.cos(phi) + dy * Math.sin(phi)) / r;
      const aBase = offAimMid + 3 * ai;
      muIneq[aBase] = updMu(muIneq[aBase], sinErr - ac.sinTol, muFloor);
      muIneq[aBase + 1] = updMu(muIneq[aBase + 1], -sinErr - ac.sinTol, muFloor);
      muIneq[aBase + 2] = updMu(muIneq[aBase + 2], ac.cosTol - cosErr, muFloor);
    }

    for (let ti = 0; ti < tangentNodes.length; ti += 1) {
      const k = tangentNodes[ti], b = 6 * k;
      const h = curX[b + 2];
      let dirX = curX[b + 3], dirY = curX[b + 4];
      if (fixed[b + 3] && fixed[b + 4] && dirX === 0 && dirY === 0) {
        if (k > 0) { dirX = curX[b] - curX[b - 6]; dirY = curX[b + 1] - curX[b - 5]; }
        else if (k < N) { dirX = curX[b + 6] - curX[b]; dirY = curX[b + 7] - curX[b + 1]; }
      }
      const v = Math.sqrt(dirX * dirX + dirY * dirY + 1e-4);
      const ux = dirX / v, uy = dirY / v;
      lamTangent[ti] += rhoEq * (ux * Math.sin(h) - uy * Math.cos(h));
      muIneq[offTanDir + ti] = updMu(muIneq[offTanDir + ti], 0.5 - (ux * Math.cos(h) + uy * Math.sin(h)), muFloor);
    }
  };

  const negGX = new Float64Array(nX);
  const negGT = new Float64Array(segCount);
  const dZ = new Float64Array(nZ);
  const trialX = new Float64Array(nX);
  const trialT = new Float64Array(segCount);
  const trialZ = new Float64Array(nZ);

  let totalNewton = 0;
  let lastViol = { maxEq: Number.POSITIVE_INFINITY, maxIneq: Number.POSITIVE_INFINITY };

  for (let outer = 0; outer < maxOuter; outer += 1) {
    let damp = 1e-3;
    const maxInner = outer < 2 ? 12 : 8;
    for (let inner = 0; inner < maxInner; inner += 1) {
      const cur = evalAL(X, T, Z, true);
      let gradInf = 0;
      for (let i = 0; i < nX; i += 1) {
        const v = Math.abs(gX[i]);
        if (v > gradInf) gradInf = v;
        negGX[i] = -gX[i];
      }
      for (let s = 0; s < segCount; s += 1) {
        const v = Math.abs(gT[s]);
        if (v > gradInf) gradInf = v;
        negGT[s] = -gT[s];
      }
      for (let i = 0; i < nZ; i += 1) {
        const v = Math.abs(savedGz[i]);
        if (v > gradInf) gradInf = v;
      }
      if (gradInf < 1e-3) break;

      let step: { dx: Float64Array; dT: Float64Array } | null = null;
      for (let tr = 0; tr < 9; tr += 1) {
        step = solveBorderedBanded(nX, bw, segCount, A, B, Cmat, negGX, negGT, damp);
        if (step) {
          let maxRelT = 0;
          for (let s = 0; s < segCount; s += 1) maxRelT = Math.max(maxRelT, Math.abs(step.dT[s]) / Math.max(0.08, T[s]));
          if (maxRelT <= 0.45 || damp > 1e3) break;
        }
        damp = Math.max(1e-2, damp * 8);
      }
      if (!step) break;

      for (let k = 0; k < N; k += 1) {
        const s = segOf[k], b0 = 6 * k, b1 = 6 * (k + 1), vOff = 45 * k, zOff = 5 * k;
        const du0 = step.dx[b0 + 2], du1 = step.dx[b0 + 3], du2 = step.dx[b0 + 4], du3 = step.dx[b0 + 5];
        const du4 = step.dx[b1 + 2], du5 = step.dx[b1 + 3], du6 = step.dx[b1 + 4], du7 = step.dx[b1 + 5];
        const du8 = step.dT[s];
        for (let p = 0; p < 5; p += 1) {
          const row = vOff + 9 * p;
          dZ[zOff + p] = -(savedV0[zOff + p]
            + savedV[row] * du0 + savedV[row + 1] * du1 + savedV[row + 2] * du2 + savedV[row + 3] * du3
            + savedV[row + 4] * du4 + savedV[row + 5] * du5 + savedV[row + 6] * du6 + savedV[row + 7] * du7
            + savedV[row + 8] * du8);
        }
      }

      let gd = -cur.sumGzV0;
      for (let i = 0; i < nX; i += 1) gd += gX[i] * step.dx[i];
      for (let s = 0; s < segCount; s += 1) gd += gT[s] * step.dT[s];
      if (gd >= 0) {
        damp = Math.max(1e-2, damp * 10);
        continue;
      }

      let alpha = 1.0;
      for (let s = 0; s < segCount; s += 1) {
        const tMinS = prob.segMinT[s];
        if (T[s] + alpha * step.dT[s] < tMinS) alpha = Math.min(alpha, (0.8 * (tMinS - T[s])) / step.dT[s]);
      }
      let accepted = false;
      for (let ls = 0; ls < 12; ls += 1) {
        for (let i = 0; i < nX; i += 1) trialX[i] = fixed[i] ? X[i] : X[i] + alpha * step.dx[i];
        for (let s = 0; s < segCount; s += 1) trialT[s] = T[s] + alpha * step.dT[s];
        for (let i = 0; i < nZ; i += 1) trialZ[i] = Z[i] + alpha * dZ[i];
        const next = evalAL(trialX, trialT, trialZ, false);
        if (next.obj <= cur.obj + 1e-4 * alpha * gd) {
          X.set(trialX);
          T.set(trialT);
          Z.set(trialZ);
          accepted = true;
          break;
        }
        alpha *= 0.5;
      }
      totalNewton += 1;
      if (!accepted) {
        damp *= 10;
        if (damp > 1e5) break;
      } else if (alpha >= 0.5) {
        damp = Math.max(1e-6, damp * 0.3);
        if (hasAnyShape && inner % 2 === 1) updateShapeProjections(X, T);
      } else if (alpha < 0.125) {
        damp = Math.min(1e3, damp * 2.5);
      }
    }

    const post = evalAL(X, T, Z, false);
    lastViol = post;
    const muFloor = Math.max(2e-5, 0.02 * Math.pow(0.42, outer + 1));
    updateMultipliers(X, T, Z, muFloor);
    if (post.maxEq < 2e-4 && post.maxIneq < 2e-3 && outer >= 5) break;
    rhoEq = Math.min(80000, rhoEq * 2.4);
    rhoIneq = Math.min(400, rhoIneq * 1.75);
    rhoQuad = Math.min(30000, rhoQuad * 2.5);
  }

  return {
    converged: lastViol.maxEq < 2e-3 && lastViol.maxIneq < 0.02,
    X,
    T,
    Z,
    newtonIters: totalNewton,
    maxEq: lastViol.maxEq,
    maxIneq: lastViol.maxIneq,
  };
}

/** Build an initial (X, T) guess from Bordeaux planPath, a homotopy chain, or point-rule swivel arc. */
function buildWarmStart(
  prob: PreparedProblem,
  phys: ResolvedPhysics,
  seedPlan: { samples: TrajectorySample[]; waypointSampleIndices?: number[] } | null,
  homotopyChains: ControlPoint[][] | null,
): { X: Float64Array; T: Float64Array } {
  const { pathDoc, segCount, intervals, wpNode, nNodes, pointRules, aimRules } = prob;
  const rawWps = pathDoc.waypoints;
  const X = new Float64Array(6 * nNodes);
  const T = new Float64Array(segCount);

  const wpHead = new Float64Array(rawWps.length);
  wpHead[0] = rawWps[0].theta * DEG;
  for (let w = 1; w < rawWps.length; w += 1) {
    wpHead[w] = wpHead[w - 1] + movingTurnDelta(wpHead[w - 1], rawWps[w].theta * DEG, rawWps[w].rotationDirection);
  }

  const wIdx = seedPlan?.waypointSampleIndices;
  if (!homotopyChains && seedPlan && seedPlan.samples.length >= 2 && wIdx && wIdx.length === rawWps.length) {
    const seedSmps = samplesFromBordeaux(seedPlan.samples);
    for (let s = 0; s < segCount; s += 1) {
      const t0s = seedPlan.samples[wIdx[s]].t;
      const t1s = seedPlan.samples[wIdx[s + 1]].t;
      T[s] = Math.max(0.08, t1s - t0s);
      for (let j = 0; j <= intervals[s]; j += 1) {
        if (s > 0 && j === 0) continue;
        const k = wpNode[s] + j;
        const q = interpSeedAt(seedSmps, t0s + (T[s] * j) / intervals[s]);
        X[6 * k] = q.x;
        X[6 * k + 1] = q.y;
        X[6 * k + 2] = k === 0 ? wpHead[0] : X[6 * (k - 1) + 2] + wrapRadians(q.h - X[6 * (k - 1) + 2]);
        X[6 * k + 3] = q.vx;
        X[6 * k + 4] = q.vy;
        X[6 * k + 5] = q.omega;
      }
    }
  } else {
    for (let s = 0; s < segCount; s += 1) {
      const chain = homotopyChains ? homotopyChains[s] : (prob.segShapeLimit[s] !== null && prob.polylines[s]?.points.length >= 2 ? prob.polylines[s].points : [rawWps[s], rawWps[s + 1]]);
      const sampleEnd = sampleChainAt(chain, 1);
      const len = sampleEnd.len;
      const dh = Math.abs(wpHead[s + 1] - wpHead[s]);
      T[s] = Math.max(Math.min(0.18, prob.segMinT[s] * 3), len / (0.65 * phys.vLim) + Math.min(0.12, len / Math.max(1.0, 2 * phys.vLim)), dh / (0.65 * phys.wLim) + (dh > 0.05 ? 0.1 : 0));
      for (let j = 0; j <= intervals[s]; j += 1) {
        if (s > 0 && j === 0) continue;
        const k = wpNode[s] + j;
        const u = j / intervals[s];
        const pt = sampleChainAt(chain, u);
        X[6 * k] = pt.x;
        X[6 * k + 1] = pt.y;
        X[6 * k + 2] = wpHead[s] + (wpHead[s + 1] - wpHead[s]) * u;
        const speed = len / T[s];
        X[6 * k + 3] = pt.tx * speed;
        X[6 * k + 4] = pt.ty * speed;
        X[6 * k + 5] = (wpHead[s + 1] - wpHead[s]) / T[s];
      }
    }
  }

  // General rule-aware warm start: for any KeepPartNearPoint rule (single waypoint or stretch),
  // place chassis along the exact geometric locus p = target - R(h) * partOffset and blend shifts smoothly.
  for (const pr of pointRules) {
    const w0 = pr.startWaypoint;
    const w1 = pr.endWaypoint ?? pr.startWaypoint;
    const k0 = wpNode[w0];
    const k1 = wpNode[w1];
    if (w1 === w0) {
      let h = X[6 * k0 + 2];
      // If heading is free on an incoming tangent stretch, estimate arrival heading from incoming chord
      if (w0 > 0 && !rawWps[w0].thetaOn && segmentHeadingLaws(pathDoc, false)[w0 - 1] === "tangent") {
        const prevWp = rawWps[w0 - 1];
        h = Math.atan2(pr.targetM.y - prevWp.y, pr.targetM.x - prevWp.x);
        X[6 * k0 + 2] = h;
      }
      const co = Math.cos(h), sn = Math.sin(h);
      const targetCx = pr.targetM.x - (co * pr.partOffsetM.x - sn * pr.partOffsetM.y);
      const targetCy = pr.targetM.y - (sn * pr.partOffsetM.x + co * pr.partOffsetM.y);
      const dx = targetCx - X[6 * k0];
      const dy = targetCy - X[6 * k0 + 1];
      if (w0 > 0) {
        const kPrev = wpNode[w0 - 1];
        const span = Math.max(1, k0 - kPrev);
        for (let k = kPrev + 1; k <= k0; k += 1) {
          const u = (k - kPrev) / span;
          X[6 * k] += dx * u;
          X[6 * k + 1] += dy * u;
        }
      } else {
        X[6 * k0] = targetCx;
        X[6 * k0 + 1] = targetCy;
      }
      if (w0 < rawWps.length - 1) {
        const kNext = wpNode[w0 + 1];
        const span = Math.max(1, kNext - k0);
        for (let k = k0 + 1; k < kNext; k += 1) {
          const u = 1 - (k - k0) / span;
          X[6 * k] += dx * u;
          X[6 * k + 1] += dy * u;
        }
      }
      // Smoothly recompute velocities on adjacent segments after shifting
      for (const s of [w0 - 1, w0]) {
        if (s < 0 || s >= segCount) continue;
        const dt = T[s] / intervals[s];
        const ks = wpNode[s], ke = wpNode[s + 1];
        for (let k = ks + 1; k < ke; k += 1) {
          X[6 * k + 3] = (X[6 * (k + 1)] - X[6 * (k - 1)]) / (2 * dt);
          X[6 * k + 4] = (X[6 * (k + 1) + 1] - X[6 * (k - 1) + 1]) / (2 * dt);
        }
      }
      continue;
    }
    const h0 = X[6 * k0 + 2];
    const h1 = X[6 * k1 + 2];
    const dh = h1 - h0;
    const totalT = Math.max(0.25, Math.abs(dh) / (0.6 * phys.wLim) + 0.15);
    const segSpan = w1 - w0;
    for (let s = w0; s < w1; s += 1) T[s] = Math.max(T[s], totalT / segSpan);
    for (let k = k0; k <= k1; k += 1) {
      const u = (k - k0) / Math.max(1, k1 - k0);
      const h = h0 + dh * u;
      const co = Math.cos(h), sn = Math.sin(h);
      const offX = co * pr.partOffsetM.x - sn * pr.partOffsetM.y;
      const offY = sn * pr.partOffsetM.x + co * pr.partOffsetM.y;
      const cx = pr.targetM.x - offX;
      const cy = pr.targetM.y - offY;
      X[6 * k] = cx;
      X[6 * k + 1] = cy;
      X[6 * k + 2] = h;
      const omega = dh / totalT;
      X[6 * k + 3] = offY * omega;
      X[6 * k + 4] = -offX * omega;
      X[6 * k + 5] = omega;
    }
  }

  // General aim-rule warm start: orient headings along aim stretches toward target
  for (const ar of aimRules) {
    const k0 = wpNode[ar.startWaypoint];
    const k1 = wpNode[ar.endWaypoint];
    const rx = ar.partOffsetM?.x ?? 0;
    const ry = ar.partOffsetM?.y ?? 0;
    const yawOff = ar.yawOffsetRad ?? 0;
    for (let k = k0; k <= k1; k += 1) {
      if (k === 0 || k === wpNode[wpNode.length - 1] || (rawWps.some((_, w) => wpNode[w] === k && rawWps[w].thetaOn))) continue;
      const dx = ar.targetM.x - (X[6 * k] + Math.cos(X[6 * k + 2]) * rx - Math.sin(X[6 * k + 2]) * ry);
      const dy = ar.targetM.y - (X[6 * k + 1] + Math.sin(X[6 * k + 2]) * rx + Math.cos(X[6 * k + 2]) * ry);
      if (Math.hypot(dx, dy) < 0.20) continue;
      const desired = Math.atan2(dy, dx) - yawOff;
      X[6 * k + 2] = k === 0 ? desired : X[6 * (k - 1) + 2] + wrapRadians(desired - X[6 * (k - 1) + 2]);
    }
  }

  return { X, T };
}

/**
 * Main unified prototype entry point: solves path, heading, wheel forces, and timing together
 * under waypoints, shape limits (per path & per stretch), Bordeaux physics (or matched-choreo),
 * followability regularization, headings, look-at, height-gated obstacles, and general part rules.
 */
export function solveGeneratePrototype(input: GeneratePrototypeInput): GeneratePrototypeResult {
  const tStart = performance.now();
  const { path: pathDoc, robot } = input;
  const opts = input.options ?? {};
  const physicsMode = opts.physicsMode ?? "bordeaux";
  const followability = opts.followability ?? (physicsMode === "matched-choreo" ? "fast" : "balanced");

  const emptyFailure = (
    failureKind: GeneratePrototypeResult["failureKind"],
    reason: string,
    extra: Partial<GeneratePrototypeResult> = {},
  ): GeneratePrototypeResult => ({
    ok: false,
    reason,
    failureKind,
    physicsMode,
    followability,
    totalTimeS: Number.NaN,
    solveMs: performance.now() - tStart,
    newtonIters: 0,
    maxKinematicResidual: Number.POSITIVE_INFINITY,
    maxConstraintViolation: Number.POSITIVE_INFINITY,
    curveDeviation: {
      maxFwdM: Number.NaN,
      maxRevM: Number.NaN,
      maxBidirM: Number.NaN,
      maxFrechetM: Number.NaN,
      perSegmentFwdM: [],
      perSegmentFwdLowerM: [],
      perSegmentRevM: [],
      perSegmentFrechetM: [],
      perSegmentEpsCurveM: [],
      perSegmentInconclusive: [],
    },
    partRuleMaxDistM: [],
    aimRuleMaxErrDeg: [],
    bordeauxValidation: { valid: false, violationCount: 0, kinds: [] },
    minWheelLoadFrac: Number.NaN,
    electricalValid: false,
    electricalEvaluated: false,
    exportedForcesValid: false,
    routeSafetyValid: false,
    subdivisionValid: false,
    usedNoSlowerGuard: false,
    samples: [],
    bordeauxSamples: [],
    waypointSampleIndices: [],
    solvedRollingForces: [],
    exportedModuleForces: [],
    ...extra,
  });

  if (robot.drive !== "swerve") {
    return emptyFailure("unsupported", "Generate prototype supports swerve robots only (tank drive stays on Normal planning).");
  }
  if (!pathDoc.waypoints || pathDoc.waypoints.length < 2) {
    return emptyFailure("unsupported", "Path requires at least 2 waypoints.");
  }
  if (pathDoc.driveBackward) {
    return emptyFailure("unsupported", "Generate prototype does not yet cover driveBackward tangent reversal.");
  }
  if (pathDoc.waypoints.some((w) => w.turnInPlace || w.jiggle)) {
    return emptyFailure("unsupported", "Generate prototype does not yet cover turn-in-place or jiggle actions.");
  }
  if (pathDoc.waypoints.slice(0, -1).some((w) => w.segType === "arc" || w.segType === "clothoid")) {
    return emptyFailure("unsupported", "Generate prototype currently covers bezier and line segments (not arc/clothoid).");
  }
  if ((pathDoc.constraints.maxJerk ?? 0) > 0 || (pathDoc.constraints.maxAngJerk ?? 0) > 0) {
    return emptyFailure("unsupported", "Generate prototype does not yet enforce authored hard maxJerk / maxAngJerk constraints.");
  }

  let phys: ResolvedPhysics;
  try {
    phys = resolvePhysics(pathDoc, robot, physicsMode, followability, opts.followabilityOverrides, opts.matchedChoreo);
  } catch (err) {
    return emptyFailure("unsupported", err instanceof Error ? err.message : String(err));
  }

  const segCount = pathDoc.waypoints.length - 1;
  const curveSmoothing = opts.curveSmoothing ?? "legacy";
  const polylines = buildDrawnPolylines(pathDoc, 128, curveSmoothing);
  const freePositions = new Set<number>(opts.freeWaypointPositions ?? []);

  // Collect general rules + automatic lookAt rules from path waypoints
  const pointRules: GeneratePointRule[] = [];
  const aimRules: GenerateAimRule[] = [];
  for (const r of opts.rules ?? []) {
    if (r.kind === "keepPartNearPoint") pointRules.push(r);
    else if (r.kind === "aimPartAtPoint") aimRules.push(r);
  }
  const laws = segmentHeadingLaws(pathDoc, false);
  for (let s = 0; s < segCount; s += 1) {
    const la = pathDoc.waypoints[s].segmentLookAt;
    if (laws[s].startsWith("lookAt:") && la) {
      aimRules.push({
        kind: "aimPartAtPoint",
        targetM: { x: la.x, y: la.y },
        toleranceRad: LOOK_AT_DEFAULT_TOL_RAD,
        startWaypoint: s,
        endWaypoint: s + 1,
        label: `Look at (${la.x.toFixed(2)}, ${la.y.toFixed(2)})`,
      });
    }
  }

  // Resolve per-stretch shape limit (0 = exact, >0 = meters, null = free)
  const defaultShapeM = opts.shape !== undefined
    ? opts.shape.maxDeviationM
    : physicsMode === "matched-choreo"
      ? null
      : 0.10;
  const segOverrides = opts.shape?.segmentMaxDeviationM ?? {};
  const segShapeLimit: (number | null)[] = [];
  for (let s = 0; s < segCount; s += 1) {
    if (Object.prototype.hasOwnProperty.call(segOverrides, s)) {
      const v = segOverrides[s];
      segShapeLimit.push(v === null || !Number.isFinite(v) ? null : Math.max(0, v));
    } else {
      // If a KeepPartNearPoint rule spans stretch s and user did not explicitly override s,
      // default stretch s to rule-guided (free) so swivels are not blocked by a straight-line tube.
      const coveredByPointRule = pointRules.some(
        (pr) => pr.startWaypoint <= s && (pr.endWaypoint ?? pr.startWaypoint) >= s + 1,
      );
      if (coveredByPointRule) {
        segShapeLimit.push(null);
      } else {
        segShapeLimit.push(defaultShapeM === null || !Number.isFinite(defaultShapeM) ? null : Math.max(0, defaultShapeM));
      }
    }
  }

  // Choose collocation intervals per segment (denser on long/0cm/obstacle/swivel stretches)
  const baseInts = opts.intervalsPerSegment ?? 20;
  const intervals: number[] = [];
  for (let s = 0; s < segCount; s += 1) {
    const polyPts = polylines[s].points;
    const sLen = polyPts[polyPts.length - 1].s - polyPts[0].s;
    const hasPointRule = pointRules.some((pr) => pr.startWaypoint <= s && (pr.endWaypoint ?? pr.startWaypoint) >= s + 1);
    const hasAimRule = aimRules.some((ar) => ar.startWaypoint <= s && ar.endWaypoint >= s + 1);
    let m = baseInts;
    if (segShapeLimit[s] === 0) m = Math.max(m, 28);
    if (sLen > 6.0) m = Math.max(m, Math.min(36, Math.ceil(sLen * 4)));
    if (hasAimRule) m = Math.max(m, 28);
    if (hasPointRule) {
      m = Math.max(m, 24);
    } else if (physicsMode === "bordeaux" && sLen < 0.45) {
      // Avoid sub-2 ms knots on ultra-short legs where Newton residual / dt^2 inflates 3-pt FD curvature
      const dH = Math.abs(wrapRadians((pathDoc.waypoints[s + 1].theta - pathDoc.waypoints[s].theta) * DEG));
      const shortCap = Math.max(4, Math.ceil(sLen / 0.025), Math.ceil(dH / 0.15));
      m = Math.min(m, shortCap);
    }
    intervals.push(m);
  }
  const segMinT = new Float64Array(segCount);
  for (let s = 0; s < segCount; s += 1) {
    const polyPts = polylines[s].points;
    const sLen = polyPts[polyPts.length - 1].s - polyPts[0].s;
    segMinT[s] = Math.min(0.03, Math.max(0.005, (0.45 * sLen) / Math.max(0.5, phys.vLim)));
  }
  const wpNode = [0];
  for (let s = 0; s < segCount; s += 1) wpNode.push(wpNode[s] + intervals[s]);
  const N = wpNode[segCount];
  const nNodes = N + 1;
  const segOf = new Int32Array(N);
  for (let s = 0; s < segCount; s += 1) {
    for (let k = wpNode[s]; k < wpNode[s + 1]; k += 1) segOf[k] = s;
  }

  // Obstacles setup
  const useObstacles = opts.obstacles?.enabled ?? (physicsMode === "bordeaux");
  const clearanceMarginM = opts.obstacles?.clearanceMarginM ?? 0.01;
  const obstacleModel = useObstacles ? buildObstacleModel(robot, opts.obstacles?.extraBoxes) : null;

  if (useObstacles && obstacleModel) {
    const blocked = findBlockedWaypoint(pathDoc, obstacleModel, freePositions);
    if (blocked) {
      return emptyFailure(
        "infeasible-waypoint",
        blocked.tooTall
          ? `Waypoint ${blocked.waypoint + 1} lies inside ${blocked.obstacle}, which the robot is too tall to pass under.`
          : `Waypoint ${blocked.waypoint + 1} overlaps ${blocked.obstacle} and cannot be cleared.`,
        { conflictObstacle: blocked.obstacle },
      );
    }
    const provenShapeBlock = findProvenBlockedShapeSegment(polylines, segShapeLimit, obstacleModel, clearanceMarginM);
    if (provenShapeBlock) {
      return emptyFailure(
        "infeasible-shape-obstacle",
        provenShapeBlock.tooTall
          ? `Segment ${provenShapeBlock.segment + 1} cannot clear ${provenShapeBlock.obstacle} (robot is too tall) within the allowed shape limit at any heading.`
          : `Segment ${provenShapeBlock.segment + 1} cannot clear ${provenShapeBlock.obstacle} within the allowed shape limit at any heading.`,
        { conflictObstacle: provenShapeBlock.obstacle, conflictSegment: provenShapeBlock.segment },
      );
    }
  }

  const prob: PreparedProblem = {
    pathDoc,
    robot,
    segCount,
    intervals,
    wpNode,
    N,
    nNodes,
    segOf,
    polylines,
    segShapeLimit,
    segMinT,
    pointRules,
    aimRules,
    freePositions,
    obstacleModel,
    clearanceMarginM,
    useObstacles,
    respectRanges: opts.respectRanges ?? true,
  };

  // Compute Normal planPath baseline (used for warm start and qualified-incumbent selection)
  const normalRes = physicsMode === "bordeaux" && curveSmoothing === "legacy" ? planPath({ path: pathDoc, robot, samplesPerSegment: 32 }) : null;
  const normalTraj = normalRes?.status === "ok" ? normalRes.trajectory : null;
  const normalHasCollisions = Boolean(normalRes?.issues.some((iss) => iss.code === "field-collision"));
  const normalQualified = Boolean(
    normalTraj
    && !normalHasCollisions
    && (!useObstacles || !routeSafetyIssue(robot, normalTraj))
    && validateOptimizedTrajectory(phys.physInput, normalTraj.samples, {
      angularKinematics: "sample",
      exportedTurns: true,
    }).violations.length === 0,
  );

  // Check if drawn seed hits obstacles -> prepare visibility-graph homotopy seeds
  const seedsToTry: { X: Float64Array; T: Float64Array }[] = [];
  let needHomotopy = false;
  if (useObstacles && obstacleModel) {
    if (normalHasCollisions || !normalTraj) {
      needHomotopy = true;
    } else {
      for (let i = 1; i < normalTraj.samples.length; i += 1) {
        if (routeSweepStatus(normalTraj.samples[i - 1], normalTraj.samples[i], obstacleModel.baseFieldModel) !== "clear") {
          needHomotopy = true;
          break;
        }
      }
    }
  }

  if (needHomotopy && obstacleModel) {
    const homoList = buildHomotopySeeds(pathDoc.waypoints, obstacleModel);
    for (const chains of homoList) {
      seedsToTry.push(buildWarmStart(prob, phys, null, chains));
    }
  }
  if (!needHomotopy || seedsToTry.length === 0) {
    seedsToTry.push(buildWarmStart(prob, phys, normalTraj, null));
  }

  // Evaluate candidate homotopy seeds and select fastest fully certified solution
  const checkAcceptable = (
    core: CoreSolveResult,
    cert: ReturnType<typeof certifyGeneratedTrajectory>,
  ): { ok: boolean; failureKind?: GeneratePrototypeResult["failureKind"]; reason?: string; conflictSegment?: number } => {
    if (!core.converged) {
      // Never misclassify numerical nonconvergence as a geometric proof of infeasibility
      return {
        ok: false,
        failureKind: "non-convergent",
        reason: `Solver did not converge within tolerance (eq=${core.maxEq.toExponential(2)}, ineq=${core.maxIneq.toExponential(2)}).`,
      };
    }
    if (useObstacles && !cert.routeSafetyValid) {
      return {
        ok: false,
        failureKind: cert.routeSafetyInconclusive ? "inconclusive" : "validation-failed",
        reason: cert.routeSafetyMessage ?? "Trajectory failed obstacle clearance certification.",
      };
    }
    // Verify continuous curve deviation AND monotone ordered correspondence (Fréchet) on every finite-leeway segment
    for (let s = 0; s < segCount; s += 1) {
      const lim = segShapeLimit[s];
      if (lim !== null && Number.isFinite(lim)) {
        if (cert.curveDeviation.perSegmentInconclusive[s]) {
          return {
            ok: false,
            failureKind: "inconclusive",
            conflictSegment: s,
            reason: `Segment ${s + 1} continuous shape bound was inconclusive within subdivision budget.`,
          };
        }
        // For finite lim > 0, numerical tolerance was spent INSIDE effR -> certified upper bound must be <= lim.
        // For 0 cm prototype normal+tangent collocation, allow up to 3 mm continuous chord sag (production Exact uses s(t)).
        const allowed = lim === 0 ? 0.003 : lim;
        if (cert.curveDeviation.perSegmentFwdM[s] > allowed) {
          return {
            ok: false,
            failureKind: "infeasible-rules",
            conflictSegment: s,
            reason: `Waypoint ${s + 1} -> Waypoint ${s + 2} strayed ${(cert.curveDeviation.perSegmentFwdM[s] * 100).toFixed(2)} cm from the drawn curve (limit ${(lim * 100).toFixed(1)} cm).`,
          };
        }
        if (cert.curveDeviation.perSegmentFrechetM[s] > allowed) {
          return {
            ok: false,
            failureKind: "infeasible-rules",
            conflictSegment: s,
            reason: `Waypoint ${s + 1} -> Waypoint ${s + 2} violated ordered correspondence (continuous Fréchet ${(cert.curveDeviation.perSegmentFrechetM[s] * 100).toFixed(2)} cm > ${(lim * 100).toFixed(1)} cm).`,
          };
        }
      }
    }
    // Verify continuous KeepPartNearPoint rules (strict <= req for any positive radius; explicit 0.5 mm equality tolerance only for 0 m)
    for (let pi = 0; pi < pointRules.length; pi += 1) {
      const req = pointRules[pi].maxRadiusM;
      const lim = req <= 0 ? 5e-4 : req;
      if (cert.partRuleMaxDistM[pi] > lim) {
        return {
          ok: false,
          failureKind: "infeasible-rules",
          reason: `Part rule "${pointRules[pi].label ?? `#${pi + 1}`}" exceeded radius (${(cert.partRuleMaxDistM[pi] * 100).toFixed(2)} cm > ${(req * 100).toFixed(1)} cm).`,
        };
      }
    }
    // Verify AimPartAtPoint / LookAt rules strictly against the requested tolerance (no +0.5 deg escape)
    for (let ai = 0; ai < aimRules.length; ai += 1) {
      const limDeg = (aimRules[ai].toleranceRad ?? LOOK_AT_DEFAULT_TOL_RAD) / DEG;
      if (cert.aimRuleMaxErrDeg[ai] > limDeg) {
        return {
          ok: false,
          failureKind: "infeasible-rules",
          reason: `Aim rule "${aimRules[ai].label ?? `#${ai + 1}`}" exceeded aim tolerance (${cert.aimRuleMaxErrDeg[ai].toFixed(2)} deg > ${limDeg.toFixed(2)} deg).`,
        };
      }
    }
    if (physicsMode === "bordeaux" && !cert.bordeauxValidation.valid) {
      return {
        ok: false,
        failureKind: "validation-failed",
        reason: `Bordeaux validation failed (${cert.bordeauxValidation.kinds.join(", ")}).`,
      };
    }
    if (physicsMode === "bordeaux" && !cert.electricalValid) {
      return {
        ok: false,
        failureKind: "validation-failed",
        reason: "Shared-bus electrical check (predictBus) failed on solver allocation.",
      };
    }
    if (physicsMode === "bordeaux" && !cert.exportedForcesValid) {
      return {
        ok: false,
        failureKind: "validation-failed",
        reason: "Exported BDX module forces failed finiteness or shared-bus electrical check (predictBus).",
      };
    }
    if (physicsMode === "bordeaux" && phys.hasLoadTransfer && cert.minWheelLoadFrac < 0.03) {
      return {
        ok: false,
        failureKind: "validation-failed",
        reason: `Full-contact wheel load check failed (minimum wheel load fraction ${(cert.minWheelLoadFrac * 100).toFixed(2)}% < 3.0%).`,
      };
    }
    if (!cert.subdivisionValid) {
      return {
        ok: false,
        failureKind: "validation-failed",
        reason: cert.subdivisionError ?? "Export subdivision check failed.",
      };
    }
    return { ok: true };
  };

  /** Find up to 3 well-separated apex / Fréchet bottleneck pins on segments violating continuous Fréchet. */
  const collectFrechetPins = (
    core: CoreSolveResult,
    cert: ReturnType<typeof certifyGeneratedTrajectory>,
    existing: readonly FrechetPin[],
  ): FrechetPin[] => {
    const out: FrechetPin[] = [...existing];
    for (let s = 0; s < segCount; s += 1) {
      const lim = segShapeLimit[s];
      if (lim === null || !Number.isFinite(lim) || lim <= 0) continue;
      if (cert.curveDeviation.perSegmentFrechetM[s] <= lim) continue;
      const poly = polylines[s].points;
      const epsC = polylines[s].epsCurveM;
      const pinEffR = Math.max(0.0005, lim - Math.min(0.009, 0.16 * lim) - epsC);
      const k0 = wpNode[s];
      const k1 = wpNode[s + 1];
      if (k1 <= k0) continue;

      const cands: Array<{ d: number; k: number; u: number; qx: number; qy: number }> = [];
      for (let j = 1; j < poly.length - 1; j += 1) {
        const qp = poly[j];
        let bestD2 = Number.POSITIVE_INFINITY;
        let bestK = k0;
        let bestU = 0.5;
        for (let k = k0; k < k1; k += 1) {
          const x0 = core.X[6 * k], y0 = core.X[6 * k + 1];
          const x1 = core.X[6 * (k + 1)], y1 = core.X[6 * (k + 1) + 1];
          const dx = x1 - x0, dy = y1 - y0;
          const l2 = dx * dx + dy * dy;
          let u = l2 > 1e-12 ? ((qp.x - x0) * dx + (qp.y - y0) * dy) / l2 : 0.5;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          // On intervals touching a fixed waypoint, pin the movable interior knot directly
          // (full 100% lever arm) so a hook near the waypoint doesn't force an impossible overshoot.
          if (k === k0 && !freePositions.has(s) && u < 1) u = 1;
          if (k === k1 - 1 && !freePositions.has(s + 1) && u > 0) u = 0;
          const ex = x0 + u * dx - qp.x;
          const ey = y0 + u * dy - qp.y;
          const d2 = ex * ex + ey * ey;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestK = k;
            bestU = u;
          }
        }
        const d = Math.sqrt(bestD2);
        if (d > 0.94 * pinEffR) {
          cands.push({ d, k: bestK, u: bestU, qx: qp.x, qy: qp.y });
        }
      }

      let added = 0;
      const minSep = Math.max(0.06, 0.75 * pinEffR);
      if (cands.length > 0) {
        cands.sort((a, b) => b.d - a.d);
        for (const c of cands) {
          if (added >= 3) break;
          const tooClose = out.some((p) => Math.hypot(p.qx - c.qx, p.qy - c.qy) < minSep);
          if (tooClose) continue;
          out.push({ k: c.k, u: c.u, qx: c.qx, qy: c.qy, effR: pinEffR });
          added += 1;
        }
      }

      // Monotone-order fallback: if every reference vertex was within 0.94*pinEffR globally
      // yet continuous Fréchet failed (backtracking/order fold), locate the discrete Fréchet DP bottleneck.
      if (added === 0 && k1 - k0 >= 2) {
        const mPoly = poly.length;
        const mGen = k1 - k0 + 1;
        const dp = new Float64Array(mPoly * mGen);
        const bt = new Uint8Array(mPoly * mGen);
        for (let i = 0; i < mPoly; i += 1) {
          const qx = poly[i].x, qy = poly[i].y;
          for (let j = 0; j < mGen; j += 1) {
            const k = k0 + j;
            const d = Math.hypot(qx - core.X[6 * k], qy - core.X[6 * k + 1]);
            if (i === 0 && j === 0) {
              dp[0] = d;
              bt[0] = 0;
            } else {
              let prev = Number.POSITIVE_INFINITY;
              let dir = 0;
              if (i > 0 && dp[(i - 1) * mGen + j] < prev) { prev = dp[(i - 1) * mGen + j]; dir = 1; }
              if (j > 0 && dp[i * mGen + (j - 1)] < prev) { prev = dp[i * mGen + (j - 1)]; dir = 2; }
              if (i > 0 && j > 0 && dp[(i - 1) * mGen + (j - 1)] < prev) { prev = dp[(i - 1) * mGen + (j - 1)]; dir = 3; }
              dp[i * mGen + j] = Math.max(d, prev);
              bt[i * mGen + j] = dir;
            }
          }
        }
        let ci = mPoly - 1;
        let cj = mGen - 1;
        let worstD = -1;
        let worstI = 0;
        let worstJ = 1;
        while (ci > 0 || cj > 0) {
          if (cj > 0 && cj < mGen - 1) {
            const k = k0 + cj;
            const d = Math.hypot(poly[ci].x - core.X[6 * k], poly[ci].y - core.X[6 * k + 1]);
            if (d > worstD) { worstD = d; worstI = ci; worstJ = cj; }
          }
          const dir = bt[ci * mGen + cj];
          if (dir === 1) ci -= 1;
          else if (dir === 2) cj -= 1;
          else if (dir === 3) { ci -= 1; cj -= 1; }
          else break;
        }
        if (worstD > 0.94 * pinEffR) {
          const kPin = k0 + worstJ;
          const qx = poly[worstI].x, qy = poly[worstI].y;
          if (!out.some((p) => Math.hypot(p.qx - qx, p.qy - qy) < minSep)) {
            out.push({ k: kPin - 1, u: 1.0, qx, qy, effR: pinEffR });
          }
        }
      }
    }
    return out;
  };

  let bestCore: CoreSolveResult | null = null;
  let bestCert: ReturnType<typeof certifyGeneratedTrajectory> | null = null;
  let bestCheck: ReturnType<typeof checkAcceptable> | null = null;
  let bestPins: FrechetPin[] = [];
  let totalIters = 0;

  for (const seed of seedsToTry) {
    let core = runCoreSolve(prob, phys, seed, 10);
    totalIters += core.newtonIters;
    let cert = certifyGeneratedTrajectory(
      core.X, core.T, core.Z, segOf, intervals, wpNode, pathDoc, robot, phys,
      polylines, segShapeLimit, pointRules, aimRules, useObstacles, obstacleModel, clearanceMarginM,
    );
    let chk = checkAcceptable(core, cert);
    let pins: FrechetPin[] = [];

    // Warm-started Fréchet polish (up to 2 rounds): only runs if pass 1 converged cleanly
    // yet a sharp bend apex or fold exceeded the continuous Fréchet bound.
    for (let fRound = 0; fRound < 2 && !chk.ok && core.converged && chk.failureKind === "infeasible-rules"; fRound += 1) {
      const nextPins = collectFrechetPins(core, cert, pins);
      if (nextPins.length === pins.length) break;
      pins = nextPins;
      const polished = runCoreSolve(prob, phys, { X: core.X, T: core.T, Z: core.Z }, 10, pins);
      totalIters += polished.newtonIters;
      const polCert = certifyGeneratedTrajectory(
        polished.X, polished.T, polished.Z, segOf, intervals, wpNode, pathDoc, robot, phys,
        polylines, segShapeLimit, pointRules, aimRules, useObstacles, obstacleModel, clearanceMarginM,
      );
      const polChk = checkAcceptable(polished, polCert);
      if (polChk.ok || (polished.converged && polCert.curveDeviation.maxFrechetM < cert.curveDeviation.maxFrechetM)) {
        core = polished;
        cert = polCert;
        chk = polChk;
      } else {
        break;
      }
    }

    // One-shot warm-started physical tightening if collocation converged yet 5 ms midpoint validation
    // saw a small cusp discretization overshoot (drivetrain-acceleration, electrical-power, or wheel-load).
    if (
      !chk.ok && core.converged && chk.failureKind === "validation-failed"
      && physicsMode === "bordeaux" && (!useObstacles || cert.routeSafetyValid)
    ) {
      const sc = 0.93;
      const tighterPhys: ResolvedPhysics = {
        ...phys,
        fTrac0: phys.fTrac0 * sc,
        invFTrac02: phys.invFTrac02 / (sc * sc),
        fMotorCap: phys.fMotorCap * sc,
        invFMotor2: phys.invFMotor2 / (sc * sc),
        fStallLine: phys.fStallLine * sc,
        fMotorCapElec: phys.fMotorCapElec * sc,
        invFMotorCapElec2: phys.invFMotorCapElec2 / (sc * sc),
        fBrakeCapElec: phys.fBrakeCapElec * sc,
        aMotorChassis: phys.aMotorChassis * sc,
        aLim: phys.aLim * sc,
      };
      const tightCore = runCoreSolve(prob, tighterPhys, { X: core.X, T: core.T, Z: core.Z }, 10, pins);
      totalIters += tightCore.newtonIters;
      const tightCert = certifyGeneratedTrajectory(
        tightCore.X, tightCore.T, tightCore.Z, segOf, intervals, wpNode, pathDoc, robot, phys,
        polylines, segShapeLimit, pointRules, aimRules, useObstacles, obstacleModel, clearanceMarginM,
      );
      const tightChk = checkAcceptable(tightCore, tightCert);
      if (tightChk.ok) {
        core = tightCore;
        cert = tightCert;
        chk = tightChk;
      }
    }

    if (chk.ok) {
      if (!bestCert || !bestCheck?.ok || cert.totalTimeS < bestCert.totalTimeS) {
        bestCore = core;
        bestCert = cert;
        bestCheck = chk;
        bestPins = pins;
      }
    } else if (!bestCert) {
      bestCore = core;
      bestCert = cert;
      bestCheck = chk;
      bestPins = pins;
    }
  }

  // Incumbent selection guard: only when the drawn curve's Normal trajectory is fully qualified
  // (passes validateOptimizedTrajectory and routeSafetyIssue) and no extra part rules apply,
  // re-polish soft followability weights if T_gen > T_normal (never loosening any physical/shape/rule limit).
  let usedNoSlowerGuard = false;
  if (
    bestCore && bestCert && bestCheck?.ok
    && phys.noSlowerThanNormalGuard
    && normalQualified && normalTraj
    && pointRules.length === 0
    && bestCert.totalTimeS > normalTraj.totalTimeS + 0.002
  ) {
    for (const scale of [0.3, 0.0]) {
      const lighterPhys: ResolvedPhysics = {
        ...phys,
        latEdgeWeight: phys.latEdgeWeight * scale,
        jerkWeight: phys.jerkWeight * scale,
      };
      const retryCore = runCoreSolve(prob, lighterPhys, { X: bestCore.X, T: bestCore.T, Z: bestCore.Z }, 8, bestPins);
      totalIters += retryCore.newtonIters;
      const retryCert = certifyGeneratedTrajectory(
        retryCore.X, retryCore.T, retryCore.Z, segOf, intervals, wpNode, pathDoc, robot, lighterPhys,
        polylines, segShapeLimit, pointRules, aimRules, useObstacles, obstacleModel, clearanceMarginM,
      );
      const retryChk = checkAcceptable(retryCore, retryCert);
      if (retryChk.ok && retryCert.totalTimeS < bestCert.totalTimeS) {
        bestCore = retryCore;
        bestCert = retryCert;
        bestCheck = retryChk;
        usedNoSlowerGuard = true;
        if (bestCert.totalTimeS <= normalTraj.totalTimeS + 0.001) break;
      }
    }
  }

  if (!bestCore || !bestCert || !bestCheck) {
    return emptyFailure("non-convergent", "No trajectory candidate was produced.");
  }

  return {
    ok: bestCheck.ok,
    reason: bestCheck.reason,
    failureKind: bestCheck.failureKind,
    conflictSegment: bestCheck.conflictSegment,
    physicsMode,
    followability,
    totalTimeS: bestCert.totalTimeS,
    solveMs: performance.now() - tStart,
    newtonIters: totalIters,
    maxKinematicResidual: bestCore.maxEq,
    maxConstraintViolation: bestCore.maxIneq,
    curveDeviation: bestCert.curveDeviation,
    partRuleMaxDistM: bestCert.partRuleMaxDistM,
    aimRuleMaxErrDeg: bestCert.aimRuleMaxErrDeg,
    bordeauxValidation: bestCert.bordeauxValidation,
    minWheelLoadFrac: bestCert.minWheelLoadFrac,
    electricalValid: bestCert.electricalValid,
    electricalEvaluated: bestCert.electricalEvaluated,
    exportedForcesValid: bestCert.exportedForcesValid,
    routeSafetyValid: bestCert.routeSafetyValid,
    routeSafetyMessage: bestCert.routeSafetyMessage,
    subdivisionValid: bestCert.subdivisionValid,
    subdivisionError: bestCert.subdivisionError,
    usedNoSlowerGuard,
    samples: bestCert.samples,
    bordeauxSamples: bestCert.bordeauxSamples,
    waypointSampleIndices: bestCert.waypointSampleIndices,
    solvedRollingForces: bestCert.solvedRollingForces,
    exportedModuleForces: bestCert.exportedModuleForces,
  };
}

/**
 * Pure helper mirroring runCoreSolve's discrete-jerk objective and exact analytical partial derivatives,
 * exported for finite-difference gradient verification in unit tests.
 */
export function evalDiscreteJerkTermForTest(
  v0: number,
  v1: number,
  v2: number,
  T0: number,
  M0: number,
  T1: number,
  M1: number,
  effJerkW: number,
  sameSegment: boolean,
): { obj: number; dv0: number; dv1: number; dv2: number; dT0: number; dT1: number } {
  const dt = T0 / M0;
  const dtN = (sameSegment ? T0 : T1) / M1;
  const invDt = 1 / dt;
  const invDtN = 1 / dtN;
  const invTs = 1 / T0;
  const invTsN = 1 / (sameSegment ? T0 : T1);
  const ax = (v1 - v0) * invDt;
  const axN = (v2 - v1) * invDtN;
  const dtAvg = 0.5 * (dt + dtN);
  const invDtAvg = 1 / dtAvg;
  const jx = (axN - ax) * invDtAvg;
  const wJ = effJerkW * dtAvg;
  const obj = 0.5 * wJ * jx * jx;
  const c0 = invDt * invDtAvg;
  const c1 = -(invDt + invDtN) * invDtAvg;
  const c2 = invDtN * invDtAvg;
  const tA = (ax - 0.25 * jx * dt) * invTs * invDtAvg;
  const tB = (-axN - 0.25 * jx * dtN) * invTsN * invDtAvg;
  return {
    obj,
    dv0: wJ * jx * c0,
    dv1: wJ * jx * c1,
    dv2: wJ * jx * c2,
    dT0: sameSegment ? wJ * jx * (tA + tB) : wJ * jx * tA,
    dT1: sameSegment ? 0 : wJ * jx * tB,
  };
}
