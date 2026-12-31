import { wrapRadians } from "./angles";

/** The longest time between two samples a robot file may have. */
export const EXPORT_INTERVAL_S = 0.020;

/** How many exported steps an interval of `duration` seconds becomes. */
export const exportDivisions = (duration: number) => Math.max(1, Math.ceil(duration / EXPORT_INTERVAL_S - 1e-9));

/**
 * How much to bend the angular velocity between two samples so that it turns the robot through the planned heading
 * change. The planner's endpoint rates average the turns on either side, so where the turn rate changes quickly, a
 * straight line between them can miss the planned heading by several degrees. Point `step` of `divisions` gets
 * `step * (divisions - step)` times this value: both endpoint rates stay as planned, and the trapezoid sum of the
 * points equals `turned`. One undivided interval has no interior point to adjust.
 */
export function turnRateCorrection(turned: number, duration: number, before: number, after: number, divisions: number) {
  if (divisions < 2 || !(duration > 0)) return 0;
  const missingRate = turned / duration - (before + after) / 2;
  return missingRate * 6 / (divisions ** 2 - 1);
}

interface TurnSample { t: number; headingRad: number; angularVelocityRadps: number }

/**
 * The angular velocities at the ends of an interval's first and last exported steps. The bend changes evenly from step
 * to step, so the largest angular acceleration of the interval is in one of the two.
 */
export function exportedTurnSteps(before: TurnSample, after: TurnSample) {
  const duration = after.t - before.t, divisions = exportDivisions(duration), start = before.angularVelocityRadps, end = after.angularVelocityRadps;
  const bend = turnRateCorrection(wrapRadians(after.headingRad - before.headingRad), duration, start, end, divisions) * (divisions - 1);
  const step = (end - start) / divisions, durationS = duration / divisions;
  return divisions < 2 ? [{ from: start, to: end, durationS }]
    : [{ from: start, to: start + step + bend, durationS }, { from: end - step + bend, to: end, durationS }];
}

/**
 * The heading and angular velocity at time share `ratio` of an interval, on the smooth curve that the exported steps
 * follow. Playback uses it so that the robot on screen turns like the one that runs the file.
 */
export function turnBetween(before: TurnSample, after: TurnSample, ratio: number) {
  const duration = after.t - before.t, turned = wrapRadians(after.headingRad - before.headingRad);
  const start = before.angularVelocityRadps, change = after.angularVelocityRadps - start;
  if (!(duration > 0)) return { headingRad: before.headingRad + turned * ratio, angularVelocityRadps: start + change * ratio };
  const missingRate = turned / duration - start - change / 2;
  return {
    headingRad: before.headingRad + duration * ratio * (start + change * ratio / 2 + missingRate * ratio * (3 - 2 * ratio)),
    angularVelocityRadps: start + change * ratio + 6 * missingRate * ratio * (1 - ratio),
  };
}
