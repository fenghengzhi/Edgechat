import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { CHUNK_BYTES, chunkCount, encode64, partBytes } from '../frontend/public/attachment-crypto.js';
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
