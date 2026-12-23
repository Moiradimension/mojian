// In-app update checker & native Android APK downloader/installer for 墨笺
import { escapeHtml } from './utils.js';
import { $, isApkMode, openModal } from './modals.js';

const GITHUB_LATEST_API = 'https://api.github.com/repos/Moiradimension/mojian/releases/latest';
const GITHUB_META_URL = 'https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json';
const GITHUB_RELEASES_URL = 'https://github.com/Moiradimension/mojian/releases/latest';
const CHECK_INTERVAL_MS = 12 * 3600 * 1000;
export const FALLBACK_APP_VERSION = '1.6.0';

function mirrorActiveHint(store) {
  return Boolean(String(store?.settings?.updateMirrorUrl || '').trim());
}

export function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}

export function getCurrentAppVersion() {
  if (globalThis.AndroidBridge?.getAppVersion) {
    try {
      const parsed = JSON.parse(globalThis.AndroidBridge.getAppVersion());
      if (parsed?.version) return parsed;
    } catch { /* ignore */ }
  }
  return { version: FALLBACK_APP_VERSION, versionCode: 0 };
}

function formatBytes(n) {
  const b = Number(n || 0);
  if (!b) return '';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export async function checkForUpdate({ force = false, store = null, isLocalServer = false } = {}) {
  const cur = getCurrentAppVersion().version;
  const now = Date.now();
  if (!force && store && store.settings.autoCheckUpdate === false) {
    return { ok: true, skipped: true, currentVersion: cur, hasUpdate: false };
  }
  if (!force && store && store.settings.lastUpdateCheckAt && now - store.settings.lastUpdateCheckAt < CHECK_INTERVAL_MS) {
    return { ok: true, skipped: true, currentVersion: cur, hasUpdate: false };
  }

  let data = null;
  const rawMirror = String(store?.settings?.updateMirrorUrl || '').trim().replace(/\/+$/, '');
  const mirror = /^https:\/\/[a-z0-9.-]+/i.test(rawMirror) ? rawMirror : '';
  const wrapMirror = (u) => (mirror && u && u.startsWith('https://')) ? `${mirror}/${u}` : u;

  if (isLocalServer && !isApkMode()) {
    const qs = new URLSearchParams();
    if (force) qs.set('force', '1');
    if (mirror) qs.set('mirror', mirror);
    const resp = await fetch(`/api/check-update${qs.toString() ? `?${qs}` : ''}`, { signal: AbortSignal.timeout(9000) });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok || !j.ok) throw new Error(j.error || `检查更新失败 (HTTP ${resp.status})`);
    data = j;
  } else {
    // Prefer zero-rate-limit raw release.json (supports optional mirror prefix), fall back to GitHub API & LAN PC relay
    let loaded = false;
    try {
      const resp = await fetch(wrapMirror(`${GITHUB_META_URL}${force ? `?t=${now}` : ''}`), { signal: AbortSignal.timeout(8000) });
      if (resp.ok) {
        const meta = await resp.json();
        const latestVersion = String(meta.version || '').replace(/^v/i, '').trim();
        if (latestVersion) {
          data = {
            ok: true,
            source: mirror ? 'mirror-meta' : 'raw-meta',
            currentVersion: cur,
            latestVersion,
            hasUpdate: compareSemver(cur, latestVersion) < 0,
            htmlUrl: meta.htmlUrl || GITHUB_RELEASES_URL,
            notes: String(meta.notes || '').slice(0, 1200),
            publishedAt: meta.publishedAt || '',
            apkAsset: meta.apkAsset ? { ...meta.apkAsset, url: wrapMirror(meta.apkAsset.url) } : null,
            winAsset: meta.winAsset ? { ...meta.winAsset, url: wrapMirror(meta.winAsset.url) } : null,
          };
          loaded = true;
        }
      }
    } catch { /* fallback to GitHub API */ }

    if (!loaded) {
      try {
        const resp = await fetch(wrapMirror(GITHUB_LATEST_API), {
          headers: { Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(9000),
        });
        if (!resp.ok) throw new Error(resp.status === 403 ? '检查更新暂时受限，请稍后再试' : `检查更新失败 (HTTP ${resp.status})`);
        const rel = await resp.json();
        const latestVersion = String(rel.tag_name || '').replace(/^v/i, '').trim();
        const assets = Array.isArray(rel.assets) ? rel.assets : [];
        const apk = assets.find((a) => /\.apk$/i.test(a.name || ''));
        const win = assets.find((a) => /windows.*\.zip$/i.test(a.name || ''));
        data = {
          ok: true,
          source: mirror ? 'mirror-api' : 'github-api',
          currentVersion: cur,
          latestVersion,
          hasUpdate: compareSemver(cur, latestVersion) < 0,
          htmlUrl: rel.html_url || GITHUB_RELEASES_URL,
          notes: String(rel.body || '').slice(0, 1200),
          publishedAt: rel.published_at || '',
          apkAsset: apk ? { name: apk.name, url: wrapMirror(apk.browser_download_url), size: Number(apk.size || 0) } : null,
          winAsset: win ? { name: win.name, url: wrapMirror(win.browser_download_url), size: Number(win.size || 0) } : null,
        };
        loaded = true;
      } catch (apiErr) {
        // LAN PC relay fallback (works in mainland China with zero internet access!)
        const lanBase = String(store?.settings?.syncServerUrl || '').trim().replace(/\/+$/, '');
        if (lanBase && isApkMode()) {
          try {
            const lr = await fetch(`${lanBase}/api/lan-apk-info`, { signal: AbortSignal.timeout(3500) });
            const lj = await lr.json().catch(() => null);
            if (lr.ok && lj?.ok && lj.version) {
              data = {
                ok: true,
                source: 'lan-pc',
                currentVersion: cur,
                latestVersion: lj.version,
                hasUpdate: compareSemver(cur, lj.version) < 0,
                htmlUrl: GITHUB_RELEASES_URL,
                notes: '来自同一 Wi-Fi 下的电脑端缓存安装包（免代理极速局域网更新）。',
                publishedAt: '',
                apkAsset: { name: `mojian-v${lj.version}.apk`, url: `${lanBase}/download/mojian.apk`, size: Number(lj.size || 0) },
                winAsset: null,
              };
              loaded = true;
            }
          } catch { /* ignore LAN miss */ }
        }
        if (!loaded) throw apiErr;
      }
    }
  }

  // Always compare against actual client binary version on Android APK
  data.currentVersion = cur;
  data.hasUpdate = compareSemver(cur, data.latestVersion) < 0;
  if (store) {
    store.updateSettings({ lastUpdateCheckAt: now });
  }
  return data;
}

export function openUpdateDialog(info, { store, toast }) {
  const apk = isApkMode();
  const canNativeInstall = apk && Boolean(globalThis.AndroidBridge?.downloadAndInstallApk) && Boolean(info.apkAsset?.url);
  const dateStr = info.publishedAt ? String(info.publishedAt).slice(0, 10) : '';
  const assetInfo = apk ? info.apkAsset : info.winAsset || info.apkAsset;
  const noteLines = String(info.notes || '')
    .split('\n')
    .filter((l) => l.trim())
    .slice(0, 8)
    .map((l) => escapeHtml(l.replace(/^#+\s*/, '').replace(/\*\*/g, '')))
    .join('<br/>');

  const bodyHtml = `
    <div style="display:flex;align-items:baseline;gap:0.55rem;flex-wrap:wrap;margin-bottom:0.55rem;">
      <span style="font-size:0.84rem;color:var(--ink-muted);">当前 v${escapeHtml(info.currentVersion)}</span>
      <span style="color:var(--ink-muted);">→</span>
      <strong style="font-size:1.1rem;color:var(--accent);">v${escapeHtml(info.latestVersion)}</strong>
      ${dateStr ? `<span class="muted-note" style="margin:0;font-size:0.74rem;">${escapeHtml(dateStr)}</span>` : ''}
      ${assetInfo?.size ? `<span class="muted-note" style="margin:0;font-size:0.74rem;">· ${formatBytes(assetInfo.size)}</span>` : ''}
    </div>
    ${noteLines ? `<div class="snap-preview" style="max-height:28dvh;overflow-y:auto;line-height:1.65;">${noteLines}</div>` : ''}
    <div id="updProgWrap" class="update-prog-wrap" hidden>
      <div class="update-prog-bar"><i id="updProgFill" style="width:0%"></i></div>
      <div id="updProgText" class="muted-note" style="margin:0.25rem 0 0;font-size:0.76rem;">准备下载…</div>
    </div>
  `;

  let footerHtml;
  if (canNativeInstall) {
    footerHtml = `<button type="button" class="btn-secondary" id="updSkipBtn" style="margin-inline-end:auto;">忽略此版</button>
      <button type="button" class="btn-secondary" id="updWebBtn">浏览器打开</button>
      <button type="button" class="btn-primary" id="updInstallBtn">下载并更新</button>`;
  } else {
    const dlUrl = (!apk && info.winAsset?.url) ? info.winAsset.url : (info.apkAsset?.url || info.htmlUrl);
    const dlLbl = (!apk && info.winAsset?.url) ? '下载 Windows 包' : '下载新版 APK';
    footerHtml = `<button type="button" class="btn-secondary" id="updSkipBtn" style="margin-inline-end:auto;">忽略此版</button>
      ${(!apk && info.apkAsset?.url && (globalThis.location.hostname === '127.0.0.1' || globalThis.location.hostname === 'localhost')) ? `<button type="button" class="btn-secondary" id="updCacheLanBtn">缓存给手机局域网更新</button>` : ''}
      <a class="btn-secondary" href="${escapeHtml(info.htmlUrl || GITHUB_RELEASES_URL)}" target="_blank" rel="noopener">查看说明</a>
      <a class="btn-primary" href="${escapeHtml(dlUrl)}" target="_blank" rel="noopener">${dlLbl}</a>`;
  }

  openModal({
    title: `发现新版本 v${info.latestVersion}`,
    bodyHtml,
    footerHtml,
    onMount: (form, dlg) => {
      $('#updCacheLanBtn', form)?.addEventListener('click', async (ev) => {
        const b = ev.currentTarget;
        b.disabled = true; b.textContent = '缓存中…';
        try {
          const r = await fetch('/api/cache-latest-apk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: info.apkAsset.url, version: info.latestVersion, allowMirror: Boolean(mirrorActiveHint(store)) }),
          });
          const j = await r.json();
          if (!r.ok || !j.ok) throw new Error(j.error || '缓存失败');
          b.textContent = '已缓存到电脑';
          toast(`已缓存 v${j.version} APK，手机同 Wi-Fi 点检查更新可直连`);
        } catch (err) {
          b.disabled = false; b.textContent = '重试缓存';
          toast(err.message);
        }
      });
      $('#updSkipBtn', form)?.addEventListener('click', () => {
        store.updateSettings({ skippedUpdateVersion: info.latestVersion });
        toast(`已忽略 v${info.latestVersion}`);
        dlg.close();
      });
      $('#updWebBtn', form)?.addEventListener('click', () => {
        const target = info.htmlUrl || GITHUB_RELEASES_URL;
        if (globalThis.AndroidBridge?.openExternalUrl) globalThis.AndroidBridge.openExternalUrl(target);
        else window.open(target, '_blank', 'noopener');
      });
      const instBtn = $('#updInstallBtn', form);
      instBtn?.addEventListener('click', () => {
        if (instBtn.dataset.pendingInstall === '1') {
          globalThis.AndroidBridge.installPendingApk(`upd_${Date.now()}`);
          return;
        }
        const reqId = `upd_${Date.now()}`;
        const wrap = $('#updProgWrap', form);
        const fill = $('#updProgFill', form);
        const txt = $('#updProgText', form);
        if (wrap) wrap.hidden = false;
        instBtn.disabled = true;
        instBtn.textContent = '下载中…';

        globalThis.__mojianUpdateProgress = (id, pct, received, total, status, errMsg) => {
          if (id !== reqId) return;
          if (fill) fill.style.width = `${Math.max(0, Math.min(100, Number(pct) || 0))}%`;
          if (status === 'downloading') {
            if (txt) txt.textContent = `正在下载 ${pct}% · ${formatBytes(received)}${total ? ` / ${formatBytes(total)}` : ''}`;
          } else if (status === 'verifying') {
            if (txt) txt.textContent = '正在校验安装包完整性…';
          } else if (status === 'needs-permission') {
            if (txt) txt.textContent = errMsg || '请在系统设置开启「允许安装未知应用」，返回后点下方继续安装';
            instBtn.disabled = false;
            instBtn.dataset.pendingInstall = '1';
            instBtn.textContent = '继续安装';
            toast('授权后返回点「继续安装」');
          } else if (status === 'installing') {
            if (txt) txt.textContent = '已调起系统安装器，请确认更新';
            instBtn.disabled = false;
            instBtn.dataset.pendingInstall = '1';
            instBtn.textContent = '重新调起安装';
          } else if (status === 'error') {
            if (txt) txt.textContent = errMsg || '下载失败，请稍后重试或点「浏览器打开」';
            instBtn.disabled = false;
            instBtn.textContent = '重试下载';
            toast(errMsg || '下载失败');
          }
        };

        globalThis.AndroidBridge.downloadAndInstallApk(reqId, info.apkAsset.url, Number(info.apkAsset.size || 0));
      });
    },
  });
}
