import type { TrajectorySample } from "../types";

const MAX_INTERVAL_S = 0.020;
const MAX_SAMPLES = 100_000;
const fields = ["t", "s", "f", "x", "y", "headingRad", "velocityMps", "accelerationMps2", "angularVelocityRadps", "curvatureInvM"] as const;
const angleBetween = (before: number, after: number, ratio: number) => before
  + Math.atan2(Math.sin(after - before), Math.cos(after - before)) * ratio;
/** Fields that follow the distance travelled; the rest are linear in time, and heading is set separately. */
const travelFields = new Set<keyof TrajectorySample>(["s", "f", "x", "y", "curvatureInvM"]);

/**
 * The share of an interval's distance covered at time fraction `ratio` when speed changes linearly
 * from `before` to `after` (constant acceleration). Positions placed this way travel at the exported
 * speeds, so each subinterval's distance matches the average of its two velocity samples. Without
 * speed (a stationary action), distance stays linear in time.
 */
function distanceRatio(before: number, after: number, ratio: number) {
  const sum = before + after;
  if (!(before >= 0 && after >= 0 && sum > 0)) return ratio;
  return ratio * (2 * before + (after - before) * ratio) / sum;
}

/**
 * How much to bend the angular velocity between two samples so that it turns the robot through the planned heading
 * change. The planner's endpoint rates average the turns on either side, so where the turn rate changes quickly, a
 * straight line between them can miss the planned heading by several degrees. Point `step` of `divisions` gets
 * `step * (divisions - step)` times this value: both endpoint rates stay as planned, and the trapezoid sum of the
 * points equals `turned`. One undivided interval has no interior point to adjust.
 */
function turnRateCorrection(turned: number, duration: number, before: number, after: number, divisions: number) {
  if (divisions < 2 || !(duration > 0)) return 0;
  const missingRate = turned / duration - (before + after) / 2;
  return missingRate * 6 / (divisions ** 2 - 1);
}

/** Subdivide timestamp intervals to the 20 ms BDX spacing without removing velocity corners or authored boundaries. */
export function densifyRobotSamples(samples: readonly TrajectorySample[], headings: readonly number[], curvatures: readonly number[] = samples.map(sample => sample.curvatureInvM)) {
  if (samples.length < 2 || samples.length > MAX_SAMPLES || headings.length !== samples.length || curvatures.length !== samples.length) {
    throw new Error("BDX sample count or travel headings are invalid");
  }
  // Check the complete allocation first, including pathological low-speed paths.
  const divisions = samples.map((sample, index) => {
    if (sample.i !== index || fields.some((field) => !Number.isFinite(sample[field])) || !Number.isFinite(headings[index]) || !Number.isFinite(curvatures[index])) {
      throw new Error("BDX sample values/indexes are invalid");
    }
    const duration = index ? sample.t - samples[index - 1].t : 0;
    if (duration < 0) throw new Error("BDX sample time must be nondecreasing");
    return index ? Math.max(1, Math.ceil(duration / MAX_INTERVAL_S - 1e-9)) : 0;
  });
  const count = 1 + divisions.reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(count) || count > MAX_SAMPLES) throw new Error(`BDX 20 ms sampling exceeds ${MAX_SAMPLES} samples`);

  const output: TrajectorySample[] = [{ ...samples[0], i: 0 }];
  const travelHeadings = [headings[0]];
  const outputCurvatures = [curvatures[0]];
  const sourceIndices = [0];
  for (let index = 1; index < samples.length; index += 1) {
    const before = samples[index - 1], after = samples[index];
    const duration = after.t - before.t, turned = angleBetween(before.headingRad, after.headingRad, 1) - before.headingRad;
    const correction = turnRateCorrection(turned, duration, before.angularVelocityRadps, after.angularVelocityRadps, divisions[index]);
    let heading = before.headingRad, rate = before.angularVelocityRadps;
    for (let step = 1; step < divisions[index]; step += 1) {
      const ratio = step / divisions[index];
      const travelled = distanceRatio(before.velocityMps, after.velocityMps, ratio);
      const sample = { ...before, i: output.length };
      // Time, speed, acceleration and angular velocity stay linear in time, as the timestamped
      // reader interpolates them. Position, distance, fraction and curvature follow the distance
      // those speeds cover; f still moves independently of s (stationary actions can advance s alone).
      for (const field of fields) {
        const share = travelFields.has(field) ? travelled : ratio;
        sample[field] = before[field] + (after[field] - before[field]) * share;
      }
      // Heading integrates the exported angular velocity as the timestamped reader interpolates it.
      sample.angularVelocityRadps += correction * step * (divisions[index] - step);
      heading += (rate + sample.angularVelocityRadps) / 2 * duration / divisions[index];
      rate = sample.angularVelocityRadps;
      sample.headingRad = heading;
      output.push(sample);
      travelHeadings.push(angleBetween(headings[index - 1], headings[index], travelled));
      outputCurvatures.push(curvatures[index - 1] + (curvatures[index] - curvatures[index - 1]) * travelled);
    }
    sourceIndices.push(output.length);
    output.push({ ...after, i: output.length });
    travelHeadings.push(headings[index]);
    outputCurvatures.push(curvatures[index]);
  }
  return { samples: output, travelHeadings, sourceIndices, curvatures: outputCurvatures };
}

/**
 * Every subinterval of a moving planned interval must travel at its exported speeds the way the planned interval
 * travels at its own, so it keeps the planned distance-based acceleration that planner validation checks.
 */
export function assertSubdivisionKeepsMotion(planned: readonly TrajectorySample[], dense: readonly TrajectorySample[], sourceIndices: readonly number[]) {
  for (let index = 1; index < planned.length; index += 1) {
    const before = planned[index - 1], after = planned[index], duration = after.t - before.t, distance = after.s - before.s;
    if (!(duration > 0 && distance > 1e-9)) continue;
    // Planned distance per unit of exported average speed; without speed, distance is linear in time.
    const plannedSpeed = (before.velocityMps + after.velocityMps) / 2;
    const scale = plannedSpeed > 0 ? distance / (duration * plannedSpeed) : distance / duration;
    for (let row = sourceIndices[index - 1] + 1; row <= sourceIndices[index]; row += 1) {
      const start = dense[row - 1], end = dense[row], elapsed = end.t - start.t;
      const expected = scale * elapsed * (plannedSpeed > 0 ? (start.velocityMps + end.velocityMps) / 2 : 1);
      const moved = end.s - start.s;
      if (!(elapsed > 0 && Math.abs(moved - expected) <= 1e-6 * expected + 1e-12)) {
        throw new Error(`BDX sample ${row} does not follow the planned speed: it moves ${(moved / elapsed).toFixed(4)} m/s where the plan moves ${(expected / elapsed).toFixed(4)} m/s`);
      }
    }
  }
}
