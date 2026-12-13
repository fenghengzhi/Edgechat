// Run after npm run build with Playwright Chromium installed (or BROWSER_CHANNEL=chrome).
// No Cloudflare credentials, production messages, or existing browser profiles are used.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { chromium } from 'playwright';
import { historyDelta, HISTORY_HEADER } from '../../shared/history-delta.js';

const dist = new URL('../../frontend/dist/', import.meta.url);
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
let user = 1;
let deltaRequests = 0;
let assetRequests = 0;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  res.setHeader('Cache-Control', 'private, no-store');
  if (path.startsWith('/api/')) {
    const send = data => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
    };
    if (path === '/api/auth/logout') user = 0;
    if (path === '/api/auth/session') return send({ session: {
      userId: user, username: 'tester', displayName: 'Tester', token: `test-only-${user}`,
    } });
    if (path === '/api/site') return send({ site: { siteName: 'EdgeChat' } });
    if (path === '/api/bootstrap') return send({ users: [], dms: [], channels: [
      { kind: 'public', id: user, isGeneral: true, isMember: true, name: `Room ${user}` },
    ] });
    if (path === '/api/messages') {
      const messages = [{ id: 9, content: `Test content ${user}`, sender: { id: 3, displayName: 'Sender' } }];
      const delta = await historyDelta(req.headers[HISTORY_HEADER.toLowerCase()], messages, null);
      if (delta) deltaRequests++;
      return send(delta ? { historyDelta: delta } : { messages, pinnedMessage: null });
    }
    return send({});
  }
  try {
    if (path.startsWith('/assets/')) assetRequests++;
    const target = new URL(['/', '/login', '/settings'].includes(path) ? 'index.html' : path.slice(1), dist);
    if (!target.href.startsWith(dist.href)) throw new Error('Outside test root');
    let bytes = await readFile(target);
    if (target.pathname.endsWith('/index.html') && user) {
      bytes = bytes.toString().replace('</head>', '<meta name="app-session" content="1"></head>');
    }
    res.writeHead(200, { 'Content-Type': types[extname(target.pathname)], 'X-EdgeChat-Public-Assets': '1' });
    res.end(bytes);
  } catch {
    res.writeHead(404).end();
  }
});
server.on('upgrade', (_, socket) => socket.destroy());
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL });
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await browser.newPage({ locale: 'zh-CN' });
  page.setDefaultTimeout(10000);
  page.on('dialog', dialog => dialog.accept());
  const openRoom = async id => {
    await page.locator('.sidebar-item', { hasText: `Room ${id}` }).first().click();
    await page.getByText(`Test content ${id}`).first().waitFor();
  };
  const waitForKeys = expected => page.waitForFunction(async keys => {
    const db = await new Promise(resolve => {
      const request = indexedDB.open('edgechat-private-v1');
      request.onsuccess = () => resolve(request.result);
    });
    const store = db.transaction('data').objectStore('data');
    return new Promise(resolve => {
      const request = store.getAllKeys();
      request.onsuccess = () => {
        db.close();
        resolve(JSON.stringify(request.result) === JSON.stringify(keys));
      };
    });
  }, expected);

  await page.goto(origin);
  await openRoom(1);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await waitForKeys(['profile', 'room:public:1', 'sidebar']);
  const before = assetRequests;
  await page.reload();
  const updated = page.waitForResponse(res => res.url().includes('/api/messages?'));
  await openRoom(1);
  await updated;
  assert.ok(deltaRequests);
  assert.equal(assetRequests, before);
  await page.context().setOffline(true);
  await page.reload();
  await openRoom(1);
  await page.getByText(/离线浏览中/).waitFor();
  assert.equal(await page.locator('.chat-call-controls').count(), 0);
  await Promise.all([page.waitForEvent('load'), page.context().setOffline(false)]);
  await openRoom(1);

  await page.goto(`${origin}/settings`);
  const limit = page.locator('.device-cache select');
  assert.equal(await limit.inputValue(), String(1024 ** 3));
  await limit.selectOption(String(128 * 1024 ** 2));
  await page.getByText('缓存上限已更新。').waitFor();
  await page.locator('.device-cache button').click();
  await page.getByText('本地缓存已清除。').waitFor();
  await waitForKeys([]);
  await page.goto(origin);
  await openRoom(1);
  await waitForKeys(['profile', 'room:public:1', 'sidebar']);
  user = 2;
  await page.reload();
  await openRoom(2);
  await waitForKeys(['profile', 'room:public:2', 'sidebar']);
  await page.locator('.right-sidebar-action--danger').first().click();
  await page.waitForURL('**/login');
  await waitForKeys([]);
  user = 3;
  await page.goto(origin);
  await openRoom(3);
  await waitForKeys(['profile', 'room:public:3', 'sidebar']);
  await page.context().setOffline(true);
  await page.reload();
  await openRoom(3);
  await page.locator('.right-sidebar-action--danger').first().click();
  await page.waitForURL('**/login');
  await waitForKeys([]);
  assert.equal(user, 3);
  await page.context().setOffline(false);
  await page.goto(origin);
  await page.waitForURL('**/login');
  assert.equal(user, 0, 'the previous cookie must be revoked before restoring a session');
  await waitForKeys([]);

  const trial = await page.evaluate(async () => {
    const { openOwner, putEntry, getEntry, resetCache, setLimit, cacheUsage } = await import('/device-cache.js');
    const owner = await openOwner('test-session');
    await setLimit(owner, 2500);
    const save = key => putEntry(owner, key, new ArrayBuffer(1000));
    await save('a');
    await save('b');
    await getEntry(owner, 'a');
    await save('c');
    const hits = await Promise.all(['a', 'b', 'c'].map(async key => !!await getEntry(owner, key)));
    const stats = await cacheUsage(owner);
    const late = save('d');
    await resetCache(owner);
    await late;
    const stale = await save('d');
    const data = await getEntry(await openOwner('test-session'), 'd');
    return { hits, stats, stale, data };
  });
  assert.deepEqual(trial.hits, [true, false, true]);
  assert.ok(trial.stats.bytes <= trial.stats.limit);
  assert.equal(trial.stale, false);
  assert.equal(trial.data, null);
  console.log('PWA reload, delta sync, offline restore, settings, account isolation, logout and LRU passed.');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
