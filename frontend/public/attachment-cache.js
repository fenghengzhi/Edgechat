import { CHUNK_BYTES, plaintextRange } from './attachment-crypto.js';
import * as deviceCache from './device-cache.js';

// Smaller than an R2 encryption chunk so seeking and cancelling a video don't
// require buffering an entire file (or throwing away an entire R2 chunk).
const BLOCK = 1024 * 1024;
const denied = status => [401, 403, 404, 410].includes(status);
const lastByte = (size, index) => Math.min(size, (index + 1) * BLOCK) - 1;

async function mediaKey(request) {
  const url = new URL(request.url);
  const authenticated = url.searchParams.get('token') || request.headers.get('authorization');
  // Never persist token-bearing URLs, signed R2 URLs or decryption descriptors.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.pathname));
  return `media:v1:${authenticated ? 'user' : 'public'}:${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
}

function networkRequest(request, method, range) {
  const headers = new Headers();
  const authorization = request.headers.get('authorization');
  if (authorization) headers.set('authorization', authorization);
  if (range) headers.set('range', range);
  if (method === 'HEAD') headers.set('x-edgechat-file', 'access');
  return new Request(request.url, {
    method, headers, signal: request.signal, mode: request.mode === 'cors' ? 'cors' : 'same-origin',
    credentials: request.credentials === 'omit' ? 'omit' : 'same-origin',
    referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
  });
}

function fileInfo(response) {
  if (!response.body || response.redirected || response.headers.has('x-edgechat-descriptor')) return null;
  const type = response.headers.get('content-type');
  const disposition = response.headers.get('content-disposition');
  if (!type || !disposition) return null;
  if (response.status === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range'));
    if (!match) return null;
    const [, start, end, size] = match.map(Number);
    if (Number.isSafeInteger(size) && start <= end && end < size) return { start, end, size, type, disposition };
  }
  if (response.status === 200) {
    const size = Number(response.headers.get('x-edgechat-size') || response.headers.get('content-length'));
    if (Number.isSafeInteger(size) && size > 0) return { start: 0, end: size - 1, size, type, disposition };
  }
  return null;
}

function serve(meta, range, iterator) {
  const headers = {
    'content-type': meta.type, 'content-disposition': meta.disposition,
    'accept-ranges': 'bytes', 'content-length': String(range.end - range.start + 1),
    'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
  };
  if (range.partial) headers['content-range'] = `bytes ${range.start}-${range.end}/${meta.size}`;
  return new Response(new ReadableStream({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() { return iterator.return(); },
  }), { status: range.partial ? 206 : 200, headers });
}

// Feed the player as network bytes arrive. Only publish complete, aligned
// blocks, even when a Range begins in the middle or playback is interrupted.
async function* capture(response, info, save, from = info.start, to = info.end) {
  const reader = response.body.getReader();
  const captureEnd = Math.min(info.end, lastByte(info.size, Math.floor(to / BLOCK)));
  let offset = info.start;
  let block = null;
  try {
    while (offset <= captureEnd) {
      const { value, done } = await reader.read();
      if (done) throw new Error('附件数据不完整');
      let position = 0;
      while (position < value.byteLength && offset <= captureEnd) {
        const index = Math.floor(offset / BLOCK);
        const total = lastByte(info.size, index) + 1 - index * BLOCK;
        const within = offset % BLOCK;
        const count = Math.min(total - within, value.byteLength - position);
        if (!within && offset + total - 1 <= info.end) block = new Uint8Array(total);
        const piece = value.subarray(position, position + count);
        block?.set(piece, within);
        if (block && within + count === total) {
          await save(index, block.buffer);
          block = null;
        }
        const left = Math.max(0, from - offset);
        const right = Math.min(count, to - offset + 1);
        if (left < right) {
          // A transferred stream clones the backing buffer, even for a tiny
          // view. Don't copy a whole decrypted 8 MiB chunk for each block.
          const data = piece.subarray(left, right);
          yield data.buffer.byteLength > BLOCK ? data.slice() : data;
        }
        position += count;
        offset += count;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function cachedAttachment(request, owner, download, store = deviceCache) {
  if (!owner || request.method !== 'GET' || request.headers.has('if-range')) return download(request);
  const key = await mediaKey(request);
  const read = id => store.getEntry(owner, id).catch(() => null);
  const write = (id, value) => store.putEntry(owner, id, value).catch(() => false);
  const remove = id => store.deleteEntry(owner, id).catch(() => {});
  const part = index => `${key}:${index}`;
  const meta = await read(key);
  const requested = request.headers.get('range');
  const saved = new Set();
  const save = (index, bytes) => saved.has(index) || write(part(index), bytes);
  let registered = false;
  // An 8 MiB R2 chunk is larger than most player probes. Cache even the
  // parts outside the requested range so a later seek doesn't download it again.
  async function saveChunk(start, bytes, info) {
    if (!info.type || !info.disposition || (meta && info.size !== meta.size)) return;
    const tasks = [];
    for (let p = 0; p < bytes.length; p += BLOCK) {
      const index = (start + p) / BLOCK;
      tasks.push(write(part(index), bytes.slice(p, p + BLOCK).buffer).then(ok => {
        if (ok) saved.add(index);
      }));
    }
    await Promise.all(tasks);
    if (!registered && saved.size) registered = await write(key, info);
  }

  // An explicit retry asks for a complete fresh response, even if an earlier
  // aborted media request left a few cached blocks. Keep ordinary seeks local.
  const refresh = request.cache === 'reload' && !requested && !request.destination;
  if (!meta || refresh) {
    const response = await download(request, saveChunk);
    if (meta && denied(response.status)) await purge();
    const info = fileInfo(response);
    if (!info) return response;
    const { start, end, size, type, disposition } = info;
    const record = async (index, bytes) => {
      if (await save(index, bytes) && !registered) {
        registered = await write(key, { size, type, disposition });
      }
    };
    return serve(info, { start, end, partial: response.status === 206 }, capture(response, info, record));
  }

  async function purge() {
    await remove(key);
    await Promise.all(Array.from({ length: Math.ceil(meta.size / BLOCK) }, (_, i) => remove(part(i))));
  }

  // Verify access even for immutable keys: an attachment may have been
  // withdrawn, or the viewer may have left the group since the previous read.
  let probe = null;
  try {
    probe = await fetch(networkRequest(request, 'HEAD'));
  } catch (error) {
    if (request.signal.aborted || !(error instanceof TypeError)) throw error;
  }
  if (probe) {
    if (denied(probe.status)) await purge();
    if (!probe.ok) return probe;
    if (probe.headers.get('x-edgechat-file') !== 'granted') return download(request);
  }

  const range = plaintextRange(requested, meta.size);
  if (!range) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${meta.size}` } });

  async function* replay() {
    let offset = range.start;
    while (offset <= range.end) {
      if (request.signal.aborted) throw request.signal.reason;
      const index = Math.floor(offset / BLOCK);
      const start = index * BLOCK;
      const end = lastByte(meta.size, index);
      const bytes = await read(part(index));
      if (bytes instanceof ArrayBuffer && bytes.byteLength === end + 1 - start) {
        yield new Uint8Array(bytes, offset - start, Math.min(end, range.end) + 1 - offset);
        offset = end + 1;
        continue;
      }
      if (!probe) throw new Error('该部分附件尚未缓存');
      // Refill a hole up to the current encrypted chunk boundary. Legacy
      // servers may ignore Range and return a full 200 starting at byte zero.
      let until = Math.min(lastByte(meta.size, Math.floor(range.end / BLOCK)),
        (Math.floor(start / CHUNK_BYTES) + 1) * CHUNK_BYTES - 1);
      // A previous seek can leave a hole immediately before a cached tail.
      // Stop at that block rather than asking for the entire suffix again.
      const lookahead = Math.floor(until / BLOCK) - index;
      if (lookahead > 0 && store.firstStoredIndex) {
        const following = Array.from({ length: lookahead }, (_, i) => part(index + 1 + i));
        const hit = await store.firstStoredIndex(owner, following);
        if (hit >= 0) until = (index + 1 + hit) * BLOCK - 1;
      }
      const response = await download(networkRequest(request, 'GET', `bytes=${start}-${until}`), saveChunk);
      if (denied(response.status)) await purge();
      const info = fileInfo(response);
      if (!info || info.size !== meta.size || info.start > offset || info.end < offset) {
        await response.body?.cancel();
        throw new Error('附件分块读取失败');
      }
      yield* capture(response, info, save, offset, Math.min(range.end, info.end));
      offset = info.end + 1;
    }
  }
  return serve(meta, range, replay());
}
