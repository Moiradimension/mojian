// View 6: Editor Module (Zero-Alloc Word Stats, Reading Preview Single Indent, Author Note Drawer,
// Smart Quote Jump-Out & Paired Backspace, RAF Paragraph Focus, Pixel-Exact Find, Proofread, TTS & Diff Merger) for 墨笺 v2.0
import { KIND_LABELS } from './storage.js';
import { computeLineDiff, buildDiffHunks, generateNameEntries } from './diff.js';
import { PLATFORM_PRESETS, formatForPlatform } from './epub.js';
import { proofreadChapter } from './proofread.js';
import { STATUS_CODES, EMPTY_SVG, NAME_CATEGORIES, renderNameGridHtml } from './constants.js';
import { $, $$, isDesktop, pad3, safeShowModal, openModal, confirmModal } from './modals.js';
import {
  analyzeChapterText, countNovelWords, formatRelativeTime, escapeHtml,
  stripForPreview, beautifyNovelText, copyText, downloadTextFile, uid,
} from './utils.js';

let _mirrorDiv = null;
let _paraFocusRaf = 0;

const CLOSE_QUOTE_CHARS = new Set(['”', '」', '』', '）', '》', '】', '’']);
const PAIRED_DELETE_MAP = { '“': '”', '「': '」', '『': '』', '（': '）', '《': '》', '【': '】', '‘': '’' };

export function createEditorController(ctx) {
  const {
    store, getSync, ui, tap, toast, navigate,
    renderSidebarTree, syncSidebarExpandBtn, syncWidget, updateDesktopRefVisibility,
    openBookFindReplaceModal, openChapterMetaDialog, openMoveEntryDialog,
    openAppearanceDialog, openNameGeneratorModal, createAndOpenEntry,
    resetUndo, snapshotUndo, restoreUndo, recordUndo, performUndo, performRedo,
  } = ctx;

  const cursorKey = 'mojian:cursorPos:v1';
  let cursorTimer;
  try {
    const saved = JSON.parse(localStorage.getItem(cursorKey) || '[]');
    for (const [id, pos] of saved.slice(-30)) {
      if (typeof id === 'string' && Number.isInteger(pos?.start) && Number.isInteger(pos.end)) ui.cursorPosCache.set(id, pos);
    }
  } catch { /* Storage can be disabled. Keep the in-memory cache. */ }

  function saveCursorPosition() {
    clearTimeout(cursorTimer);
    const base = ui.editorBaseline, ta = $('#editorTextarea');
    if (ui.view !== 'editor' || !base || !ta || ui.readingMode) return;
    const { selectionStart: start, selectionEnd: end, scrollTop, value } = ta;
    ui.cursorPosCache.delete(base.entryId);
    ui.cursorPosCache.set(base.entryId, {
      start, end, scrollTop, rev: base.rev,
      anchorBefore: value.slice(Math.max(0, start - 16), start), anchorAfter: value.slice(start, start + 16),
    });
    while (ui.cursorPosCache.size > 30) ui.cursorPosCache.delete(ui.cursorPosCache.keys().next().value);
    try { localStorage.setItem(cursorKey, JSON.stringify([...ui.cursorPosCache])); } catch {}
  }

  function scheduleCursorSave() {
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(saveCursorPosition, 350);
  }

  function restoreCursorPosition(entry) {
    const ta = $('#editorTextarea'), saved = ui.cursorPosCache.get(entry.id);
    if (!saved) { ta.setSelectionRange(ta.value.length, ta.value.length); ta.scrollTop = 0; return; }
    let start = saved.start;
    const before = saved.anchorBefore || '', after = saved.anchorAfter || '';
    if (saved.rev !== (entry.rev || 1)) {
      for (const [anchor, offset] of [[before + after, before.length], [before, before.length], [after, 0]]) {
        if (!anchor) continue;
        let best = -1;
        for (let i = ta.value.indexOf(anchor); i >= 0; i = ta.value.indexOf(anchor, i + 1)) {
          if (best < 0 || Math.abs(i + offset - start) < Math.abs(best - start)) best = i + offset;
        }
        if (best >= 0) { start = best; break; }
      }
    }
    ta.setSelectionRange(start, start + saved.end - saved.start);
    ta.scrollTop = start === saved.start ? saved.scrollTop : Math.max(0, measureCaretTopPx(ta, start) - ta.clientHeight * 0.36);
  }

  function setEditorBaseline(entry, baseSeq = entry.serverSeq || 0) {
    ui.editorBaseline = {
      entryId: entry.id, baseSeq, rev: entry.rev || 1, title: entry.title || '', content: entry.content || '',
    };
    ui.editorHasLocalDraft = false;
  }

  function hasLocalDraft() {
    const base = ui.editorBaseline;
    ui.editorHasLocalDraft = Boolean(base && base.entryId === ui.activeEntryId &&
      ($('#editorTitleInput').value !== base.title || $('#editorTextarea').value !== base.content));
    return ui.editorHasLocalDraft;
  }

  function invalidateFind() {
    ui.findMatches = []; ui.findIndex = 0;
    if (!$('#findBar').hidden) runChapterFind();
    else clearEditorBackdrop();
  }

  function acceptProgrammaticEdit() {
    const entry = store.state.entries[ui.activeEntryId];
    if (ui.view !== 'editor' || !entry || entry.deletedAt || entry.purged) return;
    if ($('#editorTextarea').value !== (entry.content || '') || $('#editorTitleInput').value !== (entry.title || '')) return;
    setEditorBaseline(entry);
    invalidateFind();
    ctx.updateSyncBadges();
  }

  function beforeApplyRemoteEntry(local, remote) {
    if (ui.view !== 'editor' || ui.activeEntryId !== remote.id || !hasLocalDraft()) return;
    // Register even an in-progress IME edit before SyncEngine checks dirty/rev or rescues a purge.
    const base = ui.editorBaseline;
    if (local.id !== base.entryId) return;
    local.baseSeq = base.baseSeq;
    recordUndo($('#editorTextarea').value);
    commitEditorChange();
  }

  function refreshActiveEntry(notify = false) {
    const base = ui.editorBaseline;
    if (ui.view !== 'editor' || !base || base.entryId !== ui.activeEntryId) return;
    const entry = store.state.entries[base.entryId];
    const changed = !entry || (entry.title || '') !== base.title || (entry.content || '') !== base.content;
    if (hasLocalDraft()) {
      if (changed || entry.deletedAt || entry.purged) commitEditorChange({ trackWords: false });
      return;
    }
    if (!entry || entry.deletedAt || entry.purged) { navigate('shelf'); return; }
    if (changed) {
      for (const [input, value] of [[$('#editorTitleInput'), entry.title], [$('#editorTextarea'), entry.content]]) {
        const { selectionStart, selectionEnd, selectionDirection, scrollTop, scrollLeft } = input;
        input.value = value || '';
        input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
        input.scrollTop = scrollTop; input.scrollLeft = scrollLeft;
      }
      ui.undoCache.delete(entry.id);
      resetUndo(entry.content || '');
      invalidateFind();
      ui.entryLoadWordCount = ui.lastMilestoneWords = countNovelWords(entry.content || '');
      updateEditorWordCount();
      renderReaderView();
      if (notify) toast('已同步更新当前章节');
    }
    setEditorBaseline(entry);
    $('#editorStatusSelect').value = entry.status || 'draft';
    if (document.activeElement !== $('#authorNoteInput') && $('#authorNoteInput').value !== (entry.authorNote || '')) renderAuthorNoteBar(entry);
    renderBoundOutlineStrip(entry);
    updateChapterNavStrip(entry);
    updateEditorClueBadge(entry);
  }

  function renderPunctToolbar() {
    const scroll = $('#punctScroll'); if (!scroll) return;
    const isCorner = store.settings.punctPreset === 'corner';
    const qPrimary = isCorner ? { label: '「」', insert: '「', pairClose: '」' } : { label: '“”', insert: '“', pairClose: '”' };
    const qAlt = isCorner ? { label: '“”', insert: '“', pairClose: '”' } : { label: '「」', insert: '「', pairClose: '」' };
    const items = [
      qPrimary,
      { label: '↵', action: 'jump-newline', title: '跳出引号并换行缩进' },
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
      ...(Array.isArray(store.settings.customPunct) ? store.settings.customPunct.map((cp) => ({
        label: String(cp.label || cp.insert || ''),
        insert: String(cp.insert || cp.label || ''),
        pairClose: String(cp.pairClose || ''),
      })).filter((cp) => cp.insert) : []),
      ...(Array.isArray(store.settings.quickWords) ? store.settings.quickWords.map((w) => ({
        label: String(w || ''),
        insert: String(w || ''),
        wide: true,
      })).filter((w) => w.insert) : []),
      { label: '排版', action: 'beautify', wide: true },
      { label: '查找', action: 'find', wide: true },
      { label: '快照', action: 'save-snap', wide: true },
    ];
    scroll.innerHTML = items.map((it) => `
      <button type="button" class="punct-btn ${it.wide ? 'wide' : ''}"
        ${it.action ? `data-p-action="${it.action}"` : `data-p-open="${escapeHtml(it.insert)}" ${it.pairClose ? `data-p-close="${escapeHtml(it.pairClose)}"` : ''}`}
        ${it.title ? `title="${escapeHtml(it.title)}"` : ''}
        aria-label="${escapeHtml(it.title || it.label)}">${escapeHtml(it.label)}</button>
    `).join('');
  }

  function renderBoundOutlineStrip(entry) {
    const strip = $('#boundOutlineStrip');
    const peekBtn = $('#editorOutlinePeekBtn');
    const ol = entry?.boundOutlineId ? store.state.entries[entry.boundOutlineId] : null;
    const hasOl = Boolean(ol && !ol.deletedAt && !ol.purged);
    if (peekBtn) {
      peekBtn.hidden = !hasOl;
      peekBtn.setAttribute('aria-pressed', String(hasOl && ui.showBoundOutline));
    }
    if (!strip) return;
    if (!hasOl || !ui.showBoundOutline) { strip.hidden = true; return; }
    strip.hidden = false;
    strip.innerHTML = `<span class="bound-outline-text"><strong style="margin-right:0.4rem;">细纲</strong>${escapeHtml(ol.title)} — ${escapeHtml(stripForPreview(ol.content, 52))}</span>
      <button type="button" class="mini-btn" id="openBoundOutlineBtn">展开</button>`;
    $('#openBoundOutlineBtn')?.addEventListener('click', () => {
      ui.refTab = 'outline';
      openRefDrawer();
    });
  }

  function getMatchedCluesForText(bookId, text) {
    if (!bookId) return [];
    return store.listEntries({ bookId, kind: 'world' }).filter((c) => {
      if (c.clueStatus === 'resolved') return false;
      if (c.plantedEntryId === ui.activeEntryId) return true;
      const raw = String(c.title || '').replace(/^伏笔\s*[·・:：\-]\s*/, '').replace(/（.*）|\(.*\)/g, '').trim();
      if (raw.length < 2) return false;
      const parts = raw.split(/[\/／、,，\s]+/).map((p) => p.trim()).filter((p) => p.length >= 2);
      return parts.some((p) => text.includes(p));
    });
  }

  function updateEditorClueBadge(entry) {
    const badge = $('#editorClueBadge');
    if (!badge) return;
    if (!entry?.bookId) { badge.hidden = true; return; }
    const text = `${entry.title || ''}\n${entry.content || ''}`;
    const matched = getMatchedCluesForText(entry.bookId, text);
    if (!matched.length) { badge.hidden = true; return; }
    badge.hidden = false;
    badge.textContent = `伏笔 ${matched.length}`;
  }

  // Fixed Doc #14 correction: strip leading spaces/full-width 　 before <p> so text-indent:2em NEVER doubles to 4em!
  function renderReaderView() {
    const rv = $('#editorReaderView');
    const stage = $('#editorTextStage');
    const taEl = $('#editorTextarea');
    const pb = $('#punctBar');
    const btn = $('#editorReadModeBtn');
    const pane = $('#viewEditor');
    if (!rv || !stage || !taEl) return;
    const on = Boolean(ui.readingMode);
    pane?.classList.toggle('reading-mode', on);
    if (btn) {
      btn.setAttribute('aria-pressed', String(on));
      btn.textContent = on ? '编辑' : '阅读';
    }
    rv.hidden = !on;
    stage.hidden = on;
    if (pb) pb.hidden = on || !store.settings.showPunctBar || ui.focusMode;
    if (!on) return;
    taEl.blur();
    const lines = String(taEl.value || '').split(/\r?\n/);
    const paras = lines.map((l) => l.replace(/^[\s　\u2003]+|[\s　\u2003]+$/g, '')).filter(Boolean);
    rv.innerHTML = paras.length
      ? paras.map((p) => (/^[-—=*◇·※~～]{3,}$/.test(p) ? `<p class="reader-scene-break">✦　✦　✦</p>` : `<p>${escapeHtml(p)}</p>`)).join('')
      : `<p class="muted-note reader-empty">本章暂无正文，轻点屏幕返回编辑。</p>`;
  }

  function toggleReadingMode(forceVal = null) {
    if (!ui.readingMode) saveCursorPosition();
    ui.readingMode = forceVal !== null ? Boolean(forceVal) : !ui.readingMode;
    tap('light');
    renderReaderView();
    if (ui.readingMode) toast('已进入阅读预览（左右滑翻章，轻点退出）');
  }

  function clueTools(entry) {
    const chapters = getOrderedBookEntries(entry.bookId);
    const positions = new Map(chapters.map((ch, i) => [ch.id, i]));
    const titles = new Map();
    for (const ch of chapters) titles.set(ch.title, titles.has(ch.title) ? '' : ch.id);
    const here = positions.get(entry.id) ?? chapters.length - 1;
    const planted = (clue) => clue.plantedEntryId || (clue.clueChapter && titles.get(clue.clueChapter));
    const span = (clue) => {
      const index = positions.get(planted(clue));
      return clue.clueStatus !== 'resolved' && index !== undefined && index <= here ? here - index : null;
    };
    const controls = (clue) => {
      const id = escapeHtml(clue.id), distance = span(clue);
      return `<div class="clue-actions">
        ${distance !== null ? `<small class="clue-span${distance > 10 ? ' overdue' : ''}">已埋 ${distance} 章未回收</small>` : ''}
        ${positions.has(planted(clue)) ? `<button type="button" class="mini-btn" data-plant="${id}">跳至埋设</button>` : ''}
        ${positions.has(clue.resolvedEntryId) ? `<button type="button" class="mini-btn" data-resolved="${id}">跳至回收</button>` : ''}
        ${clue.clueStatus !== 'resolved' && entry.kind === 'chapter' ? `<button type="button" class="mini-btn" data-resolve-here="${id}">在本章标记回收</button>` : ''}
      </div>`;
    };
    const bind = (root, refresh) => {
      $$('[data-plant], [data-resolved], [data-resolve-here]', root).forEach((button) => button.addEventListener('click', () => {
        const { plant, resolved, resolveHere } = button.dataset;
        const clue = store.state.entries[plant || resolved || resolveHere];
        if (!clue || clue.deletedAt || clue.purged || clue.bookId !== entry.bookId) return;
        if (resolveHere) {
          if (entry.id !== ui.activeEntryId) return;
          store.updateEntry(clue.id, { clueStatus: 'resolved', resolvedEntryId: ui.activeEntryId || '' });
          getSync()?.scheduleSync(300);
          updateEditorClueBadge(entry);
          refresh();
          toast('已在本章回收伏笔');
          return;
        }
        const target = store.state.entries[plant ? planted(clue) : clue.resolvedEntryId];
        if (!target || target.deletedAt || target.purged || target.bookId !== entry.bookId) { toast('目标章节已不存在'); return; }
        root.closest('dialog')?.close();
        ui.pendingClueAnchor = { entryId: target.id, anchor: plant && typeof clue.clueAnchor === 'string' ? clue.clueAnchor : '' };
        navigate('editor', { entryId: target.id, bookId: target.bookId });
      }));
    };
    return { controls, bind, span };
  }

  function openClueQuickPreview() {
    const entry = store.state.entries[ui.activeEntryId];
    if (!entry?.bookId) return;
    const matched = getMatchedCluesForText(entry.bookId, `${entry.title || ''}\n${$('#editorTextarea').value || ''}`);
    const tools = clueTools(entry);
    openModal({
      title: `本章命中伏笔 (${matched.length})`,
      bodyHtml: matched.map((c) => `<div class="snap-card">
        <strong>${escapeHtml(c.title)}</strong>
        <div class="muted-note">${escapeHtml(stripForPreview(c.content, 160))}</div>
        ${tools.controls(c)}
      </div>`).join(''),
      footerHtml: '<button type="submit" value="cancel" class="btn-primary">完成</button>',
      onMount: (form, dlg) => tools.bind(form, () => { dlg.close(); updateDesktopRefVisibility(); }),
    });
  }

  function openCharQuickPreview(rawName) {
    const entry = store.state.entries[ui.activeEntryId];
    const q = String(rawName || '').trim();
    if (!entry?.bookId || !q) return;
    const chars = store.listEntries({ bookId: entry.bookId, kind: 'character' });
    const hit = chars.find((c) => {
      const clean = String(c.title || '').replace(/（.*）|\(.*\)/g, '');
      return clean.split(/[\/／、,，\s]+/).some((alias) => alias && (alias.includes(q) || q.includes(alias)));
    });
    if (!hit) { toast(`暂无「${q.slice(0, 8)}」对应人物卡`); return; }
    openModal({
      title: `人物卡 · ${hit.title}`,
      bodyHtml: `<div style="white-space:pre-wrap;line-height:1.7;font-size:0.9rem;color:var(--ink-2);">${escapeHtml(hit.content || '（暂无详情）')}</div>`,
      footerHtml: `<button type="button" class="btn-secondary" id="qcOpenCharBtn" style="margin-inline-end:auto;">打开编辑</button><button type="submit" value="cancel" class="btn-primary">关闭</button>`,
      onMount: (form, dlg) => {
        $('#qcOpenCharBtn', form)?.addEventListener('click', () => { dlg.close(); navigate('editor', { entryId: hit.id }); });
      },
    });
  }

  function renderAuthorNoteBar(entry) {
    const details = $('#authorNoteBox');
    const inp = $('#authorNoteInput');
    const cnt = $('#authorNoteCount');
    if (!details || !inp) return;
    const isCh = entry?.kind === 'chapter';
    details.hidden = !isCh;
    if (!isCh) return;
    inp.value = entry.authorNote || '';
    const w = countNovelWords(entry.authorNote || '');
    if (cnt) cnt.textContent = w > 0 ? `${w} 字` : '未填写';
    details.open = false;
  }

  function renderConflictBanner(entry) {
    const cb = $('#editorConflictBanner');
    if (entry.conflictOf) {
      const orig = store.state.entries[entry.conflictOf];
      const srcLbl = entry.conflictSourceLabel || '后提交设备';
      const origLbl = entry.conflictOrigLabel || '先入库设备';
      cb.hidden = false;
      cb.innerHTML = `<span>冲突副本（${escapeHtml(srcLbl)}）· 对应先入库版本（${escapeHtml(origLbl)}）</span>
        <span class="btn-row" style="margin:0;">
          ${orig && !orig.deletedAt ? `<button type="button" class="mini-btn" style="color:var(--accent);font-weight:600;" data-merge-conflict="${escapeHtml(entry.id)}">对比合并</button>` : ''}
          <button type="button" class="mini-btn" id="clearConflictMarkBtn">保留独立</button>
        </span>`;
      $('#clearConflictMarkBtn')?.addEventListener('click', () => {
        store.updateEntry(entry.id, { conflictOf: null });
        getSync()?.scheduleSync(300);
        cb.hidden = true;
        toast('已保留为独立章节');
      });
    } else cb.hidden = true;
  }

  function loadEditorEntry(entryId, { preserveReadingMode = false } = {}) {
    const entry = store.state.entries[entryId];
    if (!entry || entry.deletedAt || entry.purged) { navigate('shelf'); return; }
    ui.activeEntryId = entry.id;
    setEditorBaseline(entry);
    ui.activeBookId = entry.bookId || ui.activeBookId;
    ui.showBoundOutline = false;
    if (!preserveReadingMode) ui.readingMode = false;
    store.state.lastEntryId = entry.id;
    store.queuePersist('meta');

    const book = entry.bookId ? store.state.books[entry.bookId] : null;
    const crumbEl = $('#editorCrumb');
    if (crumbEl) crumbEl.textContent = book ? book.title.replace(/^示例\s*[·・]\s*/, '').slice(0, 8) : (entry.kind === 'idea' ? '断片' : '返回');
    $('#editorTitleInput').value = entry.title || '';
    $('#editorTextarea').value = entry.content || '';
    $('#editorStatusSelect').value = entry.status || 'draft';

    renderConflictBanner(entry);
    renderBoundOutlineStrip(entry);
    updateChapterNavStrip(entry);
    updateEditorClueBadge(entry);
    renderAuthorNoteBar(entry);
    const selBar = $('#selActionBar');
    if (selBar) selBar.hidden = true;

    const cachedUndo = ui.undoCache.get(entry.id);
    if (cachedUndo && cachedUndo.lastSnapText === (entry.content || '')) {
      restoreUndo(cachedUndo);
    } else {
      resetUndo(entry.content || '');
    }
    const initStats = analyzeChapterText(entry.content || '');
    ui.entryLoadWordCount = initStats.words;
    ui.entryLoadAt = Date.now();
    ui.lastMilestoneWords = initStats.words;
    ui.lastAutoSnapHash = `${entry.title}\n${entry.content}`;
    $('#findBar').hidden = true;
    invalidateFind();
    updateEditorWordCount(initStats);
    updateDesktopRefVisibility();
    renderReaderView();

    // Auto-jump & pixel-exact scroll to FIRST match when opened from global search (Doc #12)
    if (ui.pendingSearchJump && ui.pendingSearchJump.entryId === entry.id && ui.pendingSearchJump.query) {
      const q = ui.pendingSearchJump.query;
      ui.pendingSearchJump = null;
      setTimeout(() => {
        if (ui.view !== 'editor' || ui.activeEntryId !== entry.id) return;
        const fb = $('#findBar'), fi = $('#findInput');
        if (fb && fi) {
          fb.hidden = false;
          fi.value = q;
          runChapterFind();
          if (ui.findMatches.length) {
            jumpToFindMatch(0);
            toast(`已定位 ${ui.findMatches.length} 处「${q.slice(0, 12)}」`);
          }
        }
      }, 60);
    } else if (ui.pendingClueAnchor?.entryId === entry.id) {
      const { anchor } = ui.pendingClueAnchor;
      ui.pendingClueAnchor = null;
      const ta = $('#editorTextarea');
      const start = anchor ? ta.value.indexOf(anchor) : 0;
      if (start < 0) toast('已跳至埋设章节，原文片段已变化');
      const pos = Math.max(0, start);
      ta.setSelectionRange(pos, start >= 0 ? pos + anchor.length : pos);
      ta.scrollTop = Math.max(0, measureCaretTopPx(ta, pos) - ta.clientHeight * 0.36);
      if (start >= 0 && anchor) renderEditorBackdrop([[pos, pos + anchor.length]]);
    } else {
      restoreCursorPosition(entry);
    }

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

  function leaveEditor({ keepReadingMode = false } = {}) {
    if (hasLocalDraft()) { recordUndo($('#editorTextarea').value); commitEditorChange(); }
    saveCursorPosition();
    ui.editorBaseline = null;
    ui.isComposing = false;
    stopTtsRead();
    clearEditorBackdrop();
    if (ui.autoSnapTimer) { clearInterval(ui.autoSnapTimer); ui.autoSnapTimer = null; }
    const cur = store.state.entries[ui.activeEntryId];
    if (cur && !cur.deletedAt && !cur.purged) {
      if (ui.undoCache.has(cur.id)) ui.undoCache.delete(cur.id);
      ui.undoCache.set(cur.id, snapshotUndo());
      while (ui.undoCache.size > 5) {
        const oldest = ui.undoCache.keys().next().value;
        ui.undoCache.delete(oldest);
      }
      const curWords = countNovelWords(cur.content || '');
      if (ui.entryLoadWordCount - curWords >= 80) {
        store.saveSnapshot(cur, 'pre-leave');
      } else if (`${cur.title}\n${cur.content}` !== ui.lastAutoSnapHash && (cur.content || '').trim().length > 0) {
        store.saveSnapshot(cur, 'auto');
      }
    }
    if (!keepReadingMode) {
      ui.readingMode = false;
      $('#viewEditor')?.classList.remove('reading-mode');
    }
    store.flush();
    syncWidget();
    const sync = getSync();
    if (sync?.baseUrl && store.hasDirty()) sync.scheduleSync(200);
    // Debounced serialized SAF mirror (respects safAutoBackup toggle & avoids chapter-turn stutter!)
    sync?.scheduleSafMirror?.();
    // Single clean WebDAV auto-sync call (removed v1.6.0 duplicate block!)
    const wd = store.settings.webdavLocal;
    if (wd?.autoBackup && wd.url && wd.username && wd.password && globalThis.AndroidBridge?.webdavFetch) {
      sync?.runLocalWebdav('auto-sync', wd).then((r) => {
        if (r?.merged?.added || r?.merged?.merged) {
          ctx.renderCurrentView?.();
          renderSidebarTree();
          toast('已自动从云端拉取更新');
        }
      }).catch(() => {});
    }
  }

  function updateEditorWordCount(precomputed = null) {
    const txt = $('#editorTextarea')?.value || '';
    const stats = precomputed || analyzeChapterText(txt);
    const total = stats.words;
    const sessionDelta = total - (ui.entryLoadWordCount || 0);
    const elapsedMin = Math.max(0.5, (Date.now() - (ui.entryLoadAt || Date.now())) / 60000);
    const speedStr = (sessionDelta >= 40 && elapsedMin >= 0.5)
      ? ` · 约 ${Math.round((sessionDelta / elapsedMin) * 60)} 字/时`
      : '';
    $('#editorWordCount').textContent = `${total.toLocaleString('en-US')} 字`;
    $('#editorWordDelta').textContent = sessionDelta > 0 ? `(+${sessionDelta})` : '';
    $('#editorSubStats').textContent = `汉字 ${stats.han} · ${stats.paragraphs} 段${speedStr}`;
    $('#focusWordBadge').textContent = `${total}`;

    const flag = $('#editorTargetFlag');
    const entry = store.state.entries[ui.activeEntryId];
    const showTarget = store.settings.showChapterTarget !== false;
    if (flag && showTarget && entry?.kind === 'chapter' && total > 0) {
      const chCustom = Number(entry.targetWords || 0);
      const rawMin = chCustom > 0 ? chCustom : Math.max(100, Number(store.settings.chapterTargetMin || 2000));
      const rawMax = chCustom > 0 ? Math.round(chCustom * 1.4) : Math.max(rawMin, Number(store.settings.chapterTargetMax || 4000));
      flag.hidden = false;
      if (total < rawMin) { flag.textContent = `距 ${rawMin} 差 ${rawMin - total}`; flag.className = 'target-flag'; }
      else if (total > rawMax) { flag.textContent = `超 ${rawMax} (+${total - rawMax})`; flag.className = 'target-flag warn'; }
      else { flag.textContent = `已达标`; flag.className = 'target-flag'; }
    } else if (flag) flag.hidden = true;
  }

  function getOrderedBookEntries(bookId, kind = 'chapter') {
    if (!bookId) return [];
    return store.listEntries({ bookId, kind });
  }

  function updateChapterNavStrip(entry) {
    const strip = $('#chapterNavStrip');
    if (!strip) return;
    if (!entry?.bookId) { strip.hidden = true; return; }
    const list = getOrderedBookEntries(entry.bookId, entry.kind);
    if (list.length < 2) { strip.hidden = true; return; }
    const idx = list.findIndex((x) => x.id === entry.id);
    if (idx < 0) { strip.hidden = true; return; }
    strip.hidden = false;
    const noun = entry.kind === 'chapter' ? '章' : '篇';
    $('#edPrevChBtn').textContent = `‹ 上一${noun}`;
    $('#edNextChBtn').textContent = `下一${noun} ›`;
    $('#edPrevChBtn').disabled = idx <= 0;
    $('#edNextChBtn').disabled = idx >= list.length - 1;
    $('#edChPosLabel').textContent = `${idx + 1} / ${list.length}`;
  }

  function stepChapter(delta) {
    const entry = store.state.entries[ui.activeEntryId];
    if (!entry?.bookId) return;
    const list = getOrderedBookEntries(entry.bookId, entry.kind);
    const idx = list.findIndex((x) => x.id === entry.id);
    const target = list[idx + delta];
    if (!target) { toast(delta < 0 ? '已是第一篇' : '已是最后一篇'); return; }
    tap('light');
    const keepRead = ui.readingMode;
    leaveEditor({ keepReadingMode: keepRead });
    loadEditorEntry(target.id, { preserveReadingMode: keepRead });
    renderSidebarTree();
  }

  function updateSelectionActionBar() {
    const bar = $('#selActionBar'), ta = $('#editorTextarea');
    if (!bar || !ta || ui.view !== 'editor' || ui.isComposing || ui.focusMode || ui.readingMode) {
      if (bar) bar.hidden = true;
      return;
    }
    const s = ta.selectionStart ?? 0, e = ta.selectionEnd ?? 0;
    const ok = document.activeElement === ta && e > s && ta.value.slice(s, e).trim().length >= 2;
    bar.hidden = !ok;
  }

  function openQuickAnnoDialog(quoteText) {
    const entry = store.state.entries[ui.activeEntryId];
    if (!entry) return;
    openModal({
      title: '添加批注',
      bodyHtml: `<div class="anno-card" style="margin-bottom:0.6rem;"><div class="anno-quote">“${escapeHtml(stripForPreview(quoteText, 80))}”</div></div>
        <label for="qaNote" class="field-label" style="margin-top:0;">批注内容</label>
        <textarea id="qaNote" class="full-textarea" style="min-block-size:3lh;" placeholder="写下修改思路或备注…" autofocus required></textarea>`,
      onSubmit: (form) => {
        const note = $('#qaNote', form).value.trim();
        if (!note) return false;
        const list = Array.isArray(entry.annotations) ? [...entry.annotations] : [];
        list.unshift({ id: uid('an'), quote: quoteText.slice(0, 120), note, createdAt: Date.now() });
        store.updateEntry(entry.id, { annotations: list });
        getSync()?.scheduleSync(300);
        toast('已添加批注');
      },
    });
  }

  // Reusable hidden mirror div (avoids repeated DOM append/remove churn on long chapters!)
  function measureCaretTopPx(ta, overridePos = null) {
    const pos = overridePos !== null ? overridePos : (ta.selectionStart ?? ta.value.length);
    const cs = getComputedStyle(ta);
    if (!_mirrorDiv) {
      _mirrorDiv = document.createElement('div');
      _mirrorDiv.setAttribute('aria-hidden', 'true');
      document.body.append(_mirrorDiv);
    }
    _mirrorDiv.style.cssText = `position:fixed;top:-9999px;left:-9999px;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:break-word;word-break:break-word;box-sizing:border-box;width:${ta.clientWidth}px;font:${cs.font};letter-spacing:${cs.letterSpacing};padding:${cs.paddingTop} ${cs.paddingRight} 0 ${cs.paddingLeft};line-height:${cs.lineHeight};`;
    _mirrorDiv.textContent = ta.value.slice(0, pos);
    const marker = document.createElement('span');
    marker.textContent = '\u200b';
    _mirrorDiv.append(marker);
    return marker.offsetTop;
  }

  function applyParagraphFocusNow() {
    const vTop = $('#focusVeilTop'), vBot = $('#focusVeilBottom'), ta = $('#editorTextarea');
    if (!vTop || !vBot || !ta) return;
    if (!store.settings.paraFocus || ui.isComposing || ui.view !== 'editor' || ui.readingMode) {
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

  function applyParagraphFocus() {
    if (_paraFocusRaf) return;
    _paraFocusRaf = requestAnimationFrame(() => {
      _paraFocusRaf = 0;
      applyParagraphFocusNow();
    });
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
    const ignoreList = Array.isArray(store.settings.ignoreWords) ? store.settings.ignoreWords : [];
    const res = proofreadChapter(ta.value, { characters: chars, clues, ignoreWords: ignoreList });
    const typeLabel = { punct: '标点', repeat: '重字', grammar: '用字', typo: '错字', name: '人名', style: '文风' };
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
    const reappearedHtml = res.reappearedResolvedClues?.length
      ? `<p class="muted-note" style="margin-top:0.45rem;color:var(--warn);">已回收伏笔复现提醒：${res.reappearedResolvedClues.map((c) => `「${escapeHtml(c.title)}」`).join('、')}（请确认是否刻意呼应）</p>`
      : '';

    const bodyHtml = `
      <div class="stat-ledger" style="margin-top:0;">
        <div class="stat-cell"><span class="stat-k">检出提醒</span><span class="stat-v mono">${res.issues.length}</span></div>
        <div class="stat-cell"><span class="stat-k">出场人物</span><span class="stat-v mono">${res.mentionedChars.length}</span></div>
        <div class="stat-cell"><span class="stat-k">待回收伏笔</span><span class="stat-v mono">${res.unresolvedClues.length}</span></div>
      </div>
      ${res.issues.length
        ? `<div style="max-height:38dvh;overflow-y:auto;background:var(--surface);border-radius:12px;">
            ${res.issues.map((it, idx) => `<div class="issue-row">
              <div class="issue-head-row">
                <button type="button" style="text-align:start;flex:1;min-inline-size:0;" data-jump-issue="${idx}">
                  <div><span class="issue-tag ${it.type}">${typeLabel[it.type] || '提示'}</span><strong>${escapeHtml(it.label)}</strong> · <code>${escapeHtml(it.match.slice(0, 16))}</code></div>
                  <div class="muted-note" style="margin:0.12rem 0 0;font-size:0.78rem;">…${escapeHtml(it.context)}…</div>
                  ${it.hint ? `<div class="muted-note" style="margin:0.08rem 0 0;font-size:0.72rem;color:var(--ink-muted);">${escapeHtml(it.hint)}</div>` : ''}
                </button>
                ${it.replace !== null && it.replace !== undefined ? `<button type="button" class="issue-fix-btn" data-fix-issue="${idx}">${it.replace === '' ? '删除' : '修正'}</button>` : ''}
                ${it.type !== 'punct' ? `<button type="button" class="issue-ignore-btn" data-ignore-word="${escapeHtml(it.match)}">忽略</button>` : ''}
              </div>
            </div>`).join('')}
          </div>`
        : `<p class="muted-note" style="color:var(--ink);">本章未检出符号不配对、引号句号顺序、常见错字、的/地/得、代词偏密或三字人名错字。</p>`}
      ${res.frequentTics?.length ? `<div class="tic-strip">${res.frequentTics.map((t) => `<button type="button" class="tic-chip" data-ignore-word="${escapeHtml(t.word)}" title="点击加入忽略白名单">高频词「${escapeHtml(t.word)}」×${t.count} · 忽略</button>`).join('')}</div>` : ''}
      ${ignoreList.length ? `<div class="tic-strip" style="margin-top:0.5rem;align-items:center;">
        <span style="font-size:0.72rem;color:var(--ink-muted);">已忽略：</span>
        ${ignoreList.map((w) => `<span class="tic-chip" style="display:inline-flex;align-items:center;gap:0.25rem;"><span>${escapeHtml(w)}</span><button type="button" data-unignore-word="${escapeHtml(w)}" aria-label="移除 ${escapeHtml(w)}" style="color:var(--accent);padding:0 2px;">×</button></span>`).join('')}
        <button type="button" class="ghost-link" id="clearIgnoreWordsBtn" style="padding:0;font-size:0.72rem;">全部清空</button>
      </div>` : ''}
      ${charNote}
      ${clueSection}
      ${reappearedHtml}
      <p class="muted-note" style="margin-top:0.5rem;font-size:0.72rem;">注：本地规则校对支持符号配对、引号句末标点顺序、170+ 常见错词、的/地/得、同段代词密度与人名检测；语境类同音字（如在/再、他/她）需人工通读确认。</p>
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
          store.updateEntry(cid, { clueStatus: 'resolved', resolvedEntryId: ui.activeEntryId || '' });
          updateEditorClueBadge(entry);
          updateDesktopRefVisibility();
          getSync()?.scheduleSync(300);
          toast(`已回收伏笔：${clue.title}`);
          dlg.close();
          setTimeout(() => openProofreadModal(), 60);
        }));
        $$('[data-fix-issue]', form).forEach((btn) => btn.addEventListener('click', () => {
          const it = res.issues[Number(btn.dataset.fixIssue)];
          if (!it || it.replace === null || it.replace === undefined) return;
          if (ta.value.slice(it.index, it.index + it.length) !== it.match) { dlg.close(); toast('正文已变化，请重新校对'); return; }
          ta.setRangeText(it.replace, it.index, it.index + it.length, 'end');
          recordUndo(ta.value);
          commitEditorChange({ trackWords: false });
          toast(`已修正为：${it.replace.slice(0, 12)}`);
          dlg.close();
          setTimeout(() => openProofreadModal(), 60);
        }));
        $$('[data-ignore-word]', form).forEach((btn) => btn.addEventListener('click', () => {
          const w = String(btn.dataset.ignoreWord || '').trim();
          if (!w) return;
          const cur = Array.isArray(store.settings.ignoreWords) ? store.settings.ignoreWords : [];
          if (!cur.includes(w)) store.updateSettings({ ignoreWords: [...cur, w] });
          toast(`已忽略「${w.slice(0, 10)}」`);
          dlg.close();
          setTimeout(() => openProofreadModal(), 60);
        }));
        $$('[data-unignore-word]', form).forEach((btn) => btn.addEventListener('click', () => {
          const w = btn.dataset.unignoreWord;
          const cur = Array.isArray(store.settings.ignoreWords) ? store.settings.ignoreWords : [];
          store.updateSettings({ ignoreWords: cur.filter((x) => x !== w) });
          toast(`已移除忽略「${w.slice(0, 10)}」`);
          dlg.close();
          setTimeout(() => openProofreadModal(), 60);
        }));
        $('#clearIgnoreWordsBtn', form)?.addEventListener('click', () => {
          store.updateSettings({ ignoreWords: [] });
          toast('已清空忽略白名单');
          dlg.close();
          setTimeout(() => openProofreadModal(), 60);
        });
        $$('[data-jump-issue]', form).forEach((btn) => btn.addEventListener('click', () => {
          const it = res.issues[Number(btn.dataset.jumpIssue)];
          if (!it) return;
          dlg.close();
          renderEditorBackdrop([[it.index, it.index + it.length]]);
          ta.focus();
          ta.setSelectionRange(it.index, it.index + it.length);
          const top = measureCaretTopPx(ta, it.index);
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
    const base = ui.editorBaseline;
    if (!base || base.entryId !== ui.activeEntryId) return;
    let entry = store.state.entries[ui.activeEntryId];
    const title = $('#editorTitleInput').value;
    const content = $('#editorTextarea').value;
    invalidateFind();
    if (!hasLocalDraft()) return;
    const stats = analyzeChapterText(content);
    // A sibling window or an awaited pull may already have replaced the entity.
    // Never attach old DOM text to that entity's newer serverSeq.
    if (!entry || entry.purged || entry.deletedAt || (entry.content || '') !== base.content || (entry.title || '') !== base.title) {
      if (entry && !entry.deletedAt && !entry.purged && entry.content === content && entry.title === title) {
        setEditorBaseline(entry);
      } else {
        const live = entry && !entry.purged && !entry.deletedAt;
        const draft = store.createEntry({ title, content, kind: live ? entry.kind : 'idea',
          bookId: live ? entry.bookId : null, volumeId: live ? entry.volumeId : null });
        if (live) store.updateEntry(draft.id, { conflictOf: entry.id, conflictSourceLabel: '本机草稿' });
        ui.activeEntryId = store.state.lastEntryId = draft.id;
        store.queuePersist('meta');
        entry = draft;
        setEditorBaseline(draft);
        renderConflictBanner(draft);
        if (live) ctx.queueConflicts([draft.id]);
        else toast('原章节已删除，本机草稿已另存到断片', 6000);
      }
    } else {
      // Acknowledgement of the same text is safe even if it arrived mid-keystroke.
      const seq = entry.serverSeq ?? base.baseSeq;
      entry.baseSeq = seq;
      store.updateEntry(entry.id, { title, content }, { trackWords });
      setEditorBaseline(entry, seq);
    }
    scheduleCursorSave();
    ctx.updateSyncBadges();
    updateEditorWordCount(stats);
    if (trackWords && entry.kind === 'chapter' && store.settings.milestoneToast !== false) {
      const wc = stats.words;
      const prev = ui.lastMilestoneWords || 0;
      const chGoal = Number(entry.targetWords || store.settings.chapterTargetMin || 2000);
      const marks = Array.from(new Set([1000, 2000, 3000, 4000, 5000, chGoal])).sort((a, b) => a - b);
      const hit = marks.find((m) => prev < m && wc >= m);
      if (hit) {
        tap('light');
        toast(`已满 ${hit.toLocaleString('en-US')} 字`);
      }
      ui.lastMilestoneWords = wc;
    }
    getSync()?.scheduleSync(1100);
  }

  function insertIntoEditor(openStr, closeStr = '') {
    const ta = $('#editorTextarea'); if (!ta) return;
    const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? ta.value.length;
    const selected = ta.value.slice(start, end);
    // Smart dialogue flow: if cursor is right before matching closing quote and nothing selected, jump OVER closing quote!
    if (closeStr && !selected && ta.value[start] === closeStr) {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(start + closeStr.length, start + closeStr.length);
      return;
    }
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

  // Smart jump-out of closing quote + newline + auto-indent (mobile dialogue writing superpower!)
  function jumpOutAndNewline() {
    const ta = $('#editorTextarea'); if (!ta) return;
    let pos = ta.selectionEnd ?? ta.value.length;
    while (pos < ta.value.length && CLOSE_QUOTE_CHARS.has(ta.value[pos])) pos++;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
    insertIntoEditor(store.settings.autoIndent ? '\n　　' : '\n');
  }

  // Paired empty symbol backspace (deletes both “ and ” when pressing Backspace inside “|”)
  function handlePairedBackspace(e) {
    const ta = $('#editorTextarea');
    if (!ta || ui.isComposing) return false;
    const s = ta.selectionStart ?? 0, en = ta.selectionEnd ?? 0;
    if (s !== en || s <= 0 || s >= ta.value.length) return false;
    const prevCh = ta.value[s - 1];
    const nextCh = ta.value[s];
    if (PAIRED_DELETE_MAP[prevCh] === nextCh) {
      e.preventDefault();
      ta.setRangeText('', s - 1, s + 1, 'start');
      recordUndo(ta.value);
      commitEditorChange({ trackWords: true });
      return true;
    }
    return false;
  }

  function entryVersion(entry) {
    return { id: entry.id, rev: entry.rev || 1, serverSeq: entry.serverSeq || 0, content: entry.content || '', title: entry.title || '' };
  }

  function matchesVersion(entry, version) {
    return entry && !entry.deletedAt && !entry.purged && entry.id === version.id &&
      (entry.rev || 1) === version.rev && (entry.serverSeq || 0) === version.serverSeq &&
      (entry.content || '') === version.content && (entry.title || '') === version.title;
  }

  async function saveCheckedSnapshot(cur, reason) {
    const snap = await store.saveSnapshot(cur, reason).catch(() => null);
    if (!snap) toast('快照保存失败，请检查存储空间');
    return snap;
  }

  function stillEditing(version) {
    return ui.unlocked && ui.view === 'editor' && ui.activeEntryId === version.id &&
      matchesVersion(store.state.entries[version.id], version) &&
      $('#editorTextarea').value === version.content && $('#editorTitleInput').value === version.title;
  }

  async function protectChapter(cur, reason = 'auto') {
    const version = entryVersion(cur);
    if (stillEditing(version)) {
      if (!await saveCheckedSnapshot(cur, reason)) return false;
      if (stillEditing(version)) return true;
    }
    toast('章节已变化，请确认后重试');
    return false;
  }

  async function applyEditorAction(action) {
    const ta = $('#editorTextarea'), entry = store.state.entries[ui.activeEntryId];
    if (!entry) return;
    switch (action) {
      case 'jump-newline': tap('light'); jumpOutAndNewline(); break;
      case 'read-mode': toggleReadingMode(); break;
      case 'theme': ctx.toggleDayNight(); break;
      case 'reference': openRefDrawer(); break;
      case 'indent': tap('light'); insertIntoEditor('　　'); break;
      case 'undo': tap('light'); performUndo(); break;
      case 'redo': tap('light'); performRedo(); break;
      case 'focus':
        tap('light');
        ui.focusMode = !ui.focusMode;
        $('#app').classList.toggle('focus-mode', ui.focusMode);
        $('#focusExitFab').hidden = !ui.focusMode;
        $('#punctBar').hidden = ui.focusMode || ui.readingMode || !store.settings.showPunctBar;
        updateDesktopRefVisibility();
        syncSidebarExpandBtn();
        if (ui.focusMode) toast('已进入专注模式（ESC 或右下退出）');
        break;
      case 'para-focus': {
        const next = !store.settings.paraFocus;
        store.updateSettings({ paraFocus: next });
        applyParagraphFocus();
        toast(next ? '已开启段落聚焦' : '已关闭段落聚焦');
        break;
      }
      case 'ch-meta': openChapterMetaDialog(entry.id); break;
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
            const m = Number(b.dataset.setTimer); ctx.startFocusTimer(m); dlg.close();
            toast(m ? `${m} 分钟拼字开始` : '已停止计时');
          })),
        });
        break;
      case 'proofread': tap('light'); openProofreadModal(); break;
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
        if (!await protectChapter(entry)) return;
        tap('light'); ta.value = formatted; recordUndo(formatted);
        commitEditorChange({ trackWords: false }); toast('已排版（缩进 / 引号 / 去空行）'); break;
      }
      case 'find': {
        const bar = $('#findBar'); bar.hidden = !bar.hidden;
        if (!bar.hidden) { $('#findInput').focus(); runChapterFind(); }
        else clearEditorBackdrop();
        break;
      }
      case 'book-find':
        if (entry.bookId) openBookFindReplaceModal(entry.bookId); else toast('请先转入某部作品');
        break;
      case 'snapshots': openSnapshotsDialog(entry.id); break;
      case 'save-snap':
        tap('strong');
        if (await saveCheckedSnapshot(entry, 'manual')) toast('已存快照');
        break;
      case 'split': {
        if (!entry.bookId) { toast('请先将断片转入作品'); return; }
        const pos = ta.selectionStart ?? Math.floor(ta.value.length / 2);
        if (pos < 5 || pos >= ta.value.length - 5) { toast('请先把光标放到要拆分的正文中间位置'); return; }
        const head = ta.value.slice(0, pos).trimEnd();
        const tail = ta.value.slice(pos).trimStart();
        if (!await protectChapter(entry)) return;
        store.updateEntry(entry.id, { content: head });
        const siblings = store.listEntries({ bookId: entry.bookId, volumeId: entry.volumeId, kind: entry.kind });
        const idx = siblings.findIndex((x) => x.id === entry.id);
        const nextCh = store.createEntry({ bookId: entry.bookId, volumeId: entry.volumeId, title: `${entry.title || '章节'}（下）`, content: tail, kind: entry.kind, status: 'wip', order: idx + 1 }, { trackWords: false });
        const updatedSiblings = [...siblings.slice(0, idx + 1), nextCh, ...siblings.slice(idx + 1)];
        store.applySiblingOrder(updatedSiblings);
        ta.value = head; resetUndo(head); invalidateFind(); updateEditorWordCount();
        setEditorBaseline(store.state.entries[entry.id], ui.editorBaseline.baseSeq);
        updateChapterNavStrip(entry);
        ctx.updateSyncBadges();
        getSync()?.scheduleSync(300);
        toast('已拆分为两章，可从目录打开下篇');
        break;
      }
      case 'merge-next': {
        if (!entry.bookId) return;
        const sibs = store.listEntries({ bookId: entry.bookId, volumeId: entry.volumeId, kind: entry.kind });
        const idx = sibs.findIndex((x) => x.id === entry.id);
        const next = sibs[idx + 1];
        if (idx < 0 || !next) { toast('当前已是本卷最后一章'); return; }
        const nxtId = next.id, curSnap = entryVersion(entry), nextSnap = entryVersion(next);
        if (!await confirmModal('与下一章合并', `将《${next.title || '下一章'}》的正文追加到本章末尾，并将下一章移入回收站。确定合并吗？`, '合并')) return;
        const verifyPair = () => {
          const cur = store.state.entries[ui.activeEntryId], nxt = store.state.entries[nxtId];
          if (stillEditing(curSnap) && matchesVersion(nxt, nextSnap)) {
            const list = store.listEntries({ bookId: cur.bookId, volumeId: cur.volumeId, kind: cur.kind });
            const pos = list.findIndex((e) => e.id === cur.id);
            if (pos >= 0 && list[pos + 1]?.id === nxtId) return { cur, nxt };
          }
          toast('章节内容或顺序已变化，请重新确认合并');
          return null;
        };
        let pair = verifyPair();
        if (!pair || !await saveCheckedSnapshot(pair.cur, 'restore')) return;
        pair = verifyPair();
        if (!pair || !await saveCheckedSnapshot(pair.nxt, 'restore')) return;
        pair = verifyPair();
        if (!pair) return;
        ta.value = `${pair.cur.content.trimEnd()}\n\n${pair.nxt.content || ''}`;
        recordUndo(ta.value); commitEditorChange({ trackWords: false });
        store.softDeleteEntry(nxtId);
        updateChapterNavStrip(pair.cur);
        getSync()?.scheduleSync(300); toast('已合并两章');
        break;
      }
      case 'names': openNameGeneratorModal(); break;
      case 'copy': copyText(`${entry.title ? `${entry.title}\n\n` : ''}${entry.content || ''}`).then((ok) => toast(ok ? '已复制' : '复制失败')); break;
      case 'copy-platform': {
        const plat = store.settings.exportPlatform || 'general';
        const body = formatForPlatform(entry.content || '', plat);
        const label = PLATFORM_PRESETS[plat]?.label || '通用排版';
        copyText(body).then((ok) => toast(ok ? `已按「${label}」复制纯净正文` : '复制失败'));
        break;
      }
      case 'export-txt': downloadTextFile(`${(entry.title || '无题').replace(/[\\/:*?"<>|]/g, '_')}.txt`, `${entry.title || ''}\n\n${entry.content || ''}`); toast('已导出 .TXT'); break;
      case 'beam': store.addBeam(`${entry.title ? `【${entry.title}】\n` : ''}${entry.content || ''}`.slice(0, 6000)); getSync()?.scheduleSync(200); toast('已发送快传'); break;
      case 'move': openMoveEntryDialog(entry.id); break;
      case 'appearance': openAppearanceDialog(); break;
      case 'new-next': if (entry.bookId) createAndOpenEntry(entry.bookId, entry.volumeId, entry.kind); else toast('请先将断片转入作品'); break;
      case 'delete':
        confirmModal('移入回收站', `确定将《${entry.title || '无题'}》移入回收站吗？`, '删除', true).then((ok) => {
          if (!ok) return;
          store.softDeleteEntry(entry.id); getSync()?.scheduleSync(300); toast('已移入回收站');
          if (entry.bookId) navigate('book', { bookId: entry.bookId, bookTab: entry.kind === 'idea' ? 'chapter' : entry.kind });
          else navigate('ideas');
        });
        break;
    }
  }

  function openRefDrawer() {
    if (isDesktop()) { ui.refOpenDesktop = !ui.refOpenDesktop; updateDesktopRefVisibility(); }
    else { renderRefPanelContent($('#refSheetContent')); safeShowModal($('#refSheetDialog')); }
  }

  function renderRefPanelContent(container) {
    const entry = store.state.entries[ui.activeEntryId];
    const bookId = entry?.bookId || ui.activeBookId;
    const tabs = [['outline', '细纲'], ['character', '人物'], ['world', '伏笔'], ['compare', '对照'], ['anno', '批注'], ['names', '起名'], ['neighbors', '章节']];
    let body = '';
    const clues = ui.refTab === 'world' && entry?.bookId ? clueTools(entry) : null;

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
      const list = store.listEntries({ bookId, kind: ui.refTab })
        .filter((c) => !clues || !ui.overdueCluesOnly || clues.span(c) > 10);
      body = `<div class="btn-row" style="margin:0 0 0.65rem;"><button type="button" class="btn-primary" id="refQuickAddBtn">+ 新建${KIND_LABELS[ui.refTab]}卡</button>
        ${clues ? `<button type="button" class="mini-btn ${ui.overdueCluesOnly ? 'active' : ''}" aria-pressed="${!!ui.overdueCluesOnly}" id="overdueCluesBtn">超 10 章未回收</button>` : ''}</div>
        ${list.map((c) => {
          const isBound = ui.refTab === 'outline' && entry?.boundOutlineId === c.id;
          return `<details class="details-box" open>
            <summary><span>${isBound ? '● ' : ''}${escapeHtml(c.title || '无题')}</span></summary>
            ${clues ? clues.controls(c) : ''}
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
      getSync()?.scheduleSync(300); toast('已添加批注'); renderRefPanelContent(container);
    });
    $$('[data-del-anno]', container).forEach((b) => b.addEventListener('click', () => {
      if (!entry) return;
      store.updateEntry(entry.id, { annotations: (entry.annotations || []).filter((x) => x.id !== b.dataset.delAnno) });
      getSync()?.scheduleSync(300); renderRefPanelContent(container);
    }));
    $$('[data-bind-outline]', container).forEach((b) => b.addEventListener('click', () => {
      if (!entry) return;
      const target = entry.boundOutlineId === b.dataset.bindOutline ? '' : b.dataset.bindOutline;
      store.updateEntry(entry.id, { boundOutlineId: target });
      getSync()?.scheduleSync(300); renderBoundOutlineStrip(entry); renderRefPanelContent(container);
      toast(target ? '已钉选本章细纲' : '已取消钉选');
    }));
    clues?.bind(container, () => renderRefPanelContent(container));
    $('#overdueCluesBtn', container)?.addEventListener('click', () => {
      ui.overdueCluesOnly = !ui.overdueCluesOnly;
      renderRefPanelContent(container);
    });
    $('#refQuickAddBtn', container)?.addEventListener('click', () => {
      const kind = ui.refTab;
      const ta = $('#editorTextarea');
      const selectedText = ta.value.slice(ta.selectionStart, ta.selectionEnd).trim();
      openModal({
        title: `新建${KIND_LABELS[kind]}卡`,
        bodyHtml: `<label for="qcT" class="field-label">标题 / 姓名</label><input id="qcT" type="text" class="full-input" autofocus /><label for="qcB" class="field-label">备注</label><textarea id="qcB" class="full-textarea"></textarea>${kind === 'world' ? `<label for="qcClue" class="field-label">伏笔章节（可选）</label><input id="qcClue" type="text" class="full-input" placeholder="如：第3章埋 / 第12章收" />` : ''}`,
        onSubmit: (form) => {
          const t = $('#qcT', form).value.trim(), c = $('#qcB', form).value.trim(); if (!t && !c) return false;
          const vol = store.listVolumes(bookId, kind)[0] || store.createVolume({ bookId, title: `${KIND_LABELS[kind]}库`, kind });
          const planted = kind === 'world' && entry?.kind === 'chapter';
          store.createEntry({ bookId, volumeId: vol.id, title: t || `新${KIND_LABELS[kind]}`, content: c, kind, status: 'wip',
            clueStatus: kind === 'world' ? 'planted' : '',
            clueChapter: $('#qcClue', form)?.value.trim() || (planted ? entry.title : ''),
            plantedEntryId: planted ? entry.id : '', clueAnchor: planted ? selectedText.slice(0, 40) : null,
          }, { trackWords: false });
          updateEditorClueBadge(entry);
          getSync()?.scheduleSync(300); renderRefPanelContent(container);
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

  function runChapterFind() {
    const q = $('#findInput').value, text = $('#editorTextarea').value;
    ui.findMatches = []; ui.findIndex = 0;
    if (q) {
      // Lowercasing the entire text can expand characters and shift later UTF-16 offsets.
      const literal = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const needle = q.toLowerCase();
      for (const match of text.matchAll(new RegExp(literal, 'giu'))) {
        if (match[0].toLowerCase() === needle) ui.findMatches.push([match.index, match.index + match[0].length]);
      }
    }
    $('#findCount').textContent = ui.findMatches.length ? `1/${ui.findMatches.length}` : '0/0';
    if (!$('#findBar')?.hidden && ui.findMatches.length) renderEditorBackdrop(ui.findMatches.slice(0, 200));
    else clearEditorBackdrop();
  }

  // Pixel-exact find match jump using measureCaretTopPx (eliminates 46vh padding skew!)
  function jumpToFindMatch(delta = 0) {
    if (!ui.findMatches.length) return;
    ui.findIndex = (ui.findIndex + delta + ui.findMatches.length) % ui.findMatches.length;
    const [start, end] = ui.findMatches[ui.findIndex], ta = $('#editorTextarea');
    ta.focus();
    ta.setSelectionRange(start, end);
    const exactTop = measureCaretTopPx(ta, start);
    ta.scrollTop = Math.max(0, exactTop - ta.clientHeight * 0.36);
    const bd = $('#editorBackdrop');
    if (bd) bd.scrollTop = ta.scrollTop;
    $('#findCount').textContent = `${ui.findIndex + 1}/${ui.findMatches.length}`;
  }

  async function openSnapshotsDialog(entryId) {
    const dlg = $('#snapshotsDialog'), box = $('#snapshotsContent');
    $('#snapshotsTitle').textContent = '历史版本';
    box.innerHTML = `<p class="muted-note mono">LOADING…</p>`;
    safeShowModal(dlg);
    const curEntry = store.state.entries[entryId];
    const [localSnaps, serverSnaps] = await Promise.all([store.listSnapshots(entryId), getSync()?.fetchServerSnapshots(entryId) || []]);
    if (!dlg.open || dlg.dataset.conflictOpen || ui.activeEntryId !== entryId) return;
    const seen = new Set();
    const merged = [...localSnaps, ...serverSnaps]
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .filter((s) => {
        const k = `${s.title || ''}\u0000${s.content || ''}`;
        if (seen.has(k)) return false; seen.add(k); return true;
      });
    if (!merged.length) { box.innerHTML = `<div class="empty-box">${EMPTY_SVG}暂无快照。</div>`; return; }
    const rLabel = { auto: 'AUTO', manual: '手动', 'pre-sync': '同步前', 'pre-leave': '防误删', restore: '恢复前' };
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
      if (!await protectChapter(cur, 'restore') || !dlg.open || dlg.dataset.conflictOpen) return;
      store.updateEntry(entryId, { title: snap.title ?? cur.title, content: snap.content || '' });
      dlg.close();
      if (ui.view === 'editor' && ui.activeEntryId === entryId) {
        refreshActiveEntry();
        ctx.updateSyncBadges();
      }
      getSync()?.scheduleSync(300); toast('已恢复快照');
    }));
  }

  function formatConflictTime(ts) {
    if (!ts) return '未知时间';
    const d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return '未知时间';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  }

  function openConflictMergeDialog(copyId) {
    const dlg = $('#snapshotsDialog'), box = $('#snapshotsContent');
    if (dlg.dataset.conflictOpen || dlg.open || !ui.unlocked) return;
    const copy = store.state.entries[copyId];
    const orig = copy?.conflictOf ? store.state.entries[copy.conflictOf] : null;
    if (!copy || !orig || copy.deletedAt || copy.purged || orig.deletedAt || orig.purged) {
      toast('原版本已不存在');
      setTimeout(ctx.drainConflictQueue, 0);
      return;
    }
    const origSnap = entryVersion(orig), copySnap = entryVersion(copy);
    let applied = false, reload = false, saving = false, closed = false;
    const currentPair = () => {
      if (closed || !dlg.open || !ui.unlocked || !dlg.dataset.conflictOpen) return null;
      const liveOrig = store.state.entries[origSnap.id], liveCopy = store.state.entries[copySnap.id];
      if (matchesVersion(liveOrig, origSnap) && matchesVersion(liveCopy, copySnap) && liveCopy.conflictOf === liveOrig.id) {
        return { liveOrig, liveCopy };
      }
      reload = true;
      toast('检测到另一端刚刚更新了正文，已重新加载最新差异');
      dlg.close();
      return null;
    };

    const selfId = String(store.settings.deviceId || '');
    const origDevId = String(copy.conflictOrigDeviceId || orig.deviceId || '');
    const copyDevId = String(copy.conflictSourceDeviceId || copy.deviceId || '');
    const origLabel = String(copy.conflictOrigLabel || orig.deviceLabel || (origDevId === selfId ? (store.settings.deviceName || '本机') : '先入库设备'));
    const copyLabel = String(copy.conflictSourceLabel || copy.deviceLabel || (copyDevId === selfId ? (store.settings.deviceName || '本机') : '后提交设备'));
    const origRole = origDevId && selfId && origDevId === selfId ? '本机' : '另一端';
    const copyRole = copyDevId && selfId && copyDevId === selfId ? '本机' : '另一端';
    const origTs = Number(copy.conflictOrigUpdatedAt || orig.updatedAt || 0);
    const copyTs = Number(copy.conflictSourceUpdatedAt || copy.updatedAt || 0);
    const origWords = Number(copy.conflictOrigWordCount ?? orig.wordCount ?? countNovelWords(orig.content));
    const copyWords = Number(copy.conflictSourceWordCount ?? copy.wordCount ?? countNovelWords(copy.content));
    const newerSide = (origTs && copyTs) ? (copyTs > origTs ? 'b' : (origTs > copyTs ? 'a' : '')) : '';

    const hunks = buildDiffHunks(orig.content || '', copy.content || '');
    // Default to whichever side is newer (or 'a' if equal) instead of blindly defaulting to 'new'
    const defaultChoice = newerSide === 'b' ? 'new' : 'old';
    for (const h of hunks) {
      if (h.type === 'change') h.choice = defaultChoice;
    }

    $('#snapshotsTitle').textContent = ui.conflictQueue.length > 1 ? `同步版本冲突合并（剩余 ${ui.conflictQueue.length}）` : '同步版本冲突合并';
    dlg.dataset.conflictOpen = '1';
    const onClose = () => {
      closed = true;
      delete dlg.dataset.conflictOpen;
      $('#snapshotsTitle').textContent = '历史版本';
      if (applied || (!reload && ui.unlocked)) {
        ui.conflictQueue = ui.conflictQueue.filter((id) => id !== copyId);
        if (applied) ui.deferredConflictIds.delete(copyId);
        else ui.deferredConflictIds.add(copyId);
      }
      setTimeout(ctx.drainConflictQueue, 0);
    };
    dlg.addEventListener('close', onClose, { once: true });

    const renderHunks = () => {
      const savedScroll = box.scrollTop;
      const changeHunks = hunks.filter((h) => h.type === 'change');
      const cntA = changeHunks.filter((h) => h.choice === 'old').length;
      const cntB = changeHunks.filter((h) => h.choice === 'new').length;
      const cntBoth = changeHunks.filter((h) => h.choice === 'both').length;
      const allA = changeHunks.length > 0 && cntA === changeHunks.length;
      const allB = changeHunks.length > 0 && cntB === changeHunks.length;
      const allBoth = changeHunks.length > 0 && cntBoth === changeHunks.length;

      box.innerHTML = `
        <div class="conflict-meta-grid">
          <div class="conflict-card is-a">
            <div class="conflict-card-head">
              <span class="diff-ver-tag is-a">A</span>
              <span>${escapeHtml(origLabel)}</span>
              <span class="muted-note" style="margin:0;font-size:0.7rem;">(${origRole})</span>
              ${newerSide === 'a' ? `<span class="conflict-newer-pill">较新</span>` : ''}
            </div>
            <div class="conflict-card-meta">先入库 · ${formatConflictTime(origTs)} · ${origWords} 字</div>
            <div class="conflict-card-meta" style="color:var(--ink-2);">${escapeHtml(orig.title || '无标题')}</div>
          </div>
          <div class="conflict-card is-b">
            <div class="conflict-card-head">
              <span class="diff-ver-tag is-b">B</span>
              <span>${escapeHtml(copyLabel)}</span>
              <span class="muted-note" style="margin:0;font-size:0.7rem;">(${copyRole})</span>
              ${newerSide === 'b' ? `<span class="conflict-newer-pill">较新</span>` : ''}
            </div>
            <div class="conflict-card-meta">后提交 · ${formatConflictTime(copyTs)} · ${copyWords} 字</div>
            <div class="conflict-card-meta" style="color:var(--ink-2);">${escapeHtml(String(copy.title || '无标题').replace(/\s*\[冲突副本[^\]]*\]$/, ''))}</div>
          </div>
        </div>
        <div class="conflict-batch-row" role="group" aria-label="批量选择版本">
          <button type="button" class="mini-btn ${allA ? 'active' : ''}" id="conflictPickAllA">全部采用 A（${escapeHtml(origLabel.slice(0, 8))}）</button>
          <button type="button" class="mini-btn ${allB ? 'active' : ''}" id="conflictPickAllB">全部采用 B（${escapeHtml(copyLabel.slice(0, 8))}）</button>
          <button type="button" class="mini-btn ${allBoth ? 'active' : ''}" id="conflictPickAllBoth">全部保留两份</button>
          <span class="muted-note" style="margin:0 0 0 auto;font-size:0.72rem;">共 ${changeHunks.length} 处差异（A:${cntA} / B:${cntB} / 双留:${cntBoth}）</span>
        </div>
        ${changeHunks.length === 0 ? `<p class="muted-note">两份版本正文完全一致，仅标题或状态不同，可直接点击下方按钮完成归并。</p>` : ''}
        ${hunks.map((h, i) => h.type === 'same'
          ? `<div class="diff-line" style="color:var(--ink-muted);padding:0.2rem 0.4rem;">${escapeHtml(h.lines.join('\n').slice(0, 120))}${h.lines.join('\n').length > 120 ? '…' : ''}</div>`
          : `<div class="diff-hunk">
              <div class="diff-hunk-head">
                <span class="mono" style="font-size:0.72rem;">差异段 #${i + 1}</span>
                <span class="btn-row" style="margin:0;">
                  <button type="button" class="mini-btn ${h.choice === 'old' ? 'active' : ''}" data-hc="${i}" data-v="old">用 A</button>
                  <button type="button" class="mini-btn ${h.choice === 'new' ? 'active' : ''}" data-hc="${i}" data-v="new">用 B</button>
                  <button type="button" class="mini-btn ${h.choice === 'both' ? 'active' : ''}" data-hc="${i}" data-v="both">都保留</button>
                </span>
              </div>
              ${h.oldLines.length ? `<div class="diff-line ver-a"><span class="diff-ver-tag is-a">A</span>${escapeHtml(h.oldLines.join('\n'))}</div>` : ''}
              ${h.newLines.length ? `<div class="diff-line ver-b"><span class="diff-ver-tag is-b">B</span>${escapeHtml(h.newLines.join('\n'))}</div>` : ''}
            </div>`
        ).join('')}
        <div class="btn-row" style="justify-content:flex-end;margin-top:1rem;">
          <button type="button" class="btn-secondary" id="conflictLaterBtn">暂不合并（保留两篇）</button>
          <button type="button" class="btn-primary" id="applyConflictMergeBtn">${ui.conflictQueue.length > 1 ? '应用并处理下一篇' : '应用选择并归并'}</button>
        </div>`;
      box.scrollTop = savedScroll;

      const setAll = (choice) => {
        if (saving) return;
        for (const h of hunks) if (h.type === 'change') h.choice = choice;
        renderHunks();
      };
      $('#conflictPickAllA', box)?.addEventListener('click', () => setAll('old'));
      $('#conflictPickAllB', box)?.addEventListener('click', () => setAll('new'));
      $('#conflictPickAllBoth', box)?.addEventListener('click', () => setAll('both'));
      $('#conflictLaterBtn', box)?.addEventListener('click', () => {
        dlg.close();
      });

      $$('[data-hc]', box).forEach((b) => b.addEventListener('click', () => {
        if (saving) return;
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
        if (saving) return;
        saving = true;
        const applyBtn = $('#applyConflictMergeBtn', box);
        applyBtn.disabled = true;
        try {
          let pair = currentPair();
          if (!pair) return;
          const savedOrig = await saveCheckedSnapshot(pair.liveOrig, 'restore');
          pair = currentPair();
          if (!pair || !savedOrig) return;
          const savedCopy = await saveCheckedSnapshot(pair.liveCopy, 'restore');
          pair = currentPair();
          if (!pair || !savedCopy) return;
          const { liveOrig, liveCopy } = pair;
          store.updateEntry(liveOrig.id, { content: mergedLines.join('\n') });
          store.softDeleteEntry(liveCopy.id);
          applied = true;
          dlg.close();
          if (ui.activeEntryId === liveCopy.id || ui.conflictQueue.length <= 1) {
            navigate('editor', { entryId: liveOrig.id });
          } else ctx.renderCurrentView();
          renderSidebarTree();
          if (!(await store.flush()).ok) return;
          getSync()?.scheduleSync(300);
          toast('已合并冲突并保留两份历史快照');
        } finally {
          saving = false;
          applyBtn.disabled = false;
        }
      });
    };
    renderHunks();
    if (!safeShowModal(dlg)) {
      dlg.removeEventListener('close', onClose);
      delete dlg.dataset.conflictOpen;
    }
  }

  return {
    saveCursorPosition, scheduleCursorSave, hasLocalDraft, invalidateFind, beforeApplyRemoteEntry, refreshActiveEntry, saveCheckedSnapshot, acceptProgrammaticEdit,
    renderPunctToolbar, renderBoundOutlineStrip, updateEditorClueBadge, renderReaderView,
    toggleReadingMode, openClueQuickPreview, openCharQuickPreview, loadEditorEntry, leaveEditor,
    updateEditorWordCount, stepChapter, updateSelectionActionBar, openQuickAnnoDialog,
    applyParagraphFocus, clearEditorBackdrop, stopTtsRead, startTtsRead, openProofreadModal,
    applyTypewriterScroll, commitEditorChange, insertIntoEditor, handlePairedBackspace,
    applyEditorAction, openRefDrawer, renderRefPanelContent, runChapterFind, jumpToFindMatch,
    openSnapshotsDialog, openConflictMergeDialog,
  };
}
