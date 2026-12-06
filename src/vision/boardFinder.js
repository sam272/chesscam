// Finds the chessboard in a camera frame automatically.
//
// 1. X-corners: the points where four squares meet look like an "X" of
//    alternating light and dark. A ChESS-style detector (Bennett & Lasenby,
//    2014) samples a ring of 16 pixels around each point and responds
//    strongly to that pattern but not to plain edges.
// 2. Grid: pick a corner and three neighbours that form one square of the
//    grid, fit a perspective grid through them, and grow it outwards,
//    refitting with every corner that lands on a grid point. The grid with
//    the most corners wins.
// 3. Board: the grid only shows the inner corners that are visible (pieces
//    hide some), so it can be ambiguous exactly where the 8x8 board starts.
//    Every possible placement is sampled and scored on how board-like it
//    looks (checker pattern plus the expected pieces); the best one wins.

import {
  applyHomography, fitHomography, homographyFromPoints, invertHomography, isConvexQuad, minSideLength, multiply3x3,
  orderCorners,
} from './geometry.js';
import { SquareSampler } from './sampler.js';
import { boardFitScore } from './orientation.js';

/** Luminance with a light [1 2 1] blur, as a Float32Array. */
export function grayscale(imageData) {
  const { data, width: w, height: h } = imageData;
  const g = new Float32Array(w * h);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) g[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 1; x < w - 1; x++) tmp[y * w + x] = (g[y * w + x - 1] + 2 * g[y * w + x] + g[y * w + x + 1]) / 4;
  }
  for (let y = 1; y < h - 1; y++) {
    for (let x = 0; x < w; x++) g[y * w + x] = (tmp[(y - 1) * w + x] + 2 * tmp[y * w + x] + tmp[(y + 1) * w + x]) / 4;
  }
  return { g, w, h };
}

function ringOffsets(rx, ry) {
  const out = [];
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2;
    out.push([Math.round(rx * Math.cos(a)), Math.round(ry * Math.sin(a))]);
  }
  return out;
}

// Ring sizes [horizontal, vertical radius]. The flattened ones match squares
// seen from a low camera, which look squashed top to bottom.
const RINGS = [[4, 4], [6, 6], [9, 9], [6, 3], [9, 4], [12, 5]];

/** X-corner response per pixel (max over a few ring sizes and shapes). */
export function xCornerResponse({ g, w, h }, rings = RINGS) {
  const out = new Float32Array(w * h);
  const I = new Float32Array(16);
  for (const [rx, ry] of rings) {
    const offs = ringOffsets(rx, ry).map(([dx, dy]) => dy * w + dx);
    const m = Math.max(rx, ry) + 1;
    for (let y = m; y < h - m; y++) {
      for (let x = m; x < w - m; x++) {
        const idx = y * w + x;
        let mean = 0;
        for (let k = 0; k < 16; k++) {
          I[k] = g[idx + offs[k]];
          mean += I[k];
        }
        mean /= 16;
        let sum = 0;
        for (let n = 0; n < 4; n++) sum += Math.abs(I[n] + I[n + 8] - I[n + 4] - I[n + 12]);
        let diff = 0;
        for (let n = 0; n < 8; n++) diff += Math.abs(I[n] - I[n + 8]);
        const local = (g[idx] + g[idx - 1] + g[idx + 1] + g[idx - w] + g[idx + w]) / 5;
        const resp = sum - diff - 16 * Math.abs(mean - local);
        if (resp > out[idx]) out[idx] = resp;
      }
    }
  }
  return out;
}

/**
 * Sub-pixel corner position: at a true corner, the image gradient at every
 * nearby pixel is perpendicular to the line from the corner to that pixel.
 * Solving for the point that best satisfies that (as OpenCV's cornerSubPix
 * does) pins the corner down far better than the detector's peak.
 */
function refineCorner({ g, w, h }, x, y, radius = 4) {
  let qx = x;
  let qy = y;
  for (let iter = 0; iter < 4; iter++) {
    const cx = Math.round(qx);
    const cy = Math.round(qy);
    if (cx - radius - 1 < 0 || cy - radius - 1 < 0 || cx + radius + 1 >= w || cy + radius + 1 >= h) return [x, y];
    let a = 0, b = 0, c = 0, bx = 0, by = 0;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const px = cx + dx;
        const py = cy + dy;
        const i = py * w + px;
        const gx = (g[i + 1] - g[i - 1]) / 2;
        const gy = (g[i + w] - g[i - w]) / 2;
        const wgt = Math.exp(-(dx * dx + dy * dy) / (radius * radius));
        const gxx = gx * gx * wgt, gxy = gx * gy * wgt, gyy = gy * gy * wgt;
        a += gxx;
        b += gxy;
        c += gyy;
        bx += gxx * px + gxy * py;
        by += gxy * px + gyy * py;
      }
    }
    const det = a * c - b * b;
    if (Math.abs(det) < 1e-6) return [x, y];
    const nx = (c * bx - b * by) / det;
    const ny = (a * by - b * bx) / det;
    const moved = Math.hypot(nx - qx, ny - qy);
    qx = nx;
    qy = ny;
    if (moved < 0.05) break;
  }
  // A corner that wandered off isn't a clean X; keep the detector's estimate.
  return Math.hypot(qx - x, qy - y) > 3 ? [x, y] : [qx, qy];
}

/** Local maxima of the X-corner response, strongest first, with sub-pixel positions. */
export function findXCorners(imageData, { maxPoints = 250, nms = 4 } = {}) {
  const gray = grayscale(imageData);
  const { w, h } = gray;
  const resp = xCornerResponse(gray);
  let max = 0;
  for (let i = 0; i < resp.length; i++) if (resp[i] > max) max = resp[i];
  if (max <= 0) return [];
  const thr = Math.max(max * 0.06, 20);
  const pts = [];
  for (let y = nms; y < h - nms; y++) {
    for (let x = nms; x < w - nms; x++) {
      const v = resp[y * w + x];
      if (v < thr) continue;
      let isMax = true;
      for (let dy = -nms; dy <= nms && isMax; dy++) {
        for (let dx = -nms; dx <= nms; dx++) {
          const u = resp[(y + dy) * w + x + dx];
          if (u > v || (u === v && (dy < 0 || (dy === 0 && dx < 0)))) {
            isMax = false;
            break;
          }
        }
      }
      if (!isMax) continue;
      let sx = 0, sy = 0, sw = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const u = Math.max(0, resp[(y + dy) * w + x + dx]);
          sx += u * (x + dx);
          sy += u * (y + dy);
          sw += u;
        }
      }
      const [rx, ry] = refineCorner(gray, sx / sw, sy / sw);
      pts.push({ x: rx, y: ry, v });
    }
  }
  pts.sort((a, b) => b.v - a.v);
  return pts.slice(0, maxPoints);
}

/** Points that land on grid intersections of H, at most one per intersection. */
function assign(H, P, R, tol) {
  const Hi = invertHomography(H);
  if (!Hi) return [];
  const cells = new Map();
  for (let k = 0; k < P.length; k++) {
    const [u, v] = applyHomography(Hi, P[k][0], P[k][1]);
    if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
    const i = Math.round(u);
    const j = Math.round(v);
    if (Math.abs(i) > R || Math.abs(j) > R) continue;
    const err = Math.hypot(u - i, v - j);
    if (err > tol) continue;
    const key = (i + 32) * 64 + (j + 32);
    const prev = cells.get(key);
    if (!prev || err < prev.err) cells.set(key, { i, j, k, err });
  }
  return [...cells.values()];
}

/**
 * Drop sparse grid lines at the edges of the grid. Pieces standing on the
 * back rows next to the board's border make X-like patterns that sit just off
 * the true grid; they form thin, partial lines that would bend the fit.
 */
function trimEdgeLines(cells) {
  let list = cells;
  for (let changed = true; changed && list.length; ) {
    changed = false;
    for (const axis of ['i', 'j']) {
      const counts = new Map();
      for (const c of list) counts.set(c[axis], (counts.get(c[axis]) || 0) + 1);
      const sorted = [...counts.values()].sort((a, b) => a - b);
      const median = sorted[sorted.length >> 1];
      const keys = [...counts.keys()];
      for (const edge of [Math.min(...keys), Math.max(...keys)]) {
        if (keys.length > 2 && counts.get(edge) < Math.max(3, 0.4 * median)) {
          list = list.filter((c) => c[axis] !== edge);
          changed = true;
        }
      }
    }
  }
  return list;
}

/** Grow a grid hypothesis outward from its seed square, refitting as it goes. */
function growLattice(H0, P) {
  let H = H0;
  let cells = [];
  const steps = [[1.6, 0.2], [2.6, 0.2], [4, 0.2], [6, 0.15], [9, 0.12], [9, 0.1]];
  for (const [R, tol] of steps) {
    cells = assign(H, P, R, tol);
    if (R >= 9) cells = trimEdgeLines(cells);
    if (cells.length < 4) return null;
    const next = fitHomography(cells.map((c) => [c.i, c.j]), cells.map((c) => P[c.k]));
    if (!next) return null;
    H = next;
  }
  return { H, cells, count: cells.length, indices: new Set(cells.map((c) => c.k)) };
}

/**
 * A few stray points halfway between real corners can make a grid with half
 * the real spacing look best, since it also contains every real corner. If
 * almost all points sit on every other line along an axis, double the spacing
 * along that axis and refit.
 */
function coarsen(hyp, P) {
  let current = hyp;
  for (let round = 0; round < 3 && current; round++) {
    let changed = false;
    for (const axis of ['i', 'j']) {
      for (const par of [0, 1]) {
        const share = current.cells.filter((c) => (((c[axis] % 2) + 2) % 2) === par).length / current.count;
        if (share < 0.8) continue;
        const A = axis === 'i' ? [2, 0, par, 0, 1, 0, 0, 0, 1] : [1, 0, 0, 0, 2, par, 0, 0, 1];
        const next = growLattice(multiply3x3(current.H, A), P);
        if (next && next.count >= 9) {
          current = next;
          changed = true;
        }
        break;
      }
    }
    if (!changed) break;
  }
  return current;
}

/** Candidate perspective grids through the detected corners, best first. */
export function fitLattices(points, { maxSeeds = 60, maxHypotheses = 3 } = {}) {
  const P = points.map((p) => [p.x, p.y]);
  const n = P.length;
  if (n < 9) return [];
  const nbr = P.map((p, i) => {
    const d = [];
    for (let j = 0; j < n; j++) if (j !== i) d.push([(P[j][0] - p[0]) ** 2 + (P[j][1] - p[1]) ** 2, j]);
    d.sort((a, b) => a[0] - b[0]);
    return d.slice(0, 6).map((e) => e[1]);
  });
  const nearest = (x, y, maxD, exclude) => {
    let best = -1;
    let bd = maxD * maxD;
    for (let j = 0; j < n; j++) {
      if (exclude.includes(j)) continue;
      const d = (P[j][0] - x) ** 2 + (P[j][1] - y) ** 2;
      if (d < bd) {
        bd = d;
        best = j;
      }
    }
    return best;
  };

  const found = [];
  const covered = new Set();
  for (let s = 0; s < Math.min(n, maxSeeds); s++) {
    if (covered.has(s)) continue;
    const p0 = P[s];
    let bestHere = null;
    for (const a of nbr[s]) {
      for (const b of nbr[s]) {
        if (a === b) continue;
        const v1 = [P[a][0] - p0[0], P[a][1] - p0[1]];
        const v2 = [P[b][0] - p0[0], P[b][1] - p0[1]];
        const l1 = Math.hypot(...v1);
        const l2 = Math.hypot(...v2);
        if (l1 < 5 || l2 < 5 || l1 / l2 > 2.5 || l2 / l1 > 2.5) continue;
        if (v1[0] * v2[1] - v1[1] * v2[0] <= 0) continue; // one handedness only
        if (Math.abs((v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2)) > 0.6) continue; // need roughly square
        const c = nearest(P[a][0] + v2[0], P[a][1] + v2[1], 0.3 * Math.min(l1, l2), [s, a, b]);
        if (c < 0) continue;
        const H = homographyFromPoints([[0, 0], [1, 0], [0, 1], [1, 1]], [p0, P[a], P[b], P[c]]);
        if (!H) continue;
        const grown = growLattice(H, P);
        const hyp = grown && coarsen(grown, P);
        if (hyp && (!bestHere || hyp.count > bestHere.count)) bestHere = hyp;
      }
    }
    if (bestHere && bestHere.count >= 9) {
      found.push(bestHere);
      if (bestHere.count >= 16) for (const k of bestHere.indices) covered.add(k);
    }
  }
  found.sort((x, y) => y.count - x.count);
  const kept = [];
  for (const f of found) {
    const dup = kept.some((k) => {
      let shared = 0;
      for (const i of f.indices) if (k.indices.has(i)) shared++;
      return shared > 0.5 * Math.min(k.count, f.count);
    });
    if (!dup) kept.push(f);
    if (kept.length >= maxHypotheses) break;
  }
  return kept;
}

/**
 * Possible shifts from grid-line numbers to board-line numbers. A board has
 * inner lines 1..7; the detected grid usually shows only some of them (pieces
 * hide the rest) and occasionally an extra line along the border. Every shift
 * that keeps nearly all detected lines inside the board is a candidate; the
 * scoring picks between them.
 */
function placements(values) {
  const lines = [...new Set(values)];
  const lo = Math.min(...lines);
  const hi = Math.max(...lines);
  const need = Math.min(lines.length, 7) - 2;
  const out = [];
  for (let off = 1 - hi; off <= 7 - lo; off++) {
    const inside = lines.filter((v) => v + off >= 1 && v + off <= 7).length;
    if (inside >= need) out.push(off);
  }
  return out;
}

/**
 * Find the board's playing-area corners in a frame.
 *   occupied(corners) -> 64 booleans per grid cell, or null: what we expect to
 *   see for a given corner placement, when the position and rotation are
 *   known.
 *   position(rotation) -> { occupied, white }, or null: the position, when
 *   it's known but which way round the board is isn't (resuming a game); the
 *   result then says which rotation fits (see matchPosition).
 *   Without either, the starting position is expected.
 * Returns null, or { corners (TL, TR, BR, BL), score, contrast, separation,
 * looksLikeStart, rotation, gridPoints, coverage }. coverage = how many of the 7 inner
 * grid lines in each direction were actually seen (the rest is extrapolated).
 */
export function findBoard(imageData, { samplesPerSide = 10, inset = 0.16, occupied = null, position = null, expectStart = true } = {}) {
  const points = findXCorners(imageData);
  const lattices = fitLattices(points);
  const W = imageData.width;
  const H = imageData.height;
  const sampler = new SquareSampler({ samplesPerSide, inset });
  let best = null;
  for (const lat of lattices) {
    for (const a of placements(lat.cells.map((c) => c.i))) {
      for (const b of placements(lat.cells.map((c) => c.j))) {
        const raw = [[-a, -b], [8 - a, -b], [8 - a, 8 - b], [-a, 8 - b]].map(([u, v]) => applyHomography(lat.H, u, v));
        if (raw.some(([x, y]) => !Number.isFinite(x) || x < -3 || y < -3 || x > W + 2 || y > H + 2)) continue;
        const corners = orderCorners(raw.map(([x, y]) => [Math.min(Math.max(x, 0), W - 1), Math.min(Math.max(y, 0), H - 1)]));
        if (!isConvexQuad(corners) || minSideLength(corners) < 40) continue;
        sampler.setCorners(corners, W, H);
        const fit = boardFitScore(sampler.sample(imageData), sampler.perCell, {
          occupied: occupied ? occupied(corners) : null,
          position,
          expectStart,
        });
        if (!best || fit.score > best.score) best = { corners, ...fit, gridPoints: lat.count, lat, a, b };
      }
    }
  }
  if (!best) return null;
  const { lat, a, b, ...result } = best;
  // How much of the board the detected corners actually cover: inner lines
  // (of 7 per direction) with at least one detected corner on them.
  const linesWith = (axis, off) =>
    new Set(lat.cells.map((c) => c[axis] + off).filter((v) => v >= 1 && v <= 7)).size;
  result.coverage = Math.min(linesWith('i', a), linesWith('j', b));
  const refined = refine(lat, a, b, points, W, H);
  if (refined) result.corners = refined;
  return result;
}

/**
 * Final fit using only corners that are genuinely inside the board (lines
 * 1..7), dropping any that sit off the fitted grid (partly hidden behind a
 * piece, for example).
 */
function refine(lat, a, b, points, W, H) {
  let cells = lat.cells.filter((c) => c.i + a >= 1 && c.i + a <= 7 && c.j + b >= 1 && c.j + b <= 7);
  let Hb = null;
  for (let iter = 0; iter < 3 && cells.length >= 6; iter++) {
    Hb = fitHomography(cells.map((c) => [c.i + a, c.j + b]), cells.map((c) => [points[c.k].x, points[c.k].y]));
    if (!Hb) return null;
    const res = cells.map((c) => {
      const [x, y] = applyHomography(Hb, c.i + a, c.j + b);
      return Math.hypot(x - points[c.k].x, y - points[c.k].y);
    });
    const med = [...res].sort((p, q) => p - q)[res.length >> 1];
    const keep = cells.filter((_, n) => res[n] <= Math.max(1.5, 2.5 * med));
    if (keep.length === cells.length) break;
    cells = keep;
  }
  if (!Hb) return null;
  const corners = [[0, 0], [8, 0], [8, 8], [0, 8]].map(([u, v]) => applyHomography(Hb, u, v));
  if (corners.some(([x, y]) => !Number.isFinite(x) || x < -3 || y < -3 || x > W + 2 || y > H + 2)) return null;
  const ordered = orderCorners(corners.map(([x, y]) => [Math.min(Math.max(x, 0), W - 1), Math.min(Math.max(y, 0), H - 1)]));
  return isConvexQuad(ordered) ? ordered : null;
}

/**
 * Searching over a few consecutive frames. A result is used as soon as two
 * frames agree on it, so a one-off misreading (camera noise, a passing
 * shadow) can't win. Call step() with each new frame until it says done.
 */
export class BoardSearch {
  constructor({ maxAttempts = 4, ...options } = {}) {
    this.options = options;
    this.maxAttempts = maxAttempts;
    this.results = [];
    this.misses = 0;
  }

  acceptable(res) {
    if (!res || res.gridPoints < 12 || res.coverage < 4) return false;
    return this.options.occupied || this.options.position ? res.separation > 1.5 : !!res.looksLikeStart;
  }

  /** Returns { done: false } or { done: true, result (or null), sure }. */
  step(imageData) {
    const res = findBoard(imageData, this.options);
    if (this.acceptable(res)) {
      const tol = Math.max(4, (0.15 * minSideLength(res.corners)) / 8);
      const twin = this.results.find(
        (r) => Math.max(...r.corners.map((c, i) => Math.hypot(c[0] - res.corners[i][0], c[1] - res.corners[i][1]))) < tol,
      );
      if (twin) return { done: true, result: twin.score >= res.score ? twin : res, sure: true };
      this.results.push(res);
    } else {
      this.misses++;
    }
    if (this.results.length + this.misses >= this.maxAttempts) {
      const best = [...this.results].sort((a, b) => b.score - a.score)[0] || null;
      return { done: true, result: best, sure: false };
    }
    return { done: false };
  }
}
