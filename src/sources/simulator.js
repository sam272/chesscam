// A pretend camera: draws a chessboard in perspective, as a phone on a tripod
// beside the board would see it, with pieces standing up (so they overlap the
// squares behind them), a hand that reaches in to move pieces, sensor noise
// and auto-exposure drift. Used for trying the app without a board and for
// automated tests of the vision code.
//
// Tap a piece, then tap where it should go. Tap off the board to remove it.

import { orderCorners } from '../vision/geometry.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
// Piece heights in squares. 'staunton' matches a tournament set (king about
// 1.75 squares tall); 'short' is the squat set the simulator first used.
const HEIGHTS = {
  staunton: { p: 0.9, n: 1.15, b: 1.3, r: 1.0, q: 1.55, k: 1.75 },
  short: { p: 0.75, n: 0.95, b: 1.05, r: 0.85, q: 1.25, k: 1.4 },
};
const FILES = 'abcdefgh';

// 'standard': white/black plastic pieces. 'wood': boxwood and dark-stained
// pieces on a maple/walnut board — light pieces on light squares and dark
// pieces on dark squares are hard to tell apart, like many real sets.
const STYLES = {
  standard: { light: [236, 215, 180], dark: [169, 119, 79], white: ['#f3efe4', '#3b3b3b'], black: ['#232323', '#8c8c8c'] },
  wood: { light: [233, 210, 168], dark: [140, 94, 58], white: ['#e6cc9c', '#9c8158'], black: ['#4a2e1c', '#6e4d36'] },
};

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return [a[0] / l, a[1] / l, a[2] / l];
};

export class SimulatedBoard extends EventTarget {
  /**
   * azimuth: where the camera stands around the board, in degrees.
   *   0 = behind White, 90 = beside the h-file, 180 = behind Black.
   * elevation: camera angle above the table, degrees.
   */
  constructor({
    width = 640, height = 480, azimuth = 75, elevation = 58, noise = 5, style = 'standard', pieces = 'staunton',
    fill = 0.88, interactive = true,
  } = {}) {
    super();
    this.kind = 'simulator';
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.canvas.className = 'sim-canvas';
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.noise = noise;
    this.style = STYLES[style] || STYLES.standard;
    this.fill = fill; // how much of the frame the board takes up (a wide lens makes it smaller)
    this.heights = HEIGHTS[pieces] || HEIGHTS.staunton;
    this.noiseTable = new Int8Array(65536);
    for (let i = 0; i < this.noiseTable.length; i++) {
      this.noiseTable[i] = Math.round((Math.random() * 2 - 1) * noise);
    }
    this.exposure = 1;
    this.hand = null; // { x, y } board coords while a hand is over the board
    this.armWidth = 1; // 2-3: a forearm in a sleeve, covering a dozen squares or more
    this.queue = []; // timed physical actions
    this.selected = null;
    this.setCamera(azimuth, elevation);
    this.setPosition(START);
    if (interactive) this.canvas.addEventListener('pointerdown', (e) => this.onPointer(e));
  }

  get element() {
    return this.canvas;
  }

  /** Canvas holding the most recent processed frame (for the magnifier). */
  get frameCanvas() {
    return this.canvas;
  }

  get width() {
    return this.canvas.width;
  }

  get height() {
    return this.canvas.height;
  }

  async start() {
    this.render();
  }

  stop() {}

  // ------------------------------------------------------------- position

  setPosition(placement) {
    this.pieces = new Map();
    placement.split(' ')[0].split('/').forEach((row, i) => {
      let f = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) f += Number(ch);
        else this.pieces.set(FILES[f++] + (8 - i), ch);
      }
    });
    this.render();
  }

  pieceAt(sq) {
    return this.pieces.get(sq);
  }

  /** Move a piece instantly (no hand). Captures whatever was there. */
  place(from, to) {
    const p = this.pieces.get(from);
    if (!p) return;
    this.pieces.delete(from);
    if (to) {
      const promote = (p === 'P' && to[1] === '8') || (p === 'p' && to[1] === '1');
      this.pieces.set(to, promote ? (p === 'P' ? 'Q' : 'q') : p);
    }
  }

  /** Move a piece with a hand reaching in, like a person would. */
  movePiece(from, to, { stepMs = 350 } = {}) {
    const now = performance.now();
    const at = (sq) => (sq ? [FILES.indexOf(sq[0]) + 0.5, Number(sq[1]) - 0.5] : [-1.5, 4]);
    const last = this.queue.length ? this.queue[this.queue.length - 1].t : now;
    const t0 = Math.max(now, last + stepMs);
    this.queue.push(
      { t: t0, hand: at(from), act: null },
      { t: t0 + stepMs, hand: at(to), act: () => this.place(from, to) },
      { t: t0 + 2 * stepMs, hand: null, act: null },
    );
  }

  get busy() {
    return this.queue.length > 0 || this.hand !== null;
  }

  // ----------------------------------------------------------- projection

  setCamera(azimuthDeg, elevationDeg) {
    const az = (azimuthDeg * Math.PI) / 180;
    const el = (elevationDeg * Math.PI) / 180;
    const target = [4, 4, 0.3];
    const dist = 14;
    this.camPos = [
      target[0] + dist * Math.cos(el) * Math.sin(az),
      target[1] - dist * Math.cos(el) * Math.cos(az),
      target[2] + dist * Math.sin(el),
    ];
    this.fwd = norm(sub(target, this.camPos));
    this.right = norm(cross(this.fwd, [0, 0, 1]));
    this.up = cross(this.right, this.fwd);
    // Fit the board (and piece tops) into 88% of the frame.
    this.focal = 1;
    this.offset = [0, 0];
    const pts = [];
    for (const [x, y] of [[-0.6, -0.6], [8.6, -0.6], [8.6, 8.6], [-0.6, 8.6]]) {
      pts.push(this.project([x, y, 0]), this.project([x, y, 1.8]));
    }
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const bw = Math.max(...xs) - Math.min(...xs);
    const bh = Math.max(...ys) - Math.min(...ys);
    this.focal = this.fill * Math.min(this.canvas.width / bw, this.canvas.height / bh);
    const cx = ((Math.max(...xs) + Math.min(...xs)) / 2) * this.focal;
    const cy = ((Math.max(...ys) + Math.min(...ys)) / 2) * this.focal;
    this.offset = [this.canvas.width / 2 - cx, this.canvas.height / 2 - cy];
  }

  /** World point (x = files, y = ranks, z = up, in squares) to [sx, sy, depth]. */
  project(p) {
    const d = sub(p, this.camPos);
    const zc = dot(d, this.fwd);
    const sx = (this.focal * dot(d, this.right)) / zc + this.offset[0];
    const sy = (-this.focal * dot(d, this.up)) / zc + this.offset[1];
    return [sx, sy, zc];
  }

  /** Where the board's playing-area corners appear, ordered TL, TR, BR, BL. */
  trueCorners() {
    return orderCorners([[0, 0], [8, 0], [8, 8], [0, 8]].map(([x, y]) => this.project([x, y, 0]).slice(0, 2)));
  }

  /**
   * The rotation (see geometry.js) a correct calibration should end up with:
   * which ordered corner is a1's outer corner tells us where White sits.
   */
  trueRotation() {
    const a1 = this.project([0, 0, 0]);
    const idx = this.trueCorners().findIndex((c) => Math.hypot(c[0] - a1[0], c[1] - a1[1]) < 1e-6);
    return { 3: 0, 0: 1, 1: 2, 2: 3 }[idx];
  }

  /** Screen point back onto the table plane (z = 0). */
  unproject(sx, sy) {
    const x = (sx - this.offset[0]) / this.focal;
    const y = -(sy - this.offset[1]) / this.focal;
    const dir = norm([
      this.fwd[0] + x * this.right[0] + y * this.up[0],
      this.fwd[1] + x * this.right[1] + y * this.up[1],
      this.fwd[2] + x * this.right[2] + y * this.up[2],
    ]);
    const t = -this.camPos[2] / dir[2];
    return [this.camPos[0] + t * dir[0], this.camPos[1] + t * dir[1]];
  }

  // -------------------------------------------------------------- drawing

  quad(ctx, pts) {
    ctx.beginPath();
    pts.forEach(([x, y, z], i) => {
      const [sx, sy] = this.project([x, y, z || 0]);
      if (i) ctx.lineTo(sx, sy);
      else ctx.moveTo(sx, sy);
    });
    ctx.closePath();
  }

  disc(ctx, cx, cy, z, r) {
    ctx.beginPath();
    for (let i = 0; i <= 20; i++) {
      const a = (i / 20) * Math.PI * 2;
      const [sx, sy] = this.project([cx + r * Math.cos(a), cy + r * Math.sin(a), z]);
      if (i) ctx.lineTo(sx, sy);
      else ctx.moveTo(sx, sy);
    }
    ctx.closePath();
  }

  tick() {
    const now = performance.now();
    while (this.queue.length && this.queue[0].t <= now) {
      const step = this.queue.shift();
      step.act?.();
      this.hand = step.hand;
    }
    // Auto-exposure: brighter while a hand darkens the scene, then settles back.
    const target = this.hand ? 1.06 : 1;
    this.exposure += (target - this.exposure) * 0.25;
    if (Math.abs(this.exposure - 1) < 0.002) this.exposure = 1;
  }

  render() {
    this.tick();
    const { ctx, canvas } = this;
    const g = ctx.createLinearGradient(0, 0, 0, canvas.height);
    g.addColorStop(0, '#4f5d57');
    g.addColorStop(1, '#6f7d74');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Board frame and squares.
    ctx.fillStyle = '#5b3a21';
    this.quad(ctx, [[-0.5, -0.5], [8.5, -0.5], [8.5, 8.5], [-0.5, 8.5]]);
    ctx.fill();
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        const light = (f + r) % 2 === 1;
        const shade = 1 + 0.03 * Math.sin(f * 12.9898 + r * 78.233);
        const [cr, cg, cb] = light ? this.style.light : this.style.dark;
        ctx.fillStyle = `rgb(${cr * shade},${cg * shade},${cb * shade})`;
        this.quad(ctx, [[f, r], [f + 1, r], [f + 1, r + 1], [f, r + 1]]);
        ctx.fill();
      }
    }

    // Pieces, farthest first so nearer pieces overlap them.
    const list = [...this.pieces.entries()].map(([sq, p]) => {
      const x = FILES.indexOf(sq[0]) + 0.5;
      const y = Number(sq[1]) - 0.5;
      return { x, y, p, depth: this.project([x, y, 0])[2] };
    });
    list.sort((a, b) => b.depth - a.depth);
    for (const { x, y, p } of list) this.drawPiece(ctx, x, y, p);

    if (this.hand) this.drawHand(ctx, this.hand);
  }

  drawPiece(ctx, x, y, p) {
    const white = p === p.toUpperCase();
    const type = p.toLowerCase();
    const [fill, edge] = white ? this.style.white : this.style.black;
    // Shadow, then base.
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    this.disc(ctx, x + 0.06, y + 0.06, 0, 0.38);
    ctx.fill();
    ctx.fillStyle = fill;
    ctx.strokeStyle = edge;
    ctx.lineWidth = 1.2;
    this.disc(ctx, x, y, 0.02, 0.34);
    ctx.fill();
    ctx.stroke();
    // Body: the glyph, stretched to the piece's projected height.
    const base = this.project([x, y, 0.05]);
    const top = this.project([x, y, this.heights[type]]);
    const h = Math.max(6, base[1] - top[1]);
    const w = (this.focal * 0.78) / base[2];
    ctx.save();
    ctx.translate(base[0], base[1]);
    ctx.scale(w / h, 1);
    ctx.font = `${h * 1.12}px "Apple Symbols", "Segoe UI Symbol", "DejaVu Sans", serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = fill;
    ctx.strokeStyle = edge;
    ctx.lineWidth = 1.5 * (h / w);
    ctx.fillText(GLYPH[type] + '︎', 0, h * 0.08);
    ctx.strokeText(GLYPH[type] + '︎', 0, h * 0.08);
    ctx.restore();
  }

  drawHand(ctx, [x, y]) {
    const [hx, hy, depth] = this.project([x, y, 1.6]);
    const r = (this.focal * 0.85) / depth;
    // Arm reaches in from the camera's side of the table.
    const [ax, ay] = this.project([x + this.fwd[0] * -6, y + this.fwd[1] * -6, 2.5]);
    ctx.strokeStyle = this.armWidth > 1 ? '#3d4a5c' : '#c98f6b';
    ctx.lineCap = 'round';
    ctx.lineWidth = r * 1.1 * this.armWidth;
    ctx.beginPath();
    ctx.moveTo(hx, hy);
    ctx.lineTo(ax, ay);
    ctx.stroke();
    ctx.fillStyle = '#d9a07a';
    ctx.beginPath();
    ctx.ellipse(hx, hy, r, r * 0.8, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  /** Current frame, with sensor noise, as ImageData. */
  grab() {
    this.render();
    const img = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
    if (this.noise || this.exposure !== 1) {
      // Exposure is multiplicative, like a real sensor's gain.
      const d = img.data;
      const t = this.noiseTable;
      const e = this.exposure;
      let k = (Math.random() * 65536) | 0;
      for (let i = 0; i < d.length; i += 4) {
        d[i] = d[i] * e + t[k++ & 65535];
        d[i + 1] = d[i + 1] * e + t[k++ & 65535];
        d[i + 2] = d[i + 2] * e + t[k++ & 65535];
      }
    }
    return img;
  }

  // ---------------------------------------------------------- interaction

  onPointer(e) {
    const rect = this.canvas.getBoundingClientRect();
    // Account for object-fit: contain letterboxing.
    const scale = Math.min(rect.width / this.canvas.width, rect.height / this.canvas.height);
    const ox = (rect.width - this.canvas.width * scale) / 2;
    const oy = (rect.height - this.canvas.height * scale) / 2;
    const sx = (e.clientX - rect.left - ox) / scale;
    const sy = (e.clientY - rect.top - oy) / scale;
    const [bx, by] = this.unproject(sx, sy);
    const onBoard = bx >= 0 && bx < 8 && by >= 0 && by < 8;
    const sq = onBoard ? FILES[Math.floor(bx)] + (Math.floor(by) + 1) : null;

    if (!this.selected) {
      if (sq && this.pieces.has(sq)) {
        this.selected = sq;
        this.emit(`Picked up the piece on ${sq}. Tap where it goes (or off the board to remove it).`);
      }
      return;
    }
    const from = this.selected;
    this.selected = null;
    if (sq === from) {
      this.emit('Put it back.');
      return;
    }
    this.movePiece(from, sq);
    this.emit(sq ? `Moved ${from} → ${sq}.` : `Removed the piece on ${from}.`);
  }

  emit(text) {
    this.dispatchEvent(new CustomEvent('status', { detail: { text } }));
  }
}
