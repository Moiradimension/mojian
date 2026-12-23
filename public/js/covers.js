// Genre-oriented book cover presets, cohesive title+author lockup, long-title balancing & EPUB 3 SVG
// Zero external images, zero heavy blur; shared by Shelf cards, Cover Preview & EPUB 3 export.
import { escapeHtml } from './utils.js';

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

export function getCoverPreset(id) {
  return COVER_PRESETS.find((p) => p.id === id) || COVER_PRESETS[0];
}

export function resolveBookCover(book, fallbackIndex = 0) {
  const raw = book?.cover && typeof book.cover === 'object' ? book.cover : null;
  const fallbackId = DEFAULT_ROTATION[Math.abs(fallbackIndex) % DEFAULT_ROTATION.length];
  const preset = getCoverPreset(raw?.preset || fallbackId);
  const validPos = COVER_POSITIONS.some(([k]) => k === raw?.pos);
  const pos = validPos ? raw.pos : (raw ? 'bottom-right' : preset.defaultPos);
  const dir = raw?.dir === 'horizontal' || raw?.dir === 'vertical' ? raw.dir : preset.defaultDir;
  const showAuthor = raw?.showAuthor !== false;
  return { presetId: preset.id, preset, pos, dir, showAuthor };
}

// Split long book titles into balanced chunks (prefers spaces / punctuation near midpoint)
export function splitBalancedLines(rawTitle, maxLines = 2, maxCharsPerLine = 7) {
  const clean = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!clean) return ['新书'];
  if (clean.length <= maxCharsPerLine || maxLines <= 1) return [clean];

  // Try natural delimiter split first (· / ： / ， / 空格 / —)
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
  const splitAt = (bestIdx > 0 && bestDist <= Math.max(3, clean.length * 0.3))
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

function motifSvgBody(motif, strokeColor, accentColor) {
  switch (motif) {
    case 'dot-frame':
      return `<rect x="8" y="8" width="84" height="124" rx="2" fill="none" stroke="${strokeColor}" stroke-width="1.4"/>
        <circle cx="22" cy="22" r="4.5" fill="${accentColor}"/>`;
    case 'double-rule':
      return `<rect x="8" y="8" width="84" height="124" fill="none" stroke="${strokeColor}" stroke-width="1.3"/>
        <line x1="16" y1="120" x2="84" y2="120" stroke="${strokeColor}" stroke-width="1.2"/>
        <rect x="18" y="18" width="9" height="9" fill="${accentColor}"/>`;
    case 'arch':
      return `<path d="M20 140 V54 A30 30 0 0 1 80 54 V140" fill="none" stroke="${strokeColor}" stroke-width="1.6"/>
        <circle cx="50" cy="40" r="3.5" fill="${accentColor}"/>`;
    case 'ribbon':
      return `<polygon points="0,118 100,82 100,140 0,140" fill="${accentColor}" opacity="0.22"/>
        <circle cx="78" cy="26" r="5" fill="${accentColor}"/>`;
    case 'lattice':
      return `<rect x="10" y="10" width="80" height="120" fill="none" stroke="${strokeColor}" stroke-width="1.2"/>
        <rect x="15" y="15" width="12" height="12" fill="none" stroke="${accentColor}" stroke-width="1.4"/>
        <circle cx="21" cy="21" r="2.2" fill="${accentColor}"/>`;
    case 'seal':
      return `<rect x="13" y="0" width="10" height="140" fill="${accentColor}" opacity="0.24"/>
        <rect x="10" y="10" width="80" height="120" fill="none" stroke="${strokeColor}" stroke-width="1.4"/>
        <rect x="72" y="108" width="10" height="16" fill="${accentColor}" opacity="0.32"/>`;
    case 'orbit':
      return `<ellipse cx="50" cy="86" rx="48" ry="18" transform="rotate(-24 50 86)" fill="none" stroke="${strokeColor}" stroke-width="1.4"/>
        <circle cx="74" cy="42" r="5.5" fill="${accentColor}" opacity="0.9"/>
        <circle cx="26" cy="108" r="2.2" fill="${accentColor}"/>
        <circle cx="62" cy="116" r="1.6" fill="${strokeColor}"/>`;
    case 'grid-cut':
      return `<line x1="0" y1="36" x2="100" y2="36" stroke="${strokeColor}" stroke-width="1"/>
        <line x1="0" y1="74" x2="100" y2="74" stroke="${strokeColor}" stroke-width="1"/>
        <polygon points="62,0 100,0 100,36" fill="${accentColor}" opacity="0.32"/>
        <rect x="10" y="16" width="18" height="3.5" fill="${accentColor}"/>`;
    case 'rain':
      return `<line x1="28" y1="0" x2="10" y2="62" stroke="${strokeColor}" stroke-width="1"/>
        <line x1="58" y1="0" x2="36" y2="76" stroke="${strokeColor}" stroke-width="1"/>
        <line x1="86" y1="0" x2="64" y2="78" stroke="${strokeColor}" stroke-width="1"/>
        <circle cx="78" cy="24" r="4.5" fill="${accentColor}"/>`;
    case 'obi':
      return `<rect x="0" y="96" width="100" height="44" fill="${accentColor}" opacity="0.22"/>
        <polygon points="82,16 84.5,22 90.5,24.5 84.5,27 82,33 79.5,27 73.5,24.5 79.5,22" fill="${accentColor}"/>`;
    case 'compass':
      return `<circle cx="50" cy="70" r="34" fill="none" stroke="${strokeColor}" stroke-width="1.3"/>
        <polygon points="50,30 56,70 50,110 44,70" fill="none" stroke="${accentColor}" stroke-width="1.3"/>
        <circle cx="50" cy="70" r="3.5" fill="${accentColor}"/>`;
    case 'leaf':
      return `<path d="M10 132 C34 108, 62 72, 88 22" fill="none" stroke="${strokeColor}" stroke-width="1.5"/>
        <path d="M36 104 C22 86, 30 70, 50 76" fill="none" stroke="${accentColor}" stroke-width="1.3"/>
        <path d="M58 76 C78 72, 84 56, 70 46" fill="none" stroke="${accentColor}" stroke-width="1.3"/>`;
    default:
      return `<circle cx="22" cy="22" r="4.5" fill="${accentColor}"/>`;
  }
}

export function renderBookCoverInnerHtml(book, fallbackIndex = 0, { isPreview = false } = {}) {
  const { preset, pos, dir, showAuthor } = resolveBookCover(book, fallbackIndex);
  const rawTitle = String(book?.title || '新书').replace(/^示例\s*[·・]\s*/, '').trim() || '新书';
  const maxTitleChars = isPreview ? 18 : 14;
  const displayTitle = rawTitle.length > maxTitleChars ? `${rawTitle.slice(0, maxTitleChars - 1)}…` : rawTitle;
  const lenCls = getTitleLengthClass(displayTitle.length);
  const authorText = showAuthor ? String(book?.author || '').trim().slice(0, isPreview ? 10 : 8) : '';
  const svg = `<svg class="bc-motif" viewBox="0 0 100 140" preserveAspectRatio="none" aria-hidden="true">${motifSvgBody(preset.motif, preset.lineHex, preset.accent)}</svg>`;

  if (dir === 'vertical') {
    const maxCols = isPreview ? 2 : 2;
    const colMax = isPreview ? 8 : 6;
    const cols = splitBalancedLines(displayTitle, maxCols, colMax);
    const leftSide = pos === 'top-left' || pos === 'bottom-left';
    const titleHtml = `<span class="bc-vcols">${cols.map((c) => `<span class="bc-vcol">${escapeHtml(c)}</span>`).join('')}</span>`;
    const authorHtml = authorText ? `<span class="bc-author bc-vauthor">${escapeHtml(authorText)}</span>` : '';
    return `${svg}<span class="bc-stage pos-${pos}">
      <span class="bc-lockup dir-vertical ${leftSide ? 'is-left' : ''} ${lenCls}">
        ${authorHtml}${titleHtml}
      </span>
    </span>`;
  }

  // Horizontal cohesive lockup: title -> delicate hairline -> author right underneath!
  const authorHtml = authorText
    ? `<span class="bc-rule" aria-hidden="true"></span><span class="bc-author">${escapeHtml(authorText)}</span>`
    : '';
  return `${svg}<span class="bc-stage pos-${pos}">
    <span class="bc-lockup dir-horizontal align-${pos} ${lenCls}">
      <span class="bc-title">${escapeHtml(displayTitle)}</span>
      ${authorHtml}
    </span>
  </span>`;
}

export function renderCoverPresetSwatchHtml(preset) {
  return `<span class="cover-preset-swatch" style="background:${preset.bg};">
    <svg class="bc-motif" viewBox="0 0 100 140" preserveAspectRatio="none" aria-hidden="true">${motifSvgBody(preset.motif, preset.lineHex, preset.accent)}</svg>
  </span>`;
}

export function buildCoverStyleAttr(book, fallbackIndex = 0) {
  const { preset } = resolveBookCover(book, fallbackIndex);
  return `--bc-bg:${preset.bg};--bc-fg:${preset.fg};--bc-accent:${preset.accent};--bc-line:${preset.line};`;
}

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// High-resolution 800×1200 EPUB 3 SVG matching the exact cohesive lockup & balanced long-title wrapping
export function buildEpubCoverSvg(book, authorOverride = '') {
  const { preset, pos, dir, showAuthor } = resolveBookCover(book, 0);
  const rawTitle = String(book?.title || '未命名作品').trim();
  const displayTitle = rawTitle.length > 22 ? `${rawTitle.slice(0, 21)}…` : rawTitle;
  const author = showAuthor ? String(authorOverride || book?.author || '').trim().slice(0, 20) : '';

  const nodes = [];
  if (dir === 'vertical') {
    const cols = splitBalancedLines(displayTitle, 3, 8);
    const fSize = displayTitle.length > 10 ? 54 : displayTitle.length > 5 ? 62 : 70;
    const colGap = fSize + 18;
    const startY = pos.startsWith('top') ? 160 : pos === 'center' ? 300 : 460;
    const baseRightX = pos.endsWith('left') ? (150 + (cols.length - 1) * colGap) : pos.endsWith('right') ? 650 : (400 + ((cols.length - 1) * colGap) / 2);
    cols.forEach((col, i) => {
      const cx = baseRightX - i * colGap;
      nodes.push(`<text x="${cx}" y="${startY}" writing-mode="tb" glyph-orientation-vertical="0" font-family="serif" font-size="${fSize}" font-weight="700" letter-spacing="8" fill="${preset.fg}">${xmlEsc(col)}</text>`);
    });
    if (author) {
      const isLeft = pos.endsWith('left');
      const ax = isLeft ? (baseRightX + 62) : (baseRightX - (cols.length - 1) * colGap - 62);
      const ay = startY + Math.max(240, Math.max(...cols.map((c) => c.length)) * (fSize + 8) - 20);
      nodes.push(`<text x="${ax}" y="${Math.min(1060, ay)}" text-anchor="end" writing-mode="tb" font-family="sans-serif" font-size="28" letter-spacing="6" fill="${preset.fg}" opacity="0.78">${xmlEsc(author)}</text>`);
    }
  } else {
    const lines = splitBalancedLines(displayTitle, 3, 9);
    const fSize = displayTitle.length > 12 ? 48 : displayTitle.length > 6 ? 56 : 68;
    const lineH = Math.round(fSize * 1.32);
    const totalH = lines.length * lineH + (author ? 74 : 0);
    const anchor = pos.endsWith('left') ? 'start' : pos.endsWith('right') ? 'end' : 'middle';
    const x = pos.endsWith('left') ? 108 : pos.endsWith('right') ? 692 : 400;
    let y0 = pos.startsWith('top') ? 190 : pos === 'center' ? Math.round((1200 - totalH) / 2) + fSize : (1060 - totalH + fSize);
    lines.forEach((ln, i) => {
      nodes.push(`<text x="${x}" y="${y0 + i * lineH}" text-anchor="${anchor}" font-family="serif" font-size="${fSize}" font-weight="700" letter-spacing="4" fill="${preset.fg}">${xmlEsc(ln)}</text>`);
    });
    if (author) {
      const ruleY = y0 + (lines.length - 1) * lineH + 34;
      const rx1 = anchor === 'start' ? x : anchor === 'end' ? x - 76 : x - 38;
      nodes.push(`<line x1="${rx1}" y1="${ruleY}" x2="${rx1 + 76}" y2="${ruleY}" stroke="${preset.fg}" stroke-width="2" opacity="0.4"/>`);
      nodes.push(`<text x="${x}" y="${ruleY + 46}" text-anchor="${anchor}" font-family="sans-serif" font-size="28" letter-spacing="5" fill="${preset.fg}" opacity="0.8">${xmlEsc(author)}</text>`);
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 1200" width="800" height="1200">
  <rect width="800" height="1200" fill="${preset.bg}"/>
  <g transform="scale(8, 8.5714)">${motifSvgBody(preset.motif, preset.lineHex, preset.accent)}</g>
  ${nodes.join('\n  ')}
</svg>`;
}
