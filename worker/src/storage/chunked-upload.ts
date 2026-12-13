import { CHUNK_BYTES, chunkAlgorithm } from '../../../frontend/public/attachment-crypto.js';
import { sealRawFileKey } from './file-keys.ts';

// Use the same encrypted format and range reader as direct uploads, without
// requiring the client to have R2 credentials or a direct upload configuration.
export async function putChunkedFile(env, key: string, file: File) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const filekey = await sealRawFileKey(env, raw, key);
  const upload = await env.FILES.createMultipartUpload(key, {
    httpMetadata: { contentType: 'application/octet-stream', cacheControl: 'private, no-store' },
    customMetadata: { filekey },
  });
  try {
    const parts = [];
    // Keep only one plaintext/ciphertext pair in memory at a time.
    for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
      const index = parts.length;
      const plain = await file.slice(offset, offset + CHUNK_BYTES).arrayBuffer();
      const encrypted = await crypto.subtle.encrypt(chunkAlgorithm(key, file.size, index), aes, plain);
      parts.push(await upload.uploadPart(index + 1, encrypted));
    }
    await upload.complete(parts);
  } catch (error) {
    await upload.abort().catch(() => {});
    throw error;
  }
}
