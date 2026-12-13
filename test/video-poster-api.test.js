import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { createSession } from '../worker/src/auth.js';
import { isEncryptedAttachment } from '../worker/src/encryption.js';
import { runScheduledGc } from '../worker/src/gc.js';
import worker from '../worker/src/index.js';
import { AUTHORIZATION_COLUMNS, AUTHORIZATION_JOIN } from '../worker/src/rbac/authorization.ts';
import { POSTER_SUFFIX, prepareVideoPoster } from '../worker/src/storage/video-poster.js';
import { createD1Adapter, createKvAdapter } from './support/d1.js';

const SQL = await initSqlJs();
const jpeg = Uint8Array.of(255, 216, 255, 224, 0, 2, 255, 217);
const poster = new File([jpeg], 'poster.jpg', { type: 'image/jpeg' });

async function fixture(t) {
  const sql = new SQL.Database();
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  sql.run(`INSERT INTO users(id, username, display_name, password_hash, password_salt) VALUES
    (1, 'owner', 'Owner', 'hash', 'salt'), (2, 'reader', 'Reader', 'hash', 'salt')`);
  const objects = new Map();
  const reads = [];
  const env = {
    DB: createD1Adapter(sql),
    SESSIONS: createKvAdapter(),
    EDGECHAT_ENCRYPTION_KEYRING: JSON.stringify({ activeKeyId: 'test', keys: { test: Buffer.alloc(32, 7).toString('base64') } }),
    FILES: {
      async put(key, bytes) { objects.set(key, bytes); },
      async delete(key) { objects.delete(key); },
      async get(key) {
        reads.push(key);
        const bytes = objects.get(key);
        return bytes ? { async arrayBuffer() { return bytes.buffer; }, writeHttpMetadata() {} } : null;
      },
    },
  };
  const { results } = await env.DB.prepare(`SELECT u.*, ${AUTHORIZATION_COLUMNS} FROM users u ${AUTHORIZATION_JOIN} ORDER BY u.id`).all();
  const sessions = await Promise.all(results.map(user => createSession(env, user)));
  const call = (path, user = 1, body = null, headers = {}) => worker.fetch(new Request(`https://chat.test${path}`, {
    method: body ? 'POST' : 'GET', body, headers: user ? { ...headers, authorization: `Bearer ${sessions[user - 1].token}` } : headers,
  }), env, {});
  const upload = async (withPoster = true, v1 = false, bytes = 'test-only') => {
    const form = new FormData();
    form.set('file', new File([bytes], 'movie.mp4', { type: 'video/mp4' }));
    if (withPoster) {
      form.set('poster', poster);
      form.set('durationMs', '137415');
    }
    if (v1) form.set('clientUploadId', crypto.randomUUID());
    const res = await call(v1 ? '/api/v1/uploads' : '/api/upload', 1, form);
    assert.equal(res.status, v1 ? 201 : 200);
    return (await res.json()).file.key;
  };
  return { sql, objects, reads, env, upload, call };
}

test('poster previews require current video access, never download video bytes, and remain encrypted at rest', async t => {
  const { sql, objects, reads, upload, call } = await fixture(t);
  const key = await upload();
  const sidecar = key + POSTER_SUFFIX;
  const url = `/api/video-poster?key=${encodeURIComponent(key)}`;
  assert.equal(objects.size, 2);
  assert.equal(isEncryptedAttachment(objects.get(sidecar)), true);
  assert.equal((await call(url, 0)).status, 401);
  assert.equal((await call(url, 2)).status, 403);
  assert.equal((await call(`${url}&cached=1`, 2)).status, 403);
  assert.deepEqual(await (await call(`${url}&cached=1`)).json(), { unchanged: true });
  assert.deepEqual(reads, []);

  sql.run("INSERT INTO channels(id, kind, name) VALUES (72, 'private', 'test')");
  sql.run("INSERT INTO channel_members(channel_id, user_id, role) VALUES (72, 2, 'member')");
  sql.run('INSERT INTO messages(channel_id, sender_id, attachment_key) VALUES (72, 1, ?)', [key]);
  const result = await call(url, 2);
  assert.equal(result.status, 200);
  assert.match(result.headers.get('cache-control'), /private, no-store/);
  assert.deepEqual(await result.json(), { poster: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`, durationMs: 137415 });
  sql.run('DELETE FROM channel_members WHERE user_id = 2 AND channel_id = 72');
  assert.equal((await call(`${url}&cached=1`, 2)).status, 403);
  assert.equal((await call(`/files/${encodeURIComponent(sidecar)}`)).status, 403);
  assert.deepEqual(reads, [sidecar]);
});

test('a multipart video preview does not read, sign or decrypt the parent object', async t => {
  const { env, reads, upload, call } = await fixture(t);
  const size = 20 * 1024 * 1024 + 1;
  env.MAX_FILE_SIZE = String(size);
  env.FILES.createMultipartUpload = async () => ({
    async uploadPart(partNumber) { return { partNumber, etag: `etag-${partNumber}` }; },
    async complete(parts) { assert.equal(parts.length, 3); },
  });
  const key = await upload(true, false, new Uint8Array(size));
  assert.match(key, /^1\/direct-v2\//);
  const res = await call(`/api/video-poster?key=${encodeURIComponent(key)}`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).durationMs, 137415);
  assert.deepEqual(reads, [key + POSTER_SUFFIX]);
});

test('old video previews have no automatic fallback to the parent file', async t => {
  const { reads, upload, call } = await fixture(t);
  const key = await upload(false);
  const res = await call(`/api/video-poster?key=${encodeURIComponent(key)}`);
  assert.deepEqual(await res.json(), { poster: null, durationMs: 0 });
  assert.deepEqual(reads, [key + POSTER_SUFFIX]);
});

test('legacy video reads authorize first and only transfer missing plaintext ranges', async t => {
  const { reads, upload, call } = await fixture(t);
  const key = await upload(false);
  const path = `/files/${encodeURIComponent(key)}`;
  const read = headers => call(path, 1, null, headers);
  assert.equal((await call(path, 2, null, { range: 'bytes=2-' })).status, 403);
  assert.deepEqual(reads, []);
  for (const headers of [{}, { range: 'bytes=2-', 'if-range': '"no-match"' }]) {
    const full = await read(headers);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(await full.text(), 'test-only');
  }
  for (const [range, span, expected] of [['bytes=5-', '5-8', 'only'], ['bytes=2-4', '2-4', 'st-'], ['bytes=-2', '7-8', 'ly']]) {
    const partial = await read({ range });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), `bytes ${span}/9`);
    assert.equal(partial.headers.get('content-length'), String(expected.length));
    assert.equal(partial.headers.get('x-edgechat-size'), '9');
    assert.equal(partial.headers.get('content-type'), 'video/mp4');
    assert.match(partial.headers.get('cache-control'), /private, no-store/);
    assert.equal(await partial.text(), expected);
  }
  const invalid = await read({ range: 'bytes=9-' });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */9');
  assert.equal(invalid.body, null);
});

test('only bounded JPEGs and positive integer duration metadata accompany videos', async () => {
  const big = new File([new Uint8Array(128 * 1024 + 1)], 'poster.jpg', { type: 'image/jpeg' });
  const bad = new File(['<svg/>'], 'poster.jpg', { type: 'image/jpeg' });
  for (const [file, ms, type] of [[big, 100, 'video/mp4'], [bad, 100, 'video/mp4'], [poster, 100, 'audio/mpeg'],
    [poster, 0, 'video/mp4'], [poster, 'oops', 'video/mp4'], [poster, 13.4, 'video/mp4']]) {
    await assert.rejects(prepareVideoPoster(file, ms, type), { status: 400 });
  }
});

test('GC removes posters with videos, including hard-deleted accounts and retried R2 deletes', async t => {
  const { sql, objects, upload, env } = await fixture(t);
  const key = await upload(true, true);
  const sidecar = key + POSTER_SUFFIX;
  assert.equal(objects.has(sidecar), true);
  sql.run("UPDATE uploaded_files SET created_at = datetime('now', '-2 day')");
  const remove = env.FILES.delete;
  env.FILES.delete = async path => {
    if (path === sidecar) throw new Error('R2 unavailable');
    return remove(path);
  };
  await runScheduledGc(env);
  assert.deepEqual([...objects.keys()], [sidecar]);
  const pending = await env.DB.prepare('SELECT object_key, retry_count FROM pending_r2_delete').first();
  assert.deepEqual(pending, { object_key: sidecar, retry_count: 1 });
  env.FILES.delete = remove;
  sql.run('UPDATE pending_r2_delete SET next_retry_at = CURRENT_TIMESTAMP');
  await runScheduledGc(env);
  assert.equal(objects.size, 0);
  await upload();
  assert.equal(objects.size, 2);
  sql.run("UPDATE users SET deleted_at = datetime('now', '-64 day') WHERE id = 1");
  await runScheduledGc(env);
  assert.equal(objects.size, 0);
});
