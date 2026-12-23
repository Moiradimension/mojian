import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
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
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const MIRROR_MAP_PATH = path.join(DATA_DIR, 'mirror_map.json');
const TOMBSTONE_TTL_MS = 90 * 24 * 3600 * 1000;

// Simple PIN brute-force rate limiter (per client IP)
const pairAttempts = new Map();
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
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '1.5.0';
  } catch {
    return '1.5.0';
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
    cfg.webdav = { url: '', username: '', password: '', remotePath: 'mojian/mojian-sync.json', autoSync: false };
    changed = true;
  }
  if (changed) atomicWrite(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  return cfg;
}

function defaultStore() {
  return {
    schemaVersion: 1,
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
let store = { ...defaultStore(), ...readJson(STORE_PATH, {}) };
for (const key of ['books', 'volumes', 'entries', 'beams', 'dailyStats', 'hourlyStats', 'bookDailyStats', 'devices']) {
  if (!store[key] || typeof store[key] !== 'object') store[key] = {};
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
    const files = fs.readdirSync(BACKUP_DIR)
      .filter((f) => f.startsWith('store-') && f.endsWith('.json'))
      .sort()
      .reverse();
    for (const f of files.slice(30)) {
      fs.unlinkSync(path.join(BACKUP_DIR, f));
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
        // Never dump chapters/settings belonging to a deleted or purged book into 灵感速记/!
        if (!book || book.deletedAt || book.purged) continue;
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
function getLanUrls() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    const lower = name.toLowerCase();
    const isVirtual = /wsl|docker|hyper-v|vethernet|vmware|vbox|loopback|tunnel|teredo|bluetooth/.test(lower);
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      const isPrivate =
        addr.startsWith('192.168.') ||
        addr.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(addr);
      if (!isPrivate) continue;
      let score = 0;
      if (addr.startsWith('192.168.')) score += 10;
      if (/wi-?fi|wlan|无线/.test(lower)) score += 6;
      if (/ethernet|以太网|en\d/.test(lower)) score += 4;
      if (isVirtual) score -= 20;
      candidates.push({ name, address: addr, score, isVirtual });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.map((c) => ({
    name: c.name,
    ip: c.address,
    url: `http://${c.address}:${PORT}`,
    pairUrl: `http://${c.address}:${PORT}/?pair=${encodeURIComponent(config.pairToken)}`,
    apkDeepLink: `mojian://pair?url=${encodeURIComponent(`http://${c.address}:${PORT}`)}&token=${encodeURIComponent(config.pairToken)}`,
  }));
}

function isLoopback(req) {
  const ip = req.socket?.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// Strict loopback also checks Host header to guard against DNS rebinding attacks
function isStrictLoopback(req) {
  if (!isLoopback(req)) return false;
  const rawHost = String(req.headers?.host || '').trim().toLowerCase();
  if (!rawHost) return true;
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
  if (isLoopback(req)) return true;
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
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...getCorsHeaders(req),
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
// SSE Live Events
// ---------------------------------------------------------------------------
const sseClients = new Set();

function broadcastEvent(eventName, payload) {
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

setInterval(() => {
  for (const res of sseClients) {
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
        applied.push({ id: cleaned.id, serverSeq: seq, rev: 1, entity: col[cleaned.id] });
        changed = true;
        continue;
      }
      const seq = ++store.globalSeq;
      const saved = {
        ...cleaned,
        deviceId: deviceId || cleaned.deviceId || 'unknown',
        serverSeq: seq,
        updatedAt: Number(cleaned.updatedAt || Date.now()),
        createdAt: Number(cleaned.createdAt || Date.now()),
      };
      col[saved.id] = saved;
      applied.push({ id: saved.id, serverSeq: seq, rev: saved.rev || 1, entity: saved });
      changed = true;
      continue;
    }

    // Explicit permanent delete (purge) wins when based on latest rev, already in trash, parent book dead, or non-entry with valid baseSeq
    // Note: intentionally omits raw timestamp fallback on entries so offline trash purge can never overwrite a newer edit ("edit beats delete").
    const parentBookDead = collectionName === 'entries' && cur.bookId && (!store.books[cur.bookId] || store.books[cur.bookId].purged || store.books[cur.bookId].deletedAt);
    if (cleaned.purged && (baseSeq >= (cur.serverSeq || 0) || cur.deletedAt || parentBookDead)) {
      const seq = ++store.globalSeq;
      const tombstone = { id: cur.id, purged: true, deletedAt: cleaned.deletedAt || cur.deletedAt || Date.now(), updatedAt: Date.now(), serverSeq: seq, rev: (cur.rev || 1) + 1 };
      col[cur.id] = tombstone;
      applied.push({ id: cur.id, serverSeq: seq, rev: tombstone.rev, entity: tombstone });
      changed = true;
      continue;
    }
    // Never resurrect an already-purged tombstone from stale metadata/text
    if (cur.purged && !cleaned.purged && baseSeq < (cur.serverSeq || 0)) {
      applied.push({ id: cur.id, serverSeq: cur.serverSeq, rev: cur.rev || 1, entity: cur });
      continue;
    }

    // Fast-forward: client based on latest server version (or re-sending identical content)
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
          Number(cur.order ?? 0) === Number(cleaned.order ?? 0) &&
          Boolean(cur.pinned) === Boolean(cleaned.pinned) &&
          JSON.stringify(cur.tags || []) === JSON.stringify(cleaned.tags || []) &&
          JSON.stringify(cur.annotations || []) === JSON.stringify(cleaned.annotations || [])
        : collectionName === 'beams'
          ? hashText(cur.text) === hashText(cleaned.text) && Boolean(cur.deletedAt) === Boolean(cleaned.deletedAt)
          : hashText(cur.title) === hashText(cleaned.title) &&
            hashText(cur.subtitle || '') === hashText(cleaned.subtitle || '') &&
            hashText(cur.genre || '') === hashText(cleaned.genre || '') &&
            Number(cur.targetWords || 0) === Number(cleaned.targetWords || 0) &&
            Number(cur.order ?? 0) === Number(cleaned.order ?? 0) &&
            Boolean(cur.deletedAt) === Boolean(cleaned.deletedAt) &&
            cur.kind === cleaned.kind;

    if (sameContent) {
      applied.push({ id: cur.id, serverSeq: cur.serverSeq, rev: cur.rev || 1, entity: cur });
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
        serverSeq: seq,
        rev: Math.max(Number(cur.rev || 0), Number(cleaned.rev || 0)) + 1,
        updatedAt: Number(cleaned.updatedAt || Date.now()),
      };
      col[cur.id] = saved;
      applied.push({ id: saved.id, serverSeq: seq, rev: saved.rev, entity: saved });
      changed = true;
      continue;
    }

    // Both sides changed (baseSeq < cur.serverSeq)
    if (collectionName === 'entries') {
      const textDiffers = hashText(cur.content) !== hashText(cleaned.content) || hashText(cur.title) !== hashText(cleaned.title);
      if (!textDiffers) {
        // Explicit deletion of untouched server seed should stick; otherwise edit beats delete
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
        applied.push({ id: saved.id, serverSeq: seq, rev: saved.rev, entity: saved });
        changed = true;
      } else {
        // PRESERVE BOTH! Never lose a single word.
        saveServerSnapshot(cur, 'pre-sync');
        const copyId = `conflict-${randomId()}`;
        const label = sanitizeFilename(deviceLabel || '另一设备', '另一设备').slice(0, 14);
        const copySeq = ++store.globalSeq;
        const conflictTitle = `${cleaned.title || '无标题'} [冲突副本·${label} ${formatShortTime(cleaned.updatedAt)}]`;
        const conflictCopy = {
          ...cleaned,
          id: copyId,
          title: conflictTitle,
          deletedAt: null,
          conflictOf: cur.id,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          rev: 1,
          serverSeq: copySeq,
          deviceId: deviceId || 'conflict',
        };
        col[copyId] = conflictCopy;
        // Also ensure original stays alive if incoming edited while server deleted
        if (cur.deletedAt && !cleaned.deletedAt) {
          cur.deletedAt = null;
          cur.serverSeq = ++store.globalSeq;
        }
        conflictsOut.push({
          originalId: cur.id,
          originalTitle: cur.title,
          copyId,
          copyTitle: conflictTitle,
        });
        applied.push({ id: cur.id, serverSeq: cur.serverSeq, rev: cur.rev || 1, entity: cur, conflictCopy });
        changed = true;
      }
      continue;
    }

    // Books / volumes / beams: latest updatedAt wins, edit beats delete
    const winIncoming = (cleaned.updatedAt || 0) >= (cur.updatedAt || 0);
    const seq = ++store.globalSeq;
    const saved = winIncoming
      ? { ...cur, ...cleaned, serverSeq: seq, rev: Math.max(Number(cur.rev || 0), Number(cleaned.rev || 0)) + 1 }
      : { ...cur, serverSeq: seq };
    col[cur.id] = saved;
    applied.push({ id: cur.id, serverSeq: seq, rev: saved.rev || 1, entity: saved });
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
  writeEntrySnapshots(entry.id, [snap, ...list].slice(0, 30));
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
        changed = true;
      }
    }
  }
  return changed;
}

function handleSync(payload) {
  const deviceId = String(payload.deviceId || 'unknown').slice(0, 64);
  const deviceLabel = String(payload.deviceLabel || '设备').slice(0, 40);
  const lastPullSeq = Number(payload.lastPullSeq ?? 0);
  const changes = payload.changes && typeof payload.changes === 'object' ? payload.changes : {};

  store.devices[deviceId] = { id: deviceId, label: deviceLabel, lastSeenAt: Date.now() };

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
    globalSeq: store.globalSeq,
    serverTime: Date.now(),
    applied,
    pulled,
    conflicts,
    dailyStats: store.dailyStats,
    hourlyStats: store.hourlyStats,
    bookDailyStats: store.bookDailyStats,
    mirrorDir: MIRROR_DIR,
    lastWebdavSyncAt: store.lastWebdavSyncAt,
  };
}

// ---------------------------------------------------------------------------
// WebDAV Proxy (坚果云 / Alist / Nextcloud)
// ---------------------------------------------------------------------------
function buildWebdavUrl(baseUrl, remotePath) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const rel = String(remotePath || 'mojian/mojian-sync.json').trim().replace(/^\/+/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('WebDAV 地址必须以 http:// 或 https:// 开头');
  return `${base}/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

function webdavHeaders(username, password, extra = {}) {
  const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return { Authorization: `Basic ${token}`, ...extra };
}

async function ensureWebdavParentDirs(baseUrl, remotePath, username, password) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const parts = String(remotePath || '').trim().replace(/^\/+/, '').split('/').filter(Boolean);
  parts.pop(); // remove filename
  let cur = base;
  for (const p of parts) {
    cur = `${cur}/${encodeURIComponent(p)}`;
    try {
      await fetch(cur, { method: 'MKCOL', headers: webdavHeaders(username, password) });
    } catch { /* ignore existing */ }
  }
}

async function webdavRequest(action, override) {
  const wd = {
    url: override?.url ?? config.webdav.url,
    username: override?.username ?? config.webdav.username,
    password: override?.password ? override.password : config.webdav.password,
    remotePath: override?.remotePath ?? config.webdav.remotePath ?? 'mojian/mojian-sync.json',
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
    const payload = JSON.stringify({
      exportedAt: Date.now(),
      app: 'mojian',
      schemaVersion: 1,
      books: Object.values(store.books),
      volumes: Object.values(store.volumes),
      entries: Object.values(store.entries),
      beams: Object.values(store.beams),
      dailyStats: store.dailyStats,
    });
    const resp = await fetch(targetUrl, {
      method: 'PUT',
      headers: webdavHeaders(wd.username, wd.password, { 'Content-Type': 'application/json; charset=utf-8' }),
      body: payload,
    });
    if (!resp.ok) throw new Error(`上传失败（HTTP ${resp.status}）`);
    store.lastWebdavSyncAt = Date.now();
    store.lastWebdavStatus = '已上传';
    scheduleSave();
    return { ok: true, lastWebdavSyncAt: store.lastWebdavSyncAt, message: '已同步上传至 WebDAV 云端' };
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
    const remoteData = await resp.json();
    const res = handleSync({
      deviceId: 'webdav-cloud',
      deviceLabel: 'WebDAV云端',
      lastPullSeq: 0,
      changes: {
        books: (remoteData.books || []).map((x) => ({ ...x, baseSeq: 0 })),
        volumes: (remoteData.volumes || []).map((x) => ({ ...x, baseSeq: 0 })),
        entries: (remoteData.entries || []).map((x) => ({ ...x, baseSeq: 0 })),
        beams: (remoteData.beams || []).map((x) => ({ ...x, baseSeq: 0 })),
      },
      dailyStats: remoteData.dailyStats,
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

  // LAN APK relay metadata (no auth secrets, lets same-Wi-Fi phones check PC APK version)
  if (pathname === '/api/lan-apk-info' && req.method === 'GET') {
    const cachedMetaPath = path.join(DATA_DIR, 'cached-latest.json');
    const cachedApk = path.join(DATA_DIR, 'cached-latest.apk');
    const localApk = path.join(__dirname, '墨笺-MR001.apk');
    if (fs.existsSync(cachedApk) && fs.existsSync(cachedMetaPath)) {
      const m = readJson(cachedMetaPath, null);
      if (m?.version) return json(200, { ok: true, version: m.version, size: fs.statSync(cachedApk).size, source: 'cached-release' });
    }
    if (fs.existsSync(localApk)) {
      return json(200, { ok: true, version: APP_VERSION, size: fs.statSync(localApk).size, source: 'local-build' });
    }
    return json(200, { ok: false });
  }

  // Loopback-only: cache latest GitHub APK on PC so phones on same Wi-Fi can update via LAN
  if (pathname === '/api/cache-latest-apk' && req.method === 'POST') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    try {
      const body = await readBody(req).catch(() => ({}));
      const urlStr = String(body.url || '').trim();
      const ver = String(body.version || '').trim();
      if (!urlStr || !ver) return json(400, { ok: false, error: '缺少下载参数' });
      const u = new URL(urlStr);
      const allowedHost = u.protocol === 'https:' && (u.hostname === 'github.com' || u.hostname.endsWith('.githubusercontent.com') || body.allowMirror === true);
      if (!allowedHost) return json(400, { ok: false, error: '不支持的下载源' });
      const resp = await fetch(urlStr, { signal: AbortSignal.timeout(90000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 100000 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('安装包校验失败');
      ensureDir(DATA_DIR);
      const tmp = path.join(DATA_DIR, 'cached-latest.apk.part');
      const dst = path.join(DATA_DIR, 'cached-latest.apk');
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dst);
      atomicWrite(path.join(DATA_DIR, 'cached-latest.json'), JSON.stringify({ version: ver, size: buf.length, at: Date.now() }));
      return json(200, { ok: true, version: ver, size: buf.length });
    } catch (err) {
      return json(502, { ok: false, error: `缓存安装包失败：${err.message}` });
    }
  }

  // Loopback-only automatic daily backup list & safe one-click restore
  if (pathname === '/api/backups' && req.method === 'GET') {
    if (!isStrictLoopback(req)) return json(403, { ok: false, error: '仅限本机访问' });
    try {
      const files = fs.readdirSync(BACKUP_DIR)
        .filter((f) => /^store-[\w-]+\.json$/.test(f))
        .sort()
        .reverse()
        .map((f) => {
          const st = fs.statSync(path.join(BACKUP_DIR, f));
          return { name: f, size: st.size, mtime: st.mtimeMs };
        });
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
      atomicWrite(path.join(BACKUP_DIR, `store-prerestore-${Date.now()}.json`), JSON.stringify(store));
      const nextSeq = Math.max(Number(store.globalSeq || 0), Number(backupData.globalSeq || 0)) + 1;
      store = { ...backupData, globalSeq: nextSeq };
      persistStoreImmediate();
      syncMirrorToDisk();
      broadcastEvent('sync-update', {
        globalSeq: store.globalSeq,
        fromDeviceId: 'backup-restore',
        fromDeviceLabel: '备份恢复',
        conflictCount: 0,
        ts: Date.now(),
      });
      return json(200, { ok: true, globalSeq: store.globalSeq, books: Object.keys(store.books || {}).length, entries: Object.keys(store.entries || {}).length });
    } catch (err) {
      return json(500, { ok: false, error: err.message });
    }
  }

  // Health / discovery (no sensitive secrets)
  if (pathname === '/api/ping' && req.method === 'GET') {
    const authed = isAuthorized(req, urlObj);
    return json(200, {
      ok: true,
      app: 'mojian',
      authed,
      isLocal: isLoopback(req),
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
      const payload = buildPayload({
        source: 'github-api',
        latestVersion,
        htmlUrl: rel.html_url,
        notes: rel.body,
        publishedAt: rel.published_at,
        apkAsset: apk ? { name: apk.name, url: apk.browser_download_url, size: Number(apk.size || 0) } : null,
        winAsset: win ? { name: win.name, url: win.browser_download_url, size: Number(win.size || 0) } : null,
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
    // 3) Fallback: zero-rate-limit web redirect /releases/latest + expanded_assets
    try {
      const redir = await fetch('https://github.com/Moiradimension/mojian/releases/latest', {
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
      try {
        const exp = await fetch(`https://github.com/Moiradimension/mojian/releases/expanded_assets/${encodeURIComponent(tag)}`, {
          headers: { 'User-Agent': `Mojian-Desktop/${APP_VERSION}` },
          signal: AbortSignal.timeout(6000),
        });
        if (exp.ok) {
          const html = await exp.text();
          const links = [...new Set([...html.matchAll(/\/Moiradimension\/mojian\/releases\/download\/[^"'\s<>]+/g)].map((x) => x[0]))];
          const apkRel = links.find((l) => /\.apk$/i.test(l));
          const winRel = links.find((l) => /windows.*\.zip$/i.test(l));
          if (apkRel) apkAsset = { name: path.basename(apkRel), url: `https://github.com${apkRel}`, size: 0 };
          if (winRel) winAsset = { name: path.basename(winRel), url: `https://github.com${winRel}`, size: 0 };
        }
      } catch { /* optional assets scrape */ }
      const payload = buildPayload({
        source: 'web-redirect',
        latestVersion,
        htmlUrl: `https://github.com/Moiradimension/mojian/releases/tag/${tag}`,
        notes: '',
        publishedAt: '',
        apkAsset,
        winAsset,
      });
      updateCache = { at: now, data: payload };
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
    });
  }

  // Pair using 4-digit PIN (rate-limited for non-loopback)
  if (pathname === '/api/pair' && req.method === 'POST') {
    try {
      const clientIp = req.socket?.remoteAddress || 'unknown';
      if (!isLoopback(req)) {
        const lim = checkPairRateLimit(clientIp);
        if (!lim.ok) {
          return json(429, { ok: false, error: `输错次数过多，请在 ${lim.retrySec} 秒后再试` });
        }
      }
      const body = await readBody(req);
      const pin = String(body.pin || '').trim();
      const token = String(body.token || '').trim();
      if (isLoopback(req) || (pin && pin === config.pairPin) || (token && token === config.pairToken)) {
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

    if (pathname === '/api/info' && req.method === 'GET') {
      const lanUrls = getLanUrls();
      return json(200, {
        ok: true,
        version: APP_VERSION,
        hostname: os.hostname(),
        port: PORT,
        discoverPort: DISCOVER_PORT,
        lanUrls,
        // Expose pairing secrets only to authorized loopback or already-paired user
        pairPin: isStrictLoopback(req) ? config.pairPin : undefined,
        pairToken: isStrictLoopback(req) ? config.pairToken : undefined,
        mirrorDir: MIRROR_DIR,
        dataDir: DATA_DIR,
        globalSeq: store.globalSeq,
        devices: Object.values(store.devices).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0)).slice(0, 12),
        counts: {
          books: Object.values(store.books).filter((x) => !x.deletedAt).length,
          entries: Object.values(store.entries).filter((x) => !x.deletedAt).length,
          beams: Object.values(store.beams).filter((x) => !x.deletedAt).length,
        },
        webdav: {
          url: config.webdav.url || '',
          username: config.webdav.username || '',
          hasPassword: Boolean(config.webdav.password),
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
        return json(200, handleSync(body));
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
      res.write(`event: hello\ndata: ${JSON.stringify({ globalSeq: store.globalSeq })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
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
        config.webdav.remotePath = String(body.remotePath || 'mojian/mojian-sync.json').trim();
        atomicWrite(CONFIG_PATH, JSON.stringify(config, null, 2));
        return json(200, { ok: true, hasPassword: Boolean(config.webdav.password) });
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

// Zero-config LAN UDP auto-discovery so phones never have to type IP addresses
function startDiscoveryResponder() {
  try {
    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udp.on('error', () => { /* non-fatal if port blocked */ });
    udp.on('message', (msg, rinfo) => {
      const s = msg.toString('utf8').trim();
      if (!s.startsWith('MOJIAN_DISCOVER_V1')) return;
      const lan = getLanUrls();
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

process.on('SIGINT', () => {
  try {
    if (saveTimer) clearTimeout(saveTimer);
    persistStoreImmediate();
    syncMirrorToDisk();
  } catch { /* ignore */ }
  process.exit(0);
});
