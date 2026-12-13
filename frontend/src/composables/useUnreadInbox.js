import api from "../api.js";
import { createRealtimeSession } from "../realtime-session.js";
import { connectInboxSocket } from "../ws.js";

export function useUnreadInbox({
	activeRoom,
	applyConversationActivity,
	markConversationRead,
	roomApi = api,
	openInboxConnection = connectInboxSocket,
	notifyInApp = () => {},
	notifySystem = () => {},
	onCallEvent = () => {},
	onPendingCall = () => {},
	onInboxOpen = () => {},
	isPageActive = () =>
		globalThis.document?.visibilityState === "visible" &&
		globalThis.document.hasFocus(),
}) {
	const inboxWaiters = new Set();

	function finishInboxWaits(ready) {
		for (const finish of inboxWaiters) finish(ready);
	}

	// A notification can launch the app before its signaling socket has opened.
	function waitForInbox() {
		if (inboxSession.isOpenFor("inbox")) return Promise.resolve(true);
		return new Promise((resolve) => {
			const finish = (ready) => {
				clearTimeout(timer);
				inboxWaiters.delete(finish);
				resolve(ready);
			};
			const timer = setTimeout(() => finish(false), 10000);
			inboxWaiters.add(finish);
		});
	}

	function isActiveRoom(room) {
		return (
			activeRoom.value &&
			activeRoom.value.kind === room.kind &&
			Number(activeRoom.value.id) === Number(room.id)
		);
	}

	const inboxSession = createRealtimeSession({
		onStatus({ status }) {
			onInboxOpen(status === "open");
			if (status === "open") finishInboxWaits(true);
		},
		openConnection(_params, handlers) {
			return openInboxConnection(handlers);
		},
		onMessage(payload) {
			if (payload.type === "ready" && Number.isSafeInteger(payload.pendingRoomId) && payload.pendingRoomId > 0) {
				onPendingCall(payload.pendingRoomId);
				return;
			}
          if (payload.type === 'authorization_changed') {
            globalThis.window?.dispatchEvent(new Event('authorization-changed'));
            return;
          }
				if (payload.type?.startsWith('call_')) {
					onCallEvent(payload);
					return;
				}
			if (payload.type !== "room_message" || !payload.room) {
				return;
			}

			const pageActive = isPageActive();
			const needsAttention = Boolean(payload.mentionsMe || payload.replyToMe);
			if (isActiveRoom(payload.room) && pageActive) {
				markConversationRead(payload.room.kind, payload.room.id);
				void roomApi
					.markRoomRead(payload.room.kind, payload.room.id, payload.messageId)
					.catch(() => {});
				if (needsAttention) notifyInApp(payload);
				return;
			}

			applyConversationActivity({
				kind: payload.room.kind,
				roomId: payload.room.id,
				lastMessageAt: payload.createdAt,
				unreadCount: payload.unreadCount,
				mentionUnreadCount: payload.mentionUnreadCount,
			});
			if (pageActive) {
				notifyInApp(payload);
			} else {
				notifySystem(payload);
			}
		},
	});

	function connectUnreadInbox() {
		inboxSession.connect("inbox");
	}

	return {
		connectUnreadInbox,
		disconnectUnreadInbox() {
			finishInboxWaits(false);
			inboxSession.disconnect();
		},
		waitForInbox,
	};
}
