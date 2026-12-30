// Pure-JS Zero-Dependency EPUB 3 & Genuine OOXML .docx Builder for 墨笺 v2.0
// Fixes NEW-01 (multi-volume ordering), NEW-14 (XML 1.0 control-char sanitization + image cover text overlay),
// and upgrades EPUB 3 with dedicated volume title pages, 2-level nested TOC & centered scene dividers.
import { buildEpubCoverSvg, resolveBookCover } from './covers.js';

const CRC_TABLE = new Uint32Array(256);
(() => {
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    CRC_TABLE[i] = c >>> 0;
  }
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function u16(v) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v & 0xffff, true);
  return b;
}

function u32(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function concatBytes(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function buildZip(files) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const crc = crc32(data);
    const size = data.length;

    const localHeader = concatBytes([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0),
      u16(0), u16(0), u32(crc), u32(size), u32(size),
      u16(nameBytes.length), u16(0), nameBytes,
    ]);
    locals.push(localHeader, data);

    const centralHeader = concatBytes([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0),
      u16(0), u16(0), u32(crc), u32(size), u32(size),
      u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0),
      u32(0), u32(offset), nameBytes,
    ]);
    centrals.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralBytes = concatBytes(centrals);
  const endRecord = concatBytes([
    u32(0x06054b50), u16(0), u16(0),
    u16(files.length), u16(files.length),
    u32(centralBytes.length), u32(offset), u16(0),
  ]);

  return concatBytes([...locals, centralBytes, endRecord]);
}

// Strip XML 1.0 illegal control characters so Word/WPS/Apple Books NEVER report corrupt XML!
function xmlEsc(s) {
  return String(s ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const SCENE_BREAK_RE = /^[-—=*◇·※~～]{3,}$/;

function textToParas(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/\n+/)
    .map((l) => l.replace(/^[\s　\u2003]+|[\s　\u2003]+$/g, ''))
    .filter(Boolean)
    .map((l) => (SCENE_BREAK_RE.test(l)
      ? `<p class="scene-break">✦　✦　✦</p>`
      : `<p>${xmlEsc(l)}</p>`))
    .join('\n');
}

// Guarantee strict Volume order -> Chapter order even if caller passed unsorted chapters
function orderChaptersByVolumes(chapters, volumes) {
  if (!Array.isArray(chapters) || chapters.length <= 1) return chapters || [];
  if (!Array.isArray(volumes) || volumes.length === 0) return chapters;
  const sortedVols = [...volumes].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const rank = new Map();
  sortedVols.forEach((v, idx) => rank.set(v.id, idx));
  return [...chapters].sort((a, b) => {
    const ra = a.volumeId && rank.has(a.volumeId) ? rank.get(a.volumeId) : Number.MAX_SAFE_INTEGER;
    const rb = b.volumeId && rank.has(b.volumeId) ? rank.get(b.volumeId) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    const oa = a.order ?? Number.MAX_SAFE_INTEGER;
    const ob = b.order ?? Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    return (a.createdAt ?? 0) - (b.createdAt ?? 0);
  });
}

export const PLATFORM_PRESETS = {
  general: { label: '通用排版', indent: true, blankLine: true, sep: '————' },
  qidian:  { label: '起点规范', indent: true, blankLine: false, sep: '　　***' },
  jinjiang:{ label: '晋江规范', indent: true, blankLine: true, sep: '　　◇◇◇' },
  fanqie:  { label: '番茄快读', indent: false, blankLine: true, sep: '---' },
  zhihu:   { label: '知乎盐选', indent: false, blankLine: true, sep: '—' },
};

export function formatForPlatform(text, presetId = 'general') {
  const p = PLATFORM_PRESETS[presetId] || PLATFORM_PRESETS.general;
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/^[\s　]+|[\s　]+$/g, ''))
    .filter(Boolean)
    .map((l) => {
      if (/^[-—=*◇·]{2,}$/.test(l)) return p.sep;
      return p.indent ? `　　${l}` : l;
    });
  return lines.join(p.blankLine ? '\n\n' : '\n');
}

function dataUrlToBytes(dataUrl) {
  const b64 = String(dataUrl || '').split(',')[1] || '';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function buildEpubBytes(book, chapters, opts = {}) {
  const bookId = `urn:uuid:${book.id || 'mojian-book'}`;
  const title = book.title || '未命名作品';
  const author = (opts.author || book.author || '佚名').trim();
  const vols = Array.isArray(opts.volumes) ? opts.volumes : [];
  const volMap = new Map(vols.map((v) => [v.id, v.title]));
  const ordered = orderChaptersByVolumes(chapters, vols);
  const list = ordered.length ? ordered : [{ title: '正文', content: '' }];

  const cv = resolveBookCover(book, 0);
  const imgMatch = typeof cv.image === 'string' ? cv.image.match(/^data:(image\/(?:jpeg|png|webp));base64,/i) : null;
  const hasImg = Boolean(imgMatch);
  const rawImgMediaType = hasImg ? imgMatch[1].toLowerCase() : 'image/svg+xml';
  const rawImgHref = {
    'image/jpeg': 'cover.jpg',
    'image/png': 'cover.png',
    'image/webp': 'cover.webp',
    'image/svg+xml': 'cover.svg',
  }[rawImgMediaType];
  const hasOverlaySvg = hasImg && !cv.hideOverlayText;

  const files = [
    { name: 'mimetype', data: 'application/epub+zip' },
    {
      name: 'META-INF/container.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
    {
      name: 'OEBPS/style.css',
      data: `body { font-family: serif; line-height: 1.88; color: #111; margin: 1em; }
h1 { font-size: 1.4em; margin: 0.8em 0 1em; border-bottom: 1px solid #999; padding-bottom: 0.35em; }
.vol-page { text-align: center; padding-top: 32%; }
.vol-page h2 { font-size: 1.5em; letter-spacing: 0.16em; font-weight: 700; margin: 0 0 0.6em; }
.vol-page p { text-indent: 0; color: #666; font-size: 0.9em; letter-spacing: 0.08em; }
p { text-indent: 2em; margin: 0.55em 0; }
p.scene-break { text-indent: 0; text-align: center; color: #777; margin: 1.4em 0; letter-spacing: 0.25em; }
.cover { margin: 0; padding: 0; text-align: center; }
.cover img { max-width: 100%; height: auto; }`,
    },
  ];

  const manifestItems = [
    `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="css" href="style.css" media-type="text/css"/>`,
  ];

  if (hasImg) {
    files.push({ name: `OEBPS/${rawImgHref}`, data: dataUrlToBytes(cv.image) });
    manifestItems.push(`<item id="cover-img" href="${rawImgHref}" media-type="${rawImgMediaType}" properties="cover-image"/>`);
    if (hasOverlaySvg) {
      files.push({ name: 'OEBPS/cover-overlay.svg', data: buildEpubCoverSvg(book, author, { imageHref: rawImgHref }) });
      manifestItems.push(`<item id="cover-overlay" href="cover-overlay.svg" media-type="image/svg+xml"/>`);
    }
  } else {
    files.push({ name: 'OEBPS/cover.svg', data: buildEpubCoverSvg(book, author) });
    manifestItems.push(`<item id="cover-img" href="cover.svg" media-type="image/svg+xml" properties="cover-image"/>`);
  }

  const coverDisplayHref = hasOverlaySvg ? 'cover-overlay.svg' : rawImgHref;
  files.push({
    name: 'OEBPS/cover.xhtml',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>封面</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body class="cover"><img src="${coverDisplayHref}" alt="${xmlEsc(title)}"/></body>
</html>`,
  });
  manifestItems.push(`<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>`);

  const spineItems = [`<itemref idref="cover"/>`];

  // Group chapters by volume so EPUB 3 gets dedicated Volume Title Pages & 2-level nested TOC!
  const groups = [];
  for (const ch of list) {
    const vid = ch.volumeId && volMap.has(ch.volumeId) ? ch.volumeId : '';
    const vTitle = vid ? volMap.get(vid) : '';
    const last = groups[groups.length - 1];
    if (last && last.vid === vid) {
      last.chapters.push(ch);
    } else {
      groups.push({ vid, vTitle, chapters: [ch] });
    }
  }

  const navPoints = [];
  const navLis = [];
  let playOrder = 1;
  let chCounter = 0;
  let volCounter = 0;

  for (const grp of groups) {
    const childNavPoints = [];
    const childNavLis = [];
    let volHref = '';
    if (grp.vTitle) {
      volCounter++;
      const vId = `vol${volCounter}`;
      volHref = `${vId}.xhtml`;
      manifestItems.push(`<item id="${vId}" href="${volHref}" media-type="application/xhtml+xml"/>`);
      spineItems.push(`<itemref idref="${vId}"/>`);
      files.push({
        name: `OEBPS/${volHref}`,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>${xmlEsc(grp.vTitle)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body class="vol-page"><h2>${xmlEsc(grp.vTitle)}</h2><p>共 ${grp.chapters.length} 章</p></body>
</html>`,
      });
    }

    const volPlayOrder = grp.vTitle ? playOrder++ : 0;

    for (const ch of grp.chapters) {
      chCounter++;
      const id = `ch${chCounter}`;
      const href = `${id}.xhtml`;
      const chTitle = ch.title || `第${chCounter}章`;
      manifestItems.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
      spineItems.push(`<itemref idref="${id}"/>`);

      const np = `<navPoint id="np_${id}" playOrder="${playOrder++}">
      <navLabel><text>${xmlEsc(chTitle)}</text></navLabel>
      <content src="${href}"/>
    </navPoint>`;
      const li = `<li><a href="${href}">${xmlEsc(chTitle)}</a></li>`;
      if (grp.vTitle) {
        childNavPoints.push(np);
        childNavLis.push(li);
      } else {
        navPoints.push(np);
        navLis.push(li);
      }

      files.push({
        name: `OEBPS/${href}`,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head>
  <title>${xmlEsc(chTitle)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <h1>${xmlEsc(chTitle)}</h1>
  ${textToParas(ch.content)}
</body>
</html>`,
      });
    }

    if (grp.vTitle) {
      navPoints.push(`<navPoint id="np_vol${volCounter}" playOrder="${volPlayOrder}">
      <navLabel><text>${xmlEsc(grp.vTitle)}</text></navLabel>
      <content src="${volHref}"/>
      ${childNavPoints.join('\n      ')}
    </navPoint>`);
      navLis.push(`<li><a href="${volHref}">${xmlEsc(grp.vTitle)}</a><ol>${childNavLis.join('\n')}</ol></li>`);
    }
  }

  files.push({
    name: 'OEBPS/nav.xhtml',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head><title>目录</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body><nav epub:type="toc"><h1>目录</h1><ol>${navLis.join('\n')}</ol></nav></body>
</html>`,
  });

  files.push({
    name: 'OEBPS/toc.ncx',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${xmlEsc(bookId)}"/></head>
  <docTitle><text>${xmlEsc(title)}</text></docTitle>
  <navMap>${navPoints.join('\n')}</navMap>
</ncx>`,
  });

  files.push({
    name: 'OEBPS/content.opf',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">${xmlEsc(bookId)}</dc:identifier>
    <dc:title>${xmlEsc(title)}</dc:title>
    <dc:language>zh-CN</dc:language>
    <dc:creator>${xmlEsc(author)}</dc:creator>
    <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
  </metadata>
  <manifest>${manifestItems.join('\n')}</manifest>
  <spine toc="ncx">${spineItems.join('\n')}</spine>
</package>`,
  });

  return buildZip(files);
}

// GENUINE OOXML .docx builder (opens natively in Microsoft Word / WPS / Google Docs with ZERO warnings!)
export function buildDocxBytes(book, chapters, opts = {}) {
  const title = book.title || '未命名作品';
  const author = (opts.author || book.author || '佚名').trim();
  const vols = Array.isArray(opts.volumes) ? opts.volumes : [];
  const volMap = new Map(vols.map((v) => [v.id, v.title]));
  const fontKey = String(opts.fontFamily || 'serif');
  const eastAsiaFont = fontKey === 'kai' ? 'KaiTi' : (fontKey === 'sans' ? 'Microsoft YaHei' : 'SimSun');
  const asciiFont = fontKey === 'sans' ? 'Segoe UI' : 'Georgia';
  const rFontsXml = `<w:rFonts w:ascii="${asciiFont}" w:hAnsi="${asciiFont}" w:eastAsia="${eastAsiaFont}"/>`;
  const ordered = orderChaptersByVolumes(chapters, vols);
  const list = ordered.length ? ordered : [{ title: '正文', content: '' }];

  const pXml = (text, style = '') => {
    const pPr = style === 'Title'
      ? `<w:pPr><w:pStyle w:val="Title"/><w:jc w:val="center"/><w:spacing w:before="1200" w:after="280"/></w:pPr>`
      : style === 'Volume'
        ? `<w:pPr><w:pStyle w:val="Volume"/><w:jc w:val="center"/><w:spacing w:before="1600" w:after="480"/></w:pPr>`
        : style === 'Heading1'
          ? `<w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:before="280" w:after="160"/></w:pPr>`
          : style === 'SceneBreak'
            ? `<w:pPr><w:jc w:val="center"/><w:spacing w:before="200" w:after="200"/></w:pPr>`
            : `<w:pPr><w:ind w:firstLineChars="200" w:firstLine="480"/><w:spacing w:after="110" w:line="390" w:lineRule="auto"/></w:pPr>`;
    const rPr = style === 'Title'
      ? `<w:rPr>${rFontsXml}<w:b/><w:sz w:val="48"/><w:szCs w:val="48"/></w:rPr>`
      : style === 'Volume'
        ? `<w:rPr>${rFontsXml}<w:b/><w:sz w:val="38"/><w:szCs w:val="38"/></w:rPr>`
        : style === 'Heading1'
          ? `<w:rPr>${rFontsXml}<w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>`
          : style === 'SceneBreak'
            ? `<w:rPr>${rFontsXml}<w:color w:val="777777"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>`
            : `<w:rPr>${rFontsXml}<w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>`;
    return `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r></w:p>`;
  };

  const bodyParts = [pXml(title, 'Title')];
  if (author) {
    bodyParts.push(`<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="200"/></w:pPr><w:r><w:rPr>${rFontsXml}<w:color w:val="333333"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve">${xmlEsc(author)}</w:t></w:r></w:p>`);
  }
  if (book.subtitle) {
    bodyParts.push(`<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="360"/></w:pPr><w:r><w:rPr>${rFontsXml}<w:color w:val="555555"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr><w:t xml:space="preserve">${xmlEsc(book.subtitle)}</w:t></w:r></w:p>`);
  }

  let prevVolId = null;
  list.forEach((ch, idx) => {
    const volTitle = ch.volumeId && volMap.has(ch.volumeId) ? volMap.get(ch.volumeId) : '';
    if (volTitle && ch.volumeId !== prevVolId) {
      bodyParts.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
      bodyParts.push(pXml(volTitle, 'Volume'));
      bodyParts.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
    } else if (idx > 0) {
      bodyParts.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
    }
    prevVolId = ch.volumeId || prevVolId;
    bodyParts.push(pXml(ch.title || `第${idx + 1}章`, 'Heading1'));
    const paras = String(ch.content ?? '')
      .replace(/\r\n?/g, '\n')
      .split(/\n+/)
      .map((l) => l.replace(/^[\s　\u2003]+|[\s　\u2003]+$/g, ''))
      .filter(Boolean);
    for (const para of paras) {
      if (SCENE_BREAK_RE.test(para)) bodyParts.push(pXml('✦　✦　✦', 'SceneBreak'));
      else bodyParts.push(pXml(para));
    }
  });

  const files = [
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`,
    },
    {
      name: 'word/_rels/document.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    {
      name: 'word/styles.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr>${rFontsXml}</w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr>${rFontsXml}<w:b/><w:sz w:val="48"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Volume"><w:name w:val="Volume"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr>${rFontsXml}<w:b/><w:sz w:val="38"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr>${rFontsXml}<w:b/><w:sz w:val="32"/></w:rPr></w:style>
</w:styles>`,
    },
    {
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>${xmlEsc(title)}</dc:title>
  <dc:creator>${xmlEsc(author)}</dc:creator>
</cp:coreProperties>`,
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyParts.join('\n    ')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`,
    },
  ];

  return buildZip(files);
}

// Legacy HTML-in-DOC kept for compatibility
export function buildWordDocHtml(book, chapters) {
  const title = xmlEsc(book.title || '未命名作品');
  const sub = book.subtitle ? `<p style="text-indent:0;color:#555;">${xmlEsc(book.subtitle)}</p>` : '';
  const body = chapters.map((ch) => `
    <div style="page-break-before:always;"></div>
    <h2 style="font-size:16pt;font-weight:bold;border-bottom:1px solid #999;padding-bottom:4pt;">${xmlEsc(ch.title || '无题')}</h2>
    ${textToParas(ch.content)}
  `).join('\n');

  return `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word">
<head>
  <meta charset="UTF-8"/>
  <title>${title}</title>
  <style>
    body { font-family: "Microsoft YaHei", "SimSun", serif; font-size: 12pt; line-height: 1.8; color: #000; }
    p { text-indent: 2em; margin: 6pt 0; }
  </style>
</head>
<body>
  <h1 style="font-size:22pt;text-align:center;">${title}</h1>
  ${sub}
  ${body}
</body>
</html>`;
}
