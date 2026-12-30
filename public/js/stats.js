// Writing Statistics, 14-day Trend, Per-Book Velocity ETA & Chapter Distribution for 墨笺 v2.0
import { escapeHtml, formatNumber, dateKey } from './utils.js';
import { $, $$, openModal } from './modals.js';

export function computeStatsSummary(store, focusBookId = null) {
  const books = store.listBooks();
  const totalWords = books.reduce((s, b) => s + store.bookWordCount(b.id), 0);
  const totalChapters = books.reduce((s, b) => s + store.listEntries({ bookId: b.id, kind: 'chapter' }).length, 0);
  const streak = store.getStreakDays();

  const last14 = [];
  const last14Keys = [];
  let sum14 = 0;
  let activeDays14 = 0;
  const now = new Date();
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    const k = dateKey(d.getTime());
    last14Keys.push(k);
    const rec = store.state.dailyStats[k] || {};
    const w = Math.max(0, Number(rec.netWords ?? rec.words ?? 0));
    sum14 += w;
    if (w > 0) activeDays14++;
    last14.push({ key: k, label: `${d.getMonth() + 1}/${d.getDate()}`, words: w });
  }
  const avg14 = Math.round(sum14 / 14);
  const max14 = Math.max(100, ...last14.map((d) => d.words));

  const bookDaily = store.state.bookDailyStats || {};
  const bookRows = books.map((b) => {
    const wc = store.bookWordCount(b.id);
    const target = Number(b.targetWords || 0);
    const pct = target > 0 ? Math.min(100, Math.round((wc / target) * 100)) : 0;
    const rem = target > 0 ? Math.max(0, target - wc) : 0;
    let bookSum14 = 0;
    for (const k of last14Keys) {
      bookSum14 += Math.max(0, Number(bookDaily[k]?.[b.id] || 0));
    }
    const bookAvg14 = Math.round(bookSum14 / 14);
    const usedBookPace = bookAvg14 >= 50;
    const pace = usedBookPace ? bookAvg14 : avg14;
    const etaDays = (rem > 0 && pace >= 50) ? Math.ceil(rem / pace) : null;
    const etaDate = etaDays ? (() => {
      const dt = new Date();
      dt.setDate(dt.getDate() + etaDays);
      return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    })() : '';
    return {
      book: b, words: wc, target, pct, rem,
      avg14: pace, bookAvg14, usedBookPace,
      etaDays, etaDate,
      chCount: store.listEntries({ bookId: b.id, kind: 'chapter' }).length,
    };
  });

  const activeBook = (focusBookId && books.some((b) => b.id === focusBookId))
    ? books.find((b) => b.id === focusBookId)
    : books[0] || null;
  const chapters = activeBook ? store.listEntries({ bookId: activeBook.id, kind: 'chapter' }) : [];
  const chMax = Math.max(100, ...chapters.map((c) => c.wordCount || 0));

  return { books, totalWords, totalChapters, streak, last14, avg14, activeDays14, max14, bookRows, activeBook, chapters, chMax, peakHour: store.getPeakWritingHour() };
}

export function openStatsDialog({ store, navigate, initialBookId = null, checkBookUnlocked = null }) {
  let selBookId = initialBookId;
  const render = (bodyEl, dlg, expanded = false) => {
    const st = computeStatsSummary(store, selBookId);
    const visibleChapters = expanded ? st.chapters : st.chapters.slice(0, 150);
    selBookId = st.activeBook?.id || null;
    bodyEl.innerHTML = `
      <div class="stat-ledger" style="margin-top:0;">
        <div class="stat-cell"><span class="stat-k">在册作品</span><span class="stat-v">${st.books.length}</span></div>
        <div class="stat-cell"><span class="stat-k">总字数</span><span class="stat-v">${formatNumber(st.totalWords)}</span></div>
        <div class="stat-cell"><span class="stat-k">近14日均</span><span class="stat-v">${formatNumber(st.avg14)}</span></div>
        <div class="stat-cell"><span class="stat-k">连续打卡</span><span class="stat-v">${st.streak}天</span></div>
      </div>

      <div class="field-label">近 14 日净增字数趋势（动笔 ${st.activeDays14} 天${st.peakHour ? ` · 高效时段 ${st.peakHour.label}` : ''}）</div>
      <div class="stats-bars" role="img" aria-label="近 14 日字数柱状图">
        ${st.last14.map((d) => {
          const h = d.words > 0 ? Math.max(8, Math.round((d.words / st.max14) * 100)) : 2;
          return `<div class="stats-bar-col" title="${d.key}: ${d.words} 字">
            <div class="stats-bar-track"><i style="height:${h}%;${d.words === 0 ? 'opacity:0.2;' : ''}"></i></div>
            <span class="stats-bar-lbl">${d.label.split('/')[1]}</span>
          </div>`;
        }).join('')}
      </div>

      <div class="field-label">各作品进度与完本预估</div>
      ${st.bookRows.length ? st.bookRows.map((r) => `
        <div class="stats-book-row">
          <div style="display:flex;justify-content:space-between;gap:0.5rem;align-items:baseline;">
            <strong>${r.book.locked ? '🔒 ' : ''}${escapeHtml(r.book.title)}</strong>
            <span class="muted-note" style="margin:0;font-size:0.74rem;font-variant-numeric:tabular-nums;">${formatNumber(r.words)} / ${r.target ? formatNumber(r.target) : '未设'} 字 · ${r.chCount} 章</span>
          </div>
          ${r.target ? `<div class="book-card-bar" style="margin:0.3rem 0;"><i style="width:${r.pct}%;background:var(--accent);"></i></div>` : ''}
          <div class="muted-note" style="margin:0;font-size:0.73rem;">
            ${r.target
              ? (r.rem === 0 ? '已达成目标字数' : (r.etaDays ? `按${r.usedBookPace ? '本作' : '全库'}近14日均速（${r.avg14} 字/天）预计约 ${r.etaDays} 天后（${r.etaDate}）完本` : '近 14 日均速不足 50 字/天，暂不估算完本日期'))
              : '未设定目标字数'}
          </div>
        </div>
      `).join('') : `<p class="muted-note">暂无作品。</p>`}

      ${st.books.length ? `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;margin-top:0.85rem;">
          <span class="field-label" style="margin:0;">章节字数分布（点按可直达）</span>
          ${st.books.length > 1 ? `<select id="statsBookSelect" class="compact-select">${st.books.map((b) => `<option value="${escapeHtml(b.id)}" ${b.id === selBookId ? 'selected' : ''}>${escapeHtml(b.title)}</option>`).join('')}</select>` : ''}
        </div>
        ${st.chapters.length > 150 ? `
          <div class="btn-row">
            <span class="muted-note">${expanded ? `已显示全部 ${st.chapters.length} 章` : `共 ${st.chapters.length} 章，当前显示前 150 章`}</span>
            <button type="button" class="mini-btn" id="statsToggleChapters" aria-expanded="${expanded}" aria-controls="statsChapterList">${expanded ? '收起至前 150 章' : `展开全部 ${st.chapters.length} 章`}</button>
          </div>` : ''}
        <div class="stats-ch-list" id="statsChapterList">
          ${visibleChapters.length ? visibleChapters.map((c) => {
            const pct = Math.max(2, Math.round(((c.wordCount || 0) / st.chMax) * 100));
            const warn = c.wordCount === 0 || c.wordCount < 500 || c.wordCount > 6000;
            return `<button type="button" class="stats-ch-row" data-stats-open-entry="${escapeHtml(c.id)}">
              <span class="stats-ch-name">${escapeHtml(c.title || '无题')}</span>
              <span class="stats-ch-track"><i style="width:${pct}%;${warn ? 'background:var(--accent);' : ''}"></i></span>
              <span class="stats-ch-num">${c.wordCount || 0}</span>
            </button>`;
          }).join('') : `<p class="muted-note">本书暂无章节。</p>`}
        </div>
      ` : ''}
    `;
    $('#statsBookSelect', bodyEl)?.addEventListener('change', (e) => { selBookId = e.target.value; render(bodyEl, dlg); });
    $('#statsToggleChapters', bodyEl)?.addEventListener('click', () => {
      render(bodyEl, dlg, !expanded);
      $('#statsToggleChapters', bodyEl)?.focus({ preventScroll: true });
    });
    $$('[data-stats-open-entry]', bodyEl).forEach((btn) => btn.addEventListener('click', () => {
      const eid = btn.dataset.statsOpenEntry;
      const ent = store.state.entries[eid];
      dlg.close();
      if (ent?.bookId && checkBookUnlocked && !checkBookUnlocked(ent.bookId, () => navigate('editor', { entryId: eid }))) return;
      navigate('editor', { entryId: eid });
    }));
  };

  openModal({
    title: '写作统计与节奏分析',
    bodyHtml: `<div id="statsBodyWrap"></div>`,
    footerHtml: `<button type="submit" value="cancel" class="btn-primary">完成</button>`,
    onMount: (form, dlg) => render($('#statsBodyWrap', form), dlg),
  });
}
