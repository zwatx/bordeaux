import { autoHandles } from "../math/geometry";
import { FIELD_H, FIELD_W, clampWorldPoint, rotateBlueOriginPoint } from "../math/fieldBounds";
import { ACTIVE_FIELD_REFERENCE } from "../field/rebuilt2026";
import { createPathId, createRoutineId } from "./ids";
import { FOLLOWABLE_LIMITS, robotDefaultConstraints, startingDriveModel } from "../robotLimits";
import type {
  BordeauxProject,
  PathConstraints,
  PathDoc,
  RobotConfig,
  SegmentType,
  Waypoint,
} from "../types";

export { FIELD_H, FIELD_W, clampWorldPoint };
export { createMarkerId, createPathId, createPathLinkId, createRoutineId } from "./ids";

export const DEFAULT_CONSTRAINTS: PathConstraints = {
  maxVel: 4.2,
  maxAccel: 6.5,
  maxDecel: 6.5,
  maxAngVel: 540,
  maxAngAccel: 720,
  maxAngDecel: 720,
  maxJerk: 0,
  maxAngJerk: 0,
};

type RawWaypoint = Partial<Waypoint> & {
  x: number;
  y: number;
  theta?: number;
  segType?: SegmentType;
};

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function buildWaypoints(raw: RawWaypoint[]): Waypoint[] {
  const out = raw.map((w) => ({
    linked: true,
    thetaOn: false,
    theta: 0,
    stop: false,
    ...w,
    ...clampWorldPoint(w),
  })) as Waypoint[];

  out.forEach((w, i) => {
    const handles = autoHandles(out, i);
    w.prevC = w.prevC ?? handles.prevC;
    w.nextC = w.nextC ?? handles.nextC;
  });

  if (out.length) {
    out[0].thetaOn = true;
    out[out.length - 1].thetaOn = true;
  }

  return out;
}

/**
 * Limits for a new path. Limits taken from a robot follow its safer defaults (80% linear headroom and conservative
 * angular caps) until someone types a number or toggles Max, so choosing another motor never leaves untouched limits
 * above what the robot can do. Without a robot they are the app's defaults; see `appDefaultLimit`.
 */
export function defaultPathConstraints(robot?: RobotConfig): PathConstraints {
  const constraints = { ...DEFAULT_CONSTRAINTS };
  return robot ? { ...robotDefaultConstraints(constraints, robot), followRobotDefault: [...FOLLOWABLE_LIMITS] } : constraints;
}

/**
 * A short drive straight ahead from the blue wall, in the open carpet in front of a BUMP. It stops short of the HUB and
 * BUMP band, and the next path made from its end drives on over the BUMP rather than into the HUB.
 */
export function blankPath(name = "New path", robot?: RobotConfig): PathDoc {
  return {
    id: createPathId(),
    name,
    waypoints: buildWaypoints([
      { ...rotateBlueOriginPoint({ x: 0.9, y: 2.5 }), theta: 180, segType: "bezier" },
      { ...rotateBlueOriginPoint({ x: 3.4, y: 2.5 }), theta: 180 },
    ]),
    targets: [],
    markers: [],
    ranges: [],
    constraints: defaultPathConstraints(robot),
    headingMode: "targets",
    startVel: 0,
    goalVel: 0,
    exportable: true,
  };
}

/** The bare default frame, without a drivetrain: only its top speed limits planning. Fixtures and older files use it. */
export function defaultRobot(): RobotConfig {
  return { drive: "swerve", w: 0.84, l: 0.84, heightM: 0.5, maxSpeed: 5.0 };
}

/** A robot as the app creates one: the default frame with the starting drivetrain, so all its physical limits apply at once. */
export function newRobot(): RobotConfig {
  const robot = defaultRobot();
  return { ...robot, driveModel: startingDriveModel(robot) };
}

export function createDemoProject(): BordeauxProject {
  const routine = {
    id: createRoutineId(),
    name: "New routine",
    nodes: [],
  };
  const path = blankPath("New path");
  return {
    schemaVersion: "1.0",
    field: { ...ACTIVE_FIELD_REFERENCE },
    name: "Untitled",
    robot: defaultRobot(),
    paths: [path],
    pathLinks: [],
    routines: [routine],
    activeRoutineId: routine.id,
    plannerId: "profiledSpline",
    editor: { activePathId: path.id },
  };
}

/** The project the app starts a user with: the demo project with a robot whose physical limits apply. `createDemoProject` stays the bare fixture. */
export function createStarterProject(): BordeauxProject {
  const robot = newRobot();
  const project = createDemoProject();
  return {
    ...project,
    robot,
    paths: project.paths.map((path) => ({ ...path, constraints: defaultPathConstraints(robot) })),
  };
}
