import type { ControlPoint, PathConstraints, PathDoc, TrajectorySample } from "../types";
import { wrapRadians } from "../math/angles";
import { segmentHeadingLaws, spansOverLookAtPoint } from "./headingTransitions";
import { orderedWaypointSampleIndices } from "./waypointSamples";

export interface LookAtNote {
  kind: "over-point" | "slowed";
  f0: number;
  f1: number;
  segment: number;
  /** Slowest speed on the stretch, when the note is about speed. */
  speedMps?: number;
}

/** A dip this far below the path's speed is worth explaining. */
const SLOWED_SHARE = 0.7;

/** The stretch where turning to keep facing the point, rather than a stop or another limit, holds the speed down. */
function slowedStretch(samples: readonly TrajectorySample[], first: number, last: number, constraints: PathConstraints): Omit<LookAtNote, "segment"> | null {
  const turnLimit = constraints.maxAngVel * Math.PI / 180, slow = constraints.maxVel * SLOWED_SHARE;
  // Fastest speed so far from each side: a speed below both is a dip, not the way out of or into a stop.
  const before: number[] = [], after: number[] = [];
  for (let index = first, fastest = 0; index <= last; index += 1) before[index] = fastest = Math.max(fastest, samples[index].velocityMps);
  for (let index = last, fastest = 0; index >= first; index -= 1) after[index] = fastest = Math.max(fastest, samples[index].velocityMps);
  let note: Omit<LookAtNote, "segment"> & { speedMps: number } | null = null;
  for (let index = first + 1; index <= last; index += 1) {
    const sample = samples[index], travelled = sample.s - samples[index - 1].s;
    if (!(travelled > 1e-6) || sample.velocityMps < 1e-3 || sample.velocityMps >= slow) continue;
    const turned = Math.abs(wrapRadians(sample.headingRad - samples[index - 1].headingRad));
    if (turned / travelled * constraints.maxVel <= turnLimit) continue;
    const atTurnLimit = Math.abs(sample.angularVelocityRadps) >= turnLimit * 0.95;
    if (!atTurnLimit && sample.velocityMps >= Math.min(before[index], after[index]) * 0.8) continue;
    if (!note) note = { kind: "slowed", f0: sample.f, f1: sample.f, speedMps: sample.velocityMps };
    note.f1 = sample.f;
    note.speedMps = Math.min(note.speedMps, sample.velocityMps);
  }
  return note;
}

/** What a driver should know about stretches that face a point: driving over it, and slowing down to keep facing it. */
export function lookAtNotes(path: PathDoc, samples: readonly TrajectorySample[], tank: boolean): LookAtNote[] {
  const laws = segmentHeadingLaws(path, tank);
  if (samples.length < 2 || !laws.some((law) => law.startsWith("lookAt:"))) return [];
  const boundaries = orderedWaypointSampleIndices(path.waypoints, samples, { fallback: "full" });
  const notes: LookAtNote[] = [];
  const segmentAt = (sampleIndex: number) => Math.max(0, boundaries.slice(1, -1).filter((boundary) => boundary <= sampleIndex).length);
  for (let first = 0, next = 1; first < laws.length; first = next, next = first + 1) {
    const point: ControlPoint | undefined = path.waypoints[first].segmentLookAt;
    if (!laws[first].startsWith("lookAt:") || !point) continue;
    while (laws[next] === laws[first]) next += 1;
    const over = spansOverLookAtPoint(samples, boundaries[first], boundaries[next], point);
    for (const { before, after } of over) notes.push({ kind: "over-point", f0: samples[before].f, f1: samples[after].f, segment: segmentAt(before) });
    if (over.length) continue;
    const slowed = slowedStretch(samples, boundaries[first], boundaries[next], path.constraints);
    if (slowed) notes.push({ ...slowed, segment: segmentAt(samples.findIndex((sample) => sample.f >= slowed.f0)) });
  }
  return notes;
}
