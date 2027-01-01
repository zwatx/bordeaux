import { wrapRadians } from "../../math/angles";
import type { TrajectorySample } from "../../types";
import type { GenerateSample } from "./types";

/**
 * Parameterized pose interval on `[0, span]` supporting both piecewise-linear exported chords
 * (`span = 1`) and C1 quadratic collocation intervals (`span = dt`).
 */
export interface PoseIntervalMotion {
  readonly span: number;
  readonly isDegenerate: boolean;
  poseAt(u: number, out: { x: number; y: number; h: number }): void;
  /** Sound upper bound on max displacement of any point within lever arm `rLever` over half of `[u0, u1]`. */
  halfDisp(u0: number, u1: number, rLever: number): number;
  /** Sound upper bound on heading change over half of `[u0, u1]`. */
  halfDh(u0: number, u1: number): number;
}

const POSE_SCRATCH = { x: 0, y: 0, h: 0 };

export function makeLinearPoseMotion(
  a: Pick<TrajectorySample, "x" | "y" | "headingRad">,
  b: Pick<TrajectorySample, "x" | "y" | "headingRad">,
): PoseIntervalMotion {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dh = wrapRadians(b.headingRad - a.headingRad);
  const absDh = Math.abs(dh);
  const chordLen = Math.hypot(dx, dy);
  return {
    span: 1,
    isDegenerate: chordLen <= 1e-12 && absDh <= 1e-12,
    poseAt(u, out) {
      out.x = a.x + dx * u;
      out.y = a.y + dy * u;
      out.h = a.headingRad + dh * u;
    },
    halfDisp(u0, u1, rLever) {
      const du = u1 - u0;
      const rot = rLever > 0 ? 2 * rLever * Math.sin(Math.min(Math.PI, absDh * du) * 0.25) : 0;
      return 0.5 * chordLen * du + rot;
    },
    halfDh(u0, u1) {
      return 0.5 * absDh * (u1 - u0);
    },
  };
}

export function makeQuadPoseMotion(a: GenerateSample, b: GenerateSample): PoseIntervalMotion {
  const dt = b.t - a.t;
  if (dt <= 1e-12) {
    return {
      span: 0,
      isDegenerate: true,
      poseAt(_u, out) {
        out.x = a.x;
        out.y = a.y;
        out.h = a.h;
      },
      halfDisp: () => 0,
      halfDh: () => 0,
    };
  }
  const ax = (b.vx - a.vx) / dt;
  const ay = (b.vy - a.vy) / dt;
  const al = (b.omega - a.omega) / dt;
  return {
    span: dt,
    isDegenerate: false,
    poseAt(tau, out) {
      const halfT2 = 0.5 * tau * tau;
      out.x = a.x + a.vx * tau + ax * halfT2;
      out.y = a.y + a.vy * tau + ay * halfT2;
      out.h = a.h + a.omega * tau + al * halfT2;
    },
    halfDisp(ta, tb, rLever) {
      const vMax = Math.max(
        Math.hypot(a.vx + ax * ta, a.vy + ay * ta),
        Math.hypot(a.vx + ax * tb, a.vy + ay * tb),
      );
      const wMax = rLever > 0 ? Math.max(Math.abs(a.omega + al * ta), Math.abs(a.omega + al * tb)) : 0;
      return (vMax + rLever * wMax) * (0.5 * (tb - ta));
    },
    halfDh(ta, tb) {
      const wMax = Math.max(Math.abs(a.omega + al * ta), Math.abs(a.omega + al * tb));
      return wMax * (0.5 * (tb - ta));
    },
  };
}

export interface MaxCertifyState {
  bestLower: number;
  bestUpper: number;
  inconclusive: boolean;
}

export interface MaxCertifyOptions {
  maxDepth: number;
  prec: number;
  /** Optional safe-pass threshold (e.g., 0 for KeepInRegion): sub-boxes with `ub <= safeThreshold` prune immediately. */
  safeThreshold?: number;
  budget?: { remaining: number };
}

/**
 * Sound 1-Lipschitz recursive bisection upper-bound maximizer on a single pose interval.
 * `evalSub(x, y, h, u0, u1)` returns `{ val, slack, ub? }` where `ub` defaults to `val + slack`.
 */
export function bisectPoseIntervalMax(
  motion: PoseIntervalMotion,
  evalSub: (x: number, y: number, h: number, u0: number, u1: number) => { val: number; slack: number; ub?: number },
  state: MaxCertifyState,
  opts: MaxCertifyOptions,
): void {
  if (motion.isDegenerate) return;
  const { maxDepth, prec, safeThreshold, budget } = opts;
  const visit = (u0: number, u1: number, depth: number) => {
    if (budget) {
      if (budget.remaining <= 0) {
        state.inconclusive = true;
        return;
      }
      budget.remaining -= 1;
    }
    const um = 0.5 * (u0 + u1);
    motion.poseAt(um, POSE_SCRATCH);
    const ev = evalSub(POSE_SCRATCH.x, POSE_SCRATCH.y, POSE_SCRATCH.h, u0, u1);
    if (ev.val > state.bestLower) state.bestLower = ev.val;
    const ub = ev.ub ?? ev.val + ev.slack;
    if (safeThreshold !== undefined && ub <= safeThreshold) {
      if (ub > state.bestUpper) state.bestUpper = ub;
      return;
    }
    if (ub <= state.bestLower || ub <= state.bestUpper) return;
    if (depth >= maxDepth || ev.slack <= prec) {
      if (ub > state.bestUpper) state.bestUpper = ub;
      if (safeThreshold !== undefined && state.bestLower <= safeThreshold && ub > safeThreshold) {
        state.inconclusive = true;
      }
      return;
    }
    visit(u0, um, depth + 1);
    visit(um, u1, depth + 1);
  };
  visit(0, motion.span, 0);
}

export interface MinClearanceEval {
  clearanceM: number;
  obsIdx: number;
  isWall: boolean;
}

export interface MinClearanceOutcome {
  status: "clear" | "collision" | "inconclusive";
  minClearanceM: number;
  worstU?: number;
  worstObsIdx?: number;
  worstIsWall?: boolean;
  endClearance?: MinClearanceEval;
}

/**
 * Sound 1-Lipschitz continuous minimum-clearance certifier with instant endpoint culling
 * and optional cached start-endpoint evaluation across consecutive intervals.
 */
export function certifyPoseMinClearance(
  motion: PoseIntervalMotion,
  rLever: number,
  evalPose: (x: number, y: number, h: number) => MinClearanceEval,
  minClearanceM: number,
  budget: { remaining: number },
  startCached?: MinClearanceEval,
): MinClearanceOutcome {
  let cA: MinClearanceEval;
  if (startCached) {
    cA = startCached;
  } else {
    motion.poseAt(0, POSE_SCRATCH);
    cA = evalPose(POSE_SCRATCH.x, POSE_SCRATCH.y, POSE_SCRATCH.h);
  }
  if (cA.clearanceM < minClearanceM) {
    return { status: "collision", minClearanceM: cA.clearanceM, worstU: 0, worstObsIdx: cA.obsIdx, worstIsWall: cA.isWall };
  }
  if (motion.isDegenerate) {
    return { status: "clear", minClearanceM: cA.clearanceM, endClearance: cA };
  }
  motion.poseAt(motion.span, POSE_SCRATCH);
  const cB = evalPose(POSE_SCRATCH.x, POSE_SCRATCH.y, POSE_SCRATCH.h);
  if (cB.clearanceM < minClearanceM) {
    return { status: "collision", minClearanceM: cB.clearanceM, worstU: 1, worstObsIdx: cB.obsIdx, worstIsWall: cB.isWall };
  }
  let minSeen = Math.min(cA.clearanceM, cB.clearanceM);

  // Instant 1-Lipschitz endpoint certification: every point in [0, span] is within halfDisp of 0 or span.
  if (minSeen - motion.halfDisp(0, motion.span, rLever) >= minClearanceM) {
    return { status: "clear", minClearanceM: minSeen, endClearance: cB };
  }

  const invSpan = 1 / motion.span;
  const stack: number[] = [0, motion.span];
  while (stack.length > 0) {
    if (budget.remaining <= 0) {
      return { status: "inconclusive", minClearanceM: minSeen, endClearance: cB };
    }
    budget.remaining -= 1;
    const u1 = stack.pop()!;
    const u0 = stack.pop()!;
    const um = 0.5 * (u0 + u1);
    motion.poseAt(um, POSE_SCRATCH);
    const cm = evalPose(POSE_SCRATCH.x, POSE_SCRATCH.y, POSE_SCRATCH.h);
    if (cm.clearanceM < minSeen) minSeen = cm.clearanceM;
    if (cm.clearanceM < minClearanceM) {
      return {
        status: "collision",
        minClearanceM: cm.clearanceM,
        worstU: um * invSpan,
        worstObsIdx: cm.obsIdx,
        worstIsWall: cm.isWall,
        endClearance: cB,
      };
    }
    if (cm.clearanceM - motion.halfDisp(u0, u1, rLever) >= minClearanceM) continue;
    if ((u1 - u0) * invSpan <= 1e-5) {
      return { status: "inconclusive", minClearanceM: minSeen, endClearance: cB };
    }
    stack.push(u0, um, um, u1);
  }
  return { status: "clear", minClearanceM: minSeen, endClearance: cB };
}

/** Piecewise-linear interpolation on a monotonically non-decreasing abscissa table `xs`. */
export function interpTable(xs: readonly number[], ys: readonly number[], x: number): number {
  const n = xs.length;
  if (n === 0) return 0;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const span = Math.max(1e-12, xs[hi] - xs[lo]);
  const t = (x - xs[lo]) / span;
  return ys[lo] + (ys[hi] - ys[lo]) * t;
}
