// Move tracker: watches the 64 square descriptors over time, waits until the
// board is still, and explains the change since the last known position as
// the single legal move (or pair of moves) that fits it best. Knowing the
// game state means we never have to recognise piece types from pixels:
// a change of squares e2+e4 can only be the pawn move e2-e4.

import { Chess } from '../vendor/chess.js';
import { squareDiff, diffStats, medianDescriptor, distanceToModel } from './vision.js';
import { applyH, invertH } from './geometry.js';

/** Board-space direction that points "up" in the image at the board centre. */
export function awayDirection(H) {
  const Hinv = invertH(H);
  if (!Hinv) return [0, 1];
  const [cx, cy] = applyH(H, 4, 4);
  const [x2] = applyH(H, 5, 4);
  const step = Math.max(2, Math.abs(x2 - cx) * 0.3);
  const [u, v] = applyH(Hinv, cx, cy - step);
  return [u - 4, v - 4];
}

export const SENSITIVITY = { low: 18, normal: 13, high: 9 };
const MOTION_ABS = 7;
const STABLE_MS = 550;
const MISMATCH_MS = 2500;

export const sqIndex = (name) => (name.charCodeAt(1) - 49) * 8 + (name.charCodeAt(0) - 97);
export const sqName = (i) => String.fromCharCode(97 + (i & 7)) + String.fromCharCode(49 + (i >> 3));

/** Squares whose content changes when move m (chess.js verbose move) is played. */
export function involvedSquares(m) {
  const set = [sqIndex(m.from), sqIndex(m.to)];
  if (m.flags.includes('e')) set.push(sqIndex(m.to[0] + m.from[1]));
  if (m.flags.includes('k')) set.push(sqIndex('h' + m.from[1]), sqIndex('f' + m.from[1]));
  if (m.flags.includes('q')) set.push(sqIndex('a' + m.from[1]), sqIndex('d' + m.from[1]));
  return set;
}

function boardDiff(b0, b1) {
  const out = [];
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const p = b0[7 - r][f], q = b1[7 - r][f];
    const same = (!p && !q) || (p && q && p.type === q.type && p.color === q.color);
    if (!same) out.push(r * 8 + f);
  }
  return out;
}

export class MoveTracker {
  /** @param {() => Chess} getGame returns the live game */
  constructor(getGame, handlers = {}) {
    this.getGame = getGame;
    this.on = handlers;
    this.sensitivity = 'normal';
    this.away = [0, 1];
    this.reset();
  }

  /** Forget the reference image; the next still frame becomes the baseline. */
  reset() {
    this.prev = null;
    this.ref = null;
    this.stableSince = null;
    this.mismatchSince = null;
    this.lastKey = '';
    this.lastBlend = 0;
    this.state = 'waiting';
    this.changed = [];
    this.moving = [];
  }

  rebaseline() { this.ref = null; this.mismatchSince = null; this.lastKey = ''; }

  /** Board-space direction in which tall pieces lean in the image. */
  setAwayDirection(dx, dy) {
    const n = Math.max(Math.abs(dx), Math.abs(dy)) || 1;
    const ax = dx / n, ay = dy / n;
    // dominant direction only (diagonal when the camera sits at a corner)
    this.away = [Math.abs(ax) > 0.45 ? Math.sign(ax) : 0, Math.abs(ay) > 0.45 ? Math.sign(ay) : 0];
  }

  setState(state, extra = {}) {
    const changed = state !== this.state;
    this.state = state;
    if (changed || extra.force) this.on.status?.(state, extra);
  }

  process(desc, now = performance.now()) {
    if (!this.prev) { this.prev = desc.slice(); return; }
    const motion = squareDiff(desc, this.prev);
    this.prev.set(desc);
    const ms = diffStats(motion);
    const mthr = Math.max(MOTION_ABS, ms.med * 4 + 3);
    this.moving = [];
    for (let s = 0; s < 64; s++) if (motion[s] > mthr) this.moving.push(s);
    if (this.moving.length) {
      this.stableSince = null;
      this.setState('moving');
      return;
    }
    if (this.stableSince === null) this.stableSince = now;
    if (now - this.stableSince < STABLE_MS) return;

    if (!this.ref) {
      this.ref = desc.slice();
      this.changed = [];
      this.setState('watching', { force: true, baseline: true });
      return;
    }

    const D = squareDiff(desc, this.ref);
    const st = diffStats(D);
    const T = Math.max(SENSITIVITY[this.sensitivity] ?? 13, st.med + 6 * st.mad);
    this.lastDiff = { D, T };
    const changed = [];
    for (let s = 0; s < 64; s++) if (D[s] > T) changed.push(s);
    this.changed = changed;

    if (!changed.length) {
      this.mismatchSince = null;
      this.lastKey = '';
      if (now - this.lastBlend > 1000) {          // follow slow lighting drift
        for (let k = 0; k < desc.length; k++) this.ref[k] = this.ref[k] * 0.85 + desc[k] * 0.15;
        this.lastBlend = now;
      }
      this.setState('watching');
      return;
    }

    const key = changed.join(',');
    if (key === this.lastKey) { this.checkMismatch(now, changed); return; }
    this.lastKey = key;

    if (changed.length > 12) { this.setState('obstructed'); return; }

    const result = this.match(D, T, changed, desc);
    if (result && result.moves) {
      this.ref = desc.slice();
      this.mismatchSince = null;
      this.lastKey = '';
      this.changed = [];
      this.on.moves?.(result.moves, result);
      this.setState('watching', { force: true });
      return;
    }
    if (result && result.ambiguous) this.setState('ambiguous', { force: true, candidates: result.ambiguous });
    this.checkMismatch(now, changed);
  }

  checkMismatch(now, changed) {
    if (this.mismatchSince === null) this.mismatchSince = now;
    if (now - this.mismatchSince > MISMATCH_MS && this.state !== 'mismatch') {
      this.setState('mismatch', { force: true, squares: changed });
    }
  }

  /**
   * Squares allowed to change as a side effect of changes in C. Tall pieces
   * lean away from the camera, so the squares right behind a changed square
   * may change a lot; squares beside it only a little; the square in front
   * of it not at all. Returns Map square → kind ('behind' | 'side').
   */
  tolerated(C) {
    const tol = new Map();
    const [ax, ay] = this.away;
    const px = -ay, py = ax;     // perpendicular
    const add = (f, r, kind) => {
      if (f < 0 || f > 7 || r < 0 || r > 7) return;
      const s = r * 8 + f;
      if (kind === 'behind' || !tol.has(s)) tol.set(s, kind);
    };
    for (const s of C) {
      const f = s & 7, r = s >> 3;
      if (ax === 0 && ay === 0) {
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) add(f + dx, r + dy, 'side');
        continue;
      }
      add(f + ax, r + ay, 'behind');
      add(f + 2 * ax, r + 2 * ay, 'behind');
      add(f + ax + px, r + ay + py, 'side');
      add(f + ax - px, r + ay - py, 'side');
      add(f + px, r + py, 'side');
      add(f - px, r - py, 'side');
    }
    return tol;
  }

  /** Does the set of squares C explain the observed change? Returns a score or null. */
  explain(C, D, T, changed, after) {
    let strong = 0, score = 0, minC = Infinity;
    for (const c of C) {
      if (D[c] < 0.7 * T) return null;
      if (D[c] >= T) strong++;
      minC = Math.min(minC, D[c]);
      score += Math.log(Math.max(D[c], 1) / T);
    }
    if (strong < 1) return null;
    const inC = new Set(C), tol = this.tolerated(C);
    for (const s of changed) {
      if (inC.has(s)) continue;
      const kind = tol.get(s);
      if (!kind) return null;
      if (kind === 'side' && D[s] > 0.6 * minC) return null;
      score -= (kind === 'behind' ? 0.15 : 0.6) * Math.log(D[s] / T + 1);
    }
    // Second opinion: does each square now look occupied / empty as the move says?
    if (after && this.occ) {
      for (const c of C) {
        const ev = this.occ.evidence[c];
        if (ev === null) continue;
        if (after[c]) score += 0.7 * Math.min(1.5, Math.max(-2, ev));
        else if (this.clearInFront(c, after)) score -= 0.7 * Math.min(2, Math.max(-1.5, ev));
      }
    }
    return score;
  }

  /** No piece stands in front of square s (so nothing leans over it). */
  clearInFront(s, occupied) {
    const [ax, ay] = this.away;
    const f = s & 7, r = s >> 3;
    for (const k of [1, 2]) {
      const ff = f - k * ax, rr = r - k * ay;
      if (ff >= 0 && ff < 8 && rr >= 0 && rr < 8 && occupied[rr * 8 + ff]) return false;
    }
    return true;
  }

  /** Build an "empty square" model from squares known to be empty and clear. */
  buildOccupancyModel(desc, occupied, changed) {
    const ch = new Set(changed);
    const groups = [[], []];
    for (let s = 0; s < 64; s++) {
      if (occupied[s] || ch.has(s) || !this.clearInFront(s, occupied)) continue;
      groups[((s >> 3) + (s & 7)) & 1].push(s);
    }
    const models = groups.map((g) => (g.length >= 3 ? medianDescriptor(desc, g) : null));
    const te = groups.map((g, p) => {
      if (!models[p]) return 0;
      const ds = g.map((s) => distanceToModel(desc, s, models[p])).sort((a, b) => a - b);
      return Math.max(10, 3 * ds[ds.length >> 1] + 4);
    });
    const evidence = new Array(64).fill(null);
    for (let s = 0; s < 64; s++) {
      const p = ((s >> 3) + (s & 7)) & 1;
      if (models[p]) evidence[s] = Math.log(Math.max(distanceToModel(desc, s, models[p]), 0.5) / te[p]);
    }
    return { evidence };
  }

  match(D, T, changed, desc) {
    const game = this.getGame();
    if (game.isGameOver()) return null;
    const board = game.board();
    const occupied = new Array(64).fill(false);
    for (let s = 0; s < 64; s++) occupied[s] = !!board[7 - (s >> 3)][s & 7];
    this.occ = desc ? this.buildOccupancyModel(desc, occupied, changed) : null;
    const single = [];
    const seen = new Set();
    for (const m of game.moves({ verbose: true })) {
      if (m.promotion && m.promotion !== 'q') continue;
      const key = m.from + m.to;
      if (seen.has(key)) continue;
      seen.add(key);
      const C = involvedSquares(m);
      const after = occupied.slice();
      after[C[0]] = false; after[C[1]] = true;
      if (m.flags.includes('e')) after[C[2]] = false;
      if (C.length === 4) { after[C[2]] = false; after[C[3]] = true; }
      const sc = this.explain(C, D, T, changed, after);
      if (sc !== null) single.push({ moves: [m], score: sc });
    }
    single.sort((a, b) => b.score - a.score);
    if (single.length === 1 || (single.length > 1 && single[0].score - single[1].score > 0.6)) {
      return { moves: single[0].moves.map(this.toInput), plies: 1 };
    }
    if (single.length > 1) return { ambiguous: single.slice(0, 3).map((c) => c.moves[0].san) };

    // Two plies (e.g. the camera missed the opponent's move).
    if (changed.length < 3 || changed.length > 9) return null;
    const g = new Chess(game.fen());
    const b0 = g.board();
    const pairs = [];
    for (const m1 of g.moves({ verbose: true })) {
      if (m1.promotion && m1.promotion !== 'q') continue;
      g.move(m1);
      for (const m2 of g.moves({ verbose: true })) {
        if (m2.promotion && m2.promotion !== 'q') continue;
        g.move(m2);
        const b2 = g.board();
        const C = boardDiff(b0, b2);
        g.undo();
        const after = new Array(64);
        for (let s = 0; s < 64; s++) after[s] = !!b2[7 - (s >> 3)][s & 7];
        const sc = C.length >= 2 ? this.explain(C, D, T, changed, after) : null;
        if (sc !== null) pairs.push({ moves: [m1, m2], score: sc - 0.5 });
      }
      g.undo();
    }
    pairs.sort((a, b) => b.score - a.score);
    if (pairs.length === 1 || (pairs.length > 1 && pairs[0].score - pairs[1].score > 1.0)) {
      return { moves: pairs[0].moves.map(this.toInput), plies: 2 };
    }
    return null;
  }

  toInput(m) {
    return { from: m.from, to: m.to, promotion: m.promotion, san: m.san };
  }
}
