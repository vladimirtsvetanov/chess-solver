// Digital twin of the physical board: an SVG board with pieces, arrows,
// highlights, click/drag move input and an edit mode for custom positions.

const NS = 'http://www.w3.org/2000/svg';
import { t } from './i18n.js';

const PIECE_URL = (color, type) => new URL(`../assets/pieces/${color}${type.toUpperCase()}.svg`, import.meta.url).href;
const FILES = 'abcdefgh';

function el(name, attrs = {}, parent) {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
}

export class BoardView {
  constructor(container, opts = {}) {
    this.opts = opts;
    this.orientation = 'w';
    this.board = null;           // chess.js board() array
    this.arrows = [];
    this.lastMove = null;
    this.check = null;
    this.marks = {};             // square → 'w' | 'b' (scan hints in edit mode)
    this.alerts = [];            // squares to flag (unrecognised change)
    this.selected = null;
    this.targets = [];
    this.mode = 'move';          // 'move' | 'edit' | 'locked'
    this.svg = el('svg', { viewBox: '0 0 800 800', class: 'board-svg', role: 'img', 'aria-label': t('a.boardLabel') });
    container.appendChild(this.svg);
    el('defs', {}, this.svg).innerHTML = `
      <marker id="ah-best" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="3.2" markerHeight="3.2" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="var(--arrow-best)"/></marker>
      <marker id="ah-alt" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="3.2" markerHeight="3.2" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="var(--arrow-alt)"/></marker>`;
    this.gSquares = el('g', {}, this.svg);
    this.gMarks = el('g', {}, this.svg);
    this.gPieces = el('g', {}, this.svg);
    this.gArrows = el('g', { 'pointer-events': 'none' }, this.svg);
    this.gDrag = el('g', { 'pointer-events': 'none' }, this.svg);
    this.bindPointer();
  }

  sqXY(sq) {
    const f = FILES.indexOf(sq[0]), r = +sq[1] - 1;
    return this.orientation === 'w' ? [f * 100, (7 - r) * 100] : [(7 - f) * 100, r * 100];
  }

  sqAt(x, y) {
    const c = Math.floor(x / 100), rr = Math.floor(y / 100);
    if (c < 0 || c > 7 || rr < 0 || rr > 7) return null;
    return this.orientation === 'w' ? FILES[c] + (8 - rr) : FILES[7 - c] + (rr + 1);
  }

  update(state) {
    Object.assign(this, state);
    this.render();
  }

  render() {
    const gs = this.gSquares;
    gs.textContent = '';
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      const sq = FILES[f] + (r + 1);
      const [x, y] = this.sqXY(sq);
      const light = (f + r) % 2 === 1;
      let cls = light ? 'sq light' : 'sq dark';
      if (this.lastMove && (this.lastMove[0] === sq || this.lastMove[1] === sq)) cls += ' last';
      if (this.selected === sq) cls += ' selected';
      if (this.check === sq) cls += ' check';
      if (this.alerts.includes(sq)) cls += ' alert';
      el('rect', { x, y, width: 100, height: 100, class: cls, 'data-sq': sq }, gs);
      const lblCls = light ? 'coord on-light' : 'coord on-dark';
      const leftCol = this.orientation === 'w' ? f === 0 : f === 7;
      const bottomRow = this.orientation === 'w' ? r === 0 : r === 7;
      if (leftCol) el('text', { x: x + 6, y: y + 22, class: lblCls }, gs).textContent = r + 1;
      if (bottomRow) el('text', { x: x + 86, y: y + 94, class: lblCls }, gs).textContent = FILES[f];
    }
    // marks: legal targets and scan hints
    const gm = this.gMarks;
    gm.textContent = '';
    for (const t of this.targets) {
      const [x, y] = this.sqXY(t);
      const occupied = this.pieceAt(t);
      if (occupied) el('circle', { cx: x + 50, cy: y + 50, r: 44, class: 'target-ring' }, gm);
      else el('circle', { cx: x + 50, cy: y + 50, r: 14, class: 'target-dot' }, gm);
    }
    for (const [sq, color] of Object.entries(this.marks)) {
      const [x, y] = this.sqXY(sq);
      el('circle', { cx: x + 50, cy: y + 50, r: 30, class: `scan-mark scan-${color}` }, gm);
    }
    // pieces
    const gp = this.gPieces;
    gp.textContent = '';
    if (this.board) {
      for (let row = 0; row < 8; row++) for (let f = 0; f < 8; f++) {
        const p = this.board[row][f];
        if (!p) continue;
        const sq = FILES[f] + (8 - row);
        if (this.dragging && this.dragging.from === sq) continue;
        const [x, y] = this.sqXY(sq);
        el('image', { href: PIECE_URL(p.color, p.type), x: x + 4, y: y + 4, width: 92, height: 92, class: 'piece' }, gp);
      }
    }
    this.renderArrows();
  }

  renderArrows() {
    const ga = this.gArrows;
    ga.textContent = '';
    for (const a of [...this.arrows].reverse()) {
      const [x1, y1] = this.sqXY(a.from), [x2, y2] = this.sqXY(a.to);
      const cx1 = x1 + 50, cy1 = y1 + 50, cx2 = x2 + 50, cy2 = y2 + 50;
      const len = Math.hypot(cx2 - cx1, cy2 - cy1);
      const shorten = 26;
      const ex = cx2 - ((cx2 - cx1) / len) * shorten, ey = cy2 - ((cy2 - cy1) / len) * shorten;
      el('line', {
        x1: cx1, y1: cy1, x2: ex, y2: ey,
        class: a.kind === 'best' ? 'arrow arrow-best' : 'arrow arrow-alt',
        'marker-end': a.kind === 'best' ? 'url(#ah-best)' : 'url(#ah-alt)',
        'stroke-width': a.width || (a.kind === 'best' ? 17 : 11),
        opacity: a.opacity ?? 1,
      }, ga);
    }
  }

  pieceAt(sq) {
    if (!this.board) return null;
    const f = FILES.indexOf(sq[0]), r = +sq[1];
    return this.board[8 - r][f];
  }

  toSvgPoint(e) {
    const rect = this.svg.getBoundingClientRect();
    return [((e.clientX - rect.left) / rect.width) * 800, ((e.clientY - rect.top) / rect.height) * 800];
  }

  bindPointer() {
    this.svg.addEventListener('pointerdown', (e) => {
      if (this.mode === 'locked') return;
      const [x, y] = this.toSvgPoint(e);
      const sq = this.sqAt(x, y);
      if (!sq) return;
      if (this.mode === 'edit') { this.opts.onEditSquare?.(sq, e); return; }
      const p = this.pieceAt(sq);
      if (this.selected && this.selected !== sq && this.targets.includes(sq)) {
        const from = this.selected;
        this.clearSelection();
        this.opts.onMove?.(from, sq);
        return;
      }
      if (p && this.opts.canMove?.(sq)) {
        this.selected = sq;
        this.targets = this.opts.targets?.(sq) || [];
        this.dragging = { from: sq, piece: p, moved: false };
        this.svg.setPointerCapture(e.pointerId);
        this.render();
        this.drawDrag(x, y);
      } else {
        this.clearSelection();
      }
    });
    this.svg.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const [x, y] = this.toSvgPoint(e);
      this.dragging.moved = true;
      this.drawDrag(x, y);
    });
    const end = (e) => {
      if (!this.dragging) return;
      const [x, y] = this.toSvgPoint(e);
      const to = this.sqAt(x, y);
      const from = this.dragging.from;
      const moved = this.dragging.moved;
      this.dragging = null;
      this.gDrag.textContent = '';
      if (moved && to && to !== from && this.targets.includes(to)) {
        this.clearSelection();
        this.opts.onMove?.(from, to);
      } else {
        this.render();
      }
    };
    this.svg.addEventListener('pointerup', end);
    this.svg.addEventListener('pointercancel', end);
  }

  drawDrag(x, y) {
    this.gDrag.textContent = '';
    const p = this.dragging?.piece;
    if (!p) return;
    el('image', { href: PIECE_URL(p.color, p.type), x: x - 52, y: y - 60, width: 104, height: 104, class: 'piece dragging' }, this.gDrag);
  }

  clearSelection() {
    this.selected = null;
    this.targets = [];
    this.render();
  }
}

export { PIECE_URL };
