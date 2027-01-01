import { movingTurnDelta, wrapRadians } from "../../math/angles";
import { FIELD_X_MAX, FIELD_X_MIN, FIELD_Y_MAX, FIELD_Y_MIN } from "../../math/fieldBounds";
import type { ControlPoint, PathDoc, RobotConfig } from "../../types";
import { spansOverLookAtPoint } from "../headingTransitions";
import { closestOnPolyline, computeSoftGuideScales, type DrawnSegmentPolyline } from "./geometry";
import type { CompiledHeadingPlan } from "./heading";
import { condense5x5, solveBorderedBanded } from "./linearAlgebra";
import { rotatedFootprintBoxClearance, type ObstacleModel } from "./obstacles";
import type { ResolvedPhysics } from "./physics";
import type { CollocationMesh } from "./ranges";
import type {
  AimPartAtPointRule,
  KeepInRegionRule,
  KeepPartNearPointRule,
  StayInLaneRule,
} from "./types";

const DEG = Math.PI / 180;
const LOOK_AT_DEFAULT_TOL_RAD = 2.0 * DEG;

export interface FrechetPin {
  /** Collocation interval index `e` (`0 .. nIntervals - 1`). */
  e: number;
  u: number;
  qx: number;
  qy: number;
  effR: number;
}

export interface ObstacleWitnessPin {
  /** Collocation interval index `e` (`0 .. nIntervals - 1`). */
  e: number;
  /** Fraction `u in (0, 1)` along interval `e`. */
  u: number;
  /** Obstacle index in `obstacleModel.obstacles` (`-1` when `isWall` is true). */
  obsIdx: number;
  isWall: boolean;
  marginM: number;
}

export interface NormalizedSoftGuideConfig {
  enabled: boolean;
  weight: number;
  huberDelta: number;
  scaleMode: "blend" | "leg";
  skipPointRule: boolean;
}

export interface PreparedSolveProblem {
  pathDoc: PathDoc;
  robot: RobotConfig;
  mesh: CollocationMesh;
  headingPlan: CompiledHeadingPlan;
  polylines: DrawnSegmentPolyline[];
  /** Per-segment tightest `StayInLane(drawn)` limit (meters), or `null` if uncorridored. */
  segDrawnLaneLimit: (number | null)[];
  /** All `StayInLane(chord)` rules (intersected with any overlapping rules). */
  chordLaneRules: StayInLaneRule[];
  /** All `KeepInRegion` rules (intersected with any overlapping rules; soft guide stays ON inside). */
  regionRules: KeepInRegionRule[];
  pointRules: KeepPartNearPointRule[];
  aimRules: AimPartAtPointRule[];
  freePositions: Set<number>;
  obstacleModel: ObstacleModel | null;
  clearanceMarginM: number;
  useObstacles: boolean;
  softGuide: NormalizedSoftGuideConfig;
  abortSignal?: AbortSignal;
}

export interface CoreSolveResult {
  converged: boolean;
  cancelled: boolean;
  X: Float64Array;
  T: Float64Array;
  Z: Float64Array;
  newtonIters: number;
  maxEq: number;
  maxIneq: number;
  guideCostS: number;
  segGuideActive: boolean[];
  segGuideScaleM: number[];
}

interface ChordLanePrepared {
  ax: number;
  ay: number;
  nx: number;
  ny: number;
  effR: number;
  isExact: boolean;
  startSeg: number;
  endSeg: number;
}

const OBS_SUB_WEIGHTS: readonly [number, number, number, number][] = [
  [0.84375, 0.15625, 0.140625, -0.046875], // u = 0.25
  [0.5, 0.5, 0.125, -0.125],               // u = 0.50
  [0.15625, 0.84375, 0.046875, -0.140625], // u = 0.75
];
const OBS_SCAN_US: readonly number[] = [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875];
const SHAPE_SUB_W: readonly [number, number, number][] = [
  [0.75, 0.25, 0.09375],
  [0.5, 0.5, 0.125],
  [0.25, 0.75, 0.09375],
];

/** Exact cubic Hermite weights at fraction `u in [0, 1]` for C1 quadratic interval evaluation. */
function hermiteWeights(u: number): [number, number, number, number] {
  const u2 = u * u;
  const u3 = u2 * u;
  return [
    1 - 3 * u2 + 2 * u3,
    3 * u2 - 2 * u3,
    u - 2 * u2 + u3,
    -u2 + u3,
  ];
}

/**
 * Run the unified direct-collocation Augmented Lagrangian Newton solver for one warm start,
 * supporting:
 * - Coincident heading-break seam nodes `(wpArrNode[w], wpDepNode[w])`
 * - Scale-invariant pseudo-Huber soft drawing preference (ON inside `KeepInRegion`, OFF on `StayInLane`/`KeepPartNearPoint`)
 * - Intersecting `StayInLane` (`drawn` + `chord`), `KeepInRegion` (`circle`/`rect`), `KeepPartNearPoint`, `AimPartAtPoint`
 * - Full `driveBackward` tangent reversal, `cw`/`ccw`, `RotationTarget`s, `ConstraintRange`s
 * - Hard `maxJerk` / `maxAngJerk` (knot-to-knot + stop/endpoint acceleration taper)
 * - Dense `u = 1/8..7/8` worst-point obstacle clearance + reactive `ObstacleWitnessPin` & `FrechetPin`
 */
export function runCoreSolve(
  prob: PreparedSolveProblem,
  phys: ResolvedPhysics,
  seedInit: { X: Float64Array; T: Float64Array; Z?: Float64Array },
  maxOuter = 10,
  frechetPins: readonly FrechetPin[] = [],
  obstaclePins: readonly ObstacleWitnessPin[] = [],
): CoreSolveResult {
  const {
    pathDoc, mesh, headingPlan, polylines, segDrawnLaneLimit, chordLaneRules,
    regionRules, pointRules, aimRules, freePositions, obstacleModel,
    clearanceMarginM, useObstacles, softGuide, abortSignal,
  } = prob;
  const {
    segCount, nNodes, nIntervals: N, segStartNode, segEndNode, wpArrNode, wpDepNode,
    intNode0, intNode1, intSeg, intDtFrac, nodeSeg, segMinT,
    targetNodeHeadings, nodeVLim, nodeWLim, intATanPos, intATanNeg, intAlphaLim,
  } = mesh;
  const {
    mass, moi, rMod2, modRobot, basis, nFlat, hasLoadTransfer, hasElectrical,
    cxM, cyM, vMax, rawFreeSpeedElec, invFTrac02, invFMotor2,
    fStallLine, fMotorCapElec, invFMotorCapElec2, fBrakeCapElec, aMotorChassis,
    aLim, hardMaxJerkMps3, hardMaxAngJerkRadps3,
    latEdgeThresh, latEdgeWeight, latEdgeARef, jerkWeight, jerkInvAScale2,
    regA, regAlpha, regZ,
  } = phys;
  const { bpFlat } = basis;
  const nX = 6 * nNodes;
  const nZ = 5 * N;
  const hasSoftJerk = jerkWeight > 0;
  const hasHardLinJerk = phys.physicsMode === "bordeaux" && hardMaxJerkMps3 > 0;
  const hasHardAngJerk = phys.physicsMode === "bordeaux" && hardMaxAngJerkRadps3 > 0;
  const hasAnyJerk = hasSoftJerk || hasHardLinJerk || hasHardAngJerk;
  const bw = hasAnyJerk ? 17 : 11;
  const stride = bw + 1;

  // 1) Boundary condition flags & coincident seam ties
  const rawWps = pathDoc.waypoints;
  const fixed = new Uint8Array(nX);
  const seamPosTies: Array<{ kArr: number; kDep: number }> = [];

  for (let w = 0; w <= segCount; w += 1) {
    const wSpec = headingPlan.waypoints[w];
    const kArr = wpArrNode[w];
    const kDep = wpDepNode[w];
    const fixPos = !freePositions.has(w);
    if (fixPos) {
      fixed[6 * kArr] = 1;
      fixed[6 * kArr + 1] = 1;
      if (kDep !== kArr) {
        fixed[6 * kDep] = 1;
        fixed[6 * kDep + 1] = 1;
      }
    } else if (kDep !== kArr) {
      seamPosTies.push({ kArr, kDep });
    }
    if (wSpec.arrFixHeading) fixed[6 * kArr + 2] = 1;
    if (wSpec.isStopped) {
      fixed[6 * kArr + 3] = 1;
      fixed[6 * kArr + 4] = 1;
      fixed[6 * kArr + 5] = 1;
    }
    if (kDep !== kArr) {
      if (wSpec.depFixHeading) fixed[6 * kDep + 2] = 1;
      if (wSpec.isStopped) {
        fixed[6 * kDep + 3] = 1;
        fixed[6 * kDep + 4] = 1;
        fixed[6 * kDep + 5] = 1;
      }
    }
  }

  // Copy working state from seed and enforce exact boundary conditions
  const X = new Float64Array(seedInit.X);
  const T = new Float64Array(seedInit.T);
  const Z = seedInit.Z ? new Float64Array(seedInit.Z) : new Float64Array(nZ);

  // Set fixed positions and stops first
  for (let w = 0; w <= segCount; w += 1) {
    const wSpec = headingPlan.waypoints[w];
    const kArr = wpArrNode[w];
    const kDep = wpDepNode[w];
    if (!freePositions.has(w)) {
      X[6 * kArr] = rawWps[w].x;
      X[6 * kArr + 1] = rawWps[w].y;
      if (kDep !== kArr) {
        X[6 * kDep] = rawWps[w].x;
        X[6 * kDep + 1] = rawWps[w].y;
      }
    } else {
      if (!seedInit.Z) {
        const pr = pointRules.find((r) => r.startWaypoint <= w && (r.endWaypoint ?? r.startWaypoint) >= w);
        if (pr) {
          const h0 = X[6 * kArr + 2];
          const px = X[6 * kArr] + Math.cos(h0) * pr.partOffsetM.x - Math.sin(h0) * pr.partOffsetM.y;
          const py = X[6 * kArr + 1] + Math.sin(h0) * pr.partOffsetM.x + Math.cos(h0) * pr.partOffsetM.y;
          const dx = px - pr.targetM.x;
          const dy = py - pr.targetM.y;
          const dist = Math.hypot(dx, dy);
          if (dist > pr.maxRadiusM) {
            const targetR = pr.maxRadiusM * 0.5;
            const shift = dist - targetR;
            X[6 * kArr] -= (dx / dist) * shift;
            X[6 * kArr + 1] -= (dy / dist) * shift;
          }
        }
      }
      if (kDep !== kArr) {
        X[6 * kDep] = X[6 * kArr];
        X[6 * kDep + 1] = X[6 * kArr + 1];
      }
    }
    if (wSpec.isStopped) {
      X[6 * kArr + 3] = 0;
      X[6 * kArr + 4] = 0;
      X[6 * kArr + 5] = 0;
      if (kDep !== kArr) {
        X[6 * kDep + 3] = 0;
        X[6 * kDep + 4] = 0;
        X[6 * kDep + 5] = 0;
      }
    }
  }

  // Unwrap & pin ALL authored heading anchors (fixed waypoints + active RotationTargets) in
  // exact traversal order on each continuous moving heading chain between stationary breaks,
  // computing every directed/shortest branch relative to the PRECEDING AUTHORED ANCHOR
  // (exact match to headingAnchors.ts:18-21).
  if (headingPlan.waypoints[0].hasStationaryHeadingBreak && headingPlan.waypoints[0].arrFixHeading) {
    X[6 * wpArrNode[0] + 2] = headingPlan.waypoints[0].arrHeadingRad;
    fixed[6 * wpArrNode[0] + 2] = 1;
  }
  const headingChains: Array<{ startNode: number; endNode: number; startWp: number; endWp: number }> = [];
  const directedOmegaCons: Array<{ k: number; sign: -1 | 1 }> = [];
  const seenDirOmega = new Set<string>();
  {
    let cStartWp = 0;
    for (let w = 1; w <= segCount; w += 1) {
      if (w === segCount || headingPlan.waypoints[w].hasStationaryHeadingBreak) {
        headingChains.push({
          startNode: wpDepNode[cStartWp],
          endNode: wpArrNode[w],
          startWp: cStartWp,
          endWp: w,
        });
        cStartWp = w;
      }
    }
  }
  for (const chain of headingChains) {
    const anchorMap = new Map<number, { k: number; rad: number; rotDir?: "shortest" | "cw" | "ccw" }>();
    const w0Spec = headingPlan.waypoints[chain.startWp];
    if (chain.startWp === 0 && !w0Spec.hasStationaryHeadingBreak) {
      if (w0Spec.arrFixHeading) {
        anchorMap.set(chain.startNode, { k: chain.startNode, rad: w0Spec.arrHeadingRad });
      }
    } else if (w0Spec.hasStationaryHeadingBreak && w0Spec.depFixHeading) {
      anchorMap.set(chain.startNode, { k: chain.startNode, rad: w0Spec.depHeadingRad });
    }
    for (let w = chain.startWp + 1; w <= chain.endWp; w += 1) {
      const wSpec = headingPlan.waypoints[w];
      if (wSpec.arrFixHeading) {
        anchorMap.set(wpArrNode[w], { k: wpArrNode[w], rad: wSpec.arrHeadingRad, rotDir: wSpec.arrRotDir });
      }
    }
    for (const [k, tgt] of targetNodeHeadings.entries()) {
      if (k < chain.startNode || k > chain.endNode) continue;
      const existing = anchorMap.get(k);
      if (existing) {
        if (!existing.rotDir && tgt.rotDir) existing.rotDir = tgt.rotDir;
      } else {
        anchorMap.set(k, { k, rad: tgt.rad, rotDir: tgt.rotDir });
      }
    }
    const anchors = [...anchorMap.values()].sort((a, b) => a.k - b.k);
    if (anchors.length > 0) {
      const unwrapped = new Float64Array(anchors.length);
      unwrapped[0] = anchors[0].rad;
      X[6 * anchors[0].k + 2] = unwrapped[0];
      fixed[6 * anchors[0].k + 2] = 1;
      for (let i = 1; i < anchors.length; i += 1) {
        const a = anchors[i];
        unwrapped[i] = unwrapped[i - 1] + movingTurnDelta(unwrapped[i - 1], a.rad, a.rotDir);
        X[6 * a.k + 2] = unwrapped[i];
        fixed[6 * a.k + 2] = 1;
        if (a.rotDir === "cw" || a.rotDir === "ccw") {
          const sign: -1 | 1 = a.rotDir === "ccw" ? 1 : -1;
          for (let k = anchors[i - 1].k; k <= a.k; k += 1) {
            if (fixed[6 * k + 5]) continue;
            const key = `${k}:${sign}`;
            if (!seenDirOmega.has(key)) {
              seenDirOmega.add(key);
              directedOmegaCons.push({ k, sign });
            }
            if (sign * X[6 * k + 5] < 0) X[6 * k + 5] = 0;
          }
        }
      }
      // Smoothly place unfixed interior headings onto the exact unwrapped branch between anchors
      // (tangent segments override their own unfixed headings below).
      for (let k = chain.startNode; k < anchors[0].k; k += 1) {
        if (!fixed[6 * k + 2] && (!seedInit.Z || Math.abs(X[6 * k + 2] - unwrapped[0]) > Math.PI)) {
          X[6 * k + 2] = unwrapped[0];
        }
      }
      for (let i = 0; i + 1 < anchors.length; i += 1) {
        const kA = anchors[i].k;
        const kB = anchors[i + 1].k;
        const hA = unwrapped[i];
        const hB = unwrapped[i + 1];
        const span = Math.max(1, kB - kA);
        for (let k = kA + 1; k < kB; k += 1) {
          if (fixed[6 * k + 2]) continue;
          const interp = hA + ((hB - hA) * (k - kA)) / span;
          if (!seedInit.Z || Math.abs(X[6 * k + 2] - interp) > Math.PI) {
            X[6 * k + 2] = interp;
          }
        }
      }
      const lastA = anchors[anchors.length - 1];
      const lastH = unwrapped[anchors.length - 1];
      for (let k = lastA.k + 1; k <= chain.endNode; k += 1) {
        if (!fixed[6 * k + 2] && (!seedInit.Z || Math.abs(X[6 * k + 2] - lastH) > Math.PI)) {
          X[6 * k + 2] = lastH;
        }
      }
    }
  }

  // Enforce non-zero startVel / goalVel along drawn departure / arrival tangent
  const startTan = polylines[0].points[0];
  const lastPoly = polylines[segCount - 1].points;
  const endTan = lastPoly[lastPoly.length - 1];
  if (headingPlan.startVelReq > 1e-4) {
    const k0 = wpDepNode[0];
    X[6 * k0 + 3] = headingPlan.startVelReq * startTan.tx;
    X[6 * k0 + 4] = headingPlan.startVelReq * startTan.ty;
    X[6 * k0 + 5] = 0;
    fixed[6 * k0 + 3] = 1;
    fixed[6 * k0 + 4] = 1;
  }
  if (headingPlan.goalVelReq > 1e-4) {
    const kN = wpArrNode[segCount];
    X[6 * kN + 3] = headingPlan.goalVelReq * endTan.tx;
    X[6 * kN + 4] = headingPlan.goalVelReq * endTan.ty;
    X[6 * kN + 5] = 0;
    fixed[6 * kN + 3] = 1;
    fixed[6 * kN + 4] = 1;
  }

  // On tangent-heading segments, initialize unfixed headings along travel direction (+ pi when driveBackward),
  // and align first/last moving seed velocity with any fixed stopped departure/arrival heading.
  for (let s = 0; s < segCount; s += 1) {
    if (!headingPlan.segTangent[s]) continue;
    const k0 = segStartNode[s];
    const k1 = segEndNode[s];
    if (
      fixed[6 * k0 + 2]
      && fixed[6 * k0 + 3] && fixed[6 * k0 + 4] && X[6 * k0 + 3] === 0 && X[6 * k0 + 4] === 0
      && k0 + 1 < k1
      && !fixed[6 * (k0 + 1) + 3] && !fixed[6 * (k0 + 1) + 4]
    ) {
      const h0 = X[6 * k0 + 2];
      const desX = headingPlan.tangentSign * Math.cos(h0);
      const desY = headingPlan.tangentSign * Math.sin(h0);
      const v1x = X[6 * (k0 + 1) + 3];
      const v1y = X[6 * (k0 + 1) + 4];
      const v1 = Math.hypot(v1x, v1y);
      if (v1 < 1e-3 || v1x * desX + v1y * desY < 0.7 * v1) {
        const spd = Math.max(0.35, v1);
        X[6 * (k0 + 1) + 3] = spd * desX;
        X[6 * (k0 + 1) + 4] = spd * desY;
        if (!fixed[6 * (k0 + 1) + 2]) X[6 * (k0 + 1) + 2] = h0;
      }
    }
    if (
      fixed[6 * k1 + 2]
      && fixed[6 * k1 + 3] && fixed[6 * k1 + 4] && X[6 * k1 + 3] === 0 && X[6 * k1 + 4] === 0
      && k1 - 1 > k0
      && !fixed[6 * (k1 - 1) + 3] && !fixed[6 * (k1 - 1) + 4]
    ) {
      const h1 = X[6 * k1 + 2];
      const desX = headingPlan.tangentSign * Math.cos(h1);
      const desY = headingPlan.tangentSign * Math.sin(h1);
      const vPx = X[6 * (k1 - 1) + 3];
      const vPy = X[6 * (k1 - 1) + 4];
      const vP = Math.hypot(vPx, vPy);
      if (vP < 1e-3 || vPx * desX + vPy * desY < 0.7 * vP) {
        const spd = Math.max(0.35, vP);
        X[6 * (k1 - 1) + 3] = spd * desX;
        X[6 * (k1 - 1) + 4] = spd * desY;
        if (!fixed[6 * (k1 - 1) + 2]) X[6 * (k1 - 1) + 2] = h1;
      }
    }
    for (let k = k0; k <= k1; k += 1) {
      if (fixed[6 * k + 2]) continue;
      let dx = X[6 * k + 3];
      let dy = X[6 * k + 4];
      if (Math.hypot(dx, dy) < 1e-3) {
        if (k < k1) {
          dx = X[6 * (k + 1)] - X[6 * k];
          dy = X[6 * (k + 1) + 1] - X[6 * k + 1];
        } else if (k > k0) {
          dx = X[6 * k] - X[6 * (k - 1)];
          dy = X[6 * k + 1] - X[6 * (k - 1) + 1];
        }
      }
      if (Math.hypot(dx, dy) > 1e-6) {
        const desired = Math.atan2(dy, dx) + headingPlan.revRad;
        const hasContPrev = k > k0 || (s > 0 && k === k0 && segStartNode[s] === segEndNode[s - 1]);
        const ref = hasContPrev ? X[6 * (k - 1) + 2] : X[6 * k + 2];
        X[6 * k + 2] = ref + wrapRadians(desired - ref);
      }
    }
  }

  // 2) Drawn StayInLane setup (spending numerical tolerance strictly inside requested budget)
  const hasAnyDrawnLane = segDrawnLaneLimit.some((d) => d !== null && Number.isFinite(d));
  const segEffR = segDrawnLaneLimit.map((d, sIdx) => {
    if (d === null || !Number.isFinite(d)) return null;
    if (d <= 5e-5) return 0;
    const epsC = polylines[sIdx]?.epsCurveM ?? 0;
    const sagPad = Math.min(0.007, 0.14 * d) + epsC;
    return Math.max(1e-5, d - sagPad);
  });

  // Chord StayInLane setup (Choreo infinite strip; supports literal 0 cm exact line)
  const chordLanes: ChordLanePrepared[] = [];
  for (const cr of chordLaneRules) {
    const aWp = rawWps[cr.startWaypoint];
    const bWp = rawWps[cr.endWaypoint];
    const dx = bWp.x - aWp.x;
    const dy = bWp.y - aWp.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) continue;
    const isExact = cr.maxDistanceM < 5e-5;
    const effR = isExact ? 0 : Math.max(1e-5, cr.maxDistanceM - Math.min(0.005, 0.10 * cr.maxDistanceM));
    chordLanes.push({
      ax: aWp.x,
      ay: aWp.y,
      nx: -dy / len,
      ny: dx / len,
      effR,
      isExact,
      startSeg: cr.startWaypoint,
      endSeg: cr.endWaypoint,
    });
  }
  const segHasAnyLane = new Uint8Array(segCount);
  for (let s = 0; s < segCount; s += 1) {
    if (segEffR[s] !== null) segHasAnyLane[s] = 1;
    if (chordLanes.some((cl) => cl.startSeg <= s && cl.endSeg >= s + 1)) segHasAnyLane[s] = 1;
  }

  // Soft drawing preference setup:
  // Active on uncorridored stretches (INCLUDING inside KeepInRegion), OFF only on StayInLane or KeepPartNearPoint stretches.
  const guideW = softGuide.enabled && softGuide.weight > 0 ? softGuide.weight : 0;
  const guideHuberDelta = Number.isFinite(softGuide.huberDelta) && softGuide.huberDelta > 0
    ? softGuide.huberDelta
    : Number.POSITIVE_INFINITY;
  const guideScalesAll = computeSoftGuideScales(polylines, rawWps, softGuide.scaleMode);
  const segGuideActive = new Uint8Array(segCount);
  const segGuideScale = new Float64Array(segCount);
  if (guideW > 0) {
    for (let s = 0; s < segCount; s += 1) {
      if (segHasAnyLane[s]) continue;
      const coveredByPt = softGuide.skipPointRule
        && pointRules.some((pr) => pr.startWaypoint <= s && (pr.endWaypoint ?? pr.startWaypoint) >= s + 1);
      if (coveredByPt) continue;
      segGuideActive[s] = 1;
      segGuideScale[s] = guideScalesAll[s];
    }
  }
  const hasAnyGuide = segGuideActive.some((v) => v === 1);

  // Per-node interval duration weight for soft guide (handles non-uniform knots accurately!)
  const nodeGuideDtFrac = new Float64Array(nNodes);
  for (let e = 0; e < N; e += 1) {
    const halfF = 0.5 * intDtFrac[e];
    nodeGuideDtFrac[intNode0[e]] += halfF;
    nodeGuideDtFrac[intNode1[e]] += halfF;
  }

  const gProjX = new Float64Array(nNodes);
  const gProjY = new Float64Array(nNodes);
  const gProjNx = new Float64Array(nNodes);
  const gProjNy = new Float64Array(nNodes);
  const gProjVertex = new Uint8Array(nNodes);
  const updateGuideProjections = (curX: Float64Array) => {
    if (!hasAnyGuide) return;
    for (let s = 0; s < segCount; s += 1) {
      if (!segGuideActive[s]) continue;
      const poly = polylines[s].points;
      const lastIdx = poly.length - 1;
      const k0 = segStartNode[s];
      const k1 = segEndNode[s];
      for (let k = k0 + 1; k < k1; k += 1) {
        const cl = closestOnPolyline(poly, curX[6 * k], curX[6 * k + 1], 0, lastIdx);
        gProjX[k] = cl.x;
        gProjY[k] = cl.y;
        gProjNx[k] = cl.nx;
        gProjNy[k] = cl.ny;
        gProjVertex[k] = cl.isVertex ? 1 : 0;
      }
    }
  };
  updateGuideProjections(X);

  // Ordered monotone projections for StayInLane(drawn)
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

  for (let s = 0; s < segCount; s += 1) {
    const polyLen = polylines[s].points.length;
    const k0 = segStartNode[s];
    const k1 = segEndNode[s];
    for (let k = k0; k <= k1; k += 1) {
      nodePolyIdx[k] = Math.round((polyLen - 1) * mesh.nodeU[k]);
    }
  }

  const updateShapeProjections = (curX: Float64Array, curT: Float64Array) => {
    if (!hasAnyDrawnLane) return;
    for (let s = 0; s < segCount; s += 1) {
      if (segEffR[s] === null) continue;
      const poly = polylines[s].points;
      const lastIdx = poly.length - 1;
      const k0 = segStartNode[s];
      const k1 = segEndNode[s];
      const localWin = Math.max(10, Math.ceil((3.5 * poly.length) / Math.max(1, mesh.intervalsPerSeg[s])));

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
    }
    for (let e = 0; e < N; e += 1) {
      const s = intSeg[e];
      if (segEffR[s] === null) continue;
      const poly = polylines[s].points;
      const lastIdx = poly.length - 1;
      const k0 = intNode0[e];
      const k1 = intNode1[e];
      const b0 = 6 * k0;
      const b1 = 6 * k1;
      const dt = curT[s] * intDtFrac[e];
      const loM = nodePolyIdx[k0];
      const hiM = Math.max(loM, nodePolyIdx[k1]);
      for (let q = 0; q < 3; q += 1) {
        const [w0q, w1q, wvq] = SHAPE_SUB_W[q];
        const mx = w0q * curX[b0] + w1q * curX[b1] + wvq * dt * (curX[b0 + 3] - curX[b1 + 3]);
        const my = w0q * curX[b0 + 1] + w1q * curX[b1 + 1] + wvq * dt * (curX[b0 + 4] - curX[b1 + 4]);
        const cl = closestOnPolyline(poly, mx, my, loM, hiM);
        const slot = 3 * e + q;
        midProjX[slot] = cl.x;
        midProjY[slot] = cl.y;
        midProjNx[slot] = cl.nx;
        midProjNy[slot] = cl.ny;
        midProjEnd[slot] = (cl.idx === 0 && Math.hypot(cl.x - poly[0].x, cl.y - poly[0].y) < 1e-9)
          || (cl.idx >= lastIdx - 1 && Math.hypot(cl.x - poly[lastIdx].x, cl.y - poly[lastIdx].y) < 1e-9) ? 1 : 0;
      }
    }
  };
  updateShapeProjections(X, T);

  // 3) Pre-expand Chord StayInLane, KeepInRegion, KeepPartNearPoint, AimPartAtPoint, Tangent, and Hard-Jerk pairs
  const chordExactNodeEqs: Array<{ k: number; ax: number; ay: number; nx: number; ny: number }> = [];
  const chordExactMidEqs: Array<{ e: number; ax: number; ay: number; nx: number; ny: number }> = [];
  const chordNodeIneqs: Array<{ k: number; ax: number; ay: number; nx: number; ny: number; invR2: number }> = [];
  const chordMidIneqs: Array<{ e: number; ax: number; ay: number; nx: number; ny: number; invR2: number }> = [];
  for (const cl of chordLanes) {
    for (let s = cl.startSeg; s < cl.endSeg; s += 1) {
      const k0 = segStartNode[s];
      const k1 = segEndNode[s];
      for (let k = k0; k <= k1; k += 1) {
        if (fixed[6 * k] && fixed[6 * k + 1]) continue;
        if (cl.isExact) chordExactNodeEqs.push({ k, ax: cl.ax, ay: cl.ay, nx: cl.nx, ny: cl.ny });
        else chordNodeIneqs.push({ k, ax: cl.ax, ay: cl.ay, nx: cl.nx, ny: cl.ny, invR2: 1 / (cl.effR * cl.effR) });
      }
    }
    for (let e = 0; e < N; e += 1) {
      const s = intSeg[e];
      if (s < cl.startSeg || s >= cl.endSeg) continue;
      if (cl.isExact) chordExactMidEqs.push({ e, ax: cl.ax, ay: cl.ay, nx: cl.nx, ny: cl.ny });
      else chordMidIneqs.push({ e, ax: cl.ax, ay: cl.ay, nx: cl.nx, ny: cl.ny, invR2: 1 / (cl.effR * cl.effR) });
    }
  }

  const footprintVerts: readonly ControlPoint[] = obstacleModel?.vertices ?? [
    { x: prob.robot.l * 0.5, y: prob.robot.w * 0.5 },
    { x: prob.robot.l * 0.5, y: -prob.robot.w * 0.5 },
    { x: -prob.robot.l * 0.5, y: -prob.robot.w * 0.5 },
    { x: -prob.robot.l * 0.5, y: prob.robot.w * 0.5 },
  ];
  const nFootVerts = footprintVerts.length;

  const regionNodeList: Array<{ k: number; rule: KeepInRegionRule; padM: number }> = [];
  const regionMidList: Array<{ e: number; rule: KeepInRegionRule; padM: number }> = [];
  for (const kr of regionRules) {
    const w0 = kr.startWaypoint;
    const w1 = kr.endWaypoint ?? kr.startWaypoint;
    const padM = 0.004; // 4 mm interior margin so continuous 1-Lipschitz check passes cleanly
    if (w0 === w1) {
      regionNodeList.push({ k: wpArrNode[w0], rule: kr, padM });
      if (wpDepNode[w0] !== wpArrNode[w0]) regionNodeList.push({ k: wpDepNode[w0], rule: kr, padM });
    } else {
      const seenK = new Set<number>();
      for (let s = w0; s < w1; s += 1) {
        for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
          if (!seenK.has(k)) {
            seenK.add(k);
            regionNodeList.push({ k, rule: kr, padM });
          }
        }
      }
      for (let e = 0; e < N; e += 1) {
        const s = intSeg[e];
        if (s >= w0 && s < w1) regionMidList.push({ e, rule: kr, padM });
      }
    }
  }
  const regionSlotCount = (kr: KeepInRegionRule) => (kr.shape.kind === "circle" ? nFootVerts : 4 * nFootVerts);
  const regionNodeOffsets: number[] = [];
  let totalRegNodeSlots = 0;
  for (const item of regionNodeList) {
    regionNodeOffsets.push(totalRegNodeSlots);
    totalRegNodeSlots += regionSlotCount(item.rule);
  }
  const regionMidOffsets: number[] = [];
  let totalRegMidSlots = 0;
  for (const item of regionMidList) {
    regionMidOffsets.push(totalRegMidSlots);
    totalRegMidSlots += regionSlotCount(item.rule);
  }

  interface ExactPointEq { k: number; rx: number; ry: number; tx: number; ty: number }
  interface NodePointConstraint { k: number; rx: number; ry: number; tx: number; ty: number; invR2: number }
  interface MidPointConstraint { e: number; rx: number; ry: number; tx: number; ty: number; invR2: number }
  const exactPointEqs: ExactPointEq[] = [];
  const nodePointCons: NodePointConstraint[] = [];
  const midPointCons: MidPointConstraint[] = [];
  for (const pr of pointRules) {
    const w0 = pr.startWaypoint;
    const w1 = pr.endWaypoint ?? pr.startWaypoint;
    const isExact = pr.maxRadiusM <= 0;
    const rEff = isExact ? 0 : Math.max(1e-6, pr.maxRadiusM - Math.min(0.003, 0.08 * pr.maxRadiusM));
    const invR2 = isExact ? 0 : 1 / (rEff * rEff);
    if (w0 === w1) {
      // Single-waypoint KeepPartNearPoint applies to arrival pose (turnInPlace/jiggle occur after arrival).
      const k = wpArrNode[w0];
      if (isExact) exactPointEqs.push({ k, rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y });
      else nodePointCons.push({ k, rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y, invR2 });
    } else {
      const seenK = new Set<number>();
      for (let s = w0; s < w1; s += 1) {
        for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
          if (seenK.has(k)) continue;
          seenK.add(k);
          if (isExact) exactPointEqs.push({ k, rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y });
          else nodePointCons.push({ k, rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y, invR2 });
        }
      }
      if (!isExact) {
        for (let e = 0; e < N; e += 1) {
          const s = intSeg[e];
          if (s >= w0 && s < w1) {
            midPointCons.push({ e, rx: pr.partOffsetM.x, ry: pr.partOffsetM.y, tx: pr.targetM.x, ty: pr.targetM.y, invR2 });
          }
        }
      }
    }
  }

  interface NodeAimConstraint {
    k: number; rx: number; ry: number; yawOff: number; tx: number; ty: number; sinTol: number; cosTol: number;
  }
  interface MidAimConstraint {
    e: number; rx: number; ry: number; yawOff: number; tx: number; ty: number; sinTol: number; cosTol: number;
  }
  const nodeAimCons: NodeAimConstraint[] = [];
  const midAimCons: MidAimConstraint[] = [];
  for (const ar of aimRules) {
    const w0 = ar.startWaypoint;
    const w1 = ar.endWaypoint;
    const rx = ar.partOffsetM?.x ?? 0;
    const ry = ar.partOffsetM?.y ?? 0;
    const tol = Math.max(1e-4, ar.toleranceRad ?? LOOK_AT_DEFAULT_TOL_RAD);
    const tolEff = Math.max(5e-5, 0.78 * tol);
    const baseAc = {
      rx,
      ry,
      yawOff: ar.yawOffsetRad ?? 0,
      tx: ar.targetM.x,
      ty: ar.targetM.y,
      sinTol: Math.sin(tolEff),
      cosTol: Math.cos(tolEff),
    };
    if (w0 === w1) {
      nodeAimCons.push({ k: wpArrNode[w0], ...baseAc });
      continue;
    }
    const seedPartPts: ControlPoint[] = [];
    for (let k = 0; k < nNodes; k += 1) {
      const b = 6 * k;
      const h = seedInit.X[b + 2];
      seedPartPts.push({
        x: seedInit.X[b] + Math.cos(h) * rx - Math.sin(h) * ry,
        y: seedInit.X[b + 1] + Math.sin(h) * rx + Math.cos(h) * ry,
      });
    }
    for (let s = w0; s < w1; s += 1) {
      const k0 = segStartNode[s];
      const k1 = segEndNode[s];
      const overSpans = spansOverLookAtPoint(seedPartPts, k0, k1, ar.targetM);
      const inOver = (idx: number) => overSpans.some((sp) => idx > sp.before && idx < sp.after);
      for (let k = k0; k <= k1; k += 1) {
        if (!inOver(k)) nodeAimCons.push({ k, ...baseAc });
      }
      for (let e = 0; e < N; e += 1) {
        if (intSeg[e] !== s) continue;
        if (!inOver(intNode0[e]) && !inOver(intNode1[e])) midAimCons.push({ e, ...baseAc });
      }
    }
  }

  // Tangent-heading nodes & midpoints (including fixed headings such as starting/interior turnInPlace,
  // constraining outgoing/incoming velocity along the fixed heading, plus midpoint alignment).
  const tangentNodes: Array<{ k: number; seg: number; dirSide: "self" | "prev" | "next" }> = [];
  const seenTanKey = new Set<string>();
  const isNodeStopped = (k: number) =>
    Boolean(fixed[6 * k + 3] && fixed[6 * k + 4] && X[6 * k + 3] === 0 && X[6 * k + 4] === 0);
  for (let s = 0; s < segCount; s += 1) {
    if (!headingPlan.segTangent[s]) continue;
    const kStart = segStartNode[s];
    const kEnd = segEndNode[s];
    for (let k = kStart; k <= kEnd; k += 1) {
      if (!isNodeStopped(k)) {
        const key = `${k}:self`;
        if (!seenTanKey.has(key)) {
          seenTanKey.add(key);
          tangentNodes.push({ k, seg: s, dirSide: "self" });
        }
      } else {
        if (k === kStart && k < kEnd && !isNodeStopped(k + 1)) {
          const key = `${k}:next`;
          if (!seenTanKey.has(key)) {
            seenTanKey.add(key);
            tangentNodes.push({ k, seg: s, dirSide: "next" });
          }
        }
        if (k === kEnd && k > kStart && !isNodeStopped(k - 1)) {
          const key = `${k}:prev`;
          if (!seenTanKey.has(key)) {
            seenTanKey.add(key);
            tangentNodes.push({ k, seg: s, dirSide: "prev" });
          }
        }
      }
    }
  }
  const tangentMids: number[] = [];
  for (let e = 0; e < N; e += 1) {
    if (headingPlan.segTangent[intSeg[e]]) tangentMids.push(e);
  }

  // Consecutive connected interval pairs (never across a stationary heading-break seam or stop)
  const stopNodeSet = new Set<number>();
  for (let w = 0; w <= segCount; w += 1) {
    if (headingPlan.waypoints[w].isStopped) {
      stopNodeSet.add(wpArrNode[w]);
      stopNodeSet.add(wpDepNode[w]);
    }
  }
  const connectedPairs: Array<{ e0: number; e1: number }> = [];
  for (let e = 0; e < N - 1; e += 1) {
    if (intNode1[e] === intNode0[e + 1] && !stopNodeSet.has(intNode1[e])) {
      connectedPairs.push({ e0: e, e1: e + 1 });
    }
  }
  // Intervals adjacent to a stop/endpoint/seam boundary (need accel/alpha taper under hard jerk limits)
  const boundaryTaperIntervals: number[] = [];
  if (hasHardLinJerk || hasHardAngJerk) {
    for (let e = 0; e < N; e += 1) {
      const k0 = intNode0[e];
      const k1 = intNode1[e];
      if (stopNodeSet.has(k0) || stopNodeSet.has(k1) || e === 0 || e === N - 1) {
        boundaryTaperIntervals.push(e);
      }
    }
  }

  // 4) Multiplier allocations
  const lamEq = new Float64Array(3 * N);
  const lamSeam = new Float64Array(2 * seamPosTies.length);
  const lamShapeNode = new Float64Array(nNodes);
  const lamShapeMid = new Float64Array(N);
  const lamChordNode = new Float64Array(chordExactNodeEqs.length);
  const lamChordMid = new Float64Array(chordExactMidEqs.length);
  const lamExactPt = new Float64Array(2 * exactPointEqs.length);
  const lamTangent = new Float64Array(tangentNodes.length);
  const lamTangentMid = new Float64Array(tangentMids.length);

  const nObs = useObstacles && obstacleModel ? obstacleModel.obstacles.length : 0;
  const nVerts = useObstacles && obstacleModel ? obstacleModel.vertices.length : 0;

  let curOff = 0;
  const offMod = curOff; curOff += 4 * nNodes;
  const offForce = curOff; curOff += 4 * N;
  const offForce1 = curOff; curOff += hasLoadTransfer ? 4 * N : 0;
  const offMotorCap = curOff; curOff += !hasElectrical && phys.physicsMode === "bordeaux" ? (hasLoadTransfer ? 8 * N : 4 * N) : 0;
  const offLift = curOff; curOff += hasLoadTransfer ? 12 * N : 0;
  const offElec = curOff; curOff += hasElectrical ? 34 * N : 0;
  const offEmf = curOff; curOff += N;
  const offVLim = curOff; curOff += nNodes;
  const offALim = curOff; curOff += N;
  const offATan = curOff; curOff += 2 * N;
  const offWLim = curOff; curOff += nNodes;
  const offAlphaLim = curOff; curOff += N;
  const offHardLinJerk = curOff; curOff += hasHardLinJerk ? connectedPairs.length : 0;
  const offHardAngJerk = curOff; curOff += hasHardAngJerk ? connectedPairs.length : 0;
  const offHardLinTaper = curOff; curOff += hasHardLinJerk ? boundaryTaperIntervals.length : 0;
  const offHardAngTaper = curOff; curOff += hasHardAngJerk ? boundaryTaperIntervals.length : 0;
  const offShapeNode = curOff; curOff += hasAnyDrawnLane ? nNodes : 0;
  const offShapeMid = curOff; curOff += hasAnyDrawnLane ? 3 * N : 0;
  const offChordNode = curOff; curOff += chordNodeIneqs.length;
  const offChordMid = curOff; curOff += chordMidIneqs.length;
  const offRegNode = curOff; curOff += totalRegNodeSlots;
  const offRegMid = curOff; curOff += totalRegMidSlots;
  const offFrechetPin = curOff; curOff += frechetPins.length;
  const offPtNode = curOff; curOff += nodePointCons.length;
  const offPtMid = curOff; curOff += midPointCons.length;
  const offAim = curOff; curOff += 3 * nodeAimCons.length;
  const offAimMid = curOff; curOff += 3 * midAimCons.length;
  const offTanDir = curOff; curOff += tangentNodes.length;
  const offTanMidDir = curOff; curOff += tangentMids.length;
  const offDirOmega = curOff; curOff += directedOmegaCons.length;
  const offObsNode = curOff; curOff += useObstacles ? nNodes * nObs : 0;
  // 4 slots per (interval, obstacle): 3 fixed quarter-points + 1 dynamic worst-of-7 scan point
  const offObsMid = curOff; curOff += useObstacles ? 4 * N * nObs : 0;
  const offObsPin = curOff; curOff += useObstacles ? obstaclePins.length : 0;
  const offWall = curOff; curOff += useObstacles ? 4 * nVerts * nNodes : 0;
  const nIneq = curOff;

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

  // Track worst dynamic obstacle scan fraction per (interval, obstacle) so evalAL and updateMultipliers match
  const worstObsU = new Float64Array(useObstacles ? N * nObs : 0).fill(0.5);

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
  const invObsScale = 1 / 0.25;
  const wallMargin = Math.max(0.005, clearanceMarginM);
  const obsMargin = Math.max(0.025, clearanceMarginM + 0.020);
  const effJerkW = jerkWeight * jerkInvAScale2;
  const hardLinJerkEff = hardMaxJerkMps3 * 0.90;
  const hardAngJerkEff = hardMaxAngJerkRadps3 * 0.90;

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
    const k = Math.min(25000, mu * Math.min(rhoIneq, 80) + rhoQuad);
    tmpVal = mu * g + 0.5 * k * g * g;
    tmpD1 = mu + k * g;
    tmpD2 = k;
    return true;
  };

  const applyObsSubpoint = (
    curX: Float64Array,
    curT: Float64Array,
    e: number,
    u: number,
    obsIdx: number,
    isWall: boolean,
    marginM: number,
    muSlot: number,
    assemble: boolean,
  ): { objAdd: number; gMax: number } => {
    if (!obstacleModel) return { objAdd: 0, gMax: -1 };
    const s = intSeg[e];
    const df = intDtFrac[e];
    const dt = curT[s] * df;
    const b0 = 6 * intNode0[e];
    const b1 = 6 * intNode1[e];
    const [w00, w01, w10, w11] = hermiteWeights(u);
    const x0 = curX[b0], y0 = curX[b0 + 1], h0 = curX[b0 + 2], vx0 = curX[b0 + 3], vy0 = curX[b0 + 4], w0 = curX[b0 + 5];
    const x1 = curX[b1], y1 = curX[b1 + 1], h1 = curX[b1 + 2], vx1 = curX[b1 + 3], vy1 = curX[b1 + 4], w1 = curX[b1 + 5];
    const mx = w00 * x0 + w01 * x1 + dt * (w10 * vx0 + w11 * vx1);
    const my = w00 * y0 + w01 * y1 + dt * (w10 * vy0 + w11 * vy1);
    const mh = w00 * h0 + w01 * h1 + dt * (w10 * w0 + w11 * w1);

    let gO = -1;
    let gx = 0;
    let gy = 0;
    let gh = 0;
    if (isWall) {
      const co = Math.cos(mh), sn = Math.sin(mh);
      let worstClr = Number.POSITIVE_INFINITY;
      let wNx = 1, wNy = 0, wRx = 0, wRy = 0;
      for (let vi = 0; vi < nVerts; vi += 1) {
        const rxW = co * obstacleModel.vertices[vi].x - sn * obstacleModel.vertices[vi].y;
        const ryW = sn * obstacleModel.vertices[vi].x + co * obstacleModel.vertices[vi].y;
        const wx = mx + rxW, wy = my + ryW;
        const c1 = wx - FIELD_X_MIN;
        if (c1 < worstClr) { worstClr = c1; wNx = 1; wNy = 0; wRx = rxW; wRy = ryW; }
        const c2 = FIELD_X_MAX - wx;
        if (c2 < worstClr) { worstClr = c2; wNx = -1; wNy = 0; wRx = rxW; wRy = ryW; }
        const c3 = wy - FIELD_Y_MIN;
        if (c3 < worstClr) { worstClr = c3; wNx = 0; wNy = 1; wRx = rxW; wRy = ryW; }
        const c4 = FIELD_Y_MAX - wy;
        if (c4 < worstClr) { worstClr = c4; wNx = 0; wNy = -1; wRx = rxW; wRy = ryW; }
      }
      gO = (marginM - worstClr) * invObsScale;
      gx = -wNx * invObsScale;
      gy = -wNy * invObsScale;
      gh = -(wNx * -wRy + wNy * wRx) * invObsScale;
    } else if (obsIdx >= 0 && obsIdx < nObs) {
      const clr = rotatedFootprintBoxClearance(mx, my, mh, obstacleModel.vertices, obstacleModel.obstacles[obsIdx]);
      gO = (marginM - clr.clearanceM) * invObsScale;
      gx = -clr.nx * invObsScale;
      gy = -clr.ny * invObsScale;
      gh = -(clr.nx * -clr.ryW + clr.ny * clr.rxW) * invObsScale;
    } else {
      return { objAdd: 0, gMax: -1 };
    }

    if (evalIneq(gO, muIneq[muSlot]) && assemble) {
      const c10 = w10 * dt;
      const c11 = w11 * dt;
      const dtc = df * (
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
    return { objAdd: tmpVal, gMax: gO };
  };

  const evalAL = (curX: Float64Array, curT: Float64Array, curZ: Float64Array, assemble: boolean) => {
    if (hasAnyGuide) updateGuideProjections(curX);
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
      const tMinS = segMinT[s];
      if (curT[s] < tMinS) {
        const d = tMinS - curT[s];
        obj += 500 * d * d;
        if (assemble) {
          gT[s] -= 1000 * d;
          Cmat[s * segCount + s] += 1000;
        }
      }
    }

    // Coincident seam-node XY ties (only when waypoint position is free)
    for (let si = 0; si < seamPosTies.length; si += 1) {
      const { kArr, kDep } = seamPosTies[si];
      const bA = 6 * kArr;
      const bD = 6 * kDep;
      const dx = curX[bD] - curX[bA];
      const dy = curX[bD + 1] - curX[bA + 1];
      maxEq = Math.max(maxEq, Math.abs(dx), Math.abs(dy));
      const lx = lamSeam[2 * si];
      const ly = lamSeam[2 * si + 1];
      obj += lx * dx + 0.5 * rhoEq * dx * dx + ly * dy + 0.5 * rhoEq * dy * dy;
      if (assemble) {
        addGradHess([bA, bD], [-1, 1], -1, 0, lx + rhoEq * dx, rhoEq);
        addGradHess([bA + 1, bD + 1], [-1, 1], -1, 0, ly + rhoEq * dy, rhoEq);
      }
    }

    // Per-interval kinematics, forces, physics, and interior rules
    for (let e = 0; e < N; e += 1) {
      const s = intSeg[e];
      const df = intDtFrac[e];
      const Ts = curT[s];
      const dt = Ts * df;
      const invDt = 1 / dt;
      const invTs = 1 / Ts;
      const b0 = 6 * intNode0[e];
      const b1 = 6 * intNode1[e];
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
      const eBase = 3 * e;
      const lx = lamEq[eBase], ly = lamEq[eBase + 1], lh = lamEq[eBase + 2];
      obj += lx * cx + 0.5 * rhoEq * cx * cx + ly * cy + 0.5 * rhoEq * cy * cy + lh * ch + 0.5 * rhoEq * ch * ch;
      if (assemble) {
        const halfDt = -0.5 * dt;
        addGradHess([b0, b1, b0 + 3, b1 + 3], [-1, 1, halfDt, halfDt], s, -vxAvg * df, lx + rhoEq * cx, rhoEq);
        addGradHess([b0 + 1, b1 + 1, b0 + 4, b1 + 4], [-1, 1, halfDt, halfDt], s, -vyAvg * df, ly + rhoEq * cy, rhoEq);
        addGradHess([b0 + 2, b1 + 2, b0 + 5, b1 + 5], [-1, 1, halfDt, halfDt], s, -wAvg * df, lh + rhoEq * ch, rhoEq);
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
            gT[s] += 0.5 * latEdgeWeight * df * ex * ex;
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
      const zOff = 5 * e;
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
        const r0 = 2 * m, r1 = r0 + 1;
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

      const fBase = offForce + 4 * e;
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
          if (evalIneq(g1, muIneq[offForce1 + 4 * e + m])) {
            anyActive = true;
            if (assemble) accCircle(m, fx1, fy1, invFTrac02, qRaw1 > 0 ? 2 * qEff1 * cxM[m] : 0, qRaw1 > 0 ? 2 * qEff1 * cyM[m] : 0, tmpD1, tmpD2, Jw1);
          }
          obj += tmpVal;

          const liftBase = offLift + 12 * e + 3 * m;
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
          const mOff = offMotorCap + (hasLoadTransfer ? 8 : 4) * e + (hasLoadTransfer ? 2 : 1) * m;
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
            let dF = 0, dSp = 0;
            if (j === selfM) {
              dF += (bus!.rW * bus!.cF) / bus!.vUnloaded;
              dSp += bus!.cSp / bus!.vUnloaded;
            }
            if (voltA[j] * currA[j] > 0) {
              dF += kSag * bus!.perContact * bus!.cF * (voltA[j] + bus!.rW * currA[j]);
              dSp += kSag * bus!.perContact * bus!.cSp * currA[j];
            }
            if (dF === 0 && dSp === 0) continue;
            const dfx = dF * dxA[j], dfy = dF * dyA[j];
            const dmvx = dF * dfMvxA[j] + dSp * dxA[j], dmvy = dF * dfMvyA[j] + dSp * dyA[j];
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
            for (let p = 0; p < 5; p += 1) gzBus[p] += dfx * nFlat[r0 * 5 + p] + dfy * nFlat[r1 * 5 + p];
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

        for (let ep = 0; ep < 2; ep += 1) {
          const isStopE = ep === 0 ? isStop0 : isStop1;
          const eOff = ep === 0 ? 0 : 4;
          const cE = ep === 0 ? c0 : c1, sE = ep === 0 ? s0 : s1;
          const vxRE = ep === 0 ? vxR0 : vxR1, vyRE = ep === 0 ? vyR0 : vyR1, wE = ep === 0 ? w0 : w1;
          const fE = ep === 0 ? fVec0 : fVec1, JwE = ep === 0 ? Jw0 : Jw1;
          if (isStopE) {
            for (let m = 0; m < 4; m += 1) {
              const elecBase = offElec + 34 * e + 17 * ep + 4 * m;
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
              const elecBase = offElec + 34 * e + 17 * ep + 4 * m;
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
            if (evalIneq(gMinBus, muIneq[offElec + 34 * e + 17 * ep + 16])) {
              anyActive = true;
              if (assemble) accBusConstraint(eOff, cE, sE, vxRE, vyRE, JwE, -1, bus.rBat / (vU * sqrtDisc), tmpD1, tmpD2);
            }
            obj += tmpVal;
          } else {
            for (let m = 0; m < 4; m += 1) {
              const elecBase = offElec + 34 * e + 17 * ep + 4 * m;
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
          savedV0[5 * e + p] = v0Tmp[p];
          savedGz[5 * e + p] = gz[p];
          sumGzV0 += gz[p] * v0Tmp[p];
        }
        savedV.set(vTmp, 45 * e);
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

      // Bordeaux chassis limits (EMF, cornering, continuous tangential accel/decel, angular accel)
      if (phys.physicsMode === "bordeaux") {
        const v0 = Math.sqrt(vx0 * vx0 + vy0 * vy0 + 1e-4);
        const v1 = Math.sqrt(vx1 * vx1 + vy1 * vy1 + 1e-4);
        const dv = v1 - v0;
        const sm = Math.sqrt(dv * dv + 1e-4);
        const vHi = 0.5 * (v0 + v1 + sm);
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
        if (evalIneq(gEmf, muIneq[offEmf + e]) && assemble) {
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
            s, -aTan1 / (aMotorChassis * Ts), tmpD1, tmpD2,
          );
        }
        obj += tmpVal;

        const gA = (ax * ax + ay * ay) * invALim2 - 1.0;
        if (gA > maxIneq) maxIneq = gA;
        if (evalIneq(gA, muIneq[offALim + e]) && assemble) {
          const cAx = 2 * ax * invALim2, cAy = 2 * ay * invALim2;
          addGradHess([b0 + 3, b0 + 4, b1 + 3, b1 + 4], [-cAx * invDt, -cAy * invDt, cAx * invDt, cAy * invDt], s, -(cAx * ax + cAy * ay) * invTs, tmpD1, tmpD2);
        }
        obj += tmpVal;

        const aTP = Math.min(intATanPos[e], phys.aTanPosLim);
        const gTP = aTan1 / aTP - 1.0;
        if (gTP > maxIneq) maxIneq = gTP;
        if (evalIneq(gTP, muIneq[offATan + 2 * e]) && assemble) {
          const invATP = 1 / aTP;
          addGradHess([b0 + 3, b0 + 4, b1 + 3, b1 + 4], [dAT1_vx0 * invATP, dAT1_vy0 * invATP, dAT1_vx1 * invATP, dAT1_vy1 * invATP], s, -aTan1 * invATP * invTs, tmpD1, tmpD2);
        }
        obj += tmpVal;

        const aTN = Math.min(intATanNeg[e], phys.aTanNegLim);
        const gTN = aDec0 / aTN - 1.0;
        if (gTN > maxIneq) maxIneq = gTN;
        if (evalIneq(gTN, muIneq[offATan + 2 * e + 1]) && assemble) {
          const invATN = 1 / aTN;
          addGradHess([b0 + 3, b0 + 4, b1 + 3, b1 + 4], [dAD0_vx0 * invATN, dAD0_vy0 * invATN, dAD0_vx1 * invATN, dAD0_vy1 * invATN], s, -aDec0 * invATN * invTs, tmpD1, tmpD2);
        }
        obj += tmpVal;

        const alL = Math.min(intAlphaLim[e], phys.alphaLim);
        const invAl2 = 1 / (alL * alL);
        const gAl = alpha * alpha * invAl2 - 1.0;
        if (gAl > maxIneq) maxIneq = gAl;
        if (evalIneq(gAl, muIneq[offAlphaLim + e]) && assemble) {
          const cAl = 2 * alpha * invAl2;
          addGradHess([b0 + 5, b1 + 5], [-cAl * invDt, cAl * invDt], s, -cAl * alpha * invTs, tmpD1, tmpD2);
        }
        obj += tmpVal;
      }

      // Interior quarter-point StayInLane(drawn)
      const effR = segEffR[s];
      if (effR !== null) {
        if (effR === 0) {
          const slot = 3 * e + 1;
          const mx = 0.5 * (x0 + x1) + 0.125 * dt * (vx0 - vx1);
          const my = 0.5 * (y0 + y1) + 0.125 * dt * (vy0 - vy1);
          const ex = mx - midProjX[slot];
          const ey = my - midProjY[slot];
          const en = ex * midProjNx[slot] + ey * midProjNy[slot];
          if (Math.abs(en) > maxEq) maxEq = Math.abs(en);
          const lm = lamShapeMid[e];
          obj += lm * en + 0.5 * rhoEq * en * en;
          if (assemble) {
            const nx = midProjNx[slot], ny = midProjNy[slot];
            const vc = 0.125 * dt;
            const dtc = 0.125 * df * (nx * (vx0 - vx1) + ny * (vy0 - vy1));
            addGradHess(
              [b0, b0 + 1, b0 + 3, b0 + 4, b1, b1 + 1, b1 + 3, b1 + 4],
              [0.5 * nx, 0.5 * ny, vc * nx, vc * ny, 0.5 * nx, 0.5 * ny, -vc * nx, -vc * ny],
              s, dtc, lm + rhoEq * en, rhoEq,
            );
          }
        } else {
          const invR2 = 1 / (effR * effR);
          for (let q = 0; q < 3; q += 1) {
            const [w0q, w1q, wvq] = SHAPE_SUB_W[q];
            const slot = 3 * e + q;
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
                const dtc = wvq * df * (fx2 * (vx0 - vx1) + fy2 * (vy0 - vy1));
                addGradHess(
                  [b0, b0 + 1, b0 + 3, b0 + 4, b1, b1 + 1, b1 + 3, b1 + 4],
                  [w0q * fx2, w0q * fy2, vc * fx2, vc * fy2, w1q * fx2, w1q * fy2, -vc * fx2, -vc * fy2],
                  s, dtc, tmpD1, tmpD2,
                );
              }
            } else {
              const nx = midProjNx[slot], ny = midProjNy[slot];
              const en = ex * nx + ey * ny;
              const gS = (en * en) * invR2 - 1.0;
              if (gS > maxIneq) maxIneq = gS;
              if (evalIneq(gS, muIneq[offShapeMid + slot]) && assemble) {
                const c2 = 2 * en * invR2;
                const fx2 = c2 * nx, fy2 = c2 * ny;
                const vc = wvq * dt;
                const dtc = wvq * df * (fx2 * (vx0 - vx1) + fy2 * (vy0 - vy1));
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

      // Interior quarter-point obstacle clearance (u = 0.25, 0.50, 0.75) + 4th dynamic worst-of-7 scan point
      if (useObstacles && obstacleModel) {
        const cullDist = obstacleModel.radius + obsMargin + 0.35;
        const xMidApprox = 0.5 * (x0 + x1);
        const yMidApprox = 0.5 * (y0 + y1);
        const spanHalf = 0.5 * Math.hypot(x1 - x0, y1 - y0) + 0.25;
        for (let oi = 0; oi < nObs; oi += 1) {
          const obs = obstacleModel.obstacles[oi];
          const bdx = Math.max(0, obs.xMin - xMidApprox, xMidApprox - obs.xMax);
          const bdy = Math.max(0, obs.yMin - yMidApprox, yMidApprox - obs.yMax);
          if (bdx > cullDist + spanHalf || bdy > cullDist + spanHalf) continue;

          for (let si = 0; si < 3; si += 1) {
            const [w00, w01, w10, w11] = OBS_SUB_WEIGHTS[si];
            const mx = w00 * x0 + w01 * x1 + dt * (w10 * vx0 + w11 * vx1);
            const my = w00 * y0 + w01 * y1 + dt * (w10 * vy0 + w11 * vy1);
            const mh = w00 * h0 + w01 * h1 + dt * (w10 * w0 + w11 * w1);
            const clr = rotatedFootprintBoxClearance(mx, my, mh, obstacleModel.vertices, obs);
            const gO = (obsMargin - clr.clearanceM) * invObsScale;
            if (gO > maxIneq) maxIneq = gO;
            const slot = offObsMid + (4 * e + si) * nObs + oi;
            if (evalIneq(gO, muIneq[slot]) && assemble) {
              const gx = -clr.nx * invObsScale;
              const gy = -clr.ny * invObsScale;
              const gh = -(clr.nx * -clr.ryW + clr.ny * clr.rxW) * invObsScale;
              const c10 = w10 * dt;
              const c11 = w11 * dt;
              const dtc = df * (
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

          // 4th dynamic slot: dense u = 1/8..7/8 scan eliminates corner-grazing dips between quarter-points
          let bestU = 0.5;
          let minClr = Number.POSITIVE_INFINITY;
          for (let qi = 0; qi < OBS_SCAN_US.length; qi += 1) {
            const u = OBS_SCAN_US[qi];
            const [w00, w01, w10, w11] = hermiteWeights(u);
            const mx = w00 * x0 + w01 * x1 + dt * (w10 * vx0 + w11 * vx1);
            const my = w00 * y0 + w01 * y1 + dt * (w10 * vy0 + w11 * vy1);
            const mh = w00 * h0 + w01 * h1 + dt * (w10 * w0 + w11 * w1);
            const c = rotatedFootprintBoxClearance(mx, my, mh, obstacleModel.vertices, obs).clearanceM;
            if (c < minClr) {
              minClr = c;
              bestU = u;
            }
          }
          worstObsU[e * nObs + oi] = bestU;
          const resDyn = applyObsSubpoint(curX, curT, e, bestU, oi, false, obsMargin, offObsMid + (4 * e + 3) * nObs + oi, assemble);
          if (resDyn.gMax > maxIneq) maxIneq = resDyn.gMax;
          obj += resDyn.objAdd;
        }
      }
    }

    // Reactive swept-obstacle witness pins (added only when continuous 1-Lipschitz certifier detects a grazing collision)
    if (useObstacles && obstacleModel) {
      for (let pi = 0; pi < obstaclePins.length; pi += 1) {
        const pin = obstaclePins[pi];
        const resPin = applyObsSubpoint(curX, curT, pin.e, pin.u, pin.obsIdx, pin.isWall, pin.marginM, offObsPin + pi, assemble);
        if (resPin.gMax > maxIneq) maxIneq = resPin.gMax;
        obj += resPin.objAdd;
      }
    }

    // Soft jerk smoothness + Hard maxJerk / maxAngJerk across connected interval pairs (bw = 17)
    for (let pi = 0; pi < connectedPairs.length; pi += 1) {
      const { e0, e1 } = connectedPairs[pi];
      const s = intSeg[e0];
      const sN = intSeg[e1];
      const dt = curT[s] * intDtFrac[e0];
      const dtN = curT[sN] * intDtFrac[e1];
      const invDt = 1 / dt;
      const invDtN = 1 / dtN;
      const invTs = 1 / curT[s];
      const invTsN = 1 / curT[sN];
      const b0 = 6 * intNode0[e0];
      const b1 = 6 * intNode1[e0];
      const b2 = 6 * intNode1[e1];
      const vx0 = curX[b0 + 3], vy0 = curX[b0 + 4], w0 = curX[b0 + 5];
      const vx1 = curX[b1 + 3], vy1 = curX[b1 + 4], w1 = curX[b1 + 5];
      const vx2 = curX[b2 + 3], vy2 = curX[b2 + 4], w2 = curX[b2 + 5];
      const ax = (vx1 - vx0) * invDt;
      const ay = (vy1 - vy0) * invDt;
      const alpha = (w1 - w0) * invDt;
      const axN = (vx2 - vx1) * invDtN;
      const ayN = (vy2 - vy1) * invDtN;
      const alN = (w2 - w1) * invDtN;
      const dtAvg = 0.5 * (dt + dtN);
      const invDtAvg = 1 / dtAvg;
      const jx = (axN - ax) * invDtAvg;
      const jy = (ayN - ay) * invDtAvg;
      const ja = (alN - alpha) * invDtAvg;

      if (hasSoftJerk) {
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

      if (hasHardLinJerk) {
        // Exact smooth linear-norm jerk constraint matching addJerkDiagnostics (|aN - a| / dt <= J_max)
        const invDen = 1 / (hardLinJerkEff * dt);
        const dax = axN - ax;
        const day = ayN - ay;
        const nA = Math.hypot(dax, day, 1e-4);
        const gJL = nA * invDen - 1.0;
        if (gJL > maxIneq) maxIneq = gJL;
        if (evalIneq(gJL, muIneq[offHardLinJerk + pi]) && assemble) {
          const ux = (dax / nA) * invDen;
          const uy = (day / nA) * invDen;
          const cx0 = ux * invDt;
          const cx1 = -ux * (invDt + invDtN);
          const cx2 = ux * invDtN;
          const cy0 = uy * invDt;
          const cy1 = -uy * (invDt + invDtN);
          const cy2 = uy * invDtN;
          const dT0 = (ux * ax + uy * ay - nA * invDen) * invTs;
          const dT1 = -(ux * axN + uy * ayN) * invTsN;
          if (s === sN) {
            addGradHess([b0 + 3, b1 + 3, b2 + 3, b0 + 4, b1 + 4, b2 + 4], [cx0, cx1, cx2, cy0, cy1, cy2], s, dT0 + dT1, tmpD1, tmpD2);
          } else {
            addGradHess2T([b0 + 3, b1 + 3, b2 + 3, b0 + 4, b1 + 4, b2 + 4], [cx0, cx1, cx2, cy0, cy1, cy2], s, dT0, sN, dT1, tmpD1, tmpD2);
          }
        }
        obj += tmpVal;
      }

      if (hasHardAngJerk) {
        // Exact smooth linear-norm angular jerk matching addJerkDiagnostics (|alN - al| / dtAvg <= J_ang_max)
        const invDenA = 1 / (hardAngJerkEff * dtAvg);
        const dal = alN - alpha;
        const nAl = Math.hypot(dal, 1e-4);
        const gJA = nAl * invDenA - 1.0;
        if (gJA > maxIneq) maxIneq = gJA;
        if (evalIneq(gJA, muIneq[offHardAngJerk + pi]) && assemble) {
          const ua = (dal / nAl) * invDenA;
          const ca0 = ua * invDt;
          const ca1 = -ua * (invDt + invDtN);
          const ca2 = ua * invDtN;
          const dT0 = (ua * alpha - nAl * invDenA * (0.5 * dt * invDtAvg)) * invTs;
          const dT1 = (-ua * alN - nAl * invDenA * (0.5 * dtN * invDtAvg)) * invTsN;
          if (s === sN) {
            addGradHess([b0 + 5, b1 + 5, b2 + 5], [ca0, ca1, ca2], s, dT0 + dT1, tmpD1, tmpD2);
          } else {
            addGradHess2T([b0 + 5, b1 + 5, b2 + 5], [ca0, ca1, ca2], s, dT0, sN, dT1, tmpD1, tmpD2);
          }
        }
        obj += tmpVal;
      }
    }

    // Hard jerk endpoint / stop boundary acceleration tapers (a -> 0, alpha -> 0 at stops)
    if (hasHardLinJerk || hasHardAngJerk) {
      for (let bi = 0; bi < boundaryTaperIntervals.length; bi += 1) {
        const e = boundaryTaperIntervals[bi];
        const s = intSeg[e];
        const dt = curT[s] * intDtFrac[e];
        const invDt = 1 / dt;
        const invTs = 1 / curT[s];
        const b0 = 6 * intNode0[e];
        const b1 = 6 * intNode1[e];
        const ax = (curX[b1 + 3] - curX[b0 + 3]) * invDt;
        const ay = (curX[b1 + 4] - curX[b0 + 4]) * invDt;
        const alpha = (curX[b1 + 5] - curX[b0 + 5]) * invDt;
        const isInteriorStop = (e > 0 && stopNodeSet.has(intNode0[e])) || (e + 1 < N && stopNodeSet.has(intNode1[e]));
        const taperScale = isInteriorStop ? 0.5 : 1.0;

        if (hasHardLinJerk) {
          const invDen = 1 / (hardLinJerkEff * taperScale * dt);
          const nA = Math.hypot(ax, ay, 1e-4);
          const gTaper = nA * invDen - 1.0;
          if (gTaper > maxIneq) maxIneq = gTaper;
          if (evalIneq(gTaper, muIneq[offHardLinTaper + bi]) && assemble) {
            const ux = (ax / nA) * invDen;
            const uy = (ay / nA) * invDen;
            const dT = (-ux * ax - uy * ay - nA * invDen) * invTs;
            addGradHess([b0 + 3, b0 + 4, b1 + 3, b1 + 4], [-ux * invDt, -uy * invDt, ux * invDt, uy * invDt], s, dT, tmpD1, tmpD2);
          }
          obj += tmpVal;
        }
        if (hasHardAngJerk) {
          const invDenA = 1 / (hardAngJerkEff * taperScale * dt);
          const nAl = Math.hypot(alpha, 1e-4);
          const gAT = nAl * invDenA - 1.0;
          if (gAT > maxIneq) maxIneq = gAT;
          if (evalIneq(gAT, muIneq[offHardAngTaper + bi]) && assemble) {
            const ua = (alpha / nAl) * invDenA;
            const dT = (-ua * alpha - nAl * invDenA) * invTs;
            addGradHess([b0 + 5, b1 + 5], [-ua * invDt, ua * invDt], s, dT, tmpD1, tmpD2);
          }
          obj += tmpVal;
        }
      }
    }

    // Chord StayInLane exact equalities & inequalities (nodes + midpoints)
    for (let ci = 0; ci < chordExactNodeEqs.length; ci += 1) {
      const ce = chordExactNodeEqs[ci];
      const b = 6 * ce.k;
      const en = (curX[b] - ce.ax) * ce.nx + (curX[b + 1] - ce.ay) * ce.ny;
      if (Math.abs(en) > maxEq) maxEq = Math.abs(en);
      const lc = lamChordNode[ci];
      obj += lc * en + 0.5 * rhoEq * en * en;
      if (assemble) addGradHess([b, b + 1], [ce.nx, ce.ny], -1, 0, lc + rhoEq * en, rhoEq);
      if (!fixed[b + 3] && !fixed[b + 4]) {
        const vn = curX[b + 3] * ce.nx + curX[b + 4] * ce.ny;
        obj += 0.04 * vn * vn;
        if (assemble) addGradHess([b + 3, b + 4], [ce.nx, ce.ny], -1, 0, 0.08 * vn, 0.08);
      }
    }
    for (let ci = 0; ci < chordExactMidEqs.length; ci += 1) {
      const ce = chordExactMidEqs[ci];
      const s = intSeg[ce.e], df = intDtFrac[ce.e], dt = curT[s] * df;
      const b0 = 6 * intNode0[ce.e], b1 = 6 * intNode1[ce.e];
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const en = (mx - ce.ax) * ce.nx + (my - ce.ay) * ce.ny;
      if (Math.abs(en) > maxEq) maxEq = Math.abs(en);
      const lc = lamChordMid[ci];
      obj += lc * en + 0.5 * rhoEq * en * en;
      if (assemble) {
        const vc = 0.125 * dt;
        const dtc = 0.125 * df * (ce.nx * (curX[b0 + 3] - curX[b1 + 3]) + ce.ny * (curX[b0 + 4] - curX[b1 + 4]));
        addGradHess(
          [b0, b0 + 1, b0 + 3, b0 + 4, b1, b1 + 1, b1 + 3, b1 + 4],
          [0.5 * ce.nx, 0.5 * ce.ny, vc * ce.nx, vc * ce.ny, 0.5 * ce.nx, 0.5 * ce.ny, -vc * ce.nx, -vc * ce.ny],
          s, dtc, lc + rhoEq * en, rhoEq,
        );
      }
    }
    for (let ci = 0; ci < chordNodeIneqs.length; ci += 1) {
      const cn = chordNodeIneqs[ci];
      const b = 6 * cn.k;
      const en = (curX[b] - cn.ax) * cn.nx + (curX[b + 1] - cn.ay) * cn.ny;
      const gC = en * en * cn.invR2 - 1.0;
      if (gC > maxIneq) maxIneq = gC;
      if (evalIneq(gC, muIneq[offChordNode + ci]) && assemble) {
        const c2 = 2 * en * cn.invR2;
        addGradHess([b, b + 1], [c2 * cn.nx, c2 * cn.ny], -1, 0, tmpD1, tmpD2);
      }
      obj += tmpVal;
    }
    for (let ci = 0; ci < chordMidIneqs.length; ci += 1) {
      const cm = chordMidIneqs[ci];
      const s = intSeg[cm.e], df = intDtFrac[cm.e], dt = curT[s] * df;
      const b0 = 6 * intNode0[cm.e], b1 = 6 * intNode1[cm.e];
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const en = (mx - cm.ax) * cm.nx + (my - cm.ay) * cm.ny;
      const gC = en * en * cm.invR2 - 1.0;
      if (gC > maxIneq) maxIneq = gC;
      if (evalIneq(gC, muIneq[offChordMid + ci]) && assemble) {
        const c2 = 2 * en * cm.invR2;
        const fx2 = c2 * cm.nx, fy2 = c2 * cm.ny;
        const vc = 0.125 * dt;
        const dtc = 0.125 * df * (fx2 * (curX[b0 + 3] - curX[b1 + 3]) + fy2 * (curX[b0 + 4] - curX[b1 + 4]));
        addGradHess(
          [b0, b0 + 1, b0 + 3, b0 + 4, b1, b1 + 1, b1 + 3, b1 + 4],
          [0.5 * fx2, 0.5 * fy2, vc * fx2, vc * fy2, 0.5 * fx2, 0.5 * fy2, -vc * fx2, -vc * fy2],
          s, dtc, tmpD1, tmpD2,
        );
      }
      obj += tmpVal;
    }

    // KeepInRegion rotated-footprint constraints (nodes + midpoints)
    for (let ri = 0; ri < regionNodeList.length; ri += 1) {
      const { k, rule, padM } = regionNodeList[ri];
      const baseSlot = offRegNode + regionNodeOffsets[ri];
      const b = 6 * k;
      const x = curX[b], y = curX[b + 1], h = curX[b + 2];
      const co = Math.cos(h), sn = Math.sin(h);
      const sh = rule.shape;
      if (sh.kind === "circle") {
        const rEff = Math.max(0.01, sh.radiusM - padM);
        const invR2 = 1 / (rEff * rEff);
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const rxW = co * footprintVerts[vi].x - sn * footprintVerts[vi].y;
          const ryW = sn * footprintVerts[vi].x + co * footprintVerts[vi].y;
          const ex = x + rxW - sh.centerM.x;
          const ey = y + ryW - sh.centerM.y;
          const gR = (ex * ex + ey * ey) * invR2 - 1.0;
          if (gR > maxIneq) maxIneq = gR;
          if (evalIneq(gR, muIneq[baseSlot + vi]) && assemble) {
            const gx = 2 * ex * invR2;
            const gy = 2 * ey * invR2;
            const gh = gx * -ryW + gy * rxW;
            addGradHess([b, b + 1, b + 2], [gx, gy, gh], -1, 0, tmpD1, tmpD2);
          }
          obj += tmpVal;
        }
      } else {
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const rxW = co * footprintVerts[vi].x - sn * footprintVerts[vi].y;
          const ryW = sn * footprintVerts[vi].x + co * footprintVerts[vi].y;
          const wx = x + rxW, wy = y + ryW;
          const sBase = baseSlot + 4 * vi;
          const g1 = (sh.xMin + padM - wx) * invObsScale;
          if (g1 > maxIneq) maxIneq = g1;
          if (evalIneq(g1, muIneq[sBase]) && assemble) addGradHess([b, b + 2], [-invObsScale, ryW * invObsScale], -1, 0, tmpD1, tmpD2);
          obj += tmpVal;
          const g2 = (wx - (sh.xMax - padM)) * invObsScale;
          if (g2 > maxIneq) maxIneq = g2;
          if (evalIneq(g2, muIneq[sBase + 1]) && assemble) addGradHess([b, b + 2], [invObsScale, -ryW * invObsScale], -1, 0, tmpD1, tmpD2);
          obj += tmpVal;
          const g3 = (sh.yMin + padM - wy) * invObsScale;
          if (g3 > maxIneq) maxIneq = g3;
          if (evalIneq(g3, muIneq[sBase + 2]) && assemble) addGradHess([b + 1, b + 2], [-invObsScale, -rxW * invObsScale], -1, 0, tmpD1, tmpD2);
          obj += tmpVal;
          const g4 = (wy - (sh.yMax - padM)) * invObsScale;
          if (g4 > maxIneq) maxIneq = g4;
          if (evalIneq(g4, muIneq[sBase + 3]) && assemble) addGradHess([b + 1, b + 2], [invObsScale, rxW * invObsScale], -1, 0, tmpD1, tmpD2);
          obj += tmpVal;
        }
      }
    }
    for (let ri = 0; ri < regionMidList.length; ri += 1) {
      const { e, rule, padM } = regionMidList[ri];
      const baseSlot = offRegMid + regionMidOffsets[ri];
      const s = intSeg[e], df = intDtFrac[e], dt = curT[s] * df;
      const b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const mh = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (curX[b0 + 5] - curX[b1 + 5]);
      const co = Math.cos(mh), sn = Math.sin(mh);
      const vc = 0.125 * dt;
      const idxs = [b0, b0 + 1, b0 + 2, b0 + 3, b0 + 4, b0 + 5, b1, b1 + 1, b1 + 2, b1 + 3, b1 + 4, b1 + 5];
      const applyMidGrad = (gx: number, gy: number, gh: number, d1: number, d2: number) => {
        const dtc = 0.125 * df * (gx * (curX[b0 + 3] - curX[b1 + 3]) + gy * (curX[b0 + 4] - curX[b1 + 4]) + gh * (curX[b0 + 5] - curX[b1 + 5]));
        addGradHess(
          idxs,
          [0.5 * gx, 0.5 * gy, 0.5 * gh, vc * gx, vc * gy, vc * gh, 0.5 * gx, 0.5 * gy, 0.5 * gh, -vc * gx, -vc * gy, -vc * gh],
          s, dtc, d1, d2,
        );
      };
      const sh = rule.shape;
      if (sh.kind === "circle") {
        const rEff = Math.max(0.01, sh.radiusM - padM);
        const invR2 = 1 / (rEff * rEff);
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const rxW = co * footprintVerts[vi].x - sn * footprintVerts[vi].y;
          const ryW = sn * footprintVerts[vi].x + co * footprintVerts[vi].y;
          const ex = mx + rxW - sh.centerM.x;
          const ey = my + ryW - sh.centerM.y;
          const gR = (ex * ex + ey * ey) * invR2 - 1.0;
          if (gR > maxIneq) maxIneq = gR;
          if (evalIneq(gR, muIneq[baseSlot + vi]) && assemble) {
            const gx = 2 * ex * invR2, gy = 2 * ey * invR2;
            applyMidGrad(gx, gy, gx * -ryW + gy * rxW, tmpD1, tmpD2);
          }
          obj += tmpVal;
        }
      } else {
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const rxW = co * footprintVerts[vi].x - sn * footprintVerts[vi].y;
          const ryW = sn * footprintVerts[vi].x + co * footprintVerts[vi].y;
          const wx = mx + rxW, wy = my + ryW;
          const sBase = baseSlot + 4 * vi;
          const g1 = (sh.xMin + padM - wx) * invObsScale;
          if (g1 > maxIneq) maxIneq = g1;
          if (evalIneq(g1, muIneq[sBase]) && assemble) applyMidGrad(-invObsScale, 0, ryW * invObsScale, tmpD1, tmpD2);
          obj += tmpVal;
          const g2 = (wx - (sh.xMax - padM)) * invObsScale;
          if (g2 > maxIneq) maxIneq = g2;
          if (evalIneq(g2, muIneq[sBase + 1]) && assemble) applyMidGrad(invObsScale, 0, -ryW * invObsScale, tmpD1, tmpD2);
          obj += tmpVal;
          const g3 = (sh.yMin + padM - wy) * invObsScale;
          if (g3 > maxIneq) maxIneq = g3;
          if (evalIneq(g3, muIneq[sBase + 2]) && assemble) applyMidGrad(0, -invObsScale, -rxW * invObsScale, tmpD1, tmpD2);
          obj += tmpVal;
          const g4 = (wy - (sh.yMax - padM)) * invObsScale;
          if (g4 > maxIneq) maxIneq = g4;
          if (evalIneq(g4, muIneq[sBase + 3]) && assemble) applyMidGrad(0, invObsScale, rxW * invObsScale, tmpD1, tmpD2);
          obj += tmpVal;
        }
      }
    }

    // Post-solve Fréchet corner-apex pins
    for (let fi = 0; fi < frechetPins.length; fi += 1) {
      const pin = frechetPins[fi];
      const b0 = 6 * intNode0[pin.e], b1 = 6 * intNode1[pin.e];
      const w0p = 1 - pin.u, w1p = pin.u;
      const ex = w0p * curX[b0] + w1p * curX[b1] - pin.qx;
      const ey = w0p * curX[b0 + 1] + w1p * curX[b1 + 1] - pin.qy;
      const invR2 = 1 / (pin.effR * pin.effR);
      const gF = (ex * ex + ey * ey) * invR2 - 1.0;
      if (gF > maxIneq) maxIneq = gF;
      if (evalIneq(gF, muIneq[offFrechetPin + fi]) && assemble) {
        const fx2 = 2 * ex * invR2, fy2 = 2 * ey * invR2;
        addGradHess([b0, b0 + 1, b1, b1 + 1], [w0p * fx2, w0p * fy2, w1p * fx2, w1p * fy2], -1, 0, tmpD1, tmpD2);
      }
      obj += tmpVal;
    }

    // Midpoint KeepPartNearPoint constraints
    for (let pi = 0; pi < midPointCons.length; pi += 1) {
      const pc = midPointCons[pi];
      const s = intSeg[pc.e], df = intDtFrac[pc.e], dt = curT[s] * df;
      const b0 = 6 * intNode0[pc.e], b1 = 6 * intNode1[pc.e];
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
        const gx = 2 * ex * pc.invR2, gy = 2 * ey * pc.invR2;
        const gh = gx * -offY + gy * offX;
        const vc = 0.125 * dt;
        const dtc = 0.125 * df * (gx * (curX[b0 + 3] - curX[b1 + 3]) + gy * (curX[b0 + 4] - curX[b1 + 4]) + gh * (curX[b0 + 5] - curX[b1 + 5]));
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

      // Scale-invariant pseudo-Huber soft drawing preference (exact Euclidean distance at vertices)
      const gSeg = nodeSeg[k];
      if (hasAnyGuide && segGuideActive[gSeg] && !fixed[b] && k > segStartNode[gSeg] && k < segEndNode[gSeg]) {
        const dtFrac = nodeGuideDtFrac[k];
        const dtS = curT[gSeg] * dtFrac;
        const Ls = segGuideScale[gSeg];
        const invL2 = 1 / (Ls * Ls);
        const ex = x - gProjX[k];
        const ey = y - gProjY[k];
        const d2 = ex * ex + ey * ey;
        const r2 = d2 * invL2;
        if (!Number.isFinite(guideHuberDelta)) {
          const phi = 0.5 * guideW * r2;
          obj += dtS * phi;
          if (assemble) {
            const coef = dtS * guideW * invL2;
            if (gProjVertex[k]) {
              addGradHess([b], [1], -1, 0, coef * ex, coef);
              addGradHess([b + 1], [1], -1, 0, coef * ey, coef);
            } else {
              const nx = gProjNx[k], ny = gProjNy[k];
              const en = ex * nx + ey * ny;
              addGradHess([b, b + 1], [nx, ny], -1, 0, coef * en, coef);
            }
            gT[gSeg] += dtFrac * phi;
          }
        } else {
          const dlt2 = guideHuberDelta * guideHuberDelta;
          const psi = Math.sqrt(1 + r2 / dlt2);
          const phi = guideW * dlt2 * (psi - 1);
          obj += dtS * phi;
          if (assemble) {
            const coefG = (dtS * guideW * invL2) / psi;
            if (gProjVertex[k]) {
              const d = Math.sqrt(d2);
              if (d > 1e-12) {
                const ux = ex / d, uy = ey / d;
                addGradHess([b, b + 1], [ux, uy], -1, 0, coefG * d, coefG / (psi * psi));
                addGradHess([b, b + 1], [-uy, ux], -1, 0, 0, coefG);
              } else {
                addGradHess([b], [1], -1, 0, coefG * ex, coefG);
                addGradHess([b + 1], [1], -1, 0, coefG * ey, coefG);
              }
            } else {
              const nx = gProjNx[k], ny = gProjNy[k];
              const en = ex * nx + ey * ny;
              addGradHess([b, b + 1], [nx, ny], -1, 0, coefG * en, coefG / (psi * psi));
            }
            gT[gSeg] += dtFrac * phi;
          }
        }
      }

      // Node StayInLane(drawn)
      const effR = segEffR[gSeg];
      if (effR !== null && !fixed[b] && k > segStartNode[gSeg] && k < segEndNode[gSeg]) {
        const ex = x - nodeProjX[k], ey = y - nodeProjY[k];
        if (effR === 0) {
          const en = ex * nodeProjNx[k] + ey * nodeProjNy[k];
          if (Math.abs(en) > maxEq) maxEq = Math.abs(en);
          const ln = lamShapeNode[k];
          obj += ln * en + 0.5 * rhoEq * en * en;
          if (assemble) addGradHess([b, b + 1], [nodeProjNx[k], nodeProjNy[k]], -1, 0, ln + rhoEq * en, rhoEq);
          if (!fixed[b + 3] && !fixed[b + 4]) {
            const vn = vx * nodeProjNx[k] + vy * nodeProjNy[k];
            obj += 0.04 * vn * vn;
            if (assemble) addGradHess([b + 3, b + 4], [nodeProjNx[k], nodeProjNy[k]], -1, 0, 0.08 * vn, 0.08);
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
          if (Math.max(0, obs.xMin - x, x - obs.xMax) > cullDist || Math.max(0, obs.yMin - y, y - obs.yMax) > cullDist) continue;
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
        if (x < FIELD_X_MIN + cullDist || x > FIELD_X_MAX - cullDist || y < FIELD_Y_MIN + cullDist || y > FIELD_Y_MAX - cullDist) {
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

    // Exact KeepPartNearPoint coordinate equalities
    for (let ei = 0; ei < exactPointEqs.length; ei += 1) {
      const ep = exactPointEqs[ei];
      const b = 6 * ep.k;
      const h = curX[b + 2], co = Math.cos(h), sn = Math.sin(h);
      const offX = co * ep.rx - sn * ep.ry;
      const offY = sn * ep.rx + co * ep.ry;
      const ex = curX[b] + offX - ep.tx;
      const ey = curX[b + 1] + offY - ep.ty;
      maxEq = Math.max(maxEq, Math.abs(ex), Math.abs(ey));
      const lx = lamExactPt[2 * ei], ly = lamExactPt[2 * ei + 1];
      obj += lx * ex + 0.5 * rhoEq * ex * ex + ly * ey + 0.5 * rhoEq * ey * ey;
      if (assemble) {
        addGradHess([b, b + 2], [1, -offY], -1, 0, lx + rhoEq * ex, rhoEq);
        addGradHess([b + 1, b + 2], [1, offX], -1, 0, ly + rhoEq * ey, rhoEq);
      }
    }

    // Node KeepPartNearPoint ball constraints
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
        const gx = 2 * ex * pc.invR2, gy = 2 * ey * pc.invR2;
        addGradHess([b, b + 1, b + 2], [gx, gy, gx * -offY + gy * offX], -1, 0, tmpD1, tmpD2);
      }
      obj += tmpVal;
    }

    // Node AimPartAtPoint / LookAt constraints
    for (let ai = 0; ai < nodeAimCons.length; ai += 1) {
      const ac = nodeAimCons[ai];
      const b = 6 * ac.k;
      const h = curX[b + 2], co = Math.cos(h), sn = Math.sin(h);
      const offX = co * ac.rx - sn * ac.ry;
      const offY = sn * ac.rx + co * ac.ry;
      const dx = ac.tx - (curX[b] + offX), dy = ac.ty - (curX[b + 1] + offY);
      const r = Math.hypot(dx, dy);
      if (r < 1e-5) continue;
      const phi = h + ac.yawOff;
      const cp = Math.cos(phi), sp = Math.sin(phi);
      const ux = dx / r, uy = dy / r;
      const sinErr = ux * sp - uy * cp;
      const cosErr = ux * cp + uy * sp;
      const dsDx = (-cosErr * uy) / r, dsDy = (cosErr * ux) / r, dsDh = cosErr + dsDx * -offY + dsDy * offX;
      const dcDx = (sinErr * uy) / r, dcDy = (-sinErr * ux) / r, dcDh = -sinErr + dcDx * -offY + dcDy * offX;
      const aBase = offAim + 3 * ai;
      const gPos = sinErr - ac.sinTol; if (gPos > maxIneq) maxIneq = gPos;
      if (evalIneq(gPos, muIneq[aBase]) && assemble) addGradHess([b, b + 1, b + 2], [dsDx, dsDy, dsDh], -1, 0, tmpD1, tmpD2);
      obj += tmpVal;
      const gNeg = -sinErr - ac.sinTol; if (gNeg > maxIneq) maxIneq = gNeg;
      if (evalIneq(gNeg, muIneq[aBase + 1]) && assemble) addGradHess([b, b + 1, b + 2], [-dsDx, -dsDy, -dsDh], -1, 0, tmpD1, tmpD2);
      obj += tmpVal;
      const gFront = ac.cosTol - cosErr; if (gFront > maxIneq) maxIneq = gFront;
      if (evalIneq(gFront, muIneq[aBase + 2]) && assemble) addGradHess([b, b + 1, b + 2], [-dcDx, -dcDy, -dcDh], -1, 0, tmpD1, tmpD2);
      obj += tmpVal;
    }

    // Midpoint AimPartAtPoint / LookAt constraints
    for (let ai = 0; ai < midAimCons.length; ai += 1) {
      const ac = midAimCons[ai];
      const s = intSeg[ac.e], df = intDtFrac[ac.e], dt = curT[s] * df;
      const b0 = 6 * intNode0[ac.e], b1 = 6 * intNode1[ac.e];
      const x0 = curX[b0], y0 = curX[b0 + 1], h0 = curX[b0 + 2], vx0 = curX[b0 + 3], vy0 = curX[b0 + 4], w0 = curX[b0 + 5];
      const x1 = curX[b1], y1 = curX[b1 + 1], h1 = curX[b1 + 2], vx1 = curX[b1 + 3], vy1 = curX[b1 + 4], w1 = curX[b1 + 5];
      const mx = 0.5 * (x0 + x1) + 0.125 * dt * (vx0 - vx1);
      const my = 0.5 * (y0 + y1) + 0.125 * dt * (vy0 - vy1);
      const mh = 0.5 * (h0 + h1) + 0.125 * dt * (w0 - w1);
      const co = Math.cos(mh), sn = Math.sin(mh);
      const offX = co * ac.rx - sn * ac.ry, offY = sn * ac.rx + co * ac.ry;
      const dx = ac.tx - (mx + offX), dy = ac.ty - (my + offY);
      const r = Math.hypot(dx, dy);
      if (r < 1e-5) continue;
      const phi = mh + ac.yawOff;
      const ux = dx / r, uy = dy / r, cPhi = Math.cos(phi), sPhi = Math.sin(phi);
      const sinErr = ux * sPhi - uy * cPhi;
      const cosErr = ux * cPhi + uy * sPhi;
      const dsDx = (-cosErr * uy) / r, dsDy = (cosErr * ux) / r, dsDh = cosErr + dsDx * -offY + dsDy * offX;
      const dcDx = (sinErr * uy) / r, dcDy = (-sinErr * ux) / r, dcDh = -sinErr + dcDx * -offY + dcDy * offX;
      const vc = 0.125 * dt;
      const idxs = [b0, b0 + 1, b0 + 2, b0 + 3, b0 + 4, b0 + 5, b1, b1 + 1, b1 + 2, b1 + 3, b1 + 4, b1 + 5];
      const applyMid = (gx: number, gy: number, gh: number, d1: number, d2: number) => {
        const dtc = 0.125 * df * (gx * (vx0 - vx1) + gy * (vy0 - vy1) + gh * (w0 - w1));
        addGradHess(idxs, [0.5 * gx, 0.5 * gy, 0.5 * gh, vc * gx, vc * gy, vc * gh, 0.5 * gx, 0.5 * gy, 0.5 * gh, -vc * gx, -vc * gy, -vc * gh], s, dtc, d1, d2);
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

    // Tangent heading mode (supports driveBackward via headingPlan.tangentSign = +/- 1!)
    const tSign = headingPlan.tangentSign;
    for (let ti = 0; ti < tangentNodes.length; ti += 1) {
      const { k, dirSide } = tangentNodes[ti];
      const b = 6 * k;
      const h = curX[b + 2];
      const dirIdxX = dirSide === "prev" ? b - 3 : (dirSide === "next" ? b + 9 : b + 3);
      const dirIdxY = dirSide === "prev" ? b - 2 : (dirSide === "next" ? b + 10 : b + 4);
      const dirX = curX[dirIdxX];
      const dirY = curX[dirIdxY];
      const v = Math.sqrt(dirX * dirX + dirY * dirY + 1e-8);
      const ux = (tSign * dirX) / v;
      const uy = (tSign * dirY) / v;
      const ch = Math.cos(h), sh = Math.sin(h);
      const eT = ux * sh - uy * ch;
      const cosE = ux * ch + uy * sh;
      if (Math.abs(eT) > maxEq) maxEq = Math.abs(eT);
      const lt = lamTangent[ti];
      obj += lt * eT + 0.5 * rhoEq * eT * eT;
      if (assemble) {
        const gDirX = (tSign * (sh - ux * eT)) / v;
        const gDirY = (tSign * (-ch - uy * eT)) / v;
        addGradHess([b + 2, dirIdxX, dirIdxY], [cosE, gDirX, gDirY], -1, 0, lt + rhoEq * eT, rhoEq);
      }
      const gFwd = 0.5 - cosE;
      if (gFwd > maxIneq) maxIneq = gFwd;
      if (evalIneq(gFwd, muIneq[offTanDir + ti]) && assemble) {
        const gDirX = (-tSign * (ch - ux * cosE)) / v;
        const gDirY = (-tSign * (sh - uy * cosE)) / v;
        addGradHess([b + 2, dirIdxX, dirIdxY], [eT, gDirX, gDirY], -1, 0, tmpD1, tmpD2);
      }
      obj += tmpVal;
    }

    // Midpoint tangent heading alignment on tangent segments (prevents interior departure/turning drift)
    for (let ti = 0; ti < tangentMids.length; ti += 1) {
      const e = tangentMids[ti];
      const s = intSeg[e];
      const df = intDtFrac[e];
      const dt = curT[s] * df;
      const b0 = 6 * intNode0[e];
      const b1 = 6 * intNode1[e];
      const vxMid = 0.5 * (curX[b0 + 3] + curX[b1 + 3]);
      const vyMid = 0.5 * (curX[b0 + 4] + curX[b1 + 4]);
      const w0 = curX[b0 + 5];
      const w1 = curX[b1 + 5];
      const hMid = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (w0 - w1);
      const vMid = Math.sqrt(vxMid * vxMid + vyMid * vyMid + 1e-6);
      const ux = (tSign * vxMid) / vMid;
      const uy = (tSign * vyMid) / vMid;
      const ch = Math.cos(hMid), sh = Math.sin(hMid);
      const eT = ux * sh - uy * ch;
      const cosE = ux * ch + uy * sh;
      if (Math.abs(eT) > maxEq) maxEq = Math.abs(eT);
      const lt = lamTangentMid[ti];
      obj += lt * eT + 0.5 * rhoEq * eT * eT;
      const idxs = [b0 + 2, b0 + 3, b0 + 4, b0 + 5, b1 + 2, b1 + 3, b1 + 4, b1 + 5];
      if (assemble) {
        const gVx = (tSign * (sh - ux * eT)) / vMid;
        const gVy = (tSign * (-ch - uy * eT)) / vMid;
        const gH = cosE;
        const dtc = 0.125 * df * (w0 - w1) * gH;
        addGradHess(
          idxs,
          [0.5 * gH, 0.5 * gVx, 0.5 * gVy, 0.125 * dt * gH, 0.5 * gH, 0.5 * gVx, 0.5 * gVy, -0.125 * dt * gH],
          s, dtc, lt + rhoEq * eT, rhoEq,
        );
      }
      const gFwd = 0.5 - cosE;
      if (gFwd > maxIneq) maxIneq = gFwd;
      if (evalIneq(gFwd, muIneq[offTanMidDir + ti]) && assemble) {
        const gVx = (-tSign * (ch - ux * cosE)) / vMid;
        const gVy = (-tSign * (sh - uy * cosE)) / vMid;
        const gH = eT;
        const dtc = 0.125 * df * (w0 - w1) * gH;
        addGradHess(
          idxs,
          [0.5 * gH, 0.5 * gVx, 0.5 * gVy, 0.125 * dt * gH, 0.5 * gH, 0.5 * gVx, 0.5 * gVy, -0.125 * dt * gH],
          s, dtc, tmpD1, tmpD2,
        );
      }
      obj += tmpVal;
    }

    // Monotone angular-velocity sign enforcement throughout directed (cw / ccw) spans
    for (let di = 0; di < directedOmegaCons.length; di += 1) {
      const { k, sign } = directedOmegaCons[di];
      const b = 6 * k;
      const wScale = Math.max(1.0, nodeWLim[k]);
      const gDirW = (-sign * curX[b + 5]) / wScale;
      if (gDirW > maxIneq) maxIneq = gDirW;
      if (evalIneq(gDirW, muIneq[offDirOmega + di]) && assemble) {
        addGradHess([b + 5], [-sign / wScale], -1, 0, tmpD1, tmpD2);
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
    Math.min(
      200,
      Math.max(
        muFloor,
        g <= 0
          ? oldMu * Math.exp(Math.max(-28, rhoIneq * g))
          : Math.min(
              oldMu * 4 + 25 * g,
              oldMu + Math.min(25000, oldMu * Math.min(rhoIneq, 80) + rhoQuad) * g,
            ),
      ),
    );

  const updateMultipliers = (curX: Float64Array, curT: Float64Array, curZ: Float64Array, muFloor: number) => {
    updateShapeProjections(curX, curT);
    for (let si = 0; si < seamPosTies.length; si += 1) {
      const { kArr, kDep } = seamPosTies[si];
      lamSeam[2 * si] += rhoEq * (curX[6 * kDep] - curX[6 * kArr]);
      lamSeam[2 * si + 1] += rhoEq * (curX[6 * kDep + 1] - curX[6 * kArr + 1]);
    }

    for (let e = 0; e < N; e += 1) {
      const s = intSeg[e];
      const dt = curT[s] * intDtFrac[e];
      const invDt = 1 / dt;
      const b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
      lamEq[3 * e] += rhoEq * ((curX[b1] - curX[b0]) - 0.5 * (curX[b0 + 3] + curX[b1 + 3]) * dt);
      lamEq[3 * e + 1] += rhoEq * ((curX[b1 + 1] - curX[b0 + 1]) - 0.5 * (curX[b0 + 4] + curX[b1 + 4]) * dt);
      lamEq[3 * e + 2] += rhoEq * ((curX[b1 + 2] - curX[b0 + 2]) - 0.5 * (curX[b0 + 5] + curX[b1 + 5]) * dt);

      const ax = (curX[b1 + 3] - curX[b0 + 3]) * invDt;
      const ay = (curX[b1 + 4] - curX[b0 + 4]) * invDt;
      const alpha = (curX[b1 + 5] - curX[b0 + 5]) * invDt;
      const h0 = curX[b0 + 2], h1 = curX[b1 + 2], hMid = 0.5 * (h0 + h1);
      const co = Math.cos(hMid), sn = Math.sin(hMid);
      const FxR = mass * (co * ax + sn * ay), FyR = mass * (-sn * ax + co * ay), tau = moi * alpha;
      const zOff = 5 * e;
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
          muIneq[offForce + 4 * e + m] = updMu(muIneq[offForce + 4 * e + m], (fx0 * fx0 + fy0 * fy0) * invFTrac02 - q0 * q0, muFloor);
          const q1 = Math.max(0, 1.0 - cxM[m] * FxR1 - cyM[m] * FyR1);
          muIneq[offForce1 + 4 * e + m] = updMu(muIneq[offForce1 + 4 * e + m], (fx1 * fx1 + fy1 * fy1) * invFTrac02 - q1 * q1, muFloor);
          const lB = offLift + 12 * e + 3 * m;
          muIneq[lB] = updMu(muIneq[lB], cxM[m] * FxR + cyM[m] * FyR - 0.96, muFloor);
          muIneq[lB + 1] = updMu(muIneq[lB + 1], cxM[m] * FxR0 + cyM[m] * FyR0 - 0.96, muFloor);
          muIneq[lB + 2] = updMu(muIneq[lB + 2], cxM[m] * FxR1 + cyM[m] * FyR1 - 0.96, muFloor);
        } else {
          muIneq[offForce + 4 * e + m] = updMu(muIneq[offForce + 4 * e + m], (fxM * fxM + fyM * fyM) * invFTrac02 - 1.0, muFloor);
        }

        if (!hasElectrical && phys.physicsMode === "bordeaux") {
          const mOff = offMotorCap + (hasLoadTransfer ? 8 : 4) * e + (hasLoadTransfer ? 2 : 1) * m;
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
        for (let ep = 0; ep < 2; ep += 1) {
          const isStopE = ep === 0 ? isStop0 : isStop1;
          const FxRE = ep === 0 ? FxR0 : FxR1, FyRE = ep === 0 ? FyR0 : FyR1;
          const vxRE = ep === 0 ? vxR0 : vxR1, vyRE = ep === 0 ? vyR0 : vyR1, wE = ep === 0 ? curX[b0 + 5] : curX[b1 + 5];
          if (isStopE) {
            for (let m = 0; m < 4; m += 1) {
              const r0 = 2 * m, r1 = r0 + 1;
              const nT0 = nFlat[r0 * 5] * z0 + nFlat[r0 * 5 + 1] * z1 + nFlat[r0 * 5 + 2] * z2 + nFlat[r0 * 5 + 3] * z3 + nFlat[r0 * 5 + 4] * z4;
              const nT1 = nFlat[r1 * 5] * z0 + nFlat[r1 * 5 + 1] * z1 + nFlat[r1 * 5 + 2] * z2 + nFlat[r1 * 5 + 3] * z3 + nFlat[r1 * 5 + 4] * z4;
              const fxE = bpFlat[r0 * 3] * FxRE + bpFlat[r0 * 3 + 1] * FyRE + bpFlat[r0 * 3 + 2] * tau + nT0;
              const fyE = bpFlat[r1 * 3] * FxRE + bpFlat[r1 * 3 + 1] * FyRE + bpFlat[r1 * 3 + 2] * tau + nT1;
              const eB = offElec + 34 * e + 17 * ep + 4 * m;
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
            if (rawDisc >= d0) vBus = 0.5 * (vU + Math.sqrt(rawDisc));
            else {
              const sD0 = Math.sqrt(d0);
              const p0 = (vU * vU - d0) / (4 * bus.rBat);
              vBus = 0.5 * (vU + sD0) - (bus.rBat / sD0) * (pTot - p0);
            }
            const vUsable = 0.988 * bus.usableScale * vBus;
            for (let m = 0; m < 4; m += 1) {
              const eB = offElec + 34 * e + 17 * ep + 4 * m;
              muIneq[eB] = updMu(muIneq[eB], (vUArr[m] - vUsable) / vU, muFloor);
              muIneq[eB + 1] = updMu(muIneq[eB + 1], fRU[m] / fMotorCapElec - 1.0, muFloor);
              muIneq[eB + 2] = updMu(muIneq[eB + 2], -fRU[m] / fBrakeCapElec - 1.0, muFloor);
              muIneq[eB + 3] = updMu(muIneq[eB + 3], fRU[m] / fStallLine + spU[m] / rawFreeSpeedElec - 1.0, muFloor);
            }
            const minIdx = offElec + 34 * e + 17 * ep + 16;
            muIneq[minIdx] = updMu(muIneq[minIdx], (bus.minBusV / 0.988 - vBus) / vU, muFloor);
          } else {
            for (let m = 0; m < 4; m += 1) {
              const eB = offElec + 34 * e + 17 * ep + 4 * m;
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
        muIneq[offEmf + e] = updMu(muIneq[offEmf + e], aTan1 / aMotorChassis + vHi / rawFreeSpeedElec - 1.0, muFloor);
        muIneq[offALim + e] = updMu(muIneq[offALim + e], (ax * ax + ay * ay) * invALim2 - 1.0, muFloor);
        const aTP = Math.min(intATanPos[e], phys.aTanPosLim);
        const aTN = Math.min(intATanNeg[e], phys.aTanNegLim);
        const alL = Math.min(intAlphaLim[e], phys.alphaLim);
        muIneq[offATan + 2 * e] = updMu(muIneq[offATan + 2 * e], aTan1 / aTP - 1.0, muFloor);
        muIneq[offATan + 2 * e + 1] = updMu(muIneq[offATan + 2 * e + 1], aDec0 / aTN - 1.0, muFloor);
        muIneq[offAlphaLim + e] = updMu(muIneq[offAlphaLim + e], (alpha * alpha) / (alL * alL) - 1.0, muFloor);
      }

      const effR = segEffR[s];
      if (effR !== null) {
        if (effR === 0) {
          const slot = 3 * e + 1;
          const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
          const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
          const ex = mx - midProjX[slot], ey = my - midProjY[slot];
          lamShapeMid[e] += rhoEq * (ex * midProjNx[slot] + ey * midProjNy[slot]);
        } else {
          const invR2 = 1 / (effR * effR);
          for (let q = 0; q < 3; q += 1) {
            const [w0q, w1q, wvq] = SHAPE_SUB_W[q];
            const slot = 3 * e + q;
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
        const xMidApprox = 0.5 * (curX[b0] + curX[b1]);
        const yMidApprox = 0.5 * (curX[b0 + 1] + curX[b1 + 1]);
        const spanHalf = 0.5 * Math.hypot(curX[b1] - curX[b0], curX[b1 + 1] - curX[b0 + 1]) + 0.25;
        for (let oi = 0; oi < nObs; oi += 1) {
          const obs = obstacleModel.obstacles[oi];
          if (Math.max(0, obs.xMin - xMidApprox, xMidApprox - obs.xMax) > cullDist + spanHalf
            || Math.max(0, obs.yMin - yMidApprox, yMidApprox - obs.yMax) > cullDist + spanHalf) continue;
          for (let si = 0; si < 3; si += 1) {
            const [w00, w01, w10, w11] = OBS_SUB_WEIGHTS[si];
            const mx = w00 * curX[b0] + w01 * curX[b1] + dt * (w10 * curX[b0 + 3] + w11 * curX[b1 + 3]);
            const my = w00 * curX[b0 + 1] + w01 * curX[b1 + 1] + dt * (w10 * curX[b0 + 4] + w11 * curX[b1 + 4]);
            const mh = w00 * curX[b0 + 2] + w01 * curX[b1 + 2] + dt * (w10 * curX[b0 + 5] + w11 * curX[b1 + 5]);
            const clr = rotatedFootprintBoxClearance(mx, my, mh, obstacleModel.vertices, obs);
            const slot = offObsMid + (4 * e + si) * nObs + oi;
            muIneq[slot] = updMu(muIneq[slot], (obsMargin - clr.clearanceM) * invObsScale, muFloor);
          }
          const uW = worstObsU[e * nObs + oi];
          const [w00, w01, w10, w11] = hermiteWeights(uW);
          const mx = w00 * curX[b0] + w01 * curX[b1] + dt * (w10 * curX[b0 + 3] + w11 * curX[b1 + 3]);
          const my = w00 * curX[b0 + 1] + w01 * curX[b1 + 1] + dt * (w10 * curX[b0 + 4] + w11 * curX[b1 + 4]);
          const mh = w00 * curX[b0 + 2] + w01 * curX[b1 + 2] + dt * (w10 * curX[b0 + 5] + w11 * curX[b1 + 5]);
          const clrW = rotatedFootprintBoxClearance(mx, my, mh, obstacleModel.vertices, obs);
          const dynSlot = offObsMid + (4 * e + 3) * nObs + oi;
          muIneq[dynSlot] = updMu(muIneq[dynSlot], (obsMargin - clrW.clearanceM) * invObsScale, muFloor);
        }
      }
    }

    if (useObstacles && obstacleModel) {
      for (let pi = 0; pi < obstaclePins.length; pi += 1) {
        const pin = obstaclePins[pi];
        const resPin = applyObsSubpoint(curX, curT, pin.e, pin.u, pin.obsIdx, pin.isWall, pin.marginM, offObsPin + pi, false);
        muIneq[offObsPin + pi] = updMu(muIneq[offObsPin + pi], resPin.gMax, muFloor);
      }
    }

    if (hasHardLinJerk || hasHardAngJerk) {
      for (let pi = 0; pi < connectedPairs.length; pi += 1) {
        const { e0, e1 } = connectedPairs[pi];
        const dt = curT[intSeg[e0]] * intDtFrac[e0];
        const dtN = curT[intSeg[e1]] * intDtFrac[e1];
        const dtAvg = 0.5 * (dt + dtN);
        const b0 = 6 * intNode0[e0], b1 = 6 * intNode1[e0], b2 = 6 * intNode1[e1];
        if (hasHardLinJerk) {
          const dax = (curX[b2 + 3] - curX[b1 + 3]) / dtN - (curX[b1 + 3] - curX[b0 + 3]) / dt;
          const day = (curX[b2 + 4] - curX[b1 + 4]) / dtN - (curX[b1 + 4] - curX[b0 + 4]) / dt;
          muIneq[offHardLinJerk + pi] = updMu(muIneq[offHardLinJerk + pi], Math.hypot(dax, day, 1e-4) / (hardLinJerkEff * dt) - 1.0, muFloor);
        }
        if (hasHardAngJerk) {
          const dal = (curX[b2 + 5] - curX[b1 + 5]) / dtN - (curX[b1 + 5] - curX[b0 + 5]) / dt;
          muIneq[offHardAngJerk + pi] = updMu(muIneq[offHardAngJerk + pi], Math.hypot(dal, 1e-4) / (hardAngJerkEff * dtAvg) - 1.0, muFloor);
        }
      }
      for (let bi = 0; bi < boundaryTaperIntervals.length; bi += 1) {
        const e = boundaryTaperIntervals[bi];
        const dt = curT[intSeg[e]] * intDtFrac[e];
        const b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
        const isInteriorStop = (e > 0 && stopNodeSet.has(intNode0[e])) || (e + 1 < N && stopNodeSet.has(intNode1[e]));
        const taperScale = isInteriorStop ? 0.5 : 1.0;
        if (hasHardLinJerk) {
          const ax = (curX[b1 + 3] - curX[b0 + 3]) / dt;
          const ay = (curX[b1 + 4] - curX[b0 + 4]) / dt;
          muIneq[offHardLinTaper + bi] = updMu(muIneq[offHardLinTaper + bi], Math.hypot(ax, ay, 1e-4) / (hardLinJerkEff * taperScale * dt) - 1.0, muFloor);
        }
        if (hasHardAngJerk) {
          const alpha = (curX[b1 + 5] - curX[b0 + 5]) / dt;
          muIneq[offHardAngTaper + bi] = updMu(muIneq[offHardAngTaper + bi], Math.hypot(alpha, 1e-4) / (hardAngJerkEff * taperScale * dt) - 1.0, muFloor);
        }
      }
    }

    for (let ci = 0; ci < chordExactNodeEqs.length; ci += 1) {
      const ce = chordExactNodeEqs[ci], b = 6 * ce.k;
      lamChordNode[ci] += rhoEq * ((curX[b] - ce.ax) * ce.nx + (curX[b + 1] - ce.ay) * ce.ny);
    }
    for (let ci = 0; ci < chordExactMidEqs.length; ci += 1) {
      const ce = chordExactMidEqs[ci], dt = curT[intSeg[ce.e]] * intDtFrac[ce.e];
      const b0 = 6 * intNode0[ce.e], b1 = 6 * intNode1[ce.e];
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      lamChordMid[ci] += rhoEq * ((mx - ce.ax) * ce.nx + (my - ce.ay) * ce.ny);
    }
    for (let ci = 0; ci < chordNodeIneqs.length; ci += 1) {
      const cn = chordNodeIneqs[ci], b = 6 * cn.k;
      const en = (curX[b] - cn.ax) * cn.nx + (curX[b + 1] - cn.ay) * cn.ny;
      muIneq[offChordNode + ci] = updMu(muIneq[offChordNode + ci], en * en * cn.invR2 - 1.0, muFloor);
    }
    for (let ci = 0; ci < chordMidIneqs.length; ci += 1) {
      const cm = chordMidIneqs[ci], dt = curT[intSeg[cm.e]] * intDtFrac[cm.e];
      const b0 = 6 * intNode0[cm.e], b1 = 6 * intNode1[cm.e];
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const en = (mx - cm.ax) * cm.nx + (my - cm.ay) * cm.ny;
      muIneq[offChordMid + ci] = updMu(muIneq[offChordMid + ci], en * en * cm.invR2 - 1.0, muFloor);
    }

    for (let ri = 0; ri < regionNodeList.length; ri += 1) {
      const { k, rule, padM } = regionNodeList[ri];
      const baseSlot = offRegNode + regionNodeOffsets[ri];
      const b = 6 * k, x = curX[b], y = curX[b + 1], h = curX[b + 2], co = Math.cos(h), sn = Math.sin(h);
      const sh = rule.shape;
      if (sh.kind === "circle") {
        const rEff = Math.max(0.01, sh.radiusM - padM), invR2 = 1 / (rEff * rEff);
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const ex = x + co * footprintVerts[vi].x - sn * footprintVerts[vi].y - sh.centerM.x;
          const ey = y + sn * footprintVerts[vi].x + co * footprintVerts[vi].y - sh.centerM.y;
          muIneq[baseSlot + vi] = updMu(muIneq[baseSlot + vi], (ex * ex + ey * ey) * invR2 - 1.0, muFloor);
        }
      } else {
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const wx = x + co * footprintVerts[vi].x - sn * footprintVerts[vi].y;
          const wy = y + sn * footprintVerts[vi].x + co * footprintVerts[vi].y;
          const sBase = baseSlot + 4 * vi;
          muIneq[sBase] = updMu(muIneq[sBase], (sh.xMin + padM - wx) * invObsScale, muFloor);
          muIneq[sBase + 1] = updMu(muIneq[sBase + 1], (wx - (sh.xMax - padM)) * invObsScale, muFloor);
          muIneq[sBase + 2] = updMu(muIneq[sBase + 2], (sh.yMin + padM - wy) * invObsScale, muFloor);
          muIneq[sBase + 3] = updMu(muIneq[sBase + 3], (wy - (sh.yMax - padM)) * invObsScale, muFloor);
        }
      }
    }
    for (let ri = 0; ri < regionMidList.length; ri += 1) {
      const { e, rule, padM } = regionMidList[ri];
      const baseSlot = offRegMid + regionMidOffsets[ri];
      const dt = curT[intSeg[e]] * intDtFrac[e];
      const b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const mh = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (curX[b0 + 5] - curX[b1 + 5]);
      const co = Math.cos(mh), sn = Math.sin(mh);
      const sh = rule.shape;
      if (sh.kind === "circle") {
        const rEff = Math.max(0.01, sh.radiusM - padM), invR2 = 1 / (rEff * rEff);
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const ex = mx + co * footprintVerts[vi].x - sn * footprintVerts[vi].y - sh.centerM.x;
          const ey = my + sn * footprintVerts[vi].x + co * footprintVerts[vi].y - sh.centerM.y;
          muIneq[baseSlot + vi] = updMu(muIneq[baseSlot + vi], (ex * ex + ey * ey) * invR2 - 1.0, muFloor);
        }
      } else {
        for (let vi = 0; vi < nFootVerts; vi += 1) {
          const wx = mx + co * footprintVerts[vi].x - sn * footprintVerts[vi].y;
          const wy = my + sn * footprintVerts[vi].x + co * footprintVerts[vi].y;
          const sBase = baseSlot + 4 * vi;
          muIneq[sBase] = updMu(muIneq[sBase], (sh.xMin + padM - wx) * invObsScale, muFloor);
          muIneq[sBase + 1] = updMu(muIneq[sBase + 1], (wx - (sh.xMax - padM)) * invObsScale, muFloor);
          muIneq[sBase + 2] = updMu(muIneq[sBase + 2], (sh.yMin + padM - wy) * invObsScale, muFloor);
          muIneq[sBase + 3] = updMu(muIneq[sBase + 3], (wy - (sh.yMax - padM)) * invObsScale, muFloor);
        }
      }
    }

    for (let fi = 0; fi < frechetPins.length; fi += 1) {
      const pin = frechetPins[fi];
      const b0 = 6 * intNode0[pin.e], b1 = 6 * intNode1[pin.e];
      const w0p = 1 - pin.u, w1p = pin.u;
      const ex = w0p * curX[b0] + w1p * curX[b1] - pin.qx;
      const ey = w0p * curX[b0 + 1] + w1p * curX[b1 + 1] - pin.qy;
      muIneq[offFrechetPin + fi] = updMu(muIneq[offFrechetPin + fi], (ex * ex + ey * ey) / (pin.effR * pin.effR) - 1.0, muFloor);
    }

    for (let pi = 0; pi < midPointCons.length; pi += 1) {
      const pc = midPointCons[pi], dt = curT[intSeg[pc.e]] * intDtFrac[pc.e];
      const b0 = 6 * intNode0[pc.e], b1 = 6 * intNode1[pc.e];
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
      const gSeg = nodeSeg[k];
      const effR = segEffR[gSeg];
      if (effR !== null && !fixed[b] && k > segStartNode[gSeg] && k < segEndNode[gSeg]) {
        const ex = x - nodeProjX[k], ey = y - nodeProjY[k];
        if (effR === 0) lamShapeNode[k] += rhoEq * (ex * nodeProjNx[k] + ey * nodeProjNy[k]);
        else if (nodeProjEnd[k]) muIneq[offShapeNode + k] = updMu(muIneq[offShapeNode + k], (ex * ex + ey * ey) / (effR * effR) - 1.0, muFloor);
        else {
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
      const dx = ac.tx - (curX[b] + Math.cos(h) * ac.rx - Math.sin(h) * ac.ry);
      const dy = ac.ty - (curX[b + 1] + Math.sin(h) * ac.rx + Math.cos(h) * ac.ry);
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
      const ac = midAimCons[ai], dt = curT[intSeg[ac.e]] * intDtFrac[ac.e];
      const b0 = 6 * intNode0[ac.e], b1 = 6 * intNode1[ac.e];
      const mx = 0.5 * (curX[b0] + curX[b1]) + 0.125 * dt * (curX[b0 + 3] - curX[b1 + 3]);
      const my = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + 0.125 * dt * (curX[b0 + 4] - curX[b1 + 4]);
      const mh = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (curX[b0 + 5] - curX[b1 + 5]);
      const dx = ac.tx - (mx + Math.cos(mh) * ac.rx - Math.sin(mh) * ac.ry);
      const dy = ac.ty - (my + Math.sin(mh) * ac.rx + Math.cos(mh) * ac.ry);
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

    const tSign = headingPlan.tangentSign;
    for (let ti = 0; ti < tangentNodes.length; ti += 1) {
      const { k, dirSide } = tangentNodes[ti], b = 6 * k, h = curX[b + 2];
      const dirIdxX = dirSide === "prev" ? b - 3 : (dirSide === "next" ? b + 9 : b + 3);
      const dirIdxY = dirSide === "prev" ? b - 2 : (dirSide === "next" ? b + 10 : b + 4);
      const dirX = curX[dirIdxX], dirY = curX[dirIdxY];
      const v = Math.sqrt(dirX * dirX + dirY * dirY + 1e-8);
      const ux = (tSign * dirX) / v, uy = (tSign * dirY) / v;
      lamTangent[ti] += rhoEq * (ux * Math.sin(h) - uy * Math.cos(h));
      muIneq[offTanDir + ti] = updMu(muIneq[offTanDir + ti], 0.5 - (ux * Math.cos(h) + uy * Math.sin(h)), muFloor);
    }

    for (let ti = 0; ti < tangentMids.length; ti += 1) {
      const e = tangentMids[ti];
      const dt = curT[intSeg[e]] * intDtFrac[e];
      const b0 = 6 * intNode0[e], b1 = 6 * intNode1[e];
      const vxMid = 0.5 * (curX[b0 + 3] + curX[b1 + 3]);
      const vyMid = 0.5 * (curX[b0 + 4] + curX[b1 + 4]);
      const hMid = 0.5 * (curX[b0 + 2] + curX[b1 + 2]) + 0.125 * dt * (curX[b0 + 5] - curX[b1 + 5]);
      const vMid = Math.sqrt(vxMid * vxMid + vyMid * vyMid + 1e-6);
      const ux = (tSign * vxMid) / vMid, uy = (tSign * vyMid) / vMid;
      lamTangentMid[ti] += rhoEq * (ux * Math.sin(hMid) - uy * Math.cos(hMid));
      muIneq[offTanMidDir + ti] = updMu(muIneq[offTanMidDir + ti], 0.5 - (ux * Math.cos(hMid) + uy * Math.sin(hMid)), muFloor);
    }

    for (let di = 0; di < directedOmegaCons.length; di += 1) {
      const { k, sign } = directedOmegaCons[di];
      const wScale = Math.max(1.0, nodeWLim[k]);
      muIneq[offDirOmega + di] = updMu(muIneq[offDirOmega + di], (-sign * curX[6 * k + 5]) / wScale, muFloor);
    }
  };

  const negGX = new Float64Array(nX);
  const negGT = new Float64Array(segCount);
  const dZ = new Float64Array(nZ);
  const trialX = new Float64Array(nX);
  const trialT = new Float64Array(segCount);
  const trialZ = new Float64Array(nZ);

  let totalNewton = 0;
  let cancelled = false;
  let lastViol = { maxEq: Number.POSITIVE_INFINITY, maxIneq: Number.POSITIVE_INFINITY };
  const adaptiveMaxOuter = Math.max(maxOuter, 16);

  for (let outer = 0; outer < adaptiveMaxOuter; outer += 1) {
    if (abortSignal?.aborted) {
      cancelled = true;
      break;
    }
    let damp = 1e-3;
    const maxInner = 12;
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

      for (let e = 0; e < N; e += 1) {
        const s = intSeg[e], b0 = 6 * intNode0[e], b1 = 6 * intNode1[e], vOff = 45 * e, zOff = 5 * e;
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
        const tMinS = segMinT[s];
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
        if (hasAnyDrawnLane && inner % 2 === 1) updateShapeProjections(X, T);
      } else if (alpha < 0.125) {
        damp = Math.min(1e3, damp * 2.5);
      }
    }

    const post = evalAL(X, T, Z, false);
    lastViol = post;
    const muFloor = Math.max(2e-5, 0.02 * Math.pow(0.42, outer + 1));
    updateMultipliers(X, T, Z, muFloor);
    if (post.maxEq < 2e-4 && post.maxIneq < 2e-3 && outer >= 5) break;
    // Stop at nominal maxOuter once converged within standard tolerance; use extra iterations only for tight legs
    if (outer + 1 >= maxOuter && post.maxEq < 2e-3 && post.maxIneq < 0.02) break;
    rhoEq = Math.min(200000, rhoEq * 2.1);
    rhoIneq = Math.min(600, rhoIneq * 1.75);
    rhoQuad = Math.min(15000, rhoQuad * 2.0);
  }

  let guideCostS = 0;
  if (hasAnyGuide) {
    updateGuideProjections(X);
    for (let k = 0; k < nNodes; k += 1) {
      const gSeg = nodeSeg[k];
      if (!segGuideActive[gSeg] || fixed[6 * k] || k <= segStartNode[gSeg] || k >= segEndNode[gSeg]) continue;
      const dtS = T[gSeg] * nodeGuideDtFrac[k];
      const Ls = segGuideScale[gSeg];
      const invL2 = 1 / (Ls * Ls);
      const ex = X[6 * k] - gProjX[k];
      const ey = X[6 * k + 1] - gProjY[k];
      const r2 = (ex * ex + ey * ey) * invL2;
      const phi = !Number.isFinite(guideHuberDelta)
        ? 0.5 * guideW * r2
        : guideW * guideHuberDelta * guideHuberDelta * (Math.sqrt(1 + r2 / (guideHuberDelta * guideHuberDelta)) - 1);
      guideCostS += dtS * phi;
    }
  }

  return {
    converged: !cancelled && lastViol.maxEq < 2e-3 && lastViol.maxIneq < 0.02,
    cancelled,
    X,
    T,
    Z,
    newtonIters: totalNewton,
    maxEq: lastViol.maxEq,
    maxIneq: lastViol.maxIneq,
    guideCostS,
    segGuideActive: Array.from(segGuideActive, (v) => v === 1),
    segGuideScaleM: Array.from(segGuideScale),
  };
}

/**
 * Pure helper mirroring `runCoreSolve`'s discrete-jerk objective and exact analytical partial derivatives,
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
