// Central place for names and tunable numbers.
// Most vision thresholds are in "raw diff units": the sum of the absolute
// red/green/blue differences of a sampled pixel (0..765).

export const APP_NAME = 'KnightVision';
export const STORAGE_PREFIX = 'knightvision.';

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
  // Turning change scores into "changed" (0..1). Scores are measured against
  // the camera's own noise on this frame (the 80th-percentile score, since
  // most squares don't change in a move), so a faint but real change, like a
  // light piece leaving a light square, still counts on a clean picture.
  // (Up to a limit: see noiseCapFactor.)
  //   lo = max(loMin, loNoiseFactor * noise): at or below this, unchanged
  //   hi = between hiOverLo * lo and hiMax, following hiFraction * strongest
  //        change: at or above this, definitely changed
  // In between, the scale is logarithmic (twice the threshold counts for a
  // lot more than a few points over it).
  noiseFloor: 1.5,
  loNoiseFactor: 4,
  loMin: 4,
  hiOverLo: 3,
  hiFraction: 0.25,
  hiMax: 60,
  // Frames averaged when judging a still board (less camera noise).
  averageFrames: 10,
  // More than this many clearly-changed squares means a hand is still over
  // the board, or the camera/board was bumped.
  maxChangedSquares: 8,
  // A forearm or sleeve across a dozen squares or more pushes the
  // 80th-percentile score up, so it counted as camera noise: it hid itself
  // and the move under it, and the board was judged with it there (2026-12-11:
  // an arm across d1-e5 after dxe5, the hand on e4 read as a white piece).
  // So a look is judged against at most noiseCapFactor times the camera's
  // usual noise (the median of its last usualNoiseLooks looks, retries not
  // counted, once there have been usualNoiseMinLooks), and never less than
  // noiseCapMin. Then an arm shows up as lots of changed squares, and the
  // camera waits for it to go. Replaying the real games so far, nearly every
  // look this changes had an arm or hand in it, or the camera knocked. A
  // lasting change (the light going down, the camera moved) becomes the
  // usual noise after half a minute or so of looks (one every idleLookFrames
  // while still).
  noiseCapFactor: 3,
  noiseCapMin: 6,
  usualNoiseLooks: 15,
  usualNoiseMinLooks: 3,
  // While the board stays still, look again after this many frames (about 4
  // seconds) even if nothing was seen moving: a move the camera somehow never
  // saw being made (...Bxb2+ in a game on 2026-12-05) is then read a few
  // seconds late instead of never. Looks are cheap; the square classifier
  // only runs when the board differs from the last accepted one.
  idleLookFrames: 33,
};

export const MATCH = {
  // Weight of a change on a square a move doesn't explain...
  outsideWeight: 1,
  // ...unless it's just behind one of the move's squares in the picture, where
  // a tall piece can overlap it.
  spillWeight: 0.35,
  // ...or beside that line (a wide piece overlaps them less).
  sideWeight: 0.6,
  // Extra cost for explaining the board as two moves instead of one.
  extraPlyCost: 0.8,
  // Accept the best move automatically if its cost is at most this...
  maxCost: 1.3,
  // ...and it beats the runner-up by at least this much...
  minMargin: 0.5,
  // ...and every square the move touches changed at least this much (0..1)...
  minSquareChange: 0.35,
  // (or this much, when the runner-up is at least clearMargin behind)
  minSquareChangeClear: 0.2,
  clearMargin: 1.2,
  // (or up to this cost, when the runner-up is at least clearMargin behind)
  maxCostClear: 2,
  // When two moves tie, the one whose own squares changed more where pieces
  // stand up in the picture wins, if it leads by this much (0..1).
  pillarLead: 0.35,
  // ...and no square it can't explain (other than overlap) changed more than this
  maxUnexplained: 0.6,
  // (or this much, for a square right next to the move: a piece set down
  // off-centre shows there)
  maxUnexplainedNear: 0.85,
  // A move whose leftover changes are all right next to its own squares
  // (and nothing else changed more than localMaxOther) is accepted if it leads
  // by localMargin, at a cost up to localMaxCost.
  localMargin: 0.7,
  localMaxOther: 0.3,
  localMaxCost: 2.5,
  // Only say the other side moved (out of turn) when its move fits the board
  // better than any move by the side to move by at least this much. A
  // capture changes the same two squares as the reverse capture by the other
  // side, so a close call is far more likely the side to move.
  outOfTurnMargin: 1,
  // When we know which move to expect (the computer's), be more lenient.
  maxCostExpected: 1.7,
  expectedSlack: 0.4,
  minSquareChangeExpected: 0.2,
  // If the board isn't clear, look again (averaging more frames) this many
  // times before asking the player.
  retries: 2,
  retryFrames: 4,
};

// Reading moves with the square classifier (src/vision/boardFit.js). Fits are
// log-probabilities in nats: a margin of 2 means the winning reading is about
// 7 times as likely as the next. Chosen on real games (tools/train/score.py).
export const MODEL = {
  enabled: true, // used for the camera when the model loads; the simulator uses change detection
  acceptMargin: 2, // the best reading must beat the next by this much
  expectedMargin: 1, // ... or this much when it's the computer's announced move
  noneMargin: 1, // "nothing moved" needs to win by this much
  twoPlyPenalty: 3, // a move and a reply (two players) must fit this much better than one move
  // A square contradicts a reading when it visibly changed (change detector),
  // the classifier is sure what's there, and the reading says otherwise. Two
  // such squares and no legal move fits: say what's wrong instead.
  changedMin: 0.35,
  sure: 0.8,
  contradict: 0.1,
  unexplainedSquares: 2,
  seenMin: 0.7, // describe a square as changed when the classifier is at least this sure
  // A square the change detector saw no change on (below steadyBelow) and
  // that the classifier also sees as the game has it holds what it held:
  // trust that this much. Then a shadow can't turn into a "move", since every
  // move has to empty a square that still looks full. (Where the two
  // disagree, e.g. the change detector missed a pawn leaving f2, or a tall
  // queen on g4 looks as if it stands on h4 too, the classifier counts.)
  // A piece is only held where the classifier is at least steadyPieceSure of
  // it: a square hidden behind a tall piece (h7 behind a king on g7) shows no
  // change when its pawn leaves, and the classifier half-sees the king there.
  steadyBelow: 0.2,
  steadyWeight: 0.95,
  steadyPieceSure: 0.9,
  // Self-check when a game starts: the classifier should clearly see the
  // starting position (at least checkSure on each square's right answer). On
  // the developer's set it does (the worst square was 0.96, and no photo of
  // any position had more than 2 squares below 0.8), so checkUnclear or more
  // unclear squares means the set, light or camera angle is new to it, and
  // the player gets a warning. The game works the same either way.
  checkSure: 0.8,
  checkUnclear: 3,
};

// Sharing board photos (tuning.js) for players without a GitHub token: the
// app posts each case to a small relay (tools/relay/), which holds the
// storage credentials. Empty: sharing isn't offered.
export const SHARING = {
  relayUrl: 'https://knightvision-relay.sam272.workers.dev',
};

// Online games (online.js): the same relay passes the moves between the two
// phones (tools/relay/room.js). For development, ?relay=http://127.0.0.1:8787
// in the address uses a local one (npx wrangler dev in tools/relay).
export const ONLINE = {
  relayUrl: localRelay() || SHARING.relayUrl,
  // Reconnecting after the connection drops: waits in seconds, the last repeated.
  retrySeconds: [1, 2, 4, 8, 15],
  // A keep-alive every this many seconds; no answer for staleSeconds means
  // the connection died quietly (a phone network change): reconnect.
  pingSeconds: 20,
  staleSeconds: 50,
};

function localRelay() {
  try {
    const url = new URLSearchParams(globalThis.location?.search || '').get('relay');
    return url && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url) ? url : null;
  } catch {
    return null;
  }
}
