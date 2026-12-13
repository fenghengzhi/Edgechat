import { CHUNK_BYTES, TAG_BYTES, cipherSize, decryptedResponse, partBytes } from '../../../frontend/public/attachment-crypto.js';
import { getFileStorage } from './index.ts';
import { directEnabled, directSigner } from './direct-config.ts';
import { openFileKey } from './file-keys.ts';

export const isDirectFile = key => /^\d+\/direct-v2\/[a-f0-9-]{36}$/.test(key);

// Only reached through the normal /files ACL. Pass through the native R2
// stream so the Worker never allocates or decrypts a large video here.
async function ciphertextPart(storage, key, size, request: Request) {
  const total = cipherSize(size);
  const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') || '');
  const offset = Number(match?.[1]);
  const end = Number(match?.[2]);
  const index = offset / (CHUNK_BYTES + TAG_BYTES);
  const length = end - offset + 1;
  const headers = {
    'cache-control': 'private, no-store', 'content-type': 'application/octet-stream',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'vary': 'X-EdgeChat-File, X-EdgeChat-Proxy',
  };
  if (!Number.isSafeInteger(index) || offset >= total || end >= total || length !== partBytes(size, index)) {
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${total}` } });
  }
  const part = await storage.get(key, { range: { offset, length } });
  if (!part?.body) return new Response(null, { status: 404, headers });
  return new Response(part.body, {
    status: 206, headers: { ...headers, 'content-range': `bytes ${offset}-${end}/${total}` },
  });
}

export async function serveDirectFile(env, key, meta, request: Request, disposition: string) {
  const storage = getFileStorage(env);
  const mode = request.headers.get('x-edgechat-file');
  const nativeR2 = storage === env.FILES;
  if (nativeR2 && mode === 'ciphertext-v2') return ciphertextPart(storage, key, meta.size, request);
  const object = await storage.head(key);
  if (!object) return new Response('Not Found', { status: 404 });
  const secret = await openFileKey(env, object.customMetadata?.filekey, key);
  const headers = {
    'content-type': meta.contentType || 'application/octet-stream', 'content-disposition': disposition,
    'x-edgechat-size': String(meta.size),
    'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    'content-security-policy': "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
  };
  const info = { key, size: meta.size, secret, headers };
  if (mode === 'descriptor') {
    const signed = directEnabled(env);
    // Existing service workers only understand signed URLs. Require opt-in
    // before returning a descriptor for the authenticated same-origin proxy.
    if (signed || (nativeR2 && request.headers.get('x-edgechat-proxy') === 'v2')) {
      return Response.json(signed ? { ...info, url: await directSigner(env)(key) } : info, {
        headers: {
          'cache-control': 'private, no-store', 'x-edgechat-descriptor': signed ? 'v2' : 'proxy-v2',
          'x-content-type-options': 'nosniff', 'vary': 'X-EdgeChat-File, X-EdgeChat-Proxy',
        },
      });
    }
  }
  // 无 Service Worker 的浏览器、旧客户端和 Telegram 都能按块读取同一份历史密文。
  return decryptedResponse(info, request.headers.get('range'), async (offset, length) => {
    const ranged = await storage.get(key, { range: { offset, length } });
    if (!ranged?.body) throw new Error('附件读取失败');
    return ranged.body;
  });
}
