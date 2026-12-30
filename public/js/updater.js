// In-app update checker, SHA-256 verified mirror/LAN APK downloader & installer for 墨笺 v2.0
import { escapeHtml, fetchLocalAdmin, validateHttpsMirrorUrl } from './utils.js';
import { $, isApkMode, openModal } from './modals.js';

const GITHUB_LATEST_API = 'https://api.github.com/repos/Moiradimension/mojian/releases/latest';
const GITHUB_META_URL = 'https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json';
const GITHUB_RELEASES_URL = 'https://github.com/Moiradimension/mojian/releases/latest';
const CHECK_INTERVAL_MS = 12 * 3600 * 1000;
export const FALLBACK_APP_VERSION = '2.1.0';

function normalizeLanBase(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s : `http://${s}`;
}

function getMirrorInfo(store) {
  const raw = String(store?.settings?.updateMirrorUrl || '').trim().replace(/\/+$/, '');
  if (!validateHttpsMirrorUrl(raw)) return { prefix: '', host: '' };
  const url = new URL(raw);
  return { prefix: url.href.replace(/\/+$/, ''), host: url.hostname.toLowerCase() };
}

export async function saveDesktopPrefs(prefs) {
  const mirror = String(prefs.updateMirrorUrl || '').trim();
  if (mirror && !validateHttpsMirrorUrl(mirror)) throw new Error('请填写有效的公网 HTTPS 镜像前缀');
  const resp = await fetchLocalAdmin('', '/api/desktop-prefs', prefs);
  const data = await resp.json();
  if (!resp.ok || !data.ok) throw new Error(data.error || '保存桌面偏好失败');
  return data;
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

async function probeLanApk(lanBase) {
  if (!lanBase) return null;
  try {
    const lr = await fetch(`${lanBase}/api/lan-apk-info`, { signal: AbortSignal.timeout(1800) });
    const lj = await lr.json().catch(() => null);
    if (lr.ok && lj?.ok && lj.version) {
      return {
        version: String(lj.version).replace(/^v/i, '').trim(),
        size: Number(lj.size || 0),
        sha256: String(lj.sha256 || '').trim(),
        url: `${lanBase}/download/mojian.apk`,
      };
    }
  } catch { /* LAN unreachable */ }
  return null;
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
  const { prefix: mirror, host: mirrorHost } = getMirrorInfo(store);
  const wrapMirror = (u) => (mirror && u && u.startsWith('https://')) ? `${mirror}/${u}` : u;
  const lanBase = isApkMode() ? normalizeLanBase(store?.settings?.syncServerUrl) : '';

  if (isLocalServer && !isApkMode()) {
    const qs = new URLSearchParams();
    if (force) qs.set('force', '1');
    if (mirror) qs.set('mirror', mirror);
    const resp = await fetch(`/api/check-update${qs.toString() ? `?${qs}` : ''}`, { signal: AbortSignal.timeout(9000) });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok || !j.ok) throw new Error(j.error || `检查更新失败 (HTTP ${resp.status})`);
    data = j;
  } else {
    // Launch parallel fast LAN PC probe (1.8s) so same-Wi-Fi phones never wait 17s!
    const lanPromise = lanBase ? probeLanApk(lanBase) : Promise.resolve(null);
    let loaded = false;

    try {
      const resp = await fetch(wrapMirror(`${GITHUB_META_URL}${force ? `?t=${now}` : ''}`), { signal: AbortSignal.timeout(6500) });
      if (resp.ok) {
        const meta = await resp.json();
        const latestVersion = String(meta.version || '').replace(/^v/i, '').trim();
        if (latestVersion) {
          data = {
            ok: true,
            source: mirror ? 'mirror-meta' : 'raw-meta',
            mirrorHost,
            currentVersion: cur,
            latestVersion,
            versionCode: Number(meta.versionCode || 0),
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
    } catch { /* fall through */ }

    const lanHit = await lanPromise;

    if (!loaded && lanHit && compareSemver(cur, lanHit.version) < 0) {
      // Fast-path: LAN PC already has a newer APK — don't even wait for GitHub API timeout!
      data = {
        ok: true,
        source: 'lan-pc',
        mirrorHost: '',
        currentVersion: cur,
        latestVersion: lanHit.version,
        hasUpdate: true,
        htmlUrl: GITHUB_RELEASES_URL,
        notes: '已通过同一 Wi-Fi 电脑端直连发现新版安装包（局域网极速下载）。',
        publishedAt: '',
        apkAsset: { name: `mojian-v${lanHit.version}.apk`, url: lanHit.url, size: lanHit.size, sha256: lanHit.sha256 },
        winAsset: null,
      };
      loaded = true;
    }

    if (!loaded) {
      try {
        const resp = await fetch(wrapMirror(GITHUB_LATEST_API), {
          headers: { Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(7000),
        });
        if (!resp.ok) throw new Error(resp.status === 403 ? '检查更新暂时受限，请稍后再试' : `检查更新失败 (HTTP ${resp.status})`);
        const rel = await resp.json();
        const latestVersion = String(rel.tag_name || '').replace(/^v/i, '').trim();
        const assets = Array.isArray(rel.assets) ? rel.assets : [];
        const apk = assets.find((a) => /\.apk$/i.test(a.name || ''));
        const win = assets.find((a) => /windows.*\.zip$/i.test(a.name || ''));
        const apkSha = String(apk?.digest || '').replace(/^sha256:/i, '').trim().toLowerCase();
        const winSha = String(win?.digest || '').replace(/^sha256:/i, '').trim().toLowerCase();
        data = {
          ok: true,
          source: mirror ? 'mirror-api' : 'github-api',
          mirrorHost,
          currentVersion: cur,
          latestVersion,
          hasUpdate: compareSemver(cur, latestVersion) < 0,
          htmlUrl: rel.html_url || GITHUB_RELEASES_URL,
          notes: String(rel.body || '').slice(0, 1200),
          publishedAt: rel.published_at || '',
          apkAsset: apk ? { name: apk.name, url: wrapMirror(apk.browser_download_url), size: Number(apk.size || 0), sha256: /^[a-f0-9]{64}$/.test(apkSha) ? apkSha : '' } : null,
          winAsset: win ? { name: win.name, url: wrapMirror(win.browser_download_url), size: Number(win.size || 0), sha256: /^[a-f0-9]{64}$/.test(winSha) ? winSha : '' } : null,
        };
        loaded = true;
      } catch (apiErr) {
        if (lanHit) {
          data = {
            ok: true,
            source: 'lan-pc',
            mirrorHost: '',
            currentVersion: cur,
            latestVersion: lanHit.version,
            hasUpdate: compareSemver(cur, lanHit.version) < 0,
            htmlUrl: GITHUB_RELEASES_URL,
            notes: '来自同一 Wi-Fi 下的电脑端缓存安装包（免代理极速局域网更新）。',
            publishedAt: '',
            apkAsset: { name: `mojian-v${lanHit.version}.apk`, url: lanHit.url, size: lanHit.size, sha256: lanHit.sha256 },
            winAsset: null,
          };
          loaded = true;
        }
        if (!loaded) throw apiErr;
      }
    }

    // Even if GitHub metadata succeeded, prefer instant LAN PC APK download when PC already cached >= latestVersion!
    if (data && lanHit && compareSemver(lanHit.version, data.latestVersion) >= 0) {
      data.lanFastAsset = {
        name: `mojian-v${lanHit.version}.apk`,
        url: lanHit.url,
        size: lanHit.size,
        sha256: data.apkAsset?.sha256 || lanHit.sha256 || '',
      };
    }
  }

  data.currentVersion = cur;
  data.hasUpdate = compareSemver(cur, data.latestVersion) < 0;
  if (store) {
    store.updateSettings({ lastUpdateCheckAt: now });
  }
  return data;
}

export async function cacheLatestApkOnPc(info, store) {
  const { host: mirrorHost } = getMirrorInfo(store);
  const r = await fetchLocalAdmin('', '/api/cache-latest-apk', {
    url: info.apkAsset.url,
    version: info.latestVersion,
    sha256: info.apkAsset.sha256 || '',
    allowMirror: Boolean(mirrorHost),
    mirrorHost,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || '缓存失败');
  return j;
}

const restartProbeHash = '#mojian-restart-probe';
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

async function readHealth(origin, mode = 'cors') {
  const resp = await fetch(origin + '/api/ping', {
    mode, cache: 'no-store', signal: AbortSignal.timeout(1500),
    redirect: mode === 'no-cors' ? 'follow' : 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
  });
  if (resp.type === 'opaque') return null;
  if (!resp.ok) return false;
  const data = await resp.json();
  return data.ok && data.app === 'mojian' && data.isLocal && data.version ? data.version : false;
}

// The new port serves /api/ping only to its own origin. A probe frame reads
// that public health response locally and reports only the version to its parent.
if (globalThis.location?.hash === restartProbeHash && window.parent !== window &&
    loopbackHosts.has(location.hostname) && document.referrer) {
  const parent = new URL(document.referrer);
  if (parent.hostname === location.hostname && parent.protocol === location.protocol && parent.origin !== location.origin) {
    const version = await readHealth(location.origin).catch(() => false);
    window.parent.postMessage({ type: 'mojian-restart', version }, parent.origin);
    // The parent removes this frame on receipt or timeout. Do not bootstrap a second editor.
    await new Promise(() => {});
  }
}

function readVersionInFrame(origin) {
  return new Promise(resolve => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.sandbox = 'allow-scripts allow-same-origin';
    frame.referrerPolicy = 'origin';
    const finish = version => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      frame.remove();
      resolve(version);
    };
    const receive = event => {
      if (event.source === frame.contentWindow && event.origin === origin && event.data?.type === 'mojian-restart') {
        finish(event.data.version);
      }
    };
    const timer = setTimeout(() => finish(false), 2500);
    window.addEventListener('message', receive);
    frame.src = origin + '/' + restartProbeHash;
    document.body.append(frame);
  });
}

async function probeRestart(origin, version) {
  try {
    const local = origin === globalThis.location.origin;
    const health = await readHealth(origin, local ? 'same-origin' : 'no-cors');
    const current = health === null ? await readVersionInFrame(origin) : health;
    if (typeof current === 'string' && compareSemver(current, version) >= 0) {
      return { origin, version: current };
    }
  } catch { /* server restarting */ }
  return null;
}

async function waitForRestart(version) {
  const original = new URL(globalThis.location.href);
  const ports = [3780, 3782, 3783, 3784, 3785, 3786, 3787, 3788, 3789, 3790];
  const alternatives = ports.filter(port => port !== Number(original.port))
    .map(port => original.protocol + '//' + original.hostname + ':' + port);
  for (let tick = 1; tick <= 50; tick++) {
    await new Promise(resolve => setTimeout(resolve, 1200));
    const origins = tick >= 4 && tick % 2 === 0 ? [original.origin, ...alternatives] : [original.origin];
    const hit = (await Promise.all(origins.map(origin => probeRestart(origin, version)))).find(Boolean);
    if (hit) return hit;
  }
  return null;
}

export function openUpdateDialog(info, { store, toast }) {
  const apk = isApkMode();
  const preferredApk = info.lanFastAsset || info.apkAsset;
  const canNativeInstall = apk && Boolean(globalThis.AndroidBridge?.downloadAndInstallApk) && Boolean(preferredApk?.url);
  const dateStr = info.publishedAt ? String(info.publishedAt).slice(0, 10) : '';
  const assetInfo = apk ? preferredApk : info.winAsset || info.apkAsset;
  const { host: mirrorHost } = getMirrorInfo(store);
  const noteLines = String(info.notes || '')
    .split('\n')
    .filter((l) => l.trim())
    .slice(0, 8)
    .map((l) => escapeHtml(l.replace(/^#+\s*/, '').replace(/\*\*/g, '')))
    .join('<br/>');

  const sourceHint = info.lanFastAsset || info.source === 'lan-pc'
    ? ' · 局域网电脑极速通道'
    : (mirrorHost ? ` · 镜像加速 (${escapeHtml(mirrorHost)})` : '');

  const bodyHtml = `
    <div style="display:flex;align-items:baseline;gap:0.55rem;flex-wrap:wrap;margin-bottom:0.55rem;">
      <span style="font-size:0.84rem;color:var(--ink-muted);">当前 v${escapeHtml(info.currentVersion)}</span>
      <span style="color:var(--ink-muted);">→</span>
      <strong style="font-size:1.1rem;color:var(--accent);">v${escapeHtml(info.latestVersion)}</strong>
      ${dateStr ? `<span class="muted-note" style="margin:0;font-size:0.74rem;">${escapeHtml(dateStr)}</span>` : ''}
      ${assetInfo?.size ? `<span class="muted-note" style="margin:0;font-size:0.74rem;">· ${formatBytes(assetInfo.size)}${sourceHint}</span>` : ''}
    </div>
    ${noteLines ? `<div class="snap-preview" style="max-height:28dvh;overflow-y:auto;line-height:1.65;">${noteLines}</div>` : ''}
    <div id="updProgWrap" class="update-prog-wrap" hidden>
      <div class="update-prog-bar"><i id="updProgFill" style="width:0%"></i></div>
      <div id="updProgText" class="muted-note" style="margin:0.25rem 0 0;font-size:0.76rem;">准备下载…</div>
    </div>
  `;

  let footerHtml;
  const host = String(globalThis.location?.hostname || '').toLowerCase();
  const isLoopbackDesktop = !apk && loopbackHosts.has(host);
  const canAutoDesktopUpdate = isLoopbackDesktop && Boolean(info.winAsset?.url);
  if (canNativeInstall) {
    footerHtml = `<button type="button" class="btn-secondary" id="updSkipBtn" style="margin-inline-end:auto;">忽略此版</button>
      <button type="button" class="btn-secondary" id="updWebBtn">浏览器打开</button>
      <button type="button" class="btn-primary" id="updInstallBtn">${info.lanFastAsset || info.source === 'lan-pc' ? '局域网极速更新' : '下载并更新'}</button>`;
  } else if (canAutoDesktopUpdate) {
    footerHtml = `<button type="button" class="btn-secondary" id="updSkipBtn" style="margin-inline-end:auto;">忽略此版</button>
      ${info.apkAsset?.url ? `<button type="button" class="btn-secondary" id="updCacheLanBtn">缓存给手机局域网更新</button>` : ''}
      <a class="btn-secondary" href="${escapeHtml(info.winAsset.url)}" target="_blank" rel="noopener">手动下载 Windows 包</a>
      <button type="button" class="btn-primary" id="updDesktopAutoBtn">一键自动更新</button>`;
  } else {
    const dlUrl = (!apk && info.winAsset?.url) ? info.winAsset.url : (info.apkAsset?.url || info.htmlUrl);
    const dlLbl = (!apk && info.winAsset?.url) ? '下载 Windows 包' : '下载新版 APK';
    footerHtml = `<button type="button" class="btn-secondary" id="updSkipBtn" style="margin-inline-end:auto;">忽略此版</button>
      ${(isLoopbackDesktop && info.apkAsset?.url) ? `<button type="button" class="btn-secondary" id="updCacheLanBtn">缓存给手机局域网更新</button>` : ''}
      <a class="btn-secondary" href="${escapeHtml(info.htmlUrl || GITHUB_RELEASES_URL)}" target="_blank" rel="noopener">查看说明</a>
      <a class="btn-primary" href="${escapeHtml(dlUrl)}" target="_blank" rel="noopener">${dlLbl}</a>`;
  }

  openModal({
    title: `发现新版本 v${info.latestVersion}`,
    bodyHtml,
    footerHtml,
    onMount: (form, dlg) => {
      $('#updDesktopAutoBtn', form)?.addEventListener('click', async (ev) => {
        const b = ev.currentTarget;
        const wrap = $('#updProgWrap', form);
        const fill = $('#updProgFill', form);
        const txt = $('#updProgText', form);
        b.disabled = true;
        b.textContent = '准备下载…';
        if (wrap) wrap.hidden = false;
        if (fill) fill.style.width = '2%';
        if (txt) txt.textContent = `正在连接并下载 v${info.latestVersion} Windows 更新包…`;

        // Poll real streaming download progress from /api/desktop-update-progress
        let progStop = false;
        const progTimer = setInterval(async () => {
          if (progStop) return;
          try {
            const pr = await fetch('/api/desktop-update-progress', { cache: 'no-store', signal: AbortSignal.timeout(1500) });
            if (!pr.ok) return;
            const pj = await pr.json().catch(() => null);
            if (!pj?.ok || progStop) return;
            if (pj.phase === 'downloading') {
              const pct = Math.max(2, Math.min(99, Number(pj.percent || 0)));
              if (fill) fill.style.width = `${pct}%`;
              if (txt) txt.textContent = pj.message || `正在下载 ${pct}%…`;
              b.textContent = `下载中 ${pct}%`;
            } else if (pj.phase === 'verifying') {
              if (fill) fill.style.width = '99%';
              if (txt) txt.textContent = pj.message || '正在校验 SHA-256 完整性…';
              b.textContent = '校验中…';
            } else if (pj.phase === 'launching') {
              if (fill) fill.style.width = '100%';
              if (txt) txt.textContent = pj.message || '正在启动更新脚本并重启…';
              b.textContent = '正在重启更新…';
            }
          } catch { /* server may already be restarting */ }
        }, 250);

        const classifyUpdateErr = (errorType, message) => {
          const msg = String(message || '自动更新失败');
          if (errorType === 'sha256' || /sha-?256|校验不匹配/i.test(msg)) {
            return `SHA-256 完整性校验未通过，已中止更新以保护本机文件。详情：${msg}`;
          }
          if (errorType === 'launch' || /更新桌面端\.ps1|启动/i.test(msg)) {
            return `更新脚本启动失败（请查看日志 %TEMP%\\mojian-update.log）。详情：${msg}`;
          }
          if (errorType === 'network' || /超时|timeout|proxy|代理|connect|econn|fetch/i.test(msg)) {
            return `网络超时或代理异常：${msg}（可在「设置 → 更新加速镜像前缀」填写 HTTPS 镜像或改用手动下载）`;
          }
          return msg;
        };

        try {
          const resp = await fetchLocalAdmin('', '/api/apply-desktop-update', {
            url: info.winAsset.url,
            version: info.latestVersion,
            sha256: info.winAsset.sha256 || '',
            allowMirror: Boolean(mirrorHost),
            mirrorHost,
          });
          const j = await resp.json().catch(() => ({}));
          if (!resp.ok || !j.ok) {
            const errObj = new Error(classifyUpdateErr(j.errorType, j.error || `更新失败 (HTTP ${resp.status})`));
            errObj.classified = true;
            throw errObj;
          }
          progStop = true;
          clearInterval(progTimer);
          if (fill) fill.style.width = '100%';
          if (txt) txt.textContent = j.message || `已校验通过，正在自动重启更新到 v${info.latestVersion}…`;
          b.textContent = '正在重启更新…';
          toast(`正在自动更新到 v${info.latestVersion}，请稍候…`, 6000);
          // Poll /api/ping until the upgraded server comes back online, then reload
          const hit = await waitForRestart(info.latestVersion);
          if (hit) {
            if (txt) txt.textContent = `已更新至 v${hit.version}，正在刷新界面…`;
            setTimeout(() => {
              if (hit.origin === globalThis.location.origin) globalThis.location.reload();
              else globalThis.location.replace(hit.origin + '/');
            }, 500);
          } else {
            b.disabled = false;
            b.textContent = '重新检测';
            if (txt) txt.textContent = '等待重启超时：请查看 PowerShell 更新窗口与日志 %TEMP%\\mojian-update.log，或手动重启 墨笺.exe。';
          }
        } catch (err) {
          progStop = true;
          clearInterval(progTimer);
          b.disabled = false;
          b.textContent = '重试自动更新';
          if (fill) fill.style.width = '0%';
          const shown = err.classified ? err.message : classifyUpdateErr('', err.message);
          if (txt) txt.textContent = shown;
          toast(shown, 6000);
        }
      });
      $('#updCacheLanBtn', form)?.addEventListener('click', async (ev) => {
        const b = ev.currentTarget;
        b.disabled = true; b.textContent = '缓存中…';
        try {
          const j = await cacheLatestApkOnPc(info, store);
          b.textContent = '已缓存到电脑';
          toast(`已校验并缓存 v${j.version} APK，手机同 Wi-Fi 点检查更新可直连`);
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
            if (txt) txt.textContent = '正在校验 SHA-256 与签名完整性…';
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

        const sha256 = String(preferredApk.sha256 || info.apkAsset?.sha256 || '').trim();
        const allowHost = (info.lanFastAsset || info.source === 'lan-pc') ? '' : mirrorHost;
        if (globalThis.AndroidBridge.downloadAndInstallApkEx) {
          globalThis.AndroidBridge.downloadAndInstallApkEx(reqId, preferredApk.url, Number(preferredApk.size || 0), sha256, allowHost);
        } else {
          globalThis.AndroidBridge.downloadAndInstallApk(reqId, preferredApk.url, Number(preferredApk.size || 0));
        }
      });
    },
  });
}
