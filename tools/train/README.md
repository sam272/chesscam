# Training the square classifier

The app reads moves partly with a small network that says, for each square
of a board photo, whether it's empty or holds a white or a black piece
(`src/vision/squareModel.js`). It's trained on the board photos players
share (see *Sharing photos* in the main README).

1. Pull the photos: `tools/pull_tuning.sh` (into the git-ignored
   `tuning-data/`; they show the room, so they never go in this repo).
2. Set up Python once: `python3 -m venv .venv && .venv/bin/pip install -r tools/train/requirements.txt`
3. `.venv/bin/python tools/train/train.py`: for each session (an hour of
   play), trains on the others and tests on it; then trains on everything
   and writes `models/squares.onnx`. Each model takes about 15 minutes on an
   Apple-silicon Mac, so with 14 sessions the whole run takes a few hours.
   `--final` trains only the model that ships.
4. `.venv/bin/python tools/train/score.py`: how those held-out models would
   have read each real move (right / wrong / would ask), with the same rules
   as `src/vision/boardFit.js`.

## Labels

- A photo's label comes from the position the app had (`fen` in case.json).
  For the after photo, the real move: from `labels.json` `truth`, or the
  move the player picked or entered.
- Sharing also saves `board` cases (one photo of a position that the next
  move confirmed) and `selfcheck` cases (the starting position at the start
  of a game). Shared cases carry a `contributor` ID; sessions are grouped by
  it, so a player's games are held out together.
- When a photo shows something else (an undo the board didn't follow, an
  illegal move, a photo taken mid-move or a moment late), say so in
  `labels.json` `fixes`. Photos that don't show the board the label says
  (the phone pointed elsewhere, a game started without resetting the
  pieces) get `skip`.
  `score.py` and a look at the squares the model disagrees with are the
  quickest way to find these: in the first two games, every disagreement
  above 90% sure turned out to be a labelling mistake.

## Crops

Each square's crop is the square plus 2.2 squares of height above it (where
a piece's body shows), 1.5 squares wide, resized to 72 × 128. `data.py`
`crop_box()` and `squareModel.js` `cropBox()` must stay the same;
`tests/boardFit.test.js` checks a few boxes.
