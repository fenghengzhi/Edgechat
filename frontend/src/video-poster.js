import { isVideoAttachment } from './components/chat/attachment-utils.js';

const MAX_POSTER_BYTES = 96 * 1024;

// This also runs on a visible player after an older message is opened.
// Read its current frame without seeking, starting or pausing playback.
export async function captureVideoPoster(video) {
  const { videoWidth: width, videoHeight: height, duration, readyState } = video;
  const durationMs = Math.round(duration * 1000);
  if (readyState < 2 || !width || !height || !Number.isSafeInteger(durationMs) || durationMs <= 0) return null;
  try {
    const canvas = document.createElement('canvas');
    for (const [edge, quality] of [[480, 0.76], [320, 0.62]]) {
      const scale = Math.min(1, edge / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      const poster = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (poster?.type === 'image/jpeg' && poster.size > 0 && poster.size <= MAX_POSTER_BYTES) {
        return { poster, durationMs };
      }
    }
  } catch { /* A codec or canvas restriction must not prevent sending the video. */ }
  return null;
}

export async function createVideoPoster(file) {
  if (!isVideoAttachment(file) || !file.size || typeof document === 'undefined') return null;
  const video = document.createElement('video');
  let url, timer;
  try {
    url = URL.createObjectURL(file);
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    const frame = new Promise(resolve => {
      video.onerror = () => resolve(null);
      video.onloadedmetadata = () => {
        if (Number.isFinite(video.duration) && video.duration > 0) {
          // Skip a black opening frame when possible. Only seek on the local file.
          try { video.currentTime = Math.min(0.25, video.duration / 4); } catch { /* Use the first frame. */ }
        }
      };
      video.onloadeddata = video.onseeked = () => {
        if (video.seeking || video.readyState < 2) return;
        video.onloadeddata = video.onseeked = null;
        resolve(captureVideoPoster(video));
      };
      video.src = url;
    });
    // WebViews can suppress media events when the app is backgrounded.
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 4000); });
    return await Promise.race([frame, timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    video.onerror = video.onloadedmetadata = video.onloadeddata = video.onseeked = null;
    video.removeAttribute('src');
    video.load();
    if (url) URL.revokeObjectURL(url);
  }
}
