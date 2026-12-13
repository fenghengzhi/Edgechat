// The window and its service worker share one transactional LRU. Keep the key
// only in memory. A new login or clear invalidates even in-flight downloads.
export const DEFAULT_LIMIT = 1024 ** 3;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let database;
function openDatabase() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('edgechat-private-v1', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('settings');
      db.createObjectStore('index').createIndex('lru', 'access');
      db.createObjectStore('data');
    };
    request.onblocked = () => reject(new Error('Cache busy'));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      db.onclose = () => { database = null; };
      resolve(db);
    };
  }).catch(error => { database = null; throw error; });
  return database;
}
function read(request) {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function transaction(fn) {
  const db = await openDatabase();
  const tx = db.transaction(['settings', 'index', 'data'], 'readwrite');
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('Cache transaction aborted'));
  });
  try {
    const settings = tx.objectStore('settings');
    const state = await read(settings.get('state')) || { limit: DEFAULT_LIMIT, total: 0, clock: 0 };
    const result = await fn({ state, index: tx.objectStore('index'), data: tx.objectStore('data') });
    settings.put(state, 'state');
    await done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* transaction already aborted */ }
    await done.catch(() => {});
    throw error;
  }
}

function matches(state, owner) {
  return Boolean(owner && state.id && owner.id === state.id && owner.generation === state.generation);
}

function wipe({ state, index, data }) {
  index.clear();
  data.clear();
  state.total = 0;
  state.clock = 0;
  state.id = null;
  state.generation = crypto.randomUUID();
}

export async function tokenId(token) {
  const id = await crypto.subtle.digest('SHA-256', encoder.encode(`edgechat:owner:${token}`));
  return Array.from(new Uint8Array(id), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function openOwner(token, offline = false) {
  if (!token) return null;
  const id = await tokenId(token);
  const generation = await transaction(db => {
    if (db.state.id !== id) {
      if (offline) return null;
      wipe(db);
      db.state.id = id;
    }
    return db.state.generation;
  });
  if (!generation) return null;
  const base = await crypto.subtle.importKey('raw', encoder.encode(token), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(generation), info: encoder.encode('edgechat:device:v1'),
  }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { id, generation, key };
}

export async function resetCache(owner) {
  return transaction(db => {
    if (owner && !matches(db.state, owner)) return false;
    wipe(db);
    return true;
  }).catch(() => false);
}

function drop(db, key, item) {
  db.data.delete(key);
  db.index.delete(key);
  db.state.total -= item.size;
}

// A room alone is unusable offline without its profile and conversation list.
// Retain these two small entries until all regular LRU candidates are gone.
const priority = (state, key) => [Number(key === 'profile' || key === 'sidebar'), ++state.clock];

async function trim(db, target) {
  while (db.state.total > target) {
    const cursor = await read(db.index.index('lru').openCursor());
    if (!cursor) break;
    drop(db, cursor.primaryKey, cursor.value);
  }
}

export function setLimit(owner, bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 4 * DEFAULT_LIMIT) return false;
  return transaction(async db => {
    if (!matches(db.state, owner)) return false;
    db.state.limit = bytes;
    await trim(db, bytes);
    return true;
  }).catch(() => false);
}

export function cacheUsage(owner) {
  return transaction(({ state }) => matches(state, owner)
    ? { bytes: state.total, limit: state.limit } : null).catch(() => null);
}

// Look ahead in the small LRU index without reading or decrypting video data.
export function firstStoredIndex(owner, keys) {
  return transaction(async db => {
    if (!matches(db.state, owner)) return -1;
    const matchesKey = await Promise.all(keys.map(key => read(db.index.getKey(key))));
    return matchesKey.findIndex(key => key !== undefined);
  }).catch(() => -1);
}

export function deleteEntry(owner, key) {
  return transaction(async db => {
    if (!matches(db.state, owner)) return;
    const item = await read(db.index.get(key));
    if (item) drop(db, key, item);
  }).catch(() => {});
}

export function pruneRooms(owner, allowed) {
  return transaction(async db => {
    if (!matches(db.state, owner)) return;
    for (const key of await read(db.index.getAllKeys(IDBKeyRange.bound('room:', 'room:\uffff')))) {
      if (!allowed.has(key.slice(5))) drop(db, key, await read(db.index.get(key)));
    }
  }).catch(() => {});
}

const algorithm = (iv, key, binary) => ({
  name: 'AES-GCM', iv, additionalData: encoder.encode(JSON.stringify([key, binary])),
});

export async function getEntry(owner, key) {
  try {
    const value = await transaction(async db => {
      if (!matches(db.state, owner)) return null;
      const item = await read(db.index.get(key));
      if (!item) return null;
      db.index.put({ ...item, access: priority(db.state, key) }, key);
      return read(db.data.get(key));
    });
    if (!value) return null;
    const plain = await crypto.subtle.decrypt(algorithm(value.iv, key, value.binary), owner.key, value.cipher);
    return value.binary ? plain : JSON.parse(decoder.decode(plain));
  } catch { return null; }
}

export async function putEntry(owner, key, value) {
  try {
    if (!owner) return false;
    const binary = value instanceof ArrayBuffer;
    const plain = binary ? value : encoder.encode(JSON.stringify(value));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(algorithm(iv, key, binary), owner.key, plain);
    const size = cipher.byteLength + iv.byteLength + encoder.encode(key).length;
    const save = () => transaction(async db => {
      if (!matches(db.state, owner) || size > db.state.limit) return false;
      const old = await read(db.index.get(key));
      if (old) drop(db, key, old);
      await trim(db, db.state.limit - size);
      db.index.put({ access: priority(db.state, key), size }, key);
      db.data.put({ iv, cipher, binary }, key);
      db.state.total += size;
      return true;
    });
    try { return await save(); }
    catch (error) {
      if (error.name !== 'QuotaExceededError') return false;
      // A quota error rolls back the write, so commit the eviction separately.
      await transaction(db => matches(db.state, owner) && trim(db, Math.floor(db.state.total * 0.8)));
      return await save();
    }
  } catch { return false; }
}
