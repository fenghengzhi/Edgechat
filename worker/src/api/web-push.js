import { bodyLimit } from 'hono/body-limit';
import { ApiError } from '../errors.js';
import { huaweiAppId } from '../huawei-push.js';
import { pushConfig, pushSubscriptionStatus, removePushSubscription, savePushSubscription,
  saveHuaweiSubscription, removeHuaweiSubscription } from '../web-push.js';

export function registerWebPushRoutes(app) {
  const limit = maxSize => bodyLimit({ maxSize, onError: () => { throw new ApiError('推送订阅数据过大', 413); } });
  const standardLimit = limit(24 * 1024);
  // Room preferences, up to 1024 group overrides plus the existing DM mutes.
  const huaweiLimit = limit(64 * 1024);
  app.use('/api/push/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    return c.req.path === '/api/push/huawei/subscription' ? huaweiLimit(c, next) : standardLimit(c, next);
  });

  app.get('/api/push/config', c => {
    const vapid = pushConfig(c.env);
    return c.json({ enabled: Boolean(vapid), publicKey: vapid?.publicKey ?? '' });
  });
  app.post('/api/push/status', async c => {
    const { endpoint } = await c.req.json().catch(() => ({})) ?? {};
    return c.json({ subscribed: await pushSubscriptionStatus(c.env, c.get('session'), endpoint) });
  });
  app.post('/api/push/subscription', async c => {
    await savePushSubscription(c.env, c.get('session'), await c.req.json().catch(() => null));
    return c.json({ ok: true });
  });
  app.delete('/api/push/subscription', async c => {
    const { endpoint } = await c.req.json().catch(() => ({})) ?? {};
    await removePushSubscription(c.env, c.get('session'), endpoint);
    return c.json({ ok: true });
  });

  app.use('/api/push/huawei/*', async (c, next) => {
    if (!c.req.header('Authorization')?.startsWith('Bearer ')) throw new ApiError('请先登录', 401);
    await next();
  });
  app.get('/api/push/huawei/config', c => {
    const appId = huaweiAppId(c.env);
    return c.json({ enabled: Boolean(appId), appId });
  });
  app.post('/api/push/huawei/subscription', async c => {
    await saveHuaweiSubscription(c.env, c.get('session'), await c.req.json().catch(() => null));
    return c.json({ ok: true });
  });
  app.delete('/api/push/huawei/subscription', async c => {
    await removeHuaweiSubscription(c.env, c.get('session'), await c.req.json().catch(() => null));
    return c.json({ ok: true });
  });
}
