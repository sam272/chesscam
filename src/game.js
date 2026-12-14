// The game itself: whose turn it is, what the camera saw, what the computer
// plays, and the PGN record. It knows nothing about the screen; it fires
// events that the UI listens to.
//
// Three kinds of game: against the computer (opponent 'computer'), two people
// at the board (opponent 'person'), where the app only watches and records,
// or online (opponent 'online'): against someone at another board, whose
// moves come through the relay (online.js) and are made here like the
// computer's.
//
// Phases:
//   'human'     waiting for a person's move on the physical board
//   'thinking'  the computer is choosing a move
//   'execute'   the computer's move was announced; waiting for the player to
//               make it on the physical board
//   'waiting'   online: waiting for the opponent's move
//   'promotion' the player promoted a pawn; waiting for them to pick the piece
//   'sync'      the board on screen changed by hand (undo / manual entry);
//               waiting for the player to confirm the physical board matches
//   'confirm'   the kings were put in the centre to end the game (the DGT
//               board convention); waiting for a tap to confirm the result
//   'over'      game finished
//
// Events: 'update' (state changed), 'status' {text, tone}, 'over' {result, reason},
//         'promotion' {options}, 'proposal' {result, text},
//         'room' (online: the relay sent the game's state; see roomState)

import { Chess } from '../vendor/chessjs/chess.js';
import { APP_NAME, MATCH, MODEL, VISION } from './config.js';
import { LEVELS, fallbackMove } from './engine.js';
import { describeMove, spokenSquare } from './speech.js';
import { buildCandidates, rankCandidates, decide, moveKey, kingSignalCandidates } from './vision/matcher.js';
import { readBoard, explainBoard } from './vision/boardFit.js';
import { currentGame, gameArchive } from './storage.js';

const pgnDate = (d) =>
  `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;

const PIECE = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

/** A move as the relay keeps it: e2e4, e7e8q. */
export const uciOf = (move) => move.from + move.to + (move.promotion || '');

/** A chess.js move from e2e4 in this position, or null if it isn't legal. */
export function moveFromUci(fen, uci) {
  try {
    return new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
  } catch {
    return null;
  }
}

/** How to undo a move made out of turn, including putting back what it took. */
function putBackWords(move) {
  const flags = move.flags || '';
  if (/[kq]/.test(flags)) return { text: 'Put the king and rook back.', spoken: 'Please put the king and rook back.' };
  const mine = move.color === 'w' ? 'white' : 'black';
  const theirs = move.color === 'w' ? 'black' : 'white';
  const piece = PIECE[move.piece];
  if (!move.captured) {
    return { text: `Put the ${mine} ${piece} back on ${move.from}.`, spoken: `Please put the ${piece} back on ${spokenSquare(move.from)}.` };
  }
  const at = flags.includes('e') ? move.to[0] + move.from[1] : move.to;
  return {
    text: `Put the ${mine} ${piece} back on ${move.from} and the ${theirs} ${PIECE[move.captured]} back on ${at}.`,
    spoken: `Please put the ${piece} back on ${spokenSquare(move.from)}, and the ${PIECE[move.captured]} back on ${spokenSquare(at)}.`,
  };
}

export class Game extends EventTarget {
  constructor({ engine, speaker }) {
    super();
    this.engine = engine;
    this.speaker = speaker;
    this.chess = new Chess();
    this.phase = 'over';
    this.opponent = 'computer'; // or 'person', 'online'
    this.playerColor = 'w';
    this.level = 3;
    this.announceOwnMoves = true;
    this.pending = null; // computer's (or online opponent's) move waiting to be made on the board
    this.promotionChoice = null; // { options: [[move]], resolve }
    this.lastCandidates = [];
    this.result = null;
    this.thinkToken = 0;
    this.proposal = null; // result waiting for confirmation: { result, prevPhase }
    this.meta = {}; // saved alongside the game (e.g. which camera source)
    // Online: { code, seat } of this phone's side; the link to the relay
    // (online.js RoomLink, set by attachRoom); the game as the relay last
    // sent it; and how many takebacks this phone has caught up with.
    this.online = null;
    this.room = null;
    this.roomState = null;
    this.epoch = 0;
  }

  // ------------------------------------------------------------------ setup

  /**
   * opponent 'computer': playerColor and level say who the person plays and
   * how strong the computer is. opponent 'person': whiteName / blackName
   * (optional) go into the game record. opponent 'online': playerColor is
   * this phone's side; online { code, seat, names } is from the relay.
   */
  start({ opponent = 'computer', playerColor = 'w', level = 3, announceOwnMoves, whiteName, blackName, online = null }) {
    this.chess = new Chess();
    this.opponent = opponent;
    this.playerColor = opponent === 'person' ? 'w' : playerColor;
    this.level = level;
    this.announceOwnMoves = announceOwnMoves;
    this.pending = null;
    this.result = null;
    this.offBoard = null;
    this.startedAt = new Date().toISOString();
    this.id = `g${Date.now()}`;
    this.online = online ? { code: online.code, seat: online.seat } : null;
    this.roomState = null;
    this.epoch = 0;
    this.chess.setHeader('Event', 'Casual game');
    this.chess.setHeader('Site', `${APP_NAME} over-the-board`);
    this.chess.setHeader('Date', pgnDate(new Date()));
    if (opponent === 'online') {
      this.chess.setHeader('Event', 'Online game');
      this.chess.setHeader('Site', `${APP_NAME} online`);
      this.chess.setHeader('White', online?.names?.w || 'White');
      this.chess.setHeader('Black', online?.names?.b || 'Black');
    } else if (opponent === 'person') {
      this.chess.setHeader('White', whiteName?.trim() || 'White');
      this.chess.setHeader('Black', blackName?.trim() || 'Black');
    } else {
      const engineName = `Stockfish (level ${level + 1}, ${LEVELS[level].label})`;
      this.chess.setHeader('White', playerColor === 'w' ? 'Player' : engineName);
      this.chess.setHeader('Black', playerColor === 'b' ? 'Player' : engineName);
      Promise.resolve(this.engine.newGame()).catch((err) => console.warn(err));
    }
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
    this.opponent = saved.opponent || 'computer';
    this.playerColor = saved.playerColor;
    this.level = saved.level;
    this.announceOwnMoves = announceOwnMoves;
    this.result = null;
    this.pending = null;
    this.online = saved.online ? { code: saved.online.code, seat: saved.online.seat } : null;
    this.epoch = saved.online?.epoch || 0;
    this.roomState = null;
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

  /** One player at this board against an opponent the app speaks for (computer or online). */
  get vsComputer() {
    return this.opponent !== 'person';
  }

  get isOnline() {
    return this.opponent === 'online';
  }

  /** Who the other side is, in a sentence: "the computer", "your opponent". */
  get them() {
    return this.isOnline ? 'your opponent' : 'the computer';
  }

  get computerColor() {
    return this.vsComputer ? (this.playerColor === 'w' ? 'b' : 'w') : null;
  }

  /** "White", or "White (Alex)" when the players gave names. */
  sideLabel(color) {
    const side = color === 'w' ? 'White' : 'Black';
    const name = this.chess.getHeaders()[side];
    return !this.vsComputer && name && name !== side ? `${side} (${name})` : side;
  }

  /** Is the camera expected to be watching for a move right now? */
  get watching() {
    return this.phase === 'human' || this.phase === 'execute' || this.phase === 'confirm';
  }

  snapshot() {
    return {
      phase: this.phase,
      opponent: this.opponent,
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
    this.statusText = text;
    this.dispatchEvent(new CustomEvent('status', { detail: { text, tone } }));
  }

  // ------------------------------------------------------------ game flow

  nextTurn() {
    if (this.isOnline) this.sendMoves();
    if (this.checkGameOver()) return;
    if (!this.vsComputer) {
      this.setPhase('human');
      this.status(`${this.sideLabel(this.chess.turn())} to move`);
    } else if (this.chess.turn() === this.playerColor) {
      this.setPhase('human');
      this.status('Your move');
    } else if (this.isOnline) {
      this.opponentTurn();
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
    const { spoken } = describeMove(this.pending, { instructions: true });
    this.speaker.say(this.isOnline ? `Your opponent's move. ${spoken}` : spoken);
    this.status(this.pendingText(), 'action');
  }

  /** What to do with the pending move, for the status line. */
  pendingText() {
    const { text } = describeMove(this.pending, { instructions: true });
    return this.isOnline ? `Your opponent played ${this.pending.san}. Make it on your board: ${text}` : `Play for the computer: ${text}`;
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
   *   change: { [square]: 0..1 }, maxChange, changedCount from the tracker;
   *   spill: which squares sit just behind which in the picture (optional);
   *   pillar: change where pieces stand up in the picture (optional).
   * Returns { status, accepted } — when accepted is true, the caller should
   * make the settled frame the new reference. final: false while the camera
   * will still take another look at this board if unsure (then a move out of
   * turn isn't called yet).
   */
  /**
   * The camera saw the board go still. change / maxChange / changedCount /
   * spill / pillar: what the change detector measured against the last
   * accepted board. probs: the square classifier's view of the board
   * (Float32Array(192), see vision/squareModel.js) when available; it then
   * decides the move, with the change detector as a tie-break. final: false
   * while the camera will look again before asking.
   */
  async onBoardSettled({ change, maxChange, changedCount, spill = null, pillar = null, final = true, probs = null }) {
    if (!this.watching) return { status: 'ignored', accepted: false };
    // While a result waits for confirmation, read the board as before it.
    const phase = this.phase === 'confirm' ? this.proposal.prevPhase : this.phase;
    const fen = this.chess.fen();
    let legal = this.chess.moves({ verbose: true });
    let expectedKey = null;
    let followUps = null;
    if (phase === 'execute' && this.pending) {
      expectedKey = moveKey(this.pending);
      // The computer already chose its promotion piece; don't ask about it.
      const promo = this.pending.promotion || '';
      legal = legal.filter((m) => moveKey(m) !== expectedKey || (m.promotion || '') === promo);
      followUps = (m) => (moveKey(m) === expectedKey ? new Chess(m.after).moves({ verbose: true }) : []);
    } else if (!this.vsComputer) {
      // Two people can move one after the other before the board goes still,
      // so also consider every move followed by every reply.
      followUps = (m) => new Chess(m.after).moves({ verbose: true });
    }
    // (Online, the kings in the centre don't end the game: End game does.)
    const candidates = [...buildCandidates(fen, legal, followUps), ...(this.isOnline ? [] : kingSignalCandidates(fen))];
    const ranked = rankCandidates(candidates, change, MATCH, spill, pillar);
    let decision = decide({ ranked, maxChange, changedCount }, MATCH, VISION, expectedKey);
    let read = null;
    if (probs && decision.status !== 'none' && decision.status !== 'busy') {
      const changeKey = decision.status === 'confident' && !decision.best.signal ? decision.best.key : null;
      read = readBoard({ fen, legal, followUps, probs, expectedKey, changeKey, change }, MODEL);
      this.lastRead = read;
      const status = read.status === 'confident' || read.status === 'none' ? read.status : 'uncertain';
      decision = { status, best: read.best || null, candidates: read.candidates };
    }
    this.lastCandidates = decision.candidates;
    const signal = decision.status === 'confident' && decision.best.signal ? decision.best.signal : null;

    if (this.phase === 'confirm') {
      if (decision.status === 'none') {
        // The kings went back where they were: never mind.
        this.cancelResult({ quiet: true });
        return { status: 'none', accepted: false };
      }
      if (signal) {
        if (signal !== this.proposal.result) this.proposeResult(signal, phase);
        return { status: 'signal', accepted: false };
      }
      if (decision.status !== 'confident') return { status: 'ignored', accepted: false };
      // Kings put back and a real move made instead.
      this.cancelResult({ quiet: true });
    }

    if (decision.status === 'none') {
      this.mismatchSaid = null;
      // Pieces put back after a move out of turn or an illegal one: say so,
      // and back to the normal prompt.
      if (this.offBoard) {
        this.offBoard = null;
        this.restoreStatus();
        this.sayBackInStep();
      }
      return { status: 'none', accepted: false };
    }
    if (decision.status === 'busy') {
      this.status('Lots of the board looks different. Hand in the way, or did the camera move?', 'warn');
      return { status: 'busy', accepted: false };
    }
    if (decision.status === 'uncertain') {
      if (!final) return { status: 'uncertain', accepted: false, candidates: decision.candidates };
      // While the player is putting pieces back (offBoard), a board that's
      // still not right gets told what's left to do, not "which move?".
      const puttingBack = !!this.offBoard;
      if (read?.status === 'unexplained') return this.explainOffBoard(fen, read, decision, puttingBack);
      // Did the side that ISN'T to move just move? (Two people playing, or
      // the player moving again before making the computer's move.)
      const wrong = read
        ? read.status === 'out-of-turn' ? read.move : null
        : readOutOfTurn(fen, { change, maxChange, changedCount, spill, pillar }, ranked[0]?.cost ?? Infinity);
      if (wrong) {
        this.announceOutOfTurn(wrong);
        // The likely moves for the side to move too, in case it's wrong.
        return { status: 'out-of-turn', accepted: false, move: wrong, candidates: decision.candidates };
      }
      if (puttingBack && read && (read.top.none || read.top.other) && read.seen.length) {
        return this.explainOffBoard(fen, read, decision, true);
      }
      // (offBoard stays set: if the pieces go back after this, say so.)
      return { status: 'uncertain', accepted: false, candidates: decision.candidates };
    }
    this.offBoard = null;

    if (signal) {
      this.proposeResult(signal);
      return { status: 'signal', accepted: false };
    }

    const best = decision.best;
    if (this.phase === 'execute' && best.options[0][0].from + best.options[0][0].to !== expectedKey) {
      const { spoken, text } = describeMove(this.pending, { instructions: true });
      // (Said once per wrong move: the camera keeps looking while it waits.)
      const said = `${fen} ${best.key}`;
      if (this.mismatchSaid !== said) {
        this.speaker.say(`${this.isOnline ? "That's not your opponent's move." : "That's not the move I asked for."} Please put it back and play: ${spoken}`);
      }
      this.mismatchSaid = said;
      this.status(`That's not ${this.them}'s move. Put it back and play ${text}`, 'warn');
      return { status: 'mismatch', accepted: false };
    }
    await this.playCandidate(best);
    return { status: 'accepted', accepted: true, candidates: decision.candidates, played: best.key };
  }

  /**
   * Apply a recognised candidate (from the camera or picked from the list).
   * Promotions ask which piece first.
   */
  async playCandidate(group) {
    this.offBoard = null;
    let moves = group.options[0];
    if (group.options.length > 1) {
      moves = await this.askPromotion(group.options);
      if (!moves) return false;
    }
    const spoken = [];
    for (const m of moves) {
      if (this.pending && moveKey(m) === moveKey(this.pending) && this.chess.turn() === this.computerColor) {
        this.chess.move(this.pending.san);
        this.pending = null;
      } else {
        const played = this.chess.move({ from: m.from, to: m.to, promotion: m.promotion });
        // Against the computer, only read back a lone move by the player.
        if (this.announceOwnMoves && (!this.vsComputer || moves.length === 1)) spoken.push(describeMove(played).spoken);
      }
    }
    if (spoken.length) this.speaker.say(spoken.join(' '));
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

  /** The usual prompt for the current phase. */
  restoreStatus() {
    if (this.phase === 'execute' && this.pending) {
      this.status(this.pendingText(), 'action');
    } else if (this.phase === 'human') {
      this.status(this.vsComputer ? 'Your move' : `${this.sideLabel(this.chess.turn())} to move`);
    } else if (this.phase === 'waiting') {
      this.status(this.waitingText());
    } else if (this.phase === 'sync') {
      this.status('Set the pieces to match the screen, then tap “Board matches”.', 'action');
    }
  }

  /** The board matches the game again after pieces were put back: say so. */
  sayBackInStep() {
    if (this.phase === 'execute' && this.pending) {
      this.speaker.say(`Thanks. Now ${this.isOnline ? "your opponent's" : 'my'} move: ${describeMove(this.pending, { instructions: true }).spoken}`);
    } else if (this.phase === 'human') {
      this.speaker.say(this.vsComputer ? 'Thanks, that matches. Your move.' : `Thanks, that matches. ${this.chess.turn() === 'w' ? 'White' : 'Black'} to move.`);
    }
  }

  /**
   * No legal move fits the board (read.status 'unexplained'), or the player
   * is putting pieces back and it isn't right yet: say what's wrong, and
   * wait for the board to match (offBoard).
   */
  explainOffBoard(fen, read, decision, puttingBack) {
    const words = explainBoard(fen, read.seen, { putBack: puttingBack });
    const key = `${fen} ${words.text}`;
    this.status(words.text, 'warn');
    if (this.offBoard !== key) this.speaker.say(words.spoken);
    this.offBoard = key;
    return { status: 'unexplained', accepted: false, candidates: decision.candidates, explanation: words, puttingBack };
  }

  // ------------------------------------------------ moves out of turn

  announceOutOfTurn(move) {
    const turn = this.chess.turn();
    const key = `${this.chess.fen()} ${move.from}${move.to}`;
    const mover = this.sideLabel(move.color);
    const words = describeMove(move);
    const back = putBackWords(move);
    if (this.phase === 'execute' && this.pending) {
      const pending = describeMove(this.pending, { instructions: true });
      this.status(`Make ${this.them}'s move first: ${pending.text}. ${back.text}`, 'warn');
      if (this.offBoard !== key) this.speaker.say(`${back.spoken} Then make ${this.isOnline ? "your opponent's" : 'my'} move first. ${pending.spoken}`);
    } else {
      const whose = this.vsComputer ? 'your' : `${this.sideLabel(turn)}'s`;
      this.status(`It's ${whose} turn, but ${mover} moved (${words.text}). ${back.text}`, 'warn');
      if (this.offBoard !== key) {
        this.speaker.say(`It's ${this.vsComputer ? 'your' : (turn === 'w' ? 'White' : 'Black') + "'s"} turn. ${words.spoken.replace(/\.$/, '')} was ${mover}'s move. ${back.spoken}`);
      }
    }
    this.offBoard = key;
  }

  // ------------------------------------------ result set on the board

  /** "White wins." / "You win." / "Draw." for a result. */
  resultText(result) {
    if (result === '1/2-1/2') return 'Draw.';
    const winner = result === '1-0' ? 'w' : 'b';
    if (this.vsComputer) return winner === this.playerColor ? 'You win.' : `${this.isOnline ? 'Your opponent' : 'The computer'} wins.`;
    return `${this.sideLabel(winner)} wins.`;
  }

  /** The kings were put in the centre: ask before ending the game. */
  proposeResult(result, prevPhase = this.phase) {
    this.proposal = { result, prevPhase };
    const text = this.resultText(result);
    this.setPhase('confirm');
    this.speaker.say(`Kings in the centre. ${text} Tap confirm to end the game.`);
    this.status(`Kings in the centre: ${text}`, 'action');
    this.dispatchEvent(new CustomEvent('proposal', { detail: { result, text } }));
  }

  confirmResult() {
    if (this.phase !== 'confirm') return;
    const { result } = this.proposal;
    this.proposal = null;
    this.thinkToken++;
    this.pending = null;
    this.finish(result, `Result set on the board. ${this.resultText(result)}`);
  }

  /** Not ending the game after all. `quiet`: the board already shows why. */
  cancelResult({ quiet = false } = {}) {
    if (this.phase !== 'confirm') return;
    const prev = this.proposal.prevPhase;
    this.proposal = null;
    this.setPhase(prev);
    if (!quiet) {
      this.status('Put the kings back where they were to carry on.', 'warn');
    } else if (prev === 'execute') {
      this.status(this.pendingText(), 'action');
    } else {
      this.status(this.vsComputer ? 'Your move' : `${this.sideLabel(this.chess.turn())} to move`);
    }
  }

  // --------------------------------------------------- manual corrections

  /** Player entered a move by tapping the on-screen board. */
  manualMove(from, to, promotion) {
    if (this.phase === 'confirm') this.cancelResult({ quiet: true });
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

  /**
   * Take back the last move. Against the computer, that's the player's last
   * move (and the computer's reply); between two people, the last move.
   */
  undo() {
    if (this.isOnline) return this.requestTakeback();
    this.offBoard = null;
    if (this.phase === 'confirm') this.cancelResult({ quiet: true });
    if (this.phase === 'thinking') this.engine.stop?.();
    this.thinkToken++;
    if (this.phase === 'over') return false;
    const history = this.chess.history({ verbose: true });
    if (!this.vsComputer) {
      if (history.length) this.chess.undo();
    } else if (this.pending) {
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

  /** `color` resigns (defaults to the person playing the computer). */
  resign(color = this.playerColor) {
    if (this.phase === 'over') return false;
    if (this.isOnline) {
      // Over once the relay has it, so both phones agree (applyRoom).
      if (!this.room?.send({ type: 'resign' })) return this.notConnected();
      this.status('Resigning…');
      return true;
    }
    this.thinkToken++;
    this.pending = null;
    const reason = this.vsComputer ? 'You resigned.' : `${this.sideLabel(color)} resigned.`;
    this.finish(color === 'w' ? '0-1' : '1-0', reason);
    return true;
  }

  agreeDraw() {
    if (this.phase === 'over') return;
    if (this.isOnline) {
      this.offerDraw();
      return;
    }
    this.thinkToken++;
    this.pending = null;
    this.finish('1/2-1/2', 'Draw agreed.');
  }

  // ------------------------------------------------------------ game end

  checkGameOver() {
    const c = this.chess;
    if (!c.isGameOver()) return false;
    let result = '1/2-1/2';
    let reason = 'Draw';
    if (c.isCheckmate()) {
      result = c.turn() === 'w' ? '0-1' : '1-0';
      if (!this.vsComputer) reason = `Checkmate. ${this.sideLabel(c.turn() === 'w' ? 'b' : 'w')} wins.`;
      else reason = c.turn() === this.playerColor ? `Checkmate. ${this.isOnline ? 'Your opponent' : 'The computer'} wins.` : 'Checkmate. You win!';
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
      opponent: this.opponent,
      playerColor: this.playerColor,
      level: this.level,
      pgn: this.chess.pgn(),
      pending: this.pending ? this.pending.san : null,
      online: this.online ? { ...this.online, epoch: this.epoch } : undefined,
    });
  }

  // ---------------------------------------------------------------- online

  /** Connect the game to the relay (online.js RoomLink), or disconnect it (null). */
  attachRoom(link) {
    if (this.room && this.onRoomState) this.room.removeEventListener('state', this.onRoomState);
    this.room = link;
    if (!link) return;
    this.onRoomState = (e) => this.applyRoom(e.detail);
    link.addEventListener('state', this.onRoomState);
    if (link.state) this.applyRoom(link.state);
  }

  /** "Not connected": nothing was sent. Returns false. */
  notConnected() {
    this.status('Not connected to your opponent right now. Try again in a moment.', 'warn');
    return false;
  }

  /** The opponent's turn: their move, if the relay has it, is to be made here; else wait for it. */
  opponentTurn() {
    if (!this.pending) {
      const next = this.roomMove(this.chess.history().length);
      if (next) this.pending = moveFromUci(this.chess.fen(), next);
    }
    if (this.pending) {
      this.save();
      this.setPhase('execute');
      this.announcePending();
      return;
    }
    this.setPhase('waiting');
    this.status(this.waitingText());
  }

  /** The relay's move at `ply`, if its game so far is this one. */
  roomMove(ply) {
    const st = this.roomState;
    if (!st || st.epoch !== this.epoch || st.moves.length <= ply) return null;
    const local = this.chess.history({ verbose: true }).map(uciOf);
    return local.every((u, i) => st.moves[i] === u) ? st.moves[ply] : null;
  }

  waitingText() {
    const st = this.roomState;
    const them = this.playerColor === 'w' ? 'b' : 'w';
    if (!st) return 'Connecting to the game…';
    if (!st.joined?.[them]) return 'Waiting for your opponent to join…';
    if (!st.present?.[them]) return 'Waiting for your opponent’s move (they’re not connected right now)…';
    return 'Waiting for your opponent’s move…';
  }

  /** Send the relay this phone's moves it hasn't got yet. */
  sendMoves() {
    const st = this.roomState;
    if (!this.room || !st || st.epoch !== this.epoch) return;
    const moves = this.chess.history({ verbose: true });
    for (let ply = st.moves.length; ply < moves.length; ply++) this.room.send({ type: 'move', ply, uci: uciOf(moves[ply]) });
  }

  /**
   * The online game as the relay has it (room.js state()). Its moves are the
   * game: this phone's moves it hasn't got are sent, the opponent's new move
   * is to be made on this board, and moves taken back there are taken back
   * here.
   */
  applyRoom(state) {
    if (!this.isOnline || !state || !Array.isArray(state.moves)) return;
    this.roomState = state;
    try {
      for (const [c, side] of [['w', 'White'], ['b', 'Black']]) {
        if (state.names?.[c]) this.chess.setHeader(side, state.names[c]);
      }
      if (this.phase === 'over') return;
      const event = state.event || {};
      const me = this.playerColor;
      const local = this.chess.history({ verbose: true }).map(uciOf);
      const room = state.moves;
      let same = 0;
      while (same < local.length && same < room.length && local[same] === room[same]) same++;
      const takenBack = state.epoch !== this.epoch;
      this.epoch = state.epoch;
      let adopted = false;
      if (same === room.length && same < local.length && !takenBack) {
        this.sendMoves(); // this phone's move, not there yet
      } else if (same < local.length || room.length - same > 1 || (room.length > same && this.chess.turn() === me)) {
        this.adoptRoom(room, event, same);
        adopted = true;
      } else if (room.length > same) {
        // The opponent's move, to be made on this board.
        if (!this.pending || uciOf(this.pending) !== room[same]) {
          this.pending = moveFromUci(this.chess.fen(), room[same]);
          this.save();
          if (this.phase === 'waiting' || this.phase === 'execute') {
            this.setPhase('execute');
            this.announcePending();
          }
          // (In the middle of something else, it's announced after: nextTurn.)
        }
      } else if (this.pending) {
        // The opponent's move was taken back before it was made here.
        this.pending = null;
        this.save();
        if (this.phase === 'execute') this.nextTurn();
      }
      if (state.result) {
        this.finishOnline(state.result);
        return;
      }
      const noted = this.noteEvent(event, adopted);
      // Whether the opponent has joined, and is connected, shows while waiting.
      if (!noted && this.phase === 'waiting' && this.waitingText() !== this.statusText) this.status(this.waitingText());
    } finally {
      this.dispatchEvent(new CustomEvent('room', { detail: state }));
    }
  }

  /**
   * The relay's moves differ from this phone's beyond the next move (moves
   * taken back, or this phone missed some): take its game, and have the
   * player set the board to match.
   */
  adoptRoom(moves, event, same) {
    const before = this.chess.history({ verbose: true });
    while (this.chess.history().length > same) this.chess.undo();
    this.pending = null;
    this.thinkToken++;
    for (const uci of moves.slice(same)) {
      const m = moveFromUci(this.chess.fen(), uci);
      if (!m) break;
      this.chess.move(m.san);
    }
    // The opponent's last move, if new here, is still to be made on the board.
    const last = this.chess.history({ verbose: true }).at(-1);
    if (last && this.chess.history().length > same && last.color !== this.playerColor) {
      this.chess.undo();
      this.pending = moveFromUci(this.chess.fen(), uciOf(last));
    }
    this.offBoard = null;
    this.save();
    const gone = before.slice(same).map((m) => m.san).join(' ');
    let why = 'This phone has caught up with the game.';
    if (event.kind === 'accepted' && event.offer?.kind === 'takeback' && gone) {
      why = event.offer.by === this.playerColor ? `Your opponent agreed: ${gone} taken back.` : `Taken back: ${gone}.`;
      this.speaker.say(event.offer.by === this.playerColor ? 'Your opponent agreed to the takeback.' : 'Taken back.');
    }
    this.setPhase('sync');
    this.status(`${why} Set the pieces to match the screen, then tap “Board matches”.`, 'action');
  }

  /** Say what the opponent did (offers and answers). True if the status line was set. */
  noteEvent(event, adopted) {
    const me = this.playerColor;
    const mine = event.by === me;
    const offer = event.offer || this.roomState?.offer;
    const what = offer?.kind === 'draw' ? 'draw' : 'takeback';
    if (event.kind === 'offer') {
      if (mine) {
        this.status(what === 'draw' ? 'Draw offered. Waiting for your opponent’s answer…' : 'Asked your opponent to take back your last move…');
      } else {
        // (The question and its buttons show under the status line, which keeps saying what to do on the board.)
        this.speaker.say(what === 'draw' ? 'Your opponent offers a draw.' : 'Your opponent asks to take back their last move.');
      }
      return true;
    }
    if (event.kind === 'declined' && !mine) {
      this.speaker.say(`Your opponent said no to the ${what}.`);
      this.restoreStatus();
      this.status(`Your opponent said no to the ${what}. ${this.statusText ?? ''}`.trim(), 'warn');
      return true;
    }
    if ((event.kind === 'declined' || event.kind === 'cancelled' || event.kind === 'accepted') && !adopted) {
      if (event.kind === 'accepted' && !mine) this.speaker.say('Your opponent agreed to the takeback.');
      this.restoreStatus();
      return true;
    }
    if (event.kind === 'joined' && !mine) this.speaker.say('Your opponent has joined.');
    return false;
  }

  /** The relay says the game is over (resigned, or a draw agreed). */
  finishOnline({ result, how, by }) {
    this.thinkToken++;
    // The opponent's last move was played, even if not yet copied onto this board.
    if (this.pending) this.chess.move(this.pending.san);
    this.pending = null;
    let reason = this.resultText(result);
    if (how === 'resigned') reason = by === this.playerColor ? 'You resigned.' : 'Your opponent resigned. You win!';
    else if (how === 'agreed') reason = 'Draw agreed.';
    this.finish(result, reason);
  }

  /** Online: ask the opponent to take back this player's last move. */
  requestTakeback() {
    if (this.phase === 'over') return false;
    if (!this.chess.history({ verbose: true }).some((m) => m.color === this.playerColor)) {
      this.status('You haven’t made a move to take back yet.', 'warn');
      return false;
    }
    if (!this.room?.send({ type: 'takeback' })) return this.notConnected();
    this.status('Asking your opponent to take back your last move…');
    return true;
  }

  offerDraw() {
    if (this.phase === 'over') return false;
    if (!this.room?.send({ type: 'draw' })) return this.notConnected();
    this.status('Offering a draw…');
    return true;
  }

  /** Answer the opponent's offer (draw or takeback). */
  answerOffer(accept) {
    if (!this.room?.send({ type: 'answer', accept: !!accept })) return this.notConnected();
    return true;
  }

  cancelOffer() {
    if (!this.room?.send({ type: 'cancel' })) return this.notConnected();
    return true;
  }
}

/**
 * The move by the side NOT to move that explains the board, if it clearly
 * does and fits much better than the best move by the side to move
 * (inTurnCost, that move's cost). The camera sees which squares changed, not
 * which colour now stands there, so a capture (Qb3xb8) looks just like the
 * reverse capture by the other side (Rb8xb3): only a clear lead counts.
 */
export function readOutOfTurn(fen, { change, maxChange, changedCount, spill = null, pillar = null }, inTurnCost) {
  const parts = fen.split(' ');
  parts[1] = parts[1] === 'w' ? 'b' : 'w';
  parts[3] = '-';
  let flipped;
  try {
    flipped = new Chess(parts.join(' '));
  } catch {
    return null; // e.g. the other side would be "in check" with nobody to move
  }
  const ranked = rankCandidates(buildCandidates(flipped.fen(), flipped.moves({ verbose: true })), change, MATCH, spill, pillar);
  const d = decide({ ranked, maxChange, changedCount }, MATCH, VISION);
  if (d.status !== 'confident' || !d.best.options.length) return null;
  if (d.best.cost + MATCH.outOfTurnMargin > inTurnCost) return null;
  return d.best.options[0][0];
}

/**
 * A link that opens a game on Lichess's analysis board, with its engine
 * running in the player's browser. Nothing is uploaded or saved (signed-in
 * players can keep it with Menu > Study). Lichess reads a URL-encoded PGN
 * after /analysis/pgn/; a very long game falls back to its moves alone
 * (e4_e5_Nf3), Lichess's shorter form, to keep the address a sensible length.
 */
export const LICHESS_ANALYSIS = 'https://lichess.org/analysis/pgn/';
export function lichessAnalysisUrl(pgn, { maxLength = 6000 } = {}) {
  const full = LICHESS_ANALYSIS + encodeURIComponent(pgn.trim());
  if (full.length <= maxLength) return full;
  const chess = new Chess();
  chess.loadPgn(pgn);
  return LICHESS_ANALYSIS + chess.history().map(encodeURIComponent).join('_');
}
