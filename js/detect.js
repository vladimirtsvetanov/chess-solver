// Automatic board finder. Classic pipeline, no neural network:
//  1. saddle points of the image Hessian = candidate inner corners ("X-corners")
//  2. a ring test keeps only points that look like a checkerboard crossing
//  3. RANSAC + region growing fits an integer lattice (a homography)
//  4. the 8×8 window inside the lattice is chosen by the checker pattern
// Returns the 4 outer corners of the playing area in normalised coords.

import { applyH, invertH, solveHomography, orderCCW, mulH } from './geometry.js';

function toGray(img) {
  const { data, w, h } = img;
  const g = new Float32Array(w * h);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) g[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  return g;
}

function gaussianBlur(src, w, h, sigma) {
  const rad = Math.ceil(sigma * 3);
  const k = [];
  let sum = 0;
  for (let i = -rad; i <= rad; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); k.push(v); sum += v; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -rad; i <= rad; i++) {
        const xx = Math.min(w - 1, Math.max(0, x + i));
        acc += src[row + xx] * k[i + rad];
      }
      tmp[row + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -rad; i <= rad; i++) {
        const yy = Math.min(h - 1, Math.max(0, y + i));
        acc += tmp[yy * w + x] * k[i + rad];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

function bilinear(g, w, h, x, y) {
  if (x < 0 || y < 0 || x > w - 1.001 || y > h - 1.001) return NaN;
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
  return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy;
}

/** Ring test: an X-corner has 4 alternating sectors and point symmetry. */
function xCornerStrength(g, w, h, x, y) {
  let best = 0;
  for (const r of [3, 5, 8]) {
    const v = [];
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      const s = bilinear(g, w, h, x + r * Math.cos(a), y + r * Math.sin(a));
      if (Number.isNaN(s)) return 0;
      v.push(s);
    }
    const mean = v.reduce((a, b) => a + b, 0) / 16;
    let sym = 0, quad = 0;
    for (let k = 0; k < 8; k++) sym += Math.abs(v[k] - v[k + 8]);
    for (let k = 0; k < 4; k++) quad += Math.abs(v[k] + v[k + 8] - v[k + 4] - v[k + 12]);
    sym /= 8; quad /= 8;
    let changes = 0;
    for (let k = 0; k < 16; k++) if ((v[k] > mean) !== (v[(k + 1) % 16] > mean)) changes++;
    if (changes === 4 && quad > 2 * sym && quad > 7) best = Math.max(best, quad - sym);
  }
  return best;
}

export function findXCorners(img, maxPoints = 160) {
  const { w, h } = img;
  const g = gaussianBlur(toGray(img), w, h, 1.4);
  const S = new Float32Array(w * h);
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x;
      const ixx = g[i - 1] - 2 * g[i] + g[i + 1];
      const iyy = g[i - w] - 2 * g[i] + g[i + w];
      const ixy = (g[i + w + 1] - g[i + w - 1] - g[i - w + 1] + g[i - w - 1]) / 4;
      const s = ixy * ixy - ixx * iyy;
      S[i] = s > 0 ? s : 0;
    }
  }
  const R = 4, cand = [];
  for (let y = 9; y < h - 9; y++) {
    for (let x = 9; x < w - 9; x++) {
      const v = S[y * w + x];
      if (v <= 0.5) continue;
      let isMax = true;
      for (let dy = -R; dy <= R && isMax; dy++) for (let dx = -R; dx <= R; dx++) {
        if ((dx || dy) && S[(y + dy) * w + x + dx] > v) { isMax = false; break; }
      }
      if (isMax) cand.push({ x, y, s: v });
    }
  }
  cand.sort((a, b) => b.s - a.s);
  const pts = [];
  for (const c of cand.slice(0, maxPoints * 4)) {
    // sub-pixel refinement with a parabola through the saddle response
    const i = c.y * w + c.x;
    const dx = (S[i + 1] - S[i - 1]) / (2 * (2 * S[i] - S[i + 1] - S[i - 1]) || 1);
    const dy = (S[i + w] - S[i - w]) / (2 * (2 * S[i] - S[i + w] - S[i - w]) || 1);
    const x = c.x + Math.max(-0.5, Math.min(0.5, dx)), y = c.y + Math.max(-0.5, Math.min(0.5, dy));
    const strength = xCornerStrength(g, w, h, x, y);
    if (strength > 0) pts.push({ x, y, s: strength });
    if (pts.length >= maxPoints) break;
  }
  return { points: pts, gray: g };
}

function growLattice(P, H0) {
  let H = H0, inliers = null;
  for (const R of [1.6, 2.6, 4, 6, 9, 30]) {
    const best = new Map();
    for (const p of P) {
      const [u, v] = applyH(H, p.x, p.y);
      if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
      const i = Math.round(u), j = Math.round(v);
      if (Math.abs(i) > R || Math.abs(j) > R) continue;
      const err = Math.hypot(u - i, v - j);
      if (err > 0.2) continue;
      const key = i * 1000 + j;
      const prev = best.get(key);
      if (!prev || prev.err > err) best.set(key, { p, i, j, err });
    }
    if (best.size < 4) return null;
    inliers = [...best.values()];
    const Hn = solveHomography(inliers.map((e) => [e.p.x, e.p.y]), inliers.map((e) => [e.i, e.j]));
    if (!Hn) return null;
    H = Hn;
  }
  const is = new Set(inliers.map((e) => e.i)), js = new Set(inliers.map((e) => e.j));
  if (is.size < 3 || js.size < 3) return null;
  return { H, inliers };
}

function fitLattice(P) {
  let best = null;
  const cands = [];
  const n = P.length;
  const nbrs = P.map((p) => P.map((q, k) => ({ k, d: Math.hypot(q.x - p.x, q.y - p.y) }))
    .filter((e) => e.d > 2).sort((a, b) => a.d - b.d).slice(0, 6));
  let tries = 0;
  for (let a = 0; a < n && tries < 2500; a++) {
    const p = P[a], nb = nbrs[a];
    for (let x = 0; x < nb.length; x++) for (let y = x + 1; y < nb.length; y++) {
      const q = P[nb[x].k], r = P[nb[y].k];
      const ax = q.x - p.x, ay = q.y - p.y, bx = r.x - p.x, by = r.y - p.y;
      const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
      const ratio = la / lb;
      if (ratio < 0.55 || ratio > 1.8) continue;
      const cos = (ax * bx + ay * by) / (la * lb);
      if (Math.abs(cos) > 0.6) continue;
      const sx = q.x + r.x - p.x, sy = q.y + r.y - p.y;
      let sIdx = -1, sd = 0.3 * Math.min(la, lb);
      for (let k = 0; k < n; k++) {
        const d = Math.hypot(P[k].x - sx, P[k].y - sy);
        if (d < sd) { sd = d; sIdx = k; }
      }
      if (sIdx < 0) continue;
      tries++;
      const H0 = solveHomography([[p.x, p.y], [q.x, q.y], [r.x, r.y], [P[sIdx].x, P[sIdx].y]], [[0, 0], [1, 0], [0, 1], [1, 1]]);
      if (!H0) continue;
      const res = growLattice(P, H0);
      if (!res) continue;
      if (!best || res.inliers.length > best.inliers.length) best = res;
      // keep distinct runners-up: a texture (moiré, wood grain) can make a
      // denser but false lattice; the checker pattern decides later
      const pts = new Set(res.inliers.map((e) => e.p));
      const same = cands.find((c) => { let k = 0; for (const e of c.inliers) if (pts.has(e.p)) k++; return k > 0.85 * Math.max(c.inliers.length, pts.size); });
      if (!same) cands.push(res);
      else if (res.inliers.length > same.inliers.length) cands[cands.indexOf(same)] = res;
    }
  }
  if (best) best.cands = cands.filter((c) => c.inliers.length >= 9).sort((a, b) => b.inliers.length - a.inliers.length).slice(0, 10);
  return best;
}

function cellLuma(g, w, h, Hinv, a, b) {
  let acc = 0, n = 0;
  for (const dy of [0.3, 0.5, 0.7]) for (const dx of [0.3, 0.5, 0.7]) {
    const [x, y] = applyH(Hinv, a + dx, b + dy);
    const v = bilinear(g, w, h, x, y);
    if (Number.isNaN(v)) return NaN;
    acc += v; n++;
  }
  return acc / n;
}

function chooseWindow(lat, g, w, h) {
  chooseWindow.debug = [];
  const Hinv = invertH(lat.H);
  if (!Hinv) return null;
  const I = lat.inliers.map((e) => e.i), J = lat.inliers.map((e) => e.j);
  const offsets = (vals) => {
    const lo = Math.min(...vals), hi = Math.max(...vals);
    // every window that keeps nearly all inner corners; a stray line of
    // points along the board's frame must not decide — the pattern does
    const counts = [];
    for (let o = lo - 7; o <= hi; o++) counts.push([o, vals.filter((v) => v >= o + 1 && v <= o + 7).length]);
    const best = Math.max(...counts.map((c) => c[1]));
    return counts.filter(([, c]) => c >= best - 9 && c >= best * 0.75).map(([o]) => o);
  };
  const cache = new Map();
  const L = (a, b) => {
    const k = a * 1000 + b;
    if (!cache.has(k)) cache.set(k, cellLuma(g, w, h, Hinv, a, b));
    return cache.get(k);
  };
  const alt = (cells) => {
    let s = 0, n = 0;
    for (const [a, b] of cells) {
      const v = L(a, b);
      if (Number.isNaN(v)) continue;
      s += ((a + b) & 1 ? -1 : 1) * v; n++;
    }
    return n >= 4 ? Math.abs(s) / n : 0;
  };
  let best = null;
  for (const oi of offsets(I)) for (const oj of offsets(J)) {
    let inside = 0, outsideImg = 0;
    for (let b = oj; b < oj + 8; b++) {
      const row = [];
      for (let a = oi; a < oi + 8; a++) { row.push([a, b]); if (Number.isNaN(L(a, b))) outsideImg++; }
      inside += alt(row);
    }
    for (let a = oi; a < oi + 8; a++) {
      const col = [];
      for (let b = oj; b < oj + 8; b++) col.push([a, b]);
      inside += alt(col);
    }
    inside /= 16;
    const ring = (alt(Array.from({ length: 8 }, (_, k) => [oi + k, oj - 1])) +
      alt(Array.from({ length: 8 }, (_, k) => [oi + k, oj + 8])) +
      alt(Array.from({ length: 8 }, (_, k) => [oi - 1, oj + k])) +
      alt(Array.from({ length: 8 }, (_, k) => [oi + 8, oj + k]))) / 4;
    // the 7x7 inner grid points must be true X-corners; the window's own
    // border (board edge against the frame) must not be — pieces can hide
    // the checker pattern of a full back rank, but not a whole row of corners
    let xIn = 0, xEdge = 0;
    for (let b = oj; b <= oj + 8; b++) for (let a = oi; a <= oi + 8; a++) {
      const edge = a === oi || a === oi + 8 || b === oj || b === oj + 8;
      const [x, y] = applyH(Hinv, a, b);
      if (xCornerStrength(g, w, h, x, y) > 0) edge ? xEdge++ : xIn++;
    }
    const score = inside - ring - outsideImg * 4 + 1.5 * xIn - 2 * xEdge;
    (chooseWindow.debug ||= []).push({ oi, oj, inside: +inside.toFixed(1), ring: +ring.toFixed(1), outsideImg, xIn, xEdge });
    if (!best || score > best.score) best = { oi, oj, score };
  }
  if (!best) return null;
  const { oi, oj } = best;
  const px = [[oi, oj], [oi + 8, oj], [oi + 8, oj + 8], [oi, oj + 8]].map(([a, b]) => applyH(Hinv, a, b));
  px.score = best.score;
  return px;
}

/**
 * Find the board in an RGBA image. Returns { corners (normalised, CCW),
 * confidence 0..1, points, inliers } or null.
 */
export function detectBoard(img) {
  const { points, gray } = findXCorners(img);
  if (points.length < 9) return { error: 'few-corners', points };
  let lat = fitLattice(points);
  if (!lat || lat.inliers.length < 9) return { error: 'no-lattice', points };
  // Flat pieces on a screen add points at square centres, and the fit can
  // lock onto a grid turned 45° (corners + centres, or every other corner).
  // Try the turned grids too and keep the one that looks most like a board.
  // Flat pieces on a screen add points at square centres, and the fit can
  // lock onto a grid turned 45° (corners + centres, or every other corner);
  // texture can produce a false grid. Score every candidate and its turned
  // variants by how much the 8x8 window looks like a board.
  let px = null;
  const T45 = [[0.5, 0.5, 0, 0.5, -0.5, 0, 0, 0, 1], [0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0, 0, 1], [1, 1, 0, 1, -1, 0, 0, 0, 1]];
  for (const cand of lat.cands?.length ? lat.cands : [lat]) {
    for (const T of [null, ...T45]) {
      const L = T ? growLattice(points, mulH(T, cand.H)) : cand;
      if (!L || L.inliers.length < 9) continue;
      const w = chooseWindow(L, gray, img.w, img.h);
      if (w && (!px || w.score > px.score)) { px = w; lat = L; }
    }
  }
  if (!px) return { error: 'no-window', points };
  const corners = orderCCW(px.map(([x, y]) => [x / img.w, y / img.h]));
  return {
    corners,
    confidence: Math.min(1, lat.inliers.length / 30),
    points,
    inliers: lat.inliers.length,
    debug: { windows: chooseWindow.debug, I: [...new Set(lat.inliers.map((e) => e.i))].sort((a, b) => a - b), J: [...new Set(lat.inliers.map((e) => e.j))].sort((a, b) => a - b) },
  };
}
