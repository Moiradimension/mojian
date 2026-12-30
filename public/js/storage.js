// Split IndexedDB v4 storage for 墨笺 v2.1 (books, volumes, entries, beams, snapshots, fonts, media)
// Losslessly migrates legacy v1/v2 records & content-addresses cover images via SHA-256 media store.
import { uid, countNovelWords, dateKey, detectDeviceLabel, sha256Hex } from './utils.js';
import { recordDiag } from './diag.js';

const DB_NAME = 'mojian-db';
const DB_VERSION = 4;
const STORE_DIRTY = 'dirty';
const VALID_COVER_DATA_URL_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i;

const STORE_KV = 'kv';
const STORE_BOOKS = 'books';
const STORE_VOLUMES = 'volumes';
const STORE_ENTRIES = 'entries';
const STORE_BEAMS = 'beams';
const STORE_SNAPSHOTS = 'snapshots';
const STORE_FONTS = 'fonts';
const STORE_MEDIA = 'media';

const ENTITY_STORES = {
  books: STORE_BOOKS,
  volumes: STORE_VOLUMES,
  entries: STORE_ENTRIES,
  beams: STORE_BEAMS,
};

const COLLECTIONS = Object.keys(ENTITY_STORES);
const emptyDirty = () => ({ books: {}, volumes: {}, entries: {}, beams: {} });
const emptyTargets = () => ({ local: {}, lan: {}, webdav: {}, saf: {} });
const cloneData = (value) => typeof structuredClone === 'function'
  ? structuredClone(value) : JSON.parse(JSON.stringify(value));

// Synchronous fingerprints for comparing drafts during synchronous imports.
function draftHash(value) {
  const text = String(value || '');
  let a = 2166136261, b = 5381;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b, 33) ^ c;
  }
  return `${text.length}:${a >>> 0}:${b >>> 0}`;
}

const DEFAULT_SETTINGS = {
  paper: 'pure',          // warm ivory default ('pure') + 14 tinted/dark themes
  uiMode: 'hybrid',       // 'hybrid' (看用A · 写用B) | 'journal' (A) | 'native' (B)
  fontFamily: 'sans',     // sans | serif | kai | custom:<fontId>
  fontSizeRem: 1.0625,
  lineHeight: 1.9,
  paraSpacing: false,
  autoIndent: true,
  typewriterMode: false,
  paraFocus: false,
  keepScreenOn: false,    // Android FLAG_KEEP_SCREEN_ON while writing
  showPunctBar: true,
  punctPreset: 'cn',      // cn (“”) | corner (「」)
  focusWidth: 'normal',   // narrow | normal | wide
  refPaneWidth: 320,
  dailyGoal: 2000,
  showChapterTarget: true,
  chapterTargetMin: 2000,
  chapterTargetMax: 4000,
  defaultAuthor: '',
  customPunct: [],        // user-added punctuation items
  quickWords: [],         // user-added quick-insert character names / terms
  updateMirrorUrl: '',    // optional HTTPS mirror prefix for mainland China
  autoSync: true,
  haptics: true,
  milestoneToast: true,
  searchHistory: [],
  ignoreWords: [],
  demoSeeded: false,
  autoCheckUpdate: true,
  lastUpdateCheckAt: 0,
  skippedUpdateVersion: '',
  appLockHash: '',        // PBKDF2-SHA256 hash when App Lock enabled
  useBiometric: false,    // Native Android BiometricPrompt unlock
  lockFailCount: 0,
  lockCooldownUntil: 0,
  safAutoBackup: true,    // Auto mirror to SAF local folder after edits
  safLastBackupAt: null,
  heatmapMode: '35',      // '35' | '365'
  exportPlatform: 'general',
  deviceName: '',
  deviceId: '',
  syncToken: '',
  syncServerUrl: '',
  webdavLocal: {          // Direct APK WebDAV (zero PC needed!)
    url: '',
    username: '',
    password: '',
    remotePath: 'mojian/mojian-sync.json',
    e2eeKey: '',          // Optional client-side AES-256-GCM passphrase
    autoBackup: false,
    lastSyncAt: null,
    lastEtag: '',
  },
};

export const STATUS_LABELS = {
  draft: '草稿',
  wip: '写作中',
  done: '已完成',
};

export const KIND_LABELS = {
  chapter: '正文',
  outline: '大纲',
  character: '人物',
  world: '设定',
  idea: '断片',
};

export const CLUE_LABELS = {
  planted: '已埋',
  resolved: '已回收',
  pending: '待构思',
};

function openDb() {
  return new Promise((resolve) => {
    let req;
    try {
      const factory = globalThis.indexedDB || globalThis.window?.indexedDB;
      if (!factory) return resolve(null);
      req = factory.open(DB_NAME, DB_VERSION);
    } catch { return resolve(null); }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) db.createObjectStore(STORE_KV);
      if (!db.objectStoreNames.contains(STORE_DIRTY)) db.createObjectStore(STORE_DIRTY, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(STORE_BOOKS)) db.createObjectStore(STORE_BOOKS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_VOLUMES)) db.createObjectStore(STORE_VOLUMES, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_ENTRIES)) db.createObjectStore(STORE_ENTRIES, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_BEAMS)) db.createObjectStore(STORE_BEAMS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
        const s = db.createObjectStore(STORE_SNAPSHOTS, { keyPath: 'id' });
        s.createIndex('entryId', 'entryId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_FONTS)) db.createObjectStore(STORE_FONTS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_MEDIA)) db.createObjectStore(STORE_MEDIA, { keyPath: 'hash' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

function idbRead(db, storeName, request, missing) {
  if (!db) return Promise.resolve(missing);
  return new Promise((resolve, reject) => {
    let settled = false;
    const tx = db.transaction(storeName, 'readonly');
    const req = request(tx.objectStore(storeName));
    const fail = (event) => {
      if (settled) return;
      settled = true;
      reject(event?.target?.error || tx.error || new Error('IndexedDB 读取失败'));
    };
    req.onsuccess = () => {
      if (settled) return;
      settled = true;
      resolve(req.result ?? missing);
    };
    req.onerror = (event) => fail(event || { target: req });
    tx.onerror = tx.onabort = fail;
  });
}

function idbGet(db, storeName, key) {
  return idbRead(db, storeName, (store) => store.get(key), undefined);
}

function idbGetAll(db, storeName) {
  return idbRead(db, storeName, (store) => store.getAll(), []);
}

function idbGetByIndex(db, storeName, indexName, val) {
  return idbRead(db, storeName, (store) => store.index(indexName).getAll(val), []);
}

function idbPut(db, storeName, value, key) {
  return new Promise((resolve, reject) => {
    if (!db) return resolve();
    const tx = db.transaction(storeName, 'readwrite');
    const s = tx.objectStore(storeName);
    if (key !== undefined) s.put(value, key); else s.put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = (event) => reject(event?.target?.error || tx.error || new Error('IndexedDB 写入失败'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止（可能存储空间不足）'));
  });
}

function idbDelete(db, storeName, key) {
  return new Promise((resolve) => {
    if (!db) return resolve();
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}

// Synchronous global media resolver so pure cover renderers stay sync without breaking existing APIs
const globalMediaMap = new Map();
export function resolveMediaDataUrl(hash) {
  if (!hash || typeof hash !== 'string') return '';
  return globalMediaMap.get(hash) || '';
}

export class LocalStore {
  constructor() {
    this.db = null;
    this.saveTimer = null;
    this._maxWaitTimer = null;
    this._flushInFlight = null;
    this._activeBatch = null;
    this.lastFlushError = null;
    this.lastFlushedAt = null;
    this.storageReadError = null;
    this.isReadOnlyRecovery = false;
    this.onStorageError = null;
    this.windowId = uid('win');
    this.onExternalUpdate = null;
    this._channel = null;
    this._snapshotVersions = new WeakMap();
    this.pendingDirtyAdds = new Map();
    this.pendingDirtyDeletes = new Set();
    this.dirtyFields = emptyDirty();
    this.mediaMap = new Map(); // hash -> dataUrl
    this.pendingWrites = {
      books: new Set(),
      volumes: new Set(),
      entries: new Set(),
      beams: new Set(),
      meta: false,
    };
    this.pendingDeletes = {
      books: new Set(),
      volumes: new Set(),
      entries: new Set(),
      beams: new Set(),
    };
    this.state = {
      books: {},
      volumes: {},
      entries: {},
      beams: {},
      dailyStats: {},
      hourlyStats: {},     // { "0".."23": net positive words written in that hour }
      bookDailyStats: {},  // { "YYYY-MM-DD": { [bookId]: net delta } }
      dirty: emptyDirty(),
      webdavBase: {},
      webdavDirtyVersion: 0,
      webdavLastPushedVersion: 0,
      backupTargets: emptyTargets(),
      lastPullSeq: 0,
      lastServerStoreId: '',
      lastSyncAt: null,
      lastBackupAt: null,
      lastBookId: null,
      lastEntryId: null,
      customFonts: [], // metadata list [{ id, name, size }]
      settings: { ...DEFAULT_SETTINGS, webdavLocal: { ...DEFAULT_SETTINGS.webdavLocal } },
    };
  }

  _loadMeta(meta) {
    for (const key of ['dailyStats', 'hourlyStats', 'bookDailyStats', 'webdavBase',
      'webdavDirtyVersion', 'webdavLastPushedVersion', 'lastPullSeq', 'lastServerStoreId',
      'lastSyncAt', 'lastBackupAt', 'lastBookId', 'lastEntryId', 'customFonts']) {
      if (meta[key] !== undefined) this.state[key] = meta[key];
    }
    this.state.backupTargets = { ...emptyTargets(), ...meta.backupTargets };
    this.state.settings = {
      ...DEFAULT_SETTINGS, ...meta.settings,
      webdavLocal: { ...DEFAULT_SETTINGS.webdavLocal, ...meta.settings?.webdavLocal },
    };
  }

  _readFailed(error) {
    this.storageReadError = error;
    this.isReadOnlyRecovery = true;
    this._cancelSaveTimers();
    recordDiag('error', 'storage', '本地数据读取失败，已进入只读恢复模式', error?.message || '');
  }

  async retryInit() {
    if (!this.isReadOnlyRecovery) return;
    this._channel?.close();
    this.db?.close?.();
    const fresh = new LocalStore();
    Object.assign(this, fresh, { onStorageError: this.onStorageError, onExternalUpdate: this.onExternalUpdate });
    return this.init();
  }

  async init() {
    this.db = await openDb();
    if (!this.db) {
      try {
        const raw = globalThis.localStorage?.getItem('mojian:meta:v2');
        if (raw) {
          const saved = JSON.parse(raw);
          this._loadMeta(saved);
          for (const col of COLLECTIONS) this.state[col] = saved[col] || {};
          this.state.dirty = { ...emptyDirty(), ...saved.dirty };
          this.dirtyFields = { ...emptyDirty(), ...saved.dirtyFields };
        }
      } catch (err) { return this._readFailed(err); }
      this.ensureDefaults();
      await this.hydrateSecretsFromKeystore();
      return;
    }

    const hasDirtyStore = this.db.objectStoreNames.contains(STORE_DIRTY);
    let meta, legacy, rows, dirtyRows;
    try {
      [meta, rows, dirtyRows] = await Promise.all([
        idbGet(this.db, STORE_KV, 'meta-v2'),
        Promise.all(COLLECTIONS.map((col) => idbGetAll(this.db, ENTITY_STORES[col]))),
        hasDirtyStore ? idbGetAll(this.db, STORE_DIRTY) : [],
      ]);
      if (!meta) legacy = await idbGet(this.db, STORE_KV, 'state');
    } catch (err) { return this._readFailed(err); }

    const saved = meta || legacy || {};
    this._loadMeta(saved);
    this.state.dirty = { ...emptyDirty(), ...saved.dirty };
    for (const [index, col] of COLLECTIONS.entries()) {
      if (legacy) {
        this.state[col] = legacy[col] || {};
        for (const id of Object.keys(this.state[col])) this.pendingWrites[col].add(id);
      }
      for (const row of rows[index]) this.state[col][row.id] = row;
      if (hasDirtyStore || legacy) {
        for (const id of Object.keys(this.state.dirty[col])) this._queueDirtyAdd(col, id);
      }
    }
    for (const row of dirtyRows) {
      if (!COLLECTIONS.includes(row.col)) continue;
      this.state.dirty[row.col][row.id] = true;
      if (row.changedFields) this.dirtyFields[row.col][row.id] = row.changedFields;
      this.pendingDirtyAdds.delete(row.key);
    }
    this._deleteLegacy = Boolean(legacy);
    const migrating = Boolean(legacy || (hasDirtyStore && saved.dirty));
    if (migrating) this.pendingWrites.meta = true;
    this._listenForUpdates();
    this.ensureDefaults();
    const hydration = await this.hydrateSecretsFromKeystore();
    if (migrating) {
      const res = hydration ?? await this.flush();
      if (!res.ok) return;
    }

    try {
      if (globalThis.localStorage?.getItem('mojian:lsFallbackPending') === '1') {
        const raw = localStorage.getItem('mojian:meta:v2');
        if (raw) {
          this.importBackupObject(JSON.parse(raw), { source: 'ls-fallback' });
          this.queuePersist('meta');
          const res = await this.flush();
          if (res.ok && localStorage.getItem('mojian:meta:v2') === raw) {
            localStorage.removeItem('mojian:meta:v2');
            localStorage.removeItem('mojian:lsFallbackPending');
          }
        }
      }
    } catch (err) {
      recordDiag('error', 'storage', '本地备用数据恢复失败', err?.message || '');
    }

    await Promise.all(this.listReferencedMediaHashes().map((hash) => this.ensureMediaLoaded(hash)));
    await this.migrateInlineCoverImages();
  }

  _listenForUpdates() {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      this._channel = new BroadcastChannel('mojian-storage-v4');
      this._channel.unref?.();
      this._channel.onmessage = ({ data }) => {
        if (!data || data.windowId === this.windowId || this.isReadOnlyRecovery) return;
        this._reloadExternal(data).catch((err) => {
          recordDiag('error', 'storage', '刷新其他窗口的更改失败', err?.message || '');
        });
      };
    } catch { /* BroadcastChannel can be unavailable in private browsing. */ }
  }

  async _reloadExternal({ cols, dirtyAdds, dirtyDels, metaChanged }) {
    const keys = new Set([...dirtyAdds, ...dirtyDels]);
    const hasDirtyStore = this.db.objectStoreNames.contains(STORE_DIRTY);
    const reads = [];
    for (const col of COLLECTIONS) {
      for (const id of cols[col] || []) {
        keys.add(`${col}:${id}`);
        reads.push(idbGet(this.db, ENTITY_STORES[col], id).then((item) => ({ col, id, item })));
      }
    }
    const [items, meta, dirty] = await Promise.all([
      Promise.all(reads),
      metaChanged || !hasDirtyStore ? idbGet(this.db, STORE_KV, 'meta-v2') : null,
      hasDirtyStore ? Promise.all([...keys].map((key) => idbGet(this.db, STORE_DIRTY, key))) : [],
    ]);
    const busy = (col, id) => this.pendingWrites[col].has(id) || this.pendingDeletes[col].has(id)
      || this._activeBatch?.cols[col].includes(id);
    const media = [];
    for (const { col, id, item } of items) {
      if (busy(col, id)) continue;
      if (item) this.state[col][id] = item;
      else delete this.state[col][id];
      if (col === 'books' && item?.cover?.imageHash) media.push(this.ensureMediaLoaded(item.cover.imageHash));
    }
    for (const [index, key] of [...keys].entries()) {
      const col = key.slice(0, key.indexOf(':')), id = key.slice(col.length + 1);
      if (!COLLECTIONS.includes(col) || busy(col, id) || this.pendingDirtyAdds.has(key)
        || this.pendingDirtyDeletes.has(key) || this._activeBatch?.adds.has(key) || this._activeBatch?.dels.has(key)) continue;
      if (hasDirtyStore ? dirty[index] : meta?.dirty?.[col]?.[id]) this.state.dirty[col][id] = true;
      else delete this.state.dirty[col][id];
      if (dirty[index]?.changedFields) this.dirtyFields[col][id] = dirty[index].changedFields;
      else delete this.dirtyFields[col][id];
    }
    if (metaChanged && meta && !this.pendingWrites.meta && !this._activeBatch?.writeMeta) {
      this._loadMeta(meta);
      this.hydrateSecretsFromKeystore();
    }
    await Promise.all(media);
    await this.onExternalUpdate?.();
  }

  // Content-addressed media store for cover images (keeps books JSON tiny & deduplicated across snapshots)
  async putMediaDataUrl(dataUrl, { throwOnError = false } = {}) {
    if (typeof dataUrl !== 'string' || !VALID_COVER_DATA_URL_RE.test(dataUrl)) return '';
    let hash;
    try {
      if (this.storageReadError) throw this.storageReadError;
      if (!this.db?.objectStoreNames.contains(STORE_MEDIA)) throw new Error('封面存储不可用');
      hash = await sha256Hex(dataUrl);
      await idbPut(this.db, STORE_MEDIA, { hash, dataUrl, size: dataUrl.length, createdAt: Date.now() });
      this.mediaMap.set(hash, dataUrl);
      globalMediaMap.set(hash, dataUrl);
      return hash;
    } catch (err) {
      this.mediaMap.delete(hash);
      globalMediaMap.delete(hash);
      recordDiag('error', 'media', '保存封面附件失败', err?.message || '');
      if (throwOnError) throw err;
      return '';
    }
  }

  async ensureMediaLoaded(hash) {
    if (!hash || this.mediaMap.has(hash)) return this.mediaMap.get(hash) || '';
    if (!this.db?.objectStoreNames.contains(STORE_MEDIA)) return '';
    try {
      const row = await idbGet(this.db, STORE_MEDIA, hash);
      if (typeof row?.dataUrl !== 'string' || !VALID_COVER_DATA_URL_RE.test(row.dataUrl)) return '';
      this.mediaMap.set(hash, row.dataUrl);
      globalMediaMap.set(hash, row.dataUrl);
      return row.dataUrl;
    } catch (err) {
      recordDiag('error', 'media', '读取封面附件失败', err?.message || '');
      return '';
    }
  }

  async gcUnusedMedia() {
    if (this.storageReadError || !this.db?.objectStoreNames.contains(STORE_MEDIA)) return { removed: 0 };
    await this.flushStrict();
    // Read references and remove unused keys under the same lock across windows.
    const removed = await new Promise((resolve, reject) => {
      const tx = this.db.transaction([STORE_BOOKS, STORE_SNAPSHOTS, STORE_MEDIA], 'readwrite');
      const media = tx.objectStore(STORE_MEDIA);
      const books = tx.objectStore(STORE_BOOKS).getAll();
      const snapshots = tx.objectStore(STORE_SNAPSHOTS).getAll();
      const keys = media.getAllKeys ? media.getAllKeys() : media.getAll();
      const dropped = [];
      tx.onerror = tx.onabort = (event) => reject(event?.target?.error || tx.error || new Error('清理封面失败'));
      tx.oncomplete = () => resolve(dropped);
      keys.onsuccess = () => {
        const keep = new Set(this.listReferencedMediaHashes());
        for (const b of books.result) if (!b.purged) keep.add(b.cover?.imageHash);
        for (const snap of snapshots.result) {
          const b = snap.payload?.book;
          if (b && !b.purged) keep.add(b.cover?.imageHash);
        }
        for (const key of keys.result) {
          const hash = key.hash || key;
          if (!keep.has(hash)) {
            media.delete(hash);
            dropped.push(hash);
          }
        }
      };
    });
    for (const hash of removed) {
      this.mediaMap.delete(hash);
      globalMediaMap.delete(hash);
    }
    return { removed: removed.length };
  }

  getMediaDataUrl(hash) {
    if (!hash) return '';
    return this.mediaMap.get(hash) || globalMediaMap.get(hash) || '';
  }

  hasMedia(hash) {
    return Boolean(hash && (this.mediaMap.has(hash) || globalMediaMap.has(hash)));
  }

  listReferencedMediaHashes() {
    const set = new Set();
    for (const b of Object.values(this.state.books)) {
      if (b && !b.purged && b.cover?.imageHash) set.add(b.cover.imageHash);
    }
    return Array.from(set);
  }

  async migrateInlineCoverImages() {
    if (this.storageReadError || !this.db?.objectStoreNames.contains(STORE_MEDIA)) return;
    let migrated = false;
    for (const b of Object.values(this.state.books)) {
      if (!b || b.purged || !b.cover || typeof b.cover !== 'object') continue;
      if (typeof b.cover.image === 'string' && VALID_COVER_DATA_URL_RE.test(b.cover.image)) {
        const image = b.cover.image;
        const hash = await this.putMediaDataUrl(image);
        if (hash && b === this.state.books[b.id] && b.cover?.image === image) {
          b.cover = { ...b.cover, imageHash: hash, image: '' };
          this.pendingWrites.books.add(b.id);
          migrated = true;
        }
      }
    }
    if (migrated) await this.flush();
  }

  hydrateSecretsFromKeystore() {
    const ab = globalThis.AndroidBridge;
    if (!ab?.secureGet) return;
    try {
      const wd = this.state.settings.webdavLocal || {};
      let migrated = false;
      const ksTok = ab.secureGet('syncToken');
      if (ksTok) this.state.settings.syncToken = ksTok;
      else if (this.state.settings.syncToken) { ab.secureSet('syncToken', this.state.settings.syncToken); migrated = true; }

      const ksPass = ab.secureGet('wdPass');
      if (ksPass) wd.password = ksPass;
      else if (wd.password) { ab.secureSet('wdPass', wd.password); migrated = true; }

      const ksE2ee = ab.secureGet('wdE2ee');
      if (ksE2ee) wd.e2eeKey = ksE2ee;
      else if (wd.e2eeKey) { ab.secureSet('wdE2ee', wd.e2eeKey); migrated = true; }

      this.state.settings.webdavLocal = wd;
      if (migrated) {
        this.queuePersist('meta');
        return this.flush();
      }
    } catch { /* ignore */ }
  }

  saveSecretsToKeystore() {
    const ab = globalThis.AndroidBridge;
    if (!ab?.secureSet) return;
    try {
      ab.secureSet('syncToken', this.state.settings.syncToken || '');
      ab.secureSet('wdPass', this.state.settings.webdavLocal?.password || '');
      ab.secureSet('wdE2ee', this.state.settings.webdavLocal?.e2eeKey || '');
    } catch { /* ignore */ }
  }

  ensureDefaults() {
    let touched = false;
    if (!this.state.settings.deviceId) {
      this.state.settings.deviceId = uid('dev');
      touched = true;
    }
    if (!this.state.settings.deviceName) {
      this.state.settings.deviceName = detectDeviceLabel();
      touched = true;
    }
    if (!this.state.settings.syncToken) {
      try {
        const lsToken = localStorage.getItem('mojian:syncToken');
        if (lsToken) {
          this.state.settings.syncToken = lsToken;
          touched = true;
        }
      } catch { /* ignore */ }
    }
    if (touched) {
      this.pendingWrites.meta = true;
      this.scheduleSave();
    }
  }

  queuePersist(colName, id) {
    if (colName === 'meta') {
      this.pendingWrites.meta = true;
    } else if (this.pendingWrites[colName]) {
      this.pendingWrites[colName].add(id);
      this.pendingDeletes[colName].delete(id);
    }
    this.scheduleSave();
  }

  queueHardDelete(colName, id) {
    if (this.pendingDeletes[colName]) {
      this.state.webdavDirtyVersion++;
      this.pendingWrites.meta = true;
      this.pendingDeletes[colName].add(id);
      this.pendingWrites[colName].delete(id);
    }
    this.scheduleSave();
  }

  _cancelSaveTimers() {
    clearTimeout(this.saveTimer);
    clearTimeout(this._maxWaitTimer);
    this.saveTimer = this._maxWaitTimer = null;
  }

  scheduleSave() {
    if (this.storageReadError) return;
    const save = () => this.flush().catch(() => {});
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(save, 180);
    if (this._maxWaitTimer === null) this._maxWaitTimer = setTimeout(save, 2500);
  }

  _hasQueuedWrites() {
    return Boolean(this.pendingWrites.meta || this.pendingDirtyAdds.size || this.pendingDirtyDeletes.size
      || COLLECTIONS.some((col) => this.pendingWrites[col].size || this.pendingDeletes[col].size));
  }

  hasPendingWrites() {
    return Boolean(this._flushInFlight || this._hasQueuedWrites());
  }

  flush() {
    this._cancelSaveTimers();
    if (this._flushInFlight) return this._flushInFlight;
    // Share a single drain, including changes queued while a transaction is open.
    this._flushInFlight = Promise.resolve().then(async () => {
      try {
        if (this.storageReadError) throw this.storageReadError;
        while (this._hasQueuedWrites()) {
          this._cancelSaveTimers();
          if (this.storageReadError) throw this.storageReadError;
          await this._commitBatch();
          this.lastFlushedAt = Date.now();
        }
        this.lastFlushError = null;
        return { ok: true };
      } catch (error) {
        this.lastFlushError = error;
        const msg = error?.name === 'QuotaExceededError'
          ? '设备本地存储空间不足，请立即导出 .JSON 备份并清理无用快照/字体'
          : (error?.message || '本地数据库写入中断');
        recordDiag('error', 'storage', msg, error?.name || '');
        try { this.onStorageError?.(error); } catch { /* Preserve the storage failure. */ }
        return { ok: false, error };
      } finally {
        this._flushInFlight = null;
      }
    });
    return this._flushInFlight;
  }

  async flushStrict() {
    const res = await this.flush();
    if (!res.ok) throw res.error;
    return res;
  }

  _takeBatch() {
    const batch = {
      writes: {}, deletes: {}, cols: {}, writeMeta: this.pendingWrites.meta,
      adds: this.pendingDirtyAdds, dels: this.pendingDirtyDeletes,
    };
    this.pendingWrites.meta = false;
    this.pendingDirtyAdds = new Map();
    this.pendingDirtyDeletes = new Set();
    for (const col of COLLECTIONS) {
      batch.writes[col] = this.pendingWrites[col];
      batch.deletes[col] = this.pendingDeletes[col];
      batch.cols[col] = [...batch.writes[col], ...batch.deletes[col]];
      this.pendingWrites[col] = new Set();
      this.pendingDeletes[col] = new Set();
    }
    return batch;
  }

  _restoreBatch(batch) {
    // Never resurrect a failed put over a later delete (or vice versa).
    if (batch.writeMeta) this.pendingWrites.meta = true;
    for (const col of COLLECTIONS) {
      for (const id of batch.writes[col]) if (!this.pendingDeletes[col].has(id)) this.pendingWrites[col].add(id);
      for (const id of batch.deletes[col]) if (!this.pendingWrites[col].has(id)) this.pendingDeletes[col].add(id);
    }
    for (const [key, row] of batch.adds) {
      if (!this.pendingDirtyDeletes.has(key) && !this.pendingDirtyAdds.has(key)) this.pendingDirtyAdds.set(key, row);
    }
    for (const key of batch.dels) if (!this.pendingDirtyAdds.has(key)) this.pendingDirtyDeletes.add(key);
  }

  async _commitBatch() {
    this.saveSecretsToKeystore();
    const { books, volumes, entries, beams, dirty, ...meta } = this.state;
    if (globalThis.AndroidBridge?.secureSet) {
      meta.settings = {
        ...this.settings, syncToken: '',
        webdavLocal: { ...this.settings.webdavLocal, password: '', e2eeKey: '' },
      };
    }
    const batch = this._takeBatch();
    this._activeBatch = batch;
    try {
      if (!this.db) {
        localStorage.setItem('mojian:meta:v2', JSON.stringify({
          ...meta, books, volumes, entries, beams, dirty, dirtyFields: this.dirtyFields,
        }));
        localStorage.setItem('mojian:lsFallbackPending', '1');
        return;
      }
      await this._writeTransaction(batch, meta);
      this._deleteLegacy = false;
      try {
        this._channel?.postMessage({
          windowId: this.windowId, cols: batch.cols, dirtyAdds: [...batch.adds.keys()],
          dirtyDels: [...batch.dels], metaChanged: batch.writeMeta,
        });
      } catch { /* A closed channel cannot invalidate a committed transaction. */ }
    } catch (err) {
      this._restoreBatch(batch);
      throw err;
    } finally {
      this._activeBatch = null;
    }
  }

  _writeTransaction(batch, meta) {
    return new Promise((resolve, reject) => {
      const granular = this.db.objectStoreNames?.contains(STORE_DIRTY);
      const stores = [STORE_KV, ...Object.values(ENTITY_STORES)];
      if (granular) stores.push(STORE_DIRTY);
      const tx = this.db.transaction(stores, 'readwrite');
      const abort = (error) => {
        reject(error);
        try { tx.abort(); } catch { /* already aborted */ }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = (event) => reject(event?.target?.error || tx.error || new Error('IndexedDB 事务中止'));
      try {
        const kv = tx.objectStore(STORE_KV);
        if (granular) {
          const dirty = tx.objectStore(STORE_DIRTY);
          for (const row of batch.adds.values()) dirty.put(row);
          for (const key of batch.dels) dirty.delete(key);
          if (batch.writeMeta) kv.put(meta, 'meta-v2');
        } else if (batch.writeMeta || batch.adds.size || batch.dels.size) {
          // Older stores share one dirty map. Read and patch under the write lock.
          const req = kv.get('meta-v2');
          req.onerror = () => abort(req.error || new Error('读取同步标记失败'));
          req.onsuccess = () => {
            try {
              const dirty = { ...emptyDirty(), ...req.result?.dirty };
              for (const { col, id } of batch.adds.values()) dirty[col][id] = true;
              for (const key of batch.dels) {
                const split = key.indexOf(':');
                delete dirty[key.slice(0, split)][key.slice(split + 1)];
              }
              kv.put({ ...meta, dirty }, 'meta-v2');
            } catch (err) { abort(err); }
          };
        }
        for (const col of COLLECTIONS) {
          const os = tx.objectStore(ENTITY_STORES[col]);
          for (const id of batch.writes[col]) {
            const item = this.state[col][id];
            if (item) os.put(item);
          }
          for (const id of batch.deletes[col]) os.delete(id);
        }
        if (this._deleteLegacy) kv.delete('state');
      } catch (err) { abort(err); }
    });
  }

  get settings() {
    return this.state.settings;
  }

  updateSettings(patch) {
    if (patch.webdavLocal) {
      this.state.settings.webdavLocal = { ...this.state.settings.webdavLocal, ...patch.webdavLocal };
      const { webdavLocal: _, ...rest } = patch;
      Object.assign(this.state.settings, rest);
    } else {
      Object.assign(this.state.settings, patch);
    }
    if (patch.syncToken !== undefined) {
      try {
        if (patch.syncToken) localStorage.setItem('mojian:syncToken', patch.syncToken);
        else localStorage.removeItem('mojian:syncToken');
      } catch { /* ignore storage restrictions */ }
    }
    this.queuePersist('meta');
  }

  _queueDirtyAdd(col, id) {
    const key = `${col}:${id}`;
    const item = this.state[col][id];
    const changedFields = this.dirtyFields[col][id];
    this.pendingDirtyAdds.set(key, {
      key, col, id, rev: item?.rev || 1, updatedAt: item?.updatedAt || Date.now(),
      ...(changedFields ? { changedFields: [...changedFields] } : {}),
    });
    this.pendingDirtyDeletes.delete(key);
  }

  markDirty(col, id, changedFields = []) {
    this.state.dirty[col][id] = true;
    if (changedFields.length) {
      this.dirtyFields[col][id] = [...new Set([...(this.dirtyFields[col][id] || []), ...changedFields])];
    }
    this._queueDirtyAdd(col, id);
    this.state.webdavDirtyVersion++;
    this.pendingWrites.meta = true;
    this.queuePersist(col, id);
  }

  clearDirty(col, id) {
    const key = `${col}:${id}`;
    delete this.state.dirty[col][id];
    delete this.dirtyFields[col][id];
    this.pendingDirtyDeletes.add(key);
    this.pendingDirtyAdds.delete(key);
    this.queuePersist('meta');
  }

  getChangedFields(col, id) {
    return [...(this.dirtyFields[col]?.[id] || [])];
  }

  hasWebdavPending() {
    return this.state.webdavDirtyVersion > this.state.webdavLastPushedVersion;
  }

  getWebdavBase(entryId) {
    return this.state.webdavBase[entryId] || null;
  }

  markWebdavSynced(snapshotEntries = this.state.entries) {
    const syncedAt = Date.now();
    const base = {};
    for (const entry of Object.values(snapshotEntries)) {
      if (!entry?.id || entry.purged) continue;
      base[entry.id] = {
        contentHash: draftHash(entry.content), titleHash: draftHash(entry.title),
        rev: entry.rev || 1, syncedAt,
      };
    }
    this.state.webdavBase = base;
    this.state.webdavLastPushedVersion = this._snapshotVersions.get(snapshotEntries) ?? this.state.webdavDirtyVersion;
    this.queuePersist('meta');
  }

  resetWebdavBase() {
    this.state.webdavBase = {};
    this.queuePersist('meta');
  }

  updateBackupTargetStatus(target, patch) {
    if (!['local', 'lan', 'webdav', 'saf'].includes(target)) return false;
    this.state.backupTargets[target] = { ...this.state.backupTargets[target], ...patch };
    this.queuePersist('meta');
    return this.state.backupTargets[target];
  }

  hasDirty() {
    return Object.values(this.state.dirty).some((m) => Object.keys(m).length > 0);
  }

  dirtyCount() {
    return Object.values(this.state.dirty).reduce((acc, m) => acc + Object.keys(m).length, 0);
  }

  // Reset sync cursor when switching servers, re-pairing, or detecting a different server storeId / globalSeq rollback
  resetSyncCursorForNewStore(newStoreId = '') {
    this.state.lastPullSeq = 0;
    this.state.lastServerStoreId = String(newStoreId || '');
    for (const colName of ['books', 'volumes', 'entries', 'beams']) {
      const col = this.state[colName] || {};
      if (!this.state.dirty[colName]) this.state.dirty[colName] = {};
      for (const [id, item] of Object.entries(col)) {
        if (!item || typeof item !== 'object') continue;
        item.serverSeq = 0;
        item.baseSeq = 0;
        if (!item.purged) {
          this.state.dirty[colName][id] = true;
          this._queueDirtyAdd(colName, id);
          this.pendingWrites[colName].add(id);
        }
      }
    }
    this.pendingWrites.meta = true;
  }

  // Manual full resync against the same store (keeps serverSeq intact so genuine conflicts still spawn conflict copies)
  markAllForFullResync() {
    this.state.lastPullSeq = 0;
    for (const colName of ['books', 'volumes', 'entries', 'beams']) {
      const col = this.state[colName] || {};
      if (!this.state.dirty[colName]) this.state.dirty[colName] = {};
      for (const [id, item] of Object.entries(col)) {
        if (!item || typeof item !== 'object' || item.purged) continue;
        this.state.dirty[colName][id] = true;
        this._queueDirtyAdd(colName, id);
        this.pendingWrites[colName].add(id);
      }
    }
    this.pendingWrites.meta = true;
  }

  // Distinguish missing parent record (!book) from explicitly deleted/purged parent book
  isOrphanEntry(e) {
    return Boolean(e && !e.purged && !e.deletedAt && e.bookId && !this.state.books[e.bookId]);
  }

  listOrphanEntries() {
    return Object.values(this.state.entries)
      .filter((e) => this.isOrphanEntry(e))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  // --- Books ---
  listBooks() {
    return Object.values(this.state.books)
      .filter((b) => !b.deletedAt && !b.purged)
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }

  moveBookOrder(bookId, delta) {
    const list = this.listBooks();
    const idx = list.findIndex((b) => b.id === bookId);
    const next = idx + delta;
    if (idx < 0 || next < 0 || next >= list.length) return false;
    const [item] = list.splice(idx, 1);
    list.splice(next, 0, item);
    const now = Date.now();
    list.forEach((b, i) => {
      if (b.order !== i) {
        b.order = i;
        b.updatedAt = now;
        b.rev = (b.rev || 1) + 1;
        this.markDirty('books', b.id);
      }
    });
    return true;
  }

  createBook({ title, subtitle = '', author = '', genre = '通用', targetWords = 100000, locked = false, cover = null, bookStatus = 'serial', pinned = false }) {
    const now = Date.now();
    const id = uid('book');
    const book = {
      id,
      title: title.trim() || '未命名作品',
      subtitle: subtitle.trim(),
      author: String(author || '').trim(),
      genre,
      targetWords: Number(targetWords) || 100000,
      locked: Boolean(locked),
      pinned: Boolean(pinned),
      bookStatus: ['serial', 'done', 'paused'].includes(bookStatus) ? bookStatus : 'serial',
      cover: cover && typeof cover === 'object' ? { ...cover } : null,
      order: this.listBooks().length,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      purged: false,
      rev: 1,
      serverSeq: 0,
      baseSeq: 0,
    };
    this.state.books[id] = book;
    this.markDirty('books', id);

    let firstVolId = null;
    [['第一卷', 'chapter'], ['大纲与细纲', 'outline'], ['人物档案', 'character'], ['设定与伏笔', 'world']].forEach(([vTitle, kind], idx) => {
      const vol = this.createVolume({ bookId: id, title: vTitle, kind, order: idx });
      if (idx === 0) firstVolId = vol.id;
    });

    this.state.lastBookId = id;
    this.queuePersist('meta');
    return { book, firstVolId };
  }

  updateBook(id, patch) {
    const b = this.state.books[id];
    if (!b) return null;
    Object.assign(b, patch, { updatedAt: Date.now(), rev: (b.rev || 1) + 1 });
    this.markDirty('books', id, Object.keys(patch));
    return b;
  }

  deleteBook(id) {
    const book = this.state.books[id];
    if (!book || book.purged || book.deletedAt) return;
    const batchId = uid('delbatch');
    const patch = { deletedAt: Date.now(), deleteBatchId: batchId };
    this.updateBook(id, patch);
    for (const v of Object.values(this.state.volumes)) {
      if (v.bookId === id && !v.deletedAt && !v.purged) this.updateVolume(v.id, patch);
    }
    for (const e of Object.values(this.state.entries)) {
      if (e.bookId === id && !e.deletedAt && !e.purged) this.updateEntry(e.id, patch);
    }
    if (this.state.lastBookId === id) { this.state.lastBookId = null; this.queuePersist('meta'); }
  }

  // --- Volumes ---
  listVolumes(bookId, kind = null) {
    return Object.values(this.state.volumes)
      .filter((v) => v.bookId === bookId && !v.deletedAt && !v.purged && (!kind || v.kind === kind))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }

  createVolume({ bookId, title, kind = 'chapter', order = null }) {
    const now = Date.now();
    const id = uid('vol');
    const vol = {
      id, bookId, title: title.trim() || '新分卷', kind,
      order: order !== null ? order : this.listVolumes(bookId, kind).length,
      createdAt: now, updatedAt: now, deletedAt: null, purged: false,
      rev: 1, serverSeq: 0, baseSeq: 0,
    };
    this.state.volumes[id] = vol;
    this.markDirty('volumes', id);
    return vol;
  }

  updateVolume(id, patch) {
    const v = this.state.volumes[id];
    if (!v) return null;
    Object.assign(v, patch, { updatedAt: Date.now(), rev: (v.rev || 1) + 1 });
    this.markDirty('volumes', id, Object.keys(patch));
    return v;
  }

  deleteVolume(id, { mode = 'keep', targetVolumeId = null } = {}) {
    const v = this.state.volumes[id];
    if (!v || v.purged) return { moved: 0, trashed: 0 };
    const now = Date.now();
    const inside = this.listEntries({ bookId: v.bookId, volumeId: id });
    let moved = 0;
    let trashed = 0;
    for (const e of inside) {
      if (mode === 'trash') {
        e.deletedAt = now;
        e.updatedAt = now;
        e.rev = (e.rev || 1) + 1;
        trashed++;
      } else {
        e.volumeId = targetVolumeId || null;
        e.updatedAt = now;
        e.rev = (e.rev || 1) + 1;
        moved++;
      }
      this.markDirty('entries', e.id);
    }
    v.deletedAt = now;
    v.updatedAt = now;
    v.rev = (v.rev || 1) + 1;
    this.markDirty('volumes', id);
    return { moved, trashed };
  }

  duplicateEntry(id) {
    const src = this.state.entries[id];
    if (!src || src.purged || src.deletedAt) return null;
    const copy = this.createEntry({
      bookId: src.bookId,
      volumeId: src.volumeId,
      title: `${src.title || '无题'}（副本）`,
      content: src.content || '',
      kind: src.kind,
      status: src.status || 'draft',
      tags: Array.isArray(src.tags) ? [...src.tags] : [],
      clueStatus: src.clueStatus || '',
      clueChapter: src.clueChapter || '',
      plantedEntryId: src.plantedEntryId,
      resolvedEntryId: src.resolvedEntryId,
      clueAnchor: cloneData(src.clueAnchor ?? null),
      annotations: Array.isArray(src.annotations)
        ? cloneData(src.annotations).map((ann) => ({ ...ann, id: uid('ann') })) : [],
      boundOutlineId: src.boundOutlineId || '',
      synopsis: src.synopsis || '',
      pov: src.pov || '',
      storyTime: src.storyTime || '',
      authorNote: src.authorNote || '',
      targetWords: src.targetWords || 0,
    }, { trackWords: false });
    const siblings = this.listEntries({ bookId: src.bookId, volumeId: src.volumeId, kind: src.kind })
      .filter((x) => x.id !== copy.id);
    const idx = siblings.findIndex((x) => x.id === src.id);
    if (idx >= 0) siblings.splice(idx + 1, 0, copy);
    else siblings.push(copy);
    this.applySiblingOrder(siblings);
    return copy;
  }

  insertEntryRelative(refId, position = 'after') {
    const ref = this.state.entries[refId];
    if (!ref || ref.purged || ref.deletedAt) return null;
    const title = ref.kind === 'chapter' ? '新章节' : ref.kind === 'character' ? '新人物' : ref.kind === 'outline' ? '新大纲' : '新伏笔';
    const created = this.createEntry({
      bookId: ref.bookId,
      volumeId: ref.volumeId,
      title,
      content: ref.kind === 'chapter' && this.settings.autoIndent ? '　　' : '',
      kind: ref.kind,
      status: 'wip',
      clueStatus: ref.kind === 'world' ? 'planted' : '',
    }, { trackWords: false });
    const siblings = this.listEntries({ bookId: ref.bookId, volumeId: ref.volumeId, kind: ref.kind })
      .filter((x) => x.id !== created.id);
    const idx = siblings.findIndex((x) => x.id === ref.id);
    if (idx >= 0) siblings.splice(position === 'before' ? idx : idx + 1, 0, created);
    else siblings.push(created);
    this.applySiblingOrder(siblings);
    return created;
  }

  // Batch renumber chapters cleanly (preserves chapter subtitles after "第X章")
  renumberChapters(bookId, { volumeId = undefined, startAt = 1, padDigits = 0 } = {}) {
    const chapters = volumeId !== undefined
      ? this.listEntries({ bookId, volumeId, kind: 'chapter' })
      : this.listEntries({ bookId, kind: 'chapter' });
    let changed = 0;
    const now = Date.now();
    const prefixRe = /^(?:第[零〇一二三四五六七八九十百千万两\d]{1,9}[章节回话部][\s　:：·\-—]*|Chapter\s+\d+[\s:：.\-—]*)/i;
    chapters.forEach((ch, idx) => {
      const num = startAt + idx;
      const numStr = padDigits > 0 ? String(num).padStart(padDigits, '0') : String(num);
      const raw = String(ch.title || '').trim();
      const rest = raw.replace(prefixRe, '').replace(/（[上下]）$/, '').trim();
      const nextTitle = rest ? `第${numStr}章 ${rest}` : `第${numStr}章`;
      if (ch.title !== nextTitle) {
        ch.title = nextTitle;
        ch.updatedAt = now;
        ch.rev = (ch.rev || 1) + 1;
        this.markDirty('entries', ch.id);
        changed++;
      }
    });
    return { total: chapters.length, changed };
  }

  // --- Entries (Fixed NEW-01: strictly respects Volume order -> Chapter order when listing across volumes!) ---
  listEntries({ bookId = undefined, volumeId = undefined, kind = undefined, includeDeleted = false } = {}) {
    let volRank = null;
    if (volumeId === undefined && kind !== 'idea') {
      volRank = new Map();
      const vols = Object.values(this.state.volumes)
        .filter((v) => v && !v.deletedAt && !v.purged && (bookId === undefined || v.bookId === bookId) && (!kind || v.kind === kind))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
      vols.forEach((v, i) => volRank.set(v.id, i));
    }

    return Object.values(this.state.entries)
      .filter((e) => {
        if (!e || e.purged) return false;
        if (!includeDeleted && e.deletedAt) return false;
        if (bookId !== undefined && e.bookId !== bookId) return false;
        if (volumeId !== undefined && e.volumeId !== volumeId) return false;
        if (kind !== undefined && e.kind !== kind) return false;
        return true;
      })
      .sort((a, b) => {
        if (kind === 'idea') {
          if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        }
        if (volRank) {
          const ra = a.volumeId && volRank.has(a.volumeId) ? volRank.get(a.volumeId) : Number.MAX_SAFE_INTEGER;
          const rb = b.volumeId && volRank.has(b.volumeId) ? volRank.get(b.volumeId) : Number.MAX_SAFE_INTEGER;
          if (ra !== rb) return ra - rb;
        }
        return (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0);
      });
  }

  listTrash() {
    return Object.values(this.state.entries)
      .filter((e) => {
        if (!e || !e.deletedAt || e.purged) return false;
        if (e.bookId) {
          const b = this.state.books[e.bookId];
          if (!b || b.purged) return false;
        }
        return true;
      })
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
  }

  listTrashBooks() {
    return Object.values(this.state.books)
      .filter((b) => Boolean(b.deletedAt) && !b.purged)
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
  }

  restoreBook(id) {
    const book = this.state.books[id];
    if (!book || book.purged || !book.deletedAt) return;
    const batchId = book.deleteBatchId;
    const belongs = (item) => item.bookId === id && item.deletedAt && !item.purged
      && (!batchId || item.deleteBatchId === batchId);
    const patch = { deletedAt: null, deleteBatchId: null };
    this.updateBook(id, patch);
    for (const v of Object.values(this.state.volumes)) {
      if (belongs(v)) this.updateVolume(v.id, patch);
    }
    for (const e of Object.values(this.state.entries)) {
      if (belongs(e)) this.updateEntry(e.id, patch);
    }
  }

  async deleteSnapshotsForKey(entryKey) {
    if (!this.db || this.storageReadError || !entryKey) return;
    try {
      const snaps = await idbGetByIndex(this.db, STORE_SNAPSHOTS, 'entryId', entryKey);
      for (const s of snaps) await idbDelete(this.db, STORE_SNAPSHOTS, s.id);
    } catch { /* ignore */ }
  }

  purgeBook(id) {
    const b = this.state.books[id];
    if (!b) return;
    const now = Date.now();
    this.state.books[id] = {
      id,
      deletedAt: b.deletedAt || now,
      updatedAt: now,
      purged: true,
      rev: (b.rev || 1) + 1,
      serverSeq: b.serverSeq || 0,
      baseSeq: b.serverSeq || 0,
    };
    this.markDirty('books', id);
    this.deleteSnapshotsForKey(`booksnap:${id}`);
    for (const v of Object.values(this.state.volumes)) {
      if (v.bookId === id && !v.purged) {
        this.state.volumes[v.id] = {
          id: v.id,
          deletedAt: v.deletedAt || now,
          updatedAt: now,
          purged: true,
          rev: (v.rev || 1) + 1,
          serverSeq: v.serverSeq || 0,
          baseSeq: v.serverSeq || 0,
        };
        this.markDirty('volumes', v.id);
      }
    }
    for (const e of Object.values(this.state.entries)) {
      if (e.bookId === id && !e.purged) this.purgeEntry(e.id);
    }
  }

  isEntryVisible(e) {
    if (!e || e.purged || e.deletedAt) return false;
    if (e.bookId) {
      const b = this.state.books[e.bookId];
      // Explicitly deleted/purged parent hides entry; completely missing parent record stays visible for recovery!
      if (b && (b.deletedAt || b.purged)) return false;
    }
    return true;
  }

  listRecentEntries(limit = 8) {
    return Object.values(this.state.entries)
      .filter((e) => this.isEntryVisible(e))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, limit);
  }

  bookWordCount(bookId) {
    return Object.values(this.state.entries)
      .filter((e) => e.bookId === bookId && !e.deletedAt && !e.purged && e.kind === 'chapter')
      .reduce((sum, e) => sum + (e.wordCount ?? countNovelWords(e.content)), 0);
  }

  createEntry({ bookId = null, volumeId = null, title = '', content = '', kind = 'chapter', status = 'draft', tags = [], clueStatus = '', clueChapter = '', plantedEntryId = '', resolvedEntryId = '', clueAnchor = null, annotations = [], boundOutlineId = '', synopsis = '', pov = '', storyTime = '', authorNote = '', targetWords = 0, order = null }, { trackWords = false } = {}) {
    const now = Date.now();
    const id = uid('entry');
    const siblings = this.listEntries({ bookId, volumeId, kind });
    const entry = {
      id, bookId, volumeId, title, content, kind, status, tags,
      clueStatus, clueChapter, plantedEntryId, resolvedEntryId, clueAnchor, boundOutlineId,
      synopsis, pov, storyTime, authorNote, targetWords: Number(targetWords) || 0,
      annotations,
      wordCount: countNovelWords(content),
      pinned: false,
      order: order !== null ? order : siblings.length,
      createdAt: now, updatedAt: now, deletedAt: null, purged: false,
      rev: 1, serverSeq: 0, baseSeq: 0,
    };
    this.state.entries[id] = entry;
    this.markDirty('entries', id);
    if (trackWords && entry.wordCount > 0) this.recordWordDelta(entry.wordCount, bookId);
    return entry;
  }

  updateEntry(id, patch, { trackWords = false } = {}) {
    const e = this.state.entries[id];
    if (!e) return null;
    const prevWords = e.wordCount ?? countNovelWords(e.content);
    Object.assign(e, patch, { updatedAt: Date.now(), rev: (e.rev || 1) + 1 });
    if (patch.content !== undefined) {
      e.wordCount = countNovelWords(e.content);
      if (trackWords) this.recordWordDelta(e.wordCount - prevWords, e.bookId);
    }
    this.markDirty('entries', id, Object.keys(patch));
    return e;
  }

  softDeleteEntry(id) {
    const e = this.state.entries[id];
    if (!e) return;
    e.deletedAt = Date.now();
    e.updatedAt = Date.now();
    e.rev = (e.rev || 1) + 1;
    this.markDirty('entries', id);
  }

  // Permanent delete (synced as purged tombstone AND wipes plaintext local snapshots!)
  purgeEntry(id) {
    const e = this.state.entries[id];
    if (!e) return;
    const now = Date.now();
    this.state.entries[id] = {
      id,
      deletedAt: e.deletedAt || now,
      updatedAt: now,
      purged: true,
      rev: (e.rev || 1) + 1,
      serverSeq: e.serverSeq || 0,
      baseSeq: e.serverSeq || 0,
    };
    this.markDirty('entries', id);
    this.deleteSnapshotsForKey(id);
  }

  emptyTrash(bookId = null) {
    const targets = this.listTrash().filter((e) => (!bookId ? true : e.bookId === bookId));
    targets.forEach((e) => this.purgeEntry(e.id));
    let bookCount = 0;
    if (!bookId) {
      const deadBooks = this.listTrashBooks();
      deadBooks.forEach((b) => this.purgeBook(b.id));
      bookCount = deadBooks.length;
    }
    return targets.length + bookCount;
  }

  restoreEntry(id) {
    const e = this.state.entries[id];
    if (!e || e.purged) return;
    const patch = { deletedAt: null, deleteBatchId: null };
    const book = this.state.books[e.bookId];
    const vol = this.state.volumes[e.volumeId];
    if (book?.deletedAt && !book.purged) this.updateBook(book.id, patch);
    if (vol?.deletedAt && !vol.purged) this.updateVolume(vol.id, patch);
    this.updateEntry(id, patch);
  }

  moveEntryOrder(id, delta) {
    const target = this.state.entries[id];
    if (!target) return false;
    const siblings = this.listEntries({ bookId: target.bookId, volumeId: target.volumeId, kind: target.kind });
    const idx = siblings.findIndex((x) => x.id === id);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= siblings.length) return false;
    const [moved] = siblings.splice(idx, 1);
    siblings.splice(nextIdx, 0, moved);
    this.applySiblingOrder(siblings);
    return true;
  }

  reorderEntryTo(dragId, targetId) {
    const a = this.state.entries[dragId];
    const b = this.state.entries[targetId];
    if (!a || !b || a.id === b.id || a.bookId !== b.bookId || a.kind !== b.kind) return false;
    if (a.volumeId === b.volumeId) {
      const siblings = this.listEntries({ bookId: a.bookId, volumeId: a.volumeId, kind: a.kind });
      const from = siblings.findIndex((x) => x.id === dragId);
      const to = siblings.findIndex((x) => x.id === targetId);
      if (from < 0 || to < 0) return false;
      const [moved] = siblings.splice(from, 1);
      siblings.splice(to, 0, moved);
      this.applySiblingOrder(siblings);
      return true;
    }
    const oldSibs = this.listEntries({ bookId: a.bookId, volumeId: a.volumeId, kind: a.kind }).filter((x) => x.id !== dragId);
    const newSibs = this.listEntries({ bookId: b.bookId, volumeId: b.volumeId, kind: b.kind });
    const to = newSibs.findIndex((x) => x.id === targetId);
    a.volumeId = b.volumeId;
    a.updatedAt = Date.now();
    a.rev = (a.rev || 1) + 1;
    this.markDirty('entries', a.id);
    if (to >= 0) newSibs.splice(to, 0, a);
    else newSibs.push(a);
    this.applySiblingOrder(oldSibs);
    this.applySiblingOrder(newSibs);
    return true;
  }

  moveEntryToVolume(dragId, targetVolumeId) {
    const a = this.state.entries[dragId];
    if (!a || a.purged || a.deletedAt || a.volumeId === targetVolumeId) return false;
    if (targetVolumeId != null) {
      const vol = this.state.volumes[targetVolumeId];
      if (!vol || vol.deletedAt || vol.purged || vol.bookId !== a.bookId
        || (vol.kind || 'chapter') !== (a.kind || 'chapter')) return false;
    }
    const oldSibs = this.listEntries({ bookId: a.bookId, volumeId: a.volumeId, kind: a.kind }).filter((x) => x.id !== dragId);
    const newSibs = this.listEntries({ bookId: a.bookId, volumeId: targetVolumeId, kind: a.kind });
    a.volumeId = targetVolumeId;
    a.updatedAt = Date.now();
    a.rev = (a.rev || 1) + 1;
    this.markDirty('entries', a.id);
    newSibs.push(a);
    this.applySiblingOrder(oldSibs);
    this.applySiblingOrder(newSibs);
    return true;
  }

  applySiblingOrder(siblings) {
    const now = Date.now();
    siblings.forEach((item, i) => {
      if (item.order !== i) {
        item.order = i;
        item.updatedAt = now;
        item.rev = (item.rev || 1) + 1;
        this.markDirty('entries', item.id);
      }
    });
  }

  // --- Beams ---
  listBeams() {
    return Object.values(this.state.beams)
      .filter((b) => !b.deletedAt && !b.purged)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  addBeam(text) {
    const clean = String(text || '').trim();
    if (!clean) return null;
    const now = Date.now();
    const id = uid('beam');
    const b = { id, text: clean, deviceLabel: this.state.settings.deviceName || '本机', createdAt: now, updatedAt: now, deletedAt: null, purged: false, serverSeq: 0, baseSeq: 0 };
    this.state.beams[id] = b;
    this.markDirty('beams', id);
    return b;
  }

  deleteBeam(id) {
    const b = this.state.beams[id];
    if (!b) return;
    b.deletedAt = Date.now(); b.updatedAt = Date.now();
    this.markDirty('beams', id);
  }

  // --- Dual Daily Writing Stats (Net + Gross!), Hourly Peak & Per-Book Velocity ---
  recordWordsDelta(delta, bookId = null) {
    return this.recordWordDelta(delta, bookId);
  }

  _sumDeviceStats(day) {
    const devices = Object.values(day.byDevice);
    day.netWords = devices.reduce((sum, row) => sum + Number(row.net || 0), 0);
    day.words = day.netWords;
    day.grossWords = devices.reduce((sum, row) => sum + Number(row.added || 0), 0);
  }

  mergeDailyStats(remoteDaily) {
    let changed = false;
    for (const [key, incoming] of Object.entries(remoteDaily || {})) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !incoming || typeof incoming !== 'object') continue;
      const cur = this.state.dailyStats[key] || {};
      const day = {
        ...cur, goal: Number(incoming.goal || cur.goal || 2000),
        updatedAt: Math.max(Number(cur.updatedAt || 0), Number(incoming.updatedAt || 0)),
      };
      if (cur.byDevice || incoming.byDevice) {
        day.byDevice = { ...cur.byDevice };
        const existingNonLegacy = Object.entries(day.byDevice)
          .filter(([k]) => k !== 'legacy')
          .reduce((s, [, r]) => s + Number(r?.net || 0), 0);
        for (const [id, row] of Object.entries(incoming.byDevice || {})) {
          if (!row || typeof row !== 'object' || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
          const local = day.byDevice[id];
          const rev = Number(row.rev || 0), updatedAt = Number(row.updatedAt || 0);
          let net = Number(row.net || 0);
          let added = Number(row.added || 0);
          if (id === 'legacy' && !local && existingNonLegacy > 0) {
            net = Math.max(0, net - existingNonLegacy);
            added = Math.max(0, added - existingNonLegacy);
          }
          if (!local || rev > Number(local.rev || 0)
            || (rev === Number(local.rev || 0) && updatedAt > Number(local.updatedAt || 0))) {
            day.byDevice[id] = {
              net, added, deleted: Number(row.deleted || 0),
              rev, updatedAt,
            };
          }
        }
        this._sumDeviceStats(day);
      } else {
        day.words = day.netWords = Math.max(Number(cur.netWords ?? cur.words ?? 0), Number(incoming.netWords ?? incoming.words ?? 0));
        day.grossWords = Math.max(Number(cur.grossWords || 0), Number(incoming.grossWords || 0));
      }
      if (JSON.stringify(day) !== JSON.stringify(cur)) {
        this.state.dailyStats[key] = day;
        changed = true;
      }
    }
    if (changed) this.queuePersist('meta');
    return changed;
  }

  recordWordDelta(delta, bookId = null) {
    if (delta === 0 || Math.abs(delta) > 15000) return;
    const now = new Date();
    const key = dateKey(now.getTime());
    const cur = this.state.dailyStats[key] || { words: 0, netWords: 0, grossWords: 0, goal: this.state.settings.dailyGoal || 2000 };
    const deviceId = this.settings.deviceId || (this.settings.deviceId = uid('dev'));
    if (!cur.byDevice) {
      cur.byDevice = {};
      // One shared baseline avoids counting pre-v4 totals once per device.
      const net = Number(cur.netWords ?? cur.words ?? 0);
      const added = Number(cur.grossWords ?? net);
      if (net || added) cur.byDevice.legacy = { net, added, deleted: Math.max(0, added - net), rev: 0, updatedAt: cur.updatedAt || 0 };
    }
    const prev = cur.byDevice[deviceId] || {};
    cur.byDevice[deviceId] = {
      net: Number(prev.net || 0) + delta,
      added: Number(prev.added || 0) + Math.max(0, delta),
      deleted: Number(prev.deleted || 0) + Math.max(0, -delta),
      rev: Number(prev.rev || 0) + 1,
      updatedAt: now.getTime(),
    };
    this._sumDeviceStats(cur);
    if (delta > 0) {
      const h = String(now.getHours());
      this.state.hourlyStats[h] = Number(this.state.hourlyStats[h] || 0) + delta;
    }
    if (bookId) {
      if (!this.state.bookDailyStats[key]) this.state.bookDailyStats[key] = {};
      this.state.bookDailyStats[key][bookId] = Math.max(0, Number(this.state.bookDailyStats[key][bookId] || 0) + delta);
    }
    cur.goal = this.state.settings.dailyGoal || 2000;
    cur.updatedAt = now.getTime();
    this.state.dailyStats[key] = cur;
    this.queuePersist('meta');
  }

  getPeakWritingHour() {
    let bestH = -1, bestW = 0;
    for (let h = 0; h < 24; h++) {
      const w = Number(this.state.hourlyStats?.[String(h)] || 0);
      if (w > bestW) { bestW = w; bestH = h; }
    }
    if (bestH < 0 || bestW === 0) return null;
    return { hour: bestH, label: `${String(bestH).padStart(2, '0')}:00–${String((bestH + 1) % 24).padStart(2, '0')}:00`, words: bestW };
  }

  getBookWordsToday(bookId) {
    const map = this.state.bookDailyStats?.[dateKey()] || {};
    return Number(map[bookId] || 0);
  }

  getTodayStats() {
    const key = dateKey();
    const cur = this.state.dailyStats[key] || { words: 0, netWords: 0, grossWords: 0, goal: this.state.settings.dailyGoal || 2000 };
    return {
      words: Number(cur.netWords ?? cur.words ?? 0),
      gross: Number(cur.grossWords ?? cur.words ?? 0),
      goal: this.state.settings.dailyGoal || 2000,
    };
  }

  getHeatmapDays(days = 35) {
    const out = [];
    const now = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = dateKey(d.getTime());
      const st = this.state.dailyStats[key];
      const w = Number(st?.netWords ?? st?.words ?? 0);
      const gross = Number(st?.grossWords ?? w);
      const eff = w > 0 ? w : (gross >= 200 ? gross : 0);
      const g = Number(st?.goal || this.state.settings.dailyGoal || 2000);
      const weekday = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
      out.push({ key, weekday, words: w, gross, goal: g, level: eff === 0 ? 0 : eff < g * 0.35 ? 1 : eff < g * 0.75 ? 2 : eff < g ? 3 : 4 });
    }
    return out;
  }

  getStreakDays() {
    let streak = 0;
    const now = new Date();
    for (let i = 0; i < 365; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const st = this.state.dailyStats[dateKey(d.getTime())];
      const net = Number(st?.netWords ?? st?.words ?? 0);
      const gross = Number(st?.grossWords ?? 0);
      if (net > 0 || gross >= 200) streak++;
      else if (i > 0) break;
    }
    return streak;
  }

  // --- Custom Fonts (.ttf / .otf / .woff2) ---
  async saveCustomFont(name, arrayBuffer) {
    if (this.storageReadError) throw this.storageReadError;
    const id = uid('font');
    const rec = { id, name: name.replace(/\.(ttf|otf|woff2?)$/i, '').slice(0, 32), buffer: arrayBuffer };
    await idbPut(this.db, STORE_FONTS, rec);
    this.state.customFonts = [...(this.state.customFonts || []), { id: rec.id, name: rec.name, size: arrayBuffer.byteLength }];
    this.queuePersist('meta');
    return rec;
  }

  async loadCustomFonts() {
    if (!this.db) return [];
    return idbGetAll(this.db, STORE_FONTS);
  }

  async deleteCustomFont(id) {
    if (this.storageReadError) throw this.storageReadError;
    await idbDelete(this.db, STORE_FONTS, id);
    this.state.customFonts = (this.state.customFonts || []).filter((f) => f.id !== id);
    if (this.state.settings.fontFamily === `custom:${id}`) this.state.settings.fontFamily = 'sans';
    this.queuePersist('meta');
  }

  // --- Snapshots (Pooled retention: manual/pre-leave/restore protected from auto eviction!) ---
  async saveSnapshot(entry, reason = 'auto') {
    if (!entry?.id || !this.db || this.storageReadError) return null;
    const content = String(entry.content || '');
    const snap = {
      id: uid('snap'), entryId: entry.id, title: String(entry.title || ''), content,
      wordCount: countNovelWords(content), reason, createdAt: Date.now(),
    };
    try {
      const [last] = await this.listSnapshots(snap.entryId);
      if (last && last.content === content && last.title === snap.title && last.reason === reason) return last;
      await idbPut(this.db, STORE_SNAPSHOTS, snap);
    } catch (err) {
      recordDiag('error', 'snapshot', '快照写入失败', err?.message || '');
      return null;
    }
    const all = await this.listSnapshots(snap.entryId).catch(() => []);
    const protectedReasons = new Set(['manual', 'pre-leave', 'restore']);
    const keptProtected = all.filter((s) => protectedReasons.has(s.reason));
    const keptAuto = all.filter((s) => !protectedReasons.has(s.reason));
    const toDrop = [...keptProtected.slice(15), ...keptAuto.slice(20)];
    for (const old of toDrop) await idbDelete(this.db, STORE_SNAPSHOTS, old.id);
    return snap;
  }

  async listSnapshots(entryId) {
    const list = await idbGetByIndex(this.db, STORE_SNAPSHOTS, 'entryId', entryId);
    return list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  mergeHourlyStats(remote) {
    if (!remote || typeof remote !== 'object') return false;
    let changed = false;
    for (const [h, v] of Object.entries(remote)) {
      if (!/^\d{1,2}$/.test(h)) continue;
      const cur = Number(this.state.hourlyStats[h] || 0);
      const next = Math.max(cur, Number(v || 0));
      if (next !== cur) { this.state.hourlyStats[h] = next; changed = true; }
    }
    return changed;
  }

  mergeBookDailyStats(remote) {
    if (!remote || typeof remote !== 'object') return false;
    let changed = false;
    for (const [day, map] of Object.entries(remote)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !map || typeof map !== 'object') continue;
      if (!this.state.bookDailyStats[day]) this.state.bookDailyStats[day] = {};
      for (const [bid, v] of Object.entries(map)) {
        const cur = Number(this.state.bookDailyStats[day][bid] || 0);
        const next = Math.max(cur, Number(v || 0));
        if (next !== cur) { this.state.bookDailyStats[day][bid] = next; changed = true; }
      }
    }
    return changed;
  }

  // --- Whole-Book Snapshots (Preserves deletedAt accurately & archives post-snapshot additions on rollback!) ---
  async saveBookSnapshot(bookId, label = '手动快照') {
    const book = this.state.books[bookId];
    if (!book || !this.db || this.storageReadError) return null;
    const volumes = Object.values(this.state.volumes).filter((v) => v.bookId === bookId && !v.purged);
    const entries = Object.values(this.state.entries).filter((e) => e.bookId === bookId && !e.purged);
    const totalWords = entries.filter((e) => e.kind === 'chapter' && !e.deletedAt).reduce((s, e) => s + (e.wordCount ?? countNovelWords(e.content)), 0);
    const snap = {
      id: uid('bsnap'),
      entryId: `booksnap:${bookId}`,
      label,
      chapterCount: entries.filter((e) => e.kind === 'chapter' && !e.deletedAt).length,
      wordCount: totalWords,
      payload: { book: { ...book }, volumes: volumes.map((v) => ({ ...v })), entries: entries.map((e) => ({ ...e })) },
      createdAt: Date.now(),
    };
    await idbPut(this.db, STORE_SNAPSHOTS, snap);
    const all = await this.listBookSnapshots(bookId);
    for (const old of all.slice(12)) await idbDelete(this.db, STORE_SNAPSHOTS, old.id);
    return snap;
  }

  async listBookSnapshots(bookId) {
    const list = await idbGetByIndex(this.db, STORE_SNAPSHOTS, 'entryId', `booksnap:${bookId}`);
    return list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  async restoreBookSnapshot(snapId, snapshot) {
    if (this.storageReadError || (!this.db && !snapshot)) return null;
    // Accept both the original snapshot ID and (bookId, snapshot) for direct restores.
    const snap = snapshot || await idbGet(this.db, STORE_SNAPSHOTS, snapId);
    const payload = snap?.payload || snap;
    if (!payload?.book?.id || (snapshot && payload.book.id !== snapId)) return null;
    const { book, volumes, entries } = cloneData(payload);
    // Record live book entries signature BEFORE async safety snapshot so concurrent edits are never dropped.
    const captureBookSig = () => {
      const m = new Map();
      for (const e of Object.values(this.state.entries)) {
        if (e && e.bookId === book.id && !e.purged) {
          m.set(e.id, `${e.rev || 1}:${e.updatedAt || 0}:${e.deletedAt || 0}:${draftHash(e.content)}:${draftHash(e.title)}`);
        }
      }
      return m;
    };
    const preSig = captureBookSig();
    const safetySnap = await this.saveBookSnapshot(book.id, '回滚前自动留档');
    if (this.db && !safetySnap) {
      return { ok: false, error: '回滚前自动留档失败，已中止回滚以防丢失当前正文' };
    }
    const postSig = captureBookSig();
    if (postSig.size !== preSig.size || [...postSig.entries()].some(([id, sig]) => preSig.get(id) !== sig)) {
      return { ok: false, aborted: true, error: '回滚留档期间有章节发生修改，已中止回滚以保护最新编辑，请重试' };
    }
    if (book.cover?.imageHash) await this.ensureMediaLoaded(book.cover.imageHash);
    const now = Date.now();
    const restoredClonedIds = [];
    const curBook = this.state.books[book.id];
    const bookSeq = curBook?.serverSeq || 0;
    this.state.books[book.id] = { ...book, deletedAt: null, purged: false, updatedAt: now, rev: (curBook?.rev || 1) + 1, serverSeq: bookSeq, baseSeq: bookSeq };
    this.markDirty('books', book.id);

    const snapVolIds = new Set();
    for (const v of volumes || []) {
      snapVolIds.add(v.id);
      const curV = this.state.volumes[v.id];
      const vSeq = curV?.serverSeq || 0;
      this.state.volumes[v.id] = { ...v, deletedAt: v.deletedAt || null, purged: false, updatedAt: now, rev: (curV?.rev || 1) + 1, serverSeq: vSeq, baseSeq: vSeq };
      this.markDirty('volumes', v.id);
    }
    // Move any volumes created AFTER this snapshot into trash cleanly
    for (const curV of Object.values(this.state.volumes)) {
      if (curV && curV.bookId === book.id && !curV.purged && !curV.deletedAt && !snapVolIds.has(curV.id)) {
        curV.deletedAt = now;
        curV.updatedAt = now;
        curV.rev = (curV.rev || 1) + 1;
        this.markDirty('volumes', curV.id);
      }
    }

    const snapEntryIds = new Set();
    for (const e of entries || []) {
      const curE = this.state.entries[e.id];
      // Purge tombstones may have no bookId. They belong to the original ID.
      const moved = curE && curE.bookId !== book.id && !(curE.purged && !curE.bookId);
      const id = moved ? uid('entry') : e.id;
      if (moved) restoredClonedIds.push(id);
      snapEntryIds.add(id);
      const seq = moved ? 0 : curE?.serverSeq || 0;
      this.state.entries[id] = {
        ...e, id, bookId: book.id, purged: false,
        deletedAt: curE?.purged ? null : e.deletedAt || null,
        ...(curE?.purged && !moved ? { restoredFromSnapshot: true, deleteBatchId: null } : {}),
        wordCount: countNovelWords(e.content), updatedAt: now,
        rev: moved ? 1 : (curE?.rev || 1) + 1, serverSeq: seq, baseSeq: seq,
      };
      this.markDirty('entries', id);
    }
    // Move any entries created AFTER this snapshot into trash cleanly (non-destructive!)
    for (const curE of Object.values(this.state.entries)) {
      if (curE && curE.bookId === book.id && !curE.purged && !curE.deletedAt && !snapEntryIds.has(curE.id)) {
        curE.deletedAt = now;
        curE.updatedAt = now;
        curE.rev = (curE.rev || 1) + 1;
        this.markDirty('entries', curE.id);
      }
    }

    const fl = await this.flush();
    if (fl && fl.ok === false) {
      return {
        ok: false, flushFailed: true, error: fl.error?.message || '回滚落盘失败，请检查设备存储空间',
        chapters: snap.chapterCount, words: snap.wordCount, restoredClonedIds,
      };
    }
    return { ok: true, chapters: snap.chapterCount, words: snap.wordCount, restoredClonedIds };
  }

  // --- Full Backup Export / Smart Merge Import (tombstone-safe, deduplicated mediaBlobs, zero secrets leaked) ---
  exportBackupObject({ includeMedia = true } = {}) {
    this.state.lastBackupAt = Date.now();
    this.queuePersist('meta');
    const s = this.state.settings;
    const mediaBlobs = {};
    if (includeMedia) {
      for (const h of this.listReferencedMediaHashes()) {
        const d = this.getMediaDataUrl(h);
        if (d) mediaBlobs[h] = d;
      }
    }
    const entries = cloneData(Object.values(this.state.entries));
    this._snapshotVersions.set(entries, this.state.webdavDirtyVersion);
    return {
      app: 'mojian',
      schemaVersion: 4,
      exportedAt: Date.now(),
      books: Object.values(this.state.books),
      volumes: Object.values(this.state.volumes),
      entries,
      beams: Object.values(this.state.beams),
      mediaBlobs,
      dailyStats: this.state.dailyStats,
      hourlyStats: this.state.hourlyStats,
      bookDailyStats: this.state.bookDailyStats,
      settings: {
        ignoreWords: Array.isArray(s.ignoreWords) ? s.ignoreWords : [],
        defaultAuthor: s.defaultAuthor || '',
        customPunct: Array.isArray(s.customPunct) ? s.customPunct : [],
        quickWords: Array.isArray(s.quickWords) ? s.quickWords : [],
        dailyGoal: s.dailyGoal,
        showChapterTarget: s.showChapterTarget,
        chapterTargetMin: s.chapterTargetMin,
        chapterTargetMax: s.chapterTargetMax,
        punctPreset: s.punctPreset,
        exportPlatform: s.exportPlatform || 'general',
        milestoneToast: s.milestoneToast,
        keepScreenOn: Boolean(s.keepScreenOn),
        updateMirrorUrl: /^https:\/\//i.test(String(s.updateMirrorUrl || '')) ? String(s.updateMirrorUrl) : '',
      },
    };
  }

  _preserveConflict(source, other, cloud, persist, opts = {}) {
    const existing = Object.values(this.state.entries).some((e) =>
      e.conflictOf === source.id && !e.deletedAt && !e.purged && e.content === source.content);
    if (existing) return null;
    const id = uid('conflict');
    const localLabel = this.settings.deviceName || '本机导入前';
    const remoteLabel = cloud ? '云端版本' : '导入备份版本';
    const detached = Boolean(opts.detachBook);
    this.state.entries[id] = {
      ...cloneData(source), id,
      ...(detached ? { bookId: null, volumeId: null } : {}),
      title: `${source.title || '无题'} [${cloud ? '云端版本' : (detached ? '删书前抢救' : '导入前保留')}]`,
      conflictOf: detached ? null : source.id,
      conflictOrigLabel: cloud ? localLabel : remoteLabel,
      conflictOrigDeviceId: cloud ? this.settings.deviceId : 'import-backup',
      conflictOrigUpdatedAt: Number(other.updatedAt || 0),
      conflictOrigWordCount: countNovelWords(other.content || ''),
      conflictSourceLabel: cloud ? remoteLabel : localLabel,
      conflictSourceDeviceId: cloud ? 'import-backup' : this.settings.deviceId,
      conflictSourceUpdatedAt: Number(source.updatedAt || 0),
      conflictSourceWordCount: countNovelWords(source.content || ''),
      wordCount: countNovelWords(source.content || ''),
      deletedAt: null, deleteBatchId: null, purged: false,
      rev: (source.rev || 1) + 1, baseSeq: 0, serverSeq: 0,
    };
    persist('entries', id);
    return id;
  }

  importBackupObject(data, opts = {}) {
    if (this.storageReadError) throw this.storageReadError;
    if (!data || typeof data !== 'object' || (!data.books && !data.entries)) {
      throw new Error('不是有效的墨笺备份文件');
    }
    let added = 0, merged = 0, conflicts = 0;
    const createdConflictIds = new Set();
    const persist = (col, id) => {
      if (opts.skipDirty) {
        this.queuePersist(col, id);
      } else {
        this.markDirty(col, id);
      }
    };

    if (data.mediaBlobs && typeof data.mediaBlobs === 'object') {
      for (const [hash, dataUrl] of Object.entries(data.mediaBlobs)) {
        if (/^[a-f0-9]{64}$/i.test(hash) && typeof dataUrl === 'string' && VALID_COVER_DATA_URL_RE.test(dataUrl)) {
          this.mediaMap.set(hash, dataUrl);
          globalMediaMap.set(hash, dataUrl);
          if (this.db && this.db.objectStoreNames.contains(STORE_MEDIA)) {
            idbPut(this.db, STORE_MEDIA, { hash, dataUrl, size: dataUrl.length, createdAt: Date.now() }).catch((err) => {
              this.mediaMap.delete(hash);
              globalMediaMap.delete(hash);
              recordDiag('error', 'media', '导入封面附件失败', err?.message || '');
            });
          }
        }
      }
    }

    for (const col of COLLECTIONS) {
      // Backups use arrays. The localStorage fallback uses ID-keyed objects.
      for (const item of Object.values(data[col] || {})) {
        if (!item?.id || Object.prototype.hasOwnProperty.call(Object.prototype, item.id)) continue;
        const cur = this.state[col][item.id];
        if (cur?.purged) continue;
        const newer = !cur || (item.updatedAt || 0) > (cur.updatedAt || 0);
        const accept = item.purged
          ? !cur || cur.deletedAt || (item.updatedAt || 0) >= (cur.updatedAt || 0)
          : newer;
        if (cur && col === 'entries') {
          const local = String(cur.content || '');
          const incoming = String(item.content || '');
          if (local !== incoming) {
            if (accept && local.trim()) {
              const cid = this._preserveConflict(cur, item, false, persist);
              if (cid) { createdConflictIds.add(cid); conflicts++; }
            } else if (!accept && !item.purged && incoming.trim()) {
              const base = this.getWebdavBase(cur.id);
              const localHash = draftHash(local);
              const incomingHash = draftHash(incoming);
              let shouldPreserveCloud = false;
              if (base) {
                // Only preserve cloud when cloud itself diverged from the last WebDAV sync base!
                // If cloud still matches base.contentHash, cloud is unchanged -> zero spurious conflict!
                const remoteChanged = incomingHash !== base.contentHash;
                const localChanged = localHash !== base.contentHash;
                shouldPreserveCloud = remoteChanged && (localChanged || opts.webdavMode || opts.source === 'ls-fallback');
              } else {
                // No common WebDAV baseline (first sync, switched target, or local-dirty/ls-fallback)
                shouldPreserveCloud = Boolean(
                  opts.webdavMode || opts.source === 'ls-fallback'
                  || this.state.dirty.entries[cur.id] || this.hasWebdavPending()
                );
              }
              if (shouldPreserveCloud) {
                const cid = this._preserveConflict(item, cur, true, persist);
                if (cid) { createdConflictIds.add(cid); conflicts++; }
              }
            }
          }
          if (!item.purged && accept) {
            const changed = Object.keys(item).some((key) =>
              !['updatedAt', 'rev', 'serverSeq', 'baseSeq', 'wordCount'].includes(key)
              && JSON.stringify(item[key]) !== JSON.stringify(cur[key]));
            if (!changed) continue;
          }
        }
        if (!accept) continue;
        const seq = {
          serverSeq: cur?.serverSeq || 0,
          baseSeq: cur?.baseSeq || cur?.serverSeq || 0,
          rev: cur ? Math.max(cur.rev || 1, item.rev || 1) + 1 : (item.rev || 1) + 1,
        };
        if (item.purged) {
          this.state[col][item.id] = {
            id: item.id, purged: true, deletedAt: item.deletedAt || cur?.deletedAt || Date.now(),
            updatedAt: item.updatedAt || Date.now(), ...seq,
          };
          if (cur && col === 'books') this.deleteSnapshotsForKey(`booksnap:${item.id}`);
          if (cur && col === 'entries') this.deleteSnapshotsForKey(item.id);
        } else {
          const next = { ...cur, ...item, ...seq };
          if (col === 'entries') next.wordCount = countNovelWords(next.content || '');
          this.state[col][item.id] = next;
        }
        persist(col, item.id);
        if (cur) merged++;
        else added++;
      }
    }

    // Cascade purged books — detach newly rescued conflict copies & rescue any unsynced local drafts before purging!
    const deadBooks = new Set(Object.values(this.state.books).filter((b) => b && b.purged).map((b) => b.id));
    if (deadBooks.size) {
      for (const colName of ['volumes', 'entries']) {
        for (const item of Object.values(this.state[colName])) {
          if (!item || item.purged || !item.bookId || !deadBooks.has(item.bookId)) continue;
          if (colName === 'entries' && createdConflictIds.has(item.id)) {
            // Preserve newly created conflict/recovery copy outside the purged book so it is never erased!
            item.bookId = null;
            item.volumeId = null;
            item.conflictOf = null;
            persist('entries', item.id);
            continue;
          }
          if (colName === 'entries' && String(item.content || '').trim()) {
            const isUnsynced = Boolean(this.state.dirty.entries[item.id] || !item.serverSeq || opts.webdavMode);
            if (isUnsynced) {
              const rid = this._preserveConflict(item, { updatedAt: Date.now(), content: '' }, false, persist, { detachBook: true });
              if (rid) { createdConflictIds.add(rid); conflicts++; }
            }
          }
          this.state[colName][item.id] = {
            id: item.id, purged: true, deletedAt: item.deletedAt || Date.now(), updatedAt: Date.now(),
            rev: (item.rev || 1) + 1, baseSeq: item.baseSeq || item.serverSeq || 0, serverSeq: item.serverSeq || 0,
          };
          persist(colName, item.id);
          if (colName === 'entries') this.deleteSnapshotsForKey(item.id);
        }
      }
    }

    // Schedule background migration of any legacy inline cover images
    if (opts.source !== 'ls-fallback') this.migrateInlineCoverImages().catch(() => {});

    if (data.settings && typeof data.settings === 'object') {
      if (Array.isArray(data.settings.ignoreWords) && data.settings.ignoreWords.length) {
        const curIw = Array.isArray(this.state.settings.ignoreWords) ? this.state.settings.ignoreWords : [];
        this.state.settings.ignoreWords = Array.from(new Set([...curIw, ...data.settings.ignoreWords]));
        this.queuePersist('meta');
      }
      if (!this.state.settings.defaultAuthor && data.settings.defaultAuthor) {
        this.state.settings.defaultAuthor = String(data.settings.defaultAuthor).slice(0, 32);
        this.queuePersist('meta');
      }
      if ((!this.state.settings.customPunct || !this.state.settings.customPunct.length) && Array.isArray(data.settings.customPunct) && data.settings.customPunct.length) {
        this.state.settings.customPunct = data.settings.customPunct.slice(0, 12);
        this.queuePersist('meta');
      }
      if ((!this.state.settings.quickWords || !this.state.settings.quickWords.length) && Array.isArray(data.settings.quickWords) && data.settings.quickWords.length) {
        this.state.settings.quickWords = data.settings.quickWords.slice(0, 12);
        this.queuePersist('meta');
      }
      if (!this.state.settings.updateMirrorUrl && /^https:\/\/[a-z0-9.-]+/i.test(String(data.settings.updateMirrorUrl || ''))) {
        this.state.settings.updateMirrorUrl = String(data.settings.updateMirrorUrl).trim();
        this.queuePersist('meta');
      }
      if (data.settings.exportPlatform && this.state.settings.exportPlatform === 'general') {
        this.state.settings.exportPlatform = String(data.settings.exportPlatform);
        this.queuePersist('meta');
      }
    }

    this.mergeDailyStats(data.dailyStats);
    const hChanged = this.mergeHourlyStats(data.hourlyStats);
    const bChanged = this.mergeBookDailyStats(data.bookDailyStats);
    if (hChanged || bChanged) this.queuePersist('meta');

    return { added, merged, conflicts };
  }
}
