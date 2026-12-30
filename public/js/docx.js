// Zero-dependency .DOCX & .DOC text extractor for 墨笺 MR-001
// Supports:
//  - .docx (OOXML ZIP + DeflateRaw via native DecompressionStream + WordprocessingML)
//  - .doc (HTML-based Word .doc incl. 墨笺 exports, RTF-based .doc, and binary OLE2 CFBF Word 97-2003 UTF-16LE Piece Table)

function readU16(dv, off) { return dv.getUint16(off, true); }
function readU32(dv, off) { return dv.getUint32(off, true); }
function readI16(dv, off) { return dv.getInt16(off, true); }

function decodeEntities(str) {
  return str
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (raw, hex, decimal) => {
      const code = hex ? parseInt(hex, 16) : parseInt(decimal, 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : raw;
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function normalizeText(raw) {
  return String(raw || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeSmartText(bytes) {
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const head = utf8.slice(0, 600).toLowerCase();
  const wantsGb = /charset\s*=\s*["']?(gbk|gb2312|gb18030)/.test(head);
  let bad = 0;
  for (let i = 0; i < Math.min(utf8.length, 4000); i++) {
    if (utf8.charCodeAt(i) === 0xfffd) bad++;
  }
  if (wantsGb || (utf8.length > 0 && bad / Math.min(utf8.length, 4000) > 0.015)) {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(bytes);
    } catch { /* fall back to utf8 */ }
  }
  return utf8;
}

// ---------------------------------------------------------------------------
// 1. WordprocessingML (word/document.xml) parser — works in Browser & Node
// ---------------------------------------------------------------------------
function parseWordXmlText(xml) {
  const paras = [];
  let cur = '';
  let inText = false;
  let delDepth = 0;
  let moveFromDepth = 0;
  let instrDepth = 0;

  const tokenRe = /<[^>]+>|[^<]+/g;
  let m;
  while ((m = tokenRe.exec(xml)) !== null) {
    const tok = m[0];
    if (tok[0] !== '<') {
      if (inText && moveFromDepth === 0 && delDepth === 0 && instrDepth === 0) {
        cur += decodeEntities(tok);
      }
      continue;
    }

    // Parse tag name cleanly (strip namespace prefix like w:)
    const isClose = tok.startsWith('</');
    const selfClose = tok.endsWith('/>');
    const nameMatch = tok.match(/^<\/?(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_-]+)/);
    if (!nameMatch) continue;
    const tag = nameMatch[1];

    if (tag === 'moveFrom') {
      if (isClose) moveFromDepth = Math.max(0, moveFromDepth - 1);
      else if (!selfClose) moveFromDepth++;
      continue;
    }
    if (moveFromDepth) continue;

    if (tag === 'del' || tag === 'delText') {
      if (isClose) delDepth = Math.max(0, delDepth - 1);
      else if (!selfClose) delDepth++;
    } else if (tag === 'instrText') {
      if (isClose) instrDepth = Math.max(0, instrDepth - 1);
      else if (!selfClose) instrDepth++;
    } else if (tag === 't') {
      if (isClose) inText = false;
      else if (!selfClose) inText = true;
    } else if (tag === 'tab' && delDepth === 0 && instrDepth === 0) {
      cur += '\t';
    } else if ((tag === 'br' || tag === 'cr') && delDepth === 0 && instrDepth === 0) {
      cur += '\n';
    } else if (tag === 'p' && isClose) {
      const cleaned = cur.replace(/[ \t]+$/g, '');
      if (cleaned.trim().length > 0) paras.push(cleaned);
      cur = '';
    }
  }
  if (cur.trim().length > 0) paras.push(cur.replace(/[ \t]+$/g, ''));
  return normalizeText(paras.join('\n\n'));
}

// ---------------------------------------------------------------------------
// 2. Minimal ZIP reader + native DecompressionStream('deflate-raw')
// ---------------------------------------------------------------------------
async function inflateRaw(compressed) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前环境不支持解压 .docx，请升级浏览器 / WebView 或导入 .txt');
  }
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 50 * 1024 * 1024) {
        await reader.cancel().catch(() => {});
        throw new Error('.docx 正文解压后超过 50 MB，已停止解压');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function extractDocxText(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory (0x06054b50)
  const minOff = Math.max(0, bytes.length - 65558);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= minOff; i--) {
    if (readU32(dv, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('无效的 .docx 文件（找不到 ZIP 目录）');

  const totalEntries = readU16(dv, eocd + 10);
  const cdOffset = readU32(dv, eocd + 16);
  const dec = new TextDecoder('utf-8');

  let pos = cdOffset;
  let target = null;
  for (let i = 0; i < totalEntries && pos + 46 <= bytes.length; i++) {
    if (readU32(dv, pos) !== 0x02014b50) break;
    const method = readU16(dv, pos + 10);
    const compSize = readU32(dv, pos + 20);
    const nameLen = readU16(dv, pos + 28);
    const extraLen = readU16(dv, pos + 30);
    const commentLen = readU16(dv, pos + 32);
    const localOff = readU32(dv, pos + 42);
    const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen)).replace(/\\/g, '/').toLowerCase();
    if (name === 'word/document.xml') {
      target = { method, compSize, localOff };
      break;
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (!target) throw new Error('未在 .docx 中找到正文 (word/document.xml)');
  if (target.localOff + 30 > bytes.length || readU32(dv, target.localOff) !== 0x04034b50) {
    throw new Error('.docx 内部文件头损坏');
  }
  const lNameLen = readU16(dv, target.localOff + 26);
  const lExtraLen = readU16(dv, target.localOff + 28);
  const dataStart = target.localOff + 30 + lNameLen + lExtraLen;
  const dataEnd = dataStart + target.compSize;
  if (dataStart < 0 || target.compSize < 0 || dataEnd > bytes.length || dataEnd > cdOffset) {
    throw new Error('.docx 正文数据损坏或已截断（ZIP 条目越界）');
  }
  const compData = bytes.subarray(dataStart, dataEnd);

  let xmlBytes;
  if (target.method === 0) xmlBytes = compData;
  else if (target.method === 8) xmlBytes = await inflateRaw(compData);
  else throw new Error(`暂不支持的 .docx 压缩方式 (${target.method})`);

  const xml = dec.decode(xmlBytes);
  return parseWordXmlText(xml);
}

// ---------------------------------------------------------------------------
// 3. HTML-based .doc parser (matches Word "Save as HTML .doc" & 墨笺 export)
// ---------------------------------------------------------------------------
function extractHtmlDocText(html) {
  let s = String(html || '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(head|style|script|xml|title)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n\n');
  s = s.replace(/<\/(td|th)>/gi, '\t');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return normalizeText(s.replace(/\u00a0/g, ' '));
}

// ---------------------------------------------------------------------------
// 4. RTF-based .doc parser (handles \uN?, \'xx GB18030, \par, skips metadata)
// ---------------------------------------------------------------------------
function extractRtfText(bytes) {
  const ascii = new TextDecoder('latin1').decode(bytes);
  let gbDec;
  try { gbDec = new TextDecoder('gb18030', { fatal: false }); } catch { gbDec = new TextDecoder('utf-8', { fatal: false }); }
  const skipGroups = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'generator', 'theme', '*']);
  const stack = []; // { skip, uc }
  let skip = false;
  let uc = 1;
  let out = '';
  let hexBuf = [];

  const flushHex = () => {
    if (!hexBuf.length) return;
    if (!skip) out += gbDec.decode(new Uint8Array(hexBuf));
    hexBuf = [];
  };

  for (let i = 0; i < ascii.length; i++) {
    const ch = ascii[i];
    if (ch === '{') {
      flushHex();
      stack.push({ skip, uc });
    } else if (ch === '}') {
      flushHex();
      const prev = stack.pop();
      if (prev) { skip = prev.skip; uc = prev.uc; }
    } else if (ch === '\\') {
      const next = ascii[i + 1];
      if (next === '\\' || next === '{' || next === '}') {
        flushHex();
        if (!skip) out += next;
        i++;
      } else if (next === "'") {
        const hx = ascii.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hx)) {
          hexBuf.push(parseInt(hx, 16));
          i += 3;
        }
      } else if (next === '*') {
        flushHex();
        skip = true;
        i++;
      } else {
        flushHex();
        const m = ascii.slice(i + 1).match(/^([a-zA-Z]+)(-?\d+)? ?/);
        if (m) {
          const word = m[1];
          const num = m[2] !== undefined ? parseInt(m[2], 10) : null;
          i += m[0].length;
          if (skipGroups.has(word)) skip = true;
          else if (word === 'uc' && num !== null) uc = Math.max(0, num);
          else if (word === 'par' || word === 'line') { if (!skip) out += '\n'; }
          else if (word === 'tab') { if (!skip) out += '\t'; }
          else if (word === 'u' && num !== null) {
            if (!skip) {
              const code = num < 0 ? num + 65536 : num;
              out += String.fromCharCode(code);
            }
            // Skip uc fallback chars
            let skipLeft = uc;
            while (skipLeft > 0 && i + 1 < ascii.length) {
              if (ascii[i + 1] === '\\' && ascii[i + 2] === "'") i += 4;
              else i += 1;
              skipLeft--;
            }
          }
        }
      }
    } else if (ch !== '\r' && ch !== '\n') {
      flushHex();
      if (!skip) out += ch;
    }
  }
  flushHex();
  return normalizeText(out);
}

// ---------------------------------------------------------------------------
// 5. Legacy Binary OLE2 CFBF Word 97-2003 .doc parser (UTF-16LE Piece Table)
// ---------------------------------------------------------------------------
function readCfbfStreams(bytes) {
  if (bytes.length < 512) throw new Error('.doc 文件头已截断');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sectorShift = readU16(dv, 0x1e);
  const miniSectorShift = readU16(dv, 0x20);
  if (sectorShift !== 9 && sectorShift !== 12) throw new Error('.doc 扇区大小无效 (sectorShift)');
  if (miniSectorShift < 4 || miniSectorShift > sectorShift) throw new Error('.doc 迷你扇区大小无效 (miniSectorShift)');
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const maxChain = Math.floor(bytes.length / sectorSize) + 1024;
  const firstDirSector = readU32(dv, 0x30);
  const miniCutoff = readU32(dv, 0x38);
  const firstMiniFatSector = readU32(dv, 0x3c);
  const numMiniFatSectors = readU32(dv, 0x40);
  const firstDifatSector = readU32(dv, 0x44);
  const numDifatSectors = readU32(dv, 0x48);

  const ENDOFCHAIN = 0xfffffffe;
  const FREESECT = 0xffffffff;

  const sectorOffset = (sec) => (sec + 1) * sectorSize;
  const readSector = (sec) => {
    const off = sectorOffset(sec);
    return bytes.subarray(off, Math.min(bytes.length, off + sectorSize));
  };

  const maxSectorIdx = Math.floor(bytes.length / sectorSize) - 1;
  // Build DIFAT -> FAT sector list
  const fatSectors = new Set();
  for (let i = 0; i < 109; i++) {
    const s = readU32(dv, 0x4c + i * 4);
    if (s < maxSectorIdx) fatSectors.add(s);
  }
  let difatSec = firstDifatSector;
  const seenDifat = new Set();
  const maxDifat = Math.min(numDifatSectors, maxSectorIdx, 4096);
  while (difatSec < maxSectorIdx && seenDifat.size < maxDifat) {
    if (seenDifat.has(difatSec)) throw new Error('.doc DIFAT 扇区链循环');
    seenDifat.add(difatSec);
    const buf = readSector(difatSec);
    if (buf.length < sectorSize) break;
    const ddv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const per = sectorSize / 4 - 1;
    for (let i = 0; i < per; i++) {
      const s = readU32(ddv, i * 4);
      if (s < maxSectorIdx) fatSectors.add(s);
    }
    difatSec = readU32(ddv, per * 4);
  }

  const fat = [];
  for (const fs of fatSectors) {
    const buf = readSector(fs);
    const fdv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let i = 0; i + 4 <= buf.length && fat.length < maxSectorIdx; i += 4) fat.push(readU32(fdv, i));
    if (fat.length >= maxSectorIdx) break;
  }

  const readChain = (startSec, maxLen = Infinity) => {
    const chunks = [];
    let sec = startSec;
    let total = 0;
    const visited = new Set();
    while (sec < fat.length && total < maxLen) {
      if (visited.has(sec) || visited.size >= maxChain) throw new Error('.doc FAT 扇区链循环或过长');
      visited.add(sec);
      const buf = readSector(sec);
      chunks.push(buf);
      total += buf.length;
      if (total >= maxLen) break;
      sec = fat[sec];
    }
    const out = new Uint8Array(Math.min(total, maxLen));
    let off = 0;
    for (const c of chunks) {
      const take = Math.min(c.length, out.length - off);
      out.set(c.subarray(0, take), off);
      off += take;
      if (off >= out.length) break;
    }
    return out;
  };

  // Directory entries
  const dirBytes = readChain(firstDirSector);
  const dirs = [];
  const u16dec = new TextDecoder('utf-16le');
  for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
    const ddv = new DataView(dirBytes.buffer, dirBytes.byteOffset + off, 128);
    const nameBytesLen = readU16(ddv, 64);
    if (nameBytesLen < 2 || nameBytesLen > 64) continue;
    const name = u16dec.decode(dirBytes.subarray(off, off + nameBytesLen - 2));
    const type = dirBytes[off + 66];
    const startSec = readU32(ddv, 116);
    const size = readU32(ddv, 120);
    if (type !== 0) dirs.push({ name, type, startSec, size });
  }

  // MiniFAT + Root miniStream (for small streams < miniCutoff)
  let miniFat = [];
  let miniStream = new Uint8Array(0);
  const root = dirs.find((d) => d.type === 5);
  if (root && root.size > 0 && firstMiniFatSector !== ENDOFCHAIN && firstMiniFatSector !== FREESECT) {
    miniStream = readChain(root.startSec, root.size);
    const mfBytes = readChain(firstMiniFatSector, numMiniFatSectors * sectorSize);
    const mfdv = new DataView(mfBytes.buffer, mfBytes.byteOffset, mfBytes.byteLength);
    for (let i = 0; i + 4 <= mfBytes.length; i += 4) miniFat.push(readU32(mfdv, i));
  }

  const getStream = (entry) => {
    if (!entry) return null;
    if (entry.size < miniCutoff && entry.type !== 5 && miniFat.length && miniStream.length) {
      if (entry.size > miniStream.length) throw new Error('.doc 迷你流长度越界');
      const out = new Uint8Array(entry.size);
      let sec = entry.startSec;
      let off = 0;
      const visited = new Set();
      while (sec < miniFat.length && off < entry.size) {
        if (visited.has(sec) || visited.size >= maxChain) throw new Error('.doc miniFAT 扇区链循环或过长');
        visited.add(sec);
        const mOff = sec * miniSectorSize;
        const take = Math.min(miniSectorSize, entry.size - off, miniStream.length - mOff);
        if (take <= 0) break;
        out.set(miniStream.subarray(mOff, mOff + take), off);
        off += take;
        sec = miniFat[sec];
      }
      return out;
    }
    return readChain(entry.startSec, entry.size);
  };

  const streams = new Map();
  // Only materialize the streams the Word reader consumes.
  for (const d of dirs) {
    if (d.type === 2 && ['WordDocument', '0Table', '1Table'].includes(d.name) && !streams.has(d.name)) {
      streams.set(d.name, getStream(d));
    }
  }
  return streams;
}

function extractBinaryDocText(bytes) {
  const streams = readCfbfStreams(bytes);
  const wordDoc = streams.get('WordDocument');
  if (!wordDoc || wordDoc.length < 0x1b0) {
    throw new Error('无法识别的 .doc 二进制结构');
  }
  const wdv = new DataView(wordDoc.buffer, wordDoc.byteOffset, wordDoc.byteLength);
  const wIdent = readU16(wdv, 0x00);
  if (wIdent !== 0xa5ec && wIdent !== 0xa5dc) {
    throw new Error('非标准 Word .doc 文件，建议另存为 .docx 后导入');
  }
  const flags = readU16(wdv, 0x0a);
  if (flags & 0x0100) {
    throw new Error('该 .doc 文件已加密，请取消密码或另存为 .docx 后再导入');
  }
  const tableName = (flags & 0x0200) ? '1Table' : '0Table';
  const tbl = streams.get(tableName) || streams.get('1Table') || streams.get('0Table');
  if (!tbl) {
    throw new Error('缺少 .doc 文本索引表，建议用 Word/WPS 另存为 .docx');
  }

  // Locate fcClx / lcbClx via FIB structure (Word 97-2007)
  let ccpText = readU32(wdv, 0x4c);
  let fcClx = 0;
  let lcbClx = 0;
  try {
    let off = 0x20;
    const csw = readU16(wdv, off); off += 2 + csw * 2;
    const cslw = readU16(wdv, off); off += 2 + cslw * 4;
    const cbRgFcLcb = readU16(wdv, off); off += 2;
    if (cbRgFcLcb > 33 && off + 34 * 8 <= wordDoc.length) {
      fcClx = readU32(wdv, off + 33 * 8);
      lcbClx = readU32(wdv, off + 33 * 8 + 4);
    }
  } catch { /* fallback below */ }
  if (!lcbClx && wordDoc.length >= 0x1aa) {
    fcClx = readU32(wdv, 0x1a2);
    lcbClx = readU32(wdv, 0x1a6);
  }
  if (!lcbClx || fcClx + lcbClx > tbl.length) {
    throw new Error('无法解析该老旧 .doc 版本，请另存为 .docx 后导入');
  }

  const tdv = new DataView(tbl.buffer, tbl.byteOffset, tbl.byteLength);
  let pos = fcClx;
  const end = fcClx + lcbClx;
  while (pos < end && tbl[pos] === 0x01) {
    const cb = readU16(tdv, pos + 1);
    pos += 3 + cb;
  }
  if (pos + 5 > end || tbl[pos] !== 0x02) {
    throw new Error('.doc 文本分片表 (PlcPcd) 格式不支持，请另存为 .docx');
  }
  const lcb = readU32(tdv, pos + 1);
  const plcpcd = pos + 5;
  if (lcb < 16 || (lcb - 4) % 12 !== 0 || plcpcd + lcb > tbl.length) {
    throw new Error('.doc 文本分片表损坏，请另存为 .docx');
  }

  const n = (lcb - 4) / 12;
  const u16dec = new TextDecoder('utf-16le');
  let cp1252;
  try { cp1252 = new TextDecoder('windows-1252'); } catch { cp1252 = new TextDecoder('latin1'); }

  let raw = '';
  let totalChars = 0;
  for (let i = 0; i < n; i++) {
    const cpStart = readU32(tdv, plcpcd + i * 4);
    const cpEnd = readU32(tdv, plcpcd + (i + 1) * 4);
    const charCount = cpEnd - cpStart;
    if (charCount <= 0) continue;
    const pcdOff = plcpcd + (n + 1) * 4 + i * 8;
    const fcRaw = readU32(tdv, pcdOff + 2);
    const isCompressed = (fcRaw & 0x40000000) !== 0;

    let chunk = '';
    if (isCompressed) {
      const byteOff = (fcRaw & ~0x40000000) >>> 1;
      if (byteOff + charCount <= wordDoc.length) {
        chunk = cp1252.decode(wordDoc.subarray(byteOff, byteOff + charCount));
      }
    } else {
      if (fcRaw + charCount * 2 <= wordDoc.length) {
        chunk = u16dec.decode(wordDoc.subarray(fcRaw, fcRaw + charCount * 2));
      }
    }
    raw += chunk;
    totalChars += chunk.length;
    if (ccpText > 0 && totalChars >= ccpText) {
      raw = raw.slice(0, ccpText);
      break;
    }
  }

  // Strip Word field codes (\x13...\x14display\x15), normalize paragraph/table chars
  let cleaned = '';
  let fieldDepth = 0;
  let inResult = false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x13) { fieldDepth++; inResult = false; continue; }
    if (code === 0x14) { if (fieldDepth > 0) inResult = true; continue; }
    if (code === 0x15) { fieldDepth = Math.max(0, fieldDepth - 1); inResult = fieldDepth > 0; continue; }
    if (fieldDepth > 0 && !inResult) continue;
    if (code === 0x0d) cleaned += '\n\n';
    else if (code === 0x0b) cleaned += '\n';
    else if (code === 0x07) cleaned += '\t';
    else if (code >= 0x20 || code === 0x09 || code === 0x0a) cleaned += raw[i];
  }
  return normalizeText(cleaned);
}

// ---------------------------------------------------------------------------
// Unified entry point
// ---------------------------------------------------------------------------
export async function extractDocumentText(fileName, arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const lower = String(fileName || '').toLowerCase();

  // Check magic signatures first so misnamed files (.docx saved as .doc, HTML .doc, RTF .doc) work smoothly!
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  const isOle = bytes.length >= 8 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;

  if (isZip || lower.endsWith('.docx')) {
    return extractDocxText(bytes);
  }
  if (isOle) {
    return extractBinaryDocText(bytes);
  }
  const headAscii = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(256, bytes.length))).trimStart();
  if (/^\{\\rtf/i.test(headAscii)) {
    return extractRtfText(bytes);
  }
  if (/^(?:<!doctype|<html|<meta|<body|<head|<\?xml)/i.test(headAscii) || /<body\b|<p\b|xmlns:w=/i.test(headAscii)) {
    return extractHtmlDocText(decodeSmartText(bytes));
  }
  // Fallback for plain text mislabeled .doc
  return normalizeText(decodeSmartText(bytes));
}
