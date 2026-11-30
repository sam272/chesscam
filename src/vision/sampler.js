// Samples a small grid of colours from the inside of each of the 64 squares
// (the "floor"), and a narrow upright strip rising from each square's centre
// where a piece standing there appears in the picture (the "pillar").
//
// The pillar matters when the camera looks along the board: a back-row
// square is then mostly hidden behind the piece in front of it, but the
// piece standing on it still sticks up into view.
//
// The result ("features") is a Float32Array laid out as
//   [floor: cell 0: sample 0 r,g,b, sample 1 r,g,b, ...][cell 1: ...]...
//   [pillar: cell 0: samples...][cell 1: ...]...
// where cell = gy * 8 + gx in calibrated grid order.

import { applyHomography, boardToImage, uprightAt } from './geometry.js';

/** Pillar strip: columns x rows of samples, between these heights (in squares) above the board. */
export const PILLAR = { cols: 3, rows: 6, from: 0.45, to: 0.85, halfWidth: 0.2 };

export class SquareSampler {
  constructor({ samplesPerSide = 10, inset = 0.16 } = {}) {
    this.n = samplesPerSide;
    this.inset = inset;
    this.perCell = this.n * this.n;
    this.pillarPerCell = PILLAR.cols * PILLAR.rows;
    this.pillarOffset = 64 * this.perCell * 3; // where pillar samples start in features
    this.coords = null; // Float32Array of x,y pairs in frame pixels
    this.frameW = 0;
    this.frameH = 0;
  }

  /** corners: four [x, y] points in frame pixels, ordered TL, TR, BR, BL. */
  setCorners(corners, frameW, frameH) {
    const H = boardToImage(corners);
    if (!H) {
      this.coords = null;
      return false;
    }
    this.H = H;
    this.frameW = frameW;
    this.frameH = frameH;
    const { n, inset } = this;
    const span = 1 - 2 * inset;
    const coords = new Float32Array((64 * n * n + 64 * this.pillarPerCell) * 2);
    let k = 0;
    const put = (x, y) => {
      coords[k++] = Math.min(Math.max(x, 0), frameW - 1.001);
      coords[k++] = Math.min(Math.max(y, 0), frameH - 1.001);
    };
    for (let cell = 0; cell < 64; cell++) {
      const gx = cell % 8;
      const gy = Math.floor(cell / 8);
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const u = gx + inset + ((i + 0.5) / n) * span;
          const v = gy + inset + ((j + 0.5) / n) * span;
          put(...applyHomography(H, u, v));
        }
      }
    }
    for (let cell = 0; cell < 64; cell++) {
      const { base, sideways, up } = uprightAt(H, (cell % 8) + 0.5, Math.floor(cell / 8) + 0.5);
      for (let r = 0; r < PILLAR.rows; r++) {
        const z = PILLAR.from + ((PILLAR.to - PILLAR.from) * r) / (PILLAR.rows - 1);
        for (let c = 0; c < PILLAR.cols; c++) {
          const side = PILLAR.halfWidth * ((2 * c) / (PILLAR.cols - 1) - 1);
          put(base[0] + side * sideways, base[1] - z * up);
        }
      }
    }
    this.coords = coords;
    return true;
  }

  get ready() {
    return this.coords !== null;
  }

  /** Bilinear-sample the frame. Returns features, or null if not calibrated. */
  sample(imageData, out) {
    if (!this.coords) return null;
    const { data, width } = imageData;
    const coords = this.coords;
    const count = coords.length / 2;
    const features = out && out.length === count * 3 ? out : new Float32Array(count * 3);
    for (let s = 0, o = 0; s < count; s++, o += 3) {
      const x = coords[2 * s];
      const y = coords[2 * s + 1];
      const x0 = x | 0;
      const y0 = y | 0;
      const fx = x - x0;
      const fy = y - y0;
      const i00 = (y0 * width + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + width * 4;
      const i11 = i01 + 4;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      features[o] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
      features[o + 1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
      features[o + 2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
    }
    return features;
  }
}

/** Per-cell mean colour: Float32Array(64 * 3). */
export function cellMeans(features, perCell) {
  const out = new Float32Array(64 * 3);
  for (let cell = 0; cell < 64; cell++) {
    let r = 0, g = 0, b = 0;
    const base = cell * perCell * 3;
    for (let s = 0; s < perCell; s++) {
      r += features[base + 3 * s];
      g += features[base + 3 * s + 1];
      b += features[base + 3 * s + 2];
    }
    out[3 * cell] = r / perCell;
    out[3 * cell + 1] = g / perCell;
    out[3 * cell + 2] = b / perCell;
  }
  return out;
}

/** Per-cell standard deviation of luminance: Float32Array(64). */
export function cellLumaStd(features, perCell) {
  const out = new Float32Array(64);
  for (let cell = 0; cell < 64; cell++) {
    const base = cell * perCell * 3;
    let sum = 0, sum2 = 0;
    for (let s = 0; s < perCell; s++) {
      const o = base + 3 * s;
      const l = 0.299 * features[o] + 0.587 * features[o + 1] + 0.114 * features[o + 2];
      sum += l;
      sum2 += l * l;
    }
    const mean = sum / perCell;
    out[cell] = Math.sqrt(Math.max(0, sum2 / perCell - mean * mean));
  }
  return out;
}
