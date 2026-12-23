// Shared design tokens, album themes, UI modes, and emblem constants for 墨笺
import { escapeHtml } from './utils.js';

export const PAPER_PRESETS = [
  { id: 'pure',     name: '纸本', mode: 'light', bg: '#F7F5F0', fg: '#232220', rule: '#DCD7CC', accent: '#B8423A' },
  { id: 'hifi',     name: '黄书', mode: 'light', cover: 'hifi', bg: '#F8EEAA', fg: '#1C180B', rule: '#D5C468', accent: '#B6323C' },
  { id: 'chiffon',  name: '雾桃', mode: 'light', bg: '#FAF4F5', fg: '#261D20', rule: '#DECED2', accent: '#BC415B' },
  { id: 'shinsho',  name: '新书', mode: 'light', bg: '#F3EFE5', fg: '#26221B', rule: '#D1C8B4', accent: '#A63A32' },
  { id: 'acetate',  name: '薄荷', mode: 'light', bg: '#EDF3F2', fg: '#192626', rule: '#C5D5D3', accent: '#1E757D' },
  { id: 'butter',   name: '淡黄', mode: 'light', bg: '#FAF4E1', fg: '#272213', rule: '#D7CCA8', accent: '#A95424' },
  { id: 'sky',      name: '晴空', mode: 'light', bg: '#EFF4FA', fg: '#1B232E', rule: '#C4D0E0', accent: '#2D5CA6' },
  { id: 'matcha',   name: '若草', mode: 'light', bg: '#EDF3EB', fg: '#1E281E', rule: '#C3D1BE', accent: '#3B7347' },
  { id: 'ash',      name: '素灰', mode: 'light', bg: '#ECECE9', fg: '#222221', rule: '#CBCBC4', accent: '#B03D45' },
  { id: 'jingle',   name: '天声', mode: 'dark',  cover: 'jingle', bg: '#111111', fg: '#E2E2DE', rule: '#303030', accent: '#D6575D' },
  { id: 'oled',     name: '纯黑', mode: 'dark',  bg: '#000000', fg: '#DCDCD6', rule: '#242424', accent: '#D65B5B' },
  { id: 'night',    name: '夜空', mode: 'dark',  bg: '#181817', fg: '#DDDAD2', rule: '#343430', accent: '#CF645D' },
  { id: 'slate',    name: '午夜', mode: 'dark',  bg: '#131822', fg: '#D5DCE8', rule: '#303B50', accent: '#689CE0' },
  { id: 'forest',   name: '深林', mode: 'dark',  bg: '#121A16', fg: '#D5E0D8', rule: '#2E4037', accent: '#6BB484' },
  { id: 'espresso', name: '墨咖', mode: 'dark',  bg: '#1A1613', fg: '#E0D6C9', rule: '#413831', accent: '#CF885A' },
];

export const UI_MODES = [
  { id: 'hybrid',  label: '综合模式',   desc: '看书架、目录时用温暖纸本；打开正文写作时切回纯净画布，兼顾氛围与专注' },
  { id: 'journal', label: '纸本手账',   desc: '从书架到正文都是温暖纸本与衬线标题，更有翻阅实体笔记本的感觉' },
  { id: 'native',  label: '原生轻工具', desc: '全局都是干净纯白与现代无衬线字体，像简洁记事工具一样利落高效' },
];

export const KIND_CODES = { chapter: '章', outline: '纲', character: '人', world: '设', idea: '片' };
export const STATUS_CODES = { draft: '草稿', wip: '写作中', done: '已完成' };

export const EMPTY_SVG = `<svg class="empty-glyph" width="54" height="54" viewBox="0 0 54 54" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
  <rect x="11" y="9" width="32" height="36"/>
  <circle cx="34" cy="18" r="3.2"/>
  <line x1="17" y1="27" x2="31" y2="27"/>
  <line x1="17" y1="33" x2="26" y2="33"/>
  <path d="M8 14 L15 11" stroke-width="2.5"/>
  <circle cx="39" cy="40" r="2.4" fill="var(--accent)" stroke="none"/>
</svg>`;

export const NAME_CATEGORIES = [
  ['modern', '现代'],
  ['classic', '古风'],
  ['place', '地名'],
  ['sect', '门派'],
  ['west', '欧美名'],
  ['west_place', '欧美地名'],
];

export function renderNameGridHtml(list, cat, dataAttr) {
  const wide = cat === 'west' || cat === 'west_place';
  return `<div class="name-grid ${wide ? 'is-wide' : ''}">${list.map((it) => {
    const label = typeof it === 'string' ? it : it.text;
    const sub = typeof it === 'string' ? '' : (it.sub || '');
    return `<button type="button" class="name-chip" ${dataAttr}="${escapeHtml(label)}">
      <span>${escapeHtml(label)}</span>
      ${sub ? `<span class="name-chip-sub">${escapeHtml(sub)}</span>` : ''}
    </button>`;
  }).join('')}</div>`;
}
