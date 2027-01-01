import { planningRobotForPath } from "../commandLoads";
import { robotLimitCeilings, type LimitCeilings } from "../robotLimits";
import type { BordeauxProject, FollowableLimit, PathConstraints, RobotConfig } from "../types";
import { DEFAULT_CONSTRAINTS } from "./defaults";

/**
 * The limits a path's boxes show. One still at the app's default reads as the robot's max when that is lower, which is
 * what planning uses; nobody typed it, so it is not marked as too high. A typed number is shown, and marked, as typed.
 * Nothing stored changes.
 */
export function shownPathLimits(constraints: PathConstraints, ceilings: LimitCeilings): PathConstraints {
  const lower = (key: "maxVel" | "maxAccel" | "maxAngVel" | "maxAngAccel", ceiling = Infinity) =>
    constraints[key] === DEFAULT_CONSTRAINTS[key] ? Math.min(constraints[key], ceiling) : constraints[key];
  // Acceleration and braking are one box, read against the lower of their ceilings.
  const maxAccel = lower("maxAccel", Math.min(ceilings.maxAccel ?? Infinity, ceilings.maxDecel ?? Infinity));
  return {
    ...constraints,
    maxVel: lower("maxVel", ceilings.maxVel),
    maxAccel,
    maxDecel: constraints.maxDecel === constraints.maxAccel ? maxAccel : constraints.maxDecel,
    // An unset corner limit reads the acceleration limit.
    maxCentripetalAccel: constraints.maxCentripetalAccel ?? lower("maxAccel", ceilings.maxCentripetalAccel),
    maxAngVel: lower("maxAngVel", ceilings.maxAngVel),
    maxAngAccel: lower("maxAngAccel", ceilings.maxAngAccel),
  };
}

/** A fixed path limit above what the robot allows; planning caps it at `ceiling`. */
export interface LimitAboveRobot { pathId: string; key: FollowableLimit; value: number; ceiling: number }

/**
 * Every fixed path limit above `robot`'s ceiling for that path (its command reserve included), for a project-wide
 * notice. `robot` defaults to the selected robot; pass another robot's details (with its `id`) to preview a switch.
 * Limits that follow the robot are never above it. Acceleration is read as the editor shows it: against the lower of
 * the acceleration and braking ceilings, and the corner limit falls back to acceleration when unset. Zone limits are
 * not checked.
 */
export function limitsAboveRobot(project: BordeauxProject, robot: RobotConfig = project.robot): LimitAboveRobot[] {
  const found: LimitAboveRobot[] = [];
  for (const path of project.paths) {
    if (!path.constraints) continue;
    const ceilings = robotLimitCeilings(planningRobotForPath(robot, path));
    const constraints = shownPathLimits(path.constraints, ceilings);
    const followed = new Set(constraints.followRobotMax ?? []);
    const accelCeiling = Math.min(ceilings.maxAccel ?? Infinity, ceilings.maxDecel ?? Infinity);
    const checks: [FollowableLimit, number | undefined, number | undefined][] = [
      ["maxVel", constraints.maxVel, ceilings.maxVel],
      ["maxAccel", constraints.maxAccel, Number.isFinite(accelCeiling) ? accelCeiling : undefined],
      ["maxCentripetalAccel", path.constraints.maxCentripetalAccel === undefined && followed.has("maxAccel") ? undefined : constraints.maxCentripetalAccel, ceilings.maxCentripetalAccel],
      ["maxAngVel", constraints.maxAngVel, ceilings.maxAngVel],
      ["maxAngAccel", constraints.maxAngAccel, ceilings.maxAngAccel],
    ];
    for (const [key, value, ceiling] of checks) {
      if (followed.has(key) || value === undefined || ceiling === undefined || !(value > ceiling * (1 + 1e-9))) continue;
      found.push({ pathId: path.id, key, value, ceiling });
    }
  }
  return found;
}
