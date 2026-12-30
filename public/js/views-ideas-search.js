// Views 3 & 4: Ideas (#tag capture + batch merge-to-chapter/export) & Debounced Paginated Search (locked-book safe)
import { KIND_LABELS } from './storage.js';
import { formatRelativeTime, escapeHtml, isImeComposing, downloadTextFile } from './utils.js';
import { EMPTY_SVG } from './constants.js';
import { $, $$, highlightSnippet, openModal } from './modals.js';

const IDEAS_DRAFT_KEY = 'mojian:ideasDraft:v1';
const searchCaches = new WeakMap();

export function renderIdeasView(ctx) {
  const { store, getSync, ui, isNightMode, tap, toast, navigate, renderSidebarTree } = ctx;
  const rerender = () => renderIdeasView(ctx);
  const container = $('#viewIdeas');
  const allIdeas = store.listEntries({ bookId: null, kind: 'idea' });
  const getTags = (e) => {
    const found = (String(e.content || '') + ' ' + String(e.title || '')).match(/#([\u4e00-\u9fffA-Za-z0-9_]{1,12})/g) || [];
    return Array.from(new Set([...(e.tags || []), ...found.map((t) => t.slice(1))]));
  };
  const allTags = Array.from(new Set(allIdeas.flatMap(getTags)));
  if (ui.ideaTagFilter !== 'all' && !allTags.includes(ui.ideaTagFilter)) ui.ideaTagFilter = 'all';
  if (!ui.ideaBatchSelected) ui.ideaBatchSelected = new Set();
  const batchOn = Boolean(ui.ideaBatchMode);

  container.innerHTML = `
    <header class="page-header">
      <div class="page-title-wrap"><h1 class="page-title">断片</h1></div>
      ${allIdeas.length > 0 ? `<button type="button" class="rect-btn" id="ideaBatchBtn">${batchOn ? '退出多选' : '整理'}</button>` : ''}
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式"><span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span></button>
    </header>
    <div class="page-inner">
      <form id="ideaForm" class="quick-capture-box">
        <label for="ideaInput" class="sr-only">记录断片</label>
        <textarea id="ideaInput" placeholder="一句对白、一个场景、一闪而过的念头…（支持 #标签 自动分类）"></textarea>
        <div class="quick-capture-foot"><span class="muted-note" style="margin:0;font-size:0.72rem;">自动保存 · 可写 #台词 #伏笔</span><button type="submit" class="btn-primary">记录</button></div>
      </form>
      ${(allTags.length || allIdeas.length > 3) ? `<div class="search-line-form" style="margin-bottom:0.55rem;">
        <input type="search" id="ideaFilterInput" value="${escapeHtml(ui.ideaSearch || '')}" placeholder="筛选断片…" autocomplete="off" />
      </div>` : ''}
      ${allTags.length ? `<div class="scope-strip" role="group" aria-label="断片标签">
        <button type="button" class="mini-btn ${ui.ideaTagFilter === 'all' ? 'active' : ''}" data-idea-tag="all">全部 (${allIdeas.length})</button>
        ${allTags.map((tg) => `<button type="button" class="mini-btn ${ui.ideaTagFilter === tg ? 'active' : ''}" data-idea-tag="${escapeHtml(tg)}">#${escapeHtml(tg)}</button>`).join('')}
      </div>` : ''}
      ${batchOn ? `<div class="batch-bar" role="region" aria-label="断片批量整理">
        <span style="font-size:0.8rem;font-weight:600;margin-right:auto;" id="ideaSelCount">已选 ${ui.ideaBatchSelected.size} 条</span>
        <button type="button" class="mini-btn" id="ideaSelectAllBtn">全选</button>
        <button type="button" class="mini-btn" id="ideaMergeChapterBtn">合并为新章</button>
        <button type="button" class="mini-btn" id="ideaExportSelBtn">导出 .TXT</button>
      </div>` : ''}
      <div id="ideasListWrap" class="ledger-list"></div>
    </div>
  `;

  let currentFiltered = [];
  const renderListOnly = () => {
    const wrap = $('#ideasListWrap', container);
    if (!wrap) return;
    const qq = (ui.ideaSearch || '').trim().toLowerCase();
    currentFiltered = allIdeas.filter((e) => {
      if (ui.ideaTagFilter !== 'all' && !getTags(e).includes(ui.ideaTagFilter)) return false;
      if (qq && !(String(e.title || '').toLowerCase().includes(qq) || String(e.content || '').toLowerCase().includes(qq))) return false;
      return true;
    });
    wrap.innerHTML = currentFiltered.length ? currentFiltered.map((e) => {
      const tags = getTags(e);
      const checked = ui.ideaBatchSelected.has(e.id);
      return `<article class="index-row ${batchOn ? 'index-row-with-chk' : ''}">
        ${batchOn ? `<input type="checkbox" class="batch-chk" data-idea-chk="${escapeHtml(e.id)}" ${checked ? 'checked' : ''} aria-label="选择 ${escapeHtml(e.title || '断片')}" />` : ''}
        <div class="${batchOn ? 'index-row-inner' : ''}">
          <button type="button" class="index-row-btn" ${batchOn ? `data-idea-toggle="${escapeHtml(e.id)}"` : `data-open-entry="${escapeHtml(e.id)}"`}>
            <div class="index-row-top">
              <div class="index-row-title">${e.pinned ? `<span class="index-code conflict">置顶</span>` : ''}${escapeHtml(e.title || '断片')}</div>
              <span style="font-size:0.74rem;color:var(--ink-muted);font-variant-numeric:tabular-nums;">${e.wordCount || 0} 字</span>
            </div>
            <div class="index-row-preview" style="-webkit-line-clamp:4;line-clamp:4;color:var(--ink-2);">${escapeHtml(e.content || '')}</div>
            <div class="index-row-meta"><span>${formatRelativeTime(e.updatedAt)}</span>${tags.map((tg) => `<span>#${escapeHtml(tg)}</span>`).join('')}</div>
          </button>
          ${batchOn ? '' : `<div class="card-action-row">
            <button type="button" class="mini-btn" data-pin-entry="${escapeHtml(e.id)}">${e.pinned ? '取消置顶' : '置顶'}</button>
            <button type="button" class="mini-btn" data-move-to-book="${escapeHtml(e.id)}">转入作品</button>
            <button type="button" class="mini-btn" data-copy-entry="${escapeHtml(e.id)}">复制</button>
            <button type="button" class="mini-btn" data-del-entry="${escapeHtml(e.id)}">删</button>
          </div>`}
        </div>
      </article>`;
    }).join('') : `<div class="empty-box">${EMPTY_SVG}${allIdeas.length ? '当前筛选下无匹配断片。' : '尚无断片记录。'}</div>`;

    if (batchOn) {
      $$('[data-idea-chk]', wrap).forEach((chk) => chk.addEventListener('change', () => {
        if (chk.checked) ui.ideaBatchSelected.add(chk.dataset.ideaChk);
        else ui.ideaBatchSelected.delete(chk.dataset.ideaChk);
        const cnt = $('#ideaSelCount', container);
        if (cnt) cnt.textContent = `已选 ${ui.ideaBatchSelected.size} 条`;
      }));
      $$('[data-idea-toggle]', wrap).forEach((btn) => btn.addEventListener('click', () => {
        const id = btn.dataset.ideaToggle;
        if (ui.ideaBatchSelected.has(id)) ui.ideaBatchSelected.delete(id);
        else ui.ideaBatchSelected.add(id);
        rerender();
      }));
    }
  };
  renderListOnly();

  $('#ideaBatchBtn')?.addEventListener('click', () => {
    ui.ideaBatchMode = !ui.ideaBatchMode;
    ui.ideaBatchSelected.clear();
    rerender();
  });
  $('#ideaSelectAllBtn')?.addEventListener('click', () => {
    if (ui.ideaBatchSelected.size >= currentFiltered.length) ui.ideaBatchSelected.clear();
    else currentFiltered.forEach((e) => ui.ideaBatchSelected.add(e.id));
    rerender();
  });
  $('#ideaExportSelBtn')?.addEventListener('click', () => {
    const picked = currentFiltered.filter((e) => ui.ideaBatchSelected.has(e.id));
    const list = picked.length ? picked : currentFiltered;
    if (!list.length) { toast('没有可导出的断片'); return; }
    const body = list.map((it) => `【${it.title || '断片'}】\n${it.content || ''}`).join('\n\n---\n\n');
    downloadTextFile(`墨笺断片-${new Date().toISOString().slice(0, 10)}.txt`, body);
    toast(`已导出 ${list.length} 条断片 (.TXT)`);
  });
  $('#ideaMergeChapterBtn')?.addEventListener('click', () => {
    const picked = currentFiltered.filter((e) => ui.ideaBatchSelected.has(e.id));
    if (!picked.length) { toast('请先勾选至少 1 条断片'); return; }
    const books = store.listBooks();
    if (!books.length) { toast('请先新建一部作品'); return; }
    const initBookId = ui.activeBookId && books.some((b) => b.id === ui.activeBookId) ? ui.activeBookId : books[0].id;
    const volOpts = (bid) => store.listVolumes(bid, 'chapter').map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.title)}</option>`).join('');
    openModal({
      title: `将 ${picked.length} 条断片合并为新章节`,
      bodyHtml: `<label for="imTitle" class="field-label" style="margin-top:0;">新章节标题</label>
        <input id="imTitle" type="text" class="full-input" value="${escapeHtml(picked[0].title || '新章节')}" required />
        <label for="imBook" class="field-label">目标作品</label>
        <select id="imBook" class="full-input">${books.map((b) => `<option value="${escapeHtml(b.id)}" ${b.id === initBookId ? 'selected' : ''}>${escapeHtml(b.title)}</option>`).join('')}</select>
        <label for="imVol" class="field-label">目标分卷</label>
        <select id="imVol" class="full-input">${volOpts(initBookId)}</select>
        <label class="setting-row" style="border-bottom:0;"><span>合并后将原断片移入回收站</span><input id="imTrash" type="checkbox" /></label>`,
      onMount: (form) => {
        $('#imBook', form).addEventListener('change', (ev) => { $('#imVol', form).innerHTML = volOpts(ev.target.value); });
      },
      onSubmit: async (form) => {
        const bid = $('#imBook', form).value;
        const vid = $('#imVol', form).value || store.listVolumes(bid, 'chapter')[0]?.id || store.createVolume({ bookId: bid, title: '第一卷', kind: 'chapter' }).id;
        const title = $('#imTitle', form).value.trim() || '新章节';
        const mergedContent = picked.map((it) => String(it.content || '').trim()).filter(Boolean).join('\n\n');
        const created = store.createEntry({ bookId: bid, volumeId: vid, title, content: mergedContent, kind: 'chapter', status: 'draft' }, { trackWords: false });
        if ($('#imTrash', form).checked) picked.forEach((it) => store.softDeleteEntry(it.id));
        ui.ideaBatchMode = false;
        ui.ideaBatchSelected.clear();
        await store.flush();
        getSync()?.scheduleSync(300);
        toast(`已合并 ${picked.length} 条断片为新章`);
        renderSidebarTree?.();
        navigate('editor', { bookId: bid, entryId: created.id });
      },
    });
  });

  const form = $('#ideaForm'), input = $('#ideaInput');
  try { input.value = ui.ideasDraft ?? localStorage.getItem(IDEAS_DRAFT_KEY) ?? ''; }
  catch { input.value = ui.ideasDraft || ''; }
  const saveDraft = (text) => {
    ui.ideasDraft = text;
    try {
      if (text) localStorage.setItem(IDEAS_DRAFT_KEY, text);
      else localStorage.removeItem(IDEAS_DRAFT_KEY);
    } catch {
      toast('无法写入本机草稿，内容仅保留在当前窗口');
    }
  };
  input.addEventListener('input', () => saveDraft(input.value));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const draft = input.value;
    const val = draft.trim();
    if (!val || ui.savingIdea) return;
    tap('light');
    ui.savingIdea = true;
    try {
      // A failed flush leaves the new record queued. Retry that write without duplicating it.
      const pending = store.state.entries[ui.pendingIdeaId];
      if (!pending || pending.deletedAt || pending.kind !== 'idea' || pending.content !== val) {
        const idea = store.createEntry({ bookId: null, volumeId: null, title: val.split('\n')[0].slice(0, 22) || '断片', content: val, kind: 'idea', status: 'draft' }, { trackWords: true });
        ui.pendingIdeaId = idea.id;
      }
      const result = await store.flush();
      if (!result.ok) throw result.error || new Error('本机保存失败');
      ui.pendingIdeaId = null;
      if ((ui.ideasDraft ?? input.value) === draft) saveDraft('');
      getSync()?.scheduleSync(400);
      toast('已记录');
      if (ui.view === 'ideas') rerender();
    } catch (err) {
      toast(`未能保存，草稿已保留（${err.message}）`);
    } finally {
      ui.savingIdea = false;
    }
  });
  input?.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); form.requestSubmit(); } });
  $('#ideaFilterInput')?.addEventListener('input', (e) => { ui.ideaSearch = e.target.value; renderListOnly(); });
  $$('[data-idea-tag]', container).forEach((b) => b.addEventListener('click', () => { ui.ideaTagFilter = b.dataset.ideaTag; rerender(); }));
}

export function renderSearchResults(ctx, q, limit = 60) {
  const { store, ui, navigate } = ctx;
  const out = $('#searchResults'); if (!out) return;
  const scope = ui.searchScope || 'all';
  const kind = ui.searchKind || 'all';
  const scopeBookId = scope.startsWith('book:') ? scope.slice(5) : null;
  const scopeBook = scopeBookId ? store.state.books[scopeBookId] : null;
  const isLockedEntry = (e) => {
    if (!e?.bookId || !store.settings.appLockHash) return false;
    const b = store.state.books[e.bookId];
    return Boolean(b?.locked && !ui.unlockedBooks?.has(e.bookId));
  };
  const matchScope = (e) => {
    if (!store.isEntryVisible(e)) return false;
    if (scope === 'idea') return e.kind === 'idea' || !e.bookId;
    if (scopeBookId && e.bookId !== scopeBookId) return false;
    if (kind !== 'all' && e.kind !== kind) return false;
    return true;
  };
  const scopeName = scope === 'idea' ? '断片' : scopeBook ? `《${scopeBook.title}》` : '全部作品与断片';
  const kindText = kind !== 'all' ? ` · ${KIND_LABELS[kind]}` : '';
  if (!q) {
    const total = Object.values(store.state.entries).filter(matchScope).length;
    const hist = Array.isArray(store.settings.searchHistory) ? store.settings.searchHistory : [];
    out.innerHTML = (hist.length
      ? `<div class="history-strip"><span style="font-size:0.74rem;color:var(--ink-muted);margin-right:0.2rem;">最近搜过</span>${hist.map((h) => `<button type="button" class="mini-btn" data-use-hist="${escapeHtml(h)}">${escapeHtml(h)}</button>`).join('')}<button type="button" class="ghost-link" id="clearHistBtn" style="font-size:0.74rem;">清空</button></div>`
      : '') + `<div class="empty-box">${EMPTY_SVG}当前范围：${escapeHtml(scopeName)}${kindText}（共 ${total} 条）。</div>`;
    $$('[data-use-hist]', out).forEach((b) => b.addEventListener('click', () => {
      const term = b.dataset.useHist;
      ui.searchQuery = term;
      const inp = $('#globalSearchInput');
      if (inp) inp.value = term;
      renderSearchResults(ctx, term);
    }));
    $('#clearHistBtn', out)?.addEventListener('click', () => { store.updateSettings({ searchHistory: [] }); renderSearchResults(ctx, ''); });
    return;
  }
  const ql = q.toLowerCase();
  let cache = searchCaches.get(store);
  if (!cache || cache.entries !== store.state.entries) {
    cache = { entries: store.state.entries, text: new Map() };
    searchCaches.set(store, cache);
  }
  const queryKey = () => {
    // Local edits and imports advance webdavDirtyVersion. LAN pulls also advance lastPullSeq.
    const { webdavDirtyVersion, lastPullSeq, lastServerStoreId } = store.state;
    const storeMutationCounter = store.mutationCounter ?? webdavDirtyVersion;
    return JSON.stringify([ql, scope, kind, storeMutationCounter, lastPullSeq, lastServerStoreId,
      Boolean(store.settings.appLockHash), Array.from(ui.unlockedBooks || [])]);
  };
  const key = queryKey();
  if (cache.key !== key) {
    const hits = [];
    for (const e of Object.values(store.state.entries)) {
      if (!store.isEntryVisible(e) || isLockedEntry(e)) {
        if (e) cache.text.delete(e.id);
        continue;
      }
      if (!matchScope(e)) continue;
      let text = cache.text.get(e.id);
      if (!text || text.rev !== e.rev || text.entry !== e) {
        text = { entry: e, rev: e.rev, titleLower: (e.title || '').toLowerCase(), contentLower: (e.content || '').toLowerCase() };
        cache.text.set(e.id, text);
      }
      if (text.titleLower.includes(ql) || text.contentLower.includes(ql)) hits.push(e);
    }
    cache.hits = hits.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    cache.key = key;
  }
  const { hits } = cache;
  if (!hits.length) { out.innerHTML = `<div class="empty-box">在 ${escapeHtml(scopeName)}${kindText} 中未找到 “${escapeHtml(q)}”。</div>`; return; }

  out.innerHTML = `<div class="search-result-meta">找到 ${hits.length} 条结果 · ${escapeHtml(scopeName)}${kindText}</div>`;
  const rowHtml = (e) => {
    const text = cache.text.get(e.id);
    const b = e.bookId ? store.state.books[e.bookId] : null;
    const isOrphan = Boolean(e.bookId && !b);
    const kindLbl = isOrphan ? '找回' : (KIND_LABELS[e.kind] || '断片');
    return `<article class="index-row"><button type="button" class="index-row-btn" data-open-hit="${escapeHtml(e.id)}">
      <div class="index-row-title"><span class="index-code ${isOrphan ? 'conflict' : ''}">${kindLbl}</span>${highlightSnippet(e.title || '无题', q, e.title ? text.titleLower : undefined)}</div>
      <div class="index-row-preview" style="-webkit-line-clamp:3;line-clamp:3;">${highlightSnippet(e.content, q, text.contentLower)}</div>
      <div class="index-row-meta"><span>${b ? escapeHtml(b.title) : (isOrphan ? '未关联作品·待恢复' : '断片')}</span><span>${e.wordCount || 0} 字</span></div>
    </button></article>`;
  };
  out.onclick = (event) => {
    const btn = event.target.closest('[data-open-hit]');
    if (!btn) return;
    const prev = Array.isArray(store.settings.searchHistory) ? store.settings.searchHistory : [];
    store.updateSettings({ searchHistory: [q, ...prev.filter((x) => x !== q)].slice(0, 8) });
    ui.pendingSearchJump = { entryId: btn.dataset.openHit, query: q };
    navigate('editor', { entryId: btn.dataset.openHit });
  };
  const appendPage = (start, end) => {
    out.insertAdjacentHTML('beforeend', hits.slice(start, end).map(rowHtml).join(''));
    if (end >= hits.length) return;
    out.insertAdjacentHTML('beforeend', `<div class="btn-row" style="justify-content:center;margin-top:0.8rem;"><button type="button" class="btn-secondary" id="searchMoreBtn">显示更多（还有 ${hits.length - end} 条）</button></div>`);
    $('#searchMoreBtn', out).addEventListener('click', (event) => {
      if (cache.entries !== store.state.entries || cache.key !== key || queryKey() !== key) {
        renderSearchResults(ctx, q, end + 80);
        return;
      }
      event.currentTarget.parentElement.remove();
      appendPage(end, end + 80);
    });
  };
  appendPage(0, limit);
}

export function renderSearchView(ctx) {
  const { store, ui, isNightMode, tap, toast, openBookFindReplaceModal, checkBookUnlocked } = ctx;
  const rerender = () => renderSearchView(ctx);
  const container = $('#viewSearch');
  const q = ui.searchQuery || '';
  const books = store.listBooks();
  if (ui.searchScope.startsWith('book:')) {
    const bid = ui.searchScope.slice(5);
    if (!books.some((b) => b.id === bid)) ui.searchScope = 'all';
  }
  const scopes = [
    ['all', '全部'],
    ['idea', '只搜断片'],
    ...books.map((b) => [`book:${b.id}`, b.title]),
  ];
  const kinds = [
    ['all', '全部类型'],
    ['chapter', '正文'],
    ['outline', '大纲'],
    ['character', '人物'],
    ['world', '设定'],
  ];
  const showKinds = ui.searchScope !== 'idea';
  const scopeBookId = ui.searchScope.startsWith('book:') ? ui.searchScope.slice(5) : null;
  const scopeBook = scopeBookId ? store.state.books[scopeBookId] : null;
  const placeholder = ui.searchScope === 'idea'
    ? '在断片中搜索…'
    : scopeBook
      ? `在《${scopeBook.title}》中搜索…`
      : '检索人名、伏笔、章节或句子…';

  container.innerHTML = `
    <header class="page-header">
      <div class="page-title-wrap"><h1 class="page-title">搜索</h1></div>
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式"><span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span></button>
    </header>
    <div class="page-inner">
      <form id="globalSearchForm" class="search-line-form">
        <label for="globalSearchInput" class="sr-only">搜索词</label>
        <input type="search" id="globalSearchInput" value="${escapeHtml(q)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off" />
        <button type="submit" class="btn-primary">搜索</button>
      </form>
      <div class="scope-strip" role="group" aria-label="搜索范围">
        ${scopes.map(([id, label]) => `<button type="button" class="mini-btn ${ui.searchScope === id ? 'active' : ''}" data-search-scope="${escapeHtml(id)}">${escapeHtml(label)}</button>`).join('')}
      </div>
      ${showKinds ? `<div class="filter-strip" style="margin-bottom:0.75rem;" role="group" aria-label="内容类型">
        ${kinds.map(([id, label]) => `<button type="button" class="mini-btn ${ui.searchKind === id ? 'active' : ''}" data-search-kind="${id}">${label}</button>`).join('')}
      </div>` : ''}
      <div class="btn-row" style="margin:0 0 0.85rem;">
        <button type="button" class="mini-btn" id="openGlobalReplaceBtn">${scopeBook ? `《${escapeHtml(scopeBook.title.slice(0, 8))}》查找替换` : '全书批量查找替换'}</button>
      </div>
      <div id="searchResults" class="ledger-list"></div>
    </div>
  `;
  const pushHistory = (term) => {
    const t = String(term || '').trim();
    if (!t) return;
    const prev = Array.isArray(store.settings.searchHistory) ? store.settings.searchHistory : [];
    store.updateSettings({ searchHistory: [t, ...prev.filter((x) => x !== t)].slice(0, 8) });
  };
  const input = $('#globalSearchInput');
  let searchTimer = null;
  let searchComposing = false;
  const runNow = () => { ui.searchQuery = input.value.trim(); renderSearchResults(ctx, ui.searchQuery); };
  const runDebounced = () => {
    if (searchComposing) return;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { searchTimer = null; runNow(); }, 140);
  };
  $('#globalSearchForm')?.addEventListener('submit', (e) => { e.preventDefault(); pushHistory(input.value); runNow(); });
  input?.addEventListener('compositionstart', () => { searchComposing = true; });
  input?.addEventListener('compositionend', () => { searchComposing = false; runDebounced(); });
  input?.addEventListener('input', runDebounced);
  input?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault(); });
  $$('[data-search-scope]', container).forEach((btn) => btn.addEventListener('click', () => {
    tap('light');
    ui.searchScope = btn.dataset.searchScope;
    if (ui.searchScope === 'idea') ui.searchKind = 'all';
    rerender();
    $('#globalSearchInput')?.focus();
  }));
  $$('[data-search-kind]', container).forEach((btn) => btn.addEventListener('click', () => {
    tap('light');
    ui.searchKind = btn.dataset.searchKind;
    rerender();
  }));
  $('#openGlobalReplaceBtn')?.addEventListener('click', () => {
    const bid = scopeBookId || ui.activeBookId || store.listBooks()[0]?.id;
    if (!bid) { toast('请先新建作品'); return; }
    if (checkBookUnlocked && !checkBookUnlocked(bid, () => openBookFindReplaceModal(bid))) return;
    openBookFindReplaceModal(bid);
  });
  renderSearchResults(ctx, q);
}
