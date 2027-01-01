/**
 * Switched-off, isolated Generate solver prototype.
 * Unreachable from the Bordeaux app, UI, saved-file format, and export pipeline.
 *
 * Covered in prototype:
 * - Exact waypoints (fixed/free XY, fixed/free heading, cw/ccw, stop, wait, startVel, goalVel)
 * - Continuous shape limit per path and per stretch (0 cm exact curve, 5/10/25 cm, Free)
 * - Bordeaux physics (80% defaults, Max all, custom limits, CG load transfer, shared-bus electrical,
 *   speed zones `path.ranges`, lateral edge-time + scale-invariant jerk followability)
 * - Matched-Choreo parity physics mode
 * - Heading rules (`targets`, `cw`/`ccw`, `tangent`), `segmentLookAt` / `aimPartAtPoint`
 * - 3D height-gated REBUILT 2026 obstacles (`routeFieldModel` + visibility-graph homotopy + rotated footprint)
 * - General `keepPartNearPoint` rules (producing swivels with zero hardcoded swivel mode)
 * - Full certification (`validateOptimizedTrajectory`, `densifyRobotSamples` + `assertSubdivisionKeepsMotion`,
 *   `routeSafetyIssue`, continuous curve deviation, continuous 1-Lipschitz part error, continuous aim error)
 *
 * Explicitly NOT covered in prototype:
 * - Tank drive
 * - `driveBackward` tangent reversal
 * - Stationary `turnInPlace` and terminal `jiggle` actions
 * - Non-Bézier `arc` / `clothoid` segment types
 * - Authored hard `maxJerk` / `maxAngJerk` constraints (rejected as `unsupported`)
 * - Exact scalar-progress `s(t)` transcription for `0 cm` stretches (prototype uses normal + tangent collocation bounded to <= 3 mm)
 * - Dynamic outer arc-length remapping for `dist`/`param` ranges and targets after large shape deviations
 * - Time-varying `loadBursts` / dynamic command power bursts (static `otherLoadA` and per-path command reserves ARE included)
 * - UI, storage schema, Undo/field-flip wiring, and `.bdx` export integration
 */

export { solveGeneratePrototype, evalDiscreteJerkTermForTest } from "./solver";
export {
  buildDrawnPolylines,
  certifyContinuousFrechetUpperBound,
  certifyQuadraticIntervalToPolyline,
  computeBoundedAutoHandles,
  evaluateContinuousCurveDeviation,
  frechetPolylinesWithin,
  sampleBoundedG2,
} from "./shapeTube";
export { certifyAimRulesContinuous, certifyPartRulesContinuous } from "./certify";
export { buildObstacleModel, findProvenBlockedShapeSegment, rotatedFootprintBoxClearance } from "./obstacles";
export type {
  GenerateAimRule,
  GenerateCurveDeviation,
  GenerateCurveSmoothing,
  GenerateFailureKind,
  GenerateFollowabilityOverrides,
  GenerateFollowabilityProfile,
  GenerateObstacleBox,
  GenerateObstacleConfig,
  GeneratePhysicsMode,
  GeneratePointRule,
  GeneratePrototypeInput,
  GeneratePrototypeOptions,
  GeneratePrototypeResult,
  GenerateRule,
  GenerateSample,
  GenerateShapeConfig,
  MatchedChoreoOverrides,
} from "./types";
