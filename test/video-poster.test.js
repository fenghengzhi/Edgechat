import assert from 'node:assert/strict';
import test from 'node:test';
import api from '../frontend/src/api.js';
import { captureVideoPoster, createVideoPoster } from '../frontend/src/video-poster.js';

const clip = new File(['test'], 'clip.mp4', { type: 'video/mp4' });

function fixture(t, sizes = [1024]) {
  const drawn = [];
  const video = {
    videoWidth: 1080, videoHeight: 1920, duration: 12.345, currentTime: 0, readyState: 2,
    removeAttribute() { this.src = ''; },
    load() {},
  };
  const canvas = {
    getContext: () => ({ drawImage: (...args) => drawn.push(args) }),
    toBlob(resolve, type) { resolve(new Blob([new Uint8Array(sizes.shift())], { type })); },
  };
  globalThis.document = { createElement: name => name === 'video' ? video : canvas };
  t.after(() => { delete globalThis.document; });
  return { video, drawn };
}

test('the video upload carries a small, proportional JPEG and duration from a local file', async t => {
  const { video, drawn } = fixture(t);
  let form;
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path === '/api/uploads/options') return Response.json({ maxBytes: 52428800 });
    assert.equal(path, '/api/upload');
    form = options.body;
    return Response.json({ file: { key: 'uploaded' } });
  });
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  let url;
  Object.defineProperty(video, 'src', { set(value) {
    if (value) {
      url = value;
      this.onloadedmetadata();
      this.onseeked();
    }
  } });
  await api.uploadFile(clip);
  assert.match(url, /^blob:/);
  assert.deepEqual(drawn[0], [video, 0, 0, 270, 480]);
  assert.equal(revoke.mock.calls[0].arguments[0], url);
  assert.equal(form.get('file'), clip);
  assert.equal(form.get('poster').type, 'image/jpeg');
  assert.equal(form.get('durationMs'), '12345');
});

test('a legacy player is sampled in place and a large JPEG is downscaled', async t => {
  const { video, drawn } = fixture(t, [200000, 32000]);
  video.currentTime = 8;
  const result = await captureVideoPoster(video);
  assert.equal(result.poster.size, 32000);
  assert.equal(result.durationMs, 12345);
  assert.equal(video.currentTime, 8);
  assert.deepEqual(drawn.map(args => args.slice(-2)), [[270, 480], [180, 320]]);
  video.duration = Infinity;
  assert.equal(await captureVideoPoster(video), null);
});

test('unsupported or stalled media do not prevent upload or leak temporary URLs', async t => {
  const { video, drawn } = fixture(t);
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  assert.equal(await createVideoPoster(new File(['test'], 'photo.jpg', { type: 'image/jpeg' })), null);
  assert.equal(revoke.mock.callCount(), 0);
  const failed = createVideoPoster(clip);
  video.onerror();
  assert.equal(await failed, null);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = createVideoPoster(clip);
  t.mock.timers.tick(4000);
  assert.equal(await stalled, null);
  assert.equal(revoke.mock.callCount(), 2);
  assert.equal(drawn.length, 0);
});
