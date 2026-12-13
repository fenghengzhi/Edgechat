import { Buffer } from 'node:buffer';
import { decryptAttachment, encryptAttachment } from '../encryption.js';
import { ApiError } from '../errors.js';

// Never register the poster as a separate attachment. Its parent supplies
// the access rules, lifetime and owner, including during orphan cleanup.
export const POSTER_SUFFIX = '/poster-v1';
const maxBytes = 128 * 1024;

export async function prepareVideoPoster(file, duration, contentType) {
  if (file == null) return null;
  const durationMs = Number(duration);
  if (!contentType.startsWith('video/') || !(file instanceof File) || file.type !== 'image/jpeg'
    || file.size < 5 || file.size > maxBytes || !Number.isSafeInteger(durationMs)
    || durationMs < 1 || durationMs > 0xffffffff) throw new ApiError('视频封面或时长无效');
  const jpeg = new Uint8Array(await file.arrayBuffer());
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff
    || jpeg.at(-2) !== 0xff || jpeg.at(-1) !== 0xd9) throw new ApiError('视频封面格式无效');

  // Encrypt duration and poster together. No duration or image in object metadata.
  const bytes = new Uint8Array(4 + jpeg.length);
  new DataView(bytes.buffer).setUint32(0, durationMs);
  bytes.set(jpeg, 4);
  return bytes;
}

export async function storeVideoPoster(env, storage, key, bytes) {
  const path = key + POSTER_SUFFIX;
  await storage.put(path, await encryptAttachment(env, bytes, path), {
    httpMetadata: { contentType: 'application/octet-stream', cacheControl: 'private, no-store' },
  });
}

export async function readVideoPoster(env, storage, key) {
  const path = key + POSTER_SUFFIX;
  const object = await storage.get(path);
  // Old uploads need a placeholder. Never open the original to generate a preview.
  if (!object) return { poster: null, durationMs: 0 };
  const { bytes, encrypted } = await decryptAttachment(env, await object.arrayBuffer(), path);
  if (!encrypted || bytes.length <= 4 || bytes.length > maxBytes + 4) throw new Error('Invalid video poster');
  const durationMs = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  return { poster: `data:image/jpeg;base64,${Buffer.from(bytes.subarray(4)).toString('base64')}`, durationMs };
}
