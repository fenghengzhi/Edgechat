import { ApiError } from './errors.js';
import { hashOpaqueToken } from './mobile-session.js';
import { handledByNativeInbox } from './do-bridge.js';
import { isGroupChannelKind } from '../../shared/group-channel.ts';

const oauthUrl = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token';
const authCache = new WeakMap();
const callNotificationId = 45108; // The Android inbox cancels this ID after pickup or hangup.
const attachmentLabels = { image: '图片', video: '视频', voice: '语音消息', audio: '音频', file: '文件' };

export function huaweiAppId(env) {
  const appId = String(env.HUAWEI_APP_ID || '').trim();
  const clientId = String(env.HUAWEI_CLIENT_ID || appId).trim();
  return /^\d{1,32}$/.test(appId) && /^\d{1,32}$/.test(clientId)
    && typeof env.HUAWEI_CLIENT_SECRET === 'string' && env.HUAWEI_CLIENT_SECRET.trim() ? appId : '';
}

export async function huaweiEndpointId(token, instance) {
  if (typeof token !== 'string' || !/^[a-zA-Z0-9_.:+/=~-]{16,2048}$/.test(token)
    || typeof instance !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(instance)) {
    throw new ApiError('华为推送设备信息无效', 400);
  }
  // Domain separation keeps a native token distinct from a Web Push endpoint.
  return hashOpaqueToken('huawei:' + token);
}

async function authenticate(clientId, secret, send) {
  const response = await send(oauthUrl, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }).toString(),
  });
  const data = response.ok && await response.json();
  const seconds = Number(data?.expires_in);
  if (typeof data?.access_token !== 'string' || !data.access_token || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('Huawei OAuth unavailable');
  }
  return { clientId, token: data.access_token, renewAt: Date.now() + (Math.min(seconds, 3600) - 60) * 1000 };
}

// CI can check the installed credentials without reading them back from
// Cloudflare or sending a notification. Only a short-lived digest is deployed.
export async function verifyHuaweiDeployment(env, challenge, send = fetch) {
  if (!challenge || !/^[a-f0-9]{64}$/.test(challenge)) return undefined;
  const [expires, digest] = String(env.EDGECHAT_PUSH_PROBE || '').split(':');
  if (!(Number(expires) > Date.now()) || await hashOpaqueToken(challenge) !== digest) return undefined;
  const appId = huaweiAppId(env);
  if (!appId) return false;
  try {
    const clientId = String(env.HUAWEI_CLIENT_ID || appId).trim();
    const auth = await authenticate(clientId, env.HUAWEI_CLIENT_SECRET, send);
    authCache.set(env, auth);
    return true;
  } catch {
    return false;
  }
}

function messageBody(subscription, userId, event, ttl, categories) {
  const call = event.type === 'call';
  const group = !call && isGroupChannelKind(event.roomKind);
  const category = call ? 'VOIP' : 'IM';
  const preview = group ? subscription.groupPreview === true : subscription.preview === true;
  const text = call ? (event.media === 'video' ? '视频来电' : '语音来电')
    : group ? '收到一条新群消息' : '收到一条新私信';
  const snippet = event.preview || attachmentLabels[event.attachmentKind] || text;
  const body = group && event.senderName ? `${event.senderName}：${snippet}` : snippet;
  // HMS renders the notification even with no app process. Its visible text
  // is readable by the provider. Send no names or previews without opt-in.
  const notification = {
    title: (preview && (group ? event.roomName : event.senderName)) || 'EdgeChat',
    body: call || !preview ? text : body,
    visibility: 'PRIVATE', foreground_show: false, click_action: { type: 3 },
    ...(call ? { notify_id: callNotificationId, auto_clear: ttl * 1000 }
      : { tag: `edgechat:${group ? event.roomKind : 'dm'}:${event.roomId}` }),
  };
  // Push Kit passes string extras to the launcher. No login credential, SDP,
  // attachment URL or command to accept a call is ever part of the payload.
  const data = {
    instance: subscription.instance, recipientId: String(userId), type: event.type, roomId: String(event.roomId),
    ...(group && { roomKind: event.roomKind, attention: event.attention ? '1' : '0' }),
    ...(call ? { callId: event.callId, media: event.media, expiresAt: String(event.expiresAt) }
      : { messageId: String(event.messageId) }),
  };
  return JSON.stringify({ message: {
    token: [subscription.token], data: JSON.stringify(data),
    android: {
      ttl: ttl + 's', notification,
      // Use only the communication categories granted to this app by AppGallery Connect.
      ...(categories.includes(category) && { category }),
    },
  } });
}

export function createHuaweiSender(env, send) {
  const appId = huaweiAppId(env);
  if (!appId) return null;
  const clientId = String(env.HUAWEI_CLIENT_ID || appId).trim();
  const categories = String(env.HUAWEI_PUSH_CATEGORIES || '').split(',').map(value => value.trim());
  const url = `https://push-api.cloud.huawei.com/v1/${clientId}/messages:send`;
  // Only cache resolved credentials across Workers requests. Share in-flight
  // I/O within a single event when the recipient owns multiple devices.
  let pending;
  async function accessToken() {
    const cached = authCache.get(env);
    if (cached?.clientId === clientId && cached.renewAt > Date.now()) return cached.token;
    pending ??= authenticate(clientId, env.HUAWEI_CLIENT_SECRET, send)
      .then(auth => { authCache.set(env, auth); return auth.token; })
      .finally(() => { pending = null; });
    return pending;
  }

  return async (row, subscription, event) => {
    if (subscription.appId !== appId) return;
    if (await handledByNativeInbox(env, row, subscription.instance, event)) return;
    const expires = Math.min(row.valid_until, event.expiresAt ?? Infinity);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (expires - Date.now() < 1000) return;
      const token = await accessToken();
      // Authorization may have consumed the last seconds of a ringing call.
      const ttl = Math.min(3600, Math.floor((expires - Date.now()) / 1000));
      if (ttl < 1) return;
      const response = await send(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: messageBody(subscription, row.user_id, event, ttl, categories),
      });
      const code = String((await response.json().catch(() => null))?.code);
      if (response.status === 401 || code === '80200001' || code === '80200003') {
        if (authCache.get(env)?.token === token) authCache.delete(env);
        continue;
      }
      if (response.ok && code === '80000000') return;
      // Single-token sends only. A stale response must not remove a renewed login.
      if (code === '80300007') {
        await env.DB.prepare('DELETE FROM web_push_subscriptions WHERE endpoint_id = ? AND subscription = ?')
          .bind(row.endpoint_id, row.subscription).run();
        return;
      }
      break;
    }
    throw new Error('Huawei push declined notification');
  };
}
