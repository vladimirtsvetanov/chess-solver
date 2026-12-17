// Whole-position recognition with neural networks, for a photo taken in the
// middle of a game (no move history to lean on).
//
// Models: chesscog by Georg Wölflein (MIT) — a ResNet-18 that tells empty
// from occupied squares and an InceptionV3 that names the piece — exported to
// ONNX with 8-bit weights and run in the browser by onnxruntime-web.
// The square crops follow chesscog's own preprocessing exactly: the board is
// warped flat with the camera side at the bottom, occupancy looks at the
// square plus half a square around it, and the piece crop reaches upwards
// (taller for far rows) so a tall piece is seen whole.

import { solveHomography, applyH, invertH, boardHomography } from './geometry.js';

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const PIECES = ['b', 'k', 'n', 'p', 'q', 'r', 'B', 'K', 'N', 'P', 'Q', 'R'];
const S = 50;          // warped square size
const B = 8 * S;       // warped board size
const MODEL_URLS = {
  occ: new URL('../models/occupancy.onnx', import.meta.url).href,
  pcs: new URL('../models/pieces.onnx', import.meta.url).href,
};
const MODEL_BYTES = { occ: 11228085, pcs: 22001049 };   // for progress when no Content-Length
const CACHE = 'chess-eye-models-v1';

let ortPromise = null;
let netPromise = null;

function getOrt() {
  ortPromise ||= import('../vendor/ort/ort.wasm.min.mjs').then((ort) => {
    ort.env.wasm.wasmPaths = new URL('../vendor/ort/', import.meta.url).href;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
    return ort;
  });
  return ortPromise;
}

async function fetchModel(url, onBytes) {
  let cache = null;
  try { cache = await caches.open(CACHE); } catch { /* no Cache API (http, private mode) */ }
  const hit = cache && (await cache.match(url));
  if (hit) { const buf = await hit.arrayBuffer(); onBytes(buf.byteLength); return buf; }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`model failed to load (${res.status})`);
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); n += value.length; onBytes(n);
  }
  const buf = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  if (cache) cache.put(url, new Response(buf.slice(), { headers: { 'Content-Type': 'application/octet-stream' } })).catch(() => {});
  return buf.buffer;
}

/** Whether the models are already stored on this device. */
export async function modelsCached() {
  try {
    const cache = await caches.open(CACHE);
    return !!((await cache.match(MODEL_URLS.occ)) && (await cache.match(MODEL_URLS.pcs)));
  } catch { return false; }
}

/** Load both networks once. onProgress(fraction 0..1) while downloading. */
export function loadPieceNet(onProgress = () => {}) {
  netPromise ||= (async () => {
    const ort = await getOrt();
    const got = { occ: 0, pcs: 0 };
    const total = MODEL_BYTES.occ + MODEL_BYTES.pcs;
    const report = () => onProgress(Math.min(1, (got.occ + got.pcs) / total));
    const [occBuf, pcsBuf] = await Promise.all(['occ', 'pcs'].map((k) => fetchModel(MODEL_URLS[k], (b) => { got[k] = b; report(); })));
    const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    const occ = await ort.InferenceSession.create(occBuf, opts);
    const pcs = await ort.InferenceSession.create(pcsBuf, opts);
    return { ort, occ, pcs };
  })().catch((e) => { netPromise = null; throw e; });
  return netPromise;
}

/** chesscog's corner order: top-left, top-right, bottom-right, bottom-left (by image position). */
function sortCorners(pts) {
  const p = [...pts].sort((a, b) => a[1] - b[1]);
  const top = p.slice(0, 2).sort((a, b) => a[0] - b[0]);
  const bottom = p.slice(2).sort((a, b) => b[0] - a[0]);
  return [...top, ...bottom];
}

function bilinearRGB(img, x, y, out) {
  const { data, w, h } = img;
  if (x < 0 || y < 0 || x > w - 1 || y > h - 1) { out[0] = out[1] = out[2] = 0; return; }
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0, fy = y - y0;
  const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4, i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
  for (let c = 0; c < 3; c++) {
    const a = data[i00 + c] + (data[i10 + c] - data[i00 + c]) * fx;
    const b = data[i01 + c] + (data[i11 + c] - data[i01 + c]) * fx;
    out[c] = a + (b - a) * fy;
  }
}

function put(t, base, plane, idx, rgb) {
  for (let c = 0; c < 3; c++) t[base + c * plane + idx] = (rgb[c] / 255 - MEAN[c]) / STD[c];
}

const softmax = (a) => { const m = Math.max(...a); const e = a.map((v) => Math.exp(v - m)); const s = e.reduce((x, y) => x + y, 0); return e.map((v) => v / s); };
const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * Recognise every square of the photo. img: {data,w,h} RGBA, ideally ~1200 px
 * wide; corners: normalised, any order. Returns per warped cell
 * { row, col, occupied, pOcc, piece, pPiece, luma } (row 0 = far side).
 */
export async function recognizeCells(img, corners, { onProgress = () => {} } = {}) {
  const net = await loadPieceNet();
  const { ort } = net;
  const src = sortCorners(corners.map(([x, y]) => [x * img.w, y * img.h]));
  const rgb = [0, 0, 0];

  // 1. occupancy: 64 crops of 100x100 = square + half a square margin
  const Hocc = solveHomography([[S, S], [B + S, S], [B + S, B + S], [S, B + S]], src);
  const plane = 100 * 100;
  const occT = new Float32Array(64 * 3 * plane);
  const cells = [];
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
    const k = row * 8 + col, base = k * 3 * plane;
    const x0 = Math.trunc(S * (col + 0.5)), y0 = Math.trunc(S * (row + 0.5));
    let luma = 0, ln = 0;
    for (let v = 0; v < 100; v++) for (let u = 0; u < 100; u++) {
      const [sx, sy] = applyH(Hocc, x0 + u, y0 + v);
      bilinearRGB(img, sx, sy, rgb);
      put(occT, base, plane, v * 100 + u, rgb);
      if (u >= 35 && u < 65 && v >= 35 && v < 65 && ((u ^ v) & 3) === 0) { luma += 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]; ln++; }
    }
    cells.push({ row, col, luma: luma / ln });
  }
  onProgress(0.05);
  await tick();
  const occOut = (await net.occ.run({ input: new ort.Tensor('float32', occT, [64, 3, 100, 100]) })).logits.data;
  cells.forEach((c, k) => {
    c.pOcc = softmax([occOut[k * 2], occOut[k * 2 + 1]])[1];
    c.occupied = c.pOcc > 0.5;
  });
  onProgress(0.15);

  // 2. pieces: chesscog's tall crop, flipped on the left half, padded into
  //    100x200 and stretched to 299x299
  const M = 200, OW = 2 * S, OH = 4 * S, N = 299, P = N * N;
  const Hp = solveHomography([[M, M], [B + M, M], [B + M, B + M], [M, B + M]], src);
  const todo = cells.filter((c) => c.occupied);
  const BATCH = 4;
  for (let s = 0; s < todo.length; s += BATCH) {
    const batch = todo.slice(s, s + BATCH);
    const t = new Float32Array(batch.length * 3 * P);
    batch.forEach(({ row, col }, bi) => {
      const hi = 1 + 2 * ((7 - row) / 7);
      const li = col >= 4 ? 0 : 0.25 + 0.75 * ((3 - col) / 3);
      const ri = col < 4 ? 0 : 0.25 + 0.75 * ((col - 4) / 3);
      const x1 = Math.trunc(M + S * (col - li)), x2 = Math.trunc(M + S * (col + 1 + ri));
      const y1 = Math.trunc(M + S * (row - hi)), y2 = Math.trunc(M + S * (row + 1));
      const width = x2 - x1, height = y2 - y1, top = OH - height;
      const base = bi * 3 * P;
      for (let V = 0; V < N; V++) {
        const ry = (V + 0.5) * (OH / N) - 0.5;
        for (let U = 0; U < N; U++) {
          const rx = (U + 0.5) * (OW / N) - 0.5;
          if (ry < top - 0.5 || rx > width - 0.5) { rgb[0] = rgb[1] = rgb[2] = 0; }
          else {
            const cx = col < 4 ? width - 1 - rx : rx;
            const [sx, sy] = applyH(Hp, x1 + cx, y1 + (ry - top));
            bilinearRGB(img, sx, sy, rgb);
          }
          put(t, base, P, V * N + U, rgb);
        }
      }
    });
    const out = (await net.pcs.run({ input: new ort.Tensor('float32', t, [batch.length, 3, N, N]) })).logits.data;
    batch.forEach((c, bi) => {
      const p = softmax(Array.from(out.slice(bi * 12, bi * 12 + 12)));
      let best = 0;
      for (let j = 1; j < 12; j++) if (p[j] > p[best]) best = j;
      c.piece = PIECES[best];
      c.pPiece = p[best];
    });
    onProgress(0.15 + 0.85 * Math.min(1, (s + BATCH) / Math.max(1, todo.length)));
    await tick();
  }
  cells.hp = Hp;
  return cells;
}

/** Map the warped cells onto board squares for one rotation (which corner is a1). */
export function cellsToBoard(cells, corners, rotation, w, h) {
  const toBoard = invertH(boardHomography(corners, rotation, w, h));
  const board = Array.from({ length: 8 }, () => new Array(8).fill(null));   // chess.js layout: [0] = rank 8
  const meta = [];
  for (const c of cells) {
    const [px, py] = applyH(cells.hp, 200 + S * (c.col + 0.5), 200 + S * (c.row + 0.5));
    const [bx, by] = applyH(toBoard, px, py);
    const f = Math.min(7, Math.max(0, Math.floor(bx))), r = Math.min(7, Math.max(0, Math.floor(by)));
    meta.push({ f, r, cell: c });
    if (c.occupied && c.piece) board[7 - r][f] = { color: c.piece === c.piece.toUpperCase() ? 'w' : 'b', type: c.piece.toLowerCase() };
  }
  return { board, meta };
}

/**
 * Pick which corner is a1: a1 is a dark square, pawns never stand on the
 * first or last rank, and each side's pieces usually sit on its own half.
 */
export function chooseRotation(cells, corners, w, h, preferred = 0) {
  let best = null;
  for (let rot = 0; rot < 4; rot++) {
    const { board, meta } = cellsToBoard(cells, corners, rot, w, h);
    let score = rot === preferred ? 0.5 : 0;
    const dark = [], light = [];
    for (const m of meta) if (!m.cell.occupied) ((m.f + m.r) & 1 ? light : dark).push(m.cell.luma);
    if (dark.length > 3 && light.length > 3) {
      const d = dark.reduce((a, b) => a + b, 0) / dark.length, l = light.reduce((a, b) => a + b, 0) / light.length;
      score += Math.max(-4, Math.min(4, (l - d) / 6));
    }
    let wr = 0, wn = 0, br = 0, bn = 0;
    board.forEach((row, i) => row.forEach((p) => {
      if (!p) return;
      const rank = 7 - i;
      if (p.type === 'p' && (rank === 0 || rank === 7)) score -= 3;
      if (p.color === 'w') { wr += rank; wn++; } else { br += rank; bn++; }
    }));
    if (wn && bn) score += Math.max(-2, Math.min(2, (br / bn - wr / wn) / 2));
    if (!best || score > best.score) best = { rot, score, board };
  }
  return best;
}

/* ------------------------------------------------------------------------
 * Flat boards on a screen (a screenshot, or a photo of a monitor).
 * A small CNN of our own, trained on 38 open piece sets from lichess drawn
 * on many board themes with highlights, move dots, coordinates, moiré,
 * glare, blur and JPEG. Input: one square, 40x40, centred on the square.
 * ---------------------------------------------------------------------- */
const SCREEN_URL = new URL('../models/screen.onnx?v=2', import.meta.url).href;
const SCREEN_CLASSES = [null, 'P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k'];
let screenPromise = null;

export function loadScreenNet() {
  screenPromise ||= (async () => {
    const ort = await getOrt();
    const buf = await fetchModel(SCREEN_URL, () => {});
    return { ort, net: await ort.InferenceSession.create(buf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' }) };
  })().catch((e) => { screenPromise = null; throw e; });
  return screenPromise;
}

/**
 * Same output as recognizeCells, for a flat on-screen board.
 * Also returns cells.confidence: how sure the network is overall (0..1).
 */
export async function recognizeScreenCells(img, corners) {
  const { ort, net } = await loadScreenNet();
  const src = sortCorners(corners.map(([x, y]) => [x * img.w, y * img.h]));
  const M = 200;
  const Hp = solveHomography([[M, M], [B + M, M], [B + M, B + M], [M, B + M]], src);
  const N = 40, plane = N * N;
  // a square in the photo can be much bigger than 40 px: average several
  // samples per output pixel, as the training data was downscaled with area filtering
  const side = Math.hypot(src[1][0] - src[0][0], src[1][1] - src[0][1]) / 8;
  const k = Math.max(1, Math.min(4, Math.round(side / N)));
  const t = new Float32Array(64 * 3 * plane);
  const rgb = [0, 0, 0], acc = [0, 0, 0];
  const cells = [];
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
    const ci = row * 8 + col, base = ci * 3 * plane;
    let luma = 0, ln = 0;
    for (let v = 0; v < N; v++) for (let u = 0; u < N; u++) {
      acc[0] = acc[1] = acc[2] = 0;
      for (let sy = 0; sy < k; sy++) for (let sx = 0; sx < k; sx++) {
        const wx = M + S * col + ((u + (sx + 0.5) / k) * S) / N;
        const wy = M + S * row + ((v + (sy + 0.5) / k) * S) / N;
        const [px, py] = applyH(Hp, wx, wy);
        bilinearRGB(img, px, py, rgb);
        acc[0] += rgb[0]; acc[1] += rgb[1]; acc[2] += rgb[2];
      }
      const idx = v * N + u;
      for (let c = 0; c < 3; c++) t[base + c * plane + idx] = (acc[c] / (k * k) / 255 - 0.5) / 0.25;
      if (u >= 14 && u < 26 && v >= 14 && v < 26) { luma += (0.299 * acc[0] + 0.587 * acc[1] + 0.114 * acc[2]) / (k * k); ln++; }
    }
    cells.push({ row, col, luma: luma / ln });
  }
  const out = (await net.run({ input: new ort.Tensor('float32', t, [64, 3, N, N]) })).logits.data;
  let confSum = 0;
  cells.forEach((c, i) => {
    const p = softmax(Array.from(out.slice(i * 13, i * 13 + 13)));
    let best = 0;
    for (let j = 1; j < 13; j++) if (p[j] > p[best]) best = j;
    c.probs = p;
    c.pOcc = 1 - p[0];
    c.occupied = best !== 0;
    c.piece = SCREEN_CLASSES[best];
    c.pPiece = p[best];
    confSum += p[best];
  });
  cells.hp = Hp;
  cells.confidence = confSum / 64;
  return cells;
}
