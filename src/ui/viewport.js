// The live camera (or simulator) picture with a drawing layer on top:
// draggable calibration corners with a magnifier, the projected grid and
// square labels, the computer's move as an arrow on the real board, and an
// optional "what changed" heat map for troubleshooting.

import { applyHomography, boardToImage, orderCorners, squareToGrid, FILES } from '../vision/geometry.js';

const HANDLE_RADIUS = 26; // px, touch target around each corner

export class Viewport {
  constructor(container) {
    this.el = container;
    this.el.classList.add('viewport');
    this.overlay = document.createElement('canvas');
    this.overlay.className = 'overlay';
    this.el.appendChild(this.overlay);
    this.ctx = this.overlay.getContext('2d');
    this.source = null;
    this.corners = null; // frame px, ordered TL TR BR BL
    this.rotation = 0;
    this.mode = 'game'; // 'calibrate' | 'game'
    this.drag = null;
    this.onCornersChanged = null;
    this.overlay.addEventListener('pointerdown', (e) => this.pointerDown(e));
    this.overlay.addEventListener('pointermove', (e) => this.pointerMove(e));
    this.overlay.addEventListener('pointerup', (e) => this.pointerUp(e));
    this.overlay.addEventListener('pointercancel', (e) => this.pointerUp(e));
    new ResizeObserver(() => this.layout()).observe(this.el);
  }

  attach(container) {
    container.appendChild(this.el);
    this.layout();
  }

  setSource(source) {
    this.source?.element.remove();
    this.source = source;
    source.element.classList.add('source');
    this.el.insertBefore(source.element, this.overlay);
    this.layout();
  }

  setMode(mode) {
    this.mode = mode;
    // In game mode taps go through to the simulator (if that's the source).
    this.overlay.style.pointerEvents = mode === 'calibrate' ? 'auto' : 'none';
    this.el.classList.toggle('calibrating', mode === 'calibrate');
  }

  setCorners(corners) {
    this.corners = corners ? orderCorners(corners) : null;
    this.H = this.corners ? boardToImage(this.corners) : null;
  }

  /** Where the frame is drawn inside the element (object-fit: contain). */
  layout() {
    const rect = this.el.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.overlay.width = Math.round(rect.width * dpr);
    this.overlay.height = Math.round(rect.height * dpr);
    this.overlay.style.width = `${rect.width}px`;
    this.overlay.style.height = `${rect.height}px`;
    this.dpr = dpr;
    const fw = this.source?.width || 1;
    const fh = this.source?.height || 1;
    const el = this.source?.element;
    const box = el ? el.getBoundingClientRect() : rect;
    const s = Math.min(box.width / fw, box.height / fh);
    this.scale = s;
    this.ox = box.left - rect.left + (box.width - fw * s) / 2;
    this.oy = box.top - rect.top + (box.height - fh * s) / 2;
  }

  toScreen([x, y]) {
    return [this.ox + x * this.scale, this.oy + y * this.scale];
  }

  toFrame([sx, sy]) {
    return [(sx - this.ox) / this.scale, (sy - this.oy) / this.scale];
  }

  boardPoint(u, v) {
    return this.toScreen(applyHomography(this.H, u, v));
  }

  // --------------------------------------------------------------- drawing

  draw({ change = null, arrow = null, labels = false, motion = null } = {}) {
    const { ctx } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    if (!this.H) return;

    if (change) this.drawHeat(change);
    this.drawGrid(this.mode === 'calibrate' ? 0.9 : 0.35);
    if (labels || this.mode === 'calibrate') this.drawLabels();
    if (arrow) this.drawArrow(arrow.from, arrow.to);
    if (this.mode === 'calibrate') this.drawHandles();
    if (motion !== null) {
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(6, 6, 118, 22);
      ctx.fillStyle = '#fff';
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText(`motion ${motion.toFixed(0)}`, 12, 21);
    }
  }

  cellPath(gx, gy) {
    const { ctx } = this;
    ctx.beginPath();
    [[gx, gy], [gx + 1, gy], [gx + 1, gy + 1], [gx, gy + 1]].forEach(([u, v], i) => {
      const [x, y] = this.boardPoint(u, v);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    });
    ctx.closePath();
  }

  drawHeat(change) {
    const { ctx } = this;
    for (let cell = 0; cell < 64; cell++) {
      const c = change[cell];
      if (c < 0.05) continue;
      this.cellPath(cell % 8, Math.floor(cell / 8));
      ctx.fillStyle = `rgba(255, 40, 40, ${0.15 + 0.5 * c})`;
      ctx.fill();
    }
  }

  drawGrid(alpha) {
    const { ctx } = this;
    ctx.lineWidth = 1;
    ctx.strokeStyle = `rgba(80, 220, 255, ${alpha})`;
    ctx.beginPath();
    for (let i = 0; i <= 8; i++) {
      let [x, y] = this.boardPoint(i, 0);
      ctx.moveTo(x, y);
      [x, y] = this.boardPoint(i, 8);
      ctx.lineTo(x, y);
      [x, y] = this.boardPoint(0, i);
      ctx.moveTo(x, y);
      [x, y] = this.boardPoint(8, i);
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  /** File and rank letters just outside the board, and White's edge highlighted. */
  drawLabels() {
    const { ctx } = this;
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < 8; i++) {
      // file letters along rank 1's edge, rank numbers along the a-file's edge
      const [fx, fy] = squareToGrid(i, 0, this.rotation);
      const [rx, ry] = squareToGrid(0, i, this.rotation);
      this.label(FILES[i], fx, fy, this.outward('rank'));
      this.label(String(i + 1), rx, ry, this.outward('file'));
    }
    // White's side: a thick light line along the rank-1 edge.
    const [ax, ay] = squareToGrid(0, 0, this.rotation);
    const [hx, hy] = squareToGrid(7, 0, this.rotation);
    const [dx, dy] = this.outward('rank');
    const p1 = this.cellEdgePoint(ax, ay, dx, dy, -1);
    const p2 = this.cellEdgePoint(hx, hy, dx, dy, 1);
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(...p1);
    ctx.lineTo(...p2);
    ctx.stroke();
  }

  /** Grid direction pointing off the board from rank 1 ('rank') or the a-file ('file'). */
  outward(which) {
    const [x0, y0] = squareToGrid(0, 0, this.rotation);
    const [x1, y1] = which === 'rank' ? squareToGrid(0, 1, this.rotation) : squareToGrid(1, 0, this.rotation);
    return [x0 - x1, y0 - y1];
  }

  /** Point on the outer edge of a cell, at one end (side = -1 or 1) of that edge. */
  cellEdgePoint(gx, gy, dx, dy, side) {
    const cx = gx + 0.5 + dx * 0.5;
    const cy = gy + 0.5 + dy * 0.5;
    // along-edge direction is perpendicular to (dx, dy)
    const [ex, ey] = [-dy, dx];
    const [fx, fy] = squareToGrid(1, 0, this.rotation);
    const [ox, oy] = squareToGrid(0, 0, this.rotation);
    const towardH = Math.sign((fx - ox) * ex + (fy - oy) * ey) || 1;
    return this.boardPoint(cx + ex * 0.5 * side * towardH, cy + ey * 0.5 * side * towardH);
  }

  label(text, gx, gy, [dx, dy]) {
    const [x, y] = this.boardPoint(gx + 0.5 + dx * 0.85, gy + 0.5 + dy * 0.85);
    const { ctx } = this;
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.beginPath();
    ctx.arc(x, y, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.fillText(text, x, y + 0.5);
  }

  squareCenter(sq) {
    const [gx, gy] = squareToGrid(sq.charCodeAt(0) - 97, Number(sq[1]) - 1, this.rotation);
    return this.boardPoint(gx + 0.5, gy + 0.5);
  }

  drawArrow(from, to) {
    const { ctx } = this;
    const [x1, y1] = this.squareCenter(from);
    const [x2, y2] = this.squareCenter(to);
    const ang = Math.atan2(y2 - y1, x2 - x1);
    ctx.strokeStyle = 'rgba(255, 176, 32, 0.95)';
    ctx.fillStyle = 'rgba(255, 176, 32, 0.95)';
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2 - 12 * Math.cos(ang), y2 - 12 * Math.sin(ang));
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - 20 * Math.cos(ang - 0.45), y2 - 20 * Math.sin(ang - 0.45));
    ctx.lineTo(x2 - 20 * Math.cos(ang + 0.45), y2 - 20 * Math.sin(ang + 0.45));
    ctx.closePath();
    ctx.fill();
  }

  drawHandles() {
    const { ctx } = this;
    this.corners.forEach((c, i) => {
      const [x, y] = this.toScreen(c);
      ctx.fillStyle = this.drag?.index === i ? 'rgba(255,176,32,0.35)' : 'rgba(80,220,255,0.25)';
      ctx.strokeStyle = this.drag?.index === i ? '#ffb020' : '#50dcff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, HANDLE_RADIUS * 0.7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x - 6, y);
      ctx.lineTo(x + 6, y);
      ctx.moveTo(x, y - 6);
      ctx.lineTo(x, y + 6);
      ctx.stroke();
    });
    if (this.drag) this.drawLoupe(this.corners[this.drag.index]);
  }

  /** Magnified view of the area under the finger, shown away from it. */
  drawLoupe([fx, fy]) {
    const src = this.source?.frameCanvas;
    if (!src) return;
    const { ctx } = this;
    const size = 120;
    const zoom = 4;
    const [sx] = this.toScreen([fx, fy]);
    const w = this.overlay.width / this.dpr;
    const x = sx < w / 2 ? w - size - 10 : 10;
    const y = 10;
    const half = size / (2 * zoom * this.scale); // in frame pixels
    ctx.save();
    ctx.beginPath();
    ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(src, fx - half, fy - half, half * 2, half * 2, x, y, size, size);
    ctx.restore();
    ctx.strokeStyle = '#ffb020';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
    ctx.moveTo(x + size / 2 - 10, y + size / 2);
    ctx.lineTo(x + size / 2 + 10, y + size / 2);
    ctx.moveTo(x + size / 2, y + size / 2 - 10);
    ctx.lineTo(x + size / 2, y + size / 2 + 10);
    ctx.stroke();
  }

  // ----------------------------------------------------------- dragging

  eventPoint(e) {
    const rect = this.overlay.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  pointerDown(e) {
    if (this.mode !== 'calibrate' || !this.corners) return;
    const p = this.eventPoint(e);
    let best = -1;
    let bestD = HANDLE_RADIUS * 1.6;
    this.corners.forEach((c, i) => {
      const [x, y] = this.toScreen(c);
      const d = Math.hypot(x - p[0], y - p[1]);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best < 0) return;
    e.preventDefault();
    this.overlay.setPointerCapture(e.pointerId);
    const [cx, cy] = this.toScreen(this.corners[best]);
    this.drag = { index: best, dx: cx - p[0], dy: cy - p[1] };
  }

  pointerMove(e) {
    if (!this.drag) return;
    e.preventDefault();
    const p = this.eventPoint(e);
    const [fx, fy] = this.toFrame([p[0] + this.drag.dx, p[1] + this.drag.dy]);
    const w = this.source.width;
    const h = this.source.height;
    this.corners[this.drag.index] = [Math.min(Math.max(fx, 0), w - 1), Math.min(Math.max(fy, 0), h - 1)];
    this.H = boardToImage(this.corners);
  }

  pointerUp() {
    if (!this.drag) return;
    this.drag = null;
    this.setCorners(this.corners);
    this.onCornersChanged?.(this.corners);
  }
}
