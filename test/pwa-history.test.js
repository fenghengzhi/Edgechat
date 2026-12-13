import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Hono } from "hono";
import initSqlJs from "sql.js";
import { effectScope, ref } from "vue";
import api from "../frontend/src/api.js";
import { useChatRoom } from "../frontend/src/composables/useChatRoom.js";
import { HISTORY_HEADER, historyDelta } from "../shared/history-delta.js";
import { registerMessageRoutes } from "../worker/src/api/messages.js";
import { createD1Adapter } from "./support/d1.js";

test("history sends only changed messages, drops expired/deleted rows and rechecks membership", async (t) => {
	const database = new (await initSqlJs()).Database();
	t.after(() => database.close());
	database.exec(readFileSync(new URL("../worker/schema.sql", import.meta.url), "utf8"));
	database.exec(`
		INSERT INTO users (id,username,display_name,password_hash,password_salt) VALUES
			(1,'a','Alice','x','x'),(2,'b','Bob','x','x');
		INSERT INTO channels (id,name,kind) VALUES (9,'Private','private');
		INSERT INTO channel_members (channel_id,user_id) VALUES (9,1);
		INSERT INTO messages (id,channel_id,sender_id,content) VALUES
			(1,9,1,'expired'),(2,9,1,'unchanged'),(3,9,1,'recalled'),(4,9,2,'unchanged body');
		INSERT INTO channel_pins (channel_id,message_id) VALUES (9,3);
	`);
	const app = new Hono();
	const env = { DB: createD1Adapter(database) };
	app.use("*", async (c, next) => { c.set("session", { userId: 1 }); await next(); });
	registerMessageRoutes(app);
	const wire = [];
	t.mock.method(globalThis, "fetch", async (path, options) => {
		const request = new Request(new URL(path, "https://local.test"), options);
		const waits = [];
		const response = await app.fetch(request, env, { waitUntil: (job) => waits.push(job) });
		await Promise.all(waits);
		wire.push({ tags: request.headers.get(HISTORY_HEADER), payload: await response.clone().json() });
		return response;
	});
	const first = await api.getMessages("private", 9);
	assert.equal(wire[0].tags, null);
	assert.equal(first.pinnedMessage.id, 3);
	assert.deepEqual(await api.getMessages("private", 9, null, first), first);
	assert.match(wire[1].tags, /^[A-Za-z0-9+/]{80}$/);
	assert.ok(wire[1].payload.historyDelta.messages.every(Number.isInteger));
	database.exec(`
		DELETE FROM messages WHERE id = 1;
		UPDATE messages SET deleted_at = CURRENT_TIMESTAMP WHERE id = 3;
		UPDATE users SET display_name = 'Bobby' WHERE id = 2;
		INSERT INTO messages (id,channel_id,sender_id,content) VALUES (5,9,1,'new');
	`);
	const changed = await api.getMessages("private", 9, null, first);
	assert.deepEqual(changed.messages.map((m) => m.id), [2, 4, 5]);
	assert.equal(changed.messages[1].sender.displayName, "Bobby");
	assert.equal(changed.pinnedMessage, null);
	assert.equal(wire[2].payload.historyDelta.messages[0], 1);
	assert.deepEqual(changed, await api.getMessages("private", 9));
	assert.equal((await env.DB.prepare("SELECT last_read_message_id FROM message_reads").first()).last_read_message_id, 5);
	database.run("DELETE FROM channel_members WHERE channel_id = 9");
	await assert.rejects(api.getMessages("private", 9, null, first), { status: 403 });
});

test("oversized headers and unusable history references fall back to a full response", async (t) => {
	assert.equal(await historyDelta("a".repeat(102 * 16), [], null), null);
	assert.equal(await historyDelta("unknown", [], null), null);
	const fallback = { messages: [{ id: 2 }], pinnedMessage: null };
	const requests = t.mock.method(globalThis, "fetch", async (_path, { headers }) =>
		Response.json(headers[HISTORY_HEADER] ? { historyDelta: { messages: [999], pinnedMessage: null } } : fallback));
	const cached = { messages: Array.from({ length: 200 }, (_, i) => ({ id: i + 1 })) };
	assert.deepEqual(await api.getMessages("dm", 5, null, cached), fallback);
	assert.equal(requests.mock.calls.length, 2);
	assert.equal(requests.mock.calls[0].arguments[1].headers[HISTORY_HEADER].length, 1600);
});

function fixture(t, readSnapshot, getMessages) {
	const scope = effectScope();
	t.after(() => scope.stop());
	const session = ref({ userId: 7, token: "one" });
	const writes = [];
	const removed = [];
	let socket;
	const room = scope.run(() => useChatRoom({
		activeRoom: ref({ id: 9, kind: "dm" }), session, error: ref(""),
		roomApi: { getMessages },
		roomCache: {
			cacheEnabled: (userId) => userId === 7,
			readSnapshot,
			async writeSnapshot(...args) { writes.push(structuredClone(args)); },
			async removeSnapshot(...args) { removed.push(args); },
		},
		openRoomConnection(handlers) {
			socket = {
				readyState: 1, close() {},
				emit(value) { handlers.onMessage(JSON.stringify(value), socket); },
				revoke() { handlers.onStatus({ status: "closed", code: 4403, socket }); },
			};
			handlers.onStatus({ status: "open", socket });
			return socket;
		},
	}));
	return { room, session, writes, removed, get socket() { return socket; } };
}

test("offline restore replays in-flight socket deletions, including the pinned reply, and purges on revoke", async (t) => {
	const disk = Promise.withResolvers();
	const reply = { id: 2, replyToMessageId: 1, replyTo: { id: 1, content: "deleted" } };
	const h = fixture(t, async (id, key) => {
		assert.deepEqual([id, key], [7, "dm:9"]);
		return disk.promise;
	}, async () => { throw new Error("offline"); });
	const pending = h.room.activateRoom();
	h.socket.emit({ type: "message_deleted", messageId: 1 });
	disk.resolve({ messages: [{ id: 1 }, reply], pinnedMessage: reply });
	assert.equal(await pending, false);
	assert.equal(h.room.refreshFailed.value, true);
	assert.deepEqual(h.room.messages.value.map((m) => m.id), [2]);
	assert.deepEqual(h.room.pinnedMessage.value.replyTo, { id: 1, deleted: true });
	assert.deepEqual(h.writes.at(-1).slice(0, 2), [7, "dm:9"]);
	assert.deepEqual(h.writes.at(-1)[2].messages[0].replyTo, { id: 1, deleted: true });
	h.socket.revoke();
	assert.deepEqual(h.removed, [[7, "dm:9"]]);
	assert.deepEqual(h.room.messages.value, []);
});

test("a slow disk read cannot restore the previous account or make a new account read the old room", async (t) => {
	const disk = Promise.withResolvers();
	let requested = false;
	const h = fixture(t, () => disk.promise, async () => { requested = true; return { messages: [] }; });
	const pending = h.room.activateRoom();
	h.session.value = { userId: 8, token: "two" };
	disk.resolve({ messages: [{ id: 9 }] });
	assert.equal(await pending, false);
	assert.equal(requested, false);
	assert.deepEqual(h.room.messages.value, []);
	assert.equal(h.writes.length, 0);
});

test("restored offline sessions never use the room socket or network, including when no snapshot exists", async (t) => {
	for (const cached of [null, { messages: [{ id: 3 }] }]) {
		let requests = 0;
		const h = fixture(t, async () => cached, async () => { requests++; });
		h.session.value.offline = true;
		assert.equal(await h.room.activateRoom(), Boolean(cached));
		assert.deepEqual(h.room.messages.value, cached?.messages || []);
		await h.room.loadOlder();
		assert.equal(await h.room.revealMessage(1), false);
		assert.equal(h.socket, undefined);
		assert.equal(requests, 0);
		assert.equal(h.room.refreshFailed.value, false);
	}
});

test("a failed local read still fetches and stores only the newest 100 messages plus the pin", async (t) => {
	const messages = Array.from({ length: 102 }, (_, index) => ({ id: index + 1 }));
	const h = fixture(t, async () => { throw new Error("local storage busy"); },
		async () => ({ messages, pinnedMessage: messages[0] }));
	assert.equal(await h.room.activateRoom(), true);
	assert.deepEqual(h.writes, [[7, "dm:9", { messages: messages.slice(2), pinnedMessage: messages[0] }]]);
	h.socket.emit({ type: "message_unpinned", messageId: 1 });
	assert.equal(h.writes.at(-1)[2].pinnedMessage, null);
});

test("a denied refresh removes cached history even when the cached page was already shown", async (t) => {
	const read = Promise.withResolvers();
	const started = Promise.withResolvers();
	const h = fixture(t, async () => ({ messages: [{ id: 6 }] }), async (...args) => {
		started.resolve(args);
		return read.promise;
	});
	const pending = h.room.activateRoom();
	const args = await started.promise;
	assert.equal(args[3].messages[0].id, 6);
	assert.equal(h.room.messages.value[0].id, 6);
	read.reject(Object.assign(new Error("forbidden"), { status: 403 }));
	assert.equal(await pending, false);
	assert.deepEqual(h.removed, [[7, "dm:9"]]);
	assert.deepEqual(h.room.messages.value, []);
});
