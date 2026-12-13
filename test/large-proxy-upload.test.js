import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { cachedAttachment } from '../frontend/public/attachment-cache.js';
import { CHUNK_BYTES, chunkCount, cipherSize, decode64, encode64, partBytes } from '../frontend/public/attachment-crypto.js';
import { downloadAttachment } from '../frontend/public/attachment-download.js';
import { saveUploadedFile } from '../worker/src/api/upload.js';
import { getUploadedFileMetadata } from '../worker/src/data/uploaded-files.js';
import { isDirectFile, serveDirectFile } from '../worker/src/storage/direct-read.ts';
import { createD1Adapter } from './support/d1.js';

const limit = 50 * 1024 * 1024;
const video = 'video/mp4';
const session = { userId: 1 };

// Generate only the requested slice. Distinct edge bytes expose off-by-one range errors.
function attachment(size = limit) {
  return {
    name: 'clip.mp4', type: video, size,
    arrayBuffer() { assert.fail('proxy tried to buffer the entire file'); },
    slice(start, end) {
      const length = Math.min(end, size) - start;
      assert.ok(length > 0 && length <= CHUNK_BYTES);
      const bytes = new Uint8Array(length);
      bytes[0] = 1 + start / CHUNK_BYTES;
      bytes[length - 1] = 101 + start / CHUNK_BYTES;
      return new Blob([bytes]);
    },
  };
}

async function fixture(t, failPart) {
  const sql = new (await initSqlJs()).Database();
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  sql.exec("INSERT INTO users (id, username, display_name, password_hash, password_salt) VALUES (1,'u','U','x','x')");
  const state = { aborted: 0, completed: 0 };
  let object, encrypted;
  const FILES = {
    async createMultipartUpload(key, { customMetadata }) {
      const parts = [];
      state.key = key;
      return {
        async uploadPart(partNumber, data) {
          if (partNumber === failPart) throw new Error('simulated R2 failure');
          const part = new Blob([data]);
          assert.equal(part.size, partBytes(limit, partNumber - 1));
          parts[partNumber - 1] = part;
          return { partNumber, etag: `etag-${partNumber}` };
        },
        async complete(manifest) {
          assert.deepEqual(manifest, Array.from({ length: chunkCount(limit) }, (_, i) =>
            ({ partNumber: i + 1, etag: `etag-${i + 1}` })));
          state.completed++;
          encrypted = new Blob(parts);
          object = { key, size: encrypted.size, customMetadata };
          return object;
        },
        async abort() { state.aborted++; },
      };
    },
    async head(key) { return key === object?.key ? object : null; },
    async get(key, { range }) {
      assert.equal(key, object.key);
      return { body: encrypted.slice(range.offset, range.offset + range.length).stream() };
    },
  };
  const env = { DB: createD1Adapter(sql), FILES, MAX_FILE_SIZE: String(limit), ALLOWED_FILE_TYPES: 'video/',
    EDGECHAT_ENCRYPTION_KEYRING: JSON.stringify({ activeKeyId: 'test', keys: { test: encode64(new Uint8Array(32).fill(9)) } }) };
  return { env, state };
}

test('R2 proxy accepts exactly 50 MiB without direct credentials and decrypts ranges across parts', async t => {
  const { env, state } = await fixture(t);
  await assert.rejects(saveUploadedFile(env, session, attachment(limit + 1)), { status: 413 });
  assert.equal(state.key, undefined);
  const { file } = await saveUploadedFile(env, session, attachment());
  assert.ok(isDirectFile(file.key));
  assert.equal(state.completed, 1);
  assert.equal(state.aborted, 0);
  const meta = await getUploadedFileMetadata(env.DB, file.key);
  assert.deepEqual(meta, { filename: 'clip.mp4', contentType: video, size: limit });
  for (const [range, expected] of [
    [`bytes=${CHUNK_BYTES - 1}-${CHUNK_BYTES + 1}`, [101, 2, 0]],
    ['bytes=-1', [100 + chunkCount(limit)]],
  ]) {
    const request = new Request('https://example.com', { headers: { range } });
    const response = await serveDirectFile(env, file.key, meta, request, 'attachment');
    assert.equal(response.status, 206);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.from(expected));
  }
});

test('R2 proxy aborts an interrupted multipart upload without publishing it', async t => {
  const { env, state } = await fixture(t, 2);
  await assert.rejects(saveUploadedFile(env, session, attachment()), /simulated R2 failure/);
  assert.equal(state.aborted, 1);
  assert.equal(state.completed, 0);
  assert.equal(await getUploadedFileMetadata(env.DB, state.key), null);
});

test('large proxy videos can be decrypted by the browser without direct R2 credentials', async t => {
  const { env } = await fixture(t);
  const { file } = await saveUploadedFile(env, session, attachment());
  const meta = await getUploadedFileMetadata(env.DB, file.key);
  const url = `https://chat.test/files/${encodeURIComponent(file.key)}?token=test-session`;
  const serve = request => serveDirectFile(env, file.key, meta, request, 'inline');
  const get = headers => serve(new Request(url, { headers }));
  const total = cipherSize(limit);
  const stride = partBytes(limit, 0);
  const last = chunkCount(limit) - 1;
  const partRange = i => `bytes=${i * stride}-${i * stride + partBytes(limit, i) - 1}`;

  await t.test('only opted-in clients receive a private per-file descriptor', async () => {
    for (const optIn of [{ 'x-edgechat-file': 'descriptor' }, { 'x-edgechat-proxy': 'v2' }]) {
      const plain = await get({ ...optIn, range: 'bytes=-1' });
      assert.equal(plain.status, 206);
      assert.equal(plain.headers.get('content-type'), video);
      assert.equal(plain.headers.has('x-edgechat-descriptor'), false);
      assert.deepEqual(new Uint8Array(await plain.arrayBuffer()), Uint8Array.of(101 + last));
    }
    const response = await get({ 'x-edgechat-file': 'descriptor', 'x-edgechat-proxy': 'v2' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-edgechat-descriptor'), 'proxy-v2');
    assert.match(response.headers.get('cache-control'), /no-store/);
    const info = await response.json();
    assert.equal(info.key, file.key);
    assert.equal(info.size, limit);
    assert.equal(info.headers['content-type'], video);
    assert.equal(decode64(info.secret).length, 32);
    assert.equal('url' in info, false);
    assert.equal(JSON.stringify(info).includes('test-session'), false);
  });

  await t.test('ciphertext ranges must describe exactly one whole encrypted part', async t => {
    const read = t.mock.method(env.FILES, 'get');
    for (const range of [
      null, 'bytes=0-', 'bytes=-1', 'bytes=0-1,3-4', 'bytes=0-NaN',
      `bytes=1-${stride}`, `bytes=0-${stride - 2}`, `bytes=0-${2 * stride - 1}`,
      `bytes=${last * stride}-${total}`, `bytes=${total}-${total + 1}`,
    ]) {
      const response = await get({ 'x-edgechat-file': 'ciphertext-v2', ...(range ? { range } : {}) });
      assert.equal(response.status, 416, String(range));
      assert.equal(response.headers.get('content-range'), `bytes */${total}`);
    }
    assert.equal(read.mock.callCount(), 0);
  });

  await t.test('cross-part seeks and the last byte fetch only the required encrypted ranges', async t => {
    const ranges = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, 'GET');
      assert.equal(request.url, url);
      const response = await serve(request);
      if (request.headers.get('x-edgechat-file') === 'descriptor') {
        assert.equal(response.headers.get('x-edgechat-descriptor'), 'proxy-v2');
      } else {
        assert.equal(request.headers.get('x-edgechat-file'), 'ciphertext-v2');
        const range = request.headers.get('range');
        ranges.push(range);
        assert.equal(response.status, 206);
        assert.equal(response.headers.get('content-type'), 'application/octet-stream');
        assert.match(response.headers.get('cache-control'), /no-store/);
        assert.equal(response.headers.get('content-range'), `${range.replace('=', ' ')}/${total}`);
      }
      return response;
    });
    for (const [range, expected, parts] of [
      [`bytes=${CHUNK_BYTES - 1}-${CHUNK_BYTES + 1}`, [101, 2, 0], [0, 1]],
      ['bytes=-1', [101 + last], [last]],
    ]) {
      const response = await downloadAttachment(new Request(url, { headers: { range } }));
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-type'), video);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.from(expected));
      assert.deepEqual(ranges.splice(0), parts.map(partRange));
    }
  });

  await t.test('persist whole verified chunks across tiny seeks and cancellation', async t => {
    const entries = new Map();
    const store = {
      async getEntry(_owner, key) { return entries.get(key); },
      async putEntry(_owner, key, data) { entries.set(key, data); return true; },
      async deleteEntry(_owner, key) { entries.delete(key); },
    };
    const ranges = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'HEAD') {
        return new Response(null, { status: 204, headers: { 'x-edgechat-file': 'granted' } });
      }
      if (request.headers.get('x-edgechat-file') === 'ciphertext-v2') ranges.push(request.headers.get('range'));
      return serve(request);
    });
    const read = range => cachedAttachment(new Request(url, { headers: { range } }), {}, downloadAttachment, store);
    const byte = async offset => new Uint8Array(await (await read(`bytes=${offset}-${offset}`)).arrayBuffer());
    assert.deepEqual(new Uint8Array(await (await read('bytes=-1')).arrayBuffer()), Uint8Array.of(101 + last));
    assert.deepEqual(await byte(last * CHUNK_BYTES), Uint8Array.of(1 + last));
    assert.deepEqual(ranges, [partRange(last)]);
    const reader = (await read('bytes=0-')).body.getReader();
    assert.equal((await reader.read()).value[0], 1);
    await reader.cancel();
    assert.deepEqual(await byte(CHUNK_BYTES - 1), Uint8Array.of(101));
    assert.deepEqual(ranges, [partRange(last), partRange(0)]);
    assert.equal([...entries.values()].filter(v => v instanceof ArrayBuffer).length, 10);
    assert.deepEqual(await byte(CHUNK_BYTES), Uint8Array.of(2));
    assert.deepEqual(ranges, [partRange(last), partRange(0), partRange(1)]);
  });

  await t.test('only the interrupted part is retried and revoked access stops the download', async t => {
    const ranges = [];
    let failure;
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const request = new Request(input, init);
      if (request.headers.get('x-edgechat-file') === 'descriptor') return serve(request);
      const range = request.headers.get('range');
      ranges.push(range);
      if (failure === 'revoked') return new Response('Forbidden', { status: 403 });
      if (ranges.length === 2) {
        if (failure === 'unavailable') return new Response('Unavailable', { status: 503 });
        // A successful status and correct range header can still hide a dropped body.
        return new Response(new Uint8Array(20), {
          status: 206, headers: { 'content-range': `${range.replace('=', ' ')}/${total}` },
        });
      }
      return serve(request);
    });
    const request = new Request(url, { headers: { range: `bytes=${CHUNK_BYTES - 1}-${CHUNK_BYTES}` } });
    for (failure of ['unavailable', 'truncated']) {
      const response = await downloadAttachment(request);
      assert.equal(response.status, 206);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(101, 2));
      assert.deepEqual(ranges.splice(0), [0, 1, 1].map(partRange));
    }
    failure = 'revoked';
    const response = await downloadAttachment(request);
    assert.equal(response.status, 403);
    assert.deepEqual(ranges, [partRange(0)]);
  });
});
