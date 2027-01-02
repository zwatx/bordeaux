import type {
  BdxMarker,
  ControlPoint,
  FieldReference,
  PathDoc,
  PlannerResult,
  PlannerStationaryAction,
  RobotConfig,
  TrajectorySample,
  ValidationIssue,
} from "../../types";

export type GeneratePhysicsMode = "bordeaux" | "matched-choreo";
export type GenerateDrivingStyle = "auto" | "balanced" | "fast" | "smooth";
export type GenerateResolvedDrivingStyle = "balanced" | "fast" | "smooth";
export type GenerateCurveSmoothing = "legacy" | "bounded-g2";

/**
 * Optional hard lane rule keeping the robot center continuously within `maxDistanceM` of:
 * - `"drawn"`: Bordeaux's drawn curve on `startWaypoint -> endWaypoint` (`>= 0.005 m` on curves;
 *   literal `0` supported only on exact straight segments).
 * - `"chord"`: Choreo's infinite strip parallel to the directed line from `startWaypoint` to
 *   `endWaypoint` (supports `maxDistanceM === 0`; rejects coincident endpoints `< 1e-6 m`).
 */
export interface StayInLaneRule {
  kind: "stayInLane";
  reference: "drawn" | "chord";
  maxDistanceM: number;
  startWaypoint: number;
  endWaypoint: number;
  label?: string;
}

export type KeepInRegionShape =
  | {
      kind: "circle";
      centerM: ControlPoint;
      radiusM: number;
    }
  | {
      kind: "rect";
      xMin: number;
      xMax: number;
      yMin: number;
      yMax: number;
    };

/**
 * Optional hard region rule keeping the robot's entire rotated bumper footprint continuously
 * inside a circular or rectangular field region at a waypoint or across a stretch.
 * Soft drawing preference remains active inside `KeepInRegion` unless a `StayInLane` or
 * `KeepPartNearPoint` rule also covers that stretch.
 */
export interface KeepInRegionRule {
  kind: "keepInRegion";
  shape: KeepInRegionShape;
  startWaypoint: number;
  endWaypoint?: number;
  label?: string;
}

export interface KeepPartNearPointRule {
  kind: "keepPartNearPoint";
  /** Robot-local offset of the part (+X forward, +Y left), meters. */
  partOffsetM: ControlPoint;
  /** Target point on the field, meters. */
  targetM: ControlPoint;
  /** Maximum allowed continuous distance from the part to targetM, meters (0 = exact spot). */
  maxRadiusM: number;
  /** Inclusive start waypoint index. */
  startWaypoint: number;
  /**
   * Inclusive end waypoint index. Omit or set equal to `startWaypoint` for a single-waypoint rule.
   * Single-waypoint rules certify the exported arrival pose and any pure stationary `wait` hold;
   * subsequent `turnInPlace` or `jiggle` actions intentionally move away from the arrival pose
   * (use `KeepInRegion` to bound the full footprint through all stationary actions).
   */
  endWaypoint?: number;
  label?: string;
}

export interface AimPartAtPointRule {
  kind: "aimPartAtPoint";
  /** Optional robot-local offset of the aiming part (+X forward, +Y left). Defaults to robot center (0, 0). */
  partOffsetM?: ControlPoint;
  /** Mounting yaw of the aiming axis relative to robot +X, radians. Defaults to 0 (robot front). */
  yawOffsetRad?: number;
  /** Field target point to aim at, meters. */
  targetM: ControlPoint;
  /** Allowed aim error half-band, radians. Defaults to 2 degrees. */
  toleranceRad?: number;
  /** Inclusive start waypoint index. */
  startWaypoint: number;
  /**
   * Inclusive end waypoint index. When equal to `startWaypoint`, certifies the exported arrival
   * pose and any pure stationary `wait` hold (before any subsequent `turnInPlace` or `jiggle`).
   */
  endWaypoint: number;
  label?: string;
}

export type GenerateRule =
  | StayInLaneRule
  | KeepInRegionRule
  | KeepPartNearPointRule
  | AimPartAtPointRule;

export interface GenerateSoftGuideOptions {
  /** Enable scale-invariant pseudo-Huber soft drawing preference on uncorridored stretches. Defaults to true in bordeaux mode. */
  enabled?: boolean;
  /** Dimensionless pseudo-Huber weight `w` (default `16.0`). */
  weight?: number;
  /** Dimensionless pseudo-Huber transition scale `delta` (default `0.08`; `Infinity` for pure quadratic). */
  huberDelta?: number;
  /** Scale normalization mode: `"blend"` (`0.70*L_eff + 0.30*L_path/sqrt(S)`, default) or `"leg"` (`L_eff`). */
  scaleMode?: "blend" | "leg";
  /** Disable soft drawing preference on stretches spanned by a `KeepPartNearPoint` stretch rule. Defaults to true. */
  skipPointRule?: boolean;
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

export interface GenerateDrivingStyleOverrides {
  /** Dimensionless lateral-acceleration utilization threshold u0 in [0, 1]. */
  latEdgeThresh?: number;
  /** Integral weight on sustained excess lateral utilization. */
  latEdgeWeight?: number;
  /** Scale-invariant jerk weight c_J (seconds^2 under dimensionless a/a_scale normalization). */
  jerkWeight?: number;
  /** Optional static traction force multiplier (default 1.0). */
  tractionScale?: number;
  /**
   * When true (default in balanced Bordeaux mode), if the user's drawn curve is fully qualified
   * under planPath (passing all limits, rules, obstacles, and jerk checks) and soft regularization
   * makes the unified score slower than Normal, run bounded soft-weight retries gated by tracking risk.
   */
  noSlowerThanNormalGuard?: boolean;
}

export interface MatchedChoreoOverrides {
  maxSpeedMps?: number;
  maxWheelForceN?: number;
}

export interface GenerateProgressEvent {
  stage: "preflight" | "seeding" | "solving" | "remapping" | "certifying" | "done";
  candidateIndex?: number;
  candidateCount?: number;
  remappingRound?: number;
  elapsedMs: number;
}

export interface GenerateOptions {
  physicsMode?: GeneratePhysicsMode;
  /** Driving style: `"auto"` resolves to `"smooth"` at `Max all`, `"balanced"` otherwise (in bordeaux mode). */
  drivingStyle?: GenerateDrivingStyle;
  drivingStyleOverrides?: GenerateDrivingStyleOverrides;
  /** Explicit user rules. Empty by default: space between waypoints has NO default distance corridor. */
  rules?: GenerateRule[];
  /** Scale-invariant pseudo-Huber soft drawing preference. Pass `null` or `{ enabled: false }` for pure free. */
  softGuide?: GenerateSoftGuideOptions | null;
  /** Seed the solver from the drawn curve when collision-free (default `true`). */
  useDrawnGuess?: boolean;
  obstacles?: GenerateObstacleConfig;
  /** Base collocation intervals per segment (auto-adjusted for long/curved/rule/jerk legs if omitted). */
  intervalsPerSegment?: number;
  /** Whether to enforce `path.ranges` speed/accel/angular zones. Defaults to true. */
  respectRanges?: boolean;
  /** Optional overrides for matched-choreo parity benchmarks. */
  matchedChoreo?: MatchedChoreoOverrides;
  /**
   * Waypoint indices whose XY position is allowed to move freely (for example, when constrained solely by a
   * `keepPartNearPoint` rule without locking the chassis center).
   */
  freeWaypointPositions?: number[];
  /**
   * Reference-curve joint smoothing mode for sampling the drawn curve.
   * - `"legacy"` (default): Bordeaux's exact current `geometry.sample()` (preserves saved paths bit-for-bit).
   * - `"bounded-g2"`: `h^2`-weighted G2 joint curvature + `0.08*L` per-span lift cap + smoothstep guard.
   */
  curveSmoothing?: GenerateCurveSmoothing;
  /** Optional previous generated trajectory samples used as a homotopy route-class hint for edit stability. */
  previousSamples?: readonly Pick<TrajectorySample, "x" | "y">[];
  /** Optional AbortSignal to cancel a solve cleanly. */
  abortSignal?: AbortSignal;
  /** Optional progress callback for worker/UI integration. */
  onProgress?: (event: GenerateProgressEvent) => void;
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

export interface GenerateShapeGuidanceSummary {
  /** Whether the pseudo-Huber soft drawing preference was active on at least one stretch. */
  active: boolean;
  /** Integrated soft-guide objective `J_guide` (seconds-equivalent) at the winning solution. */
  guideCostS: number;
  /** Per-segment flags indicating where soft drawing preference was active. */
  perSegmentGuided: boolean[];
  /** Per-segment blended length scale `L_s` (meters) used by the soft drawing preference. */
  perSegmentScaleM: number[];
  /** Maximum certified forward deviation from the drawn curve across all segments, meters. */
  maxDeviationFromDrawnM: number;
  /** Per-segment certified forward deviation from the drawn curve, meters. */
  perSegmentDeviationM: number[];
}

export interface GenerateTrackingRisk {
  peakLatAccelUtil: number;
  rmsJerkMps3: number;
  highLatTimeS: number;
}

export interface GenerateJerkDiagnostics {
  valid: boolean;
  maxLinearJerkMps3: number;
  maxAngularJerkDegps3: number;
  messages: string[];
}

export type GenerateFailureKind =
  | "unsupported"
  | "cancelled"
  | "infeasible-waypoint"
  | "infeasible-shape-obstacle"
  | "infeasible-rules"
  | "inconclusive"
  | "non-convergent"
  | "validation-failed";

export interface GenerateResult {
  ok: boolean;
  reason?: string;
  failureKind?: GenerateFailureKind;
  conflictObstacle?: string;
  conflictSegment?: number;
  conflictWaypoint?: number;
  physicsMode: GeneratePhysicsMode;
  requestedDrivingStyle: GenerateDrivingStyle;
  drivingStyle: GenerateResolvedDrivingStyle;
  isMaxAll: boolean;
  totalTimeS: number;
  /** Arc length of the moving trajectory (before stationary jiggle strokes), used for `dist`/`param` anchors. */
  movingDistanceM: number;
  /** Total executed arc length including any stationary jiggle strokes (matches `bordeauxSamples.at(-1).s`). */
  executedDistanceM: number;
  solveMs: number;
  newtonIters: number;
  remappingIterations: number;
  maxKinematicResidual: number;
  maxConstraintViolation: number;
  routeSignature: string;
  shapeGuidance: GenerateShapeGuidanceSummary;
  curveDeviation: GenerateCurveDeviation;
  /** Certified continuous upper bound on distance (meters) for each `StayInLane` rule. */
  laneRuleMaxDistM: number[];
  /** Certified continuous upper bound on signed violation (meters; `<= 0` means inside) for each `KeepInRegion` rule. */
  regionRuleMaxViolationM: number[];
  /** Certified continuous 1-Lipschitz upper bound on error (meters) for each `KeepPartNearPoint` rule. */
  partRuleMaxDistM: number[];
  /** Certified continuous aim error upper bound (degrees) outside true over-point spans for each `AimPartAtPoint` / `lookAt` rule. */
  aimRuleMaxErrDeg: number[];
  bordeauxValidation: {
    valid: boolean;
    violationCount: number;
    kinds: string[];
  };
  jerkDiagnostics: GenerateJerkDiagnostics;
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
  trackingRisk: GenerateTrackingRisk;
  usedNoSlowerGuard: boolean;
  samples: GenerateSample[];
  bordeauxSamples: TrajectorySample[];
  waypointSampleIndices: number[];
  stationaryActions: PlannerStationaryAction[];
  markers: BdxMarker[];
  diagnostics: ValidationIssue[];
  solvedRollingForces: [number, number, number, number][];
  exportedModuleForces: [number, number, number, number][];
  /** Populated when `ok` is true; ready for Bordeaux playback/export without leaking into app wiring in PR 1. */
  plannerResult?: PlannerResult;
}

export interface GenerateInput {
  path: PathDoc;
  robot: RobotConfig;
  field?: FieldReference;
  options?: GenerateOptions;
}
