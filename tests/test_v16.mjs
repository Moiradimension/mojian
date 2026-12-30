import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const memStore = new Map();
globalThis.window = {
  innerWidth: 720,
  innerHeight: 1280,
  devicePixelRatio: 2,
  localStorage: {
    getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
    setItem: (k, v) => memStore.set(k, String(v)),
    removeItem: (k) => memStore.delete(k),
  },
};
globalThis.localStorage = window.localStorage;
if (!globalThis.navigator) Object.defineProperty(globalThis, 'navigator', { value: { platform: 'test', userAgent: 'node-test' }, configurable: true });

const { renderBookCoverInnerHtml, buildEpubCoverSvg, splitBalancedLines, resolveBookCover } = await import('../public/js/covers.js');
const { buildCoverPayload } = await import('../public/js/cover-editor.js');
const { buildEpubBytes } = await import('../public/js/epub.js');
const { LocalStore } = await import('../public/js/storage.js');
const { computeStatsSummary } = await import('../public/js/stats.js');
const { recordDiag, getDiagReport, clearDiag } = await import('../public/js/diag.js');

// 1. Long author name multi-line & multi-column wrapping + manual "|" breaks
const longAuthorBook = {
  title: '凌晨三点的旧港灯塔守望者',
  author: '莫离与远山幻想文学创作工作室',
  cover: {
    preset: 'ink', pos: 'bottom-right', dir: 'horizontal', showAuthor: true,
    showRule: true, authorSuffix: '著', customBg: '#123456', customFg: '#F5EFE6', customAccent: '#D48A45',
  },
};
const hHtml = renderBookCoverInnerHtml(longAuthorBook, 0, { isPreview: true });
assert.ok(hHtml.includes('is-long-author'), 'horizontal long author should get is-long-author');
assert.ok(hHtml.includes('bc-hauthor') && hHtml.includes('<br/>'), 'horizontal long author should wrap across lines');
assert.ok(hHtml.includes('著'), 'author suffix must render');

const manualAuthorBook = {
  ...longAuthorBook,
  cover: { ...longAuthorBook.cover, dir: 'vertical', authorBreak: '莫离与|远山工作室', titleBreak: '旧港灯塔|守望者' },
};
const vHtml = renderBookCoverInnerHtml(manualAuthorBook, 0, { isPreview: true });
assert.ok(vHtml.includes('bc-vauthor-wrap') && (vHtml.match(/bc-vauthor"/g) || []).length === 2, 'vertical manual authorBreak should render 2 columns');
assert.ok(vHtml.includes('旧港灯塔') && vHtml.includes('守望者'));
const vSvg = buildEpubCoverSvg(manualAuthorBook);
assert.ok(vSvg.includes('#123456') && vSvg.includes('莫离与') && vSvg.includes('远山工作室'), 'EPUB SVG must honor customBg + split vertical author');
assert.deepEqual(splitBalancedLines('第一行|第二行', 2, 8), ['第一行', '第二行']);
assert.deepEqual(splitBalancedLines('LinZhou', 2, 6), ['LinZhou'], 'short/medium ASCII word must not split mid-word');
const linHtml = renderBookCoverInnerHtml({ title: '雾港手记', author: 'LinZhou', cover: { preset: 'vermilion', pos: 'bottom-right', dir: 'vertical', showAuthor: true } }, 0, { isPreview: false });
assert.equal((linHtml.match(/bc-vauthor"/g) || []).length, 1, 'LinZhou should stay in one vertical column on shelf');
console.log('PASS v1.6 long author multi-line/multi-column wrapping + ASCII non-split + manual | breaks');

// 2. Custom cover JPEG embedded cleanly in EPUB 3
const tinyJpegDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=';
const imgBook = {
  id: 'img1', title: '图封之书', author: '墨客',
  cover: buildCoverPayload({ preset: 'ink', pos: 'center', dir: 'horizontal', showAuthor: true, image: tinyJpegDataUrl }),
};
assert.equal(resolveBookCover(imgBook, 0).image, tinyJpegDataUrl);
const epubImgBytes = buildEpubBytes(imgBook, [{ id: 'c1', title: '第一章', content: '正文' }], { volumes: [] });
const epubImgStr = new TextDecoder().decode(epubImgBytes);
assert.ok(epubImgStr.includes('OEBPS/cover.jpg') && epubImgStr.includes('image/jpeg'), 'EPUB 3 must embed custom binary JPEG cover');
console.log('PASS v1.6 custom cover JPEG embedded in EPUB 3');

// 3. Storage: defaultAuthor, pinned-first ordering, moveBookOrder, new settings round-trip
const st = new LocalStore();
st.updateSettings({
  defaultAuthor: '林小墨',
  customPunct: [{ label: '『』', insert: '『', pairClose: '』' }],
  quickWords: ['林舟', '雾港'],
  updateMirrorUrl: 'https://mirror.example',
});
const { book: b1, firstVolId: v1 } = st.createBook({ title: '一书', targetWords: 10000 });
const { book: b2 } = st.createBook({ title: '二书', targetWords: 20000 });
const { book: b3 } = st.createBook({ title: '三书', bookStatus: 'done' });
st.updateBook(b3.id, { pinned: true });
assert.equal(st.listBooks()[0].id, b3.id, 'pinned book must sort first');
assert.equal(st.moveBookOrder(b2.id, -1), true, 'moveBookOrder should swap unpinned books');
const unpinned = st.listBooks().filter((b) => !b.pinned);
assert.equal(unpinned[0].id, b2.id);

const bk = JSON.parse(JSON.stringify(st.exportBackupObject()));
assert.equal(bk.settings.defaultAuthor, '林小墨');
assert.equal(bk.settings.quickWords[0], '林舟');
assert.equal(bk.settings.updateMirrorUrl, 'https://mirror.example');
console.log('PASS v1.6 storage pinning, moveBookOrder & new settings backup');

// 4. Stats summary & ETA
st.createEntry({ bookId: b1.id, volumeId: v1, title: '第一章', content: '雾气弥漫在旧港口。'.repeat(150), kind: 'chapter' });
const todayKey = new Date();
const k = `${todayKey.getFullYear()}-${String(todayKey.getMonth() + 1).padStart(2, '0')}-${String(todayKey.getDate()).padStart(2, '0')}`;
st.state.dailyStats[k] = { netWords: 1400, grossWords: 1500, words: 1400 };
const summary = computeStatsSummary(st, b1.id);
assert.equal(summary.avg14, 100);
assert.ok(summary.totalWords > 1000);
const row1 = summary.bookRows.find((r) => r.book.id === b1.id);
assert.ok(row1 && row1.etaDays > 0 && /^\d{4}-\d{2}-\d{2}$/.test(row1.etaDate));
console.log(`PASS v1.6 stats summary (avg14=${summary.avg14}, etaDays=${row1.etaDays})`);

// 5. Diagnostic ring buffer cap
clearDiag();
for (let i = 0; i < 45; i++) recordDiag('error', 'unit', `err-${i}`);
const rep = getDiagReport('1.6.0');
assert.ok(rep.includes('最近事件 (35)') && rep.includes('err-44') && !rep.includes('err-0\n'));
console.log('PASS v1.6 diag.js 35-item ring buffer');

// 6. Isolated server tests: /api/lan-apk-info, /api/backups, /api/backups/restore, broadcastEvent bug fixed
const httpReq = (port, reqPath, method = 'GET', headers = {}, body = null) =>
  new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojian-v16-'));
const testPort = 3813;
const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  env: { ...process.env, PORT: String(testPort), MOJIAN_DISCOVER_PORT: '0', MOJIAN_DATA_DIR: tmpDir },
  stdio: 'ignore',
});
try {
  for (let i = 0; i < 40; i++) {
    try { const r = await httpReq(testPort, '/api/ping'); if (r.status === 200) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const lanInfo = JSON.parse((await httpReq(testPort, '/api/lan-apk-info')).body);
  assert.equal(typeof lanInfo.ok, 'boolean');
  assert.equal((await httpReq(testPort, '/api/backups', 'GET', { Host: `evil.example:${testPort}` })).status, 403);
  const bkList = JSON.parse((await httpReq(testPort, '/api/backups')).body);
  assert.equal(bkList.ok, true);
  assert.ok(bkList.backups.length >= 1, 'initial daily backup should exist');
  const firstName = bkList.backups[0].name;
  const { localToken } = JSON.parse((await httpReq(testPort, '/api/local-session')).body);
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Mojian-Local-Token': localToken };
  const badName = await httpReq(testPort, '/api/backups/restore', 'POST', adminHeaders, JSON.stringify({ name: '../config.json' }));
  assert.equal(badName.status, 400);
  const restored = await httpReq(testPort, '/api/backups/restore', 'POST', adminHeaders, JSON.stringify({ name: firstName }));
  assert.equal(restored.status, 200, `restore failed: ${restored.body}`);
  assert.equal(JSON.parse(restored.body).ok, true);
  console.log('PASS v1.6 server /api/lan-apk-info + /api/backups + safe restore + path traversal guard');
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 7. Static hygiene checks on desktop C#, updater, Java & CSS
const cs = fs.readFileSync(path.join(ROOT, 'desktop/MojianDesktop.cs'), 'utf8');
assert.ok(cs.includes('JavaScriptSerializer') && cs.includes('检查桌面更新') && cs.includes('desktop-tray'));
const java = fs.readFileSync(path.join(ROOT, 'android/src/com/mojian/notes/MainActivity.java'), 'utf8');
assert.ok(java.includes('getDiagnosticInfo') && java.includes('isPrivateLanHost'));
const ps1 = fs.readFileSync(path.join(ROOT, '更新桌面端.ps1'), 'utf8');
assert.ok(ps1.includes('MirrorPrefix'));
console.log('ALL_V16_TESTS_OK');
