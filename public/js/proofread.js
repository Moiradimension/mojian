// Zero-dependency local Chinese novel proofreader & continuity checker for 墨笺
// Checks: 的/地/得 common patterns, duplicated punctuation, ASCII punct in Chinese prose,
// repeated words, possible character-name typos vs book's Character sheets, and unresolved clues.

const DI_ADV_WORDS = [
  '慢慢', '悄悄', '轻轻', '狠狠', '默默', '静静', '紧紧', '淡淡', '缓缓', '急速',
  '飞快', '猛然', '突然', '拼命', '用力', '小心', '仔细', '冷静', '平静', '愤怒',
  '高兴', '开心', '激动', '惊恐', '慌张', '冷冷', '死死', '深深', '重重', '狠狠',
  '清晰', '熟练', '匆匆', '急忙', '艰难', '努力', '认真', '疯狂', '颤抖', '激动',
];
const DI_VERBS = '说笑喊叫哭看盯望扫走跑跳冲退站坐躺蹲爬拍打抓握按推拉踢撕扯咬吸呼喘叹点摇抬低转回想听写读画唱做干问回答进出起落开关闭';
const DE_VERBS = '跑走笑哭说唱跳写看听想睡吃喝打长变热冷快慢高矮好坏亮暗响静痛累紧松稳准远近早晚多少';

const DI_RE = new RegExp(`(${DI_ADV_WORDS.join('|')})的([${DI_VERBS}])`, 'g');
const DE_RE = new RegExp(`([${DE_VERBS}])的(很|极|太|真|快|慢|远|近|高|低|好|坏|透|紧|稳|惨|慌|厉害|清楚|明白|厉害|不行|发抖|发慌)`, 'g');

export function proofreadChapter(text, { characters = [], clues = [] } = {}) {
  const src = String(text || '');
  const issues = [];
  const push = (type, label, match, index, hint = '', replace = null) => {
    if (issues.length >= 140) return;
    const start = Math.max(0, index - 10);
    const end = Math.min(src.length, index + match.length + 14);
    issues.push({
      type,
      label,
      match,
      index,
      length: match.length,
      context: src.slice(start, end).replace(/\n+/g, ' '),
      hint,
      replace,
    });
  };

  // 1. Duplicated punctuation / mixed ASCII punctuation in Chinese prose
  const halfMap = { ',': '，', ';': '；', ':': '：', '!': '！', '?': '？' };
  const dupRe = /([，。！？；：、]{2,})|(\.{3,})|(--+)|([\u4e00-\u9fff][,;:!?])|([,;:!?][\u4e00-\u9fff])/g;
  let m;
  while ((m = dupRe.exec(src)) !== null) {
    if (m[1]) push('punct', '重复标点', m[0], m.index, '检查是否误触多打了标点', m[0][0]);
    else if (m[2]) push('punct', '英文省略号', m[0], m.index, '建议替换为中文“……”', '……');
    else if (m[3]) push('punct', '英文连字符', m[0], m.index, '建议替换为中文“——”', '——');
    else {
      const fixed = m[0].replace(/[,;:!?]/, (ch) => halfMap[ch] || ch);
      push('punct', '半角标点', m[0], m.index, '中文语境建议改用全角标点', fixed);
    }
  }

  // 2. Straight ASCII quotes mixed in prose
  const qRe = /"[^"\n]{0,60}"/g;
  while ((m = qRe.exec(src)) !== null) {
    const inner = m[0].slice(1, -1);
    push('punct', '直引号', m[0], m.index, '替换为中文弯引号“”', `“${inner}”`);
  }

  // 3. Repeated function chars or short doubled bigrams (excluding common valid reduplications)
  const allowRepeat = new Set(['哈哈','呵呵','嘻嘻','嘿嘿','咳咳','哼哼','啧啧','滴滴','嗒嗒','咚咚','哗哗','沙沙','嗡嗡','呜呜','渐渐','慢慢','轻轻','缓缓','默默','静静','淡淡','稳稳','紧紧','重重','深深','冷冷','死死','狠狠','飞飞','星星','人人','年年','天天','日日','夜夜','处处','个个','样样','次次','句句','步步','层层','常常','明明','偏偏','仅仅','恰恰','刚刚','往往','远远','隐隐','微微','淡淡','茫茫','沉沉','悄悄','看看','想想','走走','说说','听听','笑笑','哭哭','坐坐','站站','点点','摇摇','拍拍','摸摸','拉拉','摆摆','晃晃','停停','转转','试看']);
  const repWordRe = /([\u4e00-\u9fff])\1{1,2}/g;
  while ((m = repWordRe.exec(src)) !== null) {
    const seg = m[0];
    if (seg.length === 2 && (allowRepeat.has(seg) || '的一了着啊呀呢吧嘛哦喔诶嗯唉呜哇喂啊'.indexOf(seg[0]) === -1)) {
      if (seg[0] === '的' || seg[0] === '了' || seg[0] === '着' || seg[0] === '是' || seg[0] === '在' || seg[0] === '不' || seg[0] === '我' || seg[0] === '你' || seg[0] === '他' || seg[0] === '她') {
        push('repeat', '疑似重字', seg, m.index, '可能是打字连击误触');
      }
    } else if (seg.length >= 3) {
      push('repeat', '连续重复', seg, m.index, '检查是否重复输入');
    }
  }

  // 4. Common 的/地/得 hints (with 1-click fix!)
  while ((m = DI_RE.exec(src)) !== null) {
    push('grammar', '「的/地」提醒', m[0], m.index, `状语修饰动词通常用「${m[1]}地${m[2]}」`, `${m[1]}地${m[2]}`);
  }
  while ((m = DE_RE.exec(src)) !== null) {
    push('grammar', '「的/得」提醒', m[0], m.index, `补语结构通常用「${m[1]}得${m[2]}」`, `${m[1]}得${m[2]}`);
  }

  // 5. Possible character-name typo vs book's Character sheets (1-char substitution on 3-char Chinese names)
  const cleanNames = characters
    .map((c) => String(c.title || '').replace(/（.*）|\(.*\)/g, '').trim())
    .filter((n) => /^[\u4e00-\u9fff]{2,3}$/.test(n));
  const uniqueNames = Array.from(new Set(cleanNames));
  if (uniqueNames.length > 0 && src.length <= 80000) {
    for (const name of uniqueNames) {
      if (name.length === 3) {
        // Match same first+last char with different middle char
        const re3 = new RegExp(`${name[0]}(?!${name[1]})[\\u4e00-\\u9fff]${name[2]}`, 'g');
        while ((m = re3.exec(src)) !== null) {
          push('name', '疑似人名错字', m[0], m.index, `与人物卡「${name}」仅一字之差`, name);
        }
        // Match same first two chars with different last char
        const re3b = new RegExp(`${name[0]}${name[1]}(?!${name[2]})[\\u4e00-\\u9fff]`, 'g');
        while ((m = re3b.exec(src)) !== null) {
          if (!/[的了着是在不和有]/.test(m[0][2])) {
            push('name', '疑似人名错字', m[0], m.index, `与人物卡「${name}」仅末字不同`, name);
          }
        }
      }
    }
  }

  // 5b. High-frequency prose tic / filler word summary (doesn't pollute clickable spans)
  const ticWords = ['然后', '突然', '但是', '似乎', '好像', '不由得', '不禁', '深深', '仿佛', '微微', '其实', '终于'];
  const frequentTics = [];
  if (src.length >= 200) {
    for (const w of ticWords) {
      const cnt = src.split(w).length - 1;
      if (cnt >= 5) frequentTics.push({ word: w, count: cnt });
    }
    frequentTics.sort((a, b) => b.count - a.count);
  }

  // 6. Mentioned characters & unresolved clues
  const mentionedChars = characters.filter((c) => {
    const n = String(c.title || '').replace(/（.*）|\(.*\)/g, '').trim();
    return n.length >= 2 && src.includes(n);
  });
  const unresolvedClues = clues.filter((c) => (c.clueStatus || 'pending') === 'planted');

  issues.sort((a, b) => a.index - b.index);
  return { issues, mentionedChars, unresolvedClues, frequentTics };
}

// Integrity check for full backup archive
export function verifyLibraryIntegrity(state) {
  const books = state.books || {};
  const volumes = state.volumes || {};
  const entries = Object.values(state.entries || {}).filter((e) => !e.deletedAt && !e.purged);
  let orphanVol = 0;
  let orphanBook = 0;
  let emptyChapters = 0;
  let conflicts = 0;
  for (const e of entries) {
    if (e.conflictOf) conflicts++;
    if (e.bookId && (!books[e.bookId] || books[e.bookId].deletedAt)) orphanBook++;
    if (e.volumeId && (!volumes[e.volumeId] || volumes[e.volumeId].deletedAt)) orphanVol++;
    if (e.kind === 'chapter' && !(e.content || '').trim()) emptyChapters++;
  }
  const activeBooks = Object.values(books).filter((b) => !b.deletedAt && !b.purged).length;
  const totalWords = entries.filter((e) => e.kind === 'chapter').reduce((s, e) => s + (e.content || '').replace(/\s+/g, '').length, 0);
  return { activeBooks, activeEntries: entries.length, totalWords, orphanBook, orphanVol, emptyChapters, conflicts };
}
