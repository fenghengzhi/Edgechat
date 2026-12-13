const prefix = 'edgechat-assets-';
const shellPath = '/.edgechat-offline-shell';
const offlinePages = new Set(['/', '/login', '/contacts', '/settings']);
const isPublic = response => response.headers.get('X-EdgeChat-Public-Assets') === '1';

async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function localResponse(bytes, type) {
  return new Response(bytes, { headers: {
    'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store', 'X-EdgeChat-Bytes': String(bytes.byteLength),
  } });
}

// Only store content verified against this exact build. Cloudflare may return
// SPA HTML for a missing chunk during deployment, even with a 200 status.
async function save(cache, build, path, response, previous = false) {
  const type = response.headers.get('Content-Type') || '';
  if (response.status !== 200 || response.redirected || !(previous || isPublic(response)) || !type || /text\/html/i.test(type)) return false;
  const bytes = await response.arrayBuffer();
  if (await digest(bytes) !== build.files[path]) return false;
  await cache.put(path, localResponse(bytes, type));
  return true;
}

export function createAssetCache(build, onPrivate = () => {}) {
  const name = prefix + build?.revision;
  let blocked = false;
  let pending;

  async function prune(all = false) {
    const names = await caches.keys();
    await Promise.all(names.filter(key => key.startsWith(prefix) && (all || key !== name)).map(key => caches.delete(key)));
  }

  async function warm() {
    const cache = await caches.open(name);
    if (await cache.match(shellPath)) return;
    // Anonymous probe. Do not prefetch anything behind the hidden gateway.
    const manifest = '/manifest.json';
    const response = await fetch(manifest, { credentials: 'omit', cache: 'no-store', redirect: 'error' });
    if (!await save(cache, build, manifest, response)) return;
    // Reuse unchanged editor assets across releases without re-downloading
    // them. Anything carried forward is verified against the new build too.
    const older = (await caches.keys()).filter(key => key.startsWith(prefix) && key !== name).at(-1);
    const previous = older && await caches.open(older);
    const queue = Object.keys(build.files).filter(path => path !== manifest);
    async function load() {
      while (queue.length && !blocked) {
        const path = queue.shift();
        if (await cache.match(path)) continue;
        const old = await previous?.match(path);
        if (old && await save(cache, build, path, old, true)) continue;
        // Keep the large rich-text engine and the admin console on demand.
        if (/^\/(?:vendor\/|assets\/(?:Admin|Register|UserGroup|[Vv]ditor|webmcp))/.test(path)) continue;
        const file = await fetch(path, { credentials: 'omit', redirect: 'error' });
        if (!await save(cache, build, path, file)) throw new Error('PWA asset unavailable');
      }
    }
    const jobs = await Promise.allSettled(Array.from({ length: 4 }, load));
    if (jobs.some(job => job.status === 'rejected')) return;
    if (!blocked) await cache.put(shellPath, localResponse(new TextEncoder().encode(build.shell), 'text/html; charset=utf-8'));
  }

  async function install() {
    if (!build || blocked) return;
    // Storage errors must never prevent Web Push or normal network access.
    pending ??= warm().catch(() => {}).finally(() => { pending = null; });
    return pending;
  }

  async function activate() {
    if (!build) return;
    try {
      if (await (await caches.open(name)).match(shellPath)) await prune();
    } catch { /* Cache Storage is optional. */ }
  }

  async function navigate(event, path) {
    let response;
    try {
      response = await fetch(event.request);
    } catch (error) {
      // Never replay authentication, registration, administrative or gateway
      // responses. Only the unsigned build-time shell is available offline.
      if (!blocked && offlinePages.has(path)) {
        const shell = await caches.match(shellPath, { cacheName: name }).catch(() => null);
        if (shell) return shell;
      }
      throw error;
    }
    if (response.ok && isPublic(response)) {
      blocked = false;
      event.waitUntil(install());
    } else if (offlinePages.has(path) && (response.ok || [401, 403, 404].includes(response.status))) {
      blocked = true;
      await Promise.allSettled([prune(true), Promise.resolve().then(onPrivate)]);
    }
    return response;
  }

  async function asset(event, path) {
    let cache;
    try {
      cache = await caches.open(name);
      const hit = await cache.match(path);
      if (hit && !blocked) return hit;
    } catch { /* Network fallback below. */ }
    const response = await fetch(event.request);
    if (cache && !blocked && isPublic(response)) {
      event.waitUntil(save(cache, build, path, response.clone()).catch(() => {}));
    }
    return response;
  }

  function handle(event) {
    const { request } = event;
    if (!build || request.method !== 'GET') return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (request.mode === 'navigate') {
      event.respondWith(navigate(event, url.pathname));
    } else if (!blocked && !url.search && Object.hasOwn(build.files, url.pathname) &&
      !request.headers.has('Authorization') && !request.headers.has('Range')) {
      event.respondWith(asset(event, url.pathname));
    }
  }

  return { install, activate, handle };
}
