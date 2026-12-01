// The photo relay (tools/relay/worker.js), with a stand-in for GitHub.

import { test, assert, eq } from './harness.js';
import relay from '../tools/relay/worker.js';

const ENV = { REPO: 'someone/tuning', GITHUB_TOKEN: 'secret-token', ALLOWED_ORIGINS: 'https://app.test, http://localhost:8766' };
const JPEG = '/9j/4AAQSkZJRgABAQ==';
const META = { id: '2026-12-02T08-15-30-123Z-board', kind: 'board', app: 'KnightVision', contributor: 'abc123xyz', fen: 'start' };

/** A GitHub stand-in: records calls; the branch update fails `conflicts` times first. */
function fakeGitHub({ conflicts = 0 } = {}) {
  const calls = [];
  let n = 0;
  const gh = async (url, init) => {
    const path = url.replace('https://api.github.com/repos/someone/tuning', '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method, auth: init.headers.Authorization, body });
    const json = (status, b) => new Response(JSON.stringify(b), { status });
    if (path === '/git/blobs') return json(201, { sha: `blob${++n}` });
    if (path === '/git/ref/heads/main') return json(200, { object: { sha: `head${calls.length}` } });
    if (path.startsWith('/git/commits/')) return json(200, { tree: { sha: 'basetree' } });
    if (path === '/git/trees') return json(201, { sha: 'newtree' });
    if (path === '/git/commits') return json(201, { sha: 'newcommit' });
    if (path === '/git/refs/heads/main') return conflicts-- > 0 ? json(422, {}) : json(200, {});
    return json(404, {});
  };
  return { gh, calls };
}

// A stand-in request: browsers drop the Origin header from a Request they
// build, but Workers see it.
const request = (method, origin, body = null) => ({
  method,
  headers: new Headers({ Origin: origin, 'Content-Type': 'application/json' }),
  text: async () => body,
});
const post = (body, { origin = 'https://app.test' } = {}) => request('POST', origin, JSON.stringify(body));

test('relay: a case is committed as one commit with its photos and data', async () => {
  const { gh, calls } = fakeGitHub();
  const res = await relay.handle(post({ meta: META, before: JPEG, after: JPEG }), ENV, gh);
  eq(res.status, 200);
  eq(res.headers.get('Access-Control-Allow-Origin'), 'https://app.test');
  const tree = calls.find((c) => c.path === '/git/trees').body.tree.map((t) => t.path);
  const dir = 'cases/2026-12-02/2026-12-02T08-15-30-123Z-board';
  eq(tree, [`${dir}/before.jpg`, `${dir}/after.jpg`, `${dir}/case.json`]);
  assert(calls.every((c) => c.auth === 'Bearer secret-token'), 'its own token');
  const data = JSON.parse(calls[2].body.content);
  eq([data.contributor, data.fen], ['abc123xyz', 'start']);
  assert(data.received, 'stamped when received');
  eq(calls.at(-1).body, { sha: 'newcommit', force: false });
});

test('relay: if another case lands first, it commits again on top', async () => {
  const { gh, calls } = fakeGitHub({ conflicts: 1 });
  const res = await relay.handle(post({ meta: META, before: JPEG }), ENV, gh);
  eq(res.status, 200);
  eq(calls.filter((c) => c.path === '/git/refs/heads/main').length, 2);
  eq(calls.filter((c) => c.path === '/git/blobs').length, 2, 'photos sent once');
});

test('relay: refuses other sites, junk and oversized photos; answers the browser preflight', async () => {
  const { gh, calls } = fakeGitHub();
  const status = async (body, opts) => (await relay.handle(post(body, opts), ENV, gh)).status;
  eq(await status({ meta: META, before: JPEG }, { origin: 'https://evil.test' }), 403);
  eq(await status({ meta: { ...META, app: 'Other' }, before: JPEG }), 400);
  eq(await status({ meta: { ...META, id: '../../etc' }, before: JPEG }), 400);
  eq(await status({ meta: { ...META, kind: 'unsure' }, before: JPEG }), 400, 'kind must match the id');
  eq(await status({ meta: { ...META, contributor: 'Bad ID!' }, before: JPEG }), 400);
  eq(await status({ meta: META, before: 'iVBORw0KGgo=' }), 400, 'a PNG is not a JPEG');
  eq(await status({ meta: META }), 400, 'no photos');
  eq(await status({ meta: META, before: JPEG + 'A'.repeat(800_000) }), 413);
  eq(calls.length, 0, 'nothing reached GitHub');
  const pre = await relay.handle(request('OPTIONS', 'http://localhost:8766'), ENV, gh);
  eq([pre.status, pre.headers.get('Access-Control-Allow-Origin')], [204, 'http://localhost:8766']);
});

test('relay: a GitHub failure is a retry-later error, never a refusal', async () => {
  const res = await relay.handle(post({ meta: META, before: JPEG }), ENV, async () => new Response('{}', { status: 500 }));
  eq(res.status, 502);
});
