import assert from 'node:assert/strict';
import { createECDH, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSqlJs from 'sql.js';
import worker from '../worker/src/index.js';
import { notifyDmDevices } from '../worker/src/web-push.js';
import { createD1Adapter, createKvAdapter } from './support/d1.js';

const SQL = await initSqlJs();
const schema = readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8');
const configPath = '/api/push/huawei/config';
const registrationPath = '/api/push/huawei/subscription';
const appId = '123456789';
const oauth = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token';
const push = 'https://push-api.cloud.huawei.com/v1/' + appId + '/messages:send';
const message = { type: 'message', roomId: 10, messageId: 42, content: '**私人预览** [内容](https://private.example)' };
const device = () => ({ token: randomBytes(64).toString('base64url'), instance: randomUUID(), appId });
const success = () => Response.json({ code: '80000000' });
const credential = access_token => Response.json({ access_token, expires_in: 3600 });

function fixture(t) {
  const db = new SQL.Database();
  t.after(() => db.close());
  db.exec(schema);
  db.run(`INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES
    (1,'sender','小林','h','s'),(2,'recipient','小张','h','s'),(3,'third','小吴','h','s');
    INSERT INTO channels(id,name,kind,dm_key) VALUES(10,'dm','dm','1:2');
    INSERT INTO channel_members(channel_id,user_id) VALUES(10,1),(10,2);`);
  const env = {
    DB: createD1Adapter(db), SESSIONS: createKvAdapter(), HUAWEI_APP_ID: appId,
    HUAWEI_CLIENT_SECRET: randomBytes(32).toString('base64') + '+&%',
    EDGECHAT_ENCRYPTION_ACTIVE_KEY_ID: 'auto-v1', EDGECHAT_ENCRYPTION_KEY_1: randomBytes(32).toString('base64'),
  };
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  env.SESSIONS.list = async ({ prefix }) => ({ keys: env.SESSIONS.values.has(prefix)
    ? [{ name: prefix, expiration: expiry }] : [] });
  const [sender, receiver, other, second] = [1, 2, 3, 2].map(userId => {
    const token = randomUUID();
    env.SESSIONS.values.set(token, JSON.stringify({ userId, token, sessionVersion: 0 }));
    return token;
  });
  const request = (path, login, body, method = body ? 'POST' : 'GET') => worker.fetch(new Request('https://chat.example' + path, {
    method, headers: { 'Content-Type': 'application/json', ...(login && { Authorization: 'Bearer ' + login }) },
    ...(body && { body: JSON.stringify(body) }),
  }), env, { waitUntil() {} });
  const register = async (device, login = receiver) => (await request(registrationPath, login, device)).status;
  const unregister = async (device, login = receiver) => (await request(registrationPath, login, device, 'DELETE')).status;
  const rows = async () => (await env.DB.prepare('SELECT * FROM web_push_subscriptions').all()).results;
  const calls = [];
  const deliver = (event = message, handler = url => url === oauth ? credential('provider-oauth') : success(), userId = 1) =>
    notifyDmDevices(env, userId, event, (url, init) => {
      calls.push({ url, ...init });
      return handler(url, init);
    });
  const sent = () => calls.filter(entry => entry.url === push).map(entry => JSON.parse(entry.body).message);
  const warnings = t.mock.method(console, 'warn', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  return { env, db, request, register, unregister, sender, receiver, other, second, rows, calls, deliver, sent, warnings, errors };
}

test('Huawei push requires an authenticated app matching the configured provider, with no credential disclosure', async t => {
  const f = fixture(t);
  assert.equal((await f.request(configPath)).status, 401);
  assert.equal((await f.request(configPath + '?token=' + f.receiver)).status, 401);
  const response = await f.request(configPath, f.receiver);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { enabled: true, appId });
  const d = device();
  for (const params of [{ appId: 'wrong' }, { instance: 'not-an-instance' }, { token: '\n' + d.token },
    { mutedDmRoomIds: ['10'] }, { preview: 'true' }]) {
    assert.equal(await f.register({ ...d, ...params }), 400);
  }
  assert.equal(await f.register(d), 200);
  const raw = JSON.stringify(await f.rows());
  const logs = JSON.stringify(f.errors.mock.calls.map(c => c.arguments.map(String)));
  for (const value of [f.receiver, d.token, d.instance, f.env.HUAWEI_CLIENT_SECRET]) {
    assert.ok(!raw.includes(value) && !logs.includes(value));
  }
  delete f.env.HUAWEI_CLIENT_SECRET;
  assert.deepEqual(await (await f.request(configPath, f.receiver)).json(), { enabled: false, appId: '' });
  assert.equal(await f.register(d), 503);
  await f.deliver();
  assert.equal(f.calls.length, 0);
  assert.equal(f.warnings.mock.calls.length, 0);
  assert.equal(await f.unregister(d), 200);
  assert.equal((await f.rows()).length, 0);
});

test('HMS registration is login-scoped, handles rotation at the device cap and protects renewed bindings', async t => {
  const f = fixture(t);
  const d = device(), other = device();
  assert.equal(await f.register(d), 200);
  assert.equal(await f.register(other, f.other), 200);
  assert.equal(await f.register(d, f.other), 409);
  assert.equal(await f.unregister(d, f.other), 200);
  assert.equal(await f.unregister(d, f.second), 200);
  assert.equal(await f.unregister({ ...d, instance: randomUUID() }), 200);
  for (let i = 0; i < 7; i++) assert.equal(await f.register(device(), f.second), 200);
  assert.equal(await f.register(device()), 409);
  assert.equal(await f.register({ ...d, token: other.token, previousToken: d.token }), 409);
  assert.equal(await f.register({ ...device(), previousToken: d.token }), 409);
  const replacement = { ...d, token: device().token, previousToken: d.token };
  assert.equal(await f.register(replacement), 200);
  assert.equal((await f.rows()).length, 9);
  await f.deliver();
  assert.equal(f.sent().length, 8);
  assert.ok(f.sent().some(p => p.token[0] === replacement.token));
  assert.ok(!f.sent().some(p => p.token[0] === d.token || p.token[0] === other.token));
  assert.equal((await f.request('/api/auth/logout', f.receiver, {})).status, 200);
  assert.equal((await f.rows()).length, 8);
});

test('HMS system notifications work without VAPID, default to private text and include only string navigation extras', async t => {
  const f = fixture(t);
  const d = device();
  assert.equal(await f.register(d), 200);
  await f.deliver();
  const expiresAt = Date.now() + 35_000;
  for (const media of ['audio', 'video']) {
    const callId = randomUUID();
    await f.deliver({ type: 'call', roomId: 10, media, callId, expiresAt });
    const packet = f.sent().at(-1);
    const n = packet.android.notification;
    assert.equal(n.body, media === 'video' ? '视频来电' : '语音来电');
    assert.equal(n.notify_id, 45108);
    assert.ok(n.auto_clear > 0 && n.auto_clear <= 35_000);
    assert.equal(packet.android.ttl, n.auto_clear / 1000 + 's');
    assert.deepEqual(JSON.parse(packet.data), {
      type: 'call', instance: d.instance, recipientId: '2', roomId: '10', callId, media, expiresAt: String(expiresAt),
    });
  }
  assert.deepEqual(f.calls.map(c => c.url), [oauth, push, push, push]);
  const params = new URLSearchParams(f.calls[0].body);
  assert.equal(params.get('client_id'), appId);
  assert.equal(params.get('grant_type'), 'client_credentials');
  assert.equal(params.get('client_secret'), f.env.HUAWEI_CLIENT_SECRET);
  for (const request of f.calls) {
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'manual');
    if (request.url === oauth) continue;
    assert.equal(request.headers.Authorization, 'Bearer provider-oauth');
    const { android, token } = JSON.parse(request.body).message;
    assert.deepEqual(token, [d.token]);
    assert.equal(android.category, undefined);
    assert.equal(android.notification.visibility, 'PRIVATE');
    assert.equal(android.notification.foreground_show, false);
    assert.deepEqual(android.notification.click_action, { type: 3 });
    assert.doesNotMatch(request.body, /小林|私人预览|private.example/);
    assert.ok(!request.body.includes(f.receiver));
  }
  assert.deepEqual(JSON.parse(f.sent()[0].data), {
    type: 'message', instance: d.instance, recipientId: '2', roomId: '10', messageId: '42',
  });
});

test('previews require explicit opt-in, approved categories apply independently, and OAuth client ID can differ', async t => {
  const f = fixture(t);
  f.env.HUAWEI_CLIENT_ID = '987654321';
  f.env.HUAWEI_PUSH_CATEGORIES = 'IM,INVALID';
  assert.equal(await f.register({ ...device(), preview: true }), 200);
  await f.deliver();
  const call = { type: 'call', roomId: 10, callId: randomUUID(), media: 'video', expiresAt: Date.now() + 35_000 };
  await f.deliver(call);
  f.env.HUAWEI_PUSH_CATEGORIES = 'IM, VOIP';
  await f.deliver(call);
  assert.equal(new URLSearchParams(f.calls[0].body).get('client_id'), '987654321');
  assert.equal(f.calls[1].url, 'https://push-api.cloud.huawei.com/v1/987654321/messages:send');
  const packets = f.calls.slice(1).map(r => JSON.parse(r.body).message.android);
  assert.deepEqual(packets.map(p => p.category), ['IM', undefined, 'VOIP']);
  assert.equal(packets[0].notification.title, '小林');
  assert.equal(packets[0].notification.body, '私人预览 内容');
  assert.equal(packets[1].notification.title, '小林');
  assert.equal(packets[1].notification.body, '视频来电');
});

test('muted rooms, blocked users, expired or revoked logins and outdated invitations cannot trigger HMS', async t => {
  const f = fixture(t);
  const d = device();
  assert.equal(await f.register({ ...d, mutedDmRoomIds: [10] }), 200);
  await f.deliver();
  assert.equal(await f.register(d), 200);
  await f.deliver({ type: 'call', roomId: 10, media: 'video', callId: randomUUID(), expiresAt: Date.now() - 1000 });
  await f.deliver(message, undefined, 3);
  f.db.run('INSERT INTO user_blocks(blocker_id, blocked_id) VALUES (1,2)');
  await f.deliver();
  f.db.run('DELETE FROM user_blocks; UPDATE users SET session_version = 1 WHERE id=2');
  await f.deliver();
  f.db.run('UPDATE users SET session_version=0; UPDATE web_push_subscriptions SET valid_until=0');
  await f.deliver();
  assert.equal(f.calls.length, 0);
});

test('HMS retries stale OAuth only once and evicts only the rejected subscription version', async t => {
  const f = fixture(t);
  const d = device();
  assert.equal(await f.register(d), 200);
  let auth = 0;
  await f.deliver(message, url => {
    if (url === oauth) return credential('access-' + ++auth);
    return auth === 1 ? Response.json({ code: '80200001' }) : success();
  });
  assert.deepEqual(f.calls.map(c => c.url), [oauth, push, oauth, push]);
  assert.equal(f.calls[3].headers.Authorization, 'Bearer access-2');
  await f.deliver(message, url => url === oauth ? credential('access-3') : Response.json({ code: '80200003' }));
  assert.deepEqual(f.calls.slice(4).map(c => c.url), [push, oauth, push]);
  assert.equal(f.warnings.mock.calls.length, 1);
  assert.equal((await f.rows()).length, 1);
  await f.deliver();
  await f.deliver(message, async () => {
    await f.register({ ...d, instance: randomUUID() });
    return Response.json({ code: '80300007' });
  });
  assert.equal((await f.rows()).length, 1);
  assert.equal(await f.unregister(d), 200);
  assert.equal((await f.rows()).length, 1);
  await f.deliver(message, () => Response.json({ code: '80300007' }));
  assert.equal((await f.rows()).length, 0);
});

test('expired calls are discarded after a slow authorization and HMS credentials never follow redirects', async t => {
  const f = fixture(t);
  assert.equal(await f.register(device()), 200);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await f.deliver(message, () => Response.redirect('https://wrong.example', 307));
  assert.deepEqual(f.calls.map(c => c.url), [oauth]);
  assert.equal(f.calls[0].redirect, 'manual');
  const call = { type: 'call', roomId: 10, callId: randomUUID(), media: 'audio', expiresAt: now + 2000 };
  await f.deliver(call, () => {
    now += 3000;
    return credential('access');
  });
  assert.deepEqual(f.calls.map(c => c.url), [oauth, oauth]);
  assert.equal((await f.rows()).length, 1);
});

test('provider failures do not leak secrets, suppress Web Push delivery or remove valid devices', async t => {
  const f = fixture(t);
  const d = device();
  f.env.WEB_PUSH_VAPID_JWK = JSON.stringify(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }));
  f.env.WEB_PUSH_SUBJECT = 'https://chat.example';
  const endpoint = 'https://fcm.googleapis.com/fcm/send/example';
  const response = await f.request('/api/push/subscription', f.receiver, { endpoint, keys: {
    p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url'),
  } });
  assert.equal(response.status, 200);
  assert.equal(await f.register(d), 200);
  await f.deliver(message, url => {
    if (url === oauth) return credential('access');
    if (url === endpoint) return new Response(null, { status: 201 });
    throw new Error(d.token);
  });
  assert.deepEqual(f.calls.map(c => c.url).sort(), [oauth, push, endpoint].sort());
  assert.deepEqual(f.warnings.mock.calls.map(c => c.arguments), [['web_push_delivery_failed']]);
  assert.equal((await f.rows()).length, 2);
});

test('native receipts skip only the registered installation, session and event, never another phone', async t => {
  const { UserInbox } = await import('../worker/src/do/UserInbox.js');
  const f = fixture(t);
  const first = device(), second = device();
  assert.equal(await f.register(first), 200);
  assert.equal(await f.register(second, f.second), 200);
  const native = { close: t.mock.fn(), deserializeAttachment: () => ({ native: true, userId: 2, token: f.receiver }) };
  const browser = { deserializeAttachment: () => ({ userId: 2, token: f.second }) };
  const inbox = new UserInbox({ getWebSockets: () => [native, browser] }, f.env);
  const ack = (instance, fields) => JSON.stringify({ type: 'huawei_ack', roomId: 10, instance, ...fields });
  const probe = 'https://cfchat.internal/native-receipt';
  assert.equal((await inbox.fetch(new Request(probe, { method: 'POST' }))).status, 401);
  let checked = 0;
  f.env.USER_INBOX = {
    idFromName: name => name,
    get: id => ({ fetch: (url, init) => {
      assert.equal(id, 'user:2');
      assert.equal(url, probe);
      const query = JSON.parse(init.body);
      assert.ok(!init.body.includes(f.receiver) && !init.body.includes(first.token));
      assert.doesNotMatch(init.body, /私人预览/);
      checked++;
      const result = inbox.fetch(new Request(url, init));
      if (query.callId) setTimeout(() => inbox.webSocketMessage(native, ack(first.instance, { callId: query.callId })), 10);
      return result;
    } }),
  };
  await inbox.webSocketMessage(native, ack(first.instance, { messageId: 42 }));
  await inbox.webSocketMessage(native, ack(second.instance, { messageId: 42 }));
  await inbox.webSocketMessage(browser, ack(second.instance, { messageId: 42 }));
  await inbox.webSocketMessage(native, 'invalid json');
  const call = { type: 'call', callId: randomUUID(), roomId: 10, media: 'video', expiresAt: Date.now() + 30_000 };
  await Promise.all([f.deliver(), f.deliver(call)]);
  assert.equal(checked, 4);
  assert.deepEqual(f.sent().map(p => p.token[0]), [second.token, second.token]);
  assert.equal(inbox.pendingReceipts.size, 0);
  inbox.webSocketClose(native, 1000, 'done');
  assert.deepEqual(native.close.mock.calls[0].arguments, [1000, 'done']);
  await f.deliver({ ...message, messageId: 43 });
  assert.equal(f.sent().length, 4);
  f.env.USER_INBOX.get = () => { throw new Error('inbox unavailable'); };
  await f.deliver({ ...message, messageId: 44 });
  assert.equal(f.sent().length, 6);
});

test('only the expiring deployment challenge can verify OAuth and the health response never contains credentials', async t => {
  const { verifyHuaweiDeployment } = await import('../worker/src/huawei-push.js');
  const { hashOpaqueToken } = await import('../worker/src/mobile-session.js');
  const f = fixture(t);
  const challenge = randomBytes(32).toString('hex');
  const digest = await hashOpaqueToken(challenge);
  f.env.EDGECHAT_PUSH_PROBE = (Date.now() + 300_000) + ':' + digest;
  const send = t.mock.fn(() => credential('never-return-this'));
  assert.equal(await verifyHuaweiDeployment(f.env, undefined, send), undefined);
  assert.equal(await verifyHuaweiDeployment(f.env, randomBytes(32).toString('hex'), send), undefined);
  assert.equal(send.mock.calls.length, 0);
  assert.equal(await verifyHuaweiDeployment(f.env, challenge, send), true);
  assert.equal(send.mock.calls.length, 1);
  assert.equal(send.mock.calls[0].arguments[0], oauth);
  assert.equal(await verifyHuaweiDeployment(f.env, challenge, () => Response.json({ error: 'invalid' })), false);
  f.env.EDGECHAT_PUSH_PROBE = (Date.now() - 1) + ':' + digest;
  assert.equal(await verifyHuaweiDeployment(f.env, challenge, send), undefined);
  assert.equal(send.mock.calls.length, 1);
  assert.deepEqual(await (await f.request('/api/health', '')).json(), { ok: true });
});
