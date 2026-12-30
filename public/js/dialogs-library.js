// Library, Book, Volume, Entry, Export, Trash, Snapshot & Batch-Renumber Dialogs for 墨笺 v2.0
import { STATUS_LABELS, KIND_LABELS } from './storage.js';
import { buildEpubBytes, buildDocxBytes, buildWordDocHtml, PLATFORM_PRESETS, formatForPlatform } from './epub.js';
import { STATUS_CODES } from './constants.js';
import { getCoverPreset } from './covers.js';
import { buildCoverPayload, coverStateFromBook, renderCoverEditorSection, openBookCoverDialog } from './cover-editor.js';
import { openStatsDialog } from './stats.js';
import { $, $$, safeShowModal, openModal, confirmModal } from './modals.js';
import {
  formatRelativeTime, formatNumber, escapeHtml, copyText,
  downloadTextFile, downloadBinaryFile, formatBookAsTxt, formatBookAsMarkdown,
} from './utils.js';

function bookDeleted(ctx, bookId) {
  ctx.onBookDeleted?.(bookId);
  if (ctx.ui.activeBookId === bookId) ctx.ui.activeBookId = null;
}

export function openExportBookModal(ctx, bookId) {
  const { store, toast } = ctx;
  const book = store.state.books[bookId];
  if (!book) return;
  const chapterVols = store.listVolumes(bookId, 'chapter');
  const curPlat = store.settings.exportPlatform || 'general';
  openModal({
    title: `导出 · ${book.title}`,
    bodyHtml: `
      <div class="field-label mono" style="margin-top:0;">导出格式</div>
      <div class="btn-row" style="margin-top:0.2rem;">
        <button type="button" class="btn-primary mono" data-exp-fmt="docx">.DOCX (真 Word)</button>
        <button type="button" class="btn-secondary mono" data-exp-fmt="epub">.EPUB 3 (含封面)</button>
        <button type="button" class="btn-secondary mono" data-exp-fmt="txt">.TXT</button>
        <button type="button" class="btn-secondary mono" data-exp-fmt="md">.MD</button>
      </div>
      <label for="expPlatSelect" class="field-label">TXT 平台排版规范</label>
      <select id="expPlatSelect" class="full-input">${Object.entries(PLATFORM_PRESETS).map(([k, v]) => `<option value="${k}" ${k === curPlat ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
      ${chapterVols.length ? `<div class="field-label" style="margin-top:0.85rem;">包含正文卷（全选时含未分卷，全部取消仅导出未分卷）</div>
      ${chapterVols.map((v) => `<label class="setting-row" style="justify-content:flex-start;gap:0.5rem;"><input type="checkbox" class="exp-vol-chk" value="${escapeHtml(v.id)}" checked /><span>${escapeHtml(v.title)}</span></label>`).join('')}` : ''}
      <p class="muted-note" style="margin-top:0.6rem;">.DOCX 为标准 OOXML 文档，Word / WPS 原生打开无警告；.EPUB 3 含独立卷扉页、二级目录与所见即所得封面。</p>
    `,
    footerHtml: `<button type="submit" value="cancel" class="btn-secondary">关闭</button>`,
    onMount: (form, dlg) => {
      $('#expPlatSelect', form)?.addEventListener('change', (e) => {
        store.updateSettings({ exportPlatform: e.target.value });
      });
      $$('[data-exp-fmt]', form).forEach((b) => b.addEventListener('click', () => {
        const fmt = b.dataset.expFmt;
        const selVols = new Set($$('.exp-vol-chk:checked', form).map((el) => el.value));
        const currentVols = store.listVolumes(bookId, 'chapter');
        const volIds = new Set(currentVols.map((v) => v.id));
        if (chapterVols.length !== currentVols.length || chapterVols.some((v) => !volIds.has(v.id))) {
          toast('分卷已变化，请重新打开导出窗口');
          return;
        }
        const vols = currentVols.filter((v) => selVols.has(v.id));
        const fullBook = vols.length === currentVols.length;
        const includeUnvolumed = fullBook || !vols.length;
        const allChs = store.listEntries({ bookId, kind: 'chapter' });
        const chapters = allChs.filter((e) => selVols.has(e.volumeId) || (includeUnvolumed && !volIds.has(e.volumeId)));
        const expected = Object.values(store.state.entries).filter((e) =>
          e?.bookId === bookId && e.kind === 'chapter' && store.isEntryVisible(e) &&
          (fullBook || (vols.length ? selVols.has(e.volumeId) : !volIds.has(e.volumeId)))).length;
        if (chapters.length !== expected || new Set(chapters.map((e) => e.id)).size !== expected) {
          toast('章节数量不一致，请重新检查分卷后再导出');
          return;
        }
        if (!chapters.length) { toast('所选范围没有正文章节'); return; }
        const baseName = book.title.replace(/[\\/:*?"<>|]/g, '_');

        if (fmt === 'txt') {
          const plat = $('#expPlatSelect', form)?.value || store.settings.exportPlatform || 'general';
          store.updateSettings({ exportPlatform: plat });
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

function refreshChangedEntries(ctx, ids) {
  const { ui, store, updateEditorWordCount } = ctx;
  for (const id of ids) ui.undoCache?.delete?.(id);
  if (ui.view === 'editor') {
    const cur = store.state.entries[ui.activeEntryId];
    if (cur && ids.has(cur.id)) {
      $('#editorTitleInput').value = cur.title || '';
      $('#editorTextarea').value = cur.content || '';
      ctx.resetUndo?.(cur.content);
      updateEditorWordCount?.();
    }
  } else {
    ctx.renderCurrentView?.();
  }
  ctx.renderSidebarTree?.();
  ctx.getSync()?.scheduleSync(300);
}

function reportBookRestore(ctx, bookId, result, message) {
  const ids = new Set(Object.values(ctx.store.state.entries).filter((e) => e.bookId === bookId).map((e) => e.id));
  refreshChangedEntries(ctx, ids);
  const copies = result.restoredClonedIds?.length || 0;
  if (copies) ctx.toast(`${message}。${copies} 篇已跨书移动的章节保留在当前作品中，并已在本书恢复为新副本`, 6000);
  else ctx.toast(message);
}

function previewOccurrence(text, start, query) {
  const end = start + query.length;
  // At most two UTF-16 units per code point, even for supplementary characters.
  const before = Array.from(text.slice(Math.max(0, start - 48), start)).slice(-24).join('');
  const after = Array.from(text.slice(end, end + 48)).slice(0, 24).join('');
  return `${start > before.length ? '…' : ''}${escapeHtml(before)}<mark class="hit">${escapeHtml(query)}</mark>${escapeHtml(after)}${end + after.length < text.length ? '…' : ''}`;
}

export function openBookFindReplaceModal(ctx, bookId) {
  const { store, toast } = ctx;
  const book = store.state.books[bookId];
  if (!book || book.deletedAt || book.purged) return;
  let scannedQuery = null;
  const occurrences = [];
  const entryRevs = new Map();
  openModal({
    title: `全书查找替换 · ${book.title}`,
    bodyHtml: `
      <label for="bfFind" class="field-label">查找词</label>
      <input id="bfFind" type="text" class="full-input" autofocus placeholder="例如：旧角色名" />
      <label for="bfRep" class="field-label">替换为</label>
      <input id="bfRep" type="text" class="full-input" placeholder="留空将删除勾选的词" />
      <div class="btn-row" role="group" aria-label="查找范围">
        <label><input type="checkbox" id="bfInContent" checked /> 正文</label>
        <label><input type="checkbox" id="bfInTitle" checked /> 标题</label>
        <label><input type="checkbox" id="bfExcludeMeta" /> 排除人物与设定</label>
      </div>
      <div class="btn-row"><button type="button" class="btn-secondary" id="bfPreviewBtn">扫描预览</button>
        <span id="bfCount" class="muted-note" aria-live="polite">请先扫描</span></div>
      <div id="bfHits" style="margin-top:0.65rem;max-height:36dvh;overflow-y:auto;overflow-wrap:anywhere;"></div>
    `,
    footerHtml: `<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" id="bfSubmit" class="btn-primary" disabled>替换勾选处</button>`,
    onMount: (form) => {
      const box = $('#bfHits', form), find = $('#bfFind', form);
      const submit = $('#bfSubmit', form), count = $('#bfCount', form);
      const updateCount = () => {
        const selected = $$('[data-occ-idx]:checked', box).length;
        count.textContent = scannedQuery === null ? '请先扫描' : `已选 ${selected} / 共 ${occurrences.length} 处`;
        submit.disabled = scannedQuery === null || !selected;
      };
      const invalidate = () => {
        scannedQuery = null;
        entryRevs.clear();
        occurrences.length = 0;
        box.replaceChildren();
        updateCount();
      };
      find.addEventListener('input', invalidate);
      $$('#bfInContent, #bfInTitle, #bfExcludeMeta', form).forEach((c) => c.addEventListener('change', invalidate));
      box.addEventListener('change', (event) => {
        const group = event.target.closest('[data-bf-group]');
        if (!group) return;
        const all = $('.bf-all', group);
        const checks = $$('[data-occ-idx]', group);
        if (event.target === all) checks.forEach((c) => { c.checked = all.checked; });
        const selected = checks.filter((c) => c.checked).length;
        all.checked = selected === checks.length;
        all.indeterminate = selected > 0 && !all.checked;
        updateCount();
      });
      $('#bfPreviewBtn', form).addEventListener('click', () => {
        invalidate();
        const q = find.value;
        if (!q) { box.textContent = '请先输入查找词。'; return; }
        const fields = [];
        if ($('#bfInTitle', form).checked) fields.push('title');
        if ($('#bfInContent', form).checked) fields.push('content');
        if (!fields.length) { box.textContent = '请勾选正文或标题。'; return; }
        const excludeMeta = $('#bfExcludeMeta', form).checked;
        const groups = [];
        for (const e of store.listEntries({ bookId })) {
          if (excludeMeta && e.kind !== 'chapter' && e.kind !== 'outline') continue;
          const rows = [];
          for (const field of fields) {
            const text = e[field] || '';
            for (let start = text.indexOf(q); start >= 0; start = text.indexOf(q, start + q.length)) {
              const idx = occurrences.length;
              occurrences.push({ id: e.id, field, start });
              rows.push(`<label class="setting-row" style="justify-content:flex-start;gap:0.5rem;">
                <input type="checkbox" data-occ-idx="${idx}" checked />
                <span><small>${field === 'title' ? '标题' : '正文'} · </small>${previewOccurrence(text, start, q)}</span>
              </label>`);
            }
          }
          if (!rows.length) continue;
          entryRevs.set(e.id, e.rev || 1);
          groups.push(`<section data-bf-group><label class="setting-row" style="justify-content:flex-start;gap:0.5rem;">
            <input type="checkbox" class="bf-all" checked /><strong>${escapeHtml(e.title || '无题')} · ${rows.length} 处</strong>
          </label>${rows.join('')}</section>`);
        }
        scannedQuery = q;
        box.innerHTML = groups.join('') || '<p class="muted-note">未找到命中。</p>';
        updateCount();
      });
    },
    onSubmit: async (form, dlg) => {
      const submit = $('#bfSubmit', form);
      const q = $('#bfFind', form).value, rep = $('#bfRep', form).value;
      if (submit.disabled || !q || q !== scannedQuery) return false;
      if (q === rep) { toast('查找词与替换词相同'); return false; }
      const targets = new Map();
      for (const checkbox of $$('[data-occ-idx]:checked', form)) {
        const hit = occurrences[Number(checkbox.dataset.occIdx)];
        if (!targets.has(hit.id)) targets.set(hit.id, []);
        targets.get(hit.id).push(hit);
      }
      if (!targets.size) { submit.disabled = true; return false; }
      const controls = $$('input, button', form);
      controls.forEach((el) => { el.disabled = true; });
      try {
        const bkSnap = await store.saveBookSnapshot(bookId, `全书替换前 (${q}→${rep})`);
        if (!bkSnap) { toast('无法保存整书快照，已取消替换'); return false; }
        if (!dlg.open || !form.contains(submit)) return false;

        const changed = new Set();
        let total = 0;
        for (const [id, hits] of targets) {
          const live = store.state.entries[id];
          if (!store.isEntryVisible(live) || live.bookId !== bookId || (live.rev || 1) !== entryRevs.get(id)
            || hits.some(({ field, start }) => !live[field]?.startsWith(q, start))) continue;
          // DOM order matches the scan. Build each field backwards without copying the whole string per hit.
          const patch = {};
          for (const field of ['title', 'content']) {
            const parts = [];
            const text = live[field] || '';
            let end = text.length;
            for (let i = hits.length - 1; i >= 0; i--) {
              const hit = hits[i];
              if (hit.field !== field) continue;
              parts.push(text.slice(hit.start + q.length, end), rep);
              end = hit.start;
            }
            if (parts.length) patch[field] = text.slice(0, end) + parts.reverse().join('');
          }
          store.updateEntry(id, patch);
          changed.add(id);
          total += hits.length;
        }
        if (!changed.size) { toast('所选条目已变更，已全部跳过，请重新扫描'); return false; }
        refreshChangedEntries(ctx, changed);
        const skipped = targets.size - changed.size;
        openModal({
          title: `已替换 ${changed.size} 篇，共 ${total} 处`,
          bodyHtml: `${skipped ? `<p class="error-note">${skipped} 篇在扫描后发生变化，已跳过，请重新扫描。</p>` : ''}
            <p class="muted-note">已保存整书快照。撤销会将整本书恢复到替换前的状态。</p>`,
          footerHtml: `<button type="submit" value="ok" class="btn-secondary" id="bfUndo">撤销本次替换</button><button type="submit" value="cancel" class="btn-primary" autofocus>完成</button>`,
          onSubmit: async (undoForm) => {
            const undo = $('#bfUndo', undoForm);
            if (undo.disabled) return false;
            undo.disabled = true;
            try {
              const result = await store.restoreBookSnapshot(bkSnap.id);
              if (!result || result.ok === false) throw new Error(result?.error || '无法读取替换前快照');
              reportBookRestore(ctx, bookId, result, '已撤销本次替换');
            } catch (err) {
              toast(`撤销失败，${err.message}`);
              undo.disabled = false;
              return false;
            }
          },
        });
      } catch (err) {
        toast(`替换失败，${err.message}`);
      } finally {
        controls.forEach((el) => { el.disabled = false; });
      }
      return false;
    },
  });
}

export function openRenumberChaptersDialog(ctx, bookId, volumeId = undefined) {
  const { store, getSync, toast, renderCurrentView, renderSidebarTree } = ctx;
  const book = store.state.books[bookId];
  if (!book) return;
  const vol = volumeId ? store.state.volumes[volumeId] : null;
  const chapters = volumeId !== undefined
    ? store.listEntries({ bookId, volumeId, kind: 'chapter' })
    : store.listEntries({ bookId, kind: 'chapter' });
  if (!chapters.length) { toast('暂无可重排的正文章节'); return; }
  openModal({
    title: vol ? `重排章号 · ${vol.title}` : `全书重排章号 · ${book.title}`,
    bodyHtml: `<p class="muted-note" style="margin-top:0;">将保留每章原副标题（如「雾起」），自动整理为连续的「第X章 副标题」。操作前会自动留存一份整书快照。</p>
      <label for="rnStart" class="field-label">起始章号</label>
      <input id="rnStart" type="number" min="1" step="1" class="full-input mono" value="1" />
      <label for="rnPad" class="field-label">数字格式</label>
      <select id="rnPad" class="full-input">
        <option value="0">简洁数字（第1章、第2章…）</option>
        <option value="3">三位补零（第001章、第002章…）</option>
      </select>
      <p class="muted-note" style="margin-top:0.55rem;">共涉及 <strong>${chapters.length}</strong> 章。</p>`,
    footerHtml: `<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">留底快照并重排</button>`,
    onSubmit: async (form) => {
      const startAt = Math.max(1, Number($('#rnStart', form).value) || 1);
      const padDigits = Number($('#rnPad', form).value) || 0;
      await store.saveBookSnapshot(bookId, '重排章号前自动留档');
      const r = store.renumberChapters(bookId, { volumeId, startAt, padDigits });
      await store.flush();
      getSync()?.scheduleSync(300);
      toast(`已重排 ${r.changed} / ${r.total} 章标题`);
      renderCurrentView();
      renderSidebarTree();
    },
  });
}

export function openChapterMetaDialog(ctx, entryId) {
  const { store, getSync, toast, updateEditorWordCount } = ctx;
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
      getSync()?.scheduleSync(300); updateEditorWordCount?.(); toast('已保存章节元信息');
    },
  });
}

export function openAddRelationDialog(ctx, bookId) {
  const { store, getSync, toast, renderBookView } = ctx;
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
      getSync()?.scheduleSync(300); toast('已保存关系标签'); renderBookView();
    },
  });
}

export async function openBookSnapshotsModal(ctx, bookId) {
  const { store, toast } = ctx;
  const book = store.state.books[bookId]; if (!book) return;
  const snaps = await store.listBookSnapshots(bookId);
  openModal({
    title: `整书快照 · ${book.title}`,
    bodyHtml: `<p class="muted-note">可一键将整本书的卷与章节回滚至某个历史时刻（回滚前会自动留档当前状态，快照后新增章节将安全移入回收站，最多保留 12 份）。</p>
      <div class="btn-row" style="margin:0 0 0.7rem;"><button type="button" class="btn-primary" id="saveBookSnapNowBtn">+ 立即存整书快照</button></div>
      <div style="max-height:42dvh;overflow-y:auto;background:var(--surface);border-radius:12px;padding:0.2rem 0.65rem;">
        ${snaps.length ? snaps.map((s) => `<div class="setting-row" style="padding:0.5rem 0.6rem;">
          <div><strong>${escapeHtml(s.label || '快照')}</strong><div class="muted-note mono" style="margin:0;font-size:0.72rem;">${formatRelativeTime(s.createdAt)} · ${s.chapterCount} 章 · ${formatNumber(s.wordCount)} 字</div></div>
          <button type="button" class="mini-btn" data-restore-bsnap="${escapeHtml(s.id)}">回滚</button>
        </div>`).join('') : `<p class="muted-note" style="padding:0.65rem;">暂无整书快照。</p>`}
      </div>`,
    footerHtml: `<button type="submit" value="cancel" class="btn-secondary">关闭</button>`,
    onMount: (form, dlg) => {
      $('#saveBookSnapNowBtn', form)?.addEventListener('click', async () => {
        await store.saveBookSnapshot(bookId, '手动整书快照');
        toast('已存整书快照'); dlg.close(); openBookSnapshotsModal(ctx, bookId);
      });
      $$('[data-restore-bsnap]', form).forEach((btn) => btn.addEventListener('click', async () => {
        if (!await confirmModal('回滚整本书', '将恢复该快照中的分卷与章节内容（当前状态会先自动存一份快照，快照后新建章节移入回收站）。确定继续吗？', '回滚')) return;
        const r = await store.restoreBookSnapshot(btn.dataset.restoreBsnap);
        if (!r || r.ok === false) { toast(r?.error || '无法恢复整书快照'); return; }
        dlg.close();
        reportBookRestore(ctx, bookId, r, `已回滚 ${r.chapters} 章 / ${formatNumber(r.words)} 字`);
      }));
    },
  });
}

export function openBookDialog(ctx, editBookId = null) {
  const { store, getSync, tap, toast, navigate, renderCurrentView, renderSidebarTree } = ctx;
  const existing = editBookId ? store.state.books[editBookId] : null;
  const bookIdx = existing ? Math.max(0, store.listBooks().findIndex((b) => b.id === editBookId)) : store.listBooks().length;
  const coverState = coverStateFromBook(existing, bookIdx);
  const initAuthor = existing ? (existing.author || '') : (store.settings.defaultAuthor || '');
  openModal({
    title: existing ? '编辑作品' : '新建作品',
    bodyHtml: `<label for="btI" class="field-label" style="margin-top:0;">书名</label><input id="btI" type="text" class="full-input" autofocus value="${escapeHtml(existing?.title || '')}" placeholder="例如：长夜渡" required />
      <label for="bsI" class="field-label">副题 / 一句话备忘</label><input id="bsI" type="text" class="full-input" value="${escapeHtml(existing?.subtitle || '')}" />
      <label for="baI" class="field-label">作者署名（过长自动分行，也可在封面高级微调用 | 手动换行）</label><input id="baI" type="text" class="full-input" value="${escapeHtml(initAuthor)}" placeholder="例如：笔名" />
      <label for="bwI" class="field-label">目标字数</label><input id="bwI" type="number" class="full-input mono" min="1000" step="1000" value="${existing?.targetWords || 100000}" />
      <details class="details-box" style="margin:0.75rem 0 0.3rem;padding:0.2rem 0.7rem;background:var(--surface);box-shadow:none;" ${existing ? '' : 'open'}>
        <summary style="min-block-size:38px;font-size:0.82rem;"><span>封面样式与文字位置</span><span class="muted-note" style="margin:0;font-size:0.72rem;" id="coverPickSummary">${escapeHtml(getCoverPreset(coverState.preset).name)}</span></summary>
        <div id="bookDialogCoverBox" style="padding:0.4rem 0 0.55rem;"></div>
      </details>
      <label class="setting-row" style="border-bottom:0;margin-top:0.2rem;"><span>私密作品加锁（打开时验证应用密码）</span><input id="bLockChk" type="checkbox" ${existing?.locked ? 'checked' : ''} /></label>`,
    footerHtml: `${existing ? `<button type="button" class="btn-danger" id="mDelBookBtn" style="margin-inline-end:auto;">删除</button>` : ''}<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">${existing ? '保存' : '创建并落笔'}</button>`,
    onMount: (form, dlg) => {
      const updatePrev = renderCoverEditorSection(coverState, $('#bookDialogCoverBox', form), {
        onChange: () => { const sum = $('#coverPickSummary', form); if (sum) sum.textContent = (coverState.image || coverState.imageHash) ? '自定义图片' : getCoverPreset(coverState.preset).name; },
        getMeta: () => ({ title: $('#btI', form)?.value.trim() || '新书', author: $('#baI', form)?.value.trim() || '' }),
        tap, toast, store,
      });
      $('#btI', form)?.addEventListener('input', updatePrev);
      $('#baI', form)?.addEventListener('input', updatePrev);
      $('#mDelBookBtn', form)?.addEventListener('click', async () => {
        if (await confirmModal('删除作品', `确定将《${existing.title}》移入回收站吗？`, '删除', true)) {
          store.deleteBook(existing.id); bookDeleted(ctx, existing.id); await store.flush();
          dlg.close(); getSync()?.scheduleSync(300); toast('已移入回收站'); if (ctx.ui.view !== 'shelf') navigate('shelf'); else renderCurrentView();
        }
      });
    },
    onSubmit: (form) => {
      const title = $('#btI', form).value.trim(); if (!title) return false;
      const author = $('#baI', form).value.trim();
      const locked = Boolean($('#bLockChk', form)?.checked);
      const cover = buildCoverPayload(coverState);
      if (locked && !store.settings.appLockHash) toast('提示：请先在「设置 → 密码锁」中启用应用密码');
      if (existing) {
        store.updateBook(existing.id, { title, subtitle: $('#bsI', form).value.trim(), author, locked, cover, targetWords: Number($('#bwI', form).value) || 100000 });
        getSync()?.scheduleSync(300); renderCurrentView(); renderSidebarTree();
      } else {
        const { book, firstVolId } = store.createBook({ title, subtitle: $('#bsI', form).value.trim(), author, locked, cover, targetWords: Number($('#bwI', form).value) || 100000 });
        const ch = store.createEntry({ bookId: book.id, volumeId: firstVolId, title: '第一章', content: store.settings.autoIndent ? '　　' : '', kind: 'chapter', status: 'wip' }, { trackWords: false });
        getSync()?.scheduleSync(300); navigate('editor', { bookId: book.id, entryId: ch.id });
      }
    },
  });
}

export function openBookActionSheet(ctx, bookId) {
  const { store, getSync, tap, toast, navigate, renderCurrentView, renderSidebarTree, checkBookUnlocked, createAndOpenEntry } = ctx;
  const book = store.state.books[bookId];
  const dlg = $('#bookActionDialog');
  const box = $('#bookActionContent');
  if (!book || book.deletedAt || !dlg || !box || dlg.open) return;
  const allBooks = store.listBooks();
  const idx = allBooks.findIndex((b) => b.id === bookId);
  const wc = store.bookWordCount(bookId);
  const chCount = store.listEntries({ bookId, kind: 'chapter' }).length;
  const curStatus = book.bookStatus || 'serial';
  $('#bookActionTitle').textContent = book.title || '作品';
  $('#bookActionMeta').textContent = `${formatNumber(wc)} 字 · ${chCount} 章`;
  box.innerHTML = `
    <div class="action-sheet-status" role="group" aria-label="作品状态">
      ${[['serial', '连载中'], ['done', '已完结'], ['paused', '搁置']].map(([st, lbl]) =>
        `<button type="button" data-ba-status="${st}" aria-pressed="${curStatus === st}">${lbl}</button>`
      ).join('')}
    </div>
    <div class="action-sheet-list">
      <button type="button" class="action-sheet-btn" data-ba="open">打开目录</button>
      <button type="button" class="action-sheet-btn" data-ba="new-ch">新建一章</button>
      <hr class="action-sheet-sep" />
      <button type="button" class="action-sheet-btn" data-ba="pin">${book.pinned ? '取消置顶' : '置顶此书'}</button>
      <button type="button" class="action-sheet-btn" data-ba="up" ${idx <= 0 ? 'disabled' : ''}>书架上移</button>
      <button type="button" class="action-sheet-btn" data-ba="down" ${idx < 0 || idx >= allBooks.length - 1 ? 'disabled' : ''}>书架下移</button>
      <hr class="action-sheet-sep" />
      <button type="button" class="action-sheet-btn" data-ba="cover">封面与排版</button>
      <button type="button" class="action-sheet-btn" data-ba="stats">本作统计</button>
      <button type="button" class="action-sheet-btn" data-ba="export">导出作品</button>
      <button type="button" class="action-sheet-btn" data-ba="snapshots">整书快照</button>
      <button type="button" class="action-sheet-btn" data-ba="edit">编辑书名、简介与目标</button>
      <hr class="action-sheet-sep" />
      <button type="button" class="action-sheet-btn danger" data-ba="delete">移入回收站</button>
    </div>`;
  $$('[data-ba-status]', box).forEach((b) => b.addEventListener('click', () => {
    const st = b.dataset.baStatus;
    store.updateBook(bookId, { bookStatus: st });
    tap('light'); getSync()?.scheduleSync(300);
    toast(`已设为${st === 'done' ? '已完结' : st === 'paused' ? '搁置' : '连载中'}`);
    dlg.close(); renderCurrentView();
  }));
  $$('[data-ba]', box).forEach((b) => b.addEventListener('click', async () => {
    if (!dlg.open) return;
    const act = b.dataset.ba;
    dlg.close();
    const curBook = store.state.books[bookId];
    if (!curBook || curBook.deletedAt) return;
    if (act === 'open') { if (checkBookUnlocked(bookId, () => navigate('book', { bookId, bookTab: 'chapter' }))) navigate('book', { bookId, bookTab: 'chapter' }); }
    else if (act === 'new-ch') { if (checkBookUnlocked(bookId, () => createAndOpenEntry(bookId, null, 'chapter'))) createAndOpenEntry(bookId, null, 'chapter'); }
    else if (act === 'pin') {
      store.updateBook(bookId, { pinned: !curBook.pinned });
      tap('light'); getSync()?.scheduleSync(300);
      toast(curBook.pinned ? '已取消置顶' : '已置顶');
      renderCurrentView(); renderSidebarTree();
    }
    else if (act === 'up' || act === 'down') {
      if (store.moveBookOrder(bookId, act === 'up' ? -1 : 1)) {
        tap('light'); getSync()?.scheduleSync(300);
        renderCurrentView(); renderSidebarTree();
      }
    }
    else if (act === 'cover') { if (checkBookUnlocked(bookId, () => openBookCoverDialog(bookId, { store, sync: getSync(), tap, toast, renderCurrentView }))) openBookCoverDialog(bookId, { store, sync: getSync(), tap, toast, renderCurrentView }); }
    else if (act === 'stats') { if (checkBookUnlocked(bookId, () => openStatsDialog({ store, navigate, initialBookId: bookId, checkBookUnlocked }))) openStatsDialog({ store, navigate, initialBookId: bookId, checkBookUnlocked }); }
    else if (act === 'export') { if (checkBookUnlocked(bookId, () => openExportBookModal(ctx, bookId))) openExportBookModal(ctx, bookId); }
    else if (act === 'snapshots') { if (checkBookUnlocked(bookId, () => openBookSnapshotsModal(ctx, bookId))) openBookSnapshotsModal(ctx, bookId); }
    else if (act === 'edit') { if (checkBookUnlocked(bookId, () => openBookDialog(ctx, bookId))) openBookDialog(ctx, bookId); }
    else if (act === 'delete') {
      const doDel = async () => {
        if (await confirmModal('删除作品', `确定将《${curBook.title}》移入回收站吗？`, '删除', true)) {
          store.deleteBook(bookId); bookDeleted(ctx, bookId); await store.flush(); getSync()?.scheduleSync(300); toast('已移入回收站'); renderCurrentView(); renderSidebarTree();
        }
      };
      if (checkBookUnlocked(bookId, doDel)) await doDel();
    }
  }));
  safeShowModal(dlg);
}

export function openNewVolumeDialog(ctx, bookId, kind) {
  const { store, getSync, renderBookView } = ctx;
  openModal({
    title: `新建${KIND_LABELS[kind] || ''}分卷`,
    bodyHtml: `<label for="nvT" class="field-label">卷名</label><input id="nvT" type="text" class="full-input" autofocus required />`,
    onSubmit: (form) => { const t = $('#nvT', form).value.trim(); if (!t) return false; store.createVolume({ bookId, title: t, kind }); getSync()?.scheduleSync(300); renderBookView(); },
  });
}

export async function openDeleteVolumeDialog(ctx, volId) {
  const { store, getSync, toast, renderBookView, renderSidebarTree } = ctx;
  const v = store.state.volumes[volId];
  if (!v || v.deletedAt) return;
  const inside = store.listEntries({ bookId: v.bookId, volumeId: volId });
  if (!inside.length) {
    if (await confirmModal('删除分卷', `确定删除空分卷「${v.title}」吗？`, '删除', true)) {
      store.deleteVolume(volId); await store.flush(); getSync()?.scheduleSync(300); toast('已删除分卷'); renderBookView();
    }
    return;
  }
  const otherVols = store.listVolumes(v.bookId, v.kind).filter((x) => x.id !== volId);
  openModal({
    title: `删除分卷 · ${v.title}`,
    bodyHtml: `<p class="muted-note" style="color:var(--ink);">此卷内有 <strong>${inside.length}</strong> 篇内容，请选择处理方式：</p>
      ${otherVols.length ? `<label for="dvTarget" class="field-label">仅删分卷，将内容移至</label><select id="dvTarget" class="full-input">${otherVols.map((o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.title)}</option>`).join('')}</select>` : `<p class="muted-note">没有其他同类型分卷；选择「保留内容并删卷」会把这些章节留在「未分卷」中。</p>`}`,
    footerHtml: `<button type="button" class="btn-danger" id="dvTrashAllBtn" style="margin-inline-end:auto;">连同 ${inside.length} 篇移入回收站</button>
      <button type="submit" value="cancel" class="btn-secondary">取消</button>
      <button type="submit" value="ok" class="btn-primary">保留内容并删卷</button>`,
    onMount: (form, dlg) => {
      $('#dvTrashAllBtn', form)?.addEventListener('click', async () => {
        store.deleteVolume(volId, { mode: 'trash' });
        await store.flush(); getSync()?.scheduleSync(300); dlg.close();
        toast(`已删卷并移入回收站 ${inside.length} 篇`); renderBookView(); renderSidebarTree();
      });
    },
    onSubmit: async (form) => {
      const targetId = $('#dvTarget', form)?.value || null;
      store.deleteVolume(volId, { mode: 'keep', targetVolumeId: targetId });
      await store.flush(); getSync()?.scheduleSync(300);
      toast(targetId ? `已删卷，${inside.length} 篇已移入目标卷` : `已删卷，${inside.length} 篇已设为未分卷`);
      renderBookView(); renderSidebarTree();
    },
  });
}

export function openRenameEntryDialog(ctx, entryId) {
  const { store, getSync, toast, renderCurrentView, renderSidebarTree } = ctx;
  const entry = store.state.entries[entryId];
  if (!entry) return;
  openModal({
    title: '重命名',
    bodyHtml: `<label for="reTitleI" class="field-label">标题</label><input id="reTitleI" type="text" class="full-input" value="${escapeHtml(entry.title || '')}" autofocus required />`,
    onSubmit: async (form) => {
      const next = $('#reTitleI', form).value.trim();
      if (!next) return false;
      store.updateEntry(entryId, { title: next });
      await store.flush(); getSync()?.scheduleSync(300); toast('已重命名'); renderCurrentView(); renderSidebarTree();
    },
  });
}

export function openMoveEntryDialog(ctx, entryId) {
  const { store, getSync, toast, renderCurrentView, renderSidebarTree } = ctx;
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
      getSync()?.scheduleSync(300); toast('已移动'); renderCurrentView(); renderSidebarTree();
    },
  });
}

export function openEntryActionSheet(ctx, entryId) {
  const { store, getSync, tap, toast, navigate, renderCurrentView, renderSidebarTree } = ctx;
  const entry = store.state.entries[entryId];
  const dlg = $('#entryActionDialog');
  const box = $('#entryActionContent');
  if (!entry || entry.deletedAt || entry.purged || !dlg || !box || dlg.open) return;
  const siblings = store.listEntries({ bookId: entry.bookId, volumeId: entry.volumeId, kind: entry.kind });
  const idx = siblings.findIndex((x) => x.id === entryId);
  const isCh = entry.kind === 'chapter';
  $('#entryActionTitle').textContent = entry.title || '无题';
  $('#entryActionMeta').textContent = `${entry.wordCount || 0} 字 · ${STATUS_CODES[entry.status] || '草稿'} · ${formatRelativeTime(entry.updatedAt)}`;

  box.innerHTML = `
    <div class="action-sheet-status" role="group" aria-label="写作状态">
      ${[['draft', '草稿'], ['wip', '写作中'], ['done', '已完成']].map(([st, lbl]) =>
        `<button type="button" data-ea-status="${st}" aria-pressed="${(entry.status || 'draft') === st}">${lbl}</button>`
      ).join('')}
    </div>
    <div class="action-sheet-list">
      <button type="button" class="action-sheet-btn" data-ea="open">打开编辑</button>
      <button type="button" class="action-sheet-btn" data-ea="rename">重命名标题</button>
      ${isCh ? `<button type="button" class="action-sheet-btn" data-ea="meta">摘要、视角与故事时间</button>` : ''}
      <hr class="action-sheet-sep" />
      <button type="button" class="action-sheet-btn" data-ea="insert-before">在上方新建</button>
      <button type="button" class="action-sheet-btn" data-ea="insert-after">在下方新建</button>
      <button type="button" class="action-sheet-btn" data-ea="duplicate">复制一份副本</button>
      <button type="button" class="action-sheet-btn" data-ea="move">移动到其他分卷或作品</button>
      <hr class="action-sheet-sep" />
      <button type="button" class="action-sheet-btn" data-ea="copy">复制纯文本</button>
      <button type="button" class="action-sheet-btn" data-ea="export">导出本章 (.txt)</button>
      <button type="button" class="action-sheet-btn" data-ea="up" ${idx <= 0 ? 'disabled' : ''}>上移一位</button>
      <button type="button" class="action-sheet-btn" data-ea="down" ${idx < 0 || idx >= siblings.length - 1 ? 'disabled' : ''}>下移一位</button>
      <hr class="action-sheet-sep" />
      <button type="button" class="action-sheet-btn danger" data-ea="delete">移入回收站</button>
    </div>
  `;

  $$('[data-ea-status]', box).forEach((b) => b.addEventListener('click', () => {
    const st = b.dataset.eaStatus;
    store.updateEntry(entryId, { status: st });
    tap('light'); getSync()?.scheduleSync(300);
    toast(`已设为${STATUS_LABELS[st]}`);
    dlg.close(); renderCurrentView();
  }));

  $$('[data-ea]', box).forEach((b) => b.addEventListener('click', async () => {
    if (!dlg.open) return;
    const act = b.dataset.ea;
    dlg.close();
    const curEntry = store.state.entries[entryId];
    if (!curEntry || curEntry.deletedAt || curEntry.purged) return;
    if (act === 'open') return navigate('editor', { entryId });
    if (act === 'rename') return openRenameEntryDialog(ctx, entryId);
    if (act === 'meta') return openChapterMetaDialog(ctx, entryId);
    if (act === 'insert-before' || act === 'insert-after') {
      const created = store.insertEntryRelative(entryId, act === 'insert-before' ? 'before' : 'after');
      if (created) { getSync()?.scheduleSync(300); navigate('editor', { bookId: created.bookId, entryId: created.id }); setTimeout(() => { const ti = $('#editorTitleInput'); ti?.focus(); ti?.select?.(); }, 50); }
      return;
    }
    if (act === 'duplicate') {
      const copy = store.duplicateEntry(entryId);
      if (copy) { await store.flush(); getSync()?.scheduleSync(300); toast('已生成副本'); renderCurrentView(); renderSidebarTree(); }
      return;
    }
    if (act === 'move') return openMoveEntryDialog(ctx, entryId);
    if (act === 'copy') { toast((await copyText(`${curEntry.title ? `${curEntry.title}\n\n` : ''}${curEntry.content || ''}`)) ? '已复制纯文本' : '复制失败'); return; }
    if (act === 'export') {
      const fname = `${String(curEntry.title || '章节').replace(/[\\/:*?"<>|]/g, '_')}.txt`;
      downloadTextFile(fname, `${curEntry.title ? `${curEntry.title}\n\n` : ''}${curEntry.content || ''}`, 'text/plain;charset=utf-8');
      toast('已导出 .txt');
      return;
    }
    if (act === 'up' || act === 'down') {
      if (store.moveEntryOrder(entryId, act === 'up' ? -1 : 1)) { tap('light'); getSync()?.scheduleSync(300); renderCurrentView(); }
      return;
    }
    if (act === 'delete') {
      if (await confirmModal('移入回收站', `确定删除《${curEntry.title || '无题'}》？`, '删除', true)) {
        store.softDeleteEntry(entryId); await store.flush(); getSync()?.scheduleSync(300); toast('已移入回收站'); renderCurrentView(); renderSidebarTree();
      }
    }
  }));

  safeShowModal(dlg);
}

export function openGlobalTrashModal(ctx) {
  const { store, getSync, ui, toast, renderCurrentView, renderSidebarTree } = ctx;
  const deletedBooks = store.listTrashBooks();
  const deleted = store.listTrash();
  const totalCount = deletedBooks.length + deleted.length;
  const booksHtml = deletedBooks.map((b) => `<div class="snap-card"><div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;"><strong>${b.locked ? '🔒 ' : ''}${escapeHtml(b.title || '未命名作品')}</strong><span class="btn-row" style="margin:0;"><button type="button" class="mini-btn" data-restore-book="${escapeHtml(b.id)}">恢复</button><button type="button" class="mini-btn" style="color:var(--accent);" data-purge-book="${escapeHtml(b.id)}">彻底删除</button></span></div><div class="muted-note">删除于 ${formatRelativeTime(b.deletedAt)}</div></div>`).join('');
  const entriesHtml = deleted.map((e) => {
    const b = e.bookId ? store.state.books[e.bookId] : null;
    const masked = Boolean(b?.locked && store.settings.appLockHash && !ui.unlockedBooks?.has(b.id));
    return `<div class="snap-card"><div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;"><strong>${masked ? '🔒 已加锁章节' : escapeHtml(e.title || '无题')}</strong><span class="btn-row" style="margin:0;"><button type="button" class="mini-btn" data-restore-modal="${escapeHtml(e.id)}">恢复</button><button type="button" class="mini-btn" style="color:var(--accent);" data-purge-modal="${escapeHtml(e.id)}">彻底删除</button></span></div><div class="muted-note">${e.wordCount || 0} 字 · ${formatRelativeTime(e.deletedAt)}</div></div>`;
  }).join('');
  openModal({
    title: `回收站 (${totalCount})`,
    bodyHtml: totalCount ? `${booksHtml}${entriesHtml}` : `<p class="muted-note">回收站为空。</p>`,
    footerHtml: totalCount
      ? `<button type="button" class="btn-danger" id="modalEmptyTrashBtn" style="margin-inline-end:auto;">清空全部</button><button type="submit" value="ok" class="btn-primary">关闭</button>`
      : `<button type="submit" value="ok" class="btn-primary">关闭</button>`,
    onMount: (form, dlg) => {
      $$('[data-restore-book]', form).forEach((b) => b.addEventListener('click', async () => { store.restoreBook(b.dataset.restoreBook); await store.flush(); getSync()?.scheduleSync(300); toast('已恢复作品'); dlg.close(); renderCurrentView(); renderSidebarTree(); }));
      $$('[data-purge-book]', form).forEach((b) => b.addEventListener('click', async () => {
        if (await confirmModal('彻底删除作品', '彻底删除该作品、所有章节及其全部历史快照后无法找回！', '彻底删除', true)) {
          store.purgeBook(b.dataset.purgeBook); bookDeleted(ctx, b.dataset.purgeBook); await store.flush(); getSync()?.scheduleSync(300); toast('已彻底删除'); dlg.close(); renderCurrentView(); renderSidebarTree();
        }
      }));
      $$('[data-restore-modal]', form).forEach((b) => b.addEventListener('click', async () => { store.restoreEntry(b.dataset.restoreModal); await store.flush(); getSync()?.scheduleSync(300); toast('已恢复'); dlg.close(); renderCurrentView(); renderSidebarTree(); }));
      $$('[data-purge-modal]', form).forEach((b) => b.addEventListener('click', async () => {
        if (await confirmModal('彻底删除', '彻底删除该条目及全部历史快照后无法找回！', '彻底删除', true)) {
          store.purgeEntry(b.dataset.purgeModal); await store.flush(); getSync()?.scheduleSync(300); toast('已彻底删除'); dlg.close(); renderCurrentView();
        }
      }));
      $('#modalEmptyTrashBtn', form)?.addEventListener('click', async () => {
        if (await confirmModal('清空回收站', '彻底删除后无法找回（含关联历史快照），确定清空吗？', '全部清除', true)) {
          const purgedBooks = store.listTrashBooks();
          const n = store.emptyTrash();
          purgedBooks.forEach((book) => bookDeleted(ctx, book.id));
          await store.flush(); dlg.close(); getSync()?.scheduleSync(300); toast(`已彻底删除 ${n} 项`); renderCurrentView(); renderSidebarTree();
        }
      });
    },
  });
}
