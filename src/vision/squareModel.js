// The square classifier: a small neural network (MobileNetV3-small, trained on
// real games with tools/train/) that looks at each square of a board photo
// and says how likely it is to be empty, hold a white piece or hold a black
// piece. That's enough to tell which legal move was played (see boardFit.js),
// including captures, which look the same as the reverse capture to the
// change detector.
//
// Each square's crop is the square plus the column of picture above it, where
// a piece standing on it shows. The geometry must match crop_box() in
// tools/train/data.py exactly.
//
// Runs with ONNX Runtime Web (WebAssembly, one thread) once per still board:
// a few hundred milliseconds on a phone.

import { applyHomography, boardToImage, squareToGrid, uprightAt } from './geometry.js';

export const CROP_W = 72;
export const CROP_H = 128;
const ORT_DIR = new URL('../../vendor/onnxruntime-web/', import.meta.url).href;
const MODEL_URL = new URL('../../models/squares.onnx', import.meta.url).href;

/** [x0, y0, x1, y1] of square i's crop (a1 = 0) in the photo. */
export function cropBox(H, i, rotation) {
  const [gx, gy] = squareToGrid(i % 8, Math.floor(i / 8), rotation);
  const { base, sideways, up } = uprightAt(H, gx + 0.5, gy + 0.5);
  const ys = [[0, 0], [0, 1], [1, 0], [1, 1]].map(([a, b]) => applyHomography(H, gx + a, gy + b)[1]);
  const top = Math.max(...ys);
  const half = 0.75 * sideways;
  return [base[0] - half, base[1] - 2.2 * up, base[0] + half, top + 0.15 * (top - Math.min(...ys))];
}

/**
 * The 64 crops as one float tensor (64 x 3 x 128 x 72, RGB 0..1), a1 first.
 * Parts of a crop outside the photo are black, as in training.
 */
export function cropTensor(photo, rotation) {
  const H = boardToImage(photo.cornersInPhoto);
  const sheet = document.createElement('canvas');
  sheet.width = CROP_W * 8;
  sheet.height = CROP_H * 8;
  const ctx = sheet.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  const W = photo.width;
  const Hh = photo.height;
  for (let i = 0; i < 64; i++) {
    const [x0, y0, x1, y1] = cropBox(H, i, rotation);
    const dx = (i % 8) * CROP_W;
    const dy = Math.floor(i / 8) * CROP_H;
    // Clip the source to the photo by hand (Safari draws nothing for a
    // source rectangle that sticks out of the image).
    const sx0 = Math.max(0, x0);
    const sy0 = Math.max(0, y0);
    const sx1 = Math.min(W, x1);
    const sy1 = Math.min(Hh, y1);
    if (sx1 <= sx0 || sy1 <= sy0) continue;
    const kx = CROP_W / (x1 - x0);
    const ky = CROP_H / (y1 - y0);
    ctx.drawImage(photo.canvas, sx0, sy0, sx1 - sx0, sy1 - sy0, dx + (sx0 - x0) * kx, dy + (sy0 - y0) * ky, (sx1 - sx0) * kx, (sy1 - sy0) * ky);
  }
  const px = ctx.getImageData(0, 0, sheet.width, sheet.height).data;
  const plane = CROP_W * CROP_H;
  const out = new Float32Array(64 * 3 * plane);
  for (let i = 0; i < 64; i++) {
    const ox = (i % 8) * CROP_W;
    const oy = Math.floor(i / 8) * CROP_H;
    const base = i * 3 * plane;
    for (let y = 0; y < CROP_H; y++) {
      let p = ((oy + y) * sheet.width + ox) * 4;
      const row = y * CROP_W;
      for (let x = 0; x < CROP_W; x++, p += 4) {
        out[base + row + x] = px[p] / 255;
        out[base + plane + row + x] = px[p + 1] / 255;
        out[base + 2 * plane + row + x] = px[p + 2] / 255;
      }
    }
  }
  return out;
}

export class SquareModel {
  constructor({ url = MODEL_URL } = {}) {
    this.url = url;
    this.session = null;
    this.loading = null;
    this.error = null;
    this.busy = Promise.resolve();
  }

  get ready() {
    return !!this.session;
  }

  /** Load the runtime and the network (once). Resolves to this, or null if it can't run here. */
  load() {
    this.loading ||= (async () => {
      try {
        const ort = await import('../../vendor/onnxruntime-web/ort.wasm.min.mjs');
        ort.env.wasm.wasmPaths = ORT_DIR;
        ort.env.wasm.numThreads = 1;
        this.ort = ort;
        this.session = await ort.InferenceSession.create(this.url, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        return this;
      } catch (err) {
        console.warn('Square classifier unavailable; using change detection only', err);
        this.error = err;
        return null;
      }
    })();
    return this.loading;
  }

  /**
   * Probabilities for each square of a board photo (see boardPhoto.js):
   * Float32Array(192), [empty, white, black] for a1, b1, ... h8.
   */
  async classify(photo, rotation) {
    if (!(await this.load())) return null;
    const run = this.busy.then(async () => {
      const input = new this.ort.Tensor('float32', cropTensor(photo, rotation), [64, 3, CROP_H, CROP_W]);
      const out = await this.session.run({ crops: input });
      return new Float32Array(out.probs.data);
    });
    this.busy = run.catch(() => {});
    return run;
  }
}
