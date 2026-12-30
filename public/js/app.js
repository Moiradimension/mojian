// 墨笺 v2.0 — Modular Application Controller
import { LocalStore, STATUS_LABELS, KIND_LABELS, CLUE_LABELS } from './storage.js';
import { SyncEngine } from './sync.js';
import { splitTxtIntoChapters } from './diff.js';
import { extractDocumentText } from './docx.js';
import { checkForUpdate, openUpdateDialog } from './updater.js';
import { PAPER_PRESETS } from './constants.js';
import { recordDiag } from './diag.js';
import { $, $$, isDesktop, isApkMode, pad3, syncStatusCode, safeShowModal, openModal, confirmModal, createToaster } from './modals.js';
import { createUndoController } from './undo.js';
import { renderSyncView as renderSyncViewMod } from './views-sync.js';
import { renderIdeasView as renderIdeasViewMod, renderSearchView as renderSearchViewMod } from './views-ideas-search.js';
import { renderSidebarTree as renderSidebarTreeMod, renderShelf as renderShelfMod, renderBookView as renderBookViewMod } from './views-shelf-book.js';
import { createEditorController } from './views-editor.js';
import {
  openExportBookModal as openExportBookModalMod,
  openBookFindReplaceModal as openBookFindReplaceModalMod,
  openRenumberChaptersDialog as openRenumberChaptersDialogMod,
  openChapterMetaDialog as openChapterMetaDialogMod,
  openAddRelationDialog as openAddRelationDialogMod,
  openBookSnapshotsModal as openBookSnapshotsModalMod,
  openBookDialog as openBookDialogMod,
  openBookActionSheet as openBookActionSheetMod,
  openNewVolumeDialog as openNewVolumeDialogMod,
  openDeleteVolumeDialog as openDeleteVolumeDialogMod,
  openMoveEntryDialog as openMoveEntryDialogMod,
  openEntryActionSheet as openEntryActionSheetMod,
  openGlobalTrashModal as openGlobalTrashModalMod,
} from './dialogs-library.js';
import {
  canBiometric,
  applySettings as applySettingsMod,
  toggleDayNight as toggleDayNightMod,
  openShortcutsDialog,
  openAppearanceDialog as openAppearanceDialogMod,
  openAppLockSetupDialog as openAppLockSetupDialogMod,
  openNameGeneratorModal as openNameGeneratorModalMod,
  openChapterTargetDialog as openChapterTargetDialogMod,
  openGoalDialog as openGoalDialogMod,
  openDeviceDialog as openDeviceDialogMod,
} from './dialogs-settings.js';
import {
  countNovelWords, escapeHtml, copyText, hapticTap, hashPin, verifyPin,
  decryptE2eePayload, isImeComposing, isPrivateLanUrl, downloadTextFile,
} from './utils.js';

const store = new LocalStore();
let sync = null;

const ui = {
  view: 'shelf', prevView: 'shelf', activeBookId: null, activeBookTab: 'chapter', activeEntryId: null,
  worldFilter: 'all', refOpenDesktop: false, refTab: 'outline',
  searchQuery: '', searchScope: 'all', searchKind: 'all', searchLimit: 60, pendingSearchJump: null,
  batchMode: false, batchSelected: new Set(),
  ideaTagFilter: 'all', ideaSearch: '', ideaBatchMode: false, ideaBatchSelected: new Set(),
  lastMilestoneWords: 0, focusMode: false, sidebarCollapsed: false, selectedLanIdx: 0, qrMode: 'web',
  lastToastMsg: '', toastTimer: null, autoSnapTimer: null, lastAutoSnapHash: '',
  undoBase: '', undoOps: [], redoOps: [], suppressUndo: false, lastSnapText: '', lastUndoAt: 0,
  findMatches: [], findIndex: 0, lastLightPaper: 'pure', lastDarkPaper: 'night', themeFilter: 'all',
  timerEndAt: null, timerInterval: null, nameCat: 'modern', nameList: [],
  dragEntryId: null, timelineSort: 'order', compareEntryId: '', showBoundOutline: false,
  readingMode: false, shelfFilter: 'all', bookViewMode: 'list', undoCache: new Map(),
  entryLoadWordCount: 0, entryLoadAt: 0,
  unlocked: false, unlockedBooks: new Set(), hiddenAt: 0, isComposing: false, ttsActive: false,
  pendingUpdate: null,
  conflictQueue: [], deferredConflictIds: new Set(),
  editorBaseline: null, editorHasLocalDraft: false, cursorPosCache: new Map(), pendingClueAnchor: null,
  loadedFontFaces: new Map(),
};

const isNightMode = () => (PAPER_PRESETS.find((p) => p.id === store.settings.paper)?.mode === 'dark');
function tap(style = 'light') { if (store.settings.haptics !== false) hapticTap(style); }
const toast = createToaster(ui);

// Shared stable long-press / contextmenu binder:
// - Prevents duplicate dialog triggers when both pointer timer and Android contextmenu fire
// - Auto-expires click suppression so the next real tap on a button is never swallowed
function bindLongPress(el, { ignoreSelector = '', delayMs = 460, onTrigger }) {
  if (!el || typeof onTrigger !== 'function') return;
  let lpTimer = null;
  let startX = 0;
  let startY = 0;
  let suppressUntil = 0;
  let lastTriggerAt = 0;
  const clearTimer = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
  const fire = () => {
    const now = Date.now();
    if (now - lastTriggerAt < 900) return;
    lastTriggerAt = now;
    suppressUntil = now + 700;
    onTrigger();
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (ignoreSelector && e.target.closest?.(ignoreSelector)) return;
    suppressUntil = 0;
    startX = e.clientX;
    startY = e.clientY;
    clearTimer();
    lpTimer = setTimeout(() => {
      lpTimer = null;
      fire();
    }, delayMs);
  });
  el.addEventListener('pointermove', (e) => {
    if (lpTimer && Math.hypot(e.clientX - startX, e.clientY - startY) > 10) clearTimer();
  });
  el.addEventListener('pointerup', clearTimer);
  el.addEventListener('pointercancel', clearTimer);
  el.addEventListener('pointerleave', clearTimer);
  el.addEventListener('click', (e) => {
    if (suppressUntil && Date.now() < suppressUntil) {
      e.preventDefault();
      e.stopPropagation();
      suppressUntil = 0;
    } else {
      suppressUntil = 0;
    }
  }, true);
  el.addEventListener('contextmenu', (e) => {
    if (e.target.closest?.('input, textarea')) return;
    e.preventDefault();
    clearTimer();
    fire();
  });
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
// App Lock, Book Lock & Widget Bridge
// ---------------------------------------------------------------------------
function syncWidget() {
  if (!globalThis.AndroidBridge?.updateWidgetStats) return;
  try {
    const today = store.getTodayStats();
    const streak = store.getStreakDays();
    const last = store.state.lastEntryId ? store.state.entries[store.state.lastEntryId] : null;
    const book = last?.bookId ? store.state.books[last.bookId] : null;
    const masked = Boolean(book?.locked && store.settings.appLockHash);
    const title = last && !last.deletedAt && !last.purged ? (masked ? '🔒 私密作品' : (last.title || '无题')) : '';
    globalThis.AndroidBridge.updateWidgetStats(today.words, today.goal, streak, title);
  } catch { /* ignore */ }
}

async function drainPendingAfterUnlock() {
  if (!ui.unlocked || !sync) return;
  if (ui.recoveryAction) {
    const action = ui.recoveryAction;
    ui.recoveryAction = null;
    action();
  }
  if (ui.pendingLatest) {
    ui.pendingLatest = false;
    openLatestChapter();
  }
  if (globalThis.__pendingMojianShare) {
    const sh = globalThis.__pendingMojianShare;
    globalThis.__pendingMojianShare = null;
    await globalThis.__mojianShareText?.(sh.subject, sh.text);
  }
  if (globalThis.__pendingMojianDeepLink) {
    const dl = globalThis.__pendingMojianDeepLink;
    globalThis.__pendingMojianDeepLink = null;
    await globalThis.__mojianDeepLink?.(dl);
  }
  drainConflictQueue();
}

function queueConflicts(ids, manual = false) {
  if (manual) for (const id of ids) ui.deferredConflictIds.delete(id);
  for (const id of ids) {
    if (id && !ui.deferredConflictIds.has(id) && !ui.conflictQueue.includes(id)) ui.conflictQueue.push(id);
  }
  drainConflictQueue();
}

function drainConflictQueue() {
  if (!ui.unlocked || $('dialog[open]') || $('#snapshotsDialog')?.dataset.conflictOpen) return;
  const entries = store.state.entries;
  ui.conflictQueue = ui.conflictQueue.filter((id) => {
    const copy = entries[id], orig = entries[copy?.conflictOf];
    return !ui.deferredConflictIds.has(id) && copy && orig && !copy.deletedAt && !copy.purged && !orig.deletedAt && !orig.purged;
  });
  const id = ui.conflictQueue.find((id) => [entries[id], entries[entries[id].conflictOf]].every((e) =>
    !store.settings.appLockHash || !store.state.books[e.bookId]?.locked || ui.unlockedBooks.has(e.bookId)));
  if (id) editor.openConflictMergeDialog(id);
}

function showBootLockState() {
  $$('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
  try { $$('[popover]:popover-open').forEach((p) => p.hidePopover()); } catch {}
  $('#editorMoreMenu')?._fallbackClose?.();
  $('#app').inert = true;
  editor.stopTtsRead();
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
      drainPendingAfterUnlock();
    }
  };
  globalThis.AndroidBridge.promptBiometric('解锁墨笺', '验证指纹或面容进入');
}

function checkBookUnlocked(bookId, onUnlocked = null) {
  if (store.settings.appLockHash && !ui.unlocked) return false;
  const book = store.state.books[bookId];
  if (!book?.locked || ui.unlockedBooks.has(bookId) || !store.settings.appLockHash) return true;
  const proceed = () => {
    if (typeof onUnlocked === 'function') onUnlocked();
    else navigate('book', { bookId, bookTab: 'chapter' });
  };
  openModal({
    title: `已加锁 · ${book.title}`,
    bodyHtml: `<label for="bkPinI" class="field-label">输入密码解锁此作品</label><input id="bkPinI" type="password" inputmode="numeric" maxlength="8" class="full-input mono" autofocus /><p id="bkPinErr" class="error-note" hidden></p>`,
    footerHtml: `${(store.settings.useBiometric && canBiometric()) ? `<button type="button" class="btn-secondary" id="bkBioBtn" style="margin-inline-end:auto;">指纹解锁</button>` : ''}<button type="submit" value="cancel" class="btn-secondary" formnovalidate>取消</button><button type="submit" value="ok" class="btn-primary">解锁</button>`,
    onMount: (form, dlg) => {
      $('#bkBioBtn', form)?.addEventListener('click', () => {
        globalThis.__mojianBiometricResult = (ok) => {
          if (ok && ui.unlocked && dlg.open) { ui.unlockedBooks.add(bookId); dlg.close(); proceed(); }
        };
        globalThis.AndroidBridge?.promptBiometric?.('解锁私密作品', book.title);
      });
    },
    onSubmit: async (form) => {
      const ok = await verifyPin($('#bkPinI', form).value.trim(), store.settings.appLockHash);
      if (!ui.unlocked || !form.closest('dialog')?.open) return false;
      if (!ok) { const e = $('#bkPinErr', form); e.textContent = '密码不正确'; e.hidden = false; return false; }
      ui.unlockedBooks.add(bookId);
      setTimeout(proceed, 0);
    },
  });
  return false;
}

function dismissBootScreen() {
  const scr = $('#bootScreen');
  if (!scr || scr.hidden) return;
  ui.unlocked = true;
  $('#app').inert = false;
  scr.classList.remove('is-locked', 'is-shake');
  if ($('#lockForm')) $('#lockForm').hidden = true;
  scr.classList.add('is-exiting');
  const finish = () => {
    if (!ui.unlocked) return;
    scr.hidden = true;
    scr.classList.remove('is-exiting');
  };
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

let badgeTimer;
function updateSyncBadges() {
  const status = sync?.status || 'offline';
  const code = syncStatusCode(status);
  for (const d of [$('#desktopSyncBadge .led-dot'), $('#editorSyncBtn .led-dot')]) {
    if (d) d.setAttribute('data-status', status);
  }
  if ($('#desktopSyncBadge .sync-label')) $('#desktopSyncBadge .sync-label').textContent = code;
  const pending = store.hasPendingWrites();
  const label = store.lastFlushError ? '写入失败' : pending ? '写入中…' :
    (status === 'offline' || status === 'error' || status === 'pending') ? '已存' : code;
  $('#editorSyncText').textContent = label;
  $('#editorSyncBtn').setAttribute('aria-label', `${label}，查看备份状态`);
  if (store.lastFlushError || pending) $('#editorSyncBtn .led-dot').dataset.status = store.lastFlushError ? 'error' : 'pending';
  clearTimeout(badgeTimer);
  if (pending && !store.lastFlushError) badgeTimer = setTimeout(updateSyncBadges, 250);
  if ($('#mobSyncDot')) $('#mobSyncDot').hidden = !(status === 'conflict' || status === 'needs-pair' || status === 'pending');
}

function openBackupTargetsModal() {
  if (!sync || !ui.unlocked) return;
  const apk = isApkMode();
  const targets = [
    ['local', store.db ? '本机存储 (IndexedDB)' : '本机存储 (浏览器备用)', '立即落盘'],
    ['lan', '电脑局域网同步', '立即同步'],
    ['webdav', 'WebDAV 云端同步', '上传/同步'],
    ['saf', '手机防丢目录 (SAF)', '立即备份'],
  ];
  openModal({
    title: '多目标备份状态',
    bodyHtml: targets.map(([key, name, action]) => `<section class="backup-target" data-target="${key}">
      <strong>${name}</strong><button class="mini-btn" type="button">${action}</button>
      <span class="muted-note"></span><small class="error-note" role="alert" hidden></small></section>`).join(''),
    footerHtml: '<button type="button" class="ghost-link" id="fullSyncLink">打开完整同步页</button><button type="submit" class="btn-primary" value="cancel">完成</button>',
    onMount(form, dlg) {
      const rows = $$('[data-target]', form);
      const errors = {};
      let busy = '';
      const refresh = () => {
        const statuses = sync.getBackupTargetStatuses();
        const wd = apk ? store.settings.webdavLocal : sync.serverInfo?.webdav;
        const configured = wd?.url && wd.username && (apk ? wd.password : wd.hasPassword);
        const folder = apk && globalThis.AndroidBridge?.getBackupDirLabel?.();
        const { local, lan, saf } = statuses;
        const summary = {
          local: local.error ? '写入失败' : local.pending ? '写入中…' : '已存',
          lan: `${sync.baseUrl ? syncStatusCode(sync.status) : '未连接'} · seq ${lan.globalSeq} · 待同步 ${lan.pending} 项`,
          webdav: `${configured ? '已配置' : '未配置'} · ${store.hasWebdavPending() ? '有待上传更改' : '无待上传更改'}`,
          saf: !apk ? '仅安卓客户端可用' : `${folder ? '已绑定 ' + folder : '未绑定目录'} · 写入 ${saf.written} · 失败 ${saf.failed}`,
        };
        for (const row of rows) {
          const key = row.dataset.target, state = statuses[key];
          const time = state.lastAt || (key === 'webdav' && wd?.lastWebdavSyncAt);
          const error = errors[key] || state.error || (key === 'lan' && sync.lastError) || '';
          $('span', row).textContent = summary[key] + (key === 'saf' && !apk ? '' :
            ` · 上次${key === 'local' ? '落盘' : key === 'saf' ? '备份' : '同步'} ${time ? new Date(time).toLocaleString('zh-CN') : '暂无记录'}`);
          $('small', row).hidden = !error;
          $('small', row).textContent = error;
          const button = $('button', row);
          button.disabled = !!busy || (key === 'saf' && !folder) || (key === 'webdav' && !configured) || (key === 'lan' && !sync.baseUrl);
          button.textContent = busy === key ? '处理中…' : targets.find(([id]) => id === key)[2];
        }
      };
      for (const row of rows) $('button', row).addEventListener('click', async () => {
        const key = row.dataset.target;
        busy = key;
        delete errors[key];
        refresh();
        try {
          const result = await ({
            local: () => store.flush(),
            lan: () => sync.syncNow({ manual: true, awaitInFlight: true }),
            webdav: () => apk ? sync.runLocalWebdav('push') : sync.runWebdavAction('push'),
            saf: () => sync.syncSafMirror({ full: true }),
          })[key]();
          if (result?.skipped || !result?.ok) errors[key] = result?.error?.message || result?.error || (result?.skipped ? '正在备份，请稍后重试' : '操作未完成');
          if (key === 'webdav') refreshLibrary();
        } catch (err) { errors[key] = err.message; }
        finally { busy = ''; refresh(); updateSyncBadges(); }
      });
      $('#fullSyncLink', form).addEventListener('click', () => { dlg.close(); navigate('sync'); });
      refresh();
      const timer = setInterval(refresh, 1000);
      dlg.addEventListener('close', () => clearInterval(timer), { once: true });
    },
  });
}

// ---------------------------------------------------------------------------
// Pomodoro Focus Timer
// ---------------------------------------------------------------------------
function startFocusTimer(minutes) {
  if (ui.timerInterval) clearInterval(ui.timerInterval);
  if (!minutes) {
    ui.timerEndAt = null;
    $('#timerChip').hidden = true;
    $('#editorTimerSubChip').hidden = true;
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
    $('#editorTimerSubChip').textContent = str;
    $('#editorTimerSubChip').hidden = false;
    $('#focusTimerBadge').textContent = `${str} · `;
    if (left === 0) {
      clearInterval(ui.timerInterval); ui.timerInterval = null; ui.timerEndAt = null;
      tap('strong');
      toast('本轮拼字完成，休息一下吧', 5000);
      $('#timerChip').hidden = true;
      $('#editorTimerSubChip').hidden = true;
      $('#focusTimerBadge').textContent = '';
    }
  };
  tick();
  ui.timerInterval = setInterval(tick, 1000);
}

// ---------------------------------------------------------------------------
// Manual Update Check Helper
// ---------------------------------------------------------------------------
async function runManualUpdateCheck(btnEl = null) {
  const origTxt = btnEl?.textContent;
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = '检查中…'; }
  try {
    const res = await checkForUpdate({ force: true, store, isLocalServer: Boolean(sync?.isLocal) });
    ui.pendingUpdate = res.hasUpdate ? res : null;
    if (res.hasUpdate) {
      openUpdateDialog(res, { store, toast });
    } else {
      toast(`当前已是最新版 v${res.currentVersion}`);
    }
  } catch (err) {
    toast(`检查更新失败：${err.message}`, 4500);
  } finally {
    if (btnEl) { btnEl.disabled = false; btnEl.textContent = origTxt || '立即检查'; }
  }
}

// ---------------------------------------------------------------------------
// Shared App Context & Modular View/Dialog Bindings
// ---------------------------------------------------------------------------
const undoCtrl = createUndoController({
  ui,
  getTextarea: () => $('#editorTextarea'),
  onStateChange: (uLen, rLen) => {
    $('#btnUndo')?.setAttribute('aria-disabled', String(uLen === 0));
    $('#btnRedo')?.setAttribute('aria-disabled', String(rLen === 0));
  },
  onCommit: (opts) => editor.commitEditorChange(opts),
  toast,
});

function syncSidebarExpandBtn() {
  const expandBtn = $('#desktopExpandBtn');
  if (expandBtn) expandBtn.hidden = !(ui.sidebarCollapsed && !ui.focusMode && ui.view !== 'editor');
  const expanded = String(!ui.sidebarCollapsed);
  $('#desktopCollapseBtn')?.setAttribute('aria-expanded', expanded);
  $('#editorSidebarToggle')?.setAttribute('aria-expanded', expanded);
  expandBtn?.setAttribute('aria-expanded', expanded);
}

function updateDesktopRefVisibility() {
  const pane = $('#desktopRefPane');
  if (!pane) return;
  const show = ui.view === 'editor' && isDesktop() && ui.refOpenDesktop && !ui.focusMode;
  pane.hidden = !show;
  $('#editorRefBtn')?.setAttribute('aria-expanded', String(show));
  if (show) editor.renderRefPanelContent($('#desktopRefInner'));
}

const appCtx = {
  store,
  getSync: () => sync,
  ui,
  isNightMode,
  tap,
  toast,
  navigate,
  syncWidget,
  bindLongPress,
  checkBookUnlocked,
  maybeLockApp,
  syncSidebarExpandBtn,
  updateDesktopRefVisibility,
  startFocusTimer,
  runManualUpdateCheck,
  onCheckUpdate: (btn) => runManualUpdateCheck(btn),
  renderCurrentView: () => renderCurrentView(),
  renderSidebarTree: () => renderSidebarTreeMod(appCtx),
  renderShelf: () => renderShelfMod(appCtx),
  renderBookView: () => renderBookViewMod(appCtx),
  renderSyncView: () => renderSyncViewMod(appCtx),
  renderIdeasView: () => renderIdeasViewMod(appCtx),
  renderSearchView: () => renderSearchViewMod(appCtx),
  renderPunctToolbar: () => editor.renderPunctToolbar(),
  applyParagraphFocus: () => editor.applyParagraphFocus(),
  updateEditorWordCount: (s) => editor.updateEditorWordCount(s),
  insertIntoEditor: (o, c) => editor.insertIntoEditor(o, c),
  resetUndo: (t) => {
    undoCtrl.resetUndo(t);
    editor.acceptProgrammaticEdit();
  },
  snapshotUndo: () => undoCtrl.snapshotState(),
  restoreUndo: (snapshot) => undoCtrl.restoreState(snapshot),
  openBackupTargetsModal, drainConflictQueue, queueConflicts, onBookDeleted, updateSyncBadges,
  toggleDayNight: () => toggleDayNight(),
  recordUndo: (t) => undoCtrl.recordUndo(t),
  performUndo: () => undoCtrl.performUndo(),
  performRedo: () => undoCtrl.performRedo(),
  createAndOpenEntry: (bid, vid, k) => createAndOpenEntry(bid, vid, k),
  openAppearanceDialog: () => openAppearanceDialogMod(appCtx),
  openAppLockSetupDialog: () => openAppLockSetupDialogMod(appCtx),
  openNameGeneratorModal: () => openNameGeneratorModalMod(appCtx),
  openChapterTargetDialog: () => openChapterTargetDialogMod(appCtx),
  openGoalDialog: () => openGoalDialogMod(appCtx),
  openDeviceDialog: () => openDeviceDialogMod(appCtx),
  openExportBookModal: (bid) => openExportBookModalMod(appCtx, bid),
  openBookFindReplaceModal: (bid) => openBookFindReplaceModalMod(appCtx, bid),
  openRenumberChaptersDialog: (bid, vid) => openRenumberChaptersDialogMod(appCtx, bid, vid),
  openChapterMetaDialog: (eid) => openChapterMetaDialogMod(appCtx, eid),
  openAddRelationDialog: (bid) => openAddRelationDialogMod(appCtx, bid),
  openBookSnapshotsModal: (bid) => openBookSnapshotsModalMod(appCtx, bid),
  openProofreadModal: () => editor.openProofreadModal(),
  openBookDialog: (bid) => {
    const open = () => openBookDialogMod(appCtx, bid);
    if (!bid || checkBookUnlocked(bid, open)) open();
  },
  openBookActionSheet: (bid) => openBookActionSheetMod(appCtx, bid),
  openNewVolumeDialog: (bid, k) => openNewVolumeDialogMod(appCtx, bid, k),
  openDeleteVolumeDialog: (vid) => openDeleteVolumeDialogMod(appCtx, vid),
  openMoveEntryDialog: (eid) => openMoveEntryDialogMod(appCtx, eid),
  openEntryActionSheet: (eid) => openEntryActionSheetMod(appCtx, eid),
  openGlobalTrashModal: () => openGlobalTrashModalMod(appCtx),
};

const editor = createEditorController(appCtx);
const applySettings = () => applySettingsMod(appCtx);
const toggleDayNight = () => toggleDayNightMod(appCtx);
const renderSidebarTree = () => renderSidebarTreeMod(appCtx);
const renderShelf = () => renderShelfMod(appCtx);
const renderBookView = () => renderBookViewMod(appCtx);
const renderSyncView = () => renderSyncViewMod(appCtx);
const renderIdeasView = () => renderIdeasViewMod(appCtx);
const renderSearchView = () => renderSearchViewMod(appCtx);

// ---------------------------------------------------------------------------
// Navigation & Locked-Book Guards
// ---------------------------------------------------------------------------
function clearBatchSelection() {
  ui.batchMode = false;
  ui.batchSelected.clear();
}

function onBookDeleted(bookId) {
  ui.unlockedBooks.delete(bookId);
  if (ui.activeBookId !== bookId) return;
  ui.activeBookId = null;
  clearBatchSelection();
  if (ui.view === 'book' || ui.view === 'editor') navigate('shelf');
}

function continueWriting(entry) {
  if (!entry || entry.deletedAt || entry.purged) return;
  const open = () => navigate('editor', { bookId: entry.bookId, entryId: entry.id });
  if (!entry.bookId || checkBookUnlocked(entry.bookId, open)) open();
}

function openLatestChapter() {
  const latest = Object.values(store.state.entries)
    .filter((e) => !e.deletedAt && !e.purged && e.kind === 'chapter')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  continueWriting(latest);
}

function navigate(view, opts = {}) {
  // Enforce book lock on direct book or chapter entry jumps
  if (view === 'book' && opts.bookId) {
    if (!checkBookUnlocked(opts.bookId, () => navigate('book', opts))) return;
  }
  if (view === 'editor' && opts.entryId) {
    const ent = store.state.entries[opts.entryId];
    if (ent?.bookId && !checkBookUnlocked(ent.bookId, () => navigate('editor', opts))) return;
  }

  if (ui.view === 'editor' && (view !== 'editor' || opts.entryId !== ui.activeEntryId)) editor.leaveEditor();
  if (view !== 'editor') {
    ui.focusMode = false;
    $('#app').classList.remove('focus-mode');
    $('#focusExitFab').hidden = true;
    $('#viewEditor').classList.remove('keyboard-open');
    $('#viewEditor').style.height = '';
    $('#viewEditor').style.transform = '';
  }

  clearBatchSelection();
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
  syncSidebarExpandBtn();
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
    case 'editor':
      if (ui.editorBaseline?.entryId === ui.activeEntryId && !ui.pendingSearchJump && !ui.pendingClueAnchor) editor.refreshActiveEntry();
      else editor.loadEditorEntry(ui.activeEntryId);
      break;
  }
}

function createAndOpenEntry(bookId, volumeId, kind = 'chapter') {
  if (bookId && !checkBookUnlocked(bookId, () => createAndOpenEntry(bookId, volumeId, kind))) return;
  let volId = volumeId;
  if (!volId && bookId) volId = store.listVolumes(bookId, kind)[0]?.id || store.createVolume({ bookId, title: `${KIND_LABELS[kind]}卷`, kind }).id;
  const n = store.listEntries({ bookId, volumeId: volId, kind }).length;
  const title = kind === 'chapter' ? `第${n + 1}章 ` : kind === 'character' ? '新人物' : kind === 'outline' ? '新大纲' : '新伏笔';
  const entry = store.createEntry(
    { bookId, volumeId: volId, title, content: kind === 'chapter' && store.settings.autoIndent ? '　　' : '', kind, status: 'wip', clueStatus: kind === 'world' ? 'planted' : '' },
    { trackWords: false }
  );
  sync?.scheduleSync(300);
  navigate('editor', { bookId, entryId: entry.id });
  setTimeout(() => { const ti = $('#editorTitleInput'); ti?.focus(); ti?.setSelectionRange(ti.value.length, ti.value.length); }, 50);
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
      d.addEventListener('pointerup', (e) => {
        if (Date.now() - (d._openedAt || 0) < 320) { downOut = false; return; }
        if (downOut && outside(e, d) && d.open) d.close();
        downOut = false;
      });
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

  // Android Back Button / Predictive Back Handler (Doc #15 complete unwind priority)
  globalThis.__mojianBack = () => {
    const boot = $('#bootScreen');
    if (boot && !boot.hidden && boot.classList.contains('is-locked')) return false;
    const openDialog = $$('dialog[open]').pop();
    if (openDialog && openDialog.id !== 'pairDialog') { openDialog.close(); return true; }
    const m = $('#editorMoreMenu');
    if (m?.matches?.(':popover-open')) { m.hidePopover(); return true; }
    if (m?.classList?.contains('is-open')) { m._fallbackClose?.(); return true; }
    if (ui.readingMode) { editor.toggleReadingMode(false); return true; }
    const findBar = $('#findBar');
    if (findBar && !findBar.hidden) { findBar.hidden = true; editor.clearEditorBackdrop(); return true; }
    const ttsBar = $('#ttsBar');
    if (ttsBar && !ttsBar.hidden) { editor.stopTtsRead(); ttsBar.hidden = true; return true; }
    const selBar = $('#selActionBar');
    if (selBar && !selBar.hidden) { selBar.hidden = true; return true; }
    if (ui.focusMode) { editor.applyEditorAction('focus'); return true; }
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

  // Android Deep Link Handler (NEW-03: lock-gated + mandatory user confirmation on mojian://pair!)
  globalThis.__mojianDeepLink = async (rawUrl) => {
    try {
      if (store.settings.appLockHash && !ui.unlocked) {
        globalThis.__pendingMojianDeepLink = rawUrl;
        return;
      }
      const u = new URL(rawUrl);
      if (u.host === 'pair') {
        const srv = (u.searchParams.get('url') || '').trim().replace(/\/+$/, '');
        const tok = (u.searchParams.get('token') || '').trim();
        if (!srv || !tok) return;
        let parsedSrv;
        try { parsedSrv = new URL(srv); } catch { toast('无效的配对地址'); return; }
        if (parsedSrv.protocol !== 'http:' && parsedSrv.protocol !== 'https:') {
          toast('仅支持 http/https 同步地址');
          return;
        }
        const isPriv = isPrivateLanUrl(srv);
        const warnLine = (!isPriv && parsedSrv.protocol === 'http:')
          ? '\n\n⚠️ 注意：该地址不是局域网私网 IP 且为明文 HTTP，如非你本人信任的电脑请立即取消！'
          : '';
        const ok = await confirmModal(
          '确认扫码连接电脑',
          `是否将局域网同步服务器切换为：\n${srv}\n\n确认后将使用新令牌同步你的本地书库。${warnLine}`,
          '确认连接',
          !isPriv && parsedSrv.protocol === 'http:'
        );
        if (!ok) return;
        const prevSrv = String(store.settings.syncServerUrl || '').trim().replace(/\/+$/, '');
        const prevTok = String(store.settings.syncToken || '');
        if (srv !== prevSrv || tok !== prevTok) {
          store.resetSyncCursorForNewStore('');
        }
        store.updateSettings({ syncServerUrl: srv, syncToken: tok });
        await store.flush();
        await sync.fetchInfo();
        sync.connectEvents();
        await sync.syncNow({ manual: true });
        toast('已扫码连接电脑');
        renderCurrentView(); renderSidebarTree();
      } else if (u.host === 'open') {
        const view = u.searchParams.get('view');
        const action = u.searchParams.get('action');
        if (view === 'ideas') navigate('ideas');
        else if (action === 'continue') {
          const last = store.state.lastEntryId && store.state.entries[store.state.lastEntryId];
          continueWriting(last);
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
// Global Events
// ---------------------------------------------------------------------------
function bindGlobalEvents() {
  $('#dismissRescueBtn').addEventListener('click', () => { $('#rescuedDraftBanner').hidden = true; });
  document.addEventListener('close', () => setTimeout(drainConflictQueue, 0), true);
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
      if (!String(store.settings.appLockHash).startsWith('pbkdf2$')) {
        const upgraded = await hashPin(pin);
        store.updateSettings({ appLockHash: upgraded, lockFailCount: 0, lockCooldownUntil: 0 });
      } else {
        store.updateSettings({ lockFailCount: 0, lockCooldownUntil: 0 });
      }
      await store.flush();
      tap('light');
      dismissBootScreen();
      await drainPendingAfterUnlock();
    } else {
      const fails = Number(store.settings.lockFailCount || 0) + 1;
      const cooldown = fails >= 5 ? Date.now() + 30_000 : 0;
      store.updateSettings({ lockFailCount: fails >= 5 ? 0 : fails, lockCooldownUntil: cooldown });
      await store.flush();
      const scr = $('#bootScreen');
      if (scr) {
        scr.classList.remove('is-shake');
        void scr.offsetWidth;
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
      if (!checkBookUnlocked(bid, () => navigate('book', { bookId: bid, bookTab: 'chapter' }))) return;
      return navigate('book', { bookId: bid, bookTab: 'chapter' });
    }
    const newCh = t.closest('[data-new-ch-in-book]'); if (newCh) return createAndOpenEntry(newCh.dataset.newChInBook, null, 'chapter');
    const editBook = t.closest('[data-edit-book]'); if (editBook) return appCtx.openBookDialog(editBook.dataset.editBook);
    const delBook = t.closest('[data-del-book]');
    if (delBook) {
      const b = store.state.books[delBook.dataset.delBook]; if (!b) return;
      const doDel = async () => {
        if (await confirmModal('删除作品', `确定将《${b.title}》移入回收站吗？`, '删除', true)) {
          store.deleteBook(b.id); onBookDeleted(b.id); await store.flush(); sync.scheduleSync(300); toast('已移入回收站'); renderCurrentView(); renderSidebarTree();
        }
      };
      if (checkBookUnlocked(b.id, doDel)) await doDel();
      return;
    }
    const openExp = t.closest('[data-open-export]');
    if (openExp) {
      const bid = openExp.dataset.openExport;
      if (checkBookUnlocked(bid, () => appCtx.openExportBookModal(bid))) appCtx.openExportBookModal(bid);
      return;
    }
    const bt = t.closest('[data-book-tab]'); if (bt) { clearBatchSelection(); ui.activeBookTab = bt.dataset.bookTab; renderBookView(); return; }
    const wf = t.closest('[data-world-filter]'); if (wf) { clearBatchSelection(); ui.worldFilter = wf.dataset.worldFilter; renderBookView(); return; }
    const cc = t.closest('[data-cycle-clue]');
    if (cc) {
      const ent = store.state.entries[cc.dataset.cycleClue]; if (!ent) return;
      const order = ['pending', 'planted', 'resolved'];
      const next = order[(order.indexOf(ent.clueStatus || 'pending') + 1) % order.length];
      const chapter = store.state.entries[ui.activeEntryId];
      const resolvedEntryId = next === 'resolved' && chapter?.kind === 'chapter' && chapter.bookId === ent.bookId && !chapter.deletedAt && !chapter.purged ? chapter.id : '';
      store.updateEntry(ent.id, { clueStatus: next, resolvedEntryId }); tap('light'); sync.scheduleSync(300); renderBookView(); toast(`伏笔：${CLUE_LABELS[next]}`); return;
    }
    const mc = t.closest('[data-merge-conflict]'); if (mc) return queueConflicts([mc.dataset.mergeConflict], true);
    const nv = t.closest('[data-new-entry-vol]'); if (nv) { e.preventDefault(); e.stopPropagation(); return createAndOpenEntry(ui.activeBookId, nv.dataset.newEntryVol, nv.dataset.newEntryKind || 'chapter'); }
    const rv = t.closest('[data-rename-vol]');
    if (rv) {
      e.preventDefault(); e.stopPropagation();
      const v = store.state.volumes[rv.dataset.renameVol]; if (!v) return;
      openModal({ title: '重命名分卷', bodyHtml: `<label for="rvT" class="field-label">卷名</label><input id="rvT" type="text" class="full-input" value="${escapeHtml(v.title)}" autofocus required />`, onSubmit: (form) => { const s = $('#rvT', form).value.trim(); if (!s) return false; store.updateVolume(v.id, { title: s }); sync.scheduleSync(300); renderBookView(); } });
      return;
    }
    const dv = t.closest('[data-delete-vol]');
    if (dv) { e.preventDefault(); e.stopPropagation(); return appCtx.openDeleteVolumeDialog(dv.dataset.deleteVol); }
    const em = t.closest('[data-entry-menu]');
    if (em) { e.preventDefault(); e.stopPropagation(); return appCtx.openEntryActionSheet(em.dataset.entryMenu); }
    const bm = t.closest('[data-book-menu]');
    if (bm) { e.preventDefault(); e.stopPropagation(); return appCtx.openBookActionSheet(bm.dataset.bookMenu); }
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
      if (await confirmModal('彻底删除', `彻底删除《${ent.title || '无题'}》及其全部历史快照后无法找回！`, '彻底删除', true)) { store.purgeEntry(ent.id); await store.flush(); sync.scheduleSync(300); toast('已彻底删除'); renderBookView(); }
      return;
    }
    const re = t.closest('[data-restore-entry]'); if (re) { store.restoreEntry(re.dataset.restoreEntry); await store.flush(); sync.scheduleSync(300); toast('已恢复'); renderBookView(); return; }
    const pin = t.closest('[data-pin-entry]'); if (pin) { const ent = store.state.entries[pin.dataset.pinEntry]; if (ent) { store.updateEntry(ent.id, { pinned: !ent.pinned }); sync.scheduleSync(300); renderIdeasView(); } return; }
    const mtb = t.closest('[data-move-to-book]'); if (mtb) return appCtx.openMoveEntryDialog(mtb.dataset.moveToBook);
    const cb = t.closest('[data-copy-beam]'); if (cb) { const b = store.state.beams[cb.dataset.copyBeam]; if (b) toast((await copyText(b.text)) ? '已复制' : '复制失败'); return; }
    const bti = t.closest('[data-beam-to-idea]'); if (bti) { const b = store.state.beams[bti.dataset.beamToIdea]; if (b) { store.createEntry({ bookId: null, volumeId: null, title: b.text.slice(0, 20), content: b.text, kind: 'idea' }); sync.scheduleSync(300); toast('已存入断片'); } return; }
    const db = t.closest('[data-del-beam]'); if (db) { store.deleteBeam(db.dataset.delBeam); sync.scheduleSync(300); renderSyncView(); return; }
    const eda = t.closest('[data-ed-action]');
    if (eda) { const m = $('#editorMoreMenu'); try { m?.hidePopover?.(); } catch { /* ignore */ } m?._fallbackClose?.(); editor.applyEditorAction(eda.dataset.edAction); }
  });

  $('#desktopThemeToggle')?.addEventListener('click', toggleDayNight);
  $('#editorThemeToggle')?.addEventListener('click', toggleDayNight);
  $('#desktopSyncBadge')?.addEventListener('click', () => navigate('sync'));
  $('#desktopAppearanceBtn')?.addEventListener('click', () => appCtx.openAppearanceDialog());
  const toggleDesktopSidebar = () => {
    ui.sidebarCollapsed = !ui.sidebarCollapsed;
    $('#app')?.classList.toggle('sidebar-collapsed', ui.sidebarCollapsed);
    syncSidebarExpandBtn();
  };
  $('#desktopCollapseBtn')?.addEventListener('click', toggleDesktopSidebar);
  $('#desktopExpandBtn')?.addEventListener('click', toggleDesktopSidebar);
  $('#editorSidebarToggle')?.addEventListener('click', toggleDesktopSidebar);
  $('#editorBackBtn')?.addEventListener('click', () => globalThis.__mojianBack());
  $('#editorSyncBtn')?.addEventListener('click', openBackupTargetsModal);
  $('#editorReadModeBtn')?.addEventListener('click', () => editor.toggleReadingMode());
  $('#editorClueBadge')?.addEventListener('click', () => editor.openClueQuickPreview());

  const rv = $('#editorReaderView');
  if (rv) {
    let sx = 0, sy = 0, st = 0;
    rv.addEventListener('touchstart', (ev) => {
      if (ev.touches.length !== 1) return;
      sx = ev.touches[0].clientX; sy = ev.touches[0].clientY; st = Date.now();
    }, { passive: true });
    rv.addEventListener('touchend', (ev) => {
      if (!ui.readingMode || !ev.changedTouches.length) return;
      const dx = ev.changedTouches[0].clientX - sx;
      const dy = ev.changedTouches[0].clientY - sy;
      if (Math.abs(dx) > 70 && Math.abs(dy) < 48 && Date.now() - st < 450) {
        editor.stepChapter(dx < 0 ? 1 : -1);
      }
    }, { passive: true });
    rv.addEventListener('click', () => {
      if (ui.readingMode && !window.getSelection?.()?.toString?.().trim()) editor.toggleReadingMode(false);
    });
  }

  $('#editorRefBtn')?.addEventListener('click', () => editor.openRefDrawer());
  $('#editorOutlinePeekBtn')?.addEventListener('click', () => {
    ui.showBoundOutline = !ui.showBoundOutline;
    editor.renderBoundOutlineStrip(store.state.entries[ui.activeEntryId]);
  });
  $('#editorTargetFlag')?.addEventListener('click', () => appCtx.openChapterTargetDialog());
  $('#edPrevChBtn')?.addEventListener('click', () => editor.stepChapter(-1));
  $('#edNextChBtn')?.addEventListener('click', () => editor.stepChapter(1));

  const selBar = $('#selActionBar');
  selBar?.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  selBar?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sel-act]');
    const taEl = $('#editorTextarea');
    if (!btn || !taEl) return;
    const s = taEl.selectionStart ?? 0, en = taEl.selectionEnd ?? 0;
    const quote = taEl.value.slice(s, en).trim();
    if (!quote) return;
    const act = btn.dataset.selAct;
    selBar.hidden = true;
    tap('light');
    if (act === 'char') {
      editor.openCharQuickPreview(quote);
    } else if (act === 'idea') {
      store.createEntry({ bookId: null, volumeId: null, title: quote.split('\n')[0].slice(0, 22) || '断片', content: quote, kind: 'idea', status: 'draft' });
      sync.scheduleSync(300); toast('已存为断片');
    } else if (act === 'clue') {
      const cur = store.state.entries[ui.activeEntryId];
      if (!cur?.bookId) { toast('当前不是作品章节'); return; }
      const volId = store.listVolumes(cur.bookId, 'world')[0]?.id || store.createVolume({ bookId: cur.bookId, title: '设定与伏笔', kind: 'world' }).id;
      store.createEntry({ bookId: cur.bookId, volumeId: volId, title: `伏笔 · ${quote.split('\n')[0].slice(0, 14)}`, content: quote, kind: 'world', status: 'wip', clueStatus: 'planted', clueChapter: cur.title || '', plantedEntryId: cur.id, clueAnchor: quote.slice(0, 40) });
      editor.updateEditorClueBadge(cur);
      updateDesktopRefVisibility();
      sync.scheduleSync(300); toast('已记入设定/伏笔');
    } else if (act === 'anno') {
      editor.openQuickAnnoDialog(quote);
    } else if (act === 'find') {
      $('#findBar').hidden = false;
      $('#findInput').value = quote.slice(0, 40);
      editor.runChapterFind();
      $('#findInput').focus();
    }
  });

  $('#editorTtsBtn')?.addEventListener('click', () => {
    const bar = $('#ttsBar'); if (!bar) return;
    bar.hidden = !bar.hidden;
    if (bar.hidden) editor.stopTtsRead();
  });
  $('#ttsPlayBtn')?.addEventListener('click', () => editor.startTtsRead(true));
  $('#ttsStopBtn')?.addEventListener('click', () => editor.stopTtsRead());
  $('#ttsCloseBtn')?.addEventListener('click', () => { editor.stopTtsRead(); const bar = $('#ttsBar'); if (bar) bar.hidden = true; });
  $('#refSheetCloseBtn')?.addEventListener('click', () => $('#refSheetDialog').close());
  $('#focusExitFab')?.addEventListener('click', () => editor.applyEditorAction('focus'));

  $('#editorTitleInput')?.addEventListener('input', () => editor.commitEditorChange({ trackWords: false }));
  $('#editorTitleInput')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !isImeComposing(e)) { e.preventDefault(); $('#editorTextarea').focus(); } });
  $('#editorStatusSelect')?.addEventListener('change', (e) => { const entry = store.state.entries[ui.activeEntryId]; if (!entry) return; store.updateEntry(entry.id, { status: e.target.value }); sync.scheduleSync(400); toast(`已设为${STATUS_LABELS[e.target.value]}`); });

  // Author Note Drawer (never counted in chapter wordCount)
  $('#authorNoteInput')?.addEventListener('input', (e) => {
    const entry = store.state.entries[ui.activeEntryId];
    if (!entry) return;
    const val = e.target.value;
    store.updateEntry(entry.id, { authorNote: val }, { trackWords: false });
    const w = countNovelWords(val);
    const cnt = $('#authorNoteCount');
    if (cnt) cnt.textContent = w > 0 ? `${w} 字` : '未填写';
    sync?.scheduleSync(1100);
  });

  const ta = $('#editorTextarea');
  for (const event of ['scroll', 'selectionchange', 'select', 'keyup', 'pointerup']) ta?.addEventListener(event, editor.scheduleCursorSave);
  ta?.addEventListener('compositionstart', () => { ui.isComposing = true; });
  ta?.addEventListener('compositionend', () => {
    ui.isComposing = false;
    undoCtrl.recordUndo(ta.value);
    editor.commitEditorChange({ trackWords: true });
    editor.applyTypewriterScroll();
  });
  ta?.addEventListener('scroll', () => {
    const bd = $('#editorBackdrop');
    if (bd) { bd.scrollTop = ta.scrollTop; bd.scrollLeft = ta.scrollLeft; }
    if (store.settings.paraFocus) editor.applyParagraphFocus();
  });
  ta?.addEventListener('click', () => { if (store.settings.paraFocus) editor.applyParagraphFocus(); editor.updateSelectionActionBar(); });
  ta?.addEventListener('keyup', () => { if (store.settings.paraFocus) editor.applyParagraphFocus(); editor.updateSelectionActionBar(); });
  ta?.addEventListener('select', () => editor.updateSelectionActionBar());
  ta?.addEventListener('pointerup', () => setTimeout(() => editor.updateSelectionActionBar(), 40));
  ta?.addEventListener('blur', () => setTimeout(() => { const bar = $('#selActionBar'); if (bar && !bar.matches(':hover')) bar.hidden = true; }, 120));
  ta?.addEventListener('input', () => {
    if (!ui.isComposing) {
      undoCtrl.recordUndo(ta.value);
      editor.commitEditorChange({ trackWords: true });
      editor.applyTypewriterScroll();
      if (store.settings.paraFocus) editor.applyParagraphFocus();
    } else {
      editor.hasLocalDraft();
      editor.invalidateFind();
      editor.updateEditorWordCount();
    }
  });
  ta?.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && editor.handlePairedBackspace(e)) return;
    if (!isImeComposing(e) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const pairMap = { '“': '”', '「': '」', '『': '』', '（': '）', '《': '》', '【': '】', '‘': '’' };
      const closeChar = pairMap[e.key];
      if (closeChar && (ta.selectionEnd ?? 0) > (ta.selectionStart ?? 0)) {
        e.preventDefault();
        editor.insertIntoEditor(e.key, closeChar);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && store.settings.autoIndent) {
      if (isImeComposing(e)) return;
      e.preventDefault(); editor.insertIntoEditor('\n　　');
    }
  });

  // Keep mobile keyboard open for BOTH title-row edit buttons and bottom punctuation bar
  const titleCluster = $('#titleActionCluster');
  titleCluster?.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  titleCluster?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-p-action]'); if (!btn) return;
    editor.applyEditorAction(btn.dataset.pAction);
  });

  const punctBar = $('#punctBar');
  punctBar?.addEventListener('pointerdown', (e) => { if (e.target.closest('button') && !e.target.closest('#hideKeyboardBtn')) e.preventDefault(); });
  punctBar?.addEventListener('click', (e) => {
    const btn = e.target.closest('button'); if (!btn || btn.id === 'hideKeyboardBtn') return;
    if (btn.dataset.pAction) editor.applyEditorAction(btn.dataset.pAction);
    else if (btn.dataset.pOpen) { tap('light'); editor.insertIntoEditor(btn.dataset.pOpen, btn.dataset.pClose || ''); }
  });
  $('#hideKeyboardBtn')?.addEventListener('click', () => {
    tap('light');
    ta?.blur();
    $('#editorTitleInput')?.blur();
    document.activeElement?.blur?.();
    if (globalThis.AndroidBridge?.hideKeyboard) {
      try { globalThis.AndroidBridge.hideKeyboard(); } catch { /* ignore */ }
    }
  });

  $('#findInput')?.addEventListener('input', () => editor.runChapterFind());
  $('#findInput')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !isImeComposing(e)) { e.preventDefault(); editor.jumpToFindMatch(e.shiftKey ? -1 : 1); } });
  $('#findPrevBtn')?.addEventListener('click', () => editor.jumpToFindMatch(-1));
  $('#findNextBtn')?.addEventListener('click', () => editor.jumpToFindMatch(1));
  $('#findCloseBtn')?.addEventListener('click', () => { $('#findBar').hidden = true; editor.clearEditorBackdrop(); ta?.focus(); });
  $('#replaceOneBtn')?.addEventListener('click', () => {
    const q = $('#findInput').value, rep = $('#replaceInput').value;
    const [start, end] = ui.findMatches[ui.findIndex] || [];
    if (!q || start === undefined || ta.value.slice(start, end).toLowerCase() !== q.toLowerCase()) {
      editor.runChapterFind();
      return;
    }
    ta.setRangeText(rep, start, end, 'end');
    undoCtrl.recordUndo(ta.value); editor.commitEditorChange({ trackWords: false }); toast('已替换 1 处');
  });
  $('#replaceAllBtn')?.addEventListener('click', () => {
    editor.runChapterFind();
    const matches = ui.findMatches, rep = $('#replaceInput').value;
    if (!matches.length) { toast('已全换 0 处'); return; }
    const text = ta.value, parts = [];
    let tail = text.length;
    for (let i = matches.length - 1; i >= 0; i--) {
      const [start, end] = matches[i];
      parts.push(text.slice(end, tail), rep);
      tail = start;
    }
    parts.push(text.slice(0, tail));
    ta.value = parts.reverse().join('');
    undoCtrl.recordUndo(ta.value); editor.commitEditorChange({ trackWords: false }); toast(`已全换 ${matches.length} 处`);
  });

  // Smart Import (.json, .mjenc, .doc/.docx, .txt/.md)
  $('#importFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
    try {
      const lowerName = file.name.toLowerCase();
      if (lowerName.endsWith('.mjenc')) {
        const encRaw = await file.text();
        openModal({
          title: '解密并导入 .MJENC 归档',
          bodyHtml: `<label for="decPassI" class="field-label">输入加密口令</label><input id="decPassI" type="password" class="full-input" autofocus placeholder="导出该归档时设置的口令" />`,
          footerHtml: `<button type="submit" value="cancel" class="btn-secondary" formnovalidate>取消</button><button type="submit" value="ok" class="btn-primary">解密导入</button>`,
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
        if (!text || !text.trim()) { toast('未从文件中提取到正文文字'); return; }
        const baseName = file.name.replace(/\.[^.]+$/, '') || '导入作品';
        const chapters = splitTxtIntoChapters(text, baseName);
        const importSingle = () => {
          const activeBook = ui.activeBookId ? store.state.books[ui.activeBookId] : null;
          const valid = (book) => book && !book.deletedAt && !book.purged;
          const book = valid(activeBook) ? activeBook : store.listBooks().find(valid) || store.createBook({ title: baseName }).book;
          const bid = book.id;
          if (!checkBookUnlocked(bid, importSingle)) return;
          const vid = store.listVolumes(bid, 'chapter')[0]?.id || store.createVolume({ bookId: bid, title: '第一卷', kind: 'chapter' }).id;
          store.createEntry({ bookId: bid, volumeId: vid, title: baseName, content: text, kind: 'chapter', status: 'draft' });
          sync.scheduleSync(300); toast(`已导入《${file.name}》到《${book.title}》`); renderCurrentView(); renderSidebarTree();
        };
        if (chapters.length <= 1) {
          importSingle();
        } else {
          openModal({
            title: `智能切章预览 · 识别到 ${chapters.length} 章`,
            bodyHtml: `<p class="muted-note">将新建作品《${escapeHtml(baseName)}》并自动切分为 <strong>${chapters.length}</strong> 章。</p>
              <div style="max-height:36dvh;overflow-y:auto;background:var(--surface);border-radius:12px;padding:0.5rem 0.75rem;">
                ${chapters.slice(0, 40).map((c, i) => `<div class="muted-note" style="margin:0.18rem 0;font-variant-numeric:tabular-nums;">${pad3(i)} ${escapeHtml(c.title)} · ${countNovelWords(c.content)} 字</div>`).join('')}
                ${chapters.length > 40 ? `<div class="muted-note">… 等共 ${chapters.length} 章</div>` : ''}
              </div>`,
            footerHtml: `<button type="button" class="btn-secondary" id="importSingleBtn" style="margin-inline-end:auto;">存为单章</button><button type="submit" value="cancel" class="btn-secondary" formnovalidate>取消</button><button type="submit" value="ok" class="btn-primary">按 ${chapters.length} 章导入</button>`,
            onMount: (form, dlg) => {
              $('#importSingleBtn', form).addEventListener('click', () => {
                dlg.addEventListener('close', importSingle, { once: true });
                dlg.close();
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
  $('#pairOfflineBtn')?.addEventListener('click', () => { $('#pairDialog').close(); toast('已进入离线模式'); });

  // Global Keyboard Shortcuts (NEW-10: blocked while App Lock screen is active!)
  document.addEventListener('keydown', async (e) => {
    if (store.settings.appLockHash && !ui.unlocked) return;
    if ($('dialog[open]')) return;
    if (e.key === 'Escape' && ui.focusMode) { e.preventDefault(); editor.applyEditorAction('focus'); return; }
    if ((e.key === 'F11' || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f')) && ui.view === 'editor') {
      e.preventDefault(); editor.applyEditorAction('focus'); return;
    }
    if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && ui.view === 'editor') {
      e.preventDefault(); editor.stepChapter(e.key === 'ArrowLeft' ? -1 : 1); return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === '/' || e.code === 'Slash')) {
      e.preventDefault(); openShortcutsDialog(); return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b' && isDesktop()) {
      e.preventDefault();
      ui.sidebarCollapsed = !ui.sidebarCollapsed;
      $('#app')?.classList.toggle('sidebar-collapsed', ui.sidebarCollapsed);
      syncSidebarExpandBtn();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === '\\' && isDesktop() && ui.view === 'editor') {
      e.preventDefault(); editor.openRefDrawer(); return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'c' && ui.view === 'editor') {
      const entry = store.state.entries[ui.activeEntryId];
      if (entry) {
        e.preventDefault();
        copyText(`${entry.title ? `${entry.title}\n\n` : ''}${entry.content || ''}`).then((ok) => toast(ok ? '已复制本章纯文本' : '复制失败'));
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (ui.view === 'editor') {
        editor.commitEditorChange({ trackWords: false });
        const cur = store.state.entries[ui.activeEntryId];
        if (cur && !await editor.saveCheckedSnapshot(cur, 'manual')) return;
      }
      if (!(await store.flush()).ok) return;
      const result = await sync.syncNow({ manual: true, awaitInFlight: true });
      toast(result.ok && !store.hasDirty() ? '已保存并同步' : '已保存到本地'); return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); navigate('search'); setTimeout(() => $('#globalSearchInput')?.focus(), 50); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && ui.view === 'editor') { e.preventDefault(); $('#findBar').hidden = false; $('#findInput')?.focus(); editor.runChapterFind(); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { ui.hiddenAt = Date.now(); editor.saveCursorPosition(); store.flush(); }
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
  window.addEventListener('pagehide', () => { editor.saveCursorPosition(); store.flush(); });
  window.addEventListener('resize', () => {
    if (ui.view === 'editor') {
      if (isDesktop() && $('#refSheetDialog')?.open) { $('#refSheetDialog').close(); ui.refOpenDesktop = true; }
      updateDesktopRefVisibility();
    }
  });
}

function refreshLibrary() {
  const book = store.state.books[ui.activeBookId];
  if (ui.activeBookId && (!book || book.deletedAt || book.purged)) onBookDeleted(ui.activeBookId);
  renderSidebarTree();
  if (ui.view === 'editor') editor.refreshActiveEntry(true);
  else if (document.activeElement !== $('#ideaInput') && !(ui.view === 'sync' && $('#viewSync').contains(document.activeElement))) renderCurrentView();
  queueConflicts(Object.values(store.state.entries).filter((e) => e.conflictOf && !e.deletedAt && !e.purged).map((e) => e.id));
}

function waitForStorageRecovery() {
  $('#app').inert = true;
  $('#bootCaption').hidden = true;
  const banner = $('#storageRecoveryBanner');
  banner.hidden = false;
  return new Promise((resolve) => {
    const retry = async (action) => {
      const controls = $$('button', banner);
      controls.forEach((button) => { button.disabled = true; });
      try {
        await store.retryInit();
        if (store.storageReadError) throw store.storageReadError;
        ui.recoveryAction = action;
        banner.hidden = true;
        $('#bootCaption').hidden = false;
        resolve();
      } catch {
        $('#bootCaption').hidden = false;
        $('#bootCaption').textContent = '仍无法读取，原数据已保留';
        controls.forEach((button) => { button.disabled = false; });
      }
    };
    $('#retryStorageBtn').onclick = () => retry(null);
    $('#recoveryExportBtn').onclick = () => retry(() => {
      downloadTextFile('墨笺恢复备份.json', JSON.stringify(store.exportBackupObject()), 'application/json;charset=utf-8');
    });
    $('#recoveryImportBtn').onclick = () => retry(() => {
      navigate('sync');
      $('#importFileInput').click();
    });
  });
}

function seedOfflineIfEmpty() {
  if (store.settings.demoSeeded || store.state.books['book-demo-fogport'] || store.listBooks().length > 0 || Object.keys(store.state.entries).length > 0) return;
  store.updateSettings({ demoSeeded: true });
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

  window.addEventListener('error', (ev) => {
    const msg = String(ev?.message || '');
    if (msg.includes('ResizeObserver')) return;
    recordDiag('error', 'window', msg, ev?.error?.stack || `${ev?.filename || ''}:${ev?.lineno || ''}`);
    console.error('[mojian:error]', msg, ev?.error || '');
  });
  window.addEventListener('unhandledrejection', (ev) => {
    recordDiag('error', 'promise', String(ev?.reason?.message || ev?.reason || ''), ev?.reason?.stack || '');
    console.error('[mojian:rejection]', ev?.reason || '');
  });

  // Wire storage quota / IndexedDB abort warning callback (NEW-13)
  store.onStorageError = (err) => {
    recordDiag('error', 'storage', String(err?.message || err), '');
    toast(err?.message || '本地存储写入失败，请及时导出 JSON 备份', 6000);
  };

  await store.init();
  if (store.storageReadError) await waitForStorageRecovery();
  installPlatformFallbacks();
  installKeyboardViewportHandler();
  bindGlobalEvents();
  await initCustomFonts();
  applySettings();

  if (store.settings.appLockHash) {
    setTimeout(() => showBootLockState(), Math.max(0, 480 - (performance.now() - bootStart)));
  }

  sync = new SyncEngine(store, (ev) => {
    updateSyncBadges();
    if (ev.rescuedEntries?.length) {
      $('#rescuedDraftBanner span').textContent = `远端彻底删除前，已抢救 ${ev.rescuedEntries.length} 篇未同步本机草稿。请在书架或搜索中查看「远端删除前抢救」。`;
      $('#rescuedDraftBanner').hidden = false;
    }
    if (ev.type === 'conflicts' && ev.conflicts?.length) {
      queueConflicts(ev.conflicts.map((c) => c.copyId));
    } else if (ev.type === 'data-changed' && ev.pulledChanged) {
      refreshLibrary();
    } else if (ev.type === 'info' || ev.type === 'presence') {
      if (ev.info?.storeCorrupted !== undefined) $('#serverRecoveryBanner').hidden = !ev.info.storeCorrupted;
      if (ui.view === 'sync' && !$('#viewSync').contains(document.activeElement)) renderSyncView();
    } else if (ev.type === 'needs-pair' && ui.unlocked) {
      safeShowModal($('#pairDialog'));
    }
  });
  sync.beforeApplyRemoteEntry = editor.beforeApplyRemoteEntry;
  store.onExternalUpdate = () => {
    refreshLibrary();
    updateSyncBadges();
  };

  const pairedFromUrl = await sync.checkUrlPairing();
  navigate('shelf');

  if (!store.settings.appLockHash) {
    const waitLeft = Math.max(0, minSplashMs - (performance.now() - bootStart));
    setTimeout(() => { dismissBootScreen(); drainPendingAfterUnlock(); }, waitLeft);
  }

  const ping = await sync.ping();
  const info = ping.ok && ping.authed ? await sync.fetchInfo() : null;
  // Some SyncEngine versions omit storeCorrupted from the public ping result.
  let corrupted = ping.storeCorrupted ?? info?.storeCorrupted;
  if (ping.ok && corrupted === undefined && sync.baseUrl) {
    try {
      const response = await fetch(`${sync.baseUrl}/api/ping`, { headers: sync.headers(), cache: 'no-store', signal: AbortSignal.timeout(4500) });
      corrupted = (await response.json()).storeCorrupted;
    } catch { /* The server also refuses writes during recovery. */ }
  }
  $('#serverRecoveryBanner').hidden = !corrupted;
  if (corrupted) {
    renderCurrentView(); renderSidebarTree();
  } else if (ping.ok && ping.authed) {
    if (store.settings.autoSync !== false) {
      sync.connectEvents();
      await sync.syncNow();
    }
    if (pairedFromUrl) toast('配对成功');
    renderCurrentView(); renderSidebarTree();
  } else if (ping.ok && !ping.authed) {
    if (ui.unlocked) safeShowModal($('#pairDialog'));
  } else {
    seedOfflineIfEmpty();
    renderCurrentView(); renderSidebarTree();
  }

  if (location.search.includes('open=latest')) {
    ui.pendingLatest = true;
    try { history.replaceState(null, '', location.pathname + (location.search.includes('desktop=1') ? '?desktop=1' : '')); } catch { /* ignore */ }
  }
  if (ui.unlocked) {
    await drainPendingAfterUnlock();
  }
  syncWidget();
  const wdBoot = store.settings.webdavLocal;
  if (store.settings.autoSync !== false && wdBoot?.autoBackup && wdBoot.url && wdBoot.username && wdBoot.password && globalThis.AndroidBridge?.webdavFetch) {
    sync?.runLocalWebdav('auto-sync', wdBoot).then((r) => {
      if (r?.merged?.added || r?.merged?.merged) { renderCurrentView(); renderSidebarTree(); toast('已自动从云端拉取更新'); }
    }).catch(() => {});
  }

  if ('serviceWorker' in navigator) {
    if (isApkMode()) {
      navigator.serviceWorker.getRegistrations()
        .then((regs) => regs.forEach((r) => r.unregister().catch(() => {})))
        .catch(() => {});
      if (globalThis.caches?.keys) {
        caches.keys().then((ks) => ks.forEach((k) => caches.delete(k).catch(() => {}))).catch(() => {});
      }
    } else if (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  // Silent in-app update check (runs once every 12h when enabled)
  setTimeout(() => {
    checkForUpdate({ force: false, store, isLocalServer: Boolean(sync?.isLocal) })
      .then((res) => {
        if (res?.hasUpdate && res.latestVersion !== store.settings.skippedUpdateVersion) {
          ui.pendingUpdate = res;
          if (ui.view === 'shelf' && ui.unlocked) renderShelf();
        }
      })
      .catch(() => {});
  }, 4000);
}

bootstrap();
