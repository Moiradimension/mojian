// Lightweight DOM helpers, toast notifications, and modal dialogs for 墨笺
import { escapeHtml, stripForPreview } from './utils.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
export const isDesktop = () => window.matchMedia('(min-width: 960px)').matches;
export const isApkMode = () => location.hostname === 'appassets.androidplatform.net' || Boolean(globalThis.AndroidBridge);
export const pad2 = (n) => String(Number(n) + 1).padStart(2, '0');
export const pad3 = (n) => String(Number(n) + 1).padStart(3, '0');

export function syncStatusCode(status) {
  return { synced: '已同步', 'local-ready': '待连接', syncing: '同步中', pending: '待同步', conflict: '有冲突', 'needs-pair': '未配对' }[status] || '本地';
}

export function highlightSnippet(text, query, normalizedText) {
  const src = String(text || '');
  const idx = (normalizedText ?? src.toLowerCase()).indexOf(query.toLowerCase());
  if (idx < 0) return escapeHtml(stripForPreview(src, 86));
  const start = Math.max(0, idx - 26), end = Math.min(src.length, idx + query.length + 52);
  return `${escapeHtml((start > 0 ? '…' : '') + src.slice(start, idx).replace(/\n/g, ' '))}<mark class="hit">${escapeHtml(src.slice(idx, idx + query.length))}</mark>${escapeHtml(src.slice(idx + query.length, end).replace(/\n/g, ' ') + (end < src.length ? '…' : ''))}`;
}

export function createToaster(ui) {
  return (message, durationMs = 2400) => {
    const el = $('#toastLive');
    if (!el) return;
    let text = String(message || '');
    if (text === ui.lastToastMsg) text += '\u00A0';
    ui.lastToastMsg = text;
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    el.textContent = text;
    el.hidden = false;
    ui.toastTimer = setTimeout(() => { el.hidden = true; el.textContent = ''; }, durationMs);
  };
}

export function safeShowModal(dlg) {
  if (!dlg) return false;
  if (dlg.open) return true;
  try {
    dlg._openedAt = Date.now();
    dlg.showModal();
    return true;
  } catch (err) {
    console.warn('[dialog] showModal failed:', err);
    return false;
  }
}

export function openModal({ title, bodyHtml, footerHtml, onMount, onSubmit }) {
  const dlg = $('#modalDialog'), form = $('#modalForm');
  if (!dlg || !form) return;
  $('#modalTitle').textContent = title || '提示';
  $('#modalBody').innerHTML = bodyHtml || '';
  $('#modalFooter').innerHTML = footerHtml || `<button type="submit" value="ok" class="btn-primary">确定</button>`;
  for (const cancelBtn of form.querySelectorAll('button[value="cancel"]')) {
    cancelBtn.setAttribute('formnovalidate', '');
  }
  form.onsubmit = async (e) => {
    if (e.submitter?.value === 'cancel') return;
    if (onSubmit) {
      e.preventDefault();
      try {
        const res = await onSubmit(form, dlg);
        if (res !== false && dlg.open) dlg.close('ok');
      } catch (err) {
        console.error('[modal] submit failed:', err);
      }
    }
  };
  dlg.onclose = () => { dlg.returnValue = ''; form.onsubmit = null; };
  safeShowModal(dlg);
  if (onMount) {
    try { onMount(form, dlg); } catch (err) { console.error('[modal] mount failed:', err); }
  }
}

// Dedicated #confirmDialog prevents async `close` events from colliding with #modalDialog
export function confirmModal(title, message, confirmText = '确定', isDanger = false) {
  return new Promise((resolve) => {
    const dlg = $('#confirmDialog');
    if (!dlg) return resolve(false);
    $('#confirmTitle').textContent = title || '确认';
    $('#confirmBody').innerHTML = `<p class="muted-note" style="color:var(--ink);font-size:0.9rem;">${escapeHtml(message)}</p>`;
    $('#confirmFooter').innerHTML = `<button type="submit" value="cancel" formnovalidate class="btn-secondary" autofocus>取消</button><button type="submit" value="ok" class="${isDanger ? 'btn-danger' : 'btn-primary'}">${escapeHtml(confirmText)}</button>`;
    dlg.returnValue = '';
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      const confirmed = dlg.returnValue === 'ok';
      dlg.returnValue = '';
      resolve(confirmed);
    };
    dlg.addEventListener('close', onClose, { once: true });
    if (!safeShowModal(dlg)) {
      dlg.removeEventListener('close', onClose);
      resolve(false);
    }
  });
}
