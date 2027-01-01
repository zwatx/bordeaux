/**
 * Exact 5D swerve force-allocation nullspace basis and banded Schur-complement linear solvers.
 * Supports bandwidth bw = 11 (first-order interval coupling) and bw = 17 (adjacent-interval jerk coupling).
 */

export interface ModuleForceBasis {
  /** 8x3 pseudoinverse B+ mapping chassis wrench [FxR, FyR, tau] to 8 module force components. */
  bpFlat: Float64Array;
  /** 8x5 orthonormal nullspace basis N spanning ker(B). */
  nFlatUnit: Float64Array;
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
  const G = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      for (let c = 0; c < 8; c += 1) G[i][j] += B[i][c] * B[j][c];
    }
  }
  const aug = G.map((row, i) => [...row, i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0]);
  for (let i = 0; i < 3; i += 1) {
    const piv = aug[i][i];
    for (let j = 0; j < 6; j += 1) aug[i][j] /= piv;
    for (let k = 0; k < 3; k += 1) {
      if (k !== i) {
        const f = aug[k][i];
        for (let j = 0; j < 6; j += 1) aug[k][j] -= f * aug[i][j];
      }
    }
  }
  const gInv = aug.map((row) => row.slice(3, 6));
  const bpFlat = new Float64Array(24);
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      for (let k = 0; k < 3; k += 1) bpFlat[r * 3 + c] += B[k][r] * gInv[k][c];
    }
  }
  const rowBasis: number[][] = [];
  for (let i = 0; i < 3; i += 1) {
    const v = B[i].slice();
    for (const q of rowBasis) {
      let d = 0;
      for (let c = 0; c < 8; c += 1) d += v[c] * q[c];
      for (let c = 0; c < 8; c += 1) v[c] -= d * q[c];
    }
    const norm = Math.hypot(...v);
    rowBasis.push(v.map((x) => x / norm));
  }
  const nullCols: number[][] = [];
  for (let e = 0; e < 8 && nullCols.length < 5; e += 1) {
    const v = new Array<number>(8).fill(0);
    v[e] = 1;
    for (const q of rowBasis) {
      let d = 0;
      for (let c = 0; c < 8; c += 1) d += v[c] * q[c];
      for (let c = 0; c < 8; c += 1) v[c] -= d * q[c];
    }
    for (const q of nullCols) {
      let d = 0;
      for (let c = 0; c < 8; c += 1) d += v[c] * q[c];
      for (let c = 0; c < 8; c += 1) v[c] -= d * q[c];
    }
    const norm = Math.hypot(...v);
    if (norm > 1e-6) nullCols.push(v.map((x) => x / norm));
  }
  const nFlatUnit = new Float64Array(40);
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 5; c += 1) nFlatUnit[r * 5 + c] = nullCols[c][r];
  }
  return { bpFlat, nFlatUnit };
}

/**
 * Solve bordered banded SPD system:
 *   [ A + damp*I    B          ] [ dx ] = [ rx ]
 *   [ B^T           C + damp*I ] [ dT ]   [ rT ]
 * where A is symmetric banded (lower band stored at aIn[row * (bw + 1) + (row - col)]).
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
): { dx: Float64Array; dT: Float64Array } | null {
  const stride = bw + 1;
  const L = new Float64Array(n * stride);
  for (let i = 0; i < n; i += 1) {
    const base = i * stride;
    const jMin = Math.max(0, i - bw);
    for (let j = jMin; j <= i; j += 1) L[base + (i - j)] = aIn[base + (i - j)];
    L[base] += damp;
  }
  for (let i = 0; i < n; i += 1) {
    const baseI = i * stride;
    const jMin = Math.max(0, i - bw);
    for (let j = jMin; j < i; j += 1) {
      const baseJ = j * stride;
      let sum = L[baseI + (i - j)];
      const kMin = Math.max(jMin, j - bw);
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

  const solveBand = (rhs: Float64Array): Float64Array => {
    const y = new Float64Array(rhs);
    for (let i = 0; i < n; i += 1) {
      const baseI = i * stride;
      const jMin = Math.max(0, i - bw);
      let sum = y[i];
      for (let j = jMin; j < i; j += 1) sum -= L[baseI + (i - j)] * y[j];
      y[i] = sum / L[baseI];
    }
    for (let i = n - 1; i >= 0; i -= 1) {
      const baseI = i * stride;
      const jMax = Math.min(n - 1, i + bw);
      let sum = y[i];
      for (let j = i + 1; j <= jMax; j += 1) sum -= L[j * stride + (j - i)] * y[j];
      y[i] = sum / L[baseI];
    }
    return y;
  };

  const y0 = solveBand(rx);
  const Y: Float64Array[] = [];
  for (let s = 0; s < segCount; s += 1) {
    const col = new Float64Array(n);
    for (let i = 0; i < n; i += 1) col[i] = bIn[i * segCount + s];
    Y.push(solveBand(col));
  }

  const sMat: number[][] = Array.from({ length: segCount }, (_, r) =>
    Array.from({ length: segCount }, (_, c) => {
      let val = cIn[r * segCount + c] + (r === c ? damp : 0);
      const yc = Y[c];
      for (let i = 0; i < n; i += 1) val -= bIn[i * segCount + r] * yc[i];
      return val;
    }),
  );
  const sRhs = new Float64Array(segCount);
  for (let r = 0; r < segCount; r += 1) {
    let val = rT[r];
    for (let i = 0; i < n; i += 1) val -= bIn[i * segCount + r] * y0[i];
    sRhs[r] = val;
  }

  const ls = Array.from({ length: segCount }, () => new Float64Array(segCount));
  for (let r = 0; r < segCount; r += 1) {
    for (let c = 0; c < r; c += 1) {
      let sum = sMat[r][c];
      for (let k = 0; k < c; k += 1) sum -= ls[r][k] * ls[c][k];
      ls[r][c] = sum / ls[c][c];
    }
    let diag = sMat[r][r];
    for (let k = 0; k < r; k += 1) diag -= ls[r][k] * ls[r][k];
    if (!(diag > 1e-12)) return null;
    ls[r][r] = Math.sqrt(diag);
  }
  const dT = new Float64Array(segCount);
  for (let r = 0; r < segCount; r += 1) {
    let sum = sRhs[r];
    for (let k = 0; k < r; k += 1) sum -= ls[r][k] * dT[k];
    dT[r] = sum / ls[r][r];
  }
  for (let r = segCount - 1; r >= 0; r -= 1) {
    let sum = dT[r];
    for (let k = r + 1; k < segCount; k += 1) sum -= ls[k][r] * dT[k];
    dT[r] = sum / ls[r][r];
  }
  const dx = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let val = y0[i];
    for (let s = 0; s < segCount; s += 1) val -= Y[s][i] * dT[s];
    dx[i] = val;
  }
  return { dx, dT };
}

/** Exact 5x5 Cholesky condensation of per-interval nullspace variables z into local 9-element state u. */
export function condense5x5(
  hzz: Float64Array,
  gz: Float64Array,
  hzu: Float64Array,
  outV0: Float64Array,
  outV: Float64Array,
): void {
  const L = new Float64Array(25);
  for (let i = 0; i < 5; i += 1) {
    for (let j = 0; j < i; j += 1) {
      let sum = hzz[i * 5 + j];
      for (let k = 0; k < j; k += 1) sum -= L[i * 5 + k] * L[j * 5 + k];
      L[i * 5 + j] = sum / L[j * 5 + j];
    }
    let diag = hzz[i * 5 + i];
    for (let k = 0; k < i; k += 1) diag -= L[i * 5 + k] * L[i * 5 + k];
    L[i * 5 + i] = Math.sqrt(Math.max(1e-12, diag));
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
