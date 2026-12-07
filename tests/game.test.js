// Game flow with a scripted "engine" and a silent speaker.

import { test, assert, eq } from './harness.js';
import { Game, lichessAnalysisUrl, LICHESS_ANALYSIS } from '../src/game.js';
import { Chess } from '../vendor/chessjs/chess.js';
import { SQUARES } from '../src/vision/geometry.js';
import { currentGame } from '../src/storage.js';
import { placementFromFen } from '../src/vision/matcher.js';
import { occupancy } from '../src/vision/boardFit.js';
import { Chess as ChessJs } from '../vendor/chessjs/chess.js';

function fakes(replies) {
  const said = [];
  const engine = {
    newGame: async () => {},
    bestMove: async () => replies.shift() || null,
  };
  const speaker = { say: (t) => said.push(t) };
  return { engine, speaker, said };
}

const seen = (...squares) => {
  const change = {};
  for (const s of SQUARES) change[s] = squares.includes(s) ? 1 : 0;
  return { change, maxChange: squares.length ? 1 : 0, changedCount: squares.length };
};

const tick = () => new Promise((r) => setTimeout(r, 0));

test('human move -> computer replies -> player makes the reply on the board', async () => {
  const { engine, speaker, said } = fakes(['e7e5']);
  const game = new Game({ engine, speaker });
  game.start({ playerColor: 'w', level: 2, announceOwnMoves: true });
  eq(game.phase, 'human');
  const r = await game.onBoardSettled(seen('e2', 'e4'));
  eq(r.status, 'accepted');
  await tick();
  eq(game.phase, 'execute');
  eq(game.pending.san, 'e5');
  assert(said.some((t) => t.includes('E 7 to E 5')), said.join(' | '));
  // Wrong move on the board is refused.
  const wrong = await game.onBoardSettled(seen('d7', 'd5'));
  eq(wrong.status, 'mismatch');
  eq(game.phase, 'execute');
  // The camera keeps looking while it waits: that's said once, not every look.
  const told = said.filter((t) => t.startsWith("That's not the move")).length;
  eq((await game.onBoardSettled(seen('d7', 'd5'))).status, 'mismatch');
  eq(said.filter((t) => t.startsWith("That's not the move")).length, told, 'said again');
  eq(told, 1);
  const ok = await game.onBoardSettled(seen('e7', 'e5'));
  eq(ok.status, 'accepted');
  eq(game.phase, 'human');
  eq(game.chess.history(), ['e4', 'e5']);
  game.resign();
});

test('player makes the computer move and their own before the camera caught up', async () => {
  const { engine, speaker } = fakes(['e7e5', 'b8c6']);
  const game = new Game({ engine, speaker });
  game.start({ playerColor: 'w', level: 2, announceOwnMoves: false });
  await game.onBoardSettled(seen('e2', 'e4'));
  await tick();
  const r = await game.onBoardSettled(seen('e7', 'e5', 'g1', 'f3'));
  eq(r.status, 'accepted');
  eq(game.chess.history(), ['e4', 'e5', 'Nf3']);
  game.resign();
});

test('playing Black: the computer moves first', async () => {
  const { engine, speaker } = fakes(['d2d4']);
  const game = new Game({ engine, speaker });
  game.start({ playerColor: 'b', level: 2, announceOwnMoves: false });
  await tick();
  eq(game.phase, 'execute');
  eq(game.pending.san, 'd4');
  game.resign();
});

test('undo goes back to the player and waits for the board to be reset', async () => {
  const { engine, speaker } = fakes(['e7e5']);
  const game = new Game({ engine, speaker });
  game.start({ playerColor: 'w', level: 2, announceOwnMoves: false });
  await game.onBoardSettled(seen('e2', 'e4'));
  await tick();
  await game.onBoardSettled(seen('e7', 'e5'));
  game.undo();
  eq(game.phase, 'sync');
  eq(game.chess.history(), []);
  game.finishSync();
  eq(game.phase, 'human');
  game.resign();
});

test('checkmate ends the game and records the result', async () => {
  const { engine, speaker } = fakes(['e7e5', 'g7g5']);
  const game = new Game({ engine, speaker });
  game.start({ playerColor: 'w', level: 2, announceOwnMoves: false });
  game.chess.load('rnbqkbnr/ppppp2p/5p2/6p1/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 3');
  game.nextTurn();
  const r = await game.onBoardSettled(seen('d1', 'h5'));
  eq(r.status, 'accepted');
  eq(game.phase, 'over');
  eq(game.result, '1-0');
  eq(currentGame.load(), null);
});

// -------------------------------------------------------------- two players

test('two players: both sides are read from the board and named in the PGN', async () => {
  const { engine, speaker, said } = fakes([]);
  engine.bestMove = async () => {
    throw new Error('the engine must not be used in a two-player game');
  };
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', whiteName: 'Ana', blackName: '', announceOwnMoves: true });
  eq(game.phase, 'human');
  eq((await game.onBoardSettled(seen('e2', 'e4'))).status, 'accepted');
  eq(game.phase, 'human');
  eq(game.chess.turn(), 'b');
  eq((await game.onBoardSettled(seen('c7', 'c5'))).status, 'accepted');
  eq(game.chess.history(), ['e4', 'c5']);
  assert(said.some((t) => t.includes('C 7 to C 5')), 'moves are read aloud');
  const headers = game.chess.getHeaders();
  eq([headers.White, headers.Black], ['Ana', 'Black']);
  game.resign('b');
  eq(game.result, '1-0');
});

test('two players: two quick moves before the board went still are both recorded', async () => {
  const { engine, speaker } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', announceOwnMoves: false });
  const r = await game.onBoardSettled(seen('d2', 'd4', 'g8', 'f6'));
  eq(r.status, 'accepted');
  eq(game.chess.history(), ['d4', 'Nf6']);
  game.agreeDraw();
  eq(game.result, '1/2-1/2');
});

test('two players: undo takes back just the last move', async () => {
  const { engine, speaker } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', announceOwnMoves: false });
  await game.onBoardSettled(seen('e2', 'e4'));
  await game.onBoardSettled(seen('e7', 'e5'));
  game.undo();
  eq(game.chess.history(), ['e4']);
  game.finishSync();
  eq(game.phase, 'human');
  eq(game.chess.turn(), 'b');
  game.agreeDraw();
});

test('two players: checkmate names the winner', async () => {
  const { engine, speaker, said } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', whiteName: 'Ana', blackName: 'Ben', announceOwnMoves: false });
  await game.onBoardSettled(seen('f2', 'f3'));
  await game.onBoardSettled(seen('e7', 'e5'));
  await game.onBoardSettled(seen('g2', 'g4'));
  await game.onBoardSettled(seen('d8', 'h4'));
  eq(game.result, '0-1');
  assert(said.includes('Checkmate. Black (Ben) wins.'), said.join(' | '));
});

// ----------------------------------------------------- DGT result signals

test('kings in the centre propose a result; confirming ends the game', async () => {
  const { engine, speaker, said } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', whiteName: 'Ana', blackName: 'Ben', announceOwnMoves: false });
  await game.onBoardSettled(seen('e2', 'e4'));
  const r = await game.onBoardSettled(seen('e1', 'd4', 'e8', 'e5'));
  eq(r.status, 'signal');
  eq(r.accepted, false);
  eq(game.phase, 'confirm');
  assert(said.some((t) => t.includes('Black (Ben) wins')), said.join(' | '));
  game.confirmResult();
  eq(game.result, '0-1');
  eq(game.phase, 'over');
  assert(game.pgn().includes('[Result "0-1"]'));
});

test('putting the kings back cancels the proposed result', async () => {
  const { engine, speaker } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', announceOwnMoves: false });
  await game.onBoardSettled(seen('e1', 'e4', 'e8', 'd5'));
  eq(game.phase, 'confirm');
  const back = await game.onBoardSettled({ ...seen(), maxChange: 0.1 });
  eq(back.status, 'none');
  eq(game.phase, 'human');
  eq(game.result, null);
  game.agreeDraw();
});

test('against the computer: a draw signal while its move is pending', async () => {
  const { engine, speaker } = fakes(['e7e5']);
  const game = new Game({ engine, speaker });
  game.start({ playerColor: 'w', level: 2, announceOwnMoves: false });
  await game.onBoardSettled(seen('e2', 'e4'));
  await tick();
  eq(game.phase, 'execute');
  await game.onBoardSettled(seen('e1', 'e4', 'e8', 'e5'));
  eq(game.phase, 'confirm');
  game.cancelResult();
  eq(game.phase, 'execute');
  await game.onBoardSettled(seen('e1', 'e4', 'e8', 'e5'));
  game.confirmResult();
  eq(game.result, '1/2-1/2');
});

// ------------------------------------------------------ moves out of turn

test('two players: a move by the side not to move is announced, not offered', async () => {
  const { engine, speaker, said } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', announceOwnMoves: false });
  await game.onBoardSettled(seen('d2', 'd4'));
  await game.onBoardSettled(seen('d7', 'd5'));
  // White to move, but Black plays b7-b6 (from a real game).
  const r = await game.onBoardSettled(seen('b7', 'b6'));
  eq(r.status, 'out-of-turn');
  eq(r.move.san, 'b6');
  eq(game.chess.history(), ['d4', 'd5']);
  assert(said.some((t) => t.includes("White's turn") && t.includes('put the pawn back on B 7')), said.join(' | '));
  // Putting the pawn back restores the normal prompt.
  let lastStatus = '';
  game.addEventListener('status', (e) => (lastStatus = e.detail.text));
  await game.onBoardSettled({ ...seen(), maxChange: 0.1 });
  eq(lastStatus, 'White to move');
  game.agreeDraw();
});

test('a move out of turn is only called on the camera\'s last look', async () => {
  const { engine, speaker, said } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', announceOwnMoves: false });
  await game.onBoardSettled(seen('d2', 'd4'));
  await game.onBoardSettled(seen('d7', 'd5'));
  const first = await game.onBoardSettled({ ...seen('b7', 'b6'), final: false });
  eq(first.status, 'uncertain');
  assert(!said.some((t) => t.includes('put it back')), said.join(' | '));
  const last = await game.onBoardSettled({ ...seen('b7', 'b6'), final: true });
  eq(last.status, 'out-of-turn');
  // The likely moves for the side to move come along, in case it's a misread.
  assert(Array.isArray(last.candidates), 'candidates offered');
  game.agreeDraw();
});

test('against the computer: moving again before making its move is caught', async () => {
  const { engine, speaker, said } = fakes(['e7e5']);
  const game = new Game({ engine, speaker });
  game.start({ playerColor: 'w', level: 2, announceOwnMoves: false });
  await game.onBoardSettled(seen('e2', 'e4'));
  await tick();
  eq(game.phase, 'execute');
  const r = await game.onBoardSettled(seen('g1', 'f3'));
  eq(r.status, 'out-of-turn');
  assert(said.some((t) => t.includes('make my move first')), said.join(' | '));
  eq(game.phase, 'execute');
  game.resign();
});

// ------------------------------------------------- with the square classifier


/** A sure classifier's view of a position (FEN or placement array). */
function sees(position) {
  const occ = occupancy(Array.isArray(position) ? position : placementFromFen(position));
  const probs = new Float32Array(192);
  for (let i = 0; i < 64; i++) for (let c = 0; c < 3; c++) probs[i * 3 + c] = c === occ[i] ? 0.96 : 0.02;
  return probs;
}
const fenAfter = (fen, ...sans) => {
  const c = new ChessJs(fen);
  sans.forEach((s) => c.move(s));
  return c.fen();
};

test('with the classifier: a capture the change detector would misread is played right', async () => {
  const { engine, speaker } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', announceOwnMoves: false });
  game.chess.load('4kbnr/ppp2ppp/2n5/3rPbB1/P7/R7/1PP1PPPP/3QKBNR w Kk - 0 8');
  // The change detector sees d1, d5, e5 and part of c1 (it read "Qc1 Rxe5").
  const change = { ...seen('d1', 'd5', 'e5').change, c1: 0.6 };
  const r = await game.onBoardSettled({ change, maxChange: 1, changedCount: 4, probs: sees(fenAfter(game.chess.fen(), 'Qxd5')) });
  eq([r.status, game.chess.history()], ['accepted', ['Qxd5']]);
  game.resign();
});

test('with the classifier: an illegal castle is explained out loud on the last look', async () => {
  const { engine, speaker, said } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', announceOwnMoves: false });
  game.chess.load('r3kbnr/ppp2ppp/2n5/3NPbB1/P7/8/1PP1PPPP/R2QKBNR b KQkq - 0 6');
  const board = placementFromFen(game.chess.fen());
  const idx = (s) => SQUARES.indexOf(s);
  board[idx('c8')] = 'k';
  board[idx('d8')] = 'r';
  board[idx('e8')] = '';
  board[idx('a8')] = '';
  const look = { ...seen('a8', 'c8', 'd8', 'e8'), probs: sees(board) };
  const first = await game.onBoardSettled({ ...look, final: false });
  eq(first.status, 'uncertain');
  eq(said, []);
  const last = await game.onBoardSettled({ ...look, final: true });
  eq(last.status, 'unexplained');
  assert(/castle through check/.test(said.join(' ')), said.join(' | '));
  eq(game.chess.history(), []);
  // Putting the king and rook back clears it.
  const back = await game.onBoardSettled({ ...seen(), probs: sees(game.chess.fen()) });
  eq(back.status, 'none');
  game.resign();
});

test('with the classifier: a move out of turn is still called', async () => {
  const { engine, speaker, said } = fakes([]);
  const game = new Game({ engine, speaker });
  game.start({ opponent: 'person', announceOwnMoves: false });
  const flipped = game.chess.fen().replace(' w ', ' b ');
  const r = await game.onBoardSettled({ ...seen('e7', 'e5'), probs: sees(fenAfter(flipped, 'e5')), final: true });
  eq(r.status, 'out-of-turn');
  assert(said.some((t) => /White's turn/.test(t)), said.join(' | '));
  game.resign();
});

test('with the classifier: after a capture out of turn, the player is told what to put back until the board matches', async () => {
  const { engine, speaker, said } = fakes([]);
  const game = new Game({ engine, speaker });
  const shown = [];
  game.addEventListener('status', (e) => shown.push(e.detail.text));
  game.start({ opponent: 'person', announceOwnMoves: false });
  game.chess.load('rnbqkbnr/pppp1ppp/8/8/3pP3/2N5/PPP2PPP/R1BQKBNR b KQkq - 1 3');
  const fen = game.chess.fen();
  const flipped = fen.replace(' b ', ' w ');
  // White's queen takes on d4 although it's Black's turn.
  const r1 = await game.onBoardSettled({ ...seen('d1', 'd4'), probs: sees(fenAfter(flipped, 'Qxd4')) });
  eq(r1.status, 'out-of-turn');
  assert(/Put the white queen back on d1 and the black pawn back on d4/.test(shown.at(-1)), shown.at(-1));
  // The queen goes back; the pawn doesn't yet.
  const half = placementFromFen(fen);
  half[SQUARES.indexOf('d4')] = '';
  const r2 = await game.onBoardSettled({ ...seen('d4', 'd1'), probs: sees(half) });
  eq(r2.status, 'unexplained');
  eq(shown.at(-1), 'Not back yet: put the black pawn back on d4.');
  assert(said.at(-1).includes('put the black pawn back on D 4'), said.at(-1));
  // And the pawn: back to Black's move, said out loud.
  const r3 = await game.onBoardSettled({ ...seen('d4'), probs: sees(fen) });
  eq(r3.status, 'none');
  assert(/^Black.* to move$/.test(shown.at(-1)), shown.at(-1));
  eq(said.at(-1), 'Thanks, that matches. Black to move.');
  eq(game.chess.history(), []);
  game.resign();
});

test('Analyse on Lichess: the link carries the whole game, or just its moves when very long', () => {
  const c = new Chess();
  c.setHeader('White', 'Sam & Alex');
  for (const m of ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#']) c.move(m);
  const pgn = c.pgn();
  const url = lichessAnalysisUrl(pgn);
  assert(url.startsWith(LICHESS_ANALYSIS), url);
  eq(decodeURIComponent(url.slice(LICHESS_ANALYSIS.length)), pgn.trim(), 'whole PGN');
  assert(!/[\s"#&?]/.test(url.slice(LICHESS_ANALYSIS.length)), 'nothing unescaped in the path');
  const short = lichessAnalysisUrl(pgn, { maxLength: 80 });
  eq(decodeURIComponent(short.slice(LICHESS_ANALYSIS.length)), 'e4_e5_Qh5_Nc6_Bc4_Nf6_Qxf7#', 'moves only');
});
