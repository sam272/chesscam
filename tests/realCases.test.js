// Regression tests from a real game (see realCases.js): the matcher must
// never confidently read a wrong move, and must read most moves outright.

import { test, assert, eq } from './harness.js';
import { Chess } from '../vendor/chessjs/chess.js';
import { spillMap } from '../src/vision/geometry.js';
import { buildCandidates, rankCandidates, decide, kingSignalCandidates } from '../src/vision/matcher.js';
import { MATCH, VISION } from '../src/config.js';
import { readOutOfTurn } from '../src/game.js';
import { REAL_CASES, OUT_OF_TURN_CASES } from './realCases.js';

function rank(c) {
  const legal = new Chess(c.fen).moves({ verbose: true });
  const followUps = c.person ? (m) => new Chess(m.after).moves({ verbose: true }) : null;
  const cands = [...buildCandidates(c.fen, legal, followUps), ...kingSignalCandidates(c.fen)];
  return rankCandidates(cands, c.change, MATCH, spillMap(c.corners, c.rotation), c.pillar);
}

function read(c) {
  return decide({ ranked: rank(c), maxChange: c.maxChange, changedCount: c.changedCount }, MATCH, VISION);
}

/** What the app does: read the move, and if unsure, check for a move out of turn. */
function outOfTurn(c) {
  const ranked = rank(c);
  const d = decide({ ranked, maxChange: c.maxChange, changedCount: c.changedCount }, MATCH, VISION);
  if (d.status !== 'uncertain') return null;
  const m = readOutOfTurn(c.fen, { ...c, spill: spillMap(c.corners, c.rotation) }, ranked[0].cost);
  return m && m.from + m.to;
}

const verdict = (c) => {
  const d = read(c);
  if (d.status !== 'confident') return { v: 'asks', d };
  return { v: d.best.key === c.real ? 'right' : 'wrong', d };
};

const byTime = (t) => REAL_CASES.find((c) => c.id.endsWith(t));

test('real game: no move is read wrong, and at least 16 are read outright', () => {
  const wrong = [];
  let right = 0;
  for (const c of REAL_CASES) {
    const { v, d } = verdict(c);
    if (v === 'right') right++;
    if (v === 'wrong') wrong.push(`${c.id} real ${c.real}, read ${d.best.key}`);
  }
  eq(wrong, [], 'wrong reads:');
  assert(right >= 16, `only ${right} of ${REAL_CASES.length} read outright`);
});

test('real game: a move by the side to move is never called a move out of turn', () => {
  // Captures were: Qb3xb8 changes the same squares as Black's Rb8xb3.
  const called = REAL_CASES.map((c) => [c.id, outOfTurn(c)]).filter(([, m]) => m);
  eq(called, []);
});

test('real game: a move really made out of turn is called', () => {
  for (const c of OUT_OF_TURN_CASES) eq(outOfTurn(c), c.otherSide, `${c.id}:`);
});

test('real game: the right move is the first suggestion whenever the camera asks', () => {
  // Except Rxb7, where both rooks could have gone to b7 and the photos
  // don't settle which.
  for (const c of REAL_CASES) {
    const { v, d } = verdict(c);
    if (v !== 'asks' || c.id.endsWith('07-06-04')) continue;
    eq(d.best.key, c.real, `${c.id}:`);
  }
});

test('real game: a capture with extra changes nearby is not read as a move and a reply', () => {
  // Each of these was once accepted as two moves (one per player).
  for (const t of ['07-05-08', '07-10-28', '07-11-31', '07-13-07']) {
    const d = read(byTime(t));
    assert(!(d.status === 'confident' && d.best.plies > 1), `${t} read as ${d.best.key}`);
  }
  eq(read(byTime('07-10-28')).best.key, 'e2f3', 'exf3:');
});

test('real game: a rook moving toward the camera, hiding the square it left', () => {
  const d = read(byTime('07-14-38'));
  eq([d.status, d.best.key], ['confident', 'f8e8']);
});

test('real game: castling and a knight move with changes on neighbouring squares', () => {
  for (const [t, key] of [['07-08-18', 'e1g1'], ['07-06-55', 'g1f3'], ['07-01-11', 'c3d5']]) {
    const d = read(byTime(t));
    eq([d.status, d.best.key], ['confident', key], `${t}:`);
  }
});
