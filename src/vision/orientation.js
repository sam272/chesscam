// Works out which way round the board is, using the starting position:
// two opposite edges have two rows of pieces each, the middle four rows are
// empty, and the lighter pieces belong to White.
//
// The same "do the occupied squares look different from the empty ones?"
// measure also scores candidate board positions for the automatic board
// finder (boardFitScore).

import { cellMeans, cellLumaStd } from './sampler.js';

const parity = (cell) => ((cell % 8) + Math.floor(cell / 8)) % 2;

function cellStats(features, perCell) {
  const means = cellMeans(features, perCell);
  const std = cellLumaStd(features, perCell);
  const luma = new Float32Array(64);
  for (let c = 0; c < 64; c++) luma[c] = 0.299 * means[3 * c] + 0.587 * means[3 * c + 1] + 0.114 * means[3 * c + 2];
  return { means, std, luma };
}

/**
 * How clearly the cells in `occupied` (a function cell -> bool) stand out
 * from the empty ones. Empty squares are modelled separately for light and
 * dark squares. Returns { separation, lumaDelta } where lumaDelta is each
 * cell's brightness relative to an empty square of the same colour.
 */
function occupancySeparation({ means, std, luma }, occupied) {
  const model = [0, 1].map((p) => {
    let r = 0, g = 0, b = 0, s = 0, l = 0, n = 0;
    for (let c = 0; c < 64; c++) {
      if (occupied(c) || parity(c) !== p) continue;
      r += means[3 * c];
      g += means[3 * c + 1];
      b += means[3 * c + 2];
      s += std[c];
      l += luma[c];
      n++;
    }
    n = n || 1;
    return { r: r / n, g: g / n, b: b / n, s: s / n, l: l / n };
  });
  const lumaDelta = new Float32Array(64);
  let occ = 0, nOcc = 0, emp = 0, emp2 = 0, nEmp = 0;
  for (let c = 0; c < 64; c++) {
    const m = model[parity(c)];
    const d =
      Math.abs(means[3 * c] - m.r) +
      Math.abs(means[3 * c + 1] - m.g) +
      Math.abs(means[3 * c + 2] - m.b) +
      2 * Math.abs(std[c] - m.s);
    lumaDelta[c] = luma[c] - m.l;
    if (occupied(c)) {
      occ += d;
      nOcc++;
    } else {
      emp += d;
      emp2 += d * d;
      nEmp++;
    }
  }
  if (!nOcc || !nEmp) return { separation: 0, lumaDelta };
  occ /= nOcc;
  emp /= nEmp;
  const empStd = Math.sqrt(Math.max(0, emp2 / nEmp - emp * emp));
  return { separation: (occ - emp) / (empStd + 4), lumaDelta };
}

/**
 * features: sampled board (see SquareSampler); perCell: samples per square.
 * Returns { rotation, separation, axisConfidence, sideConfidence, looksLikeStart }.
 */
export function detectOrientation(features, perCell, stats = cellStats(features, perCell)) {
  // rankAxis 'y': ranks run top-to-bottom on screen (White at top or bottom).
  // rankAxis 'x': ranks run left-to-right (White at left or right).
  const evaluate = (rankAxis) => {
    const along = (cell) => (rankAxis === 'y' ? Math.floor(cell / 8) : cell % 8);
    const { separation, lumaDelta } = occupancySeparation(stats, (c) => along(c) < 2 || along(c) > 5);
    const band = [0, 0];
    for (let c = 0; c < 64; c++) {
      const k = along(c);
      if (k < 2) band[0] += lumaDelta[c];
      else if (k > 5) band[1] += lumaDelta[c];
    }
    return { separation, bandLuma: [band[0] / 16, band[1] / 16] };
  };

  const ys = evaluate('y');
  const xs = evaluate('x');
  const useY = ys.separation >= xs.separation;
  const chosen = useY ? ys : xs;
  // Band 0 is the top rows (y axis) or the left columns (x axis).
  const whiteInBand0 = chosen.bandLuma[0] > chosen.bandLuma[1];
  let rotation;
  if (useY) rotation = whiteInBand0 ? 2 : 0;
  else rotation = whiteInBand0 ? 1 : 3;

  const axisConfidence = Math.abs(ys.separation - xs.separation);
  const sideConfidence = Math.abs(chosen.bandLuma[0] - chosen.bandLuma[1]);
  return {
    rotation,
    separation: chosen.separation,
    axisConfidence,
    sideConfidence,
    looksLikeStart: chosen.separation > 1.5 && axisConfidence > 1,
  };
}

/**
 * Which way round the board is when the position on it is known (resuming or
 * re-finding the board mid-game). cellsFor(rotation) gives { occupied, white }
 * (64 booleans per grid cell each) for that rotation. Every rotation is tried:
 * the occupied squares should stand out from the empty ones, and among
 * rotations that fit about as well (a position can look much the same turned
 * round), White's pieces should be the lighter ones.
 * Returns { rotation, separation }.
 */
export function matchPosition(features, perCell, cellsFor, stats = cellStats(features, perCell)) {
  const tried = [0, 1, 2, 3].map((rotation) => {
    const { occupied, white } = cellsFor(rotation);
    const { separation, lumaDelta } = occupancySeparation(stats, (c) => occupied[c]);
    let w = 0, nw = 0, b = 0, nb = 0;
    for (let c = 0; c < 64; c++) {
      if (!occupied[c]) continue;
      if (white[c]) {
        w += lumaDelta[c];
        nw++;
      } else {
        b += lumaDelta[c];
        nb++;
      }
    }
    return { rotation, separation, lighter: nw && nb ? w / nw - b / nb : 0 };
  });
  const top = Math.max(...tried.map((t) => t.separation));
  const best = tried.filter((t) => t.separation > top - 0.75).reduce((a, t) => (t.lighter > a.lighter ? t : a));
  return { rotation: best.rotation, separation: best.separation };
}

/**
 * How much a sampled 8x8 grid looks like a real board, for choosing between
 * candidate board positions. Combines the light/dark checker contrast (a grid
 * shifted onto the board's frame loses it) with how well the occupied squares
 * match what we expect:
 *   occupied: 64 booleans per grid cell, when the position and rotation are
 *             known; or
 *   position: rotation -> { occupied, white }, when only the position is
 *             known (resuming or re-finding the board mid-game: see
 *             matchPosition); otherwise
 *   expectStart: score against the starting position in any rotation.
 * Returns { score, contrast, separation, looksLikeStart, rotation } (rotation
 * only with position).
 */
export function boardFitScore(features, perCell, { occupied = null, position = null, expectStart = true } = {}) {
  const stats = cellStats(features, perCell);
  // Checker contrast, weighted towards plain (probably empty) squares.
  let num = 0, den = 0;
  for (let c = 0; c < 64; c++) {
    const w = 1 / (1 + stats.std[c] / 8);
    num += w * (parity(c) ? 1 : -1) * stats.luma[c];
    den += w;
  }
  const contrast = Math.abs(num / den);
  let separation = 0;
  let looksLikeStart = null;
  let rotation = null;
  if (occupied) {
    separation = occupancySeparation(stats, (c) => occupied[c]).separation;
  } else if (position) {
    ({ separation, rotation } = matchPosition(features, perCell, position, stats));
  } else if (expectStart) {
    const o = detectOrientation(features, perCell, stats);
    separation = o.separation;
    looksLikeStart = o.looksLikeStart;
  }
  return { score: contrast / 10 + separation, contrast, separation, looksLikeStart, rotation };
}
