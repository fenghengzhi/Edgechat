import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import * as Vue from 'vue';

// Render the actual settings template, substituting only the native bridge and lifecycle.
const url = new URL('../frontend/src/components/settings/AndroidNotificationSettings.vue', import.meta.url);
const { descriptor } = parse(readFileSync(url, 'utf8'));
const id = 'android-notification-settings';
const script = compileScript(descriptor, { id, genDefaultAs: 'Page' });
const template = compileTemplate({ id, source: descriptor.template.content,
  compilerOptions: { mode: 'function', prefixIdentifiers: true, bindingMetadata: script.bindings } });
const render = runInNewContext(`(function () { ${template.code} })()`, { Vue });
const flush = () => new Promise(resolve => setImmediate(resolve));

async function settings({ enabled = true, available = true, usingNtfy = false } = {}) {
  const notificationsEnabled = Vue.ref(enabled);
  const huawei = { available, configured: available, requested: false, registered: false, preview: false, groupPreview: false, error: '' };
  const ntfy = { available: usingNtfy, requested: usingNtfy, registered: usingNtfy };
  const window = new EventTarget();
  const timers = new Set();
  const writes = [];
  let reads = 0;
  let mount, unmount;
  const setup = runInNewContext(`${script.content.replace(/^import .*$/gm, '')}\nPage.setup({}, { expose() {} })`, {
    ref: Vue.ref, computed: Vue.computed, window, UiButton: 'button', store: { session: { userId: 1 } },
    onMounted(fn) { mount = fn; }, onBeforeUnmount(fn) { unmount = fn; },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    useI18n: () => ({ t: key => key.replace('settings.android.', '') }),
    useBrowserNotifications: () => ({
      notificationsEnabled, notificationPermission: 'granted', notificationActionLabel: 'toggle',
      syncNotificationPermission() {}, toggleNotifications() { notificationsEnabled.value = !notificationsEnabled.value; },
    }),
    async nativeOfflinePush(enabled) {
      if (enabled !== undefined) ntfy.requested = ntfy.registered = enabled;
      return { ...ntfy };
    },
    async nativeHuaweiPush(options) {
      reads++;
      if (options) {
        writes.push({ ...options });
        if (options.enabled === false && huawei.offline) return { ...huawei, error: 'network' };
        if (options.enabled !== undefined) {
          huawei.requested = options.enabled;
          huawei.registered = false;
          huawei.error = '';
          if (options.enabled) ntfy.requested = ntfy.registered = false;
        }
        if (!huawei.error && options.preview !== undefined) huawei.preview = options.preview;
        if (!huawei.error && options.groupPreview !== undefined) huawei.groupPreview = options.groupPreview;
      }
      return { ...huawei };
    },
  });
  const view = Vue.proxyRefs(setup);
  function find(label) {
    function visit(node) {
      if (node.type === label || node.props?.id === label || node.children === label || node.children?.[0]?.children === label) return node;
      if (Array.isArray(node.children)) return node.children.map(visit).find(Boolean);
    }
    return visit(render({}, [], {}, view));
  }
  function click(label) { return find(label).props.onClick({ preventDefault() {} }); }
  mount();
  await flush();
  return { huawei, ntfy, timers, writes, click, find, unmount, window, reads: () => reads };
}

test('Huawei Push replaces ntfy, shows generic notifications first and saves previews only on request', async () => {
  const page = await settings({ usingNtfy: true });
  await page.click('huaweiSwitch');
  assert.deepEqual(page.writes, [{ enabled: true, preview: false, groupPreview: false }]);
  assert.ok(page.find('huaweiWaiting'));
  assert.ok(!page.find('offline') && !page.find('disconnect'));
  page.huawei.registered = true;
  await [...page.timers][0]();
  assert.equal(page.timers.size, 0);
  assert.ok(page.find('huaweiRegistered') && page.find('huaweiPrivacy'));
  assert.equal(page.find('input').props.checked, false);
  assert.equal(page.find('huawei-group-preview').props.checked, false);
  await page.click('input');
  assert.deepEqual(page.writes.at(-1), { preview: true });
  assert.equal(page.find('input').props.checked, true);
  page.huawei.error = 'network';
  await page.click('input');
  assert.equal(page.find('input').props.checked, true);
  assert.ok(page.find('settings.push.saveFailed'));
  await page.click('huaweiDisable');
  assert.ok(page.find('connect') && !page.find('input'));
});

test('upgrading with DM previews keeps group previews off until explicitly enabled', async () => {
  const page = await settings();
  page.huawei.requested = page.huawei.registered = page.huawei.preview = true;
  delete page.huawei.groupPreview;
  page.window.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(page.find('input').props.checked, true);
  assert.equal(page.find('huawei-group-preview').props.checked, false);
  assert.deepEqual(page.writes, []);
  await page.click('huawei-group-preview');
  assert.deepEqual(page.writes.at(-1), { groupPreview: true });
  assert.equal(page.find('huawei-group-preview').props.checked, true);
  assert.equal(page.find('input').props.checked, true);
  await page.click('input');
  assert.deepEqual(page.writes.at(-1), { preview: false });
  assert.equal(page.find('huawei-group-preview').props.checked, true);
  assert.equal(page.find('input').props.checked, false);
  page.huawei.error = 'network';
  await page.click('huawei-group-preview');
  assert.deepEqual(page.writes.at(-1), { groupPreview: false });
  assert.equal(page.find('huawei-group-preview').props.checked, true);
  assert.ok(page.find('settings.push.saveFailed'));
  page.huawei.error = '';
  await page.click('common.retry');
  assert.deepEqual(page.writes.at(-1), { groupPreview: false });
  assert.equal(page.find('huawei-group-preview').props.checked, false);
  page.unmount();
});

test('the main notification toggle retains the binding until remote unsubscription succeeds', async () => {
  const page = await settings();
  await page.click('huaweiEnable');
  page.huawei.registered = true;
  page.huawei.offline = true;
  await page.click('toggle');
  assert.deepEqual(page.writes.at(-1), { enabled: false });
  assert.ok(page.find('settings.push.saveFailed') && page.find('huaweiDisable'));
  page.huawei.offline = false;
  await page.click('common.retry');
  assert.equal(page.huawei.requested, false);
  assert.ok(!page.find('huawei'));
});

test('a preference sync failure can be retried on an already registered Huawei device', async () => {
  const page = await settings();
  page.huawei.requested = page.huawei.registered = page.huawei.preview = true;
  page.huawei.error = 'network';
  page.window.dispatchEvent(new Event('focus'));
  await flush();
  assert.ok(page.find('settings.push.saveFailed'));
  await page.click('common.retry');
  assert.deepEqual(page.writes.at(-1), { enabled: true });
  assert.equal(page.huawei.preview, true);
  assert.equal(page.timers.size, 1);
  page.unmount();
});

test('registration retries do not pile up polls or resume after leaving the settings page', async () => {
  const page = await settings();
  await page.click('huaweiEnable');
  page.window.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(page.timers.size, 1);
  page.huawei.error = 'token';
  await [...page.timers][0]();
  assert.equal(page.timers.size, 0);
  assert.ok(page.find('huaweiToken'));
  await page.click('common.retry');
  assert.equal(page.timers.size, 1);
  page.unmount();
  page.window.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(page.timers.size, 0);
});

test('provider options require basic notifications and non-HMS devices keep the ntfy setup', async () => {
  const page = await settings({ enabled: false, available: false });
  assert.ok(!page.find('offline') && !page.find('huawei'));
  assert.equal(page.reads(), 0);
  await page.click('toggle');
  assert.ok(page.find('offline') && !page.find('huawei'));
  assert.deepEqual(page.writes, []);
});

test('a stalled registration stops polling, allows retry, and restores ntfy if Huawei becomes unavailable', async () => {
  const page = await settings();
  await page.click('huaweiEnable');
  for (let i = 0; i < 10; i++) await [...page.timers][0]();
  assert.equal(page.timers.size, 0);
  assert.ok(page.find('settings.push.saveFailed') && page.find('common.retry'));
  page.huawei.available = page.huawei.configured = false;
  page.window.dispatchEvent(new Event('focus'));
  await flush();
  assert.ok(page.find('huaweiUnavailable') && !page.find('offline'));
  await page.click('huaweiDisable');
  assert.ok(!page.find('huawei') && page.find('offline'));
});
