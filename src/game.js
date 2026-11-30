// The game itself: whose turn it is, what the camera saw, what the computer
// plays, and the PGN record. It knows nothing about the screen; it fires
// events that the UI listens to.
//
// Phases:
//   'human'     waiting for the player's move on the physical board
//   'thinking'  the computer is choosing a move
//   'execute'   the computer's move was announced; waiting for the player to
//               make it on the physical board
//   'promotion' the player promoted a pawn; waiting for them to pick the piece
//   'sync'      the board on screen changed by hand (undo / manual entry);
//               waiting for the player to confirm the physical board matches
//   'over'      game finished
//
// Events: 'update' (state changed), 'status' {text, tone}, 'over' {result, reason}

import { Chess } from '../vendor/chessjs/chess.js';
import { APP_NAME, MATCH, VISION } from './config.js';
import { LEVELS, fallbackMove } from './engine.js';
import { describeMove } from './speech.js';
import { buildCandidates, rankCandidates, decide, moveKey } from './vision/matcher.js';
import { currentGame, gameArchive } from './storage.js';

const pgnDate = (d) =>
  `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;

export class Game extends EventTarget {
  constructor({ engine, speaker }) {
    super();
    this.engine = engine;
    this.speaker = speaker;
    this.chess = new Chess();
    this.phase = 'over';
    this.playerColor = 'w';
    this.level = 3;
    this.announceOwnMoves = true;
    this.pending = null; // computer move waiting to be made on the board
    this.promotionChoice = null; // { options: [[move]], resolve }
    this.lastCandidates = [];
    this.result = null;
    this.thinkToken = 0;
    this.meta = {}; // saved alongside the game (e.g. which camera source)
  }

  // ------------------------------------------------------------------ setup

  start({ playerColor, level, announceOwnMoves }) {
    this.chess = new Chess();
    this.playerColor = playerColor;
    this.level = level;
    this.announceOwnMoves = announceOwnMoves;
    this.pending = null;
    this.result = null;
    this.startedAt = new Date().toISOString();
    this.id = `g${Date.now()}`;
    const engineName = `Stockfish (level ${level + 1}, ${LEVELS[level].label})`;
    this.chess.setHeader('Event', 'Casual game');
    this.chess.setHeader('Site', `${APP_NAME} over-the-board`);
    this.chess.setHeader('Date', pgnDate(new Date()));
    this.chess.setHeader('White', playerColor === 'w' ? 'Player' : engineName);
    this.chess.setHeader('Black', playerColor === 'b' ? 'Player' : engineName);
    Promise.resolve(this.engine.newGame()).catch((err) => console.warn(err));
    this.save();
    this.nextTurn();
  }

  /** Continue a saved game. Returns false if there was nothing usable. */
  resume(saved, { announceOwnMoves }) {
    try {
      this.chess = new Chess();
      this.chess.loadPgn(saved.pgn);
    } catch {
      return false;
    }
    this.id = saved.id;
    this.startedAt = saved.startedAt;
    this.playerColor = saved.playerColor;
    this.level = saved.level;
    this.announceOwnMoves = announceOwnMoves;
    this.result = null;
    this.pending = null;
    if (saved.pending) {
      try {
        this.pending = new Chess(this.chess.fen()).move(saved.pending);
      } catch {
        this.pending = null;
      }
    }
    if (this.pending) {
      this.setPhase('execute');
      this.announcePending();
    } else {
      this.nextTurn();
    }
    return true;
  }

  // ------------------------------------------------------------- accessors

  get computerColor() {
    return this.playerColor === 'w' ? 'b' : 'w';
  }

  /** Is the camera expected to be watching for a move right now? */
  get watching() {
    return this.phase === 'human' || this.phase === 'execute';
  }

  snapshot() {
    return {
      phase: this.phase,
      fen: this.chess.fen(),
      history: this.chess.history({ verbose: true }),
      pending: this.pending,
      playerColor: this.playerColor,
      turn: this.chess.turn(),
      result: this.result,
      candidates: this.lastCandidates,
    };
  }

  setPhase(phase) {
    this.phase = phase;
    this.dispatchEvent(new CustomEvent('update', { detail: this.snapshot() }));
  }

  status(text, tone = 'info') {
    this.dispatchEvent(new CustomEvent('status', { detail: { text, tone } }));
  }

  // ------------------------------------------------------------ game flow

  nextTurn() {
    if (this.checkGameOver()) return;
    if (this.chess.turn() === this.playerColor) {
      this.setPhase('human');
      this.status('Your move');
    } else {
      this.computerTurn();
    }
  }

  async computerTurn() {
    const token = ++this.thinkToken;
    this.setPhase('thinking');
    this.status('Thinking…');
    const fen = this.chess.fen();
    let uci;
    try {
      uci = await this.engine.bestMove(fen, this.level);
    } catch (err) {
      console.error('Engine failed; using the simple fallback player for this move.', err);
      uci = fallbackMove(fen);
    }
    if (token !== this.thinkToken || this.phase !== 'thinking') return; // undone meanwhile
    if (!uci) {
      this.status('The computer could not find a move.', 'warn');
      return;
    }
    this.pending = new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    this.save();
    this.setPhase('execute');
    this.announcePending();
  }

  announcePending() {
    if (!this.pending) return;
    const { spoken, text } = describeMove(this.pending, { instructions: true });
    this.speaker.say(spoken);
    this.status(`Play for the computer: ${text}`, 'action');
  }

  repeatAnnouncement() {
    if (this.phase === 'execute') this.announcePending();
    else {
      const last = this.chess.history({ verbose: true }).at(-1);
      if (last) this.speaker.say(describeMove(last).spoken);
    }
  }

  // ------------------------------------------------- what the camera saw

  /**
   * Called when the board settles after movement.
   *   change: { [square]: 0..1 }, maxZ, changedCount from the tracker.
   * Returns { status, accepted } — when accepted is true, the caller should
   * make the settled frame the new reference.
   */
  async onBoardSettled({ change, maxZ, changedCount }) {
    if (!this.watching) return { status: 'ignored', accepted: false };
    const fen = this.chess.fen();
    let legal = this.chess.moves({ verbose: true });
    let expectedKey = null;
    let followUps = null;
    if (this.phase === 'execute' && this.pending) {
      expectedKey = moveKey(this.pending);
      // The computer already chose its promotion piece; don't ask about it.
      const promo = this.pending.promotion || '';
      legal = legal.filter((m) => moveKey(m) !== expectedKey || (m.promotion || '') === promo);
      followUps = (m) => (moveKey(m) === expectedKey ? new Chess(m.after).moves({ verbose: true }) : []);
    }
    const candidates = buildCandidates(fen, legal, followUps);
    const ranked = rankCandidates(candidates, change, MATCH);
    const decision = decide({ ranked, maxZ, changedCount }, MATCH, VISION, expectedKey);
    this.lastCandidates = decision.candidates;

    if (decision.status === 'none') return { status: 'none', accepted: false };
    if (decision.status === 'busy') {
      this.status('Lots of the board looks different. Hand in the way, or did the camera move?', 'warn');
      return { status: 'busy', accepted: false };
    }
    if (decision.status === 'uncertain') {
      return { status: 'uncertain', accepted: false, candidates: decision.candidates };
    }

    const best = decision.best;
    if (this.phase === 'execute' && best.options[0][0].from + best.options[0][0].to !== expectedKey) {
      const { spoken, text } = describeMove(this.pending, { instructions: true });
      this.speaker.say(`That's not the move I asked for. Please put it back and play: ${spoken}`);
      this.status(`That's not the computer's move. Put it back and play ${text}`, 'warn');
      return { status: 'mismatch', accepted: false };
    }
    await this.playCandidate(best);
    return { status: 'accepted', accepted: true };
  }

  /**
   * Apply a recognised candidate (from the camera or picked from the list).
   * Promotions ask which piece first.
   */
  async playCandidate(group) {
    let moves = group.options[0];
    if (group.options.length > 1) {
      moves = await this.askPromotion(group.options);
      if (!moves) return false;
    }
    for (const m of moves) {
      if (this.pending && moveKey(m) === moveKey(this.pending) && this.chess.turn() === this.computerColor) {
        this.chess.move(this.pending.san);
        this.pending = null;
      } else {
        this.chess.move({ from: m.from, to: m.to, promotion: m.promotion });
        if (this.announceOwnMoves && moves.length === 1) this.speaker.say(describeMove(m).spoken);
      }
    }
    this.lastCandidates = [];
    this.save();
    this.nextTurn();
    return true;
  }

  askPromotion(options) {
    const prev = this.phase;
    this.setPhase('promotion');
    this.speaker.say('Which piece did you promote to?');
    return new Promise((resolve) => {
      this.promotionChoice = {
        options,
        resolve: (piece) => {
          this.promotionChoice = null;
          const chosen = options.find((seq) => seq[seq.length - 1].promotion === piece || seq[0].promotion === piece);
          if (!chosen) this.phase = prev;
          resolve(chosen || null);
        },
      };
      this.dispatchEvent(new CustomEvent('promotion', { detail: { options } }));
    });
  }

  choosePromotion(piece) {
    this.promotionChoice?.resolve(piece);
  }

  // --------------------------------------------------- manual corrections

  /** Player entered a move by tapping the on-screen board. */
  manualMove(from, to, promotion) {
    if (this.phase !== 'human' && this.phase !== 'execute') return false;
    if (this.phase === 'execute') {
      if (this.pending.from !== from || this.pending.to !== to) return false;
      this.chess.move(this.pending.san);
      this.pending = null;
    } else {
      try {
        this.chess.move({ from, to, promotion: promotion || 'q' });
      } catch {
        return false;
      }
    }
    this.save();
    this.nextTurn();
    return true;
  }

  /** Take back the last move by the player (and the computer's reply). */
  undo() {
    if (this.phase === 'thinking') this.engine.stop?.();
    this.thinkToken++;
    if (this.phase === 'over') return false;
    const history = this.chess.history({ verbose: true });
    if (this.pending) {
      this.pending = null;
      if (history.length) this.chess.undo();
    } else if (this.chess.turn() === this.playerColor) {
      if (history.length) this.chess.undo();
      if (this.chess.turn() !== this.playerColor && this.chess.history().length) this.chess.undo();
    } else if (history.length) {
      this.chess.undo();
    }
    // If the player is Black and we've gone back to the start, the computer moves first.
    this.save();
    this.setPhase('sync');
    this.status('Set the pieces to match the screen, then tap “Board matches”.', 'action');
    return true;
  }

  /** The physical board now matches the screen. */
  finishSync() {
    if (this.phase !== 'sync') return;
    this.nextTurn();
  }

  resign() {
    if (this.phase === 'over') return;
    this.thinkToken++;
    this.pending = null;
    this.finish(this.playerColor === 'w' ? '0-1' : '1-0', 'You resigned');
  }

  // ------------------------------------------------------------ game end

  checkGameOver() {
    const c = this.chess;
    if (!c.isGameOver()) return false;
    let result = '1/2-1/2';
    let reason = 'Draw';
    if (c.isCheckmate()) {
      result = c.turn() === 'w' ? '0-1' : '1-0';
      reason = c.turn() === this.playerColor ? 'Checkmate. The computer wins.' : 'Checkmate. You win!';
    } else if (c.isStalemate()) reason = 'Stalemate. Draw.';
    else if (c.isThreefoldRepetition()) reason = 'Draw by threefold repetition.';
    else if (c.isInsufficientMaterial()) reason = 'Draw, insufficient material.';
    else if (c.isDrawByFiftyMoves()) reason = 'Draw by the fifty-move rule.';
    this.finish(result, reason);
    return true;
  }

  finish(result, reason) {
    this.result = result;
    this.chess.setHeader('Result', result);
    this.speaker.say(reason);
    this.status(reason, 'done');
    gameArchive.add({
      id: this.id,
      date: this.startedAt,
      white: this.chess.getHeaders().White,
      black: this.chess.getHeaders().Black,
      result,
      reason,
      moves: this.chess.history().length,
      pgn: this.pgn(),
    });
    currentGame.clear();
    this.setPhase('over');
    this.dispatchEvent(new CustomEvent('over', { detail: { result, reason, pgn: this.pgn() } }));
  }

  pgn() {
    return this.chess.pgn({ maxWidth: 80 });
  }

  save() {
    if (this.phase === 'over' && this.result) return;
    currentGame.save({
      ...this.meta,
      id: this.id,
      startedAt: this.startedAt,
      playerColor: this.playerColor,
      level: this.level,
      pgn: this.chess.pgn(),
      pending: this.pending ? this.pending.san : null,
    });
  }
}
