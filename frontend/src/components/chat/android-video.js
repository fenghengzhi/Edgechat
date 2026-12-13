import { fetchCachedVideo } from './video-source.js';

const workerURL = 'https://localhost/android-video-sw.js';
const sources = new Map();
let ready;
let transferable;

// Test locally before requesting a real encrypted block on older WebViews.
function canTransfer() {
  const { port1, port2 } = new MessageChannel();
  try {
    const empty = new ReadableStream({ start(controller) { controller.close(); } });
    port1.postMessage(empty, [empty]);
    return empty.locked;
  } catch {
    return false;
  } finally {
    port1.close();
    port2.close();
  }
}

function controlsPage(container) {
  return container.controller?.scriptURL === workerURL;
}

// Never give the worker a token, a decryption key or an arbitrary URL to
// fetch. Only a clicked, still-mounted player can use this short-lived path.
async function reply(event) {
  const port = event.ports[0];
  if (!port) return;
  const { path, range } = event.data;
  const read = sources.get(path);
  let response;
  try {
    if (!read || (range !== null && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range))) return port.postMessage(null);
    response = await read(range);
    const type = response.headers.get('content-type');
    if (!response.body || !type?.startsWith('video/') || ![200, 206].includes(response.status)
      || read !== sources.get(path)) throw new Error('Video unavailable');
    const headers = { 'cache-control': 'private, no-store', 'content-type': type, 'x-content-type-options': 'nosniff' };
    for (const name of ['accept-ranges', 'content-range', 'content-length']) {
      if (response.headers.has(name)) headers[name] = response.headers.get(name);
    }
    // A transferable stream preserves backpressure and propagates cancellation
    // on seeks. Older WebViews that cannot transfer it use the Blob fallback.
    port.postMessage({ body: response.body, status: response.status, headers }, [response.body]);
  } catch {
    void response?.body?.cancel().catch(() => {});
    port.postMessage(null);
  } finally {
    port.close();
  }
}

export function prepareAndroidVideo() {
  const container = navigator.serviceWorker;
  if (!container || location.origin !== 'https://localhost') return false;
  transferable ??= canTransfer();
  if (!transferable) return false;
  if (!ready) {
    container.addEventListener('message', event => {
      if (event.source !== container.controller || !controlsPage(container)) return;
      if (event.data?.type === 'edgechat:video-range') void reply(event);
    });
    ready = new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        container.removeEventListener('controllerchange', done);
        resolve(controlsPage(container));
      };
      const timer = setTimeout(done, 2500);
      container.addEventListener('controllerchange', done);
      container.register(workerURL, { scope: '/', updateViaCache: 'none' })
        .then(() => { if (controlsPage(container)) done(); }, done);
    });
  }
  return controlsPage(container) || ready;
}

export async function openAndroidVideo(src, getSession, signal) {
  const { origin, token } = getSession();
  if (!token || !await prepareAndroidVideo() || signal.aborted) return null;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const path = `/__edgechat_video__/${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
  sources.set(path, range => {
    const session = getSession();
    if (signal.aborted || session.token !== token || session.origin !== origin) throw new Error('Session changed');
    return fetchCachedVideo(src, { signal, cache: 'no-store' }, session, range);
  });
  signal.addEventListener('abort', () => sources.delete(path), { once: true });
  return path;
}
