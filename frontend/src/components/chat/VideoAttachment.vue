<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { t } from '../../i18n.js';
import { MAX_VIDEO_BLOB_BYTES, readVideoBlob } from './video-source.js';

// The parent keys this component by attachment URL, including the session.
const props = defineProps({ src: String, name: String, size: Number });
const frame = ref(null);
const player = ref(null);
const source = ref('');
const state = ref('waiting');
let observer;
let nearby = false;
let controller;
let objectUrl;
let position = 0;
let disposed = false;

function release() {
  controller?.abort();
  controller = null;
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
}

function begin() {
  if (disposed) return;
  if (state.value === 'waiting') {
    state.value = 'stream';
    source.value = props.src;
  } else if (state.value === 'pending') {
    void recover();
  }
}

onMounted(() => {
  // Opening an old conversation should not start every video at once.
  if (typeof IntersectionObserver === 'undefined') {
    nearby = true;
    begin();
    return;
  }
  observer = new IntersectionObserver(([entry]) => {
    nearby = entry.isIntersecting;
    if (nearby) begin();
  }, { rootMargin: '120px 0px' });
  observer.observe(frame.value);
});

onBeforeUnmount(() => {
  disposed = true;
  observer?.disconnect();
  release();
});

async function recover(refresh = false) {
  if (disposed || state.value === 'loading') return;
  release();
  state.value = 'loading';
  const current = new AbortController();
  controller = current;
  try {
    const blob = await readVideoBlob(props.src, props.size, current.signal, refresh);
    if (current.signal.aborted) return;
    objectUrl = URL.createObjectURL(blob);
    state.value = 'local';
    source.value = objectUrl;
  } catch {
    if (!current.signal.aborted) state.value = 'error';
  }
}

function onError(event) {
  if (disposed || event.target !== player.value) return;
  if (state.value === 'stream') {
    position = event.target.currentTime || 0;
    state.value = 'pending';
    if (nearby || position) void recover();
  } else if (state.value === 'local') {
    // A decoder failure on the complete file must not create a download loop.
    state.value = 'error';
    release();
  }
}

function restorePosition(event) {
  if (state.value === 'local' && position > 0 && position < event.target.duration) {
    event.target.currentTime = position;
  }
}

function retry() {
  if (props.size > MAX_VIDEO_BLOB_BYTES) {
    state.value = 'stream';
    player.value.load();
  } else {
    void recover(true);
  }
}
</script>

<template>
  <div class="video-frame" ref="frame" :aria-busy="state === 'loading'">
    <!-- biome-ignore lint/a11y/useMediaCaption: User attachments do not supply caption tracks. -->
    <video
      ref="player"
      :key="source"
      class="message-attachment__video"
      :src="source || undefined"
      controls
      playsinline
      preload="metadata"
      :aria-label="name"
      @error="onError"
      @loadedmetadata="restorePosition"
    ></video>
    <div v-if="state === 'loading' || state === 'error'" class="video-notice" role="status">
      <span>{{ t(state === 'loading' ? 'attachments.loadingVideo' : 'attachments.videoFailed') }}</span>
      <button v-if="state === 'error'" type="button" @click="retry">{{ t('common.retry') }}</button>
    </div>
  </div>
</template>

<style scoped>
.video-frame { position: relative; width: fit-content; max-width: 100%; }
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
