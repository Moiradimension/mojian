// 墨笺 MR-001 v3 — Complete P0 + P1 + P2 Application Controller
// Visual System: 相対性理論 / みらいレコーズ / SPREAD Editorial Minimalism
import { LocalStore, STATUS_LABELS, KIND_LABELS, CLUE_LABELS } from './storage.js';
import { SyncEngine } from './sync.js';
import { renderQrSvg } from './qr.js';
import { computeLineDiff, buildDiffHunks, splitTxtIntoChapters, generateNameEntries } from './diff.js';
import { buildEpubBytes, buildDocxBytes, buildWordDocHtml, PLATFORM_PRESETS, formatForPlatform } from './epub.js';
import { extractDocumentText } from './docx.js';
import { proofreadChapter, verifyLibraryIntegrity } from './proofread.js';
import {
  countNovelWords,
  countHanOnly,
  countParagraphs,
  formatRelativeTime,
  formatNumber,
  escapeHtml,
  stripForPreview,
  beautifyNovelText,
  copyText,
  downloadTextFile,
  downloadBinaryFile,
  hapticTap,
  hashPin,
  verifyPin,
  encryptE2eePayload,
  decryptE2eePayload,
  isImeComposing,
  formatBookAsTxt,
  formatBookAsMarkdown,
  uid,
} from './utils.js';

const store = new LocalStore();
let sync = null;

const ui = {
  view: 'shelf',
  prevView: 'shelf',
  activeBookId: null,
  activeBookTab: 'chapter',
  activeEntryId: null,
  worldFilter: 'all', // all | planted | resolved | pending
  refOpenDesktop: false,
  refTab: 'outline',  // outline | character | world | anno | names | neighbors
  searchQuery: '',
  focusMode: false,
  selectedLanIdx: 0,
  qrMode: 'web',      // web | apk
  lastToastMsg: '',
  toastTimer: null,
  autoSnapTimer: null,
  lastAutoSnapHash: '',
  // Compact delta-based undo stack (stores patch ops instead of 80 full chapter copies!)
  undoBase: '',
  undoOps: [],        // [{ start, removed, inserted }]
  redoOps: [],
  suppressUndo: false,
  lastSnapText: '',
  lastUndoAt: 0,
  findMatches: [],
  findIndex: 0,
  lastLightPaper: 'pure',
  lastDarkPaper: 'night',
  themeFilter: 'all', // all | light | dark
  // Pomodoro focus timer
  timerEndAt: null,
  timerInterval: null,
  // Name generator state
  nameCat: 'modern',
  nameList: [],
  // Drag reorder & long-form view states
  dragEntryId: null,
  timelineSort: 'order', // order | story
  compareEntryId: '',
  // Lock state
  unlocked: false,
  unlockedBooks: new Set(),
  hiddenAt: 0,
  isComposing: false,
  ttsActive: false,
  loadedFontFaces: new Map(),
};

const PAPER_PRESETS = [
  { id: 'pure',     code: '01', name: '白紙', mode: 'light', bg: '#FDFDFB', fg: '#090909', rule: '#C8C8BE', accent: '#D62E4C' },
  { id: 'hifi',     code: '封面', name: '黄书', mode: 'light', cover: 'hifi', coverMark: '33:21', bg: '#FBF0A8', fg: '#090909', rule: '#CBB84E', accent: '#C9283E' },
  { id: 'chiffon',  code: '03', name: '霧桃', mode: 'light', bg: '#FAF5F6', fg: '#130D0E', rule: '#D5C3C6', accent: '#C83D5B' },
  { id: 'shinsho',  code: '04', name: '新書', mode: 'light', bg: '#F3EFE5', fg: '#0F0E0A', rule: '#C7BEA8', accent: '#C22C3D' },
  { id: 'acetate',  code: '05', name: '薄荷', mode: 'light', bg: '#ECF3F2', fg: '#081111', rule: '#B8CBC9', accent: '#007A86' },
  { id: 'butter',   code: '06', name: '淡黄', mode: 'light', bg: '#FAF5E1', fg: '#141106', rule: '#CEC39B', accent: '#B8501A' },
  { id: 'sky',      code: '07', name: '晴空', mode: 'light', bg: '#EFF4FA', fg: '#0A1018', rule: '#B9C8DC', accent: '#2757B8' },
  { id: 'matcha',   code: '08', name: '若草', mode: 'light', bg: '#ECF3EA', fg: '#0C140C', rule: '#B8C8B4', accent: '#2F6E3E' },
  { id: 'ash',      code: '09', name: '素灰', mode: 'light', bg: '#EAEAE7', fg: '#080808', rule: '#BBBBB3', accent: '#D62E4C' },
  { id: 'jingle',   code: '封面', name: '天声', mode: 'dark',  cover: 'jingle', coverMark: '!', bg: '#070707', fg: '#F4F4EF', rule: '#303030', accent: '#FF3B4E' },
  { id: 'oled',     code: '11', name: '纯黑', mode: 'dark',  bg: '#000000', fg: '#EAEAE4', rule: '#242424', accent: '#FF4D67' },
  { id: 'night',    code: '12', name: '夜空', mode: 'dark',  bg: '#0A0B0E', fg: '#ECECE6', rule: '#343945', accent: '#FF5573' },
  { id: 'slate',    code: '13', name: '午夜', mode: 'dark',  bg: '#101520', fg: '#E6ECF5', rule: '#324159', accent: '#5BB6FF' },
  { id: 'forest',   code: '14', name: '深林', mode: 'dark',  bg: '#0E1612', fg: '#E5EFE8', rule: '#30453A', accent: '#6CD19B' },
  { id: 'espresso', code: '15', name: '墨咖', mode: 'dark',  bg: '#171310', fg: '#EFE6DA', rule: '#443931', accent: '#E8925C' },
];

const KIND_CODES = { chapter: '章', outline: '纲', character: '人', world: '设', idea: '片' };
const STATUS_CODES = { draft: '草稿', wip: '写作中', done: '已完成' };

// Original deadpan geometric monoline emblems (cold geometry × light whimsy)
const EMPTY_SVG = `<svg class="empty-glyph" width="54" height="54" viewBox="0 0 54 54" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
  <rect x="11" y="9" width="32" height="36"/>
  <circle cx="34" cy="18" r="3.2"/>
  <line x1="17" y1="27" x2="31" y2="27"/>
  <line x1="17" y1="33" x2="26" y2="33"/>
  <path d="M8 14 L15 11" stroke-width="2.5"/>
  <circle cx="39" cy="40" r="2.4" fill="var(--accent)" stroke="none"/>
</svg>`;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const isDesktop = () => window.matchMedia('(min-width: 960px)').matches;
const isNightMode = () => (PAPER_PRESETS.find((p) => p.id === store.settings.paper)?.mode === 'dark');
const isApkMode = () => location.hostname === 'appassets.androidplatform.net' || Boolean(globalThis.AndroidBridge);
const pad2 = (n) => String(Number(n) + 1).padStart(2, '0');
const pad3 = (n) => String(Number(n) + 1).padStart(3, '0');

function tap(style = 'light') {
  if (store.settings.haptics !== false) hapticTap(style);
}

function syncStatusCode(status) {
  return { synced: '已同步', syncing: '同步中', pending: '待同步', conflict: '有冲突', 'needs-pair': '未配对' }[status] || '仅本地';
}

function toast(message, durationMs = 2400) {
  const el = $('#toastLive');
  if (!el) return;
  let text = String(message || '');
  if (text === ui.lastToastMsg) text += '\u00A0';
  ui.lastToastMsg = text;
  if (ui.toastTimer) clearTimeout(ui.toastTimer);
  el.textContent = text;
  el.hidden = false;
  ui.toastTimer = setTimeout(() => { el.hidden = true; el.textContent = ''; }, durationMs);
}

// ---------------------------------------------------------------------------
// Custom Font Loader (IndexedDB FontFace)
// ---------------------------------------------------------------------------
async function registerCustomFont(rec) {
  if (!rec?.buffer || ui.loadedFontFaces.has(rec.id)) return;
  try {
    const fam = `MJFont_${rec.id.replace(/[^a-zA-Z0-9]/g, '')}`;
    const ff = new FontFace(fam, rec.buffer.slice(0));
    await ff.load();
    document.fonts.add(ff);
    ui.loadedFontFaces.set(rec.id, fam);
  } catch (err) {
    console.warn('[font] load failed', err);
  }
}

async function initCustomFonts() {
  const list = await store.loadCustomFonts();
  for (const rec of list) await registerCustomFont(rec);
}

// ---------------------------------------------------------------------------
// Appearance & Day / Night Toggle
// ---------------------------------------------------------------------------
function applySettings() {
  const s = store.settings;
  const paperMap = { warm: 'shinsho', sepia: 'shinsho', green: 'acetate' };
  const paper = paperMap[s.paper] || (PAPER_PRESETS.some((p) => p.id === s.paper) ? s.paper : 'pure');
  if (paper !== s.paper) s.paper = paper;
  const preset = PAPER_PRESETS.find((p) => p.id === paper) || PAPER_PRESETS[0];
  if (preset.mode === 'dark') ui.lastDarkPaper = preset.id;
  else ui.lastLightPaper = preset.id;

  const root = document.documentElement;
  root.setAttribute('data-paper', paper);
  try { localStorage.setItem('mojian:paper', paper); } catch { /* ignore */ }

  const fontVal = s.fontFamily || 'sans';
  if (fontVal.startsWith('custom:')) {
    const fid = fontVal.slice(7);
    const fam = ui.loadedFontFaces.get(fid);
    if (fam) {
      root.setAttribute('data-font', 'custom');
      root.style.setProperty('--font-editor', `"${fam}", var(--font-sans)`);
    } else {
      root.setAttribute('data-font', 'sans');
      root.style.removeProperty('--font-editor');
    }
  } else {
    root.setAttribute('data-font', fontVal);
    root.style.removeProperty('--font-editor');
  }

  root.style.setProperty('--editor-size', `${s.fontSizeRem || 1.0625}rem`);
  root.style.setProperty('--editor-lh', String(s.lineHeight || 1.9));
  root.style.setProperty('--editor-max-w', { narrow: '36rem', normal: '44rem', wide: '56rem' }[s.focusWidth] || '44rem');
  root.style.setProperty('--ref-pane-w', `${Math.max(240, Math.min(560, Number(s.refPaneWidth) || 320))}px`);

  const isDark = preset.mode === 'dark';
  $('#metaThemeColor')?.setAttribute('content', preset.bg);
  $$('.theme-glyph').forEach((el) => { el.textContent = isDark ? '昼' : '夜'; });

  if (globalThis.AndroidBridge?.setTheme) {
    try { globalThis.AndroidBridge.setTheme(preset.bg, isDark); } catch { /* ignore */ }
  }

  const pb = $('#punctBar');
  if (pb) pb.hidden = !s.showPunctBar || ui.focusMode;
  renderPunctToolbar();
}

function toggleDayNight() {
  tap('light');
  const next = isNightMode() ? (ui.lastLightPaper || 'pure') : (ui.lastDarkPaper || 'night');
  const nextPreset = PAPER_PRESETS.find((p) => p.id === next) || PAPER_PRESETS[0];
  store.updateSettings({ paper: next });
  applySettings();
  toast(`${nextPreset.mode === 'dark' ? '夜间' : '日间'} · ${nextPreset.name}`);
}

// ---------------------------------------------------------------------------
// Unified Opening Splash & Password Lock Curtain
// ---------------------------------------------------------------------------
const NAME_CATEGORIES = [
  ['modern', '现代'],
  ['classic', '古风'],
  ['place', '地名'],
  ['sect', '门派'],
  ['west', '欧美名'],
  ['west_place', '欧美地名'],
];

function renderNameGridHtml(list, cat, dataAttr) {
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

function canBiometric() {
  try { return Boolean(globalThis.AndroidBridge?.canUseBiometric?.()); } catch { return false; }
}

function syncWidget() {
  if (!globalThis.AndroidBridge?.updateWidgetStats) return;
  try {
    const today = store.getTodayStats();
    const streak = store.getStreakDays();
    const last = store.state.lastEntryId ? store.state.entries[store.state.lastEntryId] : null;
    const title = last && !last.deletedAt && !last.purged ? (last.title || '无题') : '';
    globalThis.AndroidBridge.updateWidgetStats(today.words, today.goal, streak, title);
  } catch { /* ignore */ }
}

function showBootLockState() {
  const scr = $('#bootScreen');
  if (!scr) return;
  ui.unlocked = false;
  ui.unlockedBooks.clear();
  scr.hidden = false;
  scr.classList.remove('is-exiting', 'is-shake');
  scr.classList.add('is-locked');
  if ($('#bootCaption')) $('#bootCaption').textContent = '请输入密码解锁';
  const lf = $('#lockForm');
  if (lf) lf.hidden = false;
  $('#lockPinInput').value = '';
  $('#lockError').hidden = true;
  const bioBtn = $('#bioUnlockBtn');
  const showBio = Boolean(store.settings.useBiometric && canBiometric());
  if (bioBtn) bioBtn.hidden = !showBio;
  setTimeout(() => {
    if (showBio) triggerBiometricUnlock();
    else $('#lockPinInput')?.focus();
  }, 120);
}

function triggerBiometricUnlock() {
  if (!globalThis.AndroidBridge?.promptBiometric) return;
  globalThis.__mojianBiometricResult = (ok) => {
    if (ok) {
      store.updateSettings({ lockFailCount: 0, lockCooldownUntil: 0 });
      tap('light');
      dismissBootScreen();
      if (globalThis.__pendingMojianShare) {
        const sh = globalThis.__pendingMojianShare; globalThis.__pendingMojianShare = null;
        globalThis.__mojianShareText?.(sh.subject, sh.text);
      }
    }
  };
  globalThis.AndroidBridge.promptBiometric('解锁墨笺', '验证指纹或面容进入');
}

function checkBookUnlocked(bookId) {
  const book = store.state.books[bookId];
  if (!book?.locked || ui.unlockedBooks.has(bookId) || !store.settings.appLockHash) return true;
  openModal({
    title: `已加锁 · ${book.title}`,
    bodyHtml: `<label for="bkPinI" class="field-label">输入密码解锁此作品</label><input id="bkPinI" type="password" inputmode="numeric" maxlength="8" class="full-input mono" autofocus /><p id="bkPinErr" class="error-note" hidden></p>`,
    footerHtml: `${(store.settings.useBiometric && canBiometric()) ? `<button type="button" class="btn-secondary" id="bkBioBtn" style="margin-inline-end:auto;">指纹解锁</button>` : ''}<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">解锁</button>`,
    onMount: (form, dlg) => {
      $('#bkBioBtn', form)?.addEventListener('click', () => {
        globalThis.__mojianBiometricResult = (ok) => {
          if (ok) { ui.unlockedBooks.add(bookId); dlg.close(); navigate('book', { bookId, bookTab: 'chapter' }); }
        };
        globalThis.AndroidBridge?.promptBiometric?.('解锁私密作品', book.title);
      });
    },
    onSubmit: async (form) => {
      const ok = await verifyPin($('#bkPinI', form).value.trim(), store.settings.appLockHash);
      if (!ok) { const e = $('#bkPinErr', form); e.textContent = '密码不正确'; e.hidden = false; return false; }
      ui.unlockedBooks.add(bookId);
      navigate('book', { bookId, bookTab: 'chapter' });
    },
  });
  return false;
}

function dismissBootScreen() {
  const scr = $('#bootScreen');
  if (!scr || scr.hidden) return;
  ui.unlocked = true;
  scr.classList.remove('is-locked', 'is-shake');
  if ($('#lockForm')) $('#lockForm').hidden = true;
  scr.classList.add('is-exiting');
  const finish = () => {
    scr.hidden = true;
    scr.classList.remove('is-exiting');
  };
  // Always include timer fallback for reduced motion or skipped transitions
  let done = false;
  const once = () => { if (done) return; done = true; finish(); };
  if (typeof scr.getAnimations === 'function' && scr.getAnimations().length === 0) {
    setTimeout(once, 220);
  } else {
    scr.addEventListener('transitionend', once, { once: true });
    setTimeout(once, 420);
  }
}

function maybeLockApp() {
  if (!store.settings.appLockHash) {
    ui.unlocked = true;
    const scr = $('#bootScreen');
    if (scr && scr.classList.contains('is-locked')) dismissBootScreen();
    return;
  }
  showBootLockState();
}

// ---------------------------------------------------------------------------
// Telemetry & Modals
// ---------------------------------------------------------------------------
function updateSyncBadges() {
  const status = sync?.status || 'offline';
  const code = syncStatusCode(status);
  for (const d of [$('#desktopSyncBadge .led-dot'), $('#editorSyncBtn .led-dot')]) {
    if (d) d.setAttribute('data-status', status);
  }
  if ($('#desktopSyncBadge .sync-label')) $('#desktopSyncBadge .sync-label').textContent = code;
  if ($('#editorSyncText')) $('#editorSyncText').textContent = code;
  if ($('#mobSyncDot')) $('#mobSyncDot').hidden = !(status === 'conflict' || status === 'needs-pair' || status === 'pending');
}

function openModal({ title, bodyHtml, footerHtml, onMount, onSubmit }) {
  const dlg = $('#modalDialog'), form = $('#modalForm');
  $('#modalTitle').textContent = title || '提示';
  $('#modalBody').innerHTML = bodyHtml || '';
  $('#modalFooter').innerHTML = footerHtml || `<button type="submit" value="ok" class="btn-primary">确定</button>`;
  form.onsubmit = async (e) => {
    if (e.submitter?.value === 'cancel') return;
    if (onSubmit) {
      e.preventDefault();
      const res = await onSubmit(form, dlg);
      if (res !== false) dlg.close('ok');
    }
  };
  dlg.onclose = () => { dlg.returnValue = ''; form.onsubmit = null; };
  if (!dlg.open) dlg.showModal();
  if (onMount) onMount(form, dlg);
}

// Dedicated #confirmDialog prevents async `close` events from colliding with #modalDialog
function confirmModal(title, message, confirmText = '确定', isDanger = false) {
  return new Promise((resolve) => {
    const dlg = $('#confirmDialog');
    $('#confirmTitle').textContent = title || '确认';
    $('#confirmBody').innerHTML = `<p class="muted-note" style="color:var(--ink);font-size:0.9rem;">${escapeHtml(message)}</p>`;
    $('#confirmFooter').innerHTML = `<button type="submit" value="cancel" class="btn-secondary" autofocus>取消</button><button type="submit" value="ok" class="${isDanger ? 'btn-danger' : 'btn-primary'}">${escapeHtml(confirmText)}</button>`;
    dlg.returnValue = '';
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      const confirmed = dlg.returnValue === 'ok';
      dlg.returnValue = '';
      resolve(confirmed);
    };
    dlg.addEventListener('close', onClose, { once: true });
    if (!dlg.open) dlg.showModal();
  });
}

// ---------------------------------------------------------------------------
// Platform Fallbacks, Resizable Ref Splitter & Android Deep Link / Back
// ---------------------------------------------------------------------------
function installPlatformFallbacks() {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, d) => { const r = d.getBoundingClientRect(); return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom; };
    for (const d of $$('dialog[closedby="any"]')) {
      let downOut = false;
      d.addEventListener('pointerdown', (e) => { downOut = outside(e, d); });
      d.addEventListener('pointerup', (e) => { if (downOut && outside(e, d)) d.close(); });
    }
  }

  document.addEventListener('click', (e) => {
    const cb = e.target.closest('[data-close-dialog]');
    if (cb) { document.getElementById(cb.dataset.closeDialog)?.close?.(); return; }
    if (e.target.closest('[data-theme-toggle]')) toggleDayNight();
  });

  // Popover fallback for older WebViews
  const menu = $('#editorMoreMenu'), moreBtn = $('#editorMoreBtn');
  const hasPopover = Object.hasOwn(HTMLElement.prototype, 'popover');
  if (menu && moreBtn) {
    const posMenu = () => {
      const t = moreBtn.getBoundingClientRect(), m = menu.getBoundingClientRect();
      const below = t.bottom + m.height + 8 <= innerHeight;
      menu.style.top = `${below ? t.bottom + 4 : Math.max(8, t.top - m.height - 4)}px`;
      menu.style.left = `${Math.max(8, Math.min(t.right - m.width, innerWidth - m.width - 8))}px`;
      menu.style.bottom = 'auto'; menu.style.right = 'auto';
    };
    if (hasPopover) {
      menu.addEventListener('toggle', ({ newState }) => {
        moreBtn.setAttribute('aria-expanded', String(newState === 'open'));
        if (newState === 'open' && !CSS.supports('position-area', 'block-end')) posMenu();
      });
    } else {
      const closeMenu = () => { menu.classList.remove('is-open'); moreBtn.setAttribute('aria-expanded', 'false'); };
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (menu.classList.contains('is-open')) { closeMenu(); return; }
        menu.classList.add('is-open'); moreBtn.setAttribute('aria-expanded', 'true'); posMenu();
      });
      document.addEventListener('click', (e) => {
        if (menu.classList.contains('is-open') && !menu.contains(e.target) && e.target !== moreBtn) closeMenu();
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menu.classList.contains('is-open')) closeMenu(); });
      menu._fallbackClose = closeMenu;
    }
  }

  // Draggable Desktop Ref Pane Resize Handle
  const handle = $('#refResizeHandle');
  if (handle) {
    let dragging = false;
    handle.addEventListener('pointerdown', (e) => {
      dragging = true; handle.setPointerCapture(e.pointerId);
      document.body.style.userSelect = 'none';
    });
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const nextW = Math.max(240, Math.min(560, window.innerWidth - e.clientX));
      document.documentElement.style.setProperty('--ref-pane-w', `${nextW}px`);
      store.updateSettings({ refPaneWidth: nextW });
    });
    const endDrag = () => { dragging = false; document.body.style.userSelect = ''; };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
  }

  // Android Back Button / Predictive Back Handler
  globalThis.__mojianBack = () => {
    const boot = $('#bootScreen');
    if (boot && !boot.hidden && boot.classList.contains('is-locked')) return false;
    const openDialog = $$('dialog[open]').pop();
    if (openDialog && openDialog.id !== 'pairDialog') { openDialog.close(); return true; }
    const m = $('#editorMoreMenu');
    if (m?.matches?.(':popover-open')) { m.hidePopover(); return true; }
    if (m?.classList?.contains('is-open')) { m._fallbackClose?.(); return true; }
    if (ui.focusMode) { applyEditorAction('focus'); return true; }
    if (ui.view === 'editor') {
      const ent = store.state.entries[ui.activeEntryId];
      if (ent?.bookId && store.state.books[ent.bookId]) navigate('book', { bookId: ent.bookId, bookTab: ent.kind === 'idea' ? 'chapter' : ent.kind });
      else if (ent?.kind === 'idea') navigate('ideas');
      else navigate('shelf');
      return true;
    }
    if (ui.view !== 'shelf') { navigate('shelf'); return true; }
    return false;
  };

  // Android Deep Link Handler (mojian://pair?... & mojian://open?...)
  globalThis.__mojianDeepLink = async (rawUrl) => {
    try {
      const u = new URL(rawUrl);
      if (u.host === 'pair') {
        const srv = u.searchParams.get('url') || '';
        const tok = u.searchParams.get('token') || '';
        if (srv && tok) {
          store.updateSettings({ syncServerUrl: srv.replace(/\/+$/, ''), syncToken: tok });
          await store.flush();
          await sync.fetchInfo();
          sync.connectEvents();
          await sync.syncNow({ manual: true });
          toast('已扫码连接电脑');
          renderCurrentView(); renderSidebarTree();
        }
      } else if (u.host === 'open') {
        const view = u.searchParams.get('view');
        const action = u.searchParams.get('action');
        if (view === 'ideas') navigate('ideas');
        else if (action === 'continue') {
          const last = store.state.lastEntryId && store.state.entries[store.state.lastEntryId];
          if (last && !last.deletedAt) navigate('editor', { entryId: last.id });
        }
      }
    } catch { /* ignore */ }
  };

  // Android System Share Target (ACTION_SEND text/plain -> 断片)
  globalThis.__mojianShareText = async (subject, rawText) => {
    const text = String(rawText || '').trim();
    if (!text) return;
    if (store.settings.appLockHash && !ui.unlocked) {
      globalThis.__pendingMojianShare = { subject, text };
      return;
    }
    const title = (String(subject || '').trim() || text.split('\n')[0]).slice(0, 24) || '分享断片';
    store.createEntry({ bookId: null, volumeId: null, title, content: text, kind: 'idea', status: 'draft' });
    await store.flush();
    sync?.scheduleSync(300);
    navigate('ideas');
    toast('已从分享收入断片');
  };
}

function installKeyboardViewportHandler() {
  const vv = window.visualViewport;
  if (!vv) return;
  const syncHeight = () => {
    const pane = $('#viewEditor');
    if (!pane || pane.hidden) return;
    const kbHeight = window.innerHeight - vv.height;
    if (kbHeight > 110 && !isDesktop()) {
      pane.classList.add('keyboard-open');
      pane.style.height = `${vv.height}px`;
      pane.style.transform = `translateY(${vv.offsetTop}px)`;
    } else {
      pane.classList.remove('keyboard-open');
      pane.style.height = '';
      pane.style.transform = '';
    }
  };
  vv.addEventListener('resize', syncHeight);
  vv.addEventListener('scroll', syncHeight);
  window.addEventListener('orientationchange', () => setTimeout(syncHeight, 200));
}

// ---------------------------------------------------------------------------
// Pomodoro Focus Timer
// ---------------------------------------------------------------------------
function startFocusTimer(minutes) {
  if (ui.timerInterval) clearInterval(ui.timerInterval);
  if (!minutes) {
    ui.timerEndAt = null;
    $('#timerChip').hidden = true;
    $('#focusTimerBadge').textContent = '';
    return;
  }
  ui.timerEndAt = Date.now() + minutes * 60_000;
  const tick = () => {
    if (!ui.timerEndAt) return;
    const left = Math.max(0, ui.timerEndAt - Date.now());
    const mm = String(Math.floor(left / 60000)).padStart(2, '0');
    const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
    const str = `${mm}:${ss}`;
    $('#timerChip').textContent = str;
    $('#timerChip').hidden = false;
    $('#focusTimerBadge').textContent = `${str} · `;
    if (left === 0) {
      clearInterval(ui.timerInterval); ui.timerInterval = null; ui.timerEndAt = null;
      tap('strong');
      toast('本轮拼字完成，休息一下吧', 5000);
      $('#timerChip').hidden = true;
      $('#focusTimerBadge').textContent = '';
    }
  };
  tick();
  ui.timerInterval = setInterval(tick, 1000);
}

// ---------------------------------------------------------------------------
// Compact Patch Undo / Redo Engine (avoids storing 80 full chapter copies!)
// ---------------------------------------------------------------------------
function diffSimplePatch(prev, next) {
  if (prev === next) return null;
  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) start++;
  let endPrev = prev.length;
  let endNext = next.length;
  while (endPrev > start && endNext > start && prev.charCodeAt(endPrev - 1) === next.charCodeAt(endNext - 1)) {
    endPrev--; endNext--;
  }
  return { start, removed: prev.slice(start, endPrev), inserted: next.slice(start, endNext) };
}

function updateUndoButtons() {
  $('#btnUndo')?.setAttribute('aria-disabled', String(ui.undoOps.length === 0));
  $('#btnRedo')?.setAttribute('aria-disabled', String(ui.redoOps.length === 0));
}

function resetUndo(text) {
  ui.undoOps = [];
  ui.redoOps = [];
  ui.lastSnapText = String(text ?? '');
  ui.lastUndoAt = 0;
  updateUndoButtons();
}

function recordUndo(nextText) {
  if (ui.suppressUndo) return;
  const now = Date.now();
  const patch = diffSimplePatch(ui.lastSnapText, nextText);
  if (!patch) return;
  const last = ui.undoOps[ui.undoOps.length - 1];
  // Merge rapid sequential single-char inserts within 600ms
  if (last && now - ui.lastUndoAt < 600 && !patch.removed && !last.removed && patch.start === last.start + last.inserted.length && patch.inserted.length <= 2) {
    last.inserted += patch.inserted;
  } else {
    ui.undoOps.push(patch);
    if (ui.undoOps.length > 200) ui.undoOps.shift();
  }
  ui.redoOps = [];
  ui.lastSnapText = nextText;
  ui.lastUndoAt = now;
  updateUndoButtons();
}

function performUndo() {
  const op = ui.undoOps.pop();
  if (!op) { toast('无更早记录'); return; }
  const ta = $('#editorTextarea');
  const cur = ta.value;
  const next = cur.slice(0, op.start) + op.removed + cur.slice(op.start + op.inserted.length);
  ui.redoOps.push(op);
  ui.suppressUndo = true;
  ta.value = next;
  ta.setSelectionRange(op.start + op.removed.length, op.start + op.removed.length);
  ui.lastSnapText = next;
  ui.suppressUndo = false;
  updateUndoButtons();
  commitEditorChange({ trackWords: false });
  toast('已撤回');
}

function performRedo() {
  const op = ui.redoOps.pop();
  if (!op) { toast('已至最新'); return; }
  const ta = $('#editorTextarea');
  const cur = ta.value;
  const next = cur.slice(0, op.start) + op.inserted + cur.slice(op.start + op.removed.length);
  ui.undoOps.push(op);
  ui.suppressUndo = true;
  ta.value = next;
  ta.setSelectionRange(op.start + op.inserted.length, op.start + op.inserted.length);
  ui.lastSnapText = next;
  ui.suppressUndo = false;
  updateUndoButtons();
  commitEditorChange({ trackWords: false });
  toast('已恢复');
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------
function navigate(view, opts = {}) {
  if (ui.view === 'editor' && view !== 'editor') leaveEditor();
  if (view !== 'editor') {
    ui.focusMode = false;
    $('#app').classList.remove('focus-mode');
    $('#focusExitFab').hidden = true;
    $('#viewEditor').classList.remove('keyboard-open');
    $('#viewEditor').style.height = '';
    $('#viewEditor').style.transform = '';
  }

  ui.prevView = ui.view;
  ui.view = view;
  if (opts.bookId !== undefined) ui.activeBookId = opts.bookId;
  if (opts.bookTab !== undefined) ui.activeBookTab = opts.bookTab;
  if (opts.entryId !== undefined) ui.activeEntryId = opts.entryId;

  const views = { shelf: $('#viewShelf'), book: $('#viewBook'), ideas: $('#viewIdeas'), search: $('#viewSearch'), sync: $('#viewSync'), editor: $('#viewEditor') };
  for (const [k, el] of Object.entries(views)) if (el) el.hidden = k !== view;
  $('#mobileNav').hidden = view === 'editor';

  const navKey = view === 'book' || view === 'editor' ? 'shelf' : view;
  for (const btn of $$('[data-nav]')) {
    if (btn.dataset.nav === navKey) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }

  updateDesktopRefVisibility();
  renderCurrentView();
  renderSidebarTree();
  updateSyncBadges();
  applySettings();
}

function renderCurrentView() {
  switch (ui.view) {
    case 'shelf':  renderShelf(); break;
    case 'book':   renderBookView(); break;
    case 'ideas':  renderIdeasView(); break;
    case 'search': renderSearchView(); break;
    case 'sync':   renderSyncView(); break;
    case 'editor': loadEditorEntry(ui.activeEntryId); break;
  }
}

function updateDesktopRefVisibility() {
  const pane = $('#desktopRefPane');
  if (!pane) return;
  const show = ui.view === 'editor' && isDesktop() && ui.refOpenDesktop && !ui.focusMode;
  pane.hidden = !show;
  $('#editorRefBtn')?.setAttribute('aria-expanded', String(show));
  if (show) renderRefPanelContent($('#desktopRefInner'));
}

// ---------------------------------------------------------------------------
// Desktop Sidebar Tree
// ---------------------------------------------------------------------------
function renderSidebarTree() {
  const tree = $('#sidebarTree');
  if (!tree) return;
  const books = store.listBooks();
  if (!books.length) {
    tree.innerHTML = `<div class="tree-section-label">作品</div><p class="muted-note" style="padding:0 1.15rem;">暂无作品。</p>`;
    return;
  }
  const html = [`<div class="tree-section-label">作品 (${String(books.length).padStart(2, '0')})</div>`];
  for (const b of books) {
    html.push(`<button type="button" class="tree-book-btn" data-open-book="${escapeHtml(b.id)}">
      <span class="tree-entry-title">${escapeHtml(b.title)}</span>
      <span class="tree-count">${formatNumber(store.bookWordCount(b.id))}</span>
    </button>`);
    if (ui.activeBookId === b.id || books.length === 1) {
      store.listEntries({ bookId: b.id, kind: 'chapter' }).slice(0, 20).forEach((ch, idx) => {
        const isActive = ui.view === 'editor' && ui.activeEntryId === ch.id;
        html.push(`<button type="button" class="tree-entry-btn ${isActive ? 'active' : ''}" data-open-entry="${escapeHtml(ch.id)}">
          <span class="tree-entry-title"><span class="mono" style="font-size:0.68rem;margin-right:0.35rem;opacity:0.65;">${pad3(idx)}</span>${escapeHtml(ch.title || '无题')}</span>
          <span class="tree-count">${ch.wordCount || 0}</span>
        </button>`);
      });
    }
  }
  tree.innerHTML = html.join('');
}

// ---------------------------------------------------------------------------
// View 1: Shelf Ledger + 35-Day Heatmap + Backup Reminder
// ---------------------------------------------------------------------------
function renderShelf() {
  const container = $('#viewShelf');
  const books = store.listBooks();
  const today = store.getTodayStats();
  const streak = store.getStreakDays();
  const pct = Math.min(100, Math.round((today.words / Math.max(1, today.goal)) * 100));
  const recents = store.listRecentEntries(6);
  const lastEntry = store.state.lastEntryId ? store.state.entries[store.state.lastEntryId] : null;
  const continueEntry = lastEntry && !lastEntry.deletedAt && !lastEntry.purged ? lastEntry : recents[0] || null;
  const trashCount = store.listTrash().length + store.listTrashBooks().length;
  const todayLabel = new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }).replace(/\//g, '.');
  const hmMode = store.settings.heatmapMode === '365' ? '365' : '35';
  const hmDays = store.getHeatmapDays(hmMode === '365' ? 364 : 35);
  const peakHour = store.getPeakWritingHour();
  syncWidget();
  const wdBoot = store.settings.webdavLocal;
  if (wdBoot?.autoBackup && wdBoot.url && wdBoot.username && wdBoot.password && globalThis.AndroidBridge?.webdavFetch) {
    sync?.runLocalWebdav('auto-sync', wdBoot).then((r) => {
      if (r?.merged?.added || r?.merged?.merged) { renderCurrentView(); renderSidebarTree(); toast('已自动从云端拉取更新'); }
    }).catch(() => {});
  }

  const lastSafeAt = Math.max(store.state.lastSyncAt || 0, store.state.lastBackupAt || 0, store.settings.webdavLocal?.lastSyncAt || 0);
  const daysSinceBackup = lastSafeAt ? Math.floor((Date.now() - lastSafeAt) / 86400000) : 0;
  const showBackupHint = isApkMode() && lastSafeAt > 0 && daysSinceBackup >= 7;

  const booksHtml = books.length
    ? books.map((b, i) => {
        const wc = store.bookWordCount(b.id);
        const chCount = store.listEntries({ bookId: b.id, kind: 'chapter' }).length;
        const noteCount = store.listEntries({ bookId: b.id, kind: 'character' }).length + store.listEntries({ bookId: b.id, kind: 'outline' }).length + store.listEntries({ bookId: b.id, kind: 'world' }).length;
        const prog = b.targetWords ? Math.min(100, Math.round((wc / b.targetWords) * 100)) : 0;
        return `<article class="folio-row">
          <div class="folio-num">${pad2(i)}</div>
          <div class="folio-main">
            <div class="folio-head">
              <button type="button" class="folio-title" data-open-book="${escapeHtml(b.id)}">${b.locked ? '🔒 ' : ''}${escapeHtml(b.title)}</button>
              <button type="button" class="rect-btn" data-new-ch-in-book="${escapeHtml(b.id)}">+ 新章</button>
            </div>
            ${b.subtitle ? `<div class="folio-sub">${escapeHtml(b.subtitle)}</div>` : ''}
            <div class="folio-meta">
              <span>${formatNumber(wc)} 字</span>
              <span>${String(chCount).padStart(2, '0')} 章</span>
              <span>${String(noteCount).padStart(2, '0')} 设定</span>
              <span>进度 ${prog}%</span>
            </div>
            <div class="folio-actions">
              <button type="button" class="mini-btn" data-open-book="${escapeHtml(b.id)}">目录</button>
              <button type="button" class="mini-btn" data-open-export="${escapeHtml(b.id)}">导出</button>
              <button type="button" class="mini-btn" data-edit-book="${escapeHtml(b.id)}">编辑</button>
              <button type="button" class="mini-btn" style="color:var(--accent);" data-del-book="${escapeHtml(b.id)}">删除</button>
            </div>
          </div>
        </article>`;
      }).join('')
    : `<div class="empty-box">${EMPTY_SVG}<p>尚无在写作品。</p><div class="btn-row" style="justify-content:center;"><button type="button" class="btn-primary" id="emptyNewBookBtn">+ 新建第一部作品</button></div></div>`;

  const recentsHtml = recents.map((e) => {
    const b = e.bookId ? store.state.books[e.bookId] : null;
    const code = e.conflictOf ? '冲突' : (KIND_CODES[e.kind] || '记');
    return `<article class="index-row">
      <button type="button" class="index-row-btn" data-open-entry="${escapeHtml(e.id)}">
        <div class="index-row-top">
          <div class="index-row-title"><span class="index-code ${e.conflictOf ? 'conflict' : ''}">[${code}]</span>${escapeHtml(e.title || '无题')}</div>
          <span class="mono" style="font-size:0.72rem;color:var(--ink-muted);flex:none;">${e.wordCount || 0} 字</span>
        </div>
        <div class="index-row-preview">${escapeHtml(stripForPreview(e.content, 68))}</div>
        <div class="index-row-meta"><span>${b ? escapeHtml(b.title) : '断片'}</span><span>${formatRelativeTime(e.updatedAt)}</span></div>
      </button>
    </article>`;
  }).join('');

  container.innerHTML = `
    <header class="page-header">
      <div class="header-brand page-title-wrap mobile-only">
        <span class="header-wordmark">墨笺</span>
      </div>
      <div class="page-title-wrap desktop-only" style="align-items:baseline;gap:0.65rem;">
        <span class="page-title" style="font-size:1.05rem;">书架</span>
      </div>
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式">
        <span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span>
      </button>
      <button type="button" class="rect-btn mobile-only" id="shelfAppearanceBtn" aria-label="主题、排版与密码锁">设置</button>
      <button type="button" class="btn-primary" id="shelfNewBookBtn">+ 新建</button>
    </header>
    <div class="page-inner">
      ${showBackupHint ? `<div class="inline-banner" style="margin-bottom:0.85rem;"><span>已 ${daysSinceBackup} 天未同步/备份。</span><button type="button" class="mini-btn" data-nav="sync">去交信</button></div>` : ''}
      <section class="hero-specimen" aria-label="今日码字记录">
        <div class="specimen-top-meta">
          <span class="tape-bar">LOG ${todayLabel}</span>
          <button type="button" class="ghost-link mono" id="editGoalBtn">TARGET ${formatNumber(today.goal)}</button>
        </div>
        <div>
          <span class="big-counter">${today.words.toLocaleString('en-US')}</span>
          <span class="counter-denom">/ ${today.goal.toLocaleString('en-US')} 净增 · ${pct}%</span>
        </div>
        <div class="streak-meta">累计录入 ${today.gross.toLocaleString('en-US')} 字 · 连续 ${streak} 天${peakHour ? ` · 高效时段 ${peakHour.label}` : ''}</div>
        <div class="razor-progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="今日目标进度">
          <div class="razor-progress-fill ${pct >= 100 ? 'done' : ''}" style="width:${pct}%"></div>
        </div>
        <div class="btn-row" style="margin:0;">
          ${continueEntry ? `<button type="button" class="btn-primary" data-open-entry="${escapeHtml(continueEntry.id)}">继续写作 · ${escapeHtml(stripForPreview(continueEntry.title || '无题', 12))}</button>` : ''}
          <button type="button" class="btn-secondary" id="quickIdeaBtn">+ 记断片</button>
          <button type="button" class="btn-secondary" id="shelfNameGenBtn">起名器</button>
          ${trashCount > 0 ? `<button type="button" class="btn-secondary" id="openTrashFromShelfBtn">回收站 (${trashCount})</button>` : ''}
        </div>
        <details class="heatmap-details" ${hmMode === '365' ? 'open' : ''}>
          <summary>码字热力图（点选查看每日字数）</summary>
          <div class="filter-strip" style="margin:0.35rem 0 0;">
            <button type="button" class="mini-btn ${hmMode === '35' ? 'active' : ''}" id="hmMode35">近 35 天</button>
            <button type="button" class="mini-btn ${hmMode === '365' ? 'active' : ''}" id="hmMode365">近 1 年</button>
          </div>
          <div class="${hmMode === '365' ? 'heatmap-scroll' : ''}">
            <div class="heatmap-grid ${hmMode === '365' ? 'is-yearly' : ''}" id="heatmapGrid" role="group" aria-label="写作记录热力图">
              ${hmDays.map((d, idx) => `<button type="button" class="hm-cell" data-hm-idx="${idx}" data-level="${d.level}" aria-pressed="${idx === hmDays.length - 1}" aria-label="${d.key} 净增 ${d.words} 字" title="${d.key}: ${d.words} 字"></button>`).join('')}
            </div>
          </div>
          <div id="heatmapDetail" class="heatmap-detail" aria-live="polite"></div>
        </details>
      </section>

      <div class="ledger-section-head"><h2>作品 (${String(books.length).padStart(2, '0')})</h2></div>
      <div class="ledger-list">${booksHtml}</div>

      ${recentsHtml ? `<div class="ledger-section-head"><h2>最近编辑</h2></div><div class="ledger-list">${recentsHtml}</div>` : ''}
    </div>
  `;

  $('#shelfAppearanceBtn')?.addEventListener('click', openAppearanceDialog);
  $('#shelfNewBookBtn')?.addEventListener('click', () => openBookDialog());
  $('#emptyNewBookBtn')?.addEventListener('click', () => openBookDialog());
  $('#quickIdeaBtn')?.addEventListener('click', () => navigate('ideas'));
  $('#shelfNameGenBtn')?.addEventListener('click', openNameGeneratorModal);
  $('#editGoalBtn')?.addEventListener('click', openGoalDialog);
  $('#openTrashFromShelfBtn')?.addEventListener('click', () => openGlobalTrashModal());

  // Interactive heatmap day readout
  const renderHmDetail = (idx) => {
    const d = hmDays[idx];
    const box = $('#heatmapDetail', container);
    if (!d || !box) return;
    const isToday = idx === hmDays.length - 1;
    const status = d.words === 0 ? '未动笔' : d.words >= d.goal ? '已达标' : `差 ${(d.goal - d.words).toLocaleString('en-US')} 字`;
    box.innerHTML = `<span><strong>${d.key}</strong>（周${d.weekday}${isToday ? ' · 今天' : ''}）</span><span>净增 <strong>${d.words.toLocaleString('en-US')}</strong> 字 · 累计 ${d.gross.toLocaleString('en-US')} 字 · 目标 ${d.goal.toLocaleString('en-US')}（${status}）</span>`;
    $$('.hm-cell', container).forEach((el) => el.setAttribute('aria-pressed', String(Number(el.dataset.hmIdx) === idx)));
  };
  $('#hmMode35')?.addEventListener('click', () => { store.updateSettings({ heatmapMode: '35' }); renderShelf(); });
  $('#hmMode365')?.addEventListener('click', () => { store.updateSettings({ heatmapMode: '365' }); renderShelf(); });
  renderHmDetail(hmDays.length - 1);
  if (hmMode === '365') {
    const sc = $('.heatmap-scroll', container);
    if (sc) sc.scrollLeft = sc.scrollWidth;
  }
  $$('[data-hm-idx]', container).forEach((btn) => {
    btn.addEventListener('click', () => {
      tap('light');
      renderHmDetail(Number(btn.dataset.hmIdx));
    });
  });
}

// ---------------------------------------------------------------------------
// View 2: Book Directory (Drag Reorder + Clue Tracker + Full Trash Purge + Export Modal)
// ---------------------------------------------------------------------------
function renderBookView() {
  const container = $('#viewBook');
  const book = store.state.books[ui.activeBookId];
  if (!book || book.deletedAt) { navigate('shelf'); return; }

  const wc = store.bookWordCount(book.id);
  const tab = ui.activeBookTab || 'chapter';
  const tabs = [['chapter', '正文'], ['outline', '大纲'], ['character', '人物'], ['world', '设定/伏笔'], ['timeline', '时间线'], ['relations', '关系'], ['trash', '回收站']];

  let bodyHtml = '';

  if (tab === 'timeline') {
    let chs = store.listEntries({ bookId: book.id, kind: 'chapter' });
    if (ui.timelineSort === 'story') {
      chs = [...chs].sort((a, b) => {
        const ta = String(a.storyTime || '').trim();
        const tb = String(b.storyTime || '').trim();
        if (ta && tb) return ta.localeCompare(tb, 'zh-CN', { numeric: true });
        if (ta) return -1;
        if (tb) return 1;
        return (a.order || 0) - (b.order || 0);
      });
    }
    const maxW = Math.max(1000, ...chs.map((c) => c.targetWords || c.wordCount || 0));
    bodyHtml = `<div class="filter-strip" style="margin:0 0 0.75rem;">
      <button type="button" class="mini-btn ${ui.timelineSort !== 'story' ? 'active' : ''}" id="tlSortOrder">按章节顺序</button>
      <button type="button" class="mini-btn ${ui.timelineSort === 'story' ? 'active' : ''}" id="tlSortStory">按故事时间</button>
    </div>` + (chs.length
      ? `<div class="timeline-list">${chs.map((c, idx) => {
          const ol = c.boundOutlineId ? store.state.entries[c.boundOutlineId] : null;
          const denom = c.targetWords > 0 ? c.targetWords : maxW;
          const pct = Math.min(100, Math.round(((c.wordCount || 0) / Math.max(1, denom)) * 100));
          return `<div class="timeline-item ${c.status === 'done' ? 'is-done' : ''}">
            <button type="button" style="width:100%;text-align:start;" data-open-entry="${escapeHtml(c.id)}">
              <div style="display:flex;justify-content:space-between;gap:0.5rem;">
                <strong><span class="mono" style="color:var(--ink-muted);margin-right:0.35rem;">${pad3(idx)}</span>${escapeHtml(c.title || '无题')}</strong>
                <span class="mono" style="font-size:0.74rem;color:var(--ink-muted);">${c.wordCount || 0}${c.targetWords ? `/${c.targetWords}` : ''} 字 · ${STATUS_CODES[c.status] || '草稿'}</span>
              </div>
              ${(c.storyTime || c.pov) ? `<div class="muted-note" style="margin:0.15rem 0;color:var(--ink-2);">${c.storyTime ? `时间：${escapeHtml(c.storyTime)}` : ''}${c.storyTime && c.pov ? ' · ' : ''}${c.pov ? `视角：${escapeHtml(c.pov)}` : ''}</div>` : ''}
              ${c.synopsis ? `<div class="muted-note" style="margin:0.1rem 0;">${escapeHtml(c.synopsis)}</div>` : ''}
              ${ol ? `<div class="muted-note" style="margin:0.15rem 0;">细纲：${escapeHtml(ol.title)}</div>` : ''}
              <div class="timeline-bar"><i style="width:${pct}%"></i></div>
            </button>
          </div>`;
        }).join('')}</div>`
      : `<div class="empty-box">${EMPTY_SVG}暂无章节时间线。</div>`);
  } else if (tab === 'relations') {
    const chars = store.listEntries({ bookId: book.id, kind: 'character' }).slice(0, 12);
    const chs = store.listEntries({ bookId: book.id, kind: 'chapter' });
    const manualRels = Array.isArray(book.relations) ? book.relations : [];
    if (chars.length < 2) {
      bodyHtml = `<div class="empty-box">${EMPTY_SVG}请先在「人物」中添加至少 2 位角色，即可自动共现绘图并标注手动关系。</div>`;
    } else {
      const names = chars.map((c) => String(c.title || '').replace(/（.*）|\(.*\)/g, '').trim()).filter(Boolean);
      const pairKey = (a, b) => [a, b].sort().join('||');
      const relMap = new Map();
      for (const r of manualRels) relMap.set(pairKey(r.a, r.b), r);
      const edges = [];
      for (let i = 0; i < chars.length; i++) {
        for (let j = i + 1; j < chars.length; j++) {
          let co = 0;
          for (const ch of chs) {
            const t = ch.content || '';
            if (names[i] && names[j] && t.includes(names[i]) && t.includes(names[j])) co++;
          }
          const manual = relMap.get(pairKey(names[i], names[j]));
          if (co > 0 || manual) edges.push({ i, j, co, label: manual?.label || '' });
        }
      }
      const cx = 160, cy = 140, r = 98;
      const pts = chars.map((_, idx) => {
        const ang = (idx / chars.length) * Math.PI * 2 - Math.PI / 2;
        return [cx + r * Math.cos(ang), cy + r * Math.sin(ang)];
      });
      bodyHtml = `<div class="btn-row" style="margin:0 0 0.6rem;"><button type="button" class="btn-primary" id="addRelationBtn">+ 添加 / 修改关系标签</button></div>
      <div class="rel-svg-wrap"><svg viewBox="0 0 320 280" aria-label="人物关系图">
        ${edges.map((e) => `<line x1="${pts[e.i][0].toFixed(1)}" y1="${pts[e.i][1].toFixed(1)}" x2="${pts[e.j][0].toFixed(1)}" y2="${pts[e.j][1].toFixed(1)}" stroke="${e.label ? 'var(--accent)' : 'var(--ink)'}" stroke-opacity="${e.label ? '0.85' : Math.min(0.9, 0.25 + e.co * 0.2).toFixed(2)}" stroke-width="${Math.min(4, 1.2 + e.co * 0.5).toFixed(1)}"/>`).join('')}
        ${edges.filter((e) => e.label).map((e) => {
          const mx = (pts[e.i][0] + pts[e.j][0]) / 2;
          const my = (pts[e.i][1] + pts[e.j][1]) / 2;
          return `<rect x="${(mx - 20).toFixed(1)}" y="${(my - 8).toFixed(1)}" width="40" height="15" fill="var(--bg)" stroke="var(--accent)" stroke-width="0.8"/><text x="${mx.toFixed(1)}" y="${(my + 3).toFixed(1)}" text-anchor="middle" font-size="8.5" fill="var(--accent)" font-weight="600">${escapeHtml(e.label.slice(0, 4))}</text>`;
        }).join('')}
        ${chars.map((c, idx) => `<g>
          <circle cx="${pts[idx][0].toFixed(1)}" cy="${pts[idx][1].toFixed(1)}" r="18" fill="var(--bg)" stroke="var(--ink)" stroke-width="1.5"/>
          <text x="${pts[idx][0].toFixed(1)}" y="${(pts[idx][1] + 4).toFixed(1)}" text-anchor="middle" font-size="10" fill="var(--ink)" font-weight="700">${escapeHtml((names[idx] || '?').slice(0, 3))}</text>
        </g>`).join('')}
      </svg></div>
      <div class="ledger-list">${manualRels.map((rel, rIdx) => `<div class="setting-row"><span><strong>${escapeHtml(rel.a)}</strong> ↔ <strong>${escapeHtml(rel.b)}</strong> · <span style="color:var(--accent);font-weight:600;">${escapeHtml(rel.label)}</span>${rel.chapterRef ? ` <span class="muted-note" style="margin:0;">(${escapeHtml(rel.chapterRef)})</span>` : ''}</span><button type="button" class="mini-btn" data-del-rel="${rIdx}">删</button></div>`).join('')}${edges.filter((e) => !e.label).sort((a, b) => b.co - a.co).map((e) => `<div class="setting-row"><span><strong>${escapeHtml(names[e.i])}</strong> ↔ <strong>${escapeHtml(names[e.j])}</strong></span><span class="mono" style="color:var(--ink-muted);">共现 ${e.co} 章</span></div>`).join('')}${(!edges.length && !manualRels.length) ? `<p class="muted-note">尚未检测到共现或手动关系标签。</p>` : ''}</div>`;
    }
  } else if (tab === 'trash') {
    const deleted = store.listTrash().filter((e) => !e.bookId || e.bookId === book.id);
    bodyHtml = deleted.length
      ? `<div class="btn-row" style="margin:0 0 0.75rem;"><button type="button" class="btn-danger" id="emptyBookTrashBtn">清空回收站 (${deleted.length})</button></div>
         <div class="ledger-list">${deleted.map((e) => `
          <article class="index-row">
            <div class="index-row-title"><span class="index-code">[删]</span>${escapeHtml(e.title || '无题')}</div>
            <div class="index-row-preview">${escapeHtml(stripForPreview(e.content))}</div>
            <div class="index-row-meta"><span>${e.wordCount || 0}W</span><span>${formatRelativeTime(e.deletedAt)}</span></div>
            <div class="card-action-row">
              <button type="button" class="btn-secondary" data-restore-entry="${escapeHtml(e.id)}">恢复</button>
              <button type="button" class="mini-btn" style="color:var(--accent);" data-purge-entry="${escapeHtml(e.id)}">彻底删除</button>
            </div>
          </article>`).join('')}</div>`
      : `<div class="empty-box">${EMPTY_SVG}回收站为空。</div>`;
  } else {
    let vols = store.listVolumes(book.id, tab);
    if (!vols.length) {
      vols = [store.createVolume({ bookId: book.id, title: { chapter: '第一卷', outline: '大纲与细纲', character: '人物档案', world: '设定与伏笔' }[tab], kind: tab })];
    }

    if (tab === 'world') {
      bodyHtml += `<div class="filter-strip">
        ${[['all', '全部'], ['planted', '已埋待收'], ['resolved', '已回收'], ['pending', '待构思']].map(([id, label]) =>
          `<button type="button" class="mini-btn ${ui.worldFilter === id ? 'active' : ''}" data-world-filter="${id}">${label}</button>`
        ).join('')}
      </div>`;
    }

    const volIds = new Set(vols.map((v) => v.id));
    const filterClue = (e) => tab !== 'world' || ui.worldFilter === 'all' || (e.clueStatus || 'pending') === ui.worldFilter;

    const rowHtml = (e, idx, total) => {
      const clueBadge = tab === 'world' ? `<button type="button" class="mini-btn mono" data-cycle-clue="${escapeHtml(e.id)}">${e.clueStatus === 'resolved' ? '已回收' : e.clueStatus === 'planted' ? '已埋' : '待构思'}</button>` : '';
      return `<article class="index-row" draggable="true" data-drag-id="${escapeHtml(e.id)}">
        <button type="button" class="index-row-btn" data-open-entry="${escapeHtml(e.id)}">
          <div class="index-row-top">
            <div class="index-row-title">
              <span class="index-code ${e.conflictOf ? 'conflict' : (e.clueStatus === 'resolved' ? 'clue-resolved' : '')}">${e.conflictOf ? '[!]' : pad3(idx)}</span>${escapeHtml(e.title || '无题')}
            </div>
            <span class="mono" style="font-size:0.72rem;color:var(--ink-muted);flex:none;">${e.wordCount || 0}W</span>
          </div>
          <div class="index-row-preview">${escapeHtml(stripForPreview(e.content, 64))}</div>
          <div class="index-row-meta">
            <span>${e.conflictOf ? '冲突' : (STATUS_CODES[e.status] || '草稿')}</span>
            ${e.clueChapter ? `<span>@${escapeHtml(e.clueChapter)}</span>` : ''}
            <span>${formatRelativeTime(e.updatedAt)}</span>
          </div>
        </button>
        <div class="card-action-row">
          <span class="drag-handle" title="拖拽排序" aria-label="拖拽排序">≡</span>
          <button type="button" class="mini-btn mono" data-move-entry="${escapeHtml(e.id)}" data-delta="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="mini-btn mono" data-move-entry="${escapeHtml(e.id)}" data-delta="1" ${idx === total - 1 ? 'disabled' : ''}>↓</button>
          ${clueBadge}
          ${e.conflictOf ? `<button type="button" class="mini-btn" style="border-color:var(--accent);color:var(--accent);" data-merge-conflict="${escapeHtml(e.id)}">合并对比</button>` : ''}
          <button type="button" class="mini-btn" data-copy-entry="${escapeHtml(e.id)}">复制</button>
          <button type="button" class="mini-btn" data-del-entry="${escapeHtml(e.id)}">删</button>
        </div>
      </article>`;
    };

    bodyHtml += vols.map((vol, vi) => {
      const list = store.listEntries({ bookId: book.id, volumeId: vol.id, kind: tab }).filter(filterClue);
      const vw = list.reduce((s, e) => s + (e.wordCount || 0), 0);
      return `<details class="volume-group" open>
        <summary>
          <span><span class="mono" style="font-size:0.72rem;color:var(--ink-muted);margin-right:0.45rem;">卷 ${pad2(vi)}</span>${escapeHtml(vol.title)} <span class="mono" style="font-size:0.71rem;font-weight:400;color:var(--ink-muted);">/ ${list.length} · ${formatNumber(vw)}</span></span>
          <span class="btn-row" style="margin:0;">
            <button type="button" class="mini-btn mono" data-new-entry-vol="${escapeHtml(vol.id)}" data-new-entry-kind="${tab}">+ 新建</button>
            <button type="button" class="mini-btn" data-rename-vol="${escapeHtml(vol.id)}">改名</button>
          </span>
        </summary>
        <div class="volume-body">
          ${list.length ? list.map((e, i) => rowHtml(e, i, list.length)).join('') : `<p class="muted-note" style="padding:0.45rem 0;">空。</p>`}
        </div>
      </details>`;
    }).join('');

    const orphans = store.listEntries({ bookId: book.id, kind: tab }).filter((e) => !volIds.has(e.volumeId)).filter(filterClue);
    if (orphans.length) {
      bodyHtml += `<details class="volume-group" open><summary><span>未分卷 (${orphans.length})</span></summary><div class="volume-body">${orphans.map((e, i) => rowHtml(e, i, orphans.length)).join('')}</div></details>`;
    }

    bodyHtml += `<div class="btn-row">
      <button type="button" class="btn-secondary" id="newVolBtn">+ 新建分卷</button>
      <button type="button" class="btn-secondary" id="bookFindReplaceBtn">全书查找替换</button>
      <button type="button" class="btn-secondary" id="bookSnapshotsBtn">整书快照</button>
      <button type="button" class="btn-secondary" data-open-export="${escapeHtml(book.id)}">导出</button>
    </div>`;
  }

  container.innerHTML = `
    <header class="page-header">
      <button type="button" class="icon-btn" id="bookBackBtn" aria-label="返回书架"><svg viewBox="0 0 24 24"><path d="M15 5 8 12l7 7"/></svg></button>
      <div class="page-title-wrap">
        <h1 class="page-title">${escapeHtml(book.title)}</h1>
        <div class="page-subtitle">共 ${formatNumber(wc)} 字</div>
      </div>
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式"><span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span></button>
      <button type="button" class="btn-primary" id="bookQuickNewBtn">+ 新建</button>
    </header>
    <div class="tabs-bar" role="tablist">${tabs.map(([id, label]) => `<button type="button" role="tab" class="tab-btn" aria-selected="${tab === id}" data-book-tab="${id}">${label}</button>`).join('')}</div>
    <div class="page-inner">${bodyHtml}</div>
  `;

  $('#tlSortOrder')?.addEventListener('click', () => { ui.timelineSort = 'order'; renderBookView(); });
  $('#tlSortStory')?.addEventListener('click', () => { ui.timelineSort = 'story'; renderBookView(); });
  $('#addRelationBtn')?.addEventListener('click', () => openAddRelationDialog(book.id));
  $$('[data-del-rel]', container).forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.delRel);
    const next = (book.relations || []).filter((_, i) => i !== idx);
    store.updateBook(book.id, { relations: next }); sync.scheduleSync(300); renderBookView();
  }));
  $('#bookSnapshotsBtn')?.addEventListener('click', () => openBookSnapshotsModal(book.id));
  $('#bookBackBtn')?.addEventListener('click', () => navigate('shelf'));
  $('#bookQuickNewBtn')?.addEventListener('click', () => createAndOpenEntry(book.id, null, tab === 'trash' ? 'chapter' : tab));
  $('#newVolBtn')?.addEventListener('click', () => openNewVolumeDialog(book.id, tab));
  $('#bookFindReplaceBtn')?.addEventListener('click', () => openBookFindReplaceModal(book.id));
  $('#emptyBookTrashBtn')?.addEventListener('click', async () => {
    if (await confirmModal('清空回收站', '彻底删除后无法恢复，确定清空吗？', '彻底清空', true)) {
      const n = store.emptyTrash(book.id); await store.flush();
      sync.scheduleSync(300); toast(`已彻底删除 ${n} 项`); renderBookView();
    }
  });

  // Pointer-based touch drag reorder on .drag-handle (works smoothly on Android WebView!)
  $$('.drag-handle', container).forEach((handle) => {
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const row = handle.closest('.index-row[data-drag-id]');
      if (!row) return;
      const dragId = row.dataset.dragId;
      let targetId = null;
      handle.setPointerCapture?.(e.pointerId);
      row.classList.add('touch-dragging');
      tap('light');
      const onMove = (ev) => {
        ev.preventDefault();
        $$('.touch-drop-target', container).forEach((el) => el.classList.remove('touch-drop-target'));
        const el = document.elementFromPoint(ev.clientX, ev.clientY);
        const overRow = el?.closest?.('.index-row[data-drag-id]');
        if (overRow && overRow.dataset.dragId !== dragId) {
          overRow.classList.add('touch-drop-target');
          targetId = overRow.dataset.dragId;
        } else {
          targetId = null;
        }
      };
      const onUp = () => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        row.classList.remove('touch-dragging');
        $$('.touch-drop-target', container).forEach((el) => el.classList.remove('touch-drop-target'));
        if (targetId && store.reorderEntryTo(dragId, targetId)) {
          tap('light'); sync.scheduleSync(300); renderBookView();
        }
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  });

  // HTML5 drag-and-drop reordering for desktop mouse users
  $$('.index-row[draggable="true"]', container).forEach((row) => {
    row.addEventListener('dragstart', (e) => {
      ui.dragEntryId = row.dataset.dragId;
      row.classList.add('dragging');
      e.dataTransfer?.setData('text/plain', ui.dragEntryId);
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      $$('.drag-over', container).forEach((el) => el.classList.remove('drag-over'));
      ui.dragEntryId = null;
    });
    row.addEventListener('dragover', (e) => {
      if (!ui.dragEntryId || ui.dragEntryId === row.dataset.dragId) return;
      e.preventDefault();
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      if (ui.dragEntryId && store.reorderEntryTo(ui.dragEntryId, row.dataset.dragId)) {
        tap('light'); sync.scheduleSync(300); renderBookView();
      }
    });
  });
}

// ---------------------------------------------------------------------------
// View 3: Ideas (02 // 断片)
// ---------------------------------------------------------------------------
function renderIdeasView() {
  const container = $('#viewIdeas');
  const ideas = store.listEntries({ bookId: null, kind: 'idea' });
  container.innerHTML = `
    <header class="page-header">
      <div class="page-title-wrap"><h1 class="page-title">断片</h1></div>
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式"><span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span></button>
    </header>
    <div class="page-inner">
      <form id="ideaForm" class="quick-capture-box">
        <label for="ideaInput" class="sr-only">记录断片</label>
        <textarea id="ideaInput" placeholder="一句对白、一个场景、一闪而过的念头…"></textarea>
        <div class="quick-capture-foot"><span class="muted-note" style="margin:0;font-size:0.72rem;">自动保存</span><button type="submit" class="btn-primary">记录</button></div>
      </form>
      <div class="ledger-list">
        ${ideas.length ? ideas.map((e, i) => `
          <article class="index-row">
            <button type="button" class="index-row-btn" data-open-entry="${escapeHtml(e.id)}">
              <div class="index-row-top">
                <div class="index-row-title"><span class="index-code ${e.pinned ? 'conflict' : ''}">${e.pinned ? '[顶]' : `#${pad2(i)}`}</span>${escapeHtml(e.title || '断片')}</div>
                <span class="mono" style="font-size:0.72rem;color:var(--ink-muted);">${e.wordCount || 0} 字</span>
              </div>
              <div class="index-row-preview" style="-webkit-line-clamp:4;line-clamp:4;color:var(--ink-2);">${escapeHtml(e.content || '')}</div>
              <div class="index-row-meta"><span>${formatRelativeTime(e.updatedAt)}</span></div>
            </button>
            <div class="card-action-row">
              <button type="button" class="mini-btn" data-pin-entry="${escapeHtml(e.id)}">${e.pinned ? '取消置顶' : '置顶'}</button>
              <button type="button" class="mini-btn" data-move-to-book="${escapeHtml(e.id)}">转入作品</button>
              <button type="button" class="mini-btn" data-copy-entry="${escapeHtml(e.id)}">复制</button>
              <button type="button" class="mini-btn" data-del-entry="${escapeHtml(e.id)}">删</button>
            </div>
          </article>`).join('') : `<div class="empty-box">${EMPTY_SVG}尚无断片记录。</div>`}
      </div>
    </div>
  `;
  const form = $('#ideaForm'), input = $('#ideaInput');
  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = input.value.trim(); if (!val) return;
    tap('light');
    store.createEntry({ bookId: null, volumeId: null, title: val.split('\n')[0].replace(/^[　\s]+/, '').slice(0, 22) || '断片', content: val, kind: 'idea', status: 'draft' });
    input.value = ''; sync?.scheduleSync(400); toast('已记录'); renderIdeasView();
  });
  input?.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); form.requestSubmit(); } });
}

// ---------------------------------------------------------------------------
// View 4: Global Search (03 // 索引)
// ---------------------------------------------------------------------------
function renderSearchView() {
  const container = $('#viewSearch');
  const q = ui.searchQuery || '';
  container.innerHTML = `
    <header class="page-header">
      <div class="page-title-wrap"><h1 class="page-title">索引</h1></div>
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式"><span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span></button>
    </header>
    <div class="page-inner">
      <form id="globalSearchForm" class="search-line-form">
        <label for="globalSearchInput" class="sr-only">搜索词</label>
        <input type="search" id="globalSearchInput" value="${escapeHtml(q)}" placeholder="检索人名、伏笔、章节或句子…" autocomplete="off" />
        <button type="submit" class="btn-primary">搜索</button>
      </form>
      <div class="btn-row" style="margin:0 0 1rem;">
        <button type="button" class="mini-btn" id="openGlobalReplaceBtn">全书批量查找替换</button>
        <button type="button" class="mini-btn" id="openNameGenFromSearchBtn">随机起名器</button>
      </div>
      <div id="searchResults" class="ledger-list"></div>
    </div>
  `;
  const input = $('#globalSearchInput');
  const run = () => { ui.searchQuery = input.value.trim(); renderSearchResults(ui.searchQuery); };
  $('#globalSearchForm')?.addEventListener('submit', (e) => { e.preventDefault(); run(); });
  input?.addEventListener('input', run);
  input?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault(); });
  $('#openGlobalReplaceBtn')?.addEventListener('click', () => {
    const bid = ui.activeBookId || store.listBooks()[0]?.id;
    if (bid) openBookFindReplaceModal(bid); else toast('请先新建作品');
  });
  $('#openNameGenFromSearchBtn')?.addEventListener('click', openNameGeneratorModal);
  renderSearchResults(q);
}

function highlightSnippet(text, query) {
  const src = String(text || '');
  const idx = src.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return escapeHtml(stripForPreview(src, 86));
  const start = Math.max(0, idx - 26), end = Math.min(src.length, idx + query.length + 52);
  return `${escapeHtml((start > 0 ? '…' : '') + src.slice(start, idx).replace(/\n/g, ' '))}<mark class="hit">${escapeHtml(src.slice(idx, idx + query.length))}</mark>${escapeHtml(src.slice(idx + query.length, end).replace(/\n/g, ' ') + (end < src.length ? '…' : ''))}`;
}

function renderSearchResults(q) {
  const out = $('#searchResults'); if (!out) return;
  if (!q) { out.innerHTML = `<div class="empty-box">${EMPTY_SVG}检索范围：全部正文 / 大纲 / 人物 / 伏笔 / 断片。</div>`; return; }
  const ql = q.toLowerCase();
  const hits = Object.values(store.state.entries)
    .filter((e) => !e.deletedAt && !e.purged && ((e.title || '').toLowerCase().includes(ql) || (e.content || '').toLowerCase().includes(ql)))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (!hits.length) { out.innerHTML = `<div class="empty-box">未检索到 “${escapeHtml(q)}”。</div>`; return; }
  out.innerHTML = hits.map((e) => {
    const b = e.bookId ? store.state.books[e.bookId] : null;
    return `<article class="index-row"><button type="button" class="index-row-btn" data-open-entry="${escapeHtml(e.id)}">
      <div class="index-row-title"><span class="index-code">[${KIND_CODES[e.kind] || 'NOTE'}]</span>${highlightSnippet(e.title || '无题', q)}</div>
      <div class="index-row-preview" style="-webkit-line-clamp:3;line-clamp:3;">${highlightSnippet(e.content, q)}</div>
      <div class="index-row-meta"><span>${b ? escapeHtml(b.title) : '断片'}</span><span>${e.wordCount || 0}W</span></div>
    </button></article>`;
  }).join('');
}

// ---------------------------------------------------------------------------
// View 5: Sync / Direct APK WebDAV / App Lock / Beam / Export (04 // 交信)
// ---------------------------------------------------------------------------
function renderSyncView() {
  const container = $('#viewSync');
  const info = sync.serverInfo;
  const isLocalServer = sync.isLocal && Boolean(info?.pairPin);
  const apk = isApkMode();
  const lanList = info?.lanUrls || [];
  const selectedLan = lanList[Math.min(ui.selectedLanIdx, Math.max(0, lanList.length - 1))];
  let qrSvg = '';
  const qrValue = ui.qrMode === 'apk' ? selectedLan?.apkDeepLink : selectedLan?.pairUrl;
  if (isLocalServer && qrValue) {
    try { qrSvg = renderQrSvg(qrValue, { sizePx: 196, margin: 3 }); } catch { qrSvg = ''; }
  }
  const beams = store.listBeams();
  const s = store.settings;
  const wdLocal = s.webdavLocal || {};

  container.innerHTML = `
    <header class="page-header">
      <div class="page-title-wrap"><h1 class="page-title">交信</h1></div>
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式"><span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span></button>
      <button type="button" class="btn-primary mono" id="syncNowBtn">SYNC</button>
    </header>
    <div class="page-inner">
      <section class="sync-block">
        <h2><span class="led-dot" data-status="${escapeHtml(sync.status)}"></span> 同步状态 · ${escapeHtml(syncStatusCode(sync.status))}</h2>
        <p class="muted-note">
          设备：<strong>${escapeHtml(s.deviceName || '本机')}</strong> · 待传：<span class="mono">${store.dirtyCount()}</span>
          · 上次同步：${store.state.lastSyncAt ? formatRelativeTime(store.state.lastSyncAt) : '未同步'}
          ${apk ? ' · Android 端' : ''}
        </p>
        ${sync.lastError ? `<p class="error-note">${escapeHtml(sync.lastError)}</p>` : ''}
        <div class="btn-row">
          <button type="button" class="btn-secondary" id="editDeviceBtn">设备与服务器</button>
          <button type="button" class="btn-secondary" id="syncAppearanceBtn">主题 · 设置</button>
          <button type="button" class="btn-secondary" id="appLockBtn">${s.appLockHash ? '密码锁：已开' : '密码锁：未开'}</button>
          <button type="button" class="btn-secondary" id="syncTrashBtn">回收站 (${store.listTrash().length + store.listTrashBooks().length})</button>
        </div>
        <div class="setting-row" style="border-bottom:0;padding-bottom:0;">
          <label for="autoSyncToggle">停笔自动双向同步</label>
          <input type="checkbox" id="autoSyncToggle" ${s.autoSync ? 'checked' : ''} />
        </div>
      </section>

      ${!isLocalServer ? `
        <section class="sync-block">
          <h2>连接电脑局域网同步</h2>
          <p class="muted-note">同一 Wi-Fi 下填入电脑「04 交信」显示的网址和 4 位 PIN，或粘贴配对链接。</p>
          <form id="apkPairForm">
            <label for="apkServerInput" class="field-label">服务器地址</label>
            <input type="text" id="apkServerInput" class="full-input mono" value="${escapeHtml(s.syncServerUrl || '')}" placeholder="http://192.168.1.100:3780" />
            <label for="apkPinInput" class="field-label">4 位配对码 (PIN)</label>
            <input type="text" id="apkPinInput" class="full-input mono" inputmode="numeric" maxlength="6" placeholder="例如 4820" />
            <div class="btn-row">
              <button type="submit" class="btn-primary">连接并同步</button>
              <button type="button" class="btn-secondary" id="pastePairLinkBtn">粘贴配对链接</button>
            </div>
          </form>
        </section>
      ` : `
        <section class="sync-block">
          <h2>手机扫码或填地址直连</h2>
          ${lanList.length ? `
            <div class="filter-strip">
              <button type="button" class="mini-btn ${ui.qrMode === 'web' ? 'active' : ''}" data-qr-mode="web">浏览器扫码</button>
              <button type="button" class="mini-btn ${ui.qrMode === 'apk' ? 'active' : ''}" data-qr-mode="apk">APK 直连扫码</button>
            </div>
            <div class="qr-grid">
              <div class="qr-plate">${qrSvg}</div>
              <div>
                <p class="muted-note" style="color:var(--ink);">${ui.qrMode === 'apk' ? '用系统相机扫描此码可直接唤起已安装的「墨笺 APK」并自动配对。' : '手机浏览器扫码直接打开并自动配对；也可点下方下载 APK 局域网直装。'}</p>
                ${lanList.length > 1 ? `<select id="lanSelect" class="full-input">${lanList.map((it, idx) => `<option value="${idx}" ${idx === ui.selectedLanIdx ? 'selected' : ''}>${escapeHtml(it.name)} — ${escapeHtml(it.url)}</option>`).join('')}</select>` : ''}
                <div class="url-box">${escapeHtml(selectedLan.url)}</div>
                <div style="display:flex;align-items:center;gap:0.75rem;margin-top:0.5rem;flex-wrap:wrap;">
                  <span class="mono muted-note" style="margin:0;">PIN</span>
                  <span class="pin-display">${escapeHtml(info.pairPin)}</span>
                </div>
                <div class="btn-row">
                  <button type="button" class="btn-secondary" id="copyLanUrlBtn">复制网址</button>
                  <button type="button" class="btn-secondary" id="copyPairDeepBtn">复制配对码链</button>
                  <a class="btn-secondary" href="/download/mojian.apk" download>下载 APK</a>
                  <button type="button" class="btn-secondary" id="resetPairBtn">重置 PIN</button>
                </div>
              </div>
            </div>
          ` : `<p class="error-note">未检测到局域网 IPv4，请检查 Wi-Fi。</p>`}
        </section>
      `}

      <!-- Direct APK WebDAV (Works on 5G anywhere — ZERO PC required!) -->
      ${apk ? `
        <details class="details-box" ${wdLocal.url ? 'open' : ''}>
          <summary><span>手机直连坚果云 WebDAV（无需电脑）</span><span class="mono" style="font-size:0.75rem;">+</span></summary>
          <p class="muted-note">出门在外用 5G 也能直接把手机文稿备份或合并到坚果云 / Alist / Nextcloud（填写“应用专用密码”）。</p>
          <form id="apkWebdavForm" style="padding:0.4rem 0 0.7rem;">
            <label for="awdUrl" class="field-label">服务器地址</label>
            <input type="url" id="awdUrl" class="full-input" value="${escapeHtml(wdLocal.url || '')}" placeholder="https://dav.jianguoyun.com/dav/" />
            <label for="awdUser" class="field-label">账号</label>
            <input type="text" id="awdUser" class="full-input" value="${escapeHtml(wdLocal.username || '')}" />
            <label for="awdPass" class="field-label">应用专用密码</label>
            <input type="password" id="awdPass" class="full-input" value="${escapeHtml(wdLocal.password || '')}" placeholder="应用专用密码" />
            <label for="awdPath" class="field-label">远端路径</label>
            <input type="text" id="awdPath" class="full-input" value="${escapeHtml(wdLocal.remotePath || 'mojian/mojian-sync.json')}" />
            <label for="awdE2ee" class="field-label">端到端加密口令（可选 · AES-256-GCM）</label>
            <input type="password" id="awdE2ee" class="full-input" value="${escapeHtml(wdLocal.e2eeKey || '')}" placeholder="留空不加密；填写后云端仅存密文" />
            <label class="setting-row" style="border-bottom:0;"><span>停笔自动增量云同步</span><input id="awdAutoChk" type="checkbox" ${wdLocal.autoBackup ? 'checked' : ''} /></label>
            <div class="btn-row">
              <button type="submit" class="btn-secondary">保存</button>
              <button type="button" class="btn-secondary" id="awdTestBtn">测试直连</button>
              <button type="button" class="btn-primary" id="awdPushBtn">上传云端</button>
              <button type="button" class="btn-secondary" id="awdPullBtn">拉取合并</button>
            </div>
            ${wdLocal.lastSyncAt ? `<p class="muted-note">上次同步：${formatRelativeTime(wdLocal.lastSyncAt)}</p>` : ''}
          </form>
        </details>
      ` : ''}

      <section class="sync-block">
        <h2>隔空快传板</h2>
        <form id="beamForm" class="quick-capture-box" style="border-top:0;margin:0;padding-top:0;">
          <label for="beamInput" class="sr-only">输入快传文字</label>
          <textarea id="beamInput" placeholder="发一句台词、链接或参考段落到另一端…"></textarea>
          <div class="quick-capture-foot"><span class="muted-note" style="margin:0;font-size:0.72rem;">双向同步</span><button type="submit" class="btn-primary">发送</button></div>
        </form>
        <div class="beam-list">
          ${beams.length ? beams.map((b) => `<div class="beam-item">
            <div class="beam-text">${escapeHtml(b.text)}</div>
            <div class="beam-meta">
              <span>${escapeHtml(b.deviceLabel || '设备')} / ${formatRelativeTime(b.createdAt)}</span>
              <span class="btn-row" style="margin:0;">
                <button type="button" class="mini-btn" data-copy-beam="${escapeHtml(b.id)}">复制</button>
                <button type="button" class="mini-btn" data-beam-to-idea="${escapeHtml(b.id)}">存断片</button>
                <button type="button" class="mini-btn" data-del-beam="${escapeHtml(b.id)}">删</button>
              </span>
            </div>
          </div>`).join('') : `<p class="muted-note">暂无快传记录。</p>`}
        </div>
      </section>

      <section class="sync-block">
        <h2>导出作品、备份与安全自检</h2>
        ${(() => {
          const allBooks = store.listBooks();
          const ideaList = store.listEntries({ bookId: null, kind: 'idea' });
          const chosenBookId = (ui.activeBookId && allBooks.some((b) => b.id === ui.activeBookId)) ? ui.activeBookId : (allBooks[0]?.id || '');
          const curPlat = store.settings.exportPlatform || 'general';
          if (allBooks.length) {
            return `<label for="syncExportBookSelect" class="field-label" style="margin-top:0;">选择要导出的作品</label>
              <select id="syncExportBookSelect" class="full-input">${allBooks.map((b) => `<option value="${escapeHtml(b.id)}" ${b.id === chosenBookId ? 'selected' : ''}>${escapeHtml(b.title)}（${formatNumber(store.bookWordCount(b.id))} 字）</option>`).join('')}</select>
              <label for="syncExportPlatform" class="field-label">TXT 平台排版规范</label>
              <select id="syncExportPlatform" class="full-input">${Object.entries(PLATFORM_PRESETS).map(([k, v]) => `<option value="${k}" ${k === curPlat ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
              <div class="btn-row">
                <button type="button" class="btn-primary mono" data-sync-exp="docx">.DOCX (真 Word)</button>
                <button type="button" class="btn-secondary mono" data-sync-exp="epub">.EPUB 3 (含封面)</button>
                <button type="button" class="btn-secondary mono" data-sync-exp="txt">.TXT</button>
                <button type="button" class="btn-secondary mono" data-sync-exp="md">.MD</button>
                <button type="button" class="btn-secondary" id="syncOpenExportModalBtn">按卷导出…</button>
              </div>`;
          }
          if (ideaList.length) {
            return `<p class="muted-note">当前暂无作品，可直接导出全部断片（${ideaList.length} 条）。</p>
              <div class="btn-row">
                <button type="button" class="btn-primary mono" id="syncExportIdeasTxtBtn">导出断片 .TXT</button>
                <button type="button" class="btn-secondary mono" id="syncExportIdeasMdBtn">导出断片 .MD</button>
              </div>`;
          }
          return `<p class="muted-note">暂无可导出的作品或断片。</p>`;
        })()}
        ${apk ? `<div class="field-label" style="margin-top:1rem;">手机本地防丢目录（卸载 App 稿子不丢）</div>
          <p class="muted-note">${escapeHtml(globalThis.AndroidBridge?.getBackupDirLabel?.() || '未选择目录，推荐选 Documents/墨笺备份')} ${store.settings.safLastBackupAt ? `· 上次：${formatRelativeTime(store.settings.safLastBackupAt)}` : ''}</p>
          <div class="btn-row">
            <button type="button" class="btn-secondary" id="chooseSafDirBtn">选择备份目录</button>
            <button type="button" class="btn-secondary" id="runSafBackupBtn">立即全量镜像</button>
            <button type="button" class="btn-secondary" id="clearSafDirBtn">清除</button>
          </div>` : ''}
        <div class="field-label" style="margin-top:1rem;">备份、加密归档与导入</div>
        ${info?.mirrorDir ? `<div class="url-box">${escapeHtml(info.mirrorDir)}</div>` : `<p class="muted-note">支持导入 <code>.docx / .doc / .txt / .md</code>（自动切章）或 <code>.json / .mjenc</code> 加密备份。</p>`}
        <div class="btn-row">
          <button type="button" class="btn-secondary" id="exportBackupBtn">导出备份 (.JSON)</button>
          <button type="button" class="btn-secondary" id="exportEncBackupBtn">加密归档 (.MJENC)</button>
          <button type="button" class="btn-secondary" id="importBackupBtn">导入文件</button>
          <button type="button" class="btn-secondary" id="integrityCheckBtn">完整性自检</button>
          ${info ? `<button type="button" class="btn-secondary" id="refreshMirrorBtn">刷新 TXT 镜像</button>` : ''}
        </div>
      </section>

      ${isLocalServer ? `
        <details class="details-box" ${info?.webdav?.url ? 'open' : ''}>
          <summary><span>电脑端云同步 (WebDAV)</span><span class="mono" style="font-size:0.75rem;">+</span></summary>
          <form id="webdavForm" style="padding:0.5rem 0 0.75rem;">
            <label for="wdUrl" class="field-label">服务器地址</label><input type="url" id="wdUrl" class="full-input" value="${escapeHtml(info?.webdav?.url || '')}" placeholder="https://dav.jianguoyun.com/dav/" />
            <label for="wdUser" class="field-label">账号</label><input type="text" id="wdUser" class="full-input" value="${escapeHtml(info?.webdav?.username || '')}" />
            <label for="wdPass" class="field-label">应用专用密码 ${info?.webdav?.hasPassword ? '(已保存)' : ''}</label><input type="password" id="wdPass" class="full-input" placeholder="应用专用密码" />
            <label for="wdPath" class="field-label">远端路径</label><input type="text" id="wdPath" class="full-input" value="${escapeHtml(info?.webdav?.remotePath || 'mojian/mojian-sync.json')}" />
            <div class="btn-row">
              <button type="submit" class="btn-secondary">保存</button>
              <button type="button" class="btn-secondary" id="wdTestBtn">测试</button>
              <button type="button" class="btn-primary" id="wdPushBtn">上传</button>
              <button type="button" class="btn-secondary" id="wdPullBtn">拉取合并</button>
            </div>
          </form>
        </details>
      ` : ''}
    </div>
  `;

  $$('[data-qr-mode]', container).forEach((b) => b.addEventListener('click', () => { ui.qrMode = b.dataset.qrMode; renderSyncView(); }));
  $('#syncNowBtn')?.addEventListener('click', async () => {
    tap('light');
    const res = await sync.syncNow({ manual: true });
    toast(res.ok ? (res.conflicts?.length ? `已同步，另存 ${res.conflicts.length} 处冲突副本` : '已同步') : (res.needsPair ? '请输入配对码' : '离线 · 本地已存'));
    if (ui.view === 'sync') renderSyncView();
  });
  $('#apkPairForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await sync.pairWithPin($('#apkPinInput').value.trim(), $('#apkServerInput').value.trim()); toast('配对成功'); renderSyncView(); renderSidebarTree(); }
    catch (err) { toast(`配对失败：${err.message}`); }
  });
  $('#pastePairLinkBtn')?.addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard?.readText?.();
      if (txt && txt.startsWith('mojian://')) { await globalThis.__mojianDeepLink(txt); return; }
      openModal({
        title: '粘贴配对链接',
        bodyHtml: `<label for="pLinkIn" class="field-label mono">MOJIAN:// LINK</label><input id="pLinkIn" type="text" class="full-input mono" placeholder="mojian://pair?..." autofocus />`,
        onSubmit: async (form) => {
          const val = $('#pLinkIn', form).value.trim();
          if (!val) return false;
          await globalThis.__mojianDeepLink(val);
        },
      });
    } catch { toast('请长按输入框粘贴 mojian:// 链接'); }
  });
  $('#autoSyncToggle')?.addEventListener('change', (e) => { store.updateSettings({ autoSync: e.target.checked }); toast(e.target.checked ? '已开启自动同步' : '已切换手动同步'); });
  $('#editDeviceBtn')?.addEventListener('click', openDeviceDialog);
  $('#syncAppearanceBtn')?.addEventListener('click', openAppearanceDialog);
  $('#appLockBtn')?.addEventListener('click', openAppLockSetupDialog);
  $('#syncTrashBtn')?.addEventListener('click', openGlobalTrashModal);
  $('#lanSelect')?.addEventListener('change', (e) => { ui.selectedLanIdx = Number(e.target.value) || 0; renderSyncView(); });
  $('#copyLanUrlBtn')?.addEventListener('click', async () => toast((await copyText(selectedLan?.url || '')) ? '已复制' : '复制失败'));
  $('#copyPairDeepBtn')?.addEventListener('click', async () => toast((await copyText(selectedLan?.apkDeepLink || '')) ? '已复制配对链接' : '复制失败'));
  $('#resetPairBtn')?.addEventListener('click', async () => {
    if (await confirmModal('重置配对码', '重置后已配对设备需重新连接，本地文稿不会丢失。', '重置', true)) {
      try { await sync.resetPairing(); toast('已重置 PIN'); renderSyncView(); } catch (err) { toast(err.message); }
    }
  });
  $('#beamForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('#beamInput'); if (!inp.value.trim()) return;
    tap('light'); store.addBeam(inp.value.trim()); inp.value = ''; sync.scheduleSync(200); toast('已发送快传'); renderSyncView();
  });
  $('#exportBackupBtn')?.addEventListener('click', () => {
    downloadTextFile(`墨笺备份-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(store.exportBackupObject(), null, 2), 'application/json;charset=utf-8');
    toast('已导出 .JSON');
  });
  $('#syncExportPlatform')?.addEventListener('change', (e) => {
    store.updateSettings({ exportPlatform: e.target.value });
    toast(`TXT 排版：${PLATFORM_PRESETS[e.target.value]?.label || '通用排版'}`);
  });
  $$('[data-sync-exp]', container).forEach((b) => b.addEventListener('click', () => {
    const bid = $('#syncExportBookSelect', container)?.value;
    const book = bid ? store.state.books[bid] : null;
    if (!book) { toast('请先选择作品'); return; }
    const fmt = b.dataset.syncExp;
    const vols = store.listVolumes(bid, 'chapter');
    const chapters = store.listEntries({ bookId: bid, kind: 'chapter' });
    const baseName = book.title.replace(/[\\/:*?"<>|]/g, '_');
    const plat = $('#syncExportPlatform', container)?.value || store.settings.exportPlatform || 'general';
    if (fmt === 'txt') {
      const formattedChapters = plat === 'general'
        ? chapters
        : chapters.map((c) => ({ ...c, content: formatForPlatform(c.content, plat) }));
      const txtOut = plat === 'general'
        ? formatBookAsTxt(book, vols, chapters, { indent: store.settings.autoIndent })
        : formatBookAsTxt(book, vols, formattedChapters, { indent: false });
      downloadTextFile(`${baseName}.txt`, txtOut);
    } else if (fmt === 'md') {
      downloadTextFile(`${baseName}.md`, formatBookAsMarkdown(book, vols, chapters), 'text/markdown;charset=utf-8');
    } else if (fmt === 'epub') {
      downloadBinaryFile(`${baseName}.epub`, buildEpubBytes(book, chapters, { volumes: vols, author: book.author || '' }), 'application/epub+zip');
    } else if (fmt === 'docx') {
      downloadBinaryFile(`${baseName}.docx`, buildDocxBytes(book, chapters, { volumes: vols, author: book.author || '', fontFamily: store.settings.fontFamily }), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    } else if (fmt === 'doc') {
      downloadTextFile(`${baseName}.doc`, buildWordDocHtml(book, chapters), 'application/msword;charset=utf-8');
    }
    toast(`已导出 .${fmt.toUpperCase()}`);
  }));
  $('#syncOpenExportModalBtn')?.addEventListener('click', () => {
    const bid = $('#syncExportBookSelect', container)?.value;
    if (bid) openExportBookModal(bid);
  });
  $('#syncExportIdeasTxtBtn')?.addEventListener('click', () => {
    const list = store.listEntries({ bookId: null, kind: 'idea' });
    const body = list.map((it) => `【${it.title || '断片'}】\n${it.content || ''}`).join('\n\n---\n\n');
    downloadTextFile(`墨笺断片-${new Date().toISOString().slice(0, 10)}.txt`, body);
    toast('已导出 .TXT');
  });
  $('#syncExportIdeasMdBtn')?.addEventListener('click', () => {
    const list = store.listEntries({ bookId: null, kind: 'idea' });
    const body = list.map((it) => `## ${it.title || '断片'}\n\n${it.content || ''}`).join('\n\n---\n\n');
    downloadTextFile(`墨笺断片-${new Date().toISOString().slice(0, 10)}.md`, body, 'text/markdown;charset=utf-8');
    toast('已导出 .MD');
  });
  $('#chooseSafDirBtn')?.addEventListener('click', () => {
    globalThis.__mojianBackupDirChanged = (label) => {
      toast(label ? `已绑定防丢目录：${label}` : '已清除目录绑定');
      if (ui.view === 'sync') renderSyncView();
    };
    globalThis.AndroidBridge?.chooseBackupDir?.();
  });
  $('#runSafBackupBtn')?.addEventListener('click', async () => {
    toast('正在全量镜像到手机目录…');
    const r = await sync.syncSafMirror({ full: true });
    toast(r.ok ? `已镜像写入 ${r.written} 个文件` : (r.noDir ? '请先选择防丢备份目录' : '写入失败'));
    renderSyncView();
  });
  $('#clearSafDirBtn')?.addEventListener('click', () => {
    globalThis.__mojianBackupDirChanged = () => {
      if (ui.view === 'sync') renderSyncView();
    };
    globalThis.AndroidBridge?.clearBackupDir?.();
    toast('已清除防丢备份目录绑定');
    renderSyncView();
  });
  $('#exportEncBackupBtn')?.addEventListener('click', () => {
    openModal({
      title: '导出加密归档 (.MJENC)',
      bodyHtml: `<label for="encPassI" class="field-label">设置加密口令（至少 4 位，AES-256-GCM）</label><input id="encPassI" type="password" class="full-input" autofocus placeholder="请牢记此口令，忘记无法解密" /><p class="muted-note">导出文件为高强度密文，可放心存入网盘或发送给自己归档。</p>`,
      footerHtml: `<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">加密并导出</button>`,
      onSubmit: async (form) => {
        const pass = $('#encPassI', form).value;
        try {
          const encJson = await encryptE2eePayload(JSON.stringify(store.exportBackupObject()), pass);
          downloadTextFile(`墨笺加密备份-${new Date().toISOString().slice(0, 10)}.mjenc`, encJson, 'application/json;charset=utf-8');
          toast('已导出 .MJENC 加密归档');
        } catch (err) {
          toast(`加密失败：${err.message}`);
          return false;
        }
      },
    });
  });
  $('#integrityCheckBtn')?.addEventListener('click', () => {
    const r = verifyLibraryIntegrity(store.state);
    const healthy = r.orphanBook === 0 && r.orphanVol === 0 && r.conflicts === 0;
    openModal({
      title: '本地书库完整性自检',
      bodyHtml: `<div class="stat-ledger" style="margin-top:0;">
        <div class="stat-cell"><span class="stat-k">在册作品</span><span class="stat-v mono">${r.activeBooks}</span></div>
        <div class="stat-cell"><span class="stat-k">有效条目</span><span class="stat-v mono">${r.activeEntries}</span></div>
        <div class="stat-cell"><span class="stat-k">正文总字数</span><span class="stat-v mono">${formatNumber(r.totalWords)}</span></div>
        <div class="stat-cell"><span class="stat-k">空正文章节</span><span class="stat-v mono">${r.emptyChapters}</span></div>
      </div>
      <p class="muted-note" style="color:${healthy ? 'var(--ink)' : 'var(--accent)'};">
        ${healthy ? '结构完好：无孤立卷、无孤立章节、无未处理冲突副本。' : `发现异常：孤立作品引用 ${r.orphanBook} 条 / 孤立分卷引用 ${r.orphanVol} 条 / 冲突副本 ${r.conflicts} 份。`}
      </p>`,
      footerHtml: `<button type="submit" value="cancel" class="btn-primary">完成</button>`,
    });
  });
  $('#importBackupBtn')?.addEventListener('click', () => $('#importFileInput').click());
  $('#refreshMirrorBtn')?.addEventListener('click', async () => {
    try { const r = await sync.triggerMirror(); toast(`已镜像 ${r.fileCount} 份 TXT`); } catch (err) { toast(err.message); }
  });

  // Native APK direct WebDAV bindings
  const getAwd = () => ({
    url: $('#awdUrl')?.value.trim() || '',
    username: $('#awdUser')?.value.trim() || '',
    password: $('#awdPass')?.value || '',
    remotePath: $('#awdPath')?.value.trim() || 'mojian/mojian-sync.json',
    e2eeKey: $('#awdE2ee')?.value || '',
    autoBackup: Boolean($('#awdAutoChk')?.checked),
  });
  $('#apkWebdavForm')?.addEventListener('submit', (e) => { e.preventDefault(); store.updateSettings({ webdavLocal: getAwd() }); store.flush(); toast('已保存直连 WebDAV'); });
  $('#awdTestBtn')?.addEventListener('click', async () => { try { const r = await sync.runLocalWebdav('test', getAwd()); toast(r.message); } catch (err) { toast(err.message); } });
  $('#awdPushBtn')?.addEventListener('click', async () => { try { store.updateSettings({ webdavLocal: getAwd() }); const r = await sync.runLocalWebdav('push', getAwd()); toast(r.message); renderSyncView(); } catch (err) { toast(err.message); } });
  $('#awdPullBtn')?.addEventListener('click', async () => { try { store.updateSettings({ webdavLocal: getAwd() }); const r = await sync.runLocalWebdav('pull', getAwd()); toast(r.message); renderSyncView(); renderSidebarTree(); } catch (err) { toast(err.message); } });

  // PC Server WebDAV bindings
  const getWd = () => ({ url: $('#wdUrl')?.value.trim() || '', username: $('#wdUser')?.value.trim() || '', password: $('#wdPass')?.value || '', remotePath: $('#wdPath')?.value.trim() || 'mojian/mojian-sync.json' });
  $('#webdavForm')?.addEventListener('submit', async (e) => { e.preventDefault(); try { await sync.saveWebdavConfig(getWd()); toast('已保存 WebDAV'); renderSyncView(); } catch (err) { toast(err.message); } });
  $('#wdTestBtn')?.addEventListener('click', async () => { try { toast((await sync.runWebdavAction('test', getWd())).message); } catch (err) { toast(err.message); } });
  $('#wdPushBtn')?.addEventListener('click', async () => { try { await sync.saveWebdavConfig(getWd()); toast((await sync.runWebdavAction('push')).message); renderSyncView(); } catch (err) { toast(err.message); } });
  $('#wdPullBtn')?.addEventListener('click', async () => { try { await sync.saveWebdavConfig(getWd()); toast((await sync.runWebdavAction('pull')).message); renderSyncView(); } catch (err) { toast(err.message); } });
}

// ---------------------------------------------------------------------------
// View 6: Editor (Pinned Toolbar + Typewriter Scroll + Bound Outline + Annotations)
// ---------------------------------------------------------------------------
function renderPunctToolbar() {
  const scroll = $('#punctScroll'); if (!scroll) return;
  const isCorner = store.settings.punctPreset === 'corner';
  const qPrimary = isCorner ? { label: '「」', insert: '「', pairClose: '」' } : { label: '“”', insert: '“', pairClose: '”' };
  const qAlt = isCorner ? { label: '“”', insert: '“', pairClose: '”' } : { label: '「」', insert: '「', pairClose: '」' };
  // Most-used Chinese novel punctuation visible IMMEDIATELY without horizontal scrolling!
  const items = [
    qPrimary,
    { label: '，', insert: '，' },
    { label: '。', insert: '。' },
    { label: '！', insert: '！' },
    { label: '？', insert: '？' },
    { label: '——', insert: '——' },
    { label: '……', insert: '……' },
    { label: '《》', insert: '《', pairClose: '》' },
    { label: '、', insert: '、' },
    { label: '：', insert: '：' },
    { label: '；', insert: '；' },
    { label: '（）', insert: '（', pairClose: '）' },
    qAlt,
    { label: '排版', action: 'beautify', wide: true },
    { label: '查找', action: 'find', wide: true },
    { label: '快照', action: 'save-snap', wide: true },
  ];
  scroll.innerHTML = items.map((it) => `
    <button type="button" class="punct-btn ${it.wide ? 'wide' : ''}"
      ${it.action ? `data-p-action="${it.action}"` : `data-p-open="${escapeHtml(it.insert)}" ${it.pairClose ? `data-p-close="${escapeHtml(it.pairClose)}"` : ''}`}
      aria-label="${escapeHtml(it.label)}">${escapeHtml(it.label)}</button>
  `).join('');
}

function renderBoundOutlineStrip(entry) {
  const strip = $('#boundOutlineStrip');
  if (!strip) return;
  const ol = entry?.boundOutlineId ? store.state.entries[entry.boundOutlineId] : null;
  if (!ol || ol.deletedAt || ol.purged) { strip.hidden = true; return; }
  strip.hidden = false;
  strip.innerHTML = `<span class="bound-outline-text"><strong style="margin-right:0.4rem;">细纲</strong>${escapeHtml(ol.title)} — ${escapeHtml(stripForPreview(ol.content, 52))}</span>
    <button type="button" class="mini-btn" id="openBoundOutlineBtn">展开</button>`;
  $('#openBoundOutlineBtn')?.addEventListener('click', () => {
    ui.refTab = 'outline';
    openRefDrawer();
  });
}

function loadEditorEntry(entryId) {
  const entry = store.state.entries[entryId];
  if (!entry || entry.deletedAt || entry.purged) { navigate('shelf'); return; }
  ui.activeEntryId = entry.id;
  ui.activeBookId = entry.bookId || ui.activeBookId;
  store.state.lastEntryId = entry.id;
  store.queuePersist('meta');

  const book = entry.bookId ? store.state.books[entry.bookId] : null;
  const vol = entry.volumeId ? store.state.volumes[entry.volumeId] : null;
  $('#editorCrumb').textContent = book ? `${book.title} / ${vol ? vol.title : KIND_CODES[entry.kind]}` : '断片';
  $('#editorTitleInput').value = entry.title || '';
  $('#editorTextarea').value = entry.content || '';
  $('#editorStatusSelect').value = entry.status || 'draft';

  const cb = $('#editorConflictBanner');
  if (entry.conflictOf) {
    const orig = store.state.entries[entry.conflictOf];
    cb.hidden = false;
    cb.innerHTML = `<span>冲突副本 · 原版与本副本均已保留。</span>
      <span class="btn-row" style="margin:0;">
        ${orig && !orig.deletedAt ? `<button type="button" class="mini-btn" style="border-color:var(--accent);color:var(--accent);" data-merge-conflict="${escapeHtml(entry.id)}">可视化合并对比</button>` : ''}
        <button type="button" class="mini-btn" id="clearConflictMarkBtn">保留独立</button>
      </span>`;
    $('#clearConflictMarkBtn')?.addEventListener('click', () => {
      store.updateEntry(entry.id, { conflictOf: null }); cb.hidden = true; toast('已保留为独立章节');
    });
  } else cb.hidden = true;

  renderBoundOutlineStrip(entry);
  resetUndo(entry.content || '');
  ui.lastAutoSnapHash = `${entry.title}\n${entry.content}`;
  $('#findBar').hidden = true;
  clearEditorBackdrop();
  updateEditorWordCount();
  updateDesktopRefVisibility();

  if ((entry.content || '').trim().length > 20) {
    store.listSnapshots(entry.id).then((snaps) => { if (!snaps.length) store.saveSnapshot(entry, 'auto'); });
  }
  if (ui.autoSnapTimer) clearInterval(ui.autoSnapTimer);
  ui.autoSnapTimer = setInterval(() => {
    const cur = store.state.entries[ui.activeEntryId];
    if (!cur) return;
    const sig = `${cur.title}\n${cur.content}`;
    if (sig !== ui.lastAutoSnapHash && (cur.content || '').trim().length > 0) {
      ui.lastAutoSnapHash = sig; store.saveSnapshot(cur, 'auto');
    }
  }, 4 * 60 * 1000);
}

function leaveEditor() {
  stopTtsRead();
  clearEditorBackdrop();
  if (ui.autoSnapTimer) { clearInterval(ui.autoSnapTimer); ui.autoSnapTimer = null; }
  const cur = store.state.entries[ui.activeEntryId];
  if (cur && !cur.deletedAt && !cur.purged && (cur.content || '').trim().length > 0) store.saveSnapshot(cur, 'auto');
  store.flush();
  syncWidget();
  const wdBoot = store.settings.webdavLocal;
  if (wdBoot?.autoBackup && wdBoot.url && wdBoot.username && wdBoot.password && globalThis.AndroidBridge?.webdavFetch) {
    sync?.runLocalWebdav('auto-sync', wdBoot).then((r) => {
      if (r?.merged?.added || r?.merged?.merged) { renderCurrentView(); renderSidebarTree(); toast('已自动从云端拉取更新'); }
    }).catch(() => {});
  }
  if (sync?.baseUrl && store.hasDirty()) sync.scheduleSync(200);
  if (globalThis.AndroidBridge?.getBackupDirLabel?.()) sync?.syncSafMirror({ full: false }).catch(() => {});
  const wd = store.settings.webdavLocal;
  if (wd?.autoBackup && wd.url && wd.username && wd.password && globalThis.AndroidBridge?.webdavFetch) {
    sync?.runLocalWebdav('auto-sync', wd).catch(() => {});
  }
}

function updateEditorWordCount() {
  const txt = $('#editorTextarea').value || '';
  const total = countNovelWords(txt);
  $('#editorWordCount').textContent = `${total.toLocaleString('en-US')} 字`;
  $('#editorSubStats').textContent = `汉字 ${countHanOnly(txt)} · ${countParagraphs(txt)} 段`;
  $('#focusWordBadge').textContent = `${total}`;

  // Chapter word range indicator (optional, editable min/max & hideable for low pressure)
  const flag = $('#editorTargetFlag');
  const entry = store.state.entries[ui.activeEntryId];
  const showTarget = store.settings.showChapterTarget !== false;
  if (flag && showTarget && entry?.kind === 'chapter' && total > 0) {
    const chCustom = Number(entry.targetWords || 0);
    const rawMin = chCustom > 0 ? chCustom : Math.max(100, Number(store.settings.chapterTargetMin || 2000));
    const rawMax = chCustom > 0 ? Math.round(chCustom * 1.4) : Math.max(rawMin, Number(store.settings.chapterTargetMax || 4000));
    flag.hidden = false;
    if (total < rawMin) { flag.textContent = `距 ${rawMin} 差 ${rawMin - total}`; flag.className = 'target-flag mono'; }
    else if (total > rawMax) { flag.textContent = `超 ${rawMax} (+${total - rawMax})`; flag.className = 'target-flag mono warn'; }
    else { flag.textContent = `达标 ${rawMin}-${rawMax}`; flag.className = 'target-flag mono'; }
  } else if (flag) flag.hidden = true;
}

function measureCaretTopPx(ta, overridePos = null) {
  const pos = overridePos !== null ? overridePos : (ta.selectionStart ?? ta.value.length);
  const cs = getComputedStyle(ta);
  const mir = document.createElement('div');
  mir.style.cssText = `position:fixed;top:-9999px;left:-9999px;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;word-break:break-word;box-sizing:border-box;width:${ta.clientWidth}px;font:${cs.font};letter-spacing:${cs.letterSpacing};padding:${cs.paddingTop} ${cs.paddingRight} 0 ${cs.paddingLeft};line-height:${cs.lineHeight};`;
  mir.textContent = ta.value.slice(0, pos);
  const marker = document.createElement('span');
  marker.textContent = '\u200b';
  mir.append(marker);
  document.body.append(mir);
  const top = marker.offsetTop;
  mir.remove();
  return top;
}

function applyParagraphFocus() {
  const vTop = $('#focusVeilTop'), vBot = $('#focusVeilBottom'), ta = $('#editorTextarea');
  if (!vTop || !vBot || !ta) return;
  if (!store.settings.paraFocus || ui.isComposing || ui.view !== 'editor') {
    vTop.hidden = true; vBot.hidden = true; return;
  }
  const text = ta.value || '';
  const pos = ta.selectionStart ?? 0;
  const pStart = text.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
  const pNext = text.indexOf('\n', pos);
  const pEnd = pNext === -1 ? text.length : pNext;
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 28;
  const topAbs = measureCaretTopPx(ta, pStart);
  const botAbs = measureCaretTopPx(ta, pEnd) + lh;
  const relTop = topAbs - ta.scrollTop;
  const relBot = botAbs - ta.scrollTop;
  const h = ta.clientHeight;
  const topH = Math.max(0, Math.min(h, relTop - 4));
  const botTop = Math.max(0, Math.min(h, relBot + 4));
  vTop.hidden = topH <= 2;
  vTop.style.top = '0px';
  vTop.style.height = `${topH}px`;
  vBot.hidden = botTop >= h - 2;
  vBot.style.top = `${botTop}px`;
  vBot.style.height = `${Math.max(0, h - botTop)}px`;
}

function renderEditorBackdrop(spans = []) {
  const bd = $('#editorBackdrop');
  const ta = $('#editorTextarea');
  if (!bd || !ta) return;
  if (!spans || !spans.length) { bd.innerHTML = ''; return; }
  const text = ta.value || '';
  const sorted = [...spans].filter(([s, e]) => e > s && s >= 0 && e <= text.length).sort((a, b) => a[0] - b[0]);
  let out = '';
  let cur = 0;
  for (const [s, e] of sorted) {
    if (s < cur) continue;
    out += escapeHtml(text.slice(cur, s));
    out += `<mark>${escapeHtml(text.slice(s, e))}</mark>`;
    cur = e;
  }
  out += escapeHtml(text.slice(cur)) + '\u200b';
  bd.innerHTML = out;
  bd.scrollTop = ta.scrollTop;
  bd.scrollLeft = ta.scrollLeft;
}

function clearEditorBackdrop() {
  const bd = $('#editorBackdrop');
  if (bd) bd.innerHTML = '';
}

function stopTtsRead() {
  ui.ttsActive = false;
  try { globalThis.AndroidBridge?.ttsStop?.(); } catch { /* ignore */ }
  try { window.speechSynthesis?.cancel?.(); } catch { /* ignore */ }
  const st = $('#ttsStatus');
  if (st) st.textContent = '已停止';
}

function startWebSpeechFallback(text, rate) {
  if (!('speechSynthesis' in window)) {
    const st = $('#ttsStatus'); if (st) st.textContent = '当前环境不支持语音朗读';
    return;
  }
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text.slice(0, 6000));
  u.lang = 'zh-CN';
  u.rate = rate;
  u.onstart = () => { ui.ttsActive = true; const st = $('#ttsStatus'); if (st) st.textContent = '正在朗读…'; };
  u.onend = () => { ui.ttsActive = false; const st = $('#ttsStatus'); if (st) st.textContent = '朗读完毕'; };
  u.onerror = () => { ui.ttsActive = false; const st = $('#ttsStatus'); if (st) st.textContent = '朗读出错'; };
  window.speechSynthesis.speak(u);
}

function startTtsRead(fromCursor = true) {
  const ta = $('#editorTextarea');
  if (!ta) return;
  const pos = fromCursor ? (ta.selectionStart ?? 0) : 0;
  let text = ta.value.slice(pos).trim();
  if (!text) text = ta.value.trim();
  if (!text) { toast('本章暂无正文'); return; }
  const rate = Number($('#ttsRateSelect')?.value || 1);
  if (globalThis.AndroidBridge?.ttsSpeak) {
    globalThis.__mojianTtsEvent = (type) => {
      const st = $('#ttsStatus');
      if (type === 'start') { ui.ttsActive = true; if (st) st.textContent = '正在离线朗读…'; }
      else if (type === 'done') { ui.ttsActive = false; if (st) st.textContent = '朗读完毕'; }
      else if (type === 'unavailable') { ui.ttsActive = false; if (st) st.textContent = '系统未安装中文语音引擎'; toast('请先在系统设置中下载文字转语音中文包'); }
      else if (type === 'error') { ui.ttsActive = false; if (st) st.textContent = '朗读出错'; }
    };
    const st = $('#ttsStatus'); if (st) st.textContent = '准备朗读…';
    globalThis.AndroidBridge.ttsSpeak(text, rate);
  } else {
    startWebSpeechFallback(text, rate);
  }
}

function openProofreadModal() {
  const ta = $('#editorTextarea');
  const entry = store.state.entries[ui.activeEntryId];
  if (!ta || !entry) return;
  const chars = entry.bookId ? store.listEntries({ bookId: entry.bookId, kind: 'character' }) : [];
  const clues = entry.bookId ? store.listEntries({ bookId: entry.bookId, kind: 'world' }) : [];
  const res = proofreadChapter(ta.value, { characters: chars, clues });
  const typeLabel = { punct: '标点', repeat: '重字', grammar: '用字', typo: '错字', name: '人名' };
  const matchedSet = new Set((res.chapterMatchedClues || []).map((c) => c.id));
  const charNote = res.mentionedChars.length
    ? `<p class="muted-note" style="margin-top:0.65rem;color:var(--ink);">本章出场人物：${res.mentionedChars.map((c) => `${escapeHtml(c.title)} <span class="mono" style="color:var(--ink-muted);">×${c.hitCount}</span>`).join('、')}</p>`
    : (res.totalCharacterSheets === 0
        ? `<p class="muted-note" style="margin-top:0.65rem;">尚未建立人物卡，在「人物」中添加后即可自动统计出场与检测人名错字。</p>`
        : `<p class="muted-note" style="margin-top:0.65rem;">本章未匹配到已建档人物姓名（已建 ${res.totalCharacterSheets} 人，支持在人物卡标题用「/」写别名）。</p>`);
  const clueSection = res.unresolvedClues.length
    ? `<div style="margin-top:0.65rem;border-top:1px solid var(--rule);padding-top:0.45rem;">
        <div class="field-label" style="margin:0 0 0.25rem;">待回收伏笔（${res.unresolvedClues.length}${matchedSet.size ? ` · 本章命中 ${matchedSet.size}` : ''}）</div>
        ${res.unresolvedClues.slice(0, 8).map((c) => `<div class="setting-row" style="padding:0.35rem 0;">
          <span style="flex:1;min-inline-size:0;font-size:0.82rem;">${matchedSet.has(c.id) ? `<strong style="color:var(--accent);">[本章] </strong>` : ''}${escapeHtml(c.title)}${c.clueChapter ? ` <span class="muted-note" style="margin:0;font-size:0.72rem;">(${escapeHtml(c.clueChapter)})</span>` : ''}</span>
          <button type="button" class="mini-btn" data-resolve-clue="${escapeHtml(c.id)}">标为已回收</button>
        </div>`).join('')}
      </div>`
    : `<p class="muted-note" style="margin-top:0.35rem;">当前无已埋待回收伏笔。</p>`;
  const bodyHtml = `
    <div class="stat-ledger" style="margin-top:0;">
      <div class="stat-cell"><span class="stat-k">检出提醒</span><span class="stat-v mono">${res.issues.length}</span></div>
      <div class="stat-cell"><span class="stat-k">出场人物</span><span class="stat-v mono">${res.mentionedChars.length}</span></div>
      <div class="stat-cell"><span class="stat-k">待回收伏笔</span><span class="stat-v mono">${res.unresolvedClues.length}</span></div>
    </div>
    ${res.issues.length
      ? `<div style="max-height:38dvh;overflow-y:auto;border:1px solid var(--rule);">
          ${res.issues.map((it, idx) => `<div class="issue-row">
            <div class="issue-head-row">
              <button type="button" style="text-align:start;flex:1;min-inline-size:0;" data-jump-issue="${idx}">
                <div><span class="issue-tag ${it.type}">${typeLabel[it.type] || '提示'}</span><strong>${escapeHtml(it.label)}</strong> · <code>${escapeHtml(it.match.slice(0, 16))}</code></div>
                <div class="muted-note" style="margin:0.12rem 0 0;font-size:0.78rem;">…${escapeHtml(it.context)}…</div>
                ${it.hint ? `<div class="muted-note" style="margin:0.08rem 0 0;font-size:0.72rem;color:var(--ink-muted);">${escapeHtml(it.hint)}</div>` : ''}
              </button>
              ${it.replace !== null && it.replace !== undefined ? `<button type="button" class="issue-fix-btn" data-fix-issue="${idx}">${it.replace === '' ? '删除' : '修正'}</button>` : ''}
            </div>
          </div>`).join('')}
        </div>`
      : `<p class="muted-note" style="color:var(--ink);">本章未检出符号不配对、常见错字、重复标点、的/地/得或三字人名错字。</p>`}
    ${res.frequentTics?.length ? `<div class="tic-strip">${res.frequentTics.map((t) => `<span class="tic-chip mono">高频词「${escapeHtml(t.word)}」×${t.count}</span>`).join('')}</div>` : ''}
    ${charNote}
    ${clueSection}
    <p class="muted-note" style="margin-top:0.5rem;font-size:0.72rem;">注：本地规则校对支持符号配对、115+ 常见错词、的/地/得与人物名检测；语境类同音字（如在/再、他/她）需人工通读确认。</p>
  `;
  openModal({
    title: '智能校对与伏笔检查',
    bodyHtml,
    footerHtml: `<button type="button" class="btn-secondary" id="hlAllIssuesBtn" style="margin-inline-end:auto;" ${res.issues.length ? '' : 'disabled'}>正文高亮全部</button><button type="submit" value="cancel" class="btn-primary">完成</button>`,
    onMount: (form, dlg) => {
      $('#hlAllIssuesBtn', form)?.addEventListener('click', () => {
        renderEditorBackdrop(res.issues.map((it) => [it.index, it.index + it.length]));
        dlg.close();
        toast(`已高亮 ${res.issues.length} 处（修改正文后自动清除）`);
      });
      $$('[data-resolve-clue]', form).forEach((btn) => btn.addEventListener('click', () => {
        const cid = btn.dataset.resolveClue;
        const clue = store.state.entries[cid];
        if (!clue) return;
        store.updateEntry(cid, { clueStatus: 'resolved' });
        sync.scheduleSync(300);
        toast(`已回收伏笔：${clue.title}`);
        dlg.close();
        setTimeout(() => openProofreadModal(), 60);
      }));
      $$('[data-fix-issue]', form).forEach((btn) => btn.addEventListener('click', () => {
        const it = res.issues[Number(btn.dataset.fixIssue)];
        if (!it || it.replace === null || it.replace === undefined) return;
        ta.setRangeText(it.replace, it.index, it.index + it.length, 'end');
        recordUndo(ta.value);
        commitEditorChange({ trackWords: false });
        toast(`已修正为：${it.replace.slice(0, 12)}`);
        dlg.close();
        setTimeout(() => openProofreadModal(), 60);
      }));
      $$('[data-jump-issue]', form).forEach((btn) => btn.addEventListener('click', () => {
        const it = res.issues[Number(btn.dataset.jumpIssue)];
        if (!it) return;
        dlg.close();
        renderEditorBackdrop([[it.index, it.index + it.length]]);
        ta.focus();
        ta.setSelectionRange(it.index, it.index + it.length);
        const top = measureCaretTopPx(ta);
        ta.scrollTop = Math.max(0, top - ta.clientHeight * 0.36);
        $('#editorBackdrop').scrollTop = ta.scrollTop;
      }));
    },
  });
}

function applyTypewriterScroll() {
  if (!store.settings.typewriterMode || ui.isComposing) return;
  const ta = $('#editorTextarea');
  if (!ta) return;
  const caretTop = measureCaretTopPx(ta);
  ta.scrollTop = Math.max(0, caretTop - ta.clientHeight * 0.42);
}

function commitEditorChange({ trackWords = true } = {}) {
  const entry = store.state.entries[ui.activeEntryId];
  if (!entry) return;
  store.updateEntry(entry.id, { title: $('#editorTitleInput').value, content: $('#editorTextarea').value }, { trackWords });
  updateEditorWordCount();
  sync.scheduleSync(1100);
}

function insertIntoEditor(openStr, closeStr = '') {
  const ta = $('#editorTextarea'); if (!ta) return;
  const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? ta.value.length;
  const selected = ta.value.slice(start, end);
  const text = closeStr ? `${openStr}${selected}${closeStr}` : openStr;
  ta.focus({ preventScroll: true });
  let usedExec = false;
  try { usedExec = document.execCommand('insertText', false, text); } catch { /* ignore */ }
  if (!usedExec) ta.setRangeText(text, start, end, 'end');
  if (closeStr && !selected) { const p = start + openStr.length; ta.setSelectionRange(p, p); }
  recordUndo(ta.value);
  commitEditorChange({ trackWords: true });
  applyTypewriterScroll();
}

function applyEditorAction(action) {
  const ta = $('#editorTextarea'), entry = store.state.entries[ui.activeEntryId];
  if (!entry) return;
  switch (action) {
    case 'indent': tap('light'); insertIntoEditor('　　'); break;
    case 'undo': tap('light'); performUndo(); break;
    case 'redo': tap('light'); performRedo(); break;
    case 'focus':
      tap('light');
      ui.focusMode = !ui.focusMode;
      $('#app').classList.toggle('focus-mode', ui.focusMode);
      $('#focusExitFab').hidden = !ui.focusMode;
      $('#punctBar').hidden = ui.focusMode || !store.settings.showPunctBar;
      updateDesktopRefVisibility();
      if (ui.focusMode) toast('已进入专注模式（ESC 或右下退出）');
      break;
    case 'para-focus': {
      const next = !store.settings.paraFocus;
      store.updateSettings({ paraFocus: next });
      applyParagraphFocus();
      toast(next ? '已开启段落聚焦' : '已关闭段落聚焦');
      break;
    }
    case 'ch-meta':
      openChapterMetaDialog(entry.id);
      break;
    case 'typewriter': {
      const next = !store.settings.typewriterMode;
      store.updateSettings({ typewriterMode: next });
      toast(next ? '已开启打字机居中' : '已关闭打字机居中');
      if (next) applyTypewriterScroll();
      break;
    }
    case 'timer':
      openModal({
        title: '限时拼字番茄钟',
        bodyHtml: `<div class="btn-row" style="margin:0;">
          <button type="button" class="btn-secondary" data-set-timer="15">15 分钟</button>
          <button type="button" class="btn-primary" data-set-timer="25">25 分钟</button>
          <button type="button" class="btn-secondary" data-set-timer="45">45 分钟</button>
          <button type="button" class="btn-secondary" data-set-timer="0">停止计时</button>
        </div>`,
        footerHtml: `<button type="submit" value="cancel" class="btn-secondary">关闭</button>`,
        onMount: (form, dlg) => $$('[data-set-timer]', form).forEach((b) => b.addEventListener('click', () => {
          const m = Number(b.dataset.setTimer); startFocusTimer(m); dlg.close();
          toast(m ? `${m} 分钟拼字开始` : '已停止计时');
        })),
      });
      break;
    case 'proofread':
      tap('light');
      openProofreadModal();
      break;
    case 'tts': {
      tap('light');
      const bar = $('#ttsBar');
      if (bar) {
        bar.hidden = !bar.hidden;
        if (bar.hidden) stopTtsRead();
        else startTtsRead(true);
      }
      break;
    }
    case 'beautify': {
      const before = ta.value;
      const formatted = beautifyNovelText(before, { indent: store.settings.autoIndent, blankLineBetween: false, fixQuotes: true });
      if (formatted === before) { toast('排版已整齐'); return; }
      tap('light'); store.saveSnapshot(entry, 'auto'); ta.value = formatted; recordUndo(formatted);
      commitEditorChange({ trackWords: false }); toast('已排版（缩进 / 引号 / 去空行）'); break;
    }
    case 'find': {
      const bar = $('#findBar'); bar.hidden = !bar.hidden;
      if (!bar.hidden) { $('#findInput').focus(); runChapterFind(); }
      break;
    }
    case 'book-find':
      if (entry.bookId) openBookFindReplaceModal(entry.bookId); else toast('请先转入某部作品');
      break;
    case 'snapshots': openSnapshotsDialog(entry.id); break;
    case 'save-snap': tap('strong'); store.saveSnapshot(entry, 'manual').then(() => toast('已存快照')); break;
    case 'split': {
      if (!entry.bookId) { toast('请先将断片转入作品'); return; }
      const pos = ta.selectionStart ?? Math.floor(ta.value.length / 2);
      if (pos < 5 || pos >= ta.value.length - 5) { toast('请先把光标放到要拆分的正文中间位置'); return; }
      const head = ta.value.slice(0, pos).trimEnd();
      const tail = ta.value.slice(pos).trimStart();
      store.saveSnapshot(entry, 'auto');
      store.updateEntry(entry.id, { content: head });
      const siblings = store.listEntries({ bookId: entry.bookId, volumeId: entry.volumeId, kind: entry.kind });
      const idx = siblings.findIndex((x) => x.id === entry.id);
      const nextCh = store.createEntry({ bookId: entry.bookId, volumeId: entry.volumeId, title: `${entry.title || '章节'}（下）`, content: tail, kind: entry.kind, status: 'wip', order: idx + 1 });
      // Shift subsequent sibling orders cleanly
      const updatedSiblings = [...siblings.slice(0, idx + 1), nextCh, ...siblings.slice(idx + 1)];
      store.applySiblingOrder(updatedSiblings);
      ta.value = head; resetUndo(head); updateEditorWordCount();
      sync.scheduleSync(300);
      toast('已拆分为两章，可从目录打开下篇');
      break;
    }
    case 'merge-next': {
      if (!entry.bookId) return;
      const sibs = store.listEntries({ bookId: entry.bookId, volumeId: entry.volumeId, kind: entry.kind });
      const idx = sibs.findIndex((x) => x.id === entry.id);
      const nxt = sibs[idx + 1];
      if (!nxt) { toast('当前已是本卷最后一章'); return; }
      confirmModal('与下一章合并', `将《${nxt.title || '下一章'}》的正文追加到本章末尾，并将下一章移入回收站。确定合并吗？`, '合并').then((ok) => {
        if (!ok) return;
        store.saveSnapshot(entry, 'auto');
        const merged = `${ta.value.trimEnd()}\n\n${nxt.content || ''}`;
        ta.value = merged; recordUndo(merged); commitEditorChange({ trackWords: false });
        store.softDeleteEntry(nxt.id);
        sync.scheduleSync(300); toast('已合并两章');
      });
      break;
    }
    case 'names': openNameGeneratorModal(); break;
    case 'copy': copyText(`${entry.title ? `${entry.title}\n\n` : ''}${entry.content || ''}`).then((ok) => toast(ok ? '已复制' : '复制失败')); break;
    case 'export-txt': downloadTextFile(`${(entry.title || '无题').replace(/[\\/:*?"<>|]/g, '_')}.txt`, `${entry.title || ''}\n\n${entry.content || ''}`); toast('已导出 .TXT'); break;
    case 'beam': store.addBeam(`${entry.title ? `【${entry.title}】\n` : ''}${entry.content || ''}`.slice(0, 6000)); sync.scheduleSync(200); toast('已发送快传'); break;
    case 'move': openMoveEntryDialog(entry.id); break;
    case 'appearance': openAppearanceDialog(); break;
    case 'new-next': if (entry.bookId) createAndOpenEntry(entry.bookId, entry.volumeId, entry.kind); else toast('请先将断片转入作品'); break;
    case 'delete':
      confirmModal('移入回收站', `确定将《${entry.title || '无题'}》移入回收站吗？`, '删除', true).then((ok) => {
        if (!ok) return;
        store.softDeleteEntry(entry.id); sync.scheduleSync(300); toast('已移入回收站');
        if (entry.bookId) navigate('book', { bookId: entry.bookId, bookTab: entry.kind === 'idea' ? 'chapter' : entry.kind });
        else navigate('ideas');
      });
      break;
  }
}

// ---------------------------------------------------------------------------
// Reference Drawer (Outline + Bound Outline + Characters + World + Annotations + Names + Chapters)
// ---------------------------------------------------------------------------
function openRefDrawer() {
  if (isDesktop()) { ui.refOpenDesktop = !ui.refOpenDesktop; updateDesktopRefVisibility(); }
  else { renderRefPanelContent($('#refSheetContent')); $('#refSheetDialog').showModal(); }
}

function renderRefPanelContent(container) {
  const entry = store.state.entries[ui.activeEntryId];
  const bookId = entry?.bookId || ui.activeBookId;
  const tabs = [['outline', '细纲'], ['character', '人物'], ['world', '伏笔'], ['compare', '对照'], ['anno', '批注'], ['names', '起名'], ['neighbors', '章节']];
  let body = '';

  if (ui.refTab === 'compare') {
    const otherChs = bookId ? store.listEntries({ bookId, kind: 'chapter' }).filter((c) => c.id !== entry?.id) : [];
    const chosenId = (ui.compareEntryId && otherChs.some((c) => c.id === ui.compareEntryId)) ? ui.compareEntryId : (otherChs[0]?.id || '');
    const cmp = chosenId ? store.state.entries[chosenId] : null;
    body = otherChs.length
      ? `<label for="refCompareSel" class="field-label" style="margin-top:0;">对照阅读其他章节（边看前文边写本章）</label>
         <select id="refCompareSel" class="full-input" style="margin-bottom:0.6rem;">${otherChs.map((c, i) => `<option value="${escapeHtml(c.id)}" ${c.id === chosenId ? 'selected' : ''}>${pad3(i)} ${escapeHtml(c.title || '无题')}</option>`).join('')}</select>
         <div class="compare-reader">${escapeHtml(cmp?.content || '（该章节暂无正文）')}</div>`
      : `<p class="muted-note">本书暂无其他章节可对照。</p>`;
  } else if (ui.refTab === 'names') {
    if (!ui.nameList.length) ui.nameList = generateNameEntries(ui.nameCat, 12);
    body = `
      <div class="filter-strip">${NAME_CATEGORIES.map(([id, l]) => `<button type="button" class="mini-btn ${ui.nameCat === id ? 'active' : ''}" data-ncat="${id}">${l}</button>`).join('')}</div>
      ${renderNameGridHtml(ui.nameList, ui.nameCat, 'data-insert-name')}
      <button type="button" class="btn-secondary full-input" id="rerollNamesBtn">换一批</button>
    `;
  } else if (ui.refTab === 'anno' && entry) {
    const annos = entry.annotations || [];
    body = `
      <form id="annoForm" style="margin-bottom:0.8rem;">
        <label for="annoNoteInput" class="field-label" style="margin-top:0;">新增本章批注 / 待润色标记</label>
        <textarea id="annoNoteInput" class="full-textarea" style="min-block-size:3lh;" placeholder="例如：这里节奏偏慢，需重写对话…"></textarea>
        <button type="submit" class="btn-primary" style="margin-top:0.4rem;">添加批注</button>
      </form>
      ${annos.length ? annos.map((a) => `<div class="anno-card">
        ${a.quote ? `<div class="anno-quote">“${escapeHtml(a.quote)}”</div>` : ''}
        <div>${escapeHtml(a.note)}</div>
        <div class="btn-row" style="margin-top:0.35rem;"><button type="button" class="mini-btn" data-del-anno="${escapeHtml(a.id)}">解决并移除</button></div>
      </div>`).join('') : `<p class="muted-note">暂无批注。</p>`}
    `;
  } else if (!bookId || !store.state.books[bookId]) {
    body = `<div class="empty-box">${EMPTY_SVG}断片尚未归属作品，转入后可对照细纲、人物与伏笔。</div>`;
  } else if (ui.refTab === 'neighbors') {
    body = store.listEntries({ bookId, kind: 'chapter' }).map((c, idx) => `<div class="index-row" style="${c.id === ui.activeEntryId ? 'border-left:2px solid var(--accent);padding-left:0.5rem;' : ''}">
      <button type="button" class="index-row-btn" data-jump-from-ref="${escapeHtml(c.id)}">
        <div class="index-row-title"><span class="index-code">${pad3(idx)}</span>${escapeHtml(c.title || '无题')}</div>
        <div class="index-row-meta"><span>${c.wordCount || 0}W</span><span>[${STATUS_CODES[c.status] || 'DRAFT'}]</span></div>
      </button>
    </div>`).join('') || `<p class="muted-note">暂无章节。</p>`;
  } else {
    const list = store.listEntries({ bookId, kind: ui.refTab });
    body = `<div class="btn-row" style="margin:0 0 0.65rem;"><button type="button" class="btn-primary" id="refQuickAddBtn">+ 新建${KIND_LABELS[ui.refTab]}卡</button></div>
      ${list.map((c) => {
        const isBound = ui.refTab === 'outline' && entry?.boundOutlineId === c.id;
        return `<details class="details-box" open>
          <summary><span>${isBound ? '● ' : ''}${escapeHtml(c.title || '无题')}</span></summary>
          <div style="white-space:pre-wrap;font-size:0.84rem;line-height:1.65;color:var(--ink-2);padding:0.25rem 0 0.45rem;">${escapeHtml(c.content || '')}</div>
          <div class="btn-row" style="margin:0 0 0.4rem;">
            ${ui.refTab === 'outline' && entry ? `<button type="button" class="mini-btn ${isBound ? 'active' : ''}" data-bind-outline="${escapeHtml(c.id)}">${isBound ? '已钉选细纲' : '钉选到本章'}</button>` : ''}
            <button type="button" class="mini-btn" data-insert-ref="${escapeHtml(c.id)}">插入名称</button>
            <button type="button" class="mini-btn" data-jump-from-ref="${escapeHtml(c.id)}">编辑</button>
          </div>
        </details>`;
      }).join('') || `<p class="muted-note">暂无${KIND_LABELS[ui.refTab]}。</p>`}`;
  }

  container.innerHTML = `<div class="tabs-bar" style="padding:0;margin-bottom:0.75rem;" role="tablist">
    ${tabs.map(([id, label]) => `<button type="button" role="tab" class="tab-btn" style="padding:0.42rem 0.55rem;font-size:0.8rem;" aria-selected="${ui.refTab === id}" data-ref-tab="${id}">${label}</button>`).join('')}
  </div><div>${body}</div>`;

  $$('[data-ref-tab]', container).forEach((b) => b.addEventListener('click', () => { ui.refTab = b.dataset.refTab; renderRefPanelContent(container); }));
  $('#refCompareSel', container)?.addEventListener('change', (e) => { ui.compareEntryId = e.target.value; renderRefPanelContent(container); });
  $$('[data-ncat]', container).forEach((b) => b.addEventListener('click', () => { ui.nameCat = b.dataset.ncat; ui.nameList = generateNameEntries(ui.nameCat, 12); renderRefPanelContent(container); }));
  $('#rerollNamesBtn', container)?.addEventListener('click', () => { tap('light'); ui.nameList = generateNameEntries(ui.nameCat, 12); renderRefPanelContent(container); });
  $$('[data-insert-name]', container).forEach((b) => b.addEventListener('click', () => { $('#refSheetDialog')?.close?.(); insertIntoEditor(b.dataset.insertName); }));

  $('#annoForm', container)?.addEventListener('submit', (e) => {
    e.preventDefault();
    const note = $('#annoNoteInput', container).value.trim(); if (!note || !entry) return;
    const ta = $('#editorTextarea');
    const quote = ta.value.slice(ta.selectionStart, ta.selectionEnd).trim().slice(0, 48);
    const next = [{ id: uid('anno'), quote, note, createdAt: Date.now() }, ...(entry.annotations || [])];
    store.updateEntry(entry.id, { annotations: next });
    sync.scheduleSync(300); toast('已添加批注'); renderRefPanelContent(container);
  });
  $$('[data-del-anno]', container).forEach((b) => b.addEventListener('click', () => {
    if (!entry) return;
    store.updateEntry(entry.id, { annotations: (entry.annotations || []).filter((x) => x.id !== b.dataset.delAnno) });
    sync.scheduleSync(300); renderRefPanelContent(container);
  }));
  $$('[data-bind-outline]', container).forEach((b) => b.addEventListener('click', () => {
    if (!entry) return;
    const target = entry.boundOutlineId === b.dataset.bindOutline ? '' : b.dataset.bindOutline;
    store.updateEntry(entry.id, { boundOutlineId: target });
    sync.scheduleSync(300); renderBoundOutlineStrip(entry); renderRefPanelContent(container);
    toast(target ? '已钉选本章细纲' : '已取消钉选');
  }));
  $('#refQuickAddBtn', container)?.addEventListener('click', () => {
    const kind = ui.refTab;
    openModal({
      title: `新建${KIND_LABELS[kind]}卡`,
      bodyHtml: `<label for="qcT" class="field-label">标题 / 姓名</label><input id="qcT" type="text" class="full-input" autofocus /><label for="qcB" class="field-label">备注</label><textarea id="qcB" class="full-textarea"></textarea>${kind === 'world' ? `<label for="qcClue" class="field-label">伏笔章节（可选）</label><input id="qcClue" type="text" class="full-input" placeholder="如：第3章埋 / 第12章收" />` : ''}`,
      onSubmit: (form) => {
        const t = $('#qcT', form).value.trim(), c = $('#qcB', form).value.trim(); if (!t && !c) return false;
        const vol = store.listVolumes(bookId, kind)[0] || store.createVolume({ bookId, title: `${KIND_LABELS[kind]}库`, kind });
        store.createEntry({ bookId, volumeId: vol.id, title: t || `新${KIND_LABELS[kind]}`, content: c, kind, status: 'wip', clueStatus: kind === 'world' ? 'planted' : '', clueChapter: $('#qcClue', form)?.value.trim() || '' });
        sync.scheduleSync(300); renderRefPanelContent(container);
      },
    });
  });
  $$('[data-insert-ref]', container).forEach((b) => b.addEventListener('click', () => {
    const tgt = store.state.entries[b.dataset.insertRef]; if (!tgt) return;
    $('#refSheetDialog')?.close?.();
    insertIntoEditor((tgt.title || '').replace(/（.*）|\(.*\)/g, '').trim());
  }));
  $$('[data-jump-from-ref]', container).forEach((b) => b.addEventListener('click', () => {
    $('#refSheetDialog')?.close?.(); navigate('editor', { entryId: b.dataset.jumpFromRef });
  }));
}

// ---------------------------------------------------------------------------
// Find & Replace (Single Chapter + Whole Book!)
// ---------------------------------------------------------------------------
function runChapterFind() {
  const q = $('#findInput').value, text = $('#editorTextarea').value;
  ui.findMatches = []; ui.findIndex = 0;
  if (q) {
    const ql = q.toLowerCase(), tl = text.toLowerCase(); let idx = 0;
    while ((idx = tl.indexOf(ql, idx)) !== -1) { ui.findMatches.push([idx, idx + q.length]); idx += Math.max(1, q.length); }
  }
  $('#findCount').textContent = ui.findMatches.length ? `1/${ui.findMatches.length}` : '0/0';
  if (!$('#findBar')?.hidden && ui.findMatches.length) renderEditorBackdrop(ui.findMatches.slice(0, 200));
  else clearEditorBackdrop();
}

function jumpToFindMatch(delta = 0) {
  if (!ui.findMatches.length) return;
  ui.findIndex = (ui.findIndex + delta + ui.findMatches.length) % ui.findMatches.length;
  const [start, end] = ui.findMatches[ui.findIndex], ta = $('#editorTextarea');
  ta.focus(); ta.setSelectionRange(start, end);
  ta.scrollTop = Math.max(0, (start / Math.max(1, ta.value.length)) * ta.scrollHeight - ta.clientHeight * 0.35);
  $('#findCount').textContent = `${ui.findIndex + 1}/${ui.findMatches.length}`;
}

function openBookFindReplaceModal(bookId) {
  const book = store.state.books[bookId];
  if (!book) return;
  openModal({
    title: `全书查找替换 · ${book.title}`,
    bodyHtml: `
      <label for="bfFind" class="field-label">查找词（全书所有章节与设定）</label>
      <input id="bfFind" type="text" class="full-input" autofocus placeholder="例如：旧角色名" />
      <label for="bfRep" class="field-label">替换为</label>
      <input id="bfRep" type="text" class="full-input" placeholder="例如：新角色名" />
      <div class="btn-row"><button type="button" class="btn-secondary" id="bfPreviewBtn">扫描命中章节</button></div>
      <div id="bfHits" style="margin-top:0.65rem;max-height:36dvh;overflow-y:auto;"></div>
    `,
    footerHtml: `<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">替换勾选章节</button>`,
    onMount: (form) => {
      $('#bfPreviewBtn', form).addEventListener('click', () => {
        const q = $('#bfFind', form).value;
        const box = $('#bfHits', form);
        if (!q) { box.innerHTML = `<p class="muted-note">请先输入查找词。</p>`; return; }
        const matches = store.listEntries({ bookId }).filter((e) => (e.content || '').includes(q) || (e.title || '').includes(q));
        if (!matches.length) { box.innerHTML = `<p class="muted-note">未找到命中。</p>`; return; }
        box.innerHTML = matches.map((e) => {
          const cnt = ((e.content || '').split(q).length - 1) + ((e.title || '').split(q).length - 1);
          return `<label class="setting-row" style="justify-content:flex-start;gap:0.5rem;">
            <input type="checkbox" class="bf-chk" value="${escapeHtml(e.id)}" checked />
            <span style="flex:1;min-inline-size:0;"><strong>${escapeHtml(e.title || '无题')}</strong> <span class="mono" style="color:var(--accent);">×${cnt}</span></span>
          </label>`;
        }).join('');
      });
    },
    onSubmit: async (form) => {
      const q = $('#bfFind', form).value, rep = $('#bfRep', form).value;
      if (!q) return false;
      const checked = $$('.bf-chk:checked', form).map((el) => el.value);
      const targets = checked.length
        ? checked.map((id) => store.state.entries[id]).filter(Boolean)
        : store.listEntries({ bookId }).filter((e) => (e.content || '').includes(q) || (e.title || '').includes(q));
      if (!targets.length) { toast('没有匹配的章节'); return false; }
      await store.saveBookSnapshot(bookId, `全书替换前 (${q}→${rep})`);
      let total = 0;
      for (const e of targets) {
        await store.saveSnapshot(e, 'auto');
        const nextC = (e.content || '').split(q).join(rep);
        const nextT = (e.title || '').split(q).join(rep);
        total += ((e.content || '').split(q).length - 1) + ((e.title || '').split(q).length - 1);
        store.updateEntry(e.id, { title: nextT, content: nextC });
      }
      if (ui.view === 'editor' && targets.some((t) => t.id === ui.activeEntryId)) {
        const cur = store.state.entries[ui.activeEntryId];
        $('#editorTitleInput').value = cur.title; $('#editorTextarea').value = cur.content;
        updateEditorWordCount();
      }
      sync.scheduleSync(300);
      toast(`全书已替换 ${targets.length} 篇 / 共 ${total} 处（已自动留底快照）`);
    },
  });
}

// ---------------------------------------------------------------------------
// Visual Line-by-Line Diff Snapshots & Interactive Conflict Merger
// ---------------------------------------------------------------------------
async function openSnapshotsDialog(entryId) {
  const dlg = $('#snapshotsDialog'), box = $('#snapshotsContent');
  box.innerHTML = `<p class="muted-note mono">LOADING…</p>`;
  dlg.showModal();
  const curEntry = store.state.entries[entryId];
  const [localSnaps, serverSnaps] = await Promise.all([store.listSnapshots(entryId), sync.fetchServerSnapshots(entryId)]);
  const seen = new Set();
  const merged = [...localSnaps, ...serverSnaps]
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .filter((s) => {
      const k = `${Math.floor((s.createdAt || 0) / 5000)}:${s.wordCount}:${(s.content || '').slice(0, 30)}`;
      if (seen.has(k)) return false; seen.add(k); return true;
    });
  if (!merged.length) { box.innerHTML = `<div class="empty-box">${EMPTY_SVG}暂无快照。</div>`; return; }
  const rLabel = { auto: 'AUTO', manual: 'MANUAL', 'pre-sync': 'PRE-SYNC', restore: 'BACKUP' };
  box.innerHTML = merged.map((s, i) => `<div class="snap-card">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;">
      <strong class="mono">${formatRelativeTime(s.createdAt)} · ${s.wordCount || 0}W</strong>
      <span class="index-code">[${rLabel[s.reason] || 'SNAP'}]</span>
    </div>
    <div class="snap-preview">${escapeHtml(s.content || '')}</div>
    <div class="btn-row">
      <button type="button" class="mini-btn" data-diff-snap="${i}">对比当前版本</button>
      <button type="button" class="btn-secondary" data-restore-snap="${i}">恢复此版本</button>
    </div>
    <div id="snapDiff_${i}"></div>
  </div>`).join('');

  $$('[data-diff-snap]', box).forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.diffSnap), snap = merged[idx];
    const target = $(`#snapDiff_${idx}`, box);
    if (target.innerHTML) { target.innerHTML = ''; return; }
    const diff = computeLineDiff(snap.content || '', curEntry?.content || '');
    target.innerHTML = `<div class="diff-box">${diff.map((l) => `<div class="diff-line ${l.type}">${l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  '}${escapeHtml(l.text)}</div>`).join('')}</div>
      <p class="muted-note" style="font-size:0.74rem;">红色为快照旧行（当前已删），绿色为当前新增行。</p>`;
  }));

  $$('[data-restore-snap]', box).forEach((b) => b.addEventListener('click', async () => {
    const snap = merged[Number(b.dataset.restoreSnap)], cur = store.state.entries[entryId];
    if (!snap || !cur) return;
    await store.saveSnapshot(cur, 'restore');
    store.updateEntry(entryId, { title: snap.title || cur.title, content: snap.content || '' });
    dlg.close();
    if (ui.view === 'editor' && ui.activeEntryId === entryId) {
      $('#editorTitleInput').value = snap.title || cur.title; $('#editorTextarea').value = snap.content || '';
      resetUndo(snap.content || ''); updateEditorWordCount();
    }
    sync.scheduleSync(300); toast('已恢复快照');
  }));
}

function openConflictMergeDialog(copyId) {
  const copy = store.state.entries[copyId];
  const orig = copy?.conflictOf ? store.state.entries[copy.conflictOf] : null;
  if (!copy || !orig) { toast('原版本已不存在'); return; }
  const hunks = buildDiffHunks(orig.content || '', copy.content || '');
  const dlg = $('#snapshotsDialog'), box = $('#snapshotsContent');
  $('#snapshotsTitle').textContent = '冲突逐段合并';

  const renderHunks = () => {
    box.innerHTML = `<p class="muted-note">原版：<strong>${escapeHtml(orig.title)}</strong> / 副本：<strong>${escapeHtml(copy.title)}</strong></p>
      ${hunks.map((h, i) => h.type === 'same'
        ? `<div class="diff-line" style="color:var(--ink-muted);padding:0.2rem 0.4rem;">${escapeHtml(h.lines.join('\n').slice(0, 120))}${h.lines.join('\n').length > 120 ? '…' : ''}</div>`
        : `<div class="diff-hunk">
            <div class="diff-hunk-head">
              <span class="mono" style="font-size:0.72rem;">差异段 #${i + 1}</span>
              <span class="btn-row" style="margin:0;">
                <button type="button" class="mini-btn ${h.choice === 'old' ? 'active' : ''}" data-hc="${i}" data-v="old">用原版</button>
                <button type="button" class="mini-btn ${h.choice === 'new' ? 'active' : ''}" data-hc="${i}" data-v="new">用副本</button>
                <button type="button" class="mini-btn ${h.choice === 'both' ? 'active' : ''}" data-hc="${i}" data-v="both">都保留</button>
              </span>
            </div>
            ${h.oldLines.length ? `<div class="diff-line del">${escapeHtml(h.oldLines.join('\n'))}</div>` : ''}
            ${h.newLines.length ? `<div class="diff-line add">${escapeHtml(h.newLines.join('\n'))}</div>` : ''}
          </div>`
      ).join('')}
      <div class="btn-row" style="justify-content:flex-end;margin-top:1rem;">
        <button type="button" class="btn-primary" id="applyConflictMergeBtn">写入原版并移走副本</button>
      </div>`;

    $$('[data-hc]', box).forEach((b) => b.addEventListener('click', () => {
      hunks[Number(b.dataset.hc)].choice = b.dataset.v; renderHunks();
    }));
    $('#applyConflictMergeBtn', box)?.addEventListener('click', async () => {
      const mergedLines = [];
      for (const h of hunks) {
        if (h.type === 'same') mergedLines.push(...h.lines);
        else if (h.choice === 'old') mergedLines.push(...h.oldLines);
        else if (h.choice === 'new') mergedLines.push(...h.newLines);
        else mergedLines.push(...h.oldLines, ...h.newLines);
      }
      await store.saveSnapshot(orig, 'restore');
      await store.saveSnapshot(copy, 'restore');
      store.updateEntry(orig.id, { content: mergedLines.join('\n') });
      store.softDeleteEntry(copy.id);
      sync.scheduleSync(300);
      dlg.close();
      $('#snapshotsTitle').textContent = '历史快照与对比';
      navigate('editor', { entryId: orig.id });
      toast('已合并冲突并保留两份快照');
    });
  };
  renderHunks();
  dlg.showModal();
}

// ---------------------------------------------------------------------------
// Export Modal (.txt / .md / .epub / Word .doc)
// ---------------------------------------------------------------------------
function openExportBookModal(bookId) {
  const book = store.state.books[bookId]; if (!book) return;
  const chapterVols = store.listVolumes(bookId, 'chapter');
  openModal({
    title: `导出 · ${book.title}`,
    bodyHtml: `
      <div class="field-label mono" style="margin-top:0;">FORMAT</div>
      <div class="btn-row" style="margin-top:0.2rem;">
        <button type="button" class="btn-primary mono" data-exp-fmt="docx">.DOCX (真 Word)</button>
        <button type="button" class="btn-secondary mono" data-exp-fmt="epub">.EPUB 3 (含封面)</button>
        <button type="button" class="btn-secondary mono" data-exp-fmt="txt">.TXT</button>
        <button type="button" class="btn-secondary mono" data-exp-fmt="md">.MD</button>
      </div>
      <div class="field-label mono" style="margin-top:1rem;">包含正文卷（默认全选）</div>
      ${chapterVols.map((v) => `<label class="setting-row" style="justify-content:flex-start;gap:0.5rem;"><input type="checkbox" class="exp-vol-chk" value="${escapeHtml(v.id)}" checked /><span>${escapeHtml(v.title)}</span></label>`).join('')}
      <p class="muted-note" style="margin-top:0.6rem;">.DOCX 为标准 OOXML 文档，Word / WPS 原生打开无警告；.EPUB 3 含封面与目录。</p>
    `,
    footerHtml: `<button type="submit" value="cancel" class="btn-secondary">关闭</button>`,
    onMount: (form, dlg) => {
      $$('[data-exp-fmt]', form).forEach((b) => b.addEventListener('click', () => {
        const fmt = b.dataset.expFmt;
        const selVols = new Set($$('.exp-vol-chk:checked', form).map((el) => el.value));
        const vols = Object.values(store.state.volumes).filter((v) => selVols.size === 0 || selVols.has(v.id));
        const chapters = store.listEntries({ bookId, kind: 'chapter' }).filter((e) => selVols.size === 0 || selVols.has(e.volumeId));
        const baseName = book.title.replace(/[\\/:*?"<>|]/g, '_');

        if (fmt === 'txt') {
          const plat = store.settings.exportPlatform || 'general';
          const outChs = plat === 'general' ? chapters : chapters.map((c) => ({ ...c, content: formatForPlatform(c.content, plat) }));
          downloadTextFile(`${baseName}.txt`, formatBookAsTxt(book, vols, outChs, { indent: plat === 'general' && store.settings.autoIndent }));
        } else if (fmt === 'md') {
          downloadTextFile(`${baseName}.md`, formatBookAsMarkdown(book, vols, chapters), 'text/markdown;charset=utf-8');
        } else if (fmt === 'epub') {
          const bytes = buildEpubBytes(book, chapters, { volumes: vols, author: book.author || '' });
          downloadBinaryFile(`${baseName}.epub`, bytes, 'application/epub+zip');
        } else if (fmt === 'docx') {
          downloadBinaryFile(`${baseName}.docx`, buildDocxBytes(book, chapters, { volumes: vols, author: book.author || '', fontFamily: store.settings.fontFamily }), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        } else if (fmt === 'doc') {
          downloadTextFile(`${baseName}.doc`, buildWordDocHtml(book, chapters), 'application/msword;charset=utf-8');
        }
        toast(`已导出 .${fmt.toUpperCase()}`);
        dlg.close();
      }));
    },
  });
}

// ---------------------------------------------------------------------------
// Appearance / Album Themes / Custom Font Import / Chapter Target Dialog
// ---------------------------------------------------------------------------
function openAppearanceDialog() {
  const dlg = $('#appearanceDialog'), box = $('#appearanceContent');
  const render = (preserveScrollLeft = null) => {
    const cur = store.settings;
    const customFonts = store.state.customFonts || [];
    const filtered = PAPER_PRESETS.filter((p) => ui.themeFilter === 'all' || p.mode === ui.themeFilter);
    const lightCount = PAPER_PRESETS.filter((p) => p.mode === 'light').length;
    const darkCount = PAPER_PRESETS.filter((p) => p.mode === 'dark').length;

    box.innerHTML = `
      <div class="field-label" style="margin-top:0;">专辑主题 (${PAPER_PRESETS.length})</div>
      <div class="filter-strip" style="margin-bottom:0.35rem;">
        <button type="button" class="mini-btn ${ui.themeFilter === 'all' ? 'active' : ''}" data-tfilter="all">全部 (${PAPER_PRESETS.length})</button>
        <button type="button" class="mini-btn ${ui.themeFilter === 'light' ? 'active' : ''}" data-tfilter="light">昼 · 白纸黑字 (${lightCount})</button>
        <button type="button" class="mini-btn ${ui.themeFilter === 'dark' ? 'active' : ''}" data-tfilter="dark">夜 · 深色护眼 (${darkCount})</button>
      </div>
      <div class="theme-carousel-wrap">
        <div class="theme-carousel" id="themeCarousel" role="region" aria-label="左右滑动选择主题">
          ${filtered.map((p) => {
            const active = cur.paper === p.id;
            const coverCls = p.cover ? `is-cover cover-${p.cover}` : '';
            const middleHtml = p.cover
              ? `<div class="sleeve-cover-mark">${p.coverMark}</div><div class="sleeve-glyph" style="font-size:1.15rem;margin-top:0.15rem;">${p.name}</div>`
              : `<div class="sleeve-glyph">墨</div><div class="sleeve-lines"><i></i><i></i></div>`;
            return `<button type="button" class="theme-sleeve ${coverCls}" data-paper-pick="${p.id}"
              style="background:${p.bg};color:${p.fg};border-color:${p.cover ? p.fg : p.rule};"
              aria-pressed="${active}">
              <div class="sleeve-top">
                <span>${p.code}</span>
                <span class="sleeve-dot" style="background:${p.accent};"></span>
              </div>
              ${middleHtml}
              <div class="sleeve-foot">
                <span>${p.name}</span>
                ${active ? `<span class="sleeve-badge" style="color:${p.accent};">当前</span>` : `<span class="sleeve-badge">${p.mode === 'dark' ? '夜' : '昼'}</span>`}
              </div>
            </button>`;
          }).join('')}
        </div>
        <div class="carousel-hint">
          <span>← 左右滑动浏览并点选（含相对性理论封面款）</span>
          <span>${filtered.length} 款</span>
        </div>
      </div>

      <div class="field-label">密码锁与工具</div>
      <div class="setting-row">
        <div>
          <div style="font-weight:600;">密码锁</div>
          <div class="muted-note" style="margin:0;font-size:0.74rem;">${cur.appLockHash ? '已开启（PBKDF2 加密）· 启动或离开后台超 15 秒锁屏' : '未开启 · 保护隐私稿件'}</div>
        </div>
        <button type="button" class="${cur.appLockHash ? 'btn-secondary' : 'btn-primary'}" id="optAppLockBtn" style="flex:none;">${cur.appLockHash ? '管理 / 关闭' : '设置密码'}</button>
      </div>
      ${(cur.appLockHash && canBiometric()) ? `<div class="setting-row"><label for="optBiometric">开启指纹 / 面容快捷解锁</label><input id="optBiometric" type="checkbox" ${cur.useBiometric ? 'checked' : ''} /></div>` : ''}
      <div class="setting-row" style="margin-bottom:0.85rem;">
        <div>
          <div style="font-weight:600;">随机起名器</div>
          <div class="muted-note" style="margin:0;font-size:0.74rem;">现代 / 古风 / 地名 / 门派 / 欧美名与地名</div>
        </div>
        <button type="button" class="btn-secondary" id="optNameGenBtn" style="flex:none;">打开</button>
      </div>

      <div class="field-label">字体</div>
      <div class="swatch-grid">
        ${[['sans', '黑体', 'var(--font-sans)'], ['serif', '宋体', 'var(--font-serif)'], ['kai', '楷体', 'var(--font-kai)']].map(([id, label, fam]) => `<button type="button" class="swatch-btn" data-font-pick="${id}" style="font-family:${fam};" aria-pressed="${cur.fontFamily === id}">
          <span class="swatch-sample" style="font-family:${fam};">字体</span><span>${label}</span>
        </button>`).join('')}
        ${customFonts.map((f) => {
          const cfam = ui.loadedFontFaces.get(f.id);
          const famCss = cfam ? `'${cfam}', var(--font-sans)` : 'var(--font-sans)';
          return `<div style="position:relative;display:flex;flex-direction:column;">
          <button type="button" class="swatch-btn" style="flex:1;font-family:${famCss};" data-font-pick="custom:${escapeHtml(f.id)}" aria-pressed="${cur.fontFamily === `custom:${f.id}`}">
            <span class="swatch-sample" style="font-family:${famCss};">字体</span><span>${escapeHtml(f.name.slice(0, 6))}</span>
          </button>
          <button type="button" class="mini-btn" style="padding:0.1rem;font-size:0.68rem;" data-del-font="${escapeHtml(f.id)}">移除</button>
        </div>`;
        }).join('')}
      </div>
      <div class="btn-row" style="margin:0 0 0.8rem;"><button type="button" class="btn-secondary" id="importFontBtn">+ 导入本地字体 (.ttf / .otf / .woff2，如霞鹜文楷)</button></div>

      <div class="setting-row"><label for="optFontSize">字号（<strong class="mono" id="optFontSizeVal">${Math.round((cur.fontSizeRem || 1.0625) * 16)}px</strong>）</label><input id="optFontSize" type="range" min="15" max="26" step="1" value="${Math.round((cur.fontSizeRem || 1.0625) * 16)}" /></div>
      <div class="setting-row"><label for="optLineHeight">行距（<strong class="mono" id="optLhVal">${cur.lineHeight || 1.9}</strong>）</label><input id="optLineHeight" type="range" min="1.5" max="2.4" step="0.05" value="${cur.lineHeight || 1.9}" /></div>
      <div class="setting-row"><label for="optAutoIndent">回车自动首行缩进（　　）</label><input id="optAutoIndent" type="checkbox" ${cur.autoIndent ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optTypewriter">打字机居中模式</label><input id="optTypewriter" type="checkbox" ${cur.typewriterMode ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optParaFocus">段落聚焦（暗化其他段落）</label><input id="optParaFocus" type="checkbox" ${cur.paraFocus ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optHaptics">按键轻震动触感（APK / 手机）</label><input id="optHaptics" type="checkbox" ${cur.haptics !== false ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optPunctBar">键盘上方标点工具栏</label><input id="optPunctBar" type="checkbox" ${cur.showPunctBar ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optQuoteStyle">默认引号</label><select id="optQuoteStyle"><option value="cn" ${cur.punctPreset === 'cn' ? 'selected' : ''}>“”</option><option value="corner" ${cur.punctPreset === 'corner' ? 'selected' : ''}>「」</option></select></div>
      <div class="setting-row"><label for="optWidth">电脑版心</label><select id="optWidth"><option value="narrow" ${cur.focusWidth === 'narrow' ? 'selected' : ''}>窄版</option><option value="normal" ${cur.focusWidth === 'normal' ? 'selected' : ''}>新书标准</option><option value="wide" ${cur.focusWidth === 'wide' ? 'selected' : ''}>宽幅</option></select></div>
      <div class="setting-row"><label for="optShowChTarget">显示单章字数目标提示</label><input id="optShowChTarget" type="checkbox" ${cur.showChapterTarget !== false ? 'checked' : ''} /></div>
      <div class="setting-row" style="border-bottom:0;${cur.showChapterTarget === false ? 'opacity:0.45;' : ''}">
        <label for="optChMin">单章目标区间（下限 – 上限）</label>
        <span style="display:flex;gap:0.3rem;align-items:center;">
          <input id="optChMin" type="number" min="100" step="100" class="mono" style="width:74px;padding:0.2rem 0.3rem;" value="${cur.chapterTargetMin || 2000}" />–
          <input id="optChMax" type="number" min="100" step="100" class="mono" style="width:74px;padding:0.2rem 0.3rem;" value="${cur.chapterTargetMax || 4000}" />
        </span>
      </div>
    `;

    const carousel = $('#themeCarousel', box);
    if (carousel && preserveScrollLeft !== null) {
      carousel.scrollLeft = preserveScrollLeft;
    } else if (carousel) {
      const activeEl = $('[aria-pressed="true"]', carousel);
      if (activeEl) activeEl.scrollIntoView({ behavior: 'auto', inline: 'center', block: 'nearest' });
    }

    $$('[data-tfilter]', box).forEach((b) => b.addEventListener('click', () => {
      ui.themeFilter = b.dataset.tfilter;
      render(0);
    }));
    $$('[data-paper-pick]', box).forEach((b) => b.addEventListener('click', () => {
      tap('light');
      const sl = carousel ? carousel.scrollLeft : 0;
      store.updateSettings({ paper: b.dataset.paperPick });
      applySettings();
      render(sl);
    }));
    $$('[data-font-pick]', box).forEach((b) => b.addEventListener('click', () => { const sl = carousel ? carousel.scrollLeft : 0; store.updateSettings({ fontFamily: b.dataset.fontPick }); applySettings(); render(sl); }));
    $$('[data-del-font]', box).forEach((b) => b.addEventListener('click', async () => { const sl = carousel ? carousel.scrollLeft : 0; await store.deleteCustomFont(b.dataset.delFont); applySettings(); render(sl); }));
    $('#importFontBtn', box)?.addEventListener('click', () => $('#fontFileInput').click());
    $('#optAppLockBtn', box)?.addEventListener('click', () => openAppLockSetupDialog());
    $('#optBiometric', box)?.addEventListener('change', (e) => {
      store.updateSettings({ useBiometric: e.target.checked });
      toast(e.target.checked ? '已启用指纹 / 面容解锁' : '已关闭生物识别解锁');
    });
    $('#optNameGenBtn', box)?.addEventListener('click', () => { dlg.close(); openNameGeneratorModal(); });
    $('#optFontSize', box)?.addEventListener('input', (e) => { const px = Number(e.target.value); $('#optFontSizeVal', box).textContent = `${px}px`; store.updateSettings({ fontSizeRem: +(px / 16).toFixed(4) }); applySettings(); });
    $('#optLineHeight', box)?.addEventListener('input', (e) => { const lh = Number(e.target.value); $('#optLhVal', box).textContent = String(lh); store.updateSettings({ lineHeight: lh }); applySettings(); });
    $('#optAutoIndent', box)?.addEventListener('change', (e) => store.updateSettings({ autoIndent: e.target.checked }));
    $('#optTypewriter', box)?.addEventListener('change', (e) => store.updateSettings({ typewriterMode: e.target.checked }));
    $('#optParaFocus', box)?.addEventListener('change', (e) => { store.updateSettings({ paraFocus: e.target.checked }); applyParagraphFocus(); });
    $('#optHaptics', box)?.addEventListener('change', (e) => store.updateSettings({ haptics: e.target.checked }));
    $('#optPunctBar', box)?.addEventListener('change', (e) => { store.updateSettings({ showPunctBar: e.target.checked }); applySettings(); });
    $('#optQuoteStyle', box)?.addEventListener('change', (e) => { store.updateSettings({ punctPreset: e.target.value }); applySettings(); });
    $('#optWidth', box)?.addEventListener('change', (e) => { store.updateSettings({ focusWidth: e.target.value }); applySettings(); });
    $('#optShowChTarget', box)?.addEventListener('change', (e) => {
      const sl = carousel ? carousel.scrollLeft : 0;
      store.updateSettings({ showChapterTarget: e.target.checked });
      updateEditorWordCount();
      render(sl);
    });
    const applyChRange = () => {
      const minVal = Math.max(100, Number($('#optChMin', box)?.value) || 2000);
      const maxVal = Math.max(minVal, Number($('#optChMax', box)?.value) || 4000);
      store.updateSettings({ chapterTargetMin: minVal, chapterTargetMax: maxVal });
      if ($('#optChMax', box)) $('#optChMax', box).value = String(maxVal);
      updateEditorWordCount();
    };
    $('#optChMin', box)?.addEventListener('change', applyChRange);
    $('#optChMax', box)?.addEventListener('change', applyChRange);
  };
  dlg._rerender = () => render(null);
  render(null);
  dlg.showModal();
}

function openAppLockSetupDialog() {
  const hasLock = Boolean(store.settings.appLockHash);
  const refreshAfterLockChange = () => {
    if (ui.view === 'sync') renderSyncView();
    if ($('#appearanceDialog')?.open) $('#appearanceDialog')._rerender?.();
  };
  openModal({
    title: hasLock ? '管理密码锁' : '设置密码锁',
    bodyHtml: hasLock
      ? `<p class="muted-note" style="color:var(--ink);">当前已开启 PBKDF2 加密密码锁。应用启动或离开后台超过 15 秒切回时需输入密码解锁，连错 5 次冷却 30 秒。</p>`
      : `<label for="newLockPin" class="field-label mono">4–8 DIGIT PIN</label><input id="newLockPin" type="password" inputmode="numeric" maxlength="8" class="full-input mono" placeholder="输入 4–8 位数字密码" autofocus /><p class="muted-note">采用随机盐 PBKDF2 加密保存，无法找回，请务必牢记；连续输错 5 次将冷却 30 秒。</p>`,
    footerHtml: hasLock
      ? `<button type="button" class="btn-danger" id="disableLockBtn" style="margin-inline-end:auto;">关闭密码锁</button><button type="button" class="btn-secondary" id="lockNowBtn">立即锁定</button><button type="submit" value="cancel" class="btn-primary">完成</button>`
      : `<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">启用密码锁</button>`,
    onMount: (form, dlg) => {
      $('#disableLockBtn', form)?.addEventListener('click', async () => {
        store.updateSettings({ appLockHash: '', useBiometric: false, lockFailCount: 0, lockCooldownUntil: 0 }); await store.flush();
        toast('已关闭密码锁'); dlg.close(); refreshAfterLockChange();
      });
      $('#lockNowBtn', form)?.addEventListener('click', () => {
        dlg.close();
        if ($('#appearanceDialog')?.open) $('#appearanceDialog').close();
        maybeLockApp();
      });
    },
    onSubmit: async (form) => {
      if (hasLock) return;
      const pin = $('#newLockPin', form).value.trim();
      if (pin.length < 4) { toast('请至少输入 4 位数字'); return false; }
      const h = await hashPin(pin);
      store.updateSettings({ appLockHash: h }); await store.flush();
      toast('已开启密码锁'); refreshAfterLockChange();
    },
  });
}

function openNameGeneratorModal() {
  ui.nameList = generateNameEntries(ui.nameCat, 12);
  const render = (body) => {
    body.innerHTML = `<div class="filter-strip">${NAME_CATEGORIES.map(([id, l]) => `<button type="button" class="mini-btn ${ui.nameCat === id ? 'active' : ''}" data-mcat="${id}">${l}</button>`).join('')}</div>
      ${renderNameGridHtml(ui.nameList, ui.nameCat, 'data-pick-name')}
      <p class="muted-note">点击名字即可复制中文译名${ui.view === 'editor' ? '（在编辑器中直接插入光标处）' : ''}。</p>`;
    $$('[data-mcat]', body).forEach((b) => b.addEventListener('click', () => { ui.nameCat = b.dataset.mcat; ui.nameList = generateNameEntries(ui.nameCat, 12); render(body); }));
    $$('[data-pick-name]', body).forEach((b) => b.addEventListener('click', async () => {
      const name = b.dataset.pickName;
      if (ui.view === 'editor') { $('#modalDialog').close(); insertIntoEditor(name); }
      else { toast((await copyText(name)) ? `已复制：${name}` : name); }
    }));
  };
  openModal({
    title: '随机起名器',
    bodyHtml: `<div id="nameGenBox"></div>`,
    footerHtml: `<button type="button" class="btn-secondary" id="rerollModalNames">换一批</button><button type="submit" value="cancel" class="btn-primary">完成</button>`,
    onMount: (form) => {
      const box = $('#nameGenBox', form); render(box);
      $('#rerollModalNames', form).addEventListener('click', () => { tap('light'); ui.nameList = generateNameEntries(ui.nameCat, 12); render(box); });
    },
  });
}

function openChapterMetaDialog(entryId) {
  const entry = store.state.entries[entryId];
  if (!entry) return;
  openModal({
    title: '本章摘要 / 视角 / 故事时间',
    bodyHtml: `<label for="cmSyn" class="field-label" style="margin-top:0;">场景摘要（不计入正文）</label><textarea id="cmSyn" class="full-textarea" style="min-block-size:3lh;">${escapeHtml(entry.synopsis || '')}</textarea>
      <label for="cmPov" class="field-label">视角人物 (POV)</label><input id="cmPov" type="text" class="full-input" value="${escapeHtml(entry.pov || '')}" placeholder="例如：林舟" />
      <label for="cmTime" class="field-label">故事内时间（时间线排序用）</label><input id="cmTime" type="text" class="full-input" value="${escapeHtml(entry.storyTime || '')}" placeholder="例如：D01 03:07 / 秋分夜" />
      <label for="cmGoal" class="field-label">本章独立字数目标（留空用全局设置）</label><input id="cmGoal" type="number" class="full-input mono" min="0" step="100" value="${entry.targetWords || 0}" />`,
    onSubmit: (form) => {
      store.updateEntry(entry.id, {
        synopsis: $('#cmSyn', form).value.trim(),
        pov: $('#cmPov', form).value.trim(),
        storyTime: $('#cmTime', form).value.trim(),
        targetWords: Math.max(0, Number($('#cmGoal', form).value) || 0),
      });
      sync.scheduleSync(300); updateEditorWordCount(); toast('已保存章节元信息');
    },
  });
}

function openAddRelationDialog(bookId) {
  const book = store.state.books[bookId];
  const chars = store.listEntries({ bookId, kind: 'character' });
  const names = chars.map((c) => String(c.title || '').replace(/（.*）|\(.*\)/g, '').trim()).filter(Boolean);
  if (!book || names.length < 2) { toast('请先添加至少 2 位人物'); return; }
  openModal({
    title: '添加 / 更新人物关系',
    bodyHtml: `<label for="rlA" class="field-label" style="margin-top:0;">人物 A</label><select id="rlA" class="full-input">${names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('')}</select>
      <label for="rlB" class="field-label">人物 B</label><select id="rlB" class="full-input">${names.map((n, i) => `<option value="${escapeHtml(n)}" ${i === 1 ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')}</select>
      <label for="rlLbl" class="field-label">关系标签（如：宿敌 / 兄妹 / 盟友）</label><input id="rlLbl" type="text" class="full-input" maxlength="8" placeholder="宿敌" required />
      <label for="rlRef" class="field-label">备注 / 转折章节（可选）</label><input id="rlRef" type="text" class="full-input" placeholder="第12章反目" />`,
    onSubmit: (form) => {
      const a = $('#rlA', form).value, b = $('#rlB', form).value, label = $('#rlLbl', form).value.trim();
      if (!label || a === b) { toast('请选择两位不同人物并填写关系标签'); return false; }
      const key = [a, b].sort().join('||');
      const rest = (book.relations || []).filter((r) => [r.a, r.b].sort().join('||') !== key);
      store.updateBook(book.id, { relations: [{ a, b, label, chapterRef: $('#rlRef', form).value.trim() }, ...rest] });
      sync.scheduleSync(300); toast('已保存关系标签'); renderBookView();
    },
  });
}

async function openBookSnapshotsModal(bookId) {
  const book = store.state.books[bookId]; if (!book) return;
  const snaps = await store.listBookSnapshots(bookId);
  openModal({
    title: `整书快照 · ${book.title}`,
    bodyHtml: `<p class="muted-note">可一键将整本书的卷与章节回滚至某个历史时刻（回滚前会自动留档当前状态，最多保留 12 份）。</p>
      <div class="btn-row" style="margin:0 0 0.7rem;"><button type="button" class="btn-primary" id="saveBookSnapNowBtn">+ 立即存整书快照</button></div>
      <div style="max-height:42dvh;overflow-y:auto;border:1px solid var(--rule);">
        ${snaps.length ? snaps.map((s) => `<div class="setting-row" style="padding:0.5rem 0.6rem;">
          <div><strong>${escapeHtml(s.label || '快照')}</strong><div class="muted-note mono" style="margin:0;font-size:0.72rem;">${formatRelativeTime(s.createdAt)} · ${s.chapterCount} 章 · ${formatNumber(s.wordCount)} 字</div></div>
          <button type="button" class="mini-btn" data-restore-bsnap="${escapeHtml(s.id)}">回滚</button>
        </div>`).join('') : `<p class="muted-note" style="padding:0.65rem;">暂无整书快照。</p>`}
      </div>`,
    footerHtml: `<button type="submit" value="cancel" class="btn-secondary">关闭</button>`,
    onMount: (form, dlg) => {
      $('#saveBookSnapNowBtn', form)?.addEventListener('click', async () => {
        await store.saveBookSnapshot(bookId, '手动整书快照');
        toast('已存整书快照'); dlg.close(); openBookSnapshotsModal(bookId);
      });
      $$('[data-restore-bsnap]', form).forEach((btn) => btn.addEventListener('click', async () => {
        if (!await confirmModal('回滚整本书', '将恢复该快照中的分卷与章节内容（当前状态会先自动存一份快照）。确定继续吗？', '回滚')) return;
        const r = await store.restoreBookSnapshot(btn.dataset.restoreBsnap);
        if (r) { sync.scheduleSync(300); toast(`已回滚 ${r.chapters} 章 / ${formatNumber(r.words)} 字`); dlg.close(); renderBookView(); renderSidebarTree(); }
      }));
    },
  });
}

function openBookDialog(editBookId = null) {
  const existing = editBookId ? store.state.books[editBookId] : null;
  openModal({
    title: existing ? '编辑作品' : '新建作品',
    bodyHtml: `<label for="btI" class="field-label">书名</label><input id="btI" type="text" class="full-input" autofocus value="${escapeHtml(existing?.title || '')}" placeholder="例如：长夜渡" required />
      <label for="bsI" class="field-label">副题 / 一句话备忘</label><input id="bsI" type="text" class="full-input" value="${escapeHtml(existing?.subtitle || '')}" />
      <label for="baI" class="field-label">作者署名（用于 EPUB 3 / DOCX 导出）</label><input id="baI" type="text" class="full-input" value="${escapeHtml(existing?.author || '')}" placeholder="例如：笔名" />
      <label for="bwI" class="field-label">目标字数</label><input id="bwI" type="number" class="full-input mono" min="1000" step="1000" value="${existing?.targetWords || 100000}" />
      <label class="setting-row" style="border-bottom:0;margin-top:0.4rem;"><span>私密作品加锁（打开时验证应用密码）</span><input id="bLockChk" type="checkbox" ${existing?.locked ? 'checked' : ''} /></label>`,
    footerHtml: `${existing ? `<button type="button" class="btn-danger" id="mDelBookBtn" style="margin-inline-end:auto;">删除</button>` : ''}<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">${existing ? '保存' : '创建并落笔'}</button>`,
    onMount: (form, dlg) => {
      $('#mDelBookBtn', form)?.addEventListener('click', async () => {
        if (await confirmModal('删除作品', `确定将《${existing.title}》移入回收站吗？`, '删除', true)) {
          store.deleteBook(existing.id); await store.flush();
          dlg.close(); sync.scheduleSync(300); toast('已移入回收站'); navigate('shelf');
        }
      });
    },
    onSubmit: (form) => {
      const title = $('#btI', form).value.trim(); if (!title) return false;
      const author = $('#baI', form).value.trim();
      const locked = Boolean($('#bLockChk', form)?.checked);
      if (locked && !store.settings.appLockHash) toast('提示：请先在「设置 → 密码锁」中启用应用密码');
      if (existing) {
        store.updateBook(existing.id, { title, subtitle: $('#bsI', form).value.trim(), author, locked, targetWords: Number($('#bwI', form).value) || 100000 });
        sync.scheduleSync(300); renderCurrentView(); renderSidebarTree();
      } else {
        const { book, firstVolId } = store.createBook({ title, subtitle: $('#bsI', form).value.trim(), author, locked, targetWords: Number($('#bwI', form).value) || 100000 });
        const ch = store.createEntry({ bookId: book.id, volumeId: firstVolId, title: '第一章', content: store.settings.autoIndent ? '　　' : '', kind: 'chapter', status: 'wip' });
        sync.scheduleSync(300); navigate('editor', { bookId: book.id, entryId: ch.id });
      }
    },
  });
}

function openNewVolumeDialog(bookId, kind) {
  openModal({
    title: `新建${KIND_LABELS[kind] || ''}分卷`,
    bodyHtml: `<label for="nvT" class="field-label">卷名</label><input id="nvT" type="text" class="full-input" autofocus required />`,
    onSubmit: (form) => { const t = $('#nvT', form).value.trim(); if (!t) return false; store.createVolume({ bookId, title: t, kind }); sync.scheduleSync(300); renderBookView(); },
  });
}

function openMoveEntryDialog(entryId) {
  const entry = store.state.entries[entryId], books = store.listBooks();
  if (!entry || !books.length) { toast('请先新建作品'); return; }
  const initBookId = entry.bookId || books[0].id;
  const volOpts = (bId) => store.listVolumes(bId).map((v) => `<option value="${escapeHtml(v.id)}" data-kind="${escapeHtml(v.kind)}" ${v.id === entry.volumeId ? 'selected' : ''}>${escapeHtml(v.title)} (${KIND_LABELS[v.kind]})</option>`).join('');
  openModal({
    title: '移动 / 转入作品',
    bodyHtml: `<label for="mbS" class="field-label">作品</label><select id="mbS" class="full-input">${books.map((b) => `<option value="${escapeHtml(b.id)}" ${b.id === initBookId ? 'selected' : ''}>${escapeHtml(b.title)}</option>`).join('')}</select>
      <label for="mvS" class="field-label">分卷</label><select id="mvS" class="full-input">${volOpts(initBookId)}</select>`,
    onMount: (form) => $('#mbS', form).addEventListener('change', (e) => { $('#mvS', form).innerHTML = volOpts(e.target.value); }),
    onSubmit: (form) => {
      const vs = $('#mvS', form);
      store.updateEntry(entryId, { bookId: $('#mbS', form).value, volumeId: vs.value, kind: vs.selectedOptions[0]?.dataset?.kind || 'chapter' });
      sync.scheduleSync(300); toast('已移动'); renderCurrentView(); renderSidebarTree();
    },
  });
}

function openChapterTargetDialog() {
  const cur = store.settings;
  openModal({
    title: '单章字数目标',
    bodyHtml: `
      <label class="setting-row" style="border-top:0;padding-top:0;"><span>在编辑器显示「距/超」提示</span><input id="ctShow" type="checkbox" ${cur.showChapterTarget !== false ? 'checked' : ''} /></label>
      <label for="ctMin" class="field-label">单章下限（字）</label>
      <input id="ctMin" type="number" min="100" step="100" class="full-input mono" value="${cur.chapterTargetMin || 2000}" />
      <label for="ctMax" class="field-label">单章上限（字）</label>
      <input id="ctMax" type="number" min="100" step="100" class="full-input mono" value="${cur.chapterTargetMax || 4000}" />
      <p class="muted-note">关闭上方开关即可隐藏提示，安心写作无压迫感。</p>
    `,
    onSubmit: (form) => {
      const show = $('#ctShow', form).checked;
      const minW = Math.max(100, Number($('#ctMin', form).value) || 2000);
      const maxW = Math.max(minW, Number($('#ctMax', form).value) || 4000);
      store.updateSettings({ showChapterTarget: show, chapterTargetMin: minW, chapterTargetMax: maxW });
      updateEditorWordCount();
    },
  });
}

function openGoalDialog() {
  openModal({
    title: '每日目标字数',
    bodyHtml: `<label for="goalI" class="field-label mono">TARGET</label><input id="goalI" type="number" class="full-input mono" min="100" step="100" value="${store.settings.dailyGoal || 2000}" autofocus />`,
    onSubmit: (form) => { store.updateSettings({ dailyGoal: Math.max(100, Number($('#goalI', form).value) || 2000) }); renderShelf(); },
  });
}

function openDeviceDialog() {
  openModal({
    title: '设备与同步服务器',
    bodyHtml: `<label for="dnI" class="field-label">设备名</label><input id="dnI" type="text" class="full-input" value="${escapeHtml(store.settings.deviceName || '')}" />
      <label for="suI" class="field-label mono">SERVER URL</label><input id="suI" type="text" class="full-input mono" value="${escapeHtml(store.settings.syncServerUrl || '')}" placeholder="http://192.168.1.100:3780" />`,
    onSubmit: async (form) => { store.updateSettings({ deviceName: $('#dnI', form).value.trim() || '设备', syncServerUrl: $('#suI', form).value.trim() }); await store.flush(); sync.syncNow({ manual: true }); renderSyncView(); },
  });
}

function openGlobalTrashModal() {
  const deletedBooks = store.listTrashBooks();
  const deleted = store.listTrash();
  const totalCount = deletedBooks.length + deleted.length;
  const booksHtml = deletedBooks.map((b) => `<div class="snap-card"><div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;"><strong>[作品] ${escapeHtml(b.title || '未命名作品')}</strong><span class="btn-row" style="margin:0;"><button type="button" class="mini-btn" data-restore-book="${escapeHtml(b.id)}">恢复</button><button type="button" class="mini-btn" style="color:var(--accent);" data-purge-book="${escapeHtml(b.id)}">彻底删除</button></span></div><div class="muted-note mono">删除于 ${formatRelativeTime(b.deletedAt)}</div></div>`).join('');
  const entriesHtml = deleted.map((e) => `<div class="snap-card"><div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;"><strong>${escapeHtml(e.title || '无题')}</strong><span class="btn-row" style="margin:0;"><button type="button" class="mini-btn" data-restore-modal="${escapeHtml(e.id)}">恢复</button><button type="button" class="mini-btn" style="color:var(--accent);" data-purge-modal="${escapeHtml(e.id)}">彻底删除</button></span></div><div class="muted-note mono">${e.wordCount || 0}W · ${formatRelativeTime(e.deletedAt)}</div></div>`).join('');
  openModal({
    title: `回收站 (${totalCount})`,
    bodyHtml: totalCount ? `${booksHtml}${entriesHtml}` : `<p class="muted-note">回收站为空。</p>`,
    footerHtml: totalCount
      ? `<button type="button" class="btn-danger" id="modalEmptyTrashBtn" style="margin-inline-end:auto;">清空全部</button><button type="submit" value="ok" class="btn-primary">关闭</button>`
      : `<button type="submit" value="ok" class="btn-primary">关闭</button>`,
    onMount: (form, dlg) => {
      $$('[data-restore-book]', form).forEach((b) => b.addEventListener('click', async () => { store.restoreBook(b.dataset.restoreBook); await store.flush(); sync.scheduleSync(300); toast('已恢复作品'); dlg.close(); renderCurrentView(); renderSidebarTree(); }));
      $$('[data-purge-book]', form).forEach((b) => b.addEventListener('click', async () => {
        if (await confirmModal('彻底删除作品', '彻底删除该作品及其中所有章节后无法找回！', '彻底删除', true)) {
          store.purgeBook(b.dataset.purgeBook); await store.flush(); sync.scheduleSync(300); toast('已彻底删除'); dlg.close(); renderCurrentView(); renderSidebarTree();
        }
      }));
      $$('[data-restore-modal]', form).forEach((b) => b.addEventListener('click', async () => { store.restoreEntry(b.dataset.restoreModal); await store.flush(); sync.scheduleSync(300); toast('已恢复'); dlg.close(); renderCurrentView(); renderSidebarTree(); }));
      $$('[data-purge-modal]', form).forEach((b) => b.addEventListener('click', async () => {
        if (await confirmModal('彻底删除', '彻底删除后无法找回！', '彻底删除', true)) {
          store.purgeEntry(b.dataset.purgeModal); await store.flush(); sync.scheduleSync(300); toast('已彻底删除'); dlg.close(); renderCurrentView();
        }
      }));
      $('#modalEmptyTrashBtn', form)?.addEventListener('click', async () => {
        if (await confirmModal('清空回收站', '彻底删除后无法找回，确定清空吗？', '全部清除', true)) {
          const n = store.emptyTrash(); await store.flush(); dlg.close(); sync.scheduleSync(300); toast(`已彻底删除 ${n} 项`); renderCurrentView(); renderSidebarTree();
        }
      });
    },
  });
}

function createAndOpenEntry(bookId, volumeId, kind = 'chapter') {
  let volId = volumeId;
  if (!volId && bookId) volId = store.listVolumes(bookId, kind)[0]?.id || store.createVolume({ bookId, title: `${KIND_LABELS[kind]}卷`, kind }).id;
  const n = store.listEntries({ bookId, volumeId: volId, kind }).length;
  const title = kind === 'chapter' ? `第${n + 1}章 ` : kind === 'character' ? '新人物' : kind === 'outline' ? '新大纲' : '新伏笔';
  const entry = store.createEntry({ bookId, volumeId: volId, title, content: kind === 'chapter' && store.settings.autoIndent ? '　　' : '', kind, status: 'wip', clueStatus: kind === 'world' ? 'planted' : '' });
  sync.scheduleSync(300);
  navigate('editor', { bookId, entryId: entry.id });
  setTimeout(() => { const ti = $('#editorTitleInput'); ti?.focus(); ti?.setSelectionRange(ti.value.length, ti.value.length); }, 50);
}

// ---------------------------------------------------------------------------
// Global Events
// ---------------------------------------------------------------------------
function bindGlobalEvents() {
  $('#bioUnlockBtn')?.addEventListener('click', triggerBiometricUnlock);
  $('#lockForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const now = Date.now();
    const cool = Number(store.settings.lockCooldownUntil || 0);
    if (cool > now) {
      const waitS = Math.ceil((cool - now) / 1000);
      $('#lockError').textContent = `错误次数过多，请 ${waitS} 秒后再试`;
      $('#lockError').hidden = false;
      return;
    }
    const pin = $('#lockPinInput').value.trim();
    const ok = await verifyPin(pin, store.settings.appLockHash);
    if (ok) {
      // Transparently upgrade legacy static-salt SHA-256 hash to random-salt PBKDF2
      if (!String(store.settings.appLockHash).startsWith('pbkdf2$')) {
        const upgraded = await hashPin(pin);
        store.updateSettings({ appLockHash: upgraded, lockFailCount: 0, lockCooldownUntil: 0 });
      } else {
        store.updateSettings({ lockFailCount: 0, lockCooldownUntil: 0 });
      }
      await store.flush();
      tap('light');
      dismissBootScreen();
      if (globalThis.__pendingMojianShare) {
        const sh = globalThis.__pendingMojianShare; globalThis.__pendingMojianShare = null;
        globalThis.__mojianShareText?.(sh.subject, sh.text);
      }
    } else {
      const fails = Number(store.settings.lockFailCount || 0) + 1;
      const cooldown = fails >= 5 ? Date.now() + 30_000 : 0;
      store.updateSettings({ lockFailCount: fails >= 5 ? 0 : fails, lockCooldownUntil: cooldown });
      await store.flush();
      const scr = $('#bootScreen');
      if (scr) {
        scr.classList.remove('is-shake');
        void scr.offsetWidth; // restart crisp shake animation
        scr.classList.add('is-shake');
      }
      tap('strong');
      $('#lockError').textContent = cooldown ? '连错 5 次，已锁定 30 秒' : `密码不正确（剩余 ${5 - fails} 次）`;
      $('#lockError').hidden = false;
      $('#lockPinInput').select();
    }
  });

  document.addEventListener('click', async (e) => {
    const t = e.target;
    const navBtn = t.closest('[data-nav]'); if (navBtn) return navigate(navBtn.dataset.nav);
    const openBook = t.closest('[data-open-book]'); if (openBook) {
      const bid = openBook.dataset.openBook;
      if (!checkBookUnlocked(bid)) return;
      return navigate('book', { bookId: bid, bookTab: 'chapter' });
    }
    const newCh = t.closest('[data-new-ch-in-book]'); if (newCh) return createAndOpenEntry(newCh.dataset.newChInBook, null, 'chapter');
    const editBook = t.closest('[data-edit-book]'); if (editBook) return openBookDialog(editBook.dataset.editBook);
    const delBook = t.closest('[data-del-book]');
    if (delBook) {
      const b = store.state.books[delBook.dataset.delBook]; if (!b) return;
      if (await confirmModal('删除作品', `确定将《${b.title}》移入回收站吗？`, '删除', true)) {
        store.deleteBook(b.id); await store.flush(); sync.scheduleSync(300); toast('已移入回收站'); renderCurrentView(); renderSidebarTree();
      }
      return;
    }
    const openExp = t.closest('[data-open-export]'); if (openExp) return openExportBookModal(openExp.dataset.openExport);
    const bt = t.closest('[data-book-tab]'); if (bt) { ui.activeBookTab = bt.dataset.bookTab; renderBookView(); return; }
    const wf = t.closest('[data-world-filter]'); if (wf) { ui.worldFilter = wf.dataset.worldFilter; renderBookView(); return; }
    const cc = t.closest('[data-cycle-clue]');
    if (cc) {
      const ent = store.state.entries[cc.dataset.cycleClue]; if (!ent) return;
      const order = ['pending', 'planted', 'resolved'];
      const next = order[(order.indexOf(ent.clueStatus || 'pending') + 1) % order.length];
      store.updateEntry(ent.id, { clueStatus: next }); tap('light'); sync.scheduleSync(300); renderBookView(); toast(`伏笔：${CLUE_LABELS[next]}`); return;
    }
    const mc = t.closest('[data-merge-conflict]'); if (mc) return openConflictMergeDialog(mc.dataset.mergeConflict);
    const nv = t.closest('[data-new-entry-vol]'); if (nv) { e.preventDefault(); e.stopPropagation(); return createAndOpenEntry(ui.activeBookId, nv.dataset.newEntryVol, nv.dataset.newEntryKind || 'chapter'); }
    const rv = t.closest('[data-rename-vol]');
    if (rv) {
      e.preventDefault(); e.stopPropagation();
      const v = store.state.volumes[rv.dataset.renameVol]; if (!v) return;
      openModal({ title: '重命名分卷', bodyHtml: `<label for="rvT" class="field-label">卷名</label><input id="rvT" type="text" class="full-input" value="${escapeHtml(v.title)}" autofocus required />`, onSubmit: (form) => { const s = $('#rvT', form).value.trim(); if (!s) return false; store.updateVolume(v.id, { title: s }); sync.scheduleSync(300); renderBookView(); } });
      return;
    }
    const oe = t.closest('[data-open-entry]'); if (oe) return navigate('editor', { entryId: oe.dataset.openEntry });
    const me = t.closest('[data-move-entry]'); if (me) { if (store.moveEntryOrder(me.dataset.moveEntry, Number(me.dataset.delta))) { tap('light'); sync.scheduleSync(300); renderBookView(); } return; }
    const ce = t.closest('[data-copy-entry]'); if (ce) { const ent = store.state.entries[ce.dataset.copyEntry]; if (ent) toast((await copyText(`${ent.title ? `${ent.title}\n\n` : ''}${ent.content || ''}`)) ? '已复制' : '复制失败'); return; }
    const de = t.closest('[data-del-entry]');
    if (de) {
      const ent = store.state.entries[de.dataset.delEntry]; if (!ent) return;
      if (await confirmModal('移入回收站', `确定删除《${ent.title || '无题'}》？`, '删除', true)) { store.softDeleteEntry(ent.id); await store.flush(); sync.scheduleSync(300); toast('已移入回收站'); renderCurrentView(); renderSidebarTree(); }
      return;
    }
    const pe = t.closest('[data-purge-entry]');
    if (pe) {
      const ent = store.state.entries[pe.dataset.purgeEntry]; if (!ent) return;
      if (await confirmModal('彻底删除', `彻底删除《${ent.title || '无题'}》后无法找回！`, '彻底删除', true)) { store.purgeEntry(ent.id); await store.flush(); sync.scheduleSync(300); toast('已彻底删除'); renderBookView(); }
      return;
    }
    const re = t.closest('[data-restore-entry]'); if (re) { store.restoreEntry(re.dataset.restoreEntry); await store.flush(); sync.scheduleSync(300); toast('已恢复'); renderBookView(); return; }
    const pin = t.closest('[data-pin-entry]'); if (pin) { const ent = store.state.entries[pin.dataset.pinEntry]; if (ent) { store.updateEntry(ent.id, { pinned: !ent.pinned }); sync.scheduleSync(300); renderIdeasView(); } return; }
    const mtb = t.closest('[data-move-to-book]'); if (mtb) return openMoveEntryDialog(mtb.dataset.moveToBook);
    const cb = t.closest('[data-copy-beam]'); if (cb) { const b = store.state.beams[cb.dataset.copyBeam]; if (b) toast((await copyText(b.text)) ? '已复制' : '复制失败'); return; }
    const bti = t.closest('[data-beam-to-idea]'); if (bti) { const b = store.state.beams[bti.dataset.beamToIdea]; if (b) { store.createEntry({ bookId: null, volumeId: null, title: b.text.slice(0, 20), content: b.text, kind: 'idea' }); sync.scheduleSync(300); toast('已存入断片'); } return; }
    const db = t.closest('[data-del-beam]'); if (db) { store.deleteBeam(db.dataset.delBeam); sync.scheduleSync(300); renderSyncView(); return; }
    const eda = t.closest('[data-ed-action]');
    if (eda) { const m = $('#editorMoreMenu'); try { m?.hidePopover?.(); } catch { /* ignore */ } m?._fallbackClose?.(); applyEditorAction(eda.dataset.edAction); }
  });

  $('#desktopThemeToggle')?.addEventListener('click', toggleDayNight);
  $('#editorThemeToggle')?.addEventListener('click', toggleDayNight);
  $('#desktopSyncBadge')?.addEventListener('click', () => navigate('sync'));
  $('#desktopAppearanceBtn')?.addEventListener('click', openAppearanceDialog);
  $('#editorBackBtn')?.addEventListener('click', () => globalThis.__mojianBack());
  $('#editorSyncBtn')?.addEventListener('click', async () => { const r = await sync.syncNow({ manual: true }); toast(r.ok ? '已同步' : (r.needsPair ? '需要配对码' : '仅本地')); });
  $('#editorRefBtn')?.addEventListener('click', openRefDrawer);
  $('#editorTargetFlag')?.addEventListener('click', openChapterTargetDialog);
  $('#editorProofBtn')?.addEventListener('click', openProofreadModal);
  $('#editorTtsBtn')?.addEventListener('click', () => {
    const bar = $('#ttsBar'); if (!bar) return;
    bar.hidden = !bar.hidden;
    if (bar.hidden) stopTtsRead();
  });
  $('#ttsPlayBtn')?.addEventListener('click', () => startTtsRead(true));
  $('#ttsStopBtn')?.addEventListener('click', stopTtsRead);
  $('#ttsCloseBtn')?.addEventListener('click', () => { stopTtsRead(); const bar = $('#ttsBar'); if (bar) bar.hidden = true; });
  $('#refSheetCloseBtn')?.addEventListener('click', () => $('#refSheetDialog').close());
  $('#focusExitFab')?.addEventListener('click', () => applyEditorAction('focus'));

  $('#editorTitleInput')?.addEventListener('input', () => commitEditorChange({ trackWords: false }));
  $('#editorTitleInput')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !isImeComposing(e)) { e.preventDefault(); $('#editorTextarea').focus(); } });
  $('#editorStatusSelect')?.addEventListener('change', (e) => { const entry = store.state.entries[ui.activeEntryId]; if (!entry) return; store.updateEntry(entry.id, { status: e.target.value }); sync.scheduleSync(400); toast(`[${STATUS_CODES[e.target.value]}] ${STATUS_LABELS[e.target.value]}`); });

  const ta = $('#editorTextarea');
  ta?.addEventListener('compositionstart', () => { ui.isComposing = true; });
  ta?.addEventListener('compositionend', () => {
    ui.isComposing = false;
    recordUndo(ta.value);
    commitEditorChange({ trackWords: true });
    applyTypewriterScroll();
  });
  ta?.addEventListener('scroll', () => {
    const bd = $('#editorBackdrop');
    if (bd) { bd.scrollTop = ta.scrollTop; bd.scrollLeft = ta.scrollLeft; }
    if (store.settings.paraFocus) applyParagraphFocus();
  });
  ta?.addEventListener('click', () => { if (store.settings.paraFocus) applyParagraphFocus(); });
  ta?.addEventListener('keyup', () => { if (store.settings.paraFocus) applyParagraphFocus(); });
  ta?.addEventListener('input', () => {
    if ($('#editorBackdrop')?.innerHTML) clearEditorBackdrop();
    if (!ui.isComposing) {
      recordUndo(ta.value);
      commitEditorChange({ trackWords: true });
      applyTypewriterScroll();
      if (store.settings.paraFocus) applyParagraphFocus();
    } else {
      updateEditorWordCount();
    }
  });
  ta?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && store.settings.autoIndent) {
      if (isImeComposing(e)) return;
      e.preventDefault(); insertIntoEditor('\n　　');
    }
  });

  // Keep mobile keyboard open for BOTH title-row edit buttons (撤回/重做/缩进) and bottom punctuation bar!
  const titleCluster = $('#titleActionCluster');
  titleCluster?.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  titleCluster?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-p-action]'); if (!btn) return;
    applyEditorAction(btn.dataset.pAction);
  });

  const punctBar = $('#punctBar');
  punctBar?.addEventListener('pointerdown', (e) => { if (e.target.closest('button') && !e.target.closest('#hideKeyboardBtn')) e.preventDefault(); });
  punctBar?.addEventListener('click', (e) => {
    const btn = e.target.closest('button'); if (!btn || btn.id === 'hideKeyboardBtn') return;
    if (btn.dataset.pAction) applyEditorAction(btn.dataset.pAction);
    else if (btn.dataset.pOpen) { tap('light'); insertIntoEditor(btn.dataset.pOpen, btn.dataset.pClose || ''); }
  });
  $('#hideKeyboardBtn')?.addEventListener('click', () => { ta?.blur(); $('#editorTitleInput')?.blur(); });

  $('#findInput')?.addEventListener('input', runChapterFind);
  $('#findInput')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !isImeComposing(e)) { e.preventDefault(); jumpToFindMatch(e.shiftKey ? -1 : 1); } });
  $('#findPrevBtn')?.addEventListener('click', () => jumpToFindMatch(-1));
  $('#findNextBtn')?.addEventListener('click', () => jumpToFindMatch(1));
  $('#findCloseBtn')?.addEventListener('click', () => { $('#findBar').hidden = true; clearEditorBackdrop(); ta?.focus(); });
  $('#replaceOneBtn')?.addEventListener('click', () => {
    const q = $('#findInput').value, rep = $('#replaceInput').value; if (!q || !ui.findMatches.length) return;
    const [s, en] = ui.findMatches[ui.findIndex];
    ta.setRangeText(rep, s, en, 'end'); recordUndo(ta.value); commitEditorChange({ trackWords: false }); runChapterFind(); toast('已替换 1 处');
  });
  $('#replaceAllBtn')?.addEventListener('click', () => {
    const q = $('#findInput').value, rep = $('#replaceInput').value; if (!q || !ui.findMatches.length) return;
    const c = ui.findMatches.length; ta.value = ta.value.split(q).join(rep); recordUndo(ta.value); commitEditorChange({ trackWords: false }); runChapterFind(); toast(`已全换 ${c} 处`);
  });

  // Smart Import (.json merge, .doc/.docx Word parse, OR .txt/.md automatic chapter splitter!)
  $('#importFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
    try {
      const lowerName = file.name.toLowerCase();
      if (lowerName.endsWith('.mjenc')) {
        const encRaw = await file.text();
        openModal({
          title: '解密并导入 .MJENC 归档',
          bodyHtml: `<label for="decPassI" class="field-label">输入加密口令</label><input id="decPassI" type="password" class="full-input" autofocus placeholder="导出该归档时设置的口令" />`,
          footerHtml: `<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">解密导入</button>`,
          onSubmit: async (form) => {
            try {
              const plain = await decryptE2eePayload(encRaw, $('#decPassI', form).value);
              const res = store.importBackupObject(JSON.parse(plain));
              await store.flush(); sync.scheduleSync(300);
              toast(`已解密导入 +${res.added} / 合并 ${res.merged}${res.conflicts ? ` / 冲突 ${res.conflicts}` : ''}`);
              renderCurrentView(); renderSidebarTree();
            } catch (err) {
              toast(`解密失败：${err.message}`);
              return false;
            }
          },
        });
      } else if (lowerName.endsWith('.json')) {
        const res = store.importBackupObject(JSON.parse(await file.text()));
        await store.flush(); sync.scheduleSync(300);
        toast(`导入 +${res.added} / 合并 ${res.merged}${res.conflicts ? ` / 冲突 ${res.conflicts}` : ''}`);
        renderCurrentView(); renderSidebarTree();
      } else {
        const text = (lowerName.endsWith('.docx') || lowerName.endsWith('.doc'))
          ? await extractDocumentText(file.name, await file.arrayBuffer())
          : await file.text();
        if (!text || !text.trim()) {
          toast('未从文件中提取到正文文字');
          return;
        }
        const baseName = file.name.replace(/\.[^.]+$/, '') || '导入作品';
        const chapters = splitTxtIntoChapters(text, baseName);
        if (chapters.length <= 1) {
          const bid = ui.activeBookId || store.listBooks()[0]?.id || store.createBook({ title: baseName }).book.id;
          const vid = store.listVolumes(bid, 'chapter')[0]?.id || store.createVolume({ bookId: bid, title: '第一卷', kind: 'chapter' }).id;
          store.createEntry({ bookId: bid, volumeId: vid, title: baseName, content: text, kind: 'chapter', status: 'draft' });
          sync.scheduleSync(300); toast(`已导入《${file.name}》`); renderCurrentView(); renderSidebarTree();
        } else {
          openModal({
            title: `智能切章预览 · 识别到 ${chapters.length} 章`,
            bodyHtml: `<p class="muted-note">将新建作品《${escapeHtml(baseName)}》并自动切分为 <strong>${chapters.length}</strong> 章。</p>
              <div style="max-height:36dvh;overflow-y:auto;border:1px solid var(--rule);padding:0.4rem 0.6rem;">
                ${chapters.slice(0, 40).map((c, i) => `<div class="muted-note mono" style="margin:0.15rem 0;">${pad3(i)} ${escapeHtml(c.title)} (${countNovelWords(c.content)}W)</div>`).join('')}
                ${chapters.length > 40 ? `<div class="muted-note">… 等共 ${chapters.length} 章</div>` : ''}
              </div>`,
            footerHtml: `<button type="button" class="btn-secondary" id="importSingleBtn" style="margin-inline-end:auto;">存为单章</button><button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">按 ${chapters.length} 章导入</button>`,
            onMount: (form, dlg) => {
              $('#importSingleBtn', form).addEventListener('click', () => {
                const bid = ui.activeBookId || store.listBooks()[0]?.id || store.createBook({ title: baseName }).book.id;
                const vid = store.listVolumes(bid, 'chapter')[0]?.id || store.createVolume({ bookId: bid, title: '第一卷', kind: 'chapter' }).id;
                store.createEntry({ bookId: bid, volumeId: vid, title: baseName, content: text, kind: 'chapter', status: 'draft' });
                sync.scheduleSync(300); dlg.close(); toast('已作为单章导入'); renderCurrentView(); renderSidebarTree();
              });
            },
            onSubmit: () => {
              const { book, firstVolId } = store.createBook({ title: baseName, subtitle: `由 ${file.name} 自动切章导入` });
              chapters.forEach((c, i) => store.createEntry({ bookId: book.id, volumeId: firstVolId, title: c.title, content: c.content, kind: 'chapter', status: 'draft', order: i }));
              sync.scheduleSync(300); toast(`已切分导入 ${chapters.length} 章`); navigate('book', { bookId: book.id, bookTab: 'chapter' });
            },
          });
        }
      }
    } catch (err) { toast(`导入失败：${err.message}`); }
  });

  // Custom Font Import (.ttf / .otf / .woff2)
  $('#fontFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
    if (file.size > 28 * 1024 * 1024) { toast('字体文件超过 28MB，建议选轻量子集版'); return; }
    try {
      const buf = await file.arrayBuffer();
      const rec = await store.saveCustomFont(file.name, buf);
      await registerCustomFont(rec);
      store.updateSettings({ fontFamily: `custom:${rec.id}` });
      applySettings();
      $('#appearanceDialog')?._rerender?.();
      toast(`已加载字体：${rec.name}`);
    } catch (err) { toast(`字体导入失败：${err.message}`); }
  });

  $('#pairForm')?.addEventListener('submit', async (e) => {
    e.preventDefault(); const errEl = $('#pairError'); errEl.hidden = true;
    try { await sync.pairWithPin($('#pairPinInput').value.trim()); $('#pairDialog').close(); toast('配对成功'); renderCurrentView(); renderSidebarTree(); }
    catch (err) { errEl.textContent = err.message; errEl.hidden = false; }
  });
  $('#pairOfflineBtn')?.addEventListener('click', () => { $('#pairDialog').close(); toast('LOCAL MODE'); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.focusMode) { e.preventDefault(); applyEditorAction('focus'); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (ui.view === 'editor') { commitEditorChange({ trackWords: false }); const cur = store.state.entries[ui.activeEntryId]; if (cur) store.saveSnapshot(cur, 'manual'); }
      store.flush(); sync.syncNow({ manual: true }).then((r) => toast(r.ok ? 'SAVED + SYNCED' : 'SAVED LOCAL')); return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); navigate('search'); setTimeout(() => $('#globalSearchInput')?.focus(), 50); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && ui.view === 'editor') { e.preventDefault(); $('#findBar').hidden = false; $('#findInput')?.focus(); runChapterFind(); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { ui.hiddenAt = Date.now(); store.flush(); }
    else {
      if (store.settings.appLockHash && (!ui.unlocked || (ui.hiddenAt && Date.now() - ui.hiddenAt > 15_000))) {
        maybeLockApp();
      }
      ui.hiddenAt = 0;
      if (sync?.baseUrl && store.settings.autoSync) sync.syncNow();
      const wd = store.settings.webdavLocal;
      if (wd?.autoBackup && wd.url && wd.username && wd.password && globalThis.AndroidBridge?.webdavFetch) {
        sync?.runLocalWebdav('auto-sync', wd).catch(() => {});
      }
    }
  });
  window.addEventListener('pagehide', () => store.flush());
  window.addEventListener('resize', () => {
    if (ui.view === 'editor') {
      if (isDesktop() && $('#refSheetDialog')?.open) { $('#refSheetDialog').close(); ui.refOpenDesktop = true; }
      updateDesktopRefVisibility();
    }
  });
}

function seedOfflineIfEmpty() {
  if (store.listBooks().length > 0 || Object.keys(store.state.entries).length > 0) return;
  const now = Date.now();
  const bookId = 'book-demo-fogport';
  store.state.books[bookId] = { id: bookId, title: '示例 · 雾港手记', subtitle: '悬疑 / 志怪 · 可直接改写或删除', genre: '悬疑', targetWords: 100000, order: 0, createdAt: now, updatedAt: now, deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
  store.markDirty('books', bookId);
  [['vol-demo-1', '第一卷 · 听钟', 'chapter', 0], ['vol-demo-outline', '大纲与细纲', 'outline', 1], ['vol-demo-char', '人物档案', 'character', 2], ['vol-demo-world', '设定与伏笔', 'world', 3]].forEach(([id, title, kind, order]) => {
    store.state.volumes[id] = { id, bookId, title, kind, order, createdAt: now, updatedAt: now, deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
    store.markDirty('volumes', id);
  });
  const ch1 = '　　雾是从凌晨三点涨起来的。\n\n　　林舟坐在灯塔二楼的木桌前，面前摊开一本边角卷起的航海志。煤油灯的灯芯被剪得很短，只够照亮纸面上那一行褪色的字——“逢七日大潮，旧港钟声自水下来。”\n\n　　窗外没有船笛，也没有海鸟。只有铁皮雨棚上偶尔滑落一滴水，“嗒”地敲在石阶上，像谁在替他数着时间。';
  store.state.entries['entry-demo-ch1'] = { id: 'entry-demo-ch1', bookId, volumeId: 'vol-demo-1', title: '第一章 凌晨三点的雾', content: ch1, status: 'draft', kind: 'chapter', tags: [], annotations: [], boundOutlineId: 'entry-demo-outline', wordCount: countNovelWords(ch1), pinned: false, order: 0, createdAt: now, updatedAt: now, deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
  store.state.entries['entry-demo-outline'] = { id: 'entry-demo-outline', bookId, volumeId: 'vol-demo-outline', title: '第一卷结构卡', content: '【起】林舟接替失踪守塔人，发现旧航海志。\n【承】每逢七日大潮，旧物被冲上码头。\n【转】认出停在 03:07 的怀表。', status: 'wip', kind: 'outline', tags: [], annotations: [], wordCount: 54, pinned: false, order: 0, createdAt: now, updatedAt: now, deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
  store.state.entries['entry-demo-char1'] = { id: 'entry-demo-char1', bookId, volumeId: 'vol-demo-char', title: '林舟（主角）', content: '身份：新任守塔人 / 前旧书修复师\n性格：克制、爱做纸质笔记\n随身物品：停在 03:07 的怀表、黑色钢笔', status: 'done', kind: 'character', tags: ['主角'], annotations: [], wordCount: 39, pinned: false, order: 0, createdAt: now, updatedAt: now, deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
  store.state.entries['entry-demo-world1'] = { id: 'entry-demo-world1', bookId, volumeId: 'vol-demo-world', title: '伏笔 · 停在 03:07 的怀表', content: '第 1 章埋下“三点起雾”的时间锚点，预计第 5 章回收。', status: 'wip', kind: 'world', clueStatus: 'planted', clueChapter: '第1章埋', tags: [], annotations: [], wordCount: 28, pinned: false, order: 0, createdAt: now, updatedAt: now, deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
  store.state.entries['entry-demo-idea1'] = { id: 'entry-demo-idea1', bookId: null, volumeId: null, title: '一句对白', content: '“你记住的不是那天发生的事，而是每次讲起它时，替自己补上的那一半。”', status: 'draft', kind: 'idea', tags: [], annotations: [], wordCount: 34, pinned: true, order: 0, createdAt: now, updatedAt: now, deletedAt: null, purged: false, rev: 1, serverSeq: 0, baseSeq: 0 };
  ['entry-demo-ch1', 'entry-demo-outline', 'entry-demo-char1', 'entry-demo-world1', 'entry-demo-idea1'].forEach((id) => store.markDirty('entries', id));
  store.flush();
}

async function bootstrap() {
  const bootStart = performance.now();
  const minSplashMs = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 220 : 780;

  installPlatformFallbacks();
  installKeyboardViewportHandler();
  bindGlobalEvents();
  await store.init();
  await initCustomFonts();
  applySettings();

  // If password lock is enabled, hold the opening splash cleanly & wait for PIN input!
  if (store.settings.appLockHash) {
    setTimeout(() => showBootLockState(), Math.max(0, 480 - (performance.now() - bootStart)));
  }

  sync = new SyncEngine(store, (ev) => {
    updateSyncBadges();
    if (ev.type === 'conflicts' && ev.conflicts?.length) {
      toast(`已另存 ${ev.conflicts.length} 处冲突副本，点目录“合并对比”`, 4500);
      renderCurrentView(); renderSidebarTree();
    } else if (ev.type === 'data-changed' && ev.pulledChanged) {
      const active = document.activeElement;
      const typing = (ui.view === 'editor' && (active === $('#editorTextarea') || active === $('#editorTitleInput')))
        || (active && active.matches('textarea, input') && !$('#viewSync').hidden && $('#viewSync').contains(active))
        || active === $('#ideaInput');
      if (typing) toast('已收到另一端更新');
      else renderCurrentView();
      renderSidebarTree();
    } else if (ev.type === 'info' && ui.view === 'sync') {
      const active = document.activeElement;
      if (!(active && active.matches('textarea, input') && $('#viewSync').contains(active))) renderSyncView();
    } else if (ev.type === 'needs-pair') {
      if (ui.unlocked && !$('#pairDialog').open) $('#pairDialog').showModal();
    }
  });

  const pairedFromUrl = await sync.checkUrlPairing();
  navigate('shelf');

  // If no password lock, dismiss the opening splash gracefully right after the fast intro!
  if (!store.settings.appLockHash) {
    const waitLeft = Math.max(0, minSplashMs - (performance.now() - bootStart));
    setTimeout(() => dismissBootScreen(), waitLeft);
  }

  const ping = await sync.ping();
  if (ping.ok && ping.authed) {
    await sync.fetchInfo();
    sync.connectEvents();
    await sync.syncNow();
    if (pairedFromUrl) toast('配对成功');
    renderCurrentView(); renderSidebarTree();
  } else if (ping.ok && !ping.authed) {
    if (ui.unlocked && !$('#pairDialog').open) $('#pairDialog').showModal();
  } else {
    seedOfflineIfEmpty();
    renderCurrentView(); renderSidebarTree();
  }

  // Handle pending deep link or Android share text
  if (globalThis.__pendingMojianDeepLink) {
    const dl = globalThis.__pendingMojianDeepLink;
    globalThis.__pendingMojianDeepLink = null;
    await globalThis.__mojianDeepLink(dl);
  }
  if (ui.unlocked && globalThis.__pendingMojianShare) {
    const sh = globalThis.__pendingMojianShare;
    globalThis.__pendingMojianShare = null;
    await globalThis.__mojianShareText?.(sh.subject, sh.text);
  }
  syncWidget();
  const wdBoot = store.settings.webdavLocal;
  if (wdBoot?.autoBackup && wdBoot.url && wdBoot.username && wdBoot.password && globalThis.AndroidBridge?.webdavFetch) {
    sync?.runLocalWebdav('auto-sync', wdBoot).then((r) => {
      if (r?.merged?.added || r?.merged?.merged) { renderCurrentView(); renderSidebarTree(); toast('已自动从云端拉取更新'); }
    }).catch(() => {});
  }

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

bootstrap();
