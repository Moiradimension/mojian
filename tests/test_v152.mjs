import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = { localStorage: { getItem: () => null, setItem: () => {} } };
globalThis.localStorage = window.localStorage;

const {
  COVER_CATEGORIES, COVER_PRESETS, COVER_POSITIONS,
  resolveBookCover, renderBookCoverInnerHtml, buildEpubCoverSvg, splitBalancedLines,
} = await import('../public/js/covers.js');
const { buildEpubBytes } = await import('../public/js/epub.js');
const { LocalStore } = await import('../public/js/storage.js');

assert.equal(COVER_PRESETS.length, 12);
assert.equal(new Set(COVER_PRESETS.map((p) => p.id)).size, 12);
assert.equal(COVER_POSITIONS.length, 6);
assert.ok(COVER_CATEGORIES.length >= 7);

for (const p of COVER_PRESETS) {
  for (const [pos] of COVER_POSITIONS) {
    for (const dir of ['vertical', 'horizontal']) {
      const book = { title: '凡庸之心', author: '作者', cover: { preset: p.id, pos, dir, showAuthor: true } };
      const html = renderBookCoverInnerHtml(book, 0, { isPreview: true });
      const shelfHtml = renderBookCoverInnerHtml(book, 0, { isPreview: false });
      assert.ok(html.includes(`pos-${pos}`) && html.includes(`dir-${dir}`) && html.includes('凡庸之心') && html.includes('作者'));
      assert.ok(shelfHtml.includes('bc-author') && shelfHtml.includes('作者'));
      const svg = buildEpubCoverSvg(book);
      assert.ok(svg.includes('<svg') && svg.includes('凡庸之心') && svg.includes(p.bg));
    }
  }
}
assert.equal(splitBalancedLines('凌晨三点的旧港灯塔守望者', 2, 7).length, 2);
const legacy = resolveBookCover({ title: '旧书' }, 2);
assert.equal(legacy.presetId, 'jade');

const st = new LocalStore();
const { book } = st.createBook({
  title: '星海漫游',
  author: '莫离',
  cover: { preset: 'cosmos', pos: 'top-left', dir: 'horizontal', showAuthor: true },
});
const epubStr = new TextDecoder().decode(buildEpubBytes(book, [{ title: '第一章', content: '启航。' }], { volumes: [] }));
assert.ok(epubStr.includes('#162032') && epubStr.includes('星海漫游'));
const bk = st.exportBackupObject();
const st2 = new LocalStore();
st2.importBackupObject(JSON.parse(JSON.stringify(bk)));
assert.equal(st2.state.books[book.id].cover.preset, 'cosmos');
console.log('PASS 12x6x2 cover matrix + storage + EPUB SVG');

const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
assert.ok(!css.includes('dialog::backdrop { background: var(--backdrop); backdrop-filter:'));
assert.ok(!css.includes('color-mix('));
assert.ok(css.includes('.book-card') && css.includes('-webkit-touch-callout: none'));

const java = fs.readFileSync(path.join(ROOT, 'android/src/com/mojian/notes/MainActivity.java'), 'utf8');
assert.ok(java.includes('onRenderProcessGone') && java.includes('webView.destroy()'));

const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
assert.ok(appJs.includes('function bindLongPress(') && appJs.includes('safeShowModal(') && appJs.includes("window.addEventListener('unhandledrejection'") && !appJs.includes('.showModal('));
assert.ok(fs.readFileSync(path.join(ROOT, 'public/js/modals.js'), 'utf8').includes('formnovalidate'));
console.log('ALL_V152_TESTS_OK');
