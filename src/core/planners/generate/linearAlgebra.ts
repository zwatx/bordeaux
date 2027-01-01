/**
 * Exact 5D swerve force-allocation nullspace basis and zero-allocation banded Schur-complement linear solvers.
 * Supports bandwidth bw = 11 (first-order interval coupling) and bw = 17 (adjacent-interval jerk coupling).
 */

export interface ModuleForceBasis {
  /** 8x3 pseudoinverse B+ mapping chassis wrench [FxR, FyR, tau] to 8 module force components. */
  bpFlat: Float64Array;
  /** 8x5 orthonormal nullspace basis N spanning ker(B). */
  nFlatUnit: Float64Array;
}

/** Reusable scratch buffers for `solveBorderedBanded` to avoid per-Newton-step allocations. */
export interface BorderedBandedWorkspace {
  L: Float64Array;
  y0: Float64Array;
  Y: Float64Array;
  sMat: Float64Array;
  sRhs: Float64Array;
  ls: Float64Array;
  dx: Float64Array;
  dT: Float64Array;
}

export function createBorderedBandedWorkspace(n: number, bw: number, segCount: number): BorderedBandedWorkspace {
  return {
    L: new Float64Array(n * (bw + 1)),
    y0: new Float64Array(n),
    Y: new Float64Array(segCount * n),
    sMat: new Float64Array(segCount * segCount),
    sRhs: new Float64Array(segCount),
    ls: new Float64Array(segCount * segCount),
    dx: new Float64Array(n),
    dT: new Float64Array(segCount),
  };
}

function gramSchmidtProject(v: number[], basis: readonly number[][]): number {
  for (const q of basis) {
    let d = 0;
    for (let c = 0; c < 8; c += 1) d += v[c] * q[c];
    for (let c = 0; c < 8; c += 1) v[c] -= d * q[c];
  }
  return Math.hypot(...v);
}

/** Build exact B+ (8x3) and orthonormal N (8x5) for 4 swerve module coordinates in robot frame. */
export function buildModuleBasis(modRobot: readonly [number, number][]): ModuleForceBasis {
  const B = [
    [1, 0, 1, 0, 1, 0, 1, 0],
    [0, 1, 0, 1, 0, 1, 0, 1],
    [
      -modRobot[0][1], modRobot[0][0],
      -modRobot[1][1], modRobot[1][0],
      -modRobot[2][1], modRobot[2][0],
      -modRobot[3][1], modRobot[3][0],
    ],
  ];
  const aug = [0, 1, 2].map((i) => {
    const row = [0, 0, 0, i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0];
    for (let j = 0; j < 3; j += 1) {
      for (let c = 0; c < 8; c += 1) row[j] += B[i][c] * B[j][c];
    }
    return row;
  });
  for (let i = 0; i < 3; i += 1) {
    const piv = aug[i][i];
    for (let j = 0; j < 6; j += 1) aug[i][j] /= piv;
    for (let k = 0; k < 3; k += 1) {
      if (k === i) continue;
      const f = aug[k][i];
      for (let j = 0; j < 6; j += 1) aug[k][j] -= f * aug[i][j];
    }
  }
  const bpFlat = new Float64Array(24);
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      for (let k = 0; k < 3; k += 1) bpFlat[r * 3 + c] += B[k][r] * aug[k][c + 3];
    }
  }
  const rowBasis: number[][] = [];
  for (let i = 0; i < 3; i += 1) {
    const v = B[i].slice();
    const norm = gramSchmidtProject(v, rowBasis);
    rowBasis.push(v.map((x) => x / norm));
  }
  const nullCols: number[][] = [];
  for (let e = 0; e < 8 && nullCols.length < 5; e += 1) {
    const v = new Array<number>(8).fill(0);
    v[e] = 1;
    gramSchmidtProject(v, rowBasis);
    const norm = gramSchmidtProject(v, nullCols);
    if (norm > 1e-6) nullCols.push(v.map((x) => x / norm));
  }
  const nFlatUnit = new Float64Array(40);
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 5; c += 1) nFlatUnit[r * 5 + c] = nullCols[c][r];
  }
  return { bpFlat, nFlatUnit };
}

function solveBandInPlace(L: Float64Array, n: number, bw: number, y: Float64Array, offset: number): void {
  const stride = bw + 1;
  for (let i = 0; i < n; i += 1) {
    const baseI = i * stride;
    const jMin = i > bw ? i - bw : 0;
    let sum = y[offset + i];
    for (let j = jMin; j < i; j += 1) sum -= L[baseI + (i - j)] * y[offset + j];
    y[offset + i] = sum / L[baseI];
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    const baseI = i * stride;
    const jMax = i + bw < n ? i + bw : n - 1;
    let sum = y[offset + i];
    for (let j = i + 1; j <= jMax; j += 1) sum -= L[j * stride + (j - i)] * y[offset + j];
    y[offset + i] = sum / L[baseI];
  }
}

/**
 * Solve bordered banded SPD system:
 *   [ A + damp*I    B          ] [ dx ] = [ rx ]
 *   [ B^T           C + damp*I ] [ dT ]   [ rT ]
 * where A is symmetric banded (lower band stored at aIn[row * (bw + 1) + (row - col)]).
 * When `ws` is supplied, writes results into `ws.dx` and `ws.dT` with zero heap allocations.
 */
export function solveBorderedBanded(
  n: number,
  bw: number,
  segCount: number,
  aIn: Float64Array,
  bIn: Float64Array,
  cIn: Float64Array,
  rx: Float64Array,
  rT: Float64Array,
  damp: number,
  ws?: BorderedBandedWorkspace,
): { dx: Float64Array; dT: Float64Array } | null {
  const stride = bw + 1;
  const w = ws ?? createBorderedBandedWorkspace(n, bw, segCount);
  const { L, y0, Y, sMat, sRhs, ls, dx, dT } = w;

  for (let i = 0; i < n; i += 1) {
    const base = i * stride;
    const jMin = i > bw ? i - bw : 0;
    for (let j = jMin; j <= i; j += 1) L[base + (i - j)] = aIn[base + (i - j)];
    L[base] += damp;
  }
  for (let i = 0; i < n; i += 1) {
    const baseI = i * stride;
    const jMin = i > bw ? i - bw : 0;
    for (let j = jMin; j < i; j += 1) {
      const baseJ = j * stride;
      let sum = L[baseI + (i - j)];
      const kMin = j - bw > jMin ? j - bw : jMin;
      for (let k = kMin; k < j; k += 1) sum -= L[baseI + (i - k)] * L[baseJ + (j - k)];
      L[baseI + (i - j)] = sum / L[baseJ];
    }
    let diag = L[baseI];
    for (let k = jMin; k < i; k += 1) {
      const v = L[baseI + (i - k)];
      diag -= v * v;
    }
    if (!(diag > 1e-12)) return null;
    L[baseI] = Math.sqrt(diag);
  }

  for (let i = 0; i < n; i += 1) y0[i] = rx[i];
  solveBandInPlace(L, n, bw, y0, 0);

  for (let s = 0; s < segCount; s += 1) {
    const off = s * n;
    for (let i = 0; i < n; i += 1) Y[off + i] = bIn[i * segCount + s];
    solveBandInPlace(L, n, bw, Y, off);
  }

  for (let r = 0; r < segCount; r += 1) {
    for (let c = 0; c <= r; c += 1) {
      let val = cIn[r * segCount + c] + (r === c ? damp : 0);
      const offC = c * n;
      for (let i = 0; i < n; i += 1) val -= bIn[i * segCount + r] * Y[offC + i];
      sMat[r * segCount + c] = val;
    }
    let rhsVal = rT[r];
    for (let i = 0; i < n; i += 1) rhsVal -= bIn[i * segCount + r] * y0[i];
    sRhs[r] = rhsVal;
  }

  for (let r = 0; r < segCount; r += 1) {
    const rOff = r * segCount;
    for (let c = 0; c < r; c += 1) {
      const cOff = c * segCount;
      let sum = sMat[rOff + c];
      for (let k = 0; k < c; k += 1) sum -= ls[rOff + k] * ls[cOff + k];
      ls[rOff + c] = sum / ls[cOff + c];
    }
    let diag = sMat[rOff + r];
    for (let k = 0; k < r; k += 1) {
      const v = ls[rOff + k];
      diag -= v * v;
    }
    if (!(diag > 1e-12)) return null;
    ls[rOff + r] = Math.sqrt(diag);
  }
  for (let r = 0; r < segCount; r += 1) {
    const rOff = r * segCount;
    let sum = sRhs[r];
    for (let k = 0; k < r; k += 1) sum -= ls[rOff + k] * dT[k];
    dT[r] = sum / ls[rOff + r];
  }
  for (let r = segCount - 1; r >= 0; r -= 1) {
    let sum = dT[r];
    for (let k = r + 1; k < segCount; k += 1) sum -= ls[k * segCount + r] * dT[k];
    dT[r] = sum / ls[r * segCount + r];
  }
  for (let i = 0; i < n; i += 1) {
    let val = y0[i];
    for (let s = 0; s < segCount; s += 1) val -= Y[s * n + i] * dT[s];
    dx[i] = val;
  }
  return { dx, dT };
}

const CONDENSE_L = new Float64Array(25);

/** Exact 5x5 Cholesky condensation of per-interval nullspace variables z into local 9-element state u. */
export function condense5x5(
  hzz: Float64Array,
  gz: Float64Array,
  hzu: Float64Array,
  outV0: Float64Array,
  outV: Float64Array,
): void {
  const L = CONDENSE_L;
  for (let i = 0; i < 5; i += 1) {
    const i5 = i * 5;
    for (let j = 0; j < i; j += 1) {
      const j5 = j * 5;
      let sum = hzz[i5 + j];
      for (let k = 0; k < j; k += 1) sum -= L[i5 + k] * L[j5 + k];
      L[i5 + j] = sum / L[j5 + j];
    }
    let diag = hzz[i5 + i];
    for (let k = 0; k < i; k += 1) {
      const v = L[i5 + k];
      diag -= v * v;
    }
    L[i5 + i] = Math.sqrt(diag > 1e-12 ? diag : 1e-12);
  }
  for (let i = 0; i < 5; i += 1) {
    let sum = gz[i];
    for (let k = 0; k < i; k += 1) sum -= L[i * 5 + k] * outV0[k];
    outV0[i] = sum / L[i * 5 + i];
  }
  for (let i = 4; i >= 0; i -= 1) {
    let sum = outV0[i];
    for (let k = i + 1; k < 5; k += 1) sum -= L[k * 5 + i] * outV0[k];
    outV0[i] = sum / L[i * 5 + i];
  }
  for (let col = 0; col < 9; col += 1) {
    for (let i = 0; i < 5; i += 1) {
      let sum = hzu[i * 9 + col];
      for (let k = 0; k < i; k += 1) sum -= L[i * 5 + k] * outV[k * 9 + col];
      outV[i * 9 + col] = sum / L[i * 5 + i];
    }
    for (let i = 4; i >= 0; i -= 1) {
      let sum = outV[i * 9 + col];
      for (let k = i + 1; k < 5; k += 1) sum -= L[k * 5 + i] * outV[k * 9 + col];
      outV[i * 9 + col] = sum / L[i * 5 + i];
    }
  }
}
