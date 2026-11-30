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
 * How an upright object at board point (u, v) appears: its base in the
 * picture, pixels per square sideways, and pixels per square of height
 * (straight up the picture). From the local stretch of the board: a small
 * circle on the board looks like an ellipse whose flatness gives the camera's
 * angle above the board (flat ellipse = low camera = tall-looking pieces).
 */
export function uprightAt(H, u, v) {
  const e = 0.01;
  const base = applyHomography(H, u, v);
  const [x1, y1] = applyHomography(H, u + e, v);
  const [x2, y2] = applyHomography(H, u, v + e);
  const a = (x1 - base[0]) / e, b = (x2 - base[0]) / e, c = (y1 - base[1]) / e, d = (y2 - base[1]) / e;
  // singular values of [[a, b], [c, d]]
  const p = a * a + c * c, q = a * b + c * d, r = b * b + d * d;
  const mid = (p + r) / 2;
  const disc = Math.sqrt(Math.max(0, mid * mid - (p * r - q * q)));
  const big = Math.sqrt(mid + disc);
  const small = Math.sqrt(Math.max(0, mid - disc));
  const sinE = Math.min(1, Math.max(0.15, small / big));
  return { base, sideways: big, up: big * Math.sqrt(1 - sinE * sinE) };
}

/**
 * For each square (a1 = 0), the squares a piece standing on it overlaps in
 * the picture, most-covered first; partly covered ones are in `.side`.
 * Worked out from the geometry: the piece is an upright box (pieces stand
 * straight up the picture) whose height on screen follows the camera's
 * angle at that spot, and each other square's floor is checked against it.
 * A low camera makes pieces cover several squares behind them; a corner
 * view makes them cover the diagonal ones.
 */
export function spillMap(corners, rotation, { height = 1.4, tallHeight = 1.8, halfWidth = 0.4 } = {}) {
  const H = boardToImage(corners);
  // Test points on each square's floor (3 x 3, inside the square).
  const floor = [];
  for (let i = 0; i < 64; i++) {
    const [gx, gy] = squareToGrid(i % 8, Math.floor(i / 8), rotation);
    const pts = [];
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) pts.push(applyHomography(H, gx + 0.25 + 0.25 * a, gy + 0.25 + 0.25 * b));
    floor.push(pts);
  }
  const coverage = (i, h) => {
    const [gx, gy] = squareToGrid(i % 8, Math.floor(i / 8), rotation);
    const { base, sideways, up } = uprightAt(H, gx + 0.5, gy + 0.5);
    const x0 = base[0] - halfWidth * sideways;
    const x1 = base[0] + halfWidth * sideways;
    const top = base[1] - h * up;
    const covered = [];
    for (let t = 0; t < 64; t++) {
      if (t === i) continue;
      const n = floor[t].filter(([x, y]) => x >= x0 && x <= x1 && y >= top && y <= base[1]).length;
      if (n >= 2) covered.push([n, t]);
    }
    covered.sort((p, q) => q[0] - p[0]);
    const list = covered.filter(([n]) => n >= 4).map(([, t]) => t);
    list.side = covered.filter(([n]) => n < 4).map(([, t]) => t);
    return list;
  };
  const out = [];
  for (let i = 0; i < 64; i++) {
    const list = coverage(i, height);
    list.tall = coverage(i, tallHeight); // for kings and queens
    out.push(list);
  }
  return out;
}
