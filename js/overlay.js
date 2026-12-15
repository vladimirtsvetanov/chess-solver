// Augmented-reality layer drawn over the camera image: the board grid, the
// best move as an arrow lying flat on the real board (perspective-correct),
// highlighted squares, and draggable corner handles for calibration.

import { applyH, boardHomography, isConvexQuad, orderCCW } from './geometry.js';
import { sqIndex } from './tracker.js';

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class Overlay {
  constructor(canvas, { onCornersChange } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.corners = null;       // normalised, CCW
    this.rotation = 0;
    this.editing = false;
    this.showGrid = true;
    this.arrows = [];          // [{from,to,kind}]
    this.squares = [];         // [{sq, kind}]
    this.dragIdx = -1;
    this.onCornersChange = onCornersChange;
    this.bind();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const r = this.canvas.getBoundingClientRect();
    this.w = r.width; this.h = r.height;
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  get H() {
    if (!this.corners) return null;
    return boardHomography(this.corners, this.rotation, this.w, this.h);
  }

  bind() {
    const c = this.canvas;
    const pos = (e) => {
      const r = c.getBoundingClientRect();
      return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    };
    c.addEventListener('pointerdown', (e) => {
      if (!this.editing || !this.corners) return;
      const [x, y] = pos(e);
      let best = -1, bd = Infinity;
      this.corners.forEach(([cx, cy], i) => {
        const d = Math.hypot((cx - x) * this.w, (cy - y) * this.h);
        if (d < bd) { bd = d; best = i; }
      });
      if (bd < 48) {
        this.dragIdx = best;
        c.setPointerCapture(e.pointerId);
        e.preventDefault();
      }
    });
    c.addEventListener('pointermove', (e) => {
      if (this.dragIdx < 0) return;
      const [x, y] = pos(e);
      const next = this.corners.slice();
      next[this.dragIdx] = [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
      if (isConvexQuad(next)) { this.corners = next; this.draw(); }
    });
    const up = () => {
      if (this.dragIdx < 0) return;
      this.dragIdx = -1;
      // keep CCW order and the same a1 corner after dragging
      const a1 = this.corners[this.rotation];
      this.corners = orderCCW(this.corners);
      this.rotation = this.corners.indexOf(a1);
      this.onCornersChange?.(this.corners, this.rotation);
      this.draw();
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
  }

  quadOnBoard(H, pts) {
    return pts.map(([u, v]) => applyH(H, u, v));
  }

  draw() {
    const { ctx } = this;
    ctx.clearRect(0, 0, this.w, this.h);
    const H = this.H;
    if (!H) return;

    if (this.showGrid || this.editing) {
      ctx.save();
      ctx.lineWidth = this.editing ? 1.5 : 1;
      ctx.strokeStyle = this.editing ? 'rgba(212,167,58,0.9)' : 'rgba(234,230,220,0.35)';
      ctx.beginPath();
      for (let k = 0; k <= 8; k++) {
        const [x1, y1] = applyH(H, k, 0), [x2, y2] = applyH(H, k, 8);
        ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
        const [x3, y3] = applyH(H, 0, k), [x4, y4] = applyH(H, 8, k);
        ctx.moveTo(x3, y3); ctx.lineTo(x4, y4);
      }
      ctx.stroke();
      ctx.restore();
    }

    for (const s of this.squares) {
      const i = sqIndex(s.sq), f = i & 7, r = i >> 3;
      const q = this.quadOnBoard(H, [[f, r], [f + 1, r], [f + 1, r + 1], [f, r + 1]]);
      ctx.beginPath();
      q.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      if (s.kind === 'alert') { ctx.fillStyle = 'rgba(217,84,63,0.35)'; ctx.strokeStyle = 'rgba(217,84,63,0.95)'; }
      else if (s.kind === 'from') { ctx.fillStyle = 'rgba(212,167,58,0.22)'; ctx.strokeStyle = 'rgba(212,167,58,0.9)'; }
      else if (s.kind === 'to') { ctx.fillStyle = 'rgba(212,167,58,0.38)'; ctx.strokeStyle = 'rgba(212,167,58,1)'; }
      else { ctx.fillStyle = 'rgba(234,230,220,0.18)'; ctx.strokeStyle = 'rgba(234,230,220,0.5)'; }
      ctx.lineWidth = 2;
      ctx.fill(); ctx.stroke();
    }

    for (const a of [...this.arrows].reverse()) this.drawArrow(H, a);

    if (this.editing) this.drawHandles(H);
    else this.drawCornerLabel(H);
  }

  /** Arrow built in board space, then projected: it lies flat on the board. */
  drawArrow(H, a) {
    const fi = sqIndex(a.from), ti = sqIndex(a.to);
    const x1 = (fi & 7) + 0.5, y1 = (fi >> 3) + 0.5, x2 = (ti & 7) + 0.5, y2 = (ti >> 3) + 0.5;
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
    const ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
    const best = a.kind === 'best';
    const w = best ? 0.13 : 0.08, hw = best ? 0.3 : 0.2, hl = best ? 0.42 : 0.3;
    const sx = x1 + ux * 0.12, sy = y1 + uy * 0.12;
    const ex = x2 - ux * 0.08, ey = y2 - uy * 0.08;
    const bx = ex - ux * hl, by = ey - uy * hl;
    const poly = [
      [sx + nx * w, sy + ny * w], [bx + nx * w, by + ny * w], [bx + nx * hw, by + ny * hw],
      [ex, ey],
      [bx - nx * hw, by - ny * hw], [bx - nx * w, by - ny * w], [sx - nx * w, sy - ny * w],
    ].map(([u, v]) => applyH(H, u, v));
    const { ctx } = this;
    ctx.save();
    ctx.beginPath();
    poly.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 10;
    ctx.fillStyle = best ? css('--arrow-best') || '#d4a73a' : 'rgba(234,230,220,0.55)';
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = best ? 2.5 : 1.5;
    ctx.strokeStyle = 'rgba(16,28,24,0.85)';
    ctx.stroke();
    // origin ring
    const ring = [];
    for (let k = 0; k < 24; k++) {
      const t = (k / 24) * Math.PI * 2;
      ring.push(applyH(H, x1 + Math.cos(t) * 0.36, y1 + Math.sin(t) * 0.36));
    }
    ctx.beginPath();
    ring.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.lineWidth = best ? 3 : 2;
    ctx.strokeStyle = best ? css('--arrow-best') || '#d4a73a' : 'rgba(234,230,220,0.55)';
    ctx.stroke();
    ctx.restore();
  }

  drawHandles(H) {
    const { ctx } = this;
    const names = ['a1', 'h1', 'h8', 'a8'];
    this.corners.forEach(([nx, ny], i) => {
      const x = nx * this.w, y = ny * this.h;
      const label = names[(i - this.rotation + 4) % 4];
      ctx.beginPath();
      ctx.arc(x, y, 16, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(18,48,42,0.75)';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#d4a73a';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fillStyle = '#d4a73a';
      ctx.fill();
      ctx.font = '600 13px "Golos Text", system-ui, sans-serif';
      ctx.fillStyle = '#eae6dc';
      ctx.textAlign = 'center';
      ctx.fillText(label, x, y - 24);
    });
    void H;
  }

  drawCornerLabel(H) {
    const [x, y] = applyH(H, 0.5, 0.5);
    const { ctx } = this;
    ctx.save();
    ctx.font = '600 12px "Golos Text", system-ui, sans-serif';
    ctx.fillStyle = 'rgba(234,230,220,0.85)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.8)';
    ctx.shadowBlur = 4;
    ctx.fillText('a1', x, y);
    ctx.restore();
  }
}
