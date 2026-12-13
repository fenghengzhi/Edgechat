import { registerPlugin, type PermissionState } from '@capacitor/core';
import { validCallId, type CallMedia } from '../../shared/voice-call.ts';
import type { NativeRoomTarget } from './capacitor-platform.ts';
import type { CallNotificationAction } from './calls/client.ts';

type Permission = 'microphone' | 'camera';
type CallPermissions = Record<Permission, PermissionState>;

interface AndroidCallPlugin {
  checkPermissions(): Promise<CallPermissions>;
  requestPermissions(options: { permissions: Permission[] }): Promise<CallPermissions>;
  start(options: { callId: string; video: boolean; name: string; title: string }): Promise<void>;
  stop(options: { callId: string }): Promise<void>;
}

export const androidCalls = registerPlugin<AndroidCallPlugin>('EdgeChatCall');

export async function requestCallPermissions(media: CallMedia, plugin = androidCalls) {
  const required: Permission[] = media === 'video' ? ['microphone', 'camera'] : ['microphone'];
  let states = await plugin.checkPermissions();
  const permissions = required.filter(key => states[key] !== 'granted');
  if (permissions.length) states = await plugin.requestPermissions({ permissions });
  if (required.some(key => states[key] !== 'granted')) {
    throw new DOMException('Call permission denied', 'NotAllowedError');
  }
}

export function isCurrentCallTarget(
  target: NativeRoomTarget, userId: number, serverOrigin: string
): target is NativeRoomTarget & CallNotificationAction {
  return target.kind === 'dm' && Number.isSafeInteger(target.id) && target.id > 0
    && target.recipientId === userId && !!serverOrigin && target.serverOrigin === serverOrigin
    && validCallId(target.callId) && (target.media === 'audio' || target.media === 'video')
    && Number.isSafeInteger(target.expiresAt) && target.expiresAt > Date.now()
    && (target.action === 'open' || target.action === 'answer' || target.action === 'decline');
}
