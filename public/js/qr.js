// Minimal, standards-compliant pure-JS QR Code SVG generator (ISO/IEC 18004)
// Supports Byte mode (UTF-8), ECC Level M, Versions 1..8 (up to 152 UTF-8 bytes)

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsCompute(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) {
      res[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return res;
}

// Level M spec table (ISO/IEC 18004 Table 7 & 9):
// [totalDataCodewords, ecPerBlock, [[count, dataPerBlock], ...], alignmentCenters]
const VERSION_SPECS_M = [
  null,
  [16,  10, [[1, 16]], []],                        // v1: 21x21, max 14 bytes
  [28,  16, [[1, 28]], [6, 18]],                   // v2: 25x25, max 26 bytes
  [44,  26, [[1, 44]], [6, 22]],                   // v3: 29x29, max 42 bytes
  [64,  18, [[2, 32]], [6, 26]],                   // v4: 33x33, max 62 bytes
  [86,  24, [[2, 43]], [6, 30]],                   // v5: 37x37, max 84 bytes
  [108, 16, [[4, 27]], [6, 34]],                   // v6: 41x41, max 106 bytes
  [124, 18, [[4, 31]], [6, 22, 38]],               // v7: 45x45, max 122 bytes
  [154, 22, [[2, 38], [2, 39]], [6, 24, 42]],      // v8: 49x49, max 152 bytes
];

function bchFormatInfo(data5) {
  let d = data5 << 10;
  for (let i = 14; i >= 10; i--) {
    if ((d >> i) & 1) d ^= 0x537 << (i - 10);
  }
  return ((data5 << 10) | d) ^ 0x5412;
}

function bchVersionInfo(version) {
  let d = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((d >> i) & 1) d ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | d;
}

function pickVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS_M.length; v++) {
    const dataBytes = VERSION_SPECS_M[v][0];
    // v1..9 byte-mode header is 4 bits mode + 8 bits length = 12 bits; +4 bits terminator fits in 2 bytes overhead
    const capacity = dataBytes - 2;
    if (byteLen <= capacity) return v;
  }
  throw new Error('二维码内容过长');
}

function encodeDataCodewords(bytes, version) {
  const totalData = VERSION_SPECS_M[version][0];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  // Byte mode indicator 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  // Terminator (up to 4 zero bits)
  const maxBits = totalData * 8;
  const term = Math.min(4, maxBits - bits.length);
  pushBits(0, term);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    codewords.push(val);
  }
  const pads = [0xec, 0x11];
  let p = 0;
  while (codewords.length < totalData) {
    codewords.push(pads[p++ % 2]);
  }
  return Uint8Array.from(codewords);
}

function interleaveBlocks(dataCodewords, version) {
  const [, ecPerBlock, groups] = VERSION_SPECS_M[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxDataLen = 0;
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i++) {
      const slice = dataCodewords.slice(offset, offset + size);
      offset += size;
      dataBlocks.push(slice);
      ecBlocks.push(rsCompute(slice, ecPerBlock));
      if (slice.length > maxDataLen) maxDataLen = slice.length;
    }
  }
  const out = [];
  for (let i = 0; i < maxDataLen; i++) {
    for (const b of dataBlocks) {
      if (i < b.length) out.push(b[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const b of ecBlocks) out.push(b[i]);
  }
  return out;
}

function createMatrix(size) {
  return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
}

function placeFinder(mat, fixed, r0, c0) {
  const size = mat.length;
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = r0 + r;
      const cc = c0 + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      let dark = 0;
      if (r >= 0 && r <= 6 && c >= 0 && c <= 6) {
        if (r === 0 || r === 6 || c === 0 || c === 6) dark = 1;
        else if (r >= 2 && r <= 4 && c >= 2 && c <= 4) dark = 1;
      }
      mat[rr][cc] = dark;
      fixed[rr][cc] = 1;
    }
  }
}

function placeAlignment(mat, fixed, cr, cc) {
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      const dark = Math.max(Math.abs(r), Math.abs(c)) === 2 || (r === 0 && c === 0) ? 1 : 0;
      mat[cr + r][cc + c] = dark;
      fixed[cr + r][cc + c] = 1;
    }
  }
}

function buildBaseMatrix(version) {
  const size = 17 + version * 4;
  const mat = createMatrix(size);
  const fixed = createMatrix(size).map((row) => row.fill(0));

  placeFinder(mat, fixed, 0, 0);
  placeFinder(mat, fixed, 0, size - 7);
  placeFinder(mat, fixed, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const bit = i % 2 === 0 ? 1 : 0;
    if (!fixed[6][i]) { mat[6][i] = bit; fixed[6][i] = 1; }
    if (!fixed[i][6]) { mat[i][6] = bit; fixed[i][6] = 1; }
  }

  // Alignment patterns
  const centers = VERSION_SPECS_M[version][3];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const r = centers[i];
      const c = centers[j];
      // Alignments may cross the timing lines. Only skip the three finder corners.
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue;
      placeAlignment(mat, fixed, r, c);
    }
  }

  // Dark module
  mat[4 * version + 9][8] = 1;
  fixed[4 * version + 9][8] = 1;

  // Reserve format info areas
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      fixed[8][i] = 1;
      fixed[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    fixed[8][size - 1 - i] = 1;
    fixed[size - 1 - i][8] = 1;
  }

  // Version info for v >= 7
  if (version >= 7) {
    const vInfo = bchVersionInfo(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vInfo >> i) & 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      mat[r][c] = bit;
      fixed[r][c] = 1;
      mat[c][r] = bit;
      fixed[c][r] = 1;
    }
  }

  return { mat, fixed, size };
}

function writeFormatInfo(mat, maskId) {
  const size = mat.length;
  // Level M indicator = 00
  const bits = bchFormatInfo((0b00 << 3) | maskId);
  // Both traversals start at the most significant format bit (ISO/IEC 18004 Fig. 25).
  const getBit = (i) => (bits >> (14 - i)) & 1;

  // Top-left copy
  for (let i = 0; i <= 5; i++) mat[8][i] = getBit(i);
  mat[8][7] = getBit(6);
  mat[8][8] = getBit(7);
  mat[7][8] = getBit(8);
  for (let i = 9; i <= 14; i++) mat[14 - i][8] = getBit(i);

  // Split copy (bottom-left vertical & top-right horizontal)
  for (let i = 0; i <= 6; i++) mat[size - 1 - i][8] = getBit(i);
  for (let i = 7; i <= 14; i++) mat[8][size - 15 + i] = getBit(i);
}

function maskFn(maskId, r, c) {
  switch (maskId) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(mat) {
  const n = mat.length;
  let score = 0;

  // Rule 1: runs of 5+
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (mat[r][c] === mat[r][c - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (mat[r][c] === mat[r - 1][c]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = mat[r][c];
      if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) score += 3;
    }
  }

  // Rule 3: finder-like patterns
  const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c <= n - 11; c++) {
      let m1 = true, m2 = true, m3 = true, m4 = true;
      for (let k = 0; k < 11; k++) {
        if (mat[r][c + k] !== p1[k]) m1 = false;
        if (mat[r][c + k] !== p2[k]) m2 = false;
        if (mat[c + k][r] !== p1[k]) m3 = false;
        if (mat[c + k][r] !== p2[k]) m4 = false;
      }
      if (m1 || m2) score += 40;
      if (m3 || m4) score += 40;
    }
  }

  // Rule 4: dark ratio
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (mat[r][c] === 1) dark++;
  const pct = (dark * 100) / (n * n);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  score += k * 10;

  return score;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = pickVersion(bytes.length);
  const data = encodeDataCodewords(bytes, version);
  const stream = interleaveBlocks(data, version);

  const { mat, fixed, size } = buildBaseMatrix(version);

  // Place data bits in upward/downward zigzag columns
  let bitIdx = 0;
  const totalBits = stream.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (fixed[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (stream[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        mat[r][c] = bit;
      }
    }
    upward = !upward;
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestMat = null;

  for (let m = 0; m < 8; m++) {
    const candidate = mat.map((row) => Int8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!fixed[r][c] && maskFn(m, r, c)) candidate[r][c] ^= 1;
      }
    }
    writeFormatInfo(candidate, m);
    const sc = penaltyScore(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = m;
      bestMat = candidate;
    }
  }

  return { matrix: bestMat, size, version, mask: bestMask };
}

export function renderQrSvg(text, { margin = 3, fg = '#000000', bg = '#FFFFFF', sizePx = 220 } = {}) {
  const { matrix, size } = encodeQrMatrix(text);
  const full = size + margin * 2;
  const paths = [];
  for (let r = 0; r < size; r++) {
    let runStart = -1;
    for (let c = 0; c <= size; c++) {
      const dark = c < size && matrix[r][c] === 1;
      if (dark && runStart === -1) runStart = c;
      if (!dark && runStart !== -1) {
        paths.push(`M${runStart + margin},${r + margin}h${c - runStart}v1h-${c - runStart}z`);
        runStart = -1;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" width="${sizePx}" height="${sizePx}" role="img" aria-label="扫码在手机上打开并同步"><rect width="${full}" height="${full}" fill="${bg}"/><path d="${paths.join('')}" fill="${fg}"/></svg>`;
}
