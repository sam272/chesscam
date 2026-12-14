import { test, assert, eq, near } from './harness.js';
import { Chess } from '../vendor/chessjs/chess.js';
import {
  homographyFromPoints, applyHomography, invertHomography, squareToGrid, gridToSquare,
  orderCorners, isConvexQuad, cellMapForRotation, SQUARES,
} from '../src/vision/geometry.js';
import { buildCandidates, rankCandidates, decide, placementFromFen } from '../src/vision/matcher.js';
import { describeMove, rankVoices } from '../src/speech.js';
import { MATCH, VISION } from '../src/config.js';
import { changeProbabilities, noiseCap } from '../src/vision/diff.js';

// ------------------------------------------------------------------ geometry

test('homography maps the four corners and inverts', () => {
  const src = [[0, 0], [8, 0], [8, 8], [0, 8]];
  const dst = [[102, 40], [530, 61], [600, 420], [40, 400]];
  const H = homographyFromPoints(src, dst);
  for (let i = 0; i < 4; i++) {
    const [x, y] = applyHomography(H, ...src[i]);
    near(x, dst[i][0], 1e-6);
    near(y, dst[i][1], 1e-6);
  }
  const Hi = invertHomography(H);
  const [u, v] = applyHomography(Hi, ...applyHomography(H, 3.3, 5.1));
  near(u, 3.3, 1e-6);
  near(v, 5.1, 1e-6);
});

test('square <-> grid mapping round-trips for all rotations', () => {
  for (let rot = 0; rot < 4; rot++) {
    const seen = new Set();
    for (let f = 0; f < 8; f++) {
      for (let r = 0; r < 8; r++) {
        const [gx, gy] = squareToGrid(f, r, rot);
        eq(gridToSquare(gx, gy, rot), [f, r], `rot ${rot}`);
        seen.add(gy * 8 + gx);
      }
    }
    eq(seen.size, 64);
  }
});

test('rotation 0 puts a1 bottom-left, 1 puts White on the left', () => {
  eq(squareToGrid(0, 0, 0), [0, 7]);
  eq(squareToGrid(7, 7, 0), [7, 0]);
  eq(squareToGrid(0, 0, 1), [0, 0]); // a1 top-left, h1 bottom-left
  eq(squareToGrid(7, 0, 1), [0, 7]);
  eq(cellMapForRotation(0)[0], 56);
});

test('orderCorners returns clockwise from top-left whatever the input order', () => {
  const quad = [[100, 50], [500, 70], [560, 400], [60, 380]];
  const shuffled = [quad[2], quad[0], quad[3], quad[1]];
  eq(orderCorners(shuffled), quad);
  assert(isConvexQuad(quad));
  assert(!isConvexQuad([quad[0], quad[2], quad[1], quad[3]]));
});

// ------------------------------------------------------------------- matcher

function changes(map) {
  const out = {};
  for (const sq of SQUARES) out[sq] = map[sq] || 0;
  return out;
}

function decideFor(chess, change, expectedKey) {
  const ranked = rankCandidates(buildCandidates(chess.fen(), chess.moves({ verbose: true })), change, MATCH);
  const n = Object.values(change).filter((v) => v >= 0.5).length;
  return decide({ ranked, maxChange: 1, changedCount: n }, MATCH, VISION, expectedKey);
}

test('placementFromFen reads the start position', () => {
  const p = placementFromFen(new Chess().fen());
  eq(p[0], 'R');
  eq(p[4], 'K');
  eq(p[60], 'k');
  eq(p[27], '');
});

test('clean e2-e4 is recognised', () => {
  const d = decideFor(new Chess(), changes({ e2: 1, e4: 1 }));
  eq(d.status, 'confident');
  eq(d.best.key, 'e2e4');
});

test('e2-e4 still recognised with the pawn overlapping e3 and e5', () => {
  const d = decideFor(new Chess(), changes({ e2: 1, e4: 0.9, e3: 0.5, e5: 0.3 }));
  eq(d.status, 'confident');
  eq(d.best.key, 'e2e4');
});

test('a move with one square unchanged is not accepted', () => {
  const d = decideFor(new Chess(), changes({ g1: 1 }));
  assert(d.status !== 'confident', `got ${d.status} ${d.best?.key}`);
});

test('castling: king alone is not enough, king + rook is', () => {
  const c = new Chess('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
  const half = decideFor(c, changes({ e1: 1, g1: 1 }));
  assert(half.status !== 'confident', `king-only gave ${half.status} ${half.best?.key}`);
  const full = decideFor(c, changes({ e1: 1, g1: 1, h1: 1, f1: 1 }));
  eq(full.status, 'confident');
  eq(full.best.key, 'e1g1');
});

test('en passant needs the captured pawn removed', () => {
  const c = new Chess('rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3');
  const partial = decideFor(c, changes({ e5: 1, d6: 1 }));
  assert(partial.status !== 'confident', 'pawn diagonal without removal accepted');
  const full = decideFor(c, changes({ e5: 1, d6: 1, d5: 1 }));
  eq(full.status, 'confident');
  eq(full.best.key, 'e5d6');
});

test('promotion is grouped so the player can pick the piece', () => {
  const c = new Chess('8/4P3/8/8/8/8/k7/4K3 w - - 0 1');
  const d = decideFor(c, changes({ e7: 1, e8: 1 }));
  eq(d.status, 'confident');
  eq(d.best.options.length, 4);
});

test('expected computer move is accepted with weaker evidence', () => {
  const c = new Chess();
  c.move('e4');
  const change = changes({ g8: 0.6, f6: 0.5, e7: 0.3 });
  const free = decideFor(c, change);
  const expected = decideFor(c, change, 'g8f6');
  eq(expected.status, 'confident');
  eq(expected.best.key, 'g8f6');
  assert(free.status === 'confident' || free.status === 'uncertain');
});

test('nothing changed -> none', () => {
  const c = new Chess();
  const ranked = rankCandidates(buildCandidates(c.fen(), c.moves({ verbose: true })), changes({}), MATCH);
  eq(decide({ ranked, maxChange: 0.1, changedCount: 0 }, MATCH, VISION).status, 'none');
});

// ---------------------------------------------------------- change detection

// A real look (2026-12-11, overhead camera): the player's sleeved forearm lay
// across d1-e5 while they played dxe5. Measured against its own 80th
// percentile, the arm counted as camera noise (47, when this camera's looks
// were usually about 2), only d2 counted as changed, and the square
// classifier then read the hand on e4 as a white piece: e4 was accepted.
const ARM_LOOK = {
  c1: 2.6, d1: 48.0, e1: 106.7, f1: 90.2, g1: 47.3, h1: 5.7, b2: 1.5, c2: 48.2, d2: 345.0, e2: 61.6,
  f2: 53.3, g2: 7.2, h2: 6.1, c3: 302.5, d3: 53.7, e3: 308.7, f3: 23.2, g3: 9.1, h3: 0.3, c4: 34.4,
  d4: 105.5, e4: 85.1, f4: 16.1, g4: 4.4, e5: 75.2, f5: 1.4, a6: 0.2, e7: 30.0, a8: 0.2, c8: 1.4,
};

function lookAt(scores, usualNoise) {
  const z = Float32Array.from(SQUARES, (s) => scores[s] || 0);
  const max = Math.max(...z);
  const { change, noise } = changeProbabilities(z, max, VISION, noiseCap(usualNoise, VISION));
  return { noise, maxChange: Math.max(...change), changedCount: change.filter((c) => c >= 0.5).length };
}

test('a forearm across the board is lots of changed squares, not camera noise', () => {
  const before = lookAt(ARM_LOOK, null); // no usual noise known: as before
  eq(before.changedCount, 1, 'only the strongest square without a usual noise to go by');
  const look = lookAt(ARM_LOOK, 2);
  assert(look.changedCount > VISION.maxChangedSquares, `changed ${look.changedCount}, noise ${look.noise}`);
  const c = new Chess('rnbqkbnr/ppp2ppp/8/4p3/3P4/8/PPP2PPP/RNBQKBNR w KQkq - 0 3');
  const ranked = rankCandidates(buildCandidates(c.fen(), c.moves({ verbose: true })), changes({}), MATCH);
  eq(decide({ ranked, ...look }, MATCH, VISION).status, 'busy');
});

test("a noisy camera is judged against its own usual noise: one move is still one move", () => {
  // Half the squares (those above the board's median) score 0-20 from
  // camera noise alone, as on a dim evening; e4 is played.
  const scores = {};
  SQUARES.forEach((s, i) => { if (i % 2) scores[s] = ((i * 37) % 64) * (20 / 64); });
  Object.assign(scores, { e2: 160, e4: 140 });
  const plain = lookAt(scores, null);
  const look = lookAt(scores, 10);
  eq(look, plain, 'the usual noise changes nothing when this look is as noisy as usual');
  eq(look.changedCount, 2);
});

// -------------------------------------------------------------------- speech

test('the voice picked is a natural one, never a joke voice', () => {
  const v = (name, voiceURI, lang = 'en-US', extra = {}) => ({ name, voiceURI, lang, localService: true, ...extra });
  const iphone = [
    v('Albert', 'com.apple.speech.synthesis.voice.Albert'),
    v('Aaron', 'com.apple.ttsbundle.siri_Aaron_en-US_compact'),
    v('Bad News', 'com.apple.speech.synthesis.voice.BadNews'),
    v('Fred', 'com.apple.speech.synthesis.voice.Fred'),
    v('Samantha', 'com.apple.voice.compact.en-US.Samantha', 'en-US', { default: true }),
    v('Zoe', 'com.apple.voice.premium.en-US.Zoe'),
    v('Evan', 'com.apple.voice.enhanced.en-US.Evan'),
    v('Daniel', 'com.apple.voice.compact.en-GB.Daniel', 'en-GB'),
    v('Thomas', 'com.apple.voice.compact.fr-FR.Thomas', 'fr-FR'),
  ];
  const names = rankVoices(iphone, 'en-US').map((x) => x.name);
  eq(names.slice(0, 3), ['Zoe', 'Evan', 'Samantha']);
  assert(!names.includes('Albert') && !names.includes('Bad News') && !names.includes('Fred'), names.join());
  assert(!names.includes('Thomas'), 'not English');
  // Only joke voices: still say something rather than nothing.
  eq(rankVoices([iphone[0]], 'en-US').map((x) => x.name), ['Albert']);
});

test('a British voice is spoken by default when the device has one, the best of them first', () => {
  const v = (name, voiceURI, lang, extra = {}) => ({ name, voiceURI, lang, localService: true, ...extra });
  const iphone = [
    v('Zoe', 'com.apple.voice.premium.en-US.Zoe', 'en-US'),
    v('Samantha', 'com.apple.voice.compact.en-US.Samantha', 'en-US', { default: true }),
    v('Daniel', 'com.apple.voice.compact.en-GB.Daniel', 'en-GB'),
    v('Serena', 'com.apple.voice.enhanced.en-GB.Serena', 'en-GB'),
  ];
  eq(rankVoices(iphone).map((x) => x.name), ['Serena', 'Daniel', 'Zoe', 'Samantha']);
  // Android writes en_GB.
  eq(rankVoices([iphone[0], v('English UK', 'en_GB-x-gba', 'en_GB')]).map((x) => x.name)[0], 'English UK');
  // No British voice: the most natural English one.
  eq(rankVoices(iphone.slice(0, 2)).map((x) => x.name)[0], 'Zoe');
});

test('speech for ordinary, capture, castling, en passant and promotion moves', () => {
  const c = new Chess();
  const nf3 = c.move('Nf3');
  eq(describeMove(nf3).spoken, 'Knight, G 1 to F 3.');
  const c2 = new Chess('rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');
  eq(describeMove(c2.move('exd5')).spoken, 'Pawn, E 4 takes pawn on D 5.');
  const c3 = new Chess('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R b KQkq - 0 1');
  eq(describeMove(c3.move('O-O-O'), { instructions: true }).spoken, 'Castles queenside. King to C 8, rook A 8 to D 8.');
  const c4 = new Chess('rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3');
  assert(describeMove(c4.move('exd6'), { instructions: true }).spoken.includes('Remove the pawn on D 5'));
  const c5 = new Chess('k7/4P3/8/8/8/8/8/4K3 w - - 0 1');
  eq(describeMove(c5.move('e8=Q+')).spoken, 'Pawn, E 7 to E 8, promotes to a queen, check.');
});

// ------------------------------------------------------ DGT result signals

import { kingSignalCandidates } from '../src/vision/matcher.js';

function decideWithSignals(fen, change) {
  const chess = new Chess(fen);
  const cands = [...buildCandidates(fen, chess.moves({ verbose: true })), ...kingSignalCandidates(fen)];
  const ranked = rankCandidates(cands, change, MATCH);
  const n = Object.values(change).filter((v) => v >= 0.5).length;
  return decide({ ranked, maxChange: 1, changedCount: n }, MATCH, VISION);
}

const START = new Chess().fen();

test('kings on the light centre squares = White wins', () => {
  const d = decideWithSignals(START, changes({ e1: 1, e4: 1, e8: 1, d5: 1 }));
  eq(`${d.status} ${d.best?.signal}`, 'confident 1-0');
});

test('kings on the dark centre squares = Black wins', () => {
  const d = decideWithSignals(START, changes({ e1: 1, d4: 1, e8: 1, e5: 1 }));
  eq(`${d.status} ${d.best?.signal}`, 'confident 0-1');
});

test('kings on different-coloured centre squares = draw', () => {
  const d = decideWithSignals(START, changes({ e1: 1, e4: 1, e8: 1, e5: 1 }));
  eq(`${d.status} ${d.best?.signal}`, 'confident 1/2-1/2');
});

test('a centre square with a pawn on it still works (the pawn is moved off)', () => {
  const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
  const d = decideWithSignals(fen, changes({ e1: 1, e4: 1, e8: 1, d5: 1 }));
  eq(`${d.status} ${d.best?.signal}`, 'confident 1-0');
});

test('one king already in the centre: only the other one moves', () => {
  const d = decideWithSignals('8/8/8/3K4/8/8/8/k7 b - - 0 1', changes({ a1: 1, e4: 1 }));
  eq(`${d.status} ${d.best?.signal}`, 'confident 1-0');
});

test('signals do not interfere with ordinary moves', () => {
  for (const [map, key] of [[{ e2: 1, e4: 1 }, 'e2e4'], [{ d2: 1, d4: 1 }, 'd2d4'], [{ g1: 1, f3: 1 }, 'g1f3']]) {
    const d = decideWithSignals(START, changes(map));
    eq(`${d.status} ${d.best?.key}`, `confident ${key}`);
  }
});

// From a real game (tuning case): Nc3 set down slightly off-centre, so b3
// (right next to c3) changed 0.7. Used to block a confident read.
test('a piece set down off-centre still reads (real Nc3 case)', () => {
  const fen = 'rnbqkbnr/p1pppppp/8/1p6/3P4/8/PPP1PPPP/RNBQKBNR w KQkq b6 0 2';
  const d = decideFor(new Chess(fen), changes({ b1: 1, c3: 1, b3: 0.7, c2: 0.08 }));
  eq(`${d.status} ${d.best?.key}`, 'confident b1c3');
});

test('a full change two squares away still blocks a confident read', () => {
  const d = decideFor(new Chess(), changes({ g1: 1, f3: 1, c6: 0.9 }));
  assert(d.status !== 'confident', `accepted ${d.best?.key} despite c6 changing`);
});
