import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDocxBytes } from '../public/js/epub.js';
import { extractDocumentText } from '../public/js/docx.js';
import { proofreadChapter } from '../public/js/proofread.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const docx = buildDocxBytes(
  { id: 'b1', title: '长夜渡', subtitle: '测试卷', author: '林舟' },
  [
    { id: 'c1', volumeId: 'v1', title: '第一章 雾起', content: '雾从三点涨起。' },
    { id: 'c2', volumeId: 'v2', title: '第二章 钟声', content: '钟声自水下来。' },
  ],
  {
    volumes: [{ id: 'v1', title: '第一卷 听钟' }, { id: 'v2', title: '第二卷 沉港' }],
    author: '林舟',
    fontFamily: 'kai',
  }
);
const docxStr = new TextDecoder().decode(docx);
assert.ok(docxStr.includes('w:eastAsia="KaiTi"'));
assert.ok(docxStr.includes('第一卷 听钟') && docxStr.includes('第二卷 沉港'));
const txt = await extractDocumentText('test.docx', docx.buffer.slice(docx.byteOffset, docx.byteOffset + docx.byteLength));
assert.ok(txt.includes('第一卷 听钟') && txt.includes('第二卷 沉港') && txt.includes('钟声自水下来。'));
console.log('PASS DOCX v4.1 (w:rFonts KaiTi + volume banners + roundtrip)');

const sample = '然后他慢慢的走过，，然后看着远处...然后心里说"真的吗"，然后跑的很快，然后遇见沈晚清。';
const pr = proofreadChapter(sample + '然后。' + '风吹过海面，灯塔静默无声。'.repeat(18), { characters: [{ title: '沈晚晴' }] });
const findFix = (label) => pr.issues.find((x) => x.label === label);
assert.equal(findFix('重复标点')?.replace, '，');
assert.equal(findFix('英文省略号')?.replace, '……');
assert.equal(findFix('直引号')?.replace, '“真的吗”');
assert.equal(findFix('「的/地」提醒')?.replace, '慢慢地走');
assert.equal(findFix('「的/得」提醒')?.replace, '跑得很');
assert.equal(findFix('疑似人名错字')?.replace, '沈晚晴');
assert.ok(pr.frequentTics?.some((t) => t.word === '然后' && t.count >= 5));
console.log('PASS proofread auto-fix + frequentTics');

const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
assert.equal((css.match(/@font-face\s*\{/g) || []).length, 1);
assert.ok((css.match(/scrollbar-gutter:\s*stable/g) || []).length >= 2);
console.log('PASS styles.css (@font-face=1, scrollbar-gutter>=2)');

const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
assert.ok(html.includes('boot-nib-body') && html.includes('focusVeilTop') && html.includes('focusVeilBottom'));
const manifest = fs.readFileSync(path.join(ROOT, 'android/AndroidManifest.xml'), 'utf8');
assert.ok(manifest.includes('android:allowBackup="false"'));
console.log('PASS index.html + AndroidManifest safety checks');
console.log('ALL_V41_TESTS_OK');
