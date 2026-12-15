import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../vendor/chess.js';
import { orderCCW } from '../js/geometry.js';
import { interpretPhoto } from '../js/photo.js';
import { detectBoard } from '../js/detect.js';
import { makeScene, render } from './synthetic.js';

// handheld: every photo from a different pose; white sometimes at the far side
const poses = [
  [[110, 440], [540, 430], [470, 70], [170, 80]],
  [[150, 420], [560, 450], [520, 90], [160, 60]],
  [[520, 80], [160, 70], [110, 430], [540, 440]],     // from black's side
  [[130, 400], [500, 460], [540, 110], [190, 50]],
  [[100, 450], [520, 440], [480, 60], [140, 70]],
];

function photo(board, i, height = 1) {
  const sc = makeScene({ corners: poses[i % poses.length], height });
  return render(sc, board, { noise: 6, brightness: (i % 3) * 8 - 8 });
}

function runPhotos(plies, { detect = false, height = 1 } = {}) {
  const truth = new Chess();
  let known = new Chess().fen();
  let prevDesc = null, prevCorners = null;
  const seen = [];
  for (let i = 0; i <= plies.length; i++) {
    if (i > 0) for (const san of plies[i - 1]) truth.move(san);
    const img = photo(truth.board(), i, height);
    const corners = detect ? detectBoard(img).corners : orderCCW(poses[i % poses.length].map(([x, y]) => [x / 640, y / 480]));
    assert.ok(corners, `board found in photo ${i}`);
    const res = interpretPhoto(img, corners, known, { rotation: null, userColor: 'w', prevDesc, prevCorners });
    const top = res.ranked[0];
    seen.push(top.moves.join(' '));
    known = top.fen;
    prevDesc = res.descs[top.rotation];
    prevCorners = corners;
  }
  return { seen, final: known.split(' ')[0], truth: truth.fen().split(' ')[0] };
}

test('photos: start position, then two plies between photos, camera moving', () => {
  const plies = [['e4', 'e5'], ['Nf3', 'Nc6'], ['Bb5', 'a6'], ['Bxc6', 'dxc6'], ['O-O', 'f6'], ['d4', 'exd4']];
  const r = runPhotos(plies);
  assert.deepEqual(r.seen, ['', ...plies.map((p) => p.join(' '))]);
  assert.equal(r.final, r.truth);
});

test('photos: one ply or none between photos', () => {
  const plies = [['d4'], ['Nf6'], [], ['c4', 'e6'], ['Nc3']];
  const r = runPhotos(plies);
  assert.deepEqual(r.seen, ['', ...plies.map((p) => p.join(' '))]);
});

test('photos with automatic board detection and short pieces (camera above)', () => {
  const plies = [['e4', 'c5'], ['Nf3', 'd6'], ['d4', 'cxd4'], ['Nxd4', 'Nf6']];
  const r = runPhotos(plies, { detect: true, height: 0.5 });
  assert.equal(r.final, r.truth);
});

test('photos from a phone on a stand (same pose): knight moves are told apart', () => {
  const truth = new Chess();
  let known = truth.fen(), prevDesc = null;
  const corners = orderCCW(poses[0].map(([x, y]) => [x / 640, y / 480]));
  const sc = makeScene({ corners: poses[0] });
  for (const pair of [[], ['e4', 'e5'], ['Nf3', 'Nc6'], ['Bc4', 'Nf6'], ['Ng5', 'd5']]) {
    for (const san of pair) truth.move(san);
    const res = interpretPhoto(render(sc, truth.board(), { noise: 6 }), corners, known, { prevDesc, prevCorners: corners });
    const top = res.ranked[0];
    assert.equal(top.moves.join(' '), pair.join(' '));
    assert.ok(res.confident, `confident for ${pair.join(' ')} (gap ${res.gap.toFixed(2)})`);
    known = top.fen; prevDesc = res.descs[top.rotation];
  }
});
