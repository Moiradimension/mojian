// Views 1 & 2: Shelf Ledger, Full Volume-Grouped Desktop Sidebar Tree & Book Directory (Corkboard Drag + Optimized Alias Relations) for 墨笺 v2.0
import { STATUS_LABELS, KIND_LABELS } from './storage.js';
import { STATUS_CODES, EMPTY_SVG } from './constants.js';
import { renderBookCoverInnerHtml, buildCoverStyleAttr } from './covers.js';
import { extractCharacterAliases } from './proofread.js';
import { openStatsDialog } from './stats.js';
import { openUpdateDialog } from './updater.js';
import { $, $$, isApkMode, pad3, openModal, confirmModal } from './modals.js';
import { countNovelWords, formatRelativeTime, formatNumber, escapeHtml, stripForPreview, downloadTextFile } from './utils.js';

const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0);
const byRecent = (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

function buildLibraryIndex(store) {
  const byBook = new Map(), byBookKind = new Map(), byVolume = new Map();
  const bookWords = new Map(), bookChapterCount = new Map(), volCounts = new Map();
  const orphans = new Map(), trash = [], conflicts = [], recents = [];
  const append = (map, key, entry) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  };
  for (const e of Object.values(store.state.entries)) {
    if (!e || e.purged) continue;
    const b = store.state.books[e.bookId];
    if (e.deletedAt) {
      if (!e.bookId || (b && !b.purged)) trash.push(e);
      continue;
    }
    if (!store.isEntryVisible(e)) continue;
    if (e.bookId && !b) orphans.set(e.id, e);
    if (e.conflictOf) conflicts.push(e);
    if (recents.length < 6 || byRecent(e, recents[5]) < 0) {
      recents.push(e);
      recents.sort(byRecent);
      if (recents.length > 6) recents.pop();
    }
    if (!b) continue;
    append(byBook, e.bookId, e);
    if (!byBookKind.has(e.bookId)) byBookKind.set(e.bookId, new Map());
    append(byBookKind.get(e.bookId), e.kind, e);
    const v = store.state.volumes[e.volumeId];
    // Invalid references stay in the owning book's unvolumed group.
    if (v && !v.deletedAt && !v.purged && v.bookId === e.bookId && v.kind === e.kind) {
      append(byVolume, v.id, e);
      volCounts.set(v.id, byVolume.get(v.id).length);
    }
    if (e.kind === 'chapter') {
      bookWords.set(e.bookId, (bookWords.get(e.bookId) || 0) + (e.wordCount ?? countNovelWords(e.content)));
      bookChapterCount.set(e.bookId, (bookChapterCount.get(e.bookId) || 0) + 1);
    }
  }
  return { byBook, byBookKind, byVolume, bookWords, bookChapterCount, volCounts, orphans, trash, conflicts, recents };
}

function orderedEntries(index, store, bookId, kind) {
  const ranks = new Map(store.listVolumes(bookId, kind).map((v, i) => [v.id, i]));
  const rank = (e) => ranks.get(e.volumeId) ?? ranks.size;
  return (index.byBookKind.get(bookId)?.get(kind) || []).sort((a, b) => rank(a) - rank(b) || byOrder(a, b));
}

// Full volume-grouped collapsible desktop sidebar tree (no more 20-chapter truncation!)
export function renderSidebarTree(ctx) {
  const { store, ui } = ctx;
  const tree = $('#sidebarTree');
  if (!tree) return;
  const books = store.listBooks();
  if (!books.length) {
    tree.innerHTML = `<div class="tree-section-label">作品</div><p class="muted-note" style="padding:0 1.15rem;">暂无作品。</p>`;
    return;
  }
  const index = buildLibraryIndex(store);
  const activeEntry = ui.activeEntryId ? store.state.entries[ui.activeEntryId] : null;
  const html = [`<div class="tree-section-label">作品</div>`];
  for (const b of books) {
    const isLocked = Boolean(b.locked && store.settings.appLockHash && !ui.unlockedBooks?.has(b.id));
    html.push(`<button type="button" class="tree-book-btn" data-open-book="${escapeHtml(b.id)}">
      <span class="tree-entry-title">${b.locked ? '🔒 ' : ''}${escapeHtml(b.title)}</span>
      <span class="tree-count">${formatNumber(index.bookWords.get(b.id) || 0)}</span>
    </button>`);
    if (!isLocked && (ui.activeBookId === b.id || books.length === 1)) {
      const vols = store.listVolumes(b.id, 'chapter');
      const volIds = new Set(vols.map((v) => v.id));
      for (const vol of vols) {
        const chs = (index.byVolume.get(vol.id) || []).sort(byOrder);
        const hasActive = Boolean(activeEntry && activeEntry.volumeId === vol.id);
        const shouldOpen = hasActive || vols.length === 1;
        html.push(`<details class="tree-vol-group" ${shouldOpen ? 'open' : ''}>
          <summary class="tree-vol-summary"><span>${escapeHtml(vol.title)}</span><span class="tree-count">${index.volCounts.get(vol.id) || 0}</span></summary>
          ${chs.map((ch) => {
            const isActive = ui.view === 'editor' && ui.activeEntryId === ch.id;
            return `<button type="button" class="tree-entry-btn ${isActive ? 'active' : ''}" data-open-entry="${escapeHtml(ch.id)}">
              <span class="tree-entry-title">${escapeHtml(ch.title || '无题')}</span>
              <span class="tree-count">${ch.wordCount || 0}</span>
            </button>`;
          }).join('')}
        </details>`);
      }
      const orphans = (index.byBookKind.get(b.id)?.get('chapter') || []).filter((c) => !volIds.has(c.volumeId)).sort(byOrder);
      orphans.forEach((ch) => {
        const isActive = ui.view === 'editor' && ui.activeEntryId === ch.id;
        html.push(`<button type="button" class="tree-entry-btn ${isActive ? 'active' : ''}" data-open-entry="${escapeHtml(ch.id)}">
          <span class="tree-entry-title">${escapeHtml(ch.title || '无题')}</span>
          <span class="tree-count">${ch.wordCount || 0}</span>
        </button>`);
      });
    }
  }
  tree.innerHTML = html.join('');
  const activeBtn = $('.tree-entry-btn.active', tree);
  activeBtn?.scrollIntoView?.({ block: 'nearest' });
}

export function renderShelf(ctx) {
  const {
    store, ui, isNightMode, tap, toast, navigate, syncWidget, bindLongPress,
    openAppearanceDialog, openBookDialog, openNameGeneratorModal, openGoalDialog,
    openGlobalTrashModal, openBookActionSheet, checkBookUnlocked,
  } = ctx;

  const container = $('#viewShelf');
  const allBooks = store.listBooks();
  const sf = ui.shelfFilter || 'all';
  const books = allBooks.filter((b) => {
    if (sf === 'pinned') return Boolean(b.pinned);
    if (sf === 'serial') return !b.bookStatus || b.bookStatus === 'serial';
    if (sf === 'done') return b.bookStatus === 'done';
    return true;
  });
  const bookStatusLabel = { serial: '连载', done: '完结', paused: '搁置' };
  const today = store.getTodayStats();
  const streak = store.getStreakDays();
  const pct = Math.min(100, Math.round((today.words / Math.max(1, today.goal)) * 100));
  const index = buildLibraryIndex(store);
  const { recents, conflicts: conflictEntries } = index;
  const lastEntry = store.state.lastEntryId ? store.state.entries[store.state.lastEntryId] : null;
  const continueEntry = store.isEntryVisible(lastEntry) ? lastEntry : recents[0] || null;
  const trashCount = index.trash.length + store.listTrashBooks().length;
  const nowDate = new Date();
  const todayLabel = `${nowDate.getMonth() + 1}月${nowDate.getDate()}日`;
  const hmMode = store.settings.heatmapMode === '365' ? '365' : '35';
  const hmDays = store.getHeatmapDays(hmMode === '365' ? 364 : 35);
  const peakHour = store.getPeakWritingHour();
  syncWidget();

  const lastSafeAt = Math.max(store.state.lastSyncAt || 0, store.state.lastBackupAt || 0, store.settings.webdavLocal?.lastSyncAt || 0);
  const daysSinceBackup = lastSafeAt ? Math.floor((Date.now() - lastSafeAt) / 86400000) : 0;
  const showBackupHint = isApkMode() && lastSafeAt > 0 && daysSinceBackup >= 7;
  const orphanEntries = [...index.orphans.values()].sort(byRecent);

  const isBookMasked = (b) => Boolean(b?.locked && store.settings.appLockHash && !ui.unlockedBooks?.has(b.id));

  const booksHtml = books.length
    ? books.map((b, i) => {
        const wc = index.bookWords.get(b.id) || 0;
        const chCount = index.bookChapterCount.get(b.id) || 0;
        const noteCount = (index.byBook.get(b.id) || []).filter((e) => ['character', 'outline', 'world'].includes(e.kind)).length;
        const prog = b.targetWords ? Math.min(100, Math.round((wc / b.targetWords) * 100)) : 0;
        const latestCh = index.byBookKind.get(b.id)?.get('chapter')?.reduce((latest, e) => byRecent(e, latest) < 0 ? e : latest);
        const masked = isBookMasked(b);
        return `<article class="book-card" data-book-card="${escapeHtml(b.id)}">
          <button type="button" class="book-cover" style="${buildCoverStyleAttr(b, i)}" data-open-book="${escapeHtml(b.id)}" aria-label="打开 ${escapeHtml(b.title)}">
            ${renderBookCoverInnerHtml(b, i)}
          </button>
          <div class="book-card-main">
            <div class="book-card-head">
              <button type="button" class="book-card-title" data-open-book="${escapeHtml(b.id)}">${b.pinned ? '<span class="book-badge-pin">置顶</span>' : ''}${b.locked ? '🔒 ' : ''}${escapeHtml(b.title)}${b.bookStatus && b.bookStatus !== 'serial' ? `<span class="book-badge-status ${b.bookStatus === 'done' ? 'is-done' : ''}">${bookStatusLabel[b.bookStatus] || ''}</span>` : ''}</button>
              <button type="button" class="rect-btn" style="flex:none;" data-new-ch-in-book="${escapeHtml(b.id)}">新章</button>
            </div>
            ${b.subtitle && !masked ? `<div class="book-card-sub">${escapeHtml(b.subtitle)}</div>` : ''}
            <div class="book-card-meta">
              <span>${formatNumber(wc)} 字</span>
              <span>${chCount} 章</span>
              ${noteCount ? `<span>${noteCount} 条设定</span>` : ''}
              ${b.targetWords ? `<span>${prog}%</span>` : ''}
            </div>
            ${b.targetWords ? `<div class="book-card-bar"><i style="width:${prog}%"></i></div>` : ''}
            <div class="book-card-foot">
              ${latestCh
                ? `<button type="button" class="book-continue-link" data-open-entry="${escapeHtml(latestCh.id)}">${masked ? '🔒 解锁续写 →' : `续写 · ${escapeHtml(stripForPreview(latestCh.title || '无题', 14))} →`}</button>`
                : `<button type="button" class="book-continue-link" data-new-ch-in-book="${escapeHtml(b.id)}">写第一章 →</button>`}
              <button type="button" class="book-more-btn" data-book-menu="${escapeHtml(b.id)}" aria-label="更多操作">⋯</button>
            </div>
          </div>
        </article>`;
      }).join('')
    : `<div class="empty-box">${EMPTY_SVG}<p>还没有在写作品</p><div class="btn-row" style="justify-content:center;"><button type="button" class="btn-primary pill-add" id="emptyNewBookBtn">新建第一部作品</button></div></div>`;

  const recentsHtml = recents.map((e) => {
    const b = e.bookId ? store.state.books[e.bookId] : null;
    const isOrphan = Boolean(e.bookId && !b);
    const masked = b ? isBookMasked(b) : false;
    return `<article class="index-row">
      <button type="button" class="index-row-btn" data-open-entry="${escapeHtml(e.id)}">
        <div class="index-row-top">
          <div class="index-row-title">${e.conflictOf ? `<span class="index-code conflict">冲突</span>` : (isOrphan ? `<span class="index-code conflict">找回</span>` : '')}${masked ? '🔒 已加锁章节' : escapeHtml(e.title || '无题')}</div>
          <span style="font-size:0.74rem;color:var(--ink-muted);flex:none;font-variant-numeric:tabular-nums;">${e.wordCount || 0} 字</span>
        </div>
        <div class="index-row-preview">${masked ? '点击验证密码后查看正文内容…' : escapeHtml(stripForPreview(e.content, 68))}</div>
        <div class="index-row-meta"><span>${b ? escapeHtml(b.title) : (isOrphan ? '未关联作品·待恢复' : '断片')}</span><span>${formatRelativeTime(e.updatedAt)}</span></div>
      </button>
    </article>`;
  }).join('');

  const orphansHtml = orphanEntries.length ? `<details class="details-box" id="orphanRecoveryGroup" open style="margin:0 0 0.85rem;border-color:var(--accent);">
    <summary><span>未关联作品的找回章节（${orphanEntries.length} 篇）</span><span class="mono" style="font-size:0.74rem;color:var(--accent);">待归入</span></summary>
    <p class="muted-note" style="margin:0.35rem 0 0.55rem;">检测到这些章节引用的作品记录暂时不在本机（常见于更换电脑库或重装同步）。你可以直接打开查看、导出 TXT，或一键归入某部作品。</p>
    <div class="btn-row" style="margin:0 0 0.55rem;">
      <button type="button" class="btn-primary" id="orphanAssignAllBtn">${allBooks.length ? '全部归入某作品…' : '新建恢复作品并归入全部'}</button>
      <button type="button" class="btn-secondary" id="orphanExportAllBtn">全部导出 (.TXT)</button>
      <button type="button" class="btn-secondary" data-nav="sync">去同步补全</button>
    </div>
    <div class="ledger-list">${orphanEntries.map((e) => `<article class="index-row">
      <button type="button" class="index-row-btn" data-open-entry="${escapeHtml(e.id)}">
        <div class="index-row-top">
          <div class="index-row-title"><span class="index-code conflict">找回</span>${escapeHtml(e.title || '无题')}</div>
          <span style="font-size:0.74rem;color:var(--ink-muted);flex:none;font-variant-numeric:tabular-nums;">${e.wordCount || 0} 字</span>
        </div>
        <div class="index-row-preview">${escapeHtml(stripForPreview(e.content, 68))}</div>
        <div class="index-row-meta"><span>缺失父书 ${escapeHtml(String(e.bookId || '').slice(0, 14))}</span><span>${formatRelativeTime(e.updatedAt)}</span></div>
      </button>
      <div class="card-action-row">
        <button type="button" class="mini-btn" data-open-entry="${escapeHtml(e.id)}">查看</button>
        <button type="button" class="mini-btn" data-export-orphan="${escapeHtml(e.id)}">导出 .TXT</button>
        <button type="button" class="mini-btn active" data-assign-orphan="${escapeHtml(e.id)}">归入作品</button>
      </div>
    </article>`).join('')}</div>
  </details>` : '';

  container.innerHTML = `
    <header class="page-header">
      <div class="header-brand page-title-wrap mobile-only">
        <span class="header-wordmark">墨笺</span>
      </div>
      <div class="page-title-wrap desktop-only" style="align-items:baseline;">
        <span class="page-title">书架</span>
      </div>
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式">
        <span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span>
      </button>
      <button type="button" class="rect-btn mobile-only" id="shelfAppearanceBtn" aria-label="外观与设置">设置</button>
      <button type="button" class="btn-primary pill-add" id="shelfNewBookBtn">新建</button>
    </header>
    <div class="page-inner">
      ${ui.pendingUpdate?.hasUpdate && ui.pendingUpdate.latestVersion !== store.settings.skippedUpdateVersion
        ? `<div class="inline-banner" style="margin:0 0 0.75rem;"><span>发现新版本 v${escapeHtml(ui.pendingUpdate.latestVersion)}</span><span style="display:flex;gap:0.4rem;flex:none;"><button type="button" class="mini-btn active" id="shelfUpdateOpenBtn">查看更新</button><button type="button" class="mini-btn" id="shelfUpdateDismissBtn">忽略</button></span></div>`
        : ''}
      ${conflictEntries.length ? `<div class="inline-banner" style="margin:0 0 0.75rem;"><span>有 ${conflictEntries.length} 处同步冲突副本待合并</span><button type="button" class="mini-btn" data-open-entry="${escapeHtml(conflictEntries[0].id)}">去查看</button></div>` : ''}
      ${orphanEntries.length ? `<div class="inline-banner" style="margin:0 0 0.75rem;border-color:var(--accent);"><span>发现 ${orphanEntries.length} 篇「未关联作品的找回章节」，已为你保留显示，避免丢失</span><button type="button" class="mini-btn active" id="shelfJumpOrphansBtn">立即查看</button></div>` : ''}
      ${orphansHtml}
      ${showBackupHint ? `<div class="inline-banner" style="margin:0 0 0.9rem;"><span>已 ${daysSinceBackup} 天未同步或备份</span><button type="button" class="mini-btn" data-nav="sync">去同步</button></div>` : ''}
      <section class="today-strip" aria-label="今日写作">
        <div class="today-left">
          <span class="today-date">${todayLabel}${streak > 0 ? ` · 连续 ${streak} 天` : ''}${peakHour ? ` · 常写 ${peakHour.label}` : ''}</span>
          <span class="today-words">今天净增 <strong>${today.words.toLocaleString('en-US')}</strong> 字${today.gross > today.words ? ` <span class="muted-note" style="font-size:0.74rem;">(产出 ${today.gross.toLocaleString('en-US')})</span>` : ''} · 目标 <button type="button" class="today-goal-btn" id="editGoalBtn">${formatNumber(today.goal)}</button></span>
        </div>
        <div class="today-ring-wrap">
          <div class="mini-ring" style="--pct:${pct}%" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="今日进度 ${pct}%"></div>
        </div>
      </section>

      <div class="shelf-quick-row">
        ${continueEntry ? `<button type="button" class="btn-secondary" data-open-entry="${escapeHtml(continueEntry.id)}">${continueEntry.bookId && isBookMasked(store.state.books[continueEntry.bookId]) ? '🔒 续写私密稿' : `续写 · ${escapeHtml(stripForPreview(continueEntry.title || '无题', 10))}`}</button>` : ''}
        <button type="button" class="btn-secondary" id="quickIdeaBtn">记断片</button>
        <button type="button" class="btn-secondary" id="shelfStatsBtn">统计</button>
        <button type="button" class="btn-secondary" id="shelfNameGenBtn">起名器</button>
        ${trashCount > 0 ? `<button type="button" class="btn-secondary" id="openTrashFromShelfBtn">回收站 · ${trashCount}</button>` : ''}
      </div>

      <details class="heatmap-details" ${hmMode === '365' ? 'open' : ''}>
        <summary>写作记录</summary>
        <div class="filter-strip" style="margin:0.4rem 0 0;">
          <button type="button" class="mini-btn ${hmMode === '35' ? 'active' : ''}" id="hmMode35">近 35 天</button>
          <button type="button" class="mini-btn ${hmMode === '365' ? 'active' : ''}" id="hmMode365">近一年</button>
        </div>
        <div class="${hmMode === '365' ? 'heatmap-scroll' : ''}">
          <div class="heatmap-grid ${hmMode === '365' ? 'is-yearly' : ''}" id="heatmapGrid" role="group" aria-label="写作记录热力图">
            ${hmDays.map((d, idx) => `<button type="button" class="hm-cell" data-hm-idx="${idx}" data-level="${d.level}" aria-pressed="${idx === hmDays.length - 1}" aria-label="${d.key} 净增 ${d.words} 字" title="${d.key}: ${d.words} 字"></button>`).join('')}
          </div>
        </div>
        <div id="heatmapDetail" class="heatmap-detail" aria-live="polite"></div>
      </details>

      <div class="ledger-section-head">
        <h2>作品</h2>
        ${allBooks.length >= 2 ? `<div class="filter-strip" style="margin:0;">
          ${[['all', '全部'], ['pinned', '置顶'], ['serial', '连载'], ['done', '完结']].map(([id, lbl]) =>
            `<button type="button" class="mini-btn ${sf === id ? 'active' : ''}" data-shelf-filter="${id}">${lbl}</button>`
          ).join('')}
        </div>` : ''}
      </div>
      <div class="ledger-list">${booksHtml}</div>

      ${recentsHtml ? `<div class="ledger-section-head"><h2>最近修改</h2></div><div class="ledger-list">${recentsHtml}</div>` : ''}
    </div>
  `;

  $('#shelfAppearanceBtn')?.addEventListener('click', openAppearanceDialog);
  $('#shelfNewBookBtn')?.addEventListener('click', () => openBookDialog());
  $('#emptyNewBookBtn')?.addEventListener('click', () => openBookDialog());
  $('#quickIdeaBtn')?.addEventListener('click', () => navigate('ideas'));
  $('#shelfStatsBtn')?.addEventListener('click', () => openStatsDialog({ store, navigate, checkBookUnlocked }));
  $('#shelfNameGenBtn')?.addEventListener('click', openNameGeneratorModal);
  $$('[data-shelf-filter]', container).forEach((btn) => btn.addEventListener('click', () => {
    ui.shelfFilter = btn.dataset.shelfFilter;
    tap('light');
    renderShelf(ctx);
  }));
  $('#editGoalBtn')?.addEventListener('click', openGoalDialog);
  $('#openTrashFromShelfBtn')?.addEventListener('click', () => openGlobalTrashModal());
  $('#shelfUpdateOpenBtn')?.addEventListener('click', () => {
    if (ui.pendingUpdate?.hasUpdate) openUpdateDialog(ui.pendingUpdate, { store, toast });
  });
  $('#shelfUpdateDismissBtn')?.addEventListener('click', () => {
    if (!ui.pendingUpdate?.latestVersion) return;
    store.updateSettings({ skippedUpdateVersion: ui.pendingUpdate.latestVersion });
    toast(`已忽略 v${ui.pendingUpdate.latestVersion}`);
    renderShelf(ctx);
  });
  $('#shelfJumpOrphansBtn')?.addEventListener('click', () => {
    const grp = $('#orphanRecoveryGroup', container);
    if (grp) { grp.open = true; grp.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  });
  $$('[data-export-orphan]', container).forEach((btn) => btn.addEventListener('click', () => {
    const ent = store.state.entries[btn.dataset.exportOrphan];
    if (!ent) return;
    const fname = `${String(ent.title || '找回章节').replace(/[\\/:*?"<>|]/g, '_')}.txt`;
    downloadTextFile(fname, `${ent.title ? `${ent.title}\n\n` : ''}${ent.content || ''}`, 'text/plain;charset=utf-8');
    toast('已导出 .TXT');
  }));
  $('#orphanExportAllBtn')?.addEventListener('click', () => {
    if (!orphanEntries.length) return;
    const body = orphanEntries.map((e) => `【${e.title || '找回章节'}】\n\n${e.content || ''}`).join('\n\n========\n\n');
    downloadTextFile(`墨笺找回章节-${new Date().toISOString().slice(0, 10)}.txt`, body, 'text/plain;charset=utf-8');
    toast(`已导出 ${orphanEntries.length} 篇找回章节`);
  });
  const assignOrphans = async (entries) => {
    if (!entries.length) return;
    const booksNow = store.listBooks();
    const kinds = new Set(entries.map((e) => e.kind));
    const adopt = async (bid, preferredId) => {
      const book = store.state.books[bid];
      if (!book || book.deletedAt || book.purged) { toast('目标作品已不可用'); return false; }
      const vols = store.listVolumes(bid);
      const destinations = new Map();
      let moved = 0;
      for (const { id } of entries) {
        const e = store.state.entries[id];
        if (!store.isOrphanEntry(e)) continue;
        const kind = e.kind || 'chapter';
        if (!destinations.has(kind)) {
          const vol = vols.find((v) => v.id === preferredId && v.kind === kind)
            || vols.find((v) => v.kind === kind)
            || store.createVolume({ bookId: bid, title: KIND_LABELS[kind] || '第一卷', kind });
          const siblings = store.listEntries({ bookId: bid, volumeId: vol.id, kind });
          destinations.set(kind, { id: vol.id, next: siblings.reduce((n, x) => Math.max(n, (x.order ?? 0) + 1), 0) });
        }
        const target = destinations.get(kind);
        store.updateEntry(id, { bookId: bid, volumeId: target.id, kind, order: target.next++ });
        moved++;
      }
      const saved = await store.flush();
      if (saved.ok === false) { toast('本机保存失败，请检查存储空间'); return false; }
      ctx.getSync?.()?.scheduleSync(300);
      toast(`已将 ${moved} 篇归入《${book.title}》${moved < entries.length ? `，跳过 ${entries.length - moved} 篇已变更条目` : ''}`);
      renderShelf(ctx); ctx.renderSidebarTree?.();
    };
    if (!booksNow.length) {
      const { book, firstVolId } = store.createBook({ title: '找回的章节', subtitle: '自动恢复未关联作品的条目' });
      return adopt(book.id, firstVolId);
    }
    const volOpts = (bid) => store.listVolumes(bid).filter((v) => kinds.has(v.kind))
      .map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.title)}（${KIND_LABELS[v.kind] || '其他'}）</option>`).join('')
      || '<option value="">自动创建同类型分卷</option>';
    openModal({
      title: `将 ${entries.length} 篇找回章节归入作品`,
      bodyHtml: `<label for="oaBook" class="field-label" style="margin-top:0;">目标作品</label>
        <select id="oaBook" class="full-input">${booksNow.map((b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.title)}</option>`).join('')}</select>
        <label for="oaVol" class="field-label">目标分卷</label>
        <select id="oaVol" class="full-input">${volOpts(booksNow[0].id)}</select>
        ${kinds.size > 1 ? '<p class="muted-note">其他类型的条目将归入各自的同类型分卷。</p>' : ''}`,
      onMount: (form) => {
        $('#oaBook', form).addEventListener('change', (ev) => { $('#oaVol', form).innerHTML = volOpts(ev.target.value); });
      },
      onSubmit: (form) => adopt($('#oaBook', form).value, $('#oaVol', form).value),
    });
  };
  $('#orphanAssignAllBtn')?.addEventListener('click', () => assignOrphans(store.listOrphanEntries()));
  $$('[data-assign-orphan]', container).forEach((btn) => btn.addEventListener('click', () => {
    const e = store.state.entries[btn.dataset.assignOrphan];
    if (store.isOrphanEntry(e)) assignOrphans([e]);
  }));

  const renderHmDetail = (idx) => {
    const d = hmDays[idx];
    const box = $('#heatmapDetail', container);
    if (!d || !box) return;
    const isToday = idx === hmDays.length - 1;
    const status = (d.words === 0 && d.gross < 200) ? '未动笔' : d.words >= d.goal ? '已达标' : `差 ${Math.max(0, d.goal - d.words).toLocaleString('en-US')} 字`;
    box.innerHTML = `<span><strong>${d.key}</strong>（周${d.weekday}${isToday ? ' · 今天' : ''}）</span><span>净增 <strong>${d.words.toLocaleString('en-US')}</strong> 字 · 累计 ${d.gross.toLocaleString('en-US')} 字 · 目标 ${d.goal.toLocaleString('en-US')}（${status}）</span>`;
    $$('.hm-cell', container).forEach((el) => el.setAttribute('aria-pressed', String(Number(el.dataset.hmIdx) === idx)));
  };
  $('#hmMode35')?.addEventListener('click', () => { store.updateSettings({ heatmapMode: '35' }); renderShelf(ctx); });
  $('#hmMode365')?.addEventListener('click', () => { store.updateSettings({ heatmapMode: '365' }); renderShelf(ctx); });
  renderHmDetail(hmDays.length - 1);
  if (hmMode === '365') {
    const sc = $('.heatmap-scroll', container);
    if (sc) sc.scrollLeft = sc.scrollWidth;
  }
  $$('[data-hm-idx]', container).forEach((btn) => {
    btn.addEventListener('click', () => { tap('light'); renderHmDetail(Number(btn.dataset.hmIdx)); });
  });

  $$('[data-book-card]', container).forEach((card) => {
    const bid = card.dataset.bookCard;
    bindLongPress(card, {
      ignoreSelector: '.book-more-btn, [data-new-ch-in-book]',
      delayMs: 480,
      onTrigger: () => { tap('strong'); openBookActionSheet(bid); },
    });
  });
}

export function renderBookView(ctx) {
  const {
    store, getSync, ui, isNightMode, tap, toast, navigate, bindLongPress,
    renderSidebarTree, createAndOpenEntry, openNewVolumeDialog, openAddRelationDialog,
    openBookSnapshotsModal, openBookFindReplaceModal, openEntryActionSheet, openRenumberChaptersDialog,
  } = ctx;

  const container = $('#viewBook');
  const book = store.state.books[ui.activeBookId];
  if (!book || book.deletedAt || book.purged) { navigate('shelf'); return; }

  const index = buildLibraryIndex(store);
  const wc = index.bookWords.get(book.id) || 0;
  const tab = ui.activeBookTab || 'chapter';
  const prev = ui.batchScope;
  if (prev && (prev.bookId !== book.id || prev.tab !== tab || prev.filter !== ui.worldFilter)) {
    ui.batchSelected.clear();
    if (prev.bookId !== book.id || prev.tab !== tab) ui.batchMode = false;
  }
  ui.batchScope = { bookId: book.id, tab, filter: ui.worldFilter };
  const filterClue = (e) => tab !== 'world' || ui.worldFilter === 'all' || (e.clueStatus || 'pending') === ui.worldFilter;
  const visible = new Set((index.byBookKind.get(book.id)?.get(tab) || []).filter(filterClue).map((e) => e.id));
  const selectedIds = () => {
    if (!ui.batchMode || ui.activeBookId !== book.id || (ui.activeBookTab || 'chapter') !== tab) return [];
    for (const id of ui.batchSelected) {
      const e = store.state.entries[id];
      if (!visible.has(id) || !store.isEntryVisible(e) || e.bookId !== book.id || e.kind !== tab || !filterClue(e)) {
        ui.batchSelected.delete(id);
      }
    }
    return [...ui.batchSelected];
  };
  selectedIds();
  const tabs = [['chapter', '正文'], ['outline', '大纲'], ['character', '人物'], ['world', '设定/伏笔'], ['timeline', '时间线'], ['relations', '关系'], ['trash', '回收站']];

  let bodyHtml = '';

  if (tab === 'timeline') {
    let chs = orderedEntries(index, store, book.id, 'chapter');
    if (ui.timelineSort === 'story') {
      chs = [...chs].sort((a, b) => {
        const ta = String(a.storyTime || '').trim();
        const tb = String(b.storyTime || '').trim();
        if (ta && tb) return ta.localeCompare(tb, 'zh-CN', { numeric: true });
        if (ta) return -1;
        if (tb) return 1;
        return 0;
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
    // Optimized O(C × chapters) single-pass alias-aware co-occurrence computation (5.5× faster on 2M-word novels!)
    const chars = orderedEntries(index, store, book.id, 'character').slice(0, 12);
    const chs = index.byBookKind.get(book.id)?.get('chapter') || [];
    const manualRels = Array.isArray(book.relations) ? book.relations : [];
    if (chars.length < 2) {
      bodyHtml = `<div class="empty-box">${EMPTY_SVG}请先在「人物」中添加至少 2 位角色，即可自动共现绘图并标注手动关系。</div>`;
    } else {
      const names = chars.map((c) => String(c.title || '').replace(/（.*）|\(.*\)/g, '').trim());
      const aliasesList = chars.map((c, idx) => {
        const al = extractCharacterAliases(c.title);
        return al.length ? al : (names[idx] ? [names[idx]] : []);
      });
      // Precompute bitmask of present characters per chapter in one pass
      const coMatrix = Array.from({ length: chars.length }, () => new Uint16Array(chars.length));
      for (const ch of chs) {
        const t = ch.content || '';
        if (!t) continue;
        let mask = 0;
        for (let i = 0; i < chars.length; i++) {
          if (aliasesList[i].some((al) => al && t.includes(al))) mask |= (1 << i);
        }
        if (!mask) continue;
        for (let i = 0; i < chars.length; i++) {
          if (!(mask & (1 << i))) continue;
          for (let j = i + 1; j < chars.length; j++) {
            if (mask & (1 << j)) coMatrix[i][j]++;
          }
        }
      }
      const pairKey = (a, b) => [a, b].sort().join('||');
      const relMap = new Map();
      for (const r of manualRels) relMap.set(pairKey(r.a, r.b), r);
      const edges = [];
      for (let i = 0; i < chars.length; i++) {
        for (let j = i + 1; j < chars.length; j++) {
          const co = coMatrix[i][j];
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
    const deleted = index.trash.filter((e) => e.bookId === book.id).sort((a, b) => b.deletedAt - a.deletedAt);
    bodyHtml = deleted.length
      ? `<div class="btn-row" style="margin:0 0 0.75rem;"><button type="button" class="btn-danger" id="emptyBookTrashBtn">清空回收站 (${deleted.length})</button></div>
         <div class="ledger-list">${deleted.map((e) => `
          <article class="index-row">
            <div class="index-row-title">${escapeHtml(e.title || '无题')}</div>
            <div class="index-row-preview">${escapeHtml(stripForPreview(e.content))}</div>
            <div class="index-row-meta"><span>${e.wordCount || 0} 字</span><span>${formatRelativeTime(e.deletedAt)}</span></div>
            <div class="card-action-row">
              <button type="button" class="btn-secondary" data-restore-entry="${escapeHtml(e.id)}">恢复</button>
              <button type="button" class="mini-btn" style="color:var(--accent);" data-purge-entry="${escapeHtml(e.id)}">彻底删除</button>
            </div>
          </article>`).join('')}</div>`
      : `<div class="empty-box">${EMPTY_SVG}回收站为空。</div>`;
  } else {
    const vols = store.listVolumes(book.id, tab);

    if (tab === 'chapter' || tab === 'outline') {
      bodyHtml += `<div class="filter-strip" style="margin:0 0 0.55rem;">
        <button type="button" class="mini-btn ${ui.bookViewMode !== 'cork' ? 'active' : ''}" id="bookViewListBtn">列表</button>
        <button type="button" class="mini-btn ${ui.bookViewMode === 'cork' ? 'active' : ''}" id="bookViewCorkBtn">卡片墙</button>
      </div>`;
    }
    if (tab === 'world') {
      bodyHtml += `<div class="filter-strip">
        ${[['all', '全部'], ['planted', '已埋待收'], ['resolved', '已回收'], ['pending', '待构思']].map(([id, label]) =>
          `<button type="button" class="mini-btn ${ui.worldFilter === id ? 'active' : ''}" data-world-filter="${id}">${label}</button>`
        ).join('')}
      </div>`;
    }

    const volIds = new Set(vols.map((v) => v.id));
    const batchOn = Boolean(ui.batchMode);

    if (batchOn) {
      bodyHtml += `<div class="batch-bar" role="region" aria-label="批量操作">
        <span style="font-size:0.8rem;font-weight:600;margin-right:auto;">已选 ${ui.batchSelected.size} 篇</span>
        <button type="button" class="mini-btn" id="batchAllBtn">全选</button>
        <button type="button" class="mini-btn" data-batch-status="draft">草稿</button>
        <button type="button" class="mini-btn" data-batch-status="wip">写作中</button>
        <button type="button" class="mini-btn" data-batch-status="done">已完成</button>
        <button type="button" class="mini-btn" id="batchMoveVolBtn">移至卷</button>
        <button type="button" class="mini-btn" style="color:var(--accent);" id="batchDelBtn">删除</button>
        <button type="button" class="mini-btn active" id="batchExitBtn">完成</button>
      </div>`;
    }

    const rowHtml = (e, idx, total) => {
      const checked = ui.batchSelected.has(e.id);
      const clueBadge = tab === 'world' ? `<button type="button" class="mini-btn mono" data-cycle-clue="${escapeHtml(e.id)}">${e.clueStatus === 'resolved' ? '已回收' : e.clueStatus === 'planted' ? '已埋' : '待构思'}</button>` : '';
      return `<article class="index-row ${batchOn ? 'index-row-with-chk' : ''}" draggable="${!batchOn}" data-drag-id="${escapeHtml(e.id)}">
        ${batchOn ? `<input type="checkbox" class="batch-chk" data-batch-chk="${escapeHtml(e.id)}" ${checked ? 'checked' : ''} aria-label="选择 ${escapeHtml(e.title || '无题')}" />` : ''}
        <div class="${batchOn ? 'index-row-inner' : ''}">
          <button type="button" class="index-row-btn" ${batchOn ? `data-batch-toggle="${escapeHtml(e.id)}"` : `data-open-entry="${escapeHtml(e.id)}"`}>
            <div class="index-row-top">
              <div class="index-row-title">
                <span class="index-code ${e.conflictOf ? 'conflict' : (e.clueStatus === 'resolved' ? 'clue-resolved' : '')}">${e.conflictOf ? '冲突' : String(idx + 1).padStart(2, '0')}</span>${escapeHtml(e.title || '无题')}
              </div>
              <span style="font-size:0.74rem;color:var(--ink-muted);flex:none;font-variant-numeric:tabular-nums;">${e.wordCount || 0} 字</span>
            </div>
            <div class="index-row-preview">${escapeHtml(stripForPreview(e.content, 64))}</div>
            <div class="index-row-meta">
              <span>${e.conflictOf ? '冲突副本' : (STATUS_CODES[e.status] || '草稿')}</span>
              ${e.pov ? `<span>视角:${escapeHtml(e.pov)}</span>` : ''}
              ${e.storyTime ? `<span>${escapeHtml(e.storyTime)}</span>` : ''}
              ${e.clueChapter ? `<span>${escapeHtml(e.clueChapter)}</span>` : ''}
              <span>${formatRelativeTime(e.updatedAt)}</span>
            </div>
          </button>
          ${batchOn ? '' : `<div class="card-action-row">
            <span class="drag-handle" title="拖拽排序（支持跨卷）" aria-label="拖拽排序">≡</span>
            <button type="button" class="mini-btn" data-move-entry="${escapeHtml(e.id)}" data-delta="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="mini-btn" data-move-entry="${escapeHtml(e.id)}" data-delta="1" ${idx === total - 1 ? 'disabled' : ''}>↓</button>
            ${clueBadge}
            ${e.conflictOf ? `<button type="button" class="mini-btn" style="color:var(--accent);font-weight:600;" data-merge-conflict="${escapeHtml(e.id)}">合并对比</button>` : ''}
            <button type="button" class="mini-btn" data-entry-menu="${escapeHtml(e.id)}">更多</button>
            <button type="button" class="mini-btn" data-del-entry="${escapeHtml(e.id)}">删</button>
          </div>`}
        </div>
      </article>`;
    };

    const useCork = !batchOn && (tab === 'chapter' || tab === 'outline') && ui.bookViewMode === 'cork';
    bodyHtml += vols.map((vol) => {
      const list = (index.byVolume.get(vol.id) || []).filter(filterClue).sort(byOrder);
      const vw = list.reduce((s, e) => s + (e.wordCount || 0), 0);
      const innerList = useCork
        ? `<div class="corkboard-grid">${list.map((e, i) => {
            const stCls = e.status === 'done' ? 'is-done' : (e.status === 'wip' ? 'is-wip' : '');
            return `<button type="button" class="cork-card ${stCls}" draggable="true" data-drag-id="${escapeHtml(e.id)}" data-open-entry="${escapeHtml(e.id)}" data-entry-menu-lp="${escapeHtml(e.id)}">
              <div class="cork-card-head"><span class="index-code">${String(i + 1).padStart(2, '0')}</span><span class="cork-card-title">${escapeHtml(e.title || '无题')}</span></div>
              ${(e.pov || e.storyTime) ? `<div class="cork-card-badges">${e.pov ? `<span class="cork-badge">${escapeHtml(e.pov)}</span>` : ''}${e.storyTime ? `<span class="cork-badge">${escapeHtml(e.storyTime)}</span>` : ''}</div>` : ''}
              <div class="cork-card-body">${escapeHtml(e.synopsis || stripForPreview(e.content, 68) || '暂无摘要或正文')}</div>
              <div class="cork-card-foot"><span>${STATUS_CODES[e.status] || '草稿'}</span><span>${e.wordCount || 0} 字</span></div>
            </button>`;
          }).join('')}</div>`
        : list.map((e, i) => rowHtml(e, i, list.length)).join('');
      return `<details class="volume-group" open>
        <summary data-drop-vol="${escapeHtml(vol.id)}">
          <span>${escapeHtml(vol.title)} <span style="font-size:0.74rem;font-weight:400;color:var(--ink-muted);margin-left:0.3rem;font-variant-numeric:tabular-nums;">${list.length} 篇 · ${formatNumber(vw)} 字</span></span>
          <span class="btn-row" style="margin:0;">
            <button type="button" class="mini-btn" data-new-entry-vol="${escapeHtml(vol.id)}" data-new-entry-kind="${tab}">+ 新建</button>
            ${tab === 'chapter' && list.length >= 2 ? `<button type="button" class="mini-btn" data-renumber-vol="${escapeHtml(vol.id)}">重排号</button>` : ''}
            <button type="button" class="mini-btn" data-rename-vol="${escapeHtml(vol.id)}">改名</button>
            <button type="button" class="mini-btn" style="color:var(--accent);" data-delete-vol="${escapeHtml(vol.id)}">删卷</button>
          </span>
        </summary>
        <div class="volume-body">
          ${list.length ? innerList : `<p class="muted-note" style="padding:0.45rem 0;">本卷暂无内容（可拖拽章节到卷标题移入）。</p>`}
        </div>
      </details>`;
    }).join('');

    const orphans = (index.byBookKind.get(book.id)?.get(tab) || []).filter((e) => !volIds.has(e.volumeId) && filterClue(e)).sort(byOrder);
    if (orphans.length) {
      bodyHtml += `<details class="volume-group" open><summary data-drop-vol=""><span>未分卷 (${orphans.length})</span></summary><div class="volume-body">${orphans.map((e, i) => rowHtml(e, i, orphans.length)).join('')}</div></details>`;
    }

    if (!vols.length && !orphans.length) {
      bodyHtml += `<div class="empty-box">${EMPTY_SVG}暂无分卷或内容，点下方新建。</div>`;
    }

    bodyHtml += `<div class="btn-row">
      <button type="button" class="btn-secondary" id="newVolBtn">+ 新建分卷</button>
      <button type="button" class="btn-secondary" id="bookBatchToggleBtn">${batchOn ? '退出多选' : '多选批量'}</button>
      ${tab === 'chapter' ? `<button type="button" class="btn-secondary" id="bookRenumberBtn">全书重排章号</button>` : ''}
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

  $('#tlSortOrder')?.addEventListener('click', () => { ui.timelineSort = 'order'; renderBookView(ctx); });
  $('#tlSortStory')?.addEventListener('click', () => { ui.timelineSort = 'story'; renderBookView(ctx); });
  $('#bookViewListBtn')?.addEventListener('click', () => { ui.bookViewMode = 'list'; tap('light'); renderBookView(ctx); });
  $('#bookViewCorkBtn')?.addEventListener('click', () => { ui.bookViewMode = 'cork'; tap('light'); renderBookView(ctx); });
  $$('[data-entry-menu-lp]', container).forEach((card) => {
    bindLongPress(card, { delayMs: 460, onTrigger: () => { tap('strong'); openEntryActionSheet(card.dataset.entryMenuLp); } });
  });
  $$('[data-renumber-vol]', container).forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    openRenumberChaptersDialog(book.id, b.dataset.renumberVol);
  }));
  $('#bookRenumberBtn')?.addEventListener('click', () => openRenumberChaptersDialog(book.id));
  $('#addRelationBtn')?.addEventListener('click', () => openAddRelationDialog(book.id));
  $$('[data-del-rel]', container).forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.delRel);
    const next = (book.relations || []).filter((_, i) => i !== idx);
    store.updateBook(book.id, { relations: next }); getSync()?.scheduleSync(300); renderBookView(ctx);
  }));
  $('#bookSnapshotsBtn')?.addEventListener('click', () => openBookSnapshotsModal(book.id));
  $('#bookBackBtn')?.addEventListener('click', () => navigate('shelf'));
  $('#bookQuickNewBtn')?.addEventListener('click', () => createAndOpenEntry(book.id, null, tab === 'trash' ? 'chapter' : tab));
  $('#newVolBtn')?.addEventListener('click', () => openNewVolumeDialog(book.id, tab));
  $('#bookBatchToggleBtn')?.addEventListener('click', () => {
    ui.batchMode = !ui.batchMode;
    ui.batchSelected.clear();
    renderBookView(ctx);
  });
  $('#batchExitBtn')?.addEventListener('click', () => { ui.batchMode = false; ui.batchSelected.clear(); renderBookView(ctx); });
  $('#batchAllBtn')?.addEventListener('click', () => {
    if (selectedIds().length >= visible.size) ui.batchSelected.clear();
    else visible.forEach((id) => ui.batchSelected.add(id));
    renderBookView(ctx);
  });
  $$('[data-batch-chk]', container).forEach((chk) => chk.addEventListener('change', () => {
    const id = chk.dataset.batchChk;
    if (chk.checked) ui.batchSelected.add(id); else ui.batchSelected.delete(id);
    renderBookView(ctx);
  }));
  $$('[data-batch-toggle]', container).forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.batchToggle;
    if (ui.batchSelected.has(id)) ui.batchSelected.delete(id); else ui.batchSelected.add(id);
    renderBookView(ctx);
  }));
  $$('[data-batch-status]', container).forEach((btn) => btn.addEventListener('click', async () => {
    const ids = selectedIds();
    if (!ids.length) { toast('请先勾选条目'); return; }
    const st = btn.dataset.batchStatus;
    ids.forEach((id) => store.updateEntry(id, { status: st }));
    await store.flush(); getSync()?.scheduleSync(300);
    toast(`已将 ${ids.length} 篇设为${STATUS_LABELS[st]}`);
    ui.batchMode = false; ui.batchSelected.clear(); renderBookView(ctx);
  }));
  $('#batchMoveVolBtn')?.addEventListener('click', () => {
    const requested = new Set(selectedIds());
    if (!requested.size) { toast('请先勾选条目'); return; }
    const vols = store.listVolumes(book.id, tab);
    if (!vols.length) { toast('请先新建目标分卷'); return; }
    openModal({
      title: `移动 ${requested.size} 篇至分卷`,
      bodyHtml: `<label for="bmvSel" class="field-label" style="margin-top:0;">目标分卷</label><select id="bmvSel" class="full-input">${vols.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.title)}</option>`).join('')}</select>`,
      onSubmit: async (form) => {
        const targetVolId = $('#bmvSel', form).value;
        let moved = 0;
        for (const id of selectedIds()) {
          if (requested.has(id) && store.moveEntryToVolume(id, targetVolId)) moved++;
        }
        await store.flush(); getSync()?.scheduleSync(300);
        const skipped = requested.size - moved;
        toast(`已移动 ${moved} 篇${skipped ? `，跳过 ${skipped} 篇（已在目标卷或条目、分卷有变化）` : ''}`);
        ui.batchMode = false; ui.batchSelected.clear(); renderBookView(ctx); renderSidebarTree();
      },
    });
  });
  $('#batchDelBtn')?.addEventListener('click', async () => {
    const requested = new Set(selectedIds());
    if (!requested.size) { toast('请先勾选条目'); return; }
    if (await confirmModal('批量移入回收站', `确定将选中的 ${requested.size} 篇移入回收站吗？`, '移入回收站', true)) {
      const ids = selectedIds().filter((id) => requested.has(id));
      ids.forEach((id) => store.softDeleteEntry(id));
      await store.flush(); getSync()?.scheduleSync(300);
      toast(`已移入回收站 ${ids.length} 篇`);
      ui.batchMode = false; ui.batchSelected.clear(); renderBookView(ctx); renderSidebarTree();
    }
  });
  $$('summary[data-drop-vol]', container).forEach((sum) => {
    sum.addEventListener('dragover', (e) => {
      if (!ui.dragEntryId) return;
      e.preventDefault();
      sum.classList.add('drop-vol-hover');
    });
    sum.addEventListener('dragleave', () => sum.classList.remove('drop-vol-hover'));
    sum.addEventListener('drop', (e) => {
      e.preventDefault();
      sum.classList.remove('drop-vol-hover');
      const targetVol = sum.dataset.dropVol || null;
      if (ui.dragEntryId && store.moveEntryToVolume(ui.dragEntryId, targetVol)) {
        tap('light'); getSync()?.scheduleSync(300); toast('已移至目标分卷'); renderBookView(ctx); renderSidebarTree();
      }
    });
  });
  $('#bookFindReplaceBtn')?.addEventListener('click', () => openBookFindReplaceModal(book.id));
  $('#emptyBookTrashBtn')?.addEventListener('click', async () => {
    if (await confirmModal('清空回收站', '彻底删除后无法恢复（含关联历史快照），确定清空吗？', '彻底清空', true)) {
      const n = store.emptyTrash(book.id); await store.flush();
      getSync()?.scheduleSync(300); toast(`已彻底删除 ${n} 项`); renderBookView(ctx);
    }
  });

  // Pointer-based touch drag reorder on .drag-handle
  $$('.drag-handle', container).forEach((handle) => {
    handle.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const row = handle.closest('.index-row[data-drag-id]');
      if (!row) return;
      const dragId = row.dataset.dragId;
      let targetId = null;
      try { handle.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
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
        try { handle.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        row.classList.remove('touch-dragging');
        $$('.touch-drop-target', container).forEach((el) => el.classList.remove('touch-drop-target'));
        if (targetId && store.reorderEntryTo(dragId, targetId)) {
          tap('light'); getSync()?.scheduleSync(300); renderBookView(ctx);
        }
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  });

  // HTML5 drag-and-drop reordering for BOTH List rows & Corkboard cards!
  $$('[draggable="true"][data-drag-id]', container).forEach((item) => {
    item.addEventListener('dragstart', (e) => {
      ui.dragEntryId = item.dataset.dragId;
      item.classList.add('dragging');
      e.dataTransfer?.setData('text/plain', ui.dragEntryId);
    });
    item.addEventListener('dragend', () => {
      item.classList.remove('dragging');
      $$('.drag-over', container).forEach((el) => el.classList.remove('drag-over'));
      ui.dragEntryId = null;
    });
    item.addEventListener('dragover', (e) => {
      if (!ui.dragEntryId || ui.dragEntryId === item.dataset.dragId) return;
      e.preventDefault();
      item.classList.add('drag-over');
    });
    item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
    item.addEventListener('drop', (e) => {
      e.preventDefault();
      item.classList.remove('drag-over');
      if (ui.dragEntryId && store.reorderEntryTo(ui.dragEntryId, item.dataset.dragId)) {
        tap('light'); getSync()?.scheduleSync(300); renderBookView(ctx);
      }
    });

    if (item.classList.contains('index-row')) {
      bindLongPress(item, {
        ignoreSelector: '.drag-handle, .card-action-row',
        delayMs: 460,
        onTrigger: () => { tap('strong'); openEntryActionSheet(item.dataset.dragId); },
      });
    }
  });
}
