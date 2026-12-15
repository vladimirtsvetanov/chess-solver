// Low-level vision: grabbing frames, sampling the 64 squares through the
// board homography, comparing square appearance between frames, and simple
// occupancy / orientation heuristics. Works on raw RGBA pixel arrays so it
// runs the same in the browser and in Node tests.

import { applyH } from './geometry.js';

export const GRID = 5;                 // sample cells per square side
export const CELLS = GRID * GRID;
export const DESC = CELLS * 3;         // RGB per cell
const MARGIN = 0.17;
const TOP_CELLS = 6;                   // ignore square borders (grid lines, misalignment)

/** Draws the current video frame into a small canvas and returns its pixels. */
export class FrameGrabber {
  constructor(width = 480) {
    this.width = width;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }
  grab(video, width = this.width) {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    const w = Math.min(width, vw), h = Math.round((vh / vw) * w);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.drawImage(video, 0, 0, w, h);
    const { data } = this.ctx.getImageData(0, 0, w, h);
    return { data, w, h };
  }
}

function sampleRGB(img, x, y, out, o) {
  const { data, w, h } = img;
  x = Math.min(Math.max(x, 0), w - 1.001);
  y = Math.min(Math.max(y, 0), h - 1.001);
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
  const i00 = (y0 * w + x0) * 4, i10 = i00 + 4, i01 = i00 + w * 4, i11 = i01 + 4;
  for (let c = 0; c < 3; c++) {
    const top = data[i00 + c] * (1 - fx) + data[i10 + c] * fx;
    const bot = data[i01 + c] * (1 - fx) + data[i11 + c] * fx;
    out[o + c] += top * (1 - fy) + bot * fy;
  }
}

/**
 * Appearance descriptor of every square: GRID×GRID mean colours over the
 * inner part of the square. H maps board coords (0..8) to pixel coords.
 * Square index = rank * 8 + file (a1 = 0, h8 = 63).
 */
export function sampleBoard(img, H, out = new Float32Array(64 * DESC)) {
  out.fill(0);
  const span = 1 - 2 * MARGIN, cs = span / GRID;
  const sub = [0.25, 0.75];
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const base = (r * 8 + f) * DESC;
      for (let j = 0; j < GRID; j++) {
        for (let i = 0; i < GRID; i++) {
          const o = base + (j * GRID + i) * 3;
          for (const sy of sub) {
            for (const sx of sub) {
              const u = f + MARGIN + (i + sx) * cs;
              const v = r + MARGIN + (j + sy) * cs;
              const [x, y] = applyH(H, u, v);
              sampleRGB(img, x, y, out, o);
            }
          }
          out[o] /= 4; out[o + 1] /= 4; out[o + 2] /= 4;
        }
      }
    }
  }
  return out;
}

function median(arr) {
  const a = Array.from(arr).sort((x, y) => x - y);
  const n = a.length;
  if (!n) return 0;
  return n % 2 ? a[(n - 1) >> 1] : (a[n / 2 - 1] + a[n / 2]) / 2;
}

/**
 * Per-square appearance change between two descriptors (0..255 scale).
 * A global colour offset (auto exposure, light drift) is removed first.
 */
export function squareDiff(A, B, out = new Float32Array(64)) {
  const means = [[], [], []];
  for (let s = 0; s < 64; s++) {
    const base = s * DESC;
    let d0 = 0, d1 = 0, d2 = 0;
    for (let k = 0; k < CELLS; k++) {
      const o = base + k * 3;
      d0 += A[o] - B[o]; d1 += A[o + 1] - B[o + 1]; d2 += A[o + 2] - B[o + 2];
    }
    means[0].push(d0 / CELLS); means[1].push(d1 / CELLS); means[2].push(d2 / CELLS);
  }
  const off = means.map(median);
  // A piece changes only part of a square (low contrast pieces even less),
  // while noise is spread evenly: blend the mean with the strongest cells.
  const cell = new Float32Array(CELLS);
  for (let s = 0; s < 64; s++) {
    const base = s * DESC;
    let sum = 0;
    for (let k = 0; k < CELLS; k++) {
      const o = base + k * 3;
      const d = (Math.abs(A[o] - B[o] - off[0]) + Math.abs(A[o + 1] - B[o + 1] - off[1]) + Math.abs(A[o + 2] - B[o + 2] - off[2])) / 3;
      cell[k] = d;
      sum += d;
    }
    cell.sort();
    let top = 0;
    for (let k = CELLS - TOP_CELLS; k < CELLS; k++) top += cell[k];
    out[s] = 0.4 * (sum / CELLS) + 0.6 * (top / TOP_CELLS);
  }
  return out;
}

/** Element-wise median descriptor of a set of squares (an "empty square" model). */
export function medianDescriptor(desc, squares) {
  const out = new Float32Array(DESC);
  const vals = new Float32Array(squares.length);
  for (let k = 0; k < DESC; k++) {
    squares.forEach((s, i) => { vals[i] = desc[s * DESC + k]; });
    out[k] = median(vals);
  }
  return out;
}

/** Distance of one square's appearance to a model descriptor (same scale as squareDiff). */
export function distanceToModel(desc, s, model) {
  const base = s * DESC;
  const cell = new Float32Array(CELLS);
  let sum = 0;
  for (let k = 0; k < CELLS; k++) {
    const o = base + k * 3, m = k * 3;
    const d = (Math.abs(desc[o] - model[m]) + Math.abs(desc[o + 1] - model[m + 1]) + Math.abs(desc[o + 2] - model[m + 2])) / 3;
    cell[k] = d; sum += d;
  }
  cell.sort();
  let top = 0;
  for (let k = CELLS - TOP_CELLS; k < CELLS; k++) top += cell[k];
  return 0.4 * (sum / CELLS) + 0.6 * (top / TOP_CELLS);
}

/** Robust noise statistics of a per-square difference vector. */
export function diffStats(D) {
  const med = median(D);
  const mad = median(Array.from(D, (v) => Math.abs(v - med)));
  return { med, mad: mad * 1.4826 };
}

/** Luminance features of each square, used by the heuristics below. */
export function squareFeatures(desc) {
  const feats = [];
  for (let s = 0; s < 64; s++) {
    const base = s * DESC;
    const L = [];
    for (let k = 0; k < CELLS; k++) {
      const o = base + k * 3;
      L.push(0.299 * desc[o] + 0.587 * desc[o + 1] + 0.114 * desc[o + 2]);
    }
    const mean = L.reduce((a, b) => a + b, 0) / CELLS;
    const std = Math.sqrt(L.reduce((a, b) => a + (b - mean) ** 2, 0) / CELLS);
    let center = 0, nc = 0, ring = 0, nr = 0;
    for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) {
      const inner = i > 0 && i < GRID - 1 && j > 0 && j < GRID - 1;
      if (inner) { center += L[j * GRID + i]; nc++; } else { ring += L[j * GRID + i]; nr++; }
    }
    center /= nc; ring /= nr;
    feats.push({ mean, std, center, ring, texture: std + 0.5 * Math.abs(center - ring) });
  }
  return feats;
}

/** Otsu threshold for a list of values. */
function otsu(values) {
  const v = [...values].sort((a, b) => a - b);
  let best = -1, thr = v[0];
  for (let k = 1; k < v.length; k++) {
    const a = v.slice(0, k), b = v.slice(k);
    const ma = a.reduce((x, y) => x + y, 0) / a.length;
    const mb = b.reduce((x, y) => x + y, 0) / b.length;
    const score = a.length * b.length * (ma - mb) ** 2;
    if (score > best) { best = score; thr = (v[k - 1] + v[k]) / 2; }
  }
  return thr;
}

/**
 * Guess which squares are occupied and by which colour. Used only as a
 * helper when the user sets up a custom position (they confirm it).
 * Returns array of 64: null | 'w' | 'b'.
 */
export function scanOccupancy(desc) {
  const feats = squareFeatures(desc);
  // empty-square colour per parity, from the most uniform squares
  const ref = [[], []];
  feats.forEach((f, s) => ref[((s >> 3) + (s & 7)) & 1].push(f));
  const emptyMean = ref.map((list) => {
    const calm = [...list].sort((a, b) => a.texture - b.texture).slice(0, Math.max(3, list.length >> 2));
    return calm.reduce((a, f) => a + f.mean, 0) / calm.length;
  });
  const score = feats.map((f, s) => f.texture + 0.5 * Math.abs(f.center - emptyMean[((s >> 3) + (s & 7)) & 1]));
  const lo = Math.min(...score), hi = Math.max(...score);
  const result = new Array(64).fill(null);
  if (hi - lo < 8) return result; // looks like an empty board
  // threshold just above the "clearly empty" cluster; Otsu alone splits
  // low-contrast pieces (white on light squares) away from the strong ones
  const base = [...score].sort((a, b) => a - b)[15];
  const thr = Math.min(otsu(score), base + Math.max(10, 0.2 * (hi - base)));
  for (let s = 0; s < 64; s++) {
    if (score[s] <= thr) continue;
    const par = ((s >> 3) + (s & 7)) & 1;
    result[s] = feats[s].center >= emptyMean[par] ? 'w' : 'b';
  }
  return result;
}

/**
 * With the starting position on the board, find which edge holds the white
 * pieces. `desc` must be sampled with rotation 0. Returns the rotation
 * (0..3) that puts white on rank 1, plus a confidence in 0..1.
 */
export function detectOrientation(desc) {
  const feats = squareFeatures(desc);
  const at = (f, r) => feats[r * 8 + f];
  const group = (pred) => {
    let tex = 0, lum = 0, n = 0;
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) if (pred(f, r)) {
      tex += at(f, r).texture; lum += at(f, r).center; n++;
    }
    return { tex: tex / n, lum: lum / n };
  };
  // Edges in rotation-0 board coordinates; rotation k puts corner k at a1.
  // (corner squares are left out so the four groups do not overlap)
  const mid = (k) => k >= 2 && k <= 5;
  const edges = [
    group((f, r) => r <= 1 && mid(f)),      // rot 0: ranks 1-2 along v=0
    group((f, r) => f >= 6 && mid(r)),      // rot 1: along u=8
    group((f, r) => r >= 6 && mid(f)),      // rot 2: along v=8
    group((f, r) => f <= 1 && mid(r)),      // rot 3: along u=0
  ];
  const pairA = edges[0].tex + edges[2].tex, pairB = edges[1].tex + edges[3].tex;
  const [i, j] = pairA >= pairB ? [0, 2] : [1, 3];
  const rot = edges[i].lum >= edges[j].lum ? i : j;
  const other = rot === i ? j : i;
  // pieces stand along one pair of opposite edges; the brighter edge is white
  const pairRatio = Math.max(pairA, pairB) / Math.max(1, Math.min(pairA, pairB));
  const lumGap = Math.abs(edges[rot].lum - edges[other].lum);
  const confidence = Math.max(0, Math.min(1, (pairRatio - 1) * 1.5)) * Math.min(1, lumGap / 25);
  return { rotation: rot, confidence };
}
