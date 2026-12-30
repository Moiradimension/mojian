// v2.0.2 Acceptance Tests:
// 1. Windows Mobile Hotspot (本地连接* + 192.168.137.1) is NOT marked isVirtual:true
// 2. sync.js discoverLanServers() timeout strictly exceeds Java single-round scan budget
// 3. 更新桌面端.ps1 cleanly replaces public/ and desktop/ with ZERO public\public or desktop\desktop nesting, preserving data/
// 4. POST /api/apply-desktop-update rejects non-loopback/DNS-rebind, HTTP non-official, mirror without SHA-256, and downgrades
// 5. Dual-compatible WebDAV E2EE envelope (mojianE2EE: 1 & format: 'mojian-e2ee-v1')
// 6. UTF-8 BOM check on Windows PowerShell scripts (更新桌面端.ps1 & 放行防火墙.ps1)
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

// ---------------------------------------------------------------------------
// 1. Static checks & UTF-8 BOM verification & discover timeout budget
// ---------------------------------------------------------------------------
{
  const manifest = fs.readFileSync(path.join(ROOT, 'android/AndroidManifest.xml'), 'utf8');
  const vcMatch = manifest.match(/android:versionCode="(\d+)"/);
  assert.ok(vcMatch && Number(vcMatch[1]) >= 33, 'Manifest versionCode must be >= 33');
  assert.ok(manifest.includes(`android:versionName="${pkgVer}"`), `Manifest versionName must match ${pkgVer}`);

  // UTF-8 BOM check for PS 5.1 Chinese compatibility
  for (const psName of ['更新桌面端.ps1', '放行防火墙.ps1']) {
    const raw = fs.readFileSync(path.join(ROOT, psName));
    assert.ok(raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, `${psName} must be UTF-8 with BOM`);
  }

  // discoverLanServers timeout strictly greater than Java single-pass budget (~12s worst case)
  const syncJs = fs.readFileSync(path.join(ROOT, 'public/js/sync.js'), 'utf8');
  const mTimeout = syncJs.match(/discoverLanServers\(\{\s*timeoutMs\s*=\s*(\d+)/);
  assert.ok(mTimeout && Number(mTimeout[1]) >= 12000, 'discoverLanServers() timeout must be >= 12000ms');
  assert.ok(syncJs.includes('discoverLanServersEx'), 'sync.js must call discoverLanServersEx when available');
  assert.ok(syncJs.includes('_sseRetryTimer'), 'sync.js must include SSE exponential backoff reconnect');

  // Java hotspot interface separation + source-IP bound sockets + VPN detection + redirect disabled
  const java = fs.readFileSync(path.join(ROOT, 'android/src/com/mojian/notes/MainActivity.java'), 'utf8');
  assert.ok(java.includes('new DatagramSocket(0, srcAddr)'), 'Java must bind DatagramSocket to source interface IP');
  assert.ok(java.includes('hotspotBindMap') && java.includes('wifiBindMap'), 'Java must separate hotspot vs wlan groups');
  assert.ok(java.includes('TRANSPORT_VPN'), 'Java must detect active VPN via NetworkCapabilities.TRANSPORT_VPN');
  assert.ok(java.includes('setInstanceFollowRedirects(false)'), 'Java HTTP scan must disable redirects');
  assert.ok(java.includes('setConnectTimeout(550)') && java.includes('setReadTimeout(700)'), 'Java HTTP scan must use 550ms/700ms timeouts');

  // Desktop launcher Job Object breakaway support
  const cs = fs.readFileSync(path.join(ROOT, 'desktop/MojianDesktop.cs'), 'utf8');
  assert.ok(cs.includes('JOB_OBJECT_LIMIT_BREAKAWAY_OK'), 'MojianDesktop.cs must set JOB_OBJECT_LIMIT_BREAKAWAY_OK');
  assert.ok(cs.includes('CREATE_BREAKAWAY_FROM_JOB'), 'MojianDesktop.cs must launch updater with CREATE_BREAKAWAY_FROM_JOB');
  assert.ok(cs.includes('/api/apply-desktop-update'), 'MojianDesktop.cs must wire /api/apply-desktop-update');
  console.log('✓ 1. Static checks (BOM, timeout >= 12s, Java hotspot/VPN, Job breakaway) passed');
}

// ---------------------------------------------------------------------------
// 2. Direct unit test of server.mjs classifyAndRankLanInterfaces()
// ---------------------------------------------------------------------------
{
  const tmpImportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v202-lan-'));
  process.env.MOJIAN_DATA_DIR = tmpImportDir;
  try {
    const { classifyAndRankLanInterfaces } = await import('../server.mjs');
    const ranked = classifyAndRankLanInterfaces({
      '本地连接* 10': [{ family: 'IPv4', internal: false, address: '192.168.137.1', netmask: '255.255.255.0' }],
      'stockquant-pc': [{ family: 'IPv4', internal: false, address: '10.66.66.2', netmask: '255.255.255.255' }],
      'Clash': [{ family: 'IPv4', internal: false, address: '198.18.0.1', netmask: '255.255.0.0' }],
      'Clash-TUN': [{ family: 'IPv4', internal: false, address: '10.8.0.2', netmask: '255.255.255.0' }],
      'WLAN': [{ family: 'IPv4', internal: false, address: '192.168.3.97', netmask: '255.255.255.0' }],
    }, 3780, 'tok123');

    const hs = ranked.find((x) => x.ip === '192.168.137.1');
    const wg = ranked.find((x) => x.ip === '10.66.66.2');
    const cl = ranked.find((x) => x.ip === '198.18.0.1');
    const ct = ranked.find((x) => x.ip === '10.8.0.2');
    const wl = ranked.find((x) => x.ip === '192.168.3.97');
    assert.ok(hs, 'Windows hotspot NIC must be included');
    assert.equal(hs.isVirtual, false, '本地连接* + 192.168.137.1 MUST NOT be marked isVirtual:true');
    assert.equal(hs.isHotspot, true, '192.168.137.1 MUST be marked isHotspot:true');
    assert.equal(wg.isVirtual, true, '/32 WireGuard tunnel must remain isVirtual:true');
    assert.equal(cl, undefined, '198.18.* non-RFC1918 fake-IP proxy range must be excluded');
    assert.equal(ct.isVirtual, true, 'Clash-TUN RFC1918 adapter must remain isVirtual:true');
    assert.equal(wl.isVirtual, false);
    assert.equal(ranked[0].ip, '192.168.3.97', 'Physical WLAN ranks ahead of hotspot when clientIp unspecified');
    assert.equal(ranked[1].ip, '192.168.137.1', 'Windows hotspot ranks ahead of virtual tunnels');

    // When UDP probe comes from a phone on the Windows hotspot subnet, 192.168.137.1 MUST rank #1!
    const hsFirst = classifyAndRankLanInterfaces({
      '本地连接* 10': [{ family: 'IPv4', internal: false, address: '192.168.137.1', netmask: '255.255.255.0' }],
      'WLAN': [{ family: 'IPv4', internal: false, address: '192.168.3.97', netmask: '255.255.255.0' }],
    }, 3780, 'tok123', { clientIp: '192.168.137.42' });
    assert.equal(hsFirst[0].ip, '192.168.137.1', 'Subnet match must boost Windows hotspot to #1');
    console.log('✓ 2. classifyAndRankLanInterfaces (hotspot vs virtual + subnet match) passed');
  } finally {
    try { fs.rmSync(tmpImportDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 3. Dual-compatible WebDAV E2EE envelope (mojianE2EE: 1 & format: 'mojian-e2ee-v1')
// ---------------------------------------------------------------------------
{
  globalThis.window = globalThis.window || { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } };
  globalThis.localStorage = globalThis.localStorage || globalThis.window.localStorage;
  const { encryptE2eePayload, decryptE2eePayload } = await import('../public/js/utils.js');
  const enc = JSON.parse(await encryptE2eePayload('{"ok":true,"n":42}', 'pass-2026'));
  assert.equal(enc.mojianE2EE, 1);
  assert.equal(enc.format, 'mojian-e2ee-v1');
  // Simulate legacy server-only envelope (without mojianE2EE field)
  const serverOnlyEnv = { ...enc };
  delete serverOnlyEnv.mojianE2EE;
  assert.equal(await decryptE2eePayload(serverOnlyEnv, 'pass-2026'), '{"ok":true,"n":42}');
  // Simulate legacy client-only envelope (without format field)
  const clientOnlyEnv = { ...enc };
  delete clientOnlyEnv.format;
  assert.equal(await decryptE2eePayload(clientOnlyEnv, 'pass-2026'), '{"ok":true,"n":42}');
  console.log('✓ 3. Dual-compatible E2EE envelope passed');
}

// ---------------------------------------------------------------------------
// 4. Isolated 更新桌面端.ps1 overwrite test (NO public\public or desktop\desktop, preserves data/)
// ---------------------------------------------------------------------------
if (process.platform === 'win32') {
  const simDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-upd-sim-'));
  const oldRoot = path.join(simDir, 'old');
  const newStage = path.join(simDir, 'new');
  const zipPath = path.join(simDir, 'mojian-windows-v9.9.9.zip');
  try {
    fs.mkdirSync(path.join(oldRoot, 'public', 'js'), { recursive: true });
    fs.mkdirSync(path.join(oldRoot, 'desktop'), { recursive: true });
    fs.mkdirSync(path.join(oldRoot, 'data'), { recursive: true });
    fs.writeFileSync(path.join(oldRoot, 'package.json'), JSON.stringify({ version: '2.0.1' }));
    fs.writeFileSync(path.join(oldRoot, 'public', 'index.html'), 'OLD_INDEX');
    fs.writeFileSync(path.join(oldRoot, 'public', 'js', 'stale.js'), 'OLD_STALE');
    fs.writeFileSync(path.join(oldRoot, 'desktop', 'MojianDesktop.cs'), 'OLD_CS');
    fs.writeFileSync(path.join(oldRoot, 'data', 'store.json'), '{"novel":"赖简-safe"}');

    fs.mkdirSync(path.join(newStage, 'public', 'js'), { recursive: true });
    fs.mkdirSync(path.join(newStage, 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(newStage, 'package.json'), JSON.stringify({ version: '9.9.9' }));
    fs.writeFileSync(path.join(newStage, 'public', 'index.html'), 'NEW_INDEX_999');
    fs.writeFileSync(path.join(newStage, 'public', 'js', 'app.js'), 'NEW_APP_999');
    fs.writeFileSync(path.join(newStage, 'desktop', 'MojianDesktop.cs'), 'NEW_CS_999');
    // Pad slightly so zip > 100 bytes
    fs.writeFileSync(path.join(newStage, 'README.md'), 'NEW_README_'.repeat(30));

    const zipRes = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${newStage}', '${zipPath}')`,
    ], { encoding: 'utf8' });
    assert.equal(zipRes.status, 0, `Zip creation failed: ${zipRes.stderr}`);
    const zipSha = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');

    const updRes = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(ROOT, '更新桌面端.ps1'),
      '-ZipPath', zipPath,
      '-ExpectedSha256', zipSha,
      '-Port', '39999',
      '-TargetRoot', oldRoot,
      '-NoRestart',
    ], { encoding: 'utf8' });
    assert.equal(updRes.status, 0, `Updater script failed: ${updRes.stderr}\n${updRes.stdout}`);
    assert.equal(fs.existsSync(path.join(oldRoot, 'public', 'public')), false, 'MUST NOT create nested public\\public\\');
    assert.equal(fs.existsSync(path.join(oldRoot, 'desktop', 'desktop')), false, 'MUST NOT create nested desktop\\desktop\\');
    assert.equal(fs.readFileSync(path.join(oldRoot, 'public', 'index.html'), 'utf8'), 'NEW_INDEX_999');
    assert.equal(fs.readFileSync(path.join(oldRoot, 'public', 'js', 'app.js'), 'utf8'), 'NEW_APP_999');
    assert.equal(fs.readFileSync(path.join(oldRoot, 'desktop', 'MojianDesktop.cs'), 'utf8'), 'NEW_CS_999');
    assert.equal(JSON.parse(fs.readFileSync(path.join(oldRoot, 'package.json'), 'utf8')).version, '9.9.9');
    assert.equal(fs.readFileSync(path.join(oldRoot, 'data', 'store.json'), 'utf8'), '{"novel":"赖简-safe"}', 'data/ must remain untouched!');
    console.log('✓ 4. 更新桌面端.ps1 isolated overwrite (no nesting, preserves data/) passed');
  } finally {
    try { fs.rmSync(simDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 5. Live server POST /api/apply-desktop-update security guards
// ---------------------------------------------------------------------------
async function waitUntil(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await fn()) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('waitUntil timeout');
}
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v202-srv-'));
const port = 39500 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const srvProc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), MOJIAN_DISCOVER_PORT: '0', MOJIAN_DATA_DIR: tmpDataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
try {
  await waitUntil(async () => (await fetch(`${base}/api/ping`)).ok);
  const { localToken } = await (await fetch(`${base}/api/local-session`)).json();
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Mojian-Local-Token': localToken };

  // 5a. Spoofed Host (non-strict loopback) -> 403
  const spoofStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/apply-desktop-update', method: 'POST',
      headers: { ...adminHeaders, Host: 'evil.example.com:3780' },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify({ url: 'https://github.com/Moiradimension/mojian/releases/download/v9.0.0/a.zip', version: '9.0.0' }));
  });
  assert.equal(spoofStatus, 403, 'Non-loopback Host must get 403');

  // 5b. HTTP non-official URL -> 400
  const rHttp = await fetch(`${base}/api/apply-desktop-update`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ url: 'http://evil.example.com/win.zip', version: '9.0.0' }),
  });
  assert.equal(rHttp.status, 400, 'HTTP URL must be rejected');

  // 5c. Mirror without SHA-256 -> 400
  const rMirror = await fetch(`${base}/api/apply-desktop-update`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ url: 'https://mirror.example.com/win.zip', version: '9.0.0', allowMirror: true, mirrorHost: 'mirror.example.com' }),
  });
  assert.equal(rMirror.status, 400, 'Mirror without SHA-256 must be rejected');

  // 5d. Downgrade / same version -> 400
  const rDown = await fetch(`${base}/api/apply-desktop-update`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ url: 'https://github.com/Moiradimension/mojian/releases/download/v1.0.0/a.zip', version: '1.0.0' }),
  });
  assert.equal(rDown.status, 400, 'Downgrade version must be rejected');

  const rSame = await fetch(`${base}/api/apply-desktop-update`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ url: 'https://github.com/Moiradimension/mojian/releases/download/v2.0.2/a.zip', version: pkgVer }),
  });
  assert.equal(rSame.status, 400, 'Same version must be rejected');

  await fetch(`${base}/api/shutdown`, { method: 'POST', headers: adminHeaders });
  console.log('✓ 5. /api/apply-desktop-update security guards (403/HTTP/mirror-SHA/downgrade) passed');
} finally {
  try { srvProc.kill(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('\nPASS: test_v202.mjs');
