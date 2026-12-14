// KnightVision photo relay: lets players share tuning photos (src/tuning.js)
// without a GitHub account or token. The app POSTs one case as JSON,
// { meta, before, after } with the photos as base64 JPEGs, and the relay
// commits it to the private tuning repo with its own token, in the layout
// tools/pull_tuning.sh and tools/train/ already read:
//   cases/<day>/<id>/case.json, before.jpg, after.jpg
//
// Runs on Cloudflare Workers (the free plan is plenty); see README.md.
// Settings (Worker variables):
//   REPO             owner/name of the private repo
//   BRANCH           branch to commit to (default main)
//   ALLOWED_ORIGINS  comma-separated sites allowed to post (the app's origin)
//   GITHUB_TOKEN     secret: fine-grained token, Contents read and write on REPO only
//   LIMITER          optional rate-limit binding (per IP)
//
// Nothing about the sender is stored beyond what the app puts in case.json
// (a random contributor ID, phone and browser type); not the IP address.
//
// It also hosts online games between two phones (room.js): /rooms/… below,
// with one Durable Object per game (binding ROOMS).

const MAX_BODY = 1_500_000; // bytes of JSON per case
const MAX_PHOTO = 700_000; // base64 characters per photo (about 500 KB)
const MAX_META = 100_000; // characters of case.json
const ID = /^(\d{4}-\d{2}-\d{2})T\d{2}-\d{2}-\d{2}-\d{3}Z-([a-z-]{2,20})$/;
const CONTRIBUTOR = /^[a-z0-9]{6,32}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const JPEG = '/9j/'; // FF D8 FF in base64
const PER_HOUR = 300; // fallback limit per IP and Worker instance, without LIMITER

class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

import { Room } from './room.js';

// Workers treats named exports as entrypoints: only the Durable Object class.
// (handle is there for the tests, with a stand-in for GitHub.)
export { Room };
export default {
  fetch: (request, env) => handle(request, env),
  handle,
};

const CODE = /^[A-HJ-NP-Z2-9]{6}$/;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0 or 1
const MAX_ROOM_BODY = 2000;

/** A new game code, like QX7K2M. */
function newCode() {
  return [...crypto.getRandomValues(new Uint8Array(6))].map((b) => CODE_LETTERS[b % 32]).join('');
}

/** The Worker's request handler; `gh` is fetch, swappable for tests. */
async function handle(request, env, gh = fetch) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const cors = allowed.includes(origin)
    ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
    : {};
  const reply = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors } });

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: cors['Access-Control-Allow-Origin'] ? 204 : 403,
      headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' },
    });
  }
  const path = request.url ? new URL(request.url).pathname : '/';
  if (path.startsWith('/rooms')) {
    if (!cors['Access-Control-Allow-Origin']) return reply(403, { error: 'origin not allowed' });
    try {
      return await rooms(request, env, path, cors, reply);
    } catch (err) {
      if (err instanceof Refusal) return reply(err.status, { error: err.message });
      console.error(err);
      return reply(502, { error: "The game server couldn't do that. Try again in a moment." });
    }
  }
  if (request.method !== 'POST') return reply(405, { error: 'POST a case' });
  if (!cors['Access-Control-Allow-Origin']) return reply(403, { error: 'origin not allowed' });
  if (!env.REPO || !env.GITHUB_TOKEN) return reply(500, { error: 'relay not set up' });

  try {
    await limit(request, env);
    const { meta, files } = await readCase(request);
    const [, day] = ID.exec(meta.id);
    const dir = `cases/${day}/${meta.id}`;
    await commitFiles(env, gh, dir, files, `Shared case ${meta.id}${meta.contributor ? ` (${meta.contributor})` : ''}`);
    return reply(200, { ok: true, path: dir });
  } catch (err) {
    if (err instanceof Refusal) return reply(err.status, { error: err.message });
    console.error(err);
    return reply(502, { error: 'could not store the case; try again later' });
  }
}

/**
 * Online games (room.js):
 *   POST /rooms { color, name }             a new game; answers its code and the player's seat
 *   POST /rooms/<code>/join { name, seat? }  take the other seat (or this phone's again)
 *   GET  /rooms/<code>/live?seat=…           the game's WebSocket
 */
async function rooms(request, env, path, cors, reply) {
  if (!env.ROOMS) return reply(501, { error: 'Online games are not set up on this relay.' });
  const m = /^\/rooms(?:\/([^/]+)(?:\/(join|live))?)?\/?$/.exec(path);
  if (!m) return reply(404, { error: 'no such thing' });
  const [, code, op] = m;
  const room = (c) => env.ROOMS.get(env.ROOMS.idFromName(c));
  const relay = (res) => new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json', ...cors } });

  if (!code) {
    if (request.method !== 'POST') return reply(405, { error: 'POST to start a game' });
    await limit(request, env);
    const body = await readSmallJson(request);
    for (let tries = 0; tries < 5; tries++) {
      const c = newCode();
      const res = await room(c).fetch('https://room/create', {
        method: 'POST',
        body: JSON.stringify({ code: c, color: body.color, name: body.name }),
      });
      if (res.status !== 409) return relay(res);
    }
    return reply(503, { error: 'Could not find a free game code. Try again.' });
  }
  if (!CODE.test(code)) return reply(404, { error: "There's no game with that code. Check it, or ask for a new one." });
  if (op === 'join') {
    if (request.method !== 'POST') return reply(405, { error: 'POST to join' });
    await limit(request, env);
    const body = await readSmallJson(request);
    return relay(await room(code).fetch('https://room/join', { method: 'POST', body: JSON.stringify({ name: body.name, seat: body.seat }) }));
  }
  if (op === 'live') {
    if (request.headers.get('Upgrade') !== 'websocket') return reply(426, { error: 'expected a WebSocket' });
    const seat = new URL(request.url).searchParams.get('seat') || '';
    return room(code).fetch(new Request(`https://room/live?seat=${encodeURIComponent(seat)}`, request));
  }
  return reply(404, { error: 'no such thing' });
}

async function readSmallJson(request) {
  const text = await request.text();
  if (text.length > MAX_ROOM_BODY) throw new Refusal(413, 'too big');
  try {
    const body = JSON.parse(text || '{}');
    return body && typeof body === 'object' ? body : {};
  } catch {
    throw new Refusal(400, 'not JSON');
  }
}

const hits = new Map(); // ip -> { n, since }

async function limit(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.LIMITER) {
    const { success } = await env.LIMITER.limit({ key: ip });
    if (!success) throw new Refusal(429, 'too many uploads; try again later');
    return;
  }
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.since > 3600_000) hits.set(ip, { n: 1, since: now });
  else if (++h.n > PER_HOUR) throw new Refusal(429, 'too many uploads; try again later');
}

/** Check the posted case. Returns { meta, files: [{ name, content, encoding }] }. */
async function readCase(request) {
  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY) throw new Refusal(413, 'case too big');
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Refusal(413, 'case too big');
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Refusal(400, 'not JSON');
  }
  const meta = body?.meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Refusal(400, 'no case data');
  if (meta.app !== 'KnightVision') throw new Refusal(400, 'not a KnightVision case');
  const m = typeof meta.id === 'string' && ID.exec(meta.id);
  if (!m || meta.kind !== m[2]) throw new Refusal(400, 'bad case id');
  if (meta.contributor != null && !(typeof meta.contributor === 'string' && CONTRIBUTOR.test(meta.contributor))) {
    throw new Refusal(400, 'bad contributor id');
  }
  const files = [];
  for (const which of ['before', 'after']) {
    const b64 = body[which];
    if (b64 == null) continue;
    if (typeof b64 !== 'string' || b64.length > MAX_PHOTO) throw new Refusal(413, `${which} photo too big`);
    if (!b64.startsWith(JPEG) || !BASE64.test(b64)) throw new Refusal(400, `${which} photo isn't a JPEG`);
    files.push({ name: `${which}.jpg`, content: b64, encoding: 'base64' });
  }
  if (!files.length) throw new Refusal(400, 'no photos');
  const json = JSON.stringify({ ...meta, received: new Date().toISOString() }, null, 1);
  if (json.length > MAX_META) throw new Refusal(413, 'case data too big');
  files.push({ name: 'case.json', content: json, encoding: 'utf-8' });
  return { meta, files };
}

/**
 * All of a case's files as one commit (Git Data API), so a half-uploaded case
 * never appears. If someone else's case lands first, commit on top of theirs.
 */
async function commitFiles(env, gh, dir, files, message) {
  const branch = env.BRANCH || 'main';
  const api = async (path, body = null, method = body ? 'POST' : 'GET') => {
    const res = await gh(`https://api.github.com/repos/${env.REPO}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'knightvision-relay',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res;
  };
  const ok = async (res, what) => {
    if (!res.ok) throw new Error(`${what}: GitHub said ${res.status}`);
    return res.json();
  };
  const tree = [];
  for (const f of files) {
    const blob = await ok(await api('/git/blobs', { content: f.content, encoding: f.encoding }), 'blob');
    tree.push({ path: `${dir}/${f.name}`, mode: '100644', type: 'blob', sha: blob.sha });
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const ref = await ok(await api(`/git/ref/heads/${branch}`), 'branch');
    const head = await ok(await api(`/git/commits/${ref.object.sha}`), 'head commit');
    const t = await ok(await api('/git/trees', { base_tree: head.tree.sha, tree }), 'tree');
    const commit = await ok(await api('/git/commits', { message, tree: t.sha, parents: [ref.object.sha] }), 'commit');
    const res = await api(`/git/refs/heads/${branch}`, { sha: commit.sha, force: false }, 'PATCH');
    if (res.ok) return commit.sha;
    if (res.status !== 422 && res.status !== 409) throw new Error(`update branch: GitHub said ${res.status}`);
    // The branch moved (another case landed meanwhile): try again on top of it.
  }
  throw new Error('the branch kept moving');
}
