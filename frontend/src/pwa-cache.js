import { getStoredNativeServerOrigin, isCapacitorAndroid } from './capacitor-platform.ts';
import { isDemoMode } from './runtime.js';
import { isGatewayMode } from './gateway.ts';
import { getStoredToken, PRIMARY_AUTH_KEY } from './auth-storage.js';
import {
  getEntry, putEntry, deleteEntry, openOwner, resetCache, cacheUsage, setLimit, pruneRooms, tokenId,
} from '../public/device-cache.js';

export const supportsMediaCache = !isDemoMode && !isGatewayMode && typeof window !== 'undefined'
  && Boolean(globalThis.indexedDB && globalThis.crypto?.subtle && (isCapacitorAndroid || navigator.serviceWorker));
// The APK uses the encrypted video store but keeps its native session lifecycle.
export const supportsCache = supportsMediaCache && !isCapacitorAndroid;

let active = null;
let epoch = 0;
const pending = new Map();
const maxOfflineAge = 24 * 60 * 60 * 1000;
const clearEvent = 'edgechat:clear-device-cache';
const pendingLogout = 'edgechat:logout-pending';

// Offline sign-out cannot clear an HttpOnly cookie. Never silently restore
// that session on the next online launch, even when revocation needs a retry.
export async function deferLogout(token) {
  if (token) localStorage.setItem(pendingLogout, await tokenId(token));
}

export async function logoutPending(token) {
  const id = localStorage.getItem(pendingLogout);
  return id && id === await tokenId(token);
}

export function finishLogout() {
  localStorage.removeItem(pendingLogout);
}

// Different server installations share one WebView origin on Android.
const scopeToken = token => isCapacitorAndroid ? JSON.stringify([getStoredNativeServerOrigin(), token]) : token;
export const mediaOwner = current;
function current() {
  return active && active.scope === scopeToken(getStoredToken()) ? active.owner : null;
}

export function cacheEnabled(userId) {
  return Boolean(supportsCache && current() && Number(userId) === active.userId);
}

export const isOfflineSession = () => Boolean(active?.offline);

if (supportsCache) {
  // Pass only a non-exportable key to our own controlling worker. Workers can
  // restart at any time, so a fetch may need to re-bind the originating tab.
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.source !== navigator.serviceWorker.controller || event.data?.type !== 'edgechat:cache-owner') return;
    event.ports[0]?.postMessage(current());
  });
  window.addEventListener('storage', event => {
    if (!active) return;
    if (event.key === clearEvent || !event.key || (event.key === PRIMARY_AUTH_KEY && !current())) {
      active = null;
      epoch++;
      window.location.reload();
    }
  });
}

export async function startCache(session, token) {
  if (!supportsMediaCache || !session?.userId || !token) return;
  const step = ++epoch;
  active = null;
  try {
    finishLogout();
    const scope = scopeToken(token);
    const owner = await openOwner(scope);
    if (!owner || step !== epoch || scopeToken(getStoredToken()) !== scope) return;
    const { userId, username, displayName, avatarUrl, bio } = session;
    active = { scope, owner, userId: Number(userId) };
    if (!supportsCache) return;
    // Never persist bearer credentials, admin privileges or login probes.
    await putEntry(owner, 'profile', {
      userId, username, displayName, avatarUrl, bio,
      until: Math.min(Date.now() + maxOfflineAge, Date.parse(session.expiresAt) || Infinity),
    });
  } catch { /* Private browsing and storage pressure must not block login. */ }
}

export async function offlineSession(token) {
  if (!supportsCache || !token) return null;
  const step = ++epoch;
  try {
    const owner = await openOwner(token, true);
    if (!owner) return null;
    const profile = await getEntry(owner, 'profile');
    if (!profile?.userId || !(profile.until > Date.now()) || step !== epoch || token !== getStoredToken()) return null;
    active = { scope: token, owner, userId: Number(profile.userId), offline: true };
    return { ...profile, token, permissions: [], offline: true };
  } catch { return null; }
}

export async function closeCache() {
  if (!supportsMediaCache) return;
  const owner = active?.owner;
  active = null;
  epoch++;
  pending.clear();
  await resetCache(owner);
}

export async function cachedSidebar(fetchSidebar) {
  const owner = current();
  if (!supportsCache || !owner) return fetchSidebar();
  try {
    const payload = await fetchSidebar();
    if (current() === owner) {
      const { channels = [], dms = [], users = [] } = payload;
      const rooms = new Set([
        ...channels.filter(item => item.isMember).map(item => `${item.kind}:${item.id}`),
        ...dms.map(dm => `dm:${dm.id}`),
      ]);
      void pruneRooms(owner, rooms);
      void putEntry(owner, 'sidebar', { channels, dms, users });
    }
    return payload;
  } catch (error) {
    if (error.status || owner !== current()) throw error;
    const saved = await getEntry(owner, 'sidebar');
    if (!saved || owner !== current()) throw error;
    return saved;
  }
}

export async function readSnapshot(userId, key) {
  if (!cacheEnabled(userId)) return null;
  const owner = current();
  await pending.get(key);
  const item = await getEntry(owner, `room:${key}`);
  return current() === owner ? item : null;
}

// Serialize updates per room so delayed encryption cannot overwrite a newer
// message or resurrect a snapshot after the server revoked access.
function schedule(userId, key, save) {
  if (!cacheEnabled(userId)) return Promise.resolve();
  const owner = current();
  const task = Promise.resolve(pending.get(key)).then(() => {
    if (current() === owner) return save(owner, `room:${key}`);
  }).finally(() => {
    if (pending.get(key) === task) pending.delete(key);
  });
  pending.set(key, task);
  return task;
}
export const writeSnapshot = (userId, key, value) => schedule(userId, key, (owner, name) => putEntry(owner, name, value));
export const removeSnapshot = (userId, key) => schedule(userId, key, deleteEntry);

async function assetCaches() {
  if (!supportsCache || !globalThis.caches) return [];
  return (await caches.keys()).filter(name => name.startsWith('edgechat-assets-'));
}

export async function usage() {
  const stats = await cacheUsage(current());
  if (!stats) return null;
  let assets = 0;
  for (const name of await assetCaches()) {
    const cache = await caches.open(name);
    for (const response of await cache.matchAll()) assets += Number(response.headers.get('X-EdgeChat-Bytes')) || 0;
  }
  return { ...stats, assets };
}

export const changeLimit = bytes => setLimit(current(), bytes);

export async function clearLocalCache() {
  const owner = current();
  if (!owner || !await resetCache(owner)) throw new Error('Cache unavailable');
  if (active?.owner === owner) {
    const prior = active;
    active = null;
    epoch++;
    pending.clear();
    const next = await openOwner(prior.scope);
    if (scopeToken(getStoredToken()) === prior.scope) active = { ...prior, owner: next };
  }
  await Promise.all((await assetCaches()).map(name => caches.delete(name)));
  localStorage.setItem(clearEvent, crypto.randomUUID());
}
