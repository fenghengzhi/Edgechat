<script setup>
import { onMounted, onBeforeUnmount, ref } from 'vue';
import { nativeOfflinePush, openNativeAppSettings } from '../../capacitor-platform.ts';
import { useBrowserNotifications } from '../../composables/useBrowserNotifications.js';
import { useI18n } from '../../i18n.js';
import store from '../../store.js';
import UiButton from '../ui/Button.vue';

const { t } = useI18n();
const { notificationsEnabled, notificationPermission, notificationActionLabel, backgroundError,
  syncNotificationPermission, toggleNotifications } = useBrowserNotifications({ userId: store.session.userId });
const busy = ref(false);
const provider = ref(null);
const failed = ref(false);
let timer;
let disposed = false;

async function refresh() {
  try {
    await syncNotificationPermission();
    provider.value = await nativeOfflinePush();
    if (provider.value?.registered && provider.value.available) failed.value = false;
  } catch {
    failed.value = true;
  }
}

function waitForRegistration() {
  if (disposed || !provider.value?.requested || provider.value.registered || !provider.value.available) return;
  // The distributor confirms registration asynchronously, outside the WebView.
  let attempts = 0;
  timer = setInterval(async () => {
    await refresh();
    if (provider.value?.registered || ++attempts >= 10) {
      clearInterval(timer);
      failed.value = !provider.value?.registered;
    }
  }, 1500);
}

async function change(action) {
  busy.value = true;
  failed.value = false;
  clearInterval(timer);
  try {
    await action();
    await refresh();
    waitForRegistration();
  } catch {
    failed.value = true;
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void refresh().then(waitForRegistration);
  window.addEventListener('focus', refresh);
});
onBeforeUnmount(() => {
  disposed = true;
  clearInterval(timer);
  window.removeEventListener('focus', refresh);
});
</script>

<template>
  <section>
    <h2>{{ t('settings.android.title') }}</h2>
    <p>{{ t('settings.android.background') }}</p>
    <UiButton v-if="notificationPermission === 'denied'" @click="openNativeAppSettings">
      {{ t('voice.openSettings') }}
    </UiButton>
    <UiButton v-else :disabled="busy" @click="change(toggleNotifications)">{{ notificationActionLabel }}</UiButton>
    <p v-if="backgroundError" role="alert">{{ t('settings.android.failed') }}</p>
    <template v-if="notificationsEnabled">
      <p>{{ t('settings.android.offline') }}</p>
      <p v-if="provider?.registered && provider.available" role="status">{{ t('settings.android.registered') }}</p>
      <p v-else-if="provider?.requested && provider.available && !failed" role="status">{{ t('settings.android.waiting') }}</p>
      <UiButton v-if="provider?.available || provider?.requested" :disabled="busy"
        @click="change(() => nativeOfflinePush(!provider.requested))">
        {{ t(provider.requested ? 'settings.android.disconnect' : 'settings.android.connect') }}
      </UiButton>
      <p v-if="failed" role="alert">{{ t('settings.push.saveFailed') }}</p>
    </template>
  </section>
</template>

<style scoped>
h2 { margin: 0; font-size: 14px; color: var(--auth-ink, #2c4a6e); }
p { margin: 10px 0; color: var(--auth-muted, #6b7c93); font-size: 13px; line-height: 1.6; }
</style>
