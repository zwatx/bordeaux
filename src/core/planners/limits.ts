/** Shared ceiling for any in-memory trajectory produced by the desktop planners. */
export const MAX_TRAJECTORY_SAMPLES = 250_000;
export const DEFAULT_SAMPLES_PER_SEGMENT = 56;

/** Throws unless a path can be sampled this densely. Run it before sampling, which allocates every point. */
export function assertSampleBudget(waypointCount: number, samplesPerSegment: number) {
  if (!Number.isInteger(samplesPerSegment) || samplesPerSegment < 1) {
    throw new Error("Planner samples per segment must be a positive integer");
  }
  if (waypointCount - 1 > Math.floor((MAX_TRAJECTORY_SAMPLES - 1) / samplesPerSegment)) {
    throw new Error(`Path requires more than ${MAX_TRAJECTORY_SAMPLES} trajectory samples`);
  }
}

/** How far the Optimize result that keeps the drawn shape may be from the drawn curve. */
export const DRAWN_SHAPE_LIMIT_M = 0.15;
/** Legacy heading unwrapping iterates over complete turns, so bound authored angles before planning. */
export const MAX_AUTHORED_ANGLE_DEG = 360_000;

/** The least time a result must save against Normal's `normalTimeS` to be offered instead of it. */
export const materialGainS = (normalTimeS: number) => Math.max(0.02, normalTimeS * 0.005);
