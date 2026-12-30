// Appearance, Theme, App Lock, Name Generator, Keep-Screen-On & Shortcuts Dialogs for 墨笺 v2.0
import { PAPER_PRESETS, UI_MODES, NAME_CATEGORIES, renderNameGridHtml } from './constants.js';
import { generateNameEntries } from './diff.js';
import { getCurrentAppVersion, saveDesktopPrefs } from './updater.js';
import { openPunctCustomizerDialog } from './punct-editor.js';
import { openDiagDialog } from './diag.js';
import { $, $$, isApkMode, safeShowModal, openModal } from './modals.js';
import { escapeHtml, copyText, hashPin, validateHttpsMirrorUrl } from './utils.js';

export function canBiometric() {
  try { return Boolean(globalThis.AndroidBridge?.canUseBiometric?.()); } catch { return false; }
}

export function applySettings(ctx) {
  const { store, ui, renderPunctToolbar } = ctx;
  const s = store.settings;
  const paperMap = { warm: 'shinsho', sepia: 'shinsho', green: 'acetate' };
  const paper = paperMap[s.paper] || (PAPER_PRESETS.some((p) => p.id === s.paper) ? s.paper : 'pure');
  if (paper !== s.paper) s.paper = paper;
  const preset = PAPER_PRESETS.find((p) => p.id === paper) || PAPER_PRESETS[0];
  if (preset.mode === 'dark') ui.lastDarkPaper = preset.id;
  else ui.lastLightPaper = preset.id;

  const root = document.documentElement;
  const uiMode = ['hybrid', 'journal', 'native'].includes(s.uiMode) ? s.uiMode : 'hybrid';
  if (uiMode !== s.uiMode) s.uiMode = uiMode;
  root.setAttribute('data-paper', paper);
  root.setAttribute('data-uimode', uiMode);
  try {
    localStorage.setItem('mojian:paper', paper);
    localStorage.setItem('mojian:uimode', uiMode);
  } catch { /* ignore */ }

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
  root.style.setProperty('--editor-lh', String(s.lineHeight || 1.92));
  root.style.setProperty('--editor-max-w', { narrow: '36rem', normal: '44rem', wide: '56rem' }[s.focusWidth] || '44rem');
  root.style.setProperty('--ref-pane-w', `${Math.max(240, Math.min(560, Number(s.refPaneWidth) || 320))}px`);

  const isDark = preset.mode === 'dark';
  const edBg = getComputedStyle(root).getPropertyValue('--ed-bg').trim() || preset.bg;
  const sysBg = (ui.view === 'editor' && uiMode !== 'journal') ? edBg : preset.bg;
  $('#metaThemeColor')?.setAttribute('content', sysBg);
  $$('.theme-glyph').forEach((el) => { el.textContent = isDark ? '昼' : '夜'; });

  if (globalThis.AndroidBridge?.setTheme) {
    try { globalThis.AndroidBridge.setTheme(sysBg, isDark); } catch { /* ignore */ }
  }
  if (globalThis.AndroidBridge?.setKeepScreenOn) {
    try { globalThis.AndroidBridge.setKeepScreenOn(Boolean(s.keepScreenOn && ui.view === 'editor')); } catch { /* ignore */ }
  }

  const pb = $('#punctBar');
  if (pb) pb.hidden = !s.showPunctBar || ui.focusMode || ui.readingMode;
  renderPunctToolbar?.();
}

export function toggleDayNight(ctx) {
  const { store, ui, tap, toast, isNightMode } = ctx;
  tap('light');
  const next = isNightMode() ? (ui.lastLightPaper || 'pure') : (ui.lastDarkPaper || 'night');
  const nextPreset = PAPER_PRESETS.find((p) => p.id === next) || PAPER_PRESETS[0];
  store.updateSettings({ paper: next });
  applySettings(ctx);
  toast(`${nextPreset.mode === 'dark' ? '夜间' : '日间'} · ${nextPreset.name}`);
}

export function openShortcutsDialog() {
  const rows = [
    ['Ctrl + S', '立即保存、存手动快照并双向同步'],
    ['Ctrl + K', '打开全局搜索'],
    ['Ctrl + F', '当前章查找与替换'],
    ['Ctrl + B', '电脑端收起 / 展开左侧作品栏'],
    ['Ctrl + \\', '电脑端打开 / 关闭右侧细纲与对照面板'],
    ['F11 / Ctrl+Shift+F', '进入 / 退出沉浸专注模式'],
    ['Alt + ← / →', '快速切换上一章 / 下一章'],
    ['Ctrl + Shift + C', '一键复制当前章纯文本'],
    ['Ctrl + /', '打开本快捷键速查表'],
    ['Esc', '退出专注模式或关闭当前弹窗'],
  ];
  openModal({
    title: '键盘快捷键速查',
    bodyHtml: `<div>${rows.map(([k, desc]) => `<div class="setting-row" style="padding:0.48rem 0;">
      <span class="kbd-hint">${escapeHtml(k)}</span>
      <span style="font-size:0.84rem;color:var(--ink-2);text-align:end;">${escapeHtml(desc)}</span>
    </div>`).join('')}</div>`,
    footerHtml: `<button type="submit" value="cancel" class="btn-primary">知道了</button>`,
  });
}

export function openAppearanceDialog(ctx) {
  const { store, ui, tap, toast, applyParagraphFocus, updateEditorWordCount, renderPunctToolbar, runManualUpdateCheck } = ctx;
  const dlg = $('#appearanceDialog'), box = $('#appearanceContent');
  const apk = isApkMode();
  const render = (preserveScrollLeft = null) => {
    const cur = store.settings;
    const curMode = ['hybrid', 'journal', 'native'].includes(cur.uiMode) ? cur.uiMode : 'hybrid';
    const curModeObj = UI_MODES.find((m) => m.id === curMode) || UI_MODES[0];
    const customFonts = store.state.customFonts || [];
    const filtered = PAPER_PRESETS.filter((p) => ui.themeFilter === 'all' || p.mode === ui.themeFilter);
    const lightCount = PAPER_PRESETS.filter((p) => p.mode === 'light').length;
    const darkCount = PAPER_PRESETS.filter((p) => p.mode === 'dark').length;

    box.innerHTML = `
      <div class="field-label" style="margin-top:0;">界面模式</div>
      <div class="mode-seg" role="group" aria-label="界面模式">
        ${UI_MODES.map((m) => `<button type="button" class="mode-seg-btn" data-uimode-pick="${m.id}" aria-pressed="${curMode === m.id}">${m.label}</button>`).join('')}
      </div>
      <p class="muted-note" style="margin:0.2rem 0 0.9rem;font-size:0.76rem;">${curModeObj.desc}</p>

      <div class="field-label">主题配色</div>
      <div class="filter-strip" style="margin-bottom:0.35rem;">
        <button type="button" class="mini-btn ${ui.themeFilter === 'all' ? 'active' : ''}" data-tfilter="all">全部 ${PAPER_PRESETS.length}</button>
        <button type="button" class="mini-btn ${ui.themeFilter === 'light' ? 'active' : ''}" data-tfilter="light">浅色 ${lightCount}</button>
        <button type="button" class="mini-btn ${ui.themeFilter === 'dark' ? 'active' : ''}" data-tfilter="dark">深色 ${darkCount}</button>
      </div>
      <div class="theme-carousel-wrap">
        <div class="theme-carousel" id="themeCarousel" role="region" aria-label="主题配色">
          ${filtered.map((p) => {
            const active = cur.paper === p.id;
            return `<button type="button" class="theme-sleeve" data-paper-pick="${p.id}"
              style="background:${p.bg};color:${p.fg};"
              aria-pressed="${active}">
              <span class="sleeve-preview">落笔<br/>于此。</span>
              <span class="sleeve-foot">
                <span>${p.name}</span>
                <span class="sleeve-dot" style="background:${active ? p.accent : p.rule};"></span>
              </span>
            </button>`;
          }).join('')}
        </div>
      </div>

      <div class="field-label">隐私与小工具</div>
      <div class="setting-row">
        <div>
          <div style="font-weight:600;">密码锁</div>
          <div class="muted-note" style="margin:0;font-size:0.74rem;">${cur.appLockHash ? '已开启 · 离开后台超 15 秒锁定' : '未开启 · 保护隐私稿件'}</div>
        </div>
        <button type="button" class="${cur.appLockHash ? 'btn-secondary' : 'btn-primary'}" id="optAppLockBtn" style="flex:none;">${cur.appLockHash ? '管理' : '设置密码'}</button>
      </div>
      ${(cur.appLockHash && canBiometric()) ? `<div class="setting-row"><label for="optBiometric">指纹 / 面容快捷解锁</label><input id="optBiometric" type="checkbox" ${cur.useBiometric ? 'checked' : ''} /></div>` : ''}
      <div class="setting-row" style="margin-bottom:0.85rem;">
        <div>
          <div style="font-weight:600;">起名器</div>
          <div class="muted-note" style="margin:0;font-size:0.74rem;">现代、古风、地名、门派与欧美名</div>
        </div>
        <button type="button" class="btn-secondary" id="optNameGenBtn" style="flex:none;">打开</button>
      </div>
      <div class="setting-row" style="margin-bottom:0.85rem;">
        <div>
          <div style="font-weight:600;">智能校对与伏笔</div>
          <div class="muted-note" style="margin:0;font-size:0.74rem;">${ui.view === 'editor' ? '检查当前章节错字、标点、重字与伏笔' : '打开章节后可一键校对'}</div>
        </div>
        <button type="button" class="btn-secondary" id="optProofreadBtn" style="flex:none;" ${ui.view === 'editor' ? '' : 'disabled'}>打开</button>
      </div>

      <div class="field-label">正文字体</div>
      <div class="swatch-grid">
        ${[['sans', '黑体', 'var(--font-sans)'], ['serif', '宋体', 'var(--font-serif)'], ['kai', '楷体', 'var(--font-kai)']].map(([id, label, fam]) => `<button type="button" class="swatch-btn" data-font-pick="${id}" style="font-family:${fam};" aria-pressed="${cur.fontFamily === id}">
          <span class="swatch-sample" style="font-family:${fam};">字体</span><span>${label}</span>
        </button>`).join('')}
        ${customFonts.map((f) => {
          const cfam = ui.loadedFontFaces.get(f.id);
          const famCss = cfam ? `'${cfam}', var(--font-sans)` : 'var(--font-sans)';
          return `<div style="position:relative;display:flex;flex-direction:column;gap:0.2rem;">
          <button type="button" class="swatch-btn" style="flex:1;font-family:${famCss};" data-font-pick="custom:${escapeHtml(f.id)}" aria-pressed="${cur.fontFamily === `custom:${f.id}`}">
            <span class="swatch-sample" style="font-family:${famCss};">字体</span><span>${escapeHtml(f.name.slice(0, 6))}</span>
          </button>
          <button type="button" class="mini-btn" style="padding:0.1rem;font-size:0.68rem;" data-del-font="${escapeHtml(f.id)}">移除</button>
        </div>`;
        }).join('')}
      </div>
      <div class="btn-row" style="margin:0 0 0.8rem;"><button type="button" class="btn-secondary" id="importFontBtn">导入本地字体 (.ttf / .otf / .woff2)</button></div>

      <div class="setting-row"><label for="optFontSize">字号 <strong id="optFontSizeVal" style="font-variant-numeric:tabular-nums;">${Math.round((cur.fontSizeRem || 1.0625) * 16)}px</strong></label><input id="optFontSize" type="range" min="15" max="26" step="1" value="${Math.round((cur.fontSizeRem || 1.0625) * 16)}" /></div>
      <div class="setting-row"><label for="optLineHeight">行距 <strong id="optLhVal" style="font-variant-numeric:tabular-nums;">${cur.lineHeight || 1.92}</strong></label><input id="optLineHeight" type="range" min="1.5" max="2.4" step="0.05" value="${cur.lineHeight || 1.92}" /></div>
      <div class="setting-row"><label for="optAutoIndent">回车自动首行缩进</label><input id="optAutoIndent" type="checkbox" ${cur.autoIndent ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optTypewriter">打字机居中</label><input id="optTypewriter" type="checkbox" ${cur.typewriterMode ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optParaFocus">段落聚焦</label><input id="optParaFocus" type="checkbox" ${cur.paraFocus ? 'checked' : ''} /></div>
      ${apk ? `<div class="setting-row"><label for="optKeepScreen">写作时屏幕常亮</label><input id="optKeepScreen" type="checkbox" ${cur.keepScreenOn ? 'checked' : ''} /></div>` : ''}
      <div class="setting-row"><label for="optHaptics">按键轻震动</label><input id="optHaptics" type="checkbox" ${cur.haptics !== false ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optMilestone">满千字里程碑轻提示</label><input id="optMilestone" type="checkbox" ${cur.milestoneToast !== false ? 'checked' : ''} /></div>
      <div class="setting-row"><label for="optPunctBar">标点工具栏</label><input id="optPunctBar" type="checkbox" ${cur.showPunctBar ? 'checked' : ''} /></div>
      <div class="setting-row">
        <div>
          <div style="font-weight:600;">自定义标点与常用词</div>
          <div class="muted-note" style="margin:0;font-size:0.74rem;">已设 ${(cur.customPunct || []).length} 个标点 / ${(cur.quickWords || []).length} 个常用词</div>
        </div>
        <button type="button" class="btn-secondary" id="optPunctCustomBtn" style="flex:none;">管理</button>
      </div>
      <div class="setting-row"><label for="optQuoteStyle">默认引号</label><select id="optQuoteStyle"><option value="cn" ${cur.punctPreset === 'cn' ? 'selected' : ''}>“”</option><option value="corner" ${cur.punctPreset === 'corner' ? 'selected' : ''}>「」</option></select></div>
      <div class="setting-row"><label for="optDefaultAuthor">默认作者笔名</label><input id="optDefaultAuthor" type="text" style="width:150px;padding:0.28rem 0.45rem;" value="${escapeHtml(cur.defaultAuthor || '')}" placeholder="新建作品自动带入" /></div>
      <div class="setting-row"><label for="optWidth">电脑版心宽度</label><select id="optWidth"><option value="narrow" ${cur.focusWidth === 'narrow' ? 'selected' : ''}>窄版</option><option value="normal" ${cur.focusWidth === 'normal' ? 'selected' : ''}>标准</option><option value="wide" ${cur.focusWidth === 'wide' ? 'selected' : ''}>宽幅</option></select></div>
      <div class="setting-row"><label for="optShowChTarget">显示单章字数提示</label><input id="optShowChTarget" type="checkbox" ${cur.showChapterTarget !== false ? 'checked' : ''} /></div>
      <div class="setting-row" style="${cur.showChapterTarget === false ? 'opacity:0.45;' : ''}">
        <label for="optChMin">单章目标区间</label>
        <span style="display:flex;gap:0.3rem;align-items:center;">
          <input id="optChMin" type="number" min="100" step="100" style="width:74px;padding:0.24rem 0.4rem;" value="${cur.chapterTargetMin || 2000}" />–
          <input id="optChMax" type="number" min="100" step="100" style="width:74px;padding:0.24rem 0.4rem;" value="${cur.chapterTargetMax || 4000}" />
        </span>
      </div>
      <div class="field-label" style="margin-top:0.85rem;">版本、快捷键与诊断</div>
      <div class="setting-row"><label for="optAutoCheckUpdate">启动时自动检测更新</label><input id="optAutoCheckUpdate" type="checkbox" ${cur.autoCheckUpdate !== false ? 'checked' : ''} /></div>
      <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:0.3rem;">
        <label for="optUpdateMirror" style="font-size:0.84rem;">更新加速镜像前缀（仅支持 https://，下载强制校验 SHA-256）</label>
        <input id="optUpdateMirror" type="url" class="full-input mono" style="font-size:0.78rem;padding:0.34rem 0.5rem;" value="${escapeHtml(cur.updateMirrorUrl || '')}" placeholder="留空直连 GitHub / 或同 Wi-Fi 电脑自动极速中转" />
      </div>
      ${!apk ? `<div class="setting-row">
        <span style="font-size:0.86rem;color:var(--ink-muted);">键盘快捷键速查表 (<span class="kbd-hint">Ctrl+/</span>)</span>
        <button type="button" class="btn-secondary" id="optShortcutsBtn">查看</button>
      </div>` : ''}
      <div class="setting-row">
        <span style="font-size:0.86rem;color:var(--ink-muted);">本机异常日志与设备信息</span>
        <button type="button" class="btn-secondary" id="optDiagBtn">查看诊断</button>
      </div>
      <div class="setting-row" style="border-bottom:0;">
        <span style="font-size:0.86rem;color:var(--ink-muted);">当前版本 <strong class="mono" style="color:var(--ink);">v${escapeHtml(getCurrentAppVersion().version)}</strong></span>
        <button type="button" class="btn-secondary" id="optCheckUpdateBtn">检查更新</button>
      </div>
    `;

    const carousel = $('#themeCarousel', box);
    if (carousel && preserveScrollLeft !== null) {
      carousel.scrollLeft = preserveScrollLeft;
    } else if (carousel) {
      const activeEl = $('[aria-pressed="true"]', carousel);
      if (activeEl) activeEl.scrollIntoView({ behavior: 'auto', inline: 'center', block: 'nearest' });
    }

    $$('[data-uimode-pick]', box).forEach((b) => b.addEventListener('click', () => {
      tap('light');
      const sl = carousel ? carousel.scrollLeft : 0;
      const modeId = b.dataset.uimodePick;
      store.updateSettings({ uiMode: modeId });
      applySettings(ctx);
      const label = UI_MODES.find((m) => m.id === modeId)?.label || modeId;
      toast(`已切换：${label}`);
      render(sl);
    }));
    $$('[data-tfilter]', box).forEach((b) => b.addEventListener('click', () => { ui.themeFilter = b.dataset.tfilter; render(0); }));
    $$('[data-paper-pick]', box).forEach((b) => b.addEventListener('click', () => {
      tap('light');
      const sl = carousel ? carousel.scrollLeft : 0;
      store.updateSettings({ paper: b.dataset.paperPick });
      applySettings(ctx);
      render(sl);
    }));
    $$('[data-font-pick]', box).forEach((b) => b.addEventListener('click', () => { const sl = carousel ? carousel.scrollLeft : 0; store.updateSettings({ fontFamily: b.dataset.fontPick }); applySettings(ctx); render(sl); }));
    $$('[data-del-font]', box).forEach((b) => b.addEventListener('click', async () => { const sl = carousel ? carousel.scrollLeft : 0; await store.deleteCustomFont(b.dataset.delFont); applySettings(ctx); render(sl); }));
    $('#importFontBtn', box)?.addEventListener('click', () => $('#fontFileInput').click());
    $('#optAppLockBtn', box)?.addEventListener('click', () => openAppLockSetupDialog(ctx));
    $('#optBiometric', box)?.addEventListener('change', (e) => {
      store.updateSettings({ useBiometric: e.target.checked });
      toast(e.target.checked ? '已启用指纹 / 面容解锁' : '已关闭生物识别解锁');
    });
    $('#optNameGenBtn', box)?.addEventListener('click', () => { dlg.close(); openNameGeneratorModal(ctx); });
    $('#optProofreadBtn', box)?.addEventListener('click', () => { dlg.close(); ctx.openProofreadModal?.(); });
    $('#optFontSize', box)?.addEventListener('input', (e) => { const px = Number(e.target.value); $('#optFontSizeVal', box).textContent = `${px}px`; store.updateSettings({ fontSizeRem: +(px / 16).toFixed(4) }); applySettings(ctx); });
    $('#optLineHeight', box)?.addEventListener('input', (e) => { const lh = Number(e.target.value); $('#optLhVal', box).textContent = String(lh); store.updateSettings({ lineHeight: lh }); applySettings(ctx); });
    $('#optAutoIndent', box)?.addEventListener('change', (e) => store.updateSettings({ autoIndent: e.target.checked }));
    $('#optTypewriter', box)?.addEventListener('change', (e) => store.updateSettings({ typewriterMode: e.target.checked }));
    $('#optParaFocus', box)?.addEventListener('change', (e) => { store.updateSettings({ paraFocus: e.target.checked }); applyParagraphFocus?.(); });
    $('#optKeepScreen', box)?.addEventListener('change', (e) => {
      store.updateSettings({ keepScreenOn: e.target.checked });
      applySettings(ctx);
      toast(e.target.checked ? '已开启写作常亮' : '已关闭写作常亮');
    });
    $('#optHaptics', box)?.addEventListener('change', (e) => store.updateSettings({ haptics: e.target.checked }));
    $('#optMilestone', box)?.addEventListener('change', (e) => store.updateSettings({ milestoneToast: e.target.checked }));
    $('#optPunctBar', box)?.addEventListener('change', (e) => { store.updateSettings({ showPunctBar: e.target.checked }); applySettings(ctx); });
    $('#optPunctCustomBtn', box)?.addEventListener('click', () => {
      openPunctCustomizerDialog({
        store,
        toast,
        onChanged: () => { renderPunctToolbar?.(); dlg._rerender?.(); },
      });
    });
    $('#optDefaultAuthor', box)?.addEventListener('change', (e) => {
      store.updateSettings({ defaultAuthor: e.target.value.trim() });
      toast('已保存默认笔名');
    });
    $('#optQuoteStyle', box)?.addEventListener('change', (e) => { store.updateSettings({ punctPreset: e.target.value }); applySettings(ctx); });
    $('#optUpdateMirror', box)?.addEventListener('change', async (e) => {
      const input = e.target;
      const val = input.value.trim();
      if (val && !validateHttpsMirrorUrl(val)) {
        input.value = store.settings.updateMirrorUrl || '';
        toast('请填写公网 HTTPS 镜像地址，不可包含账号、查询参数或片段');
        return;
      }
      input.disabled = true;
      try {
        if (!apk && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(globalThis.location?.hostname)) {
          await saveDesktopPrefs({ updateMirrorUrl: val });
        }
        store.updateSettings({ updateMirrorUrl: val });
        toast(val ? '已设置更新镜像' : '已清除镜像，恢复直连');
      } catch (err) {
        input.value = store.settings.updateMirrorUrl || '';
        toast(err.message || '保存镜像设置失败');
      } finally {
        input.disabled = false;
      }
    });
    $('#optShortcutsBtn', box)?.addEventListener('click', openShortcutsDialog);
    $('#optDiagBtn', box)?.addEventListener('click', () => openDiagDialog({ appVersion: getCurrentAppVersion().version, toast }));
    $('#optWidth', box)?.addEventListener('change', (e) => { store.updateSettings({ focusWidth: e.target.value }); applySettings(ctx); });
    $('#optShowChTarget', box)?.addEventListener('change', (e) => {
      const sl = carousel ? carousel.scrollLeft : 0;
      store.updateSettings({ showChapterTarget: e.target.checked });
      updateEditorWordCount?.();
      render(sl);
    });
    const applyChRange = () => {
      const minVal = Math.max(100, Number($('#optChMin', box)?.value) || 2000);
      const maxVal = Math.max(minVal, Number($('#optChMax', box)?.value) || 4000);
      store.updateSettings({ chapterTargetMin: minVal, chapterTargetMax: maxVal });
      if ($('#optChMax', box)) $('#optChMax', box).value = String(maxVal);
      updateEditorWordCount?.();
    };
    $('#optChMin', box)?.addEventListener('change', applyChRange);
    $('#optChMax', box)?.addEventListener('change', applyChRange);
    $('#optAutoCheckUpdate', box)?.addEventListener('change', (e) => {
      store.updateSettings({ autoCheckUpdate: e.target.checked });
      toast(e.target.checked ? '已开启自动检测更新' : '已关闭自动检测更新');
    });
    $('#optCheckUpdateBtn', box)?.addEventListener('click', (e) => runManualUpdateCheck(e.currentTarget));
  };
  dlg._rerender = () => render(null);
  render(null);
  safeShowModal(dlg);
}

export function openAppLockSetupDialog(ctx) {
  const { store, ui, toast, renderSyncView, maybeLockApp } = ctx;
  const hasLock = Boolean(store.settings.appLockHash);
  const refreshAfterLockChange = () => {
    if (ui.view === 'sync') renderSyncView();
    if ($('#appearanceDialog')?.open) $('#appearanceDialog')._rerender?.();
  };
  openModal({
    title: hasLock ? '管理密码锁' : '设置密码锁',
    bodyHtml: hasLock
      ? `<p class="muted-note" style="color:var(--ink);">当前已开启 PBKDF2 加密密码锁。应用启动或离开后台超过 15 秒切回时需输入密码解锁，连错 5 次冷却 30 秒。</p>`
      : `<label for="newLockPin" class="field-label">4–8 位数字密码</label><input id="newLockPin" type="password" inputmode="numeric" maxlength="8" class="full-input mono" placeholder="输入 4–8 位数字密码" autofocus /><p class="muted-note">采用随机盐加密保存，无法找回，请务必牢记；连续输错 5 次冷却 30 秒。</p>`,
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

export function openNameGeneratorModal(ctx) {
  const { ui, tap, toast, insertIntoEditor } = ctx;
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

export function openChapterTargetDialog(ctx) {
  const { store, updateEditorWordCount } = ctx;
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
      updateEditorWordCount?.();
    },
  });
}

export function openGoalDialog(ctx) {
  const { store, renderShelf } = ctx;
  openModal({
    title: '每日目标字数',
    bodyHtml: `<label for="goalI" class="field-label">每日目标（字）</label><input id="goalI" type="number" class="full-input mono" min="100" step="100" value="${store.settings.dailyGoal || 2000}" autofocus />`,
    onSubmit: (form) => { store.updateSettings({ dailyGoal: Math.max(100, Number($('#goalI', form).value) || 2000) }); renderShelf(); },
  });
}

export function openDeviceDialog(ctx) {
  const { store, getSync, renderSyncView } = ctx;
  openModal({
    title: '设备与同步服务器',
    bodyHtml: `<label for="dnI" class="field-label">设备名</label><input id="dnI" type="text" class="full-input" value="${escapeHtml(store.settings.deviceName || '')}" />
      <label for="suI" class="field-label">同步地址</label><input id="suI" type="text" class="full-input mono" value="${escapeHtml(store.settings.syncServerUrl || '')}" placeholder="http://192.168.1.100:3780" />`,
    onSubmit: async (form) => {
      const rawUrl = $('#suI', form).value.trim().replace(/\/+$/, '');
      const normalized = rawUrl ? (/^https?:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`) : '';
      const prevUrl = String(store.settings.syncServerUrl || '').trim().replace(/\/+$/, '');
      if (normalized !== prevUrl) {
        store.resetSyncCursorForNewStore('');
      }
      store.updateSettings({ deviceName: $('#dnI', form).value.trim() || '设备', syncServerUrl: normalized });
      await store.flush(); getSync()?.syncNow({ manual: true }); renderSyncView();
    },
  });
}
