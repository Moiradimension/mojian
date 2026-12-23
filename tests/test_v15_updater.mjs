import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = { localStorage: { getItem: () => null, setItem: () => {} } };
globalThis.localStorage = window.localStorage;

const { compareSemver, FALLBACK_APP_VERSION } = await import('../public/js/updater.js');
const expectedVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
assert.equal(FALLBACK_APP_VERSION, expectedVer);
assert.equal(compareSemver('1.4.0', '1.5.0'), -1);
assert.equal(compareSemver('v1.5.0', '1.5.0'), 0);
assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
assert.equal(compareSemver('1.5', '1.5.0'), 0);
assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
console.log(`PASS compareSemver & FALLBACK_APP_VERSION=${FALLBACK_APP_VERSION}`);

const { LocalStore } = await import('../public/js/storage.js');
const st = new LocalStore();
assert.equal(st.settings.autoCheckUpdate, true);
assert.equal(st.settings.lastUpdateCheckAt, 0);
assert.equal(st.settings.skippedUpdateVersion, '');
assert.equal(st.settings.updateMirrorUrl, '');

const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
assert.ok(sw.includes("'/js/updater.js'") && sw.includes("'/js/diag.js'") && sw.includes("'/js/stats.js'") && sw.includes("'/js/cover-editor.js'") && sw.includes("'/js/punct-editor.js'"));
console.log('PASS sw.js caches all v1.6.0 modules');

const httpReq = (port, reqPath, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-upd-'));
const testPort = 3812;
const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  env: { ...process.env, PORT: String(testPort), MOJIAN_DISCOVER_PORT: '0', MOJIAN_DATA_DIR: tmpDir },
  stdio: 'ignore',
});
try {
  for (let i = 0; i < 40; i++) {
    try { const r = await httpReq(testPort, '/api/ping'); if (r.status === 200) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const badHost = await httpReq(testPort, '/api/check-update', { Host: `evil.example:${testPort}` });
  assert.equal(badHost.status, 403);
  console.log('PASS /api/check-update DNS rebinding 403');
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log('ALL_V15_UPDATER_CHECKS_DONE');
