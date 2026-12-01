// Turns "which squares changed" into "which legal move was played".
//
// For every legal move we know exactly which squares should look different
// afterwards (from, to, plus the rook for castling and the captured pawn for
// en passant): they are the squares whose occupant differs between the FEN
// before and after the move. Each candidate gets a cost:
//
//   cost = sum over expected squares of (1 - changed)
//        + spillWeight * changes just behind those squares in the picture
//          (a tall piece can overlap the square behind it)
//        + outsideWeight * changes anywhere else
//
// The cheapest candidate wins if it is cheap enough, clearly ahead, every
// square it touches visibly changed, and nothing it can't explain changed a
// lot.
//
// Besides legal moves there are "result signals", the convention used with
// DGT electronic boards: both kings placed on the four centre squares ends
// the game. Both on light squares (d5, e4) = White wins, both on dark
// squares (d4, e5) = Black wins, one of each = draw. Kings on neighbouring
// squares can never happen in a real game, so a signal can't be mistaken
// for a move.

import { SQUARES, squareIndex } from './geometry.js';

const CENTRE = ['d4', 'e5', 'd5', 'e4'];

/** NEIGHBOURS[i] = the up-to-8 squares touching square i (a1 = 0). */
const NEIGHBOURS = Array.from({ length: 64 }, (_, i) => {
  const out = [];
  for (let df = -1; df <= 1; df++) {
    for (let dr = -1; dr <= 1; dr++) {
      const f = (i % 8) + df;
      const r = Math.floor(i / 8) + dr;
      if ((df || dr) && f >= 0 && f < 8 && r >= 0 && r < 8) out.push(r * 8 + f);
    }
  }
  return out;
});
const isLight = (sq) => (sq.charCodeAt(0) - 97 + Number(sq[1]) - 1) % 2 === 1;

/**
 * Candidates for the kings-in-the-centre result signal, as groups with
 * `signal` set to '1-0', '0-1' or '1/2-1/2'. A piece already standing on a
 * centre square has to be moved out of the way, but that square changes
 * either way, so it's covered.
 */
export function kingSignalCandidates(beforeFen) {
  const before = placementFromFen(beforeFen);
  const wk = before.indexOf('K');
  const bk = before.indexOf('k');
  if (wk < 0 || bk < 0) return [];
  const groups = new Map();
  for (const a of CENTRE) {
    for (const b of CENTRE) {
      if (a === b) continue;
      const after = [...before];
      after[wk] = '';
      after[bk] = '';
      after[squareIndex(a)] = 'K';
      after[squareIndex(b)] = 'k';
      const squares = changedSquares(before, after);
      const result = isLight(a) === isLight(b) ? (isLight(a) ? '1-0' : '0-1') : '1/2-1/2';
      const key = `signal ${[...squares].sort((x, y) => x - y).join(',')}`;
      if (!groups.has(key)) groups.set(key, { key, squares, options: [], plies: 0, signal: result, from: null, to: null, tall: true, after });
    }
  }
  return [...groups.values()];
}

/** Piece placement of a FEN as an array of 64 codes ('' = empty), a1 = 0. */
export function placementFromFen(fen) {
  const out = new Array(64).fill('');
  const rows = fen.split(' ')[0].split('/');
  for (let r = 0; r < 8; r++) {
    const rank = 7 - r;
    let file = 0;
    for (const ch of rows[r]) {
      if (ch >= '1' && ch <= '8') file += Number(ch);
      else {
        out[rank * 8 + file] = ch;
        file++;
      }
    }
  }
  return out;
}

/** Squares (as indexes) whose occupant differs between two placements. */
export function changedSquares(before, after) {
  const out = [];
  for (let i = 0; i < 64; i++) if (before[i] !== after[i]) out.push(i);
  return out;
}

/**
 * Build candidate groups. Promotions to different pieces change the same
 * squares, so they are grouped together and the player picks the piece.
 *   legal: chess.js verbose moves (each has from, to, after, promotion, san)
 *   followUps: optional (move) => array of replies, to also consider two-move
 *              sequences (used when the human makes the computer's move and
 *              then their own before the camera caught up).
 */
export function buildCandidates(beforeFen, legal, followUps) {
  const before = placementFromFen(beforeFen);
  const groups = new Map();
  const add = (moves, afterFen) => {
    const after = placementFromFen(afterFen);
    const squares = changedSquares(before, after);
    const first = moves[0];
    const key = moves.map((m) => m.from + m.to).join(' ');
    let g = groups.get(key);
    if (!g) {
      const tall = moves.some((m) => m.piece === 'k' || m.piece === 'q');
      g = { key, squares, options: [], plies: moves.length, from: first.from, to: first.to, tall, after };
      groups.set(key, g);
    }
    g.options.push(moves);
  };
  for (const m of legal) {
    add([m], m.after);
    if (followUps) for (const reply of followUps(m)) add([m, reply], reply.after);
  }
  return [...groups.values()];
}

/**
 * Score every candidate against per-square change values.
 *   change: { [square]: 0..1 } from the squares themselves
 *   spill:  optional, spill[squareIndex] = squares just behind it in the
 *           picture, best-aligned first (see geometry.spillMap); without it
 *           every unexplained change counts in full.
 *   pillar: optional { [square]: 0..1 } from where pieces stand up in the
 *           picture (see sampler.js). It isn't used in the cost (tall pieces
 *           spread pillar changes too widely for that) but kept per square
 *           to break ties in decide().
 * Returns candidates sorted cheapest first, each with `cost`, `minC` (the
 * weakest change among its squares), `maxOther` (the strongest change it
 * can't explain) and `pill` (pillar change on each of its squares).
 */
export function rankCandidates(candidates, change, cfg, spill = null, pillar = null) {
  const c = new Float32Array(64);
  let total = 0;
  for (let i = 0; i < 64; i++) {
    c[i] = change[SQUARES[i]] || 0;
    total += c[i];
  }
  const strongest = [...Array(64).keys()].filter((i) => c[i] > 0.05).sort((a, b) => c[b] - c[a]);
  const ranked = candidates.map((g) => {
    let inside = 0;
    let minC = 1;
    const own = new Set(g.squares);
    for (const s of g.squares) {
      // A piece that moved toward the camera now stands in front of the
      // square it left and hides it; what changed on its new square is the
      // evidence for both.
      let e = c[s];
      if (spill) for (const t of g.squares) if (t !== s && spill[t][0] === s) e = Math.max(e, 0.8 * c[t]);
      inside += Math.min(e, 1);
      if (e < minC) minC = e;
    }
    let spillSum = 0;
    let sideSum = 0;
    const behind = new Set();
    const beside = new Set();
    if (spill) {
      for (const s of g.squares) {
        // Kings and queens are taller, so they overlap more of the picture.
        const sp = g.tall && spill[s].tall ? spill[s].tall : spill[s];
        for (const b of sp) if (!own.has(b)) behind.add(b);
        for (const b of sp.side || []) if (!own.has(b)) beside.add(b);
      }
      for (const b of beside) if (behind.has(b)) beside.delete(b);
      for (const b of behind) spillSum += c[b];
      for (const b of beside) sideSum += c[b];
    }
    let insideFloor = 0;
    for (const s of g.squares) insideFloor += c[s];
    const otherSum = Math.max(0, total - insideFloor - spillSum - sideSum);
    const cost =
      g.squares.length -
      inside +
      cfg.spillWeight * spillSum +
      cfg.sideWeight * sideSum +
      cfg.outsideWeight * otherSum +
      // A pair of moves (one player, then the other, before the board went
      // still) has to clearly beat any single move: in real games extra
      // changes (shadows, a wide piece) were otherwise "explained" as a
      // second move.
      cfg.extraPlyCost * Math.max(0, (g.plies || 1) - 1);
    // Squares right next to the move's squares: a piece set down off-centre
    // (or nudged by the hand) can show there. They still count in the cost,
    // but only a near-total change there blocks a confident answer.
    const near = new Set();
    for (const s of g.squares) {
      for (const n of NEIGHBOURS[s]) if (!own.has(n) && !behind.has(n) && !beside.has(n)) near.add(n);
    }
    const other = strongest.find((i) => !own.has(i) && !behind.has(i) && !beside.has(i) && !near.has(i));
    const nearest = strongest.find((i) => near.has(i));
    const pill = g.squares.map((sq) => (pillar ? pillar[SQUARES[sq]] || 0 : 0));
    return {
      ...g,
      cost,
      minC,
      maxOther: other === undefined ? 0 : c[other],
      maxNear: nearest === undefined ? 0 : c[nearest],
      pill,
    };
  });
  ranked.sort((a, b) => a.cost - b.cost || a.plies - b.plies);
  return ranked;
}

/**
 * Decide what the camera saw.
 *   expectedKey: key of the move we are waiting for (computer's move), if any.
 * Returns { status, best, candidates }, status one of:
 *   'none'       nothing meaningful changed
 *   'busy'       too much changed (hand over the board, camera bumped)
 *   'confident'  best is the move
 *   'uncertain'  can't tell; candidates holds the most likely options
 */
export function decide({ ranked, maxChange, changedCount }, cfg, visionCfg, expectedKey) {
  if (maxChange < 0.5) return { status: 'none', best: null, candidates: [] };
  if (changedCount > visionCfg.maxChangedSquares) return { status: 'busy', best: null, candidates: [] };
  const top = ranked.slice(0, 4);
  if (!ranked.length) return { status: 'uncertain', best: null, candidates: [] };
  const best = ranked[0];

  if (expectedKey) {
    const exp = ranked.find((g) => g.key === expectedKey);
    if (
      exp &&
      exp.cost <= cfg.maxCostExpected &&
      exp.cost <= best.cost + cfg.expectedSlack &&
      exp.minC >= cfg.minSquareChangeExpected &&
      exp.maxOther <= cfg.maxUnexplained + 0.1
    ) {
      return { status: 'confident', best: exp, candidates: top };
    }
  }

  // A rival that touches only some of the best move's squares (king-only vs
  // castling, the computer's move alone vs. it plus the player's reply) can't
  // explain the rest of the changes, so it doesn't count against the margin
  // when all of the best move's squares clearly changed.
  const covers = (big, small) =>
    small.squares.length < big.squares.length && small.squares.every((s) => big.squares.includes(s));
  const rivalOf = (winner) =>
    ranked.find((g) => g !== winner && !(winner.minC >= cfg.minSquareChange && covers(winner, g)));
  // Every square the move touches must visibly change, not just most of them,
  // and nothing else may have clearly changed. When no other move comes
  // anywhere close, a faint change and a bit more overlap are fine.
  const accept = (winner, margin) => {
    const clear = margin >= cfg.clearMargin;
    const standard =
      winner.cost <= (clear ? cfg.maxCostClear : cfg.maxCost) &&
      margin >= cfg.minMargin &&
      winner.minC >= (clear ? cfg.minSquareChangeClear : cfg.minSquareChange) &&
      winner.maxOther <= cfg.maxUnexplained &&
      (winner.maxNear ?? 0) <= cfg.maxUnexplainedNear;
    // A single move whose leftover changes are all right next to it
    // (shadows, overlap, a wide piece), with nothing elsewhere moved: a clear
    // leader is the move. From real games, where shadows made the right move
    // look costly. (A move plus a reply always needs the standard test: with
    // a noisy picture the reply can be made up from scattered changes.)
    const local =
      (winner.plies || 1) === 1 &&
      margin >= cfg.localMargin &&
      winner.maxOther <= cfg.localMaxOther &&
      winner.minC >= cfg.minSquareChange &&
      winner.cost <= cfg.localMaxCost;
    return standard || local;
  };
  const rival = rivalOf(best);
  const margin = rival ? rival.cost - best.cost : Infinity;
  if (accept(best, margin)) return { status: 'confident', best, candidates: top };

  // Moves explaining the board about equally well, e.g. a knight from the
  // back row versus the pawn in front of it to the same square (seen from
  // behind the other player, the knight's square is hidden and the knight
  // arriving overlaps the pawn's square), or a queen one square forward
  // versus diagonally (the square in between is overlapped).
  // Where a piece stands up in the picture settles it: a piece leaving or
  // arriving shows as its body vanishing or appearing. The winner must stand
  // out from every near-tied move this way.
  if (rival && margin < cfg.minMargin) {
    const only = (a, b) => a.pill.filter((_, i) => !b.squares.includes(a.squares[i]));
    const mean = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : 0);
    const lead = (a, b) => mean(only(a, b)) - mean(only(b, a));
    const tied = ranked.filter((g) => g === best || (g.cost - best.cost < cfg.minMargin && !(best.minC >= cfg.minSquareChange && covers(best, g))));
    const winner = tied.find((w) => tied.every((g) => g === w || covers(w, g) || lead(w, g) >= cfg.pillarLead));
    if (winner) {
      const next = ranked.find((g) => !tied.includes(g) && !(winner.minC >= cfg.minSquareChange && covers(winner, g)));
      const rest = next ? next.cost - winner.cost : Infinity;
      // Normal (not relaxed) standards, and still clear of any third move.
      if (
        winner.cost <= cfg.maxCost &&
        rest >= cfg.minMargin &&
        winner.minC >= cfg.minSquareChange &&
        winner.maxOther <= cfg.maxUnexplained &&
        (winner.maxNear ?? 0) <= cfg.maxUnexplainedNear
      ) {
        return { status: 'confident', best: winner, candidates: top };
      }
    }
  }
  return { status: 'uncertain', best, candidates: top };
}

export function moveKey(move) {
  return move.from + move.to;
}

