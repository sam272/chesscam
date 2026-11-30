// Detection benchmark: plays scripted games on the simulated board, moving
// the pieces with a hand like a person would, and counts how often the
// camera reads each move correctly, isn't sure, or gets it wrong.
// Open tests/bench.html and call runBench({...}) from the console.

import { Chess } from '../vendor/chessjs/chess.js';
import { SimulatedBoard } from '../src/sources/simulator.js';
import { SquareSampler } from '../src/vision/sampler.js';
import { BoardTracker } from '../src/vision/tracker.js';
import { cellsToSquares, spillMap } from '../src/vision/geometry.js';
import { buildCandidates, rankCandidates, decide } from '../src/vision/matcher.js';
import { VISION, MATCH } from '../src/config.js';

// Knight development from the starting position, both sides, several ways.
export const KNIGHT_GAMES = [
  'Nf3 Nf6 Nc3 Nc6 e4 e5 Nh4 Nh5 Nb5 Nb4 Na3 Na6',
  'Nc3 d5 Nf3 Nc6 d4 Nf6 Bf4 Nh5 Ne5 Nb4',
].map((g) => g.split(' '));

export const GAMES = [
  'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Nb8 d4 Nbd7',
  'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7 Qd2 O-O O-O-O Nbd7 g4 b5',
  'e4 Nf6 e5 d5 exd6 exd6 Nf3 Be7 Bc4 O-O O-O Nc6 d4 Bg4 c3 Re8',
].map((g) => g.split(' '));

const centre = (sq) => [sq.charCodeAt(0) - 96.5, Number(sq[1]) - 0.5];

/** The physical steps a person takes for a move: [from, to] pairs (to null = off the board). */
function physicalSteps(m) {
  const r = m.from[1];
  if (m.isKingsideCastle()) return [[m.from, m.to], [`h${r}`, `f${r}`]];
  if (m.isQueensideCastle()) return [[m.from, m.to], [`a${r}`, `d${r}`]];
  if (m.isEnPassant()) return [[m.from, m.to], [m.to[0] + m.from[1], null]];
  if (m.captured) return [[m.to, null], [m.from, m.to]];
  return [[m.from, m.to]];
}

// The setup KnightVision is tuned for: phone on a tripod at the side of the
// board, about 50 degrees up, portrait, wide lens (board ~70% of the width),
// wooden set.
export const SIDE_VIEW = { azimuth: 270, elevation: 50, style: 'wood', width: 360, height: 640, fill: 0.7 };

export async function runBench({
  azimuth = 75, elevation = 58, noise = 8, style = 'standard', pieces = 'staunton', retries = 0, games = GAMES,
  width = 640, height = 480, fill = 0.88, twoPlayer = false, onDecision = null,
} = {}) {
  const sim = new SimulatedBoard({ azimuth, elevation, noise, style, pieces, width, height, fill, interactive: false });
  const sampler = new SquareSampler({ samplesPerSide: VISION.samplesPerSide, inset: VISION.sampleInset });
  sampler.setCorners(sim.trueCorners(), sim.width, sim.height);
  const rot = sim.trueRotation();
  const spill = spillMap(sim.trueCorners(), rot);
  const tracker = new BoardTracker(VISION);
  const frame = () => tracker.push(sampler.sample(sim.grab()));
  const counts = { correct: 0, unsure: 0, wrong: 0 };
  const misses = [];
  for (const game of games) {
    const chess = new Chess();
    sim.setPosition(chess.fen());
    for (let i = 0; i < VISION.stableFrames + 2; i++) frame();
    tracker.setReference(tracker.stableFeatures ? tracker.stableFeatures() : tracker.latest);
    for (const san of game) {
      const m = new Chess(chess.fen()).move(san);
      let settled = null;
      const on = (e) => (settled = e.detail);
      tracker.addEventListener('settled', on);
      for (const [from, to] of physicalSteps(m)) {
        sim.hand = centre(from);
        frame();
        frame();
        sim.place(from, to);
        sim.hand = to ? centre(to) : [-1, 4];
        frame();
        frame();
      }
      sim.hand = null;
      let d = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        settled = null;
        if (attempt > 0) tracker.retry?.(4);
        for (let i = 0; i < 30 && !settled; i++) frame();
        if (!settled) break;
        const pillar = settled.pillarChange ? cellsToSquares(settled.pillarChange, rot) : null;
        // Two-player games also consider "that move and a reply" (the other
        // player may have moved before the camera looked).
        const followUps = twoPlayer ? (mv) => new Chess(mv.after).moves({ verbose: true }) : null;
        const ranked = rankCandidates(buildCandidates(chess.fen(), chess.moves({ verbose: true }), followUps), cellsToSquares(settled.change, rot), MATCH, spill, pillar);
        d = decide({ ranked, maxChange: settled.maxChange, changedCount: settled.changedCount }, MATCH, VISION);
        onDecision?.({ san, ranked, decision: d, change: cellsToSquares(settled.change, rot), pillar });
        if (d.status === 'confident') break;
      }
      tracker.removeEventListener('settled', on);
      const key = m.from + m.to;
      if (d?.status === 'confident' && d.best.key === key) counts.correct++;
      else if (d?.status === 'confident') {
        counts.wrong++;
        misses.push(`${san}: WRONG ${d.best.key}`);
      } else {
        counts.unsure++;
        misses.push(`${san}: ${d?.status} [${(d?.candidates || []).slice(0, 2).map((c) => `${c.key} ${c.cost.toFixed(2)} min${c.minC.toFixed(2)}`).join(' | ')}]`);
      }
      chess.move(san);
      if (settled) tracker.setReference(settled.features);
    }
  }
  return { config: `${style}/${pieces} az${azimuth} el${elevation} noise${noise} ${width}x${height}${twoPlayer ? ' 2p' : ''}`, ...counts, misses };
}
