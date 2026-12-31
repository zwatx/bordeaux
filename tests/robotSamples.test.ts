import { expect, it } from "vitest";
import { assertSubdivisionKeepsMotion, densifyRobotSamples } from "../src/core/export/robotSamples";
import type { TrajectorySample } from "../src/core/types";

const sample = (i: number, t: number, velocityMps = 0): TrajectorySample => ({
  i, t, velocityMps, s: t, f: t, x: t, y: 0, headingRad: 0,
  accelerationMps2: 0, angularVelocityRadps: 0, curvatureInvM: 0,
});
const area = (samples: TrajectorySample[]) => samples.slice(1).reduce((sum, after, index) => {
  const before = samples[index];
  return sum + (after.t - before.t) * (after.velocityMps + before.velocityMps) / 2;
}, 0);

it("preserves an off-grid triangular peak, endpoints, velocity area and acceleration", () => {
  const original = [sample(0, 0), sample(1, 0.137, 1.5), sample(2, 0.401)];
  const { samples, sourceIndices } = densifyRobotSamples(original, [0, 0, 0]);
  expect(area(samples)).toBeCloseTo(area(original), 14);
  expect(Math.max(...samples.map(row => row.velocityMps))).toBe(1.5);
  original.forEach((row, index) => expect(samples[sourceIndices[index]]).toEqual({ ...row, i: sourceIndices[index] }));
  samples.slice(1).forEach((row, index) => {
    const before = samples[index], dt = row.t - before.t;
    expect(dt).toBeGreaterThan(0);
    expect(dt).toBeLessThanOrEqual(0.020000001);
    expect((row.velocityMps - before.velocityMps) / dt).toBeCloseTo(row.t <= 0.137 ? 1.5 / 0.137 : -1.5 / 0.264, 10);
  });
  expect(densifyRobotSamples(samples, samples.map(() => 0)).samples).toEqual(samples);
});

it("keeps duplicate-time boundaries and interpolates independent fractions and wrapped headings", () => {
  const original = [sample(0, 0), sample(1, 0), { ...sample(2, 0.06), f: 0 }];
  original[0].headingRad = original[1].headingRad = 179 * Math.PI / 180;
  original[2].headingRad = -179 * Math.PI / 180;
  const result = densifyRobotSamples(original, original.map(row => row.headingRad));
  expect(result.sourceIndices).toEqual([0, 1, 4]);
  expect(result.samples.map(row => row.f)).toEqual([0, 0, 0, 0, 0]);
  expect(result.samples[2].s).toBeCloseTo(0.02);
  expect(result.samples[2].headingRad).toBeCloseTo((179 + 2 / 3) * Math.PI / 180);
  expect(result.travelHeadings[2]).toBeCloseTo(result.samples[2].headingRad);
  expect(result.samples[4].headingRad).toBe(original[2].headingRad);
});

it("rejects invalid time and oversized expansions before allocating output", () => {
  expect(() => densifyRobotSamples([sample(0, 0), sample(1, 2000)], [0, 0])).toThrow(/100000/);
  expect(() => densifyRobotSamples([sample(0, 0), sample(1, Number.MAX_VALUE)], [0, 0])).toThrow(/100000/);
  expect(() => densifyRobotSamples([sample(0, 0), sample(1, -1)], [0, 0])).toThrow(/nondecreasing/);
  expect(() => densifyRobotSamples([sample(0, 0), sample(1, NaN)], [0, 0])).toThrow(/invalid/);
});

// Each exported interval must travel at the speeds it exports (#187).
function expectConsistentMotion(samples: TrajectorySample[]) {
  samples.slice(1).forEach((after, index) => {
    const before = samples[index], dt = after.t - before.t, distance = after.s - before.s;
    expect(dt).toBeGreaterThan(0);
    expect(dt).toBeLessThanOrEqual(0.020000001);
    expect(distance).toBeGreaterThan(0);
    expect(Math.hypot(after.x - before.x, after.y - before.y) / dt).toBeCloseTo((before.velocityMps + after.velocityMps) / 2, 12);
    // The planner's distance-based acceleration check agrees with the velocity samples' time derivative.
    expect((after.velocityMps ** 2 - before.velocityMps ** 2) / (2 * distance)).toBeCloseTo((after.velocityMps - before.velocityMps) / dt, 9);
  });
}
const interval = (duration: number, from: number, to: number) => {
  const distance = (from + to) * duration / 2;
  return [{ ...sample(0, 0, from), s: 0, f: 0, x: 0 }, { ...sample(1, duration, to), s: distance, f: 1, x: distance }];
};

it("subdivides a launch interval at the speeds it exports", () => {
  const original = interval(0.050782, 0, 0.229855);
  const { samples, sourceIndices } = densifyRobotSamples(original, [0, 0]);
  expect(sourceIndices).toEqual([0, 3]);
  original.forEach((row, index) => expect(samples[sourceIndices[index]]).toEqual({ ...row, i: sourceIndices[index] }));
  expectConsistentMotion(samples);
  expect(Math.max(...samples.slice(1).map((row, index) => (row.velocityMps ** 2 - samples[index].velocityMps ** 2) / (2 * (row.s - samples[index].s)))))
    .toBeCloseTo(0.229855 / 0.050782, 9);
});

it("subdivides a braking interval to a stop at the speeds it exports", () => {
  const original = interval(0.13, 1.2, 0);
  const { samples, sourceIndices } = densifyRobotSamples(original, [0, 0]);
  expect(sourceIndices).toEqual([0, 7]);
  expect(samples.at(-1)).toEqual({ ...original[1], i: 7 });
  expectConsistentMotion(samples);
  samples.slice(1).forEach((row, index) => expect(row.f).toBeGreaterThan(samples[index].f));
});

const turnRates = (samples: TrajectorySample[]) => samples.slice(1).map((after, index) => {
  const before = samples[index], turned = Math.atan2(Math.sin(after.headingRad - before.headingRad), Math.cos(after.headingRad - before.headingRad));
  return { rate: turned / (after.t - before.t), omega: (before.angularVelocityRadps + after.angularVelocityRadps) / 2 };
});

it("turns at the angular velocities it exports, also while launching", () => {
  const ramp = interval(0.1, 0, 0.5).map(row => ({ ...row, s: 0, x: 0, velocityMps: 0 }));
  ramp[0].headingRad = 3;
  ramp[1].angularVelocityRadps = 4;
  ramp[1].headingRad = 3 + 0.1 * 4 / 2 - 2 * Math.PI;
  const steady = interval(0.06, 0, 0.6).map(row => ({ ...row, angularVelocityRadps: 2 }));
  steady[1].headingRad = 0.12;
  for (const original of [ramp, steady]) {
    const { samples } = densifyRobotSamples(original, [0, 0]);
    expect(samples.at(-1)!.headingRad).toBe(original[1].headingRad);
    for (const { rate, omega } of turnRates(samples)) expect(rate).toBeCloseTo(omega, 12);
  }
});

it("bends angular velocity between planned samples so that it turns the robot to the planned heading", () => {
  const original = interval(0.1, 0, 0);
  original[0].angularVelocityRadps = 0.5;
  original[1].angularVelocityRadps = 2;
  // A straight line between the planned rates would turn 0.125 rad.
  original[1].headingRad = 0.2;
  const { samples } = densifyRobotSamples(original, [0, 0]);
  expect(samples[0]).toEqual(original[0]);
  expect(samples.at(-1)).toEqual({ ...original[1], i: samples.length - 1 });
  for (const { rate, omega } of turnRates(samples)) expect(rate).toBeCloseTo(omega, 12);
});

it("leaves the planned rates alone when an interval is too short to subdivide", () => {
  const original = interval(0.015, 0, 0);
  original[1].angularVelocityRadps = 2;
  original[1].headingRad = 0.2;
  expect(densifyRobotSamples(original, [0, 0]).samples).toEqual(original);
});

it("rejects final samples that outrun their planned speed", () => {
  const original = interval(0.050782, 0, 0.229855);
  const { samples, sourceIndices } = densifyRobotSamples(original, [0, 0]);
  expect(() => assertSubdivisionKeepsMotion(original, samples, sourceIndices)).not.toThrow();
  const linear = samples.map(row => ({ ...row, s: original[1].s * row.t / original[1].t }));
  expect(() => assertSubdivisionKeepsMotion(original, linear, sourceIndices)).toThrow(/^BDX sample 1 does not follow the planned speed: it moves 0\.11\d+ m\/s where the plan moves 0\.03\d+ m\/s$/);
  // Uneven spacing at constant speed keeps every acceleration at zero but still outruns the plan.
  const steady = interval(0.06, 1, 1), dense = densifyRobotSamples(steady, [0, 0]);
  dense.samples[1].s = 0.001;
  expect(() => assertSubdivisionKeepsMotion(steady, dense.samples, dense.sourceIndices)).toThrow(/^BDX sample 1 /);
});
