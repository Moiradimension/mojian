// Split IndexedDB v3 storage for 墨笺 v2.0 (books, volumes, entries, beams, snapshots, fonts, media)
// Losslessly migrates legacy v1/v2 records & content-addresses cover images via SHA-256 media store.
import { uid, countNovelWords, dateKey, detectDeviceLabel, sha256Hex } from './utils.js';
import { recordDiag } from './diag.js';

const DB_NAME = 'mojian-db';
const DB_VERSION = 3;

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
    if (!('indexedDB' in window)) return resolve(null);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) db.createObjectStore(STORE_KV);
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

function idbGet(db, storeName, key) {
  return new Promise((resolve) => {
    if (!db) return resolve(undefined);
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(undefined);
  });
}

function idbGetAll(db, storeName) {
  return new Promise((resolve) => {
    if (!db) return resolve([]);
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => resolve([]);
  });
}

function idbGetByIndex(db, storeName, indexName, val) {
  return new Promise((resolve) => {
    if (!db) return resolve([]);
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).index(indexName).getAll(val);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => resolve([]);
  });
}

function idbPut(db, storeName, value, key) {
  return new Promise((resolve, reject) => {
    if (!db) return resolve();
    const tx = db.transaction(storeName, 'readwrite');
    const s = tx.objectStore(storeName);
    if (key !== undefined) s.put(value, key); else s.put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 写入失败'));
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
    this.onStorageError = null;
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
      dirty: { books: {}, volumes: {}, entries: {}, beams: {} },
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

  async init() {
    this.db = await openDb();
    if (!this.db) {
      try {
        const raw = localStorage.getItem('mojian:meta:v2');
        if (raw) Object.assign(this.state, JSON.parse(raw));
      } catch { /* ignore */ }
      this.ensureDefaults();
      return;
    }

    const meta = await idbGet(this.db, STORE_KV, 'meta-v2');
    if (meta && typeof meta === 'object') {
      this.state.dailyStats = meta.dailyStats || {};
      this.state.hourlyStats = meta.hourlyStats || {};
      this.state.bookDailyStats = meta.bookDailyStats || {};
      this.state.dirty = { books: {}, volumes: {}, entries: {}, beams: {}, ...(meta.dirty || {}) };
      this.state.lastPullSeq = meta.lastPullSeq || 0;
      this.state.lastServerStoreId = String(meta.lastServerStoreId || '');
      this.state.lastSyncAt = meta.lastSyncAt || null;
      this.state.lastBackupAt = meta.lastBackupAt || null;
      this.state.lastBookId = meta.lastBookId || null;
      this.state.lastEntryId = meta.lastEntryId || null;
      this.state.customFonts = meta.customFonts || [];
      this.state.settings = {
        ...DEFAULT_SETTINGS,
        ...(meta.settings || {}),
        webdavLocal: { ...DEFAULT_SETTINGS.webdavLocal, ...(meta.settings?.webdavLocal || {}) },
      };

      const [books, volumes, entries, beams, mediaRows] = await Promise.all([
        idbGetAll(this.db, STORE_BOOKS),
        idbGetAll(this.db, STORE_VOLUMES),
        idbGetAll(this.db, STORE_ENTRIES),
        idbGetAll(this.db, STORE_BEAMS),
        this.db.objectStoreNames.contains(STORE_MEDIA) ? idbGetAll(this.db, STORE_MEDIA) : Promise.resolve([]),
      ]);
      for (const b of books) this.state.books[b.id] = b;
      for (const v of volumes) this.state.volumes[v.id] = v;
      for (const e of entries) this.state.entries[e.id] = e;
      for (const bm of beams) this.state.beams[bm.id] = bm;
      for (const m of mediaRows) {
        if (m?.hash && m?.dataUrl) {
          this.mediaMap.set(m.hash, m.dataUrl);
          globalMediaMap.set(m.hash, m.dataUrl);
        }
      }
      // Clean up legacy v1 giant blob key if still sitting around
      idbDelete(this.db, STORE_KV, 'state').catch(() => {});
    } else {
      const legacy = await idbGet(this.db, STORE_KV, 'state');
      if (legacy && typeof legacy === 'object') {
        this.state.books = legacy.books || {};
        this.state.volumes = legacy.volumes || {};
        this.state.entries = legacy.entries || {};
        this.state.beams = legacy.beams || {};
        this.state.dailyStats = legacy.dailyStats || {};
        this.state.dirty = { books: {}, volumes: {}, entries: {}, beams: {}, ...(legacy.dirty || {}) };
        this.state.lastPullSeq = legacy.lastPullSeq || 0;
        this.state.lastSyncAt = legacy.lastSyncAt || null;
        this.state.lastBookId = legacy.lastBookId || null;
        this.state.lastEntryId = legacy.lastEntryId || null;
        this.state.settings = {
          ...DEFAULT_SETTINGS,
          ...(legacy.settings || {}),
          webdavLocal: { ...DEFAULT_SETTINGS.webdavLocal, ...(legacy.settings?.webdavLocal || {}) },
        };
        for (const col of ['books', 'volumes', 'entries', 'beams']) {
          for (const id of Object.keys(this.state[col])) this.pendingWrites[col].add(id);
        }
        this.pendingWrites.meta = true;
        await this.flush();
        await idbDelete(this.db, STORE_KV, 'state');
      }
    }

    await this.migrateInlineCoverImages();
    this.ensureDefaults();
    this.hydrateSecretsFromKeystore();
  }

  // Content-addressed media store for cover images (keeps books JSON tiny & deduplicated across snapshots)
  async putMediaDataUrl(dataUrl) {
    if (!dataUrl || typeof dataUrl !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/i.test(dataUrl)) {
      return '';
    }
    const hash = await sha256Hex(dataUrl);
    this.mediaMap.set(hash, dataUrl);
    globalMediaMap.set(hash, dataUrl);
    if (this.db && this.db.objectStoreNames.contains(STORE_MEDIA)) {
      try {
        await idbPut(this.db, STORE_MEDIA, {
          hash,
          dataUrl,
          size: dataUrl.length,
          createdAt: Date.now(),
        });
      } catch (err) {
        recordDiag('error', 'media', '保存封面附件失败', err?.message || '');
      }
    }
    return hash;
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
    let migrated = false;
    for (const b of Object.values(this.state.books)) {
      if (!b || b.purged || !b.cover || typeof b.cover !== 'object') continue;
      if (typeof b.cover.image === 'string' && /^data:image\/(jpeg|png|webp);base64,/i.test(b.cover.image)) {
        const hash = await this.putMediaDataUrl(b.cover.image);
        if (hash) {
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
      if (migrated) this.queuePersist('meta');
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
      this.pendingDeletes[colName].add(id);
      this.pendingWrites[colName].delete(id);
    }
    this.scheduleSave();
  }

  scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 180);
  }

  async flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }

    this.saveSecretsToKeystore();
    const hasKeystore = Boolean(globalThis.AndroidBridge?.secureSet);
    const persistedSettings = hasKeystore
      ? {
          ...this.state.settings,
          syncToken: '',
          webdavLocal: { ...(this.state.settings.webdavLocal || {}), password: '', e2eeKey: '' },
        }
      : this.state.settings;

    const metaSnapshot = {
      dailyStats: this.state.dailyStats,
      hourlyStats: this.state.hourlyStats,
      bookDailyStats: this.state.bookDailyStats,
      dirty: this.state.dirty,
      lastPullSeq: this.state.lastPullSeq,
      lastServerStoreId: this.state.lastServerStoreId || '',
      lastSyncAt: this.state.lastSyncAt,
      lastBackupAt: this.state.lastBackupAt,
      lastBookId: this.state.lastBookId,
      lastEntryId: this.state.lastEntryId,
      customFonts: this.state.customFonts,
      settings: persistedSettings,
    };

    if (!this.db) {
      try {
        localStorage.setItem('mojian:meta:v2', JSON.stringify(this.state));
      } catch (err) {
        recordDiag('error', 'storage', 'localStorage 写入失败', err?.message || '');
        this.onStorageError?.(err);
      }
      return;
    }

    const toWrite = {};
    const toDelete = {};
    for (const col of ['books', 'volumes', 'entries', 'beams']) {
      toWrite[col] = Array.from(this.pendingWrites[col]);
      this.pendingWrites[col].clear();
      toDelete[col] = Array.from(this.pendingDeletes[col]);
      this.pendingDeletes[col].clear();
    }
    const writeMeta = this.pendingWrites.meta;
    this.pendingWrites.meta = false;

    const totalOps = (writeMeta ? 1 : 0)
      + Object.values(toWrite).reduce((s, a) => s + a.length, 0)
      + Object.values(toDelete).reduce((s, a) => s + a.length, 0);
    if (!totalOps) return;

    const restorePending = (err) => {
      if (writeMeta) this.pendingWrites.meta = true;
      for (const col of ['books', 'volumes', 'entries', 'beams']) {
        for (const id of toWrite[col]) this.pendingWrites[col].add(id);
        for (const id of toDelete[col]) this.pendingDeletes[col].add(id);
      }
      const msg = err?.name === 'QuotaExceededError'
        ? '设备本地存储空间不足，请立即导出 .JSON 备份并清理无用快照/字体'
        : (err?.message || '本地数据库写入中断');
      recordDiag('error', 'idb', msg, err?.name || '');
      this.onStorageError?.(new Error(msg));
    };

    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      try {
        const storeNames = [STORE_KV, STORE_BOOKS, STORE_VOLUMES, STORE_ENTRIES, STORE_BEAMS];
        const tx = this.db.transaction(storeNames, 'readwrite');
        if (writeMeta) tx.objectStore(STORE_KV).put(metaSnapshot, 'meta-v2');
        for (const col of ['books', 'volumes', 'entries', 'beams']) {
          const os = tx.objectStore(ENTITY_STORES[col]);
          for (const id of toWrite[col]) {
            const item = this.state[col][id];
            if (item) os.put(item);
          }
          for (const id of toDelete[col]) {
            os.delete(id);
          }
        }
        tx.oncomplete = () => done();
        tx.onerror = () => { restorePending(tx.error); done(); };
        tx.onabort = () => { restorePending(tx.error || new Error('QuotaExceededError')); done(); };
      } catch (err) {
        restorePending(err);
        done();
      }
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

  markDirty(colName, id) {
    if (!this.state.dirty[colName]) this.state.dirty[colName] = {};
    this.state.dirty[colName][id] = true;
    this.pendingWrites.meta = true;
    this.queuePersist(colName, id);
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
    this.markDirty('books', id);
    return b;
  }

  deleteBook(id) {
    const now = Date.now();
    const b = this.state.books[id];
    if (!b) return;
    b.deletedAt = now;
    b.updatedAt = now;
    b.rev = (b.rev || 1) + 1;
    this.markDirty('books', id);
    for (const v of Object.values(this.state.volumes)) {
      if (v.bookId === id && !v.deletedAt) {
        v.deletedAt = now; v.updatedAt = now; v.rev = (v.rev || 1) + 1;
        this.markDirty('volumes', v.id);
      }
    }
    for (const e of Object.values(this.state.entries)) {
      if (e.bookId === id && !e.deletedAt) {
        e.deletedAt = now; e.updatedAt = now; e.rev = (e.rev || 1) + 1;
        this.markDirty('entries', e.id);
      }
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
    this.markDirty('volumes', id);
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
    const b = this.state.books[id];
    if (!b || b.purged) return;
    const now = Date.now();
    b.deletedAt = null; b.updatedAt = now; b.rev = (b.rev || 1) + 1;
    this.markDirty('books', id);
    for (const v of Object.values(this.state.volumes)) {
      if (v.bookId === id && v.deletedAt && !v.purged) {
        v.deletedAt = null; v.updatedAt = now; v.rev = (v.rev || 1) + 1;
        this.markDirty('volumes', v.id);
      }
    }
    for (const e of Object.values(this.state.entries)) {
      if (e.bookId === id && e.deletedAt && !e.purged) {
        e.deletedAt = null; e.updatedAt = now; e.rev = (e.rev || 1) + 1;
        this.markDirty('entries', e.id);
      }
    }
  }

  async deleteSnapshotsForKey(entryKey) {
    if (!this.db || !entryKey) return;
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

  createEntry({ bookId = null, volumeId = null, title = '', content = '', kind = 'chapter', status = 'draft', tags = [], clueStatus = '', clueChapter = '', boundOutlineId = '', synopsis = '', pov = '', storyTime = '', authorNote = '', targetWords = 0, order = null }, { trackWords = false } = {}) {
    const now = Date.now();
    const id = uid('entry');
    const siblings = this.listEntries({ bookId, volumeId, kind });
    const entry = {
      id, bookId, volumeId, title, content, kind, status, tags,
      clueStatus, clueChapter, boundOutlineId,
      synopsis, pov, storyTime, authorNote, targetWords: Number(targetWords) || 0,
      annotations: [],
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
    this.markDirty('entries', id);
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
    e.deletedAt = null;
    e.updatedAt = Date.now();
    e.rev = (e.rev || 1) + 1;
    if (e.bookId && this.state.books[e.bookId]?.deletedAt && !this.state.books[e.bookId]?.purged) {
      this.state.books[e.bookId].deletedAt = null;
      this.state.books[e.bookId].updatedAt = Date.now();
      this.markDirty('books', e.bookId);
    }
    if (e.volumeId && this.state.volumes[e.volumeId]?.deletedAt && !this.state.volumes[e.volumeId]?.purged) {
      this.state.volumes[e.volumeId].deletedAt = null;
      this.state.volumes[e.volumeId].updatedAt = Date.now();
      this.markDirty('volumes', e.volumeId);
    }
    this.markDirty('entries', id);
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
  recordWordDelta(delta, bookId = null) {
    if (delta === 0 || Math.abs(delta) > 15000) return;
    const now = new Date();
    const key = dateKey(now.getTime());
    const cur = this.state.dailyStats[key] || { words: 0, netWords: 0, grossWords: 0, goal: this.state.settings.dailyGoal || 2000 };
    cur.netWords = Math.max(0, Number(cur.netWords ?? cur.words ?? 0) + delta);
    if (delta > 0) {
      cur.grossWords = Number(cur.grossWords || 0) + delta;
      const h = String(now.getHours());
      this.state.hourlyStats[h] = Number(this.state.hourlyStats[h] || 0) + delta;
    }
    if (bookId) {
      if (!this.state.bookDailyStats[key]) this.state.bookDailyStats[key] = {};
      this.state.bookDailyStats[key][bookId] = Math.max(0, Number(this.state.bookDailyStats[key][bookId] || 0) + delta);
    }
    cur.words = cur.netWords;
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
    await idbDelete(this.db, STORE_FONTS, id);
    this.state.customFonts = (this.state.customFonts || []).filter((f) => f.id !== id);
    if (this.state.settings.fontFamily === `custom:${id}`) this.state.settings.fontFamily = 'sans';
    this.queuePersist('meta');
  }

  // --- Snapshots (Pooled retention: manual/pre-leave/restore protected from auto eviction!) ---
  async saveSnapshot(entry, reason = 'auto') {
    if (!entry || !entry.id) return null;
    const existing = await this.listSnapshots(entry.id);
    if (existing[0] && existing[0].content === entry.content && existing[0].title === entry.title && existing[0].reason === reason) {
      return existing[0];
    }
    const snap = {
      id: uid('snap'), entryId: entry.id, title: entry.title || '', content: entry.content || '',
      wordCount: countNovelWords(entry.content || ''), reason, createdAt: Date.now(),
    };
    try {
      await idbPut(this.db, STORE_SNAPSHOTS, snap);
    } catch (err) {
      recordDiag('error', 'snapshot', '快照写入失败', err?.message || '');
      return null;
    }
    const all = await this.listSnapshots(entry.id);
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
    if (!book || !this.db) return null;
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

  async restoreBookSnapshot(snapId) {
    if (!this.db) return null;
    const snap = await idbGet(this.db, STORE_SNAPSHOTS, snapId);
    if (!snap?.payload?.book) return null;
    const now = Date.now();
    const { book, volumes, entries } = snap.payload;
    await this.saveBookSnapshot(book.id, '回滚前自动留档');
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
      snapEntryIds.add(e.id);
      const curE = this.state.entries[e.id];
      const eSeq = curE?.serverSeq || 0;
      this.state.entries[e.id] = { ...e, deletedAt: e.deletedAt || null, purged: false, wordCount: countNovelWords(e.content), updatedAt: now, rev: (curE?.rev || 1) + 1, serverSeq: eSeq, baseSeq: eSeq };
      this.markDirty('entries', e.id);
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

    await this.flush();
    return { chapters: snap.chapterCount, words: snap.wordCount };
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
    return {
      app: 'mojian',
      schemaVersion: 4,
      exportedAt: Date.now(),
      books: Object.values(this.state.books),
      volumes: Object.values(this.state.volumes),
      entries: Object.values(this.state.entries),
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

  importBackupObject(data) {
    if (!data || typeof data !== 'object' || (!data.books && !data.entries)) {
      throw new Error('不是有效的墨笺备份文件');
    }
    let added = 0, merged = 0, conflicts = 0;

    if (data.mediaBlobs && typeof data.mediaBlobs === 'object') {
      for (const [hash, dataUrl] of Object.entries(data.mediaBlobs)) {
        if (/^[a-f0-9]{64}$/i.test(hash) && typeof dataUrl === 'string' && /^data:image\/(jpeg|png|webp);base64,/i.test(dataUrl)) {
          this.mediaMap.set(hash, dataUrl);
          globalMediaMap.set(hash, dataUrl);
          if (this.db && this.db.objectStoreNames.contains(STORE_MEDIA)) {
            idbPut(this.db, STORE_MEDIA, { hash, dataUrl, size: dataUrl.length, createdAt: Date.now() }).catch(() => {});
          }
        }
      }
    }

    for (const colName of ['books', 'volumes', 'beams']) {
      for (const item of data[colName] || []) {
        if (!item?.id) continue;
        const cur = this.state[colName][item.id];
        if (item.purged) {
          if (!cur) {
            this.state[colName][item.id] = { id: item.id, purged: true, deletedAt: item.deletedAt || Date.now(), updatedAt: item.updatedAt || Date.now(), rev: item.rev || 1, baseSeq: 0, serverSeq: 0 };
          } else if (!cur.purged && ((item.updatedAt || 0) >= (cur.updatedAt || 0) || cur.deletedAt)) {
            this.state[colName][item.id] = { id: item.id, purged: true, deletedAt: item.deletedAt || cur.deletedAt || Date.now(), updatedAt: item.updatedAt || Date.now(), rev: (cur.rev || 1) + 1, baseSeq: cur.serverSeq || 0, serverSeq: cur.serverSeq || 0 };
            this.markDirty(colName, item.id); merged++;
            if (colName === 'books') this.deleteSnapshotsForKey(`booksnap:${item.id}`);
          }
          continue;
        }
        if (cur?.purged) continue;
        if (!cur) {
          this.state[colName][item.id] = { ...item, baseSeq: 0, serverSeq: 0 };
          this.markDirty(colName, item.id); added++;
        } else if ((item.updatedAt || 0) > (cur.updatedAt || 0)) {
          this.state[colName][item.id] = { ...cur, ...item, baseSeq: cur.serverSeq || 0 };
          this.markDirty(colName, item.id); merged++;
        }
      }
    }

    for (const item of data.entries || []) {
      if (!item?.id) continue;
      const cur = this.state.entries[item.id];
      if (item.purged) {
        if (!cur) {
          this.state.entries[item.id] = { id: item.id, purged: true, deletedAt: item.deletedAt || Date.now(), updatedAt: item.updatedAt || Date.now(), rev: item.rev || 1, baseSeq: 0, serverSeq: 0 };
        } else if (!cur.purged && (cur.deletedAt || (item.updatedAt || 0) >= (cur.updatedAt || 0))) {
          this.state.entries[item.id] = { id: item.id, purged: true, deletedAt: item.deletedAt || cur.deletedAt || Date.now(), updatedAt: item.updatedAt || Date.now(), rev: (cur.rev || 1) + 1, baseSeq: cur.serverSeq || 0, serverSeq: cur.serverSeq || 0 };
          this.markDirty('entries', item.id); merged++;
          this.deleteSnapshotsForKey(item.id);
        }
        continue;
      }
      if (cur?.purged) continue;
      if (!cur) {
        this.state.entries[item.id] = { ...item, baseSeq: 0, serverSeq: 0, wordCount: countNovelWords(item.content) };
        this.markDirty('entries', item.id); added++;
      } else {
        const textDiff = cur.content !== item.content || cur.title !== item.title;
        const metaDiff = Boolean(cur.deletedAt) !== Boolean(item.deletedAt)
          || cur.volumeId !== item.volumeId
          || cur.bookId !== item.bookId
          || cur.status !== item.status
          || cur.clueStatus !== item.clueStatus
          || (cur.clueChapter || '') !== (item.clueChapter || '')
          || (cur.boundOutlineId || '') !== (item.boundOutlineId || '')
          || (cur.synopsis || '') !== (item.synopsis || '')
          || (cur.pov || '') !== (item.pov || '')
          || (cur.storyTime || '') !== (item.storyTime || '')
          || (cur.authorNote || '') !== (item.authorNote || '')
          || Number(cur.targetWords || 0) !== Number(item.targetWords || 0)
          || Number(cur.order ?? 0) !== Number(item.order ?? 0)
          || Boolean(cur.pinned) !== Boolean(item.pinned)
          || (cur.conflictOf || '') !== (item.conflictOf || '')
          || JSON.stringify(cur.tags || []) !== JSON.stringify(item.tags || [])
          || JSON.stringify(cur.annotations || []) !== JSON.stringify(item.annotations || []);
        if ((textDiff || metaDiff) && (item.updatedAt || 0) > (cur.updatedAt || 0)) {
          if (textDiff && cur.content && item.content && cur.content !== item.content) {
            const copyId = uid('conflict');
            this.state.entries[copyId] = {
              ...cur,
              id: copyId,
              title: `${cur.title || '无题'} [导入前保留]`,
              conflictOf: cur.id,
              conflictOrigLabel: '导入备份版本',
              conflictOrigDeviceId: 'import-backup',
              conflictOrigUpdatedAt: Number(item.updatedAt || 0),
              conflictOrigWordCount: countNovelWords(item.content),
              conflictSourceLabel: this.state.settings.deviceName || '本机导入前',
              conflictSourceDeviceId: this.state.settings.deviceId || '',
              conflictSourceUpdatedAt: Number(cur.updatedAt || 0),
              conflictSourceWordCount: countNovelWords(cur.content),
              deletedAt: null,
              baseSeq: 0,
              serverSeq: 0,
            };
            this.markDirty('entries', copyId); conflicts++;
          }
          this.state.entries[item.id] = { ...cur, ...item, wordCount: countNovelWords(item.content), baseSeq: cur.serverSeq || 0 };
          this.markDirty('entries', item.id); merged++;
        }
      }
    }

    // Cascade purged books so imported backups can't leave orphaned ghost entries
    const deadBooks = new Set(Object.values(this.state.books).filter((b) => b && b.purged).map((b) => b.id));
    if (deadBooks.size) {
      for (const colName of ['volumes', 'entries']) {
        for (const item of Object.values(this.state[colName])) {
          if (item && !item.purged && item.bookId && deadBooks.has(item.bookId)) {
            this.state[colName][item.id] = { id: item.id, purged: true, deletedAt: item.deletedAt || Date.now(), updatedAt: Date.now(), rev: (item.rev || 1) + 1, baseSeq: item.serverSeq || 0, serverSeq: item.serverSeq || 0 };
            this.markDirty(colName, item.id);
            if (colName === 'entries') this.deleteSnapshotsForKey(item.id);
          }
        }
      }
    }

    // Schedule background migration of any legacy inline cover images
    this.migrateInlineCoverImages().catch(() => {});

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

    if (data.dailyStats && typeof data.dailyStats === 'object') {
      for (const [k, v] of Object.entries(data.dailyStats)) {
        const cur = this.state.dailyStats[k] || { words: 0, netWords: 0, grossWords: 0, goal: 2000 };
        this.state.dailyStats[k] = {
          words: Math.max(Number(cur.words || 0), Number(v?.words || 0)),
          netWords: Math.max(Number(cur.netWords || 0), Number(v?.netWords ?? v?.words ?? 0)),
          grossWords: Math.max(Number(cur.grossWords || 0), Number(v?.grossWords || 0)),
          goal: Number(v?.goal || cur.goal || 2000),
          updatedAt: Date.now(),
        };
      }
      this.queuePersist('meta');
    }
    if (this.mergeHourlyStats(data.hourlyStats) || this.mergeBookDailyStats(data.bookDailyStats)) {
      this.queuePersist('meta');
    }

    return { added, merged, conflicts };
  }
}
