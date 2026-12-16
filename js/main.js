// Шахматно око — main controller.
// Camera viewfinder → photo → find the board → read the position against the
// last known one → Stockfish → best move drawn on the photo.

import { Chess, validateFen } from '../vendor/chess.js';
import { Camera } from './camera.js';
import { DemoCamera } from './demo.js';
import { Engine } from './engine.js';
import { BoardView, PIECE_URL } from './board-view.js';
import { Overlay } from './overlay.js';
import { sampleBoard, scanOccupancy } from './vision.js';
import { detectBoard } from './detect.js';
import { boardHomography } from './geometry.js';
import { interpretPhoto, labelsOf, continuations } from './photo.js';
import { loadPieceNet, recognizeCells, chooseRotation, recognizeScreenCells, cellsToBoard } from './pieces-nn.js';

const $ = (id) => document.getElementById(id);
const START_FEN = new Chess().fen();
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

/* ---------------- state ---------------- */
const saved = JSON.parse(localStorage.getItem('cs.settings') || '{}');
const settings = { time: '3000', lines: 3, grid: true, sound: true, voice: false, ...saved };
const state = {
  userColor: localStorage.getItem('cs.color') || 'w',
  game: new Chess(),
  calib: null,           // { corners, rotation } of the current photo
  source: null,          // 'camera' | 'demo' | 'upload'
  live: false,           // viewfinder running
  frozen: false,         // a photo is shown
  busy: false,
  analysis: null,        // { fen, lines, done }
  spokenFen: null,
};

const video = $('video');
const photoCanvas = $('photo');
const camera = new Camera(video);
let demo = null;

/* ---------------- UI components ---------------- */
const twin = new BoardView($('twin-board'), {
  canMove: (sq) => { const p = state.game.get(sq); return !!p && p.color === state.game.turn() && !state.game.isGameOver(); },
  targets: (sq) => state.game.moves({ square: sq, verbose: true }).map((m) => m.to),
  onMove: (from, to) => manualMove(from, to),
});

const overlay = new Overlay($('overlay'), {
  onCornersChange: (corners, rotation) => { overlay.corners = corners; overlay.rotation = rotation; },
});
overlay.showGrid = settings.grid;

const engine = new Engine();
engine.multiPV = +settings.lines;

/* ---------------- helpers ---------------- */
function saveSettings() { localStorage.setItem('cs.settings', JSON.stringify(settings)); }

let toastTimer;
function toast(msg, { action, onAction, ms = 3200 } = {}) {
  const t = $('toast');
  t.textContent = '';
  const span = document.createElement('span');
  span.textContent = msg;
  t.appendChild(span);
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = action;
    b.onclick = () => { t.hidden = true; onAction?.(); };
    t.appendChild(b);
  }
  t.hidden = false;
  t.classList.remove('show'); void t.offsetWidth; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

let audioCtx;
function beep(freq = 880, dur = 0.09) {
  if (!settings.sound) return;
  try {
    audioCtx ||= new AudioContext();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = freq; o.type = 'sine';
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.18, audioCtx.currentTime + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
    o.connect(g).connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + dur + 0.02);
  } catch { /* audio not available */ }
}

const PIECE_NAME = { k: 'Цар', q: 'Дама', r: 'Топ', b: 'Офицер', n: 'Кон', p: 'Пешка' };
const FILE_SPOKEN = { a: 'а', b: 'бе', c: 'це', d: 'де', e: 'е', f: 'еф', g: 'ге', h: 'ха' };
function speakMove(m) {
  if (!settings.voice || !('speechSynthesis' in window)) return;
  let text;
  if (m.san.startsWith('O-O-O')) text = 'Голяма рокада';
  else if (m.san.startsWith('O-O')) text = 'Малка рокада';
  else {
    const sq = (s) => `${FILE_SPOKEN[s[0]]} ${s[1]}`;
    text = `${PIECE_NAME[m.piece]} ${m.captured ? 'взима на ' : 'на '}${sq(m.to)}`;
    if (m.promotion) text += `, произвежда ${PIECE_NAME[m.promotion].toLowerCase()}`;
  }
  if (m.san.includes('#')) text += ', мат';
  else if (m.san.includes('+')) text += ', шах';
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'bg-BG';
  const voice = speechSynthesis.getVoices().find((v) => v.lang?.toLowerCase().startsWith('bg'));
  if (voice) u.voice = voice;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

/** Figurine notation: piece icon + rest of the SAN. */
function figurine(san, color, imgSize = 20) {
  const frag = document.createDocumentFragment();
  if (/^[KQRBN]/.test(san)) {
    const img = document.createElement('img');
    img.src = PIECE_URL(color, san[0].toLowerCase());
    img.alt = PIECE_NAME[san[0].toLowerCase()];
    img.width = img.height = imgSize;
    frag.appendChild(img);
    san = san.slice(1);
  }
  frag.appendChild(document.createTextNode(san));
  return frag;
}

function formatScore(info, povSign = 1) {
  if (!info) return '—';
  if (info.scoreType === 'mate') {
    const m = info.score * povSign;
    return m > 0 ? `М${m}` : `−М${Math.abs(m)}`;
  }
  const v = (info.score * povSign) / 100;
  const s = Math.abs(v).toFixed(v !== 0 && Math.abs(v) < 10 ? 1 : 0).replace('.', ',');
  return v > 0.04 ? `+${s}` : v < -0.04 ? `−${s}` : '0,0';
}

function uciToMove(fen, uci) {
  try {
    return new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  } catch { return null; }
}

/* ---------------- camera / photos ---------------- */
async function startCamera(deviceId) {
  $('camera-error').hidden = true;
  if (!Camera.supported()) {
    showCameraError('Този браузър не дава достъп до камера. Можеш да избереш снимка от галерията.');
    return;
  }
  try {
    stopDemo();
    await camera.start(deviceId);
    state.source = 'camera';
    goLive();
    fillCameraList();
  } catch (err) {
    console.error(err);
    showCameraError(Camera.explain(err) + ' Можеш и да избереш готова снимка.');
  }
}

function showCameraError(msg) {
  $('welcome').hidden = false;
  const e = $('camera-error');
  e.textContent = msg;
  e.hidden = false;
}

async function startDemo() {
  camera.stop();
  stopDemo();
  demo = new DemoCamera({
    userColor: () => state.userColor,
    getUserMove: (fen) => {
      const a = state.analysis;
      if (!a || a.fen !== fen) return undefined;
      const best = a.lines[0];
      if (!a.done && (!best || best.depth < 12)) return undefined;
      return best?.pv[0] || null;
    },
  });
  const stream = await demo.start();
  await camera.attach(stream);
  state.source = 'demo';
  newGame({ quiet: true });
  goLive();
  $('camera-select').hidden = true;
}

function stopDemo() {
  if (demo) { demo.stop(); demo = null; }
}

function showStage() {
  $('welcome').hidden = true;
  $('stage-tools').hidden = false;
  $('stage-status').hidden = false;
}

function goLive() {
  state.live = true;
  showStage();
  unfreeze();
}

function stopLive() {
  state.live = false;
  camera.stop();
  stopDemo();
  state.frozen = false;
  photoCanvas.hidden = true;
  video.hidden = false;
  $('welcome').hidden = false;
  $('stage-tools').hidden = true;
  $('stage-status').hidden = true;
  overlay.corners = null;
  overlay.draw();
  updateUI();
}

async function fillCameraList() {
  const sel = $('camera-select');
  try {
    const devices = await camera.listDevices();
    sel.textContent = '';
    devices.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `Камера ${i + 1}`;
      if (d.deviceId === camera.deviceId) o.selected = true;
      sel.appendChild(o);
    });
    sel.hidden = devices.length < 2;
  } catch { sel.hidden = true; }
}

function setAspect(w, h) {
  $('stage').style.setProperty('--arn', (w / h || 4 / 3).toFixed(4));
  overlay.resize();
}

/** Back to the viewfinder. */
function unfreeze() {
  state.frozen = false;
  photoCanvas.hidden = true;
  video.hidden = false;
  overlay.corners = null;
  setEditing(false);
  hideChoices();
  if (video.videoWidth) setAspect(video.videoWidth, video.videoHeight);
  else video.addEventListener('loadedmetadata', () => setAspect(video.videoWidth, video.videoHeight), { once: true });
  setStatus('idle', 'Насочи камерата към цялата дъска и снимай');
  updateUI();
}

function freezeFrom(source, w, h) {
  const scale = Math.min(1, 1600 / Math.max(w, h));
  photoCanvas.width = Math.round(w * scale);
  photoCanvas.height = Math.round(h * scale);
  photoCanvas.getContext('2d').drawImage(source, 0, 0, photoCanvas.width, photoCanvas.height);
  photoCanvas.hidden = false;
  video.hidden = true;
  state.frozen = true;
  overlay.corners = null;
  overlay.arrows = [];
  overlay.squares = [];
  setAspect(photoCanvas.width, photoCanvas.height);
  updateUI();
}

async function takePhoto() {
  if (!video.videoWidth || state.busy) return;
  freezeFrom(video, video.videoWidth, video.videoHeight);
  beep(1250, 0.05);
  await analyzePhoto();
}

async function uploadPhoto(file) {
  if (!file) return;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    if (!state.live) { state.source = 'upload'; showStage(); }
    freezeFrom(bmp, bmp.width, bmp.height);
    await analyzePhoto();
  } catch (err) {
    console.error(err);
    toast('Не успях да отворя тази снимка. Пробвай с JPG или PNG.');
  }
}

/** Pixels of the frozen photo, downscaled for analysis. */
function photoPixels(maxW = 960) {
  const w = Math.min(maxW, photoCanvas.width), h = Math.round(photoCanvas.height * (w / photoCanvas.width));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(photoCanvas, 0, 0, w, h);
  return { data: ctx.getImageData(0, 0, w, h).data, w, h };
}

function defaultCorners() {
  const w = photoCanvas.width || 4, h = photoCanvas.height || 3;
  const s = 0.7 * Math.min(w, h);
  const hx = s / w / 2, hy = s / h / 2;
  return [[0.5 - hx, 0.5 + hy], [0.5 + hx, 0.5 + hy], [0.5 + hx, 0.5 - hy], [0.5 - hx, 0.5 - hy]];
}

/** Rotation that puts the player's own side at the bottom of the photo. */
function rotationFromViewpoint(corners) {
  let best = 0, bv = -Infinity;
  corners.forEach(([x, y], i) => {
    const v = state.userColor === 'w' ? y - x : x - y;   // a1 bottom-left for white, top-right for black
    if (v > bv) { bv = v; best = i; }
  });
  return best;
}

async function analyzePhoto({ corners = null } = {}) {
  if (state.busy) return;
  state.busy = true;
  updateUI();
  try {
    setStatus('busy', 'Търся дъската…');
    await nextFrame();
    const img = photoPixels();
    let c = corners;
    if (!c) {
      const t0 = performance.now();
      const det = detectBoard(img);
      console.info('[detect]', det.error || `ok, ${det.inliers} точки`, `${Math.round(performance.now() - t0)} ms`);
      c = det.corners || null;
    }
    if (!c) {
      overlay.corners = state.calib?.corners || defaultCorners();
      overlay.rotation = 0;
      setEditing(true);
      setStatus('alert', 'Не намерих дъската. Премести 4-те точки върху ъглите на полето и натисни „Анализирай“.');
      return;
    }
    overlay.corners = c;
    overlay.rotation = rotationFromViewpoint(c);
    overlay.draw();
    // a board on a screen (screenshot / photo of a monitor): read every square
    if (state.screenMode || (state.game.history().length === 0 && !state.prevDesc)) {
      setStatus('busy', 'Разпознавам позицията…');
      const scr = await readScreen(c);
      if (scr) { applyScreen(scr, c); return; }
    }
    setStatus('busy', 'Разпознавам позицията…');
    await nextFrame();
    const t0 = performance.now();
    const res = interpretPhoto(img, c, state.game.fen(), { rotation: null, userColor: state.userColor, prevDesc: state.prevDesc, prevCorners: state.prevCorners });
    console.info('[photo]', res.ranked.slice(0, 3).map((r) => `${r.moves.join(' ') || '—'} (${r.score.toFixed(1)})`).join(' | '), `${Math.round(performance.now() - t0)} ms`);
    // A photo that does not look like the known game at all (a game already
    // under way, or many moves since the last photo): read every piece instead.
    const top = res.ranked[0];
    const seen = scanOccupancy(res.descs[top.rotation]);
    const lab = labelsOf(new Chess(top.fen).board());
    let mismatch = 0;
    for (let s = 0; s < 64; s++) if (!!seen[s] !== !!lab[s]) mismatch++;
    const firstPhoto = state.game.history().length === 0 && !state.prevDesc;
    console.info('[photo] occupancy mismatch', mismatch);
    if (mismatch > (firstPhoto ? 5 : 10)) {
      state.busy = false;
      await recognizeWholePosition(c, firstPhoto
        ? 'Това не е началната позиция, затова разпознах всички фигури.'
        : 'Снимката не съвпада с партията, затова разпознах всички фигури.');
      return;
    }
    if (res.confident) applyInterpretation(top, c, res.descs);
    else showChoices(res.ranked.slice(0, 3), c, res.descs);
  } finally {
    state.busy = false;
    updateUI();
  }
}

/**
 * Read the whole position from the photo with the neural networks, then let
 * the player check it in the editor. Returns false if it could not run.
 */
async function recognizeWholePosition(corners, note = '', { inEditor = false } = {}) {
  if (state.busy) return false;
  state.busy = true;
  updateUI();
  hideChoices();
  const say = (text) => { if (inEditor) $('ed-error').textContent = text; else setStatus('busy', text); };
  try {
    say('Разпознавам фигурите…');
    let best, unsure = 0;
    const scr = await readScreen(corners);
    if (scr) {
      state.screenMode = true;
      best = { board: scr.board, rot: scr.rot };
    } else {
      say('Зареждам невронната мрежа…');
      await loadPieceNet((f) => say(`Зареждам невронната мрежа… ${Math.round(f * 100)}% (само първия път, ~35 MB)`));
      const img = photoPixels(1200);
      const t0 = performance.now();
      const cells = await recognizeCells(img, corners, { onProgress: (f) => say(`Разпознавам фигурите… ${Math.round(f * 100)}%`) });
      best = chooseRotation(cells, corners, img.w, img.h, rotationFromViewpoint(corners));
      unsure = cells.filter((c) => c.occupied && c.pPiece < 0.6).length;
      console.info('[nn]', `${Math.round(performance.now() - t0)} ms, rotation ${best.rot}`);
    }
    overlay.corners = corners;
    overlay.rotation = best.rot;
    overlay.arrows = []; overlay.squares = [];
    overlay.draw();
    setStatus('ok', 'Провери разпознатата позиция');
    openEditor({
      board: best.board,
      turn: state.userColor,
      rotation: best.rot,
      corners,
      note: `${note ? note + ' ' : ''}Провери я и поправи грешките (избери фигура и докосни полето), после натисни „Използвай позицията“.${unsure ? ` Не съм сигурен за ${unsure} ${unsure === 1 ? 'фигура' : 'фигури'}.` : ''}`,
    });
    return true;
  } catch (e) {
    console.error(e);
    const msg = 'Невронната мрежа не успя да се зареди. Провери интернета и опитай пак, или подреди позицията ръчно.';
    if (inEditor) $('ed-error').textContent = msg; else { setStatus('alert', msg); toast(msg, { ms: 6000 }); }
    return false;
  } finally {
    state.busy = false;
    updateUI();
  }
}

/* ---------------- boards on a screen ---------------- */
const pieceAt = (board, s) => { const p = board[7 - (s >> 3)][s & 7]; return p ? (p.color === 'w' ? p.type.toUpperCase() : p.type) : ''; };

/** Read a flat on-screen board with the small network; null if this is not one. */
const SCREEN_CLASS = ['', 'P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k'];

/**
 * Read a flat on-screen board with the small network; null if this is not one.
 * Returns per-square class probabilities (a1 = 0) and the most likely legal-looking board.
 */
async function readScreen(corners) {
  try {
    const img = photoPixels(1200);
    const t0 = performance.now();
    const cells = await recognizeScreenCells(img, corners);
    console.info('[screen]', `confidence ${cells.confidence.toFixed(3)}, ${Math.round(performance.now() - t0)} ms`);
    // a real board can fool it a little, so a fresh start needs a clear screen;
    // once we know it's a screen, a blurrier shot is still worth matching
    if (cells.confidence < (state.screenMode ? 0.7 : 0.88)) return null;
    const pref = state.screenMode && state.calib ? state.calib.rotation : rotationFromViewpoint(corners);
    const rot = chooseRotation(cells, corners, img.w, img.h, pref).rot;
    const { meta } = cellsToBoard(cells, corners, rot, img.w, img.h);
    const probs = new Array(64);
    for (const m of meta) probs[m.r * 8 + m.f] = m.cell.probs;
    if (probs.some((p) => !p)) return null;
    // most likely board that obeys the basics: one king each, no pawn on rank 1/8
    const cls = probs.map((p, s) => {
      let best = 0;
      for (let j = 1; j < 13; j++) {
        if ((j === 1 || j === 7) && ((s >> 3) === 0 || (s >> 3) === 7)) continue;
        if (p[j] > p[best]) best = j;
      }
      return best;
    });
    for (const king of [6, 12]) {
      let at = 0;
      for (let s = 1; s < 64; s++) if (probs[s][king] > probs[at][king]) at = s;
      for (let s = 0; s < 64; s++) {
        if (s === at) { cls[s] = king; continue; }
        if (cls[s] !== king) continue;
        let alt = 0;
        for (let j = 1; j < 13; j++) if (j !== king && j !== 6 && j !== 12 && !((j === 1 || j === 7) && ((s >> 3) % 7 === 0)) && probs[s][j] > probs[s][alt]) alt = j;
        cls[s] = alt;
      }
    }
    const board = Array.from({ length: 8 }, () => new Array(8).fill(null));
    let unsure = 0;
    cls.forEach((j, s) => {
      if (probs[s][j] < 0.7) unsure++;
      if (!j) return;
      const ch = SCREEN_CLASS[j];
      board[7 - (s >> 3)][s & 7] = { color: ch === ch.toUpperCase() ? 'w' : 'b', type: ch.toLowerCase() };
    });
    return { board, rot, probs, unsure, confidence: cells.confidence };
  } catch (e) {
    console.warn('[screen]', e);
    return null;
  }
}

function applyScreen(scr, corners) {
  state.screenMode = true;
  overlay.corners = corners; overlay.rotation = scr.rot; overlay.draw();
  // 1. the legal continuation of the known game that best explains all 64
  //    squares (by the network's probabilities, so one unclear square is fine)
  const logp = (s, ch) => Math.log(Math.max(1e-6, scr.probs[s][SCREEN_CLASS.indexOf(ch)]));
  let top = 0;
  for (let s = 0; s < 64; s++) top += Math.log(Math.max(...scr.probs[s]));
  let best = null, second = -Infinity;
  for (const c of continuations(state.game.fen())) {
    const b = new Chess(c.fen).board();
    let ll = -0.5 * c.moves.length;   // fewer moves explain it more simply
    for (let s = 0; s < 64; s++) ll += logp(s, pieceAt(b, s));
    if (!best || ll > best.ll) { second = best ? best.ll : -Infinity; best = { c, ll }; }
    else if (ll > second) second = ll;
  }
  console.info('[screen] best continuation', best?.c.moves.join(' ') || '—', (best?.ll - top).toFixed(1), 'margin', (best?.ll - second).toFixed(1));
  if (best && top - best.ll < 8 && best.ll - second > 2) {
    applyInterpretation({ moves: best.c.moves, fen: best.c.fen, rotation: scr.rot }, corners, null);
    return;
  }
  // 2. a new position (or many moves since the last photo)
  let v = fenFromBoard(scr.board, state.userColor);
  if (!v.ok) {   // maybe it's the other side's turn (e.g. you're giving check)
    const w = fenFromBoard(scr.board, state.userColor === 'w' ? 'b' : 'w');
    if (w.ok) v = w;
  }
  if (v.ok && scr.confidence >= 0.88) {
    newGame({ fen: v.fen, quiet: true });
    state.calib = { corners, rotation: scr.rot };
    overlay.rotation = scr.rot;
    setStatus('ok', 'Позицията е разпозната');
    toast(scr.unsure
      ? `Разпознах позицията. Не съм напълно сигурен за ${scr.unsure} ${scr.unsure === 1 ? 'поле' : 'полета'} — ако ходът изглежда странно, провери с „Задай позиция“.`
      : 'Разпознах позицията от екрана.', { ms: 5000 });
    beep(880);
    return;
  }
  setStatus('ok', 'Провери разпознатата позиция');
  openEditor({ board: scr.board, turn: state.userColor, rotation: scr.rot, corners,
    note: `Разпознах позицията от екрана, но нещо не се връзва${v.ok ? '' : ` (${v.error})`}. Поправи я и натисни „Използвай позицията“.` });
}

function describe(moves) {
  if (!moves.length) return 'Нищо не е изиграно';
  const g = new Chess(state.game.fen());
  let no = g.moveNumber();
  return moves.map((san, i) => {
    const color = g.turn();
    g.move(san);
    const prefix = color === 'w' ? `${no}. ` : i === 0 ? `${no}… ` : '';
    if (color === 'b') no++;
    return prefix + san;
  }).join(' ');
}

function applyInterpretation(r, corners, descs) {
  hideChoices();
  state.prevDesc = descs?.[r.rotation] || null;   // this photo becomes the reference for the next one
  state.prevCorners = corners;
  const text = describe(r.moves);
  for (const san of r.moves) state.game.move(san);
  state.calib = { corners, rotation: r.rotation };
  overlay.corners = corners;
  overlay.rotation = r.rotation;
  beep(880);
  toast(r.moves.length ? `Разпознах: ${text}` : 'Позицията не се е променила.', { ms: 3500 });
  setStatus('ok', 'Позицията е разпозната');
  onPositionChanged();
}

const PIECE_WORD = { p: ['пешка', 'f'], n: ['кон', 'm'], b: ['офицер', 'm'], r: ['топ', 'm'], q: ['дама', 'f'], k: ['цар', 'm'] };
const colourWord = (c, type) => (PIECE_WORD[type][1] === 'f' ? (c === 'w' ? 'Бяла' : 'Черна') : (c === 'w' ? 'Бял' : 'Черен'));

/** One move in plain words: "Бял кон от g1 на f3, взима черната пешка". */
function moveInWords(m) {
  const side = m.color === 'w' ? 'Белите' : 'Черните';
  let text;
  if (m.flags.includes('k')) text = `${side} правят малка рокада`;
  else if (m.flags.includes('q')) text = `${side} правят голяма рокада`;
  else {
    text = `${colourWord(m.color, m.piece)} ${PIECE_WORD[m.piece][0]} от ${m.from} на ${m.to}`;
    if (m.captured) {
      const them = m.color === 'w' ? 'черната' : 'бялата';
      const article = PIECE_WORD[m.captured][1] === 'f' ? them : (m.color === 'w' ? 'черния' : 'белия');
      text += `, взима ${article} ${PIECE_WORD[m.captured][0]}`;
      if (m.flags.includes('e')) text += ' (ан пасан)';
    }
    if (m.promotion) text += ` и става ${PIECE_WORD[m.promotion][0]}`;
  }
  if (m.san.endsWith('#')) text += ' — мат';
  else if (m.san.endsWith('+')) text += ' — шах';
  return text;
}

function previewChoice(r) {
  const idx = state.choiceList?.indexOf(r) ?? -1;
  document.querySelectorAll('#choice-list .choice').forEach((b, i) => b.classList.toggle('previewing', i === idx));
  const g = new Chess(state.game.fen());
  const ms = r ? r.moves.map((san) => g.move(san)) : [];
  if (r) overlay.rotation = r.rotation;
  overlay.arrows = ms.map((m) => ({ from: m.from, to: m.to, kind: 'alt' }));
  overlay.squares = ms.flatMap((m) => [{ sq: m.from, kind: 'from' }, { sq: m.to, kind: 'to' }]);
  overlay.draw();
}

function showChoices(list, corners, descs) {
  const box = $('choices');
  const wrap = $('choice-list');
  wrap.textContent = '';
  list.forEach((r, idx) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-quiet choice';
    const g = new Chess(state.game.fen());
    const ms = r.moves.map((san) => g.move(san));
    if (!ms.length) {
      const row = document.createElement('span');
      row.className = 'choice-row';
      row.textContent = 'Нищо не е изиграно — позицията е същата';
      b.append(row);
    }
    for (const m of ms) {
      const row = document.createElement('span');
      row.className = 'choice-row';
      const img = document.createElement('img');
      img.src = PIECE_URL(m.color, m.piece);
      img.alt = '';
      const t = document.createElement('span');
      t.textContent = moveInWords(m);
      row.append(img, t);
      b.append(row);
    }
    b.setAttribute('aria-label', ms.length ? ms.map(moveInWords).join('; ') : 'Нищо не е изиграно');
    b.onmouseenter = b.onfocus = () => previewChoice(r);
    b.onmouseleave = b.onblur = () => previewChoice(list[0]);
    b.onclick = () => applyInterpretation(r, corners, descs);
    wrap.append(b);
  });
  overlay.corners = corners;
  state.choiceList = list;
  state.choiceCorners = corners;
  previewChoice(list[0]);
  box.hidden = false;
  setStatus('alert', 'Не съм сигурен кой ход е изигран — избери');
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function hideChoices() { $('choices').hidden = true; }

function setEditing(on) {
  overlay.editing = on;
  $('stage').classList.toggle('editing', on);
  $('btn-corners').setAttribute('aria-pressed', String(on));
  $('btn-corners').querySelector('span').textContent = on ? 'Анализирай' : 'Нагласи ъглите';
  overlay.draw();
}

/* ---------------- game actions ---------------- */
function manualMove(from, to, promo) {
  const g = state.game;
  const options = g.moves({ square: from, verbose: true }).filter((m) => m.to === to);
  if (!options.length) return;
  const m = g.move({ from, to, promotion: options.some((o) => o.promotion) ? (promo || 'q') : undefined });
  state.prevDesc = null;   // the last photo no longer shows the known position
  if (m.promotion) toast('Произвеждане: Дама.', { action: 'Смени', onAction: () => choosePromotion(m), ms: 6000 });
  onPositionChanged();
}

function choosePromotion(played) {
  const opts = ['q', 'r', 'b', 'n'];
  const next = opts[(opts.indexOf(played.promotion) + 1) % 4];
  state.game.undo();
  const m = state.game.move({ from: played.from, to: played.to, promotion: next });
  toast(`Произвеждане: ${PIECE_NAME[next]}.`, { ms: 6000, action: 'Смени', onAction: () => choosePromotion(m) });
  onPositionChanged();
}

function newGame({ quiet = false, fen = START_FEN } = {}) {
  state.game = new Chess(fen);
  state.analysis = null;
  state.spokenFen = null;
  state.prevDesc = null;
  hideChoices();
  demo?.reset(fen === START_FEN ? undefined : fen);
  if (!quiet) toast(fen === START_FEN ? 'Нова партия от началната позиция. Снимай дъската.' : 'Позицията е зададена. Снимай дъската след следващия ход.');
  onPositionChanged();
}

function undoMove() {
  const m = state.game.undo();
  if (!m) return;
  state.prevDesc = null;
  toast(`Върнах ${m.san}.`, { ms: 3000 });
  onPositionChanged();
}

/* ---------------- analysis ---------------- */
function engineLimits() {
  return settings.time === 'inf' ? { infinite: true } : { movetime: +settings.time };
}

function onPositionChanged() {
  const g = state.game;
  if (!g.isGameOver() && g.turn() === state.userColor) {
    if (!state.analysis || state.analysis.fen !== g.fen()) {
      state.analysis = { fen: g.fen(), lines: [], done: false };
      engine.analyze(g.fen(), engineLimits());
    }
  } else {
    engine.stop();
    state.analysis = null;
  }
  renderBoard();
  renderMoves();
  refreshAnalysisUI();
  updateUI();
}

engine.onUpdate((ev) => {
  if (ev.type === 'ready') {
    $('engine-info').textContent = `Stockfish 19 (лека NNUE мрежа), ${ev.flavor}${ev.threads > 1 ? `, ${ev.threads} нишки` : ''}.`;
    if (engine.queued) { const q = engine.queued; engine.queued = null; engine.analyze(q.fen, q.limits); }
    refreshAnalysisUI();
    return;
  }
  if (ev.type === 'error') {
    $('mc-engine').textContent = 'Stockfish не се зареди';
    console.error(ev.message);
    return;
  }
  const a = state.analysis;
  if (!a || ev.fen !== a.fen) return;
  if (ev.type === 'info') { a.lines = ev.lines; scheduleUI(); }
  if (ev.type === 'done') {
    a.lines = ev.lines.length ? ev.lines : a.lines;
    a.done = true;
    scheduleUI();
    const best = a.lines[0];
    if (best && state.spokenFen !== a.fen) {
      state.spokenFen = a.fen;
      const m = uciToMove(a.fen, best.pv[0]);
      if (m) speakMove(m);
    }
  }
});

let uiPending = false;
function scheduleUI() {
  if (uiPending) return;
  uiPending = true;
  setTimeout(() => { uiPending = false; refreshAnalysisUI(); }, 120);
}

function refreshAnalysisUI() {
  const g = state.game;
  const card = $('move-card');
  const moveEl = $('mc-move');
  const title = $('mc-title');
  const linesEl = $('mc-lines');
  $('mc-engine').textContent = engine.ready ? (state.analysis && !state.analysis.done && state.analysis.lines.length ? 'Stockfish мисли…' : 'Stockfish 19') : 'Зареждам Stockfish…';

  $('btn-played').hidden = true;
  const setWait = (titleText, msg) => {
    card.classList.add('waiting');
    title.textContent = titleText;
    moveEl.className = 'mc-move wait-text';
    moveEl.textContent = msg;
    linesEl.textContent = '';
    $('mc-eval').textContent = $('mc-depth').textContent = $('mc-wdl').textContent = '—';
    overlay.arrows = [];
    twin.update({ arrows: [] });
    overlay.draw();
  };

  if (g.isGameOver()) {
    let msg = 'Партията свърши.';
    if (g.isCheckmate()) msg = g.turn() === state.userColor ? 'Мат. Противникът печели.' : 'Мат! Ти печелиш.';
    else if (g.isStalemate()) msg = 'Пат — реми.';
    else if (g.isThreefoldRepetition()) msg = 'Трикратно повторение — реми.';
    else if (g.isInsufficientMaterial()) msg = 'Недостатъчен материал — реми.';
    else if (g.isDraw()) msg = 'Реми.';
    setWait('Край на партията', msg);
    return;
  }
  if (g.turn() !== state.userColor) {
    setWait('Ход на противника', 'Изчакай противника да изиграе и снимай дъската отново.');
    return;
  }
  card.classList.remove('waiting');
  title.textContent = 'Твоят ход';
  const a = state.analysis;
  const best = a?.lines?.[0];
  if (!best) {
    moveEl.className = 'mc-move';
    moveEl.innerHTML = '<span class="mc-placeholder">…</span>';
    linesEl.textContent = '';
    return;
  }
  const m = uciToMove(a.fen, best.pv[0]);
  if (!m) return;
  $('btn-played').hidden = false;
  const key = a.fen + best.pv[0];
  const fresh = moveEl.dataset.key !== key;
  moveEl.dataset.key = key;
  moveEl.className = 'mc-move' + (fresh ? ' fresh' : '');
  moveEl.textContent = '';
  if (m.san.startsWith('O-O')) {
    moveEl.append(m.san.replace(/[+#]/, ''));
    const sub = document.createElement('span');
    sub.className = 'mc-san';
    sub.textContent = m.san.startsWith('O-O-O') ? 'голяма рокада' : 'малка рокада';
    moveEl.append(sub);
  } else {
    if (m.piece !== 'p') {
      const img = document.createElement('img');
      img.src = PIECE_URL(m.color, m.piece);
      img.alt = PIECE_NAME[m.piece];
      moveEl.append(img);
    }
    moveEl.append(`${m.from}–${m.to}`);
    const sub = document.createElement('span');
    sub.className = 'mc-san';
    sub.textContent = m.san;
    moveEl.append(sub);
  }
  $('mc-eval').textContent = formatScore(best);
  $('mc-depth').textContent = best.depth;
  if (best.wdl) {
    const [w, d, l] = best.wdl.map((x) => Math.round(x / 10));
    $('mc-wdl').textContent = `${w}/${d}/${l}%`;
    $('mc-wdl').title = `Победа ${w}%, реми ${d}%, загуба ${l}%`;
  } else $('mc-wdl').textContent = '—';

  // candidate lines
  linesEl.textContent = '';
  a.lines.forEach((ln) => {
    const li = document.createElement('li');
    const ev = document.createElement('span');
    ev.className = 'ln-eval';
    ev.textContent = formatScore(ln);
    const pv = document.createElement('span');
    pv.className = 'ln-pv';
    const sans = [];
    const gg = new Chess(a.fen);
    let no = gg.moveNumber();
    for (const [i, uci] of ln.pv.slice(0, 8).entries()) {
      let mv;
      try { mv = gg.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); } catch { break; }
      const prefix = mv.color === 'w' ? `${no}. ` : i === 0 ? `${no}… ` : '';
      if (mv.color === 'b') no++;
      sans.push(prefix + mv.san);
    }
    const first = document.createElement('b');
    first.textContent = sans[0] || '';
    pv.append(first, ' ' + sans.slice(1).join(' '));
    li.append(ev, pv);
    linesEl.append(li);
  });

  // eval bar from the user's point of view
  let pct;
  if (best.scoreType === 'mate') pct = best.score > 0 ? 100 : 0;
  else pct = 50 + 50 * (2 / (1 + Math.exp(-0.0037 * best.score)) - 1);
  $('evalbar-fill').style.height = `${pct}%`;

  // arrows on the twin board and on the camera image
  const arrows = a.lines.map((ln, i) => ({ from: ln.pv[0].slice(0, 2), to: ln.pv[0].slice(2, 4), kind: i === 0 ? 'best' : 'alt', opacity: i === 0 ? 1 : 0.75 }));
  const unique = arrows.filter((x, i) => arrows.findIndex((y) => y.from === x.from && y.to === x.to) === i);
  twin.update({ arrows: unique });
  overlay.arrows = unique;
  drawOverlayMarks();
}

function drawOverlayMarks() {
  const squares = [];
  const best = overlay.arrows[0];
  if (best) squares.push({ sq: best.from, kind: 'from' }, { sq: best.to, kind: 'to' });
  overlay.squares = squares;
  if (!state.frozen) { overlay.arrows = []; overlay.squares = []; }
  overlay.draw();
}

/* ---------------- rendering ---------------- */
function renderBoard() {
  const g = state.game;
  const hist = g.history({ verbose: true });
  const last = hist[hist.length - 1];
  let check = null;
  if (g.inCheck()) {
    const b = g.board();
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      const p = b[r][f];
      if (p && p.type === 'k' && p.color === g.turn()) check = 'abcdefgh'[f] + (8 - r);
    }
  }
  twin.update({
    board: g.board(),
    orientation: state.userColor,
    lastMove: last ? [last.from, last.to] : null,
    check,
    alerts: [],
  });
}

function renderMoves() {
  const list = $('moves');
  list.textContent = '';
  const hist = state.game.history({ verbose: true });
  $('moves-empty').hidden = hist.length > 0;
  const startTurn = hist[0]?.color || 'w';
  let no = new Chess(hist[0]?.before || START_FEN).moveNumber();
  let i = 0;
  while (i < hist.length) {
    const li = document.createElement('li');
    const num = document.createElement('span');
    num.className = 'mv-no';
    num.textContent = `${no}.`;
    li.append(num);
    const cellW = document.createElement('span');
    cellW.className = 'mv';
    const cellB = document.createElement('span');
    cellB.className = 'mv';
    if (i === 0 && startTurn === 'b') {
      cellW.textContent = '…';
    } else {
      cellW.append(figurine(hist[i].san, 'w'));
      if (i === hist.length - 1) cellW.classList.add('current');
      i++;
    }
    if (i < hist.length) {
      cellB.append(figurine(hist[i].san, 'b'));
      if (i === hist.length - 1) cellB.classList.add('current');
      i++;
    }
    li.append(cellW, cellB);
    list.append(li);
    no++;
  }
  list.scrollTop = list.scrollHeight;
}

function updateUI() {
  const live = state.live, frozen = state.frozen;
  $('btn-shoot').hidden = !live || frozen;
  $('btn-retake').hidden = !live || !frozen;
  $('btn-corners').hidden = !frozen;
  $('btn-stop').hidden = !live;
  $('camera-select').hidden = !live || state.source !== 'camera' || $('camera-select').options.length < 2;
  $('btn-shoot').disabled = state.busy;
  const steps = document.querySelectorAll('#setup-steps li');
  const done = { camera: live || state.source === 'upload', photo: !!state.calib, move: state.game.history().length > 0 };
  $('setup-steps').classList.toggle('all-done', done.camera && done.photo && done.move);
  let activeSet = false;
  steps.forEach((li) => {
    const k = li.dataset.step;
    li.classList.toggle('done', !!done[k]);
    const active = !done[k] && !activeSet;
    li.classList.toggle('active', active);
    if (active) activeSet = true;
  });
}

function setStatus(kind, text) {
  const el = $('stage-status');
  el.dataset.state = kind;
  $('status-text').textContent = text;
}

/* ---------------- editor ---------------- */
let editorView, editorBoard, editorTool = 'wP';
let editorPending = null;   // { rotation, corners } of a recognised photo
function openEditor(opts = {}) {
  const dlg = $('editor-dialog');
  if (!editorView) {
    editorView = new BoardView($('editor-board'), { onEditSquare: (sq) => editSquare(sq) });
    editorView.mode = 'edit';
    const pal = $('palette');
    for (const c of ['w', 'b']) for (const t of ['k', 'q', 'r', 'b', 'n', 'p']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.dataset.tool = c + t.toUpperCase();
      b.setAttribute('aria-label', `${c === 'w' ? 'Бял' : 'Черен'} ${PIECE_NAME[t].toLowerCase()}`);
      b.innerHTML = `<img src="${PIECE_URL(c, t)}" alt="">`;
      pal.append(b);
    }
    const er = document.createElement('button');
    er.type = 'button'; er.className = 'erase'; er.dataset.tool = 'x'; er.setAttribute('role', 'radio');
    er.textContent = 'Гума — махни фигура';
    pal.append(er);
    pal.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tool]');
      if (!b) return;
      editorTool = b.dataset.tool;
      pal.querySelectorAll('button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    });
    pal.querySelector(`[data-tool="${editorTool}"]`).setAttribute('aria-checked', 'true');
    $('ed-start').onclick = () => { editorBoard = new Chess().board(); editorMarks = {}; renderEditor(); };
    $('ed-clear').onclick = () => { editorBoard = Array.from({ length: 8 }, () => new Array(8).fill(null)); renderEditor(); };
    $('ed-scan').onclick = scanIntoEditor;
    $('ed-fen').addEventListener('change', () => {
      const fen = $('ed-fen').value.trim();
      const v = validateFen(fen);
      if (!v.ok) { $('ed-error').textContent = 'Невалиден FEN: ' + v.error; return; }
      const g = new Chess(fen);
      editorBoard = g.board();
      document.querySelector(`input[name="ed-turn"][value="${g.turn()}"]`).checked = true;
      renderEditor();
    });
    document.querySelectorAll('input[name="ed-turn"]').forEach((r) => r.addEventListener('change', renderEditor));
    dlg.addEventListener('close', () => { if (dlg.returnValue === 'apply') applyEditor(); });
    $('ed-apply').addEventListener('click', (e) => {
      if (!editorFen().ok) { e.preventDefault(); $('ed-error').textContent = editorFen().error; }
    });
  }
  editorBoard = (opts.board || state.game.board()).map((r) => r.map((p) => (p ? { ...p } : null)));
  editorMarks = {};
  editorPending = opts.rotation !== undefined ? { rotation: opts.rotation, corners: opts.corners } : null;
  document.querySelector(`input[name="ed-turn"][value="${opts.turn || state.game.turn()}"]`).checked = true;
  editorView.orientation = state.userColor;
  renderEditor();
  if (opts.note) $('ed-error').textContent = opts.note + (editorFen().ok ? '' : ' ' + editorFen().error);
  if (!dlg.open) dlg.showModal();
  $('palette').querySelector('[aria-checked="true"]')?.focus();
}

let editorMarks = {};
function editSquare(sq) {
  const f = sq.charCodeAt(0) - 97, r = 8 - +sq[1];
  const cur = editorBoard[r][f];
  if (editorTool === 'x') editorBoard[r][f] = null;
  else {
    const color = editorTool[0], type = editorTool[1].toLowerCase();
    editorBoard[r][f] = cur && cur.color === color && cur.type === type ? null : { color, type };
  }
  renderEditor();
}

function editorFen() {
  return fenFromBoard(editorBoard, document.querySelector('input[name="ed-turn"]:checked').value);
}

/** FEN for a chess.js-style board; castling allowed where king and rook stand at home. */
function fenFromBoard(board, turn) {
  const rows = [];
  for (let r = 0; r < 8; r++) {
    let row = '', empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = board[r][f];
      if (!p) { empty++; continue; }
      if (empty) { row += empty; empty = 0; }
      row += p.color === 'w' ? p.type.toUpperCase() : p.type;
    }
    if (empty) row += empty;
    rows.push(row);
  }
  const at = (sq) => { const p = board[8 - +sq[1]][sq.charCodeAt(0) - 97]; return p ? p.color + p.type : ''; };
  let castle = '';
  if (at('e1') === 'wk') { if (at('h1') === 'wr') castle += 'K'; if (at('a1') === 'wr') castle += 'Q'; }
  if (at('e8') === 'bk') { if (at('h8') === 'br') castle += 'k'; if (at('a8') === 'br') castle += 'q'; }
  const fen = `${rows.join('/')} ${turn} ${castle || '-'} - 0 1`;
  const v = validateFen(fen);
  if (!v.ok) return { ok: false, fen, error: explainFenError(v.error) };
  // the side not to move must not be in check
  const flipped = fen.replace(/ [wb] /, turn === 'w' ? ' b ' : ' w ');
  try { if (new Chess(flipped, { skipValidation: true }).inCheck()) return { ok: false, fen, error: 'Страната, която не е на ход, не може да е под шах.' }; } catch { /* ignore */ }
  return { ok: true, fen };
}

function explainFenError(err) {
  if (/king/i.test(err)) return 'Всяка страна трябва да има точно един цар.';
  if (/pawn/i.test(err)) return 'Пешките не могат да стоят на първия или последния ред.';
  return 'Позицията е невъзможна: ' + err;
}

function renderEditor() {
  const v = editorFen();
  $('ed-fen').value = v.fen;
  $('ed-error').textContent = v.ok ? '' : v.error;
  editorView.update({ board: editorBoard, marks: editorMarks, arrows: [], lastMove: null, check: null });
}

async function scanIntoEditor() {
  if (!state.frozen || !overlay.corners) {
    $('ed-error').textContent = 'Първо снимай дъската, после сканирай.';
    return;
  }
  const ok = await recognizeWholePosition(overlay.corners, '', { inEditor: true });
  if (ok) return;
  // fallback without the networks: mark where white and black pieces stand
  const img = photoPixels();
  const rot = state.calib?.rotation ?? rotationFromViewpoint(overlay.corners);
  const desc = sampleBoard(img, boardHomography(overlay.corners, rot, img.w, img.h));
  const occ = scanOccupancy(desc);
  editorMarks = {};
  occ.forEach((c, i) => { if (c) editorMarks[String.fromCharCode(97 + (i & 7)) + ((i >> 3) + 1)] = c; });
  const n = Object.keys(editorMarks).length;
  $('ed-error').textContent = n ? `Виждам ${n} фигури. Постави ги по кръговете — бял кръг е бяла фигура, черен — черна.` : 'Не виждам фигури на снимката.';
  renderEditor();
}

function applyEditor() {
  const v = editorFen();
  if (!v.ok) return;
  newGame({ fen: v.fen });
  if (state.frozen && overlay.corners) {
    const corners = editorPending?.corners || overlay.corners;
    const rotation = editorPending?.rotation ?? state.calib?.rotation ?? rotationFromViewpoint(corners);
    state.calib = { corners, rotation };
    overlay.corners = corners;
    overlay.rotation = rotation;
    // this photo shows the new position: the next photo is compared with it
    const img = photoPixels();
    state.prevDesc = sampleBoard(img, boardHomography(corners, rotation, img.w, img.h));
    state.prevCorners = corners;
    drawOverlayMarks();
  }
  editorPending = null;
}

/* ---------------- wiring ---------------- */
function setUserColor(c) {
  state.userColor = c;
  localStorage.setItem('cs.color', c);
  document.querySelectorAll('.side-switch button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.color === c)));
  onPositionChanged();
}

document.querySelectorAll('.side-switch button').forEach((b) => b.addEventListener('click', () => setUserColor(b.dataset.color)));
$('btn-camera').onclick = () => startCamera();
$('btn-demo').onclick = () => startDemo();
$('btn-stop').onclick = () => stopLive();
$('btn-shoot').onclick = () => takePhoto();
$('btn-retake').onclick = () => unfreeze();
for (const id of ['file-input', 'file-input-welcome']) {
  $(id).addEventListener('change', (e) => { uploadPhoto(e.target.files[0]); e.target.value = ''; });
}
$('btn-corners').onclick = () => {
  if (!state.frozen) return;
  if (overlay.editing) { setEditing(false); analyzePhoto({ corners: overlay.corners }); return; }
  if (!overlay.corners) overlay.corners = defaultCorners();
  setEditing(true);
  setStatus('idle', 'Премести 4-те точки върху ъглите на игралното поле');
};
$('camera-select').onchange = (e) => startCamera(e.target.value);
$('btn-new').onclick = () => newGame();
$('btn-played').onclick = () => {
  const best = state.analysis?.lines?.[0];
  if (!best || state.analysis.fen !== state.game.fen()) return;
  const uci = best.pv[0];
  manualMove(uci.slice(0, 2), uci.slice(2, 4), uci[4]);
  toast('Записах хода. Снимай отново, когато противникът изиграе своя.');
};
$('btn-edit').onclick = () => openEditor();
$('btn-recognize').onclick = () => recognizeWholePosition(state.choiceCorners || overlay.corners);
$('btn-undo').onclick = () => undoMove();
$('btn-copy-pgn').onclick = async () => {
  const pgn = state.game.pgn() || '*';
  try { await navigator.clipboard.writeText(pgn); toast('PGN е копиран.'); }
  catch { toast('Не успях да копирам. Браузърът не позволи достъп до клипборда.'); }
};

// settings dialog
$('btn-settings').onclick = () => {
  $('set-time').value = settings.time;
  $('set-lines').value = String(settings.lines);
  $('set-grid').checked = settings.grid;
  $('set-sound').checked = settings.sound;
  $('set-voice').checked = settings.voice;
  $('settings-dialog').showModal();
};
$('set-time').onchange = (e) => {
  settings.time = e.target.value; saveSettings();
  if (state.analysis) { state.analysis = null; onPositionChanged(); }
};
$('set-lines').onchange = (e) => {
  settings.lines = +e.target.value; saveSettings();
  engine.setMultiPV(settings.lines);
  if (state.analysis) { state.analysis = null; onPositionChanged(); }
};
$('set-grid').onchange = (e) => { settings.grid = e.target.checked; overlay.showGrid = settings.grid; overlay.draw(); saveSettings(); };
$('set-sound').onchange = (e) => { settings.sound = e.target.checked; saveSettings(); };
$('set-voice').onchange = (e) => { settings.voice = e.target.checked; saveSettings(); };

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea') || document.querySelector('dialog[open]')) return;
  if (e.key === 'z' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); undoMove(); }
  if ((e.key === ' ' || e.key === 'Enter') && state.live && !state.frozen && e.target === document.body) { e.preventDefault(); takePhoto(); }
});

window.addEventListener('resize', () => overlay.resize());

/* ---------------- boot ---------------- */
setUserColor(state.userColor);
updateUI();
engine.init().catch((err) => {
  console.error(err);
  $('mc-engine').textContent = 'Stockfish не се зареди — отвори сайта през уеб сървър (виж README).';
});
if (new URLSearchParams(location.search).has('demo')) startDemo();

// expose for debugging in the console
window.chessEye = { state, engine, overlay, settings, takePhoto, get demo() { return demo; } };
