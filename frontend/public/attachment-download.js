import { CHUNK_BYTES, TAG_BYTES, cipherSize, decryptedResponse } from './attachment-crypto.js';

export const directPath = /^\/files\/\d+(?:%2f|\/)direct-v2(?:%2f|\/)[a-f0-9-]{36}$/i;
const stride = CHUNK_BYTES + TAG_BYTES;
const temporary = new Set([500, 502, 503, 504]);

// The caller's token is sent only to the original file endpoint. Never
// forward cookies, authorization or a referrer to a signed R2 URL.
async function authorized(request, headers) {
  const authorization = request.headers.get('authorization');
  if (authorization) headers.set('authorization', authorization);
  const options = {
    headers, credentials: request.credentials === 'omit' ? 'omit' : 'same-origin',
    mode: request.mode === 'cors' ? 'cors' : 'same-origin', referrerPolicy: 'no-referrer',
    redirect: 'error', cache: 'no-store', signal: request.signal,
  };
  return fetch(request.url, options);
}

async function retryTransient(request, operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await operation();
      if (attempt || !temporary.has(result.status)) return result;
      await result.body?.cancel().catch(() => {});
    } catch (error) {
      if (attempt || request.signal.aborted || !(error instanceof TypeError)) throw error;
    }
    if (request.signal.aborted) throw request.signal.reason;
  }
}

async function part(request, start, end, total) {
  const response = await authorized(request, new Headers({
    'x-edgechat-file': 'ciphertext-v2', range: `bytes=${start}-${end}`,
  }));
  if (response.status !== 206) {
    if (!response.ok) return response;
    await response.body?.cancel().catch(() => {});
    throw new Error('Expected encrypted range');
  }
  if (response.headers.get('content-range') !== `bytes ${start}-${end}/${total}`) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Invalid encrypted range');
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== end - start + 1) throw new TypeError('Incomplete encrypted range');
  return bytes;
}

// Each request spans a single authenticated AES-GCM chunk, including when
// the browser sends bytes=0-. A dropped connection repeats only that chunk.
async function viaProxy(request, info, onChunk) {
  const total = cipherSize(info.size);
  try {
    return await decryptedResponse(info, request.headers.get('range'), async (start, length) => {
      const limit = start + length;
      const next = async () => {
        const end = Math.min(start + stride, limit) - 1;
        const bytes = await retryTransient(request, () => part(request, start, end, total));
        if (bytes instanceof Response) throw bytes;
        start = end + 1;
        return bytes;
      };
      // Surface an ACL denial before committing the plaintext response.
      let first = await next();
      return new ReadableStream({
        async pull(controller) {
          controller.enqueue(first || await next());
          first = null;
          if (start === limit) controller.close();
        },
      }, { highWaterMark: 0 });
    }, onChunk);
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
}

export async function downloadAttachment(request, onChunk) {
  const headers = new Headers({ 'x-edgechat-file': 'descriptor', 'x-edgechat-proxy': 'v2' });
  const range = request.headers.get('range');
  if (range) headers.set('range', range);
  const descriptor = await retryTransient(request, () => authorized(request, headers));
  const kind = descriptor.headers.get('x-edgechat-descriptor');
  // An older deployment can still send a normal decrypted file.
  if (descriptor.status !== 200 || (kind !== 'v2' && kind !== 'proxy-v2')) return descriptor;
  const info = await descriptor.json();
  const path = new URL(request.url).pathname;
  if (!directPath.test(path) || decodeURIComponent(path.slice('/files/'.length)) !== info.key
    || !Number.isSafeInteger(info.size) || info.size < 0) throw new Error('Invalid file descriptor');
  if (kind === 'proxy-v2') return viaProxy(request, info, onChunk);
  return decryptedResponse(info, range, async (offset, length) => {
    const res = await fetch(info.url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` },
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: request.signal });
    if (res.status !== 206 || !res.body) throw new Error('附件分块读取失败');
    return res.body;
  }, onChunk);
}
