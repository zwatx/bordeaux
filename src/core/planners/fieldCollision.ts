import { ACTIVE_FIELD_REFERENCE } from "../field/rebuilt2026";
import type { PlannerInput, TrajectorySample } from "../types";
import type { PlanIssue } from "./planPath";
import { stable } from "./routeGeometry";
import { fieldCollisions } from "./routeSafety";

/**
 * One warning per obstacle the robot overlaps along a timed path, named so the user can find it.
 * Timing and status are unchanged: the field model is an estimate, and some teams mean to touch a wall.
 * Only the field this check models is checked.
 */
export function fieldCollisionIssues(input: Pick<PlannerInput, "path" | "robot" | "field">, samples: readonly TrajectorySample[] | undefined): PlanIssue[] {
  const { path, robot, field } = input;
  if (!samples?.length || !robot || (field !== undefined && stable(field) !== stable(ACTIVE_FIELD_REFERENCE))) return [];
  try {
    return fieldCollisions(robot, samples, path.waypoints).map(({ obstacle, tooTall, f0, f1, blockedWaypoint }) => ({
      code: "field-collision", severity: "warning", f0, f1, obstacle,
      ...(tooTall ? { tooTall } : {}), ...(blockedWaypoint === undefined ? {} : { blockedWaypoint }),
      message: !tooTall ? `Robot hits the ${obstacle}`
        : robot.heightM === undefined ? `Robot may not fit under the ${obstacle}` : `Robot doesn’t fit under the ${obstacle}`,
    }));
  } catch {
    // A robot the footprint model cannot read is reported by planning itself.
    return [];
  }
}
