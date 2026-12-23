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
const { LocalStore } = await import('../public/js/storage.js');

const st = new LocalStore();
st.updateSettings({
  syncToken: 'SECRET_TOKEN',
  appLockHash: 'SECRET_HASH',
  ignoreWords: ['星辉'],
  defaultAuthor: '默然',
  webdavLocal: { url: 'https://x', username: 'u', password: 'SECRET_PASSWORD', e2eeKey: 'SECRET_E2EE' },
});
const { book: bookA, firstVolId: volA } = st.createBook({ title: '甲书' });
const { book: bookB, firstVolId: volB } = st.createBook({ title: '乙书' });
const chA = st.createEntry({ bookId: bookA.id, volumeId: volA, title: '甲章', content: '甲内容', kind: 'chapter' });
const chB = st.createEntry({ bookId: bookB.id, volumeId: volB, title: '乙章', content: '乙内容', kind: 'chapter' });
const idea = st.createEntry({ bookId: null, volumeId: null, title: '灵感', content: '宝贵断片', kind: 'idea' });

st.softDeleteEntry(chA.id);
st.softDeleteEntry(chB.id);
st.softDeleteEntry(idea.id);
assert.equal(st.listTrash().length, 3);

assert.equal(st.emptyTrash(bookA.id), 1);
assert.equal(st.state.entries[chA.id].purged, true);
assert.ok(!st.state.entries[chB.id].purged && Boolean(st.state.entries[chB.id].deletedAt));
assert.ok(!st.state.entries[idea.id].purged && Boolean(st.state.entries[idea.id].deletedAt));
console.log('PASS P0-1 emptyTrash(bookId) isolation');

const exported = st.exportBackupObject();
const rawExport = JSON.stringify(exported);
assert.ok(!rawExport.includes('SECRET_TOKEN') && !rawExport.includes('SECRET_HASH') && !rawExport.includes('SECRET_PASSWORD') && !rawExport.includes('SECRET_E2EE'));
assert.deepEqual(exported.settings.ignoreWords, ['星辉']);
assert.equal(exported.settings.defaultAuthor, '默然');
console.log('PASS P0-4a exportBackupObject leaks zero secrets');

const st2 = new LocalStore();
st2.importBackupObject(JSON.parse(rawExport));
assert.equal(st2.state.entries[chA.id].purged, true);
assert.ok(Boolean(st2.state.entries[chB.id].deletedAt));
assert.deepEqual(st2.settings.ignoreWords, ['星辉']);
assert.equal(st2.settings.defaultAuthor, '默然');

st2.importBackupObject({
  app: 'mojian',
  books: [{ ...bookA, deletedAt: null, purged: false, updatedAt: Date.now() + 999999 }],
  entries: [{ ...chA, deletedAt: null, purged: false, updatedAt: Date.now() + 999999 }],
});
assert.equal(st2.state.entries[chA.id].purged, true);

const st3 = new LocalStore();
const { book: bk3, firstVolId: v3 } = st3.createBook({ title: '丙' });
const e3 = st3.createEntry({ bookId: bk3.id, volumeId: v3, title: '同题', content: '同文', kind: 'chapter' });
st3.importBackupObject({ app: 'mojian', books: [], entries: [{ ...e3, deletedAt: Date.now() + 5000, updatedAt: Date.now() + 5000 }] });
assert.ok(Boolean(st3.state.entries[e3.id].deletedAt));
st3.state.books[bk3.id] = { id: bk3.id, purged: true, deletedAt: Date.now(), updatedAt: Date.now() };
assert.equal(st3.listTrash().some((e) => e.id === e3.id), false);
console.log('PASS P0-4b importBackupObject tombstones & orphan trash hide');

const httpReq = (port, reqPath, method = 'GET', headers = {}, body = null) =>
  new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });

const expectedVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-test-'));
const testPort = 3811;
const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  env: { ...process.env, PORT: String(testPort), MOJIAN_DISCOVER_PORT: '0', MOJIAN_DATA_DIR: tmpDir },
  stdio: 'ignore',
});
try {
  for (let i = 0; i < 40; i++) {
    try { const r = await httpReq(testPort, '/api/ping'); if (r.status === 200) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const info = await httpReq(testPort, '/api/info');
  assert.equal(info.status, 200);
  assert.equal(JSON.parse(info.body).version, expectedVer);
  assert.equal((await httpReq(testPort, '/api/desktop-status', 'GET', { Host: `evil.example:${testPort}` })).status, 403);
  assert.equal((await httpReq(testPort, '/api/desktop-status', 'GET', { Host: `127.0.0.1:${testPort}` })).status, 200);
  const preOk = await httpReq(testPort, '/api/pair', 'OPTIONS', {
    Origin: 'https://appassets.androidplatform.net',
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Private-Network': 'true',
  });
  assert.equal(preOk.status, 204);
  assert.equal(preOk.headers['access-control-allow-origin'], 'https://appassets.androidplatform.net');
  assert.equal(preOk.headers['access-control-allow-private-network'], 'true');
  assert.equal((await httpReq(testPort, '/api/pair', 'OPTIONS', { Origin: 'https://evil.example' })).headers['access-control-allow-origin'], undefined);

  const now = Date.now();
  const sync1 = await httpReq(testPort, '/api/sync', 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({
    deviceId: 'devA', deviceLabel: 'A', lastPullSeq: 0,
    changes: {
      books: [{ id: 'bk1', title: '测试书', rev: 1, baseSeq: 0, createdAt: now, updatedAt: now }],
      entries: [{ id: 'e1', bookId: 'bk1', title: '章1', content: '初稿', kind: 'chapter', rev: 1, baseSeq: 0, createdAt: now, updatedAt: now }],
    },
  }));
  const d1 = JSON.parse(sync1.body);
  const seq1 = d1.applied.entries[0].serverSeq;
  const sync2 = await httpReq(testPort, '/api/sync', 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({
    deviceId: 'devA', deviceLabel: 'A', lastPullSeq: d1.globalSeq,
    changes: {
      entries: [{ id: 'e1', bookId: 'bk1', title: '章1', content: '新改的重要正文', kind: 'chapter', rev: 2, baseSeq: seq1, createdAt: now, updatedAt: now + 1000 }],
    },
  }));
  const d2 = JSON.parse(sync2.body);
  const seq2 = d2.applied.entries[0].serverSeq;
  const sync3 = await httpReq(testPort, '/api/sync', 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({
    deviceId: 'devB', deviceLabel: 'B', lastPullSeq: 0,
    changes: {
      entries: [{ id: 'e1', bookId: 'bk1', title: '章1', content: '初稿', kind: 'chapter', purged: true, deletedAt: now + 50000, rev: 3, baseSeq: seq1, updatedAt: now + 50000 }],
    },
  }));
  const d3 = JSON.parse(sync3.body);
  const surviving = d3.applied.entries[0].entity;
  assert.ok(!surviving.purged);
  assert.ok(surviving.content.includes('新改的重要正文') || (d3.conflicts && d3.conflicts.length > 0));
  const sync4 = await httpReq(testPort, '/api/sync', 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({
    deviceId: 'devA', deviceLabel: 'A', lastPullSeq: d3.globalSeq,
    changes: {
      entries: [{ id: 'e1', bookId: 'bk1', purged: true, deletedAt: now + 60000, rev: 4, baseSeq: surviving.serverSeq || seq2, updatedAt: now + 60000 }],
    },
  }));
  assert.equal(JSON.parse(sync4.body).applied.entries[0].entity.purged, true);
  assert.ok(!fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8').includes('04 交信'));
  console.log('PASS P0-2 & P1 isolated server sync/CORS/rebind checks');
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log('ALL_V14_P0_P1_TESTS_OK');
