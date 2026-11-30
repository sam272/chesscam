// Central place for names and tunable numbers.
// Most vision thresholds are in "raw diff units": the sum of the absolute
// red/green/blue differences of a sampled pixel (0..765).

export const APP_NAME = 'ChessCam';
export const STORAGE_PREFIX = 'chesscam.';

export const VISION = {
  // Frames are scaled so their longest side is this many pixels before sampling.
  frameLongSide: 640,
  // How often a frame is processed.
  intervalMs: 120,
  // Samples per side inside each square (n x n samples per square).
  samplesPerSide: 10,
  // Fraction of the square ignored on each side, so square borders and small
  // misalignment don't register as changes.
  sampleInset: 0.16,
  // A cell's mean colour changing by more than this between two consecutive
  // frames means something (usually a hand) is moving over the board.
  motionThreshold: 10,
  // Consecutive quiet frames needed before the board counts as "settled".
  stableFrames: 5,
  // Change-score thresholds (after subtracting the board-wide median).
  // A square scoring at or above `hi` is treated as definitely changed, at or
  // below `lo` as unchanged. Both scale with the strongest change on the board
  // (fraction), but never go below the min or above the max. The max keeps a
  // low-contrast change (white piece on a light square) from being drowned out
  // by a high-contrast one in the same move.
  hiMin: 30,
  hiMax: 80,
  hiFraction: 0.5,
  loMin: 10,
  loMax: 30,
  loFraction: 0.2,
  // More than this many clearly-changed squares means a hand is still over
  // the board, or the camera/board was bumped.
  maxChangedSquares: 8,
};

export const MATCH = {
  // Weight of changes on squares a move does not explain.
  outsideWeight: 0.5,
  // Accept the best move automatically if its cost is at most this...
  maxCost: 1.3,
  // ...and it beats the runner-up by at least this much.
  minMargin: 0.5,
  // ...and every square the move touches changed at least this much (0..1).
  minSquareChange: 0.35,
  // When we know which move to expect (the computer's), be more lenient.
  maxCostExpected: 1.7,
  expectedSlack: 0.4,
  minSquareChangeExpected: 0.2,
  // Milliseconds a settled-but-unrecognised board waits before offering choices.
  askAfterMs: 2500,
};
