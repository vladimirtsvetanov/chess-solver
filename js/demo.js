// Demo mode: a virtual camera. It renders a wooden board in perspective with
// upright pieces and a hand that moves them, and streams it like a webcam
// (canvas.captureStream). The real vision pipeline runs on it unchanged, so
// the whole site can be tried — and tested — without a camera.

import { Chess } from '../vendor/chess.js';
import { applyH, solveHomography } from './geometry.js';
import { PIECE_URL } from './board-view.js';

const W = 960, H = 720;
const SCRIPT = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Bb4+', 'Nc3', 'Nxe4',
  'O-O', 'Bxc3', 'd5', 'Bf6', 'Re1', 'Ne7', 'Rxe4', 'd6', 'Bg5', 'Bxg5', 'Nxg5', 'h6'];

const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
const lerp = (a, b, t) => a + (b - a) * t;

export class DemoCamera {
  constructor({ getUserMove, userColor } = {}) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = W; this.canvas.height = H;
    this.ctx = this.canvas.getContext('2d');
    this.game = new Chess();
    this.getUserMove = getUserMove;
    this.userColor = userColor || (() => 'w');
    this.images = {};
    this.anim = null;
    this.nextAt = 0;
    this.running = false;
    this.paused = false;
    // camera pose: board corners a1, h1, h8, a8 in the image
    this.Hb = solveHomography([[0, 0], [8, 0], [8, 8], [0, 8]], [[205, 655], [790, 640], [680, 168], [300, 178]]);
  }

  async start() {
    const types = ['k', 'q', 'r', 'b', 'n', 'p'];
    await Promise.all(['w', 'b'].flatMap((c) => types.map((t) => new Promise((res) => {
      const img = new Image();
      img.onload = res; img.onerror = res;
      img.src = PIECE_URL(c, t);
      this.images[c + t] = img;
    }))));
    this.running = true;
    this.nextAt = performance.now() + 3500;
    const loop = (now) => {
      if (!this.running) return;
      this.tick(now);
      this.draw(now);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
    // keep frames flowing when rAF is throttled
    this.timer = setInterval(() => { if (this.running) this.draw(performance.now()); }, 100);
    return this.canvas.captureStream(30);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    clearInterval(this.timer);
  }

  reset(fen) {
    this.game = fen ? new Chess(fen) : new Chess();
    this.anim = null;
    this.ghost = null;
    this.nextAt = performance.now() + 3000;
  }

  chooseMove() {
    const g = this.game;
    if (g.isGameOver()) return null;
    if (g.turn() === this.userColor()) {
      const uci = this.getUserMove?.(g.fen());
      if (uci === undefined) return null; // engine still thinking
      if (uci) {
        try { return new Chess(g.fen()).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' }); } catch { /* fall through */ }
      }
    }
    const ply = g.history().length;
    const scripted = SCRIPT[ply];
    if (scripted) { try { return new Chess(g.fen()).move(scripted); } catch { /* off script */ } }
    const moves = g.moves({ verbose: true });
    return moves.find((m) => m.captured) || moves[Math.floor(Math.random() * moves.length)];
  }

  tick(now) {
    if (this.paused || this.anim || now < this.nextAt) return;
    const m = this.chooseMove();
    if (!m) { this.nextAt = now + 500; return; }
    const carries = [{ from: m.from, to: m.to }];
    if (m.flags.includes('k')) carries.push({ from: 'h' + m.from[1], to: 'f' + m.from[1] });
    if (m.flags.includes('q')) carries.push({ from: 'a' + m.from[1], to: 'd' + m.from[1] });
    this.anim = { move: m, carries, idx: 0, t0: now, side: this.game.turn() };
  }

  sqCenter(sq) { return [sq.charCodeAt(0) - 97 + 0.5, +sq[1] - 0.5]; }

  /** Where the hand is and what it holds at time `now`. */
  handState(now) {
    const a = this.anim;
    if (!a) return null;
    const c = a.carries[a.idx];
    const t = (now - a.t0) / 1000;
    const enter = 0.7, carry = 0.8, leave = 0.6;
    const homeV = a.side === 'w' ? -3.5 : 11.5;
    const [fx, fy] = this.sqCenter(c.from), [tx, ty] = this.sqCenter(c.to);
    if (t < enter) { const k = ease(t / enter); return { u: lerp(fx, fx, k), v: lerp(homeV, fy, k), holding: false }; }
    if (t < enter + carry) { const k = ease((t - enter) / carry); return { u: lerp(fx, tx, k), v: lerp(fy, ty, k), holding: true, lift: Math.sin(k * Math.PI) * 0.6 }; }
    if (t < enter + carry + 0.05) {
      if (!c.done) {
        c.done = true;
        if (a.idx === 0) {
          this.game.move({ from: a.move.from, to: a.move.to, promotion: a.move.promotion });
          this.ghost = a.carries[1] || null; // castling rook is still on its old square
        } else {
          this.ghost = null;
        }
      }
      return { u: tx, v: ty, holding: false };
    }
    if (t < enter + carry + leave) { const k = ease((t - enter - carry) / leave); return { u: tx, v: lerp(ty, homeV, k), holding: false }; }
    if (a.idx < a.carries.length - 1) { a.idx++; a.t0 = now; return this.handState(now); }
    this.anim = null;
    this.nextAt = now + 2600;
    return null;
  }

  draw(now) {
    const ctx = this.ctx;
    const jitter = [Math.sin(now / 900) * 0.4, Math.cos(now / 1100) * 0.4];
    const P = (u, v) => { const [x, y] = applyH(this.Hb, u, v); return [x + jitter[0], y + jitter[1]]; };
    // table
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, '#3b3530'); bg.addColorStop(1, '#58504a');
    ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
    // board frame
    const quad = (pts, fill) => { ctx.beginPath(); pts.forEach(([u, v], i) => { const [x, y] = P(u, v); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); };
    quad([[-0.55, -0.55], [8.55, -0.55], [8.55, 8.55], [-0.55, 8.55]], '#4a2f1d');
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      quad([[f, r], [f + 1, r], [f + 1, r + 1], [f, r + 1]], (f + r) % 2 ? '#e2cfa3' : '#9a6a43');
    }
    // light gradient (lamp from the top-left)
    const lg = ctx.createRadialGradient(250, 120, 50, 250, 120, 900);
    lg.addColorStop(0, 'rgba(255,240,210,0.10)'); lg.addColorStop(1, 'rgba(0,0,0,0.18)');
    ctx.fillStyle = lg; ctx.fillRect(0, 0, W, H);

    const hand = this.handState(now);
    const carrying = hand && hand.holding ? this.anim.carries[this.anim.idx] : null;
    const pieces = [];
    const board = this.game.board();
    const ci = this.anim ? this.anim.idx : -1;
    for (let row = 0; row < 8; row++) for (let f = 0; f < 8; f++) {
      const p = board[row][f];
      if (!p) continue;
      const sq = String.fromCharCode(97 + f) + (8 - row);
      if (carrying && ci === 0 && sq === carrying.from) continue;      // in the hand
      if (this.ghost && sq === this.ghost.to) {
        if (carrying && ci > 0) continue;                              // rook in the hand
        const [gu, gv] = this.sqCenter(this.ghost.from);
        pieces.push({ u: gu, v: gv, p });
        continue;
      }
      pieces.push({ u: f + 0.5, v: 8 - row - 0.5, p });
    }
    if (carrying) {
      const piece = this.game.get(ci === 0 ? carrying.from : carrying.to);
      if (piece) pieces.push({ u: hand.u, v: hand.v, p: piece, lift: hand.lift });
    }
    pieces.sort((a, b) => P(a.u, a.v)[1] - P(b.u, b.v)[1]);
    for (const it of pieces) this.drawPiece(P, it);
    if (hand) this.drawHand(P, hand);
  }

  drawPiece(P, { u, v, p, lift = 0 }) {
    const img = this.images[p.color + p.type];
    if (!img) return;
    const [x, y] = P(u, v);
    const [xl, yl] = P(u - 0.5, v), [xr, yr] = P(u + 0.5, v);
    const s = Math.hypot(xr - xl, yr - yl);
    const tall = { k: 1.5, q: 1.4, r: 1.05, b: 1.25, n: 1.15, p: 0.95 }[p.type];
    const w = s * 0.92, h = s * tall;
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.beginPath(); ctx.ellipse(x + s * 0.06, y + s * 0.1, s * 0.36, s * 0.16, 0, 0, Math.PI * 2); ctx.fill();
    ctx.drawImage(img, x - w / 2, y + s * 0.18 - h - lift * s, w, h);
    ctx.restore();
  }

  drawHand(P, hand) {
    const ctx = this.ctx;
    const [x, y] = P(hand.u, hand.v + (this.anim?.side === 'w' ? -0.35 : 0.35));
    const [bx, by] = P(hand.u + 0.6, this.anim?.side === 'w' ? -6 : 14);
    const [xl] = P(hand.u - 0.5, hand.v), [xr] = P(hand.u + 0.5, hand.v);
    const s = Math.abs(xr - xl);
    ctx.save();
    ctx.strokeStyle = '#c99a7c';
    ctx.lineCap = 'round';
    ctx.lineWidth = s * 0.85;
    ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(x, y - s * 0.6); ctx.stroke();
    ctx.fillStyle = '#d8a98b';
    ctx.beginPath(); ctx.ellipse(x, y - s * 0.75, s * 0.55, s * 0.45, 0, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }
}
