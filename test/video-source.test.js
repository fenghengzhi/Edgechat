import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_VIDEO_BLOB_BYTES, pauseOtherChatVideos, readVideoBlob, selectChatVideo, trackVideoRead,
} from '../frontend/src/components/chat/video-source.js';

const url = 'https://chat.test/files/1%2Fvideo';
const bytes = new Uint8Array([1, 2, 3, 4]);

test('playing another chat video pauses the previous attachment or draft without rewinding', () => {
  const player = (selector, currentTime) => ({
    paused: false, currentTime,
    matches: selectors => selectors.split(', ').includes(selector),
    pause() { this.paused = true; },
  });
  const first = player('video.message-attachment__video', 42);
  const second = player('video.message-attachment__video', 0);
  const draft = player('video.pending-attachment__video', 7);
  const call = player('video.call-video__remote', 0);
  const voice = player('audio', 1);
  const players = [first, second, draft, call, voice];
  const currentTarget = { querySelectorAll: selector => players.filter(p => p.matches(selector)) };
  const play = target => pauseOtherChatVideos({ target, currentTarget });

  play(second);
  assert.deepEqual(players.map(p => p.paused), [true, false, true, false, false]);
  assert.equal(first.currentTime, 42);
  play(first); // An already paused player's delayed event must be ignored.
  play(call);
  play(voice);
  assert.equal(second.paused, false);
  first.paused = false;
  play(first);
  assert.deepEqual(players.map(p => p.paused), [false, true, true, false, false]);
  draft.paused = false;
  play(draft);
  assert.deepEqual(players.map(p => p.paused), [true, true, false, false, false]);
});

test('picking a video cancels a pending read before the previous video can start', () => {
  const first = { paused: true };
  const second = { paused: true };
  const pane = { querySelectorAll: () => [first, second] };
  let cancellations = 0;
  const done = trackVideoRead(first, () => { cancellations++; });
  selectChatVideo(first, pane);
  assert.equal(cancellations, 0);
  selectChatVideo(second, pane);
  assert.equal(cancellations, 1);
  done();
  selectChatVideo(second, pane);
  assert.equal(cancellations, 1);
});

test('Android requests a session-bound video without sending tokens in URLs or cookies', async t => {
  const session = { native: true, origin: 'https://chat.test', token: 'test-only' };
  const fetches = t.mock.method(globalThis, 'fetch', async request => {
    assert.equal(request.url, url);
    assert.equal(request.mode, 'cors');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.headers.get('authorization'), 'Bearer test-only');
    return new Response(bytes, { headers: { 'content-type': 'video/mp4', 'x-edgechat-size': '4' } });
  });
  const read = src => readVideoBlob(src, 4, undefined, false, session);
  await assert.rejects(read('https://other.test/files/test'));
  await assert.rejects(read(`${url}?token=changed`));
  await assert.rejects(read('/api/posts'));
  assert.equal(fetches.mock.callCount(), 0);
  assert.equal((await read(`${url}?token=test-only`)).size, 4);
  assert.equal(fetches.mock.callCount(), 1);
});

test('video recovery requests a complete file, reusing cached blocks until explicit retry', async t => {
  const signal = new AbortController().signal;
  const fetches = t.mock.method(globalThis, 'fetch', async () =>
    new Response(bytes, { headers: { 'content-type': 'video/mp4', 'x-edgechat-size': '4' } }));
  for (const refresh of [false, true]) {
    const result = await readVideoBlob(url, 0, signal, refresh);
    assert.equal(result.type, 'video/mp4');
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
    const [path, options] = fetches.mock.calls.at(-1).arguments;
    assert.equal(path, url);
    assert.equal(options.signal, signal);
    assert.equal(options.cache, refresh ? 'reload' : 'default');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
  }
});

test('video recovery rejects HTTP errors, partial bodies, wrong MIME, size mismatch and large files', async t => {
  let reply;
  const fetches = t.mock.method(globalThis, 'fetch', async () => reply);
  await assert.rejects(readVideoBlob(url, MAX_VIDEO_BLOB_BYTES + 1));
  assert.equal(fetches.mock.callCount(), 0);
  for (const [status, type, size] of [
    [403, 'video/mp4', 4], [206, 'video/mp4', 4], [200, 'text/html', 4],
    [200, 'video/mp4', 5], [200, 'video/mp4', MAX_VIDEO_BLOB_BYTES + 1],
  ]) {
    reply = new Response(bytes, { status, headers: { 'content-type': type, 'x-edgechat-size': String(size) } });
    await assert.rejects(readVideoBlob(url, 0));
  }
});
