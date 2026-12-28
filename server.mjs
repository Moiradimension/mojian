import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import zlib from 'node:zlib';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.MOJIAN_DATA_DIR
  ? path.resolve(process.env.MOJIAN_DATA_DIR)
  : path.join(__dirname, 'data');
const MIRROR_DIR = path.join(DATA_DIR, '作品文件');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'snapshots');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const MIRROR_MAP_PATH = path.join(DATA_DIR, 'mirror_map.json');
const TOMBSTONE_TTL_MS = 90 * 24 * 3600 * 1000;

// Simple PIN brute-force rate limiter (per client IP, bounded to 512 entries)
const pairAttempts = new Map();
function prunePairAttempts() {
  const now = Date.now();
  for (const [k, rec] of pairAttempts.entries()) {
    if ((!rec.lockUntil || now >= rec.lockUntil) && now - rec.windowStart > 10 * 60 * 1000) {
      pairAttempts.delete(k);
    }
  }
  while (pairAttempts.size >= 512) {
    const oldest = pairAttempts.keys().next().value;
    if (oldest === undefined) break;
    pairAttempts.delete(oldest);
  }
}
function checkPairRateLimit(ip) {
  const now = Date.now();
  const rec = pairAttempts.get(ip);
  if (!rec) return { ok: true };
  if (rec.lockUntil && now < rec.lockUntil) {
    return { ok: false, retrySec: Math.ceil((rec.lockUntil - now) / 1000) };
  }
  if (now - rec.windowStart > 10 * 60 * 1000) {
    pairAttempts.delete(ip);
    return { ok: true };
  }
  return { ok: true };
}
function recordPairFailure(ip) {
  if (pairAttempts.size >= 512) prunePairAttempts();
  const now = Date.now();
  const rec = pairAttempts.get(ip) || { count: 0, windowStart: now, lockUntil: 0 };
  rec.count++;
  if (rec.count >= 6) rec.lockUntil = now + 5 * 60 * 1000;
  pairAttempts.set(ip, rec);
}
function clearPairFailure(ip) {
  pairAttempts.delete(ip);
}

const PORT = Number(process.env.PORT || 3780);
const DISCOVER_PORT = Number(process.env.MOJIAN_DISCOVER_PORT || 3781);
const HOST = process.env.HOST || '0.0.0.0';
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '2.0.0';
  } catch {
    return '2.0.0';
  }
})();
let updateCache = { at: 0, data: null };
function compareSemverSimple(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}
const MAX_BODY_BYTES = 25 * 1024 * 1024; // 25 MB safety cap

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function atomicWrite(filePath, content) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.warn(`[warn] 读取 ${filePath} 失败，使用默认值:`, err.message);
    return fallback;
  }
}

function randomId() {
  return crypto.randomUUID();
}

function randomPin() {
  return String(crypto.randomInt(1000, 10000));
}

function randomToken() {
  return crypto.randomBytes(12).toString('base64url');
}

function hashText(str) {
  return crypto.createHash('sha1').update(String(str ?? ''), 'utf8').digest('hex').slice(0, 16);
}

function countNovelWords(text) {
  if (!text) return 0;
  // Standard Chinese writing count: non-whitespace chars
  return text.replace(/\s+/g, '').length;
}

function sanitizeFilename(name, fallback = '未命名') {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\.+$/g, '')
    .trim()
    .slice(0, 60);
  return cleaned || fallback;
}

function pad3(n) {
  return String(Math.max(1, Number(n) || 1)).padStart(3, '0');
}

function formatShortTime(ts) {
  const d = new Date(ts || Date.now());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatDateKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Config & Store Initialization
// ---------------------------------------------------------------------------
ensureDir(DATA_DIR);
ensureDir(BACKUP_DIR);
ensureDir(SNAPSHOTS_DIR);
ensureDir(MEDIA_DIR);
ensureDir(MIRROR_DIR);

function loadConfig() {
  const existing = readJson(CONFIG_PATH, null);
  const cfg = existing && typeof existing === 'object' ? existing : {};
  let changed = false;
  if (!cfg.pairToken) {
    cfg.pairToken = randomToken();
    changed = true;
  }
  if (!cfg.pairPin) {
    cfg.pairPin = randomPin();
    changed = true;
  }
  if (!cfg.webdav || typeof cfg.webdav !== 'object') {
    cfg.webdav = { url: '', username: '', password: '', remotePath: 'mojian/mojian-sync.json', e2eeKey: '', lastEtag: '', autoSync: false };
    changed = true;
  } else if (cfg.webdav.e2eeKey === undefined) {
    cfg.webdav.e2eeKey = '';
    changed = true;
  }
  if (cfg.updateMirrorUrl === undefined) {
    cfg.updateMirrorUrl = '';
    changed = true;
  }
  if (changed) atomicWrite(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  return cfg;
}

function sha256HexStr(str) {
  return crypto.createHash('sha256').update(String(str ?? ''), 'utf8').digest('hex');
}
function sha256HexBuf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function isValidMediaHash(h) {
  return typeof h === 'string' && /^[a-f0-9]{64}$/.test(h);
}
function mediaFilePath(hash) {
  return path.join(MEDIA_DIR, `${hash}.bin`);
}
function readMediaDataUrl(hash) {
  if (!isValidMediaHash(hash)) return '';
  const fp = mediaFilePath(hash);
  if (!fs.existsSync(fp)) return '';
  try { return fs.readFileSync(fp, 'utf8'); } catch { return ''; }
}
function writeMediaDataUrl(hash, dataUrl) {
  if (!isValidMediaHash(hash)) throw new Error('非法媒体哈希');
  if (typeof dataUrl !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/i.test(dataUrl)) {
    throw new Error('仅支持 JPEG/PNG/WebP 图片数据');
  }
  if (dataUrl.length > 2.5 * 1024 * 1024) throw new Error('封面图片过大');
  if (sha256HexStr(dataUrl) !== hash) throw new Error('媒体内容与哈希校验不匹配');
  atomicWrite(mediaFilePath(hash), dataUrl);
}
function deleteEntrySnapshotsFile(entryId) {
  try {
    const fp = entrySnapFile(entryId);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch { /* ignore */ }
}

function defaultStore() {
  return {
    schemaVersion: 1,
    storeId: randomId(),
    globalSeq: 0,
    seeded: false,
    books: {},
    volumes: {},
    entries: {},
    beams: {},
    snapshots: {},
    dailyStats: {},
    hourlyStats: {},
    bookDailyStats: {},
    devices: {},
    lastWebdavSyncAt: null,
    lastWebdavStatus: null,
  };
}

const config = loadConfig();
const rawLoadedStore = readJson(STORE_PATH, null);
const needsStoreIdMigration = Boolean(rawLoadedStore && typeof rawLoadedStore === 'object' && (!rawLoadedStore.storeId || typeof rawLoadedStore.storeId !== 'string'));
let store = { ...defaultStore(), ...(rawLoadedStore && typeof rawLoadedStore === 'object' ? rawLoadedStore : {}) };
if (!store.storeId || typeof store.storeId !== 'string') store.storeId = randomId();
for (const key of ['books', 'volumes', 'entries', 'beams', 'dailyStats', 'hourlyStats', 'bookDailyStats', 'devices']) {
  if (!store[key] || typeof store[key] !== 'object') store[key] = {};
}
if (needsStoreIdMigration) {
  atomicWrite(STORE_PATH, JSON.stringify(store));
}

// Per-entry snapshot file helpers (keeps store.json tiny & fast even at 2M words!)
function entrySnapFile(entryId) {
  return path.join(SNAPSHOTS_DIR, `${sanitizeFilename(entryId, 'unknown')}.json`);
}
function readEntrySnapshots(entryId) {
  const list = readJson(entrySnapFile(entryId), []);
  return Array.isArray(list) ? list : [];
}
function writeEntrySnapshots(entryId, list) {
  atomicWrite(entrySnapFile(entryId), JSON.stringify(list));
}
// Lossless migration: move legacy inline store.snapshots into data/snapshots/<id>.json
if (store.snapshots && typeof store.snapshots === 'object' && Object.keys(store.snapshots).length > 0) {
  const grouped = new Map();
  for (const s of Object.values(store.snapshots)) {
    if (!s?.entryId) continue;
    if (!grouped.has(s.entryId)) grouped.set(s.entryId, []);
    grouped.get(s.entryId).push(s);
  }
  for (const [eid, list] of grouped.entries()) {
    const merged = [...readEntrySnapshots(eid), ...list]
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 30);
    writeEntrySnapshots(eid, merged);
  }
  store.snapshots = {};
  atomicWrite(STORE_PATH, JSON.stringify(store));
} else {
  store.snapshots = {};
}

// Prune very old purged tombstones (> 90 days) so store stays lean
function pruneOldTombstones() {
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  for (const colName of ['books', 'volumes', 'entries', 'beams']) {
    const col = store[colName];
    for (const [id, item] of Object.entries(col)) {
      if (item?.purged && Number(item.updatedAt || 0) < cutoff) {
        delete col[id];
      }
    }
  }
}
pruneOldTombstones();
let mirrorMap = readJson(MIRROR_MAP_PATH, {});
let saveTimer = null;
let mirrorTimer = null;
let lastBackupDay = '';

function seedIfEmpty() {
  if (store.seeded) return;
  if (Object.keys(store.books).length > 0 || Object.keys(store.entries).length > 0) {
    store.seeded = true;
    return;
  }
  const now = Date.now();
  const bookId = 'book-demo-fogport';
  const volMain = 'vol-demo-1';
  const volOutline = 'vol-demo-outline';
  const volChar = 'vol-demo-char';
  const volWorld = 'vol-demo-world';

  const ch1 = [
    '　　雾是从凌晨三点涨起来的。',
    '',
    '　　林舟坐在灯塔二楼的木桌前，面前摊开一本边角卷起的航海志。煤油灯的灯芯被剪得很短，只够照亮纸面上那一行褪色的字——“逢七日大潮，旧港钟声自水下来。”',
    '',
    '　　窗外没有船笛，也没有海鸟。只有铁皮雨棚上偶尔滑落一滴水，“嗒”地敲在石阶上，像谁在替他数着时间。',
    '',
    '　　他伸手按住书页，在空白处写下今晚的第一句笔记：“如果钟声真的来自水下，那上一次听见它的人，后来去了哪里？”',
    '',
    '　　——',
    '　　（这是一篇示例章节，你可以直接改写，或者回到书架新建自己的作品。）',
  ].join('\n');

  store.books[bookId] = {
    id: bookId,
    title: '示例 · 雾港手记',
    subtitle: '悬疑 / 志怪 · 可直接删除或改写',
    genre: '悬疑',
    targetWords: 100000,
    order: 0,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    rev: 1,
    serverSeq: ++store.globalSeq,
    deviceId: 'seed',
  };

  const vols = [
    [volMain, '第一卷 · 听钟', 'chapter', 0],
    [volOutline, '大纲与细纲', 'outline', 1],
    [volChar, '人物档案', 'character', 2],
    [volWorld, '设定与伏笔', 'world', 3],
  ];
  for (const [id, title, kind, order] of vols) {
    store.volumes[id] = {
      id, bookId, title, kind, order,
      createdAt: now, updatedAt: now, deletedAt: null,
      rev: 1, serverSeq: ++store.globalSeq, deviceId: 'seed',
    };
  }

  const seedEntries = [
    {
      id: 'entry-demo-ch1',
      bookId,
      volumeId: volMain,
      title: '第一章 凌晨三点的雾',
      content: ch1,
      status: 'draft',
      kind: 'chapter',
      order: 0,
      tags: ['开篇'],
    },
    {
      id: 'entry-demo-outline',
      bookId,
      volumeId: volOutline,
      title: '第一卷结构卡',
      content: '【起】林舟接替失踪的守塔人，发现旧航海志里记录的“水下钟声”。\n【承】每逢七日大潮，镇上都会有一件遗失的旧物被冲上码头。\n【转】林舟认出一只停在三点零七分的怀表，表盖内侧刻着自己的名字。\n【合】雾散前，他决定顺着退潮后的石阶走下去。',
      status: 'wip',
      kind: 'outline',
      order: 0,
      tags: ['卷纲'],
    },
    {
      id: 'entry-demo-char1',
      bookId,
      volumeId: volChar,
      title: '林舟（主角）',
      content: '身份：新任守塔人 / 前旧书修复师\n性格：克制、爱做纸质笔记、遇事先观察细节\n核心欲望：查清兄长三年前离开雾港的真相\n随身物品：一只无指针的铜壳罗盘、黑色钢笔',
      status: 'done',
      kind: 'character',
      order: 0,
      tags: ['主角'],
    },
    {
      id: 'entry-demo-world1',
      bookId,
      volumeId: volWorld,
      title: '伏笔 · 停在 03:07 的怀表',
      content: '在第 1 章灯塔钟声出现时先埋下“三点起雾”的时间锚点。\n预计第 5 章回收：旧港沉没前最后一次报时正是 03:07。',
      status: 'wip',
      kind: 'world',
      order: 0,
      tags: ['伏笔', '未回收'],
    },
    {
      id: 'entry-demo-idea1',
      bookId: null,
      volumeId: null,
      title: '一句不错的对白',
      content: '“你记住的不是那天发生的事，而是你每次讲起它时，替自己补上的那一半。”',
      status: 'draft',
      kind: 'idea',
      order: 0,
      tags: ['台词', '灵感'],
    },
  ];

  for (const e of seedEntries) {
    store.entries[e.id] = {
      ...e,
      wordCount: countNovelWords(e.content),
      pinned: false,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      rev: 1,
      serverSeq: ++store.globalSeq,
      deviceId: 'seed',
    };
  }

  store.beams['beam-demo-1'] = {
    id: 'beam-demo-1',
    text: '欢迎使用「墨笺」快传板：手机和电脑在同一 Wi-Fi 下扫码配对后，在这里发一句台词、链接或段落，另一端立刻就能看到并一键复制。',
    deviceLabel: '墨笺提示',
    deviceId: 'seed',
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: ++store.globalSeq,
  };

  store.seeded = true;
  persistStoreImmediate();
  scheduleMirror();
}

function persistStoreImmediate() {
  atomicWrite(STORE_PATH, JSON.stringify(store));
  const today = formatDateKey();
  if (lastBackupDay !== today) {
    lastBackupDay = today;
    const backupFile = path.join(BACKUP_DIR, `store-${today}.json`);
    if (!fs.existsSync(backupFile)) {
      atomicWrite(backupFile, JSON.stringify(store));
      pruneOldBackups();
    }
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      persistStoreImmediate();
    } catch (err) {
      console.error('[error] 写入 store.json 失败:', err);
    }
  }, 300);
}

function pruneOldBackups() {
  try {
    const all = fs.readdirSync(BACKUP_DIR).filter((f) => f.startsWith('store-') && f.endsWith('.json'));
    const daily = all.filter((f) => /^store-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
    const preRestore = all.filter((f) => f.startsWith('store-prerestore-')).sort().reverse();
    for (const f of daily.slice(30)) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch { /* ignore */ }
    }
    for (const f of preRestore.slice(10)) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function syncMirrorToDisk() {
  try {
    ensureDir(MIRROR_DIR);
    const nextMap = {};

    const kindFolderName = {
      chapter: '正文',
      outline: '大纲',
      character: '人物',
      world: '设定',
      idea: '灵感速记',
    };

    const entries = Object.values(store.entries).filter((e) => !e.deletedAt && !e.purged);
    entries.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));

    // Group order index inside each volume
    const volCounters = new Map();

    for (const entry of entries) {
      let relPath;
      if (entry.bookId) {
        const book = store.books[entry.bookId];
        // Explicitly deleted or purged book: never mirror its chapters
        if (book && (book.deletedAt || book.purged)) continue;
        if (!book) {
          // Parent book record is completely missing — mirror to _未归属待恢复/ so chapters are never silently swallowed
          const orphanKey = '__orphan_missing_parent__';
          const idx = (volCounters.get(orphanKey) || 0) + 1;
          volCounters.set(orphanKey, idx);
          const fname = `${pad3(idx)}_${sanitizeFilename(entry.title, '找回章节')}.txt`;
          relPath = path.join('_未归属待恢复', fname);
        } else {
          const bookTitle = sanitizeFilename(book.title, '未命名作品');
          const vol = entry.volumeId ? store.volumes[entry.volumeId] : null;
          const volTitle = vol && !vol.deletedAt && !vol.purged
            ? sanitizeFilename(vol.title, kindFolderName[entry.kind] || '未分卷')
            : kindFolderName[entry.kind] || '未分卷';
          const groupKey = `${entry.bookId}::${vol && !vol.deletedAt && !vol.purged ? vol.id : entry.kind}`;
          const idx = (volCounters.get(groupKey) || 0) + 1;
          volCounters.set(groupKey, idx);
          const fname = `${pad3(idx)}_${sanitizeFilename(entry.title, '无标题')}.txt`;
          relPath = path.join(bookTitle, volTitle, fname);
        }
      } else {
        const key = '__ideas__';
        const idx = (volCounters.get(key) || 0) + 1;
        volCounters.set(key, idx);
        const fname = `${pad3(idx)}_${sanitizeFilename(entry.title, '灵感')}.txt`;
        relPath = path.join('灵感速记', fname);
      }

      const fullPath = path.join(MIRROR_DIR, relPath);
      const body = `${entry.title || '无标题'}\n\n${entry.content || ''}`;
      const digest = hashText(body);
      nextMap[entry.id] = { relPath, digest };

      const prev = mirrorMap[entry.id];
      if (!prev || prev.relPath !== relPath || prev.digest !== digest || !fs.existsSync(fullPath)) {
        atomicWrite(fullPath, body);
      }
      if (prev && prev.relPath !== relPath) {
        const oldFull = path.join(MIRROR_DIR, prev.relPath);
        if (fs.existsSync(oldFull)) {
          try { fs.unlinkSync(oldFull); } catch { /* ignore */ }
        }
      }
    }

    // Remove deleted entries' mirrored files
    for (const [id, info] of Object.entries(mirrorMap)) {
      if (!nextMap[id] && info?.relPath) {
        const oldFull = path.join(MIRROR_DIR, info.relPath);
        if (fs.existsSync(oldFull)) {
          try { fs.unlinkSync(oldFull); } catch { /* ignore */ }
        }
      }
    }

    // Prune empty leftover directories inside MIRROR_DIR (e.g. deleted books)
    const pruneEmptyDirs = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.isDirectory()) {
          pruneEmptyDirs(full);
          try {
            if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
          } catch { /* ignore */ }
        }
      }
    };
    pruneEmptyDirs(MIRROR_DIR);

    mirrorMap = nextMap;
    atomicWrite(MIRROR_MAP_PATH, JSON.stringify(mirrorMap, null, 2));
  } catch (err) {
    console.warn('[warn] 镜像导出 TXT 失败:', err.message);
  }
}

function scheduleMirror() {
  if (mirrorTimer) clearTimeout(mirrorTimer);
  mirrorTimer = setTimeout(() => {
    mirrorTimer = null;
    syncMirrorToDisk();
  }, 800);
}

// ---------------------------------------------------------------------------
// Network / Auth Helpers
// ---------------------------------------------------------------------------
function ipv4ToUint32(ip) {
  const parts = String(ip || '').replace(/^::ffff:/i, '').trim().split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

function isSameSubnet(ipA, maskStr, ipB) {
  const a = ipv4ToUint32(ipA);
  const m = ipv4ToUint32(maskStr);
  const b = ipv4ToUint32(ipB);
  if (a === null || m === null || b === null || m === 0 || m === 0xffffffff) return false;
  return ((a & m) >>> 0) === ((b & m) >>> 0);
}

function isPrivateLanIp(rawIp) {
  const addr = String(rawIp || '').replace(/^::ffff:/i, '').trim().toLowerCase();
  return addr === 'localhost' || addr === '127.0.0.1' || addr === '::1'
    || addr.startsWith('192.168.')
    || addr.startsWith('10.')
    || /^172\.(1[6-9]|2\d|3[01])\./.test(addr);
}

export function classifyAndRankLanInterfaces(ifaces, port, pairToken = '', opts = {}) {
  const clientIp = String(opts.clientIp || '').replace(/^::ffff:/i, '').trim();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    if (!list) continue;
    const lower = name.toLowerCase();
    const isWinHostedName = /本地连接\*|local area connection\*/i.test(name);
    const nameVirtual = !isWinHostedName && /wsl|docker|hyper-v|vethernet|vmware|vbox|loopback|tunnel|teredo|bluetooth|clash|mihomo|sing-?box|\btun\b|\btap\b|\bwg\d*|wireguard|tailscale|zerotier|hamachi|radmin|sangfor|vpn|easyconnect/.test(lower);
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      const isPrivate =
        addr.startsWith('192.168.') ||
        addr.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(addr);
      if (!isPrivate) continue;
      // Windows Mobile Hotspot (ICS) uses 192.168.137.1 on 本地连接* / Local Area Connection* — treat as usable hotspot NIC, NOT virtual!
      const isWinHotspot = addr === '192.168.137.1' || (isWinHostedName && addr.startsWith('192.168.137.'));
      // Detect point-to-point /32 VPN tunnels (e.g. custom-named WireGuard) & known VPN ranges
      const isP2pTunnel = info.netmask === '255.255.255.255';
      const isVpnRange = addr.startsWith('198.18.') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr);
      const isVirtual = !isWinHotspot && (nameVirtual || (isWinHostedName && !addr.startsWith('192.168.137.')) || isP2pTunnel || isVpnRange);
      let score = 0;
      if (addr.startsWith('192.168.')) score += 10;
      if (addr.startsWith('192.168.56.')) score -= 18;
      if (isWinHotspot) score += 4; // 14: right below primary WLAN (16), far above virtual tunnels (-30)
      else if (addr.startsWith('192.168.137.')) score += 1;
      if (/wi-?fi|wlan|无线/.test(lower)) score += 6;
      if (/ethernet|以太网|en\d/.test(lower)) score += 4;
      if (isVirtual) score -= 30;
      if (clientIp && isSameSubnet(addr, info.netmask, clientIp)) score += 100;
      candidates.push({ name, address: addr, score, isVirtual, isHotspot: isWinHotspot });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.map((c) => ({
    name: c.name,
    ip: c.address,
    isVirtual: c.isVirtual,
    isHotspot: c.isHotspot,
    url: `http://${c.address}:${port}`,
    pairUrl: `http://${c.address}:${port}/?pair=${encodeURIComponent(pairToken)}`,
    apkDeepLink: `mojian://pair?url=${encodeURIComponent(`http://${c.address}:${port}`)}&token=${encodeURIComponent(pairToken)}`,
  }));
}

function getLanUrls(opts = {}) {
  return classifyAndRankLanInterfaces(os.networkInterfaces(), PORT, config.pairToken, opts);
}

function isLoopback(req) {
  const ip = req.socket?.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// Strict loopback also checks Host header to guard against DNS rebinding attacks (rejects missing Host)
function isStrictLoopback(req) {
  if (!isLoopback(req)) return false;
  const rawHost = String(req.headers?.host || '').trim().toLowerCase();
  if (!rawHost) return false;
  const hostNoPort = rawHost.startsWith('[')
    ? rawHost.slice(0, rawHost.indexOf(']') + 1)
    : rawHost.split(':')[0];
  return hostNoPort === 'localhost' || hostNoPort === '127.0.0.1' || hostNoPort === '[::1]';
}

function extractToken(req, urlObj) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const hdr = req.headers['x-mojian-token'];
  if (typeof hdr === 'string' && hdr.trim()) return hdr.trim();
  const q = urlObj.searchParams.get('token');
  if (q) return q.trim();
  return '';
}

function isAuthorized(req, urlObj) {
  if (isStrictLoopback(req)) return true;
  const token = extractToken(req, urlObj);
  if (!token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(config.pairToken);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const ALLOWED_CORS_ORIGINS = new Set([
  'https://appassets.androidplatform.net',
  'http://appassets.androidplatform.net',
  'capacitor://localhost',
  'http://localhost',
  'https://localhost',
]);

function getCorsHeaders(req) {
  const origin = String(req?.headers?.origin || '').trim();
  if (!origin) return {};
  const isLoopOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  if (!ALLOWED_CORS_ORIGINS.has(origin) && !isLoopOrigin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Mojian-Token',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '86400',
  };
}

function sendJson(res, status, data, req = null) {
  const body = JSON.stringify(data);
  const cors = getCorsHeaders(req);
  const ae = String(req?.headers?.['accept-encoding'] || '');
  const canGzip = ae.includes('gzip') && Buffer.byteLength(body, 'utf8') > 2048;
  if (canGzip) {
    const gz = zlib.gzipSync(body);
    const vary = cors.Vary ? `${cors.Vary}, Accept-Encoding` : 'Accept-Encoding';
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Encoding': 'gzip',
      'Content-Length': gz.length,
      ...cors,
      Vary: vary,
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...cors,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// SSE Live Events & Connected Remote Peer Tracking
// ---------------------------------------------------------------------------
const sseClients = new Map(); // res -> { deviceId, deviceLabel, isLoopback, connectedAt }

function getOnlineRemoteDeviceIds() {
  const ids = new Set();
  const now = Date.now();
  for (const meta of sseClients.values()) {
    if (!meta?.isLoopback) ids.add(meta.deviceId || `sse-${meta.connectedAt}`);
  }
  for (const d of Object.values(store.devices || {})) {
    if (!d || d.isLocal) continue;
    if (now - Number(d.lastSeenAt || 0) < 60 * 1000) ids.add(d.id);
  }
  return ids;
}

function getOnlineRemoteCount() {
  return getOnlineRemoteDeviceIds().size;
}

function broadcastEvent(eventName, payload) {
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients.keys()) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

setInterval(() => {
  for (const res of sseClients.keys()) {
    try { res.write(': ping\n\n'); } catch { sseClients.delete(res); }
  }
}, 25000).unref();

// ---------------------------------------------------------------------------
// Conflict-Safe Sync Merge Engine
// ---------------------------------------------------------------------------
function mergeEntityCollection(collectionName, incomingList, deviceId, deviceLabel, conflictsOut) {
  const col = store[collectionName];
  const applied = [];
  let changed = false;

  if (!Array.isArray(incomingList)) return { applied, changed };

  for (const raw of incomingList) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) continue;
    const baseSeq = Number(raw.baseSeq ?? 0);
    const cur = col[raw.id];

    const cleaned = { ...raw };
    delete cleaned.baseSeq;

    if (collectionName === 'entries') {
      cleaned.content = String(cleaned.content ?? '');
      cleaned.title = String(cleaned.title ?? '');
      cleaned.wordCount = countNovelWords(cleaned.content);
    }

    if (!cur) {
      if (cleaned.purged) {
        const seq = ++store.globalSeq;
        col[cleaned.id] = { id: cleaned.id, purged: true, deletedAt: cleaned.deletedAt || Date.now(), updatedAt: Date.now(), serverSeq: seq };
        if (collectionName === 'entries') deleteEntrySnapshotsFile(cleaned.id);
        applied.push({ id: cleaned.id, serverSeq: seq, rev: 1, accepted: true, entity: col[cleaned.id] });
        changed = true;
        continue;
      }
      const seq = ++store.globalSeq;
      const saved = {
        ...cleaned,
        deviceId: deviceId || cleaned.deviceId || 'unknown',
        deviceLabel: deviceLabel || cleaned.deviceLabel || store.devices[deviceId]?.label || '',
        serverSeq: seq,
        updatedAt: Number(cleaned.updatedAt || Date.now()),
        createdAt: Number(cleaned.createdAt || Date.now()),
      };
      col[saved.id] = saved;
      applied.push({ id: saved.id, serverSeq: seq, rev: saved.rev || 1, accepted: true, entity: saved });
      changed = true;
      continue;
    }

    // Explicit permanent delete (purge) wins when based on latest rev, already in trash, parent book dead, or untouched seed record
    const parentBookDead = collectionName === 'entries' && cur.bookId && (!store.books[cur.bookId] || store.books[cur.bookId].purged || store.books[cur.bookId].deletedAt);
    const untouchedSeed = cur.deviceId === 'seed' && !cur.deletedAt;
    if (cleaned.purged && (baseSeq >= (cur.serverSeq || 0) || cur.deletedAt || parentBookDead || untouchedSeed)) {
      const seq = ++store.globalSeq;
      const tombstone = { id: cur.id, purged: true, deletedAt: cleaned.deletedAt || cur.deletedAt || Date.now(), updatedAt: Date.now(), serverSeq: seq, rev: (cur.rev || 1) + 1 };
      col[cur.id] = tombstone;
      if (collectionName === 'entries') deleteEntrySnapshotsFile(cur.id);
      applied.push({ id: cur.id, serverSeq: seq, rev: tombstone.rev, accepted: true, entity: tombstone });
      changed = true;
      continue;
    }
    // Never resurrect an already-purged tombstone from stale metadata/text (signal accepted:false so client honors tombstone)
    if (cur.purged && !cleaned.purged && baseSeq < (cur.serverSeq || 0)) {
      applied.push({ id: cur.id, serverSeq: cur.serverSeq, rev: cur.rev || 1, accepted: false, entity: cur });
      continue;
    }

    // Fast-forward: client based on latest server version (or re-sending identical content including all v2.0 metadata!)
    const sameContent =
      collectionName === 'entries'
        ? hashText(cur.title) === hashText(cleaned.title) &&
          hashText(cur.content) === hashText(cleaned.content) &&
          Boolean(cur.deletedAt) === Boolean(cleaned.deletedAt) &&
          Boolean(cur.purged) === Boolean(cleaned.purged) &&
          cur.volumeId === cleaned.volumeId &&
          cur.bookId === cleaned.bookId &&
          cur.status === cleaned.status &&
          cur.clueStatus === cleaned.clueStatus &&
          (cur.clueChapter || '') === (cleaned.clueChapter || '') &&
          (cur.boundOutlineId || '') === (cleaned.boundOutlineId || '') &&
          (cur.synopsis || '') === (cleaned.synopsis || '') &&
          (cur.pov || '') === (cleaned.pov || '') &&
          (cur.storyTime || '') === (cleaned.storyTime || '') &&
          (cur.authorNote || '') === (cleaned.authorNote || '') &&
          (cur.conflictOf || '') === (cleaned.conflictOf || '') &&
          Number(cur.targetWords || 0) === Number(cleaned.targetWords || 0) &&
          Number(cur.order ?? 0) === Number(cleaned.order ?? 0) &&
          Boolean(cur.pinned) === Boolean(cleaned.pinned) &&
          JSON.stringify(cur.tags || []) === JSON.stringify(cleaned.tags || []) &&
          JSON.stringify(cur.annotations || []) === JSON.stringify(cleaned.annotations || [])
        : collectionName === 'beams'
          ? hashText(cur.text) === hashText(cleaned.text) && Boolean(cur.deletedAt) === Boolean(cleaned.deletedAt)
          : collectionName === 'books'
            ? hashText(cur.title) === hashText(cleaned.title) &&
              hashText(cur.subtitle || '') === hashText(cleaned.subtitle || '') &&
              hashText(cur.genre || '') === hashText(cleaned.genre || '') &&
              (cur.author || '') === (cleaned.author || '') &&
              JSON.stringify(cur.cover || null) === JSON.stringify(cleaned.cover || null) &&
              Boolean(cur.pinned) === Boolean(cleaned.pinned) &&
              (cur.bookStatus || 'serial') === (cleaned.bookStatus || 'serial') &&
              Boolean(cur.locked) === Boolean(cleaned.locked) &&
              JSON.stringify(cur.relations || []) === JSON.stringify(cleaned.relations || []) &&
              Number(cur.targetWords || 0) === Number(cleaned.targetWords || 0) &&
              Number(cur.order ?? 0) === Number(cleaned.order ?? 0) &&
              Boolean(cur.deletedAt) === Boolean(cleaned.deletedAt)
            : hashText(cur.title) === hashText(cleaned.title) &&
              Number(cur.order ?? 0) === Number(cleaned.order ?? 0) &&
              Boolean(cur.deletedAt) === Boolean(cleaned.deletedAt) &&
              cur.kind === cleaned.kind;

    if (sameContent) {
      applied.push({ id: cur.id, serverSeq: cur.serverSeq, rev: cur.rev || 1, accepted: true, entity: cur });
      continue;
    }

    if (baseSeq >= (cur.serverSeq || 0)) {
      // Save pre-overwrite snapshot if entry text changed substantially
      if (collectionName === 'entries' && hashText(cur.content) !== hashText(cleaned.content) && cur.content.trim().length > 0) {
        saveServerSnapshot(cur, 'pre-sync');
      }
      const seq = ++store.globalSeq;
      const saved = {
        ...cur,
        ...cleaned,
        deviceId: deviceId || cleaned.deviceId || cur.deviceId,
        deviceLabel: deviceLabel || cleaned.deviceLabel || cur.deviceLabel || '',
        serverSeq: seq,
        rev: Math.max(Number(cur.rev || 0), Number(cleaned.rev || 0)) + 1,
        updatedAt: Number(cleaned.updatedAt || Date.now()),
      };
      col[cur.id] = saved;
      applied.push({ id: saved.id, serverSeq: seq, rev: saved.rev, accepted: true, entity: saved });
      changed = true;
      continue;
    }

    // Both sides changed (baseSeq < cur.serverSeq)
    if (collectionName === 'entries') {
      const textDiffers = hashText(cur.content) !== hashText(cleaned.content) || hashText(cur.title) !== hashText(cleaned.title);
      if (!textDiffers) {
        const deletingUntouchedSeed = cur.deviceId === 'seed' && !cur.deletedAt && Boolean(cleaned.deletedAt);
        const keepDeleted = deletingUntouchedSeed
          ? cleaned.deletedAt
          : cur.deletedAt && cleaned.deletedAt ? Math.min(cur.deletedAt, cleaned.deletedAt) : null;
        const newer = (cleaned.updatedAt || 0) >= (cur.updatedAt || 0) ? cleaned : cur;
        const seq = ++store.globalSeq;
        const saved = {
          ...cur,
          ...newer,
          deviceId: deletingUntouchedSeed ? (deviceId || cleaned.deviceId || cur.deviceId) : (newer.deviceId || cur.deviceId),
          deletedAt: deletingUntouchedSeed
            ? cleaned.deletedAt
            : (cur.deletedAt && !cleaned.deletedAt ? null : cleaned.deletedAt && !cur.deletedAt ? null : keepDeleted),
          serverSeq: seq,
          rev: Math.max(Number(cur.rev || 0), Number(cleaned.rev || 0)) + 1,
        };
        col[cur.id] = saved;
        applied.push({ id: saved.id, serverSeq: seq, rev: saved.rev, accepted: true, entity: saved });
        changed = true;
      } else {
        // PRESERVE BOTH! Never lose a single word. Signal accepted:false on cur so client pulls authoritative cur + conflictCopy!
        saveServerSnapshot(cur, 'pre-sync');
        const copyId = `conflict-${randomId()}`;
        const copyLabel = String(deviceLabel || '另一设备').trim().slice(0, 24) || '另一设备';
        const label = sanitizeFilename(copyLabel, '另一设备').slice(0, 14);
        const origLabel = String(cur.deviceLabel || store.devices[cur.deviceId]?.label || (cur.deviceId === 'seed' ? '示例初始化' : '先入库设备')).trim().slice(0, 24);
        const origUpdatedAt = Number(cur.updatedAt || cur.createdAt || 0);
        const copyUpdatedAt = Number(cleaned.updatedAt || Date.now());
        const origWordCount = cur.wordCount ?? countNovelWords(cur.content);
        const copyWordCount = cleaned.wordCount ?? countNovelWords(cleaned.content);
        const copySeq = ++store.globalSeq;
        const conflictTitle = `${cleaned.title || '无标题'} [冲突副本·${label} ${formatShortTime(copyUpdatedAt)}]`;
        const conflictCopy = {
          ...cleaned,
          id: copyId,
          title: conflictTitle,
          deletedAt: null,
          conflictOf: cur.id,
          conflictOrigLabel: origLabel,
          conflictOrigDeviceId: cur.deviceId || '',
          conflictOrigUpdatedAt: origUpdatedAt,
          conflictOrigTitle: cur.title || '无标题',
          conflictOrigWordCount: origWordCount,
          conflictSourceLabel: copyLabel,
          conflictSourceDeviceId: deviceId || 'conflict',
          conflictSourceUpdatedAt: copyUpdatedAt,
          conflictSourceWordCount: copyWordCount,
          deviceLabel: copyLabel,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          rev: 1,
          serverSeq: copySeq,
          deviceId: deviceId || 'conflict',
        };
        col[copyId] = conflictCopy;
        if (cur.deletedAt && !cleaned.deletedAt) {
          cur.deletedAt = null;
          cur.serverSeq = ++store.globalSeq;
        }
        conflictsOut.push({
          originalId: cur.id,
          originalTitle: cur.title,
          origLabel,
          origDeviceId: cur.deviceId || '',
          origUpdatedAt,
          origWordCount,
          copyId,
          copyTitle: conflictTitle,
          copyLabel,
          copyDeviceId: deviceId || 'conflict',
          copyUpdatedAt,
          copyWordCount,
        });
        applied.push({ id: cur.id, serverSeq: cur.serverSeq, rev: cur.rev || 1, accepted: false, entity: cur, conflictCopy });
        changed = true;
      }
      continue;
    }

    // Books / volumes / beams: genuine edit-beats-delete + non-destructive field preservation (Doc #6)
    const deletingUntouchedSeed = cur.deviceId === 'seed' && !cur.deletedAt && Boolean(cleaned.deletedAt);
    const curDeleted = Boolean(cur.deletedAt);
    const incDeleted = Boolean(cleaned.deletedAt);
    let nextDeletedAt;
    if (deletingUntouchedSeed) {
      nextDeletedAt = cleaned.deletedAt;
    } else if (curDeleted && incDeleted) {
      nextDeletedAt = Math.min(cur.deletedAt, cleaned.deletedAt);
    } else if (curDeleted !== incDeleted) {
      // Edit beats delete! Never silently trash an edited book/volume/beam.
      nextDeletedAt = null;
    } else {
      nextDeletedAt = null;
    }
    const winIncoming = deletingUntouchedSeed
      ? true
      : (curDeleted && !incDeleted)
        ? true
        : (!curDeleted && incDeleted)
          ? false
          : (cleaned.updatedAt || 0) >= (cur.updatedAt || 0);
    const seq = ++store.globalSeq;
    const baseObj = winIncoming ? { ...cur, ...cleaned } : { ...cleaned, ...cur };
    if (collectionName === 'books') {
      // Preserve non-empty cover / relations from either side when the winning side lacks them
      if (!baseObj.cover && (winIncoming ? cur.cover : cleaned.cover)) baseObj.cover = winIncoming ? cur.cover : cleaned.cover;
      if ((!baseObj.relations || !baseObj.relations.length) && (winIncoming ? cur.relations?.length : cleaned.relations?.length)) {
        baseObj.relations = winIncoming ? cur.relations : cleaned.relations;
      }
    }
    const saved = {
      ...baseObj,
      deletedAt: nextDeletedAt,
      serverSeq: seq,
      rev: Math.max(Number(cur.rev || 0), Number(cleaned.rev || 0)) + 1,
    };
    col[cur.id] = saved;
    applied.push({ id: cur.id, serverSeq: seq, rev: saved.rev || 1, accepted: true, entity: saved });
    changed = true;
  }

  return { applied, changed };
}

function saveServerSnapshot(entry, reason = 'auto') {
  const list = readEntrySnapshots(entry.id).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (list[0] && hashText(list[0].content) === hashText(entry.content) && list[0].title === entry.title) {
    return;
  }
  const snap = {
    id: `snap-${randomId()}`,
    entryId: entry.id,
    title: entry.title || '',
    content: entry.content || '',
    wordCount: countNovelWords(entry.content || ''),
    reason,
    createdAt: Date.now(),
  };
  const all = [snap, ...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const isProtected = (r) => r === 'manual' || r === 'pre-leave' || r === 'restore';
  const protectedPool = all.filter((s) => isProtected(s.reason)).slice(0, 15);
  const autoPool = all.filter((s) => !isProtected(s.reason)).slice(0, 20);
  const merged = [...protectedPool, ...autoPool].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  writeEntrySnapshots(entry.id, merged);
}

function mergeDailyStats(incomingStats) {
  if (!incomingStats || typeof incomingStats !== 'object') return false;
  let changed = false;
  for (const [day, val] of Object.entries(incomingStats)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !val || typeof val !== 'object') continue;
    const cur = store.dailyStats[day] || { words: 0, netWords: 0, grossWords: 0, goal: 2000 };
    const nextWords = Math.max(Number(cur.words || 0), Number(val.words || 0));
    const nextNet = Math.max(Number(cur.netWords || 0), Number(val.netWords || 0));
    const nextGross = Math.max(Number(cur.grossWords || 0), Number(val.grossWords || 0));
    const nextGoal = Number(val.goal || cur.goal || 2000);
    if (nextWords !== cur.words || nextNet !== cur.netWords || nextGross !== cur.grossWords || nextGoal !== cur.goal) {
      store.dailyStats[day] = { words: nextWords, netWords: nextNet, grossWords: nextGross, goal: nextGoal, updatedAt: Date.now() };
      changed = true;
    }
  }
  return changed;
}

function mergeHourlyStats(incoming) {
  if (!incoming || typeof incoming !== 'object') return false;
  let changed = false;
  for (const [h, v] of Object.entries(incoming)) {
    if (!/^\d{1,2}$/.test(h)) continue;
    const cur = Number(store.hourlyStats[h] || 0);
    const next = Math.max(cur, Number(v || 0));
    if (next !== cur) { store.hourlyStats[h] = next; changed = true; }
  }
  return changed;
}

function mergeBookDailyStats(incoming) {
  if (!incoming || typeof incoming !== 'object') return false;
  let changed = false;
  for (const [day, map] of Object.entries(incoming)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !map || typeof map !== 'object') continue;
    if (!store.bookDailyStats[day]) store.bookDailyStats[day] = {};
    for (const [bid, v] of Object.entries(map)) {
      const cur = Number(store.bookDailyStats[day][bid] || 0);
      const next = Math.max(cur, Number(v || 0));
      if (next !== cur) { store.bookDailyStats[day][bid] = next; changed = true; }
    }
  }
  return changed;
}

function cascadePurgedBooks() {
  let changed = false;
  const now = Date.now();
  const deadBookIds = new Set(
    Object.values(store.books || {}).filter((b) => b && b.purged).map((b) => b.id)
  );
  if (!deadBookIds.size) return false;
  for (const colName of ['volumes', 'entries']) {
    const col = store[colName] || {};
    for (const item of Object.values(col)) {
      if (item && !item.purged && item.bookId && deadBookIds.has(item.bookId)) {
        const seq = ++store.globalSeq;
        col[item.id] = {
          id: item.id,
          purged: true,
          deletedAt: item.deletedAt || now,
          updatedAt: now,
          serverSeq: seq,
          rev: (item.rev || 1) + 1,
        };
        if (colName === 'entries') deleteEntrySnapshotsFile(item.id);
        changed = true;
      }
    }
  }
  return changed;
}

function handleSync(payload, opts = {}) {
  const deviceId = String(payload.deviceId || 'unknown').slice(0, 64);
  const deviceLabel = String(payload.deviceLabel || '设备').slice(0, 40);
  const lastPullSeq = Number(payload.lastPullSeq ?? 0);
  const changes = payload.changes && typeof payload.changes === 'object' ? payload.changes : {};
  const isLocalPeer = Boolean(opts.isLoopbackClient || deviceId === 'webdav-cloud');

  if (deviceId !== 'webdav-cloud') {
    const prevDev = store.devices[deviceId];
    store.devices[deviceId] = {
      id: deviceId,
      label: deviceLabel,
      lastSeenAt: Date.now(),
      isLocal: opts.isLoopbackClient !== undefined ? Boolean(opts.isLoopbackClient) : Boolean(prevDev?.isLocal),
    };
  } else {
    store.devices[deviceId] = { id: deviceId, label: deviceLabel, lastSeenAt: Date.now(), isLocal: isLocalPeer };
  }

  const conflicts = [];
  const applied = {};
  let anyChanged = false;

  for (const colName of ['books', 'volumes', 'entries', 'beams']) {
    const res = mergeEntityCollection(colName, changes[colName], deviceId, deviceLabel, conflicts);
    applied[colName] = res.applied;
    if (res.changed) anyChanged = true;
  }
  if (cascadePurgedBooks()) anyChanged = true;

  if (mergeDailyStats(payload.dailyStats)) {
    anyChanged = true;
  }
  if (mergeHourlyStats(payload.hourlyStats)) {
    anyChanged = true;
  }
  if (mergeBookDailyStats(payload.bookDailyStats)) {
    anyChanged = true;
  }

  const pulled = {};
  for (const colName of ['books', 'volumes', 'entries', 'beams']) {
    pulled[colName] = Object.values(store[colName]).filter(
      (item) => Number(item.serverSeq || 0) > lastPullSeq
    );
  }

  // Detect live entries/volumes whose referenced parent book/volume record is completely missing
  const missingBooks = new Set();
  const missingVolumes = new Set();
  for (const v of Object.values(store.volumes || {})) {
    if (v && !v.purged && !v.deletedAt && v.bookId && !store.books[v.bookId]) {
      missingBooks.add(v.bookId);
    }
  }
  for (const e of Object.values(store.entries || {})) {
    if (e && !e.purged && !e.deletedAt) {
      if (e.bookId && !store.books[e.bookId]) missingBooks.add(e.bookId);
      if (e.volumeId && !store.volumes[e.volumeId]) missingVolumes.add(e.volumeId);
    }
  }
  const missingParents = {
    books: Array.from(missingBooks),
    volumes: Array.from(missingVolumes),
  };

  if (anyChanged) {
    scheduleSave();
    scheduleMirror();
    broadcastEvent('sync-update', {
      globalSeq: store.globalSeq,
      fromDeviceId: deviceId,
      fromDeviceLabel: deviceLabel,
      conflictCount: conflicts.length,
      ts: Date.now(),
    });
  }

  return {
    ok: true,
    storeId: store.storeId,
    globalSeq: store.globalSeq,
    serverTime: Date.now(),
    applied,
    pulled,
    conflicts,
    missingParents,
    dailyStats: store.dailyStats,
    hourlyStats: store.hourlyStats,
    bookDailyStats: store.bookDailyStats,
    mirrorDir: MIRROR_DIR,
    lastWebdavSyncAt: store.lastWebdavSyncAt,
  };
}

// ---------------------------------------------------------------------------
// WebDAV Proxy (坚果云 / Alist / Nextcloud — E2EE + ETag + Smart Merge)
// ---------------------------------------------------------------------------
function isPrivateLanUrlServer(urlStr) {
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]'
      || h.startsWith('192.168.') || h.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
  } catch {
    return false;
  }
}

function buildWebdavUrl(baseUrl, remotePath) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const rel = String(remotePath || 'mojian/mojian-sync.json').trim().replace(/^\/+/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('WebDAV 地址必须以 http:// 或 https:// 开头');
  if (base.toLowerCase().startsWith('http://') && !isPrivateLanUrlServer(base)) {
    throw new Error('公网 WebDAV 必须使用 https://（仅局域网私网 IP 允许明文 http://）');
  }
  return `${base}/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

function webdavHeaders(username, password, extra = {}) {
  const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return { Authorization: `Basic ${token}`, ...extra };
}

async function encryptE2eePayloadServer(plainStr, passphrase) {
  const subtle = crypto.webcrypto.subtle;
  const enc = new TextEncoder();
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const keyMat = await subtle.importKey('raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMat,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plainStr));
  return JSON.stringify({
    mojianE2EE: 1,
    format: 'mojian-e2ee-v1',
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256',
    iter: 100000,
    salt: Buffer.from(salt).toString('base64'),
    iv: Buffer.from(iv).toString('base64'),
    ct: Buffer.from(ct).toString('base64'),
  });
}

async function decryptE2eePayloadServer(rawStr, passphrase) {
  const env = typeof rawStr === 'string' ? JSON.parse(rawStr) : rawStr;
  const isValidEnv = Boolean(env && (env.format === 'mojian-e2ee-v1' || env.mojianE2EE) && env.salt && env.iv && env.ct);
  if (!isValidEnv) {
    throw new Error('不是有效的墨笺加密归档');
  }
  const subtle = crypto.webcrypto.subtle;
  const enc = new TextEncoder();
  const salt = Buffer.from(env.salt, 'base64');
  const iv = Buffer.from(env.iv, 'base64');
  const ct = Buffer.from(env.ct, 'base64');
  const keyMat = await subtle.importKey('raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: Number(env.iter) || 100000, hash: 'SHA-256' },
    keyMat,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  try {
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error('云端加密口令错误或密文损坏');
  }
}

async function ensureWebdavParentDirs(baseUrl, remotePath, username, password) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const parts = String(remotePath || '').trim().replace(/^\/+/, '').split('/').filter(Boolean);
  parts.pop();
  let cur = base;
  for (const p of parts) {
    cur = `${cur}/${encodeURIComponent(p)}`;
    try {
      await fetch(cur, { method: 'MKCOL', headers: webdavHeaders(username, password) });
    } catch { /* ignore existing */ }
  }
}

function collectMediaBlobsForExport() {
  const mediaBlobs = {};
  for (const b of Object.values(store.books || {})) {
    const h = b?.cover?.imageHash;
    if (isValidMediaHash(h) && !mediaBlobs[h]) {
      const dataUrl = readMediaDataUrl(h);
      if (dataUrl) mediaBlobs[h] = dataUrl;
    }
  }
  return mediaBlobs;
}

function buildSmartWebdavChanges(remoteData) {
  const lastWdAt = Number(store.lastWebdavSyncAt || 0);
  const prep = (colName, list) => (Array.isArray(list) ? list : []).map((raw) => {
    if (!raw || typeof raw !== 'object' || !raw.id) return raw;
    const cur = store[colName]?.[raw.id];
    if (!cur) return { ...raw, baseSeq: 0 };
    const incUp = Number(raw.updatedAt || 0);
    const curUp = Number(cur.updatedAt || 0);
    // If local was NOT modified after last WebDAV sync and remote is newer, fast-forward cleanly instead of mass false conflicts!
    if (incUp > curUp && (lastWdAt === 0 || curUp <= lastWdAt)) {
      return { ...raw, baseSeq: cur.serverSeq || 0 };
    }
    return { ...raw, baseSeq: 0 };
  });
  return {
    books: prep('books', remoteData.books),
    volumes: prep('volumes', remoteData.volumes),
    entries: prep('entries', remoteData.entries),
    beams: prep('beams', remoteData.beams),
  };
}

async function webdavRequest(action, override, _retry412 = false) {
  const wd = {
    url: override?.url ?? config.webdav.url,
    username: override?.username ?? config.webdav.username,
    password: override?.password ? override.password : config.webdav.password,
    remotePath: override?.remotePath ?? config.webdav.remotePath ?? 'mojian/mojian-sync.json',
    e2eeKey: override?.e2eeKey !== undefined ? override.e2eeKey : (config.webdav.e2eeKey || ''),
  };
  if (!wd.url || !wd.username || !wd.password) {
    throw new Error('请先填写完整的 WebDAV 地址、账号和应用密码');
  }
  const targetUrl = buildWebdavUrl(wd.url, wd.remotePath);

  if (action === 'test') {
    const resp = await fetch(`${wd.url.replace(/\/+$/, '')}/`, {
      method: 'PROPFIND',
      headers: webdavHeaders(wd.username, wd.password, { Depth: '0' }),
    });
    if (resp.status >= 400 && resp.status !== 405) {
      throw new Error(`连接失败（HTTP ${resp.status}），请检查账号或应用专用密码`);
    }
    return { ok: true, status: resp.status, message: 'WebDAV 连接成功！' };
  }

  if (action === 'push') {
    await ensureWebdavParentDirs(wd.url, wd.remotePath, wd.username, wd.password);
    const plain = JSON.stringify({
      exportedAt: Date.now(),
      app: 'mojian',
      schemaVersion: 4,
      books: Object.values(store.books),
      volumes: Object.values(store.volumes),
      entries: Object.values(store.entries),
      beams: Object.values(store.beams),
      dailyStats: store.dailyStats,
      hourlyStats: store.hourlyStats,
      bookDailyStats: store.bookDailyStats,
      mediaBlobs: collectMediaBlobsForExport(),
    });
    const body = wd.e2eeKey ? await encryptE2eePayloadServer(plain, wd.e2eeKey) : plain;
    const putHeaders = webdavHeaders(wd.username, wd.password, { 'Content-Type': 'application/json; charset=utf-8' });
    if (config.webdav.lastEtag) putHeaders['If-Match'] = config.webdav.lastEtag;

    const resp = await fetch(targetUrl, { method: 'PUT', headers: putHeaders, body });
    if (resp.status === 412 && !_retry412) {
      // Optimistic locking detected concurrent update from another device: pull & merge first, then push once!
      await webdavRequest('pull', wd);
      return webdavRequest('push', wd, true);
    }
    if (!resp.ok) throw new Error(`上传失败（HTTP ${resp.status}）`);
    const nextEtag = resp.headers.get('etag') || '';
    if (nextEtag) {
      config.webdav.lastEtag = nextEtag;
      atomicWrite(CONFIG_PATH, JSON.stringify(config, null, 2));
    }

    // Best-effort daily historical snapshot copy in history/mojian-YYYY-MM-DD.json
    try {
      const dirPart = String(wd.remotePath || 'mojian/mojian-sync.json').replace(/\/?[^/]+$/, '');
      const histRel = `${dirPart ? `${dirPart}/` : ''}history/mojian-${formatDateKey()}.json`;
      await ensureWebdavParentDirs(wd.url, histRel, wd.username, wd.password);
      await fetch(buildWebdavUrl(wd.url, histRel), {
        method: 'PUT',
        headers: webdavHeaders(wd.username, wd.password, { 'Content-Type': 'application/json; charset=utf-8' }),
        body,
      });
    } catch { /* non-fatal */ }

    store.lastWebdavSyncAt = Date.now();
    store.lastWebdavStatus = wd.e2eeKey ? '已加密上传' : '已上传';
    scheduleSave();
    return {
      ok: true,
      lastWebdavSyncAt: store.lastWebdavSyncAt,
      message: wd.e2eeKey ? '已端到端加密上传至 WebDAV 云端' : '已同步上传至 WebDAV 云端',
    };
  }

  if (action === 'pull') {
    const resp = await fetch(targetUrl, {
      method: 'GET',
      headers: webdavHeaders(wd.username, wd.password),
    });
    if (resp.status === 404) {
      return { ok: true, empty: true, message: '云端还没有备份文件，请先点击“上传到云端”' };
    }
    if (!resp.ok) throw new Error(`拉取失败（HTTP ${resp.status}）`);
    const etag = resp.headers.get('etag') || '';
    if (etag) {
      config.webdav.lastEtag = etag;
      atomicWrite(CONFIG_PATH, JSON.stringify(config, null, 2));
    }
    const rawText = await resp.text();
    let parsed;
    try { parsed = JSON.parse(rawText); } catch { throw new Error('云端备份文件不是有效 JSON'); }
    if (parsed && (parsed.format === 'mojian-e2ee-v1' || parsed.mojianE2EE)) {
      if (!wd.e2eeKey) {
        throw new Error('云端备份已启用端到端加密，请先填写「云端加密口令」后再拉取');
      }
      const decrypted = await decryptE2eePayloadServer(parsed, wd.e2eeKey);
      parsed = JSON.parse(decrypted);
    }
    if (parsed.mediaBlobs && typeof parsed.mediaBlobs === 'object') {
      for (const [h, dataUrl] of Object.entries(parsed.mediaBlobs)) {
        try { writeMediaDataUrl(h, dataUrl); } catch { /* ignore invalid media */ }
      }
    }
    const res = handleSync({
      deviceId: 'webdav-cloud',
      deviceLabel: 'WebDAV云端',
      lastPullSeq: 0,
      changes: buildSmartWebdavChanges(parsed),
      dailyStats: parsed.dailyStats,
      hourlyStats: parsed.hourlyStats,
      bookDailyStats: parsed.bookDailyStats,
    });
    store.lastWebdavSyncAt = Date.now();
    store.lastWebdavStatus = '已拉取合并';
    scheduleSave();
    return {
      ok: true,
      globalSeq: res.globalSeq,
      conflicts: res.conflicts,
      lastWebdavSyncAt: store.lastWebdavSyncAt,
      message: res.conflicts.length
        ? `已拉取合并（发现 ${res.conflicts.length} 处冲突，已另存副本）`
        : '已从 WebDAV 云端安全合并',
    };
  }

  throw new Error('未知 WebDAV 操作');
}

// ---------------------------------------------------------------------------
// Static File Serving
// ---------------------------------------------------------------------------
function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  let target = resolved;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    // SPA fallback for HTML routes only
    if (!path.extname(safePath)) {
      target = path.join(PUBLIC_DIR, 'index.html');
    } else {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
  }
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600',
  });
  fs.createReadStream(target).pipe(res);
}

// ---------------------------------------------------------------------------
// HTTP Router
// ---------------------------------------------------------------------------
seedIfEmpty();
if (cascadePurgedBooks()) {
  persistStoreImmediate();
  syncMirrorToDisk();
} else {
  syncMirrorToDisk();
}

let pendingDesktopUpdate = null;
let desktopUpdateState = {
  phase: 'idle', // idle | downloading | verifying | launching | error
  version: '',
  percent: 0,
  received: 0,
  total: 0,
  proxy: '',
  errorType: '', // '' | network | sha256 | validation | launch
  message: '',
  updatedAt: 0,
};

function setDesktopUpdateState(patch) {
  desktopUpdateState = { ...desktopUpdateState, ...patch, updatedAt: Date.now() };
  broadcastEvent('desktop-update-progress', desktopUpdateState);
}

function normalizeProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z0-9.-]+:\d+$/i.test(s)) return `http://${s}`;
  return '';
}

function resolveSystemProxy() {
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const v = normalizeProxyUrl(process.env[k]);
    if (v) return v;
  }
  if (process.platform === 'win32') {
    try {
      const enOut = execFileSync('reg.exe', [
        'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable',
      ], { encoding: 'utf8', timeout: 1500, windowsHide: true });
      if (/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(enOut)) {
        const srvOut = execFileSync('reg.exe', [
          'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer',
        ], { encoding: 'utf8', timeout: 1500, windowsHide: true });
        const m = srvOut.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
        if (m) {
          const val = m[1].trim();
          const httpsPart = val.match(/(?:^|;)https=([^;]+)/i);
          const httpPart = val.match(/(?:^|;)http=([^;]+)/i);
          const chosen = httpsPart ? httpsPart[1] : (httpPart ? httpPart[1] : val.split(';')[0]);
          const norm = normalizeProxyUrl(chosen);
          if (norm) return norm;
        }
      }
    } catch { /* registry proxy optional */ }
  }
  return '';
}

function downloadStreamOnce(targetUrl, { proxyUrl = '', timeoutMs = 120000, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    if (u.protocol !== 'https:') {
      return reject(Object.assign(new Error('更新地址必须使用 https://'), { errorType: 'validation' }));
    }
    let settled = false;
    const fail = (err, errorType = 'network') => {
      if (settled) return;
      settled = true;
      reject(Object.assign(err instanceof Error ? err : new Error(String(err)), { errorType: err?.errorType || errorType }));
    };
    const handleResponse = (resp) => {
      const code = Number(resp.statusCode || 0);
      if ([301, 302, 303, 307, 308].includes(code)) {
        const loc = resp.headers?.location || '';
        resp.resume();
        if (settled) return;
        settled = true;
        return resolve({ redirect: loc ? new URL(loc, targetUrl).toString() : '' });
      }
      if (code < 200 || code >= 300) {
        resp.resume();
        return fail(new Error(`下载失败 HTTP ${code}`), 'network');
      }
      const total = Number(resp.headers?.['content-length'] || 0);
      const chunks = [];
      let received = 0;
      let lastEmit = 0;
      const hash = crypto.createHash('sha256');
      resp.on('data', (chunk) => {
        chunks.push(chunk);
        hash.update(chunk);
        received += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastEmit >= 120 || (total > 0 && received >= total))) {
          lastEmit = now;
          const pct = total > 0 ? Math.min(99, Math.floor((received * 100) / total)) : 0;
          onProgress({ received, total, percent: pct });
        }
      });
      resp.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ buffer: Buffer.concat(chunks), sha256: hash.digest('hex'), total: total || received });
      });
      resp.on('error', (err) => fail(err, 'network'));
    };

    if (proxyUrl) {
      let pu;
      try { pu = new URL(proxyUrl); } catch { pu = null; }
      if (pu && (pu.protocol === 'http:' || pu.protocol === 'https:')) {
        const targetPort = Number(u.port || 443);
        const proxyMod = pu.protocol === 'https:' ? https : http;
        const connectReq = proxyMod.request({
          host: pu.hostname,
          port: Number(pu.port || (pu.protocol === 'https:' ? 443 : 80)),
          method: 'CONNECT',
          path: `${u.hostname}:${targetPort}`,
          timeout: Math.min(20000, timeoutMs),
        });
        connectReq.on('timeout', () => {
          connectReq.destroy();
          fail(new Error(`连接代理超时（${proxyUrl}）`), 'network');
        });
        connectReq.on('error', (err) => fail(new Error(`代理连接失败（${proxyUrl}）：${err.message}`), 'network'));
        connectReq.on('connect', (cRes, socket) => {
          if (cRes.statusCode !== 200) {
            socket.destroy();
            return fail(new Error(`代理拒绝 CONNECT（HTTP ${cRes.statusCode}）`), 'network');
          }
          const tlsSock = tls.connect({ socket, servername: u.hostname });
          tlsSock.on('error', (err) => fail(err, 'network'));
          const getReq = https.request({
            hostname: u.hostname,
            port: targetPort,
            path: u.pathname + u.search,
            method: 'GET',
            createConnection: () => tlsSock,
            headers: { 'User-Agent': `Mojian-Desktop/${APP_VERSION}`, Host: u.host },
            timeout: timeoutMs,
          }, handleResponse);
          getReq.on('timeout', () => { getReq.destroy(); fail(new Error('下载超时'), 'network'); });
          getReq.on('error', (err) => fail(err, 'network'));
          getReq.end();
        });
        connectReq.end();
        return;
      }
    }

    const req = https.get(targetUrl, {
      headers: { 'User-Agent': `Mojian-Desktop/${APP_VERSION}` },
      timeout: timeoutMs,
    }, handleResponse);
    req.on('timeout', () => { req.destroy(); fail(new Error('下载超时'), 'network'); });
    req.on('error', (err) => fail(err, 'network'));
  });
}

async function downloadTrustedUpdateZip(initialUrl, { allowMirror = false, mirrorHost = '', expectedSha = '', onProgress = null, proxyUrl = '' } = {}) {
  let curUrl = initialUrl;
  for (let hop = 0; hop <= 6; hop++) {
    const chk = isTrustedUpdateAssetUrl(curUrl, { allowMirror, mirrorHost, expectedSha });
    if (!chk.ok) throw Object.assign(new Error(chk.error), { errorType: 'validation' });
    const res = await downloadStreamOnce(curUrl, { proxyUrl, onProgress });
    if (res.redirect !== undefined) {
      if (!res.redirect) throw Object.assign(new Error('下载重定向地址为空'), { errorType: 'network' });
      curUrl = res.redirect;
      continue;
    }
    return res;
  }
  throw Object.assign(new Error('下载重定向次数过多'), { errorType: 'network' });
}

function isTrustedUpdateAssetUrl(urlStr, { allowMirror = false, mirrorHost = '', expectedSha = '' } = {}) {
  let u;
  try { u = new URL(urlStr); } catch { return { ok: false, error: '无效的更新地址' }; }
  if (u.protocol !== 'https:') return { ok: false, error: '更新地址必须使用 https://' };
  const h = u.hostname.toLowerCase();
  const isOfficial = h === 'github.com' || h.endsWith('.githubusercontent.com');
  const mh = String(mirrorHost || '').trim().toLowerCase();
  const isMirror = Boolean(allowMirror) && (!mh || h === mh);
  if (!isOfficial && !isMirror) return { ok: false, error: '不支持的下载源' };
  if (!isOfficial && isMirror && !/^[a-f0-9]{64}$/.test(expectedSha)) {
    return { ok: false, error: '镜像源下载必须提供 64 位 SHA-256 校验值' };
  }
  return { ok: true, isOfficial, isMirror };
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  // Handle CORS + Private Network Access preflight for Android APK (https://appassets.androidplatform.net -> LAN HTTP)
  if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
    const cors = getCorsHeaders(req);
    res.writeHead(204, { ...cors, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  const json = (status, data) => sendJson(res, status, data, req);

  // Direct LAN APK download (supports GET and HEAD, serves local build or cached release APK)
  if (pathname === '/download/mojian.apk' && (req.method === 'GET' || req.method === 'HEAD')) {
    const cachedApk = path.join(DATA_DIR, 'cached-latest.apk');
    const localApk = path.join(__dirname, '墨笺-MR001.apk');
    const apkPath = fs.existsSync(cachedApk) ? cachedApk : localApk;
    if (!fs.existsSync(apkPath)) {
      res.writeHead(404);
      res.end('APK not built yet');
      return;
    }
    const stat = fs.statSync(apkPath);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': 'attachment; filename="mojian-MR001.apk"',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(apkPath).pipe(res);
    return;
  }

  // LAN APK relay metadata (no auth secrets, lets same-Wi-Fi phones check PC APK version + SHA-256)
  if (pathname === '/api/lan-apk-info' && req.method === 'GET') {
    const cachedMetaPath = path.join(DATA_DIR, 'cached-latest.json');
    const cachedApk = path.join(DATA_DIR, 'cached-latest.apk');
    const localApk = path.join(__dirname, '墨笺-MR001.apk');
    if (fs.existsSync(cachedApk) && fs.existsSync(cachedMetaPath)) {
      const m = readJson(cachedMetaPath, null);
      if (m?.version) {
        const size = fs.statSync(cachedApk).size;
        const sha256 = m.sha256 || sha256HexBuf(fs.readFileSync(cachedApk));
        return json(200, { ok: true, version: m.version, size, sha256, source: 'cached-release' });
      }
    }
    if (fs.existsSync(localApk)) {
      const buf = fs.readFileSync(localApk);
      return json(200, { ok: true, version: APP_VERSION, size: buf.length, sha256: sha256HexBuf(buf), source: 'local-build' });
    }
    return json(200, { ok: false });
  }

  // Loopback-only: cache latest GitHub APK on PC with mandatory SHA-256 check on mirrors (Doc #2)
  if (pathname === '/api/cache-latest-apk' && req.method === 'POST') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    try {
      const body = await readBody(req).catch(() => ({}));
      const urlStr = String(body.url || '').trim();
      const ver = String(body.version || '').trim();
      const expectedSha = String(body.sha256 || '').trim().toLowerCase();
      if (!urlStr || !ver) return json(400, { ok: false, error: '缺少下载参数' });
      const urlCheck = isTrustedUpdateAssetUrl(urlStr, {
        allowMirror: body.allowMirror === true,
        mirrorHost: body.mirrorHost || '',
        expectedSha,
      });
      if (!urlCheck.ok) return json(400, { ok: false, error: urlCheck.error });
      const resp = await fetch(urlStr, { signal: AbortSignal.timeout(90000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 100000 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('安装包校验失败');
      const actualSha = sha256HexBuf(buf);
      if (/^[a-f0-9]{64}$/.test(expectedSha) && actualSha !== expectedSha) {
        throw new Error('安装包 SHA-256 校验不匹配，已中止保存');
      }
      ensureDir(DATA_DIR);
      const tmp = path.join(DATA_DIR, 'cached-latest.apk.part');
      const dst = path.join(DATA_DIR, 'cached-latest.apk');
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dst);
      atomicWrite(path.join(DATA_DIR, 'cached-latest.json'), JSON.stringify({ version: ver, size: buf.length, sha256: actualSha, at: Date.now() }));
      return json(200, { ok: true, version: ver, size: buf.length, sha256: actualSha });
    } catch (err) {
      return json(502, { ok: false, error: `缓存安装包失败：${err.message}` });
    }
  }

  // Loopback-only: real-time desktop update download progress
  if (pathname === '/api/desktop-update-progress' && req.method === 'GET') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    return json(200, { ok: true, ...desktopUpdateState });
  }

  // Loopback-only: persist desktop preferences (e.g. updateMirrorUrl) so tray launcher reads the same mirror
  if (pathname === '/api/desktop-prefs' && req.method === 'POST') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    try {
      const body = await readBody(req);
      if (body.updateMirrorUrl !== undefined) {
        const val = String(body.updateMirrorUrl || '').trim().replace(/\/+$/, '');
        if (val && !/^https:\/\/[a-z0-9.-]+/i.test(val)) {
          return json(400, { ok: false, error: '镜像地址必须以 https:// 开头' });
        }
        config.updateMirrorUrl = val;
        atomicWrite(CONFIG_PATH, JSON.stringify(config, null, 2));
      }
      return json(200, { ok: true, updateMirrorUrl: config.updateMirrorUrl || '' });
    } catch (err) {
      return json(400, { ok: false, error: err.message });
    }
  }

  // Loopback-only: download & verify Windows portable zip with proxy + real streaming progress and hand off cleanly to 更新桌面端.ps1
  if (pathname === '/api/apply-desktop-update' && req.method === 'POST') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    try {
      const body = await readBody(req).catch(() => ({}));
      const urlStr = String(body.url || '').trim();
      const ver = String(body.version || '').replace(/^v/i, '').trim();
      const expectedSha = String(body.sha256 || '').trim().toLowerCase();
      if (!urlStr || !ver) return json(400, { ok: false, error: '缺少更新参数（url/version）' });
      if (!/^\d+\.\d+\.\d+$/.test(ver)) return json(400, { ok: false, error: '版本号格式无效' });
      if (compareSemverSimple(APP_VERSION, ver) >= 0) {
        return json(400, { ok: false, error: `拒绝降级或重复安装（当前 v${APP_VERSION}，目标 v${ver}）` });
      }
      const allowMirror = body.allowMirror === true;
      const mirrorHost = String(body.mirrorHost || '').trim();
      const urlCheck = isTrustedUpdateAssetUrl(urlStr, { allowMirror, mirrorHost, expectedSha });
      if (!urlCheck.ok) return json(400, { ok: false, error: urlCheck.error });

      const proxyUrl = resolveSystemProxy();
      setDesktopUpdateState({
        phase: 'downloading',
        version: ver,
        percent: 0,
        received: 0,
        total: 0,
        proxy: proxyUrl ? new URL(proxyUrl).host : '',
        errorType: '',
        message: proxyUrl ? `正在通过系统代理（${new URL(proxyUrl).host}）下载 v${ver}…` : `正在连接并下载 v${ver}…`,
      });

      let dlRes;
      try {
        dlRes = await downloadTrustedUpdateZip(urlStr, {
          allowMirror,
          mirrorHost,
          expectedSha,
          proxyUrl,
          onProgress: ({ received, total, percent }) => {
            setDesktopUpdateState({
              phase: 'downloading',
              percent,
              received,
              total,
              message: total > 0
                ? `正在下载 v${ver}：${percent}%（${(received / 1048576).toFixed(2)} / ${(total / 1048576).toFixed(2)} MB）`
                : `正在下载 v${ver}：已接收 ${(received / 1048576).toFixed(2)} MB…`,
            });
          },
        });
      } catch (firstErr) {
        // If proxy failed, try direct fallback once before returning network error with mirror tip
        if (proxyUrl && firstErr?.errorType === 'network') {
          setDesktopUpdateState({
            phase: 'downloading',
            message: `代理下载失败，正在尝试直连 v${ver}…`,
          });
          dlRes = await downloadTrustedUpdateZip(urlStr, {
            allowMirror,
            mirrorHost,
            expectedSha,
            proxyUrl: '',
            onProgress: ({ received, total, percent }) => {
              setDesktopUpdateState({
                phase: 'downloading',
                percent,
                received,
                total,
                proxy: '',
                message: total > 0
                  ? `正在直连下载 v${ver}：${percent}%（${(received / 1048576).toFixed(2)} / ${(total / 1048576).toFixed(2)} MB）`
                  : `正在直连下载 v${ver}：已接收 ${(received / 1048576).toFixed(2)} MB…`,
              });
            },
          });
        } else {
          throw firstErr;
        }
      }

      const buf = dlRes.buffer;
      setDesktopUpdateState({
        phase: 'verifying',
        percent: 100,
        received: buf.length,
        total: buf.length,
        message: '正在校验更新包格式与 SHA-256 完整性…',
      });
      if (buf.length < 100000 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
        throw Object.assign(new Error('更新包格式或大小校验失败'), { errorType: 'validation' });
      }
      const actualSha = dlRes.sha256 || sha256HexBuf(buf);
      if (/^[a-f0-9]{64}$/.test(expectedSha) && actualSha !== expectedSha) {
        throw Object.assign(new Error('更新包 SHA-256 校验不匹配，已中止更新'), { errorType: 'sha256' });
      }

      const tmpZip = path.join(os.tmpdir(), `mojian-win-update-${ver}.zip`);
      fs.writeFileSync(tmpZip, buf);
      const scriptPath = path.join(__dirname, '更新桌面端.ps1');
      if (!fs.existsSync(scriptPath)) {
        throw Object.assign(new Error('找不到 更新桌面端.ps1，请改为手动解压覆盖'), { errorType: 'launch' });
      }

      const desktopManaged = process.env.MOJIAN_DESKTOP_MANAGED === '1';
      if (desktopManaged) {
        // MojianDesktop.exe polls /api/desktop-status and launches 更新桌面端.ps1 with CREATE_BREAKAWAY_FROM_JOB!
        pendingDesktopUpdate = {
          id: `dupd-${Date.now()}`,
          version: ver,
          zipPath: tmpZip,
          sha256: actualSha,
          port: PORT,
          scriptPath,
          cleanupZip: true,
          at: Date.now(),
        };
        setDesktopUpdateState({
          phase: 'launching',
          percent: 100,
          message: `校验通过，正在通知桌面端退出并重启更新到 v${ver}…`,
        });
        return json(200, {
          ok: true,
          mode: 'desktop-breakaway',
          version: ver,
          sha256: actualSha,
          size: buf.length,
          message: `已下载并校验 v${ver}，桌面端正在自动退出并替换重启…`,
        });
      }

      // Standalone node server.mjs: directly spawn detached PowerShell updater & shut down gracefully
      if (process.platform === 'win32') {
        const psArgs = [
          '-NoProfile', '-ExecutionPolicy', 'Bypass',
          '-File', scriptPath,
          '-ZipPath', tmpZip,
          '-Port', String(PORT),
          '-WaitPid', String(process.pid),
          '-CleanupZip',
        ];
        if (/^[a-f0-9]{64}$/.test(actualSha)) psArgs.push('-ExpectedSha256', actualSha);
        const child = spawn('powershell.exe', psArgs, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.unref();
        setDesktopUpdateState({
          phase: 'launching',
          percent: 100,
          message: `已校验 v${ver} 并启动自动更新脚本，即将重启…`,
        });
        json(200, {
          ok: true,
          mode: 'standalone-script',
          version: ver,
          sha256: actualSha,
          size: buf.length,
          message: `已校验 v${ver} 并启动自动更新脚本，即将重启…`,
        });
        setTimeout(() => gracefulExit(0), 250);
        return;
      }
      return json(400, { ok: false, errorType: 'launch', error: '自动更新脚本仅适用于 Windows，请下载压缩包手动覆盖' });
    } catch (err) {
      const errorType = err?.errorType || (/sha-?256/i.test(String(err?.message || '')) ? 'sha256' : 'network');
      const hint = errorType === 'network' && !err?.noHint
        ? '（网络超时或代理不可达，可在「设置 → 更新加速镜像前缀」填写 HTTPS 镜像后重试，或点手动下载）'
        : '';
      const msg = `桌面端自动更新失败：${err.message}${hint}`;
      setDesktopUpdateState({ phase: 'error', errorType, message: msg });
      return json(502, { ok: false, errorType, error: msg });
    }
  }

  // Loopback-only graceful shutdown (used by desktop updater & version-mismatch launcher restart)
  if (pathname === '/api/shutdown' && req.method === 'POST') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    json(200, { ok: true, message: 'shutting down' });
    setTimeout(() => gracefulExit(0), 60);
    return;
  }

  // Loopback-only automatic daily backup list & safe one-click restore (sorted by mtime desc)
  if (pathname === '/api/backups' && req.method === 'GET') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    try {
      const files = fs.readdirSync(BACKUP_DIR)
        .filter((f) => /^store-[\w-]+\.json$/.test(f))
        .map((f) => {
          const st = fs.statSync(path.join(BACKUP_DIR, f));
          return { name: f, size: st.size, mtime: st.mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      return json(200, { ok: true, backups: files });
    } catch (err) {
      return json(500, { ok: false, error: err.message });
    }
  }

  if (pathname === '/api/backups/restore' && req.method === 'POST') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    try {
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      if (!/^store-[\w-]+\.json$/.test(name)) return json(400, { ok: false, error: '非法备份文件名' });
      const target = path.join(BACKUP_DIR, name);
      if (!fs.existsSync(target)) return json(404, { ok: false, error: '备份文件不存在' });
      const backupData = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!backupData || !backupData.books || !backupData.entries) return json(400, { ok: false, error: '备份内容损坏' });
      // Save safety snapshot before overwriting store
      const prevStore = store;
      atomicWrite(path.join(BACKUP_DIR, `store-prerestore-${Date.now()}.json`), JSON.stringify(prevStore));
      pruneOldBackups();

      // Re-sequence EVERY restored item + emit purged tombstones for items absent in backup (NEW-05)
      let seq = Math.max(Number(prevStore.globalSeq || 0), Number(backupData.globalSeq || 0));
      const now = Date.now();
      const restored = { ...defaultStore(), ...backupData };
      for (const colName of ['books', 'volumes', 'entries', 'beams']) {
        const nextCol = {};
        const srcCol = restored[colName] && typeof restored[colName] === 'object' ? restored[colName] : {};
        for (const [id, item] of Object.entries(srcCol)) {
          if (!item || typeof item !== 'object') continue;
          nextCol[id] = { ...item, serverSeq: ++seq };
        }
        const prevCol = prevStore[colName] && typeof prevStore[colName] === 'object' ? prevStore[colName] : {};
        for (const [id, oldItem] of Object.entries(prevCol)) {
          if (!nextCol[id] && oldItem && !oldItem.purged) {
            nextCol[id] = {
              id,
              purged: true,
              deletedAt: now,
              updatedAt: now,
              rev: (oldItem.rev || 1) + 1,
              serverSeq: ++seq,
            };
          }
        }
        restored[colName] = nextCol;
      }
      restored.globalSeq = seq;
      restored.storeId = backupData.storeId || prevStore.storeId || randomId();
      restored.snapshots = {};
      store = restored;
      persistStoreImmediate();
      syncMirrorToDisk();
      broadcastEvent('sync-update', {
        globalSeq: store.globalSeq,
        fromDeviceId: 'backup-restore',
        fromDeviceLabel: '备份恢复',
        conflictCount: 0,
        ts: Date.now(),
      });
      return json(200, {
        ok: true,
        globalSeq: store.globalSeq,
        books: Object.values(store.books || {}).filter((x) => !x.purged).length,
        entries: Object.values(store.entries || {}).filter((x) => !x.purged).length,
      });
    } catch (err) {
      return json(500, { ok: false, error: err.message });
    }
  }

  // Health / discovery (no sensitive secrets; strict loopback check prevents DNS rebinding!)
  if (pathname === '/api/ping' && req.method === 'GET') {
    const authed = isAuthorized(req, urlObj);
    const localClient = isStrictLoopback(req) || isPrivateLanIp(req.socket?.remoteAddress || '');
    return json(200, {
      ok: true,
      app: 'mojian',
      version: APP_VERSION,
      storeId: store.storeId,
      ...(localClient ? { hostname: os.hostname() } : {}),
      authed,
      isLocal: isStrictLoopback(req),
      ...(isStrictLoopback(req) || authed ? { onlineRemoteCount: getOnlineRemoteCount() } : {}),
      globalSeq: store.globalSeq,
      serverTime: Date.now(),
    });
  }

  // Loopback-only GitHub Release update checker (cached 6h; rate-limit-safe fallback chain + optional HTTPS mirror)
  if (pathname === '/api/check-update' && req.method === 'GET') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    const force = urlObj.searchParams.get('force') === '1';
    const rawMirror = String(urlObj.searchParams.get('mirror') || '').trim().replace(/\/+$/, '');
    const mirror = /^https:\/\/[a-z0-9.-]+/i.test(rawMirror) ? rawMirror : '';
    const wrapUrl = (u) => (mirror && u && u.startsWith('https://')) ? `${mirror}/${u}` : u;
    const now = Date.now();
    if (!force && !mirror && updateCache.data && now - updateCache.at < 6 * 3600 * 1000) {
      return json(200, { ...updateCache.data, cached: true });
    }
    const buildPayload = ({ latestVersion, htmlUrl, notes, publishedAt, apkAsset, winAsset, source }) => ({
      ok: true,
      source: mirror ? `mirror:${source}` : source,
      currentVersion: APP_VERSION,
      latestVersion,
      hasUpdate: compareSemverSimple(APP_VERSION, latestVersion) < 0,
      htmlUrl: htmlUrl || 'https://github.com/Moiradimension/mojian/releases/latest',
      notes: String(notes || '').slice(0, 1200),
      publishedAt: publishedAt || '',
      apkAsset: apkAsset ? { ...apkAsset, url: wrapUrl(apkAsset.url) } : null,
      winAsset: winAsset ? { ...winAsset, url: wrapUrl(winAsset.url) } : null,
    });
    const errors = [];
    // 1) Try GitHub Releases API (richest metadata; may hit 60/hr unauth IP rate limit)
    try {
      const resp = await fetch('https://api.github.com/repos/Moiradimension/mojian/releases/latest', {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Mojian-Desktop/${APP_VERSION}`,
        },
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const rel = await resp.json();
      const latestVersion = String(rel.tag_name || '').replace(/^v/i, '').trim();
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const apk = assets.find((a) => /\.apk$/i.test(a.name || ''));
      const win = assets.find((a) => /windows.*\.zip$/i.test(a.name || ''));
      const apkSha = String(apk?.digest || '').replace(/^sha256:/i, '').trim().toLowerCase();
      const winSha = String(win?.digest || '').replace(/^sha256:/i, '').trim().toLowerCase();
      const payload = buildPayload({
        source: 'github-api',
        latestVersion,
        htmlUrl: rel.html_url,
        notes: rel.body,
        publishedAt: rel.published_at,
        apkAsset: apk ? { name: apk.name, url: apk.browser_download_url, size: Number(apk.size || 0), sha256: /^[a-f0-9]{64}$/.test(apkSha) ? apkSha : '' } : null,
        winAsset: win ? { name: win.name, url: win.browser_download_url, size: Number(win.size || 0), sha256: /^[a-f0-9]{64}$/.test(winSha) ? winSha : '' } : null,
      });
      if (!mirror) updateCache = { at: now, data: payload };
      return json(200, payload);
    } catch (err) {
      errors.push(`api:${err.message}`);
    }
    // 2) Fallback: zero-rate-limit raw release.json on main (supports optional mirror prefix)
    try {
      const metaUrl = wrapUrl(`https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json${force ? `?t=${now}` : ''}`);
      const resp = await fetch(metaUrl, {
        headers: { 'User-Agent': `Mojian-Desktop/${APP_VERSION}` },
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const meta = await resp.json();
      const latestVersion = String(meta.version || '').replace(/^v/i, '').trim();
      if (!latestVersion) throw new Error('missing version');
      const payload = buildPayload({
        source: 'raw-meta',
        latestVersion,
        htmlUrl: meta.htmlUrl,
        notes: meta.notes,
        publishedAt: meta.publishedAt,
        apkAsset: meta.apkAsset,
        winAsset: meta.winAsset,
      });
      if (!mirror) updateCache = { at: now, data: payload };
      return json(200, payload);
    } catch (err) {
      errors.push(`meta:${err.message}`);
    }
    // 3) Fallback: zero-rate-limit web redirect /releases/latest + expanded_assets (respects mirror + backfills sha256 from release.json)
    try {
      const redir = await fetch(wrapUrl('https://github.com/Moiradimension/mojian/releases/latest'), {
        redirect: 'manual',
        headers: { 'User-Agent': `Mojian-Desktop/${APP_VERSION}` },
        signal: AbortSignal.timeout(6000),
      });
      const loc = redir.headers.get('location') || '';
      const m = loc.match(/\/releases\/tag\/(v?[\d.]+)/i);
      if (!m) throw new Error(`redirect=${redir.status}`);
      const tag = m[1];
      const latestVersion = tag.replace(/^v/i, '');
      let apkAsset = null;
      let winAsset = null;
      let metaHint = null;
      try {
        const mr = await fetch(wrapUrl(`https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json?t=${now}`), {
          headers: { 'User-Agent': `Mojian-Desktop/${APP_VERSION}` },
          signal: AbortSignal.timeout(4000),
        });
        if (mr.ok) {
          const mj = await mr.json();
          if (String(mj?.version || '').replace(/^v/i, '').trim() === latestVersion) metaHint = mj;
        }
      } catch { /* optional sha256 backfill */ }
      try {
        const exp = await fetch(wrapUrl(`https://github.com/Moiradimension/mojian/releases/expanded_assets/${encodeURIComponent(tag)}`), {
          headers: { 'User-Agent': `Mojian-Desktop/${APP_VERSION}` },
          signal: AbortSignal.timeout(6000),
        });
        if (exp.ok) {
          const html = await exp.text();
          const links = [...new Set([...html.matchAll(/\/Moiradimension\/mojian\/releases\/download\/[^"'\s<>]+/g)].map((x) => x[0]))];
          const apkRel = links.find((l) => /\.apk$/i.test(l));
          const winRel = links.find((l) => /windows.*\.zip$/i.test(l));
          if (apkRel) apkAsset = { name: path.basename(apkRel), url: `https://github.com${apkRel}`, size: Number(metaHint?.apkAsset?.size || 0), sha256: String(metaHint?.apkAsset?.sha256 || '') };
          if (winRel) winAsset = { name: path.basename(winRel), url: `https://github.com${winRel}`, size: Number(metaHint?.winAsset?.size || 0), sha256: String(metaHint?.winAsset?.sha256 || '') };
        }
      } catch { /* optional assets scrape */ }
      const payload = buildPayload({
        source: 'web-redirect',
        latestVersion,
        htmlUrl: `https://github.com/Moiradimension/mojian/releases/tag/${tag}`,
        notes: metaHint?.notes || '',
        publishedAt: metaHint?.publishedAt || '',
        apkAsset: apkAsset || metaHint?.apkAsset || null,
        winAsset: winAsset || metaHint?.winAsset || null,
      });
      if (!mirror) updateCache = { at: now, data: payload };
      return json(200, payload);
    } catch (err) {
      errors.push(`web:${err.message}`);
    }
    return json(502, { ok: false, error: `暂时无法连接 GitHub（${errors.join(' / ')}）` });
  }

  // Loopback-only lightweight desktop tray status (incoming phone beams + latest chapter)
  if (pathname === '/api/desktop-status' && req.method === 'GET') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    const latestBeam = Object.values(store.beams || {})
      .filter((b) => !b.deletedAt && !b.purged)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] || null;
    const latestEntry = Object.values(store.entries || {})
      .filter((e) => !e.deletedAt && !e.purged && e.kind === 'chapter')
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
    return json(200, {
      ok: true,
      latestBeamId: latestBeam?.id || '',
      latestBeamDevice: latestBeam?.deviceLabel || '',
      latestBeamDeviceId: latestBeam?.deviceId || '',
      latestBeamText: latestBeam ? String(latestBeam.text || '').slice(0, 80) : '',
      latestBeamAt: latestBeam?.createdAt || 0,
      lastEntryId: latestEntry?.id || '',
      lastEntryTitle: latestEntry?.title || '',
      updateMirrorUrl: config.updateMirrorUrl || '',
      pendingUpdate: pendingDesktopUpdate,
    });
  }

  // Pair using 4-digit PIN (rate-limited for non-loopback; strict loopback prevents DNS rebinding)
  if (pathname === '/api/pair' && req.method === 'POST') {
    try {
      const clientIp = req.socket?.remoteAddress || 'unknown';
      const strictLocal = isStrictLoopback(req);
      if (!strictLocal) {
        const lim = checkPairRateLimit(clientIp);
        if (!lim.ok) {
          return json(429, { ok: false, error: `输错次数过多，请在 ${lim.retrySec} 秒后再试` });
        }
      }
      const body = await readBody(req);
      const pin = String(body.pin || '').trim();
      const token = String(body.token || '').trim();
      if (strictLocal || (pin && pin === config.pairPin) || (token && token === config.pairToken)) {
        clearPairFailure(clientIp);
        return json(200, { ok: true, token: config.pairToken });
      }
      recordPairFailure(clientIp);
      return json(401, { ok: false, error: '配对码不正确，请对照电脑端「同步」显示的 4 位数字' });
    } catch (err) {
      return json(400, { ok: false, error: err.message });
    }
  }

  // Protected API routes
  if (pathname.startsWith('/api/')) {
    if (!isAuthorized(req, urlObj)) {
      return json(401, { ok: false, error: '需要配对授权', needsPair: true });
    }

    // Content-addressed Cover Media API (/api/media/<sha256>)
    const mediaMatch = pathname.match(/^\/api\/media\/([a-f0-9]{64})$/);
    if (mediaMatch) {
      const hash = mediaMatch[1];
      const fp = mediaFilePath(hash);
      if (req.method === 'HEAD') {
        res.writeHead(fs.existsSync(fp) ? 200 : 404, { 'Cache-Control': 'public, max-age=31536000, immutable', ...getCorsHeaders(req) });
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const dataUrl = readMediaDataUrl(hash);
        if (!dataUrl) return json(404, { ok: false, error: '媒体不存在' });
        return json(200, { ok: true, hash, dataUrl });
      }
      if (req.method === 'POST') {
        try {
          const body = await readBody(req);
          writeMediaDataUrl(hash, body.dataUrl);
          return json(200, { ok: true, hash });
        } catch (err) {
          return json(400, { ok: false, error: err.message });
        }
      }
      return json(405, { ok: false, error: '不支持的方法' });
    }

    if (pathname === '/api/info' && req.method === 'GET') {
      const lanUrls = getLanUrls();
      const onlineIds = getOnlineRemoteDeviceIds();
      const activeSseRemoteIds = new Set(
        Array.from(sseClients.values()).filter((m) => !m?.isLoopback && m?.deviceId).map((m) => m.deviceId)
      );
      const devicesList = Object.values(store.devices)
        .filter((d) => d && d.id !== 'webdav-cloud')
        .map((d) => {
          const isSelf = Boolean(d.isLocal);
          const online = !isSelf && (activeSseRemoteIds.has(d.id) || onlineIds.has(d.id));
          return { ...d, isLocal: isSelf, online };
        })
        .sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || (a.isLocal ? 1 : 0) - (b.isLocal ? 1 : 0) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
        .slice(0, 12);
      return json(200, {
        ok: true,
        version: APP_VERSION,
        storeId: store.storeId,
        hostname: os.hostname(),
        port: PORT,
        discoverPort: DISCOVER_PORT,
        lanUrls,
        // Expose pairing secrets only to authorized loopback or already-paired user
        pairPin: isStrictLoopback(req) ? config.pairPin : undefined,
        pairToken: isStrictLoopback(req) ? config.pairToken : undefined,
        updateMirrorUrl: isStrictLoopback(req) ? (config.updateMirrorUrl || '') : undefined,
        mirrorDir: MIRROR_DIR,
        dataDir: DATA_DIR,
        globalSeq: store.globalSeq,
        onlineRemoteCount: onlineIds.size,
        devices: devicesList,
        counts: {
          books: Object.values(store.books).filter((x) => !x.deletedAt && !x.purged).length,
          entries: Object.values(store.entries).filter((x) => !x.deletedAt && !x.purged).length,
          beams: Object.values(store.beams).filter((x) => !x.deletedAt && !x.purged).length,
        },
        webdav: {
          url: config.webdav.url || '',
          username: config.webdav.username || '',
          hasPassword: Boolean(config.webdav.password),
          hasE2eeKey: Boolean(config.webdav.e2eeKey),
          remotePath: config.webdav.remotePath || 'mojian/mojian-sync.json',
          lastWebdavSyncAt: store.lastWebdavSyncAt,
          lastWebdavStatus: store.lastWebdavStatus,
        },
      });
    }

    if (pathname === '/api/reset-pair' && req.method === 'POST') {
      if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅可在电脑本机重置配对码' });
      config.pairPin = randomPin();
      config.pairToken = randomToken();
      atomicWrite(CONFIG_PATH, JSON.stringify(config, null, 2));
      return json(200, { ok: true, pairPin: config.pairPin, pairToken: config.pairToken, lanUrls: getLanUrls() });
    }

    if (pathname === '/api/sync' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        return json(200, handleSync(body, { isLoopbackClient: isStrictLoopback(req) }));
      } catch (err) {
        return json(400, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/snapshots' && req.method === 'GET') {
      const entryId = urlObj.searchParams.get('entryId') || '';
      const list = entryId
        ? readEntrySnapshots(entryId).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 40)
        : [];
      return json(200, { ok: true, snapshots: list });
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...getCorsHeaders(req),
      });
      const devId = String(urlObj.searchParams.get('deviceId') || '').slice(0, 64);
      const devLabel = String(urlObj.searchParams.get('label') || '').slice(0, 40);
      const isLoop = isStrictLoopback(req);
      sseClients.set(res, { deviceId: devId, deviceLabel: devLabel, isLoopback: isLoop, connectedAt: Date.now() });
      const onlineCount = getOnlineRemoteCount();
      res.write(`event: hello\ndata: ${JSON.stringify({ globalSeq: store.globalSeq, onlineRemoteCount: onlineCount })}\n\n`);
      if (!isLoop) {
        broadcastEvent('presence', { onlineRemoteCount: onlineCount, deviceId: devId, deviceLabel: devLabel, online: true });
      }
      req.on('close', () => {
        const meta = sseClients.get(res);
        sseClients.delete(res);
        if (meta && !meta.isLoopback) {
          broadcastEvent('presence', { onlineRemoteCount: getOnlineRemoteCount(), deviceId: meta.deviceId, deviceLabel: meta.deviceLabel, online: false });
        }
      });
      return;
    }

    if (pathname === '/api/mirror' && req.method === 'POST') {
      syncMirrorToDisk();
      return json(200, { ok: true, mirrorDir: MIRROR_DIR, fileCount: Object.keys(mirrorMap).length });
    }

    if (pathname === '/api/open-mirror' && req.method === 'POST') {
      if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅可在电脑本机打开文件夹' });
      try {
        ensureDir(MIRROR_DIR);
        if (process.platform === 'win32') {
          spawn('explorer.exe', [MIRROR_DIR], { detached: true, stdio: 'ignore' }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [MIRROR_DIR], { detached: true, stdio: 'ignore' }).unref();
        } else {
          spawn('xdg-open', [MIRROR_DIR], { detached: true, stdio: 'ignore' }).unref();
        }
        return json(200, { ok: true, mirrorDir: MIRROR_DIR });
      } catch (err) {
        return json(500, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/beam' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const text = String(body.text || '').trim();
        if (!text) return json(400, { ok: false, error: '快传内容不能为空' });
        const now = Date.now();
        const id = `beam-${randomId().slice(0, 12)}`;
        const beam = {
          id,
          text: text.slice(0, 20000),
          deviceLabel: String(body.deviceLabel || `${os.hostname()} · 电脑`).slice(0, 40),
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          purged: false,
          rev: 1,
          serverSeq: ++store.globalSeq,
          deviceId: String(body.deviceId || 'desktop-tray'),
        };
        store.beams[id] = beam;
        scheduleSave();
        broadcastEvent('sync-update', {
          globalSeq: store.globalSeq,
          fromDeviceId: beam.deviceId,
          fromDeviceLabel: beam.deviceLabel,
          conflictCount: 0,
          ts: now,
        });
        return json(200, { ok: true, beam });
      } catch (err) {
        return json(400, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/webdav/config' && req.method === 'POST') {
      if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅可在电脑本机修改云同步设置' });
      try {
        const body = await readBody(req);
        config.webdav.url = String(body.url || '').trim();
        config.webdav.username = String(body.username || '').trim();
        if (body.password) config.webdav.password = String(body.password);
        if (body.clearE2eeKey) config.webdav.e2eeKey = '';
        else if (typeof body.e2eeKey === 'string' && body.e2eeKey) config.webdav.e2eeKey = body.e2eeKey;
        config.webdav.remotePath = String(body.remotePath || 'mojian/mojian-sync.json').trim();
        atomicWrite(CONFIG_PATH, JSON.stringify(config, null, 2));
        return json(200, { ok: true, hasPassword: Boolean(config.webdav.password), hasE2eeKey: Boolean(config.webdav.e2eeKey) });
      } catch (err) {
        return json(400, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/webdav/action' && req.method === 'POST') {
      if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅可在电脑本机执行电脑端 WebDAV 同步' });
      try {
        const body = await readBody(req);
        const result = await webdavRequest(body.action, body.config);
        return json(200, result);
      } catch (err) {
        return json(400, { ok: false, error: err.message });
      }
    }

    return json(404, { ok: false, error: '未知接口' });
  }

  return serveStatic(req, res, pathname);
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[error] 端口 ${PORT} 已被占用，请关闭占用该端口的程序或指定新的 PORT 环境变量。`);
  } else {
    console.error('[error] 服务启动失败:', err);
  }
  process.exit(1);
});

const IS_MAIN_MODULE = Boolean(process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename));

if (IS_MAIN_MODULE) {
  server.listen(PORT, HOST, () => {
    const lan = getLanUrls();
    console.log('╔════════════════════════════════════════════════════╗');
    console.log('║          墨笺 (MoJian) · 小说笔记同步服务          ║');
    console.log('╚════════════════════════════════════════════════════╝');
    console.log(`  电脑访问:  http://localhost:${PORT}`);
    if (lan.length > 0) {
      console.log(`  手机访问:  ${lan[0].url}  （或直接用手机扫电脑页面里的二维码）`);
    } else {
      console.log(`  手机访问:  请确保电脑已连接 Wi-Fi 局域网（端口 ${PORT}）`);
    }
    console.log(`  配对码:    ${config.pairPin}`);
    console.log(`  文稿镜像:  ${MIRROR_DIR}`);
    console.log(`  局域网发现: UDP ${DISCOVER_PORT}`);
    console.log('');
    startDiscoveryResponder();
  });
}

// Zero-config LAN UDP auto-discovery so phones never have to type IP addresses
function startDiscoveryResponder() {
  try {
    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udp.on('error', () => { /* non-fatal if port blocked */ });
    udp.on('message', (msg, rinfo) => {
      const s = msg.toString('utf8').trim();
      if (!s.startsWith('MOJIAN_DISCOVER_V1')) return;
      const lan = getLanUrls({ clientIp: rinfo.address });
      const payload = JSON.stringify({
        app: 'mojian',
        version: APP_VERSION,
        hostname: os.hostname(),
        port: PORT,
        url: lan[0]?.url || '',
        urls: lan.map((x) => x.url),
      });
      const buf = Buffer.from(payload, 'utf8');
      udp.send(buf, 0, buf.length, rinfo.port, rinfo.address, () => {});
    });
    udp.bind(DISCOVER_PORT, '0.0.0.0');
  } catch { /* non-fatal */ }
}

function gracefulExit(code = 0) {
  try {
    if (saveTimer) clearTimeout(saveTimer);
    persistStoreImmediate();
    syncMirrorToDisk();
  } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  process.exit(code);
}

process.on('SIGINT', () => gracefulExit(0));
process.on('SIGTERM', () => gracefulExit(0));
