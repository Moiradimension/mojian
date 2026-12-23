// Pure-JS Zero-Dependency EPUB 3/2 Builder & Word-compatible .doc Exporter for 墨笺 MR-001
// Produces valid stored (method 0) ZIP archive readable by Legado (阅读), Kindle, Apple Books, Calibre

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

// Minimal uncompressed ZIP (STORE) writer — 100% spec compliant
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

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function textToParas(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => `<p>${xmlEsc(l)}</p>`)
    .join('\n');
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

function buildCoverSvg(title, author) {
  const t = xmlEsc(String(title || '未命名作品').slice(0, 16));
  const a = xmlEsc(String(author || '墨笺').slice(0, 20));
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 1200" width="800" height="1200">
  <rect width="800" height="1200" fill="#F3EFE5"/>
  <rect x="44" y="44" width="712" height="1112" fill="none" stroke="#090909" stroke-width="3"/>
  <line x1="96" y1="210" x2="704" y2="210" stroke="#090909" stroke-width="2"/>
  <line x1="96" y1="980" x2="704" y2="980" stroke="#090909" stroke-width="1.5"/>
  <circle cx="400" cy="430" r="110" fill="none" stroke="#090909" stroke-width="2"/>
  <rect x="355" y="385" width="90" height="90" fill="none" stroke="#090909" stroke-width="2"/>
  <circle cx="400" cy="320" r="10" fill="#C9283E"/>
  <text x="400" y="680" text-anchor="middle" font-family="serif" font-size="62" font-weight="700" fill="#090909">${t}</text>
  <text x="400" y="1055" text-anchor="middle" font-family="sans-serif" font-size="28" letter-spacing="4" fill="#333330">${a}</text>
</svg>`;
}

export function buildEpubBytes(book, chapters, opts = {}) {
  const bookId = `urn:uuid:${book.id || 'mojian-book'}`;
  const title = book.title || '未命名作品';
  const author = (opts.author || book.author || '佚名').trim();
  const vols = Array.isArray(opts.volumes) ? opts.volumes : [];
  const volMap = new Map(vols.map((v) => [v.id, v.title]));
  const list = chapters.length ? chapters : [{ title: '正文', content: '' }];

  const files = [
    // EPUB spec requires mimetype to be FIRST and UNCOMPRESSED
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
h2.vol { font-size: 1.25em; margin-top: 3em; text-align: center; letter-spacing: 0.12em; }
p { text-indent: 2em; margin: 0.55em 0; }
.cover { margin: 0; padding: 0; text-align: center; }
.cover img { max-width: 100%; height: auto; }`,
    },
    { name: 'OEBPS/cover.svg', data: buildCoverSvg(title, author) },
    {
      name: 'OEBPS/cover.xhtml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>封面</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body class="cover"><img src="cover.svg" alt="${xmlEsc(title)}"/></body>
</html>`,
    },
  ];

  const manifestItems = [
    `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="css" href="style.css" media-type="text/css"/>`,
    `<item id="cover-img" href="cover.svg" media-type="image/svg+xml" properties="cover-image"/>`,
    `<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>`,
  ];
  const spineItems = [`<itemref idref="cover"/>`];
  const navPoints = [];
  const navLis = [];

  let prevVolId = null;
  let playOrder = 1;
  list.forEach((ch, idx) => {
    const id = `ch${idx + 1}`;
    const href = `${id}.xhtml`;
    const volTitle = ch.volumeId && volMap.has(ch.volumeId) ? volMap.get(ch.volumeId) : '';
    const volBanner = (volTitle && ch.volumeId !== prevVolId)
      ? `<h2 class="vol">${xmlEsc(volTitle)}</h2>` : '';
    prevVolId = ch.volumeId || prevVolId;
    const chTitle = ch.title || `第${idx + 1}章`;

    manifestItems.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`<itemref idref="${id}"/>`);
    navPoints.push(`<navPoint id="np${idx + 1}" playOrder="${playOrder++}">
      <navLabel><text>${xmlEsc(chTitle)}</text></navLabel>
      <content src="${href}"/>
    </navPoint>`);
    navLis.push(`<li><a href="${href}">${xmlEsc(chTitle)}</a></li>`);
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
  ${volBanner}
  <h1>${xmlEsc(chTitle)}</h1>
  ${textToParas(ch.content)}
</body>
</html>`,
    });
  });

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
  const list = chapters.length ? chapters : [{ title: '正文', content: '' }];

  const pXml = (text, style = '') => {
    const pPr = style === 'Title'
      ? `<w:pPr><w:pStyle w:val="Title"/><w:jc w:val="center"/><w:spacing w:before="1200" w:after="280"/></w:pPr>`
      : style === 'Volume'
        ? `<w:pPr><w:pStyle w:val="Volume"/><w:jc w:val="center"/><w:spacing w:before="1600" w:after="480"/></w:pPr>`
        : style === 'Heading1'
          ? `<w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:before="280" w:after="160"/></w:pPr>`
          : `<w:pPr><w:ind w:firstLineChars="200" w:firstLine="480"/><w:spacing w:after="110" w:line="390" w:lineRule="auto"/></w:pPr>`;
    const rPr = style === 'Title'
      ? `<w:rPr>${rFontsXml}<w:b/><w:sz w:val="48"/><w:szCs w:val="48"/></w:rPr>`
      : style === 'Volume'
        ? `<w:rPr>${rFontsXml}<w:b/><w:sz w:val="38"/><w:szCs w:val="38"/></w:rPr>`
        : style === 'Heading1'
          ? `<w:rPr>${rFontsXml}<w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>`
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
      .map((l) => l.replace(/^[\s　]+|[\s　]+$/g, ''))
      .filter(Boolean);
    for (const para of paras) bodyParts.push(pXml(para));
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
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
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
