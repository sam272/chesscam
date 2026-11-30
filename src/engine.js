// Stockfish (WebAssembly, single-threaded "lite" build) in a Web Worker,
// spoken to over the UCI protocol. Falls back to a very simple built-in
// player if the engine can't load, so a game can always continue.

import { Chess } from '../vendor/chessjs/chess.js';

const ENGINE_URL = new URL('../vendor/stockfish/stockfish-19-lite-single.js', import.meta.url);

// Strength levels. "Skill Level" makes Stockfish deliberately pick weaker
// moves; depth / movetime limit how far it looks.
export const LEVELS = [
  { label: 'Beginner', skill: 0, depth: 1 },
  { label: 'Novice', skill: 1, depth: 2 },
  { label: 'Casual', skill: 3, depth: 4 },
  { label: 'Casual+', skill: 5, depth: 6 },
  { label: 'Club', skill: 8, depth: 8 },
  { label: 'Club+', skill: 11, movetime: 500 },
  { label: 'Strong', skill: 14, movetime: 800 },
  { label: 'Expert', skill: 17, movetime: 1000 },
  { label: 'Master', skill: 20, movetime: 1500 },
  { label: 'Maximum', skill: 20, movetime: 3000 },
];

export class Engine {
  constructor() {
    this.worker = null;
    this.listeners = new Set();
    this.ready = null;
    this.failed = false;
  }

  init() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      try {
        this.worker = new Worker(ENGINE_URL);
        this.worker.onmessage = (e) => {
          const line = typeof e.data === 'string' ? e.data : String(e.data);
          for (const fn of [...this.listeners]) fn(line);
        };
        this.worker.onerror = () => {
          this.failed = true;
        };
        this.send('uci');
        await this.waitFor((l) => l === 'uciok', 20000);
        await this.isReady();
        return true;
      } catch (err) {
        console.warn('Stockfish unavailable, using the simple fallback player.', err);
        this.failed = true;
        if (this.worker) this.worker.terminate();
        this.worker = null;
        return false;
      }
    })();
    return this.ready;
  }

  send(cmd) {
    this.worker?.postMessage(cmd);
  }

  waitFor(predicate, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(fn);
        reject(new Error('Engine timed out'));
      }, timeoutMs);
      const fn = (line) => {
        if (!predicate(line)) return;
        clearTimeout(timer);
        this.listeners.delete(fn);
        resolve(line);
      };
      this.listeners.add(fn);
    });
  }

  async isReady() {
    this.send('isready');
    await this.waitFor((l) => l === 'readyok', 20000);
  }

  async newGame() {
    await this.init();
    if (!this.worker) return;
    this.send('ucinewgame');
    await this.isReady();
  }

  /** Returns a UCI move string such as "e2e4" or "e7e8q". */
  async bestMove(fen, levelIndex) {
    await this.init();
    const level = LEVELS[Math.min(Math.max(levelIndex, 0), LEVELS.length - 1)];
    if (!this.worker) return fallbackMove(fen);
    this.send(`setoption name Skill Level value ${level.skill}`);
    this.send(`position fen ${fen}`);
    const done = this.waitFor((l) => l.startsWith('bestmove'), 60000);
    this.send(level.movetime ? `go movetime ${level.movetime}` : `go depth ${level.depth}`);
    const line = await done;
    const move = line.split(' ')[1];
    if (!move || move === '(none)') return null;
    return move;
  }

  stop() {
    this.send('stop');
  }
}

const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** Grab the biggest capture, else a random move. Only used if Stockfish fails. */
export function fallbackMove(fen) {
  const chess = new Chess(fen);
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return null;
  let best = [];
  let bestScore = -Infinity;
  for (const m of moves) {
    let score = (m.captured ? VALUE[m.captured] * 10 - VALUE[m.piece] : 0) + (m.promotion ? 8 : 0);
    if (m.san.includes('#')) score += 1000;
    if (score > bestScore) {
      bestScore = score;
      best = [m];
    } else if (score === bestScore) best.push(m);
  }
  const m = best[Math.floor(Math.random() * best.length)];
  return m.from + m.to + (m.promotion || '');
}
