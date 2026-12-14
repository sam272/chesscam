// Everything is stored on this device only (localStorage). Nothing is uploaded.

import { STORAGE_PREFIX } from './config.js';

// The test page sets its own prefix so test games don't show up in the app.
const PREFIX = globalThis.__KNIGHTVISION_STORAGE_PREFIX || STORAGE_PREFIX;

// The app used to be called ChessCam: bring its saved games, settings and
// calibration across the first time KnightVision runs.
const OLD_PREFIX = 'chesscam.';
try {
  if (PREFIX === STORAGE_PREFIX && !Object.keys(localStorage).some((k) => k.startsWith(PREFIX))) {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(OLD_PREFIX)) localStorage.setItem(PREFIX + k.slice(OLD_PREFIX.length), localStorage.getItem(k));
    }
  }
} catch {
  /* storage unavailable */
}

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch (err) {
    console.warn('Could not save', key, err);
  }
}

export const DEFAULT_SETTINGS = {
  opponent: 'computer', // 'computer' | 'person' | 'online'
  myName: '', // online games: shown to the opponent
  whiteName: '',
  blackName: '',
  playAs: 'w', // 'w' | 'b' | 'random'
  level: 3, // index into LEVELS
  announceOwnMoves: true,
  voiceURI: null, // spoken voice; null = the best one available
  showDebug: false,
  share: false, // share board photos through the relay (config.js SHARING; tuning.js)
  tuning: false, // keep photos on the phone to share by hand instead (tuning.js)
  cameraId: null, // camera/lens in use, remembered between visits
  cameraLabel: '',
  cameraChosen: false, // the player picked it; otherwise the widest lens is used each time
  zoom: null,
};

export const settings = {
  load: () => ({ ...DEFAULT_SETTINGS, ...read('settings', {}) }),
  save: (s) => write('settings', s),
};

/** Calibration: corners stored as fractions of the frame size, plus rotation. */
export const calibration = {
  load: (source) => read(`calibration.${source}`, null),
  save: (source, cal) => write(`calibration.${source}`, cal),
};

/** The game in progress, so a reload or a locked phone doesn't lose it. */
export const currentGame = {
  load: () => read('current', null),
  save: (g) => write('current', g),
  clear: () => write('current', null),
};

/** Finished games. Newest first. */
export const gameArchive = {
  list: () => read('games', []),
  add(game) {
    const games = read('games', []);
    games.unshift(game);
    write('games', games.slice(0, 200));
  },
  remove(id) {
    write('games', read('games', []).filter((g) => g.id !== id));
  },
};
