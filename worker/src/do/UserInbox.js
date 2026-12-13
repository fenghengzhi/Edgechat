import { isVerifiedInternalRequest, parseVerifiedUserId } from '../verified-identity.js';
import { durableObjectHealth } from '../maintenance/do-health.ts';
import { handleCallLease } from '../calls/lease.ts';
import { validateSession } from '../session.js';
import { hashOpaqueToken } from '../mobile-session.js';
import { createMessageMarkdownParser, markdownToPlainText } from '../../../shared/message-markdown.ts';

let previewMarkdown;

function receiptKey(hash, { instance, roomId, messageId, callId }) {
  if (!hash || !Number.isSafeInteger(roomId) || roomId < 1 ||
    typeof instance !== 'string' || !/^[0-9a-f-]{36}$/i.test(instance)) return null;
  const prefix = `${hash}:${instance}:${roomId}`;
  if (Number.isSafeInteger(messageId) && messageId > 0 && callId === undefined) return prefix + ':m:' + messageId;
  if (typeof callId === 'string' && /^[0-9a-f-]{36}$/i.test(callId) && messageId === undefined) return prefix + ':c:' + callId;
  return null;
}

function nativeMessage(payload) {
  previewMarkdown ??= createMessageMarkdownParser();
  return JSON.stringify({ ...payload, contentPreview: markdownToPlainText(previewMarkdown, payload.contentPreview) });
}

async function checkSession(env, token) {
  try {
    return await validateSession(env, token);
  } catch {
    // 存储暂时不可用时跳过本次投递，下一轮重新校验，不影响其他会话。
    console.error('inbox broadcast validation failed');
    return null;
  }
}

export class UserInbox {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.connections = new Set(state.getWebSockets());
    this.receipts = new Map();
    this.pendingReceipts = new Map();
  }

  // Dispatch of WebSocket events and push runs in parallel. A short bounded
  // buffer handles either arrival order. Losing the buffer only causes HMS
  // to be used, never the loss of a notification.
  async webSocketMessage(socket, packet) {
    if (!this.connections.has(socket) || typeof packet !== 'string' || packet.length > 300) return;
    const meta = socket.deserializeAttachment();
    if (!meta?.native || !meta.token) return;
    let ack;
    try { ack = JSON.parse(packet); } catch { return; }
    if (ack?.type !== 'huawei_ack') return;
    const key = receiptKey(await hashOpaqueToken(meta.token), ack);
    if (!key) return;
    this.receipts.set(key, Date.now());
    if (this.receipts.size > 256) this.receipts.delete(this.receipts.keys().next().value);
    this.pendingReceipts.get(key)?.(true);
  }

  async awaitNativeReceipt(query) {
    const key = receiptKey(query.sessionHash, query);
    if (!key) return false;
    if (this.receipts.get(key) > Date.now() - 10000) return true;
    if (this.pendingReceipts.size >= 128 || this.pendingReceipts.has(key)) return false;
    if (![...this.connections].some(socket => socket.deserializeAttachment()?.native)) return false;
    return new Promise(resolve => {
      const done = handled => {
        clearTimeout(timer);
        this.pendingReceipts.delete(key);
        resolve(handled);
      };
      const timer = setTimeout(() => done(false), 1400);
      this.pendingReceipts.set(key, done);
    });
  }

  async broadcast(payload) {
    const packet = JSON.stringify(payload);
    let preview;
    // 消息预览与通话信令都可能包含私密信息。多个标签页只在本次通知内共享校验。
    const validations = new Map();
    await Promise.all([...this.connections].map(async socket => {
      try {
        const { token, userId, native } = socket.deserializeAttachment() ?? {};
        if (!validations.has(token)) {
          validations.set(token, checkSession(this.env, token));
        }
        const auth = await validations.get(token);
        if (!auth || !this.connections.has(socket)) return;
        if (!auth.ok || auth.session.userId !== userId) {
          this.connections.delete(socket);
          socket.close(4401, 'session_invalid');
          return;
        }
        if (native) {
          if (payload.type === 'room_message') {
            preview ??= nativeMessage(payload);
            socket.send(preview);
            return;
          }
          // Android 后台只负责通知。SDP 和 ICE 由通话界面自己的连接处理。
          if (!payload.type?.startsWith('call_') || payload.type === 'call_signal' || payload.calleeId !== userId) return;
        }
        socket.send(packet);
      } catch {
        this.connections.delete(socket);
      }
    }));
  }

  async fetch(request) {
    const health = durableObjectHealth(request, 'UserInbox');
    if (health) return health;
    const lease = await handleCallLease(request, this.state.storage);
    if (lease) return lease;
    const url = new URL(request.url);

    if (url.pathname === '/connect') {
      const userId = parseVerifiedUserId(request);
      const token = url.searchParams.get('token');
      if (!userId || !token) {
        return new Response('Unauthorized', { status: 401 });
      }

      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected websocket', { status: 426 });
      }

      const native = url.searchParams.get('native') === '1';
      const recover = native || url.searchParams.get('recover') === '1';
      const currentCall = recover ? await this.state.storage.get('callLease') : null;
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ userId, token, native });
      this.connections.add(server);
      // 只给重连客户端提示通话房间。是否仍在响铃及接听者身份由 /pending 再确认。
      const ready = { protocolVersion: 1, type: 'ready' };
      if (currentCall?.expiresAt > Date.now()) ready.pendingRoomId = currentCall.roomId;
      server.send(JSON.stringify(ready));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/native-receipt' && request.method === 'POST') {
      if (!isVerifiedInternalRequest(request)) return new Response('Unauthorized', { status: 401 });
      return Response.json({ handled: await this.awaitNativeReceipt(await request.json()) });
    }

    if (url.pathname === '/notify' && request.method === 'POST') {
      if (!isVerifiedInternalRequest(request)) {
        return new Response('Unauthorized', { status: 401 });
      }

      const payload = await request.json();
      await this.broadcast(payload);
      return Response.json({ ok: true });
    }

    return new Response('Not Found', { status: 404 });
  }

  webSocketClose(ws, code, reason) {
    this.connections.delete(ws);
    // 当前兼容日期早于 2026-04-07，运行时不会自动回复对端的关闭帧。
    ws.close(code, reason);
  }

  webSocketError(ws) {
    this.connections.delete(ws);
  }
}
