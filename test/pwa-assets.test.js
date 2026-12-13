import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createAssetCache } from '../frontend/public/asset-cache.js';
import { createSiteEntry } from '../worker/src/stealth/entry.ts';

const origin = 'https://chat.test';
const script = '/assets/index-A_1bCD23.js';
const vendor = '/vendor/vditor/dist/js/lute/lute.min.js';
const marker = 'X-EdgeChat-Public-Assets';

function harness(t) {
  const storage = new Map();
  const files = { '/manifest.json': '{}', [script]: 'first', [vendor]: 'editor' };
  const calls = [];
  const scope = { location: { origin } };
  const cacheStorage = {
    async open(name) {
      if (!storage.has(name)) storage.set(name, new Map());
      const entries = storage.get(name);
      return {
        async put(path, response) { entries.set(path, response); },
        async match(path) { return entries.get(path)?.clone(); },
      };
    },
    async keys() { return [...storage.keys()]; },
    async delete(name) { return storage.delete(name); },
    async match(path, { cacheName }) { return storage.get(cacheName)?.get(path)?.clone(); },
  };
  const state = { online: true, gated: false, denied: false, resets: 0 };
  async function network(input, options) {
    if (!state.online) throw new Error('offline');
    const path = typeof input === 'string' ? input : new URL(input.url).pathname;
    calls.push(path);
    if (options) assert.equal(options.credentials, 'omit');
    if (state.gated) return new Response('gate');
    if (state.denied) return new Response('denied', { status: 403 });
    const headers = { [marker]: '1', 'Content-Type': files[path] ? 'text/javascript' : 'text/html' };
    return new Response(files[path] || '<meta name="app-session" content="1">', { headers });
  }
  for (const [name, value] of Object.entries({ self: scope, caches: cacheStorage, fetch: network })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
    globalThis[name] = value;
  }
  function build(revision) {
    const hashes = Object.fromEntries(Object.entries(files).map(([path, body]) =>
      [path, createHash('sha256').update(body).digest('base64url')]));
    return createAssetCache({ revision, files: hashes, shell: `public shell ${revision}` }, () => state.resets++);
  }
  async function get(assets, path, mode = 'cors', headers = {}) {
    const waiting = [];
    let result;
    assets.handle({
      request: { url: new URL(path, origin).href, mode, method: 'GET', headers: new Headers(headers) },
      waitUntil(task) { waiting.push(task); },
      respondWith(response) { result = response; },
    });
    const response = await result;
    await Promise.all(waiting);
    return response;
  }
  return { state, calls, files, storage, build, get };
}

test('offline pages use only the unsigned shell and never replay sessions, admin or gateway HTML', async t => {
  const { state, calls, build, get, storage } = harness(t);
  const assets = build('one');
  await assets.install();
  assert.deepEqual(calls, ['/manifest.json', script]);
  assert.match(await (await get(assets, '/', 'navigate')).text(), /app-session/);
  state.online = false;
  assert.equal(await (await get(assets, '/?notificationRoomId=9', 'navigate')).text(), 'public shell one');
  const js = await get(assets, script);
  assert.equal(js.headers.get('X-EdgeChat-Bytes'), '5');
  assert.equal(await js.text(), 'first');
  await assert.rejects(get(assets, '/admin/users', 'navigate'), /offline/);
  for (const path of ['/files/1', '/api/site', `${script}?token=test`, `https://other.test${script}`]) {
    assert.equal(await get(assets, path), undefined);
  }
  assert.equal(await get(assets, script, 'cors', { Authorization: 'Bearer secret' }), undefined);
  state.online = true;
  state.gated = true;
  assert.equal(await (await get(assets, '/', 'navigate')).text(), 'gate');
  assert.equal(storage.size, 0);
  assert.equal(state.resets, 1);
  assert.equal(await get(assets, script), undefined);
  state.online = false;
  await assert.rejects(get(assets, '/', 'navigate'), /offline/);
});

test('asset changes rotate the shell, carry forward verified lazy chunks and only prune this app’s old builds', async t => {
  const { state, calls, files, storage, build, get } = harness(t);
  storage.set('another-cache', new Map());
  const first = build('a');
  await first.install();
  assert.equal(await (await get(first, vendor)).text(), 'editor');
  files[script] = 'updated';
  calls.length = 0;
  const next = build('b');
  await next.install();
  assert.deepEqual(calls, ['/manifest.json', script]);
  await next.activate();
  assert.deepEqual([...storage.keys()], ['another-cache', 'edgechat-assets-b']);
  state.online = false;
  assert.equal(await (await get(next, script)).text(), 'updated');
  assert.equal(await (await get(next, vendor)).text(), 'editor');
  assert.equal(await (await get(next, '/', 'navigate')).text(), 'public shell b');
});

test('interrupted installs and wrong chunk digests never publish an incomplete offline shell', async t => {
  const { state, build, get, files } = harness(t);
  const assets = build('a');
  state.online = false;
  await assets.install();
  await assert.rejects(get(assets, '/', 'navigate'), /offline/);
  state.online = true;
  files[script] = 'wrong';
  await assets.install();
  state.online = false;
  await assert.rejects(get(assets, '/', 'navigate'), /offline/);
  state.online = true;
  files[script] = 'first';
  await get(assets, '/', 'navigate');
  state.online = false;
  assert.equal(await (await get(assets, '/', 'navigate')).text(), 'public shell a');
  state.online = true;
  state.denied = true;
  assert.equal((await get(assets, '/', 'navigate')).status, 403);
});

test('only hashed public assets allow long HTTP caching, HTML and SPA fallbacks remain private', async () => {
  const entry = createSiteEntry(() => { throw new Error('No API calls expected'); });
  const env = {
    DB: { prepare: () => ({ all: async () => ({ results: [] }) }) },
    ASSETS: { fetch: async request => new Response('content', { headers: {
      'Content-Type': new URL(request.url).pathname === script ? 'text/javascript' : 'text/html',
    } }) },
  };
  const get = path => entry(new Request(origin + path), env, {});
  const js = await get(script);
  assert.equal(js.headers.get(marker), '1');
  assert.match(js.headers.get('Cache-Control'), /immutable/);
  for (const path of ['/', '/assets/missing-12345678.js', `${script}?token=test`]) {
    assert.equal((await get(path)).headers.get('Cache-Control'), 'private, no-store');
  }
});
