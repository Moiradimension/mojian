// Local-only diagnostic ring buffer for cross-device Android/desktop troubleshooting
import { escapeHtml, copyText } from './utils.js';
import { openModal } from './modals.js';

const MAX_DIAG = 35;
const LS_KEY = 'mojian:diag:v1';

function loadLogs() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.slice(-MAX_DIAG) : [];
  } catch {
    return [];
  }
}

let logs = loadLogs();

export function recordDiag(level, tag, message, extra = '') {
  try {
    const entry = {
      ts: new Date().toISOString(),
      level: String(level || 'info'),
      tag: String(tag || 'app'),
      msg: String(message || '').slice(0, 320),
      extra: extra ? String(extra).slice(0, 400) : '',
    };
    logs.push(entry);
    if (logs.length > MAX_DIAG) logs = logs.slice(-MAX_DIAG);
    localStorage.setItem(LS_KEY, JSON.stringify(logs));
  } catch { /* never throw inside logger */ }
}

export function clearDiag() {
  logs = [];
  try { localStorage.removeItem(LS_KEY); } catch { /* ignore */ }
}

export function getDiagReport(appVersion = '') {
  let nativeInfo = {};
  try {
    if (globalThis.AndroidBridge?.getDiagnosticInfo) {
      nativeInfo = JSON.parse(globalThis.AndroidBridge.getDiagnosticInfo() || '{}');
    }
  } catch { /* ignore */ }
  const lines = [
    `墨笺诊断报告 (${new Date().toISOString()})`,
    `版本: ${appVersion || nativeInfo.versionName || 'unknown'} (code=${nativeInfo.versionCode ?? 'web'})`,
    nativeInfo.manufacturer ? `机型: ${nativeInfo.manufacturer} ${nativeInfo.model || ''} / Android ${nativeInfo.release || ''} (SDK ${nativeInfo.sdk || ''})` : `平台: ${navigator.platform || 'browser'}`,
    nativeInfo.webview ? `WebView: ${nativeInfo.webview}` : '',
    `屏幕: ${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio || 1}x`,
    `UA: ${typeof navigator !== 'undefined' ? (navigator.userAgent || '') : ''}`,
    `--- 最近事件 (${logs.length}) ---`,
    ...logs.slice().reverse().map((l) => `[${l.ts.slice(11, 19)}] ${l.level.toUpperCase()} ${l.tag}: ${l.msg}${l.extra ? `\n  ${l.extra}` : ''}`),
  ].filter(Boolean);
  return lines.join('\n');
}

export function openDiagDialog({ appVersion, toast }) {
  const report = getDiagReport(appVersion);
  openModal({
    title: '本机诊断日志',
    bodyHtml: `<p class="muted-note" style="margin-top:0;">仅保存在本机，不会自动上传。遇到闪退或按键异常时，可一键复制发给作者排查。</p>
      <pre class="diff-box" style="max-height:46dvh;padding:0.65rem;white-space:pre-wrap;font-size:0.72rem;user-select:text;">${escapeHtml(report)}</pre>`,
    footerHtml: `<button type="button" class="btn-secondary" id="diagClearBtn" style="margin-inline-end:auto;">清空日志</button>
      <button type="submit" value="cancel" class="btn-secondary">关闭</button>
      <button type="button" class="btn-primary" id="diagCopyBtn">复制报告</button>`,
    onMount: (form, dlg) => {
      form.querySelector('#diagCopyBtn')?.addEventListener('click', async () => {
        const ok = await copyText(report);
        toast(ok ? '已复制诊断报告' : '复制失败，请手动选中复制');
      });
      form.querySelector('#diagClearBtn')?.addEventListener('click', () => {
        clearDiag();
        toast('已清空诊断日志');
        dlg.close();
      });
    },
  });
}
