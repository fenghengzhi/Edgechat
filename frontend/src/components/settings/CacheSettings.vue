<script setup>
import { computed, onMounted, ref } from 'vue';
import { supportsCache, changeLimit, clearLocalCache, usage } from '../../pwa-cache.js';
import { useI18n } from '../../i18n.js';
import { prepareAndroidVideo } from '../chat/android-video.js';

const { t } = useI18n();
const stats = ref(null);
const busy = ref(false);
const streaming = ref(null);
const notice = ref('');
const sizes = [128, 256, 512, 1024, 2048, 4096].map(size => size * 1024 ** 2);
const fill = computed(() => Math.min(100, 100 * stats.value.bytes / stats.value.limit));

function format(bytes) {
  if (!bytes) return '0 B';
  const i = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${Number((bytes / 1024 ** i).toFixed(2))} ${['B', 'KiB', 'MiB', 'GiB'][i]}`;
}

async function update(action, message) {
  busy.value = true;
  notice.value = '';
  try {
    if (action) await action();
    stats.value = await usage();
    notice.value = stats.value ? message : 'cache.error';
  } catch {
    notice.value = 'cache.error';
  } finally {
    busy.value = false;
  }
}
onMounted(async () => {
  void update(null, '');
  if (!supportsCache) streaming.value = await prepareAndroidVideo();
});

function resize(event) {
  const value = Number(event.target.value);
  void update(async () => {
    if (!await changeLimit(value)) throw new Error();
  }, 'cache.saved');
}

function clear() {
  if (window.confirm(t(supportsCache ? 'cache.confirm' : 'cache.confirmVideo'))) void update(clearLocalCache, 'cache.cleared');
}
</script>

<template>
  <section class="device-cache" :aria-busy="busy">
    <h2>{{ t('cache.title') }}</h2>
    <template v-if="stats">
      <div class="row">
        <span>{{ t(supportsCache ? 'cache.private' : 'cache.video') }}</span>
        <strong>{{ format(stats.bytes) }} / {{ format(stats.limit) }}</strong>
      </div>
      <div class="meter" aria-hidden="true"><div :style="{ width: fill + '%' }"></div></div>
      <div v-if="supportsCache" class="row">
        <span>{{ t('cache.assets') }}</span>
        <strong>{{ format(stats.assets) }}</strong>
      </div>
      <div v-else-if="streaming !== null" class="row">
        <span>{{ t('cache.playback') }}</span>
        <strong>{{ t(streaming ? 'cache.streaming' : 'cache.buffered') }}</strong>
      </div>
      <label class="row">
        {{ t('cache.limit') }}
        <select :disabled="busy" :value="stats.limit" @change="resize">
          <option v-for="size in sizes" :key="size" :value="size">{{ format(size) }}</option>
        </select>
      </label>
      <p>{{ t('cache.hint') }}</p>
      <button type="button" :disabled="busy" @click="clear">{{ t('cache.clear') }}</button>
    </template>
    <p v-if="notice" role="status">{{ t(notice) }}</p>
  </section>
</template>

<style scoped>
.device-cache { font-size: 13px; color: var(--auth-ink, #2c4a6e); }
h2 { margin: 0; padding-bottom: 10px; font-size: 14px; border-bottom: 1px solid rgba(var(--site-brand-rgb), .1); }
.row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; }
strong { font-variant-numeric: tabular-nums; font-weight: 600; }
.meter { border-radius: 4px; height: 6px; background: rgba(var(--site-brand-rgb), .12); overflow: hidden; }
.meter div { background: var(--site-brand); height: 100%; }
p { margin: 0; color: var(--auth-muted, #6b7c93); line-height: 1.6; }
select, button { font: inherit; color: inherit; padding: 8px 12px; border: 1px solid rgba(var(--site-brand-rgb), .24); border-radius: 9px; background: rgba(255,255,255,.6); cursor: pointer; }
button { align-self: flex-start; font-weight: 600; }
button:disabled, select:disabled { opacity: .6; cursor: wait; }
</style>
