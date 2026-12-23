// Custom Punctuation Bar & Frequent Quick-Word Chips manager for 墨笺
import { escapeHtml } from './utils.js';
import { $, $$, openModal } from './modals.js';

export function openPunctCustomizerDialog({ store, toast, onChanged }) {
  const getPunct = () => Array.isArray(store.settings.customPunct) ? [...store.settings.customPunct] : [];
  const getWords = () => Array.isArray(store.settings.quickWords) ? [...store.settings.quickWords] : [];

  openModal({
    title: '自定义标点与常用词',
    bodyHtml: `<div id="punctCustomBox"></div>`,
    footerHtml: `<button type="submit" value="cancel" class="btn-primary">完成</button>`,
    onMount: (form) => {
      const box = $('#punctCustomBox', form);
      const render = () => {
        const cp = getPunct();
        const qw = getWords();
        box.innerHTML = `
          <div class="field-label" style="margin-top:0;">自定义标点 / 括号（追加在工具栏）</div>
          <div class="btn-row" style="margin:0.25rem 0 0.5rem;">
            ${cp.length ? cp.map((it, idx) => `<span class="tic-chip" style="display:inline-flex;align-items:center;gap:0.28rem;">
              <span>${escapeHtml(it.label)}</span>
              <button type="button" data-del-cp="${idx}" aria-label="删除" style="color:var(--accent);font-size:0.78rem;padding:0 2px;">×</button>
            </span>`).join('') : `<span class="muted-note" style="margin:0;font-size:0.76rem;">暂无自定义标点。</span>`}
          </div>
          <div style="display:flex;gap:0.35rem;align-items:center;">
            <input id="cpOpenIn" type="text" maxlength="6" placeholder="如 『 或 ※" style="flex:1 1 0;min-width:0;width:100%;" />
            <input id="cpCloseIn" type="text" maxlength="6" placeholder="配对右符（可选）" style="flex:1 1 0;min-width:0;width:100%;" />
            <button type="button" class="btn-secondary" id="cpAddBtn" style="flex:none;">添加</button>
          </div>
          <div class="btn-row" style="margin:0.4rem 0 0.85rem;">
            ${[['『', '』'], ['【', '】'], ['〈', '〉'], ['※', ''], ['—', ''], ['·', '']].map(([o, c]) =>
              `<button type="button" class="mini-btn" data-quick-cp="${escapeHtml(o)}" data-quick-cc="${escapeHtml(c)}">+ ${escapeHtml(o + c)}</button>`
            ).join('')}
          </div>

          <div class="field-label">常用人名 / 词条胶囊（一键插入光标处，最多 12 个）</div>
          <div class="btn-row" style="margin:0.25rem 0 0.5rem;">
            ${qw.length ? qw.map((w, idx) => `<span class="tic-chip" style="display:inline-flex;align-items:center;gap:0.28rem;">
              <span>${escapeHtml(w)}</span>
              <button type="button" data-del-qw="${idx}" aria-label="删除" style="color:var(--accent);font-size:0.78rem;padding:0 2px;">×</button>
            </span>`).join('') : `<span class="muted-note" style="margin:0;font-size:0.76rem;">暂无常用词（可添加主角名、地名等）。</span>`}
          </div>
          <div style="display:flex;gap:0.35rem;align-items:center;">
            <input id="qwIn" type="text" maxlength="16" placeholder="例如：林舟、雾港灯塔" style="flex:1 1 0;min-width:0;width:100%;" />
            <button type="button" class="btn-secondary" id="qwAddBtn" style="flex:none;">添加</button>
          </div>
        `;

        const addPunct = (o, c) => {
          const op = String(o || '').trim();
          const cl = String(c || '').trim();
          if (!op) return;
          const next = [...getPunct(), { label: op + cl, insert: op, pairClose: cl }].slice(0, 12);
          store.updateSettings({ customPunct: next });
          onChanged?.();
          render();
        };

        $('#cpAddBtn', box)?.addEventListener('click', () => {
          addPunct($('#cpOpenIn', box)?.value, $('#cpCloseIn', box)?.value);
        });
        $$('[data-quick-cp]', box).forEach((b) => b.addEventListener('click', () => addPunct(b.dataset.quickCp, b.dataset.quickCc)));
        $$('[data-del-cp]', box).forEach((b) => b.addEventListener('click', () => {
          const next = getPunct();
          next.splice(Number(b.dataset.delCp), 1);
          store.updateSettings({ customPunct: next });
          onChanged?.(); render();
        }));
        $('#qwAddBtn', box)?.addEventListener('click', () => {
          const val = String($('#qwIn', box)?.value || '').trim();
          if (!val) return;
          const cur = getWords();
          if (cur.includes(val)) { toast('已存在'); return; }
          store.updateSettings({ quickWords: [...cur, val].slice(0, 12) });
          onChanged?.(); render();
        });
        $$('[data-del-qw]', box).forEach((b) => b.addEventListener('click', () => {
          const next = getWords();
          next.splice(Number(b.dataset.delQw), 1);
          store.updateSettings({ quickWords: next });
          onChanged?.(); render();
        }));
      };
      render();
    },
  });
}
