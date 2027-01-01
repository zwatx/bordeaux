import type { AutoHandleMode, ControlPoint, Waypoint, WaypointAutoHandles } from "../types";

export const AUTO_HANDLE_FACTOR = 1 / 3;
export const MIN_AUTO_HANDLE_M = 1e-4;
const QUINTIC_K = 0.05184;

export function isSplitHandleMode(mode: AutoHandleMode | undefined): boolean {
  return mode === "split" || mode === "split-length";
}

export function isActiveAutoMode(mode: AutoHandleMode | undefined): boolean {
  return mode === "full" || mode === "length";
}

function dist(a: ControlPoint, b: ControlPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function unit(dx: number, dy: number): { x: number; y: number; len: number } {
  const m = Math.hypot(dx, dy);
  return m > 1e-9 ? { x: dx / m, y: dy / m, len: m } : { x: 1, y: 0, len: 0 };
}

function isBezier(w: Pick<Waypoint, "segType">): boolean {
  return !w.segType || w.segType === "bezier";
}

function isSmoothInterior(wps: readonly Waypoint[], i: number): boolean {
  if (i <= 0 || i >= wps.length - 1) return false;
  const w = wps[i];
  return !w.stop && w.linked !== false && !w.corner && isBezier(wps[i - 1]) && isBezier(w);
}

export function setAutoHandleModes(
  w: Waypoint,
  prev?: AutoHandleMode,
  next?: AutoHandleMode,
  flipFold?: boolean,
): void {
  if (!prev && !next) {
    delete w.autoHandles;
    return;
  }
  const modes: WaypointAutoHandles = {};
  if (prev) modes.prev = prev;
  if (next) modes.next = next;
  const keepFlip = flipFold !== undefined ? flipFold : Boolean(w.autoHandles?.flipFold);
  if (keepFlip) modes.flipFold = true;
  w.autoHandles = modes;
}

export function stripAutoHandles(waypoints: readonly Waypoint[]): void {
  for (const w of waypoints) delete w.autoHandles;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function pathUsesAutoHandles(path: unknown): boolean {
  return isRecord(path) && Array.isArray(path.waypoints)
    && path.waypoints.some((w) => isRecord(w) && w.autoHandles !== undefined);
}

export function projectUsesAutoHandles(project: unknown): boolean {
  return isRecord(project) && Array.isArray(project.paths)
    && project.paths.some((path) => pathUsesAutoHandles(path));
}

export function hasInvalidInteriorHandles(waypoints: readonly Waypoint[]): boolean {
  for (let i = 1; i < waypoints.length - 1; i++) {
    const w = waypoints[i];
    if (w.stop) continue;
    const inX = w.x - w.prevC.x, inY = w.y - w.prevC.y;
    const outX = w.nextC.x - w.x, outY = w.nextC.y - w.y;
    const inL = Math.hypot(inX, inY), outL = Math.hypot(outX, outY);
    if (inL <= 1e-6 || outL <= 1e-6) return true;
    if (Math.abs(inX * outY - inY * outX) / (inL * outL) > 1e-3) return true;
    if (inX * outX + inY * outY <= 0) return true;
  }
  return false;
}

function bisectorDir(uIn: ControlPoint, uOut: ControlPoint, flipFold = false): ControlPoint {
  const sx = uIn.x + uOut.x, sy = uIn.y + uOut.y;
  const sm = Math.hypot(sx, sy);
  if (sm > 1e-6) return { x: sx / sm, y: sy / sm };
  return flipFold ? { x: uIn.y, y: -uIn.x } : { x: -uIn.y, y: uIn.x };
}

function existingTangent(w: Partial<Pick<Waypoint, "x" | "y" | "prevC" | "nextC">>): ControlPoint | null {
  if (w.prevC && w.nextC) {
    const u = unit(w.nextC.x - w.prevC.x, w.nextC.y - w.prevC.y);
    if (u.len > 1e-9) return { x: u.x, y: u.y };
  }
  if (w.nextC && w.x !== undefined && w.y !== undefined) {
    const u = unit(w.nextC.x - w.x, w.nextC.y - w.y);
    if (u.len > 1e-9) return { x: u.x, y: u.y };
  }
  if (w.prevC && w.x !== undefined && w.y !== undefined) {
    const u = unit(w.x - w.prevC.x, w.y - w.prevC.y);
    if (u.len > 1e-9) return { x: u.x, y: u.y };
  }
  return null;
}

function computeLegVectors(
  wps: readonly (ControlPoint & Partial<Pick<Waypoint, "autoHandles">>)[],
): { legLen: number[]; legDir: ControlPoint[]; coincidentFoldLegs: number[] } {
  const n = wps.length;
  const legLen = new Array<number>(n - 1);
  const legDir = new Array<ControlPoint | null>(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const u = unit(wps[i + 1].x - wps[i].x, wps[i + 1].y - wps[i].y);
    legLen[i] = u.len;
    legDir[i] = u.len > 1e-9 ? { x: u.x, y: u.y } : null;
  }
  const resolved = new Array<ControlPoint>(n - 1);
  const coincidentFoldLegs: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    if (legDir[i]) {
      resolved[i] = legDir[i]!;
      continue;
    }
    let found: ControlPoint | null = null;
    for (let d = 1; d < n; d++) {
      const left = i - d >= 0 ? legDir[i - d] : null;
      const right = i + d < n - 1 ? legDir[i + d] : null;
      if (left && right) {
        if (Math.hypot(left.x + right.x, left.y + right.y) <= 1e-6) {
          coincidentFoldLegs.push(i);
        }
        const flip = Boolean(wps[i]?.autoHandles?.flipFold || wps[i + 1]?.autoHandles?.flipFold);
        found = bisectorDir(left, right, flip);
        break;
      }
      if (left) { found = left; break; }
      if (right) { found = right; break; }
    }
    resolved[i] = found || { x: 1, y: 0 };
  }
  return { legLen, legDir: resolved, coincidentFoldLegs };
}

function hasAuto(w: Waypoint): boolean {
  return !w.optimizerAdded && Boolean(w.autoHandles && (w.autoHandles.prev || w.autoHandles.next));
}

function hasActiveAuto(w: Waypoint): boolean {
  return !w.optimizerAdded && Boolean(w.autoHandles && (isActiveAutoMode(w.autoHandles.prev) || isActiveAutoMode(w.autoHandles.next)));
}

/** Waypoint indices with automatic handles currently sitting on an exact 180° foldback tie. */
export function foldbackAutoIndices(wps: readonly Waypoint[]): Set<number> {
  const out = new Set<number>();
  const n = wps.length;
  if (n < 3) return out;
  const { legLen, legDir, coincidentFoldLegs } = computeLegVectors(wps);
  if (legLen.every((l) => l <= 1e-9)) return out;
  for (const seg of coincidentFoldLegs) {
    if (hasAuto(wps[seg])) out.add(seg);
    if (hasAuto(wps[seg + 1])) out.add(seg + 1);
  }
  for (let i = 1; i < n - 1; i++) {
    if (!hasAuto(wps[i]) || wps[i].stop) continue;
    const uIn = legDir[i - 1], uOut = legDir[i];
    if (Math.hypot(uIn.x + uOut.x, uIn.y + uOut.y) <= 1e-6) out.add(i);
  }
  return out;
}

/**
 * Releases contiguous `"split"` / `"split-length"` handles connected to `seedIndices`
 * back to `"full"` / `"length"` so edits touching a split curve rebalance cleanly
 * while distant splits remain bit-for-bit untouched.
 */
export function releaseSplitHandlesAround(wps: Waypoint[], seedIndices: readonly number[]): boolean {
  const n = wps.length;
  if (n === 0 || seedIndices.length === 0) return false;
  const queue: number[] = [];
  const queued = new Set<number>();
  const enqueue = (idx: number) => {
    if (idx >= 0 && idx < n && !queued.has(idx)) {
      queued.add(idx);
      queue.push(idx);
    }
  };
  for (const s of seedIndices) {
    if (s < 0 || s >= n) continue;
    const ah = wps[s].autoHandles;
    if (isSplitHandleMode(ah?.prev) || isSplitHandleMode(ah?.next)) enqueue(s);
    if (s > 0 && isSplitHandleMode(wps[s - 1].autoHandles?.next)) enqueue(s - 1);
    if (s + 1 < n && isSplitHandleMode(wps[s + 1].autoHandles?.prev)) enqueue(s + 1);
  }
  if (queue.length === 0) return false;
  const fromSplit = (mode?: AutoHandleMode): AutoHandleMode | undefined =>
    mode === "split" ? "full" : mode === "split-length" ? "length" : mode;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const i = queue[cursor];
    const ah = wps[i].autoHandles;
    if (!ah) continue;
    const hadPrevSplit = isSplitHandleMode(ah.prev);
    const hadNextSplit = isSplitHandleMode(ah.next);
    if (hadPrevSplit || hadNextSplit) {
      setAutoHandleModes(wps[i], fromSplit(ah.prev), fromSplit(ah.next));
    }
    if (hadPrevSplit && i > 0 && (isSplitHandleMode(wps[i - 1].autoHandles?.next) || isSplitHandleMode(wps[i - 1].autoHandles?.prev))) {
      enqueue(i - 1);
    }
    if (hadNextSplit && i + 1 < n && (isSplitHandleMode(wps[i + 1].autoHandles?.prev) || isSplitHandleMode(wps[i + 1].autoHandles?.next))) {
      enqueue(i + 1);
    }
  }
  return true;
}

function turnScaleForLegs(uIn: ControlPoint, uOut: ControlPoint): number {
  const dot = uIn.x * uOut.x + uIn.y * uOut.y;
  if (dot >= -0.95) return 1;
  return Math.max(0.02, 1 - 0.98 * ((-0.95 - dot) / 0.05));
}

/** Local scale-invariant automatic handles for a single waypoint index (no 0.6 m floor). */
export function computeLocalAutoHandles(
  waypoints: readonly (ControlPoint & Partial<Pick<Waypoint, "segType" | "stop" | "prevC" | "nextC">>)[],
  i: number,
): { prevC: ControlPoint; nextC: ControlPoint } {
  const w = waypoints[i];
  const n = waypoints.length;
  if (n <= 1) {
    return { prevC: { x: w.x - 0.6, y: w.y }, nextC: { x: w.x + 0.6, y: w.y } };
  }
  const { legLen, legDir } = computeLegVectors(waypoints);
  const isStart = i === 0, isEnd = i === n - 1;
  const isInteriorMoving = !isStart && !isEnd && !w.stop;
  if (legLen.every((l) => l <= 1e-9)) {
    if (!isInteriorMoving) return { prevC: { x: w.x, y: w.y }, nextC: { x: w.x, y: w.y } };
    const t = existingTangent(w) || { x: 1, y: 0 };
    return {
      prevC: { x: w.x - t.x * MIN_AUTO_HANDLE_M, y: w.y - t.y * MIN_AUTO_HANDLE_M },
      nextC: { x: w.x + t.x * MIN_AUTO_HANDLE_M, y: w.y + t.y * MIN_AUTO_HANDLE_M },
    };
  }
  const lIn = i > 0 ? legLen[i - 1] : legLen[0];
  const lOut = i < n - 1 ? legLen[i] : legLen[n - 2];
  const uIn = i > 0 ? legDir[i - 1] : legDir[0];
  const uOut = i < n - 1 ? legDir[i] : legDir[n - 2];

  if (isInteriorMoving) {
    const t = bisectorDir(uIn, uOut, false);
    const smooth = isBezier(waypoints[i - 1]) && isBezier(w);
    const scale = turnScaleForLegs(uIn, uOut);
    const lShort = Math.min(lIn, lOut), lLong = Math.max(lIn, lOut);
    const hShort = Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lShort * scale);
    const rawLong = Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * Math.sqrt(Math.max(lShort, MIN_AUTO_HANDLE_M) * lLong) * scale);
    const hLong = lShort <= 1e-9 ? Math.min(rawLong, 5 * MIN_AUTO_HANDLE_M) : rawLong;
    const hIn = smooth ? (lIn <= lOut ? hShort : hLong) : Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lIn * scale);
    const hOut = smooth ? (lOut <= lIn ? hShort : hLong) : Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lOut * scale);
    return {
      prevC: { x: w.x - t.x * hIn, y: w.y - t.y * hIn },
      nextC: { x: w.x + t.x * hOut, y: w.y + t.y * hOut },
    };
  }

  const hIn = lIn > 1e-9 ? Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lIn) : 0;
  const hOut = lOut > 1e-9 ? Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lOut) : 0;
  const dPrev = isStart ? uOut : uIn;
  const dNext = isEnd ? uIn : uOut;
  return {
    prevC: { x: w.x - dPrev.x * hIn, y: w.y - dPrev.y * hIn },
    nextC: { x: w.x + dNext.x * hOut, y: w.y + dNext.y * hOut },
  };
}

export interface JointLiftComponents {
  hIn: number;
  hOut: number;
  t: ControlPoint;
  nx: number;
  ny: number;
  yL: number;
  yR: number;
  liftIn: number;
  liftOut: number;
}

export function jointLiftComponents(wps: readonly Waypoint[], j: number): JointLiftComponents | null {
  const p = wps[j - 1], w = wps[j], n = wps[j + 1];
  const hIn = dist(w.prevC, w), hOut = dist(w, w.nextC);
  if (hIn < 1e-9 || hOut < 1e-9) return null;
  const t = unit(w.nextC.x - w.x, w.nextC.y - w.y);
  const nx = -t.y, ny = t.x;
  const yL = (p.nextC.x - w.x) * nx + (p.nextC.y - w.y) * ny;
  const yR = (n.prevC.x - w.x) * nx + (n.prevC.y - w.y) * ny;
  const rIn = hIn / hOut, rOut = hOut / hIn;
  return {
    hIn,
    hOut,
    t: { x: t.x, y: t.y },
    nx,
    ny,
    yL,
    yR,
    liftIn: QUINTIC_K * (yR * rIn * rIn - yL),
    liftOut: QUINTIC_K * (yL * rOut * rOut - yR),
  };
}

function localQuinticSegMetrics(
  wps: readonly Waypoint[],
  segStart: number,
  segEnd: number,
  steps = 16,
): { totalLen: number; maxExc: number } {
  const n = wps.length;
  const smoothK = new Map<number, number>();
  for (let j = Math.max(1, segStart); j <= Math.min(n - 2, segEnd + 1); j++) {
    if (!isSmoothInterior(wps, j)) continue;
    const prev = wps[j - 1], w = wps[j], next = wps[j + 1];
    const inD = { x: 3 * (w.x - w.prevC.x), y: 3 * (w.y - w.prevC.y) };
    const outD = { x: 3 * (w.nextC.x - w.x), y: 3 * (w.nextC.y - w.y) };
    const inM = Math.hypot(inD.x, inD.y), outM = Math.hypot(outD.x, outD.y);
    if (inM < 1e-6 || outM < 1e-6) continue;
    const inDD = {
      x: 6 * (prev.nextC.x - 2 * w.prevC.x + w.x),
      y: 6 * (prev.nextC.y - 2 * w.prevC.y + w.y),
    };
    const outDD = {
      x: 6 * (w.x - 2 * w.nextC.x + next.prevC.x),
      y: 6 * (w.y - 2 * w.nextC.y + next.prevC.y),
    };
    const kIn = (inD.x * inDD.y - inD.y * inDD.x) / (inM * inM * inM);
    const kOut = (outD.x * outDD.y - outD.y * outDD.x) / (outM * outM * outM);
    smoothK.set(j, 0.5 * (kIn + kOut));
  }
  let totalLen = 0, maxExc = 0;
  for (let s = segStart; s <= segEnd; s++) {
    const a = wps[s], b = wps[s + 1];
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    if (!isBezier(a)) {
      totalLen += Math.hypot(dx, dy);
      continue;
    }
    const c0 = a.nextC, c1 = b.prevC;
    const d0 = { x: 3 * (c0.x - a.x), y: 3 * (c0.y - a.y) };
    const d1 = { x: 3 * (b.x - c1.x), y: 3 * (b.y - c1.y) };
    let dd0 = { x: 6 * (c1.x - 2 * c0.x + a.x), y: 6 * (c1.y - 2 * c0.y + a.y) };
    let dd1 = { x: 6 * (b.x - 2 * c1.x + c0.x), y: 6 * (b.y - 2 * c1.y + c0.y) };
    const adjAcc = (d: ControlPoint, dd: ControlPoint, k: number): ControlPoint => {
      const sp = Math.hypot(d.x, d.y);
      if (sp < 1e-6) return dd;
      const tx = d.x / sp, ty = d.y / sp;
      const tang = dd.x * tx + dd.y * ty;
      const norm = k * sp * sp;
      return { x: tang * tx - norm * ty, y: tang * ty + norm * tx };
    };
    const k0 = smoothK.get(s), k1 = smoothK.get(s + 1);
    if (k0 !== undefined) dd0 = adjAcc(d0, dd0, k0);
    if (k1 !== undefined) dd1 = adjAcc(d1, dd1, k1);
    let px = a.x, py = a.y;
    for (let m = 1; m <= steps; m++) {
      const t = m / steps, t2 = t * t, t3 = t2 * t, t4 = t3 * t, t5 = t4 * t;
      const h0 = 1 - 10 * t3 + 15 * t4 - 6 * t5;
      const h1 = t - 6 * t3 + 8 * t4 - 3 * t5;
      const h2 = 0.5 * (t2 - 3 * t3 + 3 * t4 - t5);
      const h3 = 10 * t3 - 15 * t4 + 6 * t5;
      const h4 = -4 * t3 + 7 * t4 - 3 * t5;
      const h5 = 0.5 * (t3 - 2 * t4 + t5);
      const qx = h0 * a.x + h1 * d0.x + h2 * dd0.x + h3 * b.x + h4 * d1.x + h5 * dd1.x;
      const qy = h0 * a.y + h1 * d0.y + h2 * dd0.y + h3 * b.y + h4 * d1.y + h5 * dd1.y;
      totalLen += Math.hypot(qx - px, qy - py);
      px = qx; py = qy;
      const proj = l2 > 1e-12 ? Math.max(0, Math.min(1, ((qx - a.x) * dx + (qy - a.y) * dy) / l2)) : 0;
      const exc = Math.hypot(qx - (a.x + proj * dx), qy - (a.y + proj * dy));
      if (exc > maxExc) maxExc = exc;
    }
  }
  return { totalLen, maxExc };
}

function localSeverity(wps: readonly Waypoint[], legLen: readonly number[], indices: readonly number[]): number {
  let worst = 0;
  for (const k of indices) {
    if (k <= 0 || k >= wps.length - 1 || !isSmoothInterior(wps, k)) continue;
    const lc = jointLiftComponents(wps, k);
    if (!lc) continue;
    const sIn = Math.abs(lc.liftIn) / Math.max(legLen[k - 1], 0.05);
    const sOut = Math.abs(lc.liftOut) / Math.max(legLen[k], 0.05);
    if (sIn > worst) worst = sIn;
    if (sOut > worst) worst = sOut;
  }
  return worst;
}

/**
 * Recomputes every handle flagged in `waypoint.autoHandles` in place, leaving all
 * authored handles untouched. Immediate no-op when no waypoint carries `autoHandles`.
 */
export function recomputeAutoHandles(wps: Waypoint[]): void {
  const n = wps.length;
  if (n === 0) return;
  if (n === 1) {
    const w = wps[0], ah = w.autoHandles;
    if (!w.optimizerAdded && ah) {
      if (ah.prev === "full") {
        w.prevC = { x: w.x - 0.6, y: w.y };
      } else if (ah.prev === "length") {
        const u = w.prevC ? unit(w.x - w.prevC.x, w.y - w.prevC.y) : { x: 1, y: 0, len: 0 };
        const d = u.len > 1e-9 ? { x: u.x, y: u.y } : { x: 1, y: 0 };
        w.prevC = { x: w.x - d.x * 0.6, y: w.y - d.y * 0.6 };
      }
      if (ah.next === "full") {
        w.nextC = { x: w.x + 0.6, y: w.y };
      } else if (ah.next === "length") {
        const u = w.nextC ? unit(w.nextC.x - w.x, w.nextC.y - w.y) : { x: 1, y: 0, len: 0 };
        const d = u.len > 1e-9 ? { x: u.x, y: u.y } : { x: 1, y: 0 };
        w.nextC = { x: w.x + d.x * 0.6, y: w.y + d.y * 0.6 };
      }
    }
    return;
  }
  if (!wps.some((w) => hasActiveAuto(w))) return;

  const { legLen, legDir } = computeLegVectors(wps);
  const allZeroLegs = legLen.every((l) => l <= 1e-9);

  // Step 1: Nominal local directions and scale-invariant handle lengths.
  for (let i = 0; i < n; i++) {
    const w = wps[i], ah = w.autoHandles;
    if (!hasActiveAuto(w) || !ah) continue;
    const prevActive = isActiveAutoMode(ah.prev);
    const nextActive = isActiveAutoMode(ah.next);
    const isStart = i === 0, isEnd = i === n - 1;
    const isInteriorMoving = !isStart && !isEnd && !w.stop;
    if (isInteriorMoving) {
      w.linked = true;
      w.corner = false;
    }

    const lIn = i > 0 ? legLen[i - 1] : legLen[0];
    const lOut = i < n - 1 ? legLen[i] : legLen[n - 2];
    const uIn = i > 0 ? legDir[i - 1] : legDir[0];
    const uOut = i < n - 1 ? legDir[i] : legDir[n - 2];

    if (isInteriorMoving) {
      const ex = existingTangent(w);
      const defaultDir = allZeroLegs ? (ex || { x: 1, y: 0 }) : bisectorDir(uIn, uOut, Boolean(ah.flipFold));
      let t: ControlPoint;
      if (!prevActive) {
        const u = unit(w.x - w.prevC.x, w.y - w.prevC.y);
        t = u.len > 1e-9 ? { x: u.x, y: u.y } : (ex || defaultDir);
      } else if (!nextActive) {
        const u = unit(w.nextC.x - w.x, w.nextC.y - w.y);
        t = u.len > 1e-9 ? { x: u.x, y: u.y } : (ex || defaultDir);
      } else if (ah.prev === "full" && ah.next === "full") {
        t = defaultDir;
      } else if (ah.prev === "length" && ah.next === "full") {
        const u = unit(w.x - w.prevC.x, w.y - w.prevC.y);
        t = u.len > 1e-9 ? { x: u.x, y: u.y } : (ex || defaultDir);
      } else if (ah.next === "length" && ah.prev === "full") {
        const u = unit(w.nextC.x - w.x, w.nextC.y - w.y);
        t = u.len > 1e-9 ? { x: u.x, y: u.y } : (ex || defaultDir);
      } else {
        t = ex || defaultDir;
      }

      const smooth = isBezier(wps[i - 1]) && isBezier(w);
      const scale = !allZeroLegs && ah.prev === "full" && ah.next === "full" ? turnScaleForLegs(uIn, uOut) : 1;
      const lShort = Math.min(lIn, lOut), lLong = Math.max(lIn, lOut);
      const hShort = Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lShort * scale);
      const rawLong = Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * Math.sqrt(Math.max(lShort, MIN_AUTO_HANDLE_M) * lLong) * scale);
      const hLong = lShort <= 1e-9 ? Math.min(rawLong, 5 * MIN_AUTO_HANDLE_M) : rawLong;
      const hInNom = smooth ? (lIn <= lOut ? hShort : hLong) : Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lIn * scale);
      const hOutNom = smooth ? (lOut <= lIn ? hShort : hLong) : Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lOut * scale);

      if (prevActive) {
        w.prevC = { x: w.x - t.x * hInNom, y: w.y - t.y * hInNom };
      }
      if (nextActive) {
        w.nextC = { x: w.x + t.x * hOutNom, y: w.y + t.y * hOutNom };
      }
    } else {
      const ex = existingTangent(w);
      const fallbackDir = (allZeroLegs ? ex : (uIn || uOut || ex)) || { x: 1, y: 0 };
      if (prevActive) {
        const h = ah.prev === "length" || lIn > 1e-9 ? Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lIn) : 0;
        let d: ControlPoint;
        if (ah.prev === "full") {
          d = allZeroLegs ? fallbackDir : (isStart ? uOut : uIn);
        } else {
          const u = w.prevC ? unit(w.x - w.prevC.x, w.y - w.prevC.y) : { x: 1, y: 0, len: 0 };
          d = u.len > 1e-9 ? { x: u.x, y: u.y } : fallbackDir;
        }
        w.prevC = { x: w.x - d.x * h, y: w.y - d.y * h };
      }
      if (nextActive) {
        const h = ah.next === "length" || lOut > 1e-9 ? Math.max(MIN_AUTO_HANDLE_M, AUTO_HANDLE_FACTOR * lOut) : 0;
        let d: ControlPoint;
        if (ah.next === "full") {
          d = allZeroLegs ? fallbackDir : (isEnd ? uIn : uOut);
        } else {
          const u = w.nextC ? unit(w.nextC.x - w.x, w.nextC.y - w.y) : { x: 1, y: 0, len: 0 };
          d = u.len > 1e-9 ? { x: u.x, y: u.y } : fallbackDir;
        }
        w.nextC = { x: w.x + d.x * h, y: w.y + d.y * h };
      }
    }
  }

  // Step 2: Guard strictly scoped to smooth interior Bézier joints within 1 hop of an authored handle.
  // Note: stationary pure-auto paths exit at !anyGuarded while collapsed paths with active authored
  // handles still run Step 2 to prevent amplified curvature blowups.
  const hasAuthored = (idx: number): boolean => {
    const w = wps[idx], ah = w.autoHandles;
    if (w.optimizerAdded || !ah) return true;
    if (idx === 0) return !ah.next;
    if (idx === n - 1) return !ah.prev;
    return !ah.prev || !ah.next;
  };
  const guardedJoint = new Array<boolean>(n).fill(false);
  let anyGuarded = false;
  for (let j = 1; j < n - 1; j++) {
    if (isSmoothInterior(wps, j) && (hasAuthored(j) || hasAuthored(j - 1) || hasAuthored(j + 1))) {
      guardedJoint[j] = true;
      anyGuarded = true;
    }
  }
  if (!anyGuarded) return;

  // Step 2A: Synchronous geometric-mean damped Jacobi pass.
  const runJacobi = (locked: ReadonlySet<string>): void => {
    const nomPrevH = wps.map((w) => dist(w.prevC, w));
    const nomNextH = wps.map((w) => dist(w, w.nextC));
    for (let iter = 0; iter < 40; iter++) {
      const nextPrev = new Map<number, { h: number; t: ControlPoint }>();
      const nextNext = new Map<number, { h: number; t: ControlPoint }>();
      let maxRelDelta = 0;
      for (let j = 1; j < n - 1; j++) {
        if (!guardedJoint[j]) continue;
        const w = wps[j], ah = w.autoHandles;
        if (!hasActiveAuto(w) || !ah) continue;
        const lc = jointLiftComponents(wps, j);
        if (!lc) continue;
        const lIn = Math.max(legLen[j - 1], MIN_AUTO_HANDLE_M);
        const lOut = Math.max(legLen[j], MIN_AUTO_HANDLE_M);
        const prevAuto = isActiveAutoMode(ah.prev) && !locked.has(`${j}:prev`);
        const nextAuto = isActiveAutoMode(ah.next) && !locked.has(`${j}:next`);

        if (prevAuto !== nextAuto) {
          const autoIsPrev = prevAuto;
          const hFixed = autoIsPrev ? lc.hOut : lc.hIn;
          const hNom = autoIsPrev ? nomPrevH[j] : nomNextH[j];
          const hCur = autoIsPrev ? lc.hIn : lc.hOut;
          const yFixed = autoIsPrev ? lc.yR : lc.yL;
          const yAuto = autoIsPrev ? lc.yL : lc.yR;
          const lFixed = autoIsPrev ? lOut : lIn;
          const lAuto = autoIsPrev ? lIn : lOut;
          const sameSign = yFixed * yAuto > 0;

          let hMin = MIN_AUTO_HANDLE_M;
          const absYAuto = Math.abs(yAuto);
          if (absYAuto > 1e-9) {
            const bFixed = 0.06 * lFixed + (sameSign ? QUINTIC_K * Math.abs(yFixed) : 0);
            const hMinimax = Math.cbrt((QUINTIC_K * absYAuto * hFixed * hFixed) / 0.45);
            const hBudget = bFixed > 1e-9 ? hFixed * Math.sqrt((QUINTIC_K * absYAuto) / bFixed) : Infinity;
            hMin = Math.max(MIN_AUTO_HANDLE_M, Math.min(hMinimax, hBudget));
          }

          let hMax = Infinity;
          const absYFixed = Math.abs(yFixed);
          if (absYFixed > 1e-9) {
            const bAuto = Math.max(0.06 * lAuto, 0.02) + (sameSign ? QUINTIC_K * absYAuto : 0);
            hMax = Math.max(MIN_AUTO_HANDLE_M, hFixed * Math.sqrt(bAuto / (QUINTIC_K * absYFixed)));
          }

          const hTarget = hMin <= hMax
            ? Math.max(hMin, Math.min(hMax, hNom))
            : Math.max(MIN_AUTO_HANDLE_M, Math.sqrt(hMin * hMax));
          const hNew = Math.sqrt(Math.max(MIN_AUTO_HANDLE_M, hCur) * Math.max(MIN_AUTO_HANDLE_M, hTarget));
          const rel = Math.abs(hNew - hCur) / Math.max(hCur, MIN_AUTO_HANDLE_M);
          if (rel > maxRelDelta) maxRelDelta = rel;
          if (autoIsPrev) nextPrev.set(j, { h: hNew, t: lc.t });
          else nextNext.set(j, { h: hNew, t: lc.t });
        } else if (prevAuto && nextAuto) {
          const limIn = Math.max(0.015, 0.14 * lIn);
          const limOut = Math.max(0.015, 0.14 * lOut);
          let hInTarget = nomPrevH[j], hOutTarget = nomNextH[j];
          if (Math.abs(lc.liftIn) > limIn && Math.abs(lc.yR) > 1e-9) {
            const budget = limIn + (lc.yL * lc.yR > 0 ? QUINTIC_K * Math.abs(lc.yL) : 0);
            hInTarget = Math.max(MIN_AUTO_HANDLE_M, Math.min(hInTarget, lc.hOut * Math.sqrt(budget / (QUINTIC_K * Math.abs(lc.yR)))));
          }
          if (Math.abs(lc.liftOut) > limOut && Math.abs(lc.yL) > 1e-9) {
            const budget = limOut + (lc.yL * lc.yR > 0 ? QUINTIC_K * Math.abs(lc.yR) : 0);
            hOutTarget = Math.max(MIN_AUTO_HANDLE_M, Math.min(hOutTarget, lc.hIn * Math.sqrt(budget / (QUINTIC_K * Math.abs(lc.yL)))));
          }
          const hInNew = Math.sqrt(Math.max(MIN_AUTO_HANDLE_M, lc.hIn) * Math.max(MIN_AUTO_HANDLE_M, hInTarget));
          const hOutNew = Math.sqrt(Math.max(MIN_AUTO_HANDLE_M, lc.hOut) * Math.max(MIN_AUTO_HANDLE_M, hOutTarget));
          const rel = Math.max(
            Math.abs(hInNew - lc.hIn) / Math.max(lc.hIn, MIN_AUTO_HANDLE_M),
            Math.abs(hOutNew - lc.hOut) / Math.max(lc.hOut, MIN_AUTO_HANDLE_M),
          );
          if (rel > maxRelDelta) maxRelDelta = rel;
          nextPrev.set(j, { h: hInNew, t: lc.t });
          nextNext.set(j, { h: hOutNew, t: lc.t });
        }
      }
      for (const [j, { h, t }] of nextPrev) wps[j].prevC = { x: wps[j].x - t.x * h, y: wps[j].y - t.y * h };
      for (const [j, { h, t }] of nextNext) wps[j].nextC = { x: wps[j].x + t.x * h, y: wps[j].y + t.y * h };
      if (maxRelDelta < 1e-7) break;
    }
  };

  // Synchronous neighbor-handle protection: adjusts an automatic neighbor handle toward
  // joint j's tangent line when j's authored side has a high ratio that would inject a
  // large curvature lift across j. Evaluates all joints from the same pre-pass snapshot
  // so forward and reversed paths produce bit-for-bit identical results.
  interface AuthAdj {
    prevC: ControlPoint;
    nextC: ControlPoint;
    gain: number;
    rotated: boolean;
  }
  const runNeighborPass = (locked: Set<string>, allowMixed: boolean, allowFullAuth: boolean): boolean => {
    const authAdjust = new Map<string, AuthAdj>();
    const tryNeighbor = (j: number, side: "left" | "right"): void => {
      const isRight = side === "right";
      const ahJ = wps[j].optimizerAdded ? undefined : wps[j].autoHandles;
      const attackedAuto = isActiveAutoMode(isRight ? ahJ?.prev : ahJ?.next) && !locked.has(`${j}:${isRight ? "prev" : "next"}`);
      const sharedAuto = isActiveAutoMode(isRight ? ahJ?.next : ahJ?.prev);
      if (attackedAuto) return;
      if (sharedAuto ? !allowMixed : !allowFullAuth) return;

      const i = isRight ? j + 1 : j - 1;
      const wi = wps[i], ahi = wi.optimizerAdded ? undefined : wi.autoHandles;
      const handleKey = `${i}:${isRight ? "prev" : "next"}`;
      if (!ahi || !isActiveAutoMode(isRight ? ahi.prev : ahi.next) || locked.has(handleKey)) return;

      const lc = jointLiftComponents(wps, j);
      if (!lc) return;
      const ratio = isRight ? lc.hIn / lc.hOut : lc.hOut / lc.hIn;
      if (ratio < 1.5) return;
      const lAttacked = isRight ? legLen[j - 1] : legLen[j];
      const lShared = isRight ? legLen[j] : legLen[j - 1];
      const curLift = Math.abs(isRight ? lc.liftIn : lc.liftOut);
      const shortMixed = sharedAuto && lShared < 0.45;
      const threshold = shortMixed
        ? 1e-4
        : sharedAuto
          ? Math.max(0.04, 0.15 * lAttacked)
          : Math.max(0.04, 0.20 * lAttacked);
      if (curLift <= threshold) return;

      const yOther = isRight ? lc.yL : lc.yR;
      const yTarget = yOther / (ratio * ratio);
      const yW = (wi.x - wps[j].x) * lc.nx + (wi.y - wps[j].y) * lc.ny;
      const curDir = isRight ? unit(wi.x - wi.prevC.x, wi.y - wi.prevC.y) : unit(wi.nextC.x - wi.x, wi.nextC.y - wi.y);
      const dDotN = curDir.x * lc.nx + curDir.y * lc.ny;
      const curH = isRight ? dist(wi.prevC, wi) : dist(wi, wi.nextC);
      const dPerp = Math.abs(yTarget - yW);
      const curvPad = shortMixed ? Math.min(0.03, Math.abs(yTarget)) : 0;
      const reachH = !shortMixed && ratio >= 2.5 && dPerp <= lShared + Math.abs(yTarget) + 1e-3
        ? Math.min(1.5 * Math.max(lShared, 0.05), Math.max(lShared, dPerp))
        : 0.92 * lShared;
      const maxH = Math.max(MIN_AUTO_HANDLE_M, Math.max((shortMixed ? 1.0 : 0.92) * lShared + curvPad, reachH));

      const evalIdx = [j, i, isRight ? i + 1 : i - 1];
      const sumAbsLift = (indices: readonly number[]): number => {
        let total = 0;
        for (const k of indices) {
          if (k <= 0 || k >= n - 1 || !isSmoothInterior(wps, k)) continue;
          const klc = jointLiftComponents(wps, k);
          if (klc) total += Math.abs(klc.liftIn) + Math.abs(klc.liftOut);
        }
        return total;
      };
      const baseSev = localSeverity(wps, legLen, evalIdx);
      const baseAbsLift = sumAbsLift(evalIdx);
      const savedPrev = { ...wi.prevC }, savedNext = { ...wi.nextC };
      const isInteriorMoving = i > 0 && i < n - 1 && !wi.stop;
      const otherAuto = isInteriorMoving && isActiveAutoMode(isRight ? ahi.next : ahi.prev);
      const otherLeg = isRight ? (i < n - 1 ? legLen[i] : 0) : (i > 0 ? legLen[i - 1] : 0);

      const chordBellyM = (pt: ControlPoint): number => {
        const ax = wps[j].x, ay = wps[j].y, dx = wi.x - ax, dy = wi.y - ay, l2 = dx * dx + dy * dy;
        const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((pt.x - ax) * dx + (pt.y - ay) * dy) / l2)) : 0;
        return (4 / 9) * Math.hypot(pt.x - (ax + t * dx), pt.y - (ay + t * dy));
      };
      const chordBelly = (pt: ControlPoint): number => chordBellyM(pt) / Math.max(lShared, 0.05);
      const baseBellyM = chordBellyM(isRight ? savedPrev : savedNext);

      const scoreCand = (pt: ControlPoint, newDir: ControlPoint | null, otherHOverride?: number) => {
        if (isRight) wi.prevC = pt; else wi.nextC = pt;
        const dir = newDir || { x: curDir.x, y: curDir.y };
        if (isInteriorMoving && (newDir || otherHOverride !== undefined)) {
          const hMe = dist(pt, wi);
          if (isRight) {
            const hN = otherHOverride !== undefined
              ? otherHOverride
              : isActiveAutoMode(ahi.next)
                ? Math.max(MIN_AUTO_HANDLE_M, Math.min(AUTO_HANDLE_FACTOR * legLen[i], hMe * Math.sqrt(legLen[i] / Math.max(legLen[i - 1], 1e-6))))
                : dist(wi, savedNext);
            wi.nextC = { x: wi.x + dir.x * hN, y: wi.y + dir.y * hN };
          } else {
            const hP = otherHOverride !== undefined
              ? otherHOverride
              : isActiveAutoMode(ahi.prev)
                ? Math.max(MIN_AUTO_HANDLE_M, Math.min(AUTO_HANDLE_FACTOR * legLen[i - 1], hMe * Math.sqrt(legLen[i - 1] / Math.max(legLen[i], 1e-6))))
                : dist(savedPrev, wi);
            wi.prevC = { x: wi.x - dir.x * hP, y: wi.y - dir.y * hP };
          }
        }
        const candLc = jointLiftComponents(wps, j);
        const candLift = candLc ? Math.abs(isRight ? candLc.liftIn : candLc.liftOut) : curLift;
        const addedBellyM = Math.max(0, chordBellyM(pt) - baseBellyM);
        const liftGainM = curLift - candLift;
        const candAbsLift = sumAbsLift(evalIdx);
        const badTrade = (!shortMixed && addedBellyM > 0.05 && liftGainM < addedBellyM)
          || candAbsLift > baseAbsLift + 0.05;
        const ptLen = dist(pt, wi);
        const sev = badTrade
          ? Infinity
          : localSeverity(wps, legLen, evalIdx) + chordBelly(pt);
        const overhangLim = Math.max(1.0, maxH / Math.max(lShared, 0.05)) + 1e-3;
        const overhang = Math.max(0, ptLen / Math.max(lShared, 0.05) - overhangLim);
        const snap = { prevC: { ...wi.prevC }, nextC: { ...wi.nextC }, sev: sev + overhang * 2, rotated: newDir !== null };
        wi.prevC = { ...savedPrev };
        wi.nextC = { ...savedNext };
        return snap;
      };

      const isEndOrStart = isRight ? (i === n - 1) : (i === 0);
      const freeDir = (isRight ? ahi.prev === "full" : ahi.next === "full")
        && (isEndOrStart || wi.stop || (isRight ? ahi.next === "full" : ahi.prev === "full"));
      const baseScore = baseSev + chordBelly(isRight ? savedPrev : savedNext);
      let best = { prevC: savedPrev, nextC: savedNext, sev: baseScore, rotated: false };
      const candsH: number[] = [];
      const deltaY = isRight ? (yW - yTarget) : (yTarget - yW);
      const rawExactH = deltaY * dDotN > 1e-9 ? deltaY / dDotN : 0;
      if (deltaY * dDotN > 1e-9) {
        const wantH = Math.max(MIN_AUTO_HANDLE_M, Math.min(maxH, rawExactH));
        candsH.push(wantH);
        if (Math.abs(wantH - curH) > 1e-4) {
          for (const f of [0.25, 0.5, 0.75]) {
            candsH.push(Math.max(MIN_AUTO_HANDLE_M, Math.min(maxH, curH + (wantH - curH) * f)));
          }
        }
        if (isInteriorMoving && !isActiveAutoMode(isRight ? ahi.next : ahi.prev)) {
          const hFixI = isRight ? dist(wi, savedNext) : dist(savedPrev, wi);
          candsH.push(Math.max(MIN_AUTO_HANDLE_M, Math.min(maxH, hFixI * 2.5)));
        }
      } else if (Math.abs(dDotN) > 1e-6 && curH > MIN_AUTO_HANDLE_M) {
        // Growing h moves away from yTarget; shrinking h reduces |y - yTarget|.
        const targetLift = 0.05 * Math.max(lAttacked, 0.05);
        const maxDeltaY = targetLift / (QUINTIC_K * ratio * ratio);
        const hTarget = Math.max(MIN_AUTO_HANDLE_M, (maxDeltaY - Math.abs(deltaY)) / Math.abs(dDotN));
        if (hTarget < curH) candsH.push(hTarget);
        for (const f of [0.5, 0.25, 0.1]) {
          candsH.push(Math.max(MIN_AUTO_HANDLE_M, curH * f));
        }
      }

      for (const ch of candsH) {
        const pt = isRight
          ? { x: wi.x - curDir.x * ch, y: wi.y - curDir.y * ch }
          : { x: wi.x + curDir.x * ch, y: wi.y + curDir.y * ch };
        const sc = scoreCand(pt, null);
        if (sc.sev < best.sev - 1e-6) best = sc;
        if (otherAuto && ch > curH * 1.1) {
          const hOtherCur = isRight ? dist(wi, savedNext) : dist(savedPrev, wi);
          const capOther = Math.max(hOtherCur, 0.45 * otherLeg);
          const hOtherGrow = Math.min(capOther, Math.max(hOtherCur, ch * 0.25));
          if (hOtherGrow > hOtherCur + 1e-5) {
            const sc2 = scoreCand(pt, null, hOtherGrow);
            if (sc2.sev < best.sev - 1e-6) best = sc2;
          }
          if (otherLeg > 1e-6) {
            const hOtherBal = Math.max(MIN_AUTO_HANDLE_M, Math.min(0.55 * otherLeg, ch * Math.sqrt(otherLeg / Math.max(lShared, 1e-6))));
            if (Math.abs(hOtherBal - hOtherCur) > 1e-5 && Math.abs(hOtherBal - hOtherGrow) > 1e-5) {
              const sc3 = scoreCand(pt, null, hOtherBal);
              if (sc3.sev < best.sev - 1e-6) best = sc3;
            }
          }
        }
      }

      // Direction-pinned neighbor of a fully authored joint whose exact tangent-line intersection
      // lies past maxH: compare actual sampled local quintic curves without rotating the direction.
      if (!freeDir && !sharedAuto && rawExactH > maxH + 1e-5) {
        const pinCapH = Math.max(maxH, Math.min(20, curLift * 2.5));
        if (rawExactH <= pinCapH) {
          const segStart = Math.max(0, Math.min(j - 1, i - 1));
          const segEnd = Math.min(n - 2, Math.max(j, i));
          const baseMetrics = localQuinticSegMetrics(wps, segStart, segEnd);
          wi.prevC = { ...best.prevC };
          wi.nextC = { ...best.nextC };
          let bestMetrics = localQuinticSegMetrics(wps, segStart, segEnd);
          wi.prevC = { ...savedPrev };
          wi.nextC = { ...savedNext };
          const pinHs = [rawExactH, maxH + 0.5 * (rawExactH - maxH), maxH + 0.75 * (rawExactH - maxH)];
          const hOtherCur = isRight ? dist(wi, savedNext) : dist(savedPrev, wi);
          for (const ch of pinHs) {
            const pt = isRight
              ? { x: wi.x - curDir.x * ch, y: wi.y - curDir.y * ch }
              : { x: wi.x + curDir.x * ch, y: wi.y + curDir.y * ch };
            const otherChoices: Array<number | undefined> = [undefined];
            if (otherAuto && otherLeg > 1e-6) {
              const hOtherBal = Math.max(MIN_AUTO_HANDLE_M, Math.min(0.55 * otherLeg, ch * Math.sqrt(otherLeg / Math.max(lShared, 1e-6))));
              if (Math.abs(hOtherBal - hOtherCur) > 1e-5) otherChoices.push(hOtherBal);
            }
            for (const oh of otherChoices) {
              if (isRight) {
                wi.prevC = pt;
                wi.nextC = oh !== undefined ? { x: wi.x + curDir.x * oh, y: wi.y + curDir.y * oh } : { ...savedNext };
              } else {
                wi.nextC = pt;
                wi.prevC = oh !== undefined ? { x: wi.x - curDir.x * oh, y: wi.y - curDir.y * oh } : { ...savedPrev };
              }
              const candMetrics = localQuinticSegMetrics(wps, segStart, segEnd);
              const candPrev = { ...wi.prevC }, candNext = { ...wi.nextC };
              wi.prevC = { ...savedPrev };
              wi.nextC = { ...savedNext };
              const improvesBest = candMetrics.totalLen < bestMetrics.totalLen - 1e-4
                && candMetrics.maxExc <= bestMetrics.maxExc + 1e-4;
              const improvesBase = candMetrics.totalLen < baseMetrics.totalLen - 1e-4
                && candMetrics.maxExc <= baseMetrics.maxExc + 1e-4;
              if (improvesBest && improvesBase) {
                bestMetrics = candMetrics;
                const gainScore = (baseMetrics.totalLen - candMetrics.totalLen) / Math.max(lAttacked, 0.05);
                best = { prevC: candPrev, nextC: candNext, sev: Math.min(best.sev, baseScore - gainScore), rotated: false };
              }
            }
          }
        }
      }

      if (freeDir && best.sev > (shortMixed ? 1e-4 : 0.05)) {
        const p0 = isRight ? savedPrev : savedNext;
        const y0 = (p0.x - wps[j].x) * lc.nx + (p0.y - wps[j].y) * lc.ny;
        let px = p0.x + (yTarget - y0) * lc.nx, py = p0.y + (yTarget - y0) * lc.ny;
        const qx = wi.x + (yTarget - yW) * lc.nx, qy = wi.y + (yTarget - yW) * lc.ny;
        const dP = Math.hypot(px - wi.x, py - wi.y);
        if (dP > maxH) {
          if (dPerp <= maxH + 1e-9) {
            const alongMax = Math.sqrt(Math.max(0, maxH * maxH - dPerp * dPerp));
            const sgn = ((px - qx) * lc.t.x + (py - qy) * lc.t.y) >= 0 ? 1 : -1;
            px = qx + sgn * alongMax * lc.t.x;
            py = qy + sgn * alongMax * lc.t.y;
          } else {
            const u = unit(qx - wi.x, qy - wi.y);
            px = wi.x + u.x * maxH;
            py = wi.y + u.y * maxH;
          }
        } else if (dP < MIN_AUTO_HANDLE_M) {
          const sgn = isRight ? -1 : 1;
          const step = Math.max(MIN_AUTO_HANDLE_M, Math.min(AUTO_HANDLE_FACTOR * lShared, maxH));
          px = qx + sgn * lc.t.x * step;
          py = qy + sgn * lc.t.y * step;
        }
        const ud = isRight ? unit(wi.x - px, wi.y - py) : unit(px - wi.x, py - wi.y);
        if (ud.len > 1e-9) {
          const pt = { x: px, y: py };
          const dir = { x: ud.x, y: ud.y };
          const sc = scoreCand(pt, dir);
          if (sc.sev < best.sev - 1e-6) best = sc;
          if (otherAuto && otherLeg > 1e-6) {
            const hMe = dist(pt, wi);
            const hOtherBal = Math.max(MIN_AUTO_HANDLE_M, Math.min(otherLeg, hMe * Math.sqrt(otherLeg / Math.max(lShared, 1e-6))));
            const scBal = scoreCand(pt, dir, hOtherBal);
            if (scBal.sev < best.sev - 1e-6) best = scBal;
          }
        }
      }

      if (best.sev < baseScore - 1e-6) {
        authAdjust.set(handleKey, {
          prevC: best.prevC,
          nextC: best.nextC,
          gain: baseScore - best.sev,
          rotated: best.rotated,
        });
      }
    };

    for (let j = 1; j < n - 1; j++) {
      if (!isSmoothInterior(wps, j)) continue;
      tryNeighbor(j, "right");
      tryNeighbor(j, "left");
    }

    if (authAdjust.size === 0) return false;

    // Resolve coupled adjustments on the same leg (k:next and (k+1):prev) symmetrically
    // so two simultaneous half-authored edits never race and worsen each other.
    for (let k = 0; k < n - 1; k++) {
      const aKey = `${k}:next`, bKey = `${k + 1}:prev`;
      const adjA = authAdjust.get(aKey), adjB = authAdjust.get(bKey);
      if (!adjA || !adjB) continue;
      const evalIdx = [k - 1, k, k + 1, k + 2];
      const savedA = { prevC: { ...wps[k].prevC }, nextC: { ...wps[k].nextC } };
      const savedB = { prevC: { ...wps[k + 1].prevC }, nextC: { ...wps[k + 1].nextC } };
      const sevNeither = localSeverity(wps, legLen, evalIdx);
      const evalPair = (useA: boolean, useB: boolean): number => {
        wps[k].prevC = useA ? adjA.prevC : savedA.prevC;
        wps[k].nextC = useA ? adjA.nextC : savedA.nextC;
        wps[k + 1].prevC = useB ? adjB.prevC : savedB.prevC;
        wps[k + 1].nextC = useB ? adjB.nextC : savedB.nextC;
        const s = localSeverity(wps, legLen, evalIdx);
        wps[k].prevC = savedA.prevC; wps[k].nextC = savedA.nextC;
        wps[k + 1].prevC = savedB.prevC; wps[k + 1].nextC = savedB.nextC;
        return s;
      };
      const sevBoth = evalPair(true, true);
      const sevOnlyA = evalPair(true, false);
      const sevOnlyB = evalPair(false, true);
      const bestSingle = Math.min(sevOnlyA, sevOnlyB);
      if (sevBoth <= bestSingle + 1e-9 && sevBoth < sevNeither - 1e-6) {
        continue;
      }
      if (sevOnlyA < sevOnlyB - 1e-9 && sevOnlyA < sevNeither - 1e-6) {
        authAdjust.delete(bKey);
      } else if (sevOnlyB < sevOnlyA - 1e-9 && sevOnlyB < sevNeither - 1e-6) {
        authAdjust.delete(aKey);
      } else if (sevBoth >= sevNeither - 1e-6) {
        authAdjust.delete(aKey);
        authAdjust.delete(bKey);
      }
    }

    if (authAdjust.size === 0) return false;
    const touched: string[] = [];
    for (let i = 0; i < n; i++) {
      const pAdj = authAdjust.get(`${i}:prev`), nAdj = authAdjust.get(`${i}:next`);
      if (!pAdj && !nAdj) continue;
      if (pAdj && nAdj) {
        if (!pAdj.rotated && !nAdj.rotated) {
          wps[i].prevC = pAdj.prevC;
          wps[i].nextC = nAdj.nextC;
          touched.push(`${i}:prev`, `${i}:next`);
        } else {
          const winPrev = pAdj.gain >= nAdj.gain;
          const win = winPrev ? pAdj : nAdj;
          wps[i].prevC = win.prevC;
          wps[i].nextC = win.nextC;
          touched.push(winPrev ? `${i}:prev` : `${i}:next`);
        }
      } else if (pAdj) {
        wps[i].prevC = pAdj.prevC;
        wps[i].nextC = pAdj.nextC;
        touched.push(`${i}:prev`);
      } else if (nAdj) {
        wps[i].prevC = nAdj.prevC;
        wps[i].nextC = nAdj.nextC;
        touched.push(`${i}:next`);
      }
    }
    for (const key of touched) {
      const idx = Number(key.split(":")[0]);
      if (allowFullAuth || localSeverity(wps, legLen, [idx]) <= 0.25) {
        locked.add(key);
      }
    }
    return touched.length > 0;
  };

  const locked = new Set<string>();
  // Pre-Jacobi neighbor alignment on mixed joints prevents positive-feedback blowups
  // across short legs (e.g. chained single-authored joints and short legacy appends).
  if (runNeighborPass(locked, true, false)) {
    runNeighborPass(locked, true, false);
  }
  runJacobi(locked);
  // If Jacobi moved an unlocked neighbor and stranded a pre-Jacobi lock at high lift,
  // release that lock and re-solve symmetrically.
  if (locked.size > 0) {
    let released = false;
    for (const key of [...locked]) {
      const idx = Number(key.split(":")[0]);
      if (localSeverity(wps, legLen, [idx]) > 0.35) {
        locked.delete(key);
        released = true;
      }
    }
    if (released) runJacobi(locked);
  }
  // Post-Jacobi neighbor protection for fully authored high-ratio joints, propagating
  // across chained automatic neighbors before a final Jacobi settle on unlocked handles.
  if (runNeighborPass(locked, false, true)) {
    for (let pass = 0; pass < Math.min(n, 4); pass++) {
      if (!runNeighborPass(locked, true, false)) break;
    }
    runJacobi(locked);
  }
}
