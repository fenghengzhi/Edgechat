export const MAX_VIDEO_BLOB_BYTES = 50 * 1024 * 1024;

// MP4 metadata may be at the end of the file. If the browser's range reader
// fails, let it seek inside a complete, verified-length local object instead.
export async function readVideoBlob(src, size, signal, refresh = false) {
  if (size > MAX_VIDEO_BLOB_BYTES) throw new Error('Video too large');
  const response = await fetch(src, {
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
