// Interactive Cover Editor dialog for 墨笺 v2.0
// Adds focal cropY, scrim opacity, title fontScale, SHA-256 media store integration & 800×1120 HD JPG export!
import {
  COVER_CATEGORIES, COVER_PRESETS, COVER_POSITIONS, getCoverPreset,
  resolveBookCover, renderBookCoverInnerHtml, renderCoverPresetSwatchHtml,
  buildCoverStyleAttr, loadCoverImageFile, cropCoverImage, toPos, exportCoverAsJpgBytes,
} from './covers.js';
import { escapeHtml, downloadBinaryFile } from './utils.js';
import { $, $$, openModal } from './modals.js';

export function buildCoverPayload(state) {
  return {
    preset: state.preset,
    pos: state.pos,
    dir: state.dir,
    showAuthor: Boolean(state.showAuthor),
    showRule: state.showRule !== false,
    authorSuffix: state.authorSuffix || '',
    customBg: state.customBg || '',
    customFg: state.customFg || '',
    customAccent: state.customAccent || '',
    titleBreak: state.titleBreak || '',
    authorBreak: state.authorBreak || '',
    image: state.imageHash ? '' : (state.image || ''),
    imageHash: state.imageHash || '',
    hideOverlayText: Boolean(state.hideOverlayText && (state.image || state.imageHash)),
    scrim: Number.isFinite(Number(state.scrim)) ? Number(state.scrim) : 36,
    fontScale: Number.isFinite(Number(state.fontScale)) ? Number(state.fontScale) : 100,
    cropY: toPos(state.cropY),
  };
}

export function coverStateFromBook(book, fallbackIdx = 0) {
  const r = resolveBookCover(book, fallbackIdx);
  return {
    cat: 'all',
    preset: r.presetId,
    pos: r.pos,
    dir: r.dir,
    showAuthor: r.showAuthor,
    showRule: r.showRule,
    authorSuffix: r.authorSuffix,
    customBg: r.customBg,
    customFg: r.customFg,
    customAccent: r.customAccent,
    titleBreak: r.titleBreak,
    authorBreak: r.authorBreak,
    image: r.image,
    imageHash: r.imageHash,
    hideOverlayText: r.hideOverlayText,
    scrim: r.scrim,
    fontScale: r.fontScale,
    cropY: r.cropY,
  };
}

export function renderCoverEditorSection(state, container, { onChange, getMeta, tap, toast, store }) {
  // Keep the uncropped image in this editing session only, outside the book payload.
  let editingRawImage = null;
  let uploadId = 0;
  const releaseSource = () => {
    uploadId++;
    editingRawImage = null;
  };
  container.closest?.('dialog')?.addEventListener('close', releaseSource, { once: true });
  const clearImage = () => {
    releaseSource();
    state.image = '';
    state.imageHash = '';
    state.hideOverlayText = false;
  };
  const setCrop = (source, cropY) => {
    state.image = cropCoverImage(source, cropY);
    state.imageHash = '';
    editingRawImage = source;
  };
  const storeCrop = async () => {
    if (!editingRawImage || !store?.putMediaDataUrl) return;
    const image = state.image;
    try {
      const hash = await store.putMediaDataUrl(image);
      // The user may have adjusted the crop again while the media write was pending.
      if (state.image === image && hash) state.imageHash = hash;
    } catch {
      if (state.image === image) toast?.('封面附件保存失败，将随作品保存图片');
    }
  };

  const render = () => {
    const meta = getMeta ? getMeta() : { title: '未命名', author: '' };
    const filtered = COVER_PRESETS.filter((p) => state.cat === 'all' || p.genre === state.cat);
    const mockBook = { title: meta.title || '新书', author: meta.author || '', cover: buildCoverPayload(state) };
    const basePreset = getCoverPreset(state.preset);
    const curBg = state.customBg || basePreset.bg;
    const curFg = state.customFg || basePreset.fg;
    const curAcc = state.customAccent || basePreset.accent;
    const hasImg = Boolean(state.image || state.imageHash);

    container.innerHTML = `
      <div class="cover-editor-top">
        <div class="book-cover is-preview" style="${buildCoverStyleAttr(mockBook, 0)}" aria-label="封面实时预览">
          ${renderBookCoverInnerHtml(mockBook, 0, { isPreview: true })}
        </div>
        <div class="cover-controls-col">
          <div class="field-label" style="margin:0;">文字位置</div>
          <div class="cover-pos-grid" role="group" aria-label="封面文字位置">
            ${COVER_POSITIONS.map(([k, lbl]) => `<button type="button" class="cover-pos-btn" data-cv-pos="${k}" aria-pressed="${state.pos === k}">${lbl}</button>`).join('')}
          </div>
          <div class="filter-strip" style="margin:0.15rem 0 0;">
            <button type="button" class="mini-btn ${state.dir === 'vertical' ? 'active' : ''}" data-cv-dir="vertical">竖排</button>
            <button type="button" class="mini-btn ${state.dir === 'horizontal' ? 'active' : ''}" data-cv-dir="horizontal">横排</button>
            <label style="display:inline-flex;align-items:center;gap:0.25rem;font-size:0.74rem;color:var(--ink-muted);margin-left:auto;cursor:pointer;">
              <input type="checkbox" data-cv-show-author ${state.showAuthor ? 'checked' : ''} style="width:15px;height:15px;accent-color:var(--accent);" />
              <span>作者</span>
            </label>
          </div>
        </div>
      </div>

      <div class="btn-row" style="margin:0 0 0.5rem;">
        <button type="button" class="mini-btn" data-cv-upload-img>上传本地封面图</button>
        <button type="button" class="mini-btn" data-cv-export-jpg>导出高清书封 (.JPG)</button>
        ${hasImg ? `<button type="button" class="mini-btn" data-cv-clear-img>移除图片</button>
          <label style="display:inline-flex;align-items:center;gap:0.25rem;font-size:0.74rem;color:var(--ink-muted);cursor:pointer;">
            <input type="checkbox" data-cv-hide-text ${state.hideOverlayText ? 'checked' : ''} style="width:14px;height:14px;accent-color:var(--accent);" />
            <span>纯图不叠字</span>
          </label>` : ''}
      </div>

      ${hasImg ? `<div class="cover-slider-grid">
        <label class="cover-slider-item">
          <span>遮罩浓度 <strong class="mono">${state.scrim}%</strong></span>
          <input type="range" data-cv-scrim min="0" max="80" step="4" value="${state.scrim}" />
        </label>
        <label class="cover-slider-item">
          <span>构图焦点 <strong class="mono">${state.cropY}%</strong></span>
          <input type="range" data-cv-cropy min="0" max="100" step="5" value="${state.cropY}" />
        </label>
      </div>` : ''}

      <div class="filter-strip" style="margin:0.1rem 0 0.35rem;" role="group" aria-label="封面题材分类">
        ${COVER_CATEGORIES.map(([k, lbl]) => `<button type="button" class="mini-btn ${state.cat === k ? 'active' : ''}" data-cv-cat="${k}">${lbl}</button>`).join('')}
      </div>
      <div class="cover-preset-grid" role="group" aria-label="封面配色与纹样">
        ${filtered.map((p) => `<button type="button" class="cover-preset-chip" data-cv-preset="${p.id}" aria-pressed="${!hasImg && state.preset === p.id}">
          ${renderCoverPresetSwatchHtml(p)}
          <span>${p.name}</span>
          <span class="cover-preset-sub">${p.genreLabel}</span>
        </button>`).join('')}
      </div>

      <details data-cv-adv style="margin-top:0.45rem;" ${state.advOpen ? 'open' : ''}>
        <summary style="cursor:pointer;font-size:0.78rem;color:var(--ink-muted);padding:0.25rem 0;">高级微调（配色 / 字号 / 细线 / 后缀 / 手动换行）</summary>
        <div class="cover-color-row">
          <label><span>底色</span><input type="color" data-cv-color="customBg" value="${escapeHtml(curBg)}" /></label>
          <label><span>文字</span><input type="color" data-cv-color="customFg" value="${escapeHtml(curFg)}" /></label>
          <label><span>点缀</span><input type="color" data-cv-color="customAccent" value="${escapeHtml(curAcc)}" /></label>
          ${(state.customBg || state.customFg || state.customAccent) ? `<button type="button" class="mini-btn" data-cv-reset-color>恢复预设色</button>` : ''}
        </div>
        <div class="cover-slider-grid" style="margin-top:0.4rem;">
          <label class="cover-slider-item">
            <span>书名字号缩放 <strong class="mono">${state.fontScale}%</strong></span>
            <input type="range" data-cv-fscale min="80" max="125" step="5" value="${state.fontScale}" />
          </label>
        </div>
        <div class="filter-strip" style="margin:0.45rem 0 0.25rem;gap:0.45rem;">
          <label style="display:inline-flex;align-items:center;gap:0.25rem;font-size:0.76rem;color:var(--ink-2);cursor:pointer;">
            <input type="checkbox" data-cv-show-rule ${state.showRule ? 'checked' : ''} style="width:14px;height:14px;accent-color:var(--accent);" />
            <span>显示分隔细线</span>
          </label>
          <span style="font-size:0.76rem;color:var(--ink-muted);margin-left:auto;">作者后缀：</span>
          <select data-cv-suffix class="compact-select" style="font-size:0.76rem;">
            ${[['', '无'], ['著', '著'], ['编', '编'], ['绘', '绘']].map(([v, l]) => `<option value="${v}" ${state.authorSuffix === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
        <label class="field-label" style="margin:0.4rem 0 0.2rem;font-size:0.73rem;">书名手动分行（可选，用 <code>|</code> 隔开两行/两列）</label>
        <input type="text" data-cv-tbreak class="full-input" style="font-size:0.82rem;padding:0.38rem 0.6rem;" value="${escapeHtml(state.titleBreak)}" placeholder="例如：我在雾港修旧书的|第三百六十五天" />
        <label class="field-label" style="margin:0.4rem 0 0.2rem;font-size:0.73rem;">作者手动分行（可选，用 <code>|</code> 隔开多行/多列）</label>
        <input type="text" data-cv-abreak class="full-input" style="font-size:0.82rem;padding:0.38rem 0.6rem;" value="${escapeHtml(state.authorBreak)}" placeholder="例如：莫离与|远山工作室" />
      </details>
    `;

    $$('[data-cv-pos]', container).forEach((b) => b.addEventListener('click', () => { state.pos = b.dataset.cvPos; tap?.('light'); render(); onChange?.(); }));
    $$('[data-cv-dir]', container).forEach((b) => b.addEventListener('click', () => { state.dir = b.dataset.cvDir; tap?.('light'); render(); onChange?.(); }));
    $$('[data-cv-cat]', container).forEach((b) => b.addEventListener('click', () => { state.cat = b.dataset.cvCat; render(); }));
    $$('[data-cv-preset]', container).forEach((b) => b.addEventListener('click', () => {
      state.preset = getCoverPreset(b.dataset.cvPreset).id;
      clearImage();
      tap?.('light'); render(); onChange?.();
    }));
    $('[data-cv-adv]', container)?.addEventListener('toggle', (e) => { state.advOpen = Boolean(e.currentTarget.open); });
    $('[data-cv-show-author]', container)?.addEventListener('change', (e) => { state.showAuthor = e.target.checked; render(); onChange?.(); });
    $('[data-cv-hide-text]', container)?.addEventListener('change', (e) => { state.hideOverlayText = e.target.checked; render(); onChange?.(); });
    $('[data-cv-show-rule]', container)?.addEventListener('change', (e) => { state.showRule = e.target.checked; render(); onChange?.(); });
    $('[data-cv-suffix]', container)?.addEventListener('change', (e) => { state.authorSuffix = e.target.value; render(); onChange?.(); });
    $('[data-cv-scrim]', container)?.addEventListener('input', (e) => {
      state.scrim = Number(e.target.value) || 0;
      const lbl = e.target.previousElementSibling?.querySelector('strong');
      if (lbl) lbl.textContent = `${state.scrim}%`;
      updatePreviewOnly(); onChange?.();
    });
    $('[data-cv-cropy]', container)?.addEventListener('input', (e) => {
      const cropY = toPos(e.target.value);
      if (editingRawImage) setCrop(editingRawImage, cropY);
      state.cropY = cropY;
      const lbl = e.target.previousElementSibling?.querySelector('strong');
      if (lbl) lbl.textContent = `${state.cropY}%`;
      updatePreviewOnly(); onChange?.();
    });
    // Store only the final slider position. Until then the payload uses the current JPEG.
    $('[data-cv-cropy]', container)?.addEventListener('change', storeCrop);
    $('[data-cv-fscale]', container)?.addEventListener('input', (e) => {
      state.fontScale = Number(e.target.value) || 100;
      const lbl = e.target.previousElementSibling?.querySelector('strong');
      if (lbl) lbl.textContent = `${state.fontScale}%`;
      updatePreviewOnly(); onChange?.();
    });
    $$('[data-cv-color]', container).forEach((inp) => inp.addEventListener('change', (e) => {
      state[inp.dataset.cvColor] = e.target.value;
      render(); onChange?.();
    }));
    $('[data-cv-reset-color]', container)?.addEventListener('click', () => {
      state.customBg = ''; state.customFg = ''; state.customAccent = '';
      render(); onChange?.();
    });
    const tb = $('[data-cv-tbreak]', container);
    tb?.addEventListener('input', (e) => { state.titleBreak = e.target.value; updatePreviewOnly(); onChange?.(); });
    const ab = $('[data-cv-abreak]', container);
    ab?.addEventListener('input', (e) => { state.authorBreak = e.target.value; updatePreviewOnly(); onChange?.(); });

    $('[data-cv-export-jpg]', container)?.addEventListener('click', async () => {
      try {
        const curMeta = getMeta ? getMeta() : { title: '封面', author: '' };
        const mock = { title: curMeta.title || '新书', author: curMeta.author || '', cover: buildCoverPayload(state) };
        const jpgBytes = await exportCoverAsJpgBytes(mock, curMeta.author || '');
        const safeName = `${(curMeta.title || '墨笺封面').replace(/[\\/:*?"<>|]/g, '_')}_封面.jpg`;
        downloadBinaryFile(safeName, jpgBytes, 'image/jpeg');
        toast?.('已导出 800×1120 高清封面 (.JPG)');
      } catch (err) {
        toast?.(`导出封面失败：${err.message}`);
      }
    });

    $('[data-cv-upload-img]', container)?.addEventListener('click', () => {
      const inp = $('#coverImageInput');
      if (!inp) return;
      const releaseInput = () => {
        inp.onchange = null;
        inp.oncancel = null;
      };
      inp.oncancel = releaseInput;
      inp.onchange = async (ev) => {
        releaseInput();
        const file = ev.target.files?.[0];
        ev.target.value = '';
        if (!file) return;
        const id = ++uploadId;
        try {
          const sourceImage = await loadCoverImageFile(file);
          if (id !== uploadId) return;
          setCrop(sourceImage, state.cropY);
          tap?.('light');
          toast?.('已加载高清封面');
          render(); onChange?.();
          await storeCrop();
        } catch (err) {
          toast?.(err.message || '图片处理失败');
        }
      };
      inp.click();
    });
    $('[data-cv-clear-img]', container)?.addEventListener('click', () => {
      clearImage(); render(); onChange?.();
    });
  };

  const updatePreviewOnly = () => {
    const prevEl = $('.book-cover.is-preview', container);
    if (!prevEl) return;
    const meta = getMeta ? getMeta() : { title: '未命名', author: '' };
    const mockBook = { title: meta.title || '新书', author: meta.author || '', cover: buildCoverPayload(state) };
    prevEl.setAttribute('style', buildCoverStyleAttr(mockBook, 0));
    prevEl.innerHTML = renderBookCoverInnerHtml(mockBook, 0, { isPreview: true });
  };

  render();
  return updatePreviewOnly;
}

export function openBookCoverDialog(bookId, { store, sync, tap, toast, renderCurrentView }) {
  const book = store.state.books[bookId];
  if (!book || book.deletedAt) return;
  const state = coverStateFromBook(book, Math.max(0, store.listBooks().findIndex((b) => b.id === bookId)));
  openModal({
    title: `封面与排版 · ${book.title}`,
    bodyHtml: `<div id="coverEditorBox"></div>
      <label for="cvAuthorInput" class="field-label" style="margin-top:0.65rem;">作者署名（可选 · 留空则不显示，过长自动分行）</label>
      <input id="cvAuthorInput" type="text" class="full-input" value="${escapeHtml(book.author || '')}" placeholder="输入作者笔名，勾选「作者」即显示在封面" />
      <p class="muted-note" style="margin-top:0.5rem;font-size:0.74rem;">保存后书架与导出的 EPUB 3 电子书将同步使用此封面，图片以哈希附件同步节省流量。</p>`,
    footerHtml: `<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">应用封面</button>`,
    onMount: (form) => {
      const updatePrev = renderCoverEditorSection(state, $('#coverEditorBox', form), {
        getMeta: () => ({ title: book.title, author: $('#cvAuthorInput', form)?.value.trim() || '' }),
        tap, toast, store,
      });
      $('#cvAuthorInput', form)?.addEventListener('input', updatePrev);
    },
    onSubmit: async (form) => {
      const author = $('#cvAuthorInput', form)?.value.trim() || '';
      store.updateBook(bookId, { author, cover: buildCoverPayload(state) });
      await store.flush();
      sync?.scheduleSync?.(300);
      toast('已更新封面');
      renderCurrentView?.();
    },
  });
}
