import { deleteEntry, getEntry, putEntry, tokenId } from '../../../public/device-cache.js';
import { mediaOwner } from '../../pwa-cache.js';
import { captureVideoPoster } from '../../video-poster.js';
import api from '../../api.js';

const cacheKey = async key => `poster:v1:${await tokenId(key)}`;

function valid(preview) {
  return typeof preview?.poster === 'string' && preview.poster.startsWith('data:image/jpeg;base64,')
    && preview.poster.length < 180000 && Number.isSafeInteger(preview.durationMs) && preview.durationMs > 0;
}

export async function loadPoster(key, signal) {
  if (!key) return null;
  const owner = mediaOwner();
  const id = owner && await cacheKey(key);
  const local = owner && await getEntry(owner, id);
  if (signal.aborted) return null;
  try {
    // A positive cache check only verifies current access. It never asks the
    // server to open the source video or retransmit an existing JPEG.
    const result = await api.videoPoster(key, valid(local), signal);
    if (signal.aborted || mediaOwner() !== owner) return null;
    if (result?.unchanged && valid(local)) return local;
    if (!valid(result)) return null;
    const cover = { poster: result.poster, durationMs: result.durationMs };
    if (owner) await putEntry(owner, id, cover);
    return cover;
  } catch (error) {
    if (signal.aborted || mediaOwner() !== owner) return null;
    if (owner && [401, 403, 404, 410].includes(error.status)) await deleteEntry(owner, id);
    return !error.status && valid(local) ? local : null;
  }
}

// A legacy upload has no sidecar. Only sample the already-playing element,
// never open another video or upload a still from someone else's message.
export async function rememberFrame(key, video) {
  const owner = mediaOwner();
  if (!key || !owner) return null;
  const sampled = await captureVideoPoster(video);
  if (!sampled) return null;
  const poster = await new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => resolve(null);
    reader.readAsDataURL(sampled.poster);
  });
  const cover = { poster, durationMs: sampled.durationMs };
  if (!valid(cover) || owner !== mediaOwner()) return null;
  await putEntry(owner, await cacheKey(key), cover);
  return cover;
}
