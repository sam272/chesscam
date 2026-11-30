// Turning moves into words, and saying them out loud with the browser's
// built-in speech synthesis (works offline on iPhone and Android).

const PIECE = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const cap = (s) => s[0].toUpperCase() + s.slice(1);

/** "f6" -> "F 6" so speech engines read it as a square, not a word. */
export const spokenSquare = (sq) => `${sq[0].toUpperCase()} ${sq[1]}`;

function suffix(move) {
  if (move.san.includes('#')) return ', checkmate';
  if (move.san.includes('+')) return ', check';
  return '';
}

function isFlag(move, flag, method) {
  return typeof move[method] === 'function' ? move[method]() : (move.flags || '').includes(flag);
}

/**
 * Words for a move. `instructions: true` adds what to physically do, for the
 * computer's moves that the player has to carry out on the board.
 * Returns { spoken, text }.
 */
export function describeMove(move, { instructions = false } = {}) {
  const rank = move.from[1];
  if (isFlag(move, 'k', 'isKingsideCastle') || isFlag(move, 'q', 'isQueensideCastle')) {
    const king = isFlag(move, 'k', 'isKingsideCastle');
    const side = king ? 'kingside' : 'queenside';
    const rookFrom = (king ? 'h' : 'a') + rank;
    const rookTo = (king ? 'f' : 'd') + rank;
    let spoken = `Castles ${side}${suffix(move)}.`;
    if (instructions) {
      spoken += ` King to ${spokenSquare(move.to)}, rook ${spokenSquare(rookFrom)} to ${spokenSquare(rookTo)}.`;
    }
    return { spoken, text: `Castles ${side} (K ${move.from}→${move.to}, R ${rookFrom}→${rookTo})` };
  }

  const piece = cap(PIECE[move.piece]);
  const verb = move.captured ? `takes ${PIECE[move.captured]} on` : 'to';
  let spoken = `${piece}, ${spokenSquare(move.from)} ${verb} ${spokenSquare(move.to)}`;
  let text = `${piece} ${move.from} ${move.captured ? '×' : '→'} ${move.to}`;
  if (isFlag(move, 'e', 'isEnPassant')) {
    const taken = move.to[0] + move.from[1];
    spoken += ', en passant';
    text += ' e.p.';
    if (instructions) spoken += `. Remove the pawn on ${spokenSquare(taken)}`;
  }
  if (move.promotion) {
    spoken += `, promotes to a ${PIECE[move.promotion]}`;
    text += ` =${PIECE[move.promotion]}`;
  }
  spoken += suffix(move) + '.';
  if (move.san.includes('#')) text += ' — checkmate';
  else if (move.san.includes('+')) text += ' — check';
  return { spoken, text };
}

export class Speaker {
  constructor() {
    this.enabled = 'speechSynthesis' in window;
    this.voice = null;
    this.unlocked = false;
    if (this.enabled) {
      const pick = () => {
        const voices = speechSynthesis.getVoices();
        this.voice =
          voices.find((v) => v.lang === 'en-US' && v.localService) ||
          voices.find((v) => v.lang?.startsWith('en') && v.localService) ||
          voices.find((v) => v.lang?.startsWith('en')) ||
          null;
      };
      pick();
      speechSynthesis.addEventListener?.('voiceschanged', pick);
    }
  }

  /** iOS only allows speech after a tap; call this from a tap handler once. */
  unlock() {
    if (!this.enabled || this.unlocked) return;
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    speechSynthesis.speak(u);
    this.unlocked = true;
  }

  say(text, { interrupt = true } = {}) {
    if (!this.enabled || !text) return;
    if (interrupt) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (this.voice) u.voice = this.voice;
    u.rate = 0.95;
    speechSynthesis.speak(u);
  }
}
