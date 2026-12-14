// End-to-end vision tests: the simulator draws the board in perspective with
// noise, a hand and exposure drift; the real sampler/tracker/matcher have to
// recognise each move from pixels alone.

import { test, assert, eq } from './harness.js';
import { Chess } from '../vendor/chessjs/chess.js';
import { SimulatedBoard } from '../src/sources/simulator.js';
import { SquareSampler } from '../src/vision/sampler.js';
import { BoardTracker } from '../src/vision/tracker.js';
import { detectOrientation } from '../src/vision/orientation.js';
import { cellsToSquares, spillMap } from '../src/vision/geometry.js';
import { buildCandidates, rankCandidates, decide } from '../src/vision/matcher.js';
import { VISION, MATCH } from '../src/config.js';

function setup(azimuth, elevation = 58) {
  const sim = new SimulatedBoard({ azimuth, elevation, interactive: false });
  const sampler = new SquareSampler({ samplesPerSide: VISION.samplesPerSide, inset: VISION.sampleInset });
  sampler.setCorners(sim.trueCorners(), sim.width, sim.height);
  const tracker = new BoardTracker(VISION);
  return { sim, sampler, tracker };
}

const frame = (env) => env.tracker.push(env.sampler.sample(env.sim.grab()));

/** Physically make a move in the simulator (hand in, piece moves, hand out) and wait for the board to settle. */
function physicalMove(env, steps) {
  let settled = null;
  const on = (e) => (settled = e.detail);
  env.tracker.addEventListener('settled', on);
  for (const [from, to] of steps) {
    env.sim.hand = from ? [from.charCodeAt(0) - 96.5, Number(from[1]) - 0.5] : [-1, 4];
    frame(env);
    frame(env);
    env.sim.place(from, to);
    env.sim.hand = to ? [to.charCodeAt(0) - 96.5, Number(to[1]) - 0.5] : [-1, 4];
    frame(env);
    frame(env);
  }
  env.sim.hand = null;
  for (let i = 0; i < VISION.stableFrames + 12 && !settled; i++) frame(env);
  env.tracker.removeEventListener('settled', on);
  return settled;
}

function recognise(env, chess, settled, rotation, expectedKey) {
  const change = cellsToSquares(settled.change, rotation);
  // Like the app: overlap from tall pieces is allowed for (spill map).
  const spill = spillMap(env.sim.trueCorners(), rotation);
  const pillar = settled.pillarChange ? cellsToSquares(settled.pillarChange, rotation) : null;
  const ranked = rankCandidates(buildCandidates(chess.fen(), chess.moves({ verbose: true })), change, MATCH, spill, pillar);
  return decide({ ranked, maxChange: settled.maxChange, changedCount: settled.changedCount }, MATCH, VISION, expectedKey);
}

test('simulator ground truth: rotation follows the camera position', () => {
  eq([0, 75, 180, 262].map((az) => setup(az).sim.trueRotation()), [0, 1, 2, 3]);
});

for (const az of [0, 75, 180, 262, 35, 130, 310]) {
  test(`orientation is detected from the starting position (camera at ${az}°)`, () => {
    const env = setup(az);
    const f = env.sampler.sample(env.sim.grab());
    const o = detectOrientation(f, env.sampler.perCell);
    eq(o.rotation, env.sim.trueRotation(), `rotation`);
    assert(o.looksLikeStart, 'should look like a starting position');
  });
}

const GAME = [
  // [moves on the board as [from, to] steps, expected key]
  [[['e2', 'e4']], 'e2e4'],
  [[['a7', 'a6']], 'a7a6'],
  [[['e4', 'e5']], 'e4e5'],
  [[['d7', 'd5']], 'd7d5'],
  [[['e5', 'd6'], ['d5', null]], 'e5d6'], // en passant: pawn across, then remove the captured pawn
  [[['g8', 'f6']], 'g8f6'],
  [[['g1', 'f3']], 'g1f3'],
  [[['c7', 'd6']], 'c7d6'], // capture
  [[['f1', 'c4']], 'f1c4'],
  [[['b8', 'c6']], 'b8c6'],
  [[['e1', 'g1'], ['h1', 'f1']], 'e1g1'], // castling
  [[['f6', 'e4']], 'f6e4'],
];

for (const [az, el] of [[75, 58], [20, 50], [110, 65], [200, 55]]) {
  test(`a game's moves are recognised from pixels (camera ${az}°, ${el}° up)`, () => {
    const env = setup(az, el);
    const start = env.sampler.sample(env.sim.grab());
    const { rotation } = detectOrientation(start, env.sampler.perCell);
    eq(rotation, env.sim.trueRotation(), 'rotation');
    for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
    env.tracker.setReference(env.tracker.latest);
    const chess = new Chess();
    for (const [steps, key] of GAME) {
      const settled = physicalMove(env, steps);
      assert(settled, `${key}: board never settled`);
      const d = recognise(env, chess, settled, rotation);
      const top = d.candidates.map((c) => `${c.key}:${c.cost.toFixed(2)}`).join(' ');
      eq(`${d.status} ${d.best?.key}`, `confident ${key}`, `${key} [${top}] max=${settled.max.toFixed(0)}`);
      chess.move({ from: key.slice(0, 2), to: key.slice(2, 4) });
      env.tracker.setReference(settled.features);
    }
  });
}

test('half-done castling is not accepted; finishing it is', () => {
  const env = setup(75);
  for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
  const chess = new Chess('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
  env.sim.setPosition(chess.fen());
  for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
  env.tracker.setReference(env.tracker.latest);
  const rot = env.sim.trueRotation();
  const half = physicalMove(env, [['e1', 'g1']]);
  const d1 = recognise(env, chess, half, rot);
  assert(d1.status !== 'confident', `king-only accepted as ${d1.best?.key}`);
  const full = physicalMove(env, [['h1', 'f1']]);
  const d2 = recognise(env, chess, full, rot);
  const top = d2.candidates.map((c) => `${c.key}:${c.cost.toFixed(2)}`).join(' ');
  eq(`${d2.status} ${d2.best?.key}`, 'confident e1g1', top);
});

test('a hand passing over without moving anything changes nothing', () => {
  const env = setup(75);
  for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
  env.tracker.setReference(env.tracker.latest);
  let settled = null;
  env.tracker.addEventListener('settled', (e) => (settled = e.detail));
  env.sim.hand = [4, 4];
  frame(env);
  frame(env);
  env.sim.hand = null;
  for (let i = 0; i < VISION.stableFrames + 12; i++) frame(env);
  assert(settled, 'should settle');
  const d = recognise(env, new Chess(), settled, env.sim.trueRotation());
  eq(d.status, 'none', `max=${settled.max.toFixed(1)}`);
});

// 2026-12-11: a player held their sleeved forearm still across a dozen
// squares for a moment after dxe5. The arm counted as camera noise, so the
// camera judged the board with it there (and here, nothing at all looked
// changed: the arm and the move would have become the new reference).
for (const [az, hand] of [[75, [3.5, 4.5]], [0, [4.5, 2.5]], [180, [3.5, 4.5]]]) {
  test(`a forearm held still over the board isn't judged; the move is read once it's gone (camera ${az}°)`, () => {
    const env = setup(az);
    const rot = env.sim.trueRotation();
    for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
    env.tracker.setReference(env.tracker.latest);
    const looks = [];
    env.tracker.addEventListener('settled', (e) => looks.push(e.detail));
    // The board sits still for a while first: the camera learns its usual noise.
    for (let i = 0; i < VISION.usualNoiseMinLooks * VISION.idleLookFrames + 1; i++) frame(env);
    env.sim.place('e2', 'e4');
    env.sim.armWidth = 2.5;
    env.sim.hand = hand;
    looks.length = 0;
    for (let i = 0; i < VISION.stableFrames + 2; i++) frame(env);
    assert(looks.length, 'should look with the arm still there');
    const withArm = recognise(env, new Chess(), looks[0], rot);
    eq(withArm.status, 'busy', `noise ${looks[0].noise.toFixed(1)}, changed ${looks[0].changedCount}, max ${looks[0].maxChange.toFixed(2)}`);
    env.sim.hand = null;
    looks.length = 0;
    for (let i = 0; i < VISION.stableFrames + 12 && !looks.length; i++) frame(env);
    assert(looks.length, 'should look again once the arm is gone');
    const d = recognise(env, new Chess(), looks[0], rot);
    eq(`${d.status} ${d.best?.key}`, 'confident e2e4');
  });
}

test('something left over the board is waited on for a while, not forever', () => {
  const env = setup(75);
  const rot = env.sim.trueRotation();
  for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
  env.tracker.setReference(env.tracker.latest);
  const looks = [];
  env.tracker.addEventListener('settled', (e) => looks.push(e.detail));
  for (let i = 0; i < VISION.usualNoiseLooks * VISION.idleLookFrames + 1; i++) frame(env);
  env.sim.armWidth = 2.5;
  env.sim.hand = [3.5, 4.5];
  looks.length = 0;
  const status = (l) => recognise(env, new Chess(), l, rot).status;
  for (let i = 0; i < 20 * VISION.idleLookFrames && (looks.length < 2 || status(looks.at(-1)) === 'busy'); i++) frame(env);
  const statuses = looks.map(status);
  // About half a minute of looks (one every idleLookFrames) before it's the new normal.
  assert(statuses.length >= 6 && statuses.slice(0, -1).every((s) => s === 'busy'), statuses.join(' '));
  assert(statuses.at(-1) !== 'busy', `still waiting after ${statuses.length} looks`);
});

test('two players: back-to-back moves are recognised from pixels', () => {
  const env = setup(80);
  const rot = env.sim.trueRotation();
  for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
  env.tracker.setReference(env.tracker.latest);
  const chess = new Chess();
  // White plays e4 and Black answers e5 before the board goes still.
  const settled = physicalMove(env, [['e2', 'e4'], ['e7', 'e5']]);
  const change = cellsToSquares(settled.change, rot);
  const followUps = (m) => new Chess(m.after).moves({ verbose: true });
  const ranked = rankCandidates(buildCandidates(chess.fen(), chess.moves({ verbose: true }), followUps), change, MATCH, spillMap(env.sim.trueCorners(), rot), cellsToSquares(settled.pillarChange, rot));
  const d = decide({ ranked, maxChange: settled.maxChange, changedCount: settled.changedCount }, MATCH, VISION);
  eq(`${d.status} ${d.best?.key}`, 'confident e2e4 e7e5');
});

// Game 5 of 2026-12-05: ...Bxb2+ came while Qxb5 was still being read, and
// sat unseen until it was put in by hand.
for (const replyWhen of ['board still again before the read is done', 'hand just gone when the read is done']) {
  test(`two players: a reply made while the last move is being read is seen (${replyWhen})`, () => {
    const env = setup(80);
    const rot = env.sim.trueRotation();
    for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
    env.tracker.setReference(env.tracker.latest);
    const chess = new Chess();
    const first = physicalMove(env, [['e2', 'e4']]);
    eq(`${recognise(env, chess, first, rot).status}`, 'confident');
    // The app starts reading e4; Black answers meanwhile.
    env.tracker.busy = true;
    let settled = null;
    env.tracker.addEventListener('settled', (e) => (settled = e.detail));
    if (replyWhen.startsWith('board still')) {
      eq(physicalMove(env, [['e7', 'e5']]), null, 'no look while the app is busy');
    } else {
      env.sim.hand = [4.5, 6.5];
      frame(env);
      frame(env);
      env.sim.place('e7', 'e5');
      frame(env);
      env.sim.hand = null;
      frame(env);
      frame(env);
    }
    // e4 is accepted: the board it was read from becomes the reference.
    chess.move('e4');
    env.tracker.setReference(first.features);
    env.tracker.busy = false;
    for (let i = 0; i < VISION.stableFrames + 12 && !settled; i++) frame(env);
    assert(settled, 'the camera should look again without anything else moving');
    const d = recognise(env, chess, settled, rot);
    eq(`${d.status} ${d.best?.key}`, 'confident e7e5');
  });
}

test('while the board is still the camera looks now and then; a move it never saw being made is read', () => {
  const env = setup(80);
  const rot = env.sim.trueRotation();
  for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
  env.tracker.setReference(env.tracker.latest);
  let looks = [];
  env.tracker.addEventListener('settled', (e) => looks.push(e.detail));
  // Nothing moves: one look every idleLookFrames, and it sees nothing.
  for (let i = 0; i < 2 * VISION.idleLookFrames + 1; i++) frame(env);
  eq(looks.length, 2, 'looks while still');
  assert(looks.every((l) => l.idle), 'marked idle');
  eq(recognise(env, new Chess(), looks[1], rot).status, 'none');
  // e4 is played while no frames come through, so no movement is ever seen.
  env.sim.place('e2', 'e4');
  env.tracker.resetFrames();
  looks = [];
  for (let i = 0; i < VISION.idleLookFrames + 1; i++) frame(env);
  assert(looks.length, 'should look again within idleLookFrames');
  const d = recognise(env, new Chess(), looks[0], rot);
  eq(`${d.status} ${d.best?.key}`, 'confident e2e4');
});

import { kingSignalCandidates } from '../src/vision/matcher.js';
import { boardFitScore } from '../src/vision/orientation.js';
import { cellMapForRotation } from '../src/vision/geometry.js';

test('kings in the centre are recognised from pixels', () => {
  const env = setup(75);
  const rot = env.sim.trueRotation();
  for (let i = 0; i < VISION.stableFrames + 1; i++) frame(env);
  env.tracker.setReference(env.tracker.latest);
  const chess = new Chess();
  const settled = physicalMove(env, [['e1', 'e4'], ['e8', 'd5']]);
  const cands = [...buildCandidates(chess.fen(), chess.moves({ verbose: true })), ...kingSignalCandidates(chess.fen())];
  const ranked = rankCandidates(cands, cellsToSquares(settled.change, rot), MATCH, spillMap(env.sim.trueCorners(), rot), cellsToSquares(settled.pillarChange, rot));
  const d = decide({ ranked, maxChange: settled.maxChange, changedCount: settled.changedCount }, MATCH, VISION);
  eq(`${d.status} ${d.best?.signal}`, 'confident 1-0');
});

test('after a game, the board being set up again is recognised as a new game', () => {
  const env = setup(75);
  const rot = env.sim.trueRotation();
  const chess = new Chess();
  for (const m of ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Bb4+']) chess.move(m);
  const mask = (fen) => {
    const placement = new Chess(fen).board().flat();
    const occ = new Array(64).fill(false);
    const map = cellMapForRotation(rot);
    // board() runs a8..h1; convert to a1 = 0 indexing
    placement.forEach((p, k) => {
      if (!p) return;
      const sq = (7 - Math.floor(k / 8)) * 8 + (k % 8);
      occ[map[sq]] = true;
    });
    return occ;
  };
  const score = (fen) => boardFitScore(env.sampler.sample(env.sim.grab()), env.sampler.perCell, { occupied: mask(fen) }).separation;
  env.sim.setPosition(chess.fen());
  const finalLooksStart = score(new Chess().fen());
  const finalLooksFinal = score(chess.fen());
  assert(!(finalLooksStart > 1.5 && finalLooksStart > finalLooksFinal + 1), 'final position mistaken for a new game');
  env.sim.setPosition(new Chess().fen());
  const resetStart = score(new Chess().fen());
  const resetFinal = score(chess.fen());
  assert(resetStart > 1.5 && resetStart > resetFinal + 1, `reset board not recognised (${resetStart.toFixed(1)} vs ${resetFinal.toFixed(1)})`);
});

import { runBench, KNIGHT_GAMES, GAMES, SIDE_VIEW } from './bench.js';

// The wooden-set benchmark (light pieces on light squares are faint), as a
// regression guard for detection tuning. Before tuning: 43/58 with 2 wrong.
test('wooden set: whole games read with at most 4 unsure moves and none wrong', async () => {
  const r = await runBench({ style: 'wood', azimuth: 75, elevation: 58, noise: 8, retries: 2 });
  assert(r.wrong === 0, `wrong moves accepted: ${r.misses.join('; ')}`);
  assert(r.correct >= 54, `${r.correct}/58 correct: ${r.misses.join('; ')}`);
});

// Knight moves from the back row. Seen from behind the other player, the
// knight's square is hidden behind its pawn and the knight landing overlaps
// the pawn's square, so it used to look exactly like the pawn move.
// Also from the side with a low tripod: each back row then lines up
// front-to-back from the camera and tall pieces overlap two squares behind.
for (const [azimuth, elevation] of [[0, 45], [180, 45], [20, 45], [90, 30], [270, 30], [105, 30]]) {
  test(`knight moves read (camera ${azimuth}°, ${elevation}° up)`, async () => {
    const r = await runBench({ azimuth, elevation, retries: 2, games: KNIGHT_GAMES });
    assert(r.wrong === 0, `wrong moves accepted: ${r.misses.join('; ')}`);
    assert(r.correct >= 21, `${r.correct}/22 correct: ${r.misses.join('; ')}`);
  });
}

// The recommended setup (see bench.js SIDE_VIEW): side view, ~50° up,
// portrait, 0.5× lens, wooden set, ordinary and noisy (ultra-wide) camera.
for (const noise of [8, 14]) {
  test(`recommended setup: every benchmark move read (camera noise ${noise})`, async () => {
    const r = await runBench({ ...SIDE_VIEW, noise, retries: 2, games: [...GAMES, ...KNIGHT_GAMES] });
    assert(r.wrong === 0, `wrong moves accepted: ${r.misses.join('; ')}`);
    assert(r.correct >= 78, `${r.correct}/80 correct: ${r.misses.join('; ')}`);
  });
}
