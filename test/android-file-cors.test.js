import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSqlJs from 'sql.js';
import worker from '../worker/src/index.js';
import { createSession } from '../worker/src/auth.js';
import { AUTHORIZATION_COLUMNS, AUTHORIZATION_JOIN } from '../worker/src/rbac/authorization.ts';
import { sealRawFileKey } from '../worker/src/storage/file-keys.ts';
import { createD1Adapter, createKvAdapter } from './support/d1.js';

const origin = 'https://localhost';
const key = `1/direct-v2/${crypto.randomUUID()}`;
const path = `https://chat.example/files/${encodeURIComponent(key)}`;

test('Android can read protected video ranges with explicit authorization and no cookies', async t => {
  const db = new (await initSqlJs()).Database();
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  db.run("INSERT INTO users (id, username, display_name, password_hash, password_salt) VALUES (1,'sender','Sender','x','x')");
  db.run("INSERT INTO uploaded_files (object_key, owner_user_id, content_type, size) VALUES (?,1,'video/mp4',4)", [key]);
  const env = {
    DB: createD1Adapter(db), SESSIONS: createKvAdapter(),
    EDGECHAT_ENCRYPTION_KEYRING: JSON.stringify({ activeKeyId: 'test', keys: { test: Buffer.alloc(32, 7).toString('base64') } }),
  };
  const filekey = await sealRawFileKey(env, new Uint8Array(32), key);
  env.FILES = {
    async head() { return { customMetadata: { filekey } }; },
    async get() { return { body: new Blob([new Uint8Array(20)]).stream() }; },
  };
  const user = await env.DB.prepare(`SELECT u.*, ${AUTHORIZATION_COLUMNS} FROM users u ${AUTHORIZATION_JOIN}`).first();
  const { token } = await createSession(env, user);
  const authorization = `Bearer ${token}`;
  const request = (method, headers) => worker.fetch(new Request(path, { method, headers: { origin, ...headers } }), env, {});
  const preflight = await request('OPTIONS', {
    'access-control-request-method': 'GET',
    'access-control-request-headers': 'authorization,range,x-edgechat-file,x-edgechat-proxy',
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET,HEAD');
  assert.equal(preflight.headers.get('access-control-allow-headers').toLowerCase(), 'authorization,range,x-edgechat-file,x-edgechat-proxy');
  for (const other of ['https://localhost.evil.test', 'http://localhost', 'https://localhost:8080', 'null']) {
    assert.equal((await request('OPTIONS', { origin: other })).headers.get('access-control-allow-origin'), null);
  }

  const acl = await request('HEAD', { authorization, 'x-edgechat-file': 'access' });
  assert.equal(acl.status, 204);
  assert.equal(acl.headers.get('x-edgechat-file'), 'granted');
  const descriptor = await request('GET', { authorization, 'x-edgechat-file': 'descriptor', 'x-edgechat-proxy': 'v2' });
  assert.equal(descriptor.headers.get('x-edgechat-descriptor'), 'proxy-v2');
  const chunk = await request('GET', { authorization, 'x-edgechat-file': 'ciphertext-v2', range: 'bytes=0-19' });
  assert.equal(chunk.status, 206);
  assert.equal(chunk.headers.get('content-range'), 'bytes 0-19/20');
  assert.equal((await chunk.arrayBuffer()).byteLength, 20);

  const denied = await request('HEAD', { cookie: `__Host-session=${token}`, 'x-edgechat-file': 'access' });
  assert.equal(denied.status, 403);
  for (const response of [acl, descriptor, chunk, denied]) {
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('access-control-allow-credentials'), null);
    const exposed = response.headers.get('access-control-expose-headers').toLowerCase().split(',');
    for (const header of ['content-range', 'content-disposition', 'x-edgechat-size', 'x-edgechat-descriptor', 'x-edgechat-file']) {
      assert.ok(exposed.includes(header));
    }
  }
});
