// Comparing sampled boards: how much did each square change?

import { cellMeans } from './sampler.js';

export function median(values) {
  const a = Float32Array.from(values).sort();
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/**
 * Per-channel gain that best maps `cur` brightness onto `ref`, using the median
 * over squares so a few changed squares don't skew it. Compensates for the
 * phone's auto-exposure / white balance drifting after a hand passes by.
 */
export function channelGains(refMeans, curMeans) {
  const gains = [1, 1, 1];
  const ratios = new Float32Array(64);
  for (let ch = 0; ch < 3; ch++) {
    for (let cell = 0; cell < 64; cell++) {
      const c = curMeans[3 * cell + ch];
      ratios[cell] = c > 4 ? refMeans[3 * cell + ch] / c : 1;
    }
    gains[ch] = Math.min(2, Math.max(0.5, median(ratios)));
  }
  return gains;
}

/**
 * Frame-to-frame motion: the largest change in any square's mean colour.
 * Takes per-cell means (see cellMeans).
 */
export function motionScore(prevMeans, curMeans) {
  const g = channelGains(prevMeans, curMeans);
  let max = 0;
  for (let cell = 0; cell < 64; cell++) {
    const o = 3 * cell;
    const d =
      Math.abs(curMeans[o] * g[0] - prevMeans[o]) +
      Math.abs(curMeans[o + 1] * g[1] - prevMeans[o + 1]) +
      Math.abs(curMeans[o + 2] * g[2] - prevMeans[o + 2]);
    if (d > max) max = d;
  }
  return max;
}

/**
 * Change score per cell between a reference board and the current one.
 * Each current sample is compared with the closest of its 3x3 neighbours in the
 * reference, which tolerates a pixel or two of camera wobble. The score is the
 * mean of the larger half of the sample differences, so a piece that covers
 * only part of the square still registers strongly.
 */
export function changeScores(ref, cur, samplesPerSide, refMeans, curMeans) {
  const n = samplesPerSide;
  const perCell = n * n;
  const rm = refMeans || cellMeans(ref, perCell);
  const cm = curMeans || cellMeans(cur, perCell);
  const [g0, g1, g2] = channelGains(rm, cm);
  const scores = new Float32Array(64);
  const diffs = new Float32Array(perCell);
  const half = perCell >> 1;
  for (let cell = 0; cell < 64; cell++) {
    const base = cell * perCell * 3;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const o = base + 3 * (j * n + i);
        const r = cur[o] * g0, g = cur[o + 1] * g1, b = cur[o + 2] * g2;
        let best = Infinity;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = j + dj;
          if (jj < 0 || jj >= n) continue;
          for (let di = -1; di <= 1; di++) {
            const ii = i + di;
            if (ii < 0 || ii >= n) continue;
            const q = base + 3 * (jj * n + ii);
            const d = Math.abs(r - ref[q]) + Math.abs(g - ref[q + 1]) + Math.abs(b - ref[q + 2]);
            if (d < best) best = d;
          }
        }
        diffs[j * n + i] = best;
      }
    }
    diffs.sort();
    let sum = 0;
    for (let k = half; k < perCell; k++) sum += diffs[k];
    scores[cell] = sum / (perCell - half);
  }
  return scores;
}

/**
 * Change score per cell for the pillar strips (see sampler.js): each sample
 * is compared with the closest of itself and the samples just above/below
 * it in the reference, then the larger half of the differences is averaged.
 */
export function pillarScores(ref, cur, offset, cols, rows, gains) {
  const per = cols * rows;
  const [g0, g1, g2] = gains;
  const scores = new Float32Array(64);
  const diffs = new Float32Array(per);
  const half = per >> 1;
  for (let cell = 0; cell < 64; cell++) {
    const base = offset + cell * per * 3;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const o = base + 3 * (r * cols + c);
        const R = cur[o] * g0, G = cur[o + 1] * g1, B = cur[o + 2] * g2;
        let best = Infinity;
        for (let dr = -1; dr <= 1; dr++) {
          const rr = r + dr;
          if (rr < 0 || rr >= rows) continue;
          const q = base + 3 * (rr * cols + c);
          const d = Math.abs(R - ref[q]) + Math.abs(G - ref[q + 1]) + Math.abs(B - ref[q + 2]);
          if (d < best) best = d;
        }
        diffs[r * cols + c] = best;
      }
    }
    diffs.sort();
    let sum = 0;
    for (let k = half; k < per; k++) sum += diffs[k];
    scores[cell] = sum / (per - half);
  }
  return scores;
}

/** Subtract the board-wide median (most squares don't change in a move). */
export function normalizeScores(scores) {
  const med = median(scores);
  const z = new Float32Array(64);
  let max = 0;
  for (let i = 0; i < 64; i++) {
    z[i] = Math.max(0, scores[i] - med);
    if (z[i] > max) max = z[i];
  }
  return { z, median: med, max };
}

/**
 * Turn normalised scores into a 0..1 "this square changed" value, relative to
 * this frame's camera noise (see VISION in config.js), but no more than `cap`
 * (see noiseCap).
 * Returns { change, noise, measured, lo, hi }: noise is what was used,
 * measured what this frame alone said.
 */
export function changeProbabilities(z, max, cfg, cap = Infinity) {
  const sorted = Float32Array.from(z).sort();
  const measured = Math.max(cfg.noiseFloor, sorted[Math.floor((sorted.length - 1) * 0.8)]);
  const noise = Math.min(measured, cap);
  const lo = Math.max(cfg.loMin, cfg.loNoiseFactor * noise);
  const hi = Math.max(lo * cfg.hiOverLo, Math.min(cfg.hiMax, cfg.hiFraction * max));
  const span = Math.log(hi / lo);
  const change = new Float32Array(z.length);
  for (let i = 0; i < z.length; i++) change[i] = z[i] <= lo ? 0 : Math.min(1, Math.log(z[i] / lo) / span);
  return { change, noise, measured, lo, hi };
}

/**
 * The most noise a look may be judged against, given the camera's usual noise
 * (null when not known yet: no limit). Far noisier than usual means something
 * big is over the board, not that the camera got noisier.
 */
export function noiseCap(usualNoise, cfg) {
  if (usualNoise === null || usualNoise === undefined) return Infinity;
  return Math.max(cfg.noiseCapMin, cfg.noiseCapFactor * usualNoise);
}
