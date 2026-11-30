// Works out which way round the board is, using the starting position:
// two opposite edges have two rows of pieces each, the middle four rows are
// empty, and the lighter pieces belong to White.

import { cellMeans, cellLumaStd } from './sampler.js';

const luma = (m, cell) => 0.299 * m[3 * cell] + 0.587 * m[3 * cell + 1] + 0.114 * m[3 * cell + 2];

/**
 * features: sampled board (see SquareSampler); perCell: samples per square.
 * Returns { rotation, axisConfidence, sideConfidence, looksLikeStart }.
 */
export function detectOrientation(features, perCell) {
  const means = cellMeans(features, perCell);
  const std = cellLumaStd(features, perCell);

  // rankAxis 'y': ranks run top-to-bottom on screen (White at top or bottom).
  // rankAxis 'x': ranks run left-to-right (White at left or right).
  const evaluate = (rankAxis) => {
    const along = (cell) => (rankAxis === 'y' ? Math.floor(cell / 8) : cell % 8);
    const isEmptyRow = (cell) => {
      const k = along(cell);
      return k >= 2 && k <= 5;
    };
    // Model of an empty light / dark square from the hypothesised empty rows.
    const model = [0, 1].map((parity) => {
      let r = 0, g = 0, b = 0, s = 0, n = 0;
      for (let cell = 0; cell < 64; cell++) {
        if (!isEmptyRow(cell) || ((cell % 8) + Math.floor(cell / 8)) % 2 !== parity) continue;
        r += means[3 * cell];
        g += means[3 * cell + 1];
        b += means[3 * cell + 2];
        s += std[cell];
        n++;
      }
      return { r: r / n, g: g / n, b: b / n, s: s / n, l: 0.299 * r / n + 0.587 * g / n + 0.114 * b / n };
    });
    const dist = new Float32Array(64);
    const lumaDelta = new Float32Array(64);
    for (let cell = 0; cell < 64; cell++) {
      const m = model[((cell % 8) + Math.floor(cell / 8)) % 2];
      dist[cell] =
        Math.abs(means[3 * cell] - m.r) +
        Math.abs(means[3 * cell + 1] - m.g) +
        Math.abs(means[3 * cell + 2] - m.b) +
        2 * Math.abs(std[cell] - m.s);
      lumaDelta[cell] = luma(means, cell) - m.l;
    }
    let occ = 0, emp = 0, emp2 = 0;
    const bandLuma = [0, 0];
    for (let cell = 0; cell < 64; cell++) {
      const k = along(cell);
      if (k >= 2 && k <= 5) {
        emp += dist[cell];
        emp2 += dist[cell] * dist[cell];
      } else {
        occ += dist[cell];
        bandLuma[k < 2 ? 0 : 1] += lumaDelta[cell];
      }
    }
    occ /= 32;
    emp /= 32;
    const empStd = Math.sqrt(Math.max(0, emp2 / 32 - emp * emp));
    return { separation: (occ - emp) / (empStd + 4), bandLuma: [bandLuma[0] / 16, bandLuma[1] / 16] };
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
    axisConfidence,
    sideConfidence,
    looksLikeStart: chosen.separation > 1.5 && axisConfidence > 1,
  };
}
