import type { PathDoc, RobotConfig, TrajectorySample } from "../types";
import { driveContacts, GRAVITY_MPS2, resolveCgHeightM } from "../loadTransfer";
import { electricalConfigurationError, robotHardLimits } from "../robotLimits";
import { planPath } from "./planPath";

const DEG = Math.PI / 180;
const CHOREO_GRAVITY_MPS2 = 9.8;
const BORDEAUX_SPEED_SAFETY = 0.99;
const BORDEAUX_DRIVETRAIN_SAFETY = 0.95;
const BORDEAUX_ANGULAR_ACCEL_SAFETY = 0.85;

export type JointPhysicsMode = "matched-choreo" | "bordeaux";

/**
 * General spatial rule: keep a point on the robot within `maxDistanceM` of a field point
 * across the waypoint span `[fromWaypoint, toWaypoint]` (inclusive, checked at nodes and midpoints).
 */
export interface JointPointConstraint {
  fromWaypoint: number;
  toWaypoint: number;
  robotPointM: { x: number; y: number };
  fieldPointM: { x: number; y: number };
  maxDistanceM: number;
}

export interface JointPrototypeOptions {
  /**
   * "matched-choreo": flat-load 4-module force/speed physics matching Choreo/TrajoptLib (g=9.8, no CG transfer or safety factors).
   * "bordeaux": Bordeaux endpoint-safe CG load transfer (no wheel lift at h0/hMid/h1), safety factors
   * (0.99 speed / 0.95 force / 0.85 angular accel), DC motor back-EMF, and per-module rolling-direction electrical limits.
   */
  physicsMode?: JointPhysicsMode;
  /** Intervals per waypoint segment (single integer or array matching waypointCount - 1). Defaults to 20. */
  intervalsPerSegment?: number | number[];
  /** Optional general robot-point-to-field-point distance rules. */
  pointConstraints?: JointPointConstraint[];
  /** Warm-start from Bordeaux's instant planPath (preserves drawn homotopy class around obstacles). Defaults to false. */
  warmStartFromPath?: boolean;
  /** Slight inner margin on force circles for discrete-to-continuous certification. Defaults to 0.997. */
  hullSafety?: number;
}

export interface JointTrajectorySample {
  t: number;
  x: number;
  y: number;
  h: number;
  vx: number;
  vy: number;
  omega: number;
}

export interface JointPrototypeResult {
  ok: boolean;
  reason?: string;
  physicsMode: JointPhysicsMode;
  totalTimeS: number;
  solveMs: number;
  newtonIters: number;
  maxKinematicResidual: number;
  maxConstraintViolation: number;
  samples: JointTrajectorySample[];
  bordeauxSamples: TrajectorySample[];
  waypointSampleIndices: number[];
}

interface Basis4Module {
  bpFlat: Float64Array;
  nFlatUnit: Float64Array;
}

function wrapRad(angle: number): number {
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

/**
 * Exact 8x3 pseudoinverse B^+ and 8x5 orthonormal nullspace N for 4 swerve modules.
 * Guarantees B * (B^+ w + N z) === w identically for every chassis wrench w and nullspace vector z.
 */
function buildModuleBasis(modRobot: ReadonlyArray<readonly [number, number]>): Basis4Module {
  const B = [
    [1, 0, 1, 0, 1, 0, 1, 0],
    [0, 1, 0, 1, 0, 1, 0, 1],
    [
      -modRobot[0][1], modRobot[0][0],
      -modRobot[1][1], modRobot[1][0],
      -modRobot[2][1], modRobot[2][0],
      -modRobot[3][1], modRobot[3][0],
    ],
  ];
  const G = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      let sum = 0;
      for (let c = 0; c < 8; c += 1) sum += B[i][c] * B[j][c];
      G[i][j] = sum;
    }
  }
  const aug = G.map((row, i) => [...row, i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0]);
  for (let i = 0; i < 3; i += 1) {
    const piv = aug[i][i];
    for (let j = 0; j < 6; j += 1) aug[i][j] /= piv;
    for (let k = 0; k < 3; k += 1) {
      if (k === i) continue;
      const f = aug[k][i];
      for (let j = 0; j < 6; j += 1) aug[k][j] -= f * aug[i][j];
    }
  }
  const gInv = aug.map((row) => row.slice(3, 6));
  const bpFlat = new Float64Array(24);
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      let sum = 0;
      for (let k = 0; k < 3; k += 1) sum += B[k][r] * gInv[k][c];
      bpFlat[r * 3 + c] = sum;
    }
  }

  const rowBasis: number[][] = [];
  for (let i = 0; i < 3; i += 1) {
    const v = B[i].slice();
    for (const q of rowBasis) {
      let dot = 0;
      for (let c = 0; c < 8; c += 1) dot += v[c] * q[c];
      for (let c = 0; c < 8; c += 1) v[c] -= dot * q[c];
    }
    const norm = Math.hypot(...v);
    rowBasis.push(v.map((x) => x / norm));
  }
  const nullCols: number[][] = [];
  for (let e = 0; e < 8 && nullCols.length < 5; e += 1) {
    const v = new Array<number>(8).fill(0);
    v[e] = 1;
    for (const q of rowBasis) {
      let dot = 0;
      for (let c = 0; c < 8; c += 1) dot += v[c] * q[c];
      for (let c = 0; c < 8; c += 1) v[c] -= dot * q[c];
    }
    for (const q of nullCols) {
      let dot = 0;
      for (let c = 0; c < 8; c += 1) dot += v[c] * q[c];
      for (let c = 0; c < 8; c += 1) v[c] -= dot * q[c];
    }
    const norm = Math.hypot(...v);
    if (norm > 1e-6) nullCols.push(v.map((x) => x / norm));
  }
  const nFlatUnit = new Float64Array(40);
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 5; c += 1) nFlatUnit[r * 5 + c] = nullCols[c][r];
  }
  return { bpFlat, nFlatUnit };
}

/**
 * Solve bordered banded SPD linear system:
 *   [ A   B ] [ dx ] = [ rx ]
 *   [ B^T C ] [ dT ]   [ rT ]
 * A is stored in lower-band format: A[i * (bw + 1) + (i - j)] for j in [max(0, i - bw)..i].
 */
function solveBorderedBanded(
  n: number,
  bw: number,
  segCount: number,
  aIn: Float64Array,
  bIn: Float64Array,
  cIn: Float64Array,
  rx: Float64Array,
  rT: Float64Array,
  damp: number,
): { dx: Float64Array; dT: Float64Array } | null {
  const stride = bw + 1;
  const L = new Float64Array(n * stride);
  for (let i = 0; i < n; i += 1) {
    const base = i * stride;
    const jMin = Math.max(0, i - bw);
    for (let j = jMin; j <= i; j += 1) L[base + (i - j)] = aIn[base + (i - j)];
    L[base] += damp;
  }

  for (let i = 0; i < n; i += 1) {
    const baseI = i * stride;
    const jMin = Math.max(0, i - bw);
    for (let j = jMin; j < i; j += 1) {
      const baseJ = j * stride;
      let sum = L[baseI + (i - j)];
      const kMin = Math.max(jMin, j - bw);
      for (let k = kMin; k < j; k += 1) sum -= L[baseI + (i - k)] * L[baseJ + (j - k)];
      L[baseI + (i - j)] = sum / L[baseJ];
    }
    let diag = L[baseI];
    for (let k = jMin; k < i; k += 1) {
      const v = L[baseI + (i - k)];
      diag -= v * v;
    }
    if (!(diag > 1e-12)) return null;
    L[baseI] = Math.sqrt(diag);
  }

  const solveBand = (rhs: Float64Array) => {
    const y = new Float64Array(rhs);
    for (let i = 0; i < n; i += 1) {
      const baseI = i * stride;
      const jMin = Math.max(0, i - bw);
      let sum = y[i];
      for (let j = jMin; j < i; j += 1) sum -= L[baseI + (i - j)] * y[j];
      y[i] = sum / L[baseI];
    }
    for (let i = n - 1; i >= 0; i -= 1) {
      const baseI = i * stride;
      const jMax = Math.min(n - 1, i + bw);
      let sum = y[i];
      for (let j = i + 1; j <= jMax; j += 1) sum -= L[j * stride + (j - i)] * y[j];
      y[i] = sum / L[baseI];
    }
    return y;
  };

  const y0 = solveBand(rx);
  const Y: Float64Array[] = [];
  for (let s = 0; s < segCount; s += 1) {
    const col = new Float64Array(n);
    for (let i = 0; i < n; i += 1) col[i] = bIn[i * segCount + s];
    Y.push(solveBand(col));
  }

  const sMat = Array.from({ length: segCount }, (_, r) =>
    Array.from({ length: segCount }, (_, c) => {
      let val = cIn[r * segCount + c] + (r === c ? damp : 0);
      const yc = Y[c];
      for (let i = 0; i < n; i += 1) val -= bIn[i * segCount + r] * yc[i];
      return val;
    }),
  );
  const sRhs = new Float64Array(segCount);
  for (let r = 0; r < segCount; r += 1) {
    let val = rT[r];
    for (let i = 0; i < n; i += 1) val -= bIn[i * segCount + r] * y0[i];
    sRhs[r] = val;
  }

  const ls = Array.from({ length: segCount }, () => new Float64Array(segCount));
  for (let r = 0; r < segCount; r += 1) {
    for (let c = 0; c < r; c += 1) {
      let sum = sMat[r][c];
      for (let k = 0; k < c; k += 1) sum -= ls[r][k] * ls[c][k];
      ls[r][c] = sum / ls[c][c];
    }
    let diag = sMat[r][r];
    for (let k = 0; k < r; k += 1) diag -= ls[r][k] * ls[r][k];
    if (!(diag > 1e-12)) return null;
    ls[r][r] = Math.sqrt(diag);
  }
  const dT = new Float64Array(segCount);
  for (let r = 0; r < segCount; r += 1) {
    let sum = sRhs[r];
    for (let k = 0; k < r; k += 1) sum -= ls[r][k] * dT[k];
    dT[r] = sum / ls[r][r];
  }
  for (let r = segCount - 1; r >= 0; r -= 1) {
    let sum = dT[r];
    for (let k = r + 1; k < segCount; k += 1) sum -= ls[k][r] * dT[k];
    dT[r] = sum / ls[r][r];
  }

  const dx = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let val = y0[i];
    for (let s = 0; s < segCount; s += 1) val -= Y[s][i] * dT[s];
    dx[i] = val;
  }
  return { dx, dT };
}

/** 5x5 Cholesky static condensation for the interval-local swerve force nullspace. */
function condense5x5(
  hzz: Float64Array,
  gz: Float64Array,
  hzu: Float64Array,
  outV0: Float64Array,
  outV: Float64Array,
): void {
  const L = new Float64Array(25);
  for (let i = 0; i < 5; i += 1) {
    for (let j = 0; j < i; j += 1) {
      let sum = hzz[i * 5 + j];
      for (let k = 0; k < j; k += 1) sum -= L[i * 5 + k] * L[j * 5 + k];
      L[i * 5 + j] = sum / L[j * 5 + j];
    }
    let diag = hzz[i * 5 + i];
    for (let k = 0; k < i; k += 1) diag -= L[i * 5 + k] * L[i * 5 + k];
    L[i * 5 + i] = Math.sqrt(Math.max(1e-12, diag));
  }
  for (let i = 0; i < 5; i += 1) {
    let sum = gz[i];
    for (let k = 0; k < i; k += 1) sum -= L[i * 5 + k] * outV0[k];
    outV0[i] = sum / L[i * 5 + i];
  }
  for (let i = 4; i >= 0; i -= 1) {
    let sum = outV0[i];
    for (let k = i + 1; k < 5; k += 1) sum -= L[k * 5 + i] * outV0[k];
    outV0[i] = sum / L[i * 5 + i];
  }
  for (let col = 0; col < 9; col += 1) {
    for (let i = 0; i < 5; i += 1) {
      let sum = hzu[i * 9 + col];
      for (let k = 0; k < i; k += 1) sum -= L[i * 5 + k] * outV[k * 9 + col];
      outV[i * 9 + col] = sum / L[i * 5 + i];
    }
    for (let i = 4; i >= 0; i -= 1) {
      let sum = outV[i * 9 + col];
      for (let k = i + 1; k < 5; k += 1) sum -= L[k * 5 + i] * outV[k * 9 + col];
      outV[i * 9 + col] = sum / L[i * 5 + i];
    }
  }
}

function samplesFromBordeaux(samples: readonly TrajectorySample[]): JointTrajectorySample[] {
  const n = samples.length;
  const out: JointTrajectorySample[] = [];
  for (let i = 0; i < n; i += 1) {
    const s = samples[i];
    let a = Math.max(0, i - 1);
    let b = Math.min(n - 1, i + 1);
    while (a > 0 && Math.hypot(s.x - samples[a].x, s.y - samples[a].y) < 1e-9) a -= 1;
    while (b < n - 1 && Math.hypot(samples[b].x - s.x, samples[b].y - s.y) < 1e-9) b += 1;
    let dx: number;
    let dy: number;
    if (a < i && b > i) {
      const h1 = Math.max(1e-9, s.s - samples[a].s || Math.hypot(s.x - samples[a].x, s.y - samples[a].y));
      const h2 = Math.max(1e-9, samples[b].s - s.s || Math.hypot(samples[b].x - s.x, samples[b].y - s.y));
      const c0 = -h2 / (h1 * (h1 + h2));
      const c1 = (h2 - h1) / (h1 * h2);
      const c2 = h1 / (h2 * (h1 + h2));
      dx = c0 * samples[a].x + c1 * s.x + c2 * samples[b].x;
      dy = c0 * samples[a].y + c1 * s.y + c2 * samples[b].y;
    } else {
      dx = samples[b].x - samples[a].x;
      dy = samples[b].y - samples[a].y;
    }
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

function interpSeedAt(samples: readonly JointTrajectorySample[], tQuery: number): JointTrajectorySample {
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
    h: a.h + wrapRad(b.h - a.h) * u,
    vx: a.vx + (b.vx - a.vx) * u,
    vy: a.vy + (b.vy - a.vy) * u,
    omega: a.omega + (b.omega - a.omega) * u,
  };
}

function toBordeauxSamples(samples: readonly JointTrajectorySample[]): TrajectorySample[] {
  const out: TrajectorySample[] = [];
  let sAcc = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const cur = samples[i];
    if (i > 0) sAcc += Math.hypot(cur.x - samples[i - 1].x, cur.y - samples[i - 1].y);
    const v = Math.hypot(cur.vx, cur.vy);
    let aTan = 0;
    if (i < samples.length - 1) {
      const nxt = samples[i + 1];
      const dt = Math.max(1e-6, nxt.t - cur.t);
      aTan = (Math.hypot(nxt.vx, nxt.vy) - v) / dt;
    } else if (i > 0) {
      const prv = samples[i - 1];
      const dt = Math.max(1e-6, cur.t - prv.t);
      aTan = (v - Math.hypot(prv.vx, prv.vy)) / dt;
    }
    let curvatureInvM = 0;
    if (i < samples.length - 1 && v > 1e-3) {
      const nxt = samples[i + 1];
      const dt = Math.max(1e-6, nxt.t - cur.t);
      const ax = (nxt.vx - cur.vx) / dt;
      const ay = (nxt.vy - cur.vy) / dt;
      curvatureInvM = (cur.vx * ay - cur.vy * ax) / (v * v * v);
    }
    out.push({
      i,
      f: 0,
      s: sAcc,
      t: cur.t,
      x: cur.x,
      y: cur.y,
      headingRad: cur.h,
      curvatureInvM,
      velocityMps: v,
      accelerationMps2: aTan,
      angularVelocityRadps: cur.omega,
    });
  }
  const totalS = Math.max(1e-9, sAcc);
  for (let i = 0; i < out.length; i += 1) {
    out[i].f = i === out.length - 1 ? 1 : out[i].s / totalS;
  }
  return out;
}

/**
 * Opt-in pure-TypeScript joint direct-collocation trajectory optimizer prototype.
 *
 * Solves position, heading, velocity, segment durations, and 4-module swerve force
 * redistribution jointly using exact 5D nullspace static condensation (keeping global
 * Hessian bandwidth = 11, O(N) per step) and C^2 Exponential Multiplier Method.
 *
 * Ordinary Bordeaux planning (`planPath`, `optimizeRouteFinal`, `optimizeDrawnShapeFinal`)
 * is untouched unless this function is explicitly called.
 */
export function solveJointTrajectoryPrototype(input: {
  robot: RobotConfig;
  path: PathDoc;
  options?: JointPrototypeOptions;
}): JointPrototypeResult {
  const tStart = performance.now();
  const opts = input.options ?? {};
  const physicsMode: JointPhysicsMode = opts.physicsMode ?? "matched-choreo";
  const isBordeaux = physicsMode === "bordeaux";

  const fail = (reason: string): JointPrototypeResult => ({
    ok: false,
    reason,
    physicsMode,
    totalTimeS: 0,
    solveMs: performance.now() - tStart,
    newtonIters: 0,
    maxKinematicResidual: Infinity,
    maxConstraintViolation: Infinity,
    samples: [],
    bordeauxSamples: [],
    waypointSampleIndices: [],
  });

  if (input.robot.drive !== "swerve") {
    return fail("Joint prototype currently supports 4-module swerve drivetrains only.");
  }
  const dm = input.robot.driveModel;
  const contacts = driveContacts(input.robot);
  if (!dm || contacts.length !== 4 || !(dm.massKg && dm.massKg > 0) || !(dm.moiKgM2 && dm.moiKgM2 > 0)
    || !(dm.wheelDiameterM > 0) || !(dm.gearRatio > 0) || !(dm.motorMaxTorqueNm && dm.motorMaxTorqueNm > 0)
    || !(dm.wheelFrictionCoefficient && dm.wheelFrictionCoefficient > 0)
    || !(dm.wheelbaseM && dm.wheelbaseM > 0) || !(dm.trackwidthM && dm.trackwidthM > 0)) {
    return fail("Robot driveModel is missing required physical parameters for joint optimization.");
  }
  const rawWps = input.path.waypoints;
  if (rawWps.length < 2) {
    return fail("Path must contain at least 2 waypoints.");
  }

  const segCount = rawWps.length - 1;
  const rawIntervals = opts.intervalsPerSegment;
  const intervals: number[] = Array.isArray(rawIntervals)
    ? rawIntervals.map((v) => Math.max(4, Math.round(v)))
    : Array.from({ length: segCount }, () => Math.max(4, Math.round(rawIntervals ?? 20)));
  if (intervals.length !== segCount) {
    return fail("intervalsPerSegment length must match waypointCount - 1.");
  }

  const pointConstraints = opts.pointConstraints ?? [];
  for (const pc of pointConstraints) {
    if (!Number.isInteger(pc.fromWaypoint) || !Number.isInteger(pc.toWaypoint)
      || pc.fromWaypoint < 0 || pc.toWaypoint >= rawWps.length || pc.fromWaypoint >= pc.toWaypoint
      || !(pc.maxDistanceM > 0.002)) {
      return fail("Invalid pointConstraint waypoint span or maxDistanceM.");
    }
  }

  const mass = dm.massKg;
  const moi = dm.moiKgM2;
  const halfL = dm.wheelbaseM * 0.5;
  const halfW = dm.trackwidthM * 0.5;
  const modRobot: ReadonlyArray<readonly [number, number]> = contacts.map((c) => [c.x, c.y]);
  const { bpFlat, nFlatUnit } = buildModuleBasis(modRobot);

  if (isBordeaux) {
    const elecErr = electricalConfigurationError(input.robot);
    if (elecErr) return fail(elecErr);
  }
  const hardLimits = isBordeaux ? robotHardLimits(input.robot) : null;
  if (isBordeaux && !hardLimits) {
    return fail("Robot hard limits are unavailable or infeasible for bordeaux physics mode.");
  }
  const gAcc = isBordeaux ? GRAVITY_MPS2 : CHOREO_GRAVITY_MPS2;
  const speedSafety = isBordeaux ? BORDEAUX_SPEED_SAFETY : 1.0;
  const forceSafety = isBordeaux ? BORDEAUX_DRIVETRAIN_SAFETY : 1.0;
  const cgH = isBordeaux ? resolveCgHeightM(dm).value : 0;
  const hullSafety = opts.hullSafety ?? 0.997;

  const rawFreeSpeed = isBordeaux && hardLimits ? Math.min(input.robot.maxSpeed, hardLimits.maxSpeedMps) : input.robot.maxSpeed;
  const vMax = rawFreeSpeed * speedSafety;
  const hasLoadTransfer = isBordeaux && cgH > 0;
  const hasElectrical = isBordeaux && Boolean(hardLimits?.electrical);
  const fMotorRaw = isBordeaux && hardLimits
    ? (Math.min(hardLimits.motorCapAccelMps2, hardLimits.brakingCapAccelMps2) * mass) / 4
    : (dm.motorMaxTorqueNm * dm.gearRatio) / (dm.wheelDiameterM * 0.5);
  const fMotorCap = fMotorRaw * forceSafety * hullSafety;
  const fStallLine = (isBordeaux && hardLimits
    ? (hardLimits.motorAccelMps2 * mass) / 4
    : (dm.motorMaxTorqueNm * dm.gearRatio) / (dm.wheelDiameterM * 0.5)) * forceSafety * hullSafety;
  const fMotorCapElec = (isBordeaux && hardLimits
    ? (hardLimits.motorCapAccelMps2 * mass) / 4
    : fMotorRaw) * forceSafety * hullSafety;
  const fBrakeCapElec = (isBordeaux && hardLimits
    ? (hardLimits.brakingCapAccelMps2 * mass) / 4
    : fMotorRaw) * forceSafety * hullSafety;
  const fTractionBase = ((dm.wheelFrictionCoefficient * mass * gAcc) / 4) * forceSafety;
  const fTrac0 = fTractionBase * hullSafety;
  const fMaxBase = Math.min(fMotorCap, fTrac0);
  const invFMax2Base = 1 / (fMaxBase * fMaxBase);
  const invFTrac02 = 1 / (fTrac0 * fTrac0);
  const invFMotor2 = 1 / (fMotorCap * fMotorCap);
  const invFMotorCapElec2 = 1 / (fMotorCapElec * fMotorCapElec);
  const aMotorChassis = (isBordeaux && hardLimits ? hardLimits.motorAccelMps2 : (4 * fMotorRaw) / mass) * forceSafety * hullSafety;
  const staticN = (mass * gAcc) / 4;
  const cxM = modRobot.map(([mx]) => (isBordeaux && cgH > 0 ? (cgH / (4 * halfL * staticN)) * (mx > 0 ? 1 : -1) : 0));
  const cyM = modRobot.map(([, my]) => (isBordeaux && cgH > 0 ? (cgH / (4 * halfW * staticN)) * (my > 0 ? 1 : -1) : 0));

  // Scale nullspace basis by fMaxBase so local z_k is dimensionless O(1)
  const nFlat = new Float64Array(40);
  for (let i = 0; i < 40; i += 1) nFlat[i] = nFlatUnit[i] * fMaxBase;

  // Respect authored path constraints not bound to followRobotMax; in Bordeaux mode,
  // also enforce Bordeaux's robot-following angular speed (0.99) and angular acceleration (0.85) ceilings.
  const c = input.path.constraints;
  const follow = new Set(c.followRobotMax ?? []);
  const vLim = !follow.has("maxVel") && c.maxVel > 0 ? Math.min(vMax, c.maxVel) : null;
  const aLim = !follow.has("maxAccel") && c.maxAccel > 0 ? c.maxAccel : null;
  const effAngVelDeg = follow.has("maxAngVel")
    ? (hardLimits?.maxAngularSpeedDegps ?? c.maxAngVel)
    : Math.min(c.maxAngVel > 0 ? c.maxAngVel : Infinity, hardLimits?.maxAngularSpeedDegps ?? Infinity);
  const wLim = isBordeaux
    ? (Number.isFinite(effAngVelDeg) && effAngVelDeg > 0 ? effAngVelDeg * DEG * BORDEAUX_SPEED_SAFETY : null)
    : (!follow.has("maxAngVel") && c.maxAngVel > 0 ? c.maxAngVel * DEG : null);
  const effAngAccDeg = follow.has("maxAngAccel")
    ? (hardLimits?.maxAngularAccelDegps2 ?? c.maxAngAccel)
    : Math.min(c.maxAngAccel > 0 ? c.maxAngAccel : Infinity, hardLimits?.maxAngularAccelDegps2 ?? Infinity);
  const alphaLim = isBordeaux
    ? (Number.isFinite(effAngAccDeg) && effAngAccDeg > 0 ? effAngAccDeg * DEG * BORDEAUX_ANGULAR_ACCEL_SAFETY : null)
    : (!follow.has("maxAngAccel") && c.maxAngAccel > 0 ? c.maxAngAccel * DEG : null);

  const wpNode: number[] = [0];
  for (let s = 0; s < segCount; s += 1) wpNode.push(wpNode[s] + intervals[s]);
  const N = wpNode[segCount];
  const nNodes = N + 1;
  const nX = 6 * nNodes;
  const nZ = 5 * N;
  const bw = 11;
  const stride = bw + 1;

  const segOf = new Int32Array(N);
  for (let s = 0; s < segCount; s += 1) {
    for (let k = wpNode[s]; k < wpNode[s + 1]; k += 1) segOf[k] = s;
  }

  const wps = rawWps.map((w, idx) => ({
    x: w.x,
    y: w.y,
    h: w.theta * DEG,
    fixHeading: idx === 0 || idx === rawWps.length - 1 || Boolean(w.thetaOn),
    stop: idx === 0 || idx === rawWps.length - 1 || Boolean(w.stop),
  }));

  const fixed = new Uint8Array(nX);
  for (let w = 0; w < wps.length; w += 1) {
    const k = wpNode[w];
    fixed[6 * k + 0] = 1;
    fixed[6 * k + 1] = 1;
    if (wps[w].fixHeading) fixed[6 * k + 2] = 1;
    if (wps[w].stop) {
      fixed[6 * k + 3] = 1;
      fixed[6 * k + 4] = 1;
      fixed[6 * k + 5] = 1;
    }
  }

  const wpHead = new Float64Array(wps.length);
  wpHead[0] = wps[0].h;
  for (let w = 1; w < wps.length; w += 1) wpHead[w] = wpHead[w - 1] + wrapRad(wps[w].h - wpHead[w - 1]);

  const X = new Float64Array(nX);
  const T = new Float64Array(segCount);
  const Z = new Float64Array(nZ);

  let seeded = false;
  if (opts.warmStartFromPath) {
    const seedRes = planPath({ path: input.path, robot: input.robot, samplesPerSegment: 32 });
    const seedPlan = seedRes.trajectory;
    const wIdx = seedPlan?.waypointSampleIndices;
    if (seedPlan && seedPlan.samples.length >= 2 && wIdx && wIdx.length === wps.length) {
      const seedSmps = samplesFromBordeaux(seedPlan.samples);
      for (let s = 0; s < segCount; s += 1) {
        const t0 = seedPlan.samples[wIdx[s]].t;
        const t1 = seedPlan.samples[wIdx[s + 1]].t;
        T[s] = Math.max(0.08, t1 - t0);
        for (let j = 0; j <= intervals[s]; j += 1) {
          if (s > 0 && j === 0) continue;
          const k = wpNode[s] + j;
          const q = interpSeedAt(seedSmps, t0 + (T[s] * j) / intervals[s]);
          X[6 * k + 0] = q.x;
          X[6 * k + 1] = q.y;
          X[6 * k + 2] = k === 0 ? wpHead[0] : X[6 * (k - 1) + 2] + wrapRad(q.h - X[6 * (k - 1) + 2]);
          X[6 * k + 3] = q.vx;
          X[6 * k + 4] = q.vy;
          X[6 * k + 5] = q.omega;
        }
      }
      seeded = true;
    }
  }
  if (!seeded) {
    for (let s = 0; s < segCount; s += 1) {
      const a = wps[s];
      const b = wps[s + 1];
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const dH = Math.abs(wpHead[s + 1] - wpHead[s]);
      T[s] = Math.max(0.2, dist / (0.65 * vMax) + dH / 4.5 + 0.12);
      for (let j = 0; j <= intervals[s]; j += 1) {
        if (s > 0 && j === 0) continue;
        const k = wpNode[s] + j;
        const u = j / intervals[s];
        X[6 * k + 0] = a.x + (b.x - a.x) * u;
        X[6 * k + 1] = a.y + (b.y - a.y) * u;
        X[6 * k + 2] = wpHead[s] + (wpHead[s + 1] - wpHead[s]) * u;
        X[6 * k + 3] = (b.x - a.x) / T[s];
        X[6 * k + 4] = (b.y - a.y) / T[s];
        X[6 * k + 5] = (wpHead[s + 1] - wpHead[s]) / T[s];
      }
    }
    if (pointConstraints.length > 0) {
      for (const pc of pointConstraints) {
        const k0 = wpNode[pc.fromWaypoint];
        const k1 = wpNode[pc.toWaypoint];
        const h0 = wpHead[pc.fromWaypoint];
        const h1 = wpHead[pc.toWaypoint];
        const arcLen = Math.abs(h1 - h0) * Math.hypot(pc.robotPointM.x, pc.robotPointM.y);
        const spanSegs = pc.toWaypoint - pc.fromWaypoint;
        const spanT = Math.max(0.2, arcLen / (0.4 * vMax) + Math.abs(h1 - h0) / 5.0 + 0.1);
        for (let s = pc.fromWaypoint; s < pc.toWaypoint; s += 1) T[s] = spanT / spanSegs;
        for (let k = k0; k <= k1; k += 1) {
          const u = (k - k0) / Math.max(1, k1 - k0);
          const h = h0 + (h1 - h0) * u;
          const co = Math.cos(h);
          const sn = Math.sin(h);
          X[6 * k + 0] = pc.fieldPointM.x - (co * pc.robotPointM.x - sn * pc.robotPointM.y);
          X[6 * k + 1] = pc.fieldPointM.y - (sn * pc.robotPointM.x + co * pc.robotPointM.y);
          X[6 * k + 2] = h;
        }
      }
      for (let k = 1; k < N; k += 1) {
        const dtTot = T[segOf[k - 1]] / intervals[segOf[k - 1]] + T[segOf[k]] / intervals[segOf[k]];
        X[6 * k + 3] = (X[6 * (k + 1) + 0] - X[6 * (k - 1) + 0]) / dtTot;
        X[6 * k + 4] = (X[6 * (k + 1) + 1] - X[6 * (k - 1) + 1]) / dtTot;
        X[6 * k + 5] = (X[6 * (k + 1) + 2] - X[6 * (k - 1) + 2]) / dtTot;
      }
    }
  }

  for (let w = 0; w < wps.length; w += 1) {
    const k = wpNode[w];
    X[6 * k + 0] = wps[w].x;
    X[6 * k + 1] = wps[w].y;
    if (wps[w].fixHeading) {
      X[6 * k + 2] = w === 0 ? wpHead[0] : X[6 * (k - 1) + 2] + wrapRad(wps[w].h - X[6 * (k - 1) + 2]);
    }
    if (wps[w].stop) {
      X[6 * k + 3] = 0;
      X[6 * k + 4] = 0;
      X[6 * k + 5] = 0;
    }
  }

  interface PointConRow {
    k: number;
    rx: number;
    ry: number;
    fx: number;
    fy: number;
    invR2: number;
  }
  const nodePointCons: PointConRow[] = [];
  const midPointCons: PointConRow[] = [];
  for (const pc of pointConstraints) {
    const k0 = wpNode[pc.fromWaypoint];
    const k1 = wpNode[pc.toWaypoint];
    // 1.2 mm inner margin guarantees continuous 1-Lipschitz pass between collocation nodes
    const effR = Math.max(0.002, pc.maxDistanceM - 0.0012);
    const invR2 = 1 / (effR * effR);
    for (let k = k0; k <= k1; k += 1) {
      nodePointCons.push({ k, rx: pc.robotPointM.x, ry: pc.robotPointM.y, fx: pc.fieldPointM.x, fy: pc.fieldPointM.y, invR2 });
    }
    for (let k = k0; k < k1; k += 1) {
      midPointCons.push({ k, rx: pc.robotPointM.x, ry: pc.robotPointM.y, fx: pc.fieldPointM.x, fy: pc.fieldPointM.y, invR2 });
    }
  }

  const lamEq = new Float64Array(3 * N);
  const offMod = 0;
  const offForce = offMod + 4 * nNodes;
  const offForce1 = offForce + (hasLoadTransfer ? 4 * N : 0);
  const offMotorCap = offForce1 + 4 * N;
  const offLift = offMotorCap + (isBordeaux && !hasElectrical ? (hasLoadTransfer ? 8 * N : 4 * N) : 0);
  const offElec = offLift + (hasLoadTransfer ? 12 * N : 0);
  const offEmf = offElec + (hasElectrical ? 24 * N : 0);
  const offVLim = offEmf + (isBordeaux ? N : 0);
  const offALim = offVLim + (vLim ? nNodes : 0);
  const offWLim = offALim + (aLim ? N : 0);
  const offAlphaLim = offWLim + (wLim ? nNodes : 0);
  const offNodePC = offAlphaLim + (alphaLim ? N : 0);
  const offMidPC = offNodePC + nodePointCons.length;
  const nIneq = offMidPC + midPointCons.length;
  const muIneq = new Float64Array(nIneq);
  muIneq.fill(0.04);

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
    weightGrad: number,
    weightHess: number,
  ) => {
    const m = idxs.length;
    for (let a = 0; a < m; a += 1) {
      const ia = idxs[a];
      if (fixed[ia]) continue;
      const va = vals[a];
      gX[ia] += weightGrad * va;
      const wva = weightHess * va;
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
      gT[dtIdx] += weightGrad * dtVal;
      Cmat[dtIdx * segCount + dtIdx] += weightHess * dtVal * dtVal;
    }
  };

  let rhoEq = 80.0;
  let rhoIneq = 8.0;
  let rhoQuad = 25.0;
  const invVMax2 = 1 / (vMax * vMax);
  const invVLim2 = vLim ? 1 / (vLim * vLim) : 0;
  const invALim2 = aLim ? 1 / (aLim * aLim) : 0;
  const invWLim2 = wLim ? 1 / (wLim * wLim) : 0;
  const invAlphaLim2 = alphaLim ? 1 / (alphaLim * alphaLim) : 0;
  const regA = 2e-6;
  const regAlpha = 2e-7;
  const regZ = 1e-5;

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
      if (curT[s] < 0.04) {
        const d = 0.04 - curT[s];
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

      const vxAvg = 0.5 * (vx0 + vx1);
      const vyAvg = 0.5 * (vy0 + vy1);
      const wAvg = 0.5 * (w0 + w1);
      const cx = (x1 - x0) - vxAvg * dt;
      const cy = (y1 - y0) - vyAvg * dt;
      const ch = (h1 - h0) - wAvg * dt;
      maxEq = Math.max(maxEq, Math.abs(cx), Math.abs(cy), Math.abs(ch));
      const eBase = 3 * k;
      const lx = lamEq[eBase], ly = lamEq[eBase + 1], lh = lamEq[eBase + 2];
      obj += lx * cx + 0.5 * rhoEq * cx * cx
        + ly * cy + 0.5 * rhoEq * cy * cy
        + lh * ch + 0.5 * rhoEq * ch * ch;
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

      const hMid = 0.5 * (h0 + h1);
      const co = Math.cos(hMid);
      const sn = Math.sin(hMid);
      const axR = co * ax + sn * ay;
      const ayR = -sn * ax + co * ay;
      const FxR = mass * axR;
      const FyR = mass * ayR;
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

      const needEndpoints = hasLoadTransfer || hasElectrical;
      let c0 = 0, s0 = 0, c1 = 0, s1 = 0, FxR0 = 0, FyR0 = 0, FxR1 = 0, FyR1 = 0;
      if (needEndpoints) {
        c0 = Math.cos(h0); s0 = Math.sin(h0);
        c1 = Math.cos(h1); s1 = Math.sin(h1);
        FxR0 = mass * (c0 * ax + s0 * ay);
        FyR0 = mass * (-s0 * ax + c0 * ay);
        FxR1 = mass * (c1 * ax + s1 * ay);
        FyR1 = mass * (-s1 * ax + c1 * ay);
        for (let r = 0; r < 8; r += 1) {
          const bp = r * 3;
          const np = r * 5;
          const nTerm = nFlat[np] * z0 + nFlat[np + 1] * z1 + nFlat[np + 2] * z2 + nFlat[np + 3] * z3 + nFlat[np + 4] * z4;
          const tauTerm = bpFlat[bp + 2] * tau + nTerm;
          fVec0[r] = bpFlat[bp] * FxR0 + bpFlat[bp + 1] * FyR0 + tauTerm;
          fVec1[r] = bpFlat[bp] * FxR1 + bpFlat[bp + 1] * FyR1 + tauTerm;
        }
      }

      let anyActive = false;
      if (assemble) {
        Huu.fill(0);
        Hzu.fill(0);
        Hzz.fill(0);
        gu.fill(0);
        gz[0] = regZ * z0;
        gz[1] = regZ * z1;
        gz[2] = regZ * z2;
        gz[3] = regZ * z3;
        gz[4] = regZ * z4;
        for (let p = 0; p < 5; p += 1) Hzz[p * 5 + p] = regZ;
        const mcDt = mass * co * invDt;
        const msDt = mass * sn * invDt;
        const iDt = moi * invDt;
        Jw[0] = 0.5 * FyR;  Jw[1] = -mcDt; Jw[2] = -msDt; Jw[3] = 0;    Jw[4] = 0.5 * FyR;  Jw[5] = mcDt;  Jw[6] = msDt;  Jw[7] = 0;   Jw[8] = -FxR * invTs;
        Jw[9] = -0.5 * FxR; Jw[10] = msDt; Jw[11] = -mcDt; Jw[12] = 0;   Jw[13] = -0.5 * FxR; Jw[14] = -msDt; Jw[15] = mcDt; Jw[16] = 0;  Jw[17] = -FyR * invTs;
        Jw[18] = 0;         Jw[19] = 0;    Jw[20] = 0;    Jw[21] = -iDt; Jw[22] = 0;         Jw[23] = 0;    Jw[24] = 0;    Jw[25] = iDt; Jw[26] = -tau * invTs;
        if (needEndpoints) {
          const mc0Dt = mass * c0 * invDt, ms0Dt = mass * s0 * invDt;
          Jw0[0] = FyR0;  Jw0[1] = -mc0Dt; Jw0[2] = -ms0Dt; Jw0[3] = 0;    Jw0[4] = 0;    Jw0[5] = mc0Dt;  Jw0[6] = ms0Dt;  Jw0[7] = 0;   Jw0[8] = -FxR0 * invTs;
          Jw0[9] = -FxR0; Jw0[10] = ms0Dt; Jw0[11] = -mc0Dt; Jw0[12] = 0;   Jw0[13] = 0;   Jw0[14] = -ms0Dt; Jw0[15] = mc0Dt; Jw0[16] = 0;  Jw0[17] = -FyR0 * invTs;
          Jw0[18] = 0;    Jw0[19] = 0;     Jw0[20] = 0;     Jw0[21] = -iDt; Jw0[22] = 0;   Jw0[23] = 0;     Jw0[24] = 0;     Jw0[25] = iDt; Jw0[26] = -tau * invTs;
          const mc1Dt = mass * c1 * invDt, ms1Dt = mass * s1 * invDt;
          Jw1[0] = 0;     Jw1[1] = -mc1Dt; Jw1[2] = -ms1Dt; Jw1[3] = 0;    Jw1[4] = FyR1;  Jw1[5] = mc1Dt;  Jw1[6] = ms1Dt;  Jw1[7] = 0;   Jw1[8] = -FxR1 * invTs;
          Jw1[9] = 0;     Jw1[10] = ms1Dt; Jw1[11] = -mc1Dt; Jw1[12] = 0;   Jw1[13] = -FxR1; Jw1[14] = -ms1Dt; Jw1[15] = mc1Dt; Jw1[16] = 0;  Jw1[17] = -FyR1 * invTs;
          Jw1[18] = 0;    Jw1[19] = 0;     Jw1[20] = 0;     Jw1[21] = -iDt; Jw1[22] = 0;    Jw1[23] = 0;     Jw1[24] = 0;     Jw1[25] = iDt; Jw1[26] = -tau * invTs;
        }
      }

      const accumulateModuleCircle = (
        m: number,
        fx: number,
        fy: number,
        invF2: number,
        dqFx: number,
        dqFy: number,
        d1: number,
        d2: number,
        JwCur: Float64Array,
      ) => {
        const dfx = 2 * fx * invF2;
        const dfy = 2 * fy * invF2;
        const r0 = 2 * m;
        const r1 = r0 + 1;
        const b00 = bpFlat[r0 * 3], b01 = bpFlat[r0 * 3 + 1], b02 = bpFlat[r0 * 3 + 2];
        const b10 = bpFlat[r1 * 3], b11 = bpFlat[r1 * 3 + 1], b12 = bpFlat[r1 * 3 + 2];
        for (let a = 0; a < 9; a += 1) {
          const fxA = b00 * JwCur[a] + b01 * JwCur[9 + a] + b02 * JwCur[18 + a];
          const fyA = b10 * JwCur[a] + b11 * JwCur[9 + a] + b12 * JwCur[18 + a];
          uFx[a] = fxA;
          uFy[a] = fyA;
          guM[a] = dfx * fxA + dfy * fyA + dqFx * JwCur[a] + dqFy * JwCur[9 + a];
        }
        for (let p = 0; p < 5; p += 1) gzM[p] = dfx * nFlat[r0 * 5 + p] + dfy * nFlat[r1 * 5 + p];

        const c2 = d1 * 2 * invF2;
        for (let a = 0; a < 9; a += 1) {
          const va = guM[a];
          const fxA = uFx[a];
          const fyA = uFy[a];
          gu[a] += d1 * va;
          const rva = d2 * va;
          for (let b = 0; b <= a; b += 1) {
            Huu[a * 9 + b] += rva * guM[b] + c2 * (fxA * uFx[b] + fyA * uFy[b]);
          }
        }
        for (let p = 0; p < 5; p += 1) {
          const vp = gzM[p];
          const np0 = nFlat[r0 * 5 + p];
          const np1 = nFlat[r1 * 5 + p];
          gz[p] += d1 * vp;
          const rvp = d2 * vp;
          for (let a = 0; a < 9; a += 1) {
            Hzu[p * 9 + a] += rvp * guM[a] + c2 * (np0 * uFx[a] + np1 * uFy[a]);
          }
          for (let q = 0; q <= p; q += 1) {
            const h = rvp * gzM[q] + c2 * (np0 * nFlat[r0 * 5 + q] + np1 * nFlat[r1 * 5 + q]);
            Hzz[p * 5 + q] += h;
            if (q !== p) Hzz[q * 5 + p] += h;
          }
        }
      };

      const accumulateLift = (m: number, d1: number, d2: number, JwCur: Float64Array) => {
        for (let a = 0; a < 9; a += 1) {
          guM[a] = cxM[m] * JwCur[a] + cyM[m] * JwCur[9 + a];
        }
        for (let a = 0; a < 9; a += 1) {
          const va = guM[a];
          gu[a] += d1 * va;
          const rva = d2 * va;
          for (let b = 0; b <= a; b += 1) Huu[a * 9 + b] += rva * guM[b];
        }
      };

      const accumulateRolling = (
        m: number,
        eOff: number,
        cE: number,
        sE: number,
        vxR: number,
        vyR: number,
        dfx: number,
        dfy: number,
        dmvx: number,
        dmvy: number,
        d1: number,
        d2: number,
        JwCur: Float64Array,
      ) => {
        const r0 = 2 * m;
        const r1 = r0 + 1;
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
          // Enforce traction circles at BOTH interval endpoint headings h0 and h1 (which by convexity
          // also bounds hMid within ~0.3%, well inside Bordeaux's 0.95 drivetrain safety factor)
          // and wheel non-lift at hMid, h0, and h1 with no artificial load floor.
          const fx0 = fVec0[2 * m], fy0 = fVec0[2 * m + 1];
          const qRaw0 = 1.0 - cxM[m] * FxR0 - cyM[m] * FyR0;
          const qEff0 = qRaw0 > 0 ? qRaw0 : 0;
          const g0 = (fx0 * fx0 + fy0 * fy0) * invFTrac02 - qEff0 * qEff0;
          if (g0 > maxIneq) maxIneq = g0;
          const act0 = evalIneq(g0, muIneq[fBase + m]);
          obj += tmpVal;
          if (act0) {
            anyActive = true;
            if (assemble) {
              accumulateModuleCircle(
                m, fx0, fy0, invFTrac02,
                qRaw0 > 0 ? 2 * qEff0 * cxM[m] : 0,
                qRaw0 > 0 ? 2 * qEff0 * cyM[m] : 0,
                tmpD1, tmpD2, Jw0,
              );
            }
          }
          const fx1 = fVec1[2 * m], fy1 = fVec1[2 * m + 1];
          const qRaw1 = 1.0 - cxM[m] * FxR1 - cyM[m] * FyR1;
          const qEff1 = qRaw1 > 0 ? qRaw1 : 0;
          const g1 = (fx1 * fx1 + fy1 * fy1) * invFTrac02 - qEff1 * qEff1;
          if (g1 > maxIneq) maxIneq = g1;
          const act1 = evalIneq(g1, muIneq[offForce1 + 4 * k + m]);
          obj += tmpVal;
          if (act1) {
            anyActive = true;
            if (assemble) {
              accumulateModuleCircle(
                m, fx1, fy1, invFTrac02,
                qRaw1 > 0 ? 2 * qEff1 * cxM[m] : 0,
                qRaw1 > 0 ? 2 * qEff1 * cyM[m] : 0,
                tmpD1, tmpD2, Jw1,
              );
            }
          }

          const liftBase = offLift + 12 * k + 3 * m;
          const gLiftMid = cxM[m] * FxR + cyM[m] * FyR - 0.97;
          if (gLiftMid > maxIneq) maxIneq = gLiftMid;
          if (evalIneq(gLiftMid, muIneq[liftBase])) {
            anyActive = true;
            if (assemble) accumulateLift(m, tmpD1, tmpD2, Jw);
          }
          obj += tmpVal;
          const gLift0 = cxM[m] * FxR0 + cyM[m] * FyR0 - 0.97;
          if (gLift0 > maxIneq) maxIneq = gLift0;
          if (evalIneq(gLift0, muIneq[liftBase + 1])) {
            anyActive = true;
            if (assemble) accumulateLift(m, tmpD1, tmpD2, Jw0);
          }
          obj += tmpVal;
          const gLift1 = cxM[m] * FxR1 + cyM[m] * FyR1 - 0.97;
          if (gLift1 > maxIneq) maxIneq = gLift1;
          if (evalIneq(gLift1, muIneq[liftBase + 2])) {
            anyActive = true;
            if (assemble) accumulateLift(m, tmpD1, tmpD2, Jw1);
          }
          obj += tmpVal;
        } else {
          const fx = fVec[2 * m];
          const fy = fVec[2 * m + 1];
          const invF2 = isBordeaux ? invFTrac02 : invFMax2Base;
          const g = (fx * fx + fy * fy) * invF2 - 1.0;
          if (g > maxIneq) maxIneq = g;
          const act = evalIneq(g, muIneq[fBase + m]);
          obj += tmpVal;
          if (act) {
            anyActive = true;
            if (assemble) accumulateModuleCircle(m, fx, fy, invF2, 0, 0, tmpD1, tmpD2, Jw);
          }
        }
        if (isBordeaux && !hasElectrical) {
          if (hasLoadTransfer) {
            const mOff = offMotorCap + 8 * k + 2 * m;
            const gm0 = (fVec0[2 * m] ** 2 + fVec0[2 * m + 1] ** 2) * invFMotor2 - 1.0;
            if (gm0 > maxIneq) maxIneq = gm0;
            if (evalIneq(gm0, muIneq[mOff])) {
              anyActive = true;
              if (assemble) accumulateModuleCircle(m, fVec0[2 * m], fVec0[2 * m + 1], invFMotor2, 0, 0, tmpD1, tmpD2, Jw0);
            }
            obj += tmpVal;
            const gm1 = (fVec1[2 * m] ** 2 + fVec1[2 * m + 1] ** 2) * invFMotor2 - 1.0;
            if (gm1 > maxIneq) maxIneq = gm1;
            if (evalIneq(gm1, muIneq[mOff + 1])) {
              anyActive = true;
              if (assemble) accumulateModuleCircle(m, fVec1[2 * m], fVec1[2 * m + 1], invFMotor2, 0, 0, tmpD1, tmpD2, Jw1);
            }
            obj += tmpVal;
          } else {
            const fx = fVec[2 * m], fy = fVec[2 * m + 1];
            const gm = (fx * fx + fy * fy) * invFMotor2 - 1.0;
            if (gm > maxIneq) maxIneq = gm;
            if (evalIneq(gm, muIneq[offMotorCap + 4 * k + m])) {
              anyActive = true;
              if (assemble) accumulateModuleCircle(m, fx, fy, invFMotor2, 0, 0, tmpD1, tmpD2, Jw);
            }
            obj += tmpVal;
          }
        }
      }

      if (hasElectrical) {
        const isStop0 = Boolean(fixed[b0 + 3] && fixed[b0 + 4] && fixed[b0 + 5]);
        const isStop1 = Boolean(fixed[b1 + 3] && fixed[b1 + 4] && fixed[b1 + 5]);
        const vxR0 = c0 * vx0 + s0 * vy0, vyR0 = -s0 * vx0 + c0 * vy0;
        const vxR1 = c1 * vx1 + s1 * vy1, vyR1 = -s1 * vx1 + c1 * vy1;
        for (let e = 0; e < 2; e += 1) {
          const isStopE = e === 0 ? isStop0 : isStop1;
          const eOff = e === 0 ? 0 : 4;
          const cE = e === 0 ? c0 : c1;
          const sE = e === 0 ? s0 : s1;
          const vxRE = e === 0 ? vxR0 : vxR1;
          const vyRE = e === 0 ? vyR0 : vyR1;
          const wE = e === 0 ? w0 : w1;
          const fE = e === 0 ? fVec0 : fVec1;
          const JwE = e === 0 ? Jw0 : Jw1;
          for (let m = 0; m < 4; m += 1) {
            const elecBase = offElec + 24 * k + 12 * e + 3 * m;
            const fx = fE[2 * m], fy = fE[2 * m + 1];
            if (isStopE) {
              // At rest, drive motor supplies full contact force magnitude (drivetrainProjection.ts)
              const gs = (fx * fx + fy * fy) * invFMotorCapElec2 - 1.0;
              if (gs > maxIneq) maxIneq = gs;
              if (evalIneq(gs, muIneq[elecBase + 1])) {
                anyActive = true;
                if (assemble) accumulateModuleCircle(m, fx, fy, invFMotorCapElec2, 0, 0, tmpD1, tmpD2, JwE);
              }
              obj += tmpVal;
              continue;
            }
            const mvx = vxRE - wE * modRobot[m][1];
            const mvy = vyRE + wE * modRobot[m][0];
            const sp = Math.sqrt(mvx * mvx + mvy * mvy + 4e-4);
            const dx = mvx / sp;
            const dy = mvy / sp;
            const fRoll = fx * dx + fy * dy;
            const dfRollDmvx = (fx - fRoll * dx) / sp;
            const dfRollDmvy = (fy - fRoll * dy) / sp;

            // 1. Per-module rolling-direction back-EMF motoring line
            const gEmfM = fRoll / fStallLine + sp / rawFreeSpeed - 1.0;
            if (gEmfM > maxIneq) maxIneq = gEmfM;
            if (evalIneq(gEmfM, muIneq[elecBase])) {
              anyActive = true;
              if (assemble) {
                accumulateRolling(
                  m, eOff, cE, sE, vxRE, vyRE,
                  dx / fStallLine, dy / fStallLine,
                  dfRollDmvx / fStallLine + dx / rawFreeSpeed,
                  dfRollDmvy / fStallLine + dy / rawFreeSpeed,
                  tmpD1, tmpD2, JwE,
                );
              }
            }
            obj += tmpVal;

            // 2. Per-module rolling-direction motoring current cap
            const gMCap = fRoll / fMotorCapElec - 1.0;
            if (gMCap > maxIneq) maxIneq = gMCap;
            if (evalIneq(gMCap, muIneq[elecBase + 1])) {
              anyActive = true;
              if (assemble) {
                accumulateRolling(
                  m, eOff, cE, sE, vxRE, vyRE,
                  dx / fMotorCapElec, dy / fMotorCapElec,
                  dfRollDmvx / fMotorCapElec, dfRollDmvy / fMotorCapElec,
                  tmpD1, tmpD2, JwE,
                );
              }
            }
            obj += tmpVal;

            // 3. Per-module rolling-direction braking current cap
            const gBCap = -fRoll / fBrakeCapElec - 1.0;
            if (gBCap > maxIneq) maxIneq = gBCap;
            if (evalIneq(gBCap, muIneq[elecBase + 2])) {
              anyActive = true;
              if (assemble) {
                accumulateRolling(
                  m, eOff, cE, sE, vxRE, vyRE,
                  -dx / fBrakeCapElec, -dy / fBrakeCapElec,
                  -dfRollDmvx / fBrakeCapElec, -dfRollDmvy / fBrakeCapElec,
                  tmpD1, tmpD2, JwE,
                );
              }
            }
            obj += tmpVal;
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
        if (anyActive) {
          condense5x5(Hzz, gz, Hzu, v0Tmp, vTmp);
        } else {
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
            if (a < 8) gX[uIdx[a]] += ga;
            else gT[s] += ga;

            for (let b = 0; b <= a; b += 1) {
              if (b < 8 && fixed[uIdx[b]]) continue;
              let hab = Huu[a * 9 + b];
              for (let p = 0; p < 5; p += 1) hab -= Hzu[p * 9 + a] * vTmp[p * 9 + b];
              if (a < 8 && b < 8) {
                const ia = uIdx[a], ib = uIdx[b];
                const row = ia >= ib ? ia : ib;
                const col = ia >= ib ? ib : ia;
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

      if (isBordeaux) {
        const v0 = Math.sqrt(vx0 * vx0 + vy0 * vy0 + 1e-4);
        const v1 = Math.sqrt(vx1 * vx1 + vy1 * vy1 + 1e-4);
        const dv = v1 - v0;
        const sm = Math.sqrt(dv * dv + 1e-4);
        const vHi = 0.5 * (v0 + v1 + sm);
        const aTan = dv * invDt;
        const gEmf = aTan / aMotorChassis + vHi / rawFreeSpeed - 1.0;
        if (gEmf > maxIneq) maxIneq = gEmf;
        const actEmf = evalIneq(gEmf, muIneq[offEmf + k]);
        obj += tmpVal;
        if (actEmf && assemble) {
          const dVHiDv0 = 0.5 * (1 - dv / sm);
          const dVHiDv1 = 0.5 * (1 + dv / sm);
          const dgDv0 = -invDt / aMotorChassis + dVHiDv0 / rawFreeSpeed;
          const dgDv1 = invDt / aMotorChassis + dVHiDv1 / rawFreeSpeed;
          addGradHess(
            [b0 + 3, b0 + 4, b1 + 3, b1 + 4],
            [dgDv0 * (vx0 / v0), dgDv0 * (vy0 / v0), dgDv1 * (vx1 / v1), dgDv1 * (vy1 / v1)],
            s,
            -aTan / (aMotorChassis * Ts),
            tmpD1,
            tmpD2,
          );
        }
      }

      if (aLim) {
        const g = (ax * ax + ay * ay) * invALim2 - 1.0;
        if (g > maxIneq) maxIneq = g;
        const act = evalIneq(g, muIneq[offALim + k]);
        obj += tmpVal;
        if (act && assemble) {
          const cAx = 2 * ax * invALim2;
          const cAy = 2 * ay * invALim2;
          addGradHess([b0 + 3, b0 + 4, b1 + 3, b1 + 4], [-cAx * invDt, -cAy * invDt, cAx * invDt, cAy * invDt], s, -(cAx * ax + cAy * ay) * invTs, tmpD1, tmpD2);
        }
      }
      if (alphaLim) {
        const g = alpha * alpha * invAlphaLim2 - 1.0;
        if (g > maxIneq) maxIneq = g;
        const act = evalIneq(g, muIneq[offAlphaLim + k]);
        obj += tmpVal;
        if (act && assemble) {
          const cAl = 2 * alpha * invAlphaLim2;
          addGradHess([b0 + 5, b1 + 5], [-cAl * invDt, cAl * invDt], s, -cAl * alpha * invTs, tmpD1, tmpD2);
        }
      }
    }

    for (let k = 0; k < nNodes; k += 1) {
      const b = 6 * k;
      const h = curX[b + 2], vx = curX[b + 3], vy = curX[b + 4], w = curX[b + 5];
      const co = Math.cos(h), sn = Math.sin(h);
      const vxR = co * vx + sn * vy;
      const vyR = -sn * vx + co * vy;
      for (let m = 0; m < 4; m += 1) {
        const mx = modRobot[m][0], my = modRobot[m][1];
        const mvx = vxR - w * my;
        const mvy = vyR + w * mx;
        const g = (mvx * mvx + mvy * mvy) * invVMax2 - 1.0;
        if (g > maxIneq) maxIneq = g;
        const act = evalIneq(g, muIneq[offMod + 4 * k + m]);
        obj += tmpVal;
        if (act && assemble) {
          const f2 = 2 * invVMax2;
          addGradHess([b + 2, b + 3, b + 4, b + 5], [
            f2 * (mvx * vyR - mvy * vxR),
            f2 * (mvx * co - mvy * sn),
            f2 * (mvx * sn + mvy * co),
            f2 * (-mvx * my + mvy * mx),
          ], -1, 0, tmpD1, tmpD2);
        }
      }
      if (vLim) {
        const g = (vx * vx + vy * vy) * invVLim2 - 1.0;
        if (g > maxIneq) maxIneq = g;
        const act = evalIneq(g, muIneq[offVLim + k]);
        obj += tmpVal;
        if (act && assemble) addGradHess([b + 3, b + 4], [2 * vx * invVLim2, 2 * vy * invVLim2], -1, 0, tmpD1, tmpD2);
      }
      if (wLim) {
        const g = w * w * invWLim2 - 1.0;
        if (g > maxIneq) maxIneq = g;
        const act = evalIneq(g, muIneq[offWLim + k]);
        obj += tmpVal;
        if (act && assemble) addGradHess([b + 5], [2 * w * invWLim2], -1, 0, tmpD1, tmpD2);
      }
    }

    for (let idx = 0; idx < nodePointCons.length; idx += 1) {
      const pc = nodePointCons[idx];
      const b = 6 * pc.k;
      const co = Math.cos(curX[b + 2]), sn = Math.sin(curX[b + 2]);
      const rwx = co * pc.rx - sn * pc.ry;
      const rwy = sn * pc.rx + co * pc.ry;
      const ex = curX[b] + rwx - pc.fx;
      const ey = curX[b + 1] + rwy - pc.fy;
      const g = (ex * ex + ey * ey) * pc.invR2 - 1.0;
      if (g > maxIneq) maxIneq = g;
      const act = evalIneq(g, muIneq[offNodePC + idx]);
      obj += tmpVal;
      if (act && assemble) {
        const f2 = 2 * pc.invR2;
        addGradHess([b, b + 1, b + 2], [f2 * ex, f2 * ey, f2 * (-ex * rwy + ey * rwx)], -1, 0, tmpD1, tmpD2);
      }
    }
    for (let idx = 0; idx < midPointCons.length; idx += 1) {
      const pc = midPointCons[idx];
      const b0 = 6 * pc.k;
      const b1 = 6 * (pc.k + 1);
      const hm = 0.5 * (curX[b0 + 2] + curX[b1 + 2]);
      const co = Math.cos(hm), sn = Math.sin(hm);
      const rwx = co * pc.rx - sn * pc.ry;
      const rwy = sn * pc.rx + co * pc.ry;
      const ex = 0.5 * (curX[b0] + curX[b1]) + rwx - pc.fx;
      const ey = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + rwy - pc.fy;
      const g = (ex * ex + ey * ey) * pc.invR2 - 1.0;
      if (g > maxIneq) maxIneq = g;
      const act = evalIneq(g, muIneq[offMidPC + idx]);
      obj += tmpVal;
      if (act && assemble) {
        const f1 = pc.invR2;
        const gXv = f1 * ex, gYv = f1 * ey, gHv = f1 * (-ex * rwy + ey * rwx);
        addGradHess([b0, b0 + 1, b0 + 2, b1, b1 + 1, b1 + 2], [gXv, gYv, gHv, gXv, gYv, gHv], -1, 0, tmpD1, tmpD2);
      }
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

  const updMu = (oldMu: number, g: number, muFloor: number) => {
    const next = g <= 0
      ? oldMu * Math.exp(Math.max(-28, rhoIneq * g))
      : oldMu + (oldMu * rhoIneq + rhoQuad) * g;
    return Math.min(1e4, Math.max(muFloor, next));
  };

  const updateMultipliers = (curX: Float64Array, curT: Float64Array, curZ: Float64Array, muFloor: number) => {
    for (let k = 0; k < N; k += 1) {
      const s = segOf[k];
      const dt = curT[s] / intervals[s];
      const invDt = 1 / dt;
      const b0 = 6 * k;
      const b1 = 6 * (k + 1);
      const vxAvg = 0.5 * (curX[b0 + 3] + curX[b1 + 3]);
      const vyAvg = 0.5 * (curX[b0 + 4] + curX[b1 + 4]);
      const wAvg = 0.5 * (curX[b0 + 5] + curX[b1 + 5]);
      lamEq[3 * k] += rhoEq * ((curX[b1] - curX[b0]) - vxAvg * dt);
      lamEq[3 * k + 1] += rhoEq * ((curX[b1 + 1] - curX[b0 + 1]) - vyAvg * dt);
      lamEq[3 * k + 2] += rhoEq * ((curX[b1 + 2] - curX[b0 + 2]) - wAvg * dt);

      const ax = (curX[b1 + 3] - curX[b0 + 3]) * invDt;
      const ay = (curX[b1 + 4] - curX[b0 + 4]) * invDt;
      const alpha = (curX[b1 + 5] - curX[b0 + 5]) * invDt;
      const h0 = curX[b0 + 2], h1 = curX[b1 + 2];
      const hMid = 0.5 * (h0 + h1);
      const co = Math.cos(hMid), sn = Math.sin(hMid);
      const FxR = mass * (co * ax + sn * ay);
      const FyR = mass * (-sn * ax + co * ay);
      const tau = moi * alpha;
      const zOff = 5 * k;
      const z0 = curZ[zOff], z1 = curZ[zOff + 1], z2 = curZ[zOff + 2], z3 = curZ[zOff + 3], z4 = curZ[zOff + 4];
      const needEndpoints = hasLoadTransfer || hasElectrical;
      const c0 = needEndpoints ? Math.cos(h0) : 0;
      const s0 = needEndpoints ? Math.sin(h0) : 0;
      const c1 = needEndpoints ? Math.cos(h1) : 0;
      const s1 = needEndpoints ? Math.sin(h1) : 0;
      const FxR0 = needEndpoints ? mass * (c0 * ax + s0 * ay) : 0;
      const FyR0 = needEndpoints ? mass * (-s0 * ax + c0 * ay) : 0;
      const FxR1 = needEndpoints ? mass * (c1 * ax + s1 * ay) : 0;
      const FyR1 = needEndpoints ? mass * (-s1 * ax + c1 * ay) : 0;
      for (let m = 0; m < 4; m += 1) {
        const r0 = 2 * m, r1 = r0 + 1;
        const nTerm0 = nFlat[r0 * 5] * z0 + nFlat[r0 * 5 + 1] * z1 + nFlat[r0 * 5 + 2] * z2 + nFlat[r0 * 5 + 3] * z3 + nFlat[r0 * 5 + 4] * z4;
        const nTerm1 = nFlat[r1 * 5] * z0 + nFlat[r1 * 5 + 1] * z1 + nFlat[r1 * 5 + 2] * z2 + nFlat[r1 * 5 + 3] * z3 + nFlat[r1 * 5 + 4] * z4;
        const fx = bpFlat[r0 * 3] * FxR + bpFlat[r0 * 3 + 1] * FyR + bpFlat[r0 * 3 + 2] * tau + nTerm0;
        const fy = bpFlat[r1 * 3] * FxR + bpFlat[r1 * 3 + 1] * FyR + bpFlat[r1 * 3 + 2] * tau + nTerm1;
        const fx0 = needEndpoints ? bpFlat[r0 * 3] * FxR0 + bpFlat[r0 * 3 + 1] * FyR0 + bpFlat[r0 * 3 + 2] * tau + nTerm0 : 0;
        const fy0 = needEndpoints ? bpFlat[r1 * 3] * FxR0 + bpFlat[r1 * 3 + 1] * FyR0 + bpFlat[r1 * 3 + 2] * tau + nTerm1 : 0;
        const fx1 = needEndpoints ? bpFlat[r0 * 3] * FxR1 + bpFlat[r0 * 3 + 1] * FyR1 + bpFlat[r0 * 3 + 2] * tau + nTerm0 : 0;
        const fy1 = needEndpoints ? bpFlat[r1 * 3] * FxR1 + bpFlat[r1 * 3 + 1] * FyR1 + bpFlat[r1 * 3 + 2] * tau + nTerm1 : 0;
        if (hasLoadTransfer) {
          const qRaw0 = 1.0 - cxM[m] * FxR0 - cyM[m] * FyR0;
          const qEff0 = qRaw0 > 0 ? qRaw0 : 0;
          muIneq[offForce + 4 * k + m] = updMu(muIneq[offForce + 4 * k + m], (fx0 * fx0 + fy0 * fy0) * invFTrac02 - qEff0 * qEff0, muFloor);
          const qRaw1 = 1.0 - cxM[m] * FxR1 - cyM[m] * FyR1;
          const qEff1 = qRaw1 > 0 ? qRaw1 : 0;
          muIneq[offForce1 + 4 * k + m] = updMu(muIneq[offForce1 + 4 * k + m], (fx1 * fx1 + fy1 * fy1) * invFTrac02 - qEff1 * qEff1, muFloor);
          const liftBase = offLift + 12 * k + 3 * m;
          muIneq[liftBase] = updMu(muIneq[liftBase], cxM[m] * FxR + cyM[m] * FyR - 0.97, muFloor);
          muIneq[liftBase + 1] = updMu(muIneq[liftBase + 1], cxM[m] * FxR0 + cyM[m] * FyR0 - 0.97, muFloor);
          muIneq[liftBase + 2] = updMu(muIneq[liftBase + 2], cxM[m] * FxR1 + cyM[m] * FyR1 - 0.97, muFloor);
        } else {
          const invF2 = isBordeaux ? invFTrac02 : invFMax2Base;
          muIneq[offForce + 4 * k + m] = updMu(muIneq[offForce + 4 * k + m], (fx * fx + fy * fy) * invF2 - 1.0, muFloor);
        }
        if (isBordeaux && !hasElectrical) {
          if (hasLoadTransfer) {
            const mOff = offMotorCap + 8 * k + 2 * m;
            muIneq[mOff] = updMu(muIneq[mOff], (fx0 * fx0 + fy0 * fy0) * invFMotor2 - 1.0, muFloor);
            muIneq[mOff + 1] = updMu(muIneq[mOff + 1], (fx1 * fx1 + fy1 * fy1) * invFMotor2 - 1.0, muFloor);
          } else {
            muIneq[offMotorCap + 4 * k + m] = updMu(muIneq[offMotorCap + 4 * k + m], (fx * fx + fy * fy) * invFMotor2 - 1.0, muFloor);
          }
        }
        if (hasElectrical) {
          const isStop0 = Boolean(fixed[b0 + 3] && fixed[b0 + 4] && fixed[b0 + 5]);
          const isStop1 = Boolean(fixed[b1 + 3] && fixed[b1 + 4] && fixed[b1 + 5]);
          const vxR0 = c0 * curX[b0 + 3] + s0 * curX[b0 + 4], vyR0 = -s0 * curX[b0 + 3] + c0 * curX[b0 + 4];
          const vxR1 = c1 * curX[b1 + 3] + s1 * curX[b1 + 4], vyR1 = -s1 * curX[b1 + 3] + c1 * curX[b1 + 4];
          for (let e = 0; e < 2; e += 1) {
            const elecBase = offElec + 24 * k + 12 * e + 3 * m;
            const fxE = e === 0 ? fx0 : fx1;
            const fyE = e === 0 ? fy0 : fy1;
            if (e === 0 ? isStop0 : isStop1) {
              muIneq[elecBase + 1] = updMu(muIneq[elecBase + 1], (fxE * fxE + fyE * fyE) * invFMotorCapElec2 - 1.0, muFloor);
              continue;
            }
            const vxRE = e === 0 ? vxR0 : vxR1;
            const vyRE = e === 0 ? vyR0 : vyR1;
            const wE = e === 0 ? curX[b0 + 5] : curX[b1 + 5];
            const mvx = vxRE - wE * modRobot[m][1];
            const mvy = vyRE + wE * modRobot[m][0];
            const sp = Math.sqrt(mvx * mvx + mvy * mvy + 4e-4);
            const fRoll = (fxE * mvx + fyE * mvy) / sp;
            muIneq[elecBase] = updMu(muIneq[elecBase], fRoll / fStallLine + sp / rawFreeSpeed - 1.0, muFloor);
            muIneq[elecBase + 1] = updMu(muIneq[elecBase + 1], fRoll / fMotorCapElec - 1.0, muFloor);
            muIneq[elecBase + 2] = updMu(muIneq[elecBase + 2], -fRoll / fBrakeCapElec - 1.0, muFloor);
          }
        }
      }
      if (isBordeaux) {
        const v0 = Math.sqrt(curX[b0 + 3] ** 2 + curX[b0 + 4] ** 2 + 1e-4);
        const v1 = Math.sqrt(curX[b1 + 3] ** 2 + curX[b1 + 4] ** 2 + 1e-4);
        const dv = v1 - v0;
        const vHi = 0.5 * (v0 + v1 + Math.sqrt(dv * dv + 1e-4));
        muIneq[offEmf + k] = updMu(muIneq[offEmf + k], (dv * invDt) / aMotorChassis + vHi / rawFreeSpeed - 1.0, muFloor);
      }
      if (aLim) muIneq[offALim + k] = updMu(muIneq[offALim + k], (ax * ax + ay * ay) * invALim2 - 1.0, muFloor);
      if (alphaLim) muIneq[offAlphaLim + k] = updMu(muIneq[offAlphaLim + k], alpha * alpha * invAlphaLim2 - 1.0, muFloor);
    }
    for (let k = 0; k < nNodes; k += 1) {
      const b = 6 * k;
      const co = Math.cos(curX[b + 2]), sn = Math.sin(curX[b + 2]);
      const vxR = co * curX[b + 3] + sn * curX[b + 4];
      const vyR = -sn * curX[b + 3] + co * curX[b + 4];
      const w = curX[b + 5];
      for (let m = 0; m < 4; m += 1) {
        const mvx = vxR - w * modRobot[m][1];
        const mvy = vyR + w * modRobot[m][0];
        muIneq[offMod + 4 * k + m] = updMu(muIneq[offMod + 4 * k + m], (mvx * mvx + mvy * mvy) * invVMax2 - 1.0, muFloor);
      }
      if (vLim) muIneq[offVLim + k] = updMu(muIneq[offVLim + k], (curX[b + 3] ** 2 + curX[b + 4] ** 2) * invVLim2 - 1.0, muFloor);
      if (wLim) muIneq[offWLim + k] = updMu(muIneq[offWLim + k], w * w * invWLim2 - 1.0, muFloor);
    }
    for (let idx = 0; idx < nodePointCons.length; idx += 1) {
      const pc = nodePointCons[idx];
      const b = 6 * pc.k;
      const co = Math.cos(curX[b + 2]), sn = Math.sin(curX[b + 2]);
      const ex = curX[b] + co * pc.rx - sn * pc.ry - pc.fx;
      const ey = curX[b + 1] + sn * pc.rx + co * pc.ry - pc.fy;
      muIneq[offNodePC + idx] = updMu(muIneq[offNodePC + idx], (ex * ex + ey * ey) * pc.invR2 - 1.0, muFloor);
    }
    for (let idx = 0; idx < midPointCons.length; idx += 1) {
      const pc = midPointCons[idx];
      const b0 = 6 * pc.k;
      const b1 = 6 * (pc.k + 1);
      const hm = 0.5 * (curX[b0 + 2] + curX[b1 + 2]);
      const co = Math.cos(hm), sn = Math.sin(hm);
      const ex = 0.5 * (curX[b0] + curX[b1]) + co * pc.rx - sn * pc.ry - pc.fx;
      const ey = 0.5 * (curX[b0 + 1] + curX[b1 + 1]) + sn * pc.rx + co * pc.ry - pc.fy;
      muIneq[offMidPC + idx] = updMu(muIneq[offMidPC + idx], (ex * ex + ey * ey) * pc.invR2 - 1.0, muFloor);
    }
  };

  const trialX = new Float64Array(nX);
  const trialT = new Float64Array(segCount);
  const trialZ = new Float64Array(nZ);
  const dZ = new Float64Array(nZ);
  const negGX = new Float64Array(nX);
  const negGT = new Float64Array(segCount);
  let totalNewton = 0;
  let lastViol = { maxEq: Infinity, maxIneq: Infinity };

  for (let outer = 0; outer < 10; outer += 1) {
    let damp = outer === 0 ? 1e-2 : 1e-4;
    for (let inner = 0; inner < 14; inner += 1) {
      const cur = evalAL(X, T, Z, true);
      lastViol = cur;
      let gNorm = 0;
      for (let i = 0; i < nX; i += 1) {
        negGX[i] = -gX[i];
        gNorm = Math.max(gNorm, Math.abs(gX[i]));
      }
      for (let s = 0; s < segCount; s += 1) {
        negGT[s] = -gT[s];
        gNorm = Math.max(gNorm, Math.abs(gT[s]));
      }
      for (let i = 0; i < nZ; i += 1) gNorm = Math.max(gNorm, Math.abs(savedGz[i]));
      if (gNorm < (outer < 4 ? 1e-2 : 1e-3)) break;

      let step: { dx: Float64Array; dT: Float64Array } | null = null;
      for (let tries = 0; tries < 8; tries += 1) {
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
        const s = segOf[k];
        const b0 = 6 * k;
        const b1 = 6 * (k + 1);
        const du0 = step.dx[b0 + 2], du1 = step.dx[b0 + 3], du2 = step.dx[b0 + 4], du3 = step.dx[b0 + 5];
        const du4 = step.dx[b1 + 2], du5 = step.dx[b1 + 3], du6 = step.dx[b1 + 4], du7 = step.dx[b1 + 5];
        const du8 = step.dT[s];
        const vOff = 45 * k;
        const zOff = 5 * k;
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
        if (T[s] + alpha * step.dT[s] < 0.03) alpha = Math.min(alpha, (0.8 * (0.03 - T[s])) / step.dT[s]);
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

  const samples: JointTrajectorySample[] = [];
  let tAcc = 0;
  for (let k = 0; k < nNodes; k += 1) {
    const b = 6 * k;
    samples.push({
      t: tAcc,
      x: X[b],
      y: X[b + 1],
      h: X[b + 2],
      vx: X[b + 3],
      vy: X[b + 4],
      omega: X[b + 5],
    });
    if (k < N) tAcc += T[segOf[k]] / intervals[segOf[k]];
  }
  const ok = Number.isFinite(tAcc) && tAcc > 0 && lastViol.maxEq < 2e-3 && lastViol.maxIneq < 0.015;
  return {
    ok,
    reason: ok ? undefined : `Joint prototype did not converge within tolerance (eq=${lastViol.maxEq.toExponential(2)}, ineq=${lastViol.maxIneq.toExponential(2)}).`,
    physicsMode,
    totalTimeS: tAcc,
    solveMs: performance.now() - tStart,
    newtonIters: totalNewton,
    maxKinematicResidual: lastViol.maxEq,
    maxConstraintViolation: lastViol.maxIneq,
    samples,
    bordeauxSamples: toBordeauxSamples(samples),
    waypointSampleIndices: wpNode,
  };
}
