import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../vendor/chess.js';
import { applyH, solveHomography, invertH, boardHomography, orderCCW } from '../js/geometry.js';
import { sampleBoard, detectOrientation, scanOccupancy } from '../js/vision.js';
import { MoveTracker, awayDirection } from '../js/tracker.js';
import { detectBoard } from '../js/detect.js';
import { makeScene, render } from './synthetic.js';

test('homography maps the 4 points exactly and inverts', () => {
  const src = [[0, 0], [8, 0], [8, 8], [0, 8]], dst = [[110, 440], [540, 430], [470, 70], [170, 80]];
  const H = solveHomography(src, dst), Hi = invertH(H);
  for (let k = 0; k < 4; k++) {
    const [x, y] = applyH(H, ...src[k]);
    assert.ok(Math.hypot(x - dst[k][0], y - dst[k][1]) < 1e-6);
    const [u, v] = applyH(Hi, x, y);
    assert.ok(Math.hypot(u - src[k][0], v - src[k][1]) < 1e-6);
  }
});

const scene = makeScene();
const trueCorners = [[110, 440], [540, 430], [470, 70], [170, 80]].map(([x, y]) => [x / 640, y / 480]);

function runGame(sans, { rotation = 0, corners = orderCCW(trueCorners), startFen } = {}) {
  const game = new Chess(startFen);       // what the tracker believes
  const truth = new Chess(startFen);      // what is physically on the board
  const recognised = [];
  const tracker = new MoveTracker(() => game, { moves: (ms) => { for (const m of ms) { game.move(m); recognised.push(m.san); } } });
  const H = boardHomography(corners, rotation, 640, 480);
  tracker.setAwayDirection(...awayDirection(H));
  let t = 0;
  const feed = (img, frames = 10) => { for (let k = 0; k < frames; k++) { tracker.process(sampleBoard(img, H), t); t += 100; } };
  feed(render(scene, truth.board()));
  for (const san of sans) {
    const m = truth.move(san);
    // a hand passes over the board, then the board is still
    feed(render(scene, truth.board(), { hand: [(m.from.charCodeAt(0) - 97) + 0.5, +m.from[1] - 0.5] }), 3);
    feed(render(scene, truth.board(), { brightness: (Math.random() - 0.5) * 10 }), 16);
  }
  return { recognised, game, tracker };
}

test('tracker recognises a full opening incl. captures, check and castling', () => {
  const sans = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Bb4+', 'Nc3', 'Nxe4', 'O-O', 'Nxc3', 'bxc3', 'Bxc3', 'Qb3', 'd5'];
  const { recognised } = runGame(sans);
  assert.deepEqual(recognised, sans);
});

test('tracker handles en passant, queenside castling and promotion', () => {
  const sans = ['e4', 'Nf6', 'e5', 'd5', 'exd6', 'Qxd6', 'd4', 'Bf5', 'Nc3', 'Nc6', 'Be3', 'O-O-O'];
  const { recognised } = runGame(sans);
  assert.deepEqual(recognised, sans);
  const promo = runGame(['a8=Q'], { startFen: '7k/P7/8/8/8/8/8/K7 w - - 0 1' });
  assert.deepEqual(promo.recognised, ['a8=Q+']);
});

test('tracker works when the camera views the board from black\'s side (rotation 2)', () => {
  // physically rotate the scene: a1 is now at the far corner
  const corners = orderCCW(trueCorners);
  const sans = ['d4', 'd5', 'c4', 'e6', 'Nc3', 'Nf6'];
  const rotScene = makeScene({ corners: [corners[2], corners[3], corners[0], corners[1]].map(([x, y]) => [x * 640, y * 480]) });
  const game = new Chess(), truth = new Chess();
  const recognised = [];
  const tracker = new MoveTracker(() => game, { moves: (ms) => { for (const m of ms) { game.move(m); recognised.push(m.san); } } });
  const H = boardHomography(corners, 2, 640, 480);
  tracker.setAwayDirection(...awayDirection(H));
  assert.deepEqual(tracker.away, [0, -1]);
  let t = 0;
  const feed = (img, n) => { for (let k = 0; k < n; k++) { tracker.process(sampleBoard(img, H), t); t += 100; } };
  feed(render(rotScene, truth.board()), 10);
  for (const san of sans) { truth.move(san); feed(render(rotScene, truth.board()), 16); }
  assert.deepEqual(recognised, sans);
});

test('orientation is detected from the starting position', () => {
  const corners = orderCCW(trueCorners);
  for (const rot of [0, 1, 2, 3]) {
    // place white on the edge that belongs to corner `rot`
    const c = [0, 1, 2, 3].map((k) => corners[(k + rot) % 4]).map(([x, y]) => [x * 640, y * 480]);
    const sc = makeScene({ corners: c });
    const img = render(sc, new Chess().board());
    const desc = sampleBoard(img, boardHomography(corners, 0, 640, 480));
    const res = detectOrientation(desc);
    assert.equal(res.rotation, rot, `rotation ${rot}`);
    assert.ok(res.confidence > 0.25, `confidence ${res.confidence}`);
  }
});

test('occupancy scan finds pieces and their colours (camera from above)', () => {
  const g = new Chess('r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4');
  const quad = [[120, 450], [520, 450], [500, 40], [140, 40]];
  const sc = makeScene({ corners: quad, height: 0.35 });
  const img = render(sc, g.board());
  const occ = scanOccupancy(sampleBoard(img, boardHomography(orderCCW(quad.map(([x, y]) => [x / 640, y / 480])), 0, 640, 480)));
  let correct = 0;
  const b = g.board();
  for (let s = 0; s < 64; s++) {
    const p = b[7 - (s >> 3)][s & 7];
    if ((p ? p.color : null) === occ[s]) correct++;
  }
  assert.ok(correct >= 60, `occupancy correct on ${correct}/64 squares`);
});

test('board is found automatically (empty and starting position)', () => {
  for (const fen of ['8/8/8/8/8/8/8/8 w - - 0 1', undefined]) {
    const g = fen ? new Chess(fen, { skipValidation: true }) : new Chess();
    const img = render(scene, g.board(), { noise: 3 });
    const res = detectBoard(img);
    assert.ok(res.corners, `detected (${res.error || ''})`);
    const truth = orderCCW(trueCorners);
    // same quad up to rotation
    let best = Infinity;
    for (let r = 0; r < 4; r++) {
      let err = 0;
      for (let k = 0; k < 4; k++) {
        const a = res.corners[(k + r) % 4], b = truth[k];
        err = Math.max(err, Math.hypot((a[0] - b[0]) * 640, (a[1] - b[1]) * 480));
      }
      best = Math.min(best, err);
    }
    assert.ok(best < 8, `corner error ${best.toFixed(1)} px`);
  }
});

test('no false moves from light changes or a hand resting on the board', () => {
  const game = new Chess(), truth = new Chess();
  const accepted = [];
  const tracker = new MoveTracker(() => game, { moves: (ms) => accepted.push(...ms.map((m) => m.san)) });
  const H = boardHomography(orderCCW(trueCorners), 0, 640, 480);
  tracker.setAwayDirection(...awayDirection(H));
  let t = 0;
  const feed = (img, n) => { for (let k = 0; k < n; k++) { tracker.process(sampleBoard(img, H), t); t += 100; } };
  feed(render(scene, truth.board()), 10);
  feed(render(scene, truth.board(), { brightness: 25 }), 15);      // lamp switched on
  feed(render(scene, truth.board(), { brightness: -20 }), 15);     // cloud
  feed(render(scene, truth.board(), { hand: [4.5, 1.5] }), 20);    // hand resting over e2
  feed(render(scene, truth.board()), 10);
  assert.deepEqual(accepted, []);
  truth.move('e4');
  feed(render(scene, truth.board()), 16);
  assert.deepEqual(accepted, ['e4']);
});

test('board is found from a rotated, off-centre view', () => {
  const quad = [[200, 60], [600, 150], [520, 460], [90, 380]];
  const sc = makeScene({ corners: quad });
  const res = detectBoard(render(sc, new Chess().board(), { noise: 3 }));
  assert.ok(res.corners, `detected (${res.error || ''})`);
  const truth = orderCCW(quad.map(([x, y]) => [x / 640, y / 480]));
  let best = Infinity;
  for (let r = 0; r < 4; r++) {
    let err = 0;
    for (let k = 0; k < 4; k++) err = Math.max(err, Math.hypot((res.corners[(k + r) % 4][0] - truth[k][0]) * 640, (res.corners[(k + r) % 4][1] - truth[k][1]) * 480));
    best = Math.min(best, err);
  }
  assert.ok(best < 8, `corner error ${best.toFixed(1)} px`);
});

function play(sans, { rotation = 0, noise = 4, sceneOpts, onRotate } = {}) {
  const sc = sceneOpts ? makeScene(sceneOpts) : scene;
  const game = new Chess(), truth = new Chess();
  const recognised = [];
  let rot = rotation;
  const tracker = new MoveTracker(() => game, {
    moves: (ms) => { for (const m of ms) { game.move(m); recognised.push(m.san); } },
    rotate: (k) => { rot = (rot + k) % 4; onRotate?.(k); },
  });
  const corners = orderCCW((sceneOpts?.corners || [[110, 440], [540, 430], [470, 70], [170, 80]]).map(([x, y]) => [x / 640, y / 480]));
  let t = 0;
  const feed = (img, n) => {
    for (let k = 0; k < n; k++) {
      const H = boardHomography(corners, rot, 640, 480);
      tracker.setAwayDirection(...awayDirection(H));
      tracker.process(sampleBoard(img, H), t); t += 100;
    }
  };
  feed(render(sc, truth.board(), { noise }), 12);
  for (const san of sans) {
    truth.move(san);
    feed(render(sc, truth.board(), { noise, hand: [3.5, 4] }), 3);
    for (let k = 0; k < 14; k++) feed(render(sc, truth.board(), { noise }), 1);   // fresh noise every frame
  }
  return { recognised, rot };
}

test('noisy phone-like video: moves still recognised, nothing invented', () => {
  const sans = ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6'];
  const { recognised } = play(sans, { noise: 14 });
  assert.deepEqual(recognised, sans);
});

test('small, far-away board (weak changes) is still tracked', () => {
  const sans = ['d4', 'Nf6', 'c4', 'e6', 'Nc3', 'Bb4'];
  const { recognised } = play(sans, { noise: 6, sceneOpts: { corners: [[250, 330], [400, 326], [380, 200], [268, 203]] } });
  assert.deepEqual(recognised, sans);
});

test('wrong a1 corner is corrected by the first move', () => {
  let rotated = 0;
  const sans = ['e4', 'e5', 'Nf3'];
  const { recognised, rot } = play(sans, { rotation: 2, onRotate: () => rotated++ });
  assert.deepEqual(recognised, sans);
  assert.equal(rot, 0);
  assert.equal(rotated, 1);
});
