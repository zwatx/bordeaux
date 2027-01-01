import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recomputeAutoHandles } from "../src/core/math/autoHandles";
import { sample } from "../src/core/math/geometry";
import { optimizeRouteFinal } from "../src/core/planners/routeFinal";
import { applyRoute } from "../src/core/planners/routeGeometry";
import { planPath } from "../src/core/planners/planPath";
import { blankPath, buildWaypoints, clampWorldPoint, clone, createDemoProject, createStarterProject } from "../src/core/project/defaults";
import { decodeProjectValue, encodeProjectFile } from "../src/core/project/fileFormat";
import { projectDocuments } from "../src/core/project/folderLayout";
import { flipPath } from "../src/core/project/flipField";
import { validateProjectSource } from "../src/core/validation";
import * as pathEditing from "../src/renderer/lib/pathEditing";
import { lookAtPath } from "../src/renderer/lib/pathLookAt";
// @ts-expect-error pathLinks is an intentional JavaScript module.
import { PathLinks } from "../src/renderer/lib/pathLinks";
// @ts-expect-error pathMath is an intentional JavaScript module.
import { PM } from "../src/renderer/lib/pathMath";
import type { ControlPoint, PathDoc, Waypoint } from "../src/core/types";

// --- Geometry measurement helpers ---

function dist(a: ControlPoint, b: ControlPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function pointToSegDist(p: ControlPoint, a: ControlPoint, b: ControlPoint): number {
  const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function segsCross(a: ControlPoint, b: ControlPoint, c: ControlPoint, d: ControlPoint): boolean {
  const ccw = (p: ControlPoint, q: ControlPoint, r: ControlPoint) =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = ccw(a, b, c), d2 = ccw(a, b, d), d3 = ccw(c, d, a), d4 = ccw(c, d, b);
  return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9))
    && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9));
}

function countSelfCrossings(pts: readonly ControlPoint[]): number {
  let count = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    for (let j = i + 2; j < pts.length - 1; j++) {
      if (segsCross(pts[i], pts[i + 1], pts[j], pts[j + 1])) count++;
    }
  }
  return count;
}

function convexHull2D(points: readonly ControlPoint[]): ControlPoint[] {
  const pts = [...points].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const unique: ControlPoint[] = [];
  for (const p of pts) {
    const last = unique[unique.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 1e-9) unique.push(p);
  }
  if (unique.length <= 2) return unique;
  const cross = (o: ControlPoint, a: ControlPoint, b: ControlPoint) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: ControlPoint[] = [];
  for (const p of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: ControlPoint[] = [];
  for (let i = unique.length - 1; i >= 0; i--) {
    const p = unique[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function pointInConvexPoly(p: ControlPoint, hull: readonly ControlPoint[], tol = 1e-5): boolean {
  if (hull.length === 0) return false;
  if (hull.length === 1) return Math.hypot(p.x - hull[0].x, p.y - hull[0].y) <= tol;
  if (hull.length === 2) return pointToSegDist(p, hull[0], hull[1]) <= tol;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const edgeLen = Math.hypot(b.x - a.x, b.y - a.y);
    const signed = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (signed < -tol * Math.max(edgeLen, 1)) return false;
  }
  return true;
}

interface CurveMetrics {
  totalLen: number;
  totalChord: number;
  totalRatio: number;
  maxSegRatio: number;
  maxExcursion: number;
  maxBackOverL: number;
  crossings: number;
  segLens: number[];
  segExcs: number[];
  segChords: number[];
  segMaxY: number[];
  segInControlHull: boolean[];
}

function measureCurve(wps: readonly Waypoint[], samplesPerSeg = 32): CurveMetrics {
  const s = sample(wps as Waypoint[], samplesPerSeg, true);
  const pts = s.pts;
  let totalChord = 0, maxSegRatio = 1, maxExcursion = 0, maxBackOverL = 0;
  const segLens: number[] = [], segExcs: number[] = [], segChords: number[] = [], segMaxY: number[] = [];
  const segInControlHull: boolean[] = [];
  for (let i = 0; i < wps.length - 1; i++) {
    const a = wps[i], b = wps[i + 1];
    const chord = dist(a, b);
    totalChord += chord;
    segChords.push(chord);
    const i0 = s.wpIdx![i], i1 = s.wpIdx![i + 1];
    const segLen = pts[i1].s - pts[i0].s;
    segLens.push(segLen);
    if (chord > 0.02 && segLen / chord > maxSegRatio) maxSegRatio = segLen / chord;
    const ux = chord > 1e-9 ? (b.x - a.x) / chord : 1;
    const uy = chord > 1e-9 ? (b.y - a.y) / chord : 0;
    const hull = convexHull2D([a, a.nextC, b.prevC, b]);
    let segExc = 0, segBack = 0, prevProj = 0, maxY = 0, inHull = true;
    for (let k = i0; k <= i1; k++) {
      const p = pts[k];
      const d = pointToSegDist(p, a, b);
      if (d > segExc) segExc = d;
      if (Math.abs(p.y) > maxY) maxY = Math.abs(p.y);
      if (inHull && !pointInConvexPoly(p, hull)) inHull = false;
      const proj = (p.x - a.x) * ux + (p.y - a.y) * uy;
      if (k > i0 && proj < prevProj) segBack += prevProj - proj;
      prevProj = proj;
    }
    segExcs.push(segExc);
    segMaxY.push(maxY);
    segInControlHull.push(inHull);
    if (segExc > maxExcursion) maxExcursion = segExc;
    if (chord > 0.02 && segBack / chord > maxBackOverL) maxBackOverL = segBack / chord;
  }
  return {
    totalLen: s.length,
    totalChord,
    totalRatio: s.length / Math.max(1e-4, totalChord),
    maxSegRatio,
    maxExcursion,
    maxBackOverL,
    crossings: countSelfCrossings(pts),
    segLens,
    segExcs,
    segChords,
    segMaxY,
    segInControlHull,
  };
}

function legMaxDisp(before: readonly Waypoint[], after: readonly Waypoint[], segIdx: number): number {
  const s0 = sample(before as Waypoint[], 48, true);
  const s1 = sample(after as Waypoint[], 48, true);
  const a0 = s0.wpIdx![segIdx], a1 = s0.wpIdx![segIdx + 1];
  const b0 = s1.wpIdx![segIdx], b1 = s1.wpIdx![segIdx + 1];
  let maxD = 0;
  const count = Math.min(a1 - a0, b1 - b0);
  for (let k = 0; k <= count; k++) {
    const d = dist(s0.pts[a0 + k], s1.pts[b0 + k]);
    if (d > maxD) maxD = d;
  }
  return maxD;
}

function makePath(raw: Array<Partial<Waypoint> & { x: number; y: number }>): PathDoc {
  const doc = blankPath("Test");
  doc.waypoints = buildWaypoints(raw);
  return doc;
}

function projectWith(doc: PathDoc) {
  const proj = createDemoProject();
  proj.paths = [doc];
  proj.editor = { activePathId: doc.id };
  return proj;
}

// --- Exact `main` baseline reference operations (verbatim from origin/main geometry.ts:324-334) ---

function mainAutoHandlesRef(wps: readonly Waypoint[], i: number): { prevC: ControlPoint; nextC: ControlPoint } {
  const w = wps[i], prev = wps[i - 1] || w, next = wps[i + 1] || w;
  let dx = next.x - prev.x, dy = next.y - prev.y;
  const len = Math.hypot(dx, dy) || 1;
  dx /= len; dy /= len;
  const h = Math.max(0.6, len * 0.28);
  return {
    prevC: { x: w.x - dx * h, y: w.y - dy * h },
    nextC: { x: w.x + dx * h, y: w.y + dy * h },
  };
}

function splitBezierOnPath(doc: PathDoc, seg: number, t = 0.5): PathDoc {
  const wps = doc.waypoints;
  const a = wps[seg], b = wps[seg + 1];
  const sp = PM.splitBezier(a, a.nextC, b.prevC, b, t);
  const nw: Waypoint = {
    x: sp.point.x,
    y: sp.point.y,
    prevC: sp.left[2],
    nextC: sp.right[1],
    linked: true,
    thetaOn: false,
    theta: 0,
    stop: false,
    segType: a.segType || "bezier",
  };
  a.nextC = sp.left[1];
  b.prevC = sp.right[2];
  wps.splice(seg + 1, 0, nw);
  pathEditing.freezeSplitHandles(doc, seg);
  return doc;
}

function mainBuildWaypointsRef(raw: Array<Partial<Waypoint> & { x: number; y: number }>): Waypoint[] {
  const out = raw.map((w) => ({
    linked: true, thetaOn: false, theta: 0, stop: false, ...w, ...clampWorldPoint(w),
  })) as Waypoint[];
  out.forEach((w, i) => {
    const h = mainAutoHandlesRef(out, i);
    w.prevC = w.prevC ?? h.prevC;
    w.nextC = w.nextC ?? h.nextC;
  });
  if (out.length) { out[0].thetaOn = true; out[out.length - 1].thetaOn = true; }
  return out;
}

function mainAppendRef(doc: PathDoc, rawPt: ControlPoint): PathDoc {
  const point = clampWorldPoint(rawPt);
  const wps = doc.waypoints;
  const end = wps[wps.length - 1], before = wps[wps.length - 2] || end;
  const dx = point.x - end.x, dy = point.y - end.y, d = Math.hypot(dx, dy);
  if (d < 0.05) return doc;
  const ux = dx / d, uy = dy / d;
  const inX = end.x - end.prevC.x, inY = end.y - end.prevC.y, inL = Math.hypot(inX, inY);
  const tx = !end.stop && inL > 1e-6 ? inX / inL : ux;
  const ty = !end.stop && inL > 1e-6 ? inY / inL : uy;
  const h = Math.max(0.15, d / 3);
  end.segType = end.segType || before.segType || "bezier";
  end.nextC = { x: end.x + tx * h, y: end.y + ty * h };
  if (!end.stop) { end.linked = true; end.corner = false; }
  wps.push({
    x: point.x, y: point.y,
    prevC: { x: point.x - ux * h, y: point.y - uy * h },
    nextC: { x: point.x + ux * h, y: point.y + uy * h },
    linked: true, thetaOn: true, theta: end.theta || 0, stop: false,
  });
  return doc;
}

function mainMoveHandleRef(doc: PathDoc, i: number, which: 0 | 1, pt: ControlPoint): PathDoc {
  const w = doc.waypoints[i];
  if (!w) return doc;
  const key = which ? "nextC" : "prevC", other = which ? "prevC" : "nextC";
  w[key] = { x: pt.x, y: pt.y };
  if (!w.stop && i > 0 && i < doc.waypoints.length - 1) {
    const ol = Math.hypot(w[other].x - w.x, w[other].y - w.y);
    const ang = Math.atan2(pt.y - w.y, pt.x - w.x) + Math.PI;
    w[other] = { x: w.x + Math.cos(ang) * ol, y: w.y + Math.sin(ang) * ol };
    w.linked = true; w.corner = false;
  }
  return doc;
}

function mainSetHandleLenRef(doc: PathDoc, i: number, key: "prevC" | "nextC", len: number): PathDoc {
  const w = doc.waypoints[i];
  if (!w) return doc;
  const a = Math.atan2(w[key].y - w.y, w[key].x - w.x);
  w[key] = { x: w.x + Math.cos(a) * len, y: w.y + Math.sin(a) * len };
  return doc;
}

function mainOffPathInsertRef(doc: PathDoc, segment: number, pt: ControlPoint): PathDoc {
  const p = clampWorldPoint(pt);
  const nw = { x: p.x, y: p.y, linked: true, thetaOn: false, theta: 0, stop: false, segType: "bezier" } as Waypoint;
  doc.waypoints.splice(segment + 1, 0, nw);
  const hd = mainAutoHandlesRef(doc.waypoints, segment + 1);
  nw.prevC = hd.prevC; nw.nextC = hd.nextC;
  return doc;
}

const appendPath = pathEditing.appendWaypointToPath;
const moveHandle = pathEditing.moveWaypointHandle;
const setHandleLen = pathEditing.setWaypointHandleLength;
const setStop = pathEditing.setWaypointStop;
const insertOffPath = pathEditing.insertOffPathWaypoint;

// =============================================================================
// 1. Core short-leg problem on `main`
// =============================================================================
describe("short-leg automatic curves: baseline short legs", () => {
  it("gives a 0.5 m 2-waypoint leg clean non-looping curves with zero backward motion", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 0.5, y: 0 }]);
    const m = measureCurve(doc.waypoints);
    expect(m.totalRatio).toBeLessThan(1.01);
    expect(m.maxBackOverL).toBe(0);
    expect(m.crossings).toBe(0);
    expect(dist(doc.waypoints[0], doc.waypoints[0].nextC)).toBeLessThan(0.25);
  });

  it("gives an 80:1 L-turn (0,0)->(4,0)->(4,0.05) a clean curve with no hairpin loop or crossing", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.05 }]);
    const m = measureCurve(doc.waypoints);
    expect(m.maxSegRatio).toBeLessThan(1.15);
    expect(m.maxBackOverL).toBe(0);
    expect(m.crossings).toBe(0);
    expect(m.maxExcursion).toBeLessThan(0.25);
  });
});

// =============================================================================
// 2. All six PR #197 failures
// =============================================================================
describe("PR #197 failures (all 6 blockers)", () => {
  it("#1a: moving the end of (0,0)->(4,0)->(4,0.05) to (4,3.5) does not blow up the 4 m leg (was 29.51 m)", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.05 }]);
    pathEditing.moveWaypointTo(doc, 2, { x: 4, y: 3.5 });
    const m = measureCurve(doc.waypoints);
    expect(m.segLens[0]).toBeLessThan(4.6);
    expect(m.maxSegRatio).toBeLessThan(1.15);
    expect(m.maxBackOverL).toBe(0);
    expect(m.crossings).toBe(0);
  });

  it("#1b: duplicating wp1 on (0,0)->(4,0)->(4,0.05) does not blow up (was 5.41 m)", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.05 }]);
    pathEditing.duplicateWaypoint(doc, 1);
    const m = measureCurve(doc.waypoints);
    expect(m.segLens[0]).toBeLessThan(4.5);
    expect(m.maxSegRatio).toBeLessThan(1.25);
    expect(m.maxBackOverL).toBe(0);
  });

  it("#1c: reordering (1->2) on (0,0)->(4,0)->(4,0.05)->(4,3.5) does not blow up (was 32.81 m)", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.05 }, { x: 4, y: 3.5 }]);
    pathEditing.reorderWaypoint(doc, 1, 2);
    const m = measureCurve(doc.waypoints);
    expect(m.maxSegRatio).toBeLessThan(1.2);
    expect(m.maxBackOverL).toBe(0);
    expect(m.totalLen).toBeLessThan(10);
  });

  it("#1d: deleting wp1 on (0,0)->(4,0)->(4,0.05)->(4,3.5) does not blow up (was 21.21 m)", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.05 }, { x: 4, y: 3.5 }]);
    pathEditing.removeWaypoint(doc, 1);
    const m = measureCurve(doc.waypoints);
    expect(m.maxSegRatio).toBeLessThan(1.2);
    expect(m.maxBackOverL).toBe(0);
    expect(m.totalLen).toBeLessThan(9);
  });

  it("#2: chained joints with one hand-set handle each do not explode (was 284.05 m / 63.35 cm crossing)", () => {
    const fwd = makePath([
      { x: 4, y: 4 },
      { x: 4, y: 0.05, prevC: { x: 4, y: 1.55 } },
      { x: 4, y: 0, nextC: { x: 2.5, y: 0 } },
      { x: 0, y: 0 },
    ]);
    const mf = measureCurve(fwd.waypoints);
    expect(mf.totalLen).toBeLessThan(10);
    expect(mf.maxExcursion).toBeLessThan(0.5);
    // Authored handles untouched
    expect(fwd.waypoints[1].prevC).toEqual({ x: 4, y: 1.55 });
    expect(fwd.waypoints[2].nextC).toEqual({ x: 2.5, y: 0 });

    const rev = makePath([
      { x: 0, y: 0 },
      { x: 4, y: 0, prevC: { x: 2.5, y: 0 } },
      { x: 4, y: 0.05, nextC: { x: 4, y: 1.55 } },
      { x: 4, y: 4 },
    ]);
    const mr = measureCurve(rev.waypoints);
    expect(mr.totalLen).toBeLessThan(10);
    expect(mr.maxExcursion).toBeLessThan(0.5);
    expect(mr.crossings).toBe(0);
    expect(rev.waypoints[1].prevC).toEqual({ x: 2.5, y: 0 });
    expect(rev.waypoints[2].nextC).toEqual({ x: 4, y: 1.55 });

    const half = makePath([
      { x: 0, y: 0 },
      { x: 4, y: 0, prevC: { x: 2.5, y: 0 } },
      { x: 4, y: 0.05 },
      { x: 4, y: 0.55 },
    ]);
    const mh = measureCurve(half.waypoints);
    expect(mh.totalLen).toBeLessThan(5.2);
    expect(mh.maxExcursion).toBeLessThan(0.35);
    expect(half.waypoints[1].prevC).toEqual({ x: 2.5, y: 0 });
  });

  it("#3: sharp return (0,-2)->(0,0)->(0.1,0)->(-4,1) and variants do not self-cross or move backward", () => {
    const cases = [
      [{ x: 0, y: -2 }, { x: 0, y: 0 }, { x: 0.1, y: 0 }, { x: -4, y: 1 }],
      [{ x: 0, y: -1 }, { x: 0, y: 0 }, { x: 0.05, y: 0 }, { x: -2, y: 0.5 }],
      [{ x: 0, y: -2 }, { x: 0, y: 0 }, { x: 0.1, y: 0 }, { x: -3, y: 1 }, { x: -3, y: 1.08 }, { x: 1, y: 2 }],
    ];
    for (const pts of cases) {
      const doc = makePath(pts);
      const m = measureCurve(doc.waypoints);
      expect(m.crossings).toBe(0);
      expect(m.maxBackOverL).toBe(0);
      expect(m.maxSegRatio).toBeLessThan(1.2);
    }
  });

  it("#4: duplicate then non-adjacent reorder at the field boundary produces a valid savable project without overshoot", () => {
    const doc = makePath([{ x: 7, y: 4.0215 }, { x: 8.259, y: 4.0215 }]);
    pathEditing.duplicateWaypoint(doc, 1);
    pathEditing.reorderWaypoint(doc, 0, 2);
    const validation = validateProjectSource(projectWith(doc));
    expect(validation.ok).toBe(true);
    const m = measureCurve(doc.waypoints);
    expect(m.maxExcursion).toBeLessThan(0.05);
    expect(m.maxSegRatio).toBeLessThan(1.1);
  });

  it("#5: appending preserves even tiny (0.1°, 0.5°, 0.8°) hand-made tangent direction edits", () => {
    for (const deg of [0.1, 0.5, 0.8]) {
      const doc = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }]);
      pathEditing.setTangentDirection(doc, 1, "prevC", deg);
      const beforeDir = pathEditing.tangentDirectionDeg(doc.waypoints[1], "prevC");
      expect(beforeDir).toBeCloseTo(deg, 6);
      appendPath(doc, { x: 4, y: 0.2 });
      const afterDir = pathEditing.tangentDirectionDeg(doc.waypoints[1], "prevC");
      expect(afterDir).toBeCloseTo(deg, 6);
      expect(pathEditing.tangentDirectionDeg(doc.waypoints[1], "nextC")).toBeCloseTo(deg, 6);
    }
  });

  it("#6: explicitly supplied opposite handles in buildWaypoints are never overwritten", () => {
    const doc1 = makePath([
      { x: 0, y: 0 },
      { x: 4, y: 0, prevC: { x: 2.5, y: 0 } },
      { x: 4, y: 0.05, nextC: { x: 4, y: 0.08 } },
    ]);
    expect(doc1.waypoints[1].prevC).toEqual({ x: 2.5, y: 0 });
    expect(doc1.waypoints[2].nextC).toEqual({ x: 4, y: 0.08 });

    const doc2 = makePath([
      { x: 0, y: 0, prevC: { x: 0, y: -0.03 } },
      { x: 0, y: 0.05, nextC: { x: 1.5, y: 0.05 } },
      { x: 4, y: 0.05 },
    ]);
    expect(doc2.waypoints[0].prevC).toEqual({ x: 0, y: -0.03 });
    expect(doc2.waypoints[1].nextC).toEqual({ x: 1.5, y: 0.05 });
  });
});

// =============================================================================
// 3. PR #193 deferred handle regressions & saved corpus bit-for-bit invariance
// =============================================================================
describe("PR #193 regressions and saved-path invariance", () => {
  it("does not reverse a cubic when an authored handle sits next to a shorter leg", () => {
    const doc = makePath([
      { x: 0, y: 0 },
      { x: 1, y: 0, nextC: { x: 2.5, y: 0 } },
      { x: 3, y: 0 },
    ]);
    expect(doc.waypoints[1].nextC).toEqual({ x: 2.5, y: 0 });
    const m = measureCurve(doc.waypoints);
    expect(m.maxBackOverL).toBe(0);
    expect(m.totalRatio).toBeLessThan(1.01);
  });

  it("does not blow up after save/reload when an interior moving waypoint has corner:true and one authored handle", () => {
    const doc = makePath([
      { x: 0, y: 0 },
      { x: 4, y: 0, prevC: { x: 2.5, y: 0 }, corner: true },
      { x: 4, y: 0.05 },
    ]);
    const proj = projectWith(doc);
    const { contents } = encodeProjectFile(proj);
    const reopened = decodeProjectValue(JSON.parse(contents)).project;
    const m = measureCurve(reopened.paths[0].waypoints);
    expect(m.maxExcursion).toBeLessThan(0.5);
    expect(m.totalLen).toBeLessThan(5.0);
  });

  it("keeps saved v3 corpus paths (including corpus-red-away-trench) bit-for-bit identical on open and encode", () => {
    const corpusPath = path.resolve("benchmarks/planner-corpus/v3/corpus.bordeaux.json");
    const raw = JSON.parse(fs.readFileSync(corpusPath, "utf8"));
    const decoded = decodeProjectValue(raw).project;
    // Legacy corpus has no autoHandles and keeps its exact schemaVersion
    expect(decoded.schemaVersion).toBe(raw.schemaVersion);
    for (const p of decoded.paths) {
      for (const w of p.waypoints) {
        expect((w as any).autoHandles).toBeUndefined();
      }
    }
    const trench = decoded.paths.find((p) => p.id === "corpus-red-away-trench" || p.name.includes("trench"));
    expect(trench).toBeDefined();
    // Moving an unrelated path does not alter any waypoint in trench
    const beforeSamples = sample(trench!.waypoints, 32, true);
    const encoded = encodeProjectFile(decoded);
    const reopened = decodeProjectValue(JSON.parse(encoded.contents)).project;
    const trenchAfter = reopened.paths.find((p) => p.id === trench!.id)!;
    const afterSamples = sample(trenchAfter.waypoints, 32, true);
    expect(afterSamples.length).toBe(beforeSamples.length);
    expect(afterSamples.pts).toEqual(beforeSamples.pts);
  });
});

// =============================================================================
// 4. All five GPT-6.3 Astra design-review blocking findings
// =============================================================================
describe("Astra design-review counterexamples (Findings #1–#5)", () => {
  it("Finding #1: off-path insert next to a fully-authored 100:1 joint never blows up A->B (was 198.58 m / 19.12 m)", () => {
    for (const [cx, cy] of [[2, 0.28], [2, 0.29], [2, 0.15], [2, 0.5], [2, -0.28], [1.05, 0.28], [1.02, 0.15]] as const) {
      const makeSaved = () => {
        const d = blankPath("Saved");
        d.waypoints = [
          { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
          { x: 1, y: 0, prevC: { x: 0, y: 0 }, nextC: { x: 1.01, y: 0 }, linked: true, thetaOn: false, theta: 0, stop: false, segType: "bezier" },
          { x: 4, y: 1, prevC: { x: 3, y: 0 }, nextC: { x: 5, y: 2 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
        ];
        return d;
      };
      const docMain = mainOffPathInsertRef(makeSaved(), 1, { x: cx, y: cy });
      const docNew = insertOffPath(makeSaved(), 1, { x: cx, y: cy });
      const mm = measureCurve(docMain.waypoints);
      const mn = measureCurve(docNew.waypoints);
      expect(mn.segLens[0], `C=(${cx},${cy})`).toBeLessThan(1.01);
      expect(mn.segMaxY[0], `C=(${cx},${cy})`).toBeLessThan(0.01);
      expect(mn.totalLen, `C=(${cx},${cy})`).toBeLessThanOrEqual(Math.max(mm.totalLen + 0.1, 4.7));
      // Fully authored B untouched
      expect(docNew.waypoints[1].prevC).toEqual({ x: 0, y: 0 });
      expect(docNew.waypoints[1].nextC).toEqual({ x: 1.01, y: 0 });
    }
  });

  it("Round 1 #1b: mixed drag creating a 100:1 joint next to an appended automatic endpoint stays flat (was 12.60 m)", () => {
    const doc = blankPath("SavedMixed");
    doc.waypoints = [
      { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      { x: 1, y: 0, prevC: { x: 0.4, y: 0 }, nextC: { x: 1.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
    ];
    appendPath(doc, { x: 1, y: 0.15 });
    moveHandle(doc, 1, 0, { x: 0, y: 0 });
    moveHandle(doc, 1, 1, { x: 1.01, y: 0 });
    const m = measureCurve(doc.waypoints);
    expect(m.segLens[0]).toBeLessThan(1.01);
    expect(m.segMaxY[0]).toBeLessThan(1e-3);
    expect(doc.waypoints[1].prevC.x).toBeCloseTo(0, 9);
    expect(doc.waypoints[1].prevC.y).toBeCloseTo(0, 9);
    expect(doc.waypoints[1].nextC.x).toBeCloseTo(1.01, 9);
    expect(doc.waypoints[1].nextC.y).toBeCloseTo(0, 9);
    expect(validateProjectSource(projectWith(doc)).ok).toBe(true);
  });

  it("Finding #2 & Round 1 #2: appending to a legacy saved path never displaces or lengthens the saved leg more than main", () => {
    for (const hIn of [0.1, 0.15, 0.2, 0.6]) {
      for (const L of [0.08, 0.15, 0.25, 0.45, 1.0, 2.0, 4.0]) {
        const makeSaved = () => {
          const d = blankPath("Saved");
          d.waypoints = [
            { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
            { x: 2, y: 0, prevC: { x: 2 - hIn, y: 0 }, nextC: { x: 2 + hIn, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
          ];
          return d;
        };
        const orig = makeSaved();
        const docMain = mainAppendRef(makeSaved(), { x: 2, y: L });
        const docNew = appendPath(makeSaved(), { x: 2, y: L });
        const dispMain = legMaxDisp(orig.waypoints, docMain.waypoints, 0);
        const dispNew = legMaxDisp(orig.waypoints, docNew.waypoints, 0);
        const mm = measureCurve(docMain.waypoints);
        const mn = measureCurve(docNew.waypoints);
        expect(dispNew, `hIn=${hIn} L=${L}`).toBeLessThanOrEqual(dispMain + 1e-4);
        expect(mn.segLens[0], `hIn=${hIn} L=${L}`).toBeLessThanOrEqual(mm.segLens[0] + 1e-4);
        // Authored prevC on oldEnd untouched
        expect(docNew.waypoints[1].prevC).toEqual({ x: 2 - hIn, y: 0 });
      }
    }
  });

  it("Finding #3a: delete end then duplicate new end preserves authored hidden nextC=(1.7,0)", () => {
    const d = blankPath("Saved3");
    d.waypoints = [
      { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      { x: 1, y: 0, prevC: { x: 0.5, y: 0 }, nextC: { x: 1.7, y: 0 }, linked: true, thetaOn: false, theta: 0, stop: false, segType: "bezier" },
      { x: 2, y: 0, prevC: { x: 1.4, y: 0 }, nextC: { x: 2.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
    ];
    pathEditing.removeWaypoint(d, 2);
    pathEditing.duplicateWaypoint(d, 1);
    expect(d.waypoints[1].prevC).toEqual({ x: 0.5, y: 0 });
    expect(d.waypoints[1].nextC).toEqual({ x: 1.7, y: 0 });
    expect(validateProjectSource(projectWith(d)).ok).toBe(true);
  });

  it("Finding #3b: promoting a saved endpoint with zero-length authored handle rejects atomically instead of invalidating", () => {
    const d = blankPath("ZeroHandleEnd");
    d.waypoints = [
      { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      { x: 2, y: 0, prevC: { x: 2, y: 0 }, nextC: { x: 2.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
    ];
    expect(validateProjectSource(projectWith(d)).ok).toBe(true);
    const snap = clone(d.waypoints);
    pathEditing.duplicateWaypoint(d, 1);
    // Must either reject atomically (unchanged) and stay valid, NEVER overwrite authored prevC or become invalid
    expect(validateProjectSource(projectWith(d)).ok).toBe(true);
    expect(d.waypoints).toEqual(snap);
  });

  it("Finding #4: mixed-joint solver converges without 2-cycle, is bit-for-bit reversal symmetric, and stays local", () => {
    const fwd = makePath([
      { x: -1, y: 0, prevC: { x: -1.5, y: 0 }, nextC: { x: -0.5, y: 0 } },
      { x: 0, y: 0, prevC: { x: -3.5, y: 0 } },
      { x: 1, y: 0, nextC: { x: 1, y: 3.5 } },
      { x: 1, y: 1, prevC: { x: 1, y: 0.5 }, nextC: { x: 1, y: 1.5 } },
    ]);
    const rev = makePath([
      { x: 1, y: 1, prevC: { x: 1, y: 1.5 }, nextC: { x: 1, y: 0.5 } },
      { x: 1, y: 0, prevC: { x: 1, y: 3.5 } },
      { x: 0, y: 0, nextC: { x: -3.5, y: 0 } },
      { x: -1, y: 0, prevC: { x: -0.5, y: 0 }, nextC: { x: -1.5, y: 0 } },
    ]);
    const h1Fwd = dist(fwd.waypoints[1], fwd.waypoints[1].nextC);
    const h2Fwd = dist(fwd.waypoints[2].prevC, fwd.waypoints[2]);
    const h1Rev = dist(rev.waypoints[2].prevC, rev.waypoints[2]);
    const h2Rev = dist(rev.waypoints[1], rev.waypoints[1].nextC);
    expect(Math.abs(h1Fwd - h1Rev)).toBeLessThan(1e-9);
    expect(Math.abs(h2Fwd - h2Rev)).toBeLessThan(1e-9);
    // Authored outer handles untouched
    expect(fwd.waypoints[1].prevC).toEqual({ x: -3.5, y: 0 });
    expect(fwd.waypoints[2].nextC).toEqual({ x: 1, y: 3.5 });
  });

  it("Finding #5: explicit schema version gating (1.5 / .path 2.2) and foldback reflection/reversal invariance", () => {
    // Legacy project keeps 1.0 and .path 2.0
    const legacy = createDemoProject();
    const encLegacy = encodeProjectFile(legacy);
    expect(encLegacy.project.schemaVersion).toBe("1.0");
    const legacyPathDoc = projectDocuments(encLegacy.project).find((d) => d.key.startsWith("path:"))!;
    expect(JSON.parse(legacyPathDoc.contents).version).toBe("2.0");

    // Starter / autoHandles project promotes to 1.5 and .path 2.2
    const starter = createStarterProject();
    const encNew = encodeProjectFile(starter);
    expect(encNew.project.schemaVersion).toBe("1.5");
    const newPathDoc = projectDocuments(encNew.project).find((d) => d.key.startsWith("path:"))!;
    expect(JSON.parse(newPathDoc.contents).version).toBe("2.2");
    // Standalone .path 2.2 round-trips cleanly
    const decodedStandalone = decodeProjectValue(JSON.parse(newPathDoc.contents)).project;
    expect(decodedStandalone.schemaVersion).toBe("1.5");
    expect(decodedStandalone.paths[0].waypoints[0]).toHaveProperty("autoHandles");

    // Future version 1.6 rejected cleanly
    expect(() => decodeProjectValue({ ...JSON.parse(encNew.contents), schemaVersion: "1.6" })).toThrow(/Unsupported Bordeaux project schema version/);

    // Invalid autoHandles shape rejected
    const bad = JSON.parse(encNew.contents);
    bad.paths[0].waypoints[0].autoHandles = { prev: "bogus" };
    expect(validateProjectSource(bad).ok).toBe(false);

    // 180° foldback preserved through horizontal flip and reversal
    const fold = makePath([{ x: -1, y: 0 }, { x: 0, y: 0 }, { x: -2, y: 0 }]);
    const flipped = flipPath(clone(fold), "horizontal", legacy.robot);
    const beforeFlipNextY = flipped.waypoints[1].nextC.y;
    pathEditing.moveWaypointTo(flipped, 1, { x: flipped.waypoints[1].x, y: flipped.waypoints[1].y });
    expect(flipped.waypoints[1].nextC.y).toBeCloseTo(beforeFlipNextY, 6);

    const reversed = pathEditing.reversePath(clone(fold));
    const beforeRevNextY = reversed.waypoints[1].nextC.y;
    pathEditing.moveWaypointTo(reversed, 1, { x: reversed.waypoints[1].x, y: reversed.waypoints[1].y });
    expect(reversed.waypoints[1].nextC.y).toBeCloseTo(beforeRevNextY, 6);
  });
});

// =============================================================================
// 5. Additional edit-entry-point invariants
// =============================================================================
describe("edit entry points: PathLinks immutability, zero-length handle drag, stop transitions", () => {
  it("PathLinks.sync does not mutate prior project snapshots and recomputes auto handles on linked paths", () => {
    const proj = createDemoProject();
    const pA = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.05 }]);
    const pB = makePath([{ x: 4, y: 0.05 }, { x: 4, y: 0 }, { x: 0, y: 0 }]);
    pA.id = "pA"; pB.id = "pB";
    pA.waypoints[2].positionLink = "shared-1";
    pB.waypoints[0].positionLink = "shared-1";
    proj.paths = [pA, pB];

    const snapB = clone(pB);
    const beforeA = clone(pA);
    const movedA = pathEditing.moveWaypointTo(clone(pA), 2, { x: 4, y: 3.5 });
    const updated = PathLinks.sync({ ...proj, paths: [movedA, pB] }, "pA", beforeA);

    // Original pB object must NOT have been mutated in place (undo-history safety)
    expect(pB).toEqual(snapB);
    // Updated pB[0] moved to (4, 3.5) and recomputed cleanly without blowup
    expect(updated.paths[1].waypoints[0].y).toBeCloseTo(3.5, 6);
    expect(measureCurve(updated.paths[1].waypoints).maxSegRatio).toBeLessThan(1.2);
  });

  it("dragging a handle onto its waypoint clamps away from zero and keeps the project valid", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 4, y: 1 }]);
    moveHandle(doc, 1, 1, { x: 2, y: 0 });
    expect(dist(doc.waypoints[1], doc.waypoints[1].nextC)).toBeGreaterThanOrEqual(1e-3 - 1e-9);
    expect(validateProjectSource(projectWith(doc)).ok).toBe(true);
  });

  it("un-stopping a waypoint respects authored > length > full precedence", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }]);
    setStop(doc, 1, true);
    moveHandle(doc, 1, 0, { x: 1.2, y: -0.3 }); // auth prevC
    const authoredPrev = clone(doc.waypoints[1].prevC);
    setStop(doc, 1, false);
    expect(doc.waypoints[1].prevC).toEqual(authoredPrev);
    expect(validateProjectSource(projectWith(doc)).ok).toBe(true);
  });

  it("Round 1 #3: real PM.splitBezier + freezeSplitHandles is invariant under distant edits and linked Undo (was 241.44 mm)", () => {
    const doc = makePath([
      { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.5 },
      { x: 5, y: 1 }, { x: 5, y: 2 }, { x: 6, y: 2 }, { x: 7, y: 2 },
    ]);
    splitBezierOnPath(doc, 1, 0.5);
    const enc = encodeProjectFile(projectWith(doc));
    const reopened = decodeProjectValue(JSON.parse(enc.contents)).project.paths[0];
    const beforeWps = clone(reopened.waypoints);
    const moved = pathEditing.moveWaypointTo(clone(reopened), reopened.waypoints.length - 1, { x: 7, y: 3 });
    expect(legMaxDisp(beforeWps, moved.waypoints, 0)).toBeLessThan(1e-9);

    // Linked-path move + Undo via PathLinks.sync must restore leg 0 bit-for-bit
    const pA = clone(reopened);
    pA.id = "splitA";
    pA.waypoints[pA.waypoints.length - 1].positionLink = "link-tail";
    const pB = makePath([{ x: 7, y: 2 }, { x: 8, y: 2 }]);
    pB.id = "splitB";
    pB.waypoints[0].positionLink = "link-tail";
    const proj = createDemoProject();
    proj.paths = [pA, pB];
    const movedB = pathEditing.moveWaypointTo(clone(pB), 0, { x: 7, y: 3 });
    const afterMove = PathLinks.sync({ ...proj, paths: [pA, movedB] }, "splitB", pB);
    const afterUndo = PathLinks.sync({ ...afterMove, paths: [afterMove.paths[0], pB] }, "splitB", movedB);
    expect(legMaxDisp(pA.waypoints, afterUndo.paths[0].waypoints, 0)).toBeLessThan(1e-9);

    // Splitting an uneven 80:1 automatic curve then moving the split point never blows up worse than main
    const splitMoveMain = blankPath("SplitMoveMain");
    splitMoveMain.waypoints = mainBuildWaypointsRef([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.05 }]);
    const smA = splitMoveMain.waypoints[1], smB = splitMoveMain.waypoints[2];
    const smSp = PM.splitBezier(smA, smA.nextC, smB.prevC, smB, 0.5);
    smA.nextC = smSp.left[1]; smB.prevC = smSp.right[2];
    splitMoveMain.waypoints.splice(2, 0, {
      x: smSp.point.x, y: smSp.point.y, prevC: smSp.left[2], nextC: smSp.right[1],
      linked: true, thetaOn: false, theta: 0, stop: false, segType: "bezier",
    });
    const smW = splitMoveMain.waypoints[2], smDx = 4 - smW.x, smDy = 3.5 - smW.y;
    smW.x = 4; smW.y = 3.5;
    smW.prevC.x += smDx; smW.prevC.y += smDy;
    smW.nextC.x += smDx; smW.nextC.y += smDy;

    const splitMoveNew = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0.05 }]);
    splitBezierOnPath(splitMoveNew, 1, 0.5);
    pathEditing.moveWaypointTo(splitMoveNew, 2, { x: 4, y: 3.5 });
    expect(measureCurve(splitMoveNew.waypoints).totalLen).toBeLessThanOrEqual(measureCurve(splitMoveMain.waypoints).totalLen + 1e-3);
  });

  it("Round 1 #4: collapsing waypoints to coincidence stays savable and preserves pinned length-mode directions", () => {
    const collapsed = makePath([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }]);
    pathEditing.moveWaypointTo(collapsed, 0, { x: 1, y: 0 });
    pathEditing.moveWaypointTo(collapsed, 2, { x: 1, y: 0 });
    const proj = projectWith(collapsed);
    expect(validateProjectSource(proj).ok).toBe(true);
    expect(() => encodeProjectFile(proj)).not.toThrow();

    const dirDoc = makePath([{ x: 0, y: 0 }, { x: 2, y: 0 }]);
    pathEditing.setTangentDirection(dirDoc, 1, "prevC", 45);
    const snapBefore = clone(dirDoc.waypoints);
    pathEditing.moveWaypointTo(dirDoc, 1, { x: 0, y: 0 });
    pathEditing.moveWaypointTo(dirDoc, 1, { x: 2, y: 0 });
    expect(pathEditing.tangentDirectionDeg(dirDoc.waypoints[1], "prevC")).toBeCloseTo(45, 6);
    expect(legMaxDisp(snapBefore, dirDoc.waypoints, 0)).toBeLessThan(1e-9);
  });

  it("Round 1 #5: dragging a handle preserves an opposite 0.5 mm authored handle length verbatim", () => {
    const doc = blankPath("HalfMmAuth");
    doc.waypoints = [
      { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      { x: 1, y: 0, prevC: { x: 0.9995, y: 0 }, nextC: { x: 1.6, y: 0 }, linked: true, thetaOn: false, theta: 0, stop: false, segType: "bezier" },
      { x: 2, y: 0, prevC: { x: 1.4, y: 0 }, nextC: { x: 2.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
    ];
    moveHandle(doc, 1, 1, { x: 1.8, y: 0 });
    expect(dist(doc.waypoints[1], doc.waypoints[1].prevC)).toBeCloseTo(0.0005, 9);
    expect(validateProjectSource(projectWith(doc)).ok).toBe(true);
  });

  it("Round 1 #6: legacy nested path.version cannot override standalone .path 2.2 envelope protection", () => {
    const legacy = createDemoProject();
    (legacy.paths[0] as unknown as Record<string, unknown>).version = "2.1";
    // Direct projectDocuments write after appending auto endpoint must emit 2.2 even without re-decoding
    const direct = clone(legacy);
    appendPath(direct.paths[0], { x: direct.paths[0].waypoints[direct.paths[0].waypoints.length - 1].x + 0.5, y: 1 });
    const directPathDoc = projectDocuments(direct).find((d) => d.key.startsWith("path:"))!;
    expect(JSON.parse(directPathDoc.contents).version).toBe("2.2");

    // Round-trip through decodeProjectValue strips nested version and promotes project to 1.5 / .path to 2.2
    const decoded = decodeProjectValue(legacy).project;
    expect((decoded.paths[0] as unknown as Record<string, unknown>).version).toBeUndefined();
    appendPath(decoded.paths[0], { x: decoded.paths[0].waypoints[decoded.paths[0].waypoints.length - 1].x + 0.5, y: 1 });
    const enc = encodeProjectFile(decoded);
    expect(enc.project.schemaVersion).toBe("1.5");
    const standalone = JSON.parse(projectDocuments(enc.project).find((d) => d.key.startsWith("path:"))!.contents);
    expect(standalone.version).toBe("2.2");
    expect(decodeProjectValue(standalone).project.schemaVersion).toBe("1.5");
  });

  it("Non-blocking #1–#3: equidistant coincident reversal symmetry, append refusal message, and undefined metadata rejection", () => {
    // NB1: (0,0)->(1,0)->(1,0)->(1,1) reversal symmetry
    const fwd = makePath([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }]);
    const rev = pathEditing.reversePath(clone(fwd));
    recomputeAutoHandles(rev.waypoints);
    const back = pathEditing.reversePath(rev);
    expect(legMaxDisp(fwd.waypoints, back.waypoints, 0)).toBeLessThan(1e-9);

    // NB2: appending onto an authored zero-length endpoint populates _editRefused and leaves path unchanged
    const zeroEnd = blankPath("ZeroEnd");
    zeroEnd.waypoints = [
      { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      { x: 2, y: 0, prevC: { x: 2, y: 0 }, nextC: { x: 2.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
    ];
    const snapZero = clone(zeroEnd.waypoints);
    appendPath(zeroEnd, { x: 3, y: 0 });
    expect((zeroEnd as PathDoc & { _editRefused?: string })._editRefused).toMatch(/zero-length/);
    expect(zeroEnd.waypoints).toEqual(snapZero);

    // NB3: validation rejects { prev: undefined }
    const badMeta = createStarterProject();
    badMeta.paths[0].waypoints[0].autoHandles = { prev: undefined } as unknown as Waypoint["autoHandles"];
    expect(validateProjectSource(badMeta).ok).toBe(false);
  });

  it("Round 2 #1: off-center and consecutive Bézier splits rebalance on local move while staying exact on split and distant edits", () => {
    const buildMainSplitMove = (t: number): CurveMetrics => {
      const m = blankPath("MainSplit");
      m.waypoints = mainBuildWaypointsRef([{ x: 0, y: 0 }, { x: 4, y: 0 }]);
      mainAppendRef(m, { x: 4, y: 1 });
      const a = m.waypoints[0], b = m.waypoints[1];
      const sp = PM.splitBezier(a, a.nextC, b.prevC, b, t);
      a.nextC = sp.left[1]; b.prevC = sp.right[2];
      m.waypoints.splice(1, 0, {
        x: sp.point.x, y: sp.point.y, prevC: sp.left[2], nextC: sp.right[1],
        linked: true, thetaOn: false, theta: 0, stop: false, segType: "bezier",
      });
      const nw = m.waypoints[1], dx = 1 - nw.x, dy = -nw.y;
      nw.x = 1; nw.y = 0; nw.prevC.x += dx; nw.prevC.y += dy; nw.nextC.x += dx; nw.nextC.y += dy;
      return measureCurve(m.waypoints, 100);
    };

    for (const t of [0.05, 0.95]) {
      const mainM = buildMainSplitMove(t);
      const doc = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }]);
      appendPath(doc, { x: 4, y: 1 });
      const beforeSplitLen = measureCurve(doc.waypoints, 100).totalLen;
      splitBezierOnPath(doc, 0, t);
      expect(Math.abs(measureCurve(doc.waypoints, 100).totalLen - beforeSplitLen)).toBeLessThan(1e-4);
      // Save/reopen before moving preserves split provenance cleanly
      const reopened = decodeProjectValue(JSON.parse(encodeProjectFile(projectWith(doc)).contents)).project.paths[0];
      pathEditing.moveWaypointTo(reopened, 1, { x: 1, y: 0 });
      const m = measureCurve(reopened.waypoints, 100);
      expect(m.segLens[0]).toBeLessThanOrEqual(mainM.segLens[0] + 1e-3);
      expect(m.segExcs[0]).toBeLessThan(0.05);
      expect(m.totalLen).toBeLessThanOrEqual(mainM.totalLen + 1e-3);
    }

    // Consecutive off-center splits + save/reopen + move
    const consec = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }]);
    appendPath(consec, { x: 4, y: 1 });
    splitBezierOnPath(consec, 0, 0.95);
    splitBezierOnPath(consec, 0, 0.95);
    const consecRe = decodeProjectValue(JSON.parse(encodeProjectFile(projectWith(consec)).contents)).project.paths[0];
    pathEditing.moveWaypointTo(consecRe, 1, { x: 1, y: 0 });
    const cm = measureCurve(consecRe.waypoints, 100);
    expect(cm.segLens[0]).toBeLessThan(1.05);
    expect(cm.segExcs[0]).toBeLessThan(0.05);
    expect(cm.totalLen).toBeLessThan(5.2);

    // Genuinely authored (legacy) split keeps no automatic ownership
    const legacy = blankPath("LegacySplit");
    legacy.waypoints = mainBuildWaypointsRef([{ x: 0, y: 0 }, { x: 4, y: 0 }]);
    splitBezierOnPath(legacy, 0, 0.95);
    expect(legacy.waypoints.every((w) => w.autoHandles === undefined)).toBe(true);
  });

  it("Round 2 #2: submillimeter handle drags preserve exact nonzero direction and exact-zero drags reject blowups", () => {
    const mkSaved = (): PathDoc => {
      const d = blankPath("SavedSubMm");
      d.waypoints = mainBuildWaypointsRef([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }]);
      return d;
    };
    const refMain = mkSaved();
    mainMoveHandleRef(refMain, 1, 1, { x: 1, y: 0.0005 });
    const mMain = measureCurve(refMain.waypoints, 100);

    // 0.5 mm drag matches main verbatim (was 10,556.565 m)
    const dHalfMm = mkSaved();
    moveHandle(dHalfMm, 1, 1, { x: 1, y: 0.0005 });
    const mHalf = measureCurve(dHalfMm.waypoints, 100);
    expect(Math.abs(mHalf.segLens[0] - mMain.segLens[0])).toBeLessThan(1e-4);
    expect(Math.abs(mHalf.segExcs[0] - mMain.segExcs[0])).toBeLessThan(1e-4);
    expect(validateProjectSource(projectWith(dHalfMm)).ok).toBe(true);

    // Sub-0.01 mm nonzero drag preserves vertical direction while staying valid
    const dTiny = mkSaved();
    moveHandle(dTiny, 1, 1, { x: 1, y: 1e-7 });
    const mTiny = measureCurve(dTiny.waypoints, 100);
    expect(Math.abs(mTiny.segLens[0] - mMain.segLens[0])).toBeLessThan(1e-3);
    expect(validateProjectSource(projectWith(dTiny)).ok).toBe(true);

    // Exact-zero drag on saved interior joint does not generate a kilometer-scale blowup
    const dZero = mkSaved();
    moveHandle(dZero, 1, 1, { x: 1, y: 0 });
    const mZero = measureCurve(dZero.waypoints, 100);
    expect(mZero.segLens[0]).toBeLessThan(1.5);
    expect(mZero.segExcs[0]).toBeLessThan(0.4);
    expect(validateProjectSource(projectWith(dZero)).ok).toBe(true);

    // Same via setWaypointHandleLength(0)
    const dZeroLen = mkSaved();
    setHandleLen(dZeroLen, 1, "nextC", 0);
    expect(measureCurve(dZeroLen.waypoints, 100).segLens[0]).toBeLessThan(1.5);
    expect(validateProjectSource(projectWith(dZeroLen)).ok).toBe(true);
  });

  it("Round 2 #3: direction-pinned automatic neighbors extend past reach cap along pinned direction when sampled legs improve", () => {
    for (const [y2, deg, xOut] of [[0.075, 30, 1.01], [0.075, 15, 1.01], [0.075, 60, 1.01], [0.1, 30, 1.02]] as const) {
      const doc = blankPath("PinnedNeighbor");
      doc.waypoints = [
        { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
        { x: 1, y: 0, prevC: { x: 0.4, y: 0 }, nextC: { x: 1.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      ];
      appendPath(doc, { x: 1, y: y2 });
      pathEditing.setTangentDirection(doc, 2, "prevC", deg);
      moveHandle(doc, 1, 1, { x: xOut, y: 0 });
      const m = measureCurve(doc.waypoints, 100);
      expect(m.segLens[0]).toBeCloseTo(1.0, 4);
      expect(m.segExcs[0]).toBeLessThan(1e-4);
      expect(pathEditing.tangentDirectionDeg(doc.waypoints[2], "prevC")).toBeCloseTo(deg, 6);
    }

    // Reversed mirror and interior pinned neighbor also stay flat
    const interior = blankPath("PinnedInterior");
    interior.waypoints = [
      { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      { x: 1, y: 0, prevC: { x: 0.4, y: 0 }, nextC: { x: 1.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
    ];
    appendPath(interior, { x: 1, y: 0.075 });
    appendPath(interior, { x: 3, y: 1 });
    pathEditing.setTangentDirection(interior, 2, "prevC", 30);
    moveHandle(interior, 1, 1, { x: 1.01, y: 0 });
    const mi = measureCurve(interior.waypoints, 100);
    expect(mi.segLens[0]).toBeCloseTo(1.0, 4);
    expect(mi.segExcs[0]).toBeLessThan(1e-4);
    expect(pathEditing.tangentDirectionDeg(interior.waypoints[2], "prevC")).toBeCloseTo(30, 6);
  });

  it("Round 2 #4: collapsing all waypoints with active authored controls still runs mixed-joint protection", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }]);
    moveHandle(doc, 0, 1, { x: 0, y: 1 });
    moveHandle(doc, 1, 1, { x: 1.5, y: 0 });
    pathEditing.moveWaypointTo(doc, 0, { x: 1, y: 0 });
    pathEditing.moveWaypointTo(doc, 2, { x: 1, y: 0 });
    const m = measureCurve(doc.waypoints, 100);
    expect(m.segLens[0]).toBeLessThan(1.2);
    expect(m.segLens[1]).toBeLessThan(0.8);
    expect(validateProjectSource(projectWith(doc)).ok).toBe(true);
  });

  it("Round 2 #5 & #6: repeated legacy appends keep 0.000 mm saved-leg drift and transfer endpoint jiggle cleanly through fallback", () => {
    // #5: repeated append after save/reopen
    const doc = blankPath("LegacyRepeated");
    doc.waypoints = [
      { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      { x: 2, y: 0, prevC: { x: 1.4, y: 0 }, nextC: { x: 2.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
    ];
    const orig = clone(doc.waypoints);
    appendPath(doc, { x: 2.5, y: 0 });
    const reopened = decodeProjectValue(JSON.parse(encodeProjectFile(projectWith(doc)).contents)).project.paths[0];
    appendPath(reopened, { x: 2.5, y: 2 });
    expect(legMaxDisp(orig, reopened.waypoints, 0)).toBeLessThan(1e-9);
    expect(measureCurve(reopened.waypoints, 100).segLens[0]).toBeCloseTo(2.0, 6);

    // Duplicate end after append + save/reopen also keeps 0.000 mm drift on saved leg 0
    const docDup = clone(doc);
    const reDup = decodeProjectValue(JSON.parse(encodeProjectFile(projectWith(docDup)).contents)).project.paths[0];
    pathEditing.duplicateWaypoint(reDup, 2);
    expect(legMaxDisp(orig, reDup.waypoints, 0)).toBeLessThan(1e-9);

    // #6: endpoint jiggle through legacy fallback transfers cleanly without duplicating onto previous end
    const jiggleDoc = blankPath("LegacyJiggle");
    jiggleDoc.waypoints = [
      { x: 0, y: 0, prevC: { x: -0.6, y: 0 }, nextC: { x: 0.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
      {
        x: 2, y: 0, prevC: { x: 1.9, y: 0 }, nextC: { x: 2.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier",
        jiggle: { distanceM: 0.1, strokes: 2, startDeg: 0, stepDeg: 90, strokeTimeS: 0.2 },
      },
    ];
    appendPath(jiggleDoc, { x: 2, y: 0.25 });
    expect(jiggleDoc.waypoints[1].jiggle).toBeUndefined();
    expect(jiggleDoc.waypoints[2].jiggle).toEqual({ distanceM: 0.1, strokes: 2, startDeg: 0, stepDeg: 90, strokeTimeS: 0.2 });
    expect(() => encodeProjectFile(projectWith(jiggleDoc))).not.toThrow();
  });

  it("Round 2 #7: reserved project discriminators are stripped from standalone .path bodies and ambiguous envelopes are rejected", () => {
    const legacy = createDemoProject();
    legacy.paths[0].name = "Intended";
    (legacy.paths[0] as unknown as Record<string, unknown>).paths = [blankPath("Other")];
    (legacy.paths[0] as unknown as Record<string, unknown>).schemaVersion = "1.0";
    const decoded = decodeProjectValue(legacy).project;
    appendPath(decoded.paths[0], { x: 5, y: 2 });
    const enc = encodeProjectFile(decoded);
    const standalone = JSON.parse(projectDocuments(enc.project).find((d) => d.key.startsWith("path:"))!.contents);
    expect(standalone.version).toBe("2.2");
    expect("paths" in standalone).toBe(false);
    expect("schemaVersion" in standalone).toBe(false);
    expect(decodeProjectValue(standalone).project.paths[0].name).toBe("Intended");

    // Exact origin/main decoder logic refuses this standalone document instead of misreading it as a project
    const oldDecoderRefuses = (doc: Record<string, unknown>): boolean => {
      if (doc.schemaVersion !== undefined) return !["1.0", "1.1", "1.2", "1.3", "1.4"].includes(String(doc.schemaVersion));
      if (Array.isArray(doc.paths)) return false;
      if (Array.isArray(doc.waypoints) && doc.version !== undefined) return doc.version !== "2.0" && doc.version !== "2.1";
      return true;
    };
    expect(oldDecoderRefuses(standalone)).toBe(true);

    // Ambiguous envelopes mixing project and standalone path keys are rejected
    expect(() => decodeProjectValue({ ...standalone, paths: [blankPath("Other")] })).toThrow(/ambiguous/i);
    expect(() => decodeProjectValue({ ...standalone, schemaVersion: "1.0" })).toThrow(/ambiguous/i);
  });

  it("Round 2 #8: single-waypoint recomputation preserves pinned length-mode direction across delete and duplicate", () => {
    const doc = makePath([{ x: 0, y: 0 }, { x: 1, y: 0 }]);
    pathEditing.setTangentDirection(doc, 0, "nextC", 45);
    pathEditing.removeWaypoint(doc, 1);
    expect(pathEditing.tangentDirectionDeg(doc.waypoints[0], "nextC")).toBeCloseTo(45, 6);
    pathEditing.duplicateWaypoint(doc, 0);
    expect(pathEditing.tangentDirectionDeg(doc.waypoints[0], "nextC")).toBeCloseTo(45, 6);
    expect(measureCurve(doc.waypoints, 100).segExcs[0]).toBeLessThan(1e-6);
  });

  it("Round 2 #9: coincident reversal, linked foldback Undo, foldback flips, and arc midpoint insertion have zero distant drift", () => {
    // #9a: coincident foldback reversal + reopen + distant move
    const d9a = makePath([
      { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0 }, { x: 1, y: 0 },
      { x: -1, y: 0 }, { x: -2, y: 0 }, { x: -3, y: 0 },
    ]);
    pathEditing.reversePath(d9a);
    const re9a = decodeProjectValue(JSON.parse(encodeProjectFile(projectWith(d9a)).contents)).project.paths[0];
    const snap9a = clone(re9a.waypoints);
    pathEditing.moveWaypointTo(re9a, 0, { x: -3, y: 1 });
    expect(legMaxDisp(snap9a, re9a.waypoints, re9a.waypoints.length - 2)).toBeLessThan(1e-9);

    // #9b: linked foldback move + PathLinks.sync Undo
    const pA = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 1, y: 0 }]);
    pA.id = "foldA";
    pA.waypoints[2].positionLink = "fold-link";
    const pB = makePath([{ x: 1, y: 0 }, { x: 2, y: 0 }]);
    pB.id = "foldB";
    pB.waypoints[0].positionLink = "fold-link";
    const proj = createDemoProject();
    proj.paths = [pA, pB];
    proj.editor = { activePathId: "foldA" };
    const movedB = pathEditing.moveWaypointTo(clone(pB), 0, { x: 1, y: -1 });
    const afterM = PathLinks.sync({ ...proj, paths: [pA, movedB] }, "foldB", pB);
    const afterU = PathLinks.sync({ ...afterM, paths: [afterM.paths[0], pB] }, "foldB", movedB);
    expect(legMaxDisp(pA.waypoints, afterU.paths[0].waypoints, 0)).toBeLessThan(1e-9);

    // Reflection / rotation / reversal of single & coincident foldbacks remain invariant under recompute
    for (const pts of [
      [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 1, y: 0 }],
      [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0 }, { x: 1, y: 0 }],
    ]) {
      for (const mode of ["horizontal", "vertical", "rotate"] as const) {
        const f = flipPath(makePath(pts), mode, proj.robot);
        const beforeFlip = clone(f.waypoints);
        recomputeAutoHandles(f.waypoints);
        for (let seg = 0; seg < f.waypoints.length - 1; seg++) {
          expect(legMaxDisp(beforeFlip, f.waypoints, seg)).toBeLessThan(1e-9);
        }
      }
    }

    // #9c: legacy arc midpoint insertion settles automatic handles before preview/commit
    const d9c = blankPath("LegacyArcInsert");
    d9c.waypoints = [
      { x: -4, y: 0, prevC: { x: -4.6, y: 0 }, nextC: { x: -3.4, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "arc" },
      { x: -2, y: 0, prevC: { x: -2.6, y: 0 }, nextC: { x: -1.4, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "arc" },
    ];
    for (const pt of [{ x: 0, y: 0 }, { x: 0, y: 2 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 3, y: 2 }, { x: 4, y: 2 }]) {
      appendPath(d9c, pt);
    }
    const s9c = sample(d9c.waypoints, 40, true);
    const i0 = s9c.wpIdx![2], i1 = s9c.wpIdx![3];
    const midPt = s9c.pts[Math.floor((i0 + i1) / 2)];
    const a9c = d9c.waypoints[2], b9c = d9c.waypoints[3];
    const handle = Math.max(0.15, Math.min(dist(midPt, a9c), dist(b9c, midPt)) / 3);
    d9c.waypoints.splice(3, 0, {
      x: midPt.x, y: midPt.y,
      prevC: { x: midPt.x - Math.cos(midPt.heading) * handle, y: midPt.y - Math.sin(midPt.heading) * handle },
      nextC: { x: midPt.x + Math.cos(midPt.heading) * handle, y: midPt.y + Math.sin(midPt.heading) * handle },
      linked: true, thetaOn: false, theta: 0, stop: false, segType: a9c.segType || "arc",
    });
    pathEditing.settleInsertedOnPathWaypoint(d9c, 2, false);
    const re9c = decodeProjectValue(JSON.parse(encodeProjectFile(projectWith(d9c)).contents)).project.paths[0];
    const snap9c = clone(re9c.waypoints);
    pathEditing.moveWaypointTo(re9c, re9c.waypoints.length - 1, { x: 4, y: 3 });
    expect(legMaxDisp(snap9c, re9c.waypoints, 2)).toBeLessThan(1e-9);
    expect(legMaxDisp(snap9c, re9c.waypoints, 3)).toBeLessThan(1e-9);
  });
});

// =============================================================================
// 6. Randomized real-UI differential edit-sequence fuzzers (training + held-out)
// =============================================================================
function runDifferentialFuzzer(seedStart: number, numSeqs: number, stepsPerSeq: number, allowManual: boolean, startLegacy: boolean) {
  let seed = seedStart;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  let newInvalid = 0, newPureBlowups = 0, newPureMaxBack = 0, newPureMaxRatio = 0;
  let worseBlowupCount = 0;
  let worstDetail = "";

  for (let seq = 0; seq < numSeqs; seq++) {
    const initN = 2 + Math.floor(rand() * 3);
    const initPts: Array<{ x: number; y: number }> = [{ x: (rand() - 0.5) * 10, y: (rand() - 0.5) * 6 }];
    for (let i = 1; i < initN; i++) {
      const short = rand() < 0.5, len = short ? 0.04 + rand() * 0.25 : 0.5 + rand() * 4, ang = rand() * Math.PI * 2;
      initPts.push(clampWorldPoint({ x: initPts[i - 1].x + Math.cos(ang) * len, y: initPts[i - 1].y + Math.sin(ang) * len }));
    }

    let projMain = createDemoProject();
    let projNew = createDemoProject();
    projMain.paths[0].waypoints = mainBuildWaypointsRef(initPts);
    projNew.paths[0].waypoints = startLegacy ? mainBuildWaypointsRef(initPts) : buildWaypoints(initPts);
    const histMain: PathDoc[] = [clone(projMain.paths[0])];
    const histNew: PathDoc[] = [clone(projNew.paths[0])];
    const pushHist = () => {
      histMain.push(clone(projMain.paths[0])); if (histMain.length > 10) histMain.shift();
      histNew.push(clone(projNew.paths[0])); if (histNew.length > 10) histNew.shift();
    };

    for (let step = 0; step < stepsPerSeq; step++) {
      const n = projNew.paths[0].waypoints.length;
      if (projMain.paths[0].waypoints.length !== n) break;
      const op = rand();
      if (op < 0.24) {
        const i = Math.floor(rand() * n);
        let pt: ControlPoint;
        if (rand() < 0.4 && n >= 2) {
          const ref = projNew.paths[0].waypoints[(i + 1) % n];
          const len = 0.03 + rand() * 0.2, ang = rand() * Math.PI * 2;
          pt = { x: ref.x + Math.cos(ang) * len, y: ref.y + Math.sin(ang) * len };
        } else pt = { x: (rand() - 0.5) * 14, y: (rand() - 0.5) * 7 };
        // Main move translates handles without recompute
        const wm = projMain.paths[0].waypoints[i], nxt = clampWorldPoint(pt), dx = nxt.x - wm.x, dy = nxt.y - wm.y;
        wm.x = nxt.x; wm.y = nxt.y; wm.prevC.x += dx; wm.prevC.y += dy; wm.nextC.x += dx; wm.nextC.y += dy;
        pathEditing.moveWaypointTo(projNew.paths[0], i, pt);
        pushHist();
      } else if (op < 0.38 && n < 8) {
        const end = projNew.paths[0].waypoints[n - 1];
        const len = rand() < 0.5 ? 0.06 + rand() * 0.25 : 0.5 + rand() * 3.5, ang = rand() * Math.PI * 2;
        const pt = { x: end.x + Math.cos(ang) * len, y: end.y + Math.sin(ang) * len };
        mainAppendRef(projMain.paths[0], pt);
        appendPath(projNew.paths[0], pt);
        pushHist();
      } else if (op < 0.49 && n < 8) {
        const i = Math.floor(rand() * n);
        // Main duplicate
        const wms = projMain.paths[0].waypoints, src = clone(wms[i]);
        const p2 = clampWorldPoint({ x: src.x + 0.4, y: src.y + 0.4 }); src.x = p2.x; src.y = p2.y;
        wms.splice(i + 1, 0, src); const hd = mainAutoHandlesRef(wms, i + 1); src.prevC = hd.prevC; src.nextC = hd.nextC;
        wms[0].thetaOn = true; wms[wms.length - 1].thetaOn = true;
        pathEditing.duplicateWaypoint(projNew.paths[0], i);
        pushHist();
      } else if (op < 0.59 && n > 2) {
        const i = Math.floor(rand() * n);
        projMain.paths[0].waypoints.splice(i, 1);
        projMain.paths[0].waypoints[0].thetaOn = true;
        projMain.paths[0].waypoints[projMain.paths[0].waypoints.length - 1].thetaOn = true;
        pathEditing.removeWaypoint(projNew.paths[0], i);
        pushHist();
      } else if (op < 0.69 && n >= 3) {
        const from = Math.floor(rand() * n); let to = Math.floor(rand() * n); if (to === from) to = (from + 1) % n;
        const [m] = projMain.paths[0].waypoints.splice(from, 1);
        projMain.paths[0].waypoints.splice(to, 0, m);
        projMain.paths[0].waypoints[0].thetaOn = true;
        projMain.paths[0].waypoints[projMain.paths[0].waypoints.length - 1].thetaOn = true;
        pathEditing.reorderWaypoint(projNew.paths[0], from, to);
        pushHist();
      } else if (allowManual && op < 0.77) {
        const i = Math.floor(rand() * n);
        const which: 0 | 1 = i === 0 ? 1 : i === n - 1 ? 0 : (rand() < 0.5 ? 0 : 1);
        const len = 0.05 + rand() * 1.5, ang = rand() * Math.PI * 2;
        const w = projNew.paths[0].waypoints[i];
        const pt = { x: w.x + Math.cos(ang) * len, y: w.y + Math.sin(ang) * len };
        mainMoveHandleRef(projMain.paths[0], i, which, pt);
        moveHandle(projNew.paths[0], i, which, pt);
        pushHist();
      } else if (allowManual && op < 0.82) {
        const i = Math.floor(rand() * n);
        const key: "prevC" | "nextC" = i === 0 ? "nextC" : i === n - 1 ? "prevC" : (rand() < 0.5 ? "prevC" : "nextC");
        const len = 0.1 + rand() * 1.2;
        mainSetHandleLenRef(projMain.paths[0], i, key, len);
        setHandleLen(projNew.paths[0], i, key, len);
        pushHist();
      } else if (allowManual && op < 0.87) {
        const i = Math.floor(rand() * n);
        const key: "prevC" | "nextC" = i === 0 ? "nextC" : i === n - 1 ? "prevC" : (rand() < 0.5 ? "prevC" : "nextC");
        const deg = (rand() - 0.5) * 360;
        // Main setTangentDirection (without recompute)
        const wm = projMain.paths[0].waypoints[i], rad = (deg % 360) * Math.PI / 180, ux = Math.cos(rad), uy = Math.sin(rad);
        const place = (k: "prevC" | "nextC", l: number) => { const sgn = k === "prevC" ? -1 : 1; wm[k] = { x: wm.x + sgn * ux * l, y: wm.y + sgn * uy * l }; };
        place(key, Math.hypot(wm[key].x - wm.x, wm[key].y - wm.y) || 0.1);
        if (!wm.stop && i > 0 && i < n - 1) {
          const other = key === "prevC" ? "nextC" : "prevC";
          place(other, Math.hypot(wm[other].x - wm.x, wm[other].y - wm.y));
          wm.linked = true; wm.corner = false;
        }
        pathEditing.setTangentDirection(projNew.paths[0], i, key, deg);
        pushHist();
      } else if (op < 0.91) {
        projMain.paths[0] = flipPath(projMain.paths[0], "horizontal", projMain.robot);
        projNew.paths[0] = flipPath(projNew.paths[0], "horizontal", projNew.robot);
        pushHist();
      } else if (op < 0.96) {
        if (histMain.length > 1 && histNew.length > 1) {
          histMain.pop(); projMain.paths[0] = clone(histMain[histMain.length - 1]);
          histNew.pop(); projNew.paths[0] = clone(histNew[histNew.length - 1]);
        }
      } else {
        const encN = encodeProjectFile(projNew);
        projNew = decodeProjectValue(JSON.parse(encN.contents)).project;
        projMain = JSON.parse(JSON.stringify(projMain));
      }

      if (projMain.paths[0].waypoints.length !== projNew.paths[0].waypoints.length) break;

      const vMain = validateProjectSource(projMain);
      const vNew = validateProjectSource(projNew);
      if (!vNew.ok) newInvalid++;

      const mm = measureCurve(projMain.paths[0].waypoints, 20);
      const mn = measureCurve(projNew.paths[0].waypoints, 20);

      if (!allowManual && !startLegacy) {
        if (mn.totalRatio > 2.0) newPureBlowups++;
        if (mn.maxBackOverL > newPureMaxBack) newPureMaxBack = mn.maxBackOverL;
        if (mn.totalRatio > newPureMaxRatio) newPureMaxRatio = mn.totalRatio;
      }

      // Compare matched histories per leg (length + excursion) and total with strict bounds (no loose 25% waivers)
      let legWorse = false;
      for (let k = 0; k < mn.segLens.length; k++) {
        const ch = Math.max(mn.segChords[k], 0.05);
        if (!allowManual && !startLegacy) {
          if (mn.segLens[k] / ch > 2.0 && mn.segLens[k] > mm.segLens[k] + 1e-4) legWorse = true;
          if (mn.segExcs[k] / ch > 0.5 && mn.segExcs[k] > mm.segExcs[k] + 1e-4) legWorse = true;
        } else {
          // A segment whose active handles are both manually authored and whose sampled
          // points all lie geometrically inside the user's control polygon convex hull is
          // faithful to the authored handles rather than a curvature-lift blowup.
          const a = projNew.paths[0].waypoints[k], b = projNew.paths[0].waypoints[k + 1];
          const bothAuth = !a.autoHandles?.next && !b.autoHandles?.prev;
          const inHull = mn.segInControlHull[k];
          const inAuthHull = bothAuth && inHull;
          const pad = inHull ? 0.35 : 0.25;
          if (!inAuthHull && mn.segLens[k] / ch > 2.0 && mn.segLens[k] > mm.segLens[k] * 1.08 + pad) legWorse = true;
          if (!inAuthHull && mn.segExcs[k] / ch > 0.5 && mn.segExcs[k] > mm.segExcs[k] * 1.08 + pad) legWorse = true;
        }
      }
      const totWorse = mn.totalRatio > 1.8 && mn.totalLen > mm.totalLen * 1.08 + 0.30;
      if (vMain.ok && (legWorse || totWorse)) {
        // Also verify same waypoint coordinates (no prior atomic rejection divergence on legacy paths)
        const samePos = projMain.paths[0].waypoints.every((wm, idx) =>
          Math.abs(wm.x - projNew.paths[0].waypoints[idx].x) < 1e-6 && Math.abs(wm.y - projNew.paths[0].waypoints[idx].y) < 1e-6,
        );
        if (samePos) {
          worseBlowupCount++;
          worstDetail = `seq=${seq} step=${step} main=${mm.totalLen.toFixed(2)}m new=${mn.totalLen.toFixed(2)}m`;
        }
      }
    }
  }
  return { newInvalid, newPureBlowups, newPureMaxBack, newPureMaxRatio, worseBlowupCount, worstDetail };
}

describe("randomized real-UI edit-sequence differential fuzzer vs main", () => {
  it("training seed (42424242): pure-auto edits have zero invalid states, zero blowups, zero backward motion", () => {
    const res = runDifferentialFuzzer(42424242, 120, 20, false, false);
    expect(res.newInvalid).toBe(0);
    expect(res.newPureBlowups).toBe(0);
    expect(res.newPureMaxBack).toBe(0);
    expect(res.newPureMaxRatio).toBeLessThan(1.3);
    expect(res.worseBlowupCount, res.worstDetail).toBe(0);
  });

  it("training seed (42424242): mixed manual+auto edits have zero invalid states and zero worse-than-main blowups", () => {
    const res = runDifferentialFuzzer(42424242, 120, 20, true, false);
    expect(res.newInvalid).toBe(0);
    expect(res.worseBlowupCount, res.worstDetail).toBe(0);
  });

  it("held-out seed (20270101): pure-auto edits have zero invalid states, zero blowups, zero backward motion", () => {
    const res = runDifferentialFuzzer(20270101, 120, 20, false, false);
    expect(res.newInvalid).toBe(0);
    expect(res.newPureBlowups).toBe(0);
    expect(res.newPureMaxBack).toBe(0);
    expect(res.newPureMaxRatio).toBeLessThan(1.3);
    expect(res.worseBlowupCount, res.worstDetail).toBe(0);
  });

  it("held-out seed (20270102, 25 steps): mixed manual+auto edits have zero invalid states and zero worse-than-main blowups", () => {
    const res = runDifferentialFuzzer(20270102, 120, 25, true, false);
    expect(res.newInvalid).toBe(0);
    expect(res.worseBlowupCount, res.worstDetail).toBe(0);
  });

  it("held-out seed (20270103): direct edits to legacy saved paths have zero invalid states and zero worse-than-main blowups", () => {
    const res = runDifferentialFuzzer(20270103, 100, 15, true, true);
    expect(res.newInvalid).toBe(0);
    expect(res.worseBlowupCount, res.worstDetail).toBe(0);
  });

  it("extended held-out seeds (20270104/20270105): insertOffPath, setStop, reversePath, and full-range [0.02, 0.98] PM.splitBezier stay valid and beat main", () => {
    for (const [seedStart, allowManual] of [[20270104, false], [20270105, true]] as const) {
      let seed = seedStart;
      const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      let invalid = 0, pureBlowups = 0, worseBlowups = 0;
      let worstDetail = "";
      for (let seq = 0; seq < 80; seq++) {
        const initPts = [
          { x: (rand() - 0.5) * 8, y: (rand() - 0.5) * 4 },
          { x: (rand() - 0.5) * 8, y: (rand() - 0.5) * 4 },
          { x: (rand() - 0.5) * 8, y: (rand() - 0.5) * 4 },
        ];
        const docMain = blankPath("SplitMain");
        docMain.waypoints = mainBuildWaypointsRef(initPts);
        const docNew = makePath(initPts);
        for (let step = 0; step < 15; step++) {
          const n = docNew.waypoints.length;
          if (docMain.waypoints.length !== n) break;
          const op = rand();
          if (op < 0.22 && n < 8) {
            const seg = Math.floor(rand() * (n - 1));
            const a = docNew.waypoints[seg], b = docNew.waypoints[seg + 1];
            const mid = clampWorldPoint({ x: (a.x + b.x) / 2 + (rand() - 0.5) * 0.8, y: (a.y + b.y) / 2 + (rand() - 0.5) * 0.8 });
            const mainNw: Waypoint = {
              x: mid.x, y: mid.y, prevC: { ...mid }, nextC: { ...mid },
              linked: true, thetaOn: false, theta: 0, stop: false, segType: "bezier",
            };
            docMain.waypoints.splice(seg + 1, 0, mainNw);
            const hd = mainAutoHandlesRef(docMain.waypoints, seg + 1);
            mainNw.prevC = hd.prevC; mainNw.nextC = hd.nextC;
            pathEditing.insertOffPathWaypoint(docNew, seg, mid);
          } else if (op < 0.40 && n >= 3) {
            const i = 1 + Math.floor(rand() * (n - 2));
            const nextStop = !docNew.waypoints[i].stop;
            docMain.waypoints[i].stop = nextStop;
            docMain.waypoints[i].linked = !nextStop;
            if (!nextStop) pathEditing.alignWaypointHandles(docMain.waypoints[i]);
            pathEditing.setWaypointStop(docNew, i, nextStop);
          } else if (op < 0.56) {
            pathEditing.reversePath(docMain);
            pathEditing.reversePath(docNew);
          } else if (op < 0.78 && n < 8) {
            const seg = Math.floor(rand() * (n - 1));
            // Exercise the real editor range including extreme off-center splits (0.02..0.98)
            const tRoll = rand();
            const t = tRoll < 0.2 ? 0.05 : tRoll < 0.4 ? 0.95 : 0.02 + rand() * 0.96;
            const ma = docMain.waypoints[seg], mb = docMain.waypoints[seg + 1];
            const msp = PM.splitBezier(ma, ma.nextC, mb.prevC, mb, t);
            ma.nextC = msp.left[1]; mb.prevC = msp.right[2];
            docMain.waypoints.splice(seg + 1, 0, {
              x: msp.point.x, y: msp.point.y, prevC: msp.left[2], nextC: msp.right[1],
              linked: true, thetaOn: false, theta: 0, stop: false, segType: ma.segType || "bezier",
            });
            splitBezierOnPath(docNew, seg, t);
          } else if (allowManual && op < 0.89) {
            const i = Math.floor(rand() * n);
            const which: 0 | 1 = i === 0 ? 1 : i === n - 1 ? 0 : (rand() < 0.5 ? 0 : 1);
            const len = 0.05 + rand() * 1.2, ang = rand() * Math.PI * 2;
            const w = docNew.waypoints[i];
            const pt = { x: w.x + Math.cos(ang) * len, y: w.y + Math.sin(ang) * len };
            mainMoveHandleRef(docMain, i, which, pt);
            moveHandle(docNew, i, which, pt);
          } else {
            const i = Math.floor(rand() * n);
            const pt = clampWorldPoint({ x: (rand() - 0.5) * 12, y: (rand() - 0.5) * 6 });
            const wm = docMain.waypoints[i], dx = pt.x - wm.x, dy = pt.y - wm.y;
            wm.x = pt.x; wm.y = pt.y; wm.prevC.x += dx; wm.prevC.y += dy; wm.nextC.x += dx; wm.nextC.y += dy;
            pathEditing.moveWaypointTo(docNew, i, pt);
          }
          if (docMain.waypoints.length !== docNew.waypoints.length) break;
          const vMain = validateProjectSource(projectWith(docMain));
          const vNew = validateProjectSource(projectWith(docNew));
          if (!vNew.ok) invalid++;
          const mm = measureCurve(docMain.waypoints, 16);
          const mn = measureCurve(docNew.waypoints, 16);
          if (!allowManual && mn.totalRatio > 2.2) pureBlowups++;
          if (vMain.ok) {
            let legWorse = false;
            for (let k = 0; k < mn.segLens.length; k++) {
              const ch = Math.max(mn.segChords[k], 0.05);
              const a = docNew.waypoints[k], b = docNew.waypoints[k + 1];
              const bothAuth = !a.autoHandles?.next && !b.autoHandles?.prev;
              const inHull = mn.segInControlHull[k];
              const inAuthHull = bothAuth && inHull;
              if (!allowManual) {
                if (mn.segLens[k] / ch > 2.0 && mn.segLens[k] > mm.segLens[k] + 1e-4) legWorse = true;
                if (mn.segExcs[k] / ch > 0.5 && mn.segExcs[k] > mm.segExcs[k] + 1e-4) legWorse = true;
              } else {
                const pad = inHull ? 0.35 : 0.25;
                if (!inAuthHull && mn.segLens[k] / ch > 2.0 && mn.segLens[k] > mm.segLens[k] * 1.08 + pad) legWorse = true;
                if (!inAuthHull && mn.segExcs[k] / ch > 0.5 && mn.segExcs[k] > mm.segExcs[k] * 1.08 + pad) legWorse = true;
              }
            }
            const totWorse = mn.totalRatio > 1.8 && mn.totalLen > mm.totalLen * 1.08 + 0.30;
            if (legWorse || totWorse) {
              worseBlowups++;
              worstDetail = `seed=${seedStart} seq=${seq} step=${step} main=${mm.totalLen.toFixed(2)}m new=${mn.totalLen.toFixed(2)}m`;
            }
          }
        }
      }
      expect(invalid).toBe(0);
      if (!allowManual) expect(pureBlowups).toBe(0);
      expect(worseBlowups, worstDetail).toBe(0);
    }
  });
});

// =============================================================================
// 7. Adversarial geometry, symmetry, zero-length, Look-at, and Find-a-way-around
// =============================================================================
describe("adversarial symmetry, curved legacy append, degenerate legs, and feature integration", () => {
  it("curved legacy append never disturbs the saved preceding leg more than main", () => {
    for (const yL of [-0.8, -0.3, 0, 0.3, 0.8]) {
      for (const L of [0.1, 0.3, 0.8, 2.0, 4.0]) {
        for (const deg of [15, 45, 90, 135]) {
          const rad = deg * Math.PI / 180;
          const legacyBase = (): PathDoc => {
            const d = blankPath("CurvedLegacy");
            d.waypoints = [
              { x: 0, y: 0, prevC: { x: -0.6, y: -yL }, nextC: { x: 0.6, y: yL }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
              { x: 2, y: 0, prevC: { x: 1.4, y: 0 }, nextC: { x: 2.6, y: 0 }, linked: true, thetaOn: true, theta: 0, stop: false, segType: "bezier" },
            ];
            return d;
          };
          const pt = { x: 2 + Math.cos(rad) * L, y: Math.sin(rad) * L };
          const base = legacyBase();
          const basePts = sample(base.waypoints, 40).pts;
          const mDoc = legacyBase(); mainAppendRef(mDoc, pt);
          const nDoc = legacyBase(); appendPath(nDoc, pt);
          const mPts = sample(mDoc.waypoints, 40).pts.filter((p) => p.seg === 0);
          const nPts = sample(nDoc.waypoints, 40).pts.filter((p) => p.seg === 0);
          let maxDispMain = 0, maxDispNew = 0;
          for (let k = 0; k < Math.min(basePts.length, mPts.length, nPts.length); k++) {
            maxDispMain = Math.max(maxDispMain, dist(basePts[k], mPts[k]));
            maxDispNew = Math.max(maxDispNew, dist(basePts[k], nPts[k]));
          }
          expect(maxDispNew, `yL=${yL} L=${L} deg=${deg}`).toBeLessThanOrEqual(maxDispMain + 1e-3);
        }
      }
    }
  });

  it("recomputeAutoHandles is reversal-symmetric across 200 random mixed manual+auto paths", () => {
    let seed = 987654321;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let trial = 0; trial < 200; trial++) {
      const n = 3 + Math.floor(rand() * 4);
      const pts: Array<{ x: number; y: number }> = [{ x: (rand() - 0.5) * 6, y: (rand() - 0.5) * 4 }];
      for (let i = 1; i < n; i++) {
        const len = rand() < 0.4 ? 0.08 + rand() * 0.25 : 0.6 + rand() * 3.0;
        const ang = (rand() - 0.5) * Math.PI * 1.4;
        pts.push(clampWorldPoint({ x: pts[i - 1].x + Math.cos(ang) * len, y: pts[i - 1].y + Math.sin(ang) * len }));
      }
      const wps = buildWaypoints(pts);
      // Randomly turn 1 or 2 handles into authored handles
      for (let i = 1; i < n - 1; i++) {
        if (rand() < 0.45) {
          const isPrev = rand() < 0.5;
          const h = 0.05 + rand() * 1.8;
          const ang = (rand() - 0.5) * Math.PI;
          const ux = Math.cos(ang), uy = Math.sin(ang);
          if (isPrev) {
            wps[i].prevC = { x: wps[i].x - ux * h, y: wps[i].y - uy * h };
            wps[i].autoHandles = { next: "length" };
          } else {
            wps[i].nextC = { x: wps[i].x + ux * h, y: wps[i].y + uy * h };
            wps[i].autoHandles = { prev: "length" };
          }
        }
      }
      const fwd = clone(wps);
      recomputeAutoHandles(fwd);
      const rev = clone(wps).reverse().map((w) => ({
        ...w,
        prevC: { ...w.nextC },
        nextC: { ...w.prevC },
        ...(w.autoHandles ? {
          autoHandles: {
            ...(w.autoHandles.next ? { prev: w.autoHandles.next } : {}),
            ...(w.autoHandles.prev ? { next: w.autoHandles.prev } : {}),
          },
        } : {}),
      }));
      recomputeAutoHandles(rev);
      const revBack = rev.reverse().map((w) => ({ ...w, prevC: w.nextC, nextC: w.prevC }));
      for (let i = 0; i < n; i++) {
        expect(dist(fwd[i].prevC, revBack[i].prevC), `trial=${trial} i=${i} prevC`).toBeLessThan(1e-7);
        expect(dist(fwd[i].nextC, revBack[i].nextC), `trial=${trial} i=${i} nextC`).toBeLessThan(1e-7);
      }
    }
  });

  it("handles coincident zero-length legs and 180-degree retraced foldbacks cleanly", () => {
    const coincident = makePath([{ x: 2.2, y: 4 }, { x: 2.2, y: 4 }]);
    expect(coincident.waypoints[0].nextC).toEqual({ x: 2.2, y: 4 });
    expect(coincident.waypoints[1].prevC).toEqual({ x: 2.2, y: 4 });
    expect(sample(coincident.waypoints, 20).length).toBeCloseTo(0, 12);

    const foldback = makePath([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 0, y: 0 }]);
    expect(validateProjectSource(projectWith(foldback)).ok).toBe(true);
    const m = measureCurve(foldback.waypoints, 32);
    expect(m.maxExcursion).toBeLessThan(0.05);
    expect(m.totalLen).toBeLessThan(8.2);
  });

  it("preserves Look at a point and Find a way around on paths with short legs", () => {
    const project = createStarterProject();
    const doc = project.paths[0];
    doc.waypoints = buildWaypoints([
      { x: 6.5, y: 1.5 },
      { x: 6.2, y: 1.5 },
      { x: 1.5, y: 1.5 },
    ]);
    lookAtPath(doc, { x: 4.0, y: 0.0 });
    appendPath(doc, { x: -1.5, y: 1.5 });
    expect(doc.waypoints[2].segmentHeadingMode).toBe("lookAt");
    expect(doc.waypoints[2].segmentLookAt).toEqual({ x: 4.0, y: 0.0 });
    const plan = planPath({ path: doc, robot: project.robot, field: project.field });
    expect(plan.bestEffort?.samples.length ?? plan.trajectory?.samples.length ?? 0).toBeGreaterThan(2);

    // Find a way around a crossing obstacle starting from a path with a short leg
    const detour = createDemoProject();
    detour.paths[0].waypoints = buildWaypoints([
      { x: 7.0, y: 1.4 },
      { x: 6.7, y: 1.4 },
      { x: -1.7, y: 1.4 },
    ]);
    const search = optimizeRouteFinal({ path: detour.paths[0], robot: detour.robot }, { maximumEvaluations: 3, budgetMs: 5000 });
    expect(search.candidate, JSON.stringify(search.statistics)).toBeDefined();
    const applied = applyRoute(detour.paths[0], search.candidate!.routeGeometry!);
    expect(validateProjectSource({ ...detour, paths: [applied] }).ok).toBe(true);
  });
});
