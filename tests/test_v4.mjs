import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { buildDocxBytes, buildEpubBytes, formatForPlatform } from '../public/js/epub.js';
import { extractDocumentText } from '../public/js/docx.js';
import { hashPin, hashPinLegacy, verifyPin, encryptE2eePayload, decryptE2eePayload, countNovelWords } from '../public/js/utils.js';
import { proofreadChapter, verifyLibraryIntegrity } from '../public/js/proofread.js';
import { splitTxtIntoChapters } from '../public/js/diff.js';

function listZipEntries(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'ZIP EOCD not found');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const names = [];
  for (let i = 0; i < count; i++) {
    assert.equal(dv.getUint32(off, true), 0x02014b50, 'Central header signature mismatch');
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    names.push(dec.decode(bytes.subarray(off + 46, off + 46 + nameLen)));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

const sampleBook = { id: 'bk1', title: '长夜雾港', subtitle: '悬疑测试卷', author: '林舟' };
const sampleChapters = [
  { id: 'c1', volumeId: 'v1', title: '第一章 凌晨三点的雾', content: '　　雾从凌晨三点涨起来。\n\n　　「你听到了吗？」林舟低声问。' },
  { id: 'c2', volumeId: 'v1', title: '第二章 停表的港口', content: '　　怀表的指针停在 03:07，铁皮雨棚滴滴答答。' },
];
const docxBytes = buildDocxBytes(sampleBook, sampleChapters, { author: sampleBook.author });
const docxNames = listZipEntries(docxBytes);
for (const req of ['[Content_Types].xml', '_rels/.rels', 'word/_rels/document.xml.rels', 'word/styles.xml', 'docProps/core.xml', 'word/document.xml']) {
  assert.ok(docxNames.includes(req), `Missing docx entry: ${req}`);
}
const reimported = await extractDocumentText('test.docx', docxBytes.buffer.slice(docxBytes.byteOffset, docxBytes.byteOffset + docxBytes.byteLength));
assert.ok(reimported.includes('长夜雾港') && reimported.includes('第一章 凌晨三点的雾') && reimported.includes('「你听到了吗？」林舟低声问。') && reimported.includes('怀表的指针停在 03:07'));
console.log(`PASS docx roundtrip (${docxBytes.length} bytes, ${docxNames.length} entries)`);

const epubBytes = buildEpubBytes(sampleBook, sampleChapters, {
  volumes: [{ id: 'v1', title: '第一卷 听钟' }],
  author: '林舟',
});
const epubNames = listZipEntries(epubBytes);
assert.equal(epubNames[0], 'mimetype');
for (const req of ['META-INF/container.xml', 'OEBPS/cover.svg', 'OEBPS/cover.xhtml', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx', 'OEBPS/content.opf', 'OEBPS/ch1.xhtml', 'OEBPS/ch2.xhtml']) {
  assert.ok(epubNames.includes(req), `Missing epub entry: ${req}`);
}
const epubStr = new TextDecoder().decode(epubBytes);
assert.ok(epubStr.includes('<dc:creator>林舟</dc:creator>') && epubStr.includes('第一卷 听钟'));
console.log(`PASS epub3 (${epubBytes.length} bytes, ${epubNames.length} entries)`);

assert.equal(formatForPlatform('  第一段  \n---\n  第二段', 'qidian'), '　　第一段\n　　***\n　　第二段');
assert.equal(formatForPlatform('　　第一段\n\n第二段', 'fanqie'), '第一段\n\n第二段');
console.log('PASS platform presets');

const pbkdf2Hash = await hashPin('246810');
assert.ok(pbkdf2Hash.startsWith('pbkdf2$'));
assert.equal(await verifyPin('246810', pbkdf2Hash), true);
assert.equal(await verifyPin('111111', pbkdf2Hash), false);
const legacyHash = await hashPinLegacy('1359');
assert.equal(await verifyPin('1359', legacyHash), true);
assert.equal(await verifyPin('1358', legacyHash), false);
assert.notEqual(pbkdf2Hash, await hashPin('246810'));
console.log('PASS hashPin/verifyPin (PBKDF2 + random salt + legacy compat)');

const secretPayload = JSON.stringify({ book: '雾港手记', text: '机密正文 03:07' });
const encrypted = await encryptE2eePayload(secretPayload, 'my-secret-pass');
assert.ok(!encrypted.includes('机密正文'));
assert.equal(await decryptE2eePayload(encrypted, 'my-secret-pass'), secretPayload);
await assert.rejects(() => decryptE2eePayload(encrypted, 'wrong-pass'));
console.log('PASS AES-256-GCM E2EE encrypt/decrypt + wrong-key reject');

const pr = proofreadChapter(
  '他慢慢的走过长街，，看着远处...心里暗想，"真的吗"？他跑的很快，又见到了沈晚晴和沈晚清。',
  {
    characters: [{ title: '沈晚晴（女主）' }, { title: '林舟' }],
    clues: [{ title: '停在 03:07 的怀表', clueStatus: 'planted' }, { title: '旧钥匙', clueStatus: 'resolved' }],
  }
);
assert.ok(pr.issues.some((x) => x.label === '重复标点'));
assert.ok(pr.issues.some((x) => x.label === '英文省略号'));
assert.ok(pr.issues.some((x) => x.label === '直引号'));
assert.ok(pr.issues.some((x) => x.label === '「的/地」提醒'));
assert.ok(pr.issues.some((x) => x.label === '「的/得」提醒'));
assert.ok(pr.issues.some((x) => x.label === '疑似人名错字' && x.match === '沈晚清'));
assert.equal(pr.mentionedChars.length, 1);
assert.equal(pr.unresolvedClues.length, 1);
console.log(`PASS proofread (${pr.issues.length} issues)`);

const integ = verifyLibraryIntegrity({
  books: { b1: { id: 'b1' } },
  volumes: { v1: { id: 'v1' } },
  entries: {
    e1: { id: 'e1', bookId: 'b1', volumeId: 'v1', kind: 'chapter', content: '你好世界' },
    e2: { id: 'e2', bookId: 'missing', volumeId: 'v1', kind: 'chapter', content: '' },
    e3: { id: 'e3', bookId: 'b1', volumeId: 'v1', kind: 'chapter', content: '冲突', conflictOf: 'e1' },
  },
});
assert.equal(integ.activeBooks, 1);
assert.equal(integ.orphanBook, 1);
assert.equal(integ.emptyChapters, 1);
assert.equal(integ.conflicts, 1);
console.log('PASS verifyLibraryIntegrity');

const para = '　　凌晨三点的大雾从旧港防波堤漫上来，林舟站在灯塔二楼的木桌前翻开航海志，煤油灯芯微微跳动，远处传来七下低沉的钟声，仿佛水下仍有另一座城市在缓缓呼吸。';
const oneCh = Array.from({ length: 125 }, () => para).join('\n\n');
const bigChapters = Array.from({ length: 100 }, (_, i) => ({
  id: `ch${i}`, volumeId: 'v1', title: `第${i + 1}章 测试章节`, content: oneCh,
}));
const fullTxt = bigChapters.map((c) => `${c.title}\n\n${c.content}`).join('\n\n');
const t0 = performance.now();
const totalWords = bigChapters.reduce((s, c) => s + countNovelWords(c.content), 0);
const tWord = performance.now() - t0;
assert.equal(splitTxtIntoChapters(fullTxt, '压力测试书').length, 100);
console.log(`PASS stress benchmark (${totalWords.toLocaleString()} words / 100 chapters, wordCount=${tWord.toFixed(1)}ms)`);
console.log('ALL_V4_TESTS_OK');
