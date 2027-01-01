import type { RobotFileEndpoint } from "./robotFileDelivery";
export type DriveType = "swerve" | "tank";

export type SegmentType = "bezier" | "line" | "arc" | "clothoid";
export type HeadingMode = "manual" | "tangent" | "targets";
export type SegmentHeadingMode = HeadingMode | "lookAt";
export type FollowMode = "time" | "position";

export interface ControlPoint {
  x: number;
  y: number;
}

/** A camera on the robot: what it can see, and where it is mounted. See src/core/robotCameras.ts. */
export interface RobotCamera {
  id: string;
  name: string;
  /** Full horizontal and vertical angles of view, degrees. */
  horizontalFovDeg: number;
  verticalFovDeg: number;
  /** Lens position in robot-local meters: +X forward and +Y left of the robot center, Z above the floor. */
  positionM: { x: number; y: number; z: number };
  /** Direction the lens faces: 0 is the robot front, positive turns left (counterclockwise from above). */
  yawDeg: number;
  /** Tilt of the lens: 0 is level, positive looks up. */
  pitchDeg: number;
  /** Farthest this camera reads a tag, lens to tag center, meters. Unset uses CAMERA_RANGE_DEFAULT_M. */
  maxRangeM?: number;
}

export interface RobotConfig {
  /**
   * On `BordeauxProject.robot`: the selected robot's project id (`activeRobotId`, or "robot" for a project without a
   * robot list). Per-use command power estimates are keyed by it. Loading a project and the functions in
   * src/core/project/robots.ts keep it current; planning drops it once the estimates are folded in.
   */
  id?: string;
  /**
   * Project robot ids whose per-use command power estimates this robot plans with on a use that has none of its own,
   * nearest first. Duplicate sets it to the original and the original's own list, so a copy shares the original's
   * estimates until it enters its own. The ids may name robots no longer in the project: their estimates stay on the
   * uses. Saved with the robot's details.
   */
  estimatesFrom?: string[];
  drive: DriveType;
  w: number;
  l: number;
  /** Overall robot height. Omitted on migrated projects where it is unknown. */
  heightM?: number;
  /**
   * Convex bumper footprint in robot-local meters (+X forward, +Y left).
   * Omission preserves the centered rectangle defined by l and w.
   */
  footprint?: {
    kind: "polygon";
    verticesM: ControlPoint[];
  };
  /** Editor hint used to preserve parameterized footprint controls across saves. */
  footprintPreset?:
    | { kind: "round"; vertices: number }
    | { kind: "trapezoid"; frontWidthM: number; rearWidthM: number }
    | { kind: "custom" };
  /** Optional strategy-facing mechanism details used only by agent-assisted planning. */
  planning?: RobotPlanningProfile;
  /** Cameras on this robot. Omitted when it has none. They never change a plan. */
  cameras?: RobotCamera[];
  /** Optional drivetrain inputs used to derive the free chassis speed. */
  driveModel?: {
    motorId: string;
    motorFreeRpm: number;
    motorMaxTorqueNm?: number;
    motorCount?: number;
    gearRatio: number;
    wheelDiameterM: number;
    massKg?: number;
    moiKgM2?: number;
    wheelbaseM?: number;
    trackwidthM?: number;
    wheelFrictionCoefficient?: number;
    /**
     * Center-of-gravity height above the floor, meters. Planning shifts wheel load
     * toward the trailing and outside wheels when the robot accelerates, brakes or
     * corners. Unset uses DRIVE_CG_HEIGHT_DEFAULT_M (loadTransfer.ts); 0 keeps equal loads.
     */
    cgHeightM?: number;
    /**
     * Electrical drive model inputs. Planning always uses the electrical model when
     * the stall and free current are known, from these fields or the motorId preset;
     * unset fields take the defaults in ELECTRICAL_DRIVE_DEFAULTS (robotLimits.ts).
     * A custom motor without them keeps the 12 V stall-torque line, with
     * motorMaxTorqueNm as the datasheet stall torque.
     */
    motorStallCurrentA?: number;
    motorFreeCurrentA?: number;
    /** Stator (phase) current limit per drive motor. Defaults to the preset controller default. */
    driveCurrentLimitA?: number;
    /** Battery voltage at the start of the path. Defaults to 12 V. */
    batteryVoltageV?: number;
    /** Battery internal plus wiring resistance. Defaults to 0.02 ohm. */
    batteryResistanceOhm?: number;
    /** Constant current drawn by mechanisms without a command load. Defaults to 0 A. */
    otherLoadA?: number;
    /** Drive gearing and wheel efficiency, 0 to 1. Defaults to 0.9. */
    driveEfficiency?: number;
    /** Fraction of drive voltage and current kept for path-following correction, 0 to 0.5. Defaults to 0.1. */
    controlReserve?: number;
    /** Minimum planned bus voltage, including margin above the configured brownout threshold. Default 7.25 V. */
    minimumBusVoltageV?: number;
    /**
     * Legacy per-command supply current. Each use of a command now carries its own estimate
     * (`CommandInvocation.power`); a use without one for this robot falls back to its command's load here, so older
     * projects plan the same. `migrateLegacyCommandLoads` copies these onto the uses and keeps the table
     * (removing it could strand a use an Undo brings back). See commandLoads.ts and project/commandPower.ts.
     */
    commandLoads?: CommandLoad[];
    /**
     * Legacy timed loads: supply-current intervals in seconds from the start of every analyzed path or routine.
     * Overlaps add. Kept so older projects still plan the same; new loads belong to commands.
     */
    loadBursts?: { startTimeS: number; endTimeS: number; currentA: number }[];
    /** Optional thermal estimates, one breaker per drive motor and one main breaker. No assumed hardware curve. */
    driveBreaker?: BreakerModel;
    mainBreaker?: BreakerModel;
  };
  maxSpeed: number;
}

export interface CommandLoad {
  commandId: string;
  /** Additional battery current while the command runs. */
  currentA: number;
  /** How long one run lasts. Unset: until a loop limit or path-end cancel stops it, else to the end of the path. */
  runTimeS?: number;
}

export interface BreakerModel {
  ratedCurrentA: number;
  /** Cold trip time at twice rated current, taken from the actual breaker's curve. */
  tripTimeAt2xS: number;
  /** Fraction of modeled trip temperature at the beginning, 0 (cold) through 1. */
  initialHeat: number;
}

export interface RobotIntakeProfile {
  /** Human-readable mechanism name, such as "Front intake". */
  name: string;
  /** Intake center in the robot-local frame (+X forward, +Y left). */
  centerM: ControlPoint;
  /** Outward collection direction relative to robot +X; front is 0 degrees. */
  directionDeg: number;
  /** Effective FUEL capture width at the intake opening. */
  captureWidthM: number;
  /** Fastest chassis speed the team trusts while collecting. */
  maxCollectSpeedMps: number;
}

export interface RobotShooterProfile {
  /** Direction the shooter fires relative to robot +X; front is 0 degrees. */
  directionDeg: number;
  /** Whether a shooting pose must orient this direction toward its target. */
  requiresTargetFacing: boolean;
  preferredRangeM?: number;
}

export interface RobotPlanningProfile {
  intake?: RobotIntakeProfile;
  shooter?: RobotShooterProfile;
  /** Team-authored constraints or strategy details not captured by structured fields. */
  notes?: string;
}

export interface TurnInPlace {
  headingDeg: number;
  direction?: "shortest" | "clockwise" | "counterclockwise";
}

export interface JiggleAction {
  distanceM: number;
  strokes: number;
  startDeg: number;
  stepDeg: number;
  /** Duration of one complete outbound-and-return stroke. */
  strokeTimeS: number;
}

export type HeadingTransitionPlacement = "before" | "split" | "after";

export interface HeadingTransition {
  /** Which adjacent segment provides distance for the heading-law blend. */
  placement?: HeadingTransitionPlacement;
  /** @deprecated Legacy files may contain this; planning now couples translation and heading. */
  rotationPriority?: "heading" | "translation";
  /** Total path length available for the minimum-jerk blend. */
  distanceM?: number;
}

/** Direction of the incoming moving turn; matching headings request a full turn. */
export type RotationDirection = "shortest" | "cw" | "ccw";

export interface Waypoint {
  x: number;
  y: number;
  /** Project-local shared x/y position; heading and tangent handles remain local. */
  positionLink?: string;
  /** Opt-in name that exposes this waypoint in the shared-position picker. */
  positionName?: string;
  theta: number;
  rotationDirection?: RotationDirection;
  thetaOn: boolean;
  linked: boolean;
  stop: boolean;
  wait?: number;
  corner?: boolean;
  segType?: SegmentType;
  /** Heading law for the outgoing segment. Omitted to inherit PathDoc.headingMode. */
  segmentHeadingMode?: SegmentHeadingMode;
  /** Robot-side following policy for the outgoing segment. Omitted to inherit PathDoc.followMode. */
  segmentFollowMode?: FollowMode;
  /** Field point continuously faced by the outgoing segment when segmentHeadingMode is lookAt. */
  segmentLookAt?: ControlPoint;
  /** @deprecated Heading-law transitions are automatic at the waypoint. */
  headingTransition?: HeadingTransition;
  /** Stationary angular move performed after arriving at this stopped waypoint. */
  turnInPlace?: TurnInPlace;
  /** Follow the mirrored direction when an automatic stationary turn is exactly 180 degrees. */
  implicitHalfTurnClockwise?: true;
  /** Rapid terminal translation action expanded into samples without authored waypoints. */
  jiggle?: JiggleAction;
  /**
   * Optimize inserted this pass-through waypoint. A later Optimize may move, replace or remove it.
   * An edit to the waypoint clears the flag (settleOptimizerWaypoints), which makes it the user's.
   */
  optimizerAdded?: true;
  prevC: ControlPoint;
  nextC: ControlPoint;
}

export interface RotationTarget {
  f: number;
  deg: number;
  rotationDirection?: RotationDirection;
  /** "wp" exists only inside the planner; saved paths use the other two. */
  anchor?: "param" | "dist" | "wp";
  d?: number;
  /** With "wp", the waypoint, and how far through the segment after it. */
  w?: number;
  t?: number;
}

export interface Marker {
  id?: string;
  f: number;
  name: string;
  cmd?: string;
  invocation?: CommandInvocation;
  /** Requested endpoint action retained until an authoritative command is bound. */
  actionIntent?: {
    semanticTag: string;
    description: string;
  };
  group?: "sequential" | "parallel" | "deadline";
  /** A group of commands started by this event. Exclusive with `invocation`. */
  commandGroup?: CommandGroup;
  schedule?: EventSchedule;
  anchor?: "param" | "dist";
  d?: number;
}

export interface EventSchedule {
  /** Time is backwards-compatible; position uses measured robot progress. */
  trigger?: "time" | "position";
  /** Omission executes once. Repetition starts when the marker becomes due. */
  repeatEveryS?: number;
  /** Absolute path time after which a pending or repeated event expires. */
  endTimeS?: number;
  /** Stable robot-side predicate ID. */
  conditionId?: string;
}

export type CommandArgumentValue =
  | null
  | boolean
  | number
  | string
  | CommandArgumentValue[]
  | { [key: string]: CommandArgumentValue };

export interface CommandInvocation {
  commandId: string;
  arguments: Record<string, CommandArgumentValue>;
  cancelOnPathEnd?: boolean;
  /** Restart the command each time it finishes until the limit, then let the last run finish. */
  loop?: CommandLoop;
  /**
   * Planning-only power estimate of this one use, per project robot id (`ProjectRobot.id`, or "robot" for a project
   * without a robot list). Never sent to the robot. See commandLoads.ts.
   */
  power?: Record<string, CommandPowerEstimate>;
}

/** What one use of a command draws on one robot, as the user estimated it. */
export interface CommandPowerEstimate {
  /** Additional battery current while the command runs, 0–500 A. */
  currentA: number;
  /** How long one run lasts, 0.01–3600 s. Unset: until a loop limit or path-end cancel stops it, else to the end. */
  runTimeS?: number;
  /**
   * `commandInputKey` of the use when the estimate was entered. A different current key means the command or its
   * arguments changed since: the estimate still plans (it may now be wrong either way) and is flagged for review.
   */
  inputKey: string;
}

/**
 * When a looping command stops. Limits are measured from the command's first start.
 * `distance` and `pathEnd` apply only to path commands; `output` (a condition on the command's own output,
 * checked after each completed run) applies only to routine command steps.
 */
export type CommandLoopUntil =
  | { kind: "time"; seconds: number }
  | { kind: "distance"; meters: number }
  | { kind: "pathEnd" }
  | {
    kind: "output";
    output: string;
    /** Snapshot of the selected output type; retained when the source is unavailable. */
    schema?: RobotValueSchema;
    operator: "eq" | "neq" | "lt" | "lte" | "gt" | "gte";
    value?: boolean | string | number;
  };
export interface CommandLoop { until: CommandLoopUntil }

/** Commands started together by one path event: all at once, or one after another as each finishes. */
export interface CommandGroup {
  mode: "parallel" | "sequential";
  /** 2–16 commands. Branching on outputs stays a routine feature. */
  commands: CommandInvocation[];
}

export type RobotValueSchemaKind =
  | "boolean"
  | "integer"
  | "integerString"
  | "decimalString"
  | "number"
  | "string"
  | "enum"
  | "array"
  | "map"
  | "optional"
  | "object"
  | "opaque";

export interface RobotValueField {
  name: string;
  schema: RobotValueSchema;
}

export interface RobotValueSchema {
  kind: RobotValueSchemaKind;
  valueType: string;
  enumValues?: string[];
  element?: RobotValueSchema;
  value?: RobotValueSchema;
  fields?: RobotValueField[];
}

export interface RobotCommandParameter {
  name: string;
  label?: string;
  description?: string;
  unit?: string;
  defaultValue?: CommandArgumentValue;
  min?: number | string;
  max?: number | string;
  valueType: string;
  role: "argument" | "dependency";
  schema: RobotValueSchema;
}

/** A command result available after completion; metadata alone does not authorize robot execution. */
export interface RobotCommandOutput {
  name: string;
  label?: string;
  description?: string;
  unit?: string;
  schema: RobotValueSchema;
  min?: number | string;
  max?: number | string;
  /** Saved NI connector terminal identity, separate from its display caption. */
  terminalNumber?: number;
  /** Saved NI connector evidence for an indicator on a running subsystem controller. */
  labviewController?: { file: string; terminal: string; typeXml: string };
  /** Named path from returned connector terminals to a result inside a cluster. */
  fieldPath?: string[];
}

export interface RobotCommandDescriptor {
  id: string;
  label: string;
  description?: string;
  /** Team-authored natural-language aliases from the generated catalog. */
  aliases?: string[];
  /** Explicit capabilities such as shoot-fuel; never inferred from the label. */
  semanticTags?: string[];
  ownerType: string;
  member: string;
  kind: "constructor" | "factory";
  confidence: "confirmed" | "inferred";
  runtimeReady?: boolean;
  /** NI-inspected command lifecycle; caller-owned dispatch is required for execution. */
  labviewLegacy?: true;
  /** Saved NI connector evidence for file serialization; never execution authority. */
  labviewConnector?: {
    labviewVersion: string; applicationContext: "My Computer"; target: string; file: string;
    terminalNumbers: number[]; directions: number[]; requirements: number[]; captions: string[];
    typeXml: string[]; extendedInfo: unknown[]; defaults: Record<string, unknown>;
  };
  parameters: RobotCommandParameter[];
  outputs?: RobotCommandOutput[];
  source: {
    file: string;
    line: number;
  };
}

/** A generated robot predicate that can be used by routine decisions and event schedules. */
export interface RobotConditionDescriptor {
  id: string;
  label: string;
  description?: string;
  /** Team-authored natural-language aliases from the generated catalog. */
  aliases?: string[];
  /** Explicit capabilities such as game-piece; never inferred from the label. */
  semanticTags?: string[];
  ownerType: string;
  member: string;
  source: {
    file: string;
    line: number;
  };
}

/** A Bordeaux-owned routine capability with a closed, versioned contract. */
export interface RobotBuiltInDescriptor {
  id: "bordeaux.wait";
  kind: "wait";
  label: "Wait";
  description: "Pause the routine before its next step.";
  parameters: [RobotCommandParameter];
}

export interface RobotTrajectoryGeneratorLimits {
  timeoutMs: number;
  maxSamples: number;
  maxDurationS: number;
  maxDistanceM: number;
  maxVelocityMps: number;
  maxAccelerationMps2: number;
  maxCentripetalAccelerationMps2: number;
  maxAngularVelocityRadps: number;
  maxAngularAccelerationRadps2: number;
  minClearanceM: number;
}

/** A team-owned runtime trajectory generator with a fully bounded output contract. */
export interface RobotTrajectoryGeneratorDescriptor {
  id: string;
  label: string;
  description?: string;
  aliases?: string[];
  semanticTags?: string[];
  ownerType: string;
  member: string;
  inputs: RobotCommandParameter[];
  preview: { kind: "runtimeDynamic" };
  fallbackPolicy: "safeStopOnly" | "validatedBranch";
  limits: RobotTrajectoryGeneratorLimits;
  source: { file: string; line: number };
}

/** Disk source inventory only. A VI here is not a verified runtime handler. */
export interface LabviewProjectDiscovery {
  projectFile: string;
  targets: Array<{ name: string; type: string }>;
  items: Array<{
    name: string;
    type: string;
    target: string;
    projectPath: string;
    /** Path relative to the selected project directory; explicit references can be outside it. */
    file?: string;
    status: "present" | "missing" | "unsupported";
    reason?: string;
    origin: "project" | "autoFolder" | "library";
  }>;
  viCount: number;
  truncated: boolean;
  /** Compatibility requirements, not evidence that a discovered VI implements them. */
  commandContract: { kind: "legacy-status-pair"; status: "requires-declaration"; description: string };
  inspection?: {
    status: "available" | "cached" | "unavailable" | "stale";
    /** Inspection instance only. Item target names describe project membership. */
    applicationContext?: "My Computer";
    inspectedAt?: string;
    commandCount: number;
    unsupported: Array<{ file: string; target: string; reason: string }>;
    reason?: string;
    /** NI could not confirm saved state; evidence is bound to source bytes only. Refresh re-inspects. */
    liveOnly?: boolean;
  };
}

export interface RobotCommandCatalog {
  runtime?: "labview";
  labviewDiscovery?: LabviewProjectDiscovery;
  projectName: string;
  sourceFileCount: number;
  scannedAt: string;
  source?: "source" | "generated" | "mixed";
  runtimeCommandCount?: number;
  generatedSchemaVersion?: "1.0" | "1.1" | "1.2" | "1.3";
  catalogId?: string;
  supportVersion?: string;
  catalogHash?: string;
  /** Canonical command-semantics fingerprint supplied by the desktop process. */
  semanticFingerprint?: string;
  authoritative?: boolean;
  commands: RobotCommandDescriptor[];
  /** Empty for a legacy generated 1.0 command-only catalog. */
  conditions?: RobotConditionDescriptor[];
  /** Bordeaux-owned built-ins from the generated catalog's semantic identity. */
  builtIns?: RobotBuiltInDescriptor[];
  /** Team-owned runtime trajectory generators. Present only in generated schema 1.3. */
  trajectoryGenerators?: RobotTrajectoryGeneratorDescriptor[];
  warnings: string[];
}

export interface RobotProjectBookmarkSummary {
  id: string;
  /** Display-only parent location. Selection still uses the main-owned bookmark id. */
  locationHint?: string;
  projectName: string;
  folderName: string;
  lastLinkedAt: string;
}

export interface RobotIntegrationStatus {
  runtime?: "labview";
  installed: boolean;
  supportVersion?: string;
  generatedCatalog: boolean;
  catalogHash?: string;
  buildFile: "bordeaux-catalog.json";
  wrapperAvailable: boolean;
}

export interface ConstraintRange {
  anchor: "param" | "dist" | "wp";
  f0: number;
  f1: number;
  d0?: number;
  d1?: number;
  w0?: number;
  w1?: number;
  /** Local fraction within segment w0/w1. Omitted on legacy whole-waypoint spans. */
  t0?: number;
  t1?: number;
  /** Omitted limits inherit the path constraints. */
  maxVel?: number;
  maxAccel?: number;
  maxDecel?: number;
  maxAngVel?: number;
  maxAngAccel?: number;
  /** @deprecated Legacy files may contain this; planning now couples translation and heading. */
  rotationPriority?: "heading" | "translation";
  name?: string;
}

export interface PathDoc {
  /** The prior applied curve could not be brought forward. Review before exporting. */
  optimizationNeedsReview?: true;
  id: string;
  name: string;
  waypoints: Waypoint[];
  targets: RotationTarget[];
  markers: Marker[];
  ranges: ConstraintRange[];
  constraints: PathConstraints;
  headingMode?: HeadingMode;
  /** Robot-side following policy. Omitted for backwards-compatible time following. */
  followMode?: FollowMode;
  folderId?: string;
  driveBackward?: boolean;
  startVel: number;
  goalVel: number;
  exportable?: boolean;
}

export interface RouteGeometry {
  version: 1;
  /** Geometry-owned curvature smoothing, independent of later seed editing modes. */
  knots: Array<ControlPoint & {
    prevC: ControlPoint;
    nextC: ControlPoint;
    smooth?: boolean;
    /** Optional heading carried by an optimizerAdded interior knot. */
    theta?: number;
    thetaOn?: boolean;
    rotationDirection?: RotationDirection;
  }>;
  /** Ordered knot index for each required waypoint. Every other knot becomes a waypoint Optimize inserts. */
  requiredPointIndices: number[];
}

/**
 * In-memory spatial rule keeping a point on the robot within a distance range of a field point
 * across an inclusive waypoint stretch. Not persisted in saved project files.
 */
export interface PointConstraint {
  /** Point in robot coordinates (+X forward, +Y left), in meters. */
  robotPoint: ControlPoint;
  /** Field target point in meters. */
  fieldPoint: ControlPoint;
  /** Maximum allowed distance from `robotPoint` on the field to `fieldPoint`, in meters. */
  maxDistanceM: number;
  /** Optional minimum allowed distance, in meters. */
  minDistanceM?: number;
  /** Inclusive start waypoint index in `PlannerInput.path.waypoints`. */
  startWaypoint: number;
  /** Inclusive end waypoint index in `PlannerInput.path.waypoints`. */
  endWaypoint: number;
  /**
   * When true, Optimize may shift moving interior waypoints in `[startWaypoint, endWaypoint]`
   * while keeping every sample across the stretch inside `[minDistanceM, maxDistanceM]`.
   */
  flexibleWaypoints?: boolean;
}

export interface PathFolder {
  id: string;
  name: string;
}

export interface PathConstraints {
  maxVel: number;
  maxAccel: number;
  maxDecel: number;
  /** Lateral acceleration used to cap speed from path curvature. Omission preserves maxAccel behavior. */
  maxCentripetalAccel?: number;
  maxAngVel: number;
  maxAngAccel: number;
  maxAngDecel?: number;
  maxJerk?: number;
  maxAngJerk?: number;
  /**
   * Limits that follow the path's robot: each plans at that robot's ceiling (with this path's command reserve), so
   * switching robots never loses a value. The number stays as the last fixed value. Following maxAccel also follows
   * maxDecel. See followRobotLimits in robotLimits.ts.
   */
  followRobotMax?: FollowableLimit[];
}

/** Path limits that can follow the robot's max. */
export type FollowableLimit = "maxVel" | "maxAccel" | "maxCentripetalAccel" | "maxAngVel" | "maxAngAccel";

export interface RoutineCommandOutputRoute {
  id: string;
  label: string;
  operator: "eq" | "neq" | "lt" | "lte" | "gt" | "gte" | "otherwise";
  value?: boolean | string | number;
  nodes: RoutineNode[];
}

export interface RoutineCommandOutputBranch {
  output: string;
  /** Snapshot of the selected output type; retained when the source is unavailable. */
  schema: RobotValueSchema;
  /** Evaluated in order, with the first matching route selected. */
  routes: RoutineCommandOutputRoute[];
}

export interface RoutinePredicate { source: "condition"; conditionId: string }
export interface RoutineOutputStop {
  source: "output";
  nodeId: string;
  output: string;
  schema?: RobotValueSchema;
  operator: "eq" | "neq" | "lt" | "lte" | "gt" | "gte";
  value?: boolean | string | number;
}
export interface RoutineCommandEnds {
  endWhen?: RoutinePredicate;
  timeoutS?: number;
  onTimeout?: "continue" | "endRoutine";
}
export interface RoutineWaitEnds { endWhen?: RoutinePredicate }
export interface RoutineRepeatNode {
  id: string;
  type: "repeat";
  /** Omitted for a dynamic repeat; a command-output stop rule is then required. */
  times?: number;
  until?: RoutinePredicate | RoutineOutputStop;
  nodes: RoutineNode[];
}
export interface RoutineEndNode { id: string; type: "end"; scope: "routine" | "repeat" }
/**
 * Steps run together (parallel: the group finishes when every child finishes) or in order (sequential).
 * Children are command steps without output branches, waits, and nested groups.
 */
export interface RoutineGroupNode {
  id: string;
  type: "group";
  mode: "parallel" | "sequential";
  title?: string;
  nodes: RoutineNode[];
}

export interface RoutineFunctionNode {
  id: string;
  type: "function";
  cat: "command" | "terminate" | "sequence" | "generate" | "velocity";
  title?: string;
  /** Set when the author names a command step independently of its binding. */
  titleIsCustom?: true;
  trigger?: string;
  note?: string;
  scale?: number;
  funcRef?: string;
  op?: string;
  target?: string;
  /** Generated Robot command invoked between path steps. */
  invocation?: CommandInvocation;
  /** Completed-command output routes; local preview does not invoke commands. */
  outputBranch?: RoutineCommandOutputBranch;
  ends?: RoutineCommandEnds;
  /** Author declaration for a mechanism command sharing a parallel group with a drive command. */
  driveUsage?: "none";
}

export interface RoutinePathNode {
  id: string;
  type: "path";
  ref: string;
  startPoseCheck?: RoutineStartPoseCheck;
}

export interface RoutineStartPoseCheck {
  distanceM: number;
  headingRad: number;
}

export interface RoutineMotionInvocation {
  id: string;
  title?: string;
  invocation?: Pick<CommandInvocation, "commandId" | "arguments">;
  timeoutS: number;
}

export interface RoutineDriveCommandNode extends RoutineMotionInvocation {
  type: "driveCommand";
}

export interface RoutineGenerateAndFollowNode extends RoutineMotionInvocation {
  type: "generateAndFollow";
  /** Robot-side result key for the trajectory returned by this invocation. */
  pathResult: string;
  /** Omission ends the routine on generation or validation failure. */
  fallback?: RoutinePathNode & { startPoseCheck: RoutineStartPoseCheck };
}

export interface RoutineDecisionNode {
  id: string;
  type: "decision";
  cond: string;
  thenLabel: string;
  elseLabel: string;
  then: RoutineNode[];
  else: RoutineNode[];
}

export interface RoutineBuiltInNode {
  id: string;
  type: "builtin";
  builtinId: "bordeaux.wait";
  arguments: { durationS: number };
  ends?: RoutineWaitEnds;
}

export interface RoutineFallbackDecisionNode extends Omit<RoutineDecisionNode, "then" | "else"> {
  then: RoutineFallbackNode[];
  else: RoutineFallbackNode[];
}

export type RoutineFallbackNode = RoutineFunctionNode | RoutinePathNode | RoutineFallbackDecisionNode | RoutineBuiltInNode;

export interface RoutineGeneratedTrajectoryNode {
  id: string;
  type: "generatedTrajectory";
  generatorId: string;
  arguments: Record<string, CommandArgumentValue>;
  fallback:
    | { type: "safeStop" }
    | { type: "branch"; nodes: RoutineFallbackNode[] };
}

export type RoutineNode = RoutineFunctionNode | RoutinePathNode | RoutineDecisionNode | RoutineBuiltInNode | RoutineGeneratedTrajectoryNode | RoutineRepeatNode | RoutineEndNode | RoutineGroupNode | RoutineDriveCommandNode | RoutineGenerateAndFollowNode;

export interface AutonomousRoutine {
  /** Stable project-local identity. */
  id: string;
  name: string;
  nodes: RoutineNode[];
}

export type StrategyLocation = {
  id: string;
  name: string;
  aliases?: string[];
  headingDeg?: number;
} & (
  | { kind: "pose"; x: number; y: number }
  | { kind: "region"; bounds: { xMin: number; xMax: number; yMin: number; yMax: number } }
);

export interface StrategyActionBinding {
  semanticTag: string;
  commandId: string;
}

/** Optional team-owned vocabulary which supplements the season field pack. */
export interface ProjectStrategyOverlay {
  locations?: StrategyLocation[];
  actionBindings?: StrategyActionBinding[];
}

export interface PathEndpointLink {
  id: string;
  fromPathId: string;
  toPathId: string;
}

/** Durable editor context which is safe to ignore on another machine. */
export interface ProjectEditorState {
  activePathId?: string;
  robotProjectBookmarkId?: string;
  /** Relative to this project folder. null means unresolved: explicitly relink, never use the legacy bookmark. */
  labviewProjectPath?: string | null;
}

export interface FieldReference {
  id: string;
  revision: string;
  coordinateSchemaId: string;
}

export interface FieldMigrationRecord {
  source: "legacy-unpinned" | "bordeaux-field/1.0" | "wpilib-blue-origin/2026-welded/1";
  sourceField?: FieldReference;
  via?: FieldReference;
  assigned: FieldReference;
}

/** A named robot in a project. See src/core/project/robots.ts. */
export interface ProjectRobot {
  id: string;
  name: string;
  /** This robot's details. Omitted on the selected robot, whose details are `BordeauxProject.robot`. */
  robot?: RobotConfig;
  /** Where Push sends this robot's files. Required before a listed robot can Push.
   * Host keys and passwords never live in the project; each computer keeps them. Robots may share an address. */
  connection?: RobotFileEndpoint;
}

export interface BordeauxProject {
  schemaVersion: string;
  field: FieldReference;
  fieldMigration?: FieldMigrationRecord;
  name: string;
  /** The selected robot's details. Planning, export and Push use these. */
  robot: RobotConfig;
  /** Every robot in the project, in display order. Omitted on a project with one unnamed robot. */
  robots?: ProjectRobot[];
  /** The selected entry of `robots`. Present exactly when `robots` is. */
  activeRobotId?: string;
  paths: PathDoc[];
  pathFolders?: PathFolder[];
  /** Keeps one path's end pose synchronized with another path's start pose. */
  pathLinks: PathEndpointLink[];
  routines: AutonomousRoutine[];
  activeRoutineId: string;
  plannerId: TrajectoryPlannerId;
  strategy?: ProjectStrategyOverlay;
  editor?: ProjectEditorState;
}

export interface ValidationIssue {
  severity: "error" | "warning";
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

export type TrajectoryPlannerId = "profiledSpline" | "optimizedTrajectory";

export interface PlannerInput {
  path: PathDoc;
  robot: RobotConfig;
  field?: FieldReference;
  samplesPerSegment?: number;
  smoothingPasses?: number;
  /** Optional in-memory point-distance rules enforced by Optimize and route validation. */
  pointConstraints?: readonly PointConstraint[];
}

export interface TrajectorySample {
  i: number;
  t: number;
  s: number;
  f: number;
  x: number;
  y: number;
  headingRad: number;
  velocityMps: number;
  accelerationMps2: number;
  angularVelocityRadps: number;
  curvatureInvM: number;
}

export interface BdxMarker {
  id: string;
  name: string;
  command: string | null;
  invocation?: CommandInvocation;
  group: string | null;
  timeS: number;
  fraction: number;
}

export interface BdxPath {
  id: string;
  name: string;
  planner: TrajectoryPlannerId;
  totalTimeS: number;
  totalDistanceM: number;
  samples: TrajectorySample[];
  markers: BdxMarker[];
  diagnostics: ValidationIssue[];
  optimization?: PlannerOptimizationDiagnostics;
}

export interface PlannerStationaryAction {
  kind: "turn" | "jiggle" | "wait";
  waypointIndex: number;
  fraction: number;
  startTimeS: number;
  endTimeS: number;
  strokeDurationS?: number;
}

export interface PlannerResult {
  planner: TrajectoryPlannerId;
  totalTimeS: number;
  totalDistanceM: number;
  samples: TrajectorySample[];
  /** Structural authored-waypoint arrivals. Internal planner metadata; not part of BDX exports. */
  waypointSampleIndices?: number[];
  markers: BdxMarker[];
  diagnostics: ValidationIssue[];
  optimization?: PlannerOptimizationDiagnostics;
  /** Internal timing metadata used to keep renderer playback identical to exported samples. */
  stationaryActions?: PlannerStationaryAction[];
  /** On a search candidate: the path Apply writes, which this trajectory was planned on. */
  optimizedPath?: PathDoc;
  /** On a search candidate: the curve as knots, with the required waypoints marked. */
  routeGeometry?: RouteGeometry;
}

export interface TrajectoryPlanner {
  id: TrajectoryPlannerId;
  generate(input: PlannerInput): PlannerResult;
}

export interface PlannerOptimizationDiagnostics {
  /** Qualification of the actual authored Normal, never inferred from candidate feasibility. */
  seedStatus?: "unknown" | "valid" | "invalid";
  /** Concrete reason the drawn curve failed route qualification. */
  seedIssue?: string;
  plannerUsed: TrajectoryPlannerId;
  status?: "optimal" | "feasible" | "equivalent" | "invalid-input" | "infeasible" | "cancelled" | "internal-error";
  iterations?: number;
  refinementPasses?: number;
  validatedPoints?: number;
  activeConstraints?: string[];
  solveTimeMs: number;
  totalTimeS: number;
  maxVelocityMps: number;
  maxAccelerationMps2: number;
  constraintViolations: number;
  fallback: boolean;
  fallbackReason?: string;
  optimizationClass?: "fixed-geometry" | "corridor" | "route";
  budgetTier?: "common" | "stress" | "hard";
  budgetMs?: number;
  evaluations?: number;
  validatedCandidates?: number;
  rejectedCandidates?: number;
  rejectionReasons?: { reason: string; count: number }[];
  termination?: "completed" | "work-budget" | "time-budget" | "cancelled" | "unsupported" | "invalid-baseline";
  baselineTimeS?: number;
  gainS?: number;
  maxDeviationM?: number;
  minimumClearanceM?: number;
}

export interface BdxExport {
  schemaVersion: string;
  generator: "bordeaux";
  field: FieldReference;
  units: {
    distance: "meters";
    time: "seconds";
    angle: "radians";
    velocity: "meters_per_second";
    acceleration: "meters_per_second_squared";
  };
  robot: {
    drive: DriveType;
    widthM: number;
    lengthM: number;
    heightM?: number;
    footprint?: RobotConfig["footprint"];
    maxSpeedMps: number;
  };
  paths: BdxPath[];
  routine: AutonomousRoutine | null;
}

/** Desktop delivery support; file export does not imply an installed robot receiver. */
export interface RobotDeliveryCapabilities {
  fileTransfer?: boolean;
  /** The editor runs on the robot it pushes to (the SystemCore web editor): only the push folder can change. */
  servedByRobot?: boolean;
  pathPush: boolean;
  routinePush: boolean;
}
