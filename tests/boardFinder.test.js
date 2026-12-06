// Automatic board finding, on simulated camera frames.

import { test, assert, eq } from './harness.js';
import { Chess } from '../vendor/chessjs/chess.js';
import { SimulatedBoard } from '../src/sources/simulator.js';
import { findBoard, BoardSearch } from '../src/vision/boardFinder.js';
import { fitHomography, applyHomography, homographyFromPoints, cellMapForRotation, spillMap } from '../src/vision/geometry.js';
import { placementFromFen } from '../src/vision/matcher.js';
import { VISION } from '../src/config.js';

const worstError = (found, truth) => Math.max(...found.map((c, i) => Math.hypot(c[0] - truth[i][0], c[1] - truth[i][1])));

test('least-squares homography recovers a grid from noisy points', () => {
  const H = homographyFromPoints([[0, 0], [8, 0], [8, 8], [0, 8]], [[120, 60], [510, 80], [600, 430], [40, 400]]);
  const src = [];
  const dst = [];
  for (let i = 1; i < 8; i++) {
    for (let j = 1; j < 8; j++) {
      const [x, y] = applyHomography(H, i, j);
      src.push([i, j]);
      dst.push([x + (Math.random() - 0.5), y + (Math.random() - 0.5)]);
    }
  }
  const fit = fitHomography(src, dst);
  for (const [u, v] of [[0, 0], [8, 8], [0, 8]]) {
    const [x1, y1] = applyHomography(H, u, v);
    const [x2, y2] = applyHomography(fit, u, v);
    assert(Math.hypot(x1 - x2, y1 - y2) < 2, `corner ${u},${v} off by ${Math.hypot(x1 - x2, y1 - y2)}`);
  }
});

for (const [az, el] of [[75, 58], [0, 60], [30, 45], [160, 50], [262, 40], [110, 65], [200, 38], [300, 55], [90, 42], [90, 30], [280, 30], [180, 33]]) {
  test(`finds the board in the starting position (camera ${az}°, ${el}° up)`, () => {
    const sim = new SimulatedBoard({ azimuth: az, elevation: el, interactive: false });
    // Same multi-frame search the app runs.
    const search = new BoardSearch({ samplesPerSide: VISION.samplesPerSide, inset: VISION.sampleInset });
    let step;
    do step = search.step(sim.grab());
    while (!step.done);
    assert(step.result, 'board not found');
    assert(step.result.looksLikeStart, 'should recognise the starting position');
    const err = worstError(step.result.corners, sim.trueCorners());
    assert(err < 5, `corners off by ${err.toFixed(1)} px (sure: ${step.sure})`);
  });
}

// Low diagonal views (a short tripod at a corner of the board) are the
// hardest: back-row pieces hide or pull many corners. KNOWN LIMITATION: with
// realistically tall pieces the 45°/35° view misplaces the board about 1 time
// in 4. This guards the current rate rather than pretending it's solved.
for (const [az, el] of [[45, 35], [135, 32]]) {
  test(`low diagonal view: at least 4 of 6 searches find the board (camera ${az}°, ${el}° up)`, () => {
    const errors = [];
    for (let rep = 0; rep < 6; rep++) {
      const sim = new SimulatedBoard({ azimuth: az, elevation: el, interactive: false });
      const search = new BoardSearch();
      let step;
      do step = search.step(sim.grab());
      while (!step.done);
      errors.push(step.result ? worstError(step.result.corners, sim.trueCorners()) : Infinity);
    }
    const good = errors.filter((e) => e < 5).length;
    assert(good >= 4, `only ${good}/6 within 5 px (${errors.map((e) => e.toFixed(0)).join(', ')})`);
  });
}

// The recommended setup: side view, ~50° up, portrait, 0.5× lens (board about
// 70% of the frame width), wooden set.
test('recommended setup: the board is found precisely and the right way round', async () => {
  const { SIDE_VIEW } = await import('./bench.js');
  const { SquareSampler } = await import('../src/vision/sampler.js');
  const { detectOrientation } = await import('../src/vision/orientation.js');
  for (const [azimuth, elevation, noise] of [[270, 50, 8], [90, 50, 14], [270, 42, 10]]) {
    const sim = new SimulatedBoard({ ...SIDE_VIEW, azimuth, elevation, noise, interactive: false });
    const search = new BoardSearch();
    let step;
    do step = search.step(sim.grab());
    while (!step.done);
    assert(step.sure && step.result, `az${azimuth}: board not found`);
    const err = worstError(step.result.corners, sim.trueCorners());
    assert(err < 3, `az${azimuth}: corners off by ${err.toFixed(1)} px`);
    const sampler = new SquareSampler();
    sampler.setCorners(step.result.corners, sim.width, sim.height);
    eq(detectOrientation(sampler.sample(sim.grab()), sampler.perCell).rotation, sim.trueRotation(), `az${azimuth} rotation`);
  }
});

test('finds the board mid-game when told what position to expect', () => {
  const sim = new SimulatedBoard({ azimuth: 70, elevation: 55, interactive: false });
  const chess = new Chess();
  for (const m of ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6', 'Be2', 'e5', 'Nb3', 'Be7', 'O-O', 'O-O']) chess.move(m);
  sim.setPosition(chess.fen());
  const rot = sim.trueRotation();
  const occupied = () => {
    const placement = placementFromFen(chess.fen());
    const map = cellMapForRotation(rot);
    const occ = new Array(64).fill(false);
    for (let i = 0; i < 64; i++) if (placement[i]) occ[map[i]] = true;
    return occ;
  };
  const search = new BoardSearch({ expectStart: false, occupied });
  let step;
  do step = search.step(sim.grab());
  while (!step.done);
  const res = step.result;
  assert(res && res.separation > 1.5, 'board not found');
  const err = worstError(res.corners, sim.trueCorners());
  assert(err < 5, `corners off by ${err.toFixed(1)} px`);
});

// Resuming a saved game: the camera may be on another side of the board than
// last time (or the saved setup is for another lens), so which way round the
// board is has to come from the position itself.
test('resuming: finds the board and which way round it is from the game position alone', () => {
  const chess = new Chess();
  for (const m of ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6', 'Be2', 'e5', 'Nb3', 'Be7', 'O-O', 'O-O']) chess.move(m);
  const position = (rotation) => {
    const placement = placementFromFen(chess.fen());
    const map = cellMapForRotation(rotation);
    const occupied = new Array(64).fill(false);
    const white = new Array(64).fill(false);
    for (let i = 0; i < 64; i++) {
      if (!placement[i]) continue;
      occupied[map[i]] = true;
      white[map[i]] = placement[i] === placement[i].toUpperCase();
    }
    return { occupied, white };
  };
  for (const azimuth of [70, 160, 250, 340]) {
    const sim = new SimulatedBoard({ azimuth, elevation: 55, interactive: false });
    sim.setPosition(chess.fen());
    const search = new BoardSearch({ expectStart: false, position });
    let step;
    do step = search.step(sim.grab());
    while (!step.done);
    const res = step.result;
    assert(res && res.separation > 1.5, `az${azimuth}: board not found`);
    eq(res.rotation, sim.trueRotation(), `az${azimuth} rotation`);
    const err = worstError(res.corners, sim.trueCorners());
    assert(err < 5, `az${azimuth}: corners off by ${err.toFixed(1)} px`);
  }
});

test('reports nothing when there is no board in view', () => {
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = 480;
  const x = c.getContext('2d');
  x.fillStyle = '#6a6f66';
  x.fillRect(0, 0, 640, 480);
  for (let i = 0; i < 40; i++) {
    x.fillStyle = `hsl(${(i * 37) % 360},40%,${30 + (i % 5) * 10}%)`;
    x.fillRect((i * 97) % 600, (i * 53) % 440, 40, 40);
  }
  const res = findBoard(x.getImageData(0, 0, 640, 480));
  assert(!res || !res.looksLikeStart, 'found a board that is not there');
});

test('a whole game can be played on automatically found corners', async () => {
  const { SquareSampler } = await import('../src/vision/sampler.js');
  const { BoardTracker } = await import('../src/vision/tracker.js');
  const { detectOrientation } = await import('../src/vision/orientation.js');
  const { cellsToSquares } = await import('../src/vision/geometry.js');
  const { buildCandidates, rankCandidates, decide } = await import('../src/vision/matcher.js');
  const { MATCH } = await import('../src/config.js');
  const sim = new SimulatedBoard({ azimuth: 250, elevation: 50, interactive: false });
  const search = new BoardSearch();
  let step;
  do step = search.step(sim.grab());
  while (!step.done);
  const found = step.result;
  assert(found?.looksLikeStart, 'board not found');
  const sampler = new SquareSampler({ samplesPerSide: VISION.samplesPerSide, inset: VISION.sampleInset });
  sampler.setCorners(found.corners, sim.width, sim.height);
  const tracker = new BoardTracker(VISION);
  const frame = () => tracker.push(sampler.sample(sim.grab()));
  const { rotation } = detectOrientation(sampler.sample(sim.grab()), sampler.perCell);
  eq(rotation, sim.trueRotation(), 'rotation');
  for (let i = 0; i < 8; i++) frame();
  tracker.setReference(tracker.latest);
  const chess = new Chess();
  for (const [from, to] of [['d2', 'd4'], ['g8', 'f6'], ['c2', 'c4'], ['e7', 'e6'], ['b1', 'c3'], ['f8', 'b4'], ['d1', 'c2'], ['e8', 'g8']]) {
    let settled = null;
    const on = (e) => (settled = e.detail);
    tracker.addEventListener('settled', on);
    const steps = from === 'e8' ? [['e8', 'g8'], ['h8', 'f8']] : [[from, to]];
    for (const [f, t] of steps) {
      sim.hand = [f.charCodeAt(0) - 96.5, Number(f[1]) - 0.5];
      frame();
      frame();
      sim.place(f, t);
      sim.hand = [t.charCodeAt(0) - 96.5, Number(t[1]) - 0.5];
      frame();
      frame();
    }
    sim.hand = null;
    for (let i = 0; i < 20 && !settled; i++) frame();
    tracker.removeEventListener('settled', on);
    const ranked = rankCandidates(buildCandidates(chess.fen(), chess.moves({ verbose: true })), cellsToSquares(settled.change, rotation), MATCH, spillMap(found.corners, rotation), cellsToSquares(settled.pillarChange, rotation));
    const d = decide({ ranked, maxChange: settled.maxChange, changedCount: settled.changedCount }, MATCH, VISION);
    eq(`${d.status} ${d.best?.key}`, `confident ${from}${to}`);
    chess.move({ from, to });
    tracker.setReference(settled.features);
  }
});
