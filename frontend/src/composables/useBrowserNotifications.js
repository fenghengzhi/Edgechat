import { computed, ref } from "vue";
import { isGroupChannelKind } from "../../../shared/group-channel.ts";
import { getNativeNotificationBridge } from "../capacitor-platform.ts";
import { t } from "../i18n.js";
import { messageMarkdownToPlainText } from "../message-markdown.ts";
import { hasDevicePush } from "../web-push.js";

const STORAGE_KEY_PREFIX = "edgechat:browser-notifications";

export function browserNotificationRoomKey(room) {
	return room ? `${room.kind}:${Number(room.id)}` : "";
}

function loadPreferences(storage, storageKey) {
	const raw = storage?.getItem(storageKey);
	if (!raw) {
		return { enabled: false, mutedRooms: [], silentRooms: [] };
	}

	try {
		const value = JSON.parse(raw);
		return {
			enabled: value.enabled === true,
			mutedRooms: Array.isArray(value.mutedRooms) ? value.mutedRooms : [],
			silentRooms: Array.isArray(value.silentRooms) ? value.silentRooms : [],
		};
	} catch {
		return { enabled: false, mutedRooms: [], silentRooms: [] };
	}
}

export function useBrowserNotifications(options = {}) {
	const browserWindow =
		options.browserWindow === undefined
			? globalThis.window
			: options.browserWindow;
	const notificationApi =
		options.notificationApi === undefined
			? browserWindow?.Notification
			: options.notificationApi;
	const storage =
		options.storage === undefined
			? browserWindow?.localStorage
			: options.storage;
	const nativeNotifications =
		options.nativeNotifications === undefined
			? getNativeNotificationBridge()
			: options.nativeNotifications;
	const accountKey = `${STORAGE_KEY_PREFIX}:${options.userId || "guest"}`;
	const storageKey = nativeNotifications?.origin ? `${accountKey}:${nativeNotifications.origin}` : accountKey;
	const savedPreferences = loadPreferences(storage, storageKey);
	const supported = computed(
		() => Boolean(nativeNotifications) || typeof notificationApi === "function",
	);
	const permission = ref(
		nativeNotifications
			? "prompt"
			: supported.value
				? notificationApi.permission
				: "unsupported",
	);
	const enabled = ref(
		savedPreferences.enabled &&
			(Boolean(nativeNotifications) || permission.value === "granted"),
	);
	const mutedRoomKeys = ref(new Set(savedPreferences.mutedRooms));
	const silentRoomKeys = ref(new Set(savedPreferences.silentRooms));
	const backgroundError = ref(false);

	async function configureNative() {
		if (!nativeNotifications?.configure) return;
		try {
			const active = await nativeNotifications.configure(
				options.userId, enabled.value, [...mutedRoomKeys.value], [...silentRoomKeys.value],
			);
			backgroundError.value = enabled.value && !active;
		} catch {
			backgroundError.value = true;
		}
	}

	if (enabled.value && nativeNotifications) void configureNative();

	function persistPreferences(muted = mutedRoomKeys.value, silent = silentRoomKeys.value) {
		storage?.setItem(
			storageKey,
			JSON.stringify({
				enabled: enabled.value,
				mutedRooms: [...muted],
				silentRooms: [...silent],
			}),
		);
	}

	function syncPermission() {
		if (nativeNotifications) {
			return nativeNotifications.checkPermission().then((state) => {
				permission.value = state;
				// 仅在权限被明确拒绝时关闭开关；pending/prompt 状态不关闭，
				// 避免在权限读取时序问题或待决状态下误关用户的开关。
				if (state === "denied" && enabled.value) {
					enabled.value = false;
					persistPreferences();
					void configureNative();
				}
				return state;
			});
		}

		permission.value = supported.value
			? notificationApi.permission
			: "unsupported";
		// 同上：只在 denied 时关闭，default/prompt 不关闭。
		if (permission.value === "denied" && enabled.value) {
			enabled.value = false;
			persistPreferences();
		}
		return Promise.resolve(permission.value);
	}

	const notificationStateLabel = computed(() => {
		if (!supported.value) return t("notifications.unavailable");
		if (permission.value === "denied")
			return t("notifications.permissionDenied");
		return enabled.value ? t("notifications.on") : t("notifications.off");
	});

	const notificationActionLabel = computed(() => {
		if (!supported.value) return t("notifications.unsupported");
		if (permission.value === "denied") return t("notifications.blocked");
		return enabled.value
			? t("notifications.disable")
			: t("notifications.enable");
	});

	const notificationToggleDisabled = computed(
		() => !supported.value || permission.value === "denied",
	);

	async function toggleNotifications() {
		await syncPermission();
		if (notificationToggleDisabled.value) {
			return notificationActionLabel.value;
		}

		if (enabled.value) {
			enabled.value = false;
			persistPreferences();
			await configureNative();
			return notificationActionLabel.value;
		}

		if (nativeNotifications) {
			permission.value = await nativeNotifications.requestPermission();
		} else if (permission.value === "default") {
			permission.value = await notificationApi.requestPermission();
		}
		enabled.value = permission.value === "granted";
		persistPreferences();
		await configureNative();
		return notificationActionLabel.value;
	}

	function roomNotificationMode(room) {
		if (!room) return "all";
		const key = browserNotificationRoomKey(room);
		if (silentRoomKeys.value.has(key)) return "none";
		// Existing group mutes have always allowed mentions and replies.
		if (mutedRoomKeys.value.has(key)) return room.kind === "dm" ? "none" : "mentions";
		return "all";
	}

	function isRoomMuted(room) {
		return roomNotificationMode(room) === "none";
	}

	function setRoomNotificationMode(room, mode) {
		const group = isGroupChannelKind(room?.kind);
		if (!group && room?.kind !== "dm") return;
		if (mode !== "all" && mode !== "none" && !(group && mode === "mentions")) return;
		const key = browserNotificationRoomKey(room);
		const muted = new Set(mutedRoomKeys.value);
		const silent = new Set(silentRoomKeys.value);
		muted.delete(key);
		silent.delete(key);
		if (mode === "mentions" || (!group && mode === "none")) muted.add(key);
		if (group && mode === "none") silent.add(key);
		persistPreferences(muted, silent);
		mutedRoomKeys.value = muted;
		silentRoomKeys.value = silent;
		options.onRoomMuteChanged?.(room);
		if (enabled.value) return configureNative();
	}

	function toggleRoomMuted(room) {
		if (!room) return false;
		const mute = roomNotificationMode(room) === "all";
		void setRoomNotificationMode(room, mute ? (room.kind === "dm" ? "none" : "mentions") : "all");
		return mute;
	}

	function shouldNotifyRoom(event) {
		const mode = roomNotificationMode(event?.room || event);
		return mode === "all" || (mode === "mentions" && Boolean(event?.mentionsMe || event?.replyToMe));
	}

	function notifyRoom(event) {
		const room = event?.room || event;
		const needsAttention = Boolean(event?.mentionsMe || event?.replyToMe);
		void syncPermission();
		if (!enabled.value || !shouldNotifyRoom(event)) {
			return false;
		}
		if (!nativeNotifications && room.kind === 'dm' && hasDevicePush(options.userId, storage)) {
			// The push service delivers this device's system notification.
			return false;
		}

		const callInvite = event?.type === 'call_invite';
		const direct = room.kind === "dm";
		const senderName = event?.sender?.displayName || event?.sender?.username || "";
		const roomName = room.name || "EdgeChat";
		const groupPreviewText = !direct && (needsAttention || nativeNotifications)
			? [senderName, messageMarkdownToPlainText(event.contentPreview || "")].filter(Boolean).join(": ")
			: "";
		let title = roomName;
		let body = t(room.kind === "dm" ? "notifications.directMessage" : "notifications.groupMessage");
		if (direct) {
			title = senderName || roomName;
			body = callInvite
				? t(event.media === "video" ? "call.videoIncoming" : "call.incoming")
				: messageMarkdownToPlainText(event.contentPreview || "") || body;
		} else if (callInvite) {
			title = `${roomName} · ${t(event.media === "video" ? "call.videoIncoming" : "call.incoming")}`;
			body = t(event.media === "video" ? "call.video" : "call.voice");
		} else if (needsAttention) {
			title = t(event.replyToMe ? "notifications.repliedTitle" : "notifications.mentionedTitle", { room: roomName });
			body = groupPreviewText ||
				t(event.replyToMe ? "notifications.repliedBody" : "notifications.mentionedBody");
		}

		if (nativeNotifications) {
			void nativeNotifications.showNotification({
				title,
				body,
				tag: `edgechat:${browserNotificationRoomKey(room)}`,
				roomKind: room.kind,
				roomId: Number(room.id),
				...(!direct && { attention: needsAttention }),
				// Only the native bridge knows whether this device opted in to group previews.
				...(groupPreviewText && { groupPreviewText }),
				...(event.messageId && { messageId: Number(event.messageId) }),
				...(direct && event.sender?.kind === "local" && event.sender.avatarUrl?.startsWith("/files/") &&
					{ avatarUrl: event.sender.avatarUrl }),
			});
			return true;
		}

		const tag = `edgechat:${browserNotificationRoomKey(room)}`;
		const notificationOptions = { body, tag, renotify: true };
		if (direct && event.sender?.kind === "local" && event.sender.avatarUrl?.startsWith("/files/")) {
			notificationOptions.icon = event.sender.avatarUrl;
		}

		// PWA / standalone 模式下，Service Worker 的 showNotification 比
		// Notification 构造函数更可靠（构造函数在部分 Chrome 独立窗口中
		// 不会显示）。优先走 SW，失败或无 SW 时回退到构造函数。
		const swContainer = browserWindow?.navigator?.serviceWorker;
		if (typeof swContainer?.getRegistration === "function") {
			// ready 在注册失败时可能永远不完成，不能让通知一直等待它。
			void swContainer.getRegistration()
				.then((registration) => {
					if (
						!registration?.active ||
						new URL(registration.active.scriptURL).pathname !== "/sw.js"
					) {
						showFallbackNotification(title, notificationOptions, room);
						return;
					}
					return registration.showNotification(title, {
						...notificationOptions,
						data: {
							roomKind: room.kind,
							roomId: Number(room.id),
						},
					});
				})
				.catch(() => {
					showFallbackNotification(title, notificationOptions, room);
				});
			return true;
		}

		showFallbackNotification(title, notificationOptions, room);
		return true;
	}

	function showFallbackNotification(title, notificationOptions, room) {
		if (typeof notificationApi !== "function") {
			return;
		}
		const notification = new notificationApi(title, notificationOptions);
		notification.onclick = () => {
			browserWindow?.focus();
			options.onOpenRoom?.(room);
			notification.close();
		};
	}

	return {
		backgroundError,
		notificationsEnabled: enabled,
		notificationPermission: permission,
		notificationStateLabel,
		notificationActionLabel,
		notificationToggleDisabled,
		syncNotificationPermission: syncPermission,
		toggleNotifications,
		roomNotificationMode,
		setRoomNotificationMode,
		isRoomMuted,
		toggleRoomMuted,
		shouldNotifyRoom,
		notifyRoom,
	};
}
