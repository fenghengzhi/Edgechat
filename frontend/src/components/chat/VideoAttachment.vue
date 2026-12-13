<script setup>
import { Play } from '@lucide/vue';
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { getStoredToken } from '../../auth-storage.js';
import { getEdgeChatServerOrigin, isCapacitorAndroid } from '../../capacitor-platform.ts';
import { formatByteSize } from '../../file-size.ts';
import { t } from '../../i18n.js';
import { mediaOwner } from '../../pwa-cache.js';
import { isDemoMode } from '../../runtime.js';
import { formatVoiceDuration } from '../../voice-message.js';
import { openAndroidVideo, prepareAndroidVideo } from './android-video.js';
import { loadPoster, rememberFrame } from './video-cache.js';
import { MAX_VIDEO_BLOB_BYTES, readVideoBlob, selectChatVideo, trackVideoRead } from './video-source.js';

// The parent keys this component by attachment URL, including the session.
const props = defineProps({ src: String, fileKey: String, name: String, size: Number });
const frame = ref(null);
const player = ref(null);
const state = ref('cover');
const cover = ref(null);
const preview = new AbortController();
let observer;
let controller;
let objectUrl;
let position = 0;
let disposed = false;

async function previewOnly() {
  observer?.disconnect();
  if (isDemoMode) return;
  const result = await loadPoster(props.fileKey, preview.signal).catch(() => null);
  if (!disposed && result && !cover.value) cover.value = result;
}

onMounted(() => {
  if (isCapacitorAndroid && !isDemoMode) void prepareAndroidVideo();
  if (typeof IntersectionObserver === 'undefined') {
    void previewOnly();
    return;
  }
  observer = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) void previewOnly();
  }, { rootMargin: '120px 0px' });
  observer.observe(frame.value);
});

function release() {
  controller?.abort();
  controller = null;
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
}

onBeforeUnmount(() => {
  disposed = true;
  observer?.disconnect();
  preview.abort();
  release();
});

// Keep the player completely sourceless until the click. preload alone is
// only a hint, and some WebViews fetch the entire file to draw a first frame.
function play(src, mode) {
  const video = player.value;
  state.value = mode;
  video.src = src;
  // A WebView that requires another gesture still exposes its native controls.
  void video.play().catch(() => {});
}

function start() {
  selectChatVideo(player.value);
  const needsReader = isCapacitorAndroid || !navigator.serviceWorker?.controller;
  if (needsReader && !isDemoMode && getStoredToken() && !(props.size > MAX_VIDEO_BLOB_BYTES)) {
    void loadLocal(false, isCapacitorAndroid);
  } else {
    play(props.src, 'stream');
  }
}

function videoSession() {
  return { native: isCapacitorAndroid, origin: getEdgeChatServerOrigin(), token: getStoredToken(), owner: mediaOwner() };
}

async function loadLocal(refresh = false, tryStream = false) {
  if (disposed || state.value === 'loading') return;
  release();
  state.value = 'loading';
  const current = new AbortController();
  controller = current;
  const untrack = trackVideoRead(player.value, cancel);
  current.signal.addEventListener('abort', untrack, { once: true });
  try {
    if (tryStream) {
      const path = await openAndroidVideo(props.src, videoSession, current.signal).catch(() => null);
      if (current.signal.aborted) return;
      if (path) return play(path, 'stream');
    }
    const session = isCapacitorAndroid || !navigator.serviceWorker?.controller ? videoSession() : null;
    const blob = await readVideoBlob(props.src, props.size, current.signal, refresh, session);
    if (current.signal.aborted) return;
    objectUrl = URL.createObjectURL(blob);
    play(objectUrl, 'local');
  } catch {
    if (!current.signal.aborted) state.value = 'error';
  } finally {
    current.signal.removeEventListener('abort', untrack);
    if (controller === current) untrack();
  }
}

function cancel() {
  release();
  state.value = 'cover';
  player.value.removeAttribute('src');
  player.value.load();
}

function onError(event) {
  if (disposed || event.target !== player.value) return;
  if (state.value === 'stream' && !(props.size > MAX_VIDEO_BLOB_BYTES)) {
    position = event.target.currentTime || 0;
    void loadLocal();
  } else if (state.value === 'local' || state.value === 'stream') {
    state.value = 'error';
    release();
  }
}

function restorePosition(event) {
  if (state.value === 'local' && position > 0 && position < event.target.duration) {
    event.target.currentTime = position;
  }
}

async function firstFrame(event) {
  if (cover.value || disposed || isDemoMode) return;
  const saved = await rememberFrame(props.fileKey, event.target).catch(() => null);
  if (!disposed && saved && !cover.value) cover.value = saved;
}

function retry() {
  if (props.size > MAX_VIDEO_BLOB_BYTES) start();
  else {
    selectChatVideo(player.value);
    void loadLocal(true);
  }
}
</script>

<template>
  <div class="video-frame" ref="frame" :aria-busy="state === 'loading'">
    <!-- biome-ignore lint/a11y/useMediaCaption: User attachments do not supply caption tracks. -->
    <video
      ref="player"
      class="message-attachment__video"
      :controls="state === 'stream' || state === 'local'"
      :poster="cover?.poster"
      playsinline
      preload="none"
      :aria-label="name"
      @error="onError"
      @loadedmetadata="restorePosition"
      @loadeddata="firstFrame"
    ></video>
    <button v-if="state === 'cover'" type="button" class="video-cover"
      :aria-label="t('attachments.playVideo', { name })" @click="start">
      <span class="play-icon"><Play :size="22" fill="currentColor" aria-hidden="true" /></span>
      <span v-if="cover || size" class="video-duration">{{ cover ? formatVoiceDuration(cover.durationMs) : formatByteSize(size) }}</span>
    </button>
    <div v-else-if="state === 'loading' || state === 'error'" class="video-notice" role="status">
      <span>{{ t(state === 'loading' ? 'attachments.fetchVideo' : 'attachments.videoFailed') }}</span>
      <button v-if="state === 'error'" type="button" @click="retry">{{ t('common.retry') }}</button>
      <button v-else type="button" @click="cancel">{{ t('attachments.cancelVideo') }}</button>
    </div>
  </div>
</template>

<style scoped>
.video-frame { position: relative; width: fit-content; max-width: 100%; }
.message-attachment__video { background: linear-gradient(135deg, #263f43, #14232e); }
.video-cover {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  width: 100%;
  color: white;
  background: linear-gradient(transparent 68%, rgb(0 0 0 / 30%));
  border: 0;
  border-radius: 8px;
  cursor: pointer;
}
.video-cover:focus-visible { outline: 3px solid var(--site-brand); outline-offset: 2px; }
.play-icon {
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  padding-left: 3px;
  border: 1px solid rgb(255 255 255 / 65%);
  border-radius: 50%;
  background: rgb(0 0 0 / 52%);
}
.video-cover:hover .play-icon { background: rgb(0 0 0 / 72%); }
.video-duration {
  position: absolute;
  right: 9px;
  bottom: 8px;
  padding: 2px 6px;
  border-radius: 4px;
  background: rgb(0 0 0 / 65%);
  font: 500 12px/1.5 system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
}
.video-notice {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 12px;
  text-align: center;
  background: rgba(15, 23, 32, .88);
  color: white;
  font-size: 13px;
  border-radius: 8px;
}
.video-notice button {
  border-radius: 16px;
  padding: 5px 18px;
  background: transparent;
  color: inherit;
  font: inherit;
  border: 1px solid currentColor;
  cursor: pointer;
}
</style>
