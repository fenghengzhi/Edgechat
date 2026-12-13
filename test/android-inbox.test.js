import assert from 'node:assert/strict';
import test from 'node:test';
import { UserInbox } from '../worker/src/do/UserInbox.js';
import { forwardInboxConnection } from '../worker/src/do-bridge.js';
import { extractSessionToken } from '../worker/src/session-cookie.ts';
import { createInternalHeaders } from '../worker/src/verified-identity.js';

function socket(meta) {
  return {
    meta, packets: [],
    serializeAttachment(value) { this.meta = value; },
    deserializeAttachment() { return this.meta; },
    send(packet) { this.packets.push(JSON.parse(packet)); },
    close(code) { this.code = code; },
  };
}

test('native inbox reconnect gets only a current call room hint, web ready frames stay unchanged', async t => {
  const OriginalResponse = globalThis.Response;
  const originalPair = globalThis.WebSocketPair;
  t.after(() => {
    globalThis.Response = OriginalResponse;
    if (originalPair) globalThis.WebSocketPair = originalPair;
    else delete globalThis.WebSocketPair;
  });
  // Node's Response rejects WebSocket upgrade status 101. Only replace the Workers handshake.
  globalThis.Response = class extends OriginalResponse {
    constructor(body, options) {
      if (options?.status === 101) return options;
      super(body, options);
    }
  };
  globalThis.WebSocketPair = class {
    constructor() { return [{}, socket()]; }
  };
  let expiresAt = Date.now() + 30_000;
  let server;
  const inbox = new UserInbox({
    getWebSockets: () => [],
    acceptWebSocket: value => { server = value; },
    storage: { get: async key => {
      assert.equal(key, 'callLease');
      return { roomId: 5, expiresAt, callId: 'private' };
    } },
  }, {});
  async function connect(query) {
    const request = new Request('https://site.test/api/inbox/ws' + query, {
      headers: { Authorization: 'Bearer valid', Upgrade: 'websocket' },
    });
    const response = await forwardInboxConnection({
      request, principal: { userId: 2, token: extractSessionToken(request) },
      env: { USER_INBOX: { idFromName: n => n, get: () => inbox } },
    });
    assert.equal(response.status, 101);
    return server.packets[0];
  }
  const ready = { type: 'ready', protocolVersion: 1 };
  assert.deepEqual(await connect(''), ready);
  assert.deepEqual(await connect('?recover=1'), { ...ready, pendingRoomId: 5 });
  assert.equal(server.meta.native, false);
  assert.deepEqual(await connect('?native=1'), { ...ready, pendingRoomId: 5 });
  assert.deepEqual(server.meta, { userId: 2, token: 'valid', native: true });
  expiresAt = Date.now() - 1;
  assert.deepEqual(await connect('?native=1'), ready);
});

test('native inbox checks sessions, strips Markdown and skips caller events and signaling', async () => {
  const web = socket({ userId: 2, token: 'valid' });
  const native = socket({ ...web.meta, native: true });
  const expired = socket({ ...native.meta, token: 'expired' });
  const inbox = new UserInbox({ getWebSockets: () => [web, native, expired] }, {
    SESSIONS: { get: async token => token === 'valid' ? JSON.stringify({ userId: 2, sessionVersion: 0, isAdmin: false }) : null },
    DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [{ username: 'bob', session_version: 0 }] }) }) }) },
  });
  async function notify(event) {
    const response = await inbox.fetch(new Request('https://cfchat.internal/notify', {
      method: 'POST', headers: createInternalHeaders(), body: JSON.stringify(event),
    }));
    assert.equal(response.status, 200);
  }
  const message = { type: 'room_message', contentPreview: '**hi** [there](https://example.com)', messageId: 8 };
  await notify(message);
  assert.deepEqual(web.packets[0], message);
  assert.deepEqual(native.packets[0], { ...message, contentPreview: 'hi there' });
  assert.equal(expired.code, 4401);
  assert.equal(expired.packets.length, 0);
  await notify({ type: 'call_signal', calleeId: 2, signal: { sdp: 'v=0' } });
  await notify({ type: 'call_invite', calleeId: 3 });
  await notify({ type: 'authorization_changed' });
  for (const type of ['call_invite', 'call_negotiate', 'call_ended']) await notify({ type, calleeId: 2 });
  assert.deepEqual(native.packets.map(event => event.type), ['room_message', 'call_invite', 'call_negotiate', 'call_ended']);
  assert.equal(web.packets.length, 7);
});
