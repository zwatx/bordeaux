import type { ConstraintRange, PlannerInput } from "../types";
import { planPath, type PlanIssue } from "./planPath";

/**
 * What "Slow here" can do about one problem: the zone that clears it, or the authored speed that causes it.
 * `cause` is null when neither a zone nor a lower entry or exit speed clears the problem.
 */
export type SlowHereResult = { zone: Required<Pick<ConstraintRange, "f0" | "f1" | "maxVel">> } | { cause: "entry" | "exit" | "both" | null };

// Shares of the speed the robot reaches there now, gentlest first.
const CAPS = [0.7, 0.5, 0.35, 0.2];
const MIN_CAP_MPS = 0.3;
const AT_END = 1e-3;

const overlaps = (a: Pick<PlanIssue, "f0" | "f1">, b: Pick<PlanIssue, "f0" | "f1">) => a.f0 <= b.f1 + 1e-6 && a.f1 >= b.f0 - 1e-6;

/** Plans each candidate for real, so the action is offered only when it works. */
export function findSlowZone(input: PlannerInput, issue: PlanIssue): SlowHereResult {
  const { path } = input;
  const before = planPath(input);
  // A problem at one point needs a stretch to slow down over.
  const pad = issue.f1 - issue.f0 < 0.04 ? 0.03 : 0;
  const f0 = Math.max(0, issue.f0 - pad), f1 = Math.min(1, issue.f1 + pad);
  const clears = (changes: Partial<PlannerInput["path"]>) => {
    const { issues } = planPath({ ...input, path: { ...path, ...changes } });
    return issues.every((after) => !(after.code === issue.code && overlaps(after, { f0, f1 }))
      && before.issues.some((known) => known.code === after.code && overlaps(known, after)));
  };
  const entry = path.waypoints[0]?.stop ? 0 : path.startVel || 0;
  const exit = path.waypoints[path.waypoints.length - 1]?.stop ? 0 : path.goalVel || 0;
  const peak = (before.bestEffort?.samples ?? []).reduce((best, sample) => sample.f >= f0 && sample.f <= f1 ? Math.max(best, sample.velocityMps) : best, 0)
    || path.constraints.maxVel;
  const caps = new Set(CAPS.map((share) => Math.max(MIN_CAP_MPS, Math.round(peak * share * 20) / 20)));
  for (const maxVel of caps) {
    // A zone over an end also caps the speed typed there. That would change the handoff to another path unasked.
    if (f0 <= AT_END && entry > maxVel || f1 >= 1 - AT_END && exit > maxVel) break;
    if (clears({ ranges: [...(path.ranges ?? []), { f0, f1, anchor: "param", maxVel, name: "Slow" }] })) return { zone: { f0, f1, maxVel } };
  }
  // Matching the other end first: stopping from a fast entry can need more room than the path has.
  const lower = (speed: number, other: number) => [...new Set([other, 0])].filter((candidate) => candidate < speed);
  if (lower(exit, entry).some((goalVel) => clears({ goalVel }))) return { cause: "exit" };
  if (lower(entry, exit).some((startVel) => clears({ startVel }))) return { cause: "entry" };
  if (entry > 0 && exit > 0 && clears({ startVel: 0, goalVel: 0 })) return { cause: "both" };
  return { cause: null };
}
