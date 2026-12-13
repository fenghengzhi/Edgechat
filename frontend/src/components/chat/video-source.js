export const MAX_VIDEO_BLOB_BYTES = 50 * 1024 * 1024;

const chatVideos = 'video.message-attachment__video, video.pending-attachment__video';

// Native play events do not bubble. Capture them on the conversation pane
// so replacement players, cached videos and draft previews behave alike.
export function pauseOtherChatVideos({ target, currentTarget }) {
  if (target.paused || !target.matches(chatVideos)) return;
  for (const video of currentTarget.querySelectorAll(chatVideos)) {
    if (video !== target && !video.paused) video.pause();
  }
}

async function fetchVideo(src, options) {
  // On a first visit the service worker may still be installing when a
  // native range load fails. Use the same authenticated reader in the page.
  if (typeof location !== 'undefined' && !navigator.serviceWorker?.controller && globalThis.crypto?.subtle) {
    const url = new URL(src, location.href);
    if (url.origin === location.origin && /direct-v2/i.test(url.pathname)) {
      const modulePath = '/attachment-download.js';
      const { directPath, downloadAttachment } = await import(/* @vite-ignore */ modulePath);
      if (directPath.test(url.pathname)) return downloadAttachment(new Request(url, options));
    }
  }
  return fetch(src, options);
}

// MP4 metadata may be at the end of the file. If the browser's range reader
// fails, let it seek inside a complete, verified-length local object instead.
export async function readVideoBlob(src, size, signal, refresh = false) {
  if (size > MAX_VIDEO_BLOB_BYTES) throw new Error('Video too large');
  const response = await fetchVideo(src, {
    signal, credentials: 'same-origin', referrerPolicy: 'no-referrer', redirect: 'error',
    cache: refresh ? 'reload' : 'default',
  });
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
