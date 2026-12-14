# KnightVision

Play on a real chessboard: against the computer, another person at the
same board, or someone online at their own board. A phone on a small tripod
watches the board, works out each move, announces the computer's (or the
online opponent's) replies out loud, and records the game as PGN.

It is a web app (no app store). It runs in the phone's browser: camera,
move detection, the Stockfish engine and speech all run on the device. It's
hosted for free on GitHub Pages. Only two things go over the internet, and
only when you use them: online games (the moves, through a small relay) and
shared board photos.

(Previously called ChessCam; saved games and settings carry over.)

## Using it

1. Open the site in Safari or Chrome on your phone (iPhone or Android), or
   in Chrome on a computer with a webcam. Optional: *Add to Home Screen*
   (Share or ⋮ menu) for a full-screen app. If the screen dims during a
   game, turn off Auto-Lock while you play.
2. Put the phone on a tripod at the **side** of the board, level with the
   middle, looking down at roughly 45–55°: about the view from a chair at
   the side. Portrait is fine. The app starts with the widest lens (the
   0.5× ultra wide on iPhone; zoomed all the way out where Android allows
   it), which fits the whole board in from closer. This is the setup KnightVision is tuned and tested
   for; it copes down to about 25° from the side. Low views from a corner
   (around 35°) are the weakest: the board can occasionally be misplaced, so
   check the grid lines up.
3. Choose an opponent: the **Computer** (pick your colour and its strength),
   **Another person** at the same board (optional names for the game record),
   or **Online** (see [Online games](#online-games)).
4. Set up the pieces and tap **Set up the camera**. The app finds the
   board by itself and works out which side White is on. If the grid
   doesn't line up, tap **Find board** again or drag the four markers onto
   the corners of the playing area; tap **Rotate** if White's side is wrong.
   If the phone has more than one camera, you can pick another under
   **Camera** (it's remembered from then on); a single lens is better than
   "Auto", which can switch lenses by itself mid-game. Each camera
   remembers its own setup.
   When the game starts, the app checks it can clearly see every square of
   the starting position. If it can't (often a set, light or camera angle
   it hasn't learned yet), it shows a warning naming the squares; the game
   works the same either way, it may just ask about more moves.
5. Play. Make a move on the board and take your hand away; the app reads
   it. Against the computer, it says its move out loud and shows an arrow;
   make that move on the board for it. Between two people it just watches,
   checks each move is legal, and can read each move aloud.
6. To end a game by resignation or agreement, do it on the board the way
   DGT electronic boards expect: put **both kings on the centre squares**.
   Both on light squares (d5, e4) = White wins, both on dark squares
   (d4, e5) = Black wins, one of each = draw. Move any piece that's in the
   way off the board. The app announces the result it read and waits for a
   tap on **Confirm result**; putting the kings back cancels it. Checkmate,
   stalemate and the other draw rules end the game by themselves. (The
   **End game** / **Resign** button does the same from the screen.)
7. Finished games are saved on the phone and can be copied, shared,
   downloaded as `.pgn`, or opened on Lichess's analysis board with
   **Analyse on Lichess** (nothing is uploaded or saved; signed-in Lichess
   players can keep it with **Menu → Study**). To play again on the same
   setup, just put the pieces back in the starting position: a new game
   starts by itself.

If the app can't tell which move was played, it offers the likely options
to tap; **None of these** lets you tap the move in on the on-screen board.
If a piece of the side whose turn it *isn't* moves, or a move isn't legal,
it says so and what to put back (for a capture, the piece that was taken
too), and also offers the likely moves for the side to move in case it got
that wrong. Until the board matches the game again it says what's still out
of place ("Not back yet: put the black pawn back on d4"), and then "Thanks,
that matches". No need for Undo: that takes back the last move *before*
the mistake.

The buttons along the bottom during a game (press and hold one to see what
it does): **Say again** repeats what the app last said, **Enter move** lets
you tap a move in on the screen, **Undo move** takes back the last move,
**Re-find board** lines the grid up again if the phone or board moved, and
**End game** records a win, loss or draw (**Resign** against the computer;
online, it resigns or offers a draw, and **Undo move** becomes **Take
back**).
For development, `?debug` in the address shades the squares the camera
thinks changed.

**Settings** on the home screen holds the voice (with a Test button) and
photo sharing.

### Online games

Two players, each at their own board with their own phone, play one game.

1. One player chooses **Online**, picks a colour (and, optionally, types a
   name), and taps **Start an online game**.
2. They get a code like `QX7-K2M`. **Send the code** shares a link to it.
3. The other player opens the link, or chooses **Online** and types the
   code, and taps **Join**.
4. Both set up their camera as usual.

From then on, each phone reads its own player's moves. When the opponent
moves, it says "Your opponent's move…" and shows an arrow; make that move on
your board, like the computer's.

- **Take back** asks the opponent to allow taking back your last move. If
  they allow it, both phones show the position to set the board back to.
- **End game** resigns or offers a draw. The kings-in-the-centre signal
  isn't used online.
- If a phone locks or loses signal, it reconnects and catches up by itself.
  **Resume online game** on the home screen picks a game up again after the
  page was closed.

Games are kept on the relay for a day after the last move. Only the moves
and the names typed go through it.

## Sharing photos

The piece recognition learned from one chess set. To help it learn others,
players tick **Share board photos** under *Settings* on the home screen
(or tap **Share photos of this set** on the self-check warning). No account or token is needed: the app sends each case to a small
relay ([tools/relay/](tools/relay/README.md)), which stores it in the
developer's private repo. A case is:

- a photo of the board, cropped to the board and the pieces on it: at the
  start of each game (the self-check), after each move the next one
  confirmed, and before and after any move the camera wasn't sure about,
  read out of turn, read and then undone, or missed (put in by hand
  without the camera asking);
- what the detector and the classifier measured (how much each square
  changed, the candidate moves and their scores, the camera angle and board
  corners);
- what the move really was (the one tapped, entered, or played next);
- a random photo ID (shown in the app) instead of any name, so a player's
  photos can be grouped, or deleted if they ask; and the phone and browser
  type.

Cases wait on the phone until they're complete (at most 40, 6 MB, oldest
dropped first), then upload and are deleted from the phone. Each becomes
`cases/<date>/<id>/before.jpg`, `after.jpg` and `case.json` in the repo.
Nothing is kept while sharing is off. Players who'd rather send photos
themselves can choose **Keep photos on this phone** instead (the self-check
and the moves the camera wasn't sure about) and send them as one .zip.

The option only appears while the relay is set up (`SHARING.relayUrl` in
`src/config.js`).

To look at them: `tools/pull_tuning.sh` pulls the cases into `tuning-data/`
(ignored by git, so the photos never end up in this public repo), and
<http://localhost:8000/tests/cases.html> shows each one with the board grid
and what the phone measured, and re-runs the current detection on the
photos, so changes can be checked against real games. `scoreCases()` in its
console counts how many moves with a known real move are read right, asked
about or read wrong (optionally with some `MATCH` settings changed, e.g.
`scoreCases({ extraPlyCost: 1 })`). The numbers the camera measured for
those moves (no photos) are kept in `tests/realCases.js` and checked by the
test suite, so a change that misreads a real move fails the tests.

## How it works

It knows the starting position, and after that only needs to work out which
legal move was played. Two things are looked at: *which squares changed*
(change detection, below), and *what's on each square now* (a small neural
network that tells empty squares from white and black pieces, step 6). It
never needs to tell a knight from a bishop:

1. **Find the board.** The points where four squares meet look like an "X"
   of light and dark; a corner detector finds them, and a perspective grid
   is fitted through as many as possible. Pieces hide some of them, so
   every possible position of the 8×8 board on that grid is checked against
   the light/dark pattern and the pieces it expects (the starting position,
   or the current position when recalibrating mid-game). The search runs
   over a few frames and only accepts a result two of them agree on.
2. **Calibrate.** The four corners give a perspective transform from the
   camera image to the 8×8 grid. In the starting position, the two rows of
   pieces on opposite edges show which way the board is turned, and the
   lighter pieces show which side is White.
3. **Wait for stillness.** Each frame, a grid of colours is sampled from
   inside every square. When a hand moves over the board the samples jump;
   once they've been still for about half a second, the board has
   "settled". The still frames are averaged to cut camera noise. While the
   board stays still the app also looks again every 4 seconds or so, so a
   move it somehow never saw being made is read a little late rather than
   never.
4. **Measure change.** The settled board is compared with the last accepted
   position, square by square, with compensation for the camera's
   auto-exposure and a little wobble. What counts as "changed" is judged
   against this picture's own noise level, so a faint but real change (a
   light piece leaving a light square) still counts on a clean picture.
5. **Match a legal move.** Every legal move predicts exactly which squares
   should change (castling: four squares, en passant: three). The move
   whose prediction best fits what changed wins, as long as it fits well,
   clearly beats the alternatives, and nothing it can't explain changed a
   lot. Changes on squares a moving piece overlaps in the picture are
   excused; which squares those are is worked out from the camera's angle at
   each spot (a low camera makes tall pieces cover two squares behind them,
   kings and queens more than knights). When two moves explain the board
   equally well, such as a back-row knight versus the pawn in front of it to
   the same square, the app looks at where the piece itself stands up in the
   picture: a knight leaving shows as its body disappearing even when its
   square is hidden behind the pieces in front. If the app isn't sure, it
   looks again twice (more frames, exposure settled) and only then asks. Between two
   people it also considers pairs of moves, in case the second player moved
   before the board went still; a pair has to fit clearly better than the
   single move, because in real games stray changes next to a capture
   (shadows, a piece set down off-centre) were otherwise "explained" as a
   reply. A single move that clearly leads, with every leftover change right
   next to it and nothing changed elsewhere, is accepted. A piece that moved
   toward the camera and now hides the square it left counts as evidence for
   both squares. Kings moved onto the centre squares are
   checked too, as a result signal; two kings next to each other can't
   happen in a real game, so it can't be mistaken for a move.
6. **Read the squares (camera only).** When something changed, the still
   board is photographed at full resolution and every square is cut out
   with the column of picture above it, where a piece standing on it shows.
   A small network (MobileNetV3-small, 6 MB, trained on real games with
   `tools/train/`) says for each square how likely it is to be empty, white
   or black; it runs in the browser with ONNX Runtime Web in about a quarter
   of a second. Every legal move leaves a different pattern of empty / white
   / black, so the move whose pattern fits best wins if it clearly beats the
   next (by a factor of about 7). This is what tells a capture from the
   reverse capture (Qb3xb8 and ...Rb8xb3 change the same squares), and
   "Qxd5" from "Qc1, then Rxe5". It also considers the other side's moves (a
   move out of turn), a move and a reply between two people, and "nothing
   moved". A square that neither the change detector nor the network sees
   any change on keeps what it held, so a shadow can't turn into a "move"
   (every move has to empty a square that still looks full), even where the
   network is fooled, e.g. by a tall queen on g4 that seems to stand on h4
   too. Where the two disagree, the network decides: the change detector
   sometimes misses a pawn leaving its square. A piece is only held where
   the network is also sure of it, since a square hidden behind a tall
   piece (h7 behind a king on g7) shows no change when its pawn leaves. When two moves leave the same pattern on the squares it
   can see clearly, the change detector's reading breaks the tie. When no
   legal move fits (a square that visibly changed says otherwise), the app
   says what's wrong instead of guessing: two pieces moved, castling through
   or out of check, a piece in the way, a piece missing, or the board out of
   step with the game. If the model can't load, change detection alone is used, as before;
   the simulator always uses change detection.

Moves are validated with [chess.js](https://github.com/jhlywa/chess.js),
the computer is [Stockfish 19](https://github.com/nmrugg/stockfish.js)
(single-threaded "lite" WebAssembly build, about 1.9 MB) at ten strength
levels, and speech uses the browser's built-in voices: a British voice is
used by default (the most natural one on the device; without one, the most
natural English voice, and iOS's joke voices are left out), and it can be
changed under Settings. On iPhone, downloading a UK *Premium* or *Enhanced*
voice (Settings → Accessibility → Spoken Content → Voices) makes the biggest
difference. The square classifier runs on
[ONNX Runtime Web](https://github.com/microsoft/onnxruntime) 1.20.1 (MIT).

## Project layout

```
index.html, styles.css     the page
src/main.js                screens, buttons, frame loop
src/game.js                turns, engine, PGN, game over
src/online.js              online games: codes, join links, the connection to the relay
src/engine.js              Stockfish in a Web Worker (+ tiny fallback player)
src/speech.js              moves to words, text-to-speech
src/storage.js             settings, calibration, saved games (localStorage)
src/tuning.js, src/zip.js  board photos: saving, sharing (relay) and zipping
src/sources/camera.js      phone camera
src/sources/simulator.js   pretend camera for testing without a board
src/vision/                board finding, geometry, sampling, change detection, move matching,
                           square classifier (squareModel.js, boardFit.js, boardPhoto.js)
models/squares.onnx        the square classifier (from tools/train/)
tools/train/               training the square classifier on tuning photos
tools/relay/               the relay (a Cloudflare Worker): shared photos, and online games (room.js)
src/ui/                    camera overlay and the on-screen board
vendor/                    chess.js, Stockfish and ONNX Runtime Web, unmodified
tests/                     in-browser tests (open tests/index.html)
sw.js, manifest.webmanifest  offline support / installable app
```

Tunable thresholds (sensitivity, how long to wait for stillness, how sure
the matcher must be) are in `src/config.js`.

## Developing

No build step and no Node.js needed.

```bash
python3 tools/serve.py
```

Then open <http://localhost:8000> for the app
(<http://localhost:8000/?simulator> offers a simulated board to play on
with the mouse, for trying changes without a camera) or
<http://localhost:8000/tests/> for the tests. The tests include end-to-end
runs where the simulator renders full games from several camera angles,
with noise, hands and exposure changes, and the real vision code has to
read every move from the pixels.

<http://localhost:8000/tests/bench.html> is a detection benchmark: call
`runBench({ style: 'wood', azimuth: 45, elevation: 40, noise: 8, retries: 2 })`
in the console to play scripted games and count moves read correctly,
unsure and wrong. The `wood` style is a low-contrast wooden set (light
pieces on light squares), the hardest case; pieces are tournament
proportions (king about 1.75 squares tall). `SIDE_VIEW` in `tests/bench.js`
is the recommended setup (side view, ~50°, portrait, 0.5× lens, wooden set),
and `KNIGHT_GAMES` covers knight development from the starting position.
`twoPlayer: true` also considers pairs of moves, as in a game between two
people.

The camera needs HTTPS, so to try it on a phone, push to `main` and use the
GitHub Pages site.

### Retraining the square classifier

The classifier learns from tuning-mode photos (see `tools/train/README.md`):

```bash
tools/pull_tuning.sh
python3 -m venv .venv && .venv/bin/pip install -r tools/train/requirements.txt
.venv/bin/python tools/train/train.py     # tests each game held out, then writes models/squares.onnx
.venv/bin/python tools/train/score.py     # how the held-out models would have read each move
```

What really happened in a case (when the photos show something the app
didn't know, like a misread or a board out of step) goes in
`tools/train/labels.json`. Crops are cut the same way in `data.py` and
`squareModel.js`; a test checks they agree.

## Deploying

`.github/workflows/pages.yml` publishes the repository to GitHub Pages on
every push to `main`. One-time setup: *Settings → Pages → Source: GitHub
Actions*. Free on public repositories.

## Roadmap

| Feature | Phase | Status |
| --- | --- | --- |
| Recognise any standard chessboard | 1 | Automatic board finding and orientation; corners can be adjusted by hand |
| Automatically detect physical moves | 1 | Done |
| Play against a computer | 1 | Stockfish, 10 levels |
| Announce opponent moves aloud | 1 | Done |
| Validate legal moves | 1 | Done |
| Automatically record games in PGN | 1 | Done |
| Two people over the board (app records) | 1+ | Done |
| DGT-style results (kings in the centre) and auto new game | 1+ | Done |
| Play online against another KnightVision player | 2 | Done (game code, through the relay) |
| Play online through Lichess | 2 | |
| Chess.com integration | 2 | Subject to API access |
| Game analysis and coaching | 3 | |
| Save profiles for different chess sets | 3 | Calibration is already remembered per device |

## Licence

KnightVision is licensed under the GNU General Public License v3.0 (see
`LICENSE`). Bundled libraries keep their own licences, with the licence
files alongside them: `vendor/stockfish` is GPL-3.0 and `vendor/chessjs` is
BSD-2-Clause.

The logo with the knight is `icons/logo.svg` (home screen and app icons);
the plain board-and-camera `icons/icon.svg` is used where it's tiny (browser
tab, top bar). `tools/make_icons.py` renders the PNG app icons from the logo.
