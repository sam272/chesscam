// App shell: screens, buttons, and the frame loop that connects the camera,
// the vision code and the game.

import { Chess } from '../vendor/chessjs/chess.js';
import { APP_NAME, VISION, MATCH, MODEL, SHARING, ONLINE } from './config.js';
import { Engine, LEVELS } from './engine.js';
import { Speaker, voiceLabel, inVoiceLang } from './speech.js';
import { Game, lichessAnalysisUrl } from './game.js';
import { TuningRecorder } from './tuning.js';
import { settings as settingsStore, calibration as calStore, currentGame, gameArchive } from './storage.js';
import { CameraSource } from './sources/camera.js';
import { SimulatedBoard } from './sources/simulator.js';
import { SquareSampler } from './vision/sampler.js';
import { BoardTracker } from './vision/tracker.js';
import { detectOrientation, boardFitScore, matchPosition } from './vision/orientation.js';
import { cellMapForRotation, cellsToSquares, isConvexQuad, minSideLength, orderCorners, spillMap } from './vision/geometry.js';
import { moveKey, placementFromFen } from './vision/matcher.js';
import { BoardSearch } from './vision/boardFinder.js';
import { Viewport } from './ui/viewport.js';
import { BoardView } from './ui/boardView.js';
import { SquareModel } from './vision/squareModel.js';
import { captureBoard } from './vision/boardPhoto.js';
import { checkPosition, describeCheck } from './vision/boardFit.js';
import { RoomLink, relayTransport, createRoom, joinRoom, normalCode, showCode, joinLink, codeFromHash } from './online.js';

const $ = (id) => document.getElementById(id);
const SIDE_NAME = ['at the bottom', 'on the left', 'at the top', 'on the right'];
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const app = {
  settings: settingsStore.load(),
  engine: new Engine(),
  speaker: null, // set below, once settings are loaded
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
  // Shade the squares the camera thinks changed: for development, with
  // ?debug in the address.
  debug: new URLSearchParams(location.search).has('debug'),
  live: null,
  motion: 0,
  enterMode: false,
  selected: null,
  targets: [],
  candidates: null, // the "which move was that?" choices on screen: { key, fen }
  lastPanelTap: 0,
  handling: false,
  resyncOnSettle: false,
  lastImage: null,
  autoFind: null, // board search in progress: { manual, at, search }
  cornerNote: '', // extra advice shown with the calibration status
  wakeLock: null,
  model: new SquareModel(), // the square classifier; loads when a camera game starts
  online: null, // an online game being set up: { code, seat, color, names, host }
  room: null, // the online game's connection (online.js RoomLink)
  roomGone: '', // why the online game can't be reached any more
  lastPhoto: null, // the board photo the last move was read from
  looks: [], // what the camera made of its last few still boards (see noteLook)
};

app.speaker = new Speaker({ voiceURI: app.settings.voiceURI });
const viewport = new Viewport(document.createElement('div'));
const gameBoard = new BoardView($('game-board'), { onSquareTap: onBoardTap });
const calBoard = new BoardView($('cal-board'));

// ================================================================== screens

function show(screen) {
  app.screen = screen;
  for (const s of ['home', 'calibrate', 'game']) $(`screen-${s}`).hidden = s !== screen;
  $('btn-home').hidden = screen === 'home';
  document.body.classList.toggle('home', screen === 'home');
  window.scrollTo(0, 0);
}

$('btn-home').addEventListener('click', goHome);

function goHome() {
  closeRoom();
  app.online = null;
  stopLoop();
  hideSelfCheck();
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
  const person = s.opponent === 'person';
  document.body.classList.toggle('mode-person', person);
  document.body.classList.toggle('mode-online', s.opponent === 'online');
  $('btn-start-camera').textContent = s.opponent === 'online' ? 'Start an online game' : 'Set up the camera';
  if (document.activeElement !== $('opt-my-name')) $('opt-my-name').value = s.myName;
  document.querySelectorAll('.segmented [data-opponent]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.opponent === s.opponent));
  });
  $('lbl-announce').textContent = person ? 'Read each move aloud' : 'Read my moves back to me';
  if (document.activeElement !== $('opt-white-name')) $('opt-white-name').value = s.whiteName;
  if (document.activeElement !== $('opt-black-name')) $('opt-black-name').value = s.blackName;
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
    $('btn-resume').textContent = `Resume ${saved.opponent === 'online' ? 'online ' : ''}game (move ${Math.floor(n.history().length / 2) + 1})`;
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
document.querySelectorAll('.segmented [data-opponent]').forEach((b) =>
  b.addEventListener('click', () => {
    app.settings.opponent = b.dataset.opponent;
    saveSettings();
  }),
);
for (const [id, key] of [['opt-white-name', 'whiteName'], ['opt-black-name', 'blackName'], ['opt-my-name', 'myName']]) {
  $(id).addEventListener('input', (e) => {
    app.settings[key] = e.target.value;
    settingsStore.save(app.settings);
  });
}
$('opt-level').addEventListener('input', (e) => {
  app.settings.level = Number(e.target.value) - 1;
  saveSettings();
});
$('opt-announce-own').addEventListener('change', (e) => {
  app.settings.announceOwnMoves = e.target.checked;
  saveSettings();
});

/** The voice picker: British voices first, best first; the tip shows when the voice in use is a plain one and no better British one is there. */
function refreshVoices() {
  const sel = $('opt-voice');
  const voices = app.speaker.voices;
  sel.textContent = '';
  for (const v of voices) sel.add(new Option(voiceLabel(v), v.voiceURI));
  sel.value = app.speaker.voice?.voiceURI || '';
  // (An older cached page has no Settings section: hide the field itself.)
  ($('voice-settings') || sel.closest('.voice-field')).hidden = !voices.length;
  const natural = (v) => !!v && /premium|enhanced/i.test(`${v.voiceURI} ${v.name}`);
  $('voice-tip').hidden = !voices.length || natural(app.speaker.voice) || voices.some((v) => natural(v) && inVoiceLang(v));
}
app.speaker.addEventListener('voices', refreshVoices);
refreshVoices();
$('opt-voice').addEventListener('change', (e) => {
  app.settings.voiceURI = e.target.value;
  app.speaker.setVoice(e.target.value);
  saveSettings();
  app.speaker.unlock();
  app.speaker.say('Knight, G 1 to F 3.');
});
$('btn-voice-test').addEventListener('click', () => {
  app.speaker.unlock();
  app.speaker.say('Knight, G 1 to F 3. Check.');
});
$('btn-start-camera').addEventListener('click', () => {
  if (app.settings.opponent === 'online') startOnline();
  else startSetup('camera', null);
});
// The simulator is for development: offered only with ?simulator in the
// address.
const SIMULATOR = new URLSearchParams(location.search).has('simulator');
$('btn-start-sim').hidden = !SIMULATOR;
$('btn-start-sim').addEventListener('click', () => startSetup('simulator', null));
$('btn-resume').addEventListener('click', () => {
  const saved = currentGame.load();
  if (!saved) return;
  if (saved.opponent === 'online' && saved.online) openRoom({ code: saved.online.code, seat: saved.online.seat, color: saved.playerColor });
  startSetup(saved.source === 'simulator' && SIMULATOR ? 'simulator' : 'camera', saved);
});

// ============================================================ online games

const relay = relayTransport(ONLINE.relayUrl);

/** Start an online game: get a code from the relay, then set up the camera. */
async function startOnline() {
  app.speaker.unlock(); // (while the tap still counts as one)
  let color = app.settings.playAs;
  if (color === 'random') color = Math.random() < 0.5 ? 'w' : 'b';
  const made = await askRelay($('btn-start-camera'), 'Starting…', () => createRoom(relay, { color, name: app.settings.myName.trim() }));
  if (!made) return;
  app.online = { code: made.code, seat: made.seat, color: made.color, names: made.names, host: true };
  openRoom(app.online);
  startSetup(SIMULATOR ? 'simulator' : 'camera', null); // (?simulator: development)
}

/** Join an online game by its code. */
async function joinOnline() {
  app.speaker.unlock();
  const code = normalCode($('opt-join-code').value);
  if (!code) {
    homeError('Type the 6-character code your opponent sent, like QX7-K2M.');
    return;
  }
  const kind = SIMULATOR ? 'simulator' : 'camera';
  // This phone's own game in progress: pick it up again.
  const saved = currentGame.load();
  if (saved?.opponent === 'online' && saved.online?.code === code) {
    openRoom({ code, seat: saved.online.seat, color: saved.playerColor });
    startSetup(kind, saved);
    return;
  }
  const joined = await askRelay($('btn-join'), 'Joining…', () => joinRoom(relay, code, { name: app.settings.myName.trim() }));
  if (!joined) return;
  app.online = { code, seat: joined.seat, color: joined.color, names: joined.names, host: false };
  openRoom(app.online);
  startSetup(kind, null);
}

$('btn-join').addEventListener('click', joinOnline);
$('opt-join-code').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') joinOnline();
});

/** Ask the relay something, with the button showing it's busy; errors are shown on the home screen. */
async function askRelay(button, busyText, fn) {
  const text = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  $('home-error').hidden = true;
  try {
    return await fn();
  } catch (err) {
    homeError(err.message || String(err));
    return null;
  } finally {
    button.disabled = false;
    button.textContent = text;
  }
}

function homeError(text) {
  $('home-error').textContent = text;
  $('home-error').hidden = false;
}

/** Connect to an online game (while setting up the camera, too: the code and who's joined show there). */
function openRoom(seat) {
  closeRoom();
  app.roomGone = '';
  app.room = new RoomLink(relay, seat);
  app.room.addEventListener('state', renderOnline);
  app.room.addEventListener('connection', renderOnline);
  app.room.addEventListener('gone', (e) => {
    app.roomGone = e.detail.message;
    if (app.screen === 'game') setStatus(e.detail.message, 'warn');
    renderOnline();
  });
  app.room.connect();
}

function closeRoom() {
  app.game?.attachRoom(null);
  app.room?.close();
  app.room = null;
}

/** Send the join link: the share sheet where there is one, else copy it. */
async function shareCode(code, button) {
  const url = joinLink(code);
  const text = `Play chess with me on KnightVision, each at our own board. Game code ${showCode(code)}`;
  if (navigator.share) {
    try {
      await navigator.share({ title: 'KnightVision game', text, url });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(`${text}: ${url}`);
    const was = button.textContent;
    button.textContent = 'Link copied';
    setTimeout(() => (button.textContent = was), 2000);
  } catch {
    window.prompt('Send your opponent this link:', url);
  }
}

/** The online game shown on this screen, if any: { code, color }. */
function onlineShown() {
  const g = app.game;
  if (app.screen === 'game') return g?.isOnline && g.phase !== 'over' ? { code: g.online.code, color: g.playerColor } : null;
  if (app.screen !== 'calibrate') return null;
  if (app.online) return app.online;
  if (app.resuming?.opponent === 'online' && app.resuming.online) return { code: app.resuming.online.code, color: app.resuming.playerColor };
  if (app.recalibrating && g?.isOnline) return { code: g.online.code, color: g.playerColor };
  return null;
}

/** The online game's code, players and connection, on the setup and game screens. */
function renderOnline() {
  const g = app.game;
  const info = onlineShown();
  const inGame = !!info && app.screen === 'game';
  $('online-banner').hidden = !inGame;
  $('cal-online').hidden = !info || inGame;
  $('offer-banner').hidden = true;
  if (!info) return;
  const st = app.room?.state;
  const them = info.color === 'w' ? 'b' : 'w';
  const side = info.color === 'w' ? 'White' : 'Black';
  const name = st?.names?.[them];
  let text;
  if (app.roomGone) text = app.roomGone;
  else if (!st) text = `Online game ${showCode(info.code)}. Connecting…`;
  else if (!st.joined[them]) text = `Online game ${showCode(info.code)}: you play ${side}. Send your opponent the code.`;
  else if (!app.room.connected) text = `You play ${side}${name ? ` against ${name}` : ''}. Not connected: reconnecting…`;
  else text = `You play ${side} against ${name || 'your opponent'}${st.present[them] ? '.' : ', who isn’t connected right now.'}`;
  const share = !!st && !st.joined[them] && !app.roomGone;
  $('online-text').textContent = $('cal-online-text').textContent = text;
  $('btn-online-share').hidden = $('btn-cal-online-share').hidden = !share;
  // An offer waiting for an answer.
  const offer = inGame && st?.offer;
  if (!offer) return;
  const mine = offer.by === info.color;
  const draw = offer.kind === 'draw';
  const last = draw || mine ? null : g.pending?.color === them ? g.pending.san : g.chess.history({ verbose: true }).filter((m) => m.color === them).at(-1)?.san;
  $('offer-text').textContent = mine
    ? draw ? 'Draw offered. Waiting for your opponent’s answer…' : 'Asked your opponent to take back your last move…'
    : draw ? 'Your opponent offers a draw.' : `Your opponent asks to take back their last move${last ? ` (${last})` : ''}.`;
  $('btn-offer-yes').hidden = mine;
  $('btn-offer-yes').textContent = draw ? 'Accept draw' : 'Allow';
  $('btn-offer-no').textContent = mine ? 'Withdraw' : draw ? 'Decline' : 'Don’t allow';
  $('offer-banner').hidden = false;
}

for (const id of ['btn-online-share', 'btn-cal-online-share']) {
  $(id).addEventListener('click', () => {
    const code = app.game?.isOnline && app.screen === 'game' ? app.game.online.code : app.online?.code || app.room?.code;
    if (code) shareCode(code, $(id));
  });
}
$('btn-offer-yes').addEventListener('click', () => app.game?.answerOffer(true));
$('btn-offer-no').addEventListener('click', () => {
  const st = app.room?.state;
  if (st?.offer?.by === app.game?.playerColor) app.game.cancelOffer();
  else app.game?.answerOffer(false);
});

// Opened from a join link (…#join=QX7K2M): online, with the code filled in.
// (Or the link was opened while the app was already on the screen.)
function openedFromLink() {
  const code = codeFromHash();
  if (!code) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (app.screen !== 'home') return;
  app.settings.opponent = 'online';
  settingsStore.save(app.settings);
  $('opt-join-code').value = showCode(code);
  // Joining comes first, above starting a game of their own.
  const join = $('join-section');
  join.classList.add('invited');
  const opponentField = $('lbl-opponent').closest('.field');
  opponentField.after(join);
  $('join-label').textContent = 'You’ve been sent a game. Tap Join, then set up your board and camera.';
  $('btn-join').classList.add('primary');
  join.insertBefore($('opt-my-name').closest('.field'), join.querySelector('.join-row')); // (their name goes with joining too)
  $('or-own').hidden = false;
  refreshHome();
}
window.addEventListener('hashchange', openedFromLink);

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
  // The simulator shows the recommended setup: from the side, about 50° up,
  // with a wooden set.
  app.source = kind === 'simulator' ? new SimulatedBoard({ azimuth: 270, elevation: 50, style: 'wood' }) : new CameraSource();
  // The widest lens, zoomed all the way out, unless the player chose a camera or zoom.
  const chosen = app.settings.cameraChosen;
  await app.source.start(chosen ? { deviceId: app.settings.cameraId, label: app.settings.cameraLabel } : {});
  if (kind === 'camera') {
    if (MODEL.enabled) app.model.load();
    rememberCamera();
    if (app.settings.zoom && app.source.zoomRange) await app.source.setZoom(app.settings.zoom);
    else await app.source.zoomOut();
  }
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
  const { saved, corners } = savedCalibration();
  refreshCameraControls();
  const midGame = !!app.resuming || app.recalibrating;
  if (app.recalibrating) {
    // keep current rotation
  } else {
    app.rotation = saved?.rotation ?? 0;
  }
  // Which way round the board is gets worked out from the pieces: from the
  // starting position, or mid-game from the game's position (the saved
  // rotation can be stale: a different camera or lens, or the phone moved to
  // another side of the board). Rotate overrides it.
  app.manualRotation = false;
  applyCorners(corners);
  app.cornerNote = '';
  startAutoFind({ delay: 700 }); // let the camera's exposure settle first
  $('btn-cal-done').textContent = midGame ? 'Continue game' : 'Start game';
  renderOnline();
  $('cal-board').hidden = !midGame;
  if (midGame) {
    const fen = midGameFen();
    const color = app.recalibrating ? app.game.playerColor : app.resuming.playerColor;
    calBoard.setOrientation(color);
    calBoard.render({ fen });
    $('cal-instructions').textContent =
      'Make sure the pieces match the board below. If the grid doesn’t line up with the squares, tap Find board or drag the four markers onto the corners of the 8×8 squares.';
    setCalStatus('Looking for the board…');
  } else {
    $('cal-instructions').textContent =
      'Set up the pieces in the starting position. If the grid doesn’t line up with the squares, tap Find board or drag the four markers onto the corners of the 8×8 squares (not the border).';
    setCalStatus('Looking for the board…');
  }
  startLoop();
}

/** Calibration is remembered per camera (and separately for the simulator). */
const calibrationKey = () => app.source.calibrationKey || app.source.kind;

/** Saved markers for the current camera, or a default box in the middle. */
function savedCalibration() {
  const saved = calStore.load(calibrationKey());
  const w = app.source.width;
  const h = app.source.height;
  const corners = saved
    ? saved.corners.map(([x, y]) => [x * w, y * h])
    : [[0.2 * w, 0.15 * h], [0.8 * w, 0.15 * h], [0.85 * w, 0.85 * h], [0.15 * w, 0.85 * h]];
  return { saved, corners };
}

function rememberCamera() {
  app.settings.cameraId = app.source.deviceId;
  app.settings.cameraLabel = app.source.label;
  settingsStore.save(app.settings);
}

/** Camera / lens picker and zoom slider, when the phone offers a choice. */
async function refreshCameraControls() {
  const src = app.source;
  if (src?.kind !== 'camera') {
    $('camera-controls').hidden = true;
    return;
  }
  const cams = await src.listCameras().catch(() => []);
  const select = $('opt-camera');
  select.textContent = '';
  for (const c of cams) {
    const option = document.createElement('option');
    option.value = c.deviceId;
    option.textContent = c.name;
    option.selected = c.deviceId === src.deviceId;
    select.appendChild(option);
  }
  const zoom = src.zoomRange;
  $('camera-pick').hidden = cams.length < 2;
  $('zoom-field').hidden = !zoom;
  if (zoom) Object.assign($('opt-zoom'), { min: zoom.min, max: zoom.max, step: zoom.step, value: zoom.value });
  $('camera-controls').hidden = cams.length < 2 && !zoom;
}

$('opt-camera').addEventListener('change', async (e) => {
  setCalStatus('Switching camera…');
  try {
    await app.source.switchTo(e.target.value);
  } catch (err) {
    setCalStatus(`Couldn't switch to that camera: ${err?.message || err}`, 'warn');
    refreshCameraControls();
    return;
  }
  app.settings.cameraChosen = true;
  rememberCamera();
  viewport.layout();
  // A different lens sees the board differently: start from what's saved for
  // it (if anything) and look for the board again.
  const { saved, corners } = savedCalibration();
  if (saved && !app.resuming && !app.recalibrating) app.rotation = saved.rotation;
  applyCorners(corners);
  startAutoFind({ delay: 700 });
  refreshCameraControls();
});

let zoomTimer = null;
$('opt-zoom').addEventListener('input', (e) => {
  const value = Number(e.target.value);
  app.source.setZoom(value);
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => {
    app.settings.zoom = value;
    settingsStore.save(app.settings);
    startAutoFind({ delay: 400 });
  }, 400);
});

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
  app.tracker.resetFrames();
  app.lastOrientAt = 0;
}

viewport.onCornersChanged = (corners) => {
  applyCorners(corners);
  app.autoFind = null; // the player is placing the corners by hand
  app.cornerNote = '';
  if (!app.resuming && !app.recalibrating) app.manualRotation = false;
};

/** The position the board should show while calibrating, or null for a new game. */
function midGameFen() {
  if (app.recalibrating) return app.game.chess.fen();
  return app.resuming ? fenOf(app.resuming.pgn) : null;
}

/** Which grid cells hold a piece, and which hold a white one, for a rotation. */
function positionCells(fen, rotation) {
  const placement = placementFromFen(fen);
  const map = cellMapForRotation(rotation);
  const occupied = new Array(64).fill(false);
  const white = new Array(64).fill(false);
  for (let i = 0; i < 64; i++) {
    if (!placement[i]) continue;
    occupied[map[i]] = true;
    white[map[i]] = placement[i] === placement[i].toUpperCase();
  }
  return { occupied, white };
}

/** Pieces we expect on each grid cell mid-game (for scoring board candidates). */
function occupiedCells(fen, rotation) {
  const placement = placementFromFen(fen);
  const map = cellMapForRotation(rotation);
  const occ = new Array(64).fill(false);
  for (let i = 0; i < 64; i++) if (placement[i]) occ[map[i]] = true;
  return occ;
}

/**
 * Look for the board and move the markers onto it. The search runs over a few
 * consecutive frames (see BoardSearch), one per processed frame.
 */
function startAutoFind({ manual = false, delay = 0 } = {}) {
  const fen = midGameFen();
  const search = new BoardSearch({
    samplesPerSide: VISION.samplesPerSide,
    inset: VISION.sampleInset,
    expectStart: !fen,
    // Mid-game we know the position: try it every way round, unless the
    // player has said which way round the board is.
    occupied: fen && app.manualRotation ? () => occupiedCells(fen, app.rotation) : null,
    position: fen && !app.manualRotation ? (rotation) => positionCells(fen, rotation) : null,
  });
  app.autoFind = { manual, at: performance.now() + delay, search };
  setCalStatus('Looking for the board…');
}

function autoFindStep() {
  if (!app.autoFind || !app.lastImage) return;
  const step = app.autoFind.search.step(app.lastImage);
  if (step.done) finishAutoFind(step.result, step.sure);
}

function finishAutoFind(res, sure) {
  const { manual } = app.autoFind;
  app.autoFind = null;
  const midGame = !!app.resuming || app.recalibrating;
  if (!res) {
    setCalStatus(
      midGame
        ? "Couldn't find the board. Make sure all of it is in view and the pieces match the board below, then tap Find board, or drag the four markers onto the corners of the 8×8 squares."
        : manual
          ? "Couldn't find the board. Make sure all of it is in view and evenly lit, or drag the four markers onto its corners."
          : "Couldn't find the board automatically. Drag the four markers onto the corners of the 8×8 squares, or tap Find board to try again.",
      'warn',
    );
    return;
  }
  if (res.rotation !== null && res.rotation !== undefined && !app.manualRotation) app.rotation = res.rotation;
  applyCorners(res.corners);
  if (!midGame) app.manualRotation = false;
  app.cornerNote = sure ? '' : ' Not completely sure about the board: check the grid lines up with the squares.';
  if (midGame) {
    setCalStatus(`Board found. White is ${SIDE_NAME[app.rotation]} (white line); use Rotate if that's wrong.${app.cornerNote}`, sure ? 'ok' : 'warn');
  } else {
    setCalStatus(`Board found. Checking the starting position…${app.cornerNote}`, sure ? 'ok' : 'warn');
  }
}

function setCalStatus(text, tone = '') {
  const el = $('cal-status');
  el.textContent = text;
  el.className = `status-line ${tone}`;
}

function calibrationTick(features) {
  if (app.autoFind) {
    // Searching: don't comment on the old marker positions meanwhile.
    if (performance.now() >= app.autoFind.at && app.tracker.isQuiet && !viewport.drag) autoFindStep();
    return;
  }
  const corners = viewport.corners;
  if (!isConvexQuad(corners) || minSideLength(corners) < 60) {
    setCalStatus('The markers need to form a four-sided shape around the board.', 'warn');
    return;
  }
  if (app.manualRotation) return;
  const now = performance.now();
  if (now - app.lastOrientAt < 500 || !app.tracker.isQuiet) return;
  app.lastOrientAt = now;
  const fen = midGameFen();
  if (fen) {
    const m = matchPosition(features, app.sampler.perCell, (rotation) => positionCells(fen, rotation));
    app.rotation = m.rotation;
    viewport.rotation = m.rotation;
    if (m.separation > 1.5) {
      setCalStatus(
        `Game position found. White is ${SIDE_NAME[m.rotation]} (white line). Use Rotate if that's wrong.${app.cornerNote}`,
        app.cornerNote ? 'warn' : 'ok',
      );
    } else {
      setCalStatus(
        "Can't see the game's position yet. Check the markers are on the board's corners and the pieces match the board below.",
        'warn',
      );
    }
    return;
  }
  const o = detectOrientation(features, app.sampler.perCell);
  app.rotation = o.rotation;
  viewport.rotation = o.rotation;
  if (o.looksLikeStart) {
    setCalStatus(
      `Starting position found. White is ${SIDE_NAME[o.rotation]} (white line). Use Rotate if that's wrong.${app.cornerNote}`,
      app.cornerNote ? 'warn' : 'ok',
    );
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

$('btn-cal-find').addEventListener('click', () => startAutoFind({ manual: true }));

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
  calStore.save(calibrationKey(), { corners: corners.map(([x, y]) => [x / w, y / h]), rotation: app.rotation });
  setReference(app.tracker.stableFeatures());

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
    if (app.game.isOnline) app.game.attachRoom(app.room);
  } else {
    beginNewGame();
    selfCheck();
  }
  enterGame();
}

/** Start a game with the settings from the home screen. */
function beginNewGame() {
  if (app.online) {
    const online = app.online;
    app.online = null;
    app.speaker.say(`New online game. You play ${online.color === 'w' ? 'white' : 'black'}.`);
    app.game.start({ opponent: 'online', playerColor: online.color, announceOwnMoves: app.settings.announceOwnMoves, online });
    app.game.attachRoom(app.room);
    return;
  }
  if (app.settings.opponent === 'person') {
    app.speaker.say('New game. White to move.');
    app.game.start({
      opponent: 'person',
      whiteName: app.settings.whiteName,
      blackName: app.settings.blackName,
      announceOwnMoves: app.settings.announceOwnMoves,
    });
  } else {
    let color = app.settings.playAs;
    if (color === 'random') color = Math.random() < 0.5 ? 'w' : 'b';
    app.speaker.say(`New game. You play ${color === 'w' ? 'white' : 'black'}.`);
    app.game.start({ playerColor: color, level: app.settings.level, announceOwnMoves: app.settings.announceOwnMoves });
  }
}

/**
 * Next game on the same board and calibration, after one has finished. Like a
 * DGT board, this happens by itself when the starting position is set up.
 */
async function startNextGame() {
  if ($('dlg-pgn').open) $('dlg-pgn').close();
  for (let i = 0; i < 20 && !app.tracker.isQuiet; i++) await new Promise((r) => setTimeout(r, 150));
  if (!app.tracker.latest || !app.game || app.game.phase !== 'over') return;
  setReference(app.tracker.stableFeatures());
  beginNewGame();
  selfCheck();
  gameBoard.setOrientation(app.game.playerColor);
  setEnterMode(false);
  renderGame();
  keepAwake(true);
}

/** After a game: does the board now look like the starting position again? */
function looksLikeNewGame(features) {
  const perCell = app.sampler.perCell;
  const start = boardFitScore(features, perCell, { occupied: occupiedCells(START_FEN, app.rotation) });
  const final = boardFitScore(features, perCell, { occupied: occupiedCells(app.game.chess.fen(), app.rotation) });
  return start.separation > 1.5 && start.separation > final.separation + 1;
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
  app.game.addEventListener('room', renderOnline);
  app.game.addEventListener('promotion', () => pickPromotion().then((p) => app.game.choosePromotion(p)));
  app.game.meta = { source: app.source.kind };
  app.game.addEventListener('over', (e) => {
    keepAwake(false);
    renderGamesList();
    // (Online, the next game is started from the home screen, with a new code.)
    const online = app.game.isOnline;
    openPgn({ title: 'Game over', reason: `${e.detail.reason} (${e.detail.result})`, pgn: e.detail.pgn, finished: !online });
    if (online) {
      renderOnline();
      setTimeout(() => {
        if (app.game?.phase === 'over' && app.game.room) closeRoom();
      }, 3000);
    }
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
  $('result-banner').hidden = s.phase !== 'confirm';
  if (s.phase === 'confirm') $('result-text').textContent = `Kings in the centre: ${g.resultText(g.proposal.result)}`;
  $('execute-banner').hidden = s.phase !== 'execute';
  $('execute-text').textContent = `Waiting for you to make ${g.them}’s move…`;
  // Choices belong to one position and phase; drop them once either moves on.
  if ((s.phase !== 'human' && s.phase !== 'execute') || (app.candidates && app.candidates.fen !== s.fen)) {
    // (An undone-move case waits for the move that's actually played next.)
    if (app.candidates && app.candidates.fen !== s.fen && ['unsure', 'out-of-turn', 'unexplained'].includes(app.tuningCaseKind)) {
      resolveTuning({ how: 'moved-on', move: s.history.at(-1)?.lan });
    }
    hideCandidates();
  }
  $('btn-undo').disabled = s.phase === 'over' || (!s.history.length && !s.pending);
  $('btn-resign').disabled = s.phase === 'over';
  const resign = $('btn-resign');
  resign.querySelector('.label').textContent = g.vsComputer && !g.isOnline ? 'Resign' : 'End game';
  resign.dataset.tip = resign.title = g.isOnline
    ? 'Resign or offer a draw (asks first)'
    : g.vsComputer ? 'Resign this game (asks first)' : 'Record a win, loss or draw (asks first)';
  const undo = $('btn-undo');
  undo.querySelector('.label').textContent = g.isOnline ? 'Take back' : 'Undo move';
  undo.dataset.tip = undo.title = g.isOnline ? 'Ask your opponent to take back your last move' : 'Take back the last move';
  renderOnline();
}

// What the camera saw ------------------------------------------------------

app.tracker.addEventListener('frame', (e) => {
  app.motion = e.detail.motion;
  if (e.detail.live) app.live = e.detail.live;
});

// Note: movement does NOT hide the "which move was that?" choices. Tapping the
// phone shakes the camera, and hiding them then made the buttons vanish
// from under the player's finger.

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

/**
 * Accept a still board as the reference (and, when photos are kept, keep its photo:
 * the one the move was read from, when there is one).
 */
function setReference(features, photo = null) {
  app.tracker.setReference(features);
  tuning.noteReference(app.source, viewport.corners, app.game?.chess.fen(), photo);
}

/**
 * Photograph the still board and run the square classifier on it, when the
 * camera is in use and the model is loaded. Returns { photo, probs } or null.
 */
async function readSquares() {
  if (!MODEL.enabled || app.source?.kind !== 'camera' || !app.model.ready) return null;
  const photo = captureBoard(app.source, viewport.corners);
  if (!photo) return null;
  try {
    const probs = await app.model.classify(photo, app.rotation);
    return probs ? { photo, probs } : null;
  } catch (err) {
    console.warn('Square classifier failed', err);
    return null;
  }
}

// ------------------------------------------------------------- self-check

/**
 * When a game starts from the starting position, check that the square
 * classifier clearly sees it: 32 pieces of known colour and 32 empty squares,
 * in this player's set, light and camera angle. If it doesn't, warn (the game
 * works the same either way), and keep the photo when sharing or keeping
 * photos: a set the model doesn't know is exactly what it needs to learn.
 */
async function selfCheck() {
  hideSelfCheck();
  if (app.source?.kind !== 'camera' || !MODEL.enabled || !app.game) return;
  const fen = app.game.chess.fen();
  if (fen !== START_FEN || !(await app.model.load())) return;
  const seen = await readSquares();
  // Skip it if the game moved on (or ended) while the classifier ran.
  if (!seen || app.screen !== 'game' || app.game.chess.fen() !== fen) return;
  const res = checkPosition(fen, seen.probs, MODEL);
  app.selfCheck = { ...res, fen, photo: seen.photo, probs: seen.probs, recorded: false };
  recordSelfCheck();
  if (res.ok) return;
  $('check-text').textContent = describeCheck(res);
  refreshSelfCheckShare();
  $('check-banner').hidden = false;
}

/** Keep the self-check photo, once, if photos are being kept. */
function recordSelfCheck() {
  const c = app.selfCheck;
  if (!c || c.recorded || !tuning.enabled) return;
  c.recorded = true;
  tuning.record(
    'selfcheck',
    tuningContext({ fen: c.fen, before: c.photo, noAfter: true, probs: c.probs, selfCheck: { ok: c.ok, unclear: c.unclear, misread: c.misread } }),
  );
}

function refreshSelfCheckShare() {
  const offer = !!SHARING.relayUrl && !app.settings.share;
  $('btn-check-share').hidden = !offer;
  $('check-share-note').hidden = !offer;
}

function hideSelfCheck() {
  $('check-banner').hidden = true;
}

$('btn-check-ok').addEventListener('click', hideSelfCheck);
$('btn-check-share').addEventListener('click', () => {
  app.settings.share = true;
  app.settings.tuning = false;
  settingsStore.save(app.settings);
  applyTuningSettings();
  recordSelfCheck();
  $('check-text').textContent += ' Thanks: photos of this set will be shared.';
  refreshSelfCheckShare();
});

// Handy for trying the self-check from the browser console.
app.runSelfCheck = selfCheck;

// -------------------------------------------------- photos (see tuning.js)

const tuning = new TuningRecorder();

function tuningContext(extra) {
  return {
    source: app.source,
    corners: viewport.corners,
    rotation: app.rotation,
    phase: app.game?.phase,
    opponent: app.game?.opponent,
    ...extra,
  };
}

/** Remember what the camera made of a still board (kept with 'entered' photos). */
function noteLook(detail, status, read = false) {
  app.looks.push({ at: Date.now(), status, read, idle: !!detail.idle, maxChange: Math.round(detail.maxChange * 100) / 100, changedCount: detail.changedCount, attempt: detail.attempt });
  if (app.looks.length > 6) app.looks.shift();
}

/**
 * A move was put in by hand. If the camera asked about it, that's the
 * answer. If it never did (it didn't notice the move, or never got a still
 * look at it), keep the board before and now, with what the camera made of
 * its last few looks, so the miss can be looked into.
 */
function noteEntered(fen, move) {
  if (app.tuningCase) {
    resolveTuning({ how: 'entered', move });
    return;
  }
  if (!tuning.enabled || app.source?.kind !== 'camera' || tuning.ref?.fen !== fen) return;
  const now = Date.now();
  const t = app.tracker;
  const looks = {
    recent: app.looks.map(({ at, ...l }) => ({ ...l, secondsAgo: Math.round((now - at) / 100) / 10 })),
    // ...and what it was doing when the move was put in.
    tracker: { state: t.state, quiet: t.quiet, waiting: t.dirty, busy: t.busy, attempt: t.attempt, videoPaused: !!app.source.video?.paused },
  };
  tuning
    .record('entered', tuningContext({ fen, before: tuning.ref, looks }))
    .then((id) => tuning.resolve(id, { how: 'entered', move }));
}

/** Record what actually happened for the open tuning case, if any. */
function resolveTuning(outcome) {
  const pending = app.tuningCase;
  app.tuningCase = null;
  pending?.then((id) => tuning.resolve(id, outcome));
}

async function handleSettled(detail) {
  if (app.screen !== 'game' || !app.game || app.handling || !detail) return;
  const fenBefore = app.game.chess.fen();
  if (app.resyncOnSettle) {
    app.resyncOnSettle = false;
    setReference(detail.features);
    noteLook(detail, 'resync');
    return;
  }
  if (app.game.phase === 'over') {
    if (!app.game.isOnline && looksLikeNewGame(detail.features)) startNextGame();
    return;
  }
  app.handling = true;
  // (The tracker holds its next look until this one is done.)
  app.tracker.busy = true;
  try {
    const change = cellsToSquares(detail.change, app.rotation);
    // Something changed (and not a hand over half the board): see what's on
    // each square.
    const seen = detail.maxChange >= 0.5 && detail.changedCount <= VISION.maxChangedSquares ? await readSquares() : null;
    app.lastPhoto = seen?.photo || null;
    app.lastProbs = seen?.probs || null;
    const res = await app.game.onBoardSettled({
      change,
      maxChange: detail.maxChange,
      changedCount: detail.changedCount,
      spill: spillMap(viewport.corners, app.rotation),
      pillar: detail.pillarChange ? cellsToSquares(detail.pillarChange, app.rotation) : null,
      // Moves out of turn are only called once the camera has looked again.
      final: !(detail.attempt < MATCH.retries),
      probs: seen?.probs || null,
    });
    noteLook(detail, res.status, !!seen);
    if (res.accepted) {
      // When sharing, the board before this move is now
      // known to be right: keep its photo as training data.
      if (tuning.enabled && tuning.canUpload && tuning.ref?.fen === fenBefore) {
        tuning.record('board', tuningContext({ fen: fenBefore, before: tuning.ref, noAfter: true }));
      }
      setReference(detail.features, seen?.photo);
      resolveTuning({ how: 'camera-read-later', move: res.played });
      // Kept in case this read turns out wrong and gets undone.
      app.lastCameraMove = tuning.enabled
        ? {
            fen: fenBefore,
            detail,
            candidates: res.candidates,
            accepted: res.played,
            before: tuning.prevRef,
            after: tuning.ref,
            probs: seen?.probs || null,
            plies: app.game.chess.history().length,
          }
        : null;
      hideCandidates();
    } else if (res.status === 'none') {
      // Nothing moved (or the pieces were put back): quietly follow slow
      // lighting changes, and any open question is moot.
      if (detail.maxChange < 0.2) setReference(detail.features);
      if (app.candidates) resolveTuning({ how: 'put-back' });
      hideCandidates();
    } else if (res.status === 'out-of-turn') {
      // The game has already said whose turn it is and asked for the piece
      // back. Also offer the likely moves for the side to move, in case the
      // camera mistook one (a capture looks like the reverse capture).
      if (app.candidates && app.candidates.mode !== 'out-of-turn') {
        resolveTuning({ how: 'out-of-turn', move: res.move.from + res.move.to });
      }
      showCandidates(res.candidates || [], detail, { outOfTurn: res.move });
    } else if (res.status === 'unexplained') {
      // No legal move fits the board; the game has said why. Still offer the
      // closest moves, in case the camera got it wrong. (While pieces are
      // being put back, the choices already shown stay as they are.)
      if (!res.puttingBack) showCandidates(res.candidates || [], detail, { unexplained: res.explanation });
    } else if (res.status === 'uncertain' || res.status === 'busy') {
      // Look again a moment later (more frames averaged, exposure settled)
      // before asking.
      if (detail.attempt < MATCH.retries) app.tracker.retry(MATCH.retryFrames);
      else if (res.status === 'uncertain') showCandidates(res.candidates, detail);
    }
  } finally {
    app.handling = false;
    app.tracker.busy = false;
  }
}

/**
 * Offer the likely moves when the camera can't tell. The panel stays put once
 * shown, until the player picks, a move is read, or the pieces go back; it
 * isn't rebuilt while the player might be reaching for it.
 */
function showCandidates(candidates, detail = null, { outOfTurn = null, unexplained = null } = {}) {
  const g = app.game;
  if (!g || !g.watching) return;
  const mode = outOfTurn ? 'out-of-turn' : unexplained ? 'unexplained' : 'unsure';
  let list = candidates;
  if (g.phase === 'execute') list = list.filter((c) => c.signal || moveKey(c.options[0][0]) === moveKey(g.pending));
  list = list.slice(0, 3);
  if (!list.length) {
    if (outOfTurn || unexplained) hideCandidates();
    return;
  }
  const fen = g.chess.fen();
  const key = `${mode} ${fen} ${list.map((c) => c.key).join('|')}`;
  const shown = !$('candidates').hidden;
  const prevMode = app.candidates?.mode;
  if (shown && app.candidates?.key === key) return;
  if (shown && performance.now() - app.lastPanelTap < 1500) return;

  const box = $('candidate-buttons');
  box.textContent = '';
  const choose = (outcome, action) => async () => {
    // Only act on choices that still fit the current position.
    if (!app.candidates || app.candidates.fen !== g.chess.fen() || !g.watching) {
      hideCandidates();
      setStatus('That choice is out of date. Check the board and try again.', 'warn');
      return;
    }
    resolveTuning(outcome);
    hideCandidates();
    try {
      await action();
    } catch (err) {
      console.error(err);
      setStatus("Couldn't play that move. Use Enter move to put it in by hand.", 'warn');
    }
  };
  for (const c of list) {
    const b = document.createElement('button');
    b.type = 'button';
    if (c.signal) {
      // Kings in the centre, but the camera wasn't sure.
      b.textContent = `End game: ${g.resultText(c.signal)}`;
      b.addEventListener('click', choose({ how: 'picked', move: `result ${c.signal}` }, async () => g.proposeResult(c.signal)));
    } else {
      const moves = c.options[0];
      b.textContent = moves.map((m) => (c.options.length > 1 ? `${m.from}→${m.to} (promotion)` : m.san)).join(', then ');
      b.addEventListener(
        'click',
        choose({ how: 'picked', move: c.key }, async () => {
          if (await g.playCandidate(c)) requestResync();
        }),
      );
    }
    box.appendChild(b);
  }
  const none = document.createElement('button');
  none.type = 'button';
  none.textContent = 'None of these';
  none.addEventListener('click', () => {
    resolveTuning({ how: 'none-of-these' });
    hideCandidates();
    // Let the player show which move it was on the on-screen board.
    setEnterMode(true);
    setStatus('Tap the piece that moved on the board below, then where it went. Or put the pieces back.', 'action');
  });
  box.appendChild(none);
  app.candidates = { key, fen, mode };
  $('candidates-title').textContent = mode === 'unsure' ? 'Which move was that?' : 'Or was it one of these?';
  $('candidates').hidden = false;
  if (!shown || prevMode !== mode) {
    // (A move out of turn or an illegal board has already been announced.)
    if (mode === 'unsure') app.speaker.say("I'm not sure which move that was.");
    if (tuning.enabled) {
      app.tuningCase = tuning.record(
        mode,
        tuningContext({
          detail,
          candidates,
          fen,
          outOfTurn: outOfTurn && outOfTurn.from + outOfTurn.to,
          explanation: unexplained?.text,
          after: app.lastPhoto,
          probs: app.lastProbs,
        }),
      );
      app.tuningCaseKind = mode;
    }
  }
}

function hideCandidates() {
  $('candidates').hidden = true;
  app.candidates = null;
}

// Remember when the player last touched the panel, so it isn't rebuilt under
// their finger.
$('candidates').addEventListener('pointerdown', () => (app.lastPanelTap = performance.now()));

// Toolbar --------------------------------------------------------------------

$('btn-repeat').addEventListener('click', () => app.game?.repeatAnnouncement());

$('btn-undo').addEventListener('click', () => {
  setEnterMode(false);
  if (app.game?.isOnline) {
    app.game.requestTakeback();
    return;
  }
  const last = app.lastCameraMove;
  if (app.tuningCase) resolveTuning({ how: 'undo-pressed' });
  if (tuning.enabled && last && app.game && last.plies === app.game.chess.history().length) {
    // The camera read this move and the player took it back: probably a
    // misread. Whatever is played next from there tells us the real move.
    app.tuningCase = tuning.record(
      'undone',
      tuningContext({ detail: last.detail, candidates: last.candidates, fen: last.fen, accepted: last.accepted, before: last.before, after: last.after, probs: last.probs }),
    );
    app.tuningCaseKind = 'undone';
  }
  app.lastCameraMove = null;
  app.game?.undo();
});

$('btn-sync-done').addEventListener('click', () => {
  requestResync();
  app.game?.finishSync();
});

$('btn-result-confirm').addEventListener('click', () => app.game?.confirmResult());
$('btn-result-cancel').addEventListener('click', () => app.game?.cancelResult());

$('btn-execute-done').addEventListener('click', () => {
  const p = app.game?.pending;
  const fen = app.game?.chess.fen();
  if (p && app.game.manualMove(p.from, p.to)) {
    noteEntered(fen, p.from + p.to + (p.promotion || ''));
    requestResync();
  }
});

$('btn-recal').addEventListener('click', () => {
  if (!app.game) return;
  setEnterMode(false);
  app.recalibrating = true;
  enterCalibration();
});

app.tracker.computeLive = app.debug;

// Toolbar tips. On a computer, hovering shows each button's title. Phones
// have no hover, so pressing and holding a button shows what it does in a
// bubble above it, without pressing it.
{
  const tip = $('toolbar-tip');
  let timer = null;
  let hideTimer = null;
  let shown = false; // the press that's ending showed the tip
  const show = (btn) => {
    tip.textContent = btn.dataset.tip;
    tip.hidden = false;
    const r = btn.getBoundingClientRect();
    const x = r.left + r.width / 2 - tip.offsetWidth / 2;
    tip.style.left = `${Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, x))}px`;
    tip.style.top = `${Math.max(8, r.top - tip.offsetHeight - 8)}px`;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => (tip.hidden = true), 3000);
  };
  for (const btn of $('toolbar').querySelectorAll('button')) {
    btn.addEventListener('pointerdown', (e) => {
      shown = false;
      tip.hidden = true;
      clearTimeout(timer);
      if (e.pointerType === 'mouse') return;
      timer = setTimeout(() => {
        shown = true;
        show(btn);
      }, 500);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(type, () => clearTimeout(timer));
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  // Runs before the buttons' own handlers.
  $('toolbar').addEventListener(
    'click',
    (e) => {
      if (!shown) return;
      shown = false;
      e.stopPropagation();
      e.preventDefault();
    },
    true,
  );
  // Keep the page clear of the toolbar, however many rows it takes.
  new ResizeObserver(() => document.documentElement.style.setProperty('--toolbar-h', `${$('toolbar').offsetHeight}px`)).observe($('toolbar'));
}

$('btn-resign').addEventListener('click', () => {
  const g = app.game;
  if (!g || g.phase === 'over') return;
  if (g.vsComputer && !g.isOnline) {
    if (confirm('Resign this game?')) g.resign();
    return;
  }
  const dlg = $('dlg-end');
  dlg.querySelectorAll('.end-person').forEach((b) => (b.hidden = g.isOnline));
  dlg.querySelectorAll('.end-online').forEach((b) => (b.hidden = !g.isOnline));
  dlg.querySelectorAll('button').forEach(
    (b) =>
      (b.onclick = () => {
        dlg.close();
        if (b.dataset.end === 'draw') g.agreeDraw();
        else if (b.dataset.end === 'w' || b.dataset.end === 'b') g.resign(b.dataset.end);
        else if (b.dataset.end === 'resign') g.resign();
        else if (b.dataset.end === 'offer-draw') g.offerDraw();
      }),
  );
  dlg.showModal();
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
  if (!g) return;
  if (!app.enterMode) {
    if (g.watching) setStatus('To put a move in by hand, tap Enter move first.', 'info');
    return;
  }
  if (g.phase !== 'human' && g.phase !== 'execute') return;
  const turn = g.chess.turn();
  const whose = g.vsComputer ? (turn === g.playerColor ? 'your' : `${g.them}'s`) : `${g.sideLabel(turn)}'s`;
  // Select (or switch to) one of the moving side's pieces.
  const trySelect = () => {
    const piece = g.chess.get(sq);
    if (!piece) {
      setStatus('Tap the piece that moved first.', 'action');
      return false;
    }
    if (piece.color !== turn) {
      setStatus(`It's ${whose} turn: tap one of those pieces. (Use Undo if a move went wrong.)`, 'warn');
      return false;
    }
    if (g.phase === 'execute' && sq !== g.pending.from) {
      setStatus(`Tap ${g.them}'s piece on ${g.pending.from}.`, 'warn');
      return false;
    }
    const moves = g.chess.moves({ square: sq, verbose: true });
    if (!moves.length) {
      setStatus('That piece has no legal moves.', 'warn');
      return false;
    }
    app.selected = sq;
    app.targets = [...new Set(moves.map((m) => m.to))];
    setStatus('Now tap the square it went to.', 'action');
    renderGame();
    return true;
  };
  if (!app.selected) {
    trySelect();
    return;
  }
  const from = app.selected;
  if (sq === from || !app.targets.includes(sq)) {
    app.selected = null;
    app.targets = [];
    if (sq !== from) trySelect();
    else setStatus('Tap the piece that moved, then where it went.', 'action');
    renderGame();
    return;
  }
  const isPromo = g.chess.moves({ square: from, verbose: true }).some((m) => m.to === sq && m.promotion);
  const promotion = isPromo && g.phase === 'human' ? await pickPromotion() : undefined;
  const fenBefore = g.chess.fen();
  if (g.manualMove(from, sq, promotion)) {
    noteEntered(fenBefore, from + sq + (typeof promotion === 'string' ? promotion : ''));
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

function openPgn({ title, reason, pgn, id = null, finished = false }) {
  $('pgn-next').hidden = !finished;
  $('btn-pgn-new').hidden = !finished;
  pgnShown = { title, pgn, id };
  $('pgn-title').textContent = title;
  $('pgn-reason').textContent = reason || '';
  $('pgn-text').value = pgn;
  $('btn-pgn-share').hidden = !navigator.share;
  $('btn-pgn-delete').hidden = !id;
  $('dlg-pgn').showModal();
}

$('btn-pgn-close').addEventListener('click', () => $('dlg-pgn').close());
$('btn-pgn-new').addEventListener('click', () => startNextGame());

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

// Opens in a new tab (Safari, from the home-screen app): the game here stays as it is.
$('btn-pgn-lichess').addEventListener('click', () => {
  window.open(lichessAnalysisUrl(pgnShown.pgn), '_blank', 'noopener');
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
  app.lastImage = img;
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

// ===================================================== sharing photos UI

/**
 * A random ID for this phone's shared photos: no name or account, just a way
 * to group them (and find them, if the player asks for them to be deleted).
 */
const CONTRIBUTOR_KEY = 'knightvision.contributor';
function contributorId() {
  try {
    let id = localStorage.getItem(CONTRIBUTOR_KEY);
    if (!id) {
      const bytes = crypto.getRandomValues(new Uint8Array(6));
      id = Array.from(bytes, (b) => b.toString(36).padStart(2, '0').slice(-2)).join('');
      localStorage.setItem(CONTRIBUTOR_KEY, id);
    }
    return id;
  } catch {
    return '';
  }
}

/**
 * Before the relay, a phone could upload with its own GitHub token. Such a
 * phone shares through the relay now, and the token is wiped from it.
 */
function retireUploadToken() {
  try {
    const key = 'knightvision.tuningToken';
    const had = !!localStorage.getItem(key);
    localStorage.removeItem(key);
    if (had) Object.assign(app.settings, { share: true, tuning: false });
    if (had || 'tuningRepo' in app.settings) {
      delete app.settings.tuningRepo;
      settingsStore.save(app.settings);
    }
  } catch {
    /* storage unavailable */
  }
}

/** Sharing is on only when the player chose it and there's a relay to send to. */
const sharing = () => !!(app.settings.share && SHARING.relayUrl);
/** Keeping photos on the phone to share by hand (settings.tuning; not while sharing). */
const keeping = () => !!app.settings.tuning && !sharing();

function applyTuningSettings() {
  tuning.configure({
    enabled: sharing() || keeping(),
    relay: sharing() ? SHARING.relayUrl : '',
    contributor: contributorId(),
  });
  refreshTuningUi();
}

async function refreshTuningUi() {
  $('share-section').hidden = !SHARING.relayUrl;
  $('opt-share').checked = sharing();
  $('share-id').textContent = contributorId() || '(not available)';
  $('opt-keep').checked = keeping();
  if (!SHARING.relayUrl || keeping()) $('keep-section').open = true;
  // (Open the store first: on start-up the count would otherwise read as nothing.)
  const st = await tuning.init().then(() => tuning.stats()).catch(() => ({ count: 0, bytes: 0, uploaded: 0 }));
  const mb = (b) => (b / 1e6).toFixed(1);
  const moves = (n) => `${n} move${n === 1 ? '' : 's'}`;
  const where = sharing() ? 'waiting to upload' : 'saved on this phone';
  $('tuning-stats').textContent = [
    st.count ? `${moves(st.count)} ${where} (${mb(st.bytes)} MB).` : '',
    st.uploaded ? `${moves(st.uploaded)} shared so far. Thank you!` : '',
  ].join(' ').trim();
  $('btn-tuning-export').disabled = !st.count;
  $('btn-tuning-clear').disabled = !st.count;
  const label = sharing() ? 'Sharing' : 'Saving photos';
  $('tuning-pill').hidden = !tuning.enabled;
  $('tuning-pill').title = sharing() ? 'Sharing board photos' : 'Keeping board photos on this phone';
  $('tuning-pill').textContent = st.count ? `${label} · ${st.count}` : label;
}

tuning.addEventListener('change', refreshTuningUi);

// Sharing and keeping photos by hand are either/or.
$('opt-share').addEventListener('change', (e) => {
  app.settings.share = e.target.checked;
  if (e.target.checked) app.settings.tuning = false;
  settingsStore.save(app.settings);
  applyTuningSettings();
});
$('opt-keep').addEventListener('change', (e) => {
  app.settings.tuning = e.target.checked;
  if (e.target.checked) app.settings.share = false;
  settingsStore.save(app.settings);
  applyTuningSettings();
});
$('btn-tuning-export').addEventListener('click', async () => {
  const blob = await tuning.exportZip();
  if (!blob) return;
  const name = `knightvision-photos-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.zip`;
  const file = new File([blob], name, { type: 'application/zip' });
  if (navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file], title: `${APP_NAME} board photos` }).catch(() => {});
  } else {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
});
$('btn-tuning-clear').addEventListener('click', async () => {
  if (confirm('Delete the saved photos from this phone? This can’t be undone.')) await tuning.clear();
});

// Upload anything waiting when the app comes back, goes online, or every minute.
window.addEventListener('online', () => tuning.uploadPending());
setInterval(() => tuning.uploadPending(), 60000);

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
  tuning.uploadPending();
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
retireUploadToken();
applyTuningSettings();
show('home');
openedFromLink();

// Handy for debugging from the browser console.
window.knightvision = app;
