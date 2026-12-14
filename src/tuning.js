// Photos for improving KnightVision. When the camera isn't sure about a move
// (or a move it read gets undone, or a move is out of turn or illegal, or a
// move has to be put in by hand without it having asked), keep
// a photo of the board before and after, plus what the detector measured and
// what actually happened. When sharing, also keep a photo of the board after
// each move that's confirmed by the next one (kind 'board'), and the
// self-check photo when a game starts (kind 'selfcheck'): training data for
// the square classifier (tools/train/).
//
// Photos are the ones the move was judged from (vision/boardPhoto.js), so the
// photo and the measurement always show the same moment.
//
// Kept small on the phone: photos are cropped to the board (and the space
// above it where pieces stand) and capped at 720 px wide as JPEGs, about
// 150 KB per saved move; at most MAX_CASES / MAX_BYTES are kept, oldest
// dropped first. Nothing is stored unless the player shares photos or chose
// to keep them on the phone.
//
// Cases are kept in IndexedDB on this device. When sharing, each one is sent
// to the KnightVision relay (tools/relay/, no account needed) and deleted
// from the phone once it's stored. Players who'd rather share by hand can
// keep them on the phone and send them as one .zip. Each case carries a
// random contributor ID (no name or account), so one player's photos can be
// grouped, or deleted on request.

import { makeZip } from './zip.js';
import { APP_NAME, VISION, MATCH } from './config.js';
import { SQUARES, cellsToSquares } from './vision/geometry.js';
import { captureBoard, photoBlob } from './vision/boardPhoto.js';

const DB_NAME = 'knightvision-tuning';
const STORE = 'cases';
export const MAX_CASES = 40;
export const MAX_BYTES = 6 * 1024 * 1024;
const JPEG_QUALITY = 0.8;
const RESOLVE_WAIT_MS = 5 * 60 * 1000; // upload unresolved cases after this long

const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
/** Classifier output as { a1: [empty, white, black], ... }. */
const probsBySquare = (probs) => {
  if (!probs) return null;
  const out = {};
  SQUARES.forEach((s, i) => (out[s] = [round(probs[i * 3], 2), round(probs[i * 3 + 1], 2), round(probs[i * 3 + 2], 2)]));
  return out;
};
const bySquare = (cells, rotation) => {
  if (!cells) return null;
  const sq = cellsToSquares(cells, rotation);
  const out = {};
  for (const s of SQUARES) out[s] = round(sq[s]);
  return out;
};

function openDb(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result;
    Promise.resolve(fn(store)).then((r) => (result = r));
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
  });
}

const req = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

export class TuningRecorder extends EventTarget {
  constructor({ dbName = DB_NAME, maxCases = MAX_CASES, maxBytes = MAX_BYTES } = {}) {
    super();
    this.dbName = dbName;
    this.counterKey = `${dbName}.uploaded`; // how many cases have been uploaded
    this.maxCases = maxCases;
    this.maxBytes = maxBytes;
    this.enabled = false;
    this.relay = ''; // the relay's URL, when this player shares photos
    this.contributor = '';
    this.db = null;
    this.ref = null; // { fen, at, snap: Promise<snapshot> } for the current reference
    this.prevRef = null;
    this.uploading = false;
  }

  async init() {
    if (this.db || !('indexedDB' in window)) return;
    try {
      this.db = await openDb(this.dbName);
    } catch (err) {
      console.warn('Tuning storage unavailable', err);
    }
  }

  /** enabled: keep photos at all. relay: share them (upload) there. */
  configure({ enabled, relay, contributor }) {
    this.enabled = !!enabled;
    this.relay = (relay || '').trim();
    this.contributor = contributor || '';
    if (this.enabled) this.init().then(() => this.uploadPending());
  }

  get canUpload() {
    return !!this.relay;
  }

  // ------------------------------------------------------------- photos

  /** A board photo (vision/boardPhoto.js) as a saved snapshot: { blob, width, height, cornersInPhoto }. */
  async fromPhoto(photo) {
    if (!photo) return null;
    const blob = await photoBlob(photo, JPEG_QUALITY);
    return blob ? { blob, width: photo.width, height: photo.height, cornersInPhoto: photo.cornersInPhoto } : null;
  }

  /** Photograph the board now (corners in processing-frame pixels). */
  async snapshot(source, corners) {
    return this.fromPhoto(captureBoard(source, corners));
  }

  /** The board was just accepted as the reference: remember how it looked. */
  noteReference(source, corners, fen, photo = null) {
    if (!this.enabled || !source) return;
    this.prevRef = this.ref;
    const snap = photo ? this.fromPhoto(photo) : this.snapshot(source, corners);
    this.ref = { fen, at: Date.now(), snap: snap.catch(() => null) };
  }

  // -------------------------------------------------------------- cases

  /**
   * Save a case. ctx: { source, corners, rotation, detail, candidates, fen,
   * phase, opponent, cameraLabel, before?, after?, noAfter?, probs?,
   * explanation?, selfCheck? }. before / after: a reference ({ snap }) or a board photo;
   * by default the current reference and a photo taken now.
   */
  async record(kind, ctx) {
    if (!this.enabled) return null;
    await this.init();
    if (!this.db) return null;
    const snapOf = async (x) => (!x ? null : x.snap ? x.snap : x.canvas ? this.fromPhoto(x) : null);
    const before = await snapOf(ctx.before || this.ref).catch(() => null);
    const after = ctx.noAfter
      ? null
      : await (ctx.after ? snapOf(ctx.after) : this.snapshot(ctx.source, ctx.corners)).catch(() => null);
    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${kind}`;
    const d = ctx.detail || {};
    const meta = {
      id,
      kind, // 'unsure' | 'undone' | 'out-of-turn' | 'unexplained' | 'entered' | 'board' | 'selfcheck' (for the last two, fen = what the before photo shows)
      app: APP_NAME,
      contributor: this.contributor || null,
      createdAt: new Date().toISOString(),
      fen: ctx.fen,
      phase: ctx.phase,
      opponent: ctx.opponent,
      camera: ctx.cameraLabel || ctx.source?.label || ctx.source?.kind,
      userAgent: navigator.userAgent,
      frame: { width: ctx.source?.width, height: ctx.source?.height },
      corners: ctx.corners?.map(([x, y]) => [round(x, 1), round(y, 1)]),
      rotation: ctx.rotation,
      photos: {
        before: before && { width: before.width, height: before.height, corners: before.cornersInPhoto },
        after: after && { width: after.width, height: after.height, corners: after.cornersInPhoto },
      },
      detector: {
        attempt: d.attempt,
        noise: d.noise !== undefined ? round(d.noise) : undefined,
        measuredNoise: d.measuredNoise !== undefined ? round(d.measuredNoise) : undefined,
        usualNoise: d.usualNoise !== undefined && d.usualNoise !== null ? round(d.usualNoise) : undefined,
        maxChange: d.maxChange !== undefined ? round(d.maxChange) : undefined,
        changedCount: d.changedCount,
        change: bySquare(d.change, ctx.rotation),
        pillar: bySquare(d.pillarChange, ctx.rotation),
        score: bySquare(d.z, ctx.rotation),
      },
      candidates: (ctx.candidates || []).map((c) => ({
        key: c.key,
        moves: c.signal ? `result ${c.signal}` : c.options?.[0]?.map((m) => m.san).join(' '),
        cost: round(c.cost),
        minC: round(c.minC),
        maxOther: round(c.maxOther),
        pill: c.pill?.map((v) => round(v)),
      })),
      accepted: ctx.accepted || null, // for 'undone': the move the camera read
      outOfTurn: ctx.outOfTurn || null, // for 'out-of-turn': the other side's move it named
      explanation: ctx.explanation || null, // for 'unexplained': what the player was told
      model: probsBySquare(ctx.probs), // the square classifier's view of the after photo (the before photo for 'selfcheck')
      selfCheck: ctx.selfCheck || null, // for 'selfcheck': { ok, unclear, misread } on the starting position
      looks: ctx.looks || null, // for 'entered': { recent: the camera's last few still boards, tracker: what it was doing } when the move was put in by hand
      photoTiming: 'judged', // photos are the frames the move was read from
      config: { VISION, MATCH },
      outcome: kind === 'board' || kind === 'selfcheck' ? { how: 'confirmed', at: new Date().toISOString() } : null,
    };
    const entry = {
      id,
      createdAt: Date.now(),
      meta,
      before: before?.blob || null,
      after: after?.blob || null,
      size: (before?.blob?.size || 0) + (after?.blob?.size || 0) + 4000,
    };
    await tx(this.db, 'readwrite', (s) => s.put(entry));
    await this.enforceLimits();
    this.changed();
    return id;
  }

  /** What actually happened: { how, move? }. */
  async resolve(id, outcome) {
    if (!id || !this.db) return;
    await tx(this.db, 'readwrite', async (s) => {
      const entry = await req(s.get(id));
      if (!entry || entry.meta.outcome) return;
      entry.meta.outcome = { ...outcome, at: new Date().toISOString() };
      s.put(entry);
    });
    this.changed();
    this.uploadPending();
  }

  async all() {
    if (!this.db) return [];
    return tx(this.db, 'readonly', (s) => req(s.getAll()));
  }

  async stats() {
    const cases = await this.all();
    return {
      count: cases.length,
      bytes: cases.reduce((n, c) => n + c.size, 0),
      uploaded: Number(localStorage.getItem(this.counterKey) || 0),
    };
  }

  async enforceLimits() {
    const cases = (await this.all()).sort((a, b) => a.createdAt - b.createdAt);
    let bytes = cases.reduce((n, c) => n + c.size, 0);
    const drop = [];
    while (cases.length - drop.length > this.maxCases || bytes > this.maxBytes) {
      const c = cases[drop.length];
      drop.push(c.id);
      bytes -= c.size;
    }
    if (drop.length) await tx(this.db, 'readwrite', (s) => drop.forEach((id) => s.delete(id)));
  }

  async clear() {
    if (!this.db) await this.init();
    if (this.db) await tx(this.db, 'readwrite', (s) => s.clear());
    this.changed();
  }

  changed() {
    this.dispatchEvent(new Event('change'));
  }

  // ------------------------------------------------------------ sharing

  async exportZip() {
    const files = [];
    for (const c of await this.all()) {
      const dir = `knightvision-tuning/${c.id}`;
      files.push({ name: `${dir}/case.json`, data: JSON.stringify(c.meta, null, 1) });
      if (c.before) files.push({ name: `${dir}/before.jpg`, data: c.before });
      if (c.after) files.push({ name: `${dir}/after.jpg`, data: c.after });
    }
    return files.length ? makeZip(files) : null;
  }

  // ---------------------------------------------------------- uploading

  /**
   * One case to the relay. true: stored. false: the relay refused it for good
   * (malformed or too big), so it's dropped rather than retried forever.
   * Throws when it's worth trying again later (offline, busy, rate limited).
   */
  async uploadToRelay(c) {
    const body = JSON.stringify({
      meta: c.meta,
      before: c.before ? await blobToBase64(c.before) : null,
      after: c.after ? await blobToBase64(c.after) : null,
    });
    const res = await fetch(this.relay, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    if (res.ok) return true;
    if (res.status === 400 || res.status === 413) {
      console.warn(`The relay refused case ${c.id} (${res.status}); dropping it`);
      return false;
    }
    throw new Error(`Relay said ${res.status}`);
  }

  /** Upload finished cases (or ones older than a few minutes); delete them from the phone after. */
  async uploadPending() {
    if (!this.enabled || !this.canUpload || this.uploading || !navigator.onLine) return;
    this.uploading = true;
    try {
      const now = Date.now();
      const ready = (await this.all()).filter((c) => c.meta.outcome || now - c.createdAt > RESOLVE_WAIT_MS);
      for (const c of ready) {
        const stored = await this.uploadToRelay(c);
        await tx(this.db, 'readwrite', (s) => s.delete(c.id));
        if (stored) localStorage.setItem(this.counterKey, String(Number(localStorage.getItem(this.counterKey) || 0) + 1));
        this.changed();
      }
    } catch (err) {
      console.warn('Photo upload failed; will retry later', err);
    } finally {
      this.uploading = false;
    }
  }
}
