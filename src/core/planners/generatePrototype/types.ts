import type { PathDoc, RobotConfig, TrajectorySample } from "../../types";

export type GeneratePhysicsMode = "bordeaux" | "matched-choreo";
export type GenerateFollowabilityProfile = "balanced" | "fast" | "smooth";
export type GenerateCurveSmoothing = "legacy" | "bounded-g2";

export interface GeneratePointRule {
  kind: "keepPartNearPoint";
  /** Robot-local offset of the part (+X forward, +Y left), meters. */
  partOffsetM: { x: number; y: number };
  /** Target point on the field, meters. */
  targetM: { x: number; y: number };
  /** Maximum allowed continuous distance from the part to targetM, meters (0 = exact spot). */
  maxRadiusM: number;
  /** Inclusive start waypoint index. */
  startWaypoint: number;
  /** Inclusive end waypoint index. Omit or set equal to startWaypoint for a single-waypoint rule. */
  endWaypoint?: number;
  label?: string;
}

export interface GenerateAimRule {
  kind: "aimPartAtPoint";
  /** Optional robot-local offset of the aiming part (+X forward, +Y left). Defaults to robot center (0, 0). */
  partOffsetM?: { x: number; y: number };
  /** Mounting yaw of the aiming axis relative to robot +X, radians. Defaults to 0 (robot front). */
  yawOffsetRad?: number;
  /** Field target point to aim at, meters. */
  targetM: { x: number; y: number };
  /** Allowed aim error half-band, radians. Defaults to 2 degrees. */
  toleranceRad?: number;
  /** Inclusive start waypoint index. */
  startWaypoint: number;
  /** Inclusive end waypoint index (must be > startWaypoint for a stretch rule, or equal for a waypoint rule). */
  endWaypoint: number;
  label?: string;
}

export type GenerateRule = GeneratePointRule | GenerateAimRule;

export interface GenerateShapeConfig {
  /**
   * Maximum allowed continuous distance from the drawn curve, meters.
   * - `0`: exact drawn curve
   * - `> 0`: stay within this distance of the drawn curve along the whole stretch
   * - `null` or `Infinity`: free shape between waypoints
   * Defaults to `0.10` (10 cm).
   */
  maxDeviationM: number | null;
  /** Optional per-stretch overrides keyed by segment index `0..waypoints.length-2`. */
  segmentMaxDeviationM?: Record<number, number | null>;
}

export interface GenerateObstacleBox {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  name: string;
  tooTall?: boolean;
}

export interface GenerateObstacleConfig {
  /** Enable REBUILT 2026 field walls, solid obstacles, and height-gated trenches. Defaults to true in bordeaux mode. */
  enabled?: boolean;
  /** Extra minimum clearance outside robot footprint and obstacles, meters. Defaults to 0.01 m. */
  clearanceMarginM?: number;
  /** Optional additional rectangular keep-out zones for tests or user zones. */
  extraBoxes?: GenerateObstacleBox[];
}

export interface GenerateFollowabilityOverrides {
  /** Dimensionless lateral-acceleration utilization threshold u0 in [0, 1]. */
  latEdgeThresh?: number;
  /** Integral weight on sustained excess lateral utilization. */
  latEdgeWeight?: number;
  /** Scale-invariant jerk weight c_J (seconds^2 under dimensionless a/a_scale normalization). */
  jerkWeight?: number;
  /** Optional static traction force multiplier (default 1.0). */
  tractionScale?: number;
  /**
   * When true (default in balanced Bordeaux mode), if the user's drawn curve is feasible and collision-free
   * under planPath and the soft followability terms make T_gen > T_normal, run one warm-started polish with
   * reduced soft regularization weights (never loosening any physical, shape, obstacle, or rule constraint).
   */
  noSlowerThanNormalGuard?: boolean;
}

export interface MatchedChoreoOverrides {
  maxSpeedMps?: number;
  maxWheelForceN?: number;
}

export interface GeneratePrototypeOptions {
  physicsMode?: GeneratePhysicsMode;
  shape?: GenerateShapeConfig;
  followability?: GenerateFollowabilityProfile;
  followabilityOverrides?: GenerateFollowabilityOverrides;
  rules?: GenerateRule[];
  obstacles?: GenerateObstacleConfig;
  /** Base collocation intervals per segment (auto-adjusted for long/curved legs if omitted). */
  intervalsPerSegment?: number;
  /** Whether to enforce path.ranges speed/accel/angular zones. Defaults to true. */
  respectRanges?: boolean;
  /** Optional overrides for matched-choreo parity benchmarks. */
  matchedChoreo?: MatchedChoreoOverrides;
  /**
   * Waypoint indices whose XY position is allowed to move freely (for example, when constrained solely by a
   * keepPartNearPoint rule such as a swivel without locking the chassis center).
   */
  freeWaypointPositions?: number[];
  /**
   * Reference-curve joint smoothing mode for sampling the drawn curve.
   * - "legacy" (default): Bordeaux's exact current geometry.sample() (preserves saved paths bit-for-bit).
   * - "bounded-g2": h^2-weighted G2 joint curvature + 0.08*L per-span lift cap + continuous guard.
   */
  curveSmoothing?: GenerateCurveSmoothing;
}

export interface GenerateSample {
  t: number;
  x: number;
  y: number;
  h: number;
  vx: number;
  vy: number;
  omega: number;
}

export interface GenerateCurveDeviation {
  /** Certified continuous upper bound on distance from generated trajectory to drawn curve, meters. */
  maxFwdM: number;
  /** Certified continuous upper bound on distance from drawn curve to generated trajectory, meters. */
  maxRevM: number;
  /** Bidirectional Hausdorff upper bound between generated trajectory and drawn curve, meters. */
  maxBidirM: number;
  /** Certified continuous Fréchet distance upper bound (monotone ordered correspondence), meters. */
  maxFrechetM: number;
  /** Per-segment certified continuous upper bound (forward), meters. */
  perSegmentFwdM: number[];
  /** Per-segment observed continuous lower bound (forward), meters. */
  perSegmentFwdLowerM: number[];
  /** Per-segment certified continuous upper bound (reverse: drawn curve -> generated), meters. */
  perSegmentRevM: number[];
  /** Per-segment certified continuous Fréchet distance upper bound (monotone ordered correspondence), meters. */
  perSegmentFrechetM: number[];
  /** Per-segment rigorous Peano/Bernstein spline-to-polyline approximation error bound, meters. */
  perSegmentEpsCurveM: number[];
  /** Per-segment flag: true if adaptive subdivision hit budget without resolving the bound. */
  perSegmentInconclusive: boolean[];
}

export type GenerateFailureKind =
  | "unsupported"
  | "infeasible-waypoint"
  | "infeasible-shape-obstacle"
  | "infeasible-rules"
  | "inconclusive"
  | "non-convergent"
  | "validation-failed";

export interface GeneratePrototypeResult {
  ok: boolean;
  reason?: string;
  failureKind?: GenerateFailureKind;
  conflictObstacle?: string;
  conflictSegment?: number;
  physicsMode: GeneratePhysicsMode;
  followability: GenerateFollowabilityProfile;
  totalTimeS: number;
  solveMs: number;
  newtonIters: number;
  maxKinematicResidual: number;
  maxConstraintViolation: number;
  curveDeviation: GenerateCurveDeviation;
  /** Certified continuous 1-Lipschitz upper bound on error (meters) for each keepPartNearPoint rule. */
  partRuleMaxDistM: number[];
  /** Certified continuous aim error upper bound (degrees) outside true over-point spans for each aim/lookAt rule. */
  aimRuleMaxErrDeg: number[];
  bordeauxValidation: {
    valid: boolean;
    violationCount: number;
    kinds: string[];
  };
  /** Explicit full-contact wheel load check (minimum wheel load fraction across trajectory). */
  minWheelLoadFrac: number;
  /** Explicit shared-bus predictBus electrical check (true if no electrical model or all intervals valid). */
  electricalValid: boolean;
  electricalEvaluated: boolean;
  /** Whether Bordeaux's actual buildModuleForces export allocation also clears predictBus & traction checks. */
  exportedForcesValid: boolean;
  routeSafetyValid: boolean;
  routeSafetyMessage?: string;
  subdivisionValid: boolean;
  subdivisionError?: string;
  usedNoSlowerGuard: boolean;
  samples: GenerateSample[];
  bordeauxSamples: TrajectorySample[];
  waypointSampleIndices: number[];
  solvedRollingForces: [number, number, number, number][];
  exportedModuleForces: [number, number, number, number][];
}

export interface GeneratePrototypeInput {
  path: PathDoc;
  robot: RobotConfig;
  options?: GeneratePrototypeOptions;
}
