import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { openAndroidVideo, prepareAndroidVideo } from '../frontend/src/components/chat/android-video.js';

const origin = 'https://localhost';
const workerURL = `${origin}/android-video-sw.js`;
const script = readFileSync(new URL('../frontend/android-video-sw.js', import.meta.url), 'utf8');

// Exercise both ends of the bridge with real transferable ReadableStreams.
// Only the WebView's event registration and client lookup are simulated.
function webView(t) {
  const listeners = {};
  const controller = { scriptURL: workerURL };
  const container = {
    controller: null,
    addEventListener(type, fn) { listeners[type] = fn; },
    removeEventListener(type) { delete listeners[type]; },
    async register(scriptURL, options) {
      assert.equal(scriptURL, workerURL);
      assert.equal(options.scope, '/');
      this.controller = controller;
      listeners.controllerchange();
    },
  };
  globalThis.location = { origin };
  navigator.serviceWorker = container;
  t.after(() => {
    delete navigator.serviceWorker;
    delete globalThis.location;
  });
  const client = {
    url: `${origin}/#/`, type: 'window',
    postMessage(data, ports) {
      assert.deepEqual(Object.keys(data).sort(), ['path', 'range', 'type']);
      listeners.message({ source: controller, data, ports });
    },
  };
  const self = {
    location: { origin },
    clients: { get: async id => id === 'this-window' ? client : null },
    addEventListener(type, fn) { listeners[type] = fn; },
  };
  runInNewContext(script, { self, URL, Response, MessageChannel, setTimeout, clearTimeout });
  return (path, range, clientId = 'this-window', destination = 'video') => {
    const request = { url: new URL(path, origin).href, method: 'GET', destination, headers: new Headers(range ? { range } : {}) };
    let result;
    listeners.fetch({ request, clientId, respondWith(value) { result = value; } });
    return result;
  };
}

test('Android video streams ranges before EOF, with no credentials in player URLs or worker messages', async t => {
  const request = webView(t);
  const session = { native: true, origin: 'https://chat.test', token: 'test-only' };
  const src = 'https://chat.test/files/video?token=test-only';
  const abort = new AbortController();
  let finish;
  const fetches = t.mock.method(globalThis, 'fetch', async req => {
    assert.equal(req.url, 'https://chat.test/files/video');
    assert.equal(req.headers.get('authorization'), 'Bearer test-only');
    assert.equal(req.credentials, 'omit');
    assert.equal(req.redirect, 'error');
    assert.equal(req.headers.get('range'), 'bytes=2-');
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(2, 3));
        finish = () => { controller.enqueue(Uint8Array.of(4)); controller.close(); };
      },
    }), {
      status: 206, headers: {
        'content-type': 'video/mp4', 'content-range': 'bytes 2-4/5', 'content-length': '3',
        'x-private': 'hidden',
      },
    });
  });
  assert.equal(await prepareAndroidVideo(), true);
  const path = await openAndroidVideo(src, () => session, abort.signal);
  assert.match(path, /^\/__edgechat_video__\/[a-f0-9]{32}$/);
  assert.equal(fetches.mock.callCount(), 0);
  const result = await request(path, 'bytes=2-');
  assert.equal(result.status, 206);
  assert.equal(result.headers.get('content-range'), 'bytes 2-4/5');
  assert.equal(result.headers.has('x-private'), false);
  const reader = result.body.getReader();
  assert.deepEqual((await reader.read()).value, Uint8Array.of(2, 3));
  finish();
  assert.deepEqual((await reader.read()).value, Uint8Array.of(4));
  assert.equal((await reader.read()).done, true);

  assert.equal(request('/index.html'), undefined);
  assert.equal(request('https://chat.test/files/other'), undefined);
  assert.equal((await request(path, 'bytes=2-', 'other-window')).type, 'error');
  assert.equal((await request(path, 'bytes=2-', 'this-window', 'document')).type, 'error');
  assert.equal((await request(path, 'bytes=0-1,3-4')).type, 'error');
  session.token = 'changed';
  assert.equal((await request(path, 'bytes=2-')).type, 'error');
  session.token = 'test-only';
  abort.abort();
  assert.equal((await request(path, 'bytes=2-')).type, 'error');
  assert.equal(fetches.mock.callCount(), 1);
});
