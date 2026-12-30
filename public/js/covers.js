// Genre-oriented book cover presets, content-addressed image covers, custom palettes,
// focal cropY / scrim / fontScale controls, corner-avoiding motifs, balanced wrapping,
// EPUB 3 SVG + image-overlay compositor, and 800x1120 HD cover JPG exporter for 墨笺 v2.0.
import { escapeHtml } from './utils.js';
import { resolveMediaDataUrl } from './storage.js';

export const COVER_CATEGORIES = [
  ['all', '全部'],
  ['literature', '文学'],
  ['romance', '言情'],
  ['classic', '古风'],
  ['scifi', '科幻'],
  ['mystery', '悬疑'],
  ['lightnovel', '轻小说'],
  ['fantasy', '奇幻'],
];

export const COVER_PRESETS = [
  {
    id: 'ink', name: '素墨', genre: 'literature', genreLabel: '文学',
    bg: '#262522', fg: '#F2EEE6', accent: '#C84B42', line: 'rgba(242,238,230,0.2)',
    lineHex: '#4E4B44', motif: 'dot-frame', defaultDir: 'vertical', defaultPos: 'bottom-right',
  },
  {
    id: 'linen', name: '宣纸', genre: 'literature', genreLabel: '散文',
    bg: '#ECE6D8', fg: '#26221C', accent: '#9B4237', line: 'rgba(38,34,28,0.16)',
    lineHex: '#C7BEA9', motif: 'double-rule', defaultDir: 'vertical', defaultPos: 'top-right',
  },
  {
    id: 'rose', name: '绯雾', genre: 'romance', genreLabel: '言情',
    bg: '#EED9DC', fg: '#4B2630', accent: '#B84A62', line: 'rgba(130,62,78,0.2)',
    lineHex: '#D5B2B8', motif: 'arch', defaultDir: 'horizontal', defaultPos: 'center',
  },
  {
    id: 'peach', name: '桃笺', genre: 'romance', genreLabel: '甜宠',
    bg: '#F6E3D7', fg: '#563126', accent: '#C4684B', line: 'rgba(128,74,54,0.18)',
    lineHex: '#E0C2B1', motif: 'ribbon', defaultDir: 'horizontal', defaultPos: 'bottom-left',
  },
  {
    id: 'jade', name: '青瓷', genre: 'classic', genreLabel: '古言',
    bg: '#344A47', fg: '#EFEAD9', accent: '#D5A96A', line: 'rgba(239,234,217,0.22)',
    lineHex: '#59746F', motif: 'lattice', defaultDir: 'vertical', defaultPos: 'top-right',
  },
  {
    id: 'vermilion', name: '丹朱', genre: 'classic', genreLabel: '权谋',
    bg: '#6E2B2A', fg: '#F5E9D3', accent: '#E2B872', line: 'rgba(245,233,211,0.24)',
    lineHex: '#9A5450', motif: 'seal', defaultDir: 'vertical', defaultPos: 'top-center',
  },
  {
    id: 'cosmos', name: '星海', genre: 'scifi', genreLabel: '科幻',
    bg: '#162032', fg: '#E6EEF8', accent: '#68B4E8', line: 'rgba(165,204,242,0.22)',
    lineHex: '#354D6E', motif: 'orbit', defaultDir: 'horizontal', defaultPos: 'top-left',
  },
  {
    id: 'neon', name: '折光', genre: 'scifi', genreLabel: '赛博',
    bg: '#232A34', fg: '#D4F0F5', accent: '#54C5C0', line: 'rgba(130,210,216,0.24)',
    lineHex: '#435362', motif: 'grid-cut', defaultDir: 'horizontal', defaultPos: 'bottom-left',
  },
  {
    id: 'fog', name: '雾港', genre: 'mystery', genreLabel: '悬疑',
    bg: '#3A3E42', fg: '#ECEEEB', accent: '#CE4A44', line: 'rgba(236,238,235,0.18)',
    lineHex: '#63696F', motif: 'rain', defaultDir: 'vertical', defaultPos: 'bottom-left',
  },
  {
    id: 'breeze', name: '晴风', genre: 'lightnovel', genreLabel: '轻小说',
    bg: '#DFECF5', fg: '#1F3B57', accent: '#E37A5A', line: 'rgba(31,59,87,0.16)',
    lineHex: '#B6CEE0', motif: 'obi', defaultDir: 'horizontal', defaultPos: 'top-left',
  },
  {
    id: 'citrus', name: '琥珀', genre: 'fantasy', genreLabel: '奇幻',
    bg: '#8C5D2D', fg: '#FFF6E6', accent: '#F2CC82', line: 'rgba(255,246,230,0.24)',
    lineHex: '#B6864E', motif: 'compass', defaultDir: 'horizontal', defaultPos: 'center',
  },
  {
    id: 'forest', name: '苔原', genre: 'fantasy', genreLabel: '治愈',
    bg: '#2E4234', fg: '#EDF0E6', accent: '#C6B98B', line: 'rgba(237,240,230,0.2)',
    lineHex: '#506B58', motif: 'leaf', defaultDir: 'vertical', defaultPos: 'bottom-right',
  },
];

export const COVER_POSITIONS = [
  ['top-left', '左上'],
  ['top-center', '中上'],
  ['top-right', '右上'],
  ['center', '正中'],
  ['bottom-left', '左下'],
  ['bottom-right', '右下'],
];

const DEFAULT_ROTATION = ['ink', 'linen', 'jade', 'rose'];
const COVER_IMAGE_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const validImage = (src) => typeof src === 'string' && COVER_IMAGE_RE.test(src) ? src : '';

export const toPos = (v, fb = 50) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : fb;
};

export function getCoverPreset(id) {
  return COVER_PRESETS.find((p) => p.id === id) || COVER_PRESETS[0];
}

function validHex(v) {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? v.trim() : '';
}

export function resolveBookCover(book, fallbackIndex = 0) {
  const raw = book?.cover && typeof book.cover === 'object' ? book.cover : null;
  const fallbackId = DEFAULT_ROTATION[Math.abs(fallbackIndex) % DEFAULT_ROTATION.length];
  const preset = getCoverPreset(raw?.preset || fallbackId);
  const validPos = COVER_POSITIONS.some(([k]) => k === raw?.pos);
  const pos = validPos ? raw.pos : (raw ? 'bottom-right' : preset.defaultPos);
  const dir = raw?.dir === 'horizontal' || raw?.dir === 'vertical' ? raw.dir : preset.defaultDir;
  const showAuthor = raw?.showAuthor !== false;
  const showRule = raw?.showRule !== false;
  const authorSuffix = ['', '著', '编', '绘'].includes(raw?.authorSuffix) ? raw.authorSuffix : '';
  const customBg = validHex(raw?.customBg);
  const customFg = validHex(raw?.customFg);
  const customAccent = validHex(raw?.customAccent);
  const imageHash = typeof raw?.imageHash === 'string' && /^[a-f0-9]{64}$/i.test(raw.imageHash) ? raw.imageHash : '';
  const image = validImage(raw?.image) || (imageHash ? validImage(resolveMediaDataUrl(imageHash)) : '');
  const titleBreak = typeof raw?.titleBreak === 'string' ? raw.titleBreak : '';
  const authorBreak = typeof raw?.authorBreak === 'string' ? raw.authorBreak : '';
  const hideOverlayText = Boolean(raw?.hideOverlayText && image);
  const scrim = Number.isFinite(Number(raw?.scrim)) ? Math.max(0, Math.min(85, Number(raw.scrim))) : 36;
  const fontScale = Number.isFinite(Number(raw?.fontScale)) ? Math.max(75, Math.min(130, Number(raw.fontScale))) : 100;
  const cropY = toPos(raw?.cropY);

  return {
    presetId: preset.id,
    preset,
    bg: customBg || preset.bg,
    fg: customFg || preset.fg,
    accent: customAccent || preset.accent,
    lineHex: customBg ? 'rgba(255,255,255,0.28)' : preset.lineHex,
    customBg,
    customFg,
    customAccent,
    pos,
    dir,
    showAuthor,
    showRule,
    authorSuffix,
    image,
    imageHash,
    titleBreak,
    authorBreak,
    hideOverlayText,
    scrim,
    fontScale,
    cropY,
  };
}

export function splitBalancedLines(rawTitle, maxLines = 2, maxCharsPerLine = 7) {
  const source = String(rawTitle || '').replace(/\r\n?/g, '\n').trim();
  if (!source) return ['新书'];

  if (source.includes('|') || source.includes('\n')) {
    const manual = source
      .split(/[|\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, maxLines);
    if (manual.length) {
      return manual.map((ln) => (ln.length > maxCharsPerLine + 2 ? `${ln.slice(0, maxCharsPerLine + 1)}…` : ln));
    }
  }

  const clean = source.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxCharsPerLine || maxLines <= 1) return [clean];
  if (/^[A-Za-z0-9_.'-]+$/.test(clean) && clean.length <= maxCharsPerLine + 5) return [clean];

  const mid = clean.length / 2;
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 2; i < clean.length - 1; i++) {
    const ch = clean[i];
    if (' ·・:：,，—-之的'.includes(ch)) {
      const cut = ' ·・:：,，—-'.includes(ch) ? i : i + 1;
      const d = Math.abs(cut - mid);
      if (d < bestDist && cut >= 2 && clean.length - cut >= 2) {
        bestDist = d;
        bestIdx = cut;
      }
    }
  }
  const splitAt = (bestIdx > 0 && bestDist <= Math.max(3, clean.length * 0.34))
    ? bestIdx
    : Math.ceil(clean.length / 2);

  let first = clean.slice(0, splitAt).replace(/[ ·・:：,，—-]+$/, '').trim();
  let rest = clean.slice(splitAt).replace(/^[ ·・:：,，—-]+/, '').trim();
  if (!first) return [rest || clean];
  if (!rest) return [first];

  if (maxLines === 2) {
    if (first.length > maxCharsPerLine + 1) first = `${first.slice(0, maxCharsPerLine)}…`;
    if (rest.length > maxCharsPerLine + 1) rest = `${rest.slice(0, maxCharsPerLine)}…`;
    return [first, rest];
  }
  return [first, ...splitBalancedLines(rest, maxLines - 1, maxCharsPerLine)];
}

export function getTitleLengthClass(len) {
  if (len <= 2) return 'is-short';
  if (len <= 5) return 'is-normal';
  if (len <= 10) return 'is-medium';
  return 'is-long';
}

// Corner-aware vector motifs: automatically avoid colliding with title when placed in the same corner
function motifSvgBody(motif, strokeColor, accentColor, pos = 'bottom-right') {
  const tlBusy = pos === 'top-left';
  const trBusy = pos === 'top-right';
  switch (motif) {
    case 'dot-frame':
      return `<rect x="8" y="8" width="84" height="124" rx="2" fill="none" stroke="${strokeColor}" stroke-width="1.4"/>
        <circle cx="${tlBusy ? 78 : 22}" cy="22" r="4.5" fill="${accentColor}"/>`;
    case 'double-rule':
      return `<rect x="8" y="8" width="84" height="124" fill="none" stroke="${strokeColor}" stroke-width="1.3"/>
        <line x1="16" y1="120" x2="84" y2="120" stroke="${strokeColor}" stroke-width="1.2"/>
        <rect x="${tlBusy ? 73 : 18}" y="18" width="8" height="8" rx="1" fill="${accentColor}" opacity="0.9"/>`;
    case 'arch':
      return `<path d="M20 140 V54 A30 30 0 0 1 80 54 V140" fill="none" stroke="${strokeColor}" stroke-width="1.6"/>
        <circle cx="50" cy="${pos === 'top-center' ? 116 : 40}" r="3.5" fill="${accentColor}"/>`;
    case 'ribbon':
      return `<polygon points="0,118 100,82 100,140 0,140" fill="${accentColor}" opacity="0.22"/>
        <circle cx="${trBusy ? 22 : 78}" cy="26" r="5" fill="${accentColor}"/>`;
    case 'lattice':
      return `<rect x="10" y="10" width="80" height="120" fill="none" stroke="${strokeColor}" stroke-width="1.2"/>
        <rect x="${tlBusy ? 73 : 15}" y="15" width="12" height="12" fill="none" stroke="${accentColor}" stroke-width="1.4"/>
        <circle cx="${tlBusy ? 79 : 21}" cy="21" r="2.2" fill="${accentColor}"/>`;
    case 'seal':
      return `<rect x="${tlBusy ? 77 : 13}" y="0" width="10" height="140" fill="${accentColor}" opacity="0.24"/>
        <rect x="10" y="10" width="80" height="120" fill="none" stroke="${strokeColor}" stroke-width="1.4"/>
        <rect x="${pos === 'bottom-right' ? 18 : 72}" y="108" width="10" height="16" fill="${accentColor}" opacity="0.32"/>`;
    case 'orbit':
      return `<ellipse cx="50" cy="86" rx="48" ry="18" transform="rotate(-24 50 86)" fill="none" stroke="${strokeColor}" stroke-width="1.4"/>
        <circle cx="${trBusy ? 26 : 74}" cy="42" r="5.5" fill="${accentColor}" opacity="0.9"/>
        <circle cx="26" cy="108" r="2.2" fill="${accentColor}"/>
        <circle cx="62" cy="116" r="1.6" fill="${strokeColor}"/>`;
    case 'grid-cut':
      return `<line x1="0" y1="36" x2="100" y2="36" stroke="${strokeColor}" stroke-width="1"/>
        <line x1="0" y1="74" x2="100" y2="74" stroke="${strokeColor}" stroke-width="1"/>
        <polygon points="62,0 100,0 100,36" fill="${accentColor}" opacity="0.32"/>
        <rect x="${tlBusy ? 72 : 10}" y="16" width="18" height="3.5" fill="${accentColor}"/>`;
    case 'rain':
      return `<line x1="28" y1="0" x2="10" y2="62" stroke="${strokeColor}" stroke-width="1"/>
        <line x1="58" y1="0" x2="36" y2="76" stroke="${strokeColor}" stroke-width="1"/>
        <line x1="86" y1="0" x2="64" y2="78" stroke="${strokeColor}" stroke-width="1"/>
        <circle cx="${trBusy ? 22 : 78}" cy="24" r="4.5" fill="${accentColor}"/>`;
    case 'obi':
      return `<rect x="0" y="96" width="100" height="44" fill="${accentColor}" opacity="0.22"/>
        <polygon points="${trBusy ? '18,16 20.5,22 26.5,24.5 20.5,27 18,33 15.5,27 9.5,24.5 15.5,22' : '82,16 84.5,22 90.5,24.5 84.5,27 82,33 79.5,27 73.5,24.5 79.5,22'}" fill="${accentColor}"/>`;
    case 'compass':
      return `<circle cx="50" cy="70" r="34" fill="none" stroke="${strokeColor}" stroke-width="1.3"/>
        <polygon points="50,30 56,70 50,110 44,70" fill="none" stroke="${accentColor}" stroke-width="1.3"/>
        <circle cx="50" cy="70" r="3.5" fill="${accentColor}"/>`;
    case 'leaf':
      return `<path d="M10 132 C34 108, 62 72, 88 22" fill="none" stroke="${strokeColor}" stroke-width="1.5"/>
        <path d="M36 104 C22 86, 30 70, 50 76" fill="none" stroke="${strokeColor}" stroke-width="1.3"/>
        <path d="M58 76 C78 72, 84 56, 70 46" fill="none" stroke="${strokeColor}" stroke-width="1.3"/>`;
    default:
      return `<circle cx="22" cy="22" r="4.5" fill="${accentColor}"/>`;
  }
}

export function renderBookCoverInnerHtml(book, fallbackIndex = 0, { isPreview = false } = {}) {
  const cv = resolveBookCover(book, fallbackIndex);
  const scrimAlpha = (cv.scrim / 100).toFixed(2);
  const scrimTop = Math.min(0.85, cv.scrim / 100 * 0.72).toFixed(2);
  const bgHtml = cv.image
    ? `<img class="bc-img" src="${escapeHtml(cv.image)}" style="object-position:50% ${cv.cropY}%;" alt="" aria-hidden="true" />${cv.hideOverlayText ? '' : `<span class="bc-img-scrim" style="background:linear-gradient(180deg, rgba(0,0,0,${scrimTop}) 0%, rgba(0,0,0,${(cv.scrim / 100 * 0.45).toFixed(2)}) 46%, rgba(0,0,0,${scrimAlpha}) 100%);" aria-hidden="true"></span>`}`
    : `<svg class="bc-motif" viewBox="0 0 100 140" preserveAspectRatio="none" aria-hidden="true">${motifSvgBody(cv.preset.motif, cv.lineHex, cv.accent, cv.pos)}</svg>`;

  if (cv.hideOverlayText) return bgHtml;

  const baseTitle = cv.titleBreak.trim() || String(book?.title || '新书').replace(/^示例\s*[·・]\s*/, '').trim() || '新书';
  const rawTitleLen = baseTitle.replace(/[|\n\s]+/g, '').length;
  const maxTitleChars = isPreview ? 20 : 16;
  const displayTitle = baseTitle.includes('|') || baseTitle.includes('\n')
    ? baseTitle
    : (rawTitleLen > maxTitleChars ? `${baseTitle.slice(0, maxTitleChars - 1)}…` : baseTitle);
  const lenCls = getTitleLengthClass(rawTitleLen);

  const rawAuthorBase = cv.authorBreak.trim() || String(book?.author || '').trim();
  const fullAuthor = cv.showAuthor && rawAuthorBase
    ? `${rawAuthorBase}${cv.authorSuffix ? ` ${cv.authorSuffix}` : ''}`
    : '';
  const maxAuthorChars = isPreview ? 24 : 16;
  const authorDisplay = fullAuthor.includes('|') || fullAuthor.includes('\n')
    ? fullAuthor
    : (fullAuthor.length > maxAuthorChars ? `${fullAuthor.slice(0, maxAuthorChars - 1)}…` : fullAuthor);
  const scaleStyle = cv.fontScale !== 100 ? ` style="font-size:${cv.fontScale}%;"` : '';

  if (cv.dir === 'vertical') {
    const colMax = isPreview ? 8 : 6;
    const cols = splitBalancedLines(displayTitle, 2, colMax);
    const leftSide = cv.pos === 'top-left' || cv.pos === 'bottom-left';
    const titleHtml = `<span class="bc-vcols">${cols.map((c) => `<span class="bc-vcol">${escapeHtml(c)}</span>`).join('')}</span>`;
    let authorHtml = '';
    if (authorDisplay) {
      const asciiAuthor = /^[\x20-\x7E]+$/.test(authorDisplay.replace(/[|\n]/g, ''));
      const aColMax = asciiAuthor ? 10 : (isPreview ? 7 : 6);
      const aCols = splitBalancedLines(authorDisplay, 2, aColMax);
      const aLong = authorDisplay.replace(/[|\n\s]+/g, '').length >= 7 ? 'is-long-author' : '';
      authorHtml = `<span class="bc-vauthor-wrap ${aLong}">${aCols.map((c) => `<span class="bc-author bc-vauthor">${escapeHtml(c)}</span>`).join('')}</span>`;
    }
    return `${bgHtml}<span class="bc-stage pos-${cv.pos}">
      <span class="bc-lockup dir-vertical ${leftSide ? 'is-left' : ''} ${lenCls}"${scaleStyle}>
        ${authorHtml}${titleHtml}
      </span>
    </span>`;
  }

  const titleLines = splitBalancedLines(displayTitle, 3, isPreview ? 9 : 7);
  const titleHtml = titleLines.length > 1 || displayTitle.includes('|') || displayTitle.includes('\n')
    ? `<span class="bc-title">${titleLines.map((l) => escapeHtml(l)).join('<br/>')}</span>`
    : `<span class="bc-title">${escapeHtml(displayTitle)}</span>`;

  let authorHtml = '';
  if (authorDisplay) {
    const aLines = splitBalancedLines(authorDisplay, 2, isPreview ? 10 : 8);
    const aLong = authorDisplay.replace(/[|\n\s]+/g, '').length >= 8 ? 'is-long-author' : '';
    authorHtml = `${cv.showRule ? '<span class="bc-rule" aria-hidden="true"></span>' : ''}<span class="bc-author bc-hauthor ${aLong}">${aLines.map((l) => escapeHtml(l)).join('<br/>')}</span>`;
  }
  return `${bgHtml}<span class="bc-stage pos-${cv.pos}">
    <span class="bc-lockup dir-horizontal align-${cv.pos} ${lenCls}"${scaleStyle}>
      ${titleHtml}
      ${authorHtml}
    </span>
  </span>`;
}

export function renderCoverPresetSwatchHtml(preset) {
  return `<span class="cover-preset-swatch" style="background:${preset.bg};">
    <svg class="bc-motif" viewBox="0 0 100 140" preserveAspectRatio="none" aria-hidden="true">${motifSvgBody(preset.motif, preset.lineHex, preset.accent, preset.defaultPos)}</svg>
  </span>`;
}

export function buildCoverStyleAttr(book, fallbackIndex = 0) {
  const cv = resolveBookCover(book, fallbackIndex);
  return `--bc-bg:${cv.bg};--bc-fg:${cv.fg};--bc-accent:${cv.accent};--bc-line:${cv.preset.line};`;
}

export function loadCoverImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//i.test(file.type || '')) return reject(new Error('请选择图片文件 (.jpg / .png / .webp)'));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片格式无法解析'));
      img.onload = () => resolve(img);
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

// Crop from the decoded source every time, keeping the preview and saved JPEG identical.
export function cropCoverImage(img, cropY = 50) {
  const canvas = document.createElement('canvas');
  canvas.width = 600;
  canvas.height = 840;
  const ctx = canvas.getContext('2d');
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  const ratio = canvas.width / canvas.height;
  const sw = Math.min(width, height * ratio);
  const sh = Math.min(height, width / ratio);
  const sx = (width - sw) / 2;
  const sy = (height - sh) * toPos(cropY) / 100;
  ctx.fillStyle = '#222';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  let quality = 0.84;
  let dataUrl = canvas.toDataURL('image/jpeg', quality);
  while (dataUrl.length > 180_000 && quality > 0.45) {
    quality -= 0.08;
    dataUrl = canvas.toDataURL('image/jpeg', quality);
  }
  return dataUrl;
}

export async function compressCoverImageFile(file, { cropY = 50 } = {}) {
  return cropCoverImage(await loadCoverImageFile(file), cropY);
}

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// High-resolution 800×1200 EPUB 3 SVG (supports both vector templates AND custom image background with title+author overlay!)
export function buildEpubCoverSvg(book, authorOverride = '', { imageHref = '' } = {}) {
  const cv = resolveBookCover(book, 0);
  const rawTitle = cv.titleBreak.trim() || String(book?.title || '未命名作品').trim();
  const displayTitle = rawTitle.includes('|') || rawTitle.includes('\n')
    ? rawTitle
    : (rawTitle.length > 22 ? `${rawTitle.slice(0, 21)}…` : rawTitle);
  const rawAuthorBase = cv.authorBreak.trim() || String(authorOverride || book?.author || '').trim();
  const author = cv.showAuthor && rawAuthorBase
    ? `${rawAuthorBase}${cv.authorSuffix ? ` ${cv.authorSuffix}` : ''}`.slice(0, 28)
    : '';
  const scale = cv.fontScale / 100;

  const nodes = [];
  if (!cv.hideOverlayText) {
    if (cv.dir === 'vertical') {
      const cols = splitBalancedLines(displayTitle, 3, 8);
      const baseF = rawTitle.replace(/[|\n]/g, '').length > 10 ? 54 : rawTitle.replace(/[|\n]/g, '').length > 5 ? 62 : 70;
      const fSize = Math.round(baseF * scale);
      const colGap = fSize + 18;
      const startY = cv.pos.startsWith('top') ? 160 : cv.pos === 'center' ? 300 : 440;
      const baseRightX = cv.pos.endsWith('left') ? (150 + (cols.length - 1) * colGap) : cv.pos.endsWith('right') ? 650 : (400 + ((cols.length - 1) * colGap) / 2);
      cols.forEach((col, i) => {
        const cx = baseRightX - i * colGap;
        nodes.push(`<text x="${cx}" y="${startY}" writing-mode="tb" font-family="serif" font-size="${fSize}" font-weight="700" letter-spacing="8" fill="${cv.fg}">${xmlEsc(col)}</text>`);
      });
      if (author) {
        const aCols = splitBalancedLines(author, 2, 8);
        const isLeft = cv.pos.endsWith('left');
        const ay = Math.min(1060, startY + Math.max(240, Math.max(...cols.map((c) => c.length)) * (fSize + 8) - 20));
        aCols.forEach((ac, idx) => {
          const ax = isLeft ? (baseRightX + 62 + idx * 40) : (baseRightX - (cols.length - 1) * colGap - 62 - idx * 40);
          nodes.push(`<text x="${ax}" y="${ay}" text-anchor="end" writing-mode="tb" font-family="sans-serif" font-size="26" letter-spacing="5" fill="${cv.fg}" opacity="0.82">${xmlEsc(ac)}</text>`);
        });
      }
    } else {
      const lines = splitBalancedLines(displayTitle, 3, 9);
      const aLines = author ? splitBalancedLines(author, 2, 12) : [];
      const baseF = rawTitle.replace(/[|\n]/g, '').length > 12 ? 48 : rawTitle.replace(/[|\n]/g, '').length > 6 ? 56 : 68;
      const fSize = Math.round(baseF * scale);
      const lineH = Math.round(fSize * 1.32);
      const totalH = lines.length * lineH + (aLines.length ? (aLines.length * 40 + (cv.showRule ? 36 : 18)) : 0);
      const anchor = cv.pos.endsWith('left') ? 'start' : cv.pos.endsWith('right') ? 'end' : 'middle';
      const x = cv.pos.endsWith('left') ? 108 : cv.pos.endsWith('right') ? 692 : 400;
      const y0 = cv.pos.startsWith('top') ? 190 : cv.pos === 'center' ? Math.round((1200 - totalH) / 2) + fSize : (1060 - totalH + fSize);
      lines.forEach((ln, i) => {
        nodes.push(`<text x="${x}" y="${y0 + i * lineH}" text-anchor="${anchor}" font-family="serif" font-size="${fSize}" font-weight="700" letter-spacing="4" fill="${cv.fg}">${xmlEsc(ln)}</text>`);
      });
      if (aLines.length) {
        let ay = y0 + (lines.length - 1) * lineH + 34;
        if (cv.showRule) {
          const rx1 = anchor === 'start' ? x : anchor === 'end' ? x - 76 : x - 38;
          nodes.push(`<line x1="${rx1}" y1="${ay}" x2="${rx1 + 76}" y2="${ay}" stroke="${cv.fg}" stroke-width="2" opacity="0.4"/>`);
          ay += 44;
        } else {
          ay += 24;
        }
        aLines.forEach((al, idx) => {
          nodes.push(`<text x="${x}" y="${ay + idx * 40}" text-anchor="${anchor}" font-family="sans-serif" font-size="26" letter-spacing="4" fill="${cv.fg}" opacity="0.84">${xmlEsc(al)}</text>`);
        });
      }
    }
  }

  const scrimOp = (cv.scrim / 100).toFixed(2);
  const bgLayer = imageHref
    ? `<defs><linearGradient id="scrimG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#000" stop-opacity="${(cv.scrim / 100 * 0.72).toFixed(2)}"/><stop offset="50%" stop-color="#000" stop-opacity="${(cv.scrim / 100 * 0.42).toFixed(2)}"/><stop offset="100%" stop-color="#000" stop-opacity="${scrimOp}"/></linearGradient></defs>
  <image href="${xmlEsc(imageHref)}" width="800" height="1200" preserveAspectRatio="xMidYMid slice"/>
  ${cv.hideOverlayText ? '' : '<rect width="800" height="1200" fill="url(#scrimG)"/>'}`
    : `<rect width="800" height="1200" fill="${cv.bg}"/>
  <g transform="scale(8, 8.5714)">${motifSvgBody(cv.preset.motif, cv.lineHex, cv.accent, cv.pos)}</g>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 1200" width="800" height="1200">
  ${bgLayer}
  ${nodes.join('\n  ')}
</svg>`;
}

// Render 800×1120 HD cover image (.JPG Uint8Array) suitable for Qidian / Jinjiang / Douban / social sharing!
export async function exportCoverAsJpgBytes(book, authorOverride = '') {
  const cv = resolveBookCover(book, 0);
  const svgStr = buildEpubCoverSvg(book, authorOverride, { imageHref: cv.image || '' });
  const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('封面合成失败'));
      im.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 1120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = cv.bg;
    ctx.fillRect(0, 0, 800, 1120);
    ctx.drawImage(img, 0, 0, 800, 1120);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    const b64 = dataUrl.split(',')[1] || '';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}
