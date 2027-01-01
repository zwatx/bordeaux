import { robotFootprintVertices } from "../../agent/robotFootprint";
import { planningRobotForPath } from "../../commandLoads";
import { buildModuleForces } from "../../export/moduleForces";
import { densifyRobotSamples } from "../../export/robotSamples";
import { ACTIVE_FIELD_REFERENCE } from "../../field/rebuilt2026";
import { movingTurnDelta, wrapRadians } from "../../math/angles";
import type { ControlPoint, FieldReference, PathDoc, PlannerResult, RobotConfig, TrajectorySample } from "../../types";
import { buildCanonicalPathState } from "../pathState";
import { planPath } from "../planPath";
import { routeSafetyIssue, routeSweepStatus } from "../routeSafety";
import { validateOptimizedTrajectory } from "../trajectoryValidation";
import {
  certifyAimRulesContinuous,
  certifyGeneratedTrajectory,
  certifyPartRulesContinuous,
  checkElectricalBus,
  computeTrackingRisk,
  evaluateJerkDiagnostics,
  type CertifiedTrajectoryOutput,
} from "./certify";
import {
  buildDrawnPolylines,
  certifyChordLaneContinuous,
  certifyKeepInRegionContinuous,
  type DrawnSegmentPolyline,
} from "./geometry";
import { compileHeadingPlan, LOOK_AT_DEFAULT_TOL_RAD, type CompiledHeadingPlan } from "./heading";
import {
  runCoreSolve,
  type CoreSolveResult,
  type FrechetPin,
  type NormalizedSoftGuideConfig,
  type ObstacleWitnessPin,
  type PreparedSolveProblem,
} from "./nlpAssemble";
import {
  buildHomotopySeeds,
  buildObstacleModel,
  certifyEuclideanClearanceSweepLinear,
  computeRouteSignature,
  findBlockedWaypoint,
  findProvenBlockedShapeSegment,
  footprintInscribedRadius,
  type ObstacleModel,
} from "./obstacles";
import { resolveDrivingStyle, resolvePhysics, type ResolvedPhysics } from "./physics";
import { buildCollocationMesh, measureAnchorShift, type CollocationMesh, type SegArcProfile } from "./ranges";
import type {
  AimPartAtPointRule,
  GenerateFailureKind,
  GenerateInput,
  GenerateProgressEvent,
  GenerateResult,
  GenerateSample,
  GenerateSoftGuideOptions,
  KeepInRegionRule,
  KeepPartNearPointRule,
  StayInLaneRule,
} from "./types";
import { validateGeneratePreflight } from "./validation";

const DEG = Math.PI / 180;
const DEFAULT_SOFT_GUIDE_WEIGHT = 16.0;
const DEFAULT_SOFT_GUIDE_DELTA = 0.08;
const ROUTE_CLASS_HYSTERESIS_S = 0.025;
const DRAWN_DEADBAND_M = 0.020;
const MAX_REMAPPING_ROUNDS = 10;
const REMAPPING_FRAC_TOL = 2e-3;
const REMAPPING_DIST_TOL_M = 3e-3;

/**
 * Strictly monotone zero-width numerical roundoff tolerance:
 * returns `zeroTolM` at `limitM = 0`, smoothly tapers to zero slack by `1 mm`, and stays exact
 * (`limitM`) for all `limitM >= 1 mm`. Derivative is strictly positive (`>= 0.9`) everywhere so
 * a tighter positive limit can never reject a trajectory accepted by a looser or zero limit.
 */
function monotoneZeroTol(limitM: number, zeroTolM: number): number {
  const lim = Math.max(0, limitM);
  if (lim >= 1e-3) return lim;
  return lim + zeroTolM * (1 - lim / 1e-3);
}

function evalSegProfileAt(profile: SegArcProfile | undefined, segLenM: number, u: number): number {
  const uc = Math.max(0, Math.min(1, u));
  if (!profile || profile.uT.length < 2) return uc * segLenM;
  const n = profile.uT.length;
  if (uc <= profile.uT[0]) return profile.sM[0];
  if (uc >= profile.uT[n - 1]) return profile.sM[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (profile.uT[mid] <= uc) lo = mid;
    else hi = mid;
  }
  const span = Math.max(1e-12, profile.uT[hi] - profile.uT[lo]);
  return profile.sM[lo] + (profile.sM[hi] - profile.sM[lo]) * ((uc - profile.uT[lo]) / span);
}

/** Damped relaxation of per-segment arc-length-vs-time profiles to eliminate period-2 oscillation on speed-limited zones. */
function blendArcProfiles(
  prevProfiles: readonly SegArcProfile[] | undefined,
  prevLens: readonly number[],
  nextProfiles: readonly SegArcProfile[],
  nextLens: readonly number[],
  alpha: number,
): { segLengthsM: number[]; segArcProfiles: SegArcProfile[] } {
  const segCount = nextLens.length;
  const segLengthsM = new Array<number>(segCount);
  const segArcProfiles = new Array<SegArcProfile>(segCount);
  const K = 64;
  for (let s = 0; s < segCount; s += 1) {
    const lPrev = Math.max(1e-6, prevLens[s] ?? nextLens[s]);
    const lNext = Math.max(1e-6, nextLens[s]);
    const lBlend = Math.max(1e-6, (1 - alpha) * lPrev + alpha * lNext);
    segLengthsM[s] = lBlend;
    const uT = new Array<number>(K + 1);
    const sM = new Array<number>(K + 1);
    let lastS = 0;
    for (let i = 0; i <= K; i += 1) {
      const u = i / K;
      const fPrev = evalSegProfileAt(prevProfiles?.[s], lPrev, u) / lPrev;
      const fNext = evalSegProfileAt(nextProfiles[s], lNext, u) / lNext;
      const sVal = Math.max(lastS, Math.min(lBlend, ((1 - alpha) * fPrev + alpha * fNext) * lBlend));
      uT[i] = u;
      sM[i] = i === K ? lBlend : sVal;
      lastS = sM[i];
    }
    segArcProfiles[s] = { uT, sM };
  }
  return { segLengthsM, segArcProfiles };
}

/** Interpolate a solved collocation trajectory onto an updated collocation mesh (for warm-starting remapping rounds). */
function remapCollocationSeed(
  prevX: Float64Array,
  prevT: Float64Array,
  prevMesh: CollocationMesh,
  nextMesh: CollocationMesh,
): { X: Float64Array; T: Float64Array } {
  const X = new Float64Array(6 * nextMesh.nNodes);
  const T = Float64Array.from(prevT);
  if (nextMesh.wpArrNode[0] !== nextMesh.wpDepNode[0]) {
    const src = 6 * prevMesh.wpArrNode[0];
    const dst = 6 * nextMesh.wpArrNode[0];
    for (let d = 0; d < 6; d += 1) X[dst + d] = prevX[src + d];
  }
  for (let s = 0; s < nextMesh.segCount; s += 1) {
    const pStart = prevMesh.segStartNode[s];
    const pEnd = prevMesh.segEndNode[s];
    const nStart = nextMesh.segStartNode[s];
    const nEnd = nextMesh.segEndNode[s];
    for (let k = nStart; k <= nEnd; k += 1) {
      const u = nextMesh.nodeU[k];
      let lo = pStart;
      let hi = pEnd;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (prevMesh.nodeU[mid] <= u) lo = mid;
        else hi = mid;
      }
      const span = Math.max(1e-12, prevMesh.nodeU[hi] - prevMesh.nodeU[lo]);
      const frac = Math.max(0, Math.min(1, (u - prevMesh.nodeU[lo]) / span));
      const bA = 6 * lo;
      const bB = 6 * hi;
      const bOut = 6 * k;
      for (let d = 0; d < 6; d += 1) {
        X[bOut + d] = prevX[bA + d] + (prevX[bB + d] - prevX[bA + d]) * frac;
      }
    }
  }
  return { X, T };
}

export function normalizeSoftGuide(
  softGuideOpt: GenerateSoftGuideOptions | null | undefined,
  physicsMode: "bordeaux" | "matched-choreo",
): NormalizedSoftGuideConfig {
  if (softGuideOpt === null) {
    return {
      enabled: false,
      weight: DEFAULT_SOFT_GUIDE_WEIGHT,
      huberDelta: DEFAULT_SOFT_GUIDE_DELTA,
      scaleMode: "blend",
      skipPointRule: true,
    };
  }
  const enabled = softGuideOpt?.enabled ?? (physicsMode === "bordeaux");
  const weight = softGuideOpt?.weight !== undefined && Number.isFinite(softGuideOpt.weight) && softGuideOpt.weight >= 0
    ? softGuideOpt.weight
    : DEFAULT_SOFT_GUIDE_WEIGHT;
  const huberDelta = softGuideOpt?.huberDelta !== undefined && softGuideOpt.huberDelta > 0
    ? softGuideOpt.huberDelta
    : DEFAULT_SOFT_GUIDE_DELTA;
  const scaleMode = softGuideOpt?.scaleMode === "leg" ? "leg" : "blend";
  const skipPointRule = softGuideOpt?.skipPointRule ?? true;
  return { enabled: enabled && weight > 0, weight, huberDelta, scaleMode, skipPointRule };
}

function samplesFromBordeaux(bSamples: readonly TrajectorySample[]): GenerateSample[] {
  const out: GenerateSample[] = [];
  for (let i = 0; i < bSamples.length; i += 1) {
    const s = bSamples[i];
    const prev = bSamples[Math.max(0, i - 1)];
    const next = bSamples[Math.min(bSamples.length - 1, i + 1)];
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const d = Math.hypot(dx, dy);
    const tx = d > 1e-9 ? dx / d : Math.cos(s.headingRad);
    const ty = d > 1e-9 ? dy / d : Math.sin(s.headingRad);
    out.push({
      t: s.t,
      x: s.x,
      y: s.y,
      h: s.headingRad,
      vx: s.velocityMps * tx,
      vy: s.velocityMps * ty,
      omega: s.angularVelocityRadps,
    });
  }
  return out;
}

function interpSeedAt(samples: readonly GenerateSample[], t: number): GenerateSample {
  if (t <= samples[0].t) return samples[0];
  const last = samples[samples.length - 1];
  if (t >= last.t) return last;
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const u = (t - a.t) / Math.max(1e-9, b.t - a.t);
  return {
    t,
    x: a.x + (b.x - a.x) * u,
    y: a.y + (b.y - a.y) * u,
    h: a.h + wrapRadians(b.h - a.h) * u,
    vx: a.vx + (b.vx - a.vx) * u,
    vy: a.vy + (b.vy - a.vy) * u,
    omega: a.omega + (b.omega - a.omega) * u,
  };
}

function sampleChainAt(
  pts: readonly ControlPoint[],
  u: number,
): { x: number; y: number; tx: number; ty: number; len: number } {
  const cum = [0];
  for (let i = 1; i < pts.length; i += 1) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  const total = cum[cum.length - 1];
  if (total <= 1e-9) return { x: pts[0].x, y: pts[0].y, tx: 1, ty: 0, len: 0 };
  const target = Math.max(0, Math.min(1, u)) * total;
  let i = 0;
  while (i + 1 < cum.length - 1 && cum[i + 1] < target) i += 1;
  const segL = Math.max(1e-9, cum[i + 1] - cum[i]);
  const f = Math.max(0, Math.min(1, (target - cum[i]) / segL));
  const dx = pts[i + 1].x - pts[i].x;
  const dy = pts[i + 1].y - pts[i].y;
  return {
    x: pts[i].x + dx * f,
    y: pts[i].y + dy * f,
    tx: dx / segL,
    ty: dy / segL,
    len: total,
  };
}

function buildWarmStart(
  prob: PreparedSolveProblem,
  phys: ResolvedPhysics,
  seedPlan: { samples: TrajectorySample[]; waypointSampleIndices?: number[] } | null,
  homotopyChains: ControlPoint[][] | null,
  useDrawnGuess: boolean,
): { X: Float64Array; T: Float64Array } {
  const { pathDoc, mesh, headingPlan, polylines, pointRules, aimRules, regionRules, freePositions, robot } = prob;
  const { segCount, nNodes, segStartNode, segEndNode, wpArrNode, wpDepNode, nodeU, intervalsPerSeg, segMinT } = mesh;
  const rawWps = pathDoc.waypoints;
  const X = new Float64Array(6 * nNodes);
  const T = new Float64Array(segCount);

  // Compute unwrapped arrival & departure headings per waypoint respecting driveBackward & turnInPlace
  const arrHead = new Float64Array(rawWps.length);
  const depHead = new Float64Array(rawWps.length);
  arrHead[0] = headingPlan.waypoints[0].arrHeadingRad;
  depHead[0] = headingPlan.waypoints[0].hasStationaryHeadingBreak
    ? headingPlan.waypoints[0].depHeadingRad
    : arrHead[0];
  for (let s = 0; s < segCount; s += 1) {
    const wNext = headingPlan.waypoints[s + 1];
    arrHead[s + 1] = wNext.arrFixHeading
      ? depHead[s] + movingTurnDelta(depHead[s], wNext.arrHeadingRad, wNext.arrRotDir)
      : depHead[s] + wrapRadians(wNext.arrHeadingRad - depHead[s]);
    if (s + 1 < segCount) {
      depHead[s + 1] = wNext.hasStationaryHeadingBreak ? wNext.depHeadingRad : arrHead[s + 1];
    }
  }

  // Initialize arrival node at w = 0 if it is separate from wpDepNode[0]
  if (wpArrNode[0] !== wpDepNode[0]) {
    const b0 = 6 * wpArrNode[0];
    X[b0] = rawWps[0].x;
    X[b0 + 1] = rawWps[0].y;
    X[b0 + 2] = arrHead[0];
  }

  const wIdx = seedPlan?.waypointSampleIndices;
  const hardJerkActive = phys.hardMaxJerkMps3 > 0 || phys.hardMaxAngJerkRadps3 > 0;
  // When hard maxJerk/maxAngJerk is active, prefer C2-smooth quintic warm starts over planPath's
  // piecewise-constant-accel profile (whose step acceleration edges create huge initial jerk).
  const canUseSeedPlan = !hardJerkActive && !homotopyChains && useDrawnGuess && seedPlan && seedPlan.samples.length >= 2 && wIdx && wIdx.length === rawWps.length;

  if (canUseSeedPlan && seedPlan && wIdx) {
    const seedSmps = samplesFromBordeaux(seedPlan.samples);
    for (let s = 0; s < segCount; s += 1) {
      // Advance past any stationary turn/jiggle/wait ticks at waypoint s
      let mvStart = wIdx[s];
      const f0 = seedPlan.samples[mvStart].f;
      while (mvStart + 1 < wIdx[s + 1] && Math.abs(seedPlan.samples[mvStart + 1].f - f0) <= 1e-7) {
        mvStart += 1;
      }
      const t0s = seedPlan.samples[mvStart].t;
      const t1s = seedPlan.samples[wIdx[s + 1]].t;
      T[s] = Math.max(Math.max(0.08, segMinT[s] * 2), t1s - t0s);
      const k0 = segStartNode[s];
      const m = intervalsPerSeg[s];
      const isBreakStart = headingPlan.waypoints[s].hasStationaryHeadingBreak;
      for (let j = 0; j <= m; j += 1) {
        if (s > 0 && j === 0 && !isBreakStart) continue;
        const k = k0 + j;
        const u = nodeU[k];
        const q = interpSeedAt(seedSmps, t0s + (t1s - t0s) * u);
        X[6 * k] = q.x;
        X[6 * k + 1] = q.y;
        if (j === 0) {
          X[6 * k + 2] = depHead[s];
        } else {
          X[6 * k + 2] = X[6 * (k - 1) + 2] + wrapRadians(q.h - X[6 * (k - 1) + 2]);
        }
        X[6 * k + 3] = q.vx;
        X[6 * k + 4] = q.vy;
        X[6 * k + 5] = q.omega;
      }
      if (isBreakStart) {
        X[6 * k0] = rawWps[s].x;
        X[6 * k0 + 1] = rawWps[s].y;
        X[6 * k0 + 2] = depHead[s];
        X[6 * k0 + 3] = 0;
        X[6 * k0 + 4] = 0;
        X[6 * k0 + 5] = 0;
      }
    }
  } else {
    for (let s = 0; s < segCount; s += 1) {
      const chain: readonly ControlPoint[] = homotopyChains
        ? homotopyChains[s]
        : (useDrawnGuess && polylines[s]?.points.length >= 2 ? polylines[s].points : [rawWps[s], rawWps[s + 1]]);
      const len = sampleChainAt(chain, 1).len;
      const dh = Math.abs(arrHead[s + 1] - depHead[s]);
      let tsEst = Math.max(
        Math.min(0.18, segMinT[s] * 3),
        len / (0.65 * phys.vLim) + Math.min(0.12, len / Math.max(1.0, 2 * phys.vLim)),
        dh / (0.65 * phys.wLim) + (dh > 0.05 ? 0.1 : 0),
      );
      if (phys.hardMaxJerkMps3 > 0 && len > 1e-4) {
        // Exact analytical peak bounds for quintic s(u) = 10u^3 - 15u^4 + 6u^5:
        // v_max = 1.875 L / T, a_max = (10/sqrt(3)) L / T^2, j_max = 60 L / T^3.
        tsEst = Math.max(
          tsEst,
          (1.875 * len) / Math.max(0.2, 0.92 * phys.vLim),
          Math.sqrt((5.78 * len) / Math.max(0.2, 0.92 * phys.aLim)),
          Math.cbrt((60 * len) / Math.max(0.2, 0.92 * phys.hardMaxJerkMps3)),
        );
      }
      if (phys.hardMaxAngJerkRadps3 > 0 && dh > 1e-4) {
        tsEst = Math.max(
          tsEst,
          (1.875 * dh) / Math.max(0.1, 0.92 * phys.wLim),
          Math.sqrt((5.78 * dh) / Math.max(0.1, 0.92 * phys.alphaLim)),
          Math.cbrt((60 * dh) / Math.max(0.1, 0.92 * phys.hardMaxAngJerkRadps3)),
        );
      }
      T[s] = tsEst;
      const stopStart = headingPlan.waypoints[s].isStopped;
      const stopEnd = headingPlan.waypoints[s + 1].isStopped;
      const k0 = segStartNode[s];
      const m = intervalsPerSeg[s];
      const isBreakStart = headingPlan.waypoints[s].hasStationaryHeadingBreak;
      for (let j = 0; j <= m; j += 1) {
        if (s > 0 && j === 0 && !isBreakStart) continue;
        const k = k0 + j;
        const u = nodeU[k];
        // C2-smooth S-curve profile when stopped at endpoints (zero velocity & zero accel at stops)
        let su = u;
        let dsu = 1.0;
        if (stopStart && stopEnd) {
          const u2 = u * u;
          const u3 = u2 * u;
          su = 10 * u3 - 15 * u3 * u + 6 * u3 * u2;
          dsu = 30 * u2 - 60 * u3 + 30 * u3 * u;
        } else if (stopStart) {
          const u2 = u * u;
          su = 2 * u2 * u - u2 * u2;
          dsu = 6 * u2 - 4 * u2 * u;
        } else if (stopEnd) {
          const v = 1 - u;
          const v2 = v * v;
          su = 1 - (2 * v2 * v - v2 * v2);
          dsu = 6 * v2 - 4 * v2 * v;
        }
        const pt = sampleChainAt(chain, su);
        X[6 * k] = pt.x;
        X[6 * k + 1] = pt.y;
        X[6 * k + 2] = depHead[s] + (arrHead[s + 1] - depHead[s]) * su;
        const speed = (len * dsu) / T[s];
        X[6 * k + 3] = pt.tx * speed;
        X[6 * k + 4] = pt.ty * speed;
        X[6 * k + 5] = ((arrHead[s + 1] - depHead[s]) * dsu) / T[s];
      }
    }
  }

  // Enforce zero velocity at stopped waypoints & exact seam positions
  for (let w = 0; w <= segCount; w += 1) {
    if (headingPlan.waypoints[w].isStopped) {
      for (const k of [wpArrNode[w], wpDepNode[w]]) {
        X[6 * k + 3] = 0;
        X[6 * k + 4] = 0;
        X[6 * k + 5] = 0;
      }
    }
  }

  // Rule-aware warm start for KeepPartNearPoint (single waypoint or stretch)
  for (const pr of pointRules) {
    const w0 = pr.startWaypoint;
    const w1 = pr.endWaypoint ?? pr.startWaypoint;
    if (w1 === w0) {
      const kArr = wpArrNode[w0];
      let h = X[6 * kArr + 2];
      if (w0 > 0 && !rawWps[w0].thetaOn && headingPlan.segTangent[w0 - 1]) {
        const prevWp = rawWps[w0 - 1];
        h = Math.atan2(pr.targetM.y - prevWp.y, pr.targetM.x - prevWp.x) + headingPlan.revRad;
        X[6 * kArr + 2] = h;
      }
      const co = Math.cos(h), sn = Math.sin(h);
      const targetCx = pr.targetM.x - (co * pr.partOffsetM.x - sn * pr.partOffsetM.y);
      const targetCy = pr.targetM.y - (sn * pr.partOffsetM.x + co * pr.partOffsetM.y);
      const dx = targetCx - X[6 * kArr];
      const dy = targetCy - X[6 * kArr + 1];
      if (w0 > 0) {
        const kPrev = segStartNode[w0 - 1];
        const span = Math.max(1, kArr - kPrev);
        for (let k = kPrev + 1; k <= kArr; k += 1) {
          const u = (k - kPrev) / span;
          X[6 * k] += dx * u;
          X[6 * k + 1] += dy * u;
        }
      } else {
        X[6 * kArr] = targetCx;
        X[6 * kArr + 1] = targetCy;
      }
      if (wpDepNode[w0] !== kArr) {
        X[6 * wpDepNode[w0]] = targetCx;
        X[6 * wpDepNode[w0] + 1] = targetCy;
      }
      if (w0 < segCount) {
        const kDep = segStartNode[w0];
        const kNext = segEndNode[w0];
        const span = Math.max(1, kNext - kDep);
        for (let k = kDep + 1; k < kNext; k += 1) {
          const u = 1 - (k - kDep) / span;
          X[6 * k] += dx * u;
          X[6 * k + 1] += dy * u;
        }
      }
      continue;
    }

    const k0 = segStartNode[w0];
    const k1 = segEndNode[w1 - 1];
    const h0 = X[6 * k0 + 2];
    const h1 = X[6 * k1 + 2];
    const dh = h1 - h0;
    const totalT = Math.max(0.25, Math.abs(dh) / (0.6 * phys.wLim) + 0.15);
    const segSpan = w1 - w0;
    for (let s = w0; s < w1; s += 1) T[s] = Math.max(T[s], totalT / segSpan);
    const totalSpan = Math.max(1, k1 - k0);
    for (let s = w0; s < w1; s += 1) {
      for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
        const u = (k - k0) / totalSpan;
        const h = h0 + dh * u;
        const co = Math.cos(h), sn = Math.sin(h);
        const offX = co * pr.partOffsetM.x - sn * pr.partOffsetM.y;
        const offY = sn * pr.partOffsetM.x + co * pr.partOffsetM.y;
        X[6 * k] = pr.targetM.x - offX;
        X[6 * k + 1] = pr.targetM.y - offY;
        X[6 * k + 2] = h;
        const omega = dh / totalT;
        X[6 * k + 3] = offY * omega;
        X[6 * k + 4] = -offX * omega;
        X[6 * k + 5] = omega;
      }
    }
  }

  // Gently project non-fixed interior warm-start nodes inside any KeepInRegion rule
  if (regionRules.length > 0) {
    const rInset = footprintInscribedRadius(robotFootprintVertices(robot)) + 0.02;
    const lockedNodes = new Set<number>();
    for (let w = 0; w <= segCount; w += 1) {
      if (!freePositions.has(w)) {
        lockedNodes.add(wpArrNode[w]);
        lockedNodes.add(wpDepNode[w]);
      }
    }
    for (const kr of regionRules) {
      const wStart = kr.startWaypoint;
      const wEnd = kr.endWaypoint ?? kr.startWaypoint;
      if (wEnd <= wStart) continue;
      for (let s = wStart; s < wEnd; s += 1) {
        for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
          if (lockedNodes.has(k)) continue;
          const x = X[6 * k];
          const y = X[6 * k + 1];
          if (kr.shape.kind === "circle") {
            const dx = x - kr.shape.centerM.x;
            const dy = y - kr.shape.centerM.y;
            const d = Math.hypot(dx, dy);
            const maxD = Math.max(0, kr.shape.radiusM - rInset);
            if (d > maxD && d > 1e-9) {
              X[6 * k] = kr.shape.centerM.x + (dx / d) * maxD;
              X[6 * k + 1] = kr.shape.centerM.y + (dy / d) * maxD;
            }
          } else {
            const xLo = Math.min(0.5 * (kr.shape.xMin + kr.shape.xMax), kr.shape.xMin + rInset);
            const xHi = Math.max(0.5 * (kr.shape.xMin + kr.shape.xMax), kr.shape.xMax - rInset);
            const yLo = Math.min(0.5 * (kr.shape.yMin + kr.shape.yMax), kr.shape.yMin + rInset);
            const yHi = Math.max(0.5 * (kr.shape.yMin + kr.shape.yMax), kr.shape.yMax - rInset);
            X[6 * k] = Math.max(xLo, Math.min(xHi, x));
            X[6 * k + 1] = Math.max(yLo, Math.min(yHi, y));
          }
        }
      }
    }
  }

  // Aim-rule warm start
  for (const ar of aimRules) {
    const rx = ar.partOffsetM?.x ?? 0;
    const ry = ar.partOffsetM?.y ?? 0;
    const yawOff = ar.yawOffsetRad ?? 0;
    for (let s = ar.startWaypoint; s < ar.endWaypoint; s += 1) {
      for (let k = segStartNode[s]; k <= segEndNode[s]; k += 1) {
        if (k === wpArrNode[0] || k === wpArrNode[segCount]) continue;
        const dx = ar.targetM.x - (X[6 * k] + Math.cos(X[6 * k + 2]) * rx - Math.sin(X[6 * k + 2]) * ry);
        const dy = ar.targetM.y - (X[6 * k + 1] + Math.sin(X[6 * k + 2]) * rx + Math.cos(X[6 * k + 2]) * ry);
        if (Math.hypot(dx, dy) < 0.20) continue;
        const desired = Math.atan2(dy, dx) - yawOff;
        X[6 * k + 2] = k === segStartNode[s] && s === 0
          ? desired
          : X[6 * (k - 1) + 2] + wrapRadians(desired - X[6 * (k - 1) + 2]);
      }
    }
  }

  return { X, T };
}

/**
 * Fully qualify `planPath` (Normal) as an incumbent before allowing the no-slower-than-Normal guard:
 * must pass routeSafetyIssue, extraBoxes & clearanceMarginM, validateOptimizedTrajectory,
 * addJerkDiagnostics, BDX exported forces + predictBus, and ALL explicit user rules.
 */
function qualifyNormalIncumbent(
  normalTraj: PlannerResult | null,
  normalHasCollisions: boolean,
  pathDoc: PathDoc,
  robot: RobotConfig,
  field: FieldReference,
  phys: ResolvedPhysics,
  useObstacles: boolean,
  obstacleModel: ObstacleModel | null,
  clearanceMarginM: number,
  chordLaneRules: readonly StayInLaneRule[],
  regionRules: readonly KeepInRegionRule[],
  pointRules: readonly KeepPartNearPointRule[],
  aimRules: readonly AimPartAtPointRule[],
): { qualified: boolean; normalSamples: GenerateSample[] } {
  if (!normalTraj || normalHasCollisions || normalTraj.samples.length < 2) {
    return { qualified: false, normalSamples: [] };
  }
  const samples = normalTraj.samples;
  const wpIdx = normalTraj.waypointSampleIndices;
  if (!wpIdx || wpIdx.length !== pathDoc.waypoints.length) {
    return { qualified: false, normalSamples: [] };
  }

  try {
    // 1) Obstacles: routeSafetyIssue + extraBoxes + clearanceMarginM
    if (useObstacles) {
      if (routeSafetyIssue(robot, normalTraj, field)) return { qualified: false, normalSamples: [] };
      if (obstacleModel) {
        const reqClr = Math.max(0, clearanceMarginM);
        const budget = { remaining: 65_536 };
        for (let i = 1; i < samples.length; i += 1) {
          if (certifyEuclideanClearanceSweepLinear(samples[i - 1], samples[i], obstacleModel, reqClr, budget).status !== "clear") {
            return { qualified: false, normalSamples: [] };
          }
        }
      }
    }

    // 2) Bordeaux trajectory validation + jerk diagnostics
    const val = validateOptimizedTrajectory(phys.physInput, samples, {
      angularKinematics: "sample",
      exportedTurns: true,
    });
    if (val.violations.length > 0) return { qualified: false, normalSamples: [] };
    if (!evaluateJerkDiagnostics(pathDoc, normalTraj).valid) return { qualified: false, normalSamples: [] };

    // 3) Exported BDX module forces & electrical bus check
    const plannedRobot = planningRobotForPath(robot, pathDoc);
    const canonical = buildCanonicalPathState(phys.physInput.path, samples);
    const normalGenSamples: GenerateSample[] = samples.map((s, idx) => {
      const tan = canonical.points[idx]?.tangentRad ?? s.headingRad;
      return {
        t: s.t,
        x: s.x,
        y: s.y,
        h: s.headingRad,
        vx: s.velocityMps * Math.cos(tan),
        vy: s.velocityMps * Math.sin(tan),
        omega: s.angularVelocityRadps,
      };
    });
    const dense = densifyRobotSamples(
      samples,
      canonical.points.map((p) => p.tangentRad),
      canonical.points.map((p) => p.curvatureInvM),
    );
    const forces = buildModuleForces(plannedRobot, dense.samples, dense.travelHeadings, dense.curvatures);
    const denseGen: GenerateSample[] = dense.samples.map((s, idx) => ({
      t: s.t,
      x: s.x,
      y: s.y,
      h: s.headingRad,
      vx: s.velocityMps * Math.cos(dense.travelHeadings[idx]),
      vy: s.velocityMps * Math.sin(dense.travelHeadings[idx]),
      omega: s.angularVelocityRadps,
    }));
    if (!checkElectricalBus(plannedRobot, denseGen, forces, phys.modRobot).valid) {
      return { qualified: false, normalSamples: [] };
    }

    // 4) All explicit user rules (chord StayInLane, KeepInRegion, KeepPartNearPoint, AimPartAtPoint)
    const segCount = pathDoc.waypoints.length - 1;
    const wpActionEnd: number[] = new Array(segCount + 1);
    const wpArrOrWaitEnd: number[] = new Array(segCount + 1);
    for (let w = 0; w <= segCount; w += 1) {
      const arr = wpIdx[w];
      if (w === segCount) {
        wpActionEnd[w] = samples.length - 1;
      } else {
        let end = arr;
        const f0 = samples[arr]?.f ?? 0;
        while (end + 1 < wpIdx[w + 1] && Math.abs(samples[end + 1].f - f0) <= 1e-7) end += 1;
        wpActionEnd[w] = end;
      }
      const wp = pathDoc.waypoints[w];
      wpArrOrWaitEnd[w] = wp?.turnInPlace || wp?.jiggle ? arr : wpActionEnd[w];
    }
    const segStartN = wpActionEnd.slice(0, segCount);
    const segEndN = wpIdx.slice(1, segCount + 1);

    for (const sr of chordLaneRules) {
      const d = certifyChordLaneContinuous(normalGenSamples, segStartN, segEndN, samples, wpIdx, wpActionEnd, pathDoc.waypoints, sr);
      if (d > monotoneZeroTol(sr.maxDistanceM, 1e-5)) return { qualified: false, normalSamples: [] };
    }
    const verts = obstacleModel?.vertices ?? robotFootprintVertices(robot);
    for (const kr of regionRules) {
      const r = certifyKeepInRegionContinuous(normalGenSamples, wpIdx, segStartN, segEndN, samples, wpIdx, wpActionEnd, verts, kr);
      if (r.inconclusive || r.maxViolationM > 5e-4) return { qualified: false, normalSamples: [] };
    }
    if (pointRules.length > 0) {
      const pDists = certifyPartRulesContinuous(normalGenSamples, wpIdx, segStartN, segEndN, samples, wpIdx, wpArrOrWaitEnd, pointRules);
      for (let i = 0; i < pointRules.length; i += 1) {
        if (pDists[i] > monotoneZeroTol(pointRules[i].maxRadiusM, 1e-4)) return { qualified: false, normalSamples: [] };
      }
    }
    if (aimRules.length > 0) {
      const aErrs = certifyAimRulesContinuous(
        normalGenSamples,
        wpIdx,
        segStartN,
        segEndN,
        samples,
        wpIdx,
        wpArrOrWaitEnd,
        segStartN,
        segEndN,
        aimRules,
      );
      for (let i = 0; i < aimRules.length; i += 1) {
        const limDeg = (aimRules[i].toleranceRad ?? LOOK_AT_DEFAULT_TOL_RAD) / DEG;
        if (aErrs[i] > limDeg) return { qualified: false, normalSamples: [] };
      }
    }

    return { qualified: true, normalSamples: normalGenSamples };
  } catch {
    return { qualified: false, normalSamples: [] };
  }
}

interface EvaluatedCandidate {
  core: CoreSolveResult;
  cert: CertifiedTrajectoryOutput;
  chk: { ok: boolean; failureKind?: GenerateFailureKind; reason?: string; conflictSegment?: number };
  pins: FrechetPin[];
  obsPins: ObstacleWitnessPin[];
  score: number;
  meanY: number;
}

/**
 * Main production Generate solver entry point (PR 1 core, switched off and unreachable in the app).
 * Solves path, heading, wheel forces, and timing together with smart Choreo-style default shape
 * guidance (no default distance corridor), opt-in hard rules, homotopy route-class stability,
 * full Bordeaux heading/backward/stationary/jerk/range contracts, and continuous certification.
 */
export function generateTrajectory(input: GenerateInput): GenerateResult {
  const tStart = performance.now();
  const safeInput = input && typeof input === "object" ? input : ({} as GenerateInput);
  const pathDoc = safeInput.path;
  const robot = safeInput.robot;
  const field: FieldReference = safeInput.field ?? ACTIVE_FIELD_REFERENCE;
  const rawOpts = safeInput.options;
  const opts = rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {};
  const physicsMode = opts.physicsMode === "matched-choreo" ? "matched-choreo" : "bordeaux";
  const requestedDrivingStyle = opts.drivingStyle ?? "auto";
  const curveSmoothing = opts.curveSmoothing === "bounded-g2" ? "bounded-g2" : "legacy";
  const emitProgress = (ev: Omit<GenerateProgressEvent, "elapsedMs">) => {
    if (typeof opts.onProgress === "function") opts.onProgress({ ...ev, elapsedMs: performance.now() - tStart });
  };

  let resolvedStyle: { resolved: "balanced" | "fast" | "smooth"; isMaxAll: boolean } = {
    resolved: physicsMode === "matched-choreo" ? "fast" : "balanced",
    isMaxAll: false,
  };
  try {
    resolvedStyle = resolveDrivingStyle(requestedDrivingStyle, pathDoc, robot, physicsMode);
  } catch {
    // Fall back to defaults until preflight reports exact error
  }

  const emptyFailure = (
    failureKind: GenerateFailureKind,
    reason: string,
    extra: Partial<GenerateResult> = {},
  ): GenerateResult => ({
    ok: false,
    reason,
    failureKind,
    physicsMode,
    requestedDrivingStyle,
    drivingStyle: resolvedStyle.resolved,
    isMaxAll: resolvedStyle.isMaxAll,
    totalTimeS: Number.NaN,
    movingDistanceM: Number.NaN,
    executedDistanceM: Number.NaN,
    solveMs: performance.now() - tStart,
    newtonIters: 0,
    remappingIterations: 0,
    maxKinematicResidual: Number.POSITIVE_INFINITY,
    maxConstraintViolation: Number.POSITIVE_INFINITY,
    routeSignature: "clear",
    shapeGuidance: {
      active: false,
      guideCostS: 0,
      perSegmentGuided: [],
      perSegmentScaleM: [],
      maxDeviationFromDrawnM: Number.NaN,
      perSegmentDeviationM: [],
    },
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
    laneRuleMaxDistM: [],
    regionRuleMaxViolationM: [],
    partRuleMaxDistM: [],
    aimRuleMaxErrDeg: [],
    bordeauxValidation: { valid: false, violationCount: 0, kinds: [] },
    jerkDiagnostics: { valid: false, maxLinearJerkMps3: Number.NaN, maxAngularJerkDegps3: Number.NaN, messages: [] },
    minWheelLoadFrac: Number.NaN,
    electricalValid: false,
    electricalEvaluated: false,
    exportedForcesValid: false,
    routeSafetyValid: false,
    subdivisionValid: false,
    trackingRisk: { peakLatAccelUtil: Number.NaN, rmsJerkMps3: Number.NaN, highLatTimeS: Number.NaN },
    usedNoSlowerGuard: false,
    samples: [],
    bordeauxSamples: [],
    waypointSampleIndices: [],
    stationaryActions: [],
    markers: [],
    diagnostics: [],
    solvedRollingForces: [],
    exportedModuleForces: [],
    ...extra,
  });

  emitProgress({ stage: "preflight" });
  const preflight = validateGeneratePreflight(pathDoc, robot, rawOpts, opts.curveSmoothing ?? "legacy");
  if (preflight.error) {
    return emptyFailure(preflight.error.failureKind, preflight.error.reason, {
      conflictSegment: preflight.error.conflictSegment,
      conflictWaypoint: preflight.error.conflictWaypoint,
    });
  }

  const respectRanges = opts.respectRanges ?? true;
  const effectivePathDoc: PathDoc = respectRanges ? pathDoc : { ...pathDoc, ranges: [] };

  let phys: ResolvedPhysics;
  try {
    phys = resolvePhysics(
      effectivePathDoc,
      robot,
      physicsMode,
      resolvedStyle.resolved,
      resolvedStyle.isMaxAll,
      opts.drivingStyleOverrides,
      opts.matchedChoreo,
    );
  } catch (err) {
    return emptyFailure("unsupported", err instanceof Error ? err.message : String(err));
  }

  const segCount = effectivePathDoc.waypoints.length - 1;
  const polylines: DrawnSegmentPolyline[] = buildDrawnPolylines(effectivePathDoc, 128, curveSmoothing);
  const headingPlan: CompiledHeadingPlan = compileHeadingPlan(effectivePathDoc);
  const freePositions = new Set<number>(opts.freeWaypointPositions ?? []);
  const softGuide = normalizeSoftGuide(opts.softGuide, physicsMode);
  const useDrawnGuess = opts.useDrawnGuess ?? true;

  // Combine explicit rules with automatic lookAt rules from pathDoc
  const stayInLaneRules: StayInLaneRule[] = preflight.rules.stayInLane;
  const chordLaneRules = stayInLaneRules.filter((r) => r.reference === "chord");
  const regionRules: KeepInRegionRule[] = preflight.rules.keepInRegion;
  const pointRules: KeepPartNearPointRule[] = preflight.rules.keepPartNearPoint;
  const aimRules: AimPartAtPointRule[] = [...preflight.rules.aimPartAtPoint, ...headingPlan.lookAtAimRules];

  // Build per-segment tightest StayInLane(drawn) limit (null by default: NO default corridor!)
  const segDrawnLaneLimit: (number | null)[] = new Array(segCount).fill(null);
  for (const sr of stayInLaneRules) {
    if (sr.reference !== "drawn") continue;
    for (let s = sr.startWaypoint; s < sr.endWaypoint; s += 1) {
      const prev = segDrawnLaneLimit[s];
      segDrawnLaneLimit[s] = prev === null ? sr.maxDistanceM : Math.min(prev, sr.maxDistanceM);
    }
  }

  // Obstacles model and proven infeasibility pre-checks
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
        { conflictObstacle: blocked.obstacle, conflictWaypoint: blocked.waypoint },
      );
    }
    const provenShapeBlock = findProvenBlockedShapeSegment(polylines, segDrawnLaneLimit, obstacleModel, clearanceMarginM);
    if (provenShapeBlock) {
      return emptyFailure(
        "infeasible-shape-obstacle",
        provenShapeBlock.tooTall
          ? `Segment ${provenShapeBlock.segment + 1} cannot clear ${provenShapeBlock.obstacle} (robot is too tall) within the StayInLane limit at any heading.`
          : `Segment ${provenShapeBlock.segment + 1} cannot clear ${provenShapeBlock.obstacle} within the StayInLane limit at any heading.`,
        { conflictObstacle: provenShapeBlock.obstacle, conflictSegment: provenShapeBlock.segment },
      );
    }
  }

  // Compute Normal planPath baseline (for warm start and fully-qualified incumbent guard)
  let normalRes: ReturnType<typeof planPath> | null = null;
  if (physicsMode === "bordeaux" && curveSmoothing === "legacy") {
    try {
      normalRes = planPath({ path: effectivePathDoc, robot, field, samplesPerSegment: 32 });
    } catch {
      normalRes = null;
    }
  }
  const normalTraj = normalRes?.status === "ok" ? normalRes.trajectory : null;
  const normalHasCollisions = Boolean(normalRes?.issues.some((iss) => iss.code === "field-collision"));
  const normalQual = qualifyNormalIncumbent(
    normalTraj,
    normalHasCollisions,
    effectivePathDoc,
    robot,
    field,
    phys,
    useObstacles,
    obstacleModel,
    clearanceMarginM,
    chordLaneRules,
    regionRules,
    pointRules,
    aimRules,
  );

  // Detect whether drawn curve hits or passes near obstacles (to include visibility-graph homotopy seeds)
  let drawnHitsObstacle = false;
  let drawnNearObstacle = false;
  if (useObstacles && obstacleModel) {
    if (normalHasCollisions || !normalTraj) {
      // Check drawn polylines directly if Normal failed or collided
      for (let s = 0; s < segCount && !drawnHitsObstacle; s += 1) {
        const pts = polylines[s].points;
        for (let i = 1; i < pts.length; i += 1) {
          if (routeSweepStatus({ ...pts[i - 1], headingRad: 0 }, { ...pts[i], headingRad: 0 }, obstacleModel.baseFieldModel) !== "clear") {
            drawnHitsObstacle = true;
            break;
          }
        }
      }
      if (normalHasCollisions) drawnHitsObstacle = true;
    } else {
      for (let i = 1; i < normalTraj.samples.length; i += 1) {
        if (routeSweepStatus(normalTraj.samples[i - 1], normalTraj.samples[i], obstacleModel.baseFieldModel) !== "clear") {
          drawnHitsObstacle = true;
          break;
        }
      }
    }
    const nearThresh = obstacleModel.radius + 0.50;
    for (let s = 0; s < segCount && !drawnNearObstacle; s += 1) {
      const pts = polylines[s].points;
      for (let i = 0; i < pts.length && !drawnNearObstacle; i += 4) {
        const p = pts[i];
        for (const obs of obstacleModel.obstacles) {
          const dx = Math.max(0, obs.xMin - p.x, p.x - obs.xMax);
          const dy = Math.max(0, obs.yMin - p.y, p.y - obs.yMax);
          if (Math.hypot(dx, dy) < nearThresh) {
            drawnNearObstacle = true;
            break;
          }
        }
      }
    }
  }

  const homoChainsList = (useObstacles && obstacleModel && (drawnHitsObstacle || drawnNearObstacle))
    ? buildHomotopySeeds(pathDoc.waypoints, obstacleModel)
    : [];

  // Acceptance predicate for any candidate (core + certification)
  const checkAcceptable = (
    core: CoreSolveResult,
    cert: CertifiedTrajectoryOutput,
  ): { ok: boolean; failureKind?: GenerateFailureKind; reason?: string; conflictSegment?: number } => {
    if (core.cancelled || opts.abortSignal?.aborted) {
      return { ok: false, failureKind: "cancelled", reason: "Generate was cancelled." };
    }
    if (!core.converged) {
      return {
        ok: false,
        failureKind: "non-convergent",
        reason: `Solver did not converge within tolerance (eq=${core.maxEq.toExponential(2)}, ineq=${core.maxIneq.toExponential(2)}).`,
      };
    }
    if (cert.stationaryError) {
      return {
        ok: false,
        failureKind: "infeasible-rules",
        reason: `Stationary action failed: ${cert.stationaryError}`,
      };
    }
    if (useObstacles && !cert.routeSafetyValid) {
      return {
        ok: false,
        failureKind: cert.routeSafetyInconclusive ? "inconclusive" : "validation-failed",
        reason: cert.routeSafetyMessage ?? "Trajectory failed continuous obstacle clearance certification.",
      };
    }
    for (let s = 0; s < segCount; s += 1) {
      const lim = segDrawnLaneLimit[s];
      if (lim !== null && Number.isFinite(lim)) {
        if (cert.curveDeviation.perSegmentInconclusive[s]) {
          return {
            ok: false,
            failureKind: "inconclusive",
            conflictSegment: s,
            reason: `Segment ${s + 1} continuous StayInLane bound was inconclusive within subdivision budget.`,
          };
        }
        const allowed = monotoneZeroTol(lim, 1e-5);
        if (cert.curveDeviation.perSegmentFwdM[s] > allowed) {
          return {
            ok: false,
            failureKind: "infeasible-rules",
            conflictSegment: s,
            reason: `Segment ${s + 1} strayed ${(cert.curveDeviation.perSegmentFwdM[s] * 100).toFixed(2)} cm from the drawn curve (StayInLane limit ${(lim * 100).toFixed(1)} cm).`,
          };
        }
        if (cert.curveDeviation.perSegmentFrechetM[s] > allowed) {
          return {
            ok: false,
            failureKind: "infeasible-rules",
            conflictSegment: s,
            reason: `Segment ${s + 1} violated ordered correspondence (continuous Fréchet ${(cert.curveDeviation.perSegmentFrechetM[s] * 100).toFixed(2)} cm > ${(lim * 100).toFixed(1)} cm).`,
          };
        }
      }
    }
    for (let ci = 0; ci < stayInLaneRules.length; ci += 1) {
      const rule = stayInLaneRules[ci];
      const allowed = monotoneZeroTol(rule.maxDistanceM, 1e-5);
      if (cert.laneRuleMaxDistM[ci] > allowed) {
        return {
          ok: false,
          failureKind: "infeasible-rules",
          conflictSegment: rule.startWaypoint,
          reason: `${rule.reference === "chord" ? "Chord" : "Drawn"} StayInLane "${rule.label ?? `#${ci + 1}`}" strayed ${(cert.laneRuleMaxDistM[ci] * 100).toFixed(2)} cm (limit ${(rule.maxDistanceM * 100).toFixed(1)} cm).`,
        };
      }
    }
    if (cert.regionRuleInconclusive) {
      return {
        ok: false,
        failureKind: "inconclusive",
        reason: "KeepInRegion continuous rotated-footprint bound was inconclusive within subdivision budget.",
      };
    }
    for (let ri = 0; ri < regionRules.length; ri += 1) {
      if (cert.regionRuleMaxViolationM[ri] > 5e-4) {
        return {
          ok: false,
          failureKind: "infeasible-rules",
          conflictSegment: regionRules[ri].startWaypoint,
          reason: `KeepInRegion "${regionRules[ri].label ?? `#${ri + 1}`}" exceeded boundary by ${(cert.regionRuleMaxViolationM[ri] * 100).toFixed(2)} cm.`,
        };
      }
    }
    for (let pi = 0; pi < pointRules.length; pi += 1) {
      const req = pointRules[pi].maxRadiusM;
      const lim = monotoneZeroTol(req, 1e-4);
      if (cert.partRuleMaxDistM[pi] > lim) {
        return {
          ok: false,
          failureKind: "infeasible-rules",
          reason: `Part rule "${pointRules[pi].label ?? `#${pi + 1}`}" exceeded radius (${(cert.partRuleMaxDistM[pi] * 100).toFixed(2)} cm > ${(req * 100).toFixed(1)} cm).`,
        };
      }
    }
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
    if (!cert.headingTargetsValid) {
      return {
        ok: false,
        failureKind: "infeasible-rules",
        reason: cert.headingTargetsReason ?? "Final trajectory did not satisfy authored heading targets or directed rotation branches.",
      };
    }
    if (physicsMode === "bordeaux" && !cert.jerkDiagnostics.valid) {
      return {
        ok: false,
        failureKind: "infeasible-rules",
        reason: cert.jerkDiagnostics.messages[0] ?? "Final trajectory exceeded authored maxJerk / maxAngJerk limits.",
      };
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

  /** Find apex / Fréchet bottleneck pins on segments violating continuous StayInLane(drawn) Fréchet. */
  const collectFrechetPins = (
    core: CoreSolveResult,
    cert: CertifiedTrajectoryOutput,
    mesh: CollocationMesh,
    existing: readonly FrechetPin[],
  ): FrechetPin[] => {
    const out: FrechetPin[] = [...existing];
    for (let s = 0; s < segCount; s += 1) {
      const lim = segDrawnLaneLimit[s];
      if (lim === null || !Number.isFinite(lim) || lim <= 0) continue;
      if (cert.curveDeviation.perSegmentFrechetM[s] <= lim) continue;
      const poly = polylines[s].points;
      const epsC = polylines[s].epsCurveM;
      const pinEffR = Math.max(0.0005, lim - Math.min(0.009, 0.16 * lim) - epsC);

      const segInts: number[] = [];
      for (let e = 0; e < mesh.nIntervals; e += 1) {
        if (mesh.intSeg[e] === s) segInts.push(e);
      }
      if (segInts.length === 0) continue;
      const firstE = segInts[0];
      const lastE = segInts[segInts.length - 1];

      const cands: Array<{ d: number; e: number; u: number; qx: number; qy: number }> = [];
      for (let j = 1; j < poly.length - 1; j += 1) {
        const qp = poly[j];
        let bestD2 = Number.POSITIVE_INFINITY;
        let bestE = firstE;
        let bestU = 0.5;
        for (const e of segInts) {
          const k0 = mesh.intNode0[e];
          const k1 = mesh.intNode1[e];
          const x0 = core.X[6 * k0], y0 = core.X[6 * k0 + 1];
          const x1 = core.X[6 * k1], y1 = core.X[6 * k1 + 1];
          const dx = x1 - x0, dy = y1 - y0;
          const l2 = dx * dx + dy * dy;
          let u = l2 > 1e-12 ? ((qp.x - x0) * dx + (qp.y - y0) * dy) / l2 : 0.5;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          if (e === firstE && !freePositions.has(s) && u < 1) u = 1;
          if (e === lastE && !freePositions.has(s + 1) && u > 0) u = 0;
          const ex = x0 + u * dx - qp.x;
          const ey = y0 + u * dy - qp.y;
          const d2 = ex * ex + ey * ey;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestE = e;
            bestU = u;
          }
        }
        const d = Math.sqrt(bestD2);
        if (d > 0.94 * pinEffR) {
          cands.push({ d, e: bestE, u: bestU, qx: qp.x, qy: qp.y });
        }
      }

      let added = 0;
      const minSep = Math.max(0.06, 0.75 * pinEffR);
      cands.sort((a, b) => b.d - a.d);
      for (const c of cands) {
        if (added >= 3) break;
        if (out.some((p) => Math.hypot(p.qx - c.qx, p.qy - c.qy) < minSep)) continue;
        out.push({ e: c.e, u: c.u, qx: c.qx, qy: c.qy, effR: pinEffR });
        added += 1;
      }

      // Monotone-order fallback if every point was globally close yet Fréchet failed (order fold)
      const k0 = mesh.segStartNode[s];
      const k1 = mesh.segEndNode[s];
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
          const ePin = firstE + Math.max(0, worstJ - 1);
          const qx = poly[worstI].x, qy = poly[worstI].y;
          if (!out.some((p) => Math.hypot(p.qx - qx, p.qy - qy) < minSep)) {
            out.push({ e: ePin, u: 1.0, qx, qy, effR: pinEffR });
          }
        }
      }
    }
    return out;
  };

  // Initial segment lengths from drawn polylines; arc-length-vs-time profiles refine on outer remapping rounds
  let segLengthsM = polylines.map((p) => {
    const pts = p.points;
    return pts.length >= 2 ? Math.max(1e-6, pts[pts.length - 1].s - pts[0].s) : 1e-6;
  });
  let segArcProfiles: SegArcProfile[] | undefined;

  const previousSig = opts.previousSamples && opts.previousSamples.length >= 2
    ? computeRouteSignature(opts.previousSamples, obstacleModel)
    : null;

  let totalIters = 0;
  let remappingIterations = 0;
  let winning: EvaluatedCandidate | null = null;
  let prevRemapSeed: { X: Float64Array; T: Float64Array; mesh: CollocationMesh } | null = null;
  let usedNoSlowerGuard = false;
  let remappingConverged = true;

  for (let remapRound = 0; remapRound < MAX_REMAPPING_ROUNDS; remapRound += 1) {
    if (opts.abortSignal?.aborted) {
      return emptyFailure("cancelled", "Generate was cancelled.");
    }
    remappingIterations = remapRound + 1;
    if (remapRound > 0) emitProgress({ stage: "remapping", remappingRound: remapRound + 1 });

    const meshBuild = buildCollocationMesh(
      effectivePathDoc,
      phys,
      headingPlan,
      polylines,
      segLengthsM,
      opts.intervalsPerSegment,
      segDrawnLaneLimit,
      pointRules,
      aimRules,
      respectRanges,
      segArcProfiles,
    );
    if (meshBuild.error || !meshBuild.mesh) {
      return emptyFailure(
        meshBuild.error?.failureKind ?? "infeasible-rules",
        meshBuild.error?.reason ?? "Failed to construct collocation mesh.",
        {
          conflictSegment: meshBuild.error?.conflictSegment,
          conflictWaypoint: meshBuild.error?.conflictWaypoint,
          remappingIterations,
        },
      );
    }
    const mesh = meshBuild.mesh;

    const prob: PreparedSolveProblem = {
      pathDoc: effectivePathDoc,
      robot,
      mesh,
      headingPlan,
      polylines,
      segDrawnLaneLimit,
      chordLaneRules,
      regionRules,
      pointRules,
      aimRules,
      freePositions,
      obstacleModel,
      clearanceMarginM,
      useObstacles,
      softGuide,
      abortSignal: opts.abortSignal,
    };

    emitProgress({ stage: "seeding", remappingRound: remapRound + 1 });
    const seedsToTry: { X: Float64Array; T: Float64Array }[] = [];
    if (prevRemapSeed) {
      seedsToTry.push(remapCollocationSeed(prevRemapSeed.X, prevRemapSeed.T, prevRemapSeed.mesh, mesh));
    }
    if (homoChainsList.length > 0) {
      for (const chains of homoChainsList) {
        seedsToTry.push(buildWarmStart(prob, phys, null, chains, useDrawnGuess));
      }
    }
    if (!drawnHitsObstacle || seedsToTry.length === 0) {
      seedsToTry.push(buildWarmStart(prob, phys, normalTraj, null, useDrawnGuess));
    }

    const certifiedCandidates: EvaluatedCandidate[] = [];
    let bestFailure: EvaluatedCandidate | null = null;
    const hardJerkActive = phys.hardMaxJerkMps3 > 0 || phys.hardMaxAngJerkRadps3 > 0;
    const maxOuterDefault = hardJerkActive ? 14 : 10;

    for (let cIdx = 0; cIdx < seedsToTry.length; cIdx += 1) {
      if (opts.abortSignal?.aborted) {
        return emptyFailure("cancelled", "Generate was cancelled.");
      }
      emitProgress({
        stage: "solving",
        candidateIndex: cIdx,
        candidateCount: seedsToTry.length,
        remappingRound: remapRound + 1,
      });

      const seed = seedsToTry[cIdx];
      let core = runCoreSolve(prob, phys, seed, maxOuterDefault);
      totalIters += core.newtonIters;
      if (core.cancelled) return emptyFailure("cancelled", "Generate was cancelled.");

      emitProgress({ stage: "certifying", candidateIndex: cIdx, candidateCount: seedsToTry.length });
      let cert = certifyGeneratedTrajectory(
        core.X, core.T, core.Z, mesh, headingPlan, effectivePathDoc, robot, field, phys,
        polylines, segDrawnLaneLimit, stayInLaneRules, regionRules, pointRules, aimRules,
        useObstacles, obstacleModel, clearanceMarginM,
      );
      let chk = checkAcceptable(core, cert);
      let pins: FrechetPin[] = [];
      let obsPins: ObstacleWitnessPin[] = [];

      // Reactive swept-obstacle witness polish (up to 3 rounds) for narrow portals / tall trenches
      for (
        let oRound = 0;
        oRound < 3 && !chk.ok && core.converged && useObstacles && !cert.routeSafetyValid && !cert.routeSafetyInconclusive && cert.obstacleWitness;
        oRound += 1
      ) {
        if (opts.abortSignal?.aborted) return emptyFailure("cancelled", "Generate was cancelled.");
        const w = cert.obstacleWitness;
        const marginBoost = Math.max(0.025, clearanceMarginM + 0.025 + oRound * 0.015);
        obsPins = [
          ...obsPins,
          { e: w.e, u: w.u, obsIdx: w.obsIdx, isWall: w.isWall, marginM: marginBoost },
        ];
        const pol = runCoreSolve(prob, phys, { X: core.X, T: core.T, Z: core.Z }, maxOuterDefault, pins, obsPins);
        totalIters += pol.newtonIters;
        if (pol.cancelled) return emptyFailure("cancelled", "Generate was cancelled.");
        const polCert = certifyGeneratedTrajectory(
          pol.X, pol.T, pol.Z, mesh, headingPlan, effectivePathDoc, robot, field, phys,
          polylines, segDrawnLaneLimit, stayInLaneRules, regionRules, pointRules, aimRules,
          useObstacles, obstacleModel, clearanceMarginM,
        );
        const polChk = checkAcceptable(pol, polCert);
        if (polChk.ok || (pol.converged && (polCert.routeSafetyValid || !polCert.obstacleWitness || (polCert.obstacleWitness.minClearanceM > w.minClearanceM)))) {
          core = pol;
          cert = polCert;
          chk = polChk;
        } else {
          break;
        }
      }

      // Reactive Fréchet apex polish (up to 2 rounds) on StayInLane(drawn) violations
      for (
        let fRound = 0;
        fRound < 2 && !chk.ok && core.converged && chk.failureKind === "infeasible-rules";
        fRound += 1
      ) {
        if (opts.abortSignal?.aborted) return emptyFailure("cancelled", "Generate was cancelled.");
        const nextPins = collectFrechetPins(core, cert, mesh, pins);
        if (nextPins.length === pins.length) break;
        pins = nextPins;
        const polished = runCoreSolve(prob, phys, { X: core.X, T: core.T, Z: core.Z }, maxOuterDefault, pins, obsPins);
        totalIters += polished.newtonIters;
        if (polished.cancelled) return emptyFailure("cancelled", "Generate was cancelled.");
        const polCert = certifyGeneratedTrajectory(
          polished.X, polished.T, polished.Z, mesh, headingPlan, effectivePathDoc, robot, field, phys,
          polylines, segDrawnLaneLimit, stayInLaneRules, regionRules, pointRules, aimRules,
          useObstacles, obstacleModel, clearanceMarginM,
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

      // Warm-started physical tightening if collocation converged yet discrete validation caught a cusp overshoot
      if (
        !chk.ok && core.converged && chk.failureKind === "validation-failed"
        && physicsMode === "bordeaux" && (!useObstacles || cert.routeSafetyValid)
      ) {
        for (const sc of [0.92, 0.85]) {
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
            aTanPosLim: phys.aTanPosLim * sc,
            aTanNegLim: phys.aTanNegLim * sc,
            alphaLim: phys.alphaLim * sc,
          };
          const tightCore = runCoreSolve(prob, tighterPhys, { X: core.X, T: core.T, Z: core.Z }, maxOuterDefault, pins, obsPins);
          totalIters += tightCore.newtonIters;
          if (tightCore.cancelled) return emptyFailure("cancelled", "Generate was cancelled.");
          const tightCert = certifyGeneratedTrajectory(
            tightCore.X, tightCore.T, tightCore.Z, mesh, headingPlan, effectivePathDoc, robot, field, phys,
            polylines, segDrawnLaneLimit, stayInLaneRules, regionRules, pointRules, aimRules,
            useObstacles, obstacleModel, clearanceMarginM,
          );
          const tightChk = checkAcceptable(tightCore, tightCert);
          if (tightChk.ok) {
            core = tightCore;
            cert = tightCert;
            chk = tightChk;
            break;
          }
        }
      }

      const meanY = cert.bordeauxSamples.length > 0
        ? cert.bordeauxSamples.reduce((acc, p) => acc + p.y, 0) / cert.bordeauxSamples.length
        : 0;
      const ev: EvaluatedCandidate = {
        core,
        cert,
        chk,
        pins,
        obsPins,
        score: cert.totalTimeS + core.guideCostS,
        meanY,
      };
      if (chk.ok) {
        certifiedCandidates.push(ev);
      } else if (!bestFailure) {
        bestFailure = ev;
      }
    }

    if (certifiedCandidates.length === 0) {
      // If dynamic anchors exist and the best failure converged in the NLP (e.g., range velocity
      // violated only because round-0 linear arc-time guess missed true S-curve s(u_t)),
      // apply damped relaxation to segArcProfiles and retry outer remapping!
      if (
        mesh.hasDynamicAnchors
        && remapRound + 1 < MAX_REMAPPING_ROUNDS
        && bestFailure
        && bestFailure.core.converged
      ) {
        const nextLens = bestFailure.cert.movingSegLengthsM.map((l) => Math.max(1e-6, l));
        const nextProfs = bestFailure.cert.movingSegArcProfiles;
        const alpha = remapRound === 0 ? 1.0 : (remapRound === 1 ? 0.85 : 0.55);
        const blended = blendArcProfiles(segArcProfiles, segLengthsM, nextProfs, nextLens, alpha);
        segLengthsM = blended.segLengthsM;
        segArcProfiles = blended.segArcProfiles;
        prevRemapSeed = { X: bestFailure.core.X, T: bestFailure.core.T, mesh };
        winning = bestFailure;
        remappingConverged = false;
        continue;
      }
      winning = bestFailure;
      break;
    }

    // Homotopy route-class selection:
    // 1) Group certified candidates by routeSignature, keeping lowest unified score (T + J_guide) per class.
    const byClass = new Map<string, EvaluatedCandidate>();
    for (const c of certifiedCandidates) {
      const sig = c.cert.routeSignature;
      const prev = byClass.get(sig);
      if (!prev || c.score < prev.score) byClass.set(sig, c);
    }
    const classes = [...byClass.values()];

    // 2) Determine incumbent route class (previousSamples hint if feasible, else drawn-closest with 20 mm deadband + canonical +Y/signature tie-break)
    let incumbent: EvaluatedCandidate | null = previousSig ? (byClass.get(previousSig) ?? null) : null;
    if (!incumbent) {
      const sorted = [...classes].sort((a, b) => {
        const dDiff = a.cert.curveDeviation.maxFrechetM - b.cert.curveDeviation.maxFrechetM;
        if (Math.abs(dDiff) > DRAWN_DEADBAND_M) return dDiff;
        const yDiff = b.meanY - a.meanY;
        if (Math.abs(yDiff) > 1e-3) return yDiff;
        return a.cert.routeSignature.localeCompare(b.cert.routeSignature);
      });
      incumbent = sorted[0];
    }

    // 3) Switch away from incumbent ONLY if another feasible route class beats incumbent.score by > 25 ms
    let chosen = incumbent;
    for (const c of classes) {
      if (c.cert.routeSignature === incumbent.cert.routeSignature) continue;
      if (c.score < chosen.score - ROUTE_CLASS_HYSTERESIS_S && c.score < incumbent.score - ROUTE_CLASS_HYSTERESIS_S) {
        chosen = c;
      }
    }

    // Fully-qualified Normal incumbent guard (only when Normal passed EVERY check including extraBoxes, jerk, electrical, and rules)
    usedNoSlowerGuard = false;
    if (
      phys.noSlowerThanNormalGuard
      && normalQual.qualified
      && normalTraj
      && pointRules.length === 0
      && chosen.score > normalTraj.totalTimeS + 0.002
    ) {
      const normalRisk = computeTrackingRisk(normalQual.normalSamples, phys.latEdgeARef, phys.latEdgeThresh);
      for (const scale of [0.3, 0.0]) {
        const lighterPhys: ResolvedPhysics = {
          ...phys,
          latEdgeWeight: phys.latEdgeWeight * scale,
          jerkWeight: phys.jerkWeight * scale,
        };
        const retryCore = runCoreSolve(
          prob,
          lighterPhys,
          { X: chosen.core.X, T: chosen.core.T, Z: chosen.core.Z },
          8,
          chosen.pins,
          chosen.obsPins,
        );
        totalIters += retryCore.newtonIters;
        if (retryCore.cancelled) return emptyFailure("cancelled", "Generate was cancelled.");
        const retryCert = certifyGeneratedTrajectory(
          retryCore.X, retryCore.T, retryCore.Z, mesh, headingPlan, effectivePathDoc, robot, field, lighterPhys,
          polylines, segDrawnLaneLimit, stayInLaneRules, regionRules, pointRules, aimRules,
          useObstacles, obstacleModel, clearanceMarginM,
        );
        const retryChk = checkAcceptable(retryCore, retryCert);
        if (!retryChk.ok) continue;

        const retryScore = retryCert.totalTimeS + retryCore.guideCostS;
        const switchedClass = retryCert.routeSignature !== chosen.cert.routeSignature;
        const scoreMargin = switchedClass ? ROUTE_CLASS_HYSTERESIS_S : 1e-4;
        const risk = retryCert.trackingRisk;
        const riskOk = risk.peakLatAccelUtil <= Math.max(normalRisk.peakLatAccelUtil + 0.05, 0.92)
          && risk.rmsJerkMps3 <= Math.max(normalRisk.rmsJerkMps3 * 1.15, 22);

        if (retryScore < chosen.score - scoreMargin && riskOk) {
          chosen = {
            core: retryCore,
            cert: retryCert,
            chk: retryChk,
            pins: chosen.pins,
            obsPins: chosen.obsPins,
            score: retryScore,
            meanY: chosen.meanY,
          };
          usedNoSlowerGuard = true;
          if (chosen.score <= normalTraj.totalTimeS + 0.001) break;
        }
      }
    }

    winning = chosen;

    // Check outer moving-path arc-length remapping convergence for dynamic dist/param ranges & targets
    if (!mesh.hasDynamicAnchors) {
      remappingConverged = true;
      break;
    }
    const nextSegLengths = chosen.cert.movingSegLengthsM.map((l) => Math.max(1e-6, l));
    const nextArcProfiles = chosen.cert.movingSegArcProfiles;
    const nextMeshCheck = buildCollocationMesh(
      effectivePathDoc,
      phys,
      headingPlan,
      polylines,
      nextSegLengths,
      opts.intervalsPerSegment,
      segDrawnLaneLimit,
      pointRules,
      aimRules,
      respectRanges,
      nextArcProfiles,
    );
    if (nextMeshCheck.error || !nextMeshCheck.mesh) {
      return emptyFailure(
        nextMeshCheck.error?.failureKind ?? "infeasible-rules",
        nextMeshCheck.error?.reason ?? "Dynamic anchor remapping encountered conflicting heading targets.",
        { remappingIterations },
      );
    }
    const shift = measureAnchorShift(mesh, nextMeshCheck.mesh);
    if (
      !shift.topologyChanged
      && shift.maxFracShift < REMAPPING_FRAC_TOL
      && shift.maxDistShiftM < REMAPPING_DIST_TOL_M
    ) {
      remappingConverged = true;
      break;
    }
    const alpha = remapRound === 0 ? 1.0 : (remapRound === 1 ? 0.85 : 0.55);
    const blended = blendArcProfiles(segArcProfiles, segLengthsM, nextArcProfiles, nextSegLengths, alpha);
    segLengthsM = blended.segLengthsM;
    segArcProfiles = blended.segArcProfiles;
    prevRemapSeed = { X: chosen.core.X, T: chosen.core.T, mesh };
    remappingConverged = false;
  }

  emitProgress({ stage: "done", remappingRound: remappingIterations });

  if (!winning) {
    return emptyFailure("non-convergent", "No trajectory candidate was produced.", { remappingIterations });
  }
  if (!remappingConverged) {
    return emptyFailure(
      "non-convergent",
      `Dynamic dist/param range or rotation-target arc-length remapping did not converge within ${MAX_REMAPPING_ROUNDS} rounds.`,
      { remappingIterations, newtonIters: totalIters },
    );
  }

  const { core: bestCore, cert: bestCert, chk: bestCheck } = winning;
  const shapeGuidance = {
    active: bestCore.segGuideActive.some(Boolean),
    guideCostS: bestCore.guideCostS,
    perSegmentGuided: bestCore.segGuideActive,
    perSegmentScaleM: bestCore.segGuideScaleM,
    maxDeviationFromDrawnM: bestCert.curveDeviation.maxFwdM,
    perSegmentDeviationM: bestCert.curveDeviation.perSegmentFwdM,
  };

  return {
    ok: bestCheck.ok,
    reason: bestCheck.reason,
    failureKind: bestCheck.failureKind,
    conflictSegment: bestCheck.conflictSegment,
    physicsMode,
    requestedDrivingStyle,
    drivingStyle: resolvedStyle.resolved,
    isMaxAll: resolvedStyle.isMaxAll,
    totalTimeS: bestCert.totalTimeS,
    movingDistanceM: bestCert.movingDistanceM,
    executedDistanceM: bestCert.executedDistanceM,
    solveMs: performance.now() - tStart,
    newtonIters: totalIters,
    remappingIterations,
    maxKinematicResidual: bestCore.maxEq,
    maxConstraintViolation: bestCore.maxIneq,
    routeSignature: bestCert.routeSignature,
    shapeGuidance,
    curveDeviation: bestCert.curveDeviation,
    laneRuleMaxDistM: bestCert.laneRuleMaxDistM,
    regionRuleMaxViolationM: bestCert.regionRuleMaxViolationM,
    partRuleMaxDistM: bestCert.partRuleMaxDistM,
    aimRuleMaxErrDeg: bestCert.aimRuleMaxErrDeg,
    bordeauxValidation: bestCert.bordeauxValidation,
    jerkDiagnostics: bestCert.jerkDiagnostics,
    minWheelLoadFrac: bestCert.minWheelLoadFrac,
    electricalValid: bestCert.electricalValid,
    electricalEvaluated: bestCert.electricalEvaluated,
    exportedForcesValid: bestCert.exportedForcesValid,
    routeSafetyValid: bestCert.routeSafetyValid,
    routeSafetyMessage: bestCert.routeSafetyMessage,
    subdivisionValid: bestCert.subdivisionValid,
    subdivisionError: bestCert.subdivisionError,
    trackingRisk: bestCert.trackingRisk,
    usedNoSlowerGuard,
    samples: bestCert.samples,
    bordeauxSamples: bestCert.bordeauxSamples,
    waypointSampleIndices: bestCert.waypointSampleIndices,
    stationaryActions: bestCert.stationaryActions,
    markers: bestCert.markers,
    diagnostics: bestCert.diagnostics,
    solvedRollingForces: bestCert.solvedRollingForces,
    exportedModuleForces: bestCert.exportedModuleForces,
    ...(bestCheck.ok ? { plannerResult: bestCert.plannerResult } : {}),
  };
}
