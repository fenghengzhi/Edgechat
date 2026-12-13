import { Capacitor, registerPlugin } from "@capacitor/core";
import { getStoredToken } from "./auth-storage.js";

type NotificationPermissionState = "granted" | "denied" | "prompt";

type NativeFileResult = {
	cancelled?: boolean;
	name?: string;
	type?: string;
	uri?: string;
};

export type NativeRoomTarget = {
	kind: string;
	id: number;
	recipientId?: number;
	serverOrigin?: string;
	callId?: string;
	media?: "audio" | "video";
	action?: "answer" | "decline" | "open";
	expiresAt?: number;
};

type IncomingCall = {
	callId: string;
	roomId: number;
	media: "audio" | "video";
	name: string;
	expiresAt: number;
};

type NativeNotification = {
	title: string;
	body: string;
	tag: string;
	roomKind?: string;
	roomId?: number;
	messageId?: number;
	attention?: boolean;
	groupPreviewText?: string;
	avatarUrl?: string;
};

type HuaweiPushOptions = { enabled?: boolean; preview?: boolean; groupPreview?: boolean };

interface EdgeChatNativePlugin {
	huaweiPush(options: HuaweiPushOptions): Promise<{
		available: boolean;
		configured: boolean;
		requested: boolean;
		registered: boolean;
		preview: boolean;
		groupPreview: boolean;
		error: "" | "token" | "configuration" | "network" | "registration" | "notifications";
	}>;
	configureInbox(options: {
		enabled: boolean;
		userId?: number;
		origin?: string;
		token?: string;
		mutedRooms?: string[];
		silentRooms?: string[];
	}): Promise<{ active: boolean }>;
	setChatOpen(options: { open: boolean }): Promise<void>;
	offlinePush(options: { enabled?: boolean }): Promise<{
		available: boolean;
		requested: boolean;
		registered: boolean;
	}>;
	showIncomingCall(options: IncomingCall): Promise<{ shown: boolean }>;
	dismissCall(options: { callId: string }): Promise<void>;
	requestMicrophonePermission(): Promise<{
		state: "granted" | "denied" | "prompt" | "prompt-with-rationale";
	}>;
	openAppSettings(): Promise<void>;
	openIncomingCallSettings(): Promise<void>;
	pickFile(options: { accept: string }): Promise<NativeFileResult>;
	saveFile(options: { origin: string; path: string; token: string; name: string }): Promise<{ cancelled?: boolean }>;
	checkNotificationPermission(): Promise<{
		state: NotificationPermissionState;
	}>;
	requestNotificationPermission(): Promise<{
		state: NotificationPermissionState;
	}>;
	showNotification(
		notification: NativeNotification,
	): Promise<{ shown: boolean }>;
	openExternal(options: { url: string }): Promise<void>;
	addListener(
		eventName: "notificationOpened",
		listener: (target: NativeRoomTarget) => void,
	): Promise<{ remove: () => Promise<void> }>;
}

const NATIVE_SERVER_STORAGE_KEY = "edgechat.nativeServerOrigin";
const MAX_NATIVE_FILE_BYTES = 50 * 1024 * 1024;
const EdgeChatNative = registerPlugin<EdgeChatNativePlugin>("EdgeChatNative");

export const isCapacitorAndroid =
	Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
export const NATIVE_ROOM_OPEN_EVENT = "edgechat:native-room-open";
let pendingNativeRoomTarget: NativeRoomTarget | null = null;

export async function requestNativeMicrophonePermission() {
	if (!isCapacitorAndroid) return;
	const { state } = await EdgeChatNative.requestMicrophonePermission();
	if (state !== "granted") throw new Error("native_microphone_permission_denied");
}

export async function openNativeAppSettings() {
	if (isCapacitorAndroid) await EdgeChatNative.openAppSettings();
}

export async function openNativeIncomingCallSettings() {
	if (isCapacitorAndroid) await EdgeChatNative.openIncomingCallSettings();
}

export function queueNativeRoomTarget(target: NativeRoomTarget) {
	pendingNativeRoomTarget = target;
	globalThis.window?.dispatchEvent(new CustomEvent(NATIVE_ROOM_OPEN_EVENT));
}

export function consumeNativeRoomTarget() {
	const target = pendingNativeRoomTarget;
	pendingNativeRoomTarget = null;
	return target;
}

export function setNativeChatOpen(open: boolean) {
	if (isCapacitorAndroid) void EdgeChatNative.setChatOpen({ open }).catch(() => {});
}

export function showNativeCall(call: IncomingCall) {
	return EdgeChatNative.showIncomingCall(call);
}

export function dismissNativeCall(callId: string) {
	return EdgeChatNative.dismissCall({ callId });
}

export function nativeOfflinePush(enabled?: boolean) {
	return EdgeChatNative.offlinePush({ enabled });
}

export function nativeHuaweiPush(options: HuaweiPushOptions = {}) {
	return EdgeChatNative.huaweiPush(options);
}

export function clearNativeInbox() {
	if (!isCapacitorAndroid) return;
	pendingNativeRoomTarget = null;
	void EdgeChatNative.configureInbox({ enabled: false }).catch(() => {});
}

export function resolveConfiguredServerOrigin(configuredOrigin: string) {
	let url: URL;
	try {
		url = new URL(String(configuredOrigin || "").trim());
	} catch {
		throw new Error("native_server_https_required");
	}
	if (url.protocol !== "https:") {
		throw new Error("native_server_https_required");
	}
	return url.origin;
}

export function getStoredNativeServerOrigin() {
	if (!isCapacitorAndroid) {
		return "";
	}
	return globalThis.localStorage?.getItem(NATIVE_SERVER_STORAGE_KEY) || "";
}

export function setStoredNativeServerOrigin(configuredOrigin: string) {
	const origin = resolveConfiguredServerOrigin(configuredOrigin);
	globalThis.localStorage?.setItem(NATIVE_SERVER_STORAGE_KEY, origin);
	return origin;
}

export function restoreStoredNativeServerOrigin(origin: string) {
	if (origin) {
		globalThis.localStorage?.setItem(NATIVE_SERVER_STORAGE_KEY, origin);
	} else {
		globalThis.localStorage?.removeItem(NATIVE_SERVER_STORAGE_KEY);
	}
}

export function getEdgeChatServerOrigin() {
	if (isCapacitorAndroid) {
		const storedOrigin = getStoredNativeServerOrigin();
		if (!storedOrigin) {
			throw new Error("native_server_not_configured");
		}
		return storedOrigin;
	}
	return globalThis.location?.origin || "";
}

export function resolveServerUrl(path: string) {
	if (!isCapacitorAndroid) {
		return path;
	}
	return new URL(path, `${getEdgeChatServerOrigin()}/`).toString();
}

export function resolveServerAssetUrl(value: string) {
	const raw = String(value || "");
	return isCapacitorAndroid && raw.startsWith("/")
		? resolveServerUrl(raw)
		: raw;
}

export async function pickNativeFile(accept = "*/*") {
	if (!isCapacitorAndroid) {
		return null;
	}

	const result = await EdgeChatNative.pickFile({ accept });
	if (result.cancelled || !result.uri || !result.name) {
		return null;
	}

	const response = await fetch(Capacitor.convertFileSrc(result.uri));
	const blob = await response.blob();
	if (blob.size > MAX_NATIVE_FILE_BYTES) {
		throw new Error(`文件大小不能超过 ${MAX_NATIVE_FILE_BYTES / 1048576}MB`);
	}
	return new File([blob], result.name, {
		type: result.type || blob.type || "application/octet-stream",
	});
}

export function getNativeNotificationBridge() {
	if (!isCapacitorAndroid) {
		return null;
	}

	return {
		origin: getStoredNativeServerOrigin(),
		async configure(userId: number, enabled: boolean, mutedRooms: string[], silentRooms: string[] = []) {
			const origin = getStoredNativeServerOrigin();
			const token = getStoredToken();
			if (enabled && (!token || !origin || !userId)) return false;
			const result = await EdgeChatNative.configureInbox(
				enabled ? { enabled, userId, origin, token, mutedRooms, silentRooms } : { enabled },
			);
			return result.active;
		},
		async checkPermission() {
			return (await EdgeChatNative.checkNotificationPermission()).state;
		},
		async requestPermission() {
			return (await EdgeChatNative.requestNotificationPermission()).state;
		},
		showNotification(notification: NativeNotification) {
			return EdgeChatNative.showNotification(notification);
		},
	};
}

function isExternalAnchor(anchor: HTMLAnchorElement) {
	return (
		anchor.target === "_blank" &&
		/^(https?:|mailto:|tel:)$/.test(anchor.protocol)
	);
}

export async function installCapacitorIntegration(options: {
	onOpenRoom: (target: NativeRoomTarget) => void;
}) {
	if (!isCapacitorAndroid) {
		return;
	}

	await EdgeChatNative.addListener("notificationOpened", options.onOpenRoom);
	document.addEventListener("click", (event) => {
		const anchor = (event.target as Element | null)?.closest?.("a[href]");
		if (!(anchor instanceof HTMLAnchorElement) || !isExternalAnchor(anchor)) {
			return;
		}

		event.preventDefault();
		// A file link carries the WebView session. Hand only the filename to
		// the system picker and authenticate the download inside this app.
		if (anchor.origin === getStoredNativeServerOrigin() && anchor.pathname.startsWith("/files/")) {
			let name = anchor.download || "attachment";
			if (!anchor.download) {
				try { name = decodeURIComponent(anchor.pathname.slice(7)).split("/").pop() || name; }
				catch { /* Use the fallback name for a malformed percent escape. */ }
			}
			void EdgeChatNative.saveFile({
				origin: anchor.origin, path: anchor.pathname, token: getStoredToken(), name,
			}).catch(async () => {
				const { t } = await import("./i18n.js");
				window.alert(t("attachments.saveFailed"));
			});
			return;
		}
		void EdgeChatNative.openExternal({ url: anchor.href });
	});
}
