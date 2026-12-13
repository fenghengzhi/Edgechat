<script setup>
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import { nativeHuaweiPush, nativeOfflinePush, openNativeAppSettings, openNativeIncomingCallSettings } from '../../capacitor-platform.ts';
import { useBrowserNotifications } from '../../composables/useBrowserNotifications.js';
import { useI18n } from '../../i18n.js';
import store from '../../store.js';
import UiButton from '../ui/Button.vue';

const { t } = useI18n();
const { notificationsEnabled, notificationPermission, notificationActionLabel, backgroundError,
  syncNotificationPermission, toggleNotifications } = useBrowserNotifications({ userId: store.session.userId });
const busy = ref(false);
const ntfy = ref(null);
const huawei = ref(null);
const enablingHuawei = ref(false);
const failed = ref(false);
const settingsUnavailable = ref(false);
const huaweiIssue = computed(() => {
  const state = huawei.value;
  if (!state?.available) return state?.requested ? 'settings.android.huaweiUnavailable' : '';
  if (state.error === 'token') return 'settings.android.huaweiToken';
  if (state.error === 'notifications') return 'settings.android.failed';
  if (state.error === 'network' || state.error === 'registration') return 'settings.push.saveFailed';
  if (!state.configured || state.error === 'configuration') return 'settings.android.huaweiConfig';
  return '';
});
let timer;
let disposed = false;
let retryHuaweiChange;

async function openSettings(incomingCalls = false) {
  settingsUnavailable.value = false;
  try {
    if (incomingCalls) await openNativeIncomingCallSettings();
    else await openNativeAppSettings();
  } catch {
    settingsUnavailable.value = true;
  }
}

function retryHuawei() {
  // Retry the user's actual action, including disabling previews or push itself.
  return refresh(retryHuaweiChange || { huawei: { enabled: true } });
}

async function refresh(change = {}, attempts = 0) {
  if (disposed || busy.value) return;
  clearTimeout(timer);
  busy.value = true;
  enablingHuawei.value = change.huawei?.enabled === true;
  failed.value = false;
  try {
    // The system can still render remote previews after our process exits.
    // Keep the binding and the retry button until the server confirms removal.
    if (change.toggle && notificationsEnabled.value && huawei.value?.requested) {
      retryHuaweiChange = change;
      huawei.value = await nativeHuaweiPush({ enabled: false });
      if (huawei.value.requested) return;
      retryHuaweiChange = undefined;
    }
    if (change.toggle) await toggleNotifications();
    else await syncNotificationPermission();
    if (disposed || !notificationsEnabled.value) {
      huawei.value = ntfy.value = null;
      return;
    }

    // The native bridge switches providers atomically. Read the other one after the change.
    if (change.ntfy !== undefined) ntfy.value = await nativeOfflinePush(change.ntfy);
    if (change.huawei) retryHuaweiChange = change;
    huawei.value = await nativeHuaweiPush(change.huawei);
    if (!huawei.value.error) retryHuaweiChange = undefined;
    if (change.ntfy === undefined) ntfy.value = await nativeOfflinePush();
    if (disposed) return;

    const active = huawei.value.requested ? huawei.value : ntfy.value;
    if (active.requested && active.available && !active.registered && !active.error && active.configured !== false) {
      // Both distributors can finish registration outside the WebView.
      if (attempts >= 10) failed.value = true;
      else timer = setTimeout(() => refresh({}, attempts + 1), 1500);
    }
  } catch {
    failed.value = true;
  } finally {
    enablingHuawei.value = false;
    busy.value = false;
  }
}

const reload = () => refresh();
onMounted(() => {
  void reload();
  window.addEventListener('focus', reload);
});
onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(timer);
  window.removeEventListener('focus', reload);
});
</script>

<template>
  <section>
    <h2>{{ t('settings.android.title') }}</h2>
    <p>{{ t('settings.android.background') }}</p>
    <UiButton v-if="notificationPermission === 'denied'" @click="openSettings()">
      {{ t('voice.openSettings') }}
    </UiButton>
    <UiButton v-else :disabled="busy" @click="refresh({ toggle: true })">{{ notificationActionLabel }}</UiButton>
    <p v-if="backgroundError" role="alert">{{ t('settings.android.failed') }}</p>
    <template v-if="notificationsEnabled">
      <p v-if="busy && !huawei" role="status">{{ t('common.loading') }}</p>
      <template v-if="huawei?.available || huawei?.requested">
        <h3>{{ t('settings.android.huawei') }}</h3>
        <p v-if="enablingHuawei" role="status">{{ t('settings.android.huaweiWaiting') }}</p>
        <p v-else-if="huaweiIssue" role="alert">{{ t(huaweiIssue) }}</p>
        <p v-else-if="huawei.registered" role="status">{{ t('settings.android.huaweiRegistered') }}</p>
        <p v-else-if="!huawei.requested">{{ t('settings.android.huaweiHint') }}</p>
        <p v-else-if="!failed" role="status">{{ t('settings.android.huaweiWaiting') }}</p>
        <template v-if="huawei.registered && huawei.available">
          <label>
            <input type="checkbox" :checked="huawei.preview" :disabled="busy" aria-describedby="huawei-privacy"
              @click.prevent="refresh({ huawei: { preview: !huawei.preview } })" />
            {{ t('settings.android.huaweiPreview') }}
          </label>
          <label>
            <input id="huawei-group-preview" type="checkbox" :checked="huawei.groupPreview === true"
              :disabled="busy" aria-describedby="huawei-privacy"
              @click.prevent="refresh({ huawei: { groupPreview: !huawei.groupPreview } })" />
            {{ t('settings.android.huaweiGroupPreview') }}
          </label>
          <p id="huawei-privacy">{{ t('settings.android.huaweiPrivacy') }}</p>
        </template>
        <UiButton v-if="!huawei.requested" :disabled="busy"
          @click="refresh({ huawei: { enabled: true, preview: false, groupPreview: false } })">
          {{ t(ntfy?.requested ? 'settings.android.huaweiSwitch' : 'settings.android.huaweiEnable') }}
        </UiButton>
        <template v-else>
          <UiButton v-if="huawei.available && (failed || huaweiIssue)" :disabled="busy"
            @click="retryHuawei">{{ t('common.retry') }}</UiButton>
          <UiButton :disabled="busy" @click="refresh({ huawei: { enabled: false } })">
            {{ t('settings.android.huaweiDisable') }}
          </UiButton>
        </template>
      </template>
      <template v-if="ntfy && !huawei?.requested && !enablingHuawei">
        <p v-if="ntfy.registered && ntfy.available" role="status">{{ t('settings.android.registered') }}</p>
        <p v-else-if="ntfy.requested && ntfy.available && !failed" role="status">{{ t('settings.android.waiting') }}</p>
        <p v-else-if="!huawei?.configured || ntfy.requested">{{ t('settings.android.offline') }}</p>
        <UiButton v-if="ntfy.available && ntfy.requested && failed" :disabled="busy"
          @click="refresh({ ntfy: true })">{{ t('common.retry') }}</UiButton>
        <UiButton v-if="ntfy.available || ntfy.requested" :disabled="busy"
          @click="refresh({ ntfy: !ntfy.requested })">
          {{ t(ntfy.requested ? 'settings.android.disconnect' : 'settings.android.connect') }}
        </UiButton>
      </template>
      <p v-if="failed && !huaweiIssue" role="alert">{{ t('settings.push.saveFailed') }}</p>
      <UiButton v-if="failed && !ntfy" :disabled="busy" @click="reload">{{ t('common.retry') }}</UiButton>
      <h3>{{ t('settings.android.backgroundCalls') }}</h3>
      <p>{{ t('settings.android.callConnection') }}</p>
      <p v-if="huawei?.available || huawei?.requested">{{ t('settings.android.huaweiLaunch') }}</p>
      <UiButton variant="secondary" @click="openSettings()">{{ t('voice.openSettings') }}</UiButton>
      <p>{{ t('settings.android.callBanner') }}</p>
      <UiButton variant="secondary" @click="openSettings(true)">{{ t('settings.android.callSettings') }}</UiButton>
    </template>
    <p v-if="settingsUnavailable" role="alert">{{ t('settings.android.settingsUnavailable') }}</p>
  </section>
</template>

<style scoped>
h2, h3, label { margin: 0; font-size: 14px; color: var(--auth-ink, #2c4a6e); }
h3 { margin-top: 6px; }
p { margin: 0; color: var(--auth-muted, #6b7c93); font-size: 13px; line-height: 1.6; }
label { display: flex; align-items: center; gap: 10px; min-height: 44px; cursor: pointer; }
input { width: 18px; height: 18px; accent-color: var(--site-brand, #2d9c97); }
</style>
