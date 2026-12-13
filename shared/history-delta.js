// Only message fingerprints travel in the request. The server still selects the
// current, authorized history (including replies, sender profiles and the pin).
export const HISTORY_HEADER = "X-EdgeChat-History-V1";
export const HISTORY_LIMIT = 100;

export async function historyFingerprints(messages) {
	const encoder = new TextEncoder();
	return Promise.all(messages.map(async (message) => {
		const hash = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(message)));
		return btoa(String.fromCharCode(...new Uint8Array(hash, 0, 12)));
	}));
}

export async function historyDelta(header, messages, pinnedMessage) {
	// 100 messages and one optional pin; 16 base64 characters per fingerprint.
	if (!header || header.length > (HISTORY_LIMIT + 1) * 16 ||
		header.length % 16 || !/^[A-Za-z0-9+/]+$/.test(header)) return null;
	const known = new Map(header.match(/.{16}/g).map((tag, index) => [tag, index]));
	const tags = await historyFingerprints(pinnedMessage ? [...messages, pinnedMessage] : messages);
	return {
		messages: messages.map((message, index) => known.get(tags[index]) ?? message),
		pinnedMessage: pinnedMessage ? known.get(tags.at(-1)) ?? pinnedMessage : null,
	};
}

export function expandHistoryDelta(delta, known) {
	if (!Array.isArray(delta?.messages) || delta.messages.length > HISTORY_LIMIT) return null;
	const resolve = (item) => Number.isInteger(item) ? known[item] : item;
	const valid = (item) => Number.isSafeInteger(item?.id) && item.id > 0;
	const messages = delta.messages.map(resolve);
	const pinnedMessage = resolve(delta.pinnedMessage);
	if (!messages.every(valid) || (pinnedMessage !== null && !valid(pinnedMessage))) return null;
	return { messages, pinnedMessage };
}
