// Photo mode: read a single photo of the board against the last known
// position. Within the photo, the squares whose content we already know
// teach us what "empty", "white piece" and "black piece" look like on light
// and dark squares (in this light, from this angle). Then every legal
// continuation of 0, 1 or 2 plies is scored by how well its piece colours
// fit the photo. The camera may move between photos.

import { Chess } from '../vendor/chess.js';
import { boardHomography } from './geometry.js';
import { sampleBoard, medianDescriptor, distanceToModel, squareDiff, diffStats } from './vision.js';

const EMPTY = 0, WHITE = 1, BLACK = 2;
const parity = (s) => ((s >> 3) + (s & 7)) & 1;

function codesOf(board) {
  const out = new Array(64);
  for (let s = 0; s < 64; s++) { const p = board[7 - (s >> 3)][s & 7]; out[s] = p ? p.color + p.type : ''; }
  return out;
}

export function labelsOf(board) {
  const lab = new Int8Array(64);
  for (let s = 0; s < 64; s++) {
    const p = board[7 - (s >> 3)][s & 7];
    lab[s] = p ? (p.color === 'w' ? WHITE : BLACK) : EMPTY;
  }
  return lab;
}

/** dist[s*3 + c]: how far square s looks from class c, using models learnt from `labels`. */
export function classDistances(desc, labels) {
  const groups = [[[], []], [[], []], [[], []]];
  for (let s = 0; s < 64; s++) groups[labels[s]][parity(s)].push(s);
  const models = groups.map((byPar) => byPar.map((g) => (g.length ? medianDescriptor(desc, g) : null)));
  for (let c = 0; c < 3; c++) for (let p = 0; p < 2; p++) {
    if (!models[c][p]) models[c][p] = models[c][1 - p];   // e.g. no white piece on a light square
  }
  const dist = new Float32Array(64 * 3);
  for (let s = 0; s < 64; s++) {
    for (let c = 0; c < 3; c++) {
      const m = models[c][parity(s)];
      dist[s * 3 + c] = m ? distanceToModel(desc, s, m) : 200;
    }
  }
  // per-photo scale, so photos of different contrast score alike
  let spread = 0;
  for (let s = 0; s < 64; s++) {
    const d = [dist[s * 3], dist[s * 3 + 1], dist[s * 3 + 2]].sort((a, b) => a - b);
    spread += d[1] - d[0];
  }
  // absolute anchor: white pieces are lighter than black ones
  const lum = (m) => { if (!m) return null; let v = 0; for (let k = 0; k < m.length; k += 3) v += 0.299 * m[k] + 0.587 * m[k + 1] + 0.114 * m[k + 2]; return v / (m.length / 3); };
  const lw = [lum(models[WHITE][0]), lum(models[WHITE][1])].filter((v) => v !== null);
  const lb = [lum(models[BLACK][0]), lum(models[BLACK][1])].filter((v) => v !== null);
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const colourOk = !lw.length || !lb.length || avg(lw) > avg(lb);
  return { dist, scale: Math.max(spread / 64, 1), colourOk };
}

function cost(dist, labels) {
  let c = 0;
  for (let s = 0; s < 64; s++) c += dist[s * 3 + labels[s]];
  return c;
}

/** Legal continuations of 0, 1 and 2 plies, one per resulting placement. */
export function continuations(fen) {
  const g = new Chess(fen);
  const out = [{ moves: [], fen: g.fen(), labels: labelsOf(g.board()), codes: codesOf(g.board()) }];
  const seen = new Set([g.fen().split(' ')[0]]);
  const add = (moves) => {
    const key = g.fen().split(' ')[0];
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ moves, fen: g.fen(), labels: labelsOf(g.board()), codes: codesOf(g.board()) });
  };
  if (g.isGameOver()) return out;
  for (const m1 of g.moves({ verbose: true })) {
    if (m1.promotion && m1.promotion !== 'q') continue;
    g.move(m1);
    add([m1.san]);
    if (!g.isGameOver()) {
      for (const m2 of g.moves({ verbose: true })) {
        if (m2.promotion && m2.promotion !== 'q') continue;
        g.move(m2);
        add([m1.san, m2.san]);
        g.undo();
      }
    }
    g.undo();
  }
  return out;
}

/**
 * Interpret a photo. img: RGBA {data,w,h}; corners: normalised CCW quad;
 * fen: last known position; rotation: last a1 corner or null if unknown.
 * Returns ranked interpretations [{ rotation, moves, fen, score }].
 */
/** 1 when the board sits where it did in the last photo, 0 once a corner moved >2.5% */
export function cameraStillness(a, b) {
  let best = Infinity;
  for (let k = 0; k < 4; k++) {
    let m = 0;
    for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i][0] - b[(i + k) % 4][0], a[i][1] - b[(i + k) % 4][1]));
    best = Math.min(best, m);
  }
  return Math.max(0, Math.min(1, (0.025 - best) / 0.015));
}

export function interpretPhoto(img, corners, fen, { rotation = null, userColor = 'w', prevDesc = null, prevCorners = null } = {}) {
  // the previous photo's look only helps if the camera didn't move between shots
  const still = prevDesc && prevCorners ? cameraStillness(corners, prevCorners) : 0;
  const prev = new Chess(fen);
  const prevLabels = labelsOf(prev.board());
  const prevCodes = codesOf(prev.board());
  const conts = continuations(fen);
  for (const c of conts) {
    c.changed = [];
    for (let s = 0; s < 64; s++) if (c.codes[s] !== prevCodes[s]) c.changed.push(s);
  }
  const descs = {};
  const rotations = rotation === null ? [0, 1, 2, 3] : [rotation, (rotation + 1) % 4, (rotation + 2) % 4, (rotation + 3) % 4];
  const results = [];
  for (const r of rotations) {
    const H = boardHomography(corners, r, img.w, img.h);
    if (!H) continue;
    const desc = sampleBoard(img, H);
    descs[r] = desc;
    // evidence 2: which squares look different from the previous photo
    // A real move changes a square by ~100+; if most pieces changed a lot
    // too (a wrong rotation, or the camera moved after all) ignore it.
    let D = null, T = 0, wDiff = 0;
    if (still > 0) {
      D = squareDiff(desc, prevDesc);
      const occ = [], emp = [];
      for (let s = 0; s < 64; s++) (prevLabels[s] ? occ : emp).push(D[s]);
      const so = diffStats(occ), se = diffStats(emp);
      wDiff = still * Math.max(0, Math.min(1, (40 - Math.max(so.med, se.med)) / 20));
      T = Math.max(8, so.med + 4 * so.mad, se.med + 4 * se.mad);
    }
    // learn the classes from the old position; refine once with the best guess
    let { dist, scale } = classDistances(desc, prevLabels);
    let best = null;
    for (const c of conts) { const v = cost(dist, c.labels); if (!best || v < best.v) best = { c, v }; }
    let colourOk;
    ({ dist, scale, colourOk } = classDistances(desc, best.c.labels));
    for (const c of conts) {
      let score = -cost(dist, c.labels) / scale;
      if (!colourOk) score -= 40;                             // "white" came out darker: wrong way round
      if (D && wDiff > 0) for (const sq of c.changed) score += wDiff * Math.max(-2, Math.min(2.5, Math.log(Math.max(D[sq], 0.5) / T)));
      score -= c.moves.length * 0.35;                         // prefer simpler stories
      const turn = c.fen.split(' ')[1];
      if (turn !== userColor) score -= 0.25;                  // usually you photograph on your turn
      if (rotation !== null && r !== rotation) score -= 1.5;  // the board rarely turns
      results.push({ rotation: r, moves: c.moves, fen: c.fen, score });
    }
  }
  results.sort((a, b) => b.score - a.score);
  // keep the best rotation per placement
  const uniq = [];
  const seen = new Set();
  for (const r of results) {
    const key = r.fen.split(' ')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(r);
    if (uniq.length >= 6) break;
  }
  const gap = uniq.length > 1 ? uniq[0].score - uniq[1].score : 99;
  return { ranked: uniq, confident: gap > 1.2, gap, descs };
}
