// Шахматно око — main controller. Wires camera → vision → tracker → engine → UI.

import { Chess, validateFen } from '../vendor/chess.js';
import { Camera } from './camera.js';
import { DemoCamera } from './demo.js';
import { Engine } from './engine.js';
import { BoardView, PIECE_URL } from './board-view.js';
import { Overlay } from './overlay.js';
import { MoveTracker, awayDirection } from './tracker.js';
import { FrameGrabber, sampleBoard, scanOccupancy, detectOrientation } from './vision.js';
import { detectBoard } from './detect.js';
import { boardHomography } from './geometry.js';

const $ = (id) => document.getElementById(id);
const START_FEN = new Chess().fen();

/* ---------------- state ---------------- */
const saved = JSON.parse(localStorage.getItem('cs.settings') || '{}');
const settings = { time: '3000', lines: 3, sens: 'normal', grid: true, debug: false, sound: true, voice: false, ...saved };
const state = {
  userColor: localStorage.getItem('cs.color') || 'w',
  game: new Chess(),
  calib: JSON.parse(localStorage.getItem('cs.calib') || 'null'),  // { corners, rotation }
  source: null,          // 'camera' | 'demo'
  live: false,
  autoOrient: false,
  lastDesc: null,
  analysis: null,        // { fen, lines, done }
  spokenFen: null,
  detecting: false,
  detectTries: 0,
};

const video = $('video');
const camera = new Camera(video);
const grabber = new FrameGrabber(480);
const detectGrabber = new FrameGrabber(720);
let demo = null;

/* ---------------- UI components ---------------- */
const twin = new BoardView($('twin-board'), {
  canMove: (sq) => { const p = state.game.get(sq); return !!p && p.color === state.game.turn() && !state.game.isGameOver(); },
  targets: (sq) => state.game.moves({ square: sq, verbose: true }).map((m) => m.to),
  onMove: (from, to) => manualMove(from, to),
});

const overlay = new Overlay($('overlay'), {
  onCornersChange: (corners, rotation) => setCalibration(corners, rotation, { keepEditing: true }),
});
overlay.showGrid = settings.grid;

const tracker = new MoveTracker(() => state.game, {
  moves: (moves, info) => onTrackedMoves(moves, info),
  status: (s, extra) => onTrackerStatus(s, extra),
  rotate: (k) => {
    if (!state.calib) return;
    setCalibration(state.calib.corners, (state.calib.rotation + k) % 4, { keepTracker: true });
    toast('Обърнах посоката на дъската — ходът пасва само така. Поле a1 е отбелязано във видеото.', { ms: 5000 });
  },
});
tracker.sensitivity = settings.sens;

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

/* ---------------- calibration ---------------- */
function setCalibration(corners, rotation, { keepEditing = false, autoOrient = false, keepTracker = false } = {}) {
  state.calib = corners ? { corners, rotation } : null;
  if (state.calib) localStorage.setItem('cs.calib', JSON.stringify(state.calib));
  else localStorage.removeItem('cs.calib');
  overlay.corners = corners;
  overlay.rotation = rotation;
  if (!keepEditing) setEditing(false);
  if (autoOrient) state.autoOrient = true;
  if (!keepTracker) { updateAwayDirection(); tracker.reset(); }
  overlay.draw();
  updateSteps();
  refreshAnalysisUI();
}

function updateAwayDirection() {
  if (!state.calib) return;
  const H = boardHomography(state.calib.corners, state.calib.rotation, video.videoWidth || 1280, video.videoHeight || 720);
  if (H) tracker.setAwayDirection(...awayDirection(H));
}

function setEditing(on) {
  overlay.editing = on;
  $('stage').classList.toggle('editing', on);
  $('btn-corners').setAttribute('aria-pressed', String(on));
  $('btn-corners').querySelector('span').textContent = on ? 'Готово' : 'Нагласи ъглите';
  if (!on && state.calib) tracker.reset();
  overlay.draw();
  updateStatus();
}

function defaultCorners() {
  const vw = video.videoWidth || 4, vh = video.videoHeight || 3;
  const s = 0.7 * Math.min(vw, vh);
  const hx = s / vw / 2, hy = s / vh / 2;
  return [[0.5 - hx, 0.5 + hy], [0.5 + hx, 0.5 + hy], [0.5 + hx, 0.5 - hy], [0.5 - hx, 0.5 - hy]];
}

async function runDetection({ quiet = false } = {}) {
  if (state.detecting || !state.live) return false;
  state.detecting = true;
  if (!quiet) $('btn-detect').disabled = true;
  try {
    await new Promise((r) => setTimeout(r, 30));
    const img = detectGrabber.grab(video);
    if (!img) return false;
    const t0 = performance.now();
    const res = detectBoard(img);
    console.info('[detect]', res.error || `ok, ${res.inliers} точки`, `${Math.round(performance.now() - t0)} ms`);
    if (res.corners) {
      setCalibration(res.corners, 0, { autoOrient: true });
      toast('Дъската е намерена. Ако мрежата не пасва точно, премести ъглите.');
      return true;
    }
    if (!quiet) {
      toast('Не намерих дъската. Премести четирите ъгъла на ръка върху ъглите на игралното поле.', { ms: 5000 });
      if (!state.calib) setCalibration(defaultCorners(), 0, { autoOrient: true });
      setEditing(true);
    }
    return false;
  } finally {
    state.detecting = false;
    $('btn-detect').disabled = false;
  }
}

/* ---------------- camera / demo ---------------- */
async function startCamera(deviceId) {
  $('camera-error').hidden = true;
  if (!Camera.supported()) {
    showCameraError('Този браузър не дава достъп до камера. Пробвай с Chrome, Safari, Edge или Firefox.');
    return;
  }
  try {
    stopDemo();
    await camera.start(deviceId);
    state.source = 'camera';
    await goLive();
    fillCameraList();
  } catch (err) {
    console.error(err);
    showCameraError(Camera.explain(err));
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
  // the demo starts from the initial position
  newGame({ quiet: true });
  await goLive();
  $('camera-select').hidden = true;
}

function stopDemo() {
  if (demo) { demo.stop(); demo = null; }
}

async function goLive() {
  state.live = true;
  $('welcome').hidden = true;
  $('stage-tools').hidden = false;
  $('stage-status').hidden = false;
  $('stage').style.setProperty('--arn', (video.videoWidth / video.videoHeight || 4 / 3).toFixed(4));
  if (state.calib && state.source === 'camera') {
    overlay.corners = state.calib.corners;
    overlay.rotation = state.calib.rotation;
    updateAwayDirection();
  } else {
    overlay.corners = null;
    state.calib = null;
    // try to find the board automatically a few times
    state.detectTries = 0;
    const attempt = async () => {
      if (!state.live || state.calib || overlay.editing) return;
      state.detectTries++;
      const ok = await runDetection({ quiet: state.detectTries < 4 });
      if (!ok && state.detectTries < 4) setTimeout(attempt, 1200);
    };
    setTimeout(attempt, 900);
  }
  tracker.reset();
  overlay.resize();
  updateSteps();
  updateStatus();
  loop();
}

function stopLive() {
  state.live = false;
  camera.stop();
  stopDemo();
  $('welcome').hidden = false;
  $('stage-tools').hidden = true;
  $('stage-status').hidden = true;
  overlay.corners = null;
  overlay.draw();
  updateSteps();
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

/* ---------------- frame loop ---------------- */
let lastProc = 0, looping = false;
function loop() {
  if (looping) return;
  looping = true;
  const step = (now) => {
    if (!state.live) { looping = false; return; }
    if (now - lastProc >= 80) {
      lastProc = now;
      processFrame(now);
    }
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback((t) => step(performance.now()));
    else requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function processFrame(now) {
  if (!state.calib || overlay.editing || state.detecting) return;
  const img = grabber.grab(video);
  if (!img) return;
  const H = boardHomography(state.calib.corners, state.calib.rotation, img.w, img.h);
  if (!H) return;
  const desc = sampleBoard(img, H, state.lastDesc && state.lastDesc.length ? state.lastDesc : undefined);
  state.lastDesc = desc;
  tracker.process(desc, now);
  if (settings.debug) drawOverlayMarks();
}

/* ---------------- tracker events ---------------- */
function onTrackerStatus(s, extra) {
  if (s === 'watching' && extra.baseline && state.autoOrient) {
    state.autoOrient = false;
    if (state.game.fen() === START_FEN && state.lastDesc) maybeAutoOrient();
  }
  if (s === 'mismatch') {
    toast('Виждам промяна, която не е позволен ход. Поправи фигурите или въведи хода на дигиталната дъска.', { ms: 6000, action: 'Приеми дъската', onAction: () => tracker.rebaseline() });
  }
  if (s === 'ambiguous' && extra.candidates) {
    toast(`Неясен ход: ${extra.candidates.join(' или ')}. Въведи го на дигиталната дъска.`, { ms: 5000 });
  }
  updateStatus();
  drawOverlayMarks();
}

function maybeAutoOrient() {
  const img = grabber.grab(video);
  if (!img) return;
  const H0 = boardHomography(state.calib.corners, 0, img.w, img.h);
  const desc0 = sampleBoard(img, H0);
  const { rotation, confidence } = detectOrientation(desc0);
  console.info('[orient]', rotation, confidence.toFixed(2));
  if (confidence > 0.25 && rotation !== state.calib.rotation) {
    setCalibration(state.calib.corners, rotation);
    toast('Обърнах посоката: белите са от страната на поле a1.');
  }
}

function onTrackedMoves(moves) {
  for (const m of moves) {
    let played;
    try { played = state.game.move({ from: m.from, to: m.to, promotion: m.promotion || undefined }); } catch { played = null; }
    if (!played) { tracker.rebaseline(); break; }
    beep(played.color === state.userColor ? 660 : 880);
    if (played.promotion) {
      toast(`Произвеждане: ${PIECE_NAME[played.promotion]}. Друга фигура?`, {
        ms: 7000, action: 'Смени', onAction: () => choosePromotion(played),
      });
    } else {
      toast(`Разпознат ход: ${moveLabel(played)}`, { ms: 2200 });
    }
  }
  if (demo && state.source === 'demo') demo.paused = false;
  onPositionChanged();
}

function moveLabel(m) {
  const num = Math.ceil(state.game.history().length / 2);
  return `${num}.${m.color === 'b' ? '..' : ''} ${m.san}`;
}

function choosePromotion(played) {
  const opts = ['q', 'r', 'b', 'n'];
  const next = opts[(opts.indexOf(played.promotion) + 1) % 4];
  state.game.undo();
  const m = state.game.move({ from: played.from, to: played.to, promotion: next });
  toast(`Произвеждане: ${PIECE_NAME[next]}.`, { ms: 6000, action: 'Смени', onAction: () => choosePromotion(m) });
  onPositionChanged();
}

/* ---------------- game actions ---------------- */
function manualMove(from, to, promo) {
  const g = state.game;
  const options = g.moves({ square: from, verbose: true }).filter((m) => m.to === to);
  if (!options.length) return;
  const m = g.move({ from, to, promotion: options.some((o) => o.promotion) ? (promo || 'q') : undefined });
  tracker.rebaseline();
  if (m.promotion) toast('Произвеждане: Дама.', { action: 'Смени', onAction: () => choosePromotion(m), ms: 6000 });
  onPositionChanged();
}

function newGame({ quiet = false, fen = START_FEN } = {}) {
  state.game = new Chess(fen);
  state.analysis = null;
  state.spokenFen = null;
  tracker.reset();
  if (fen === START_FEN && state.calib) state.autoOrient = true;
  demo?.reset(fen === START_FEN ? undefined : fen);
  if (!quiet) toast(fen === START_FEN ? 'Нова партия. Подреди началната позиция и задръж дъската неподвижна за миг.' : 'Позицията е зададена. Камерата следи от тук нататък.');
  onPositionChanged();
}

function undoMove() {
  const m = state.game.undo();
  if (!m) return;
  tracker.rebaseline();
  toast(`Върнах ${m.san}. Върни го и на истинската дъска.`, { ms: 4000 });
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
  updateSteps();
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
    setWait('Ход на противника', 'Чакам противника да изиграе своя ход на дъската.');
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
  if (tracker.state === 'mismatch' || settings.debug) {
    for (const s of tracker.changed || []) squares.push({ sq: String.fromCharCode(97 + (s & 7)) + ((s >> 3) + 1), kind: 'alert' });
  }
  const best = overlay.arrows[0];
  if (best) squares.push({ sq: best.from, kind: 'from' }, { sq: best.to, kind: 'to' });
  overlay.squares = squares;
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

function updateSteps() {
  const steps = document.querySelectorAll('#setup-steps li');
  const done = {
    camera: state.live,
    board: state.live && !!state.calib && !overlay.editing,
    position: state.live && !!state.calib && !!tracker.ref,
  };
  $('setup-steps').classList.toggle('all-done', done.camera && done.board && done.position);
  let activeSet = false;
  steps.forEach((li) => {
    const k = li.dataset.step;
    li.classList.toggle('done', done[k]);
    const active = !done[k] && !activeSet;
    li.classList.toggle('active', active);
    if (active) activeSet = true;
  });
}

const STATUS_TEXT = {
  waiting: 'Задръж дъската неподвижна…',
  watching: 'Следя дъската',
  moving: 'Движение — изчаквам',
  obstructed: 'Нещо закрива дъската',
  mismatch: 'Не разпознах хода',
  ambiguous: 'Неясен ход',
};
function updateStatus() {
  const el = $('stage-status');
  let s = tracker.state, text = STATUS_TEXT[s] || '';
  if (!state.calib) { s = 'idle'; text = state.detecting ? 'Търся дъската…' : 'Нагласи дъската'; }
  else if (overlay.editing) { s = 'idle'; text = 'Премести ъглите върху ъглите на полето'; }
  else if (!tracker.ref) { s = 'waiting'; text = STATUS_TEXT.waiting; }
  el.dataset.state = s;
  $('status-text').textContent = text;
  updateSteps();
}

/* ---------------- editor ---------------- */
let editorView, editorBoard, editorTool = 'wP';
function openEditor() {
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
  editorBoard = state.game.board().map((r) => r.map((p) => (p ? { ...p } : null)));
  editorMarks = {};
  document.querySelector(`input[name="ed-turn"][value="${state.game.turn()}"]`).checked = true;
  editorView.orientation = state.userColor;
  renderEditor();
  dlg.showModal();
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
  let rows = [];
  for (let r = 0; r < 8; r++) {
    let row = '', empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = editorBoard[r][f];
      if (!p) { empty++; continue; }
      if (empty) { row += empty; empty = 0; }
      row += p.color === 'w' ? p.type.toUpperCase() : p.type;
    }
    if (empty) row += empty;
    rows.push(row);
  }
  const at = (sq) => { const p = editorBoard[8 - +sq[1]][sq.charCodeAt(0) - 97]; return p ? p.color + p.type : ''; };
  let castle = '';
  if (at('e1') === 'wk') { if (at('h1') === 'wr') castle += 'K'; if (at('a1') === 'wr') castle += 'Q'; }
  if (at('e8') === 'bk') { if (at('h8') === 'br') castle += 'k'; if (at('a8') === 'br') castle += 'q'; }
  const turn = document.querySelector('input[name="ed-turn"]:checked').value;
  const fen = `${rows.join('/')} ${turn} ${castle || '-'} - 0 1`;
  const v = validateFen(fen);
  if (!v.ok) return { ok: false, fen, error: explainFenError(v.error) };
  // the side not to move must not be in check
  const g = new Chess(fen);
  const flipped = fen.replace(/ [wb] /, turn === 'w' ? ' b ' : ' w ');
  try { if (new Chess(flipped, { skipValidation: true }).inCheck()) return { ok: false, fen, error: 'Страната, която не е на ход, не може да е под шах.' }; } catch { /* ignore */ }
  void g;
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

function scanIntoEditor() {
  if (!state.live || !state.calib || !state.lastDesc) {
    $('ed-error').textContent = 'Пусни камерата и нагласи дъската, за да сканирам.';
    return;
  }
  const occ = scanOccupancy(state.lastDesc);
  editorMarks = {};
  occ.forEach((c, i) => { if (c) editorMarks[String.fromCharCode(97 + (i & 7)) + ((i >> 3) + 1)] = c; });
  const n = Object.keys(editorMarks).length;
  $('ed-error').textContent = n ? `Виждам ${n} фигури. Постави ги по кръговете — бял кръг е бяла фигура, черен — черна.` : 'Не виждам фигури на дъската.';
  renderEditor();
}

function applyEditor() {
  const v = editorFen();
  if (!v.ok) return;
  newGame({ fen: v.fen });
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
$('btn-detect').onclick = () => runDetection();
$('btn-corners').onclick = () => {
  if (!overlay.editing && !state.calib) setCalibration(defaultCorners(), 0, { keepEditing: true, autoOrient: true });
  setEditing(!overlay.editing);
};
$('btn-rotate').onclick = () => {
  if (!state.calib) return;
  setCalibration(state.calib.corners, (state.calib.rotation + 1) % 4, { keepEditing: overlay.editing });
  toast('Завъртях дъската на 90°. Поле a1 е отбелязано във видеото.');
};
$('camera-select').onchange = (e) => startCamera(e.target.value);
$('btn-new').onclick = () => newGame();
$('btn-played').onclick = () => {
  const best = state.analysis?.lines?.[0];
  if (!best || state.analysis.fen !== state.game.fen()) return;
  const uci = best.pv[0];
  manualMove(uci.slice(0, 2), uci.slice(2, 4), uci[4]);
  toast('Записах хода. Камерата продължава да следи от тук.');
};
$('btn-edit').onclick = () => openEditor();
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
  $('set-sens').value = settings.sens;
  $('set-grid').checked = settings.grid;
  $('set-debug').checked = settings.debug;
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
$('set-sens').onchange = (e) => { settings.sens = e.target.value; tracker.sensitivity = settings.sens; saveSettings(); };
$('set-grid').onchange = (e) => { settings.grid = e.target.checked; overlay.showGrid = settings.grid; overlay.draw(); saveSettings(); };
$('set-debug').onchange = (e) => { settings.debug = e.target.checked; saveSettings(); drawOverlayMarks(); };
$('set-sound').onchange = (e) => { settings.sound = e.target.checked; saveSettings(); };
$('set-voice').onchange = (e) => { settings.voice = e.target.checked; saveSettings(); };

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea') || document.querySelector('dialog[open]')) return;
  if (e.key === 'z' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); undoMove(); }
});

window.addEventListener('resize', () => overlay.resize());

/* ---------------- boot ---------------- */
setUserColor(state.userColor);
engine.init().catch((err) => {
  console.error(err);
  $('mc-engine').textContent = 'Stockfish не се зареди — отвори сайта през уеб сървър (виж README).';
});
if (new URLSearchParams(location.search).has('demo')) startDemo();

// expose for debugging in the console
window.chessEye = { state, tracker, engine, overlay, settings, get demo() { return demo; } };
