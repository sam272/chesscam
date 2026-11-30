// Board geometry: homographies, corner ordering, and the mapping between
// "grid cells" (how the board appears on screen) and chess squares.
//
// Grid cells: gx = 0..7 left to right, gy = 0..7 top to bottom, as defined by
// the four calibration corners [top-left, top-right, bottom-right, bottom-left].
// Board space: the same grid in units of squares, (0,0) to (8,8).
//
// Rotation (0..3) says where White sits relative to the calibrated grid:
//   0 = White at the bottom, 1 = left, 2 = top, 3 = right.

export const FILES = 'abcdefgh';

/** All 64 squares, index = rank * 8 + file (a1 = 0, h8 = 63). */
export const SQUARES = Array.from({ length: 64 }, (_, i) => FILES[i % 8] + (Math.floor(i / 8) + 1));

export function squareIndex(name) {
  return (name.charCodeAt(1) - 49) * 8 + (name.charCodeAt(0) - 97);
}

export function squareToGrid(file, rank, rot) {
  switch (rot & 3) {
    case 0: return [file, 7 - rank];
    case 1: return [rank, file];
    case 2: return [7 - file, rank];
    default: return [7 - rank, 7 - file];
  }
}

export function gridToSquare(gx, gy, rot) {
  switch (rot & 3) {
    case 0: return [gx, 7 - gy];
    case 1: return [gy, gx];
    case 2: return [7 - gx, gy];
    default: return [7 - gy, 7 - gx];
  }
}

/** For a rotation, cellOfSquare[squareIndex] = grid cell index (gy * 8 + gx). */
export function cellMapForRotation(rot) {
  const map = new Int16Array(64);
  for (let i = 0; i < 64; i++) {
    const [gx, gy] = squareToGrid(i % 8, Math.floor(i / 8), rot);
    map[i] = gy * 8 + gx;
  }
  return map;
}

/** Re-key 64 per-cell values into a { square: value } object. */
export function cellsToSquares(cellValues, rot) {
  const map = cellMapForRotation(rot);
  const out = {};
  for (let i = 0; i < 64; i++) out[SQUARES[i]] = cellValues[map[i]];
  return out;
}

// ---------------------------------------------------------------- homography

/**
 * 3x3 homography (row-major array of 9) mapping each src point to its dst point.
 * Returns null if the points are degenerate.
 */
export function homographyFromPoints(src, dst) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solveLinear(A, b);
  return h ? [...h, 1] : null;
}

/**
 * Least-squares homography from four or more point pairs (normalised DLT
 * with h33 = 1). Used to fit a grid through many detected corners.
 */
export function fitHomography(src, dst) {
  if (src.length < 4) return null;
  if (src.length === 4) return homographyFromPoints(src, dst);
  const normalise = (pts) => {
    const cx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
    const cy = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    const d = pts.reduce((a, p) => a + Math.hypot(p[0] - cx, p[1] - cy), 0) / pts.length || 1;
    const k = Math.SQRT2 / d;
    return { T: [k, 0, -k * cx, 0, k, -k * cy, 0, 0, 1], pts: pts.map(([x, y]) => [(x - cx) * k, (y - cy) * k]) };
  };
  const a = normalise(src);
  const b = normalise(dst);
  const AtA = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const Atb = new Array(8).fill(0);
  const addRow = (row, rhs) => {
    for (let r = 0; r < 8; r++) {
      Atb[r] += row[r] * rhs;
      for (let c = 0; c < 8; c++) AtA[r][c] += row[r] * row[c];
    }
  };
  for (let i = 0; i < a.pts.length; i++) {
    const [x, y] = a.pts[i];
    const [u, v] = b.pts[i];
    addRow([x, y, 1, 0, 0, 0, -u * x, -u * y], u);
    addRow([0, 0, 0, x, y, 1, -v * x, -v * y], v);
  }
  const h = solveLinear(AtA, Atb);
  if (!h) return null;
  const Tb = invertHomography(b.T);
  const H = multiply3x3(multiply3x3(Tb, [...h, 1]), a.T);
  return H.map((v) => v / H[8]);
}

export function multiply3x3(A, B) {
  const out = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    }
  }
  return out;
}

export function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

export function invertHomography(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return null;
  const inv = [
    A, -(b * i - c * h), b * f - c * e,
    B, a * i - c * g, -(a * f - c * d),
    C, -(a * h - b * g), a * e - b * d,
  ];
  return inv.map((v) => v / det);
}

function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    if (Math.abs(M[pivot][col]) < 1e-10) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col] / M[col][col];
      if (factor === 0) continue;
      for (let k = col; k <= n; k++) M[r][k] -= factor * M[col][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/** Homography from board space (0..8) to image pixels, given ordered corners. */
export function boardToImage(corners) {
  return homographyFromPoints([[0, 0], [8, 0], [8, 8], [0, 8]], corners);
}

// --------------------------------------------------------------- corner logic

/**
 * Put four points in clockwise screen order starting with the top-left-most,
 * so a dragged-around quad never ends up self-intersecting or mirrored.
 */
export function orderCorners(points) {
  const cx = points.reduce((s, p) => s + p[0], 0) / 4;
  const cy = points.reduce((s, p) => s + p[1], 0) / 4;
  const sorted = [...points].sort(
    (p, q) => Math.atan2(p[1] - cy, p[0] - cx) - Math.atan2(q[1] - cy, q[0] - cx),
  );
  // atan2 with y pointing down sorts clockwise on screen. Start at top-left.
  let start = 0;
  for (let i = 1; i < 4; i++) {
    if (sorted[i][0] + sorted[i][1] < sorted[start][0] + sorted[start][1]) start = i;
  }
  return [0, 1, 2, 3].map((k) => sorted[(start + k) % 4]);
}

export function isConvexQuad(c) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = c[i];
    const [bx, by] = c[(i + 1) % 4];
    const [qx, qy] = c[(i + 2) % 4];
    const cross = (bx - ax) * (qy - by) - (by - ay) * (qx - bx);
    if (Math.abs(cross) < 1e-6) return false;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Smallest side of the quad in pixels: a sanity check that the board is big enough. */
export function minSideLength(c) {
  let min = Infinity;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = c[i];
    const [bx, by] = c[(i + 1) % 4];
    min = Math.min(min, Math.hypot(bx - ax, by - ay));
  }
  return min;
}

/**
 * For each square (a1 = 0), the neighbouring squares just behind it as the
 * camera sees it: a piece standing on the square can overlap them in the
 * picture, so a change there may just be the piece's top.
 */
export function spillMap(corners, rotation) {
  const H = boardToImage(corners);
  const centre = (f, r) => {
    const [gx, gy] = squareToGrid(f, r, rotation);
    return applyHomography(H, gx + 0.5, gy + 0.5);
  };
  const out = [];
  for (let i = 0; i < 64; i++) {
    const f = i % 8;
    const r = Math.floor(i / 8);
    const [x, y] = centre(f, r);
    const behind = [];
    for (let df = -1; df <= 1; df++) {
      for (let dr = -1; dr <= 1; dr++) {
        if ((!df && !dr) || f + df < 0 || f + df > 7 || r + dr < 0 || r + dr > 7) continue;
        const [nx, ny] = centre(f + df, r + dr);
        // "Behind" = higher up in the picture (pieces stand up the screen).
        if ((y - ny) / Math.hypot(nx - x, ny - y) > 0.3) behind.push((r + dr) * 8 + f + df);
      }
    }
    out.push(behind);
  }
  return out;
}
