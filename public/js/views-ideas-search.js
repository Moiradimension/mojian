// Views 3 & 4: Ideas (#tag capture + filter) & Scoped Global Search
import { KIND_LABELS } from './storage.js';
import { formatRelativeTime, escapeHtml, isImeComposing } from './utils.js';
import { EMPTY_SVG } from './constants.js';
import { $, $$, highlightSnippet } from './modals.js';

export function renderIdeasView(ctx) {
  const { store, getSync, ui, isNightMode, tap, toast } = ctx;
  const rerender = () => renderIdeasView(ctx);
  const container = $('#viewIdeas');
  const allIdeas = store.listEntries({ bookId: null, kind: 'idea' });
  const getTags = (e) => {
    const found = (String(e.content || '') + ' ' + String(e.title || '')).match(/#([\u4e00-\u9fffA-Za-z0-9_]{1,12})/g) || [];
    return Array.from(new Set([...(e.tags || []), ...found.map((t) => t.slice(1))]));
  };
  const allTags = Array.from(new Set(allIdeas.flatMap(getTags)));
  if (ui.ideaTagFilter !== 'all' && !allTags.includes(ui.ideaTagFilter)) ui.ideaTagFilter = 'all';
  container.innerHTML = `
    <header class="page-header">
      <div class="page-title-wrap"><h1 class="page-title">断片</h1></div>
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
      <div id="ideasListWrap" class="ledger-list"></div>
    </div>
  `;
  const renderListOnly = () => {
    const wrap = $('#ideasListWrap', container);
    if (!wrap) return;
    const qq = (ui.ideaSearch || '').trim().toLowerCase();
    const filtered = allIdeas.filter((e) => {
      if (ui.ideaTagFilter !== 'all' && !getTags(e).includes(ui.ideaTagFilter)) return false;
      if (qq && !(String(e.title || '').toLowerCase().includes(qq) || String(e.content || '').toLowerCase().includes(qq))) return false;
      return true;
    });
    wrap.innerHTML = filtered.length ? filtered.map((e) => {
      const tags = getTags(e);
      return `<article class="index-row">
        <button type="button" class="index-row-btn" data-open-entry="${escapeHtml(e.id)}">
          <div class="index-row-top">
            <div class="index-row-title">${e.pinned ? `<span class="index-code conflict">置顶</span>` : ''}${escapeHtml(e.title || '断片')}</div>
            <span style="font-size:0.74rem;color:var(--ink-muted);font-variant-numeric:tabular-nums;">${e.wordCount || 0} 字</span>
          </div>
          <div class="index-row-preview" style="-webkit-line-clamp:4;line-clamp:4;color:var(--ink-2);">${escapeHtml(e.content || '')}</div>
          <div class="index-row-meta"><span>${formatRelativeTime(e.updatedAt)}</span>${tags.map((tg) => `<span>#${escapeHtml(tg)}</span>`).join('')}</div>
        </button>
        <div class="card-action-row">
          <button type="button" class="mini-btn" data-pin-entry="${escapeHtml(e.id)}">${e.pinned ? '取消置顶' : '置顶'}</button>
          <button type="button" class="mini-btn" data-move-to-book="${escapeHtml(e.id)}">转入作品</button>
          <button type="button" class="mini-btn" data-copy-entry="${escapeHtml(e.id)}">复制</button>
          <button type="button" class="mini-btn" data-del-entry="${escapeHtml(e.id)}">删</button>
        </div>
      </article>`;
    }).join('') : `<div class="empty-box">${EMPTY_SVG}${allIdeas.length ? '当前筛选下无匹配断片。' : '尚无断片记录。'}</div>`;
  };
  renderListOnly();
  const form = $('#ideaForm'), input = $('#ideaInput');
  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = input.value.trim(); if (!val) return;
    tap('light');
    store.createEntry({ bookId: null, volumeId: null, title: val.split('\n')[0].replace(/^[　\s]+/, '').slice(0, 22) || '断片', content: val, kind: 'idea', status: 'draft' });
    input.value = ''; getSync()?.scheduleSync(400); toast('已记录'); rerender();
  });
  input?.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); form.requestSubmit(); } });
  // Update only the list on input so Chinese IME composition is never interrupted
  $('#ideaFilterInput')?.addEventListener('input', (e) => { ui.ideaSearch = e.target.value; renderListOnly(); });
  $$('[data-idea-tag]', container).forEach((b) => b.addEventListener('click', () => { ui.ideaTagFilter = b.dataset.ideaTag; rerender(); }));
}

export function renderSearchResults(ctx, q) {
  const { store, ui, navigate } = ctx;
  const out = $('#searchResults'); if (!out) return;
  const scope = ui.searchScope || 'all';
  const kind = ui.searchKind || 'all';
  const scopeBookId = scope.startsWith('book:') ? scope.slice(5) : null;
  const scopeBook = scopeBookId ? store.state.books[scopeBookId] : null;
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
  const hits = Object.values(store.state.entries)
    .filter((e) => matchScope(e) && ((e.title || '').toLowerCase().includes(ql) || (e.content || '').toLowerCase().includes(ql)))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (!hits.length) { out.innerHTML = `<div class="empty-box">在 ${escapeHtml(scopeName)}${kindText} 中未找到 “${escapeHtml(q)}”。</div>`; return; }
  out.innerHTML = `<div class="search-result-meta">找到 ${hits.length} 条结果 · ${escapeHtml(scopeName)}${kindText}</div>` + hits.map((e) => {
    const b = e.bookId ? store.state.books[e.bookId] : null;
    const kindLbl = KIND_LABELS[e.kind] || '断片';
    return `<article class="index-row"><button type="button" class="index-row-btn" data-open-hit="${escapeHtml(e.id)}">
      <div class="index-row-title"><span class="index-code">${kindLbl}</span>${highlightSnippet(e.title || '无题', q)}</div>
      <div class="index-row-preview" style="-webkit-line-clamp:3;line-clamp:3;">${highlightSnippet(e.content, q)}</div>
      <div class="index-row-meta"><span>${b ? escapeHtml(b.title) : '断片'}</span><span>${e.wordCount || 0} 字</span></div>
    </button></article>`;
  }).join('');
  $$('[data-open-hit]', out).forEach((btn) => btn.addEventListener('click', () => {
    const prev = Array.isArray(store.settings.searchHistory) ? store.settings.searchHistory : [];
    store.updateSettings({ searchHistory: [q, ...prev.filter((x) => x !== q)].slice(0, 8) });
    ui.pendingSearchJump = { entryId: btn.dataset.openHit, query: q };
    navigate('editor', { entryId: btn.dataset.openHit });
  }));
}

export function renderSearchView(ctx) {
  const { store, ui, isNightMode, tap, toast, openBookFindReplaceModal } = ctx;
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
  const run = () => { ui.searchQuery = input.value.trim(); renderSearchResults(ctx, ui.searchQuery); };
  $('#globalSearchForm')?.addEventListener('submit', (e) => { e.preventDefault(); pushHistory(input.value); run(); });
  input?.addEventListener('input', run);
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
    if (bid) openBookFindReplaceModal(bid); else toast('请先新建作品');
  });
  renderSearchResults(ctx, q);
}
