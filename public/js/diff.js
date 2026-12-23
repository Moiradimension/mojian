// Pure-JS diff, TXT chapter splitter, and Chinese name generator for 墨笺 MR-001

// ---------------------------------------------------------------------------
// 1. Line-based LCS Diff (used for Snapshot restore & Conflict merge)
// ---------------------------------------------------------------------------
export function computeLineDiff(oldText, newText) {
  const a = String(oldText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const n = a.length;
  const m = b.length;

  // Guard against giant chapters (> 800 lines): trim matching prefix/suffix first
  let start = 0;
  while (start < n && start < m && a[start] === b[start]) start++;
  let endA = n - 1;
  let endB = m - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const out = [];
  for (let i = 0; i < start; i++) out.push({ type: 'same', text: a[i] });

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  if (midA.length * midB.length > 160000) {
    // Fallback chunk replacement if extremely large
    for (const line of midA) out.push({ type: 'del', text: line });
    for (const line of midB) out.push({ type: 'add', text: line });
  } else {
    const la = midA.length;
    const lb = midB.length;
    const dp = Array.from({ length: la + 1 }, () => new Int32Array(lb + 1));
    for (let i = la - 1; i >= 0; i--) {
      for (let j = lb - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < la && j < lb) {
      if (midA[i] === midB[j]) {
        out.push({ type: 'same', text: midA[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        out.push({ type: 'del', text: midA[i] });
        i++;
      } else {
        out.push({ type: 'add', text: midB[j] });
        j++;
      }
    }
    while (i < la) out.push({ type: 'del', text: midA[i++] });
    while (j < lb) out.push({ type: 'add', text: midB[j++] });
  }

  for (let i = endA + 1; i < n; i++) out.push({ type: 'same', text: a[i] });
  return out;
}

export function buildDiffHunks(oldText, newText) {
  const lines = computeLineDiff(oldText, newText);
  const hunks = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type === 'same') {
      const start = i;
      while (i < lines.length && lines[i].type === 'same') i++;
      hunks.push({ type: 'same', lines: lines.slice(start, i).map((x) => x.text) });
    } else {
      const oldLines = [];
      const newLines = [];
      while (i < lines.length && lines[i].type !== 'same') {
        if (lines[i].type === 'del') oldLines.push(lines[i].text);
        else newLines.push(lines[i].text);
        i++;
      }
      hunks.push({ type: 'change', oldLines, newLines, choice: 'new' });
    }
  }
  return hunks;
}

// ---------------------------------------------------------------------------
// 2. Smart TXT Chapter Splitter (recognizes 第X章/回/节, Chapter N, etc.)
// ---------------------------------------------------------------------------
const CHAPTER_HEAD_RE = /^\s*(?:第[零〇一二三四五六七八九十百千万两\d]{1,9}[章节回集卷话部](?:[\s　:：·\-—]+.*)?|Chapter\s+\d+(?:[\s:：.\-—]+.*)?|\d{1,4}[\.、]\s*[^\d].{0,36}|(?:序章|楔子|引子|尾声|番外|后记)(?:[\s　:：·\-—]+.*)?)\s*$/i;

export function splitTxtIntoChapters(rawText, fallbackTitle = '正文') {
  const normalized = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const chapters = [];
  let curTitle = '';
  let curLines = [];

  const flush = () => {
    const body = curLines.join('\n').replace(/^\n+|\n+$/g, '');
    if (!curTitle && !body.trim()) return;
    chapters.push({
      title: (curTitle || fallbackTitle).trim().slice(0, 80),
      content: body,
    });
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed.length <= 44 && CHAPTER_HEAD_RE.test(trimmed)) {
      if (curTitle || curLines.some((l) => l.trim())) {
        flush();
      }
      curTitle = trimmed;
      curLines = [];
    } else {
      curLines.push(line);
    }
  }
  flush();

  if (chapters.length === 0) {
    return [{ title: fallbackTitle, content: normalized.trim() }];
  }
  return chapters;
}

// ---------------------------------------------------------------------------
// 3. Chinese + Western Name / Place / Sect Generator
// ---------------------------------------------------------------------------
const SURNAMES = ['林','沈','苏','江','顾','陆','周','陈','许','谢','叶','温','程','裴','宋','徐','白','柳','贺','纪','黎','秦','夏','傅','唐','虞','季','晏','孟','韩'];
const MODERN_1 = ['舟','宁','川','禾','然','越','清','安','迟','言','夏','南','北','澄','微','遥','明','澈','朗','知','闻','序','默','初','一','青','简','屿','乔','岚'];
const MODERN_2 = ['予','景','思','云','星','辰','海','屿','嘉','书','时','朝','暮','灯','风','雾','浅','深','羽','音','弦','澈','眠','秋','冬','照','砚','庭','知','若'];
const CLASSIC_1 = ['青','玄','孤','无','凌','苍','寒','寂','照','霜','渊','浮','归','忘','落','长','夜','微','烬','尘','墨','素','秋','璃','疏','挽','栖','扶','溯','澜'];
const CLASSIC_2 = ['舟','鹤','辞','衣','月','雪','川','陵','渊','烬','笙','棠','烟','城','歌','白','骨','尘','灯','寒','鸣','衡','羽','昭','遥','渡','影','音','书','寂'];
const PLACE_1 = ['雾','白','沉','旧','北','东','寒','青','孤','雨','潮','霜','镜','浮','归','赤','暮','南','长','云','风','石','松','芦','夜','铁','铜','灯','盐','苇'];
const PLACE_2 = ['港','川','城','渡','屿','岬','镇','原','墟','桥','塔','巷','亭','坪','谷','泽','陵','岭','湾','市','坡','寺','站','驿','院','洲','堂','里','台','堤'];
const SECT_1 = ['太','玄','青','寒','落','归','无','长','听','问','观','止','寂','照','折','扶','重','浮','沉','栖'];
const SECT_2 = ['虚','川','山','潮','雨','风','灯','剑','心','月','霜','雪','镜','音','石','舟','云','书','阁','庭'];
const SECT_3 = ['宗','派','阁','门','堂','宫','社','院','会','馆','司','局','观','斋','府'];

const WEST_GIVEN = [
  ['阿瑟','Arthur'],['朱利安','Julian'],['西奥多','Theodore'],['塞巴斯蒂安','Sebastian'],
  ['埃德加','Edgar'],['亨利','Henry'],['奥利弗','Oliver'],['维克托','Victor'],
  ['菲利普','Philip'],['丹尼尔','Daniel'],['卢卡斯','Lucas'],['加百列','Gabriel'],
  ['托马斯','Thomas'],['诺亚','Noah'],['康拉德','Conrad'],['费利克斯','Felix'],
  ['马库斯','Marcus'],['艾德蒙','Edmund'],['马丁','Martin'],['休伯特','Hubert'],
  ['克莱尔','Claire'],['海伦娜','Helena'],['玛格丽特','Margaret'],['艾琳','Irene'],
  ['薇奥拉','Viola'],['菲奥娜','Fiona'],['诺拉','Nora'],['希尔达','Hilda'],
  ['克拉拉','Clara'],['埃莉诺','Eleanor'],['西尔维娅','Sylvia'],['碧翠丝','Beatrice'],
  ['罗斯','Rose'],['索菲','Sophie'],['安娜贝尔','Annabelle'],['玛蒂尔达','Matilda'],
  ['卡米拉','Camilla'],['莉莲','Lillian'],['伊芙琳','Evelyn'],['玛丽','Marie'],
];
const WEST_SURNAME = [
  ['温特','Winter'],['福斯特','Foster'],['默多克','Murdoch'],['贝克','Baker'],
  ['格雷','Gray'],['霍尔','Hall'],['诺兰','Nolan'],['维斯','Weiss'],
  ['布兰德','Brand'],['贝尔','Bell'],['默瑟','Mercer'],['卡特','Carter'],
  ['哈特','Hart'],['凯勒','Keller'],['克莱恩','Klein'],['兰伯特','Lambert'],
  ['莫雷尔','Morel'],['洛克','Locke'],['斯特林','Sterling'],['芬奇','Finch'],
  ['韦斯特','West'],['伯克','Burke'],['雷诺兹','Reynolds'],['班尼特','Bennett'],
  ['斯通','Stone'],['克劳福德','Crawford'],['莫里森','Morrison'],['瓦伦丁','Valentine'],
  ['林登','Linden'],['阿什','Ash'],['克罗夫特','Croft'],['莫兰','Moran'],
  ['休斯','Hughes'],['鲍曼','Bowman'],['温斯洛','Winslow'],['奥尔德里奇','Aldrich'],
];

const WEST_PLACE_CURATED = [
  ['灰鸦港','Ravenport'],['布莱克伍德庄园','Blackwood Manor'],['白垩崖','Chalkcliff'],
  ['圣克莱尔街','St. Clair St.'],['洛林镇','Lorraine'],['冷杉谷','Cedarvale'],
  ['阿什福德','Ashford'],['圣玛丽修道院','St. Mary Abbey'],['维恩港','Vane Harbor'],
  ['橡树湾','Oakbay'],['格雷厄姆桥','Graham Bridge'],['玛德琳广场','Madeleine Sq.'],
  ['北岬灯塔','Northcape Light'],['温莎街','Windsor St.'],['银桦巷','Silver Birch Ln.'],
  ['克罗姆码头','Crome Wharf'],['圣裘德医院','St. Jude Hall'],['阿尔登堡','Alden Keep'],
  ['梅菲尔花园','Mayfair Garden'],['铁钟镇','Ironbell'],['卡尔顿车站','Carlton Station'],
  ['罗斯科庄园','Roscoe Estate'],['布莱顿岬','Brighton Cape'],['海德坡','Hyde Hill'],
];
const WEST_PLACE_PRE = [
  ['雾','Mist'],['灰','Grey'],['白','White'],['黑','Black'],['北','North'],['南','South'],
  ['旧','Old'],['寒','Frost'],['松','Pine'],['石','Stone'],['钟','Bell'],['鸦','Crow'],
  ['盐','Salt'],['红','Red'],['风','Wind'],['银','Silver'],['橡','Oak'],['灯','Lantern'],
];
const WEST_PLACE_SUF = [
  ['港','haven'],['湾','bay'],['镇','ton'],['谷','vale'],['岭','ridge'],['桥','bridge'],
  ['崖','cliff'],['岬','cape'],['堡','keep'],['渡口',' Ferry'],['原','moor'],['湖','mere'],
  ['庄园',' Manor'],['修道院',' Abbey'],['广场',' Sq.'],['街',' St.'],
];

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

export function generateNameEntries(category = 'modern', count = 12) {
  const seen = new Set();
  const out = [];
  let guard = 0;
  const push = (text, sub = '') => {
    if (!text || seen.has(text)) return;
    seen.add(text);
    out.push(sub ? { text, sub } : { text });
  };

  while (out.length < count && guard++ < count * 12) {
    if (category === 'modern') {
      const two = Math.random() < 0.55;
      push(two ? pick(SURNAMES) + pick(MODERN_1) : pick(SURNAMES) + pick(MODERN_2) + pick(MODERN_1));
    } else if (category === 'classic') {
      const two = Math.random() < 0.35;
      push(two ? pick(SURNAMES) + pick(CLASSIC_2) : pick(SURNAMES) + pick(CLASSIC_1) + pick(CLASSIC_2));
    } else if (category === 'place') {
      push(pick(PLACE_1) + pick(PLACE_2));
    } else if (category === 'sect') {
      push(pick(SECT_1) + pick(SECT_2) + pick(SECT_3));
    } else if (category === 'west') {
      const g = pick(WEST_GIVEN);
      const s = pick(WEST_SURNAME);
      push(`${g[0]}·${s[0]}`, `${g[1]} ${s[1]}`);
    } else if (category === 'west_place') {
      if (Math.random() < 0.52) {
        const c = pick(WEST_PLACE_CURATED);
        push(c[0], c[1]);
      } else {
        const p = pick(WEST_PLACE_PRE);
        const s = pick(WEST_PLACE_SUF);
        push(`${p[0]}${s[0]}`, `${p[1]}${s[1]}`);
      }
    }
  }
  return out;
}

export function generateChineseNames(category = 'modern', count = 12) {
  return generateNameEntries(category, count).map((it) => it.text);
}
