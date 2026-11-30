// App shell: screens, buttons, and the frame loop that connects the camera,
// the vision code and the game.

import { Chess } from '../vendor/chessjs/chess.js';
import { APP_NAME, VISION, MATCH } from './config.js';
import { Engine, LEVELS } from './engine.js';
import { Speaker } from './speech.js';
import { Game } from './game.js';
import { settings as settingsStore, calibration as calStore, currentGame, gameArchive } from './storage.js';
import { CameraSource } from './sources/camera.js';
import { SimulatedBoard } from './sources/simulator.js';
import { SquareSampler } from './vision/sampler.js';
import { BoardTracker } from './vision/tracker.js';
import { detectOrientation } from './vision/orientation.js';
import { cellsToSquares, isConvexQuad, minSideLength, orderCorners } from './vision/geometry.js';
import { moveKey } from './vision/matcher.js';
import { Viewport } from './ui/viewport.js';
import { BoardView } from './ui/boardView.js';

const $ = (id) => document.getElementById(id);
const SIDE_NAME = ['at the bottom', 'on the left', 'at the top', 'on the right'];

const app = {
  settings: settingsStore.load(),
  engine: new Engine(),
  speaker: new Speaker(),
  sampler: new SquareSampler({ samplesPerSide: VISION.samplesPerSide, inset: VISION.sampleInset }),
  tracker: new BoardTracker(VISION),
  source: null,
  game: null,
  screen: 'home',
  rotation: 0,
  manualRotation: false,
  resuming: null,
  recalibrating: false,
  lastOrientAt: 0,
  loop: null,
  debug: false,
  live: null,
  motion: 0,
  enterMode: false,
  selected: null,
  targets: [],
  askTimer: null,
  handling: false,
  resyncOnSettle: false,
  wakeLock: null,
};

const viewport = new Viewport(document.createElement('div'));
const gameBoard = new BoardView($('game-board'), { onSquareTap: onBoardTap });
const calBoard = new BoardView($('cal-board'));

// ================================================================== screens

function show(screen) {
  app.screen = screen;
  for (const s of ['home', 'calibrate', 'game']) $(`screen-${s}`).hidden = s !== screen;
  $('btn-home').hidden = screen === 'home';
  window.scrollTo(0, 0);
}

$('btn-home').addEventListener('click', goHome);

function goHome() {
  stopLoop();
  app.source?.stop();
  app.source = null;
  keepAwake(false);
  app.recalibrating = false;
  refreshHome();
  show('home');
}

// ===================================================================== home

function refreshHome() {
  const s = app.settings;
  document.querySelectorAll('.segmented [data-color]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.color === s.playAs));
  });
  $('opt-level').value = s.level + 1;
  $('level-out').textContent = `${s.level + 1} · ${LEVELS[s.level].label}`;
  $('opt-announce-own').checked = s.announceOwnMoves;
  const saved = currentGame.load();
  $('btn-resume').hidden = !saved;
  if (saved) {
    const n = new Chess();
    try {
      n.loadPgn(saved.pgn);
    } catch {
      /* ignore */
    }
    $('btn-resume').textContent = `Resume game (move ${Math.floor(n.history().length / 2) + 1})`;
  }
  renderGamesList();
}

function saveSettings() {
  settingsStore.save(app.settings);
  refreshHome();
}

document.querySelectorAll('.segmented [data-color]').forEach((b) =>
  b.addEventListener('click', () => {
    app.settings.playAs = b.dataset.color;
    saveSettings();
  }),
);
$('opt-level').addEventListener('input', (e) => {
  app.settings.level = Number(e.target.value) - 1;
  saveSettings();
});
$('opt-announce-own').addEventListener('change', (e) => {
  app.settings.announceOwnMoves = e.target.checked;
  saveSettings();
});
$('btn-start-camera').addEventListener('click', () => startSetup('camera', null));
$('btn-start-sim').addEventListener('click', () => startSetup('simulator', null));
$('btn-resume').addEventListener('click', () => {
  const saved = currentGame.load();
  if (saved) startSetup(saved.source || 'camera', saved);
});

function renderGamesList() {
  const games = gameArchive.list();
  const list = $('games-list');
  list.textContent = '';
  $('games-empty').hidden = games.length > 0;
  for (const g of games) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    const date = new Date(g.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    btn.innerHTML = `<span><span class="names"></span><br><span class="muted small"></span></span><span class="result"></span>`;
    btn.querySelector('.names').textContent = `${g.white} vs ${g.black}`;
    btn.querySelector('.muted').textContent = `${date} · ${g.moves} plies · ${g.reason}`;
    btn.querySelector('.result').textContent = g.result;
    btn.addEventListener('click', () => openPgn({ title: `${g.white} vs ${g.black}`, reason: `${date} · ${g.result}`, pgn: g.pgn, id: g.id }));
    li.appendChild(btn);
    list.appendChild(li);
  }
}

// ================================================================== sources

async function useSource(kind) {
  if (app.source?.kind === kind) return;
  app.source?.stop();
  app.source = kind === 'simulator' ? new SimulatedBoard() : new CameraSource();
  await app.source.start();
  viewport.setSource(app.source);
  if (kind === 'simulator') {
    app.source.addEventListener('status', (e) => {
      $('sim-status').textContent = `Simulator: ${e.detail.text}`;
    });
  }
  $('sim-status').hidden = kind !== 'simulator';
  $('sim-status').textContent = 'Simulator: tap a piece, then tap where it goes. Tap off the board to remove a piece.';
}

async function startSetup(kind, resume) {
  app.speaker.unlock();
  $('home-error').hidden = true;
  try {
    await useSource(kind);
  } catch (err) {
    console.error(err);
    const denied = err?.name === 'NotAllowedError';
    $('home-error').textContent = denied
      ? 'Camera access was blocked. Allow camera access for this site in your browser settings, then try again.'
      : `Couldn't start the camera: ${err?.message || err}`;
    $('home-error').hidden = false;
    return;
  }
  app.resuming = resume;
  app.recalibrating = false;
  app.settings.lastSource = kind;
  settingsStore.save(app.settings);
  if (kind === 'simulator' && resume) {
    const c = new Chess();
    c.loadPgn(resume.pgn);
    app.source.setPosition(c.fen());
  }
  enterCalibration();
}

// =============================================================== calibration

function enterCalibration() {
  show('calibrate');
  viewport.attach($('cal-view-slot'));
  viewport.setMode('calibrate');
  // Safari can leave a video paused if it started before being on screen.
  if (app.source.kind === 'camera') app.source.video.play().catch(() => {});
  const kind = app.source.kind;
  const saved = calStore.load(kind);
  const w = app.source.width;
  const h = app.source.height;
  const corners = saved
    ? saved.corners.map(([x, y]) => [x * w, y * h])
    : [[0.2 * w, 0.15 * h], [0.8 * w, 0.15 * h], [0.85 * w, 0.85 * h], [0.15 * w, 0.85 * h]];
  const midGame = !!app.resuming || app.recalibrating;
  if (app.recalibrating) {
    // keep current rotation
  } else {
    app.rotation = saved?.rotation ?? 0;
  }
  app.manualRotation = midGame;
  applyCorners(corners);
  $('btn-cal-snap').hidden = kind !== 'simulator';
  $('btn-cal-done').textContent = midGame ? 'Continue game' : 'Start game';
  $('cal-board').hidden = !midGame;
  if (midGame) {
    const fen = app.recalibrating ? app.game.chess.fen() : fenOf(app.resuming.pgn);
    const color = app.recalibrating ? app.game.playerColor : app.resuming.playerColor;
    calBoard.setOrientation(color);
    calBoard.render({ fen });
    $('cal-instructions').textContent =
      'Check the corner markers sit on the corners of the 8×8 squares, and that the pieces match the board below.';
    setCalStatus(`White's side is marked with the white line (${SIDE_NAME[app.rotation]}). Use Rotate if it's wrong.`);
  } else {
    $('cal-instructions').textContent =
      'Set up the pieces in the starting position. Drag the four markers onto the corners of the 8×8 squares (not the border).';
    setCalStatus('Looking for the starting position…');
  }
  startLoop();
}

function fenOf(pgn) {
  const c = new Chess();
  c.loadPgn(pgn);
  return c.fen();
}

function applyCorners(corners) {
  const ordered = orderCorners(corners);
  viewport.setCorners(ordered);
  viewport.rotation = app.rotation;
  app.sampler.setCorners(ordered, app.source.width, app.source.height);
  app.tracker.prevMeans = null;
  app.lastOrientAt = 0;
}

viewport.onCornersChanged = (corners) => {
  applyCorners(corners);
  if (!app.resuming && !app.recalibrating) app.manualRotation = false;
};

function setCalStatus(text, tone = '') {
  const el = $('cal-status');
  el.textContent = text;
  el.className = `status-line ${tone}`;
}

function calibrationTick(features) {
  const corners = viewport.corners;
  if (!isConvexQuad(corners) || minSideLength(corners) < 60) {
    setCalStatus('The markers need to form a four-sided shape around the board.', 'warn');
    return;
  }
  if (app.manualRotation) return;
  const now = performance.now();
  if (now - app.lastOrientAt < 500 || !app.tracker.isQuiet) return;
  app.lastOrientAt = now;
  const o = detectOrientation(features, app.sampler.perCell);
  app.rotation = o.rotation;
  viewport.rotation = o.rotation;
  if (o.looksLikeStart) {
    setCalStatus(`Starting position found. White is ${SIDE_NAME[o.rotation]} (white line). Use Rotate if that's wrong.`, 'ok');
  } else {
    setCalStatus(
      "Can't see a clear starting position yet. Check the markers are on the board's corners, the lighting is even, and all 32 pieces are set up.",
      'warn',
    );
  }
}

$('btn-cal-rotate').addEventListener('click', () => {
  app.rotation = (app.rotation + 1) % 4;
  viewport.rotation = app.rotation;
  app.manualRotation = true;
  setCalStatus(`White is now ${SIDE_NAME[app.rotation]} (white line).`, 'ok');
});

$('btn-cal-snap').addEventListener('click', () => {
  if (app.source?.trueCorners) {
    applyCorners(app.source.trueCorners());
    if (!app.resuming && !app.recalibrating) app.manualRotation = false;
  }
});

$('btn-cal-done').addEventListener('click', finishCalibration);

async function finishCalibration() {
  const corners = viewport.corners;
  if (!isConvexQuad(corners) || minSideLength(corners) < 60) {
    setCalStatus('Drag the markers onto the four corners of the board first.', 'warn');
    return;
  }
  // Wait (briefly) for a still frame to use as the starting reference.
  for (let i = 0; i < 20 && !app.tracker.isQuiet; i++) await new Promise((r) => setTimeout(r, 150));
  if (!app.tracker.latest) return;
  const w = app.source.width;
  const h = app.source.height;
  calStore.save(app.source.kind, { corners: corners.map(([x, y]) => [x / w, y / h]), rotation: app.rotation });
  app.tracker.setReference(app.tracker.latest);

  if (app.recalibrating) {
    app.recalibrating = false;
    enterGame();
    return;
  }
  ensureGame();
  if (app.resuming) {
    const ok = app.game.resume(app.resuming, { announceOwnMoves: app.settings.announceOwnMoves });
    app.resuming = null;
    if (!ok) {
      setCalStatus("That saved game couldn't be loaded.", 'warn');
      return;
    }
  } else {
    let color = app.settings.playAs;
    if (color === 'random') color = Math.random() < 0.5 ? 'w' : 'b';
    app.speaker.say(`New game. You play ${color === 'w' ? 'white' : 'black'}.`);
    app.game.start({ playerColor: color, level: app.settings.level, announceOwnMoves: app.settings.announceOwnMoves });
  }
  enterGame();
}

// ===================================================================== game

function ensureGame() {
  if (app.game) {
    app.game.meta = { source: app.source.kind };
    return;
  }
  app.game = new Game({ engine: app.engine, speaker: app.speaker });
  app.game.addEventListener('update', () => {
    renderGame();
    if (app.game.watching) app.tracker.requestEvaluation();
  });
  app.game.addEventListener('status', (e) => setStatus(e.detail.text, e.detail.tone));
  app.game.addEventListener('promotion', () => pickPromotion().then((p) => app.game.choosePromotion(p)));
  app.game.meta = { source: app.source.kind };
  app.game.addEventListener('over', (e) => {
    keepAwake(false);
    renderGamesList();
    openPgn({ title: 'Game over', reason: `${e.detail.reason} (${e.detail.result})`, pgn: e.detail.pgn });
  });
}

function enterGame() {
  show('game');
  viewport.attach($('game-view-slot'));
  viewport.setMode('game');
  viewport.rotation = app.rotation;
  gameBoard.setOrientation(app.game.playerColor);
  setEnterMode(false);
  renderGame();
  keepAwake(true);
  startLoop();
}

function setStatus(text, tone = 'info') {
  const el = $('status');
  el.textContent = text;
  el.className = `status ${tone}`;
}

function renderGame() {
  const g = app.game;
  if (!g) return;
  const s = g.snapshot();
  gameBoard.render({
    fen: s.fen,
    lastMove: s.history.at(-1),
    pending: s.pending,
    selected: app.selected,
    targets: app.targets,
    interactive: app.enterMode,
  });
  const list = $('move-list');
  list.textContent = '';
  for (let i = 0; i < s.history.length; i += 2) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="ply"></span><span class="ply"></span>`;
    li.children[0].textContent = s.history[i].san;
    if (s.history[i + 1]) li.children[1].textContent = s.history[i + 1].san;
    list.appendChild(li);
  }
  list.scrollTop = list.scrollHeight;
  $('sync-banner').hidden = s.phase !== 'sync';
  $('execute-banner').hidden = s.phase !== 'execute';
  if (s.phase !== 'human' && s.phase !== 'execute') hideCandidates();
  $('btn-undo').disabled = s.phase === 'over' || (!s.history.length && !s.pending);
  $('btn-resign').disabled = s.phase === 'over';
}

// What the camera saw ------------------------------------------------------

app.tracker.addEventListener('frame', (e) => {
  app.motion = e.detail.motion;
  if (e.detail.live) app.live = e.detail.live;
});

app.tracker.addEventListener('motion', () => {
  clearTimeout(app.askTimer);
  hideCandidates();
});

app.tracker.addEventListener('settled', (e) => handleSettled(e.detail));

/**
 * The board on screen was changed by hand (manual entry, picking a candidate,
 * undo). Use the next still camera frame as the new reference, so a hand
 * that's still over the board doesn't end up baked into it.
 */
function requestResync() {
  app.resyncOnSettle = true;
  app.tracker.requestEvaluation();
}

async function handleSettled(detail) {
  if (app.screen !== 'game' || !app.game || app.handling || !detail) return;
  if (app.resyncOnSettle) {
    app.resyncOnSettle = false;
    app.tracker.setReference(detail.features);
    return;
  }
  app.handling = true;
  try {
    const change = cellsToSquares(detail.change, app.rotation);
    const res = await app.game.onBoardSettled({ change, maxZ: detail.max, changedCount: detail.changedCount });
    if (res.accepted) {
      app.tracker.setReference(detail.features);
      hideCandidates();
    } else if (res.status === 'none') {
      // Nothing moved: quietly follow slow lighting changes.
      if (detail.max < VISION.loMin) app.tracker.setReference(detail.features);
    } else if (res.status === 'uncertain') {
      clearTimeout(app.askTimer);
      app.askTimer = setTimeout(() => showCandidates(res.candidates), MATCH.askAfterMs);
    }
  } finally {
    app.handling = false;
  }
}

function showCandidates(candidates) {
  const g = app.game;
  if (!g || !g.watching || !app.tracker.isQuiet) return;
  let list = candidates;
  if (g.phase === 'execute') list = list.filter((c) => moveKey(c.options[0][0]) === moveKey(g.pending));
  if (!list.length) return;
  const box = $('candidate-buttons');
  box.textContent = '';
  for (const c of list.slice(0, 3)) {
    const b = document.createElement('button');
    b.type = 'button';
    const moves = c.options[0];
    b.textContent = moves.map((m) => (c.options.length > 1 ? `${m.from}→${m.to} (promotion)` : m.san)).join(', then ');
    b.addEventListener('click', async () => {
      hideCandidates();
      const ok = await g.playCandidate(c);
      if (ok) requestResync();
    });
    box.appendChild(b);
  }
  const none = document.createElement('button');
  none.type = 'button';
  none.textContent = 'None of these';
  none.addEventListener('click', () => {
    hideCandidates();
    setStatus('Put the pieces back to match the screen and try again, or use Enter move.', 'warn');
  });
  box.appendChild(none);
  $('candidates').hidden = false;
  app.speaker.say("I'm not sure which move that was.");
}

function hideCandidates() {
  $('candidates').hidden = true;
}

// Toolbar --------------------------------------------------------------------

$('btn-repeat').addEventListener('click', () => app.game?.repeatAnnouncement());

$('btn-undo').addEventListener('click', () => {
  setEnterMode(false);
  app.game?.undo();
});

$('btn-sync-done').addEventListener('click', () => {
  requestResync();
  app.game?.finishSync();
});

$('btn-execute-done').addEventListener('click', () => {
  const p = app.game?.pending;
  if (p && app.game.manualMove(p.from, p.to)) requestResync();
});

$('btn-recal').addEventListener('click', () => {
  if (!app.game) return;
  setEnterMode(false);
  app.recalibrating = true;
  enterCalibration();
});

$('btn-debug').addEventListener('click', () => {
  app.debug = !app.debug;
  app.tracker.computeLive = app.debug;
  $('btn-debug').setAttribute('aria-pressed', String(app.debug));
});

$('btn-resign').addEventListener('click', () => {
  if (app.game && app.game.phase !== 'over' && confirm('Resign this game?')) app.game.resign();
});

$('btn-enter').addEventListener('click', () => setEnterMode(!app.enterMode));

function setEnterMode(on) {
  app.enterMode = on;
  app.selected = null;
  app.targets = [];
  $('btn-enter').setAttribute('aria-pressed', String(on));
  if (on) setStatus('Tap the piece that moved, then where it went.', 'action');
  renderGame();
}

async function onBoardTap(sq) {
  const g = app.game;
  if (!app.enterMode || !g || (g.phase !== 'human' && g.phase !== 'execute')) return;
  if (!app.selected) {
    const moves = g.chess.moves({ square: sq, verbose: true });
    if (!moves.length) return;
    if (g.phase === 'execute' && sq !== g.pending.from) return;
    app.selected = sq;
    app.targets = [...new Set(moves.map((m) => m.to))];
    renderGame();
    return;
  }
  const from = app.selected;
  if (sq === from || !app.targets.includes(sq)) {
    app.selected = null;
    app.targets = [];
    renderGame();
    return;
  }
  const isPromo = g.chess.moves({ square: from, verbose: true }).some((m) => m.to === sq && m.promotion);
  const promotion = isPromo && g.phase === 'human' ? await pickPromotion() : undefined;
  if (g.manualMove(from, sq, promotion)) {
    requestResync();
    setEnterMode(false);
  }
}

// Dialogs ----------------------------------------------------------------------

function pickPromotion() {
  const dlg = $('dlg-promo');
  return new Promise((resolve) => {
    const done = (piece) => {
      dlg.querySelectorAll('button').forEach((b) => (b.onclick = null));
      dlg.oncancel = null;
      if (dlg.open) dlg.close();
      resolve(piece);
    };
    dlg.querySelectorAll('button').forEach((b) => (b.onclick = () => done(b.dataset.piece)));
    dlg.oncancel = (e) => {
      e.preventDefault();
      done('q');
    };
    dlg.showModal();
  });
}

let pgnShown = null;

function openPgn({ title, reason, pgn, id = null }) {
  pgnShown = { title, pgn, id };
  $('pgn-title').textContent = title;
  $('pgn-reason').textContent = reason || '';
  $('pgn-text').value = pgn;
  $('btn-pgn-share').hidden = !navigator.share;
  $('btn-pgn-delete').hidden = !id;
  $('dlg-pgn').showModal();
}

$('btn-pgn-close').addEventListener('click', () => $('dlg-pgn').close());

$('btn-pgn-copy').addEventListener('click', async () => {
  const text = $('pgn-text').value;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    $('pgn-text').select();
    document.execCommand('copy');
  }
  $('btn-pgn-copy').textContent = 'Copied';
  setTimeout(() => ($('btn-pgn-copy').textContent = 'Copy'), 1500);
});

$('btn-pgn-share').addEventListener('click', () => {
  navigator.share?.({ title: `${APP_NAME} game`, text: pgnShown.pgn }).catch(() => {});
});

$('btn-pgn-download').addEventListener('click', () => {
  const blob = new Blob([pgnShown.pgn + '\n'], { type: 'application/x-chess-pgn' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${APP_NAME.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.pgn`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

$('btn-pgn-delete').addEventListener('click', () => {
  if (!pgnShown?.id || !confirm('Delete this saved game? This cannot be undone.')) return;
  gameArchive.remove(pgnShown.id);
  renderGamesList();
  $('dlg-pgn').close();
});

// ================================================================ frame loop

function startLoop() {
  if (app.loop) return;
  app.loop = setInterval(tick, VISION.intervalMs);
}

function stopLoop() {
  clearInterval(app.loop);
  app.loop = null;
}

function tick() {
  if (document.hidden || !app.source) return;
  const img = app.source.grab();
  if (!img) return;
  if (app.source.sizeChanged) {
    app.source.sizeChanged = false;
    viewport.layout();
    if (app.game && app.screen === 'game') {
      app.recalibrating = true;
      enterCalibration();
      setCalStatus('The camera view changed (did the phone rotate?). Check the corners, then continue.', 'warn');
    }
    return;
  }
  const features = app.sampler.sample(img);
  if (features) {
    app.tracker.push(features);
    if (app.screen === 'calibrate') calibrationTick(features);
  }
  if (app.screen === 'calibrate') {
    viewport.draw({ labels: true });
  } else if (app.screen === 'game') {
    const p = app.game?.pending;
    viewport.draw({
      change: app.debug ? app.live?.change : null,
      arrow: p ? { from: p.from, to: p.to } : null,
      motion: app.debug ? app.motion : null,
    });
  }
}

// ============================================================ phone helpers

async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) {
      if (!app.wakeLock) {
        app.wakeLock = await navigator.wakeLock.request('screen');
        app.wakeLock.addEventListener('release', () => (app.wakeLock = null));
      }
    } else if (!on && app.wakeLock) {
      await app.wakeLock.release();
      app.wakeLock = null;
    }
  } catch {
    /* not supported or not allowed right now */
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (app.screen === 'game') keepAwake(true);
  if (app.source?.kind === 'camera' && app.source.video.paused) app.source.video.play().catch(() => {});
});

// ==================================================================== start

app.engine.init().then((ok) => {
  const pill = $('engine-status');
  pill.textContent = ok ? 'Stockfish ready' : 'Basic engine';
  pill.title = ok ? 'Stockfish 19 (lite) is running on this device.' : 'Stockfish could not load; using a very simple built-in player.';
  pill.className = `pill ${ok ? 'ok' : 'warn'}`;
});

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

refreshHome();
show('home');

// Handy for debugging from the browser console.
window.chesscam = app;
