import { AUTO_HANDLE_LEG_CAP, MIN_AUTO_HANDLE_M, autoHandles, clampAutoControlForJoint, pairedAutoHandleLength } from "../math/geometry";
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

  const singleAuthored: number[] = [];
  // Pass 1: fill pure-auto waypoints, endpoints, and stops so neighbor control points exist
  // before synthesizing the missing side of any single-authored moving joint.
  out.forEach((w, i) => {
    const hasPrev = Boolean(w.prevC), hasNext = Boolean(w.nextC);
    if (hasPrev && hasNext) return;
    if (hasPrev !== hasNext && !w.stop && i > 0 && i < out.length - 1) {
      singleAuthored.push(i);
      return;
    }
    const handles = autoHandles(out, i);
    w.prevC = w.prevC ?? handles.prevC;
    w.nextC = w.nextC ?? handles.nextC;
  });

  // Pass 2: synthesize the opposite handle on single-authored interior moving waypoints using
  // the actual neighbor control geometry that drives sample()'s endpoint curvature.
  for (const i of singleAuthored) {
    const w = out[i];
    const hasNext = Boolean(w.nextC);
    const authored = hasNext ? w.nextC! : w.prevC!;
    const sign = hasNext ? 1 : -1;
    const ax = (authored.x - w.x) * sign, ay = (authored.y - w.y) * sign;
    const authoredLen = Math.hypot(ax, ay);
    if (authoredLen > 1e-9) {
      const ux = ax / authoredLen, uy = ay / authoredLen;
      const dirX = -sign * ux, dirY = -sign * uy;
      const nbrIdx = hasNext ? i - 1 : i + 1;
      const neighbor = out[nbrIdx];
      const authoredNeighbor = hasNext ? out[i + 1] : out[i - 1];
      const nbrKey = hasNext ? "nextC" : "prevC";
      const nbrOppKey = hasNext ? "prevC" : "nextC";
      const legLen = Math.hypot(neighbor.x - w.x, neighbor.y - w.y);
      const cap = legLen * AUTO_HANDLE_LEG_CAP;
      const nbrIsEndpoint = nbrIdx === 0 || nbrIdx === out.length - 1;
      const nbrFree = !raw[nbrIdx][nbrKey] && (nbrIsEndpoint || Boolean(neighbor.stop) || !raw[nbrIdx][nbrOppKey]);
      const neighborCtrl = neighbor[nbrKey] ?? neighbor;
      const authoredCtrl = hasNext ? (authoredNeighbor.prevC ?? authoredNeighbor) : (authoredNeighbor.nextC ?? authoredNeighbor);
      const neighborPerp = Math.max(
        Math.abs(ux * (neighborCtrl.y - w.y) - uy * (neighborCtrl.x - w.x)),
        Math.abs(ux * (neighbor.y - w.y) - uy * (neighbor.x - w.x)),
      );
      const authoredPerp = Math.abs(ux * (authoredCtrl.y - w.y) - uy * (authoredCtrl.x - w.x));
      const capLen = Math.max(Math.min(authoredLen, MIN_AUTO_HANDLE_M), cap);
      let len = pairedAutoHandleLength(legLen, authoredLen, neighborPerp, authoredPerp);

      if (authoredLen > cap && nbrFree && legLen > 0) {
        const otherNbr = !nbrIsEndpoint && !neighbor.stop ? (hasNext ? out[nbrIdx - 1] : out[nbrIdx + 1]) : null;
        const otherLegLen = otherNbr ? Math.hypot(otherNbr.x - neighbor.x, otherNbr.y - neighbor.y) : 0;
        const maxNbrLen = nbrIsEndpoint || neighbor.stop
          ? legLen
          : (otherLegLen > 0 ? Math.min(legLen, AUTO_HANDLE_LEG_CAP * Math.sqrt(legLen * otherLegLen)) : 0);
        const clamped = clampAutoControlForJoint(w, dirX, dirY, neighbor, neighborCtrl, capLen, authoredLen, legLen);
        const oLen = clamped ? Math.hypot(neighbor.x - clamped.x, neighbor.y - clamped.y) : Infinity;
        if (clamped && oLen <= maxNbrLen + 1e-9) {
          len = capLen;
          neighbor[nbrKey] = clamped;
          const ox = neighbor.x - clamped.x, oy = neighbor.y - clamped.y;
          if (nbrIsEndpoint) {
            neighbor[nbrOppKey] = { x: neighbor.x + ox, y: neighbor.y + oy };
          } else if (!neighbor.stop && oLen > 1e-9) {
            const oppLen = Math.max(
              MIN_AUTO_HANDLE_M,
              Math.min(otherLegLen * AUTO_HANDLE_LEG_CAP, oLen * Math.sqrt(otherLegLen / legLen)),
            );
            neighbor[nbrOppKey] = {
              x: neighbor.x + (ox / oLen) * oppLen,
              y: neighbor.y + (oy / oLen) * oppLen,
            };
            neighbor.linked = true;
            neighbor.corner = false;
          }
        }
      }
      if (hasNext) w.prevC = { x: w.x - ux * len, y: w.y - uy * len };
      else w.nextC = { x: w.x + ux * len, y: w.y + uy * len };
    } else {
      const handles = autoHandles(out, i);
      w.prevC = w.prevC ?? handles.prevC;
      w.nextC = w.nextC ?? handles.nextC;
    }
  }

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
