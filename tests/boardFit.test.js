// Reading moves from the square classifier's view (vision/boardFit.js) and
// cutting the square crops it sees (vision/squareModel.js).

import { test, assert, eq, near } from './harness.js';
import { Chess } from '../vendor/chessjs/chess.js';
import { MODEL } from '../src/config.js';
import { boardToImage, SQUARES } from '../src/vision/geometry.js';
import { placementFromFen } from '../src/vision/matcher.js';
import { readBoard, explainBoard, occupancy, seenChanges, checkPosition, describeCheck } from '../src/vision/boardFit.js';
import { cropBox } from '../src/vision/squareModel.js';

/** What a sure classifier would say for this placement, with some squares changed. */
function view(placement, { sure = 0.95, overrides = {} } = {}) {
  const occ = occupancy(placement);
  const probs = new Float32Array(192);
  for (let i = 0; i < 64; i++) {
    const p = overrides[SQUARES[i]] || [0, 1, 2].map((c) => (c === occ[i] ? sure : (1 - sure) / 2));
    probs.set(p, i * 3);
  }
  return probs;
}
const afterMoves = (fen, ...uci) => {
  const c = new Chess(fen);
  for (const m of uci) c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
  return placementFromFen(c.fen());
};
/** Move pieces regardless of the rules (to show an illegal board). */
const rawMoves = (fen, ...uci) => {
  const p = placementFromFen(fen);
  for (const m of uci) {
    const [a, b] = [SQUARES.indexOf(m.slice(0, 2)), SQUARES.indexOf(m.slice(2, 4))];
    p[b] = p[a];
    p[a] = '';
  }
  return p;
};
function read(fen, probs, { person = true, expectedKey = null, changeKey = null, change = null } = {}) {
  const chess = new Chess(fen);
  const legal = chess.moves({ verbose: true });
  const followUps = person ? (m) => new Chess(m.after).moves({ verbose: true }) : null;
  return readBoard({ fen, legal, followUps, probs, expectedKey, changeKey, change }, MODEL);
}

const onlyChanged = (squares) => Object.fromEntries(SQUARES.map((s) => [s, squares[s] ?? 0]));

// Positions from real games.
const QXD5 = '4kbnr/ppp2ppp/2n5/3rPbB1/P7/R7/1PP1PPPP/3QKBNR w Kk - 0 8';
const QXB8 = '1rb1kb1r/2p2ppp/5q2/p2P4/3P1B2/1QP5/P3PPPP/4KBNR w Kk - 0 12';
const BEFORE_NC6 = 'r1b1kbnr/ppp2ppp/2n5/3pP1B1/8/2N5/PPP1PPPP/R2QKBNR w KQkq - 1 5';
const CASTLE_THROUGH_CHECK = 'r3kbnr/ppp2ppp/2n5/3NPbB1/P7/8/1PP1PPPP/R2QKBNR b KQkq - 0 6';

test('board fit: Qxd5 is read as Qxd5, not "Qc1 then Rxe5" (the change detector misread it)', () => {
  const r = read(QXD5, view(afterMoves(QXD5, 'd1d5')));
  eq([r.status, r.best.key], ['confident', 'd1d5']);
  assert(r.margin > 4, `margin ${r.margin}`);
});

test('board fit: a capture is not mistaken for the reverse capture by the other side', () => {
  // Qb3xb8 and Black's Rb8xb3 change the same squares; the colours differ.
  const r = read(QXB8, view(afterMoves(QXB8, 'b3b8')));
  eq([r.status, r.best?.key], ['confident', 'b3b8']);
});

test('board fit: a move by the side not to move is called out of turn', () => {
  const start = new Chess().fen();
  const flipped = start.replace(' w ', ' b ');
  const r = read(start, view(afterMoves(flipped, 'e7e5')), { person: false });
  eq([r.status, r.move.from + r.move.to], ['out-of-turn', 'e7e5']);
});

test('board fit: nothing moved', () => {
  eq(read(QXD5, view(placementFromFen(QXD5))).status, 'none');
});

test('board fit: castling, en passant and a move with a reply', () => {
  const castle = 'r3k2r/pppq1ppp/2npbn2/4p3/2B1P3/2NP1N2/PPPQ1PPP/R3K2R w KQkq - 0 8';
  eq(read(castle, view(afterMoves(castle, 'e1g1'))).best.key, 'e1g1');
  const ep = 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3';
  eq(read(ep, view(afterMoves(ep, 'e5f6'))).best.key, 'e5f6');
  const r = read(QXD5, view(afterMoves(QXD5, 'd1d5', 'c6e5')));
  eq([r.status, r.best.key], ['confident', 'd1d5 c6e5']);
});

test('board fit: when the picture can\'t separate two moves, the change detector decides', () => {
  // Nf3 or f3: both leave a white piece on f3; g1 and f2 unclear in the picture.
  const fen = '1r2kb1r/2B2ppp/5q2/p2b4/3P4/2P5/P3PPPP/4KBNR w Kk - 1 14';
  const half = [0.5, 0.48, 0.02];
  const probs = view(afterMoves(fen, 'g1f3'), { overrides: { g1: half, f2: [0.48, 0.5, 0.02] } });
  eq(read(fen, probs).status, 'uncertain');
  eq(read(fen, probs, { changeKey: 'g1f3' }).best.key, 'g1f3');
  eq(read(fen, probs, { changeKey: 'f2f3' }).best.key, 'f2f3');
});

test('board fit: the computer\'s announced move needs less of a lead', () => {
  const fen = '1r2kb1r/2B2ppp/5q2/p2b4/3P4/2P5/P3PPPP/4KBNR w Kk - 1 14';
  const probs = view(afterMoves(fen, 'g1f3'), { overrides: { g1: [0.6, 0.38, 0.02], f2: [0.25, 0.73, 0.02] } });
  eq(read(fen, probs, { person: false }).status, 'uncertain');
  eq(read(fen, probs, { person: false, expectedKey: 'g1f3' }).best.key, 'g1f3');
});

test('board fit: queen and rook moved together is explained, with how to castle', () => {
  // The player "castled" with the queen: Qd1-b1 and Ra1-c1.
  const r = read(BEFORE_NC6, view(rawMoves(BEFORE_NC6, 'd1b1', 'a1c1')));
  eq(r.status, 'unexplained');
  const words = explainBoard(BEFORE_NC6, r.seen);
  assert(/Two white pieces moved/.test(words.text) && /the queen on d1/.test(words.text) && /the rook on a1/.test(words.text), words.text);
  assert(/To castle, move the king two squares toward the rook/.test(words.text), words.text);
});

test('board fit: castling through check is explained', () => {
  const r = read(CASTLE_THROUGH_CHECK, view(rawMoves(CASTLE_THROUGH_CHECK, 'e8c8', 'a8d8')));
  eq(r.status, 'unexplained');
  const words = explainBoard(CASTLE_THROUGH_CHECK, r.seen);
  assert(/Black can't castle through check: the bishop on g5 attacks d8/.test(words.text), words.text);
  assert(/castle through check\. The bishop on G 5 attacks D 8/.test(words.spoken), words.spoken);
});

test('board fit: other castling problems', () => {
  const blocked = 'rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R w KQkq - 1 1';
  const r1 = explainBoard(blocked, seenChanges(view(rawMoves(blocked, 'e1g1')), placementFromFen(blocked)));
  assert(/the bishop on f1 is in the way/.test(r1.text), r1.text);
  const moved = 'r3k2r/pppq1ppp/2npbn2/4p3/2B1P3/2NP1N2/PPPQ1PPP/R3K2R w kq - 0 8';
  const r2 = explainBoard(moved, seenChanges(view(rawMoves(moved, 'e1g1', 'h1f1')), placementFromFen(moved)));
  assert(/can't castle kingside any more/.test(r2.text), r2.text);
});

test('board fit: a single illegal move and a board out of step are explained', () => {
  const fen = new Chess().fen();
  const r1 = explainBoard(fen, seenChanges(view(rawMoves(fen, 'f1c5')), placementFromFen(fen)));
  assert(/The bishop on f1 can't go to c5/.test(r1.text), r1.text);
  // A real game: Nc6 was undone on screen but not on the board, then White
  // played Qxd5. The board fits no move from the game's position.
  const app = 'rnb1kbnr/ppp2ppp/8/3pP1B1/8/2N5/PPP1PPPP/R2QKBNR b KQkq - 0 4';
  const real = rawMoves(app, 'b8c6', 'd1d5');
  // Two players: that's Nc6 and then Qxd5, which puts the game right again.
  eq(read(app, view(real)).best.key, 'b8c6 d1d5');
  // The same when b8 and c6 look unchanged to the change detector (the
  // board was already like that when the camera last took it in): the
  // classifier sees them differ from the game, so they aren't held to it.
  const change = onlyChanged({ d1: 1, d5: 1 });
  eq(read(app, view(real), { change }).best.key, 'b8c6 d1d5');
  // Against the computer there are no two-move readings: say what's wrong.
  const r2 = read(app, view(real), { person: false });
  eq(r2.status, 'unexplained');
  const w2 = explainBoard(app, r2.seen);
  assert(/doesn't match the game/.test(w2.text) && /put the black knight back on b8/.test(w2.text) && /take the black piece off c6/.test(w2.text), w2.text);
});

// From a real game: White's queen on g4 stands so tall that the classifier
// sees a white piece on h4 behind it too, and it missed a black pawn on c4.
// A shadow then made the change detector notice b5.
const PHANTOM = '1r2k1nr/p2p1ppp/B7/6B1/2p1P1Q1/2b2N2/P4PPP/5RK1 w k - 0 17';
const phantomView = () => view(placementFromFen(PHANTOM), { overrides: { h4: [0.02, 0.97, 0.01], c4: [0.81, 0.01, 0.18] } });

test('board fit: nothing moved, even when the classifier is wrong about squares that didn\'t change', () => {
  const change = onlyChanged({ b5: 0.96 });
  const r = read(PHANTOM, phantomView(), { change });
  eq(r.status, 'none');
  // (Without the change map, "Qh4" fits as well as "nothing moved".)
  assert(read(PHANTOM, phantomView()).status !== 'none');
});

test('board fit: a piece missing from the board fits no move', () => {
  // White's queen took on d4 out of turn and went back; the pawn didn't.
  const fen = 'rnbqkbnr/pppp1ppp/8/8/3pP3/2N5/PPP2PPP/R1BQKBNR b KQkq - 1 3';
  const board = placementFromFen(fen);
  board[SQUARES.indexOf('d4')] = '';
  const r = read(fen, view(board), { change: onlyChanged({ d4: 1, d1: 1, e1: 0.9 }) });
  eq(r.status, 'unexplained');
  const words = explainBoard(fen, r.seen, { putBack: true });
  eq(words.text, 'Not back yet: put the black pawn back on d4.');
  assert(/put the black pawn back on D 4/.test(words.spoken), words.spoken);
});

test('board fit: a move is read even where the change detector missed a square', () => {
  // From a real game: fxe3, but only e3 changed for the change detector; the
  // classifier sees f2 empty.
  const fen = 'rnbqkbnr/ppp1pppp/8/8/3P4/2N1p3/PPP2PPP/R1BQKBNR w KQkq - 0 4';
  const r = read(fen, view(afterMoves(fen, 'f2e3')), { change: onlyChanged({ e3: 1 }) });
  eq([r.status, r.best?.key], ['confident', 'f2e3']);
});

test('board fit: a pawn leaving a square hidden behind a tall piece is still read', () => {
  // From a real game: ...h6, with the black king on g7 in front of h7 in the
  // picture. The change detector saw nothing on h7 and the classifier,
  // half-seeing the king, gave h7 0.69 black: not enough to hold the pawn there.
  const fen = '8/2R1p1kp/8/1p2N3/1P6/KP1BP3/5PPP/8 b - - 0 24';
  const probs = view(afterMoves(fen, 'h7h6'), { overrides: { h7: [0.27, 0.04, 0.69] } });
  const r = read(fen, probs, { change: onlyChanged({ h6: 1, c7: 0.06 }) });
  eq([r.status, r.best?.key], ['confident', 'h7h6']);
});

test('board fit: an empty square behind a tall piece stays empty', () => {
  // From a real game: Qxf5, where the queen's head shows over g5 behind it.
  const fen = 'r3kbnr/ppp3pp/2n5/1B2qp2/6Q1/2N1P3/PPPB2PP/2KR2NR w kq - 0 10';
  const probs = view(afterMoves(fen, 'g4f5'), { overrides: { g5: [0.6, 0.37, 0.03], f5: [0.3, 0.65, 0.05] } });
  const r = read(fen, probs, { change: onlyChanged({ g4: 1, f5: 1 }) });
  eq([r.status, r.best?.key], ['confident', 'g4f5']);
});

test('board fit: a move whose landing square the classifier missed still asks which move', () => {
  const fen = new Chess().fen();
  const probs = view(afterMoves(fen, 'g1f3'), { overrides: { f3: [0.9, 0.05, 0.05] } });
  const r = read(fen, probs, { change: onlyChanged({ g1: 1, f3: 1 }) });
  eq([r.status, r.best?.key], ['uncertain', 'g1f3']);
});

test('square crops match the training code (tools/train/data.py crop_box)', () => {
  const corners = [[126.1, 110], [488.3, 124], [556.6, 532.4], [21.4, 519.9]];
  const H = boardToImage(corners);
  const expect = {
    0: [462.83, 400.71, 574.38, 543.29],
    28: [289.47, 206.46, 368.5, 291.32],
    63: [109.02, 57.48, 180.97, 153.51],
    7: [433.36, 72.65, 503.55, 165.81],
  };
  for (const [i, box] of Object.entries(expect)) {
    cropBox(H, Number(i), 3).forEach((v, k) => near(v, box[k], 0.02, `square ${i} edge ${k}`));
  }
  const otherRotations = { 0: [286.79, 265.01, 369.74, 343.75], 1: [231.15, 260.53, 314.71, 342.02], 2: [236.52, 203.42, 315.99, 289.57] };
  for (const [rot, box] of Object.entries(otherRotations)) {
    cropBox(H, 3 * 8 + 4, Number(rot)).forEach((v, k) => near(v, box[k], 0.02, `rotation ${rot} edge ${k}`));
  }
});

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

test('self-check: a set the classifier sees clearly passes quietly', () => {
  // One square a little unsure is normal on a familiar set.
  const r = checkPosition(START, view(placementFromFen(START), { overrides: { d1: [0.1, 0.7, 0.2] } }), MODEL);
  eq([r.ok, r.unclear, r.misread], [true, ['d1'], []]);
});

test('self-check: an unfamiliar set (several squares unclear or misread) gets a warning naming them', () => {
  const probs = view(placementFromFen(START), {
    overrides: { d8: [0.1, 0.6, 0.3], e8: [0.2, 0.7, 0.1], c3: [0.4, 0.5, 0.1], f2: [0.3, 0.6, 0.1] },
  });
  const r = checkPosition(START, probs, MODEL);
  eq(r.ok, false);
  eq(r.unclear.sort(), ['c3', 'd8', 'e8', 'f2']);
  eq(r.misread.sort(), ['c3', 'd8', 'e8']);
  const text = describeCheck(r);
  assert(text.includes('4 of the 64 squares') && text.includes('c3'), text);
});
