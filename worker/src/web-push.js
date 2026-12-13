import { buildPushPayload } from '@block65/webcrypto-web-push';
import { decryptSecretValue, encryptSecretValue } from './encryption.js';
import { ApiError } from './errors.js';
import { activeUserSql } from './user-status.js';
import { hashOpaqueToken } from './mobile-session.js';
import { createHuaweiSender, huaweiAppId, huaweiEndpointId } from './huawei-push.js';
import { publicFileUrl } from './utils.js';
import { normalizeContentType } from './attachment-metadata.js';
import { createMessageMarkdownParser, markdownToPlainText } from '../../shared/message-markdown.ts';
import { isGroupChannelKind } from '../../shared/group-channel.ts';

const maxDevices = 8;
let previewMarkdown;

function shortText(value, limit) {
  const chars = Array.from(String(value || '').replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim());
  return chars.length <= limit ? chars.join('') : chars.slice(0, limit - 1).join('') + '…';
}

function attachmentKind(attachment) {
  if (!attachment) return '';
  if (attachment.kind === 'voice') return 'voice';
  const type = normalizeContentType(attachment.type).split('/')[0];
  return ['image', 'video', 'audio'].includes(type) ? type : 'file';
}

function notificationPayload(event, sender) {
  const senderName = shortText(sender.display_name, 64) || shortText(sender.username, 64);
  const payload = { type: event.type, roomId: event.roomId, senderName };
  // Avatars currently referenced by a user profile already allow an anonymous
  // read. Bound the encoded path so one unusually long key never drops a push.
  if (sender.avatar_key && sender.avatar_key.length <= 1024) {
    const url = publicFileUrl(sender.avatar_key);
    if (url.length <= 1024) payload.avatarUrl = url;
  }
  if (event.type === 'call') {
    return { ...payload, callId: event.callId, media: event.media, expiresAt: event.expiresAt };
  }
  const kind = attachmentKind(event.attachment);
  previewMarkdown ??= createMessageMarkdownParser();
  const preview = shortText(markdownToPlainText(previewMarkdown, (event.content || '').slice(0, 4096)), 120)
    || (kind === 'file' ? shortText(event.attachment.name, 120) : '');
  return { ...payload, messageId: event.messageId, preview, ...(kind && { attachmentKind: kind }) };
}

function encode(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decode(value, length) {
  if (typeof value !== 'string' || value.length !== Math.ceil(length * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Invalid base64url key');
  }
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}

export function pushConfig(env) {
  if (!env.WEB_PUSH_VAPID_JWK || !env.WEB_PUSH_SUBJECT) return null;
  try {
    const key = JSON.parse(env.WEB_PUSH_VAPID_JWK);
    const subject = new URL(env.WEB_PUSH_SUBJECT);
    if (key.kty !== 'EC' || key.crv !== 'P-256' || !['https:', 'mailto:'].includes(subject.protocol)) return null;
    const publicKey = encode([4, ...decode(key.x, 32), ...decode(key.y, 32)]);
    decode(key.d, 32);
    return { publicKey, privateKey: key.d, subject: subject.href };
  } catch {
    return null;
  }
}

function validatedEndpoint(value) {
  if (typeof value === 'string' && value.length <= 2048) {
    try {
      const url = new URL(value);
      // The Android distributor uses a random ntfy UnifiedPush topic. Never
      // forward requests to custom servers or accept arbitrary publish options.
      const unifiedPush = url.hostname === 'ntfy.sh' && /^\/up[A-Za-z0-9_-]{12}$/.test(url.pathname)
        && url.search === '?up=1';
      const allowed = url.hostname === 'fcm.googleapis.com' || url.hostname === 'updates.push.services.mozilla.com'
        || url.hostname === 'web.push.apple.com' || url.hostname.endsWith('.web.push.apple.com')
        || url.hostname.endsWith('.notify.windows.com') || unifiedPush;
      if (allowed && url.protocol === 'https:' && !url.username && !url.password && !url.port
        && !url.hash && url.pathname.length > 1) return url.href;
    } catch { /* Invalid URL. */ }
  }
  throw new ApiError('不支持此浏览器的推送服务地址', 400);
}

function subscriptionContext(userId, endpointId) {
  return `web-push:${userId}:${endpointId}`;
}

function mutedRooms(muted = []) {
  if (!Array.isArray(muted) || muted.length > 1024 || !muted.every(id => Number.isSafeInteger(id) && id > 0)) {
    throw new ApiError('静音会话列表无效', 400);
  }
  return [...new Set(muted)];
}

function groupModes(value) {
  // Older APKs have neither group preference sync nor group notification routing.
  // An explicit empty map opts the installation into the default (all messages).
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 1024 ||
    !Object.entries(value).every(([key, mode]) => /^(public|private):[1-9]\d*$/.test(key) &&
      Number.isSafeInteger(Number(key.split(':')[1])) && ['all', 'mentions', 'none'].includes(mode))) {
    throw new ApiError('群聊通知设置无效', 400);
  }
  return value;
}

async function validateSubscription(body) {
  const endpoint = validatedEndpoint(body?.endpoint);
  try {
    const p256dh = decode(body.keys.p256dh, 65);
    if (p256dh[0] !== 4) throw new Error();
    await crypto.subtle.importKey('raw', p256dh, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    decode(body.keys.auth, 16);
  } catch {
    throw new ApiError('推送订阅密钥无效', 400);
  }
  const mutedDmRoomIds = mutedRooms(body.mutedDmRoomIds ?? []);
  const expirationTime = body.expirationTime ?? null;
  if (expirationTime !== null && (!Number.isFinite(expirationTime) || expirationTime <= Date.now())) {
    throw new ApiError('推送订阅已失效', 400);
  }
  return { endpoint, expirationTime, keys: { p256dh: body.keys.p256dh, auth: body.keys.auth }, mutedDmRoomIds };
}

async function sessionExpiry(env, session) {
  const expiry = Date.parse(session.expiresAt);
  if (Number.isFinite(expiry)) return expiry;
  // Web sessions use a KV TTL. Only the absolute expiry and a hash are kept in D1.
  const { keys } = await env.SESSIONS.list({ prefix: session.token, limit: 1 });
  const kvKey = keys.find(key => key.name === session.token);
  if (!kvKey?.expiration) throw new ApiError('登录信息暂时无法确认，请稍后重试', 503);
  return kvKey.expiration * 1000;
}

export async function savePushSubscription(env, session, body) {
  if (!pushConfig(env)) throw new ApiError('服务器尚未配置 Web Push', 503);
  const subscription = await validateSubscription(body);
  await storeSubscription(env, session, await hashOpaqueToken(subscription.endpoint), subscription);
}

async function boundHuaweiDevice(env, session, endpointId, instance) {
  const row = await env.DB.prepare(`SELECT endpoint_id, subscription FROM web_push_subscriptions
    WHERE endpoint_id = ? AND user_id = ? AND session_hash = ?`)
    .bind(endpointId, session.userId, await hashOpaqueToken(session.token)).first();
  if (!row) return null;
  const stored = JSON.parse(await decryptSecretValue(env, row.subscription, subscriptionContext(session.userId, endpointId)));
  return stored.provider === 'huawei' && stored.instance === instance ? row : null;
}

export async function saveHuaweiSubscription(env, session, body) {
  const appId = huaweiAppId(env);
  if (!appId) throw new ApiError('服务器尚未配置华为推送', 503);
  if (body?.appId !== appId) throw new ApiError('华为应用 ID 与服务器不匹配', 400);
  const { token, previousToken, instance, preview = false, groupPreview = false } = body;
  if (typeof preview !== 'boolean' || typeof groupPreview !== 'boolean') throw new ApiError('华为推送预览选项无效', 400);
  const endpointId = await huaweiEndpointId(token, instance);
  const previous = previousToken && previousToken !== token
    ? await boundHuaweiDevice(env, session, await huaweiEndpointId(previousToken, instance), instance) : null;
  await storeSubscription(env, session, endpointId, {
    provider: 'huawei', appId, token, instance, preview, mutedDmRoomIds: mutedRooms(body.mutedDmRoomIds),
    groupModes: groupModes(body.groupModes), groupPreview,
  }, previous);
}

export async function removeHuaweiSubscription(env, session, body) {
  const endpointId = await huaweiEndpointId(body?.token, body?.instance);
  const row = await boundHuaweiDevice(env, session, endpointId, body.instance);
  if (row) await env.DB.prepare('DELETE FROM web_push_subscriptions WHERE endpoint_id = ? AND subscription = ?')
    .bind(endpointId, row.subscription).run();
}

async function storeSubscription(env, session, endpointId, subscription, previous = null) {
  const [sessionHash, expiry] = await Promise.all([hashOpaqueToken(session.token), sessionExpiry(env, session)]);
  const sealed = await encryptSecretValue(env, JSON.stringify(subscription), subscriptionContext(session.userId, endpointId));
  const validUntil = Math.floor(Math.min(expiry, subscription.expirationTime ?? expiry));
  // A rotated HMS token replaces its exact previous subscription in the same
  // transaction. An ownership conflict must leave the old binding intact.
  const [, write] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM web_push_subscriptions WHERE
      (user_id = ?1 AND (session_version != ?2 OR valid_until <= ?3)) OR (endpoint_id = ?4 AND valid_until <= ?3)`)
      .bind(session.userId, session.sessionVersion, Date.now(), endpointId),
    env.DB.prepare(`INSERT INTO web_push_subscriptions
      (endpoint_id, user_id, session_hash, session_version, valid_until, subscription, device_session_id)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE (SELECT COUNT(*) FROM web_push_subscriptions WHERE user_id = ?2) < ?8
        OR EXISTS (SELECT 1 FROM web_push_subscriptions WHERE endpoint_id = ?1 AND user_id = ?2)
        OR EXISTS (SELECT 1 FROM web_push_subscriptions WHERE endpoint_id = ?9 AND subscription = ?10 AND user_id = ?2)
      ON CONFLICT(endpoint_id) DO UPDATE SET session_hash = excluded.session_hash, session_version = excluded.session_version,
        valid_until = excluded.valid_until, subscription = excluded.subscription, device_session_id = excluded.device_session_id
        WHERE user_id = excluded.user_id`)
      .bind(endpointId, session.userId, sessionHash, session.sessionVersion, validUntil, sealed, session.deviceSessionId ?? null,
        maxDevices, previous?.endpoint_id ?? null, previous?.subscription ?? null),
    ...(previous ? [env.DB.prepare(`DELETE FROM web_push_subscriptions WHERE endpoint_id = ? AND subscription = ?
      AND EXISTS (SELECT 1 FROM web_push_subscriptions WHERE endpoint_id = ? AND subscription = ?)`)
      .bind(previous.endpoint_id, previous.subscription, endpointId, sealed)] : []),
  ]);
  if (!write.meta.changes) throw new ApiError('该推送订阅已绑定其他账号或设备数量已达上限', 409);
}

export async function pushSubscriptionStatus(env, session, endpoint) {
  const endpointId = await hashOpaqueToken(validatedEndpoint(endpoint));
  const sessionHash = await hashOpaqueToken(session.token);
  const row = await env.DB.prepare(`SELECT 1 FROM web_push_subscriptions
    WHERE endpoint_id = ? AND user_id = ? AND session_hash = ? AND session_version = ? AND valid_until > ?`)
    .bind(endpointId, session.userId, sessionHash, session.sessionVersion, Date.now()).first();
  return Boolean(row);
}

export async function removePushSubscription(env, session, endpoint) {
  const endpointId = await hashOpaqueToken(validatedEndpoint(endpoint));
  await env.DB.prepare('DELETE FROM web_push_subscriptions WHERE endpoint_id = ? AND user_id = ?')
    .bind(endpointId, session.userId).run();
}

export async function removeSessionPushSubscriptions(env, session) {
  await env.DB.prepare('DELETE FROM web_push_subscriptions WHERE user_id = ? AND (session_hash = ? OR device_session_id = ?)')
    .bind(session.userId, await hashOpaqueToken(session.token), session.deviceSessionId ?? null).run();
}

async function readSubscription(env, row) {
  return JSON.parse(await decryptSecretValue(env, row.subscription, subscriptionContext(row.user_id, row.endpoint_id)));
}

async function deliver(env, row, event, vapid, send, huawei) {
  const subscription = await readSubscription(env, row);
  if (subscription.mutedDmRoomIds.includes(event.roomId)) return;
  if (subscription.provider === 'huawei') return huawei?.(row, subscription, event);
  if (!vapid) return;
  const endpoint = validatedEndpoint(subscription.endpoint);
  const ttl = Math.min(3600, Math.floor((Math.min(row.valid_until, event.expiresAt ?? Infinity) - Date.now()) / 1000));
  if (ttl < 1) return;
  const init = await buildPushPayload({
    data: { ...event, recipientId: row.user_id },
    options: { ttl, urgency: event.type === 'call' ? 'high' : 'normal' },
  }, subscription, vapid);
  // workerd supports manual redirects. A 3xx is a delivery failure and must
  // never forward the signed payload to a location supplied by the provider.
  const response = await send(endpoint, { ...init, redirect: 'manual', signal: AbortSignal.timeout(8000) });
  if (response.status === 404 || response.status === 410) {
    await env.DB.prepare('DELETE FROM web_push_subscriptions WHERE endpoint_id = ? AND subscription = ?')
      .bind(row.endpoint_id, row.subscription).run();
  } else if (!response.ok) {
    throw new Error('Push service declined notification');
  }
}

const activeSubscription = `u.deleted_at IS NULL AND ${activeUserSql('u')}
  AND p.session_version = u.session_version AND p.valid_until > ?3
  AND (p.device_session_id IS NULL OR EXISTS (SELECT 1 FROM device_sessions d WHERE d.id = p.device_session_id
    AND d.user_id = u.id AND d.revoked_at IS NULL AND d.session_version = u.session_version AND d.expires_at > CURRENT_TIMESTAMP))`;

export async function notifyDmDevices(env, senderId, event, send = fetch) {
  const vapid = pushConfig(env);
  const huawei = createHuaweiSender(env, send);
  if (!vapid && !huawei) return;
  try {
    const { results } = await env.DB.prepare(`SELECT p.*, author.display_name, author.username, author.avatar_key FROM channels c
      JOIN channel_members sender ON sender.channel_id = c.id AND sender.user_id = ?2
      JOIN users author ON author.id = sender.user_id AND author.deleted_at IS NULL
      JOIN channel_members receiver ON receiver.channel_id = c.id AND receiver.user_id != sender.user_id
      JOIN users u ON u.id = receiver.user_id JOIN web_push_subscriptions p ON p.user_id = u.id
      WHERE c.id = ?1 AND c.kind = 'dm' AND c.deleted_at IS NULL
        AND (SELECT COUNT(*) FROM channel_members WHERE channel_id = c.id) = 2
        AND ${activeSubscription}
        AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = sender.user_id AND b.blocked_id = u.id)
          OR (b.blocker_id = u.id AND b.blocked_id = sender.user_id)) LIMIT ?4`)
      .bind(event.roomId, senderId, Date.now(), maxDevices).all();
    if (!results.length) return;
    const payload = notificationPayload(event, results[0]);
    const deliveries = await Promise.allSettled(results.map(row => deliver(env, row, payload, vapid, send, huawei)));
    if (deliveries.some(result => result.status === 'rejected')) console.warn('web_push_delivery_failed');
  } catch {
    // Endpoints and message data must never appear in logs or interrupt a committed message/call.
    console.warn('web_push_dispatch_failed');
  }
}

// Only the signed-in Huawei installation that supplied its group preferences
// can receive group push. The encrypted subscription is never sent to the inbox.
export async function notifyGroupDevices(env, room, message, send = fetch) {
  const huawei = createHuaweiSender(env, send);
  if (!huawei || !isGroupChannelKind(room.kind)) return;
  const roomId = Number(room.id), messageId = Number(message.id);
  const key = `${room.kind}:${roomId}`;
  const pageSize = 32;
  const concurrency = 5;
  let after = '';
  try {
    // Re-check membership and derive attention from the committed message.
    // An external sender's identifier is not a local user ID.
    const recipients = env.DB.prepare(`SELECT p.*, c.name AS room_name, author.username,
        COALESCE(m.external_sender_name, author.display_name) AS display_name,
        (m.reply_to_sender_id = u.id OR EXISTS
          (SELECT 1 FROM json_each(m.mention_user_ids) mention WHERE mention.value = u.id)) AS attention
      FROM channels c JOIN messages m ON m.channel_id = c.id AND m.id = ?2 AND m.deleted_at IS NULL
      JOIN channel_members receiver ON receiver.channel_id = c.id
      JOIN users u ON u.id = receiver.user_id JOIN web_push_subscriptions p ON p.user_id = u.id
      LEFT JOIN users author ON author.id = m.sender_id
      WHERE c.id = ?1 AND c.kind = ?4 AND c.deleted_at IS NULL AND ${activeSubscription}
        AND (m.sender_kind = 'external' OR (
          author.id != u.id AND author.deleted_at IS NULL AND ${activeUserSql('author')}
          AND EXISTS (SELECT 1 FROM channel_members sender WHERE sender.channel_id = c.id AND sender.user_id = author.id)
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = author.id AND b.blocked_id = u.id)
            OR (b.blocker_id = u.id AND b.blocked_id = author.id))))
        AND p.endpoint_id > ?5 ORDER BY p.endpoint_id LIMIT ?6`);
    for (;;) {
      const { results } = await recipients.bind(roomId, messageId, Date.now(), room.kind, after, pageSize).all();
      if (!results.length) return;
      const event = {
        ...notificationPayload({ type: 'message', roomId, messageId, content: message.content, attachment: message.attachment }, results[0]),
        roomKind: room.kind, roomName: shortText(results[0].room_name, 64),
      };
      // Limit outbound concurrency without applying the per-user device cap to a whole group.
      for (let i = 0; i < results.length; i += concurrency) {
        const deliveries = await Promise.allSettled(results.slice(i, i + concurrency).map(async row => {
          const subscription = await readSubscription(env, row);
          if (subscription.provider !== 'huawei' || !subscription.groupModes) return;
          const mode = subscription.groupModes[key] ?? 'all';
          const attention = Boolean(row.attention);
          if (mode === 'all' || (mode === 'mentions' && attention)) {
            await huawei(row, subscription, { ...event, attention });
          }
        }));
        if (deliveries.some(result => result.status === 'rejected')) console.warn('group_push_delivery_failed');
      }
      if (results.length < pageSize) return;
      after = results.at(-1).endpoint_id;
    }
  } catch {
    console.warn('group_push_dispatch_failed');
  }
}
