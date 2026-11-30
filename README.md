# ChessCam

Play on a real chessboard, against the computer or another person. A phone
on a small tripod watches the board, works out each move, announces the
computer's replies out loud, and records the game as PGN.

It is a web app (no app store, no server). It runs entirely in the phone's
browser: camera, move detection, the Stockfish engine and speech all run on
the device, and nothing is uploaded. It's hosted for free on GitHub Pages.

> Working name. Rename by changing `APP_NAME` in `src/config.js`, the
> `<title>` in `index.html` and the names in `manifest.webmanifest`.

## Using it

1. Open the site in **Safari** on iPhone (or Chrome on Android). Optional:
   *Share → Add to Home Screen* for a full-screen app.
2. Put the phone on a tripod **beside** the board, high enough to see all
   64 squares. Higher and more overhead is better; it copes down to about
   30° above the table.
3. Choose an opponent: the **Computer** (pick your colour and its strength)
   or **Another person** (optional names for the game record).
4. Set up the pieces and tap **Set up the camera**. The app finds the
   board by itself and works out which side White is on. If the grid
   doesn't line up, tap **Find board** again or drag the four markers onto
   the corners of the playing area; tap **Rotate** if White's side is wrong.
5. Play. Make a move on the board and take your hand away; the app reads
   it. Against the computer, it says its move out loud and shows an arrow;
   make that move on the board for it. Between two people it just watches,
   checks each move is legal, and can read each move aloud.
6. Finished games are saved on the phone and can be copied, shared or
   downloaded as `.pgn`.

If the app can't tell which move was played, it offers the likely options
to tap. **Enter move** lets you tap a move in on the screen, **Undo** takes
back your last move, and **Debug view** shows which squares the camera
thinks changed.

No board handy? **Try the simulator** on the home screen draws a board in
perspective that you can play on with the mouse.

## How it works

It doesn't try to recognise what each piece looks like. It knows the
starting position, and after that only needs to notice *which squares
changed*:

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
   "settled".
4. **Measure change.** The settled board is compared with the last accepted
   position, square by square, with compensation for the camera's
   auto-exposure and a little wobble.
5. **Match a legal move.** Every legal move predicts exactly which squares
   should change (castling: four squares, en passant: three). The move
   whose prediction best fits what changed wins, as long as it fits well
   and clearly beats the alternatives. Otherwise the app asks. Between two
   people it also considers pairs of moves, in case the second player moved
   before the board went still.

Moves are validated with [chess.js](https://github.com/jhlywa/chess.js),
the computer is [Stockfish 19](https://github.com/nmrugg/stockfish.js)
(single-threaded "lite" WebAssembly build, about 1.9 MB) at ten strength
levels, and speech uses the browser's built-in voices.

## Project layout

```
index.html, styles.css     the page
src/main.js                screens, buttons, frame loop
src/game.js                turns, engine, PGN, game over
src/engine.js              Stockfish in a Web Worker (+ tiny fallback player)
src/speech.js              moves to words, text-to-speech
src/storage.js             settings, calibration, saved games (localStorage)
src/sources/camera.js      phone camera
src/sources/simulator.js   pretend camera for testing without a board
src/vision/                board finding, geometry, sampling, change detection, move matching
src/ui/                    camera overlay and the on-screen board
vendor/                    chess.js and Stockfish, unmodified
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

Then open <http://localhost:8000> for the app (use the simulator) or
<http://localhost:8000/tests/> for the tests. The tests include end-to-end
runs where the simulator renders full games from several camera angles,
with noise, hands and exposure changes, and the real vision code has to
read every move from the pixels.

The camera needs HTTPS, so to try it on a phone, push to `main` and use the
GitHub Pages site.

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
| Play online through Lichess | 2 | |
| Chess.com integration | 2 | Subject to API access |
| Game analysis and coaching | 3 | |
| Save profiles for different chess sets | 3 | Calibration is already remembered per device |

## Licence

ChessCam is licensed under the GNU General Public License v3.0 (see
`LICENSE`). Bundled libraries keep their own licences, with the licence
files alongside them: `vendor/stockfish` is GPL-3.0 and `vendor/chessjs` is
BSD-2-Clause.
