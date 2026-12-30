// v2.0.1 Regression Tests: Hotspot Directed Broadcast Discovery, Virtual /32 Tunnel Filtering,
// Subnet-Matched UDP Responder, /api/ping hostname, and Sync Timeouts / Error Diagnostics
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// 1. Static source guarantees
{
  const manifest = fs.readFileSync(path.join(ROOT, 'android/AndroidManifest.xml'), 'utf8');
  const vcMatch = manifest.match(/android:versionCode="(\d+)"/);
  assert.ok(vcMatch && Number(vcMatch[1]) >= 32, 'Manifest versionCode must be >= 32');
  assert.ok(manifest.includes(`android:versionName="${pkgVer}"`), `Manifest versionName must match ${pkgVer}`);

  const java = fs.readFileSync(path.join(ROOT, 'android/src/com/mojian/notes/MainActivity.java'), 'utf8');
  assert.ok(java.includes('NetworkInterface.getNetworkInterfaces()'), 'discoverLanServers must enumerate interfaces for hotspot directed broadcast');
  assert.ok(java.includes('ia.getBroadcast()'), 'discoverLanServers must use directed broadcast addresses');
  assert.ok(java.includes('getNetworkPrefixLength()'), 'discoverLanServers must compute fallback broadcast when OEM returns null');
  assert.ok(java.includes('/api/ping'), 'discoverLanServers must include bounded HTTP /api/ping fallback scan');
  assert.ok(java.includes('nLower.startsWith("rmnet")'), 'discoverLanServers must skip cellular interfaces');
  assert.ok(java.includes('nLower.startsWith("tun")'), 'discoverLanServers must skip VPN TUN interfaces');

  const syncJs = fs.readFileSync(path.join(ROOT, 'public/js/sync.js'), 'utf8');
  assert.ok(syncJs.includes('function fetchWithTimeout('), 'sync.js must wrap fetch with AbortController timeout');
  assert.ok(syncJs.includes('function describeFetchError('), 'sync.js must provide actionable error diagnostics');

  const viewsSync = fs.readFileSync(path.join(ROOT, 'public/js/views-sync.js'), 'utf8');
  assert.ok(viewsSync.includes('虚拟/隧道网卡'), 'views-sync.js must warn on virtual/tunnel NICs');
  assert.ok(viewsSync.includes('热点直扫'), 'views-sync.js must label HTTP-scan hotspot discoveries');
  assert.ok(viewsSync.includes('autoDiscoverBtn'), 'views-sync.js must keep auto-discovery button');
  console.log('✓ 1. Static hotspot/LAN reliability checks passed');
}

// 2. Live isolated server test: /api/ping hostname + /32 virtual tunnel flag + UDP discovery responder
async function waitUntil(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await fn()) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('waitUntil timeout');
}

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v201-test-'));
const port = 39400 + Math.floor(Math.random() * 400);
const discPort = port + 1;
const base = `http://127.0.0.1:${port}`;
const srvProc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), MOJIAN_DISCOVER_PORT: String(discPort), MOJIAN_DATA_DIR: tmpDataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await waitUntil(async () => (await fetch(`${base}/api/ping`)).ok);

  // /api/ping exposes version + hostname to loopback/private LAN
  const ping = await (await fetch(`${base}/api/ping`)).json();
  assert.equal(ping.ok, true);
  assert.equal(ping.version, pkgVer);
  assert.equal(ping.hostname, os.hostname(), '/api/ping must include hostname for private/loopback callers');

  // /api/info returns isVirtual boolean on lanUrls and flags any /32 tunnel interface as isVirtual: true
  const info = await (await fetch(`${base}/api/info`)).json();
  assert.equal(info.ok, true);
  assert.ok(Array.isArray(info.lanUrls), 'lanUrls must be an array');
  for (const item of info.lanUrls) {
    assert.equal(typeof item.isVirtual, 'boolean', 'Each lanUrl entry must expose boolean isVirtual');
  }
  // If host has a /32 tunnel (like WireGuard 10.66.66.2), ensure it is marked virtual and never ahead of a non-virtual NIC
  const firstNonVirt = info.lanUrls.findIndex((x) => !x.isVirtual);
  if (firstNonVirt > 0) {
    assert.fail(`Virtual NIC placed before physical NIC in lanUrls: ${JSON.stringify(info.lanUrls)}`);
  }

  // UDP discovery probe receives valid JSON with matching port & version
  const udpResp = await new Promise((resolve, reject) => {
    const client = dgram.createSocket('udp4');
    const timer = setTimeout(() => { client.close(); reject(new Error('UDP discovery timeout')); }, 3000);
    client.once('message', (msg) => {
      clearTimeout(timer);
      client.close();
      resolve(JSON.parse(msg.toString('utf8')));
    });
    const probe = Buffer.from('MOJIAN_DISCOVER_V1');
    client.send(probe, 0, probe.length, discPort, '127.0.0.1', (err) => {
      if (err) { clearTimeout(timer); client.close(); reject(err); }
    });
  });
  assert.equal(udpResp.app, 'mojian');
  assert.equal(udpResp.version, pkgVer);
  assert.equal(udpResp.port, port);
  assert.equal(udpResp.hostname, os.hostname());
  assert.ok(Array.isArray(udpResp.urls));

  // Verify SyncEngine ping() reports clear error & returns reason on unreachable port
  globalThis.window = { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } };
  globalThis.localStorage = globalThis.window.localStorage;
  const { SyncEngine } = await import('../public/js/sync.js');
  const fakeStore = {
    settings: { syncServerUrl: 'http://127.0.0.1:1', syncToken: '', deviceId: 't1', deviceName: 'T', autoSync: false },
    state: { dirty: { books: {}, volumes: {}, entries: {}, beams: {} } },
    hasDirty: () => false,
    dirtyCount: () => 0,
  };
  const eng = new SyncEngine(fakeStore, () => {});
  const badPing = await eng.ping({ timeoutMs: 800 });
  assert.equal(badPing.ok, false);
  assert.ok(badPing.error && badPing.error.includes('127.0.0.1:1'), 'Unreachable ping must explain which URL failed');
  assert.ok(eng.lastError.includes('127.0.0.1:1'), 'eng.lastError must retain actionable message');

  // Graceful shutdown
  const { localToken } = await (await fetch(`${base}/api/local-session`)).json();
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Mojian-Local-Token': localToken };
  const sd = await fetch(`${base}/api/shutdown`, { method: 'POST', headers: adminHeaders });
  assert.equal(sd.status, 200);
  console.log('✓ 2. Live server ping/hostname, virtual NIC ranking, UDP discovery & sync error diagnostics passed');
} finally {
  try { srvProc.kill(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('\nPASS: test_v201.mjs');
