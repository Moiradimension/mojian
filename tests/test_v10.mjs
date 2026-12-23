import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beautifyNovelText } from '../public/js/utils.js';
import { proofreadChapter, extractCharacterAliases } from '../public/js/proofread.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const raw = '  第一段 "你好"... \n\n\n   第二段--走了  \n\n第三段';
const fmt = beautifyNovelText(raw);
assert.equal(fmt, '　　第一段 “你好”……\n　　第二段——走了\n　　第三段');
assert.ok(!fmt.includes('\n\n'));
console.log('PASS beautifyNovelText');

const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
assert.ok(!html.includes('网文') && html.includes('一键排版'));
console.log('PASS index.html (一键排版, no 网文)');

assert.deepEqual(extractCharacterAliases('林舟（主角）'), ['林舟']);
assert.deepEqual(extractCharacterAliases('林舟 / 阿舟'), ['林舟', '阿舟']);
assert.deepEqual(extractCharacterAliases('林舟（男主，别名：小舟）'), ['林舟', '小舟']);

const chText = '，段首误触。\n林舟迫不急待的跑的很快.阿舟说“没闭合，还有。。。这里以经震憾到了沈晚清。\n旧港停在 03:07 的怀表响了。';
const pr = proofreadChapter(chText, {
  characters: [{ id: 'c1', title: '林舟 / 阿舟' }, { id: 'c2', title: '沈晚晴（女主）' }],
  clues: [
    { id: 'w1', title: '伏笔 · 停在 03:07 的怀表', clueStatus: 'planted', clueChapter: '第1章埋' },
    { id: 'w2', title: '伏笔 · 地下暗门', clueStatus: 'planted', clueChapter: '第3章埋' },
    { id: 'w3', title: '伏笔 · 旧钥匙', clueStatus: 'resolved', clueChapter: '已收' },
  ],
});
assert.ok(pr.issues.some((i) => i.label === '段首误触标点' && i.replace === ''));
assert.ok(pr.issues.some((i) => i.label === '连续句号' && i.replace === '……'));
assert.ok(pr.issues.some((i) => i.label === '半角句号' && i.replace === '快。'));
assert.ok(pr.issues.some((i) => i.label === '双引号未闭合'));
assert.ok(pr.issues.some((i) => i.label === '疑似错字' && i.match === '迫不急待' && i.replace === '迫不及待'));
assert.ok(pr.issues.some((i) => i.label === '疑似错字' && i.match === '以经' && i.replace === '已经'));
assert.ok(pr.issues.some((i) => i.label === '疑似错字' && i.match === '震憾' && i.replace === '震撼'));
assert.ok(pr.issues.some((i) => i.label === '疑似人名错字' && i.match === '沈晚清' && i.replace === '沈晚晴'));
assert.ok(pr.issues.some((i) => i.label === '「的/得」提醒'));
assert.equal(pr.mentionedChars.find((c) => c.id === 'c1')?.hitCount, 2);
assert.equal(pr.unresolvedClues.length, 2);
assert.equal(pr.chapterMatchedClues.length, 1);
assert.equal(pr.chapterMatchedClues[0].id, 'w1');
console.log('PASS proofread v1.0');

const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
assert.ok(appJs.includes('entry-demo-char1'));
console.log('ALL_V10_TESTS_OK');
