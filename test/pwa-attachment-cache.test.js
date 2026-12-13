import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedAttachment } from '../frontend/public/attachment-cache.js';
import { plaintextRange } from '../frontend/public/attachment-crypto.js';

const MiB = 1024 * 1024;
const url = 'https://chat.example/files/42%2Fdirect-v2%2F150a60c1-9128-4646-9af2-051195da01d9';
const token = 'never-store-this-secret';
const owner = { id: 42 };
const granted = () => new Response(null, { status: 204, headers: { 'x-edgechat-file': 'granted' } });

function fixture(t, { size = 3 * MiB + 19, legacy = false } = {}) {
  const source = new Uint8Array(size);
  for (let i = 0; i < size; i++) source[i] = (i + Math.floor(i / MiB)) % 237;
  const entries = new Map();
  const key = (session, name) => `${session.id}:${name}`;
  const store = {
    async firstStoredIndex(session, names) { return names.findIndex(name => entries.has(key(session, name))); },
    async getEntry(session, name) { return entries.get(key(session, name)) ?? null; },
    async putEntry(session, name, data) {
      assert.doesNotMatch(name, /token|never-store|^https/);
      if (data instanceof ArrayBuffer) assert.ok(data.byteLength <= MiB);
      else assert.deepEqual(Object.keys(data).sort(), ['disposition', 'size', 'type']);
      entries.set(key(session, name), data);
      return true;
    },
    async deleteEntry(session, name) { entries.delete(key(session, name)); },
  };
  const probe = t.mock.method(globalThis, 'fetch', async request => {
    assert.equal(request.method, 'HEAD');
    assert.equal(request.headers.get('x-edgechat-file'), 'access');
    assert.equal(request.headers.has('range'), false);
    assert.equal(request.cache, 'no-store');
    return granted();
  });
  const gets = [];
  const download = async request => {
    const header = request.headers.get('range');
    gets.push(header);
    const range = plaintextRange(legacy ? null : header, size);
    if (!range) return new Response(null, { status: 416 });
    const headers = {
      'content-type': legacy ? 'image/jpeg' : 'video/mp4', 'content-disposition': 'inline; filename="test"',
      'cache-control': 'private, no-store', 'x-private': token,
    };
    if (range.partial) headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
    else headers[legacy ? 'x-edgechat-size' : 'content-length'] = String(size);
    // The transport can split a block or cross its boundary in a single read.
    let offset = range.start;
    const stream = new ReadableStream({
      pull(controller) {
        const next = Math.min(offset + 39001, range.end + 1);
        controller.enqueue(source.slice(offset, next));
        offset = next;
        if (offset > range.end) controller.close();
      },
    });
    return new Response(stream, { status: range.partial ? 206 : 200, headers });
  };
  const get = (range, account = owner, path = `${url}?token=${token}`) =>
    cachedAttachment(new Request(path, { headers: range ? { range } : {} }), account, download, store);
  return { get, source, gets, probe, entries, store };
}

test('private attachments reuse encrypted blocks across seeks after an ACL check, including offline', async t => {
  const { get, source, gets, probe, entries } = fixture(t);
  const first = await get();
  assert.equal(first.headers.get('x-private'), null);
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), source);
  assert.equal(entries.size, 5);
  const seek = await get(`bytes=${MiB - 1}-${MiB + 1}`);
  assert.equal(seek.status, 206);
  assert.equal(seek.headers.get('content-range'), `bytes ${MiB - 1}-${MiB + 1}/${source.length}`);
  assert.deepEqual(new Uint8Array(await seek.arrayBuffer()), source.slice(MiB - 1, MiB + 2));
  assert.equal((await get('bytes=999999999-')).status, 416);
  assert.equal(probe.mock.callCount(), 2);
  probe.mock.mockImplementation(async () => { throw new TypeError('offline'); });
  assert.deepEqual(new Uint8Array(await (await get('bytes=-5')).arrayBuffer()), source.slice(-5));
  assert.deepEqual(new Uint8Array(await (await get()).arrayBuffer()), source);
  assert.deepEqual(gets, [null]);
});

test('partial responses cache complete blocks and refill missing ranges without replaying the prefix', async t => {
  const { get, source, gets, entries } = fixture(t);
  const first = await get(`bytes=0-${MiB - 1}`);
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), source.slice(0, MiB));
  assert.deepEqual(new Uint8Array(await (await get()).arrayBuffer()), source);
  assert.equal(gets[1], `bytes=${MiB}-${source.length - 1}`);
  const block = [...entries.keys()].find(id => id.endsWith(':2'));
  entries.delete(block);
  const start = 2 * MiB - 3;
  const end = 2 * MiB + 64;
  const seek = await get(`bytes=${start}-${end}`);
  assert.deepEqual(new Uint8Array(await seek.arrayBuffer()), source.slice(start, end + 1));
  assert.equal(gets[2], `bytes=${2 * MiB}-${3 * MiB - 1}`);
  assert.equal(entries.has(block), true);
});

test('seeking back across a cache hole downloads only the gap before a stored video tail', async t => {
  const { get, source, gets } = fixture(t);
  await (await get(`bytes=${2 * MiB}-`)).arrayBuffer();
  assert.deepEqual(new Uint8Array(await (await get()).arrayBuffer()), source);
  assert.deepEqual(gets, [`bytes=${2 * MiB}-`, `bytes=0-${2 * MiB - 1}`]);
});

test('legacy 200 responses support range playback even when a block was evicted', async t => {
  const { get, source, gets, entries } = fixture(t, { legacy: true, size: MiB + 11 });
  const first = await get('bytes=0-');
  assert.equal(first.status, 200);
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), source);
  entries.delete([...entries.keys()].find(id => id.endsWith(':1')));
  const seek = await get('bytes=-16');
  assert.equal(seek.status, 206);
  assert.deepEqual(new Uint8Array(await seek.arrayBuffer()), source.slice(-16));
  assert.deepEqual(new Uint8Array(await (await get()).arrayBuffer()), source);
  assert.equal(gets.length, 2);
});

test('cancelling an early media preload does not publish a truncated block', async t => {
  const { get, entries, source } = fixture(t);
  const reader = (await get('bytes=0-')).body.getReader();
  const { value } = await reader.read();
  assert.ok(value.length < MiB);
  await reader.cancel();
  assert.equal(entries.size, 0);
  assert.deepEqual(new Uint8Array(await (await get()).arrayBuffer()), source);
});

test('revocation purges cached data and never falls back to stale content on an HTTP error', async t => {
  const { get, entries, probe } = fixture(t, { size: 10 });
  await (await get()).arrayBuffer();
  assert.equal(entries.size, 2);
  probe.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  assert.equal((await get()).status, 503);
  probe.mock.mockImplementation(async () => new Response(null, { status: 403 }));
  assert.equal((await get()).status, 403);
  assert.equal(entries.size, 0);
});

test('token URLs, public avatars and different accounts do not share cache entries', async t => {
  const { get, gets, entries, source, store } = fixture(t, { legacy: true, size: 56 });
  for (const response of [await get(), await get(null, owner, url), await get(null, { id: 77 }), await get(null, null)]) {
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), source);
  }
  assert.equal(entries.size, 6);
  assert.equal(gets.length, 4);
  store.getEntry = store.putEntry = async () => { throw new Error('storage unavailable'); };
  assert.deepEqual(new Uint8Array(await (await get()).arrayBuffer()), source);
  assert.equal(gets.length, 5);
});

test('explicit full-video retry replaces cached bytes and respects revoked access', async t => {
  const { get, source, entries, store } = fixture(t, { size: 4 });
  await (await get()).arrayBuffer();
  const retry = new Request(`${url}?token=${token}`, { cache: 'reload' });
  const fresh = new Uint8Array(source).fill(42);
  const response = await cachedAttachment(retry, owner, async request => {
    assert.equal(request.headers.get('range'), null);
    return new Response(fresh, { headers: {
      'content-type': 'video/mp4', 'content-disposition': 'inline', 'x-edgechat-size': '4',
    } });
  }, store);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), fresh);
  assert.deepEqual(new Uint8Array(await (await get()).arrayBuffer()), fresh);
  const denied = await cachedAttachment(retry, owner, async () => new Response(null, { status: 403 }), store);
  assert.equal(denied.status, 403);
  assert.equal(entries.size, 0);
});
