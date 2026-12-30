// Wave 6 blocking regressions. Run directly with node tests/test_v210.mjs.
import assert from 'node:assert/strict';
import { test, beforeEach, afterEach } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, webcrypto } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { LocalStore } from '../public/js/storage.js';
import { SyncEngine } from '../public/js/sync.js';
import { createUndoController } from '../public/js/undo.js';
import { decryptE2eePayload, formatBookAsMarkdown, validateHttpsMirrorUrl } from '../public/js/utils.js';
import { extractDocumentText } from '../public/js/docx.js';
import { resolveBookCover, renderBookCoverInnerHtml } from '../public/js/covers.js';
import { buildEpubBytes } from '../public/js/epub.js';
import { encodeQrMatrix } from '../public/js/qr.js';
import { proofreadChapter, verifyLibraryIntegrity } from '../public/js/proofread.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const loopback = '127.0.0.1';
const nativeFetch = globalThis.fetch;
const local = new Map();
const stores = [];
globalThis.crypto ??= webcrypto;
globalThis.navigator ??= { userAgent: 'Node' };
globalThis.window = globalThis;
globalThis.location = new URL('https://appassets.androidplatform.net/');
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: k => local.get(k) ?? null,
  setItem: (k, v) => local.set(k, String(v)),
  removeItem: k => local.delete(k),
} });
// Deliberately leave windows stale until a reload. Broadcasts could mask lost writes.
globalThis.BroadcastChannel = undefined;
beforeEach(() => local.clear());
afterEach(() => {
  globalThis.fetch = nativeFetch;
  for (const store of stores.splice(0)) store._cancelSaveTimers();
});

// The subset of IDB used by LocalStore. Serialize transactions across connections,
// snapshot put values on enqueue, then publish all stores together or none.
class MemoryIDB {
  tables = new Map();
  schema = new Map();
  tail = Promise.resolve();
  version = 0;
  commits = 0;
  aborts = 0;

  open(name, version) {
    assert.equal(name, 'mojian-db');
    assert.equal(version, 4);
    const req = { result: {
      objectStoreNames: { contains: key => this.tables.has(key) },
      createObjectStore: (key, { keyPath } = {}) => {
        const indexes = new Map();
        this.schema.set(key, { keyPath, indexes });
        this.tables.set(key, new Map());
        return { createIndex: (index, field) => indexes.set(index, field) };
      },
      transaction: (names, mode) => this.transaction([].concat(names), mode),
      close() {},
    } };
    queueMicrotask(() => {
      if (this.version < version) req.onupgradeneeded?.({ target: req, oldVersion: this.version });
      this.version = version;
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  transaction(names, mode = 'readonly') {
    const writing = mode === 'readwrite';
    const queue = [];
    const enqueue = (name, op) => {
      const req = {};
      queue.push({ name, op, req });
      return req;
    };
    const tx = {
      abort: () => { tx.error = new DOMException('aborted', 'AbortError'); },
      objectStore: name => {
        assert.ok(names.includes(name) && this.schema.has(name), name);
        const { keyPath, indexes } = this.schema.get(name);
        return {
          get: key => enqueue(name, table => table.get(key)),
          getAll: () => enqueue(name, table => [...table.values()]),
          index: index => {
            assert.ok(indexes.has(index));
            return { getAll: val => enqueue(name, table =>
              [...table.values()].filter(row => row[indexes.get(index)] === val)) };
          },
          put: (value, key = value[keyPath]) => {
            assert.ok(writing && key != null);
            const copy = structuredClone(value);
            return enqueue(name, table => { table.set(key, copy); return key; });
          },
          delete: key => {
            assert.ok(writing);
            return enqueue(name, table => { table.delete(key); });
          },
        };
      },
    };
    this.tail = this.tail.then(async () => {
      await nextTurn();
      const work = new Map(names.map(name => [name, new Map(this.tables.get(name))]));
      for (const { name, op, req } of queue) {
        if (tx.error) break;
        if (!writing && this.failRead === name) {
          tx.error = req.error = new DOMException('read failed', 'UnknownError');
          req.onerror?.({ target: req });
          break;
        }
        req.result = structuredClone(op(work.get(name)));
        req.onsuccess?.({ target: req });
      }
      if (writing) {
        await this.beforeCommit?.(work);
        if (names.includes(this.failWrite)) tx.error = new DOMException('full', 'QuotaExceededError');
      }
      if (tx.error) {
        this.aborts++;
        tx.onerror?.({ target: tx });
        tx.onabort?.({ target: tx });
        return;
      }
      if (writing) {
        for (const [name, table] of work) this.tables.set(name, table);
        this.commits++;
      }
      tx.oncomplete?.({ target: tx });
      if (writing) this.afterCommit?.(work);
    });
    return tx;
  }
}

async function boot(db = new MemoryIDB()) {
  globalThis.indexedDB = db;
  const store = new LocalStore();
  stores.push(store);
  await store.init();
  if (!db?.failRead) assert.ifError(store.storageReadError);
  return store;
}

function bookWithChapter(store, title = 'A', content = '初稿') {
  const { book, firstVolId } = store.createBook({ title });
  const { id } = store.createEntry({ bookId: book.id, volumeId: firstVolId, title: 'X', content });
  return { bookId: book.id, volumeId: firstVolId, id };
}

function engine(store, server) {
  store.updateSettings({ syncServerUrl: server.base, autoSync: false });
  return new SyncEngine(store, () => {});
}

async function syncNow(sync) {
  const result = await sync.syncNow({ manual: true });
  assert.equal(result.ok, true, result.error);
  return result;
}

async function temporary(label, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v210-' + label + '-'));
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

async function freePort() {
  const socket = net.createServer();
  const port = await listen(socket);
  await new Promise(resolve => socket.close(resolve));
  return port;
}

const jsonHeaders = { 'Content-Type': 'application/json' };
async function withServer(run, initial = { seeded: true }) {
  return temporary('server', async dir => {
    const file = path.join(dir, 'store.json');
    fs.writeFileSync(file, typeof initial === 'string' ? initial : JSON.stringify(initial));
    const port = await freePort();
    const base = 'http://' + loopback + ':' + port;
    const child = spawn(process.execPath, [path.join(root, 'server.mjs')], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOST: loopback, PORT: String(port), MOJIAN_DISCOVER_PORT: '0', MOJIAN_DATA_DIR: dir },
    });
    const closed = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    let timer;
    try {
      // Require our own child to announce its listener before issuing any request.
      await Promise.race([
        once(child.stdout, 'data'),
        closed.then(() => { throw new Error('Server exited during startup ' + stderr); }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Server timeout ' + stderr)), 8000); }),
      ]);
      clearTimeout(timer);
      child.stdout.resume();
      const request = (route, body, headers = jsonHeaders) => nativeFetch(base + '/api/' + route,
        { method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
      async function api(route, body, status = 200, headers) {
        const res = await request(route, body, headers);
        const data = await res.json();
        assert.equal(res.status, status, route + ' HTTP ' + res.status + ' ' + (data.error || ''));
        return data;
      }
      const { localToken } = await api('local-session');
      assert.ok(localToken);
      const auth = { ...jsonHeaders, 'X-Mojian-Local-Token': localToken };
      const admin = (route, body, status) => api(route, body, status, auth);
      const sync = (changes = {}, extra = {}) => api('sync', { deviceId: 'peer', lastPullSeq: 0, changes, ...extra });
      const entries = async () => (await sync()).pulled.entries;
      await run({ dir, file, base, port, api, request, sync, entries, auth, admin });
    } finally {
      clearTimeout(timer);
      child.kill();
      await closed;
    }
  });
}

// 1. Book rollback and deletion boundaries
test('1 R2-P0-01 rollback clones a chapter moved to another book', async () => {
  const store = await boot();
  const { id, bookId } = bookWithChapter(store);
  const b = store.createBook({ title: 'B' });
  const snap = await store.saveBookSnapshot(bookId);
  store.updateEntry(id, { bookId: b.book.id, volumeId: b.firstVolId });
  const moved = structuredClone(store.updateEntry(id, { content: 'B 的改稿' }));
  const { restoredClonedIds } = await store.restoreBookSnapshot(snap.id);
  assert.deepEqual(store.state.entries[id], moved);
  const [copy] = store.listEntries({ bookId });
  assert.notEqual(copy.id, id);
  assert.deepEqual(restoredClonedIds, [copy.id]);
  assert.equal(copy.content, '初稿');
  assert.equal(copy.serverSeq, 0);
  assert.equal(store.listEntries({ bookId: b.book.id })[0].id, id);
});

test('1 P1-02 purge then restore a snapshot over HTTP', () => withServer(async srv => {
  const store = await boot();
  const sync = engine(store, srv);
  const { bookId, id } = bookWithChapter(store, 'A', '正文 Y');
  await syncNow(sync);
  const snap = await store.saveBookSnapshot(bookId);
  store.purgeEntry(id);
  await syncNow(sync);
  assert.equal((await srv.entries()).find(e => e.id === id).purged, true);
  await store.restoreBookSnapshot(snap.id);
  const statuses = [];
  globalThis.fetch = async (...args) => {
    const res = await nativeFetch(...args);
    if (res.url.endsWith('/api/sync')) statuses.push(res.status);
    return res;
  };
  await syncNow(sync);
  assert.deepEqual(statuses, [200]);
  const [y] = await srv.entries();
  assert.equal(y.id, id);
  assert.equal(y.content, '正文 Y');
  assert.equal(y.deletedAt, null);
  assert.equal(y.purged, false);
  assert.equal(store.dirtyCount(), 0);
}));

test('1 R2-P1-08 restore only children deleted by the book cascade', async () => {
  const store = await boot();
  const { bookId, id } = bookWithChapter(store);
  const d = store.createEntry({ bookId, title: 'D1' });
  store.softDeleteEntry(d.id);
  const deleted = structuredClone(d);
  store.deleteBook(bookId);
  assert.ok(store.state.entries[id].deletedAt);
  store.restoreBook(bookId);
  assert.ok(store.isEntryVisible(store.state.entries[id]));
  assert.deepEqual(store.state.entries[d.id], deleted);
});

// 2. Cloud and LAN cursors

const wdConfig = { url: 'https://dav.invalid', remotePath: 'book.json', username: 'test', password: 'test' };

test('2 R2-P0-02 P1-08 R2-P1-13 APK auto PUT after LAN ACK and older cloud divergence', () => withServer(async srv => {
  const store = await boot();
  const sync = engine(store, srv);
  const { id } = bookWithChapter(store);
  store.updateSettings({ webdavLocal: wdConfig });
  const uploads = [];
  let remote;
  sync.nativeWebdavCall = async (method, url, user, password, body, ifMatch) => {
    if (method === 'GET') return remote
      ? { status: 200, body: JSON.stringify(remote), etag: '"cloud"' } : { status: 404 };
    if (method === 'PUT' && url === wdConfig.url + '/book.json') {
      remote = JSON.parse(body);
      uploads.push({ remote, ifMatch });
    }
    return { status: 201, etag: '"uploaded"' };
  };
  await syncNow(sync);
  store.state.entries[id].updatedAt = 1000;
  await sync.runLocalWebdav('push');
  assert.ok(store.getWebdavBase(id));
  assert.equal(store.hasWebdavPending(), false);

  // A successful non-empty GET on the same target must not suppress a pending PUT.
  store.updateEntry(id, { authorNote: 'LAN 已确认' });
  await syncNow(sync);
  assert.equal(store.hasDirty(), false);
  assert.equal(store.hasWebdavPending(), true);
  await sync.runLocalWebdav('auto-sync');
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].ifMatch, '"cloud"');
  assert.equal(remote.entries.find(e => e.id === id).authorNote, 'LAN 已确认');
  assert.equal(store.hasWebdavPending(), false);

  Object.assign(remote.entries.find(e => e.id === id), { content: '较早云稿', updatedAt: 1500 });
  store.updateEntry(id, { content: '较晚本地稿' }).updatedAt = 2000;
  await syncNow(sync);
  assert.equal(store.hasDirty(), false);
  assert.equal(store.state.entries[id].updatedAt, 2000);
  await sync.runLocalWebdav('auto-sync', { force: true });
  assert.equal(uploads.length, 3);
  for (const entries of [Object.values(store.state.entries), remote.entries]) {
    assert.equal(entries.find(e => e.id === id).content, '较晚本地稿');
    const copy = entries.find(e => e.conflictOf === id);
    assert.equal(copy.content, '较早云稿');
    assert.notEqual(copy.id, id);
    assert.ok(!copy.deletedAt && !copy.purged);
  }
}));

test('2 P0-07 P1-04 R2-P1-10 empty import, foreign cursor and new tombstone survive reload', async () => {
  const db = new MemoryIDB();
  const store = await boot(db);
  const { id } = bookWithChapter(store);
  const e = store.state.entries[id];
  Object.assign(e, { serverSeq: 12, baseSeq: 12 });
  await store.flushStrict();
  const foreign = { serverSeq: 999, baseSeq: 999, updatedAt: e.updatedAt + 1 };
  store.importBackupObject({ entries: [
    { ...e, ...foreign, content: '' },
    { ...foreign, id: 'new', content: 'new' },
    { ...foreign, id: 'gone', purged: true },
  ] });
  assert.ok(store.pendingWrites.entries.has('gone'));
  await store.flushStrict();
  const { entries } = (await boot(db)).state;
  assert.equal(entries[id].content, '');
  assert.equal(Object.values(entries).find(x => x.conflictOf === id).content, '初稿');
  assert.equal(entries.gone.purged, true);
  assert.ok(entries.gone.deletedAt);
  for (const [key, seq] of [[id, 12], ['new', 0], ['gone', 0]]) {
    assert.equal(entries[key].serverSeq, seq);
    assert.equal(entries[key].baseSeq, seq);
  }
});

test('2 P1-09 live WebDAV validates GET before committing ETag and resets on target switch', () => withServer(async srv => {
  let body = '{"entries":[]}';
  let etag = '"good"';
  const gets = [];
  const dav = http.createServer((req, res) => {
    gets.push([req.method, req.url]);
    res.writeHead(200, { ETag: etag }).end(body);
  });
  const port = await listen(dav);
  try {
    const readTag = () => JSON.parse(fs.readFileSync(path.join(srv.dir, 'config.json'))).webdav.lastEtag;
    await srv.admin('webdav/config', { ...wdConfig, url: 'http://127.0.0.1:' + port });
    await srv.admin('webdav/action', { action: 'pull' });
    assert.equal(readTag(), etag);
    etag = '"bad"';
    for (body of ['{broken', '{"format":"mojian-e2ee-v1"}']) {
      const res = await srv.admin('webdav/action', { action: 'pull' }, 400);
      assert.equal(res.ok, false);
      assert.equal(readTag(), '"good"');
    }
    assert.deepEqual(gets, Array(3).fill(['GET', '/book.json']));
    await srv.admin('webdav/config', { remotePath: 'next.json' });
    assert.equal(readTag(), '');
  } finally {
    dav.closeAllConnections?.();
    await new Promise(resolve => dav.close(resolve));
  }
}));

// 3. Granular IDB dirty rows
test('3 R2-P0-03 stale settings window cannot erase another window’s pending chapter', async () => {
  const db = new MemoryIDB();
  const winA = await boot(db);
  const { id } = bookWithChapter(winA);
  winA.clearDirty('entries', id);
  await winA.flushStrict();
  const winB = await boot(db);
  assert.ok(!winB.state.dirty.entries[id]);
  winA.updateEntry(id, { content: 'A 离线修改' });
  await winA.flushStrict();
  assert.equal(winB.state.entries[id].content, '初稿');
  winB.updateSettings({ dailyGoal: 3100 });
  await winB.flushStrict();
  const winC = await boot(db);
  assert.equal(winC.settings.dailyGoal, 3100);
  assert.equal(winC.state.entries[id].content, 'A 离线修改');
  assert.equal(winC.state.dirty.entries[id], true);
  assert.ok(winC.getChangedFields('entries', id).includes('content'));
});

// 4. Sync interleavings, conflict resolution and purge ledger
test('4 R2-P1-03 restore parents while the delete ACK is in flight', () => withServer(async srv => {
  const store = await boot();
  const sync = engine(store, srv);
  const { id, bookId, volumeId } = bookWithChapter(store);
  await syncNow(sync);
  store.deleteBook(bookId);
  const keys = [['books', bookId], ['volumes', volumeId], ['entries', id]];
  const revisions = keys.map(([col, key]) => store.state[col][key].rev);
  let ack;
  globalThis.fetch = async (...args) => {
    const res = await nativeFetch(...args);
    if (!ack && res.url.endsWith('/api/sync')) {
      ack = await res.clone().json();
      store.restoreEntry(id);
    }
    return res;
  };
  await syncNow(sync);
  for (const [i, [col, key]] of keys.entries()) {
    assert.ok(ack.applied[col].find(a => a.id === key).entity.deletedAt);
    assert.ok(store.state[col][key].rev > revisions[i], col);
    assert.equal(store.state.dirty[col][key], true, col);
    assert.equal(store.state[col][key].deletedAt, null, col);
  }
  await syncNow(sync);
  const { pulled } = await srv.sync();
  for (const [col, key] of keys) assert.equal(pulled[col].find(x => x.id === key).deletedAt, null);
}));

test('4 P1-01 R2-AG-P1-07 conflict in entry 81 converges across batch boundary', () => withServer(async srv => {
  const store = await boot();
  const sync = engine(store, srv);
  const ids = Array.from({ length: 81 }, (_, i) =>
    store.createEntry({ title: '章' + i, content: '原稿' + i }).id);
  await syncNow(sync);
  const last = structuredClone(store.state.entries[ids[80]]);
  ids.forEach((id, i) => store.updateEntry(id, { content: '本地' + i }));
  assert.equal(store.dirtyCount(), 81);
  const edit = await srv.sync({ entries: [{ ...last, content: '另一台设备', baseSeq: last.serverSeq }] });
  assert.ok(edit.applied.entries[0].accepted);
  const result = await syncNow(sync);
  assert.equal(store.dirtyCount(), 0);
  assert.equal(result.conflicts.length, 1);
  const remote = await srv.entries();
  assert.equal(remote.length, 82);
  assert.equal(Object.keys(store.state.entries).length, 82);
  for (const e of remote) {
    assert.equal(store.state.entries[e.id].content, e.content, e.id);
    assert.equal(store.state.entries[e.id].serverSeq, e.serverSeq, e.id);
  }
  assert.equal(store.state.entries[last.id].content, '另一台设备');
  assert.equal(remote.find(e => e.conflictOf === last.id).content, '本地80');
  ids.slice(0, 80).forEach((id, i) => assert.equal(store.state.entries[id].content, '本地' + i));
}));

test('4 P0-05 reject old expectedStoreId before mutation and automatically resync', async () => {
  const store = await boot();
  const id = store.createEntry({ title: 'X', content: '旧库' }).id;
  await withServer(async srv => { await syncNow(engine(store, srv)); }, { seeded: true, storeId: 'old', globalSeq: 100 });
  const old = store.state.entries[id];
  store.updateEntry(id, { content: '待上传' });
  await withServer(async srv => {
    const sync = engine(store, srv);
    assert.ok(old.serverSeq > 1);
    const before = await srv.sync();
    const reply = await srv.sync({ entries: [{ ...old, baseSeq: old.serverSeq }] },
      { expectedStoreId: store.state.lastServerStoreId, lastPullSeq: store.state.lastPullSeq });
    assert.equal(reply.storeMismatch, true);
    const after = await srv.sync();
    assert.equal(after.globalSeq, before.globalSeq);
    assert.deepEqual(after.pulled, before.pulled);
    assert.equal((await syncNow(sync)).storeSwitched, true);
    assert.equal(store.state.lastServerStoreId, 'new');
    assert.equal(store.state.entries[id].content, '新库');
    assert.equal(store.dirtyCount(), 0);
    assert.ok((await srv.entries()).some(e => e.conflictOf === id && e.content === '待上传'));
  }, { seeded: true, storeId: 'new', globalSeq: 1, entries: {
    [id]: { id, title: 'X', kind: 'chapter', content: '新库', serverSeq: 1, deviceId: 'other' },
  } });
});

test('4 P0-06 commit rescue before applying remote purge', () => withServer(async srv => {
  const db = new MemoryIDB();
  const store = await boot(db);
  const sync = engine(store, srv);
  const { id } = bookWithChapter(store);
  await syncNow(sync);
  await srv.sync({ entries: [{ id, baseSeq: store.state.entries[id].serverSeq, purged: true }] });
  store.updateEntry(id, { content: '未同步的正文' });
  const timeline = [];
  db.afterCommit = work => {
    const entries = work.get('entries');
    if (!entries) return;
    const saved = [...entries.values()].some(e => e.id !== id && e.content === '未同步的正文');
    timeline.push({ saved, purged: !!store.state.entries[id].purged });
  };
  const result = await syncNow(sync);
  assert.deepEqual(timeline.find(t => t.saved || t.purged), { saved: true, purged: false });
  const { entries } = (await boot(db)).state;
  assert.equal(entries[id].purged, true);
  const copy = entries[result.rescuedEntries[0].id];
  assert.notEqual(copy.id, id);
  assert.match(copy.title, /^\[远端删除前抢救\]/);
  assert.equal(copy.content, '未同步的正文');
  assert.ok(!copy.deletedAt && !copy.purged);
}));

test('4 P1-03 stale purge cannot produce a malformed conflict', () => withServer(async srv => {
  const entry = { id: 'x', content: '初稿' };
  const first = await srv.sync({ entries: [entry] });
  const baseSeq = first.globalSeq;
  await srv.sync({ entries: [{ ...entry, baseSeq, content: '新稿' }] });
  const res = await srv.sync({ entries: [{ id: 'x', baseSeq, purged: true }] }, { deviceId: 'offline' });
  const [ack] = res.applied.entries;
  assert.equal(ack.accepted, false);
  assert.equal(ack.reason, 'stale_purge');
  assert.deepEqual(res.conflicts, []);
  const records = await srv.entries();
  assert.equal(records.length, 1);
  assert.equal(records[0].content, '新稿');
  assert.ok(!records[0].purged && !records[0].deletedAt);
}));

test('4 R2-P1-09 same text with concurrent authorNote and order changes', () => withServer(async srv => {
  const a = await boot();
  const b = await boot();
  const sa = engine(a, srv);
  const sb = engine(b, srv);
  const { id } = bookWithChapter(a);
  await syncNow(sa);
  await syncNow(sb);
  a.updateEntry(id, { authorNote: '作者的话' });
  b.updateEntry(id, { order: 23 });
  await syncNow(sa);
  assert.deepEqual((await syncNow(sb)).conflicts, []);
  await syncNow(sa);
  for (const e of [a.state.entries[id], b.state.entries[id], ...(await srv.entries())]) {
    assert.equal(e.authorNote, '作者的话');
    assert.equal(e.order, 23);
    assert.equal(e.content, '初稿');
  }
}));

test('4 P2-09 90-day purge ledger refuses stale resurrection', () => {
  const day = 86400000;
  const tombstone = (id, age, serverSeq) => ({ id, purged: true, serverSeq, updatedAt: Date.now() - age * day });
  return withServer(async srv => {
    const disk = JSON.parse(fs.readFileSync(srv.file));
    assert.ok(!disk.entries.expired && disk.entries.recent.purged);
    assert.equal(disk.purgedIndex.entries.expired.purgeSeq, 10);
    const res = await srv.sync({ entries: [{ id: 'expired', content: '旧设备', baseSeq: 9 }] });
    assert.equal(res.applied.entries[0].accepted, false);
    assert.equal(res.applied.entries[0].reason, 'purged_expired');
    assert.ok(!(await srv.entries()).some(e => e.id === 'expired'));
  }, { seeded: true, globalSeq: 11, entries: {
    expired: tombstone('expired', 91, 10), recent: tombstone('recent', 89, 11),
  } });
});

// 5. Editing, movement and exports

test('5 R2-P1-02 stale undo leaves text intact and cached patches are isolated', () => {
  const ui = {};
  const ta = { value: 'abcdef', setSelectionRange() {} };
  let commits = 0;
  const undo = createUndoController({ ui, getTextarea: () => ta, onCommit: () => commits++, toast() {} });
  undo.resetUndo(ta.value);
  undo.recordUndo(ta.value = 'abXYef');
  undo.recordUndo(ta.value = 'abXY');
  undo.performUndo();
  assert.equal(ta.value, 'abXYef');
  const cache = undo.snapshotState();
  const expected = structuredClone(cache);
  for (const k of ['undoOps', 'redoOps']) {
    ui[k][0].start = 45;
    ui[k].pop();
  }
  assert.deepEqual(cache, expected);
  undo.restoreState(cache);
  for (const k of ['undoOps', 'redoOps']) {
    assert.notEqual(ui[k], cache[k]);
    assert.notEqual(ui[k][0], cache[k][0]);
  }
  ta.value += 'external';
  assert.equal(undo.performUndo(), null);
  assert.equal(ta.value, 'abXYefexternal');
  assert.equal(commits, 1);
  assert.deepEqual(undo.snapshotState(), expected);
  assert.deepEqual(cache, expected);
});

test('5 R2-P1-01 cross-book and cross-kind moves leave siblings unchanged', async () => {
  const store = await boot();
  const { id, bookId } = bookWithChapter(store);
  const other = store.createBook({ title: 'B' });
  const before = structuredClone(store.state.entries);
  for (const target of [other.firstVolId, store.listVolumes(bookId, 'outline')[0].id]) {
    assert.equal(store.moveEntryToVolume(id, target), false);
    assert.deepEqual(store.state.entries, before);
  }
  const sameBook = store.createVolume({ bookId, title: '第二卷' });
  assert.equal(store.moveEntryToVolume(id, sameBook.id), true);
  assert.equal(store.state.entries[id].volumeId, sameBook.id);
});

test('5 P1-17 Markdown includes loose chapters exactly once with and without volumes', () => {
  const book = { id: 'b', title: '作品' };
  const volume = { id: 'v', bookId: 'b', title: '卷' };
  const loose = { id: 'l', bookId: 'b', content: '散章正文', volumeId: null };
  assert.match(formatBookAsMarkdown(book, [], [loose]), /散章正文/);
  const text = formatBookAsMarkdown(book, [volume], [loose,
    { ...loose, id: 'c', volumeId: 'v', content: '卷内正文' }]);
  for (const body of ['散章正文', '卷内正文']) assert.equal(text.split(body).length, 2);
});

test('5 P2-01 P2-02 R2-P2-06 snapshot captures pre-await text and copy owns its annotations', async () => {
  const store = await boot();
  const entry = store.createEntry({ content: '原文', annotations: [
    { id: 'a', range: { start: 1 } }, { id: 'b', range: { start: 2 } },
  ] });
  const saving = store.saveSnapshot(entry);
  entry.content = '已变化';
  await saving;
  assert.equal((await store.listSnapshots(entry.id))[0].content, '原文');
  const copy = store.duplicateEntry(entry.id);
  assert.equal(copy.annotations.length, 2);
  const ids = [...copy.annotations, ...entry.annotations].map(a => a.id);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(copy.annotations[0].range, entry.annotations[0].range);
  copy.annotations[0].range.start = 8;
  assert.equal(entry.annotations[0].range.start, 1);
});

// 6. Persistence failures and recovery
test('6 P0-01 quota abort rolls back legacy migration and allows retry', async () => {
  const db = new MemoryIDB();
  const legacy = { entries: { x: { id: 'x', content: '未迁移' } }, dirty: { entries: { x: true } } };
  db.version = 1;
  db.tables.set('kv', new Map([['state', structuredClone(legacy)]]));
  db.schema.set('kv', { indexes: new Map() });
  db.failWrite = 'kv';
  const store = await boot(db);
  assert.equal(store.state.entries.x.content, '未迁移');
  const result = await store.flush();
  assert.equal(result.ok, false);
  assert.equal(result.error.name, 'QuotaExceededError');
  assert.deepEqual(db.tables.get('kv').get('state'), legacy);
  assert.equal(db.tables.get('kv').has('meta-v2'), false);
  assert.equal(db.tables.get('entries').size, 0);
  assert.equal(db.tables.get('dirty').size, 0);
  db.failWrite = null;
  await store.flushStrict();
  assert.ok(!db.tables.get('kv').has('state'));
  const reload = await boot(db);
  assert.equal(reload.state.entries.x.content, '未迁移');
  assert.equal(reload.state.dirty.entries.x, true);
});

test('6 R2-P1-06 overlapping flush waits for oncomplete and drains subsequent edits', async () => {
  const db = new MemoryIDB();
  const store = await boot(db);
  const { id } = bookWithChapter(store);
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const events = [];
  db.beforeCommit = () => { enter(); return gate; };
  db.afterCommit = () => events.push('complete');
  const first = store.flush();
  await started;
  const second = store.flush().then(res => { events.push('second'); return res; });
  try {
    await nextTurn();
    assert.deepEqual(events, []);
    assert.equal(db.tables.get('entries').size, 0);
    store.updateEntry(id, { content: '事务期间' });
  } finally {
    release();
  }
  assert.ok((await second).ok && (await first).ok);
  assert.deepEqual(events, ['complete', 'complete', 'second']);
  assert.equal(db.tables.get('entries').get(id).content, '事务期间');
});

test('6 R2-P1-04 read failure blocks both persistence and sync', async () => {
  const db = new MemoryIDB();
  db.failRead = 'entries';
  const store = await boot(db);
  assert.equal(store.storageReadError.name, 'UnknownError');
  assert.equal(store.isReadOnlyRecovery, true);
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('unexpected network'); };
  const sync = engine(store, { base: 'http://127.0.0.1' });
  assert.equal((await store.flush()).ok, false);
  const result = await sync.syncNow({ manual: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /读取失败/);
  assert.equal(requests, 0);
  assert.equal(db.commits, 0);
});

test('6 R2-P1-05 next healthy boot commits fallback and clears pending flag', async () => {
  const store = await boot(null);
  const { id } = bookWithChapter(store);
  await store.flushStrict();
  assert.equal(localStorage.getItem('mojian:lsFallbackPending'), '1');
  const db = new MemoryIDB();
  await boot(db);
  assert.equal(db.tables.get('entries').get(id).content, '初稿');
  assert.equal(localStorage.getItem('mojian:lsFallbackPending'), null);
  assert.equal(localStorage.getItem('mojian:meta:v2'), null);
  assert.equal((await boot(db)).state.dirty.entries[id], true);
});

test('6 P1-13 media write abort retains inline cover for retry', async () => {
  const db = new MemoryIDB();
  const store = await boot(db);
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const { book } = store.createBook({ title: '封面', cover: { image } });
  db.failWrite = 'media';
  assert.equal(await store.putMediaDataUrl(image), '');
  await store.migrateInlineCoverImages();
  assert.equal(db.aborts, 2);
  assert.equal(db.tables.get('media').size, 0);
  assert.equal(book.cover.image, image);
  db.failWrite = null;
  await store.migrateInlineCoverImages();
  assert.equal(db.tables.get('media').get(book.cover.imageHash).dataUrl, image);
});

test('6 P0-02 corrupted store refuses writes until backup restore', () => withServer(async srv => {
  assert.equal((await srv.api('ping')).storeCorrupted, true);
  await srv.api('sync', { changes: { entries: [{ id: 'no' }] } }, 503);
  assert.equal(fs.readFileSync(srv.file, 'utf8'), '{broken json');
  const name = 'store-recovery.json';
  fs.mkdirSync(path.join(srv.dir, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(srv.dir, 'backups', name), JSON.stringify({
    books: { a: { id: 'a', title: '作品' } }, entries: { x: { id: 'x', bookId: 'a', content: '找回正文' } },
  }));
  await srv.admin('backups/restore', { name });
  assert.equal((await srv.api('ping')).storeCorrupted, false);
  assert.deepEqual((await srv.entries()).map(e => e.content), ['找回正文']);
  assert.equal(JSON.parse(fs.readFileSync(srv.file)).entries.x.content, '找回正文');
}, '{broken json'));

test('6 P2-03 import hourly and per-book daily stats in one transaction', async () => {
  const db = new MemoryIDB();
  const store = await boot(db);
  const hourlyStats = { 10: 42 };
  const bookDailyStats = { '2026-03-01': { a: 51 } };
  store.importBackupObject({ entries: [], hourlyStats, bookDailyStats });
  await store.flushStrict();
  const { state } = await boot(db);
  assert.deepEqual(state.hourlyStats, hourlyStats);
  assert.deepEqual(state.bookDailyStats, bookDailyStats);
});

test('6 P2-04 deletion on A reduces net words even after replay of stale stats', () => withServer(async srv => {
  const store = await boot();
  const sync = engine(store, srv);
  const { id } = bookWithChapter(store, 'A', '');
  store.updateEntry(id, { content: '春夏秋冬' }, { trackWords: true });
  await syncNow(sync);
  const stale = structuredClone(store.state.dailyStats);
  const [day] = Object.keys(stale);
  assert.equal(stale[day].netWords, 4);
  store.updateEntry(id, { content: '春夏' }, { trackWords: true });
  assert.equal(store.state.dailyStats[day].netWords, 2);
  await syncNow(sync);
  assert.equal(store.state.dailyStats[day].netWords, 2);
  const replay = await srv.sync({}, { dailyStats: stale });
  assert.equal(replay.dailyStats[day].netWords, 2);
  await syncNow(sync);
  assert.equal(store.state.dailyStats[day].netWords, 2);
  assert.equal(store.state.dailyStats[day].grossWords, 4);
}));

// 7. HTTP and document validation

test('7 R2-AG-P0-01 local admin requires a token, JSON and same-site requests', () => withServer(async srv => {
  const origin = 'https://evil.com';
  for (const [headers, status] of [[{ Origin: srv.base }, 200], [{ Origin: origin }, 403]]) {
    const res = await srv.request('local-session', undefined, headers);
    assert.equal(res.status, status);
    assert.equal(res.headers.has('access-control-allow-origin'), false);
    assert.equal(Boolean((await res.json()).localToken), status === 200);
  }
  const cases = {
    missingToken: jsonHeaders,
    plain: { ...srv.auth, 'Content-Type': 'text/plain' },
    origin: { ...srv.auth, Origin: origin },
    site: { ...srv.auth, 'Sec-Fetch-Site': 'cross-site' },
  };
  for (const route of ['webdav/config', 'apply-desktop-update', 'desktop-prefs', 'shutdown', 'backups/restore', 'reset-pair']) {
    for (const [label, headers] of Object.entries(cases)) {
      const res = await srv.request(route, {}, headers);
      assert.equal(res.status, 403, route + ' ' + label);
      assert.equal((await res.json()).ok, false);
    }
  }
  const refusal = await srv.admin('apply-desktop-update', {
    url: 'https://mirror.invalid/test.zip', version: '999.0.0', sha256: 'a'.repeat(64),
    allowMirror: true, mirrorHost: 'mirror.invalid',
  }, 400);
  assert.match(refusal.error, /镜像/);
}));

test('7 R2-AG-P2-03 WebDAV config rejects parent segments', () => withServer(async srv => {
  await srv.admin('webdav/config', wdConfig);
  const res = await srv.admin('webdav/config', { remotePath: 'books/../elsewhere.json' }, 400);
  assert.match(res.error, /路径/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(srv.dir, 'config.json'))).webdav.remotePath, 'book.json');
}));

test('7 R2-AG-P0-03 R2-AG-P1-01 malformed HTTP and static paths fail closed', () => withServer(async srv => {
  // Send the literal request target without URL normalization by the fetch client.
  for (const [target, host, status] of [
    ['/', 'bad host / path', 400], ['//[', loopback, 400],
    ['/%E0%A4%A', loopback, 400], ['/..%2Fpublic-sibling%2Findex.html', loopback, 403],
  ]) {
    const socket = net.connect(srv.port, loopback);
    try {
      socket.setTimeout(4000, () => socket.destroy(new Error('HTTP timeout')));
      socket.write('GET ' + target + ' HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n');
      let reply = '';
      for await (const chunk of socket) reply += chunk;
      assert.equal(Number(reply.split(' ')[1]), status, target + ' ' + reply.split('\r\n')[0]);
    } finally {
      socket.destroy();
    }
    assert.equal((await srv.api('ping')).ok, true);
  }
}));

test('7 R2-AG-P1-02 reserved object names cannot become sync records', () => withServer(async srv => {
  for (const id of ['__proto__', 'constructor']) {
    const res = await srv.sync({ entries: [{ id, content: 'invalid', polluted: true }] });
    assert.deepEqual(res.applied.entries, []);
    assert.equal(res.globalSeq, 0);
    assert.equal(({}).polluted, undefined);
  }
  await srv.sync({ entries: [{ id: 'normal', content: 'valid' }] });
  assert.deepEqual((await srv.entries()).map(e => e.id), ['normal']);
}));

test('7 R2-AG-P1-03/04 backup parameter and HTTPS mirror validation', async () => {
  for (const iter of [999999999, 1]) {
    const env = { mojianE2EE: true, salt: 'AA==', iv: 'AA==', ct: 'AA==', iter };
    await assert.rejects(decryptE2eePayload(env, 'test'), /迭代次数/);
  }
  assert.ok(validateHttpsMirrorUrl('https://example.com'));
  for (const url of ['https://github.com@evil.com', 'https://127.0.0.1', 'https://192.168.1.1', 'http://example.com']) {
    assert.ok(!validateHttpsMirrorUrl(url), url);
  }
});

const publicSource = file => fs.readFileSync(path.join(root, 'public', file), 'utf8');
// Reuse the app's actual stored ZIP writer for fixtures without adding an export to production.
const makeZip = vm.runInNewContext(
  publicSource('js/epub.js').replace(/^import .*$/gm, '').replace(/^export /gm, '') + '\nbuildZip',
  { TextEncoder, Uint8Array });

test('7 AG-S2 R2-AG-P1-08 R2-P2-07 DOCX change tracking, numeric entities and bounds', async () => {
  const xml = '<w:document><w:body><w:p><w:moveFrom><w:r><w:t>旧文</w:t></w:r></w:moveFrom>' +
    '<w:moveTo><w:r><w:t>新文&#x110000;&#999999999;结尾</w:t></w:r></w:moveTo></w:p></w:body></w:document>';
  const zip = Buffer.from(makeZip([{ name: 'word/document.xml', data: xml }]));
  const text = await extractDocumentText('ok.docx', zip);
  assert.match(text, /新文.*结尾/);
  assert.doesNotMatch(text, /旧文/);
  const directory = zip.readUInt32LE(zip.length - 6);
  zip.writeUInt32LE(zip.length, directory + 20);
  await assert.rejects(extractDocumentText('truncated.docx', zip), /越界/);
  const doc = Buffer.alloc(512);
  doc.write('d0cf11e0a1b11ae1', 'hex');
  doc.writeUInt16LE(31, 0x1e);
  doc.writeUInt16LE(6, 0x20);
  await assert.rejects(extractDocumentText('header.doc', doc), /sectorShift/);
});

// 8. Rendering, app entry points, mirrors, QR, proofreading, EPUB, service worker and updater
test('8 R2-AG-P0-02 invalid inline image is rejected at all three boundaries', () => withServer(async srv => {
  const image = 'data:image/jpeg;base64," onerror="alert(1)';
  const book = { title: '封面', cover: { image } };
  assert.ok(!resolveBookCover(book).image);
  assert.doesNotMatch(renderBookCoverInnerHtml(book), /onerror|alert\(1\)/);
  const store = await boot();
  assert.equal(await store.putMediaDataUrl(image), '');
  const hash = createHash('sha256').update(image).digest('hex');
  const route = 'media/' + hash;
  assert.match((await srv.api(route, { dataUrl: image }, 400)).error, /图片/);
  await srv.api(route, undefined, 404);
}));

test('8 P1-10 P1-11 mirror preserves surviving TXT and separates same-title books', () => withServer(async srv => {
  const books = ['a', 'b'].map(id => ({ id, title: '同名书' }));
  const entries = ['first', 'second', 'other'].map((id, order) => ({
    id, bookId: order === 2 ? 'b' : 'a', title: '同名章', content: id, kind: 'chapter', order,
  }));
  const res = await srv.sync({ books, entries });
  async function check(ids) {
    await srv.api('mirror', {});
    const map = JSON.parse(fs.readFileSync(path.join(srv.dir, 'mirror_map.json')));
    assert.deepEqual(Object.keys(map).sort(), [...ids].sort());
    const paths = ids.map(id => map[id].relPath);
    assert.equal(new Set(paths).size, ids.length);
    assert.notEqual(map.second.relPath.split(path.sep)[0], map.other.relPath.split(path.sep)[0]);
    for (const id of ids) {
      assert.match(map[id].relPath, /\.txt$/);
      assert.equal(fs.readFileSync(path.join(srv.dir, '作品文件', map[id].relPath), 'utf8'), '同名章\n\n' + id);
    }
  }
  await check(['first', 'second', 'other']);
  await srv.sync({ entries: [{ ...entries[0], deletedAt: Date.now(), baseSeq: res.applied.entries[0].serverSeq }] });
  await check(['second', 'other']);
}));

test('8 P2-12 R2-OPT-01 Chinese repeats and library integrity diagnostics', () => {
  const { issues } = proofreadChapter('他的的背影，走了了，看着着，慢慢地走');
  const repeats = issues.filter(x => x.type === 'repeat').map(x => x.match);
  assert.deepEqual(repeats, ['的的', '了了', '着着']);
  const chapter = { bookId: 'a', kind: 'chapter', volumeId: 'v', order: 1, content: '正文' };
  const state = {
    books: { a: { id: 'a' }, b: { id: 'b' } },
    volumes: { v: { id: 'v', bookId: 'a', kind: 'chapter' } },
    entries: { x: { ...chapter, id: 'x' } },
  };
  assert.ok(verifyLibraryIntegrity(state).ok);
  Object.assign(state.entries, {
    y: { ...chapter, id: 'y', boundOutlineId: 'missing', conflictOf: 'gone' },
    z: { ...chapter, id: 'z', bookId: 'b' },
    w: { ...chapter, id: 'w', kind: 'outline' },
  });
  const result = verifyLibraryIntegrity(state);
  assert.equal(result.ok, false);
  for (const issue of ['volumeBookMismatch', 'volumeKindMismatch', 'missingOutline', 'missingConflictParent', 'duplicateEntryOrder']) {
    assert.equal(result.details[issue], 1, issue);
  }
});

test('8 AG-B1 EPUB stores the WebP cover and declares its correct media type', () => {
  const data = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==';
  const image = 'data:image/webp;base64,' + data;
  const zip = Buffer.from(buildEpubBytes({ title: '书', cover: { image } }, []));
  const files = new Map();
  let pos = zip.readUInt32LE(zip.length - 6);
  while (zip.readUInt32LE(pos) === 0x02014b50) {
    const size = zip.readUInt32LE(pos + 20);
    const len = zip.readUInt16LE(pos + 28);
    const name = zip.toString('utf8', pos + 46, pos + 46 + len);
    const offset = zip.readUInt32LE(pos + 42);
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    files.set(name, zip.subarray(start, start + size));
    pos += 46 + len + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  assert.deepEqual(files.get('OEBPS/cover.webp'), Buffer.from(data, 'base64'));
  assert.match(files.get('OEBPS/content.opf').toString(), /href="cover\.webp" media-type="image\/webp"/);
});

test('8 R2-AG-P2-01 SW bypasses pair URLs and only serves the shell for navigation', async () => {
  const origin = 'https://app.invalid';
  const listeners = {};
  const matches = [];
  const shell = new Response('shell');
  let fetches = 0;
  vm.runInNewContext(publicSource('sw.js'), {
    self: { location: { origin }, addEventListener: (type, fn) => { listeners[type] = fn; } },
    URL, Response,
    fetch: async () => { fetches++; throw new Error('offline'); },
    caches: { match: async key => { matches.push(key); return key === '/index.html' ? shell : undefined; } },
  });
  function dispatch(route, mode) {
    let response;
    listeners.fetch({ request: { method: 'GET', url: origin + route, mode },
      respondWith: promise => { response = promise; } });
    return response;
  }
  assert.equal(dispatch('/?pair=fixture', 'navigate'), undefined);
  assert.equal(fetches, 0);
  assert.equal(matches.length, 0);
  assert.equal((await dispatch('/js/app.js', 'cors')).status, 503);
  assert.ok(!matches.includes('/index.html'));
  assert.equal(await dispatch('/book', 'navigate'), shell);
});

// Application event harness

// Execute app.js (including bootstrap and real event registration) with only its
// platform, imported views and transport replaced. No browser or live user profile.
async function appHarness() {
  const noop = () => {};
  const events = new Map();
  const elements = new Map();
  const dialogs = [];
  const prompts = [];
  const opened = [];
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      dataset: {}, style: {}, classList: { remove: noop, add: noop, toggle: noop },
      setAttribute: noop, focus: noop,
      addEventListener(type, handler) {
        const key = selector + ':' + type;
        if (!events.has(key)) events.set(key, []);
        events.get(key).push(handler);
      },
    });
    return elements.get(selector);
  }
  async function fire(selector, event = {}) {
    const handlers = events.get(selector + ':click');
    assert.ok(handlers?.length, selector);
    for (const handler of handlers) await handler(event);
  }
  const store = await boot();
  const { id, bookId } = bookWithChapter(store, '上锁作品');
  store.updateBook(bookId, { locked: true });
  store.state.lastEntryId = id;
  store.updateSettings({ appLockHash: 'fixture' });
  await store.flushStrict();
  const editor = { stopTtsRead: noop, loadEditorEntry: key => opened.push(key) };
  const ctx = vm.createContext({
    URL, performance, navigator: {}, document: element('document'),
    HTMLDialogElement: { prototype: { closedBy: '' } }, HTMLElement: { prototype: { popover: '' } },
    location: new URL('https://app.invalid/?open=latest'), history: { replaceState: noop },
    addEventListener: noop, matchMedia: () => ({ matches: false }), setTimeout: noop, clearTimeout: noop,
    $: element, $$: selector => selector === 'dialog[open]' ? dialogs.filter(d => d.open) : [],
    LocalStore: class { constructor() { return Object.assign(store, { init: noop }); } },
    SyncEngine: class { checkUrlPairing() {} ping() { return { ok: true, authed: false }; } },
    createEditorController: () => editor, createToaster: () => noop, createUndoController,
    renderSidebarTreeMod: noop, renderShelfMod: noop, applySettingsMod: noop, syncStatusCode: noop,
    isDesktop: () => false, openModal: opts => prompts.push(opts.title),
    openBookDialogMod: (_, key) => opened.push(key),
  });
  ctx.window = ctx;
  const source = publicSource('js/app.js').replace(/^import\s+[\s\S]*?;\s*$/gm, '');
  await vm.runInContext(source, ctx, { filename: 'app.js' });
  const app = vm.runInContext('({ ui, showBootLockState, drainPendingAfterUnlock })', ctx);
  return { ...app, ctx, id, bookId, prompts, opened, dialogs, element, editor, fire };
}

test('8 R2-AG-P0-04 R2-AG-P1-06 boot relock, latest, deep link and edit-book click', async () => {
  const app = await appHarness();
  const { ui, bookId, dialogs, prompts, opened } = app;
  assert.equal(ui.pendingLatest, true);
  ui.unlocked = true;
  ui.unlockedBooks.add(bookId);
  for (let i = 0; i < 2; i++) dialogs.push({ open: true, close() { this.open = false; } });
  app.showBootLockState();
  assert.ok(dialogs.every(d => !d.open));
  assert.equal(app.element('#app').inert, true);
  assert.equal(ui.unlocked, false);
  assert.equal(ui.unlockedBooks.size, 0);
  ui.unlocked = true;
  const deepLink = () => app.ctx.__mojianDeepLink('mojian://open?action=continue');
  const edit = () => app.fire('document', { target: {
    closest: selector => selector === '[data-edit-book]' ? { dataset: { editBook: bookId } } : null,
  } });
  for (const action of [app.drainPendingAfterUnlock, deepLink, edit]) {
    await action();
    assert.deepEqual(opened, []);
    assert.equal(ui.view, 'shelf');
    assert.equal(prompts.length, 1);
    assert.match(prompts.pop(), /上锁作品/);
  }
  ui.unlockedBooks.add(bookId);
  await edit();
  await deepLink();
  assert.deepEqual(opened, [bookId, app.id]);
});

test('5 R2-P1-02 replace ignores stale ranges and refreshes replace-all offsets', async () => {
  const { element, fire, ui, editor } = await appHarness();
  const ta = element('#editorTextarea');
  element('#findInput').value = '甲';
  element('#replaceInput').value = '乙乙';
  ta.value = '前甲后甲';
  ui.findMatches = [[0, 1]];
  let refreshes = 0, commits = 0;
  editor.runChapterFind = () => { refreshes++; ui.findMatches = [[1, 2], [3, 4]]; };
  editor.commitEditorChange = () => { commits++; };
  await fire('#replaceOneBtn');
  assert.equal(ta.value, '前甲后甲');
  assert.equal(commits, 0);
  ui.findMatches = [[0, 1]];
  await fire('#replaceAllBtn');
  assert.equal(ta.value, '前乙乙后乙乙');
  assert.equal(commits, 1);
  assert.equal(refreshes, 2);
});

// Independent level-M byte-mode QR reader

// Read format/version bits from modules, classify reserved rectangles by geometry,
// de-interleave blocks, then check every Reed-Solomon syndrome before decoding.
function decodeQr(matrix) {
  const n = matrix.length;
  const v = (n - 17) / 4;
  assert.ok(matrix.every(row => row.length === n && row.every(x => x === 0 || x === 1)));
  const formatM = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];
  const range = len => Array.from({ length: len }, (_, i) => i);
  const number = bits => bits.reduce((value, b) => value * 2 + b, 0);
  const top = number([0, 1, 2, 3, 4, 5, 7, 8].map(x => matrix[8][x])
    .concat([7, 5, 4, 3, 2, 1, 0].map(y => matrix[y][8])));
  assert.equal(top, number(range(7).map(i => matrix[n - 1 - i][8]).concat([...matrix[8].slice(-8)])));
  const mask = formatM.indexOf(top);
  assert.ok(mask >= 0);
  assert.equal(matrix[n - 8][8], 1);
  if (v >= 7) {
    for (const transpose of [true, false]) {
      const bits = range(18).map(i => {
        const a = n - 11 + i % 3, b = Math.floor(i / 3);
        return transpose ? matrix[a][b] : matrix[b][a];
      });
      assert.equal(number(bits.reverse()), v === 7 ? 0x07c94 : 0x085bc);
    }
  }
  const centers = v === 1 ? [] : v < 7 ? [6, n - 7] : [6, (n - 1) / 2, n - 7];
  const nearCenter = x => centers.some(c => Math.abs(x - c) <= 2);
  const bits = [];
  for (let pair = 0; pair < (n - 1) / 2; pair++) {
    let right = n - 1 - 2 * pair;
    if (right <= 6) right--;
    for (let step = 0; step < n; step++) {
      const y = pair % 2 ? step : n - 1 - step;
      for (const x of [right, right - 1]) {
        if (x === 6 || y === 6 || (x < 9 && y < 9) ||
            (x < 9 && y >= n - 8) || (y < 9 && x >= n - 8)) continue;
        if (v >= 7 && ((x < 6 && y >= n - 11) || (y < 6 && x >= n - 11))) continue;
        const finderCorner = (x < 9 && y >= n - 9) || (y < 9 && x >= n - 9);
        if (!finderCorner && nearCenter(x) && nearCenter(y)) continue;
        const p = x * y;
        const condition = [(x + y) % 2, y % 2, x % 3, (x + y) % 3,
          (Math.floor(y / 2) + Math.floor(x / 3)) % 2, p % 6, (p % 2 + p % 3) % 2,
          (x + y + p % 3) % 2][mask];
        bits.push(matrix[y][x] ^ Number(condition === 0));
      }
    }
  }
  assert.equal(bits.length, [0, 208, 359, 567, 807, 1079, 1383, 1568, 1936][v]);
  const bytes = range(Math.floor(bits.length / 8)).map(i => number(bits.slice(i * 8, i * 8 + 8)));
  assert.ok(bits.slice(bytes.length * 8).every(b => b === 0));
  const lengths = [[], [16], [28], [44], [32, 32], [43, 43], [27, 27, 27, 27],
    [31, 31, 31, 31], [38, 38, 39, 39]][v];
  const blocks = lengths.map(() => []);
  let cursor = 0;
  for (let i = 0; i < Math.max(...lengths); i++) {
    blocks.forEach((block, j) => { if (i < lengths[j]) block.push(bytes[cursor++]); });
  }
  const data = blocks.flat();
  const parity = (bytes.length - cursor) / blocks.length;
  while (cursor < bytes.length) for (const block of blocks) block.push(bytes[cursor++]);
  const double = x => (x << 1) ^ (x & 128 ? 0x11d : 0);
  for (const block of blocks) {
    for (let power = 0; power < parity; power++) {
      let value = 0;
      for (const byte of block) {
        for (let i = 0; i < power; i++) value = double(value);
        value ^= byte;
      }
      assert.equal(value, 0, 'QR syndrome V' + v + ' root ' + power);
    }
  }
  assert.equal(data[0] >> 4, 4);
  const count = ((data[0] & 15) << 4) | (data[1] >> 4);
  assert.ok(count <= data.length - 2);
  return Buffer.from(range(count).map(i => (data[i + 1] << 4) | (data[i + 2] >> 4)));
}

test('8 R2-P2-08 decode QR V1..V8 including every length from 110 to 152 bytes', () => {
  const capacity = [14, 26, 42, 62, 84, 106, 122, 152];
  for (let length = 1; length <= 152; length++) {
    const text = (length >= 6 ? '墨笺' : '') + 'Ab3+'.repeat(38).slice(0, length >= 6 ? length - 6 : length);
    const code = encodeQrMatrix(text);
    const version = capacity.findIndex(max => max >= length) + 1;
    assert.equal(code.version, version);
    assert.equal(code.matrix.length, 17 + version * 4);
    assert.deepEqual(decodeQr(code.matrix), Buffer.from(text), 'payload length ' + length);
  }
});

// Windows updater

for (const [scenario, expected] of [
  ['AG-S3 Zip Slip', /Zip Slip/],
  ['P2-11 missing required file', /缺少必要文件：server\.mjs/],
  ['R2-P1-15 failed health check', /健康检查失败/],
]) {
  test('8 updater ' + scenario, { skip: process.platform !== 'win32' }, () => temporary('update', async dir => {
    const target = path.join(dir, 'install');
    const archive = path.join(dir, 'update.zip');
    const log = path.join(dir, 'update.log');
    const original = {
      'package.json': '{"version":"1.0.0"}',
      'public/index.html': 'old shell',
      'server.mjs': 'old server',
    };
    for (const [name, data] of Object.entries(original)) {
      const file = path.join(target, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
    const update = {
      'package.json': '{"version":"999.0.0"}',
      'public/index.html': 'new shell',
      'desktop/new.txt': 'new directory',
      'README.md': 'new top-level file',
      'server.mjs': 'new server',
    };
    if (scenario.startsWith('AG-S3')) update['../evil.txt'] = 'fixture';
    if (scenario.startsWith('P2-11')) delete update['server.mjs'];
    fs.writeFileSync(archive, makeZip(Object.entries(update).map(([name, data]) => ({ name, data }))));

    // Own the target port so the updater cannot shut down a real desktop session.
    const probes = [];
    const offline = http.createServer((req, res) => {
      if (req.url === '/api/ping') probes.push(Object.entries(update).every(([name, data]) => {
        const file = path.join(target, name);
        return fs.existsSync(file) && fs.readFileSync(file, 'utf8') === data;
      }));
      res.writeHead(503).end();
    });
    const port = await listen(offline);
    try {
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, '更新桌面端.ps1'),
        '-ZipPath', archive, '-TargetRoot', target, '-NoPopup', '-NoRestart', '-LogPath', log,
        '-Port', String(port), '-VerifyHealth', '-HealthTimeoutSec', '3',
      ], {
        cwd: dir, windowsHide: true, stdio: 'ignore', timeout: 30000,
        env: { ...process.env, TEMP: dir, TMP: dir, MOJIAN_DATA_DIR: dir },
      });
      const [code, signal] = await once(child, 'close');
      assert.equal(signal, null);
      const output = fs.readFileSync(log, 'utf8');
      assert.equal(code, 1, output);
      assert.match(output, expected);
      assert.ok(!fs.existsSync(path.join(dir, 'evil.txt')));
      if (scenario.startsWith('R2-P1-15')) {
        assert.ok(probes.includes(true), 'new files must be present during the failed health check');
        assert.match(output, /已回滚到 v1\.0\.0/);
      } else {
        assert.deepEqual(probes, []);
        assert.doesNotMatch(output, /\[4\/6\]|\[5\/6\]/);
      }
      for (const [name, data] of Object.entries(original)) {
        assert.equal(fs.readFileSync(path.join(target, name), 'utf8'), data, name);
      }
      assert.deepEqual(fs.readdirSync(target).sort(), ['package.json', 'public', 'server.mjs']);
      assert.deepEqual(fs.readdirSync(path.join(target, 'public')), ['index.html']);
    } finally {
      offline.closeAllConnections?.();
      await new Promise(resolve => offline.close(resolve));
    }
  }));
}

// 9. Independent Audit Corner-Case Regressions (Wave 7A)

test('9 WebDAV book purge detaches conflict/rescued draft instead of erasing it', () => {
  const store = new LocalStore();
  const { book, firstVolId } = store.createBook({ title: '云删书测试' });
  const ch = store.createEntry({ bookId: book.id, volumeId: firstVolId, title: '未同步本地章', content: '珍贵本地手稿正文' });
  const remotePurge = {
    books: [{ id: book.id, purged: true, deletedAt: Date.now() + 5000, updatedAt: Date.now() + 5000 }],
    volumes: [{ id: firstVolId, purged: true, deletedAt: Date.now() + 5000, updatedAt: Date.now() + 5000 }],
    entries: [{ id: ch.id, purged: true, deletedAt: Date.now() + 5000, updatedAt: Date.now() + 5000 }],
  };
  const res = store.importBackupObject(remotePurge, { webdavMode: true });
  assert.ok(res.conflicts >= 1, 'must rescue local draft before cascading book purge');
  assert.equal(store.state.books[book.id].purged, true);
  assert.equal(store.state.entries[ch.id].purged, true);
  const rescued = Object.values(store.state.entries).find(e => !e.purged && !e.deletedAt && e.content === '珍贵本地手稿正文');
  assert.ok(rescued, 'rescued copy must survive book purge cascade');
  assert.equal(rescued.bookId, null, 'rescued copy must be detached from purged book');
});

test('9 WebDAV unchanged cloud causes zero spurious conflict; target switch preserves older remote', () => {
  const store = new LocalStore();
  const { book, firstVolId } = store.createBook({ title: '三方云基线' });
  const ch = store.createEntry({ bookId: book.id, volumeId: firstVolId, title: '第一章', content: '共同初稿' });
  store.markWebdavSynced();
  // Local-only edit while cloud still has '共同初稿' -> ZERO spurious conflict!
  store.updateEntry(ch.id, { content: '本机独有新稿' });
  const rUnchanged = store.importBackupObject({
    books: [{ ...store.state.books[book.id] }],
    volumes: [{ ...store.state.volumes[firstVolId] }],
    entries: [{ ...store.state.entries[ch.id], content: '共同初稿', updatedAt: ch.updatedAt - 1000 }],
  }, { webdavMode: true });
  assert.equal(rUnchanged.conflicts, 0, 'unchanged cloud matching webdavBase must not spawn spurious conflict');
  assert.equal(store.state.entries[ch.id].content, '本机独有新稿');

  // Switching WebDAV target resets webdavBase -> older independent remote draft MUST be preserved!
  store.resetWebdavBase();
  const rSwitched = store.importBackupObject({
    books: [{ ...store.state.books[book.id] }],
    volumes: [{ ...store.state.volumes[firstVolId] }],
    entries: [{ ...store.state.entries[ch.id], content: '另一云盘的旧独立草稿', updatedAt: ch.updatedAt - 5000 }],
  }, { webdavMode: true });
  assert.equal(rSwitched.conflicts, 1, 'un-baselined older remote draft on new target must be preserved');
  assert.ok(Object.values(store.state.entries).some(e => !e.purged && e.content === '另一云盘的旧独立草稿'));
});

test('9 sync ACK fingerprint protects concurrent same-rev edit from being cleared', async () => {
  const store = new LocalStore();
  const { book, firstVolId } = store.createBook({ title: '指纹保护' });
  const ch = store.createEntry({ bookId: book.id, volumeId: firstVolId, title: '第一章', content: '窗口B发送版' });
  const sync = new SyncEngine(store, () => {});
  const { sent } = sync._buildBatch(new Map());
  // Simulate Window A updating the same entry with the SAME rev while ACK is in flight
  store.state.entries[ch.id] = { ...store.state.entries[ch.id], content: '窗口A同rev新改动' };
  const run = { pushedIds: new Set(), pulledIds: new Set(), skippedDirtyPull: new Set(), remoteEntries: {}, conflicts: new Map(), rescuedEntries: [], backupInvalidated: false };
  await sync._mergeBatch({
    applied: { entries: [{ id: ch.id, serverSeq: 5, rev: ch.rev, accepted: true, entity: { ...ch, serverSeq: 5 } }] },
    pulled: { entries: [{ ...ch, serverSeq: 5 }] },
  }, sent, run);
  assert.equal(store.state.entries[ch.id].content, '窗口A同rev新改动', 'different content with same rev must not be overwritten by ACK');
  assert.equal(store.state.dirty.entries[ch.id], true, 'dirty flag must remain set for concurrent edit');
});

test('9 restoreBookSnapshot aborts if edited during async safety snapshot and reports flush failure', async () => {
  const idb = new MemoryIDB();
  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = idb;
  try {
    const store = new LocalStore();
    stores.push(store);
    await store.init();
    const { book, firstVolId } = store.createBook({ title: '回滚防丢' });
    const ch = store.createEntry({ bookId: book.id, volumeId: firstVolId, title: '第一章', content: '初稿' });
    await store.flush();
    const snap = await store.saveBookSnapshot(book.id, '初始快照');
    store.updateEntry(ch.id, { content: '二稿' });
    await store.flush();

    // Inject an edit happening DURING saveBookSnapshot('回滚前自动留档')
    const origSave = store.saveBookSnapshot.bind(store);
    store.saveBookSnapshot = async (...args) => {
      const r = await origSave(...args);
      store.updateEntry(ch.id, { content: '留档期间刚写的三稿' });
      return r;
    };
    const aborted = await store.restoreBookSnapshot(snap.id);
    assert.equal(aborted.ok, false);
    assert.equal(aborted.aborted, true);
    assert.equal(store.state.entries[ch.id].content, '留档期间刚写的三稿', 'concurrent edit during snapshot must survive');

    // Now simulate QuotaExceededError during restore flush -> must report ok: false
    store.saveBookSnapshot = origSave;
    await store.flush();
    idb.failWrite = 'entries';
    const failedFlush = await store.restoreBookSnapshot(snap.id);
    assert.equal(failedFlush.ok, false);
    assert.equal(failedFlush.flushFailed, true);
    idb.failWrite = null;
  } finally {
    globalThis.indexedDB = prevIdb;
  }
});

test('9 dailyStats legacy + byDevice merge never double-counts existing device stats', () => {
  const store = new LocalStore();
  const today = new Date().toISOString().slice(0, 10);
  store.state.dailyStats[today] = {
    words: 8, netWords: 8, grossWords: 8, goal: 2000, updatedAt: 1000,
    byDevice: { other: { net: 8, added: 8, deleted: 0, rev: 1, updatedAt: 1000 } },
  };
  store.mergeDailyStats({
    [today]: {
      words: 17, netWords: 17, grossWords: 18, goal: 2000, updatedAt: 2000,
      byDevice: {
        legacy: { net: 18, added: 18, deleted: 0, rev: 0, updatedAt: 1000 },
        local: { net: -1, added: 0, deleted: 1, rev: 1, updatedAt: 2000 },
      },
    },
  });
  assert.equal(store.state.dailyStats[today].netWords, 17, 'must subtract already-counted non-legacy devices from legacy bucket');
  assert.equal(store.state.dailyStats[today].words, 17);
});
