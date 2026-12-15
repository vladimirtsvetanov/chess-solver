// Projective geometry helpers: homographies, linear solves, point ordering.
// A homography is a flat array of 9 numbers (row-major 3x3 matrix).

/** Solve A x = b (A is n×n, array of rows). Returns null if singular. */
export function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-12) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/** Similarity transform that moves points to centroid 0 with mean distance √2. */
function normalizer(pts) {
  let cx = 0, cy = 0;
  for (const [x, y] of pts) { cx += x; cy += y; }
  cx /= pts.length; cy /= pts.length;
  let d = 0;
  for (const [x, y] of pts) d += Math.hypot(x - cx, y - cy);
  d /= pts.length;
  const s = d > 1e-12 ? Math.SQRT2 / d : 1;
  return [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
}

export function mulH(A, B) {
  const C = new Array(9);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      C[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j];
  return C;
}

export function invertH(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) return null;
  const inv = [
    A, -(b * i - c * h), b * f - c * e,
    B, a * i - c * g, -(a * f - c * d),
    C, -(a * h - b * g), a * e - b * d,
  ];
  return inv.map((v) => v / det);
}

/**
 * Homography mapping src[k] → dst[k] (k ≥ 4), least squares with
 * Hartley normalisation. Returns null when degenerate.
 */
export function solveHomography(src, dst) {
  if (src.length < 4 || src.length !== dst.length) return null;
  const Ts = normalizer(src), Td = normalizer(dst);
  const ns = src.map((p) => applyH(Ts, p[0], p[1]));
  const nd = dst.map((p) => applyH(Td, p[0], p[1]));
  // Unknowns h0..h7, h8 = 1. Normal equations.
  const AtA = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const Atb = new Array(8).fill(0);
  const addRow = (row, rhs) => {
    for (let i = 0; i < 8; i++) {
      if (row[i] === 0) continue;
      Atb[i] += row[i] * rhs;
      for (let j = 0; j < 8; j++) AtA[i][j] += row[i] * row[j];
    }
  };
  for (let k = 0; k < ns.length; k++) {
    const [x, y] = ns[k], [u, v] = nd[k];
    addRow([x, y, 1, 0, 0, 0, -u * x, -u * y], u);
    addRow([0, 0, 0, x, y, 1, -v * x, -v * y], v);
  }
  const h = solveLinear(AtA, Atb);
  if (!h) return null;
  const Hn = [...h, 1];
  const TdInv = invertH(Td);
  if (!TdInv) return null;
  const H = mulH(TdInv, mulH(Hn, Ts));
  const s = H[8];
  if (!Number.isFinite(s) || Math.abs(s) < 1e-15) return null;
  return H.map((v) => v / s);
}

export function applyH(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

/** Order 4 image points (y axis pointing down) counter-clockwise as seen on screen. */
export function orderCCW(pts) {
  const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  return [...pts].sort((a, b) => Math.atan2(b[1] - cy, b[0] - cx) - Math.atan2(a[1] - cy, a[0] - cx));
}

/** Is the polygon convex and non-degenerate? */
export function isConvexQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cr) < 1e-9) return false;
    const s = Math.sign(cr);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/**
 * Board→image homography from the 4 calibrated corners (normalised video
 * coords, CCW order) and a rotation index that says which corner is a1.
 * Board coords: (0,0)=a1 corner … (8,8)=h8 corner.
 */
export function boardHomography(corners, rotation, width = 1, height = 1) {
  const c = [0, 1, 2, 3].map((k) => {
    const p = corners[(k + rotation) % 4];
    return [p[0] * width, p[1] * height];
  });
  return solveHomography([[0, 0], [8, 0], [8, 8], [0, 8]], c);
}
