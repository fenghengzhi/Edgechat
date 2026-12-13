import { cachedAttachment } from '../../../public/attachment-cache.js';
import { directPath, downloadAttachment } from '../../../public/attachment-download.js';

export const MAX_VIDEO_BLOB_BYTES = 50 * 1024 * 1024;

const chatVideos = 'video.message-attachment__video, video.pending-attachment__video';
const pending = new WeakMap();

// An Android Blob may still be downloading when the user picks a new video.
// Cancel the older read so it cannot steal playback when it finishes.
export function selectChatVideo(target, currentTarget = target.closest('.chat-main')) {
  if (!currentTarget) return;
  for (const video of currentTarget.querySelectorAll(chatVideos)) {
    if (video === target) continue;
    pending.get(video)?.();
    if (!video.paused) video.pause();
  }
}

export function trackVideoRead(video, cancel) {
  pending.set(video, cancel);
  return () => pending.delete(video);
}

// Native play events do not bubble. Capture them on the conversation pane
// so replacement players, cached videos and draft previews behave alike.
export function pauseOtherChatVideos({ target, currentTarget }) {
  if (target.paused || !target.matches(chatVideos)) return;
  selectChatVideo(target, currentTarget);
}

// The Android WebView has a bundled origin and no web service worker. The
// same reader is also used if the first web visit precedes SW activation.
export async function fetchCachedVideo(src, options, { origin, token, owner, native }, range = null) {
  const url = new URL(src, origin);
  if (!token || url.origin !== origin || !url.pathname.startsWith('/files/')
    || (url.searchParams.has('token') && url.searchParams.get('token') !== token)) {
    throw new Error('Video belongs to another session');
  }
  url.search = '';
  url.hash = '';
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (range) headers.set('range', range);
  const request = new Request(url, {
    ...options, mode: native ? 'cors' : 'same-origin', credentials: native ? 'omit' : 'same-origin',
    headers, referrerPolicy: 'no-referrer', redirect: 'error',
  });
  const download = directPath.test(url.pathname) ? downloadAttachment : file => fetch(file);
  return cachedAttachment(request, owner, download);
}

// MP4 metadata may be at the end of the file. If the browser's range reader
// fails, let it seek inside a complete, verified-length local object instead.
export async function readVideoBlob(src, size, signal, refresh = false, session = null) {
  if (size > MAX_VIDEO_BLOB_BYTES) throw new Error('Video too large');
  const options = {
    signal, credentials: 'same-origin', referrerPolicy: 'no-referrer', redirect: 'error',
    cache: refresh ? 'reload' : 'default',
  };
  const response = session ? await fetchCachedVideo(src, options, session) : await fetch(src, options);
  const type = response.headers.get('content-type')?.split(';')[0].trim();
  const reported = Number(response.headers.get('x-edgechat-size') || response.headers.get('content-length'));
  const expected = Number(size) || reported;
  if (response.status !== 200 || !type?.startsWith('video/') || !Number.isSafeInteger(expected)
    || expected < 1 || expected > MAX_VIDEO_BLOB_BYTES || reported > MAX_VIDEO_BLOB_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Invalid video response');
  }
  const blob = await response.blob();
  if (blob.size !== expected) throw new Error('Incomplete video');
  return blob;
}
