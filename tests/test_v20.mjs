// Comprehensive v2.0.0 Regression, Security & Feature Test Suite for 墨笺
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal browser shim for pure ESM imports
globalThis.window = globalThis.window || { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } };
globalThis.localStorage = globalThis.localStorage || globalThis.window.localStorage;

const { analyzeChapterText, countNovelWords, countHanOnly, countParagraphs, sha256Hex, isPrivateLanUrl } = await import('../public/js/utils.js');
const { LocalStore } = await import('../public/js/storage.js');
const { buildEpubBytes, buildDocxBytes } = await import('../public/js/epub.js');
const { renderBookCoverInnerHtml } = await import('../public/js/covers.js');
const { proofreadChapter } = await import('../public/js/proofread.js');

// ---------------------------------------------------------------------------
// 1. Static CI Guards (Historical Constraints + Module Registration)
// ---------------------------------------------------------------------------
{
  const swText = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  const jsFiles = fs.readdirSync(path.join(ROOT, 'public/js')).filter((f) => f.endsWith('.js'));
  for (const f of jsFiles) {
    assert.ok(swText.includes(`'/js/${f}'`), `public/sw.js missing /js/${f}`);
  }

  // Zero bare .showModal( outside modals.js
  for (const f of jsFiles) {
    if (f === 'modals.js') continue;
    const src = fs.readFileSync(path.join(ROOT, 'public/js', f), 'utf8');
    assert.ok(!src.includes('.showModal('), `Bare .showModal( forbidden in public/js/${f}`);
  }

  // CSS constraints + WOFF2 font slimming
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  assert.ok(!css.includes('color-mix('), 'styles.css must never use color-mix()');
  assert.ok(!/dialog::backdrop\s*\{[^}]*backdrop-filter/i.test(css), 'dialog::backdrop must never use backdrop-filter');
  assert.equal((css.match(/@font-face\s*\{/g) || []).length, 1, 'styles.css must have exactly 1 @font-face');
  assert.ok(css.includes('LXGWWenKaiLite-Regular.woff2'), 'styles.css must load WOFF2 font');
  assert.ok(fs.existsSync(path.join(ROOT, 'public/fonts/LXGWWenKaiLite-Regular.woff2')), 'WOFF2 font file must exist');
  assert.ok(!fs.existsSync(path.join(ROOT, 'public/fonts/LXGWWenKaiLite-Regular.ttf')), 'Legacy TTF should be replaced by WOFF2');

  // HTML constraints
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.ok(!html.includes('网文'), 'index.html must not contain 网文');
  assert.ok(html.includes('id="authorNoteBox"'), 'index.html missing authorNoteBox');
  assert.ok(html.includes('data-ed-action="copy-platform"'), 'index.html missing copy-platform action');

  // Android native constraints
  const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const manifest = fs.readFileSync(path.join(ROOT, 'android/AndroidManifest.xml'), 'utf8');
  const vcMatch = manifest.match(/android:versionCode="(\d+)"/);
  assert.ok(vcMatch && Number(vcMatch[1]) >= 31, 'Manifest versionCode must be >= 31');
  assert.ok(manifest.includes(`android:versionName="${pkgVer}"`), `Manifest versionName must match package.json (${pkgVer})`);
  const java = fs.readFileSync(path.join(ROOT, 'android/src/com/mojian/notes/MainActivity.java'), 'utf8');
  assert.ok(!java.includes('getDeclaredField("method")'), 'MainActivity must not use hidden HttpURLConnection reflection');
  assert.ok(java.includes('downloadAndInstallApkEx'), 'MainActivity missing downloadAndInstallApkEx');
  assert.ok(java.includes('webdavFetchEx'), 'MainActivity missing webdavFetchEx');
  assert.ok(java.includes('setKeepScreenOn'), 'MainActivity missing setKeepScreenOn');
  assert.ok(java.includes('safExecutor'), 'MainActivity missing serialized safExecutor');
  assert.ok(java.includes('MessageDigest.getInstance("SHA-256")'), 'MainActivity missing SHA-256 verification');
  assert.ok(java.includes('getLongVersionCode()'), 'MainActivity missing anti-rollback versionCode check');

  // Desktop launcher constraints
  const cs = fs.readFileSync(path.join(ROOT, 'desktop/MojianDesktop.cs'), 'utf8');
  assert.ok(cs.includes('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE'), 'MojianDesktop.cs missing Win32 Job Object');
  assert.ok(cs.includes('/api/shutdown'), 'MojianDesktop.cs missing graceful /api/shutdown');
  assert.ok(cs.includes('3782'), 'MojianDesktop.cs missing fallback port probing');
  console.log('✓ 1. Static CI guards passed');
}

// ---------------------------------------------------------------------------
// 2. Frontend Utils, Storage, EPUB 3, Cover & Proofread Unit Tests
// ---------------------------------------------------------------------------
{
  // Zero-allocation analyzeChapterText equivalence
  const sample = '　　雾是从凌晨三点涨起来的。\n\n　　Hello World 123！\n***\n　　最后一段。';
  const a = analyzeChapterText(sample);
  assert.equal(a.words, countNovelWords(sample));
  assert.equal(a.han, countHanOnly(sample));
  assert.equal(a.paragraphs, countParagraphs(sample));

  // SHA-256 helper parity with Node crypto
  const h1 = await sha256Hex('mojian-v2.0.0');
  const h2 = crypto.createHash('sha256').update('mojian-v2.0.0', 'utf8').digest('hex');
  assert.equal(h1, h2);

  // Private LAN URL classifier
  assert.equal(isPrivateLanUrl('http://192.168.1.50:3780'), true);
  assert.equal(isPrivateLanUrl('http://10.0.0.5:3780'), true);
  assert.equal(isPrivateLanUrl('http://172.16.0.9:3780'), true);
  assert.equal(isPrivateLanUrl('http://172.32.0.1:3780'), false);
  assert.equal(isPrivateLanUrl('http://evil.example.com:3780'), false);

  // NEW-01: Multi-volume sorting in LocalStore.listEntries
  const st = new LocalStore();
  st.ensureDefaults();
  const { book, firstVolId } = st.createBook({ title: '多卷测试' });
  const vol2 = st.createVolume({ bookId: book.id, title: '第二卷', kind: 'chapter' });
  const c1 = st.createEntry({ bookId: book.id, volumeId: firstVolId, title: 'V1C1', content: '一', kind: 'chapter', order: 0 });
  const c2 = st.createEntry({ bookId: book.id, volumeId: firstVolId, title: 'V1C2', content: '二', kind: 'chapter', order: 1 });
  const c3 = st.createEntry({ bookId: book.id, volumeId: vol2.id, title: 'V2C1', content: '三', kind: 'chapter', order: 0 });
  const c4 = st.createEntry({ bookId: book.id, volumeId: vol2.id, title: 'V2C2', content: '四', kind: 'chapter', order: 1 });
  const ordered = st.listEntries({ bookId: book.id, kind: 'chapter' });
  assert.deepEqual(ordered.map((x) => x.title), ['V1C1', 'V1C2', 'V2C1', 'V2C2'], 'Multi-volume chapters must not interleave!');

  // Batch chapter renumbering
  const rn = st.renumberChapters(book.id, { startAt: 1, padDigits: 3 });
  assert.equal(rn.total, 4);
  assert.equal(st.state.entries[c1.id].title, '第001章 V1C1');
  assert.equal(st.state.entries[c4.id].title, '第004章 V2C2');

  // Streak counts heavy revision days (net=0, gross>=200)
  const todayKey = new Date().toISOString().slice(0, 10);
  const d = new Date();
  const localToday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  st.state.dailyStats[localToday] = { words: 0, netWords: 0, grossWords: 350, goal: 2000 };
  assert.ok(st.getStreakDays() >= 1, 'Streak should count grossWords >= 200 revision day');
  void todayKey;

  // NEW-09: restoreBookSnapshot removes post-snapshot ghosts & preserves deletedAt
  const snapList = [];
  const origSave = st.saveBookSnapshot.bind(st);
  // Test restoreBookSnapshot in-memory by stubbing idb snapshots
  const snapObj = {
    id: 'bsnap-test-1',
    entryId: `booksnap:${book.id}`,
    createdAt: Date.now() - 1000,
    payload: {
      book: { ...st.state.books[book.id] },
      volumes: [st.state.volumes[firstVolId], st.state.volumes[vol2.id]].map((v) => ({ ...v })),
      entries: [c1, c2, c3, c4].map((e) => ({ ...st.state.entries[e.id] })),
    },
  };
  // Add a post-snapshot chapter c5
  const c5 = st.createEntry({ bookId: book.id, volumeId: vol2.id, title: '后期新增幽灵章', content: '新增', kind: 'chapter' });
  assert.ok(st.state.entries[c5.id] && !st.state.entries[c5.id].deletedAt);
  // Patch db to return snapObj on get
  st.listBookSnapshots = async () => [snapObj];
  st.saveBookSnapshot = async () => snapObj;
  // Directly exercise restore via a minimal IDB stub
  const fakeDb = {
    transaction: () => ({
      objectStore: () => ({
        get: () => {
          const r = { result: snapObj, onsuccess: null, onerror: null };
          setTimeout(() => r.onsuccess?.(), 0);
          return r;
        },
      }),
    }),
  };
  st.db = fakeDb;
  await st.restoreBookSnapshot('bsnap-test-1');
  assert.ok(st.state.entries[c5.id].deletedAt, 'Post-snapshot chapter must be moved to trash on restore');
  void origSave; void snapList;

  // NEW-01 + NEW-14: EPUB 3 volume title pages, nested TOC, XML control char stripping, scene divider, cover.jpg + overlay
  const dirtyBook = {
    id: 'b-xml',
    title: '控制符\x00测试\x0B书名',
    author: '作者\x1F名',
    cover: {
      preset: 'linen',
      titlePos: 'top-left',
      image: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==',
      hideOverlayText: false,
    },
  };
  const epubBytes = buildEpubBytes(dirtyBook, [
    { id: 'e2', volumeId: 'v2', order: 0, title: '二卷首章', content: '段落一\n***\n段落二\x07' },
    { id: 'e1', volumeId: 'v1', order: 0, title: '一卷首章', content: '　　开篇第一段' },
  ], {
    volumes: [
      { id: 'v1', title: '第一卷 起始', order: 0 },
      { id: 'v2', title: '第二卷 终末', order: 1 },
    ],
  });
  const epubStr = Buffer.from(epubBytes).toString('latin1');
  assert.ok(epubStr.includes('OEBPS/cover.jpg'), 'EPUB must keep OEBPS/cover.jpg');
  assert.ok(epubStr.includes('OEBPS/cover-overlay.svg'), 'EPUB must emit cover-overlay.svg for custom photo with title overlay');
  assert.ok(epubStr.includes('OEBPS/vol1.xhtml') && epubStr.includes('OEBPS/vol2.xhtml'), 'EPUB 3 must emit independent volume title pages');
  const epubUtf8 = Buffer.from(epubBytes).toString('utf8');
  assert.ok(epubUtf8.indexOf('第一卷 起始') < epubUtf8.indexOf('第二卷 终末'), 'EPUB must order volumes strictly');
  assert.ok(epubUtf8.includes('✦　✦　✦'), 'EPUB must convert *** into centered ornament scene divider');
  assert.ok(!epubUtf8.includes('控制符\x00测试'), 'EPUB must strip XML 1.0 illegal control characters');

  // DOCX build sanity
  const docxBytes = buildDocxBytes(dirtyBook, [
    { id: 'e1', volumeId: 'v1', order: 0, title: '第一章', content: '正文\n---\n下一幕' },
  ], { volumes: [{ id: 'v1', title: '第一卷', order: 0 }] });
  assert.equal(docxBytes[0], 0x50);
  assert.equal(docxBytes[1], 0x4b);

  // Corner-aware linen cover motif (red seal shifts from top-left x=18 to top-right x=73 when pos is top-left)
  const linenHtmlTL = renderBookCoverInnerHtml({ title: '测试书', cover: { preset: 'linen', pos: 'top-left' } }, 0);
  const linenHtmlBR = renderBookCoverInnerHtml({ title: '测试书', cover: { preset: 'linen', pos: 'bottom-right' } }, 0);
  assert.ok(linenHtmlTL.includes('x="73" y="18"'), 'linen seal should relocate away from top-left when pos is top-left');
  assert.ok(linenHtmlBR.includes('x="18" y="18"'), 'linen seal should stay at top-left when pos is bottom-right');

  // Proofread new v2.0 rules
  const pr = proofreadChapter(
    '林舟说：“今天下雨了”。他走过去，他推开门，他拿起伞，他回过头，他看了看表，他又叹了口气。怀表响了。',
    {
      clues: [{ id: 'cl1', title: '伏笔 · 怀表', clueStatus: 'resolved' }],
    }
  );
  assert.ok(pr.issues.some((i) => (i.label || '').includes('引号与句末标点顺序')), 'Should flag ”。 inversion');
  assert.ok(pr.issues.some((i) => (i.label || '').includes('代词') || (i.hint || '').includes('代词')), 'Should flag pronoun fatigue >= 6');
  assert.equal(pr.reappearedResolvedClues.length, 1, 'Should flag resolved clue reappearance');
  console.log('✓ 2. Frontend utils, storage, EPUB 3, cover & proofread tests passed');
}

// ---------------------------------------------------------------------------
// 3. Isolated Server.mjs Integration Tests (Security, Sync, Media, Backup, WebDAV E2EE)
// ---------------------------------------------------------------------------
async function waitUntil(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await fn()) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('waitUntil timeout');
}

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v20-test-'));
const port = 39100 + Math.floor(Math.random() * 600);
const base = `http://127.0.0.1:${port}`;
const srvProc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), MOJIAN_DISCOVER_PORT: String(port + 1), MOJIAN_DATA_DIR: tmpDataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});

// Local Mock WebDAV server supporting ETag + If-Match (412) + MKCOL + PROPFIND + GET + PUT
const wdFiles = new Map(); // path -> { body, etag }
let wdEtagSeq = 1;
const mockWd = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const key = req.url || '/';
    if (req.method === 'PROPFIND') { res.writeHead(207); res.end('<multistatus/>'); return; }
    if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
    if (req.method === 'GET') {
      const hit = wdFiles.get(key);
      if (!hit) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: hit.etag });
      res.end(hit.body);
      return;
    }
    if (req.method === 'PUT') {
      const ifMatch = req.headers['if-match'];
      const cur = wdFiles.get(key);
      if (ifMatch && cur && cur.etag !== ifMatch) {
        res.writeHead(412);
        res.end('Precondition Failed');
        return;
      }
      const etag = `"v${wdEtagSeq++}"`;
      wdFiles.set(key, { body, etag });
      res.writeHead(201, { ETag: etag });
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
});

try {
  await new Promise((r) => mockWd.listen(0, '127.0.0.1', r));
  const wdPort = mockWd.address().port;
  const wdBaseUrl = `http://127.0.0.1:${wdPort}/dav`;

  await waitUntil(async () => {
    const r = await fetch(`${base}/api/ping`);
    return r.ok;
  });

  // 3a. NEW-02: DNS rebinding Host spoofing rejected on ALL loopback routes!
  const spoofReq = (p) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: { Host: 'evil.example.com:3780' } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d || '{}') }));
    });
    req.on('error', reject);
    req.end();
  });
  const spPing = await spoofReq('/api/ping');
  assert.equal(spPing.body.authed, false, 'Spoofed Host must NOT be authed');
  assert.equal(spPing.body.isLocal, false, 'Spoofed Host must NOT be isLocal');
  const spInfo = await spoofReq('/api/info');
  assert.equal(spInfo.status, 401, 'Spoofed Host must get 401 on /api/info');

  // 3b. Doc #1 + NEW-04 + Doc #6 + NEW-12: Sync metadata, accepted:false on conflict, edit beats delete, snapshot cleanup on purge
  const infoRes = await (await fetch(`${base}/api/info`)).json();
  assert.equal(infoRes.ok, true);
  const expectedVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  assert.equal(infoRes.version, expectedVer);

  // Create book + entry with v2.0 fields
  const s1 = await (await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'dev-a',
      deviceLabel: 'A机',
      lastPullSeq: 0,
      changes: {
        books: [{ id: 'b-sync-1', title: '同步书', author: '墨客', bookStatus: 'done', pinned: true, locked: false, cover: { preset: 'ink', scrim: 40 }, relations: [{ a: '甲', b: '乙', label: '挚友' }], updatedAt: Date.now(), baseSeq: 0 }],
        volumes: [{ id: 'v-sync-1', bookId: 'b-sync-1', title: '第一卷', kind: 'chapter', order: 0, updatedAt: Date.now(), baseSeq: 0 }],
        entries: [{ id: 'e-sync-1', bookId: 'b-sync-1', volumeId: 'v-sync-1', title: '第一章', content: '初稿内容', synopsis: '摘要', pov: '甲', storyTime: 'D1', targetWords: 3000, authorNote: '作者的话', kind: 'chapter', updatedAt: Date.now(), baseSeq: 0 }],
        beams: [],
      },
    }),
  })).json();
  assert.equal(s1.ok, true);
  assert.equal(s1.applied.entries[0].accepted, true);
  const seqAfterCreate = s1.applied.entries[0].serverSeq;
  const bookSeq = s1.applied.books[0].serverSeq;

  // Update metadata ONLY (authorNote + cover) — Doc #1 must persist and advance seq!
  const sMeta = await (await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'dev-a',
      deviceLabel: 'A机',
      lastPullSeq: 0,
      changes: {
        books: [{ id: 'b-sync-1', title: '同步书', author: '新笔名', bookStatus: 'done', pinned: true, locked: false, cover: { preset: 'indigo', scrim: 55 }, relations: [{ a: '甲', b: '乙', label: '挚友' }], updatedAt: Date.now() + 10, baseSeq: bookSeq }],
        entries: [{ id: 'e-sync-1', bookId: 'b-sync-1', volumeId: 'v-sync-1', title: '第一章', content: '初稿内容', synopsis: '新摘要', pov: '乙', storyTime: 'D2', targetWords: 3500, authorNote: '改后附言', kind: 'chapter', updatedAt: Date.now() + 10, baseSeq: seqAfterCreate }],
      },
    }),
  })).json();
  assert.ok(sMeta.applied.entries[0].serverSeq > seqAfterCreate, 'authorNote/synopsis/pov change must advance serverSeq');
  assert.equal(sMeta.applied.entries[0].entity.authorNote, '改后附言');
  assert.equal(sMeta.applied.books[0].entity.author, '新笔名');
  assert.equal(sMeta.applied.books[0].entity.cover.preset, 'indigo');

  // NEW-04: Concurrent text edit from stale baseSeq triggers conflict copy AND returns accepted: false on original!
  const sConf = await (await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'dev-b',
      deviceLabel: 'B机',
      lastPullSeq: 0,
      changes: {
        entries: [{ id: 'e-sync-1', bookId: 'b-sync-1', volumeId: 'v-sync-1', title: '第一章', content: 'B机并发修改', kind: 'chapter', updatedAt: Date.now() + 20, baseSeq: seqAfterCreate - 1 }],
      },
    }),
  })).json();
  assert.equal(sConf.conflicts.length, 1);
  assert.equal(sConf.applied.entries[0].accepted, false, 'Conflicting entry ack must return accepted: false');

  // Doc #6: Edit beats delete on books (stale delete vs alive edited book)
  const sDelBook = await (await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'dev-b',
      deviceLabel: 'B机',
      lastPullSeq: 0,
      changes: {
        books: [{ id: 'b-sync-1', title: '同步书', deletedAt: Date.now() + 99999, updatedAt: Date.now() + 99999, baseSeq: bookSeq }],
      },
    }),
  })).json();
  assert.equal(sDelBook.applied.books[0].entity.deletedAt, null, 'Edit must beat delete on books!');

  // NEW-12: Purge entry deletes data/snapshots/<id>.json on server
  const snapFile = path.join(tmpDataDir, 'snapshots', 'e-sync-1.json');
  assert.ok(fs.existsSync(snapFile), 'Conflict should have created server snapshot file');
  const curEntrySeq = sConf.applied.entries[0].serverSeq;
  await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'dev-a',
      deviceLabel: 'A机',
      lastPullSeq: 0,
      changes: {
        entries: [{ id: 'e-sync-1', purged: true, deletedAt: Date.now(), updatedAt: Date.now(), baseSeq: curEntrySeq + 100 }],
      },
    }),
  });
  assert.ok(!fs.existsSync(snapFile), 'Purging entry must delete its server snapshot file');

  // 3c. Content-addressed Media API (/api/media/:hash)
  const fakeJpgUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  const jpgHash = crypto.createHash('sha256').update(fakeJpgUrl, 'utf8').digest('hex');
  const badMedia = await fetch(`${base}/api/media/${'0'.repeat(64)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataUrl: fakeJpgUrl }),
  });
  assert.equal(badMedia.status, 400, 'Mismatched SHA-256 media upload must be rejected');
  const okMedia = await fetch(`${base}/api/media/${jpgHash}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataUrl: fakeJpgUrl }),
  });
  assert.equal(okMedia.status, 200);
  assert.equal((await fetch(`${base}/api/media/${jpgHash}`, { method: 'HEAD' })).status, 200);
  const gotMedia = await (await fetch(`${base}/api/media/${jpgHash}`)).json();
  assert.equal(gotMedia.dataUrl, fakeJpgUrl);

  // 3d. Doc #2: /api/cache-latest-apk rejects mirror without 64-hex sha256
  const { localToken } = await (await fetch(`${base}/api/local-session`)).json();
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Mojian-Local-Token': localToken };
  const badCache = await fetch(`${base}/api/cache-latest-apk`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ url: 'https://mirror.example.com/mojian.apk', version: '2.0.0', allowMirror: true }),
  });
  assert.equal(badCache.status, 400, 'Mirror APK cache without SHA-256 must fail with 400');

  // 3e. NEW-05 + Doc #5: Backup restore re-sequences items AND emits tombstones for post-backup additions
  const bkList1 = await (await fetch(`${base}/api/backups`)).json();
  assert.ok(bkList1.backups.length >= 1, 'Daily backup should exist');
  const dailyName = bkList1.backups[0].name;
  // Create a post-backup entry
  const postSync = await (await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'dev-a',
      deviceLabel: 'A机',
      lastPullSeq: 0,
      changes: {
        entries: [{ id: 'e-post-backup', bookId: 'book-demo-fogport', volumeId: 'vol-demo-1', title: '备份后新增', content: '新增', kind: 'chapter', updatedAt: Date.now(), baseSeq: 0 }],
      },
    }),
  })).json();
  const seqBeforeRestore = postSync.globalSeq;
  const restRes = await (await fetch(`${base}/api/backups/restore`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ name: dailyName }),
  })).json();
  assert.equal(restRes.ok, true);
  assert.ok(restRes.globalSeq > seqBeforeRestore);
  // Phone pulling since seqBeforeRestore MUST see both restored seed items AND purged tombstone for e-post-backup!
  const phonePull = await (await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'phone-1', deviceLabel: '手机', lastPullSeq: seqBeforeRestore, changes: {} }),
  })).json();
  const postTomb = phonePull.pulled.entries.find((e) => e.id === 'e-post-backup');
  assert.ok(postTomb && postTomb.purged === true, 'Restore must emit purged tombstone for post-backup entry');
  assert.ok(phonePull.pulled.entries.some((e) => e.id === 'entry-demo-ch1'), 'Restore must re-sequence restored entries so phones pull them');

  // 3f. NEW-06: PC WebDAV E2EE Push/Pull + ETag 412 Auto-Merge Retry + Missing-Key Guard
  await fetch(`${base}/api/webdav/config`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ url: wdBaseUrl, username: 'u', password: 'p', remotePath: 'mojian/sync.json', e2eeKey: 'super-secret-20' }),
  });
  const push1 = await (await fetch(`${base}/api/webdav/action`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ action: 'push' }),
  })).json();
  assert.equal(push1.ok, true);
  const storedRaw = wdFiles.get('/dav/mojian/sync.json')?.body || '';
  assert.ok(storedRaw.includes('"mojian-e2ee-v1"'), 'WebDAV push with e2eeKey must write E2EE ciphertext');

  // Pulling encrypted remote without e2eeKey must return clear error
  const pullNoKey = await fetch(`${base}/api/webdav/action`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ action: 'pull', config: { e2eeKey: '' } }),
  });
  assert.equal(pullNoKey.status, 400);
  const pullNoKeyJson = await pullNoKey.json();
  assert.ok(pullNoKeyJson.error.includes('端到端加密'), 'Missing key error should be explicit');

  // Simulate another device modifying remote ETag -> triggers 412 on next push -> auto-pulls & retries cleanly!
  const oldRec = wdFiles.get('/dav/mojian/sync.json');
  wdFiles.set('/dav/mojian/sync.json', { body: oldRec.body, etag: '"external-device-v99"' });
  const push412 = await (await fetch(`${base}/api/webdav/action`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ action: 'push' }),
  })).json();
  assert.equal(push412.ok, true, '412 ETag mismatch should auto-pull and succeed on retry');

  // 3g. Gzip JSON compression on large payloads (> 2KB)
  const gzRes = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/sync', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip' },
    }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => resolve({ headers: res.headers, buf: Buffer.concat(bufs) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ deviceId: 'gz-test', lastPullSeq: 0, changes: {} }));
  });
  assert.equal(gzRes.headers['content-encoding'], 'gzip', 'Large JSON responses should be gzip compressed');
  const inflated = JSON.parse(zlib.gunzipSync(gzRes.buf).toString('utf8'));
  assert.equal(inflated.ok, true);

  // 3h. NEW-11: Graceful /api/shutdown
  const exitProm = new Promise((r) => srvProc.once('exit', (code) => r(code)));
  const sdRes = await fetch(`${base}/api/shutdown`, { method: 'POST', headers: adminHeaders });
  assert.equal(sdRes.status, 200);
  const exitCode = await Promise.race([exitProm, new Promise((r) => setTimeout(() => r(-1), 4000))]);
  assert.equal(exitCode, 0, 'Graceful /api/shutdown must exit cleanly with code 0');

  console.log('✓ 3. Server integration tests (DNS rebinding, sync, media, restore tombstones, WebDAV E2EE+ETag, gzip, shutdown) passed');
} finally {
  try { srvProc.kill(); } catch { /* ignore */ }
  try { mockWd.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('\nPASS: test_v20.mjs');
