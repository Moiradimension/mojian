// v2.0.3 Acceptance Tests:
// 1. Store switch (storeId_A, globalSeq>=50 -> empty storeId_B, globalSeq<50): single sync pushes all books/volumes/entries losslessly,
//    resets lastPullSeq & old serverSeq, preserves deleted/edited seed data, and pulls new edits from store B.
// 2. Orphan entry arriving first -> server returns missingParents & mirrors to _未归属待恢复/ ->
//    client auto-reuploads missing parent book & volume and restores links -> deleted parent stays hidden.
// 3. Legacy store.json without storeId migrates immediately and persists UUID on disk.
// 4. Desktop auto-update: 更新桌面端.ps1 log creation, -CleanupZip, Defender file-lock retry, failed health check auto-rollback,
//    /api/desktop-update-progress, /api/desktop-prefs, and MojianDesktop.cs mirror + failed-launch no-exit checks.
// 5. Hotspot discovery (wlan1/wlan2 + Network.openConnection), firewall Win32_Process detection, UTF-8 BOM, and UI orphan/resync checks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

async function waitUntil(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await fn()) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('waitUntil timeout');
}

function startTestServer(dataDir) {
  const port = 39000 + Math.floor(Math.random() * 800);
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), MOJIAN_DISCOVER_PORT: '0', MOJIAN_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { port, base, proc };
}

async function stopTestServer(srv) {
  try {
    const { localToken } = await (await fetch(`${srv.base}/api/local-session`)).json();
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Mojian-Local-Token': localToken };
    await fetch(`${srv.base}/api/shutdown`, { method: 'POST', headers: adminHeaders });
  } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 150));
  try { srv.proc.kill(); } catch { /* ignore */ }
}

function setupFakeBrowserGlobals(initialUrl) {
  const mem = new Map();
  globalThis.window = globalThis.window || {
    localStorage: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
  };
  globalThis.localStorage = globalThis.window.localStorage;
  globalThis.location = {
    origin: initialUrl,
    hostname: 'appassets.androidplatform.net',
    protocol: 'https:',
    pathname: '/',
    search: '',
    hash: '',
  };
  if (!globalThis.history) {
    globalThis.history = { replaceState: () => {} };
  }
  if (!globalThis.navigator) {
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'MojianTest/1.0' }, configurable: true });
  }
}

// ---------------------------------------------------------------------------
// 0. Static & UTF-8 BOM checks
// ---------------------------------------------------------------------------
{
  const manifest = fs.readFileSync(path.join(ROOT, 'android/AndroidManifest.xml'), 'utf8');
  const vcMatch = manifest.match(/android:versionCode="(\d+)"/);
  assert.ok(vcMatch && Number(vcMatch[1]) >= 34, 'Manifest versionCode must be >= 34');
  assert.ok(manifest.includes(`android:versionName="${pkgVer}"`), `Manifest versionName must match ${pkgVer}`);

  for (const psName of ['更新桌面端.ps1', '放行防火墙.ps1']) {
    const raw = fs.readFileSync(path.join(ROOT, psName));
    assert.ok(raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, `${psName} must be UTF-8 with BOM`);
  }

  const cs = fs.readFileSync(path.join(ROOT, 'desktop/MojianDesktop.cs'), 'utf8');
  assert.ok(cs.includes('ReadConfiguredMirrorUrl'), 'MojianDesktop.cs must read configured updateMirrorUrl');
  assert.ok(!cs.includes('{ "allowMirror", false }'), 'MojianDesktop.cs must NOT hardcode allowMirror: false');
  assert.ok(cs.includes('if (!launched)'), 'MojianDesktop.cs must NOT exit when updater launch fails');
  assert.ok(cs.includes('Marshal.GetLastWin32Error()'), 'MojianDesktop.cs must log Win32 error on launch failure');
  assert.ok(cs.includes('mojian-update.log'), 'MojianDesktop.cs must log update launches to mojian-update.log');
  assert.ok(cs.includes('-CleanupZip'), 'MojianDesktop.cs must pass -CleanupZip');

  const updaterJs = fs.readFileSync(path.join(ROOT, 'public/js/updater.js'), 'utf8');
  assert.ok(updaterJs.includes('/api/desktop-update-progress'), 'updater.js must poll real download progress');
  assert.ok(updaterJs.includes('[::1]'), 'updater.js must support [::1] loopback');
  assert.ok(updaterJs.includes('mojian-update.log'), 'updater.js must mention mojian-update.log on timeout/failure');

  const java = fs.readFileSync(path.join(ROOT, 'android/src/com/mojian/notes/MainActivity.java'), 'utf8');
  assert.ok(java.includes('wlan1') && java.includes('wlan2'), 'Java must include wlan1/wlan2 in hotspot priority');
  assert.ok(java.includes('boundNet.openConnection(url)'), 'Java must bind probeHttpPing to LAN/hotspot Network');
  assert.ok(!java.includes('++scannedCount > 2'), 'Java must relax scannedCount > 2 cap');

  const fw = fs.readFileSync(path.join(ROOT, '放行防火墙.ps1'), 'utf8');
  assert.ok(fw.includes('Win32_Process') && fw.includes('server\\.mjs'), '放行防火墙.ps1 must detect running server.mjs node.exe');

  const shelf = fs.readFileSync(path.join(ROOT, 'public/js/views-shelf-book.js'), 'utf8');
  assert.ok(shelf.includes('未关联作品的找回章节'), 'Shelf must render orphan recovery group');
  const syncView = fs.readFileSync(path.join(ROOT, 'public/js/views-sync.js'), 'utf8');
  assert.ok(syncView.includes('fullResyncBtn') && syncView.includes('forceFullResync'), 'Sync view must provide full resync button');

  console.log('✓ 0. Static checks (versionCode>=34, BOM, MojianDesktop, updater, Java wlan1/bind, firewall, UI) passed');
}

// ---------------------------------------------------------------------------
// 1. Legacy store.json without storeId migrates & persists UUID
// ---------------------------------------------------------------------------
{
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v203-leg-'));
  fs.writeFileSync(path.join(legacyDir, 'store.json'), JSON.stringify({
    schemaVersion: 1,
    globalSeq: 7,
    seeded: true,
    books: {},
    volumes: {},
    entries: {},
    beams: {},
    dailyStats: {},
    devices: {},
  }));
  const srv = startTestServer(legacyDir);
  try {
    await waitUntil(async () => (await fetch(`${srv.base}/api/ping`)).ok);
    const ping = await (await fetch(`${srv.base}/api/ping`)).json();
    assert.ok(ping.storeId && ping.storeId.length >= 16, 'Legacy store must get a UUID storeId');
    const persisted = JSON.parse(fs.readFileSync(path.join(legacyDir, 'store.json'), 'utf8'));
    assert.equal(persisted.storeId, ping.storeId, 'Migrated storeId must be persisted immediately to store.json');
    console.log('✓ 1. Legacy store.json storeId migration & persistence passed');
  } finally {
    await stopTestServer(srv);
    try { fs.rmSync(legacyDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 2. Store A (storeId_A, globalSeq>=50) -> Empty Store B (storeId_B, globalSeq<50)
// ---------------------------------------------------------------------------
{
  setupFakeBrowserGlobals('');
  const { LocalStore } = await import('../public/js/storage.js');
  const { SyncEngine } = await import('../public/js/sync.js');

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v203-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v203-b-'));
  const srvA = startTestServer(dirA);
  const srvB = startTestServer(dirB);
  try {
    await waitUntil(async () => (await fetch(`${srvA.base}/api/ping`)).ok && (await fetch(`${srvB.base}/api/ping`)).ok);
    const pingA = await (await fetch(`${srvA.base}/api/ping`)).json();
    const pingB = await (await fetch(`${srvB.base}/api/ping`)).json();
    assert.notEqual(pingA.storeId, pingB.storeId, 'Distinct stores must have distinct storeIds');

    // Pump store A globalSeq >= 50 via beams
    for (let i = 0; i < 45; i++) {
      await fetch(`${srvA.base}/api/beam`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `seq bump ${i}` }),
      });
    }

    const ls = new LocalStore();
    ls.updateSettings({ syncServerUrl: srvA.base, syncToken: '', deviceId: 'phone-test', deviceName: 'Xiaomi14' });
    const sync = new SyncEngine(ls, () => {});

    // Create user book + volume + chapter on phone & sync with store A
    const { book, firstVolId } = ls.createBook({ title: '赖简', subtitle: '测试作品' });
    const ch = ls.createEntry({ bookId: book.id, volumeId: firstVolId, title: '第1章 起风', content: '这是手机上辛辛苦苦写的正文。', kind: 'chapter' });
    const resA = await sync.syncNow({ manual: true });
    assert.equal(resA.ok, true);
    assert.equal(ls.state.lastServerStoreId, pingA.storeId);
    assert.ok(ls.state.lastPullSeq >= 50, `Expected lastPullSeq >= 50, got ${ls.state.lastPullSeq}`);

    // User purges demo book and edits/deletes beam-demo-1 on phone, syncing with store A
    ls.purgeBook('book-demo-fogport');
    if (ls.state.beams['beam-demo-1']) {
      ls.state.beams['beam-demo-1'].text = '用户已修改快传';
      ls.state.beams['beam-demo-1'].updatedAt = Date.now() + 1000;
      ls.markDirty('beams', 'beam-demo-1');
    }
    await sync.syncNow({ manual: true });
    assert.equal(ls.dirtyCount(), 0, 'All items should be clean after syncing with store A');

    // Switch to brand-new EMPTY store B (globalSeq ~ 10 < 50, storeId_B != storeId_A) WITHOUT editing any article!
    ls.updateSettings({ syncServerUrl: srvB.base });
    const resB = await sync.syncNow({ manual: true });
    assert.equal(resB.ok, true);
    assert.equal(resB.storeSwitched, true, 'Must detect storeId switch automatically');
    assert.equal(ls.state.lastServerStoreId, pingB.storeId);
    assert.equal(resB.missingParentsCount, 0, 'Store B must have zero missing parents after single sync');

    const infoB = await (await fetch(`${srvB.base}/api/info`)).json();
    assert.equal(ls.state.lastPullSeq, infoB.globalSeq, 'lastPullSeq must reset to store B globalSeq (not stay at store A seq)');

    // Confirm store B received book, volume, and chapter losslessly via direct /api/sync pull with lastPullSeq=0
    const checkB = await (await fetch(`${srvB.base}/api/sync`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'pc-verify', lastPullSeq: 0, changes: {} }),
    })).json();
    assert.ok(checkB.pulled.books.some((b) => b.id === book.id && b.title === '赖简'), 'Store B must have user book');
    assert.ok(checkB.pulled.volumes.some((v) => v.id === firstVolId && v.bookId === book.id), 'Store B must have user volume');
    assert.ok(checkB.pulled.entries.some((e) => e.id === ch.id && e.content.includes('辛辛苦苦写的正文')), 'Store B must have user chapter');
    assert.equal(checkB.missingParents.books.length, 0);
    assert.equal(checkB.missingParents.volumes.length, 0);
    assert.equal(ls.state.books['book-demo-fogport'].purged, true, 'Purged demo book MUST NOT be resurrected by store B seed');
    assert.equal(ls.state.beams['beam-demo-1'].text, '用户已修改快传', 'Edited beam-demo-1 MUST NOT be overwritten by store B seed');

    // Now simulate store B receiving a new edit from PC and verify phone pulls it cleanly
    await fetch(`${srvB.base}/api/sync`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'pc-editor',
        lastPullSeq: 0,
        changes: {
          entries: [{
            id: 'entry-from-b', bookId: book.id, volumeId: firstVolId,
            title: '第2章 新库来信', content: '来自库B的新章节', kind: 'chapter', baseSeq: 0,
          }],
        },
      }),
    });
    const pullRes = await sync.syncNow({ manual: true });
    assert.equal(pullRes.ok, true);
    assert.equal(ls.state.entries['entry-from-b']?.title, '第2章 新库来信', 'Phone must pull new edits from store B');

    // Manual forceFullResync reports pushed / pulled / conflicts / missingParents
    const fullRes = await sync.forceFullResync();
    assert.equal(fullRes.ok, true);
    assert.ok(fullRes.pushed >= 3, `Expected pushed >= 3, got ${fullRes.pushed}`);
    assert.equal(fullRes.conflicts.length, 0);
    assert.equal(fullRes.missingParentsCount, 0);

    console.log('✓ 2. Store A -> empty Store B lossless switch, cursor reset, seed guard, pull-back & forceFullResync passed');
  } finally {
    await stopTestServer(srvA);
    await stopTestServer(srvB);
    try { fs.rmSync(dirA, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(dirB, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 3. Orphan entry arrives first -> missingParents -> auto-reupload + _未归属待恢复/ mirror
// ---------------------------------------------------------------------------
{
  const { LocalStore } = await import('../public/js/storage.js');
  const { SyncEngine } = await import('../public/js/sync.js');
  const dirO = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v203-orphan-'));
  const srvO = startTestServer(dirO);
  try {
    await waitUntil(async () => (await fetch(`${srvO.base}/api/ping`)).ok);

    // Push an orphan entry directly BEFORE its parent book & volume exist on server
    const rOrphan = await (await fetch(`${srvO.base}/api/sync`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'phone-old',
        lastPullSeq: 0,
        changes: {
          books: [{ id: 'book-deleted-parent', title: '已删书', deletedAt: Date.now(), purged: false, baseSeq: 0 }],
          entries: [
            { id: 'entry-orphan-1', bookId: 'book-miss-1', volumeId: 'vol-miss-1', title: '孤儿找回测试', content: '千万不要丢的文字', kind: 'chapter', baseSeq: 0 },
            { id: 'entry-del-child', bookId: 'book-deleted-parent', volumeId: null, title: '已删书章节', content: '不应进恢复目录', kind: 'chapter', baseSeq: 0 },
          ],
        },
      }),
    })).json();
    assert.deepEqual(rOrphan.missingParents.books, ['book-miss-1']);
    assert.deepEqual(rOrphan.missingParents.volumes, ['vol-miss-1']);

    // Force mirror flush and verify _未归属待恢复/ contains ONLY missing-parent orphan (NOT deleted-parent chapter)
    await fetch(`${srvO.base}/api/mirror`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    const recoveryDir = path.join(dirO, '作品文件', '_未归属待恢复');
    assert.equal(fs.existsSync(recoveryDir), true, 'data/作品文件/_未归属待恢复/ must exist for missing-parent orphan');
    const files = fs.readdirSync(recoveryDir);
    assert.equal(files.some((f) => f.includes('孤儿找回测试')), true, 'Orphan chapter must be mirrored in _未归属待恢复/');
    assert.equal(files.some((f) => f.includes('已删书章节')), false, 'Deleted parent book chapter MUST NOT enter _未归属待恢复/');

    // Client LocalStore visibility check: missing-parent orphan visible & listed, deleted-parent hidden
    const ls = new LocalStore();
    ls.updateSettings({ syncServerUrl: srvO.base, deviceId: 'phone-recover' });
    ls.state.books['book-deleted-parent'] = { id: 'book-deleted-parent', title: '已删书', deletedAt: Date.now(), purged: false };
    ls.state.entries['entry-orphan-1'] = { id: 'entry-orphan-1', bookId: 'book-miss-1', volumeId: 'vol-miss-1', title: '孤儿找回测试', content: '千万不要丢的文字', kind: 'chapter', deletedAt: null, purged: false };
    ls.state.entries['entry-del-child'] = { id: 'entry-del-child', bookId: 'book-deleted-parent', volumeId: null, title: '已删书章节', content: '不应显示', kind: 'chapter', deletedAt: null, purged: false };
    assert.equal(ls.isEntryVisible(ls.state.entries['entry-orphan-1']), true, 'Missing-parent orphan must be visible');
    assert.equal(ls.isEntryVisible(ls.state.entries['entry-del-child']), false, 'Deleted-parent entry must remain hidden');
    assert.deepEqual(ls.listOrphanEntries().map((x) => x.id), ['entry-orphan-1']);

    // Now place parent book & volume locally WITHOUT marking them dirty; syncNow() must auto-reupload them after seeing missingParents!
    ls.state.books['book-miss-1'] = { id: 'book-miss-1', title: '找回的母书', createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
    ls.state.volumes['vol-miss-1'] = { id: 'vol-miss-1', bookId: 'book-miss-1', title: '第一卷', kind: 'chapter', order: 0, createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
    ls.state.lastServerStoreId = (await (await fetch(`${srvO.base}/api/ping`)).json()).storeId;
    const sync = new SyncEngine(ls, () => {});
    const recRes = await sync.syncNow({ manual: true });
    assert.equal(recRes.ok, true);
    assert.equal(recRes.missingParentsCount, 0, 'Client must auto-reupload missing parents in response to missingParents');

    const verify = await (await fetch(`${srvO.base}/api/sync`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'checker', lastPullSeq: 0, changes: {} }),
    })).json();
    assert.ok(verify.pulled.books.some((b) => b.id === 'book-miss-1'), 'Server must now have book-miss-1');
    assert.ok(verify.pulled.volumes.some((v) => v.id === 'vol-miss-1'), 'Server must now have vol-miss-1');
    assert.equal(verify.missingParents.books.length, 0);
    assert.equal(verify.missingParents.volumes.length, 0);
    console.log('✓ 3. Orphan missingParents auto-reupload, visibility & _未归属待恢复/ mirror passed');
  } finally {
    await stopTestServer(srvO);
    try { fs.rmSync(dirO, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 4. Desktop auto-update: /api/desktop-update-progress, /api/desktop-prefs,
//    更新桌面端.ps1 log + -CleanupZip + lock retry + failed health check rollback
// ---------------------------------------------------------------------------
{
  const dirD = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v203-desk-'));
  const srvD = startTestServer(dirD);
  try {
    await waitUntil(async () => (await fetch(`${srvD.base}/api/ping`)).ok);

    // /api/desktop-update-progress loopback check
    const prog = await (await fetch(`${srvD.base}/api/desktop-update-progress`)).json();
    assert.equal(prog.ok, true);
    assert.equal(prog.phase, 'idle');

    const spoofProg = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: srvD.port, path: '/api/desktop-update-progress', method: 'GET',
        headers: { Host: 'evil.example.com' },
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(spoofProg, 403, 'Non-loopback Host must get 403 on /api/desktop-update-progress');

    // /api/desktop-prefs validation & reflection in /api/desktop-status
    const { localToken } = await (await fetch(`${srvD.base}/api/local-session`)).json();
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Mojian-Local-Token': localToken };
    const badPref = await fetch(`${srvD.base}/api/desktop-prefs`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ updateMirrorUrl: 'http://insecure.example.com' }),
    });
    assert.equal(badPref.status, 400, 'HTTP mirror must be rejected');

    const okPref = await (await fetch(`${srvD.base}/api/desktop-prefs`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ updateMirrorUrl: 'https://ghproxy.example.com/' }),
    })).json();
    assert.equal(okPref.ok, true);
    assert.equal(okPref.updateMirrorUrl, 'https://ghproxy.example.com');

    const status = await (await fetch(`${srvD.base}/api/desktop-status`)).json();
    assert.equal(status.updateMirrorUrl, 'https://ghproxy.example.com');
    console.log('✓ 4a. /api/desktop-update-progress & /api/desktop-prefs guards passed');
  } finally {
    await stopTestServer(srvD);
    try { fs.rmSync(dirD, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

if (process.platform === 'win32') {
  const simDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v203-upd-'));
  const oldRoot = path.join(simDir, 'old');
  const newStage = path.join(simDir, 'new');
  const zipPath = path.join(simDir, 'mojian-win-update-9.9.9.zip');
  const logSuccess = path.join(simDir, 'upd-ok.log');
  const logFail = path.join(simDir, 'upd-rb.log');
  try {
    fs.mkdirSync(path.join(oldRoot, 'public', 'js'), { recursive: true });
    fs.mkdirSync(path.join(oldRoot, 'desktop'), { recursive: true });
    fs.mkdirSync(path.join(oldRoot, 'data'), { recursive: true });
    fs.writeFileSync(path.join(oldRoot, 'package.json'), JSON.stringify({ version: '2.0.2' }));
    fs.writeFileSync(path.join(oldRoot, 'public', 'index.html'), 'OLD_INDEX_202');
    fs.writeFileSync(path.join(oldRoot, 'data', 'store.json'), '{"safe":true}');

    fs.mkdirSync(path.join(newStage, 'public', 'js'), { recursive: true });
    fs.mkdirSync(path.join(newStage, 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(newStage, 'package.json'), JSON.stringify({ version: '9.9.9' }));
    fs.writeFileSync(path.join(newStage, 'public', 'index.html'), 'NEW_INDEX_999');
    fs.writeFileSync(path.join(newStage, 'README.md'), 'X'.repeat(300));

    const zipRes = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${newStage}', '${zipPath}')`,
    ], { encoding: 'utf8' });
    assert.equal(zipRes.status, 0, zipRes.stderr);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');

    // 4b. Failed health check -> automatic rollback & log entry (keep zip since update rolled back!)
    const rbRes = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(ROOT, '更新桌面端.ps1'),
      '-ZipPath', zipPath,
      '-ExpectedSha256', sha,
      '-Port', '39991',
      '-TargetRoot', oldRoot,
      '-NoRestart',
      '-VerifyHealth',
      '-HealthTimeoutSec', '3',
      '-CleanupZip',
      '-NoPopup',
      '-LogPath', logFail,
    ], { encoding: 'utf8' });
    assert.equal(rbRes.status, 1, 'Failed health check must exit 1');
    assert.equal(JSON.parse(fs.readFileSync(path.join(oldRoot, 'package.json'), 'utf8')).version, '2.0.2', 'Version must roll back to 2.0.2');
    assert.equal(fs.readFileSync(path.join(oldRoot, 'public', 'index.html'), 'utf8'), 'OLD_INDEX_202', 'public/index.html must roll back');
    assert.equal(fs.existsSync(zipPath), true, 'Zip should remain when rollback occurs');
    const failLogText = fs.readFileSync(logFail, 'utf8');
    assert.ok(failLogText.includes('健康检查失败') && failLogText.includes('回滚'), 'Failure log must document health check rollback');

    // 4c. Transient file lock retry + -CleanupZip + log verification
    const lockedFile = path.join(oldRoot, 'README.md');
    fs.writeFileSync(lockedFile, 'LOCKED_OLD');
    const locker = spawn('powershell.exe', [
      '-NoProfile', '-Command',
      `$fs = [System.IO.File]::Open('${lockedFile}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); Start-Sleep -Milliseconds 950; $fs.Close()`,
    ], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 200));

    const okRes = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(ROOT, '更新桌面端.ps1'),
      '-ZipPath', zipPath,
      '-ExpectedSha256', sha,
      '-Port', '39991',
      '-TargetRoot', oldRoot,
      '-NoRestart',
      '-CleanupZip',
      '-NoPopup',
      '-LogPath', logSuccess,
    ], { encoding: 'utf8' });
    try { locker.kill(); } catch { /* ignore */ }
    assert.equal(okRes.status, 0, `Updater retry run failed: ${okRes.stdout}\n${okRes.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(oldRoot, 'package.json'), 'utf8')).version, '9.9.9');
    assert.equal(fs.readFileSync(path.join(oldRoot, 'public', 'index.html'), 'utf8'), 'NEW_INDEX_999');
    assert.equal(fs.existsSync(path.join(oldRoot, 'public', 'public')), false);
    assert.equal(fs.existsSync(zipPath), false, '-CleanupZip must delete temp zip on success');
    assert.equal(fs.readFileSync(path.join(oldRoot, 'data', 'store.json'), 'utf8'), '{"safe":true}');
    const okLogText = fs.readFileSync(logSuccess, 'utf8');
    assert.ok(okLogText.includes('已清理临时更新包'), 'Log must record zip cleanup');
    assert.ok(okLogText.includes('检测到临时文件锁') || okLogText.includes('已安全更新到 v9.9.9'), 'Log must record lock retry / completion');
    console.log('✓ 4b/4c. 更新桌面端.ps1 log, -CleanupZip, lock retry & failed-health auto-rollback passed');
  } finally {
    try { fs.rmSync(simDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log('\nPASS: test_v203.mjs');
