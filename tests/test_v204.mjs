// v2.0.4 Acceptance Tests:
// 1. Editor header removes #editorProofBtn while keeping proofread accessible in #editorMoreMenu & Settings dialog;
//    narrow-phone CSS prevents wrapping/overlap on OnePlus ~360dp widths.
// 2. Desktop loopback sync status accurately reports 'local-ready' ('待连接') when onlineRemoteCount === 0,
//    and switches to 'synced' ('已同步') only when remote peers are online; /api/info excludes PC self from remote count.
// 3. Conflict merge provenance metadata (origLabel / copyLabel / timestamps / word counts),
//    batch buttons ('全部采用 A' / '全部采用 B' / '全部保留两份'), neutral ver-a/ver-b styles,
//    and automatic conflict queue popup on sync.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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
  const port = 39400 + Math.floor(Math.random() * 400);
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

// ---------------------------------------------------------------------------
// 1. Static checks (proofread removed from top bar, kept in menu + settings, CSS guards, conflict UI)
// ---------------------------------------------------------------------------
{
  const manifest = fs.readFileSync(path.join(ROOT, 'android/AndroidManifest.xml'), 'utf8');
  const vcMatch = manifest.match(/android:versionCode="(\d+)"/);
  assert.ok(vcMatch && Number(vcMatch[1]) >= 35, 'Manifest versionCode must be >= 35');
  assert.ok(manifest.includes(`android:versionName="${pkgVer}"`), `Manifest versionName must match ${pkgVer}`);

  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.equal(html.includes('id="editorProofBtn"'), false, '#editorProofBtn must be removed from editor top bar');
  assert.equal(html.includes('data-ed-action="proofread"'), true, 'Proofread must remain in overflow menu');

  const settingsJs = fs.readFileSync(path.join(ROOT, 'public/js/dialogs-settings.js'), 'utf8');
  assert.equal(settingsJs.includes('optProofreadBtn'), true, 'Proofread must be accessible in Settings dialog');

  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  assert.equal(css.includes('color-mix('), false, 'Must never use color-mix()');
  assert.equal(/dialog::backdrop\s*\{[^}]*backdrop-filter/i.test(css), false, 'Must never blur dialog::backdrop');
  assert.ok(css.includes('white-space: nowrap') && css.includes('.editor-stats-line'), 'Stats line must prevent wrapping');
  assert.ok(css.includes('@media (max-width: 560px)'), 'Must include narrow-phone editor header media query');
  assert.ok(css.includes('.led-dot[data-status="local-ready"]'), 'Must style local-ready status dot');
  assert.ok(css.includes('.diff-line.ver-a') && css.includes('.diff-line.ver-b'), 'Must define neutral A/B conflict styles');

  const edJs = fs.readFileSync(path.join(ROOT, 'public/js/views-editor.js'), 'utf8');
  assert.ok(edJs.includes('conflictPickAllA') && edJs.includes('conflictPickAllB') && edJs.includes('conflictPickAllBoth'), 'Conflict modal must have batch pick buttons');
  assert.ok(edJs.includes('box.scrollTop = savedScroll'), 'Conflict modal must preserve scroll position');
  assert.ok(edJs.includes('conflictLaterBtn'), 'Conflict modal must allow deferring resolution');

  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.equal(appJs.includes('#editorProofBtn'), false, 'No dead #editorProofBtn listener in app.js');
  assert.ok(appJs.includes('drainConflictQueue'), 'app.js must auto-popup conflict merge queue immediately on sync');

  const modalsJs = fs.readFileSync(path.join(ROOT, 'public/js/modals.js'), 'utf8');
  assert.ok(modalsJs.includes("'local-ready': '待连接'"), 'syncStatusCode must map local-ready to 待连接');

  console.log('✓ 1. Static checks (header slimming, Settings proofread, narrow CSS, conflict batch/auto-popup) passed');
}

// ---------------------------------------------------------------------------
// 2. Server presence tracking (onlineRemoteCount === 0 for loopback-only PC) & rich conflict provenance
// ---------------------------------------------------------------------------
{
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v204-srv-'));
  const srv = startTestServer(dataDir);
  try {
    await waitUntil(async () => (await fetch(`${srv.base}/api/ping`)).ok);

    // Sync from loopback desktop only -> onlineRemoteCount MUST be 0 and device marked isLocal: true
    await fetch(`${srv.base}/api/sync`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'pc-self-1', deviceLabel: '我的电脑', lastPullSeq: 0,
        changes: {
          books: [{ id: 'b1', title: '测试书', baseSeq: 0, updatedAt: 1000 }],
          entries: [{ id: 'e1', bookId: 'b1', title: '第一章', content: '电脑先写的第一段。', kind: 'chapter', baseSeq: 0, updatedAt: 1000 }],
        },
      }),
    });
    const pingLocal = await (await fetch(`${srv.base}/api/ping`)).json();
    assert.equal(pingLocal.onlineRemoteCount, 0, 'Loopback-only desktop must have onlineRemoteCount === 0');

    const infoLocal = await (await fetch(`${srv.base}/api/info`)).json();
    assert.equal(infoLocal.onlineRemoteCount, 0, '/api/info must report 0 online remote devices');
    const selfDev = infoLocal.devices.find((d) => d.id === 'pc-self-1');
    assert.ok(selfDev && selfDev.isLocal === true && selfDev.online === false, 'PC self device must be marked isLocal:true and online:false');

    // SyncEngine on desktop loopback with 0 remote peers sets status to 'local-ready' instead of 'synced'
    globalThis.window = globalThis.window || { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } };
    globalThis.localStorage = globalThis.window.localStorage;
    globalThis.location = { origin: srv.base, hostname: '127.0.0.1', protocol: 'http:', pathname: '/', search: '', hash: '' };
    const { LocalStore } = await import('../public/js/storage.js');
    const { SyncEngine } = await import('../public/js/sync.js');
    const ls = new LocalStore();
    ls.updateSettings({ syncServerUrl: srv.base, deviceId: 'pc-self-1', deviceName: '我的电脑' });
    const sync = new SyncEngine(ls, () => {});
    const p = await sync.ping();
    assert.equal(p.ok, true);
    const sr = await sync.syncNow({ manual: true });
    assert.equal(sr.ok, true);
    assert.equal(sync.status, 'local-ready', 'PC loopback with 0 remote peers must show local-ready, NOT synced');

    // Simulate a conflicting push from a phone (stale baseSeq: 0) and verify rich provenance metadata!
    const confRes = await (await fetch(`${srv.base}/api/sync`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'phone-oneplus', deviceLabel: '一加手机', lastPullSeq: 0,
        changes: {
          entries: [{ id: 'e1', bookId: 'b1', title: '第一章', content: '一加手机离线改写的内容。', kind: 'chapter', baseSeq: 0, updatedAt: 5000 }],
        },
      }),
    })).json();
    assert.equal(confRes.conflicts.length, 1, 'Conflicting edit must emit 1 conflict');
    const c = confRes.conflicts[0];
    assert.equal(c.origLabel, '我的电脑', 'origLabel must record earlier uploader label');
    assert.equal(c.copyLabel, '一加手机', 'copyLabel must record later uploader label');
    assert.equal(c.origUpdatedAt, 1000);
    assert.equal(c.copyUpdatedAt, 5000);
    assert.ok(c.origWordCount > 0 && c.copyWordCount > 0);

    const copyEntity = confRes.applied.entries[0].conflictCopy;
    assert.equal(copyEntity.conflictOrigLabel, '我的电脑');
    assert.equal(copyEntity.conflictSourceLabel, '一加手机');
    assert.equal(copyEntity.conflictOrigUpdatedAt, 1000);
    assert.equal(copyEntity.conflictSourceUpdatedAt, 5000);

    console.log('✓ 2. PC local-ready status, onlineRemoteCount & rich conflict provenance passed');
  } finally {
    await stopTestServer(srv);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log('\nPASS: test_v204.mjs');
