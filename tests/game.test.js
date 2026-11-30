// Game flow with a scripted "engine" and a silent speaker.

import { test, assert, eq } from './harness.js';
import { Game } from '../src/game.js';
import { SQUARES } from '../src/vision/geometry.js';
import { currentGame } from '../src/storage.js';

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
  assert(said.some((t) => t.includes("White's turn") && t.includes('put it back')), said.join(' | '));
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
