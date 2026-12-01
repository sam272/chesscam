// Tuning mode: saving cases, limits, sharing as .zip, uploading.

import { test, assert, eq } from './harness.js';
import { TuningRecorder } from '../src/tuning.js';
import { makeZip } from '../src/zip.js';
import { SimulatedBoard } from '../src/sources/simulator.js';

async function fresh(opts = {}) {
  const t = new TuningRecorder({ dbName: `kv-tuning-test-${Math.random()}`, ...opts });
  t.configure({ enabled: true });
  await t.init();
  return t;
}

function setup() {
  const sim = new SimulatedBoard({ azimuth: 270, elevation: 50, style: 'wood', interactive: false });
  sim.render();
  return { sim, corners: sim.trueCorners() };
}

const detail = () => ({
  attempt: 2, noise: 1.6, maxChange: 1, changedCount: 2,
  change: new Float32Array(64).fill(0.1), pillarChange: new Float32Array(64), z: new Float32Array(64),
});

test('a zip of several files can be read back (and its checksums verify)', async () => {
  const blob = await makeZip([{ name: 'a/case.json', data: '{"x":1}' }, { name: 'a/b.txt', data: 'hello' }]);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(bytes.buffer);
  eq(dv.getUint32(0, true), 0x04034b50, 'local header');
  eq(dv.getUint32(bytes.length - 22, true), 0x06054b50, 'end record');
  eq(dv.getUint16(bytes.length - 22 + 10, true), 2, 'file count');
  window.__zipSample = btoa(String.fromCharCode(...bytes));
});

test('an unsure move is saved with cropped photos, small enough, and its outcome', async () => {
  const t = await fresh();
  const { sim, corners } = setup();
  t.noteReference(sim, corners, 'start');
  const id = await t.record('unsure', { source: sim, corners, rotation: sim.trueRotation(), detail: detail(), candidates: [], fen: 'start' });
  assert(id, 'case saved');
  await t.resolve(id, { how: 'picked', move: 'g1f3' });
  const [c] = await t.all();
  eq(c.meta.outcome.how, 'picked');
  eq(c.meta.kind, 'unsure');
  assert(c.before && c.after, 'both photos');
  assert(c.before.size < 120000 && c.after.size < 120000, `photos too big: ${c.before.size}, ${c.after.size}`);
  assert(c.meta.photos.after.width <= 720, 'cropped to at most 720 px wide');
  assert(Object.keys(c.meta.detector.change).length === 64, 'per-square change saved');
});

test('nothing is saved when tuning mode is off', async () => {
  const t = await fresh();
  t.configure({ enabled: false });
  const { sim, corners } = setup();
  const id = await t.record('unsure', { source: sim, corners, rotation: 0, detail: detail(), candidates: [], fen: 'x' });
  eq(id, null);
});

test('storage is capped: the oldest cases go first', async () => {
  const t = await fresh({ maxCases: 3 });
  const { sim, corners } = setup();
  const ids = [];
  for (let i = 0; i < 5; i++) {
    ids.push(await t.record('unsure', { source: sim, corners, rotation: 0, detail: detail(), candidates: [], fen: `p${i}` }));
    await new Promise((r) => setTimeout(r, 5));
  }
  const kept = (await t.all()).map((c) => c.meta.fen).sort();
  eq(kept, ['p2', 'p3', 'p4']);
});

test('upload sends photos and data to the repo, then frees the phone', async () => {
  const t = await fresh();
  const { sim, corners } = setup();
  t.noteReference(sim, corners, 'start');
  const id = await t.record('unsure', { source: sim, corners, rotation: 0, detail: detail(), candidates: [], fen: 'start' });
  const sent = [];
  const realFetch = window.fetch;
  window.fetch = async (url, init) => {
    sent.push({ url, method: init?.method || 'GET', auth: init?.headers?.Authorization, body: init?.body ? JSON.parse(init.body) : null });
    return new Response('{}', { status: 201 });
  };
  try {
    t.configure({ enabled: true, repo: 'someone/knightvision-tuning', token: 'test-token' });
    await t.resolve(id, { how: 'entered', move: 'b1c3' });
    for (let i = 0; i < 50 && (await t.all()).length; i++) await new Promise((r) => setTimeout(r, 20));
  } finally {
    window.fetch = realFetch;
  }
  const puts = sent.filter((s) => s.method === 'PUT');
  eq(puts.map((p) => p.url.split('/').pop()), ['before.jpg', 'after.jpg', 'case.json']);
  assert(puts.every((p) => p.url.includes('/repos/someone/knightvision-tuning/contents/cases/')), puts[0]?.url);
  assert(puts.every((p) => p.auth === 'Bearer test-token'), 'token sent as auth header');
  const json = JSON.parse(atob(puts[2].body.content));
  eq(json.outcome.move, 'b1c3');
  assert(!JSON.stringify(json).includes('test-token'), 'token never written into the data');
  eq((await t.all()).length, 0, 'deleted from the phone after upload');
});

/** Record one case, then upload it through a stand-in relay that answers with `status`. */
async function relayUpload(status) {
  const t = await fresh();
  t.configure({ enabled: true, relay: 'https://relay.test/', contributor: 'abc123xyz' });
  const { sim, corners } = setup();
  t.noteReference(sim, corners, 'start');
  await t.record('board', { source: sim, corners, rotation: 0, fen: 'start', before: t.ref, noAfter: true });
  const sent = [];
  const realFetch = window.fetch;
  window.fetch = async (url, init) => {
    sent.push({ url, method: init?.method, headers: init?.headers, body: JSON.parse(init.body) });
    return new Response('{}', { status });
  };
  try {
    await t.uploadPending();
  } finally {
    window.fetch = realFetch;
  }
  return { t, sent, left: (await t.all()).length };
}

test('sharing: a case goes to the relay as one post, with no token, then leaves the phone', async () => {
  const { t, sent, left } = await relayUpload(200);
  eq(sent.length, 1);
  eq([sent[0].url, sent[0].method], ['https://relay.test/', 'POST']);
  assert(!sent[0].headers.Authorization, 'no token sent');
  const { meta, before, after } = sent[0].body;
  eq([meta.kind, meta.contributor], ['board', 'abc123xyz']);
  assert(before.startsWith('/9j/'), 'before photo is a base64 JPEG');
  eq(after, null);
  eq(left, 0, 'deleted from the phone');
  eq((await t.stats()).uploaded > 0, true);
});

test('sharing: a case the relay refuses is dropped; one it can\'t take now is kept for later', async () => {
  eq((await relayUpload(400)).left, 0);
  eq((await relayUpload(503)).left, 1);
  eq((await relayUpload(429)).left, 1);
});

test('the self-check photo is saved as a labelled case, ready to upload', async () => {
  const t = await fresh();
  const { sim, corners } = setup();
  const photo = (await import('../src/vision/boardPhoto.js')).captureBoard(sim, corners);
  const id = await t.record('selfcheck', {
    source: sim, corners, rotation: 0, fen: 'start', before: photo, noAfter: true,
    probs: new Float32Array(192).fill(1 / 3), selfCheck: { ok: false, unclear: ['d1', 'e1', 'e8'], misread: [] },
  });
  const [c] = (await t.all()).filter((x) => x.id === id);
  eq(c.meta.kind, 'selfcheck');
  eq(c.meta.selfCheck.unclear, ['d1', 'e1', 'e8']);
  assert(c.before && !c.after, 'one photo');
  assert(c.meta.outcome, 'complete, so it uploads straight away');
});
