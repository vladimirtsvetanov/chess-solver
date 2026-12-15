// Software renderer for tests: a board in perspective with upright "pieces"
// (light or dark blobs that rise toward the top of the image), plus noise.

import { applyH, invertH, solveHomography } from '../js/geometry.js';

export function makeScene({ w = 640, h = 480, corners = [[110, 440], [540, 430], [470, 70], [170, 80]], height = 1 } = {}) {
  const Hb = solveHomography([[0, 0], [8, 0], [8, 8], [0, 8]], corners);
  return { w, h, Hb, Hi: invertH(Hb), height };
}

let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

/** board: chess.js board() array. Returns { data, w, h }. */
export function render(scene, board, { noise = 4, brightness = 0, hand = null } = {}) {
  const { w, h, Hb, Hi } = scene;
  scene.height ??= 1;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [u, v] = applyH(Hi, x + 0.5, y + 0.5);
      let c;
      if (u >= 0 && u < 8 && v >= 0 && v < 8) c = (Math.floor(u) + Math.floor(v)) % 2 ? [226, 207, 163] : [154, 106, 67];
      else if (u > -0.5 && u < 8.5 && v > -0.5 && v < 8.5) c = [74, 47, 29];
      else c = [70, 64, 58];
      const i = (y * w + x) * 4;
      data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255;
    }
  }
  // pieces, back to front
  const pieces = [];
  if (board) for (let row = 0; row < 8; row++) for (let f = 0; f < 8; f++) {
    const p = board[row][f];
    if (p) pieces.push({ u: f + 0.5, v: 8 - row - 0.5, p });
  }
  const proj = pieces.map((it) => ({ ...it, xy: applyH(Hb, it.u, it.v) })).sort((a, b) => a.xy[1] - b.xy[1]);
  for (const it of proj) {
    const [px, py] = it.xy;
    const q = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]].map(([du, dv]) => applyH(Hb, it.u + du, it.v + dv));
    let area = 0;
    for (let k = 0; k < 4; k++) area += q[k][0] * q[(k + 1) % 4][1] - q[(k + 1) % 4][0] * q[k][1];
    const s = Math.sqrt(Math.abs(area) / 2);
    const tall = { k: 1.4, q: 1.3, r: 0.95, b: 1.15, n: 1.05, p: 0.8 }[it.p.type] * scene.height;
    const col = it.p.color === 'w' ? [240, 236, 225] : [35, 30, 28];
    const outline = it.p.color === 'w' ? [150, 140, 120] : [90, 80, 70];
    const rw = s * 0.34, top = py - s * tall, bottom = py + s * 0.18;
    for (let y = Math.max(0, Math.floor(top)); y < Math.min(h, Math.ceil(bottom)); y++) {
      const t = (y - top) / (bottom - top);
      const half = rw * (0.45 + 0.55 * t);          // wider base
      for (let x = Math.max(0, Math.floor(px - half)); x < Math.min(w, Math.ceil(px + half)); x++) {
        const edge = Math.abs(x - px) > half - 2;
        const c = edge ? outline : col;
        const shade = 1 - 0.25 * ((x - px) / half);
        const i = (y * w + x) * 4;
        data[i] = c[0] * shade; data[i + 1] = c[1] * shade; data[i + 2] = c[2] * shade;
      }
    }
  }
  if (hand) {
    const [hx, hy] = applyH(Hb, hand[0], hand[1]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const inArm = Math.abs(x - hx) < 30 && y > hy;
      if (Math.hypot(x - hx, y - hy) < 45 || inArm) {
        const i = (y * w + x) * 4;
        data[i] = 215; data[i + 1] = 168; data[i + 2] = 140;
      }
    }
  }
  if (noise || brightness) {
    for (let i = 0; i < data.length; i += 4) {
      const n = (rand() - 0.5) * 2 * noise + brightness;
      data[i] += n; data[i + 1] += n; data[i + 2] += n;
    }
  }
  return { data, w, h };
}
