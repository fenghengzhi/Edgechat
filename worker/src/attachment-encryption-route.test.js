import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { registerUploadRoutes } from './api/upload.js';
import { encryptAttachment } from './encryption.js';

const keyring = JSON.stringify({
  activeKeyId: 'v1',
  keys: {
    v1: Buffer.from(Uint8Array.from({ length: 32 }, (_, index) => 255 - index)).toString('base64')
  }
});

const sessions = {
  async get() {
    return JSON.stringify({ userId: 42, isAdmin: false, sessionVersion: 0 });
  }
};

function fileDb({ accessible, metadata = true }) {
  return {
    prepare(sql) {
      return {
        bind() {
          return {
            async all() {
              if (sql.includes('AS public_reference')) {
                return { results: [{ public_reference: 0 }] };
              }
              if (sql.includes('FROM users u')) {
                return { results: [{ id: 42, is_disabled: 0, session_version: 0, is_super_admin: 0 }] };
              }
              if (sql.includes('SELECT filename, content_type, size')) {
                return metadata
                  ? { results: [{ filename: '报告.bin', content_type: 'application/octet-stream', size: 4 }] }
                  : { results: [] };
              }
              return { results: accessible ? [{ found: 1 }] : [] };
            }
          };
        }
      };
    }
  };
}

test('attachment upload reports when the deployment has no R2 binding', async () => {
  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    c.set('session', { userId: 42 });
    return next();
  });
  registerUploadRoutes(app);

  const formData = new FormData();
  formData.set('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));
  const response = await app.request(
    'https://edgechat.test/api/upload',
    {
      method: 'POST',
      body: formData
    },
    {}
  );

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: '当前部署没有绑定 R2，无法上传附件'
  });
});

test('authorized attachment download decrypts bytes and disables shared caching', async () => {
  const objectKey = '42/example.bin';
  const plaintext = Uint8Array.from([1, 2, 3, 4]);
  const ciphertext = await encryptAttachment(keyring, plaintext, objectKey);
  const object = {
    uploaded: new Date('2026-08-10T00:00:00Z'),
    customMetadata: {},
    async arrayBuffer() {
      return ciphertext.buffer;
    },
    writeHttpMetadata(headers) {
      headers.set('content-type', 'application/octet-stream');
      headers.set('cache-control', 'public, max-age=31536000');
    }
  };
  const app = new Hono();
  registerUploadRoutes(app);

  const response = await app.request(
    `https://edgechat.test/files/${objectKey}?token=valid-session`,
    {},
    {
      DB: fileDb({ accessible: true }),
      SESSIONS: sessions,
      FILES: {
        async get() {
          return object;
        }
      },
      EDGECHAT_ENCRYPTION_KEYRING: keyring
    }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), plaintext);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-edgechat-size'), '4');
  assert.match(response.headers.get('content-disposition'), /%E6%8A%A5%E5%91%8A\.bin/);
});

test('attachment access probes recheck the current ACL without reading legacy or direct objects', async () => {
  const app = new Hono();
  registerUploadRoutes(app);
  for (const key of ['42/old.jpg', `42/direct-v2/${crypto.randomUUID()}`]) {
    for (const accessible of [true, false]) {
      const response = await app.request(
        `https://edgechat.test/files/${encodeURIComponent(key)}?token=valid-session`,
        { method: 'HEAD', headers: { 'x-edgechat-file': 'access' } },
        { DB: fileDb({ accessible }), SESSIONS: sessions, FILES: {} }
      );
      assert.equal(response.status, accessible ? 204 : 403);
      assert.equal(response.headers.get('x-edgechat-file'), accessible ? 'granted' : null);
      if (accessible) assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.body, null);
    }
  }
});

test('unauthorized attachment download is rejected before reading R2', async () => {
  let r2Read = false;
  const app = new Hono();
  registerUploadRoutes(app);

  const response = await app.request(
    'https://edgechat.test/files/42/private.bin',
    {},
    {
      DB: fileDb({ accessible: false }),
      FILES: {
        async get() {
          r2Read = true;
          return null;
        }
      },
      EDGECHAT_ENCRYPTION_KEYRING: keyring
    }
  );

  assert.equal(response.status, 403);
  assert.equal(r2Read, false);
});

test('proxy descriptors and ciphertext parts independently require current attachment access', async () => {
  const app = new Hono();
  registerUploadRoutes(app);
  const key = `42/direct-v2/${crypto.randomUUID()}`;
  const url = `https://edgechat.test/files/${encodeURIComponent(key)}`;
  let reads = 0;
  const read = async () => { reads++; return null; };
  const env = { DB: fileDb({ accessible: false }), SESSIONS: sessions, FILES: { head: read, get: read } };
  for (const headers of [
    { 'x-edgechat-file': 'descriptor', 'x-edgechat-proxy': 'v2' },
    { 'x-edgechat-file': 'ciphertext-v2', range: 'bytes=0-19' },
  ]) {
    // A four-byte fixture has a single ciphertext part with a 16-byte GCM tag.
    for (const suffix of ['', '?token=valid-session']) {
      const response = await app.request(url + suffix, { headers }, env);
      assert.equal(response.status, 403);
      assert.equal(response.headers.has('x-edgechat-descriptor'), false);
    }
  }
  assert.equal(reads, 0);
});

test('authorized attachment download reports when the deployment has no R2 binding', async () => {
  const app = new Hono();
  registerUploadRoutes(app);

  const response = await app.request(
    'https://edgechat.test/files/42/private.bin?token=valid-session',
    {},
    { DB: fileDb({ accessible: true }), SESSIONS: sessions }
  );

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: '当前部署没有绑定 R2，无法读取附件'
  });
});

test('telegram attachment downloads through message authorization without uploaded file ownership', async () => {
  const objectKey = 'telegram/-1001/9-example.jpg';
  const plaintext = Uint8Array.from([5, 6, 7]);
  const ciphertext = await encryptAttachment(keyring, plaintext, objectKey);
  const app = new Hono();
  registerUploadRoutes(app);

  const response = await app.request(
    `https://edgechat.test/files/${encodeURIComponent(objectKey)}?token=valid-session`,
    {},
    {
      DB: fileDb({ accessible: true, metadata: false }),
      SESSIONS: sessions,
      FILES: {
        async get() {
          return {
            customMetadata: { filename: 'telegram-photo.jpg' },
            async arrayBuffer() {
              return ciphertext.buffer;
            },
            writeHttpMetadata(headers) {
              headers.set('content-type', 'image/jpeg');
            }
          };
        }
      },
      EDGECHAT_ENCRYPTION_KEYRING: keyring
    }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), plaintext);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.match(response.headers.get('content-disposition'), /telegram-photo\.jpg/);
});
