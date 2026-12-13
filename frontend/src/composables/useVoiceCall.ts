import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import api from '../api.js';
import { t } from '../i18n.js';
import { isDemoMode } from '../runtime.js';
import { createVoiceCallClient, type CallNotificationAction, type CallSnapshot } from '../calls/client.ts';
import type { CallMedia, CallMode } from '../../../shared/voice-call.ts';
import { createCallRinger } from '../calls/ringer.ts';
import { dismissNativeCall, isCapacitorAndroid, showNativeCall } from '../capacitor-platform.ts';
import { androidCalls, requestCallPermissions } from '../android-calls.ts';

export function useVoiceCall({ userId, error, notifyIncoming, shouldRing, notificationsEnabled, waitForInbox }) {
  const preferredMode = ref<CallMode>('auto');
  const state = shallowRef<CallSnapshot>({ call: null, phase: 'idle', muted: false, route: '', needsPlay: false, duration: 0,
    localVideo: null, remoteVideo: null, cameraEnabled: false, cameraFacing: 'user', switchingCamera: false, canSwitchCamera: false });
  const mode = computed(() => state.value.call && ['connecting', 'connected'].includes(state.value.phase)
    ? state.value.call.mode : preferredMode.value);
  const ringer = createCallRinger();

  function syncIncomingAlert() {
    const { phase, call } = state.value;
    if (phase !== 'incoming' || !call) return;
    if (isCapacitorAndroid) {
      ringer.stop();
      if (!shouldRing(call) || call.expiresAt <= Date.now()) return;
      const fallback = () => {
        if (state.value.phase === 'incoming' && state.value.call?.callId === call.callId &&
          document.visibilityState !== 'hidden' && call.expiresAt > Date.now() && shouldRing(call)) ringer.start();
      };
      if (!notificationsEnabled.value) return fallback();
      void showNativeCall({
        callId: call.callId, roomId: call.roomId, media: call.media, expiresAt: call.expiresAt, name: call.name
      }).then(result => { if (!result?.shown) fallback(); }, fallback);
      return;
    }
    if (shouldRing(call)) ringer.start();
    if (document.visibilityState === 'hidden') notifyIncoming(call);
  }
  if (isCapacitorAndroid) {
    const onVisibility = () => {
      syncIncomingAlert();
      const { phase, call } = state.value;
      // A suspended WebView may have missed the background service's hangup.
      if (!document.hidden && phase === 'incoming' && call) void recoverInvite(call.roomId);
    };
    document.addEventListener('visibilitychange', onVisibility);
    onScopeDispose(() => document.removeEventListener('visibilitychange', onVisibility));
  }

  const client = createVoiceCallClient({ api, userId,
    prepareMedia: isCapacitorAndroid ? async media => {
      await requestCallPermissions(media);
      if (!await waitForInbox() || document.visibilityState === 'hidden') throw new Error('call.connectionFailed');
    } : undefined,
    onChange: next => {
      const previous = state.value;
      state.value = next;
      if (next.phase === 'incoming' && previous.phase !== 'incoming') syncIncomingAlert();
      if (previous.phase === 'incoming' && next.phase !== 'incoming') {
        ringer.stop();
        if (isCapacitorAndroid) void dismissNativeCall(previous.call.callId).catch(() => {});
      }
      if (!isCapacitorAndroid) return;
      if (next.call && previous.phase === 'permission' && ['calling', 'connecting'].includes(next.phase)) {
        const { callId, media, name } = next.call;
        const video = media === 'video';
        void androidCalls.start({ callId, video, name, title: t(video ? 'call.video' : 'call.voice') }).catch(() => {
          if (state.value.call?.callId !== callId) return;
          error.value = t('call.connectionFailed');
          void client.hangup();
        });
      }
      if (previous.call && !next.call) void androidCalls.stop({ callId: previous.call.callId }).catch(() => {});
    },
    onError: cause => {
      const message = cause.message;
      const video = state.value.call?.media === 'video';
      if (isCapacitorAndroid && cause.name === 'NotAllowedError') {
        error.value = t(video ? 'call.nativeVideoPermissionDenied' : 'voice.nativePermissionDenied');
        return;
      }
      const mediaError = video && ['NotAllowedError', 'NotFoundError', 'NotReadableError'].includes(cause.name) ? 'call.videoDeviceError' : { NotAllowedError: 'voice.permissionDenied', NotFoundError: 'voice.noMicrophone', NotReadableError: 'voice.startFailed' }[cause.name];
      error.value = message?.startsWith('call.') ? t(message)
        : mediaError ? t(mediaError)
        : message || t('call.connectionFailed');
    }
  });
  function start(room, media: CallMedia = 'audio') {
    if (isDemoMode) { error.value = t('call.demoUnavailable'); return; }
    if (!globalThis.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) { error.value = t('call.unsupported'); return; }
    void client.start(room, preferredMode.value, media);
  }
  function receive(event) {
    if (isCapacitorAndroid && ['call_ended', 'call_negotiate'].includes(event.type)) {
      void dismissNativeCall(event.callId).catch(() => {});
    }
    void client.receive(event);
  }
  async function recoverInvite(roomId: number, notification?: CallNotificationAction) {
    if (!isDemoMode) await client.recoverInvite(roomId, notification, preferredMode.value);
  }
  function changeMode(value: CallMode) {
    preferredMode.value = value;
    void client.switchMode(value);
  }
  return { state, mode, start, receive, recoverInvite, changeMode, accept: () => client.accept(preferredMode.value),
    hangup: client.hangup, toggleMute: client.toggleMute, toggleCamera: client.toggleCamera, switchCamera: client.switchCamera, play: client.play };
}
