import {
  canAccessFile,
  getUploadedFileByClientId,
  getUploadedFileMetadata,
  recordUploadedFile
} from '../data/uploaded-files.js';
import { decryptAttachment, encryptAttachment } from '../encryption.js';
import { plaintextRange } from '../../../frontend/public/attachment-crypto.js';
import { normalizeContentType, safeFilenameExtension, sanitizeFilename } from '../attachment-metadata.js';
import { validateSession } from '../session.js';
import { errorResponse, requestBodyTooLarge } from '../utils.js';
import { getFileStorage, hasFileStorage } from '../storage/index.ts';
import { MIB, proxyCeiling, uploadLimits } from '../storage/direct-config.ts';
import { putChunkedFile } from '../storage/chunked-upload.ts';
import { prepareVideoPoster, readVideoPoster, storeVideoPoster } from '../storage/video-poster.js';
import { isDirectFile, serveDirectFile } from '../storage/direct-read.ts';
import { ApiError } from '../errors.js';

const FILE_RESPONSE_CACHE_CONTROL = 'private, no-store';
const UPLOAD_BODY_OVERHEAD_BYTES = 1024 * 1024;
const APK_CONTENT_TYPE = 'application/vnd.android.package-archive';
const APK_FALLBACK_TYPES = new Set(['', 'application/octet-stream', 'application/zip', 'application/x-zip-compressed']);
const BLOCKED_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'text/xml',
  'application/xml'
]);

function isInlineContentType(contentType) {
  if (!contentType) {
    return false;
  }
  if (contentType === 'application/pdf') {
    return true;
  }
  if (contentType.startsWith('image/')) {
    return contentType !== 'image/svg+xml';
  }
	if (contentType.startsWith('video/')) {
		return true;
	}
	if (contentType.startsWith('audio/')) {
		return true;
	}
	return false;
}

function contentDispositionValue(kind, filename) {
  const safeUtf8 = sanitizeFilename(filename);
  const safeAscii = safeUtf8
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/"/g, '')
    .trim()
    .slice(0, 150) || 'file';
  return `${kind}; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(safeUtf8)}`;
}

export function validateUpload(env, file, maxFileSize) {
  if (file.size > maxFileSize) {
    throw new ApiError(`文件大小不能超过 ${Math.round(maxFileSize / 1024 / 1024)}MB`, 413);
  }

  let contentType = normalizeContentType(file.type);
  if (BLOCKED_MIME_TYPES.has(contentType)) {
    throw new ApiError('该文件类型不允许上传');
  }

  const allowed = String(env.ALLOWED_FILE_TYPES || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const permits = type => !allowed.length || allowed.some(prefix =>
    prefix === APK_CONTENT_TYPE ? type === prefix : type.startsWith(prefix));
  // File pickers can report an APK as ZIP or untyped binary. Keep other binaries and ZIP-only policies intact.
  if (APK_FALLBACK_TYPES.has(contentType) && safeFilenameExtension(file.name) === '.apk' && permits(APK_CONTENT_TYPE)) {
    contentType = APK_CONTENT_TYPE;
  }
  if (!permits(contentType)) {
    throw new ApiError('该文件类型不允许上传');
  }
  return contentType || 'application/octet-stream';
}

export function registerUploadRoutes(app) {
  app.post('/api/upload', async (c) => {
    if (!hasFileStorage(c.env)) {
      return errorResponse('当前部署没有绑定 R2，无法上传附件', 503);
    }

    const session = c.get('session');
    const maxFileSize = (await uploadLimits(c.env)).proxyBytes;
    if (requestBodyTooLarge(c.req.raw, maxFileSize + UPLOAD_BODY_OVERHEAD_BYTES)) {
      return errorResponse(`文件大小不能超过 ${Math.round(maxFileSize / 1024 / 1024)}MB`, 413);
    }
    const formData = await c.req.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
      return errorResponse('请选择文件');
    }

    try {
      const result = await saveUploadedFile(c.env, session, file, {
        maxFileSize, poster: formData.get('poster'), durationMs: formData.get('durationMs')
      });
      return c.json({ file: result.file });
    } catch (error) {
      const message = String(error?.message || '');
      if (message.startsWith('文件大小不能超过') || message === '该文件类型不允许上传') {
        return errorResponse(message, error.status || 400);
      }
      throw error;
    }
  });

  app.get('/api/video-poster', async c => {
    c.header('Cache-Control', FILE_RESPONSE_CACHE_CONTROL);
    const key = c.req.query('key');
    if (!key || !await canAccessFile(c.env.DB, key, c.get('session').userId, [new URL(c.req.url).origin])) {
      return c.json({ error: '无权查看视频封面' }, 403);
    }
    // An immutable attachment can have a cached poster extracted on first
    // playback, even if its original uploader didn't supply a preview.
    if (c.req.query('cached') === '1') return c.json({ unchanged: true });
    const storage = getFileStorage(c.env);
    if (!storage) return c.json({ error: '当前部署无法读取视频封面' }, 503);
    return c.json(await readVideoPoster(c.env, storage, key));
  });

  app.get('/files/:key{.+}', async (c) => {
    const key = decodeURIComponent(c.req.param('key'));
    const authorization = c.req.header('authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : new URL(c.req.url).searchParams.get('token') || '';
    const auth = token ? await validateSession(c.env, token) : null;
    const canRead = await canAccessFile(c.env.DB, key, auth?.ok ? auth.session.userId : null, [new URL(c.req.url).origin]);
    if (!canRead) {
      return new Response('Forbidden', { status: 403 });
    }
    const storage = getFileStorage(c.env);
    if (!storage) {
      return errorResponse('当前部署没有绑定 R2，无法读取附件', 503);
    }

    // The PWA checks the same live file ACL before reusing local bytes. This
    // probe never opens an R2 object, decrypts a file or issues a signed URL.
    if (c.req.raw.method === 'HEAD' && c.req.header('x-edgechat-file') === 'access') {
      return new Response(null, {
        status: 204,
        headers: { 'cache-control': FILE_RESPONSE_CACHE_CONTROL, 'x-edgechat-file': 'granted' }
      });
    }

    if (isDirectFile(key)) {
      const metadata = await getUploadedFileMetadata(c.env.DB, key);
      if (!metadata) return new Response('Not Found', { status: 404 });
      const type = metadata.contentType;
      const disposition = contentDispositionValue(isInlineContentType(type) ? 'inline' : 'attachment', metadata.filename);
      return serveDirectFile(c.env, key, metadata, c.req.raw, disposition);
    }
    const [object, fileMetadata] = await Promise.all([
      storage.get(key),
      getUploadedFileMetadata(c.env.DB, key)
    ]);
    if (!object) {
      return new Response('Not Found', { status: 404 });
    }

    let decrypted;
    try {
      decrypted = await decryptAttachment(c.env, await object.arrayBuffer(), key);
    } catch (error) {
      console.error('Failed to decrypt attachment', { key, error });
      throw error;
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('cache-control', FILE_RESPONSE_CACHE_CONTROL);
    // The private site gateway strips Content-Length on its way to the browser.
    headers.set('x-edgechat-size', String(decrypted.bytes.byteLength));
    if (object.uploaded) {
      headers.set('last-modified', object.uploaded.toUTCString());
    }

    headers.set('x-content-type-options', 'nosniff');
    headers.set('referrer-policy', 'no-referrer');
    headers.set(
      'content-security-policy',
      "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'"
    );

    const contentType =
      normalizeContentType(fileMetadata?.contentType) ||
      normalizeContentType(headers.get('content-type')) ||
      'application/octet-stream';
    headers.set('content-type', contentType);
    const inlineAllowed = isInlineContentType(contentType);
    const dispositionKind =
      inlineAllowed && !contentType.startsWith('text/') ? 'inline' : 'attachment';
    const filename =
      fileMetadata?.filename || object.customMetadata?.filename || key.split('/').pop() || 'file';
    headers.set('content-disposition', contentDispositionValue(dispositionKind, filename));

    // Legacy AES-GCM objects must be authenticated in full, but clients
    // resuming a partial video cache need only the requested plaintext.
    if (contentType.startsWith('video/')) {
      headers.set('accept-ranges', 'bytes');
      const size = decrypted.bytes.byteLength;
      const requested = c.req.raw.method === 'GET' && !c.req.header('if-range') && c.req.header('range');
      if (requested) {
        const range = plaintextRange(requested, size);
        if (!range) {
          headers.set('content-range', `bytes */${size}`);
          return new Response(null, { status: 416, headers });
        }
        headers.set('content-range', `bytes ${range.start}-${range.end}/${size}`);
        headers.set('content-length', String(range.end - range.start + 1));
        return new Response(decrypted.bytes.subarray(range.start, range.end + 1), { status: 206, headers });
      }
    }

    return new Response(decrypted.bytes, { headers });
  });
}

export async function saveUploadedFile(env, session, file, {
  clientUploadId = null, maxFileSize = proxyCeiling(env), poster = null, durationMs = null
} = {}) {
  const contentType = validateUpload(env, file, maxFileSize);
  const storage = getFileStorage(env);
  if (clientUploadId) {
    const existing = await getUploadedFileByClientId(env.DB, session.userId, clientUploadId);
    if (existing) return { file: existing, created: false };
  }

  const preview = await prepareVideoPoster(poster, durationMs, contentType);
  const filename = sanitizeFilename(file.name);
  let key;
  if (file.size > 20 * MIB && storage === env.FILES) {
    key = `${session.userId}/direct-v2/${crypto.randomUUID()}`;
    await putChunkedFile(env, key, file);
  } else {
    const extension = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')) : '';
    key = `${session.userId}/${Date.now()}-${crypto.randomUUID()}${extension}`;
    const encryptedFile = await encryptAttachment(env, await file.arrayBuffer(), key);
    await storage.put(key, encryptedFile, {
      httpMetadata: { contentType, cacheControl: FILE_RESPONSE_CACHE_CONTROL },
      customMetadata: { filename, edgechatEncryption: 'v1' }
    });
  }

  try {
    await recordUploadedFile(env.DB, {
      key,
      ownerUserId: session.userId,
      filename,
      contentType,
      size: file.size,
      clientUploadId
    });
  } catch (error) {
    // 元数据失败或幂等键竞争时移除本次新对象，避免存储后端留下没有稳定引用的副本。
    try {
      await storage.delete(key);
    } catch (deleteError) {
      console.warn('Failed to delete orphaned upload after metadata error', deleteError);
    }
    if (clientUploadId && String(error?.message || error).includes('UNIQUE')) {
      const existing = await getUploadedFileByClientId(env.DB, session.userId, clientUploadId);
      if (existing) return { file: existing, created: false };
    }
    throw error;
  }

  // Register the parent first, so even a dropped upload response leaves
  // the poster covered by the existing orphan cleanup and retry queue.
  if (preview) {
    try {
      await storeVideoPoster(env, storage, key, preview);
    } catch {
      // A missing poster is recoverable on playback. Avoid retransmitting a video.
      console.warn('Video poster unavailable after upload');
    }
  }

  return {
    created: true,
    file: {
      key,
      name: filename,
      type: contentType,
      size: file.size,
      url: `/files/${encodeURIComponent(key)}`
    }
  };
}
