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
  return { change, maxZ: 100, changedCount: squares.length };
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
