// Zero-dependency local Chinese novel proofreader & continuity checker for 墨笺
// Checks: punctuation/pairing errors, ASCII punct in Chinese prose, stray leading punct,
// 115+ common Chinese typos/fixed-phrase misspellings, repeated chars, 的/地/得 patterns,
// 3-char character-name typos vs Character sheets, high-frequency tics, character counts & clue recovery.

const DI_ADV_WORDS = [
  '慢慢', '悄悄', '轻轻', '狠狠', '默默', '静静', '紧紧', '淡淡', '缓缓', '急速',
  '飞快', '猛然', '突然', '拼命', '用力', '小心', '仔细', '冷静', '平静', '愤怒',
  '高兴', '开心', '激动', '惊恐', '慌张', '冷冷', '死死', '深深', '重重', '清晰',
  '熟练', '匆匆', '急忙', '艰难', '努力', '认真', '疯狂', '颤抖', '淡淡', '冷峻',
  '迅速', '悄然', '猛地', '轻柔', '安静', '专注', '热烈', '悲伤', '无奈', '坚定',
];
const DI_VERBS = '说笑喊叫哭看盯望扫走跑跳冲退站坐躺蹲爬拍打抓握按推拉踢撕扯咬吸呼喘叹点摇抬低转回想听写读画唱做干问回答进出起落开关闭注视伸摆晃抖扑落迈踏踩';
const DE_VERBS = '跑走笑哭说唱跳写看听想睡吃喝打长变热冷快慢高矮好坏亮暗响静痛累紧松稳准远近早晚多少干做得红白黑';

const DI_RE = new RegExp(`(${DI_ADV_WORDS.join('|')})的([${DI_VERBS}])`, 'g');
const DE_RE = new RegExp(`([${DE_VERBS}])的(很|极|太|真|快|慢|远|近|高|低|好|坏|透|紧|稳|惨|慌|厉害|清楚|明白|不行|发抖|发慌|发麻|发亮|通红|苍白)`, 'g');

// High-confidence common Chinese fixed-phrase & homophone typos: [wrong, right]
const COMMON_TYPOS = [
  ['迫不急待', '迫不及待'], ['走头无路', '走投无路'], ['按耐', '按捺'], ['再接再励', '再接再厉'],
  ['甘败下风', '甘拜下风'], ['一如继往', '一如既往'], ['穿流不息', '川流不息'], ['挺而走险', '铤而走险'],
  ['声名雀起', '声名鹊起'], ['不径而走', '不胫而走'], ['莫明其妙', '莫名其妙'], ['汗流夹背', '汗流浃背'],
  ['阴谋鬼计', '阴谋诡计'], ['破斧沉舟', '破釜沉舟'], ['变本加利', '变本加厉'], ['语无轮次', '语无伦次'],
  ['目不瑕接', '目不暇接'], ['金榜提名', '金榜题名'], ['相铺相成', '相辅相成'], ['默守成规', '墨守成规'],
  ['墨守陈规', '墨守成规'], ['不寒而立', '不寒而栗'], ['振耳欲聋', '震耳欲聋'], ['张慌失措', '张皇失措'],
  ['名列前矛', '名列前茅'], ['直接了当', '直截了当'], ['世外桃园', '世外桃源'], ['无精打彩', '无精打采'],
  ['融汇贯通', '融会贯通'], ['气喘嘘嘘', '气喘吁吁'], ['蛛丝马纪', '蛛丝马迹'], ['原型毕露', '原形毕露'],
  ['原形必露', '原形毕露'], ['如火如茶', '如火如荼'], ['义不容词', '义不容辞'], ['水落石处', '水落石出'],
  ['一愁莫展', '一筹莫展'], ['病入膏盲', '病入膏肓'], ['鬼哭狼毫', '鬼哭狼嚎'], ['出类拔粹', '出类拔萃'],
  ['眼花嘹乱', '眼花缭乱'], ['按步就班', '按部就班'], ['不加思索', '不假思索'], ['趋之若骛', '趋之若鹜'],
  ['针贬时弊', '针砭时弊'], ['烂竽充数', '滥竽充数'], ['循序渐近', '循序渐进'], ['杀费苦心', '煞费苦心'],
  ['娇揉造作', '矫揉造作'], ['心旷神移', '心旷神怡'], ['神采弈弈', '神采奕奕'], ['谈笑风声', '谈笑风生'],
  ['人情事故', '人情世故'], ['不劳而惑', '不劳而获'], ['一踏糊涂', '一塌糊涂'], ['来势凶凶', '来势汹汹'],
  ['随声附合', '随声附和'], ['曲指可数', '屈指可数'], ['有条不乱', '有条不紊'], ['悬崖俏壁', '悬崖峭壁'],
  ['记忆由新', '记忆犹新'], ['声嘶力绝', '声嘶力竭'], ['得寸进耻', '得寸进尺'], ['如释重付', '如释重负'],
  ['自曝自弃', '自暴自弃'], ['各抒已见', '各抒己见'], ['不翼而蜚', '不翼而飞'], ['惹事生非', '惹是生非'],
  ['一脉相成', '一脉相承'], ['换然一新', '焕然一新'], ['当之无溃', '当之无愧'], ['迫在眉节', '迫在眉睫'],
  ['如坐针毯', '如坐针毡'], ['喜出忘外', '喜出望外'], ['不可思意', '不可思议'], ['大相径廷', '大相径庭'],
  ['一视同人', '一视同仁'], ['以身作责', '以身作则'], ['微不足到', '微不足道'], ['竭尽全利', '竭尽全力'],
  ['惊荒失措', '惊慌失措'], ['轻举忘动', '轻举妄动'], ['不余遗力', '不遗余力'], ['无可耐何', '无可奈何'],
  ['心甘晴愿', '心甘情愿'], ['置若惘闻', '置若罔闻'], ['装龙作哑', '装聋作哑'], ['顺理成张', '顺理成章'],
  ['胸有成足', '胸有成竹'], ['雷利风行', '雷厉风行'], ['斩钉接铁', '斩钉截铁'], ['雪中送碳', '雪中送炭'],
  ['走马关花', '走马观花'], ['举足清重', '举足轻重'], ['居安思威', '居安思危'], ['百折不饶', '百折不挠'],
  ['一思不苟', '一丝不苟'], ['全神灌注', '全神贯注'], ['专心致至', '专心致志'], ['兴高彩烈', '兴高采烈'],
  ['义气风发', '意气风发'], ['神魂巅倒', '神魂颠倒'], ['犹豫不绝', '犹豫不决'], ['恍然大误', '恍然大悟'],
  ['错手不及', '措手不及'], ['心急如烦', '心急如焚'], ['面面相虚', '面面相觑'], ['异口同升', '异口同声'],
  ['不谋而和', '不谋而合'], ['半途而费', '半途而废'], ['持之以衡', '持之以恒'], ['小心翌翌', '小心翼翼'],
  ['站站兢兢', '战战兢兢'], ['翻来复去', '翻来覆去'], ['碾转反侧', '辗转反侧'], ['目瞪口带', '目瞪口呆'],
  ['手足无错', '手足无措'], ['痛心急首', '痛心疾首'], ['哭笑不德', '哭笑不得'], ['垂头伤气', '垂头丧气'],
  ['冷潮热讽', '冷嘲热讽'], ['指高气扬', '趾高气扬'], ['卑躬曲膝', '卑躬屈膝'], ['胡假虎威', '狐假虎威'],
  ['狼吞虎焉', '狼吞虎咽'], ['一针见雪', '一针见血'], ['一箭双凋', '一箭双雕'], ['一泄千里', '一泻千里'],
  ['帐单', '账单'], ['帐号', '账号'], ['以经', '已经'], ['虽燃', '虽然'], ['然侯', '然后'],
  ['时侯', '时候'], ['好象', '好像'], ['居燃', '居然'], ['仿拂', '仿佛'], ['忽燃', '忽然'],
  ['既使', '即使'], ['即然', '既然'], ['那怕', '哪怕'], ['犹其', '尤其'], ['松驰', '松弛'],
  ['震憾', '震撼'], ['重迭', '重叠'], ['寒喧', '寒暄'], ['监尬', '尴尬'], ['布署', '部署'],
  ['通霄', '通宵'], ['峻工', '竣工'], ['报怨', '抱怨'], ['气慨', '气概'], ['安祥', '安详'],
  ['迁徒', '迁徙'], ['急燥', '急躁'], ['干躁', '干燥'], ['座落', '坐落'], ['录象', '录像'],
  ['脉博', '脉搏'], ['幅射', '辐射'], ['青莱', '青睐'], ['纯碎', '纯粹'], ['题纲', '提纲'],
  ['装璜', '装潢'], ['挑畔', '挑衅'], ['发泻', '发泄'], ['凑和', '凑合'], ['鱼翁', '渔翁'],
  ['斯裂', '撕裂'], ['雕零', '凋零'], ['隆罩', '笼罩'],
];

// Parse primary name + aliases from character sheet title like "林舟（主角）" or "林舟 / 阿舟"
export function extractCharacterAliases(title) {
  const raw = String(title || '').trim();
  if (!raw) return [];
  const mainPart = raw.replace(/（[^）]*）|\([^)]*\)/g, '').trim();
  const names = mainPart.split(/[\/、|]/).map((s) => s.trim()).filter((s) => s.length >= 2);
  // Also pull explicit alias after 别名/昵称/又名 inside parentheses
  const aliasMatch = raw.match(/[（(][^）)]*(?:别名|昵称|又名|小名)[：:\s]*([^）)]+)[）)]/);
  if (aliasMatch && aliasMatch[1]) {
    aliasMatch[1].split(/[\/、,，|]/).map((s) => s.trim()).filter((s) => s.length >= 2).forEach((a) => names.push(a));
  }
  return Array.from(new Set(names));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function proofreadChapter(text, { characters = [], clues = [], ignoreWords = [] } = {}) {
  const src = String(text || '');
  const ignoreSet = new Set((ignoreWords || []).map((w) => String(w || '').trim()).filter(Boolean));
  const issues = [];
  const push = (type, label, match, index, hint = '', replace = null) => {
    if (issues.length >= 160) return;
    if (ignoreSet.has(match) || ignoreSet.has(String(match || '').trim())) return;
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

  // 1. Duplicated punctuation / mixed ASCII punctuation / stray half-width period in Chinese prose
  const halfMap = { ',': '，', ';': '；', ':': '：', '!': '！', '?': '？', '.': '。' };
  const dupRe = /([，。！？；：、]{2,})|(\.{3,})|(--+)|([\u4e00-\u9fff][,;:!?])|([,;:!?][\u4e00-\u9fff])|([\u4e00-\u9fff]\.(?!\.|\d))/g;
  let m;
  while ((m = dupRe.exec(src)) !== null) {
    if (m[1]) {
      // Turn 。。。 into …… cleanly; otherwise keep first mark
      if (/^。{2,}$/.test(m[1])) push('punct', '连续句号', m[0], m.index, '若是省略号建议改为“……”', '……');
      else if (m[1] === '！！' || m[1] === '？？' || m[1] === '！？' || m[1] === '？！') continue;
      else push('punct', '重复标点', m[0], m.index, '检查是否误触多打了标点', m[0][0]);
    } else if (m[2]) push('punct', '英文省略号', m[0], m.index, '建议替换为中文“……”', '……');
    else if (m[3]) push('punct', '英文连字符', m[0], m.index, '建议替换为中文“——”', '——');
    else if (m[6]) push('punct', '半角句号', m[0], m.index, '中文语境建议改用“。”', `${m[0][0]}。`);
    else {
      const fixed = m[0].replace(/[,;:!?]/, (ch) => halfMap[ch] || ch);
      push('punct', '半角标点', m[0], m.index, '中文语境建议改用全角标点', fixed);
    }
  }

  // 1b. Leading stray punctuation at paragraph start
  const leadRe = /(?:^|\n)[ \t　]*([，。；：！？、]+)/g;
  while ((m = leadRe.exec(src)) !== null) {
    const pIdx = m.index + m[0].length - m[1].length;
    push('punct', '段首误触标点', m[1], pIdx, '段落开头出现标点符号', '');
  }

  // 2. Straight ASCII quotes mixed in prose
  const qRe = /"[^"\n]{0,60}"/g;
  while ((m = qRe.exec(src)) !== null) {
    const inner = m[0].slice(1, -1);
    push('punct', '直引号', m[0], m.index, '替换为中文弯引号“”', `“${inner}”`);
  }

  // 2b. Unpaired Chinese quotation marks & brackets
  const pairs = [
    ['“', '”', '双引号未闭合'],
    ['「', '」', '直角引号未闭合'],
    ['（', '）', '括号未闭合'],
    ['《', '》', '书名号未闭合'],
  ];
  for (const [open, close, label] of pairs) {
    const stack = [];
    for (let i = 0; i < src.length; i++) {
      if (src[i] === open) stack.push(i);
      else if (src[i] === close) {
        if (stack.length > 0) stack.pop();
        else push('punct', '多余右符号', close, i, `找不到对应的「${open}」`, null);
      }
    }
    for (const pos of stack.slice(0, 5)) {
      push('punct', label, open, pos, `缺少对应的「${close}」`, null);
    }
  }

  // 2c. Quote / period order (dialogue ending with ”。 where period belongs inside as 。”)
  const qOrderRe = /[“「][^”」\n]{4,120}[”」][。！？]/g;
  while ((m = qOrderRe.exec(src)) !== null) {
    const seg = m[0];
    const closeQ = seg[seg.length - 2];
    const endP = seg[seg.length - 1];
    const beforeClose = seg[seg.length - 3];
    if (!/[。！？……—，]/.test(beforeClose)) {
      const idx = m.index + seg.length - 2;
      push('punct', '引号与句末标点顺序', `${closeQ}${endP}`, idx, `独立引语的句末标点通常放在引号内「${endP}${closeQ}」`, `${endP}${closeQ}`);
    }
  }

  // 2d. Same-paragraph pronoun fatigue (他/她/它 appearing >= 6 times in one paragraph)
  let pOff = 0;
  for (const para of src.split('\n')) {
    if (para.length >= 40) {
      for (const pron of ['他', '她', '它']) {
        let cnt = 0;
        let firstIdx = -1;
        for (let k = 0; k < para.length; k++) {
          if (para[k] === pron) {
            if (firstIdx < 0) firstIdx = k;
            cnt++;
          }
        }
        if (cnt >= 6) {
          push('style', '同段代词偏密', `${pron}×${cnt}`, pOff + firstIdx, `同一段落内「${pron}」出现 ${cnt} 次，可酌情省略或替换为动作/称谓`, null);
        }
      }
    }
    pOff += para.length + 1;
  }

  // 3. Repeated function chars or 3+ identical chars
  const allowRepeat = new Set(['哈哈','呵呵','嘻嘻','嘿嘿','咳咳','哼哼','啧啧','滴滴','嗒嗒','咚咚','哗哗','沙沙','嗡嗡','呜呜','渐渐','慢慢','轻轻','缓缓','默默','静静','淡淡','稳稳','紧紧','重重','深深','冷冷','死死','狠狠','飞飞','星星','人人','年年','天天','日日','夜夜','处处','个个','样样','次次','句句','步步','层层','常常','明明','偏偏','仅仅','恰恰','刚刚','往往','远远','隐隐','微微','茫茫','沉沉','悄悄','看看','想想','走走','说说','听听','笑笑','哭哭','坐坐','站站','点点','摇摇','拍拍','摸摸','拉拉','摆摆','晃晃','停停','转转']);
  const repWordRe = /([\u4e00-\u9fff])\1{1,2}/g;
  while ((m = repWordRe.exec(src)) !== null) {
    const seg = m[0];
    if (allowRepeat.has(seg)) continue;
    if (seg.length === 2 && '的了着是在不就都也把被我你他她'.includes(seg[0])) {
      push('repeat', '疑似重字', seg, m.index, '可能是打字连击误触', seg[0]);
    } else if (seg.length >= 3) {
      push('repeat', '连续重复', seg, m.index, '检查是否重复输入', seg.slice(0, 2));
    }
  }

  // 4. Common 的/地/得 hints (with 1-click fix!)
  while ((m = DI_RE.exec(src)) !== null) {
    push('grammar', '「的/地」提醒', m[0], m.index, `状语修饰动词通常用「${m[1]}地${m[2]}」`, `${m[1]}地${m[2]}`);
  }
  while ((m = DE_RE.exec(src)) !== null) {
    push('grammar', '「的/得」提醒', m[0], m.index, `补语结构通常用「${m[1]}得${m[2]}」`, `${m[1]}得${m[2]}`);
  }

  // 4b. Common Chinese fixed-phrase & homophone typo dictionary (1-click fix!)
  for (const [wrong, right] of COMMON_TYPOS) {
    let idx = 0;
    while ((idx = src.indexOf(wrong, idx)) !== -1) {
      push('typo', '疑似错字', wrong, idx, `常用写法应为「${right}」`, right);
      idx += wrong.length;
    }
  }

  // 5. Possible character-name typo vs book's Character sheets (1-char substitution on 3-char Chinese names)
  const allAliases = characters.flatMap((c) => extractCharacterAliases(c.title));
  const cleanNames = Array.from(new Set(allAliases.filter((n) => /^[\u4e00-\u9fff]{3}$/.test(n))));
  if (cleanNames.length > 0 && src.length <= 80000) {
    for (const name of cleanNames) {
      const re3 = new RegExp(`${name[0]}(?!${name[1]})[\\u4e00-\\u9fff]${name[2]}`, 'g');
      while ((m = re3.exec(src)) !== null) {
        push('name', '疑似人名错字', m[0], m.index, `与人物卡「${name}」仅一字之差`, name);
      }
      const re3b = new RegExp(`${name[0]}${name[1]}(?!${name[2]})[\\u4e00-\\u9fff]`, 'g');
      while ((m = re3b.exec(src)) !== null) {
        if (!/[的了着是在不和有]/.test(m[0][2])) {
          push('name', '疑似人名错字', m[0], m.index, `与人物卡「${name}」仅末字不同`, name);
        }
      }
    }
  }

  // 5b. High-frequency prose tic / filler word summary
  const ticWords = ['然后', '突然', '但是', '似乎', '好像', '不由得', '不禁', '深深', '仿佛', '微微', '其实', '终于'];
  const frequentTics = [];
  if (src.length >= 200) {
    for (const w of ticWords) {
      if (ignoreSet.has(w)) continue;
      const cnt = src.split(w).length - 1;
      if (cnt >= 5) frequentTics.push({ word: w, count: cnt });
    }
    frequentTics.sort((a, b) => b.count - a.count);
  }

  // 6. Mentioned characters (with hit counts & alias support!)
  const mentionedChars = [];
  for (const c of characters) {
    const aliases = extractCharacterAliases(c.title);
    let count = 0;
    for (const a of aliases) {
      const hits = src.match(new RegExp(escapeRegExp(a), 'g'));
      if (hits) count += hits.length;
    }
    if (count > 0) mentionedChars.push({ ...c, hitCount: count });
  }
  mentionedChars.sort((a, b) => b.hitCount - a.hitCount);

  // 7. Clues: separate book-wide planted (unrecovered), chapter-matched planted, and reappeared resolved clues
  const matchClueInText = (c) => {
    const kw = String(c.title || '').replace(/^(伏笔|线索)\s*[·・:：\-]\s*/, '').replace(/（.*）|\(.*\)/g, '').trim();
    if (kw.length >= 2 && src.includes(kw)) return true;
    const chunks = kw.split(/[\s的与和在到，。·\-]+/).filter((s) => s.length >= 2);
    return chunks.some((tok) => src.includes(tok));
  };
  const unresolvedClues = clues.filter((c) => (c.clueStatus || 'pending') === 'planted');
  const chapterMatchedClues = unresolvedClues.filter(matchClueInText);
  const reappearedResolvedClues = clues.filter((c) => c.clueStatus === 'resolved').filter(matchClueInText);

  issues.sort((a, b) => a.index - b.index);
  return {
    issues,
    mentionedChars,
    unresolvedClues,
    chapterMatchedClues,
    reappearedResolvedClues,
    frequentTics,
    totalCharacterSheets: characters.length,
  };
}

// Integrity check for full backup archive
export function verifyLibraryIntegrity(state) {
  const books = state.books || {};
  const volumes = state.volumes || {};
  const allEntries = state.entries || {};
  const active = (item) => item && !item.deletedAt && !item.purged;
  const entries = Object.values(allEntries).filter(active);
  const anomalies = [];
  const details = {};
  const report = (type, fields) => {
    anomalies.push({ type, ...fields });
    details[type] = (details[type] || 0) + 1;
  };
  const orders = new Map();
  const checkOrder = (item, isVolume) => {
    if (!Number.isFinite(item.order)) return;
    const scope = [item.bookId, item.kind || 'chapter'];
    if (!isVolume) scope.push(item.volumeId || null);
    const key = JSON.stringify([...scope, item.order]);
    if (orders.has(key)) {
      report(isVolume ? 'duplicateVolumeOrder' : 'duplicateEntryOrder', {
        bookId: item.bookId, kind: item.kind || 'chapter', volumeId: item.volumeId || null,
        order: item.order, ids: [orders.get(key), item.id],
      });
    } else {
      orders.set(key, item.id);
    }
  };
  for (const v of Object.values(volumes)) {
    if (active(v)) checkOrder(v, true);
  }
  let orphanVol = 0;
  let orphanBook = 0;
  let emptyChapters = 0;
  let conflicts = 0;
  for (const e of entries) {
    if (e.conflictOf) {
      conflicts++;
      const parent = allEntries[e.conflictOf];
      if (!parent || parent.purged) report('missingConflictParent', { entryId: e.id, conflictOf: e.conflictOf });
    }
    if (e.bookId && !active(books[e.bookId])) {
      orphanBook++;
      report('orphanBook', { entryId: e.id, bookId: e.bookId });
    }
    if (e.volumeId) {
      const v = volumes[e.volumeId];
      const ref = { entryId: e.id, volumeId: e.volumeId };
      if (!active(v)) {
        orphanVol++;
        report('orphanVol', ref);
      } else {
        if (v.bookId !== e.bookId) {
          report('volumeBookMismatch', { ...ref, bookId: e.bookId, volumeBookId: v.bookId });
        }
        if ((v.kind || 'chapter') !== (e.kind || 'chapter')) {
          report('volumeKindMismatch', { ...ref, kind: e.kind || 'chapter', volumeKind: v.kind || 'chapter' });
        }
      }
    }
    if (e.boundOutlineId) {
      const outline = allEntries[e.boundOutlineId];
      const ref = { entryId: e.id, boundOutlineId: e.boundOutlineId };
      if (!active(outline)) report('missingOutline', ref);
      else if (outline.bookId !== e.bookId) report('outlineBookMismatch', ref);
      else if (outline.kind !== 'outline') report('outlineKindMismatch', ref);
    }
    checkOrder(e, false);
    if (e.kind === 'chapter' && !(e.content || '').trim()) emptyChapters++;
  }
  const activeBooks = Object.values(books).filter(active).length;
  const totalWords = entries.filter((e) => e.kind === 'chapter').reduce((s, e) => s + (e.content || '').replace(/\s+/g, '').length, 0);
  const orphans = anomalies.filter(({ type }) => ['orphanBook', 'orphanVol', 'missingOutline', 'missingConflictParent'].includes(type));
  return {
    activeBooks, activeEntries: entries.length, totalWords, orphanBook, orphanVol, emptyChapters, conflicts,
    ok: anomalies.length === 0, issues: anomalies, orphans, details, anomalies,
  };
}
