// View 5: Sync, Direct APK WebDAV, PC E2EE WebDAV, LAN APK Relay Cache, SAF & Backup Restore for 墨笺 v2.0
import { renderQrSvg } from './qr.js';
import { buildEpubBytes, buildDocxBytes, buildWordDocHtml, PLATFORM_PRESETS, formatForPlatform } from './epub.js';
import { verifyLibraryIntegrity } from './proofread.js';
import { checkForUpdate, cacheLatestApkOnPc } from './updater.js';
import {
  formatRelativeTime,
  formatNumber,
  escapeHtml,
  copyText,
  downloadTextFile,
  downloadBinaryFile,
  encryptE2eePayload,
  formatBookAsTxt,
  formatBookAsMarkdown,
} from './utils.js';
import { $, $$, isApkMode, syncStatusCode, openModal, confirmModal } from './modals.js';

const backupNames = { local: '本机存储', lan: '电脑同步', webdav: 'WebDAV 云端', saf: 'SAF 防丢目录' };

function backupStatusRows(sync, apk, isLocalServer) {
  const statuses = sync.getBackupTargetStatuses();
  return Object.entries(backupNames).map(([key, name]) => {
    const { ok, lastAt, version, pending, error, failed } = statuses[key];
    const unavailable = (key === 'saf' && !apk) || (key === 'webdav' && !apk && !isLocalServer);
    const partial = key === 'saf' && ok && failed > 0;
    const fault = !partial && (ok === false || error);
    const ready = !unavailable && !partial && !pending && !fault && ok;
    const color = fault ? '#ce4848' : ready ? '#3a8f5d' : '#ce8b21';
    const label = unavailable ? (key === 'saf' ? '仅手机可用' : '请在电脑端操作')
      : fault ? '失败' : partial ? '部分失败' : pending ? '待处理' : ready ? '正常' : '未确认';
    return `<div class="setting-row" style="gap:.6rem;padding:.48rem 0;">
      <div style="min-width:0;overflow-wrap:anywhere;">
        <strong><span class="led-dot" style="background:${color};" aria-hidden="true"></span> ${name}</strong> · ${label}
        <div class="muted-note mono" style="margin:0;font-size:.74rem;">${lastAt ? `上次成功 ${formatRelativeTime(lastAt)}` : '暂无成功记录'} · 版本 ${Number(version) || 0} · 待处理 ${Number(pending) || 0}</div>
        ${error ? `<div class="error-note" style="margin:0;">${escapeHtml(error)}</div>` : ''}
      </div>
      <button type="button" class="mini-btn" data-backup-retry="${key}" aria-label="重试${name}" ${unavailable ? 'disabled' : ''}>重试</button>
    </div>`;
  }).join('');
}

const integrityLabels = {
  orphanBook: '作品缺失', orphanVol: '分卷缺失',
  volumeBookMismatch: '分卷跨作品', volumeKindMismatch: '分卷类型不符',
  missingOutline: '绑定大纲缺失', outlineBookMismatch: '大纲跨作品', outlineKindMismatch: '绑定对象非大纲',
  missingConflictParent: '冲突原稿缺失', duplicateVolumeOrder: '分卷序号重复', duplicateEntryOrder: '条目序号重复',
};

function integrityReport(r) {
  const counts = Object.entries(integrityLabels).map(([key, label]) =>
    `<span>${label} <strong>${r.details[key] || 0}</strong></span>`).join('');
  const issues = r.anomalies.map((a) => {
    const ids = [a.entryId, a.volumeId, a.bookId, a.volumeBookId, a.boundOutlineId, a.conflictOf, ...(a.ids || [])];
    const info = [a.kind, a.volumeKind, a.order != null ? `序号 ${a.order}` : '', ...ids].filter(Boolean).join(' · ');
    return `<li style="margin:.4rem 0;"><strong>${escapeHtml(integrityLabels[a.type] || a.type)}</strong> · ${escapeHtml(info)}</li>`;
  }).join('');
  return `<p class="muted-note">${r.ok ? '未发现结构异常' : `发现 ${r.anomalies.length} 处结构异常`} · 冲突副本 ${r.conflicts} 份</p>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.35rem;font-size:.82rem;">${counts}</div>
    ${issues ? `<ol tabindex="0" aria-label="结构异常明细（只读）" style="max-height:32dvh;overflow:auto;overflow-wrap:anywhere;padding-inline-start:1.5rem;font-size:.8rem;">${issues}</ol>` : ''}`;
}

function safMessage({ mainBackupOk, written = 0, failed = 0, skipped, noDir }) {
  if (noDir) return '请先选择防丢备份目录';
  if (skipped) return '正在进行另一轮备份，请稍候';
  if (!mainBackupOk) return `主全库备份 JSON 写入失败（已写入 ${written} 个其他文件，失败 ${failed} 个），请检查手机存储空间`;
  if (failed) return `主备份已保存，但 ${failed} 个镜像文件写入失败（成功 ${written} 个）`;
  return `全量备份完成（已写入 ${written} 个文件）`;
}

function checkedResult(result) {
  if (result.ok === false) throw new Error(result.error?.message || result.error || '操作失败');
  return result;
}

export function renderSyncView(ctx) {
  const {
    store, getSync, ui, isNightMode, tap, toast,
    renderSidebarTree, openDeviceDialog, openAppearanceDialog,
    openAppLockSetupDialog, openGlobalTrashModal, openExportBookModal,
    onCheckUpdate, checkBookUnlocked,
  } = ctx;
  const sync = getSync();
  const rerender = () => renderSyncView(ctx);

  const container = $('#viewSync');
  const info = sync.serverInfo;
  const isLocalServer = sync.isLocal && Boolean(info?.pairPin);
  const apk = isApkMode();
  const lanList = info?.lanUrls || [];
  const selectedLan = lanList[Math.min(ui.selectedLanIdx, Math.max(0, lanList.length - 1))];
  let qrSvg = '';
  const qrValue = ui.qrMode === 'apk' ? selectedLan?.apkDeepLink : selectedLan?.pairUrl;
  if (isLocalServer && qrValue) {
    try { qrSvg = renderQrSvg(qrValue, { sizePx: 196, margin: 3 }); } catch {
      qrSvg = '<p style="color:#473521;max-width:12rem;">配对链接过长，无法生成二维码，请直接复制下方网址与 PIN</p>';
    }
  }
  const beams = store.listBeams();
  const s = store.settings;
  const wdLocal = s.webdavLocal || {};
  const refreshPanel = () => {
    const panel = $('#backupTargetRows', container);
    if (panel && ui.view === 'sync') panel.innerHTML = backupStatusRows(sync, apk, isLocalServer);
  };

  container.innerHTML = `
    <header class="page-header">
      <div class="page-title-wrap"><h1 class="page-title">同步</h1></div>
      <button type="button" class="icon-btn mono-icon-btn mobile-only" data-theme-toggle aria-label="切换昼夜模式"><span class="theme-glyph">${isNightMode() ? '昼' : '夜'}</span></button>
      <button type="button" class="btn-primary pill-add" id="syncNowBtn">立即同步</button>
    </header>
    <div class="page-inner">
      <section class="sync-block">
        <h2><span class="led-dot" data-status="${escapeHtml(sync.status)}"></span> ${isLocalServer && (info?.onlineRemoteCount || 0) === 0 && sync.status === 'local-ready' ? '本机服务运行中 · 暂无其他设备连接' : `同步状态 · ${escapeHtml(syncStatusCode(sync.status))}`}</h2>
        ${(() => {
          const u = String(s.syncServerUrl || '').trim();
          const m = u.match(/^http:\/\/([^/:]+)/i);
          if (!m) return '';
          const h = m[1];
          const isPriv = h === 'localhost' || h === '127.0.0.1' || h.startsWith('192.168.') || h.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
          if (isPriv) return '';
          return `<div class="inline-banner" style="margin:0.35rem 0 0.55rem;"><span>当前局域网同步地址非私网 IP 且为明文 HTTP；在公共 Wi-Fi 下建议改用 WebDAV 端到端加密。</span></div>`;
        })()}
        <p class="muted-note">
          设备：<strong>${escapeHtml(s.deviceName || '本机')}</strong> · 待传：<span class="mono">${store.dirtyCount()}</span>
          · 上次同步：${store.state.lastSyncAt ? formatRelativeTime(store.state.lastSyncAt) : '未同步'}
          ${apk ? ' · Android 端' : ''}
        </p>
        ${sync.lastError ? `<p class="error-note">${escapeHtml(sync.lastError)}</p>` : ''}
        ${sync.lastResyncSummary ? `<p class="muted-note" style="color:var(--ink);">上次${sync.lastResyncSummary.fullResync ? '全量核对' : '同步'}：推送 <strong>${sync.lastResyncSummary.pushed}</strong> 项 / 拉取 <strong>${sync.lastResyncSummary.pulled}</strong> 项 / 冲突 <strong>${sync.lastResyncSummary.conflicts}</strong> 项 / 孤儿缺父 <strong>${sync.lastResyncSummary.missingParents}</strong> 项${sync.lastResyncSummary.storeSwitched ? '（检测到新库，已自动重置游标并全量合并）' : ''}</p>` : ''}
        ${(() => {
          const oc = store.listOrphanEntries ? store.listOrphanEntries().length : 0;
          if (!oc) return '';
          return `<div class="inline-banner" style="margin:0.25rem 0 0.55rem;border-color:var(--accent);"><span>检测到 ${oc} 篇「未关联作品的找回章节」，点「全量重新同步」可尝试自动补全，或回书架归入作品。</span><button type="button" class="mini-btn active" data-nav="shelf">回书架查看</button></div>`;
        })()}
        <div class="btn-row">
          <button type="button" class="btn-secondary" id="fullResyncBtn" title="强制核对全部本地文稿">全量重新同步</button>
          <button type="button" class="btn-secondary" id="editDeviceBtn">设备与服务器</button>
          <button type="button" class="btn-secondary" id="syncAppearanceBtn">主题 · 设置</button>
          <button type="button" class="btn-secondary" id="appLockBtn">${s.appLockHash ? '密码锁：已开' : '密码锁：未开'}</button>
          <button type="button" class="btn-secondary" id="syncTrashBtn">回收站 (${store.listTrash().length + store.listTrashBooks().length})</button>
          <button type="button" class="btn-secondary" id="syncCheckUpdateBtn">检查更新</button>
        </div>
        <div class="setting-row" style="border-bottom:0;padding-bottom:0;">
          <label for="autoSyncToggle">停笔自动双向同步</label>
          <input type="checkbox" id="autoSyncToggle" ${s.autoSync ? 'checked' : ''} />
        </div>
      </section>

      <section class="sync-block" aria-label="四目标备份状态">
        <h2>备份状态</h2>
        <div id="backupTargetRows">${backupStatusRows(sync, apk, isLocalServer)}</div>
      </section>

      ${!isLocalServer ? `
        <section class="sync-block">
          <h2>连接电脑局域网同步</h2>
          <p class="muted-note">同一 Wi-Fi 或手机热点下点「自动发现电脑」即可自动识别（含热点定向广播与网段直扫），也可手动填写电脑端显示的地址与 4 位 PIN。</p>
          ${apk && sync.lastError && s.syncServerUrl ? `<div class="inline-banner" style="margin:0.25rem 0 0.55rem;"><span>提示：切到手机热点后电脑 IP 会变，点下方「自动发现电脑」重连；同时请确认电脑防火墙已放行 Private 与 Public 网络（TCP 3780 / UDP 3781，可运行根目录 <code>放行防火墙.ps1</code>）。</span></div>` : ''}
          ${apk && sync.lastDiscoverDiag?.vpnActive && sync.lastDiscoverDiag?.diag ? `<div class="inline-banner" style="margin:0.25rem 0 0.55rem;"><span>${escapeHtml(sync.lastDiscoverDiag.diag)}</span></div>` : ''}
          ${apk ? `<div class="btn-row" style="margin:0.35rem 0 0.7rem;">
            <button type="button" class="btn-primary" id="autoDiscoverBtn">自动发现电脑（支持热点）</button>
          </div>
          <div id="discoverResults" class="device-list" hidden></div>` : ''}
          <form id="apkPairForm">
            <label for="apkServerInput" class="field-label">服务器地址</label>
            <input type="text" id="apkServerInput" class="full-input mono" value="${escapeHtml(s.syncServerUrl || '')}" placeholder="http://192.168.1.100:3780" />
            <label for="apkPinInput" class="field-label">4 位配对码 (PIN)</label>
            <input type="text" id="apkPinInput" class="full-input mono" inputmode="numeric" maxlength="6" placeholder="例如 4820" />
            <div class="btn-row">
              <button type="submit" class="btn-primary">连接并同步</button>
              <button type="button" class="btn-secondary" id="pastePairLinkBtn">粘贴配对链接</button>
            </div>
          </form>
        </section>
      ` : `
        <section class="sync-block">
          <h2>手机扫码或自动发现直连</h2>
          ${lanList.length ? `
            <div class="filter-strip">
              <button type="button" class="mini-btn ${ui.qrMode === 'web' ? 'active' : ''}" data-qr-mode="web">浏览器扫码</button>
              <button type="button" class="mini-btn ${ui.qrMode === 'apk' ? 'active' : ''}" data-qr-mode="apk">APK 直连扫码</button>
            </div>
            <div class="qr-grid">
              <div class="qr-plate">${qrSvg}</div>
              <div>
                <p class="muted-note" style="color:var(--ink);">${ui.qrMode === 'apk' ? '手机 App「同步」可点「自动发现电脑」免输 IP，或扫码直接绑定。' : '手机浏览器扫码直接打开并自动配对；也可点下方下载 APK 局域网直装。'}</p>
                ${lanList.length > 1 ? `<select id="lanSelect" class="full-input">${lanList.map((it, idx) => `<option value="${idx}" ${idx === ui.selectedLanIdx ? 'selected' : ''}>${escapeHtml(it.name)} — ${escapeHtml(it.url)}${it.isHotspot ? '（Windows 移动热点）' : (it.isVirtual ? '（虚拟/隧道网卡，通常勿选）' : '')}</option>`).join('')}</select>` : ''}
                ${selectedLan.isHotspot ? `<div class="inline-banner" style="margin:0.35rem 0 0.55rem;"><span>当前为 Windows 移动热点网卡（192.168.137.1），连接该热点的手机可直接同步。</span></div>` : (selectedLan.isVirtual ? `<div class="inline-banner" style="margin:0.35rem 0 0.55rem;"><span>当前选中的「${escapeHtml(selectedLan.name)}」为虚拟/隧道网卡，手机可能无法直连，请切换为 WLAN / 以太网物理网卡。</span></div>` : '')}
                <div class="url-box">${escapeHtml(selectedLan.url)}</div>
                <div style="display:flex;align-items:center;gap:0.75rem;margin-top:0.5rem;flex-wrap:wrap;">
                  <span class="mono muted-note" style="margin:0;">PIN</span>
                  <span class="pin-display">${escapeHtml(info.pairPin)}</span>
                </div>
                <div class="btn-row">
                  <button type="button" class="btn-secondary" id="copyLanUrlBtn">复制网址</button>
                  <button type="button" class="btn-secondary" id="copyPairDeepBtn">复制配对码链</button>
                  <button type="button" class="btn-secondary" id="openMirrorDirBtn">打开 TXT 文件夹</button>
                  <button type="button" class="btn-secondary" id="syncCacheApkBtn">缓存新版 APK 给手机</button>
                  <a class="btn-secondary" href="/download/mojian.apk" download>下载 APK</a>
                  <button type="button" class="btn-secondary" id="resetPairBtn">重置 PIN</button>
                </div>
              </div>
            </div>
          ` : `<p class="error-note">未检测到局域网 IPv4，请检查 Wi-Fi。</p>`}
          ${Array.isArray(info?.devices) && info.devices.length ? `
            ${(() => {
              const remoteDevs = info.devices.filter((d) => !d.isLocal);
              const onlineCnt = Number(info.onlineRemoteCount || 0);
              return `<div class="field-label" style="margin-top:1rem;">${remoteDevs.length ? `已连接手机 / 其他设备（当前在线 ${onlineCnt} 台 · 历史共 ${remoteDevs.length} 台）` : '暂无其他设备连接（仅本机服务运行）'}</div>`;
            })()}
            <div class="device-list">
              ${info.devices.map((d) => {
                const isSelf = Boolean(d.isLocal);
                const live = !isSelf && (Boolean(d.online) || (Date.now() - (d.lastSeenAt || 0)) < 60 * 1000);
                return `<div class="device-row">
                  <span class="device-row-main"><span class="online-dot ${live ? 'is-live' : ''}"></span><strong>${escapeHtml(d.label || '设备')}</strong>${isSelf ? `<span class="muted-note" style="margin:0;font-size:0.7rem;">（本机）</span>` : ''}</span>
                  <span class="muted-note" style="margin:0;font-size:0.75rem;">${isSelf ? '本机服务' : (live ? '在线 · ' : '离线 · ')}${isSelf ? '' : formatRelativeTime(d.lastSeenAt)}</span>
                </div>`;
              }).join('')}
            </div>
          ` : ''}
          <p class="muted-note" style="margin-top:0.6rem;font-size:0.74rem;">快捷键：<span class="kbd-hint">Ctrl+S</span> 保存同步 · <span class="kbd-hint">Ctrl+K</span> 全局检索 · <span class="kbd-hint">Ctrl+B</span> 收起侧栏 · <span class="kbd-hint">Ctrl+\\</span> 设定/对照 · <span class="kbd-hint">Ctrl+/</span> 全部快捷键</p>
        </section>
      `}

      ${apk ? `
        <details class="details-box" ${wdLocal.url ? 'open' : ''}>
          <summary><span>手机直连坚果云 WebDAV（无需电脑）</span><span class="mono" style="font-size:0.75rem;">+</span></summary>
          <p class="muted-note">出门在外用 5G 也能直接把手机文稿备份或合并到坚果云 / Alist / Nextcloud（填写“应用专用密码”，支持 HTTPS 端到端加密与每日历史快照）。</p>
          <form id="apkWebdavForm" style="padding:0.4rem 0 0.7rem;">
            <label for="awdUrl" class="field-label">服务器地址</label>
            <input type="url" id="awdUrl" class="full-input" value="${escapeHtml(wdLocal.url || '')}" placeholder="https://dav.jianguoyun.com/dav/" />
            <label for="awdUser" class="field-label">账号</label>
            <input type="text" id="awdUser" class="full-input" value="${escapeHtml(wdLocal.username || '')}" />
            <label for="awdPass" class="field-label">应用专用密码</label>
            <input type="password" id="awdPass" class="full-input" value="" autocomplete="new-password" placeholder="${wdLocal.password ? '已安全保存（留空保持不变，输入 CLEAR 清除）' : '应用专用密码'}" />
            <label for="awdPath" class="field-label">远端路径</label>
            <input type="text" id="awdPath" class="full-input" value="${escapeHtml(wdLocal.remotePath || 'mojian/mojian-sync.json')}" />
            <label for="awdE2ee" class="field-label">端到端加密口令（可选 · AES-256-GCM）</label>
            <input type="password" id="awdE2ee" class="full-input" value="" autocomplete="new-password" placeholder="${wdLocal.e2eeKey ? '已安全保存（留空保持不变，输入 CLEAR 清除）' : '留空不加密，填写后云端仅存密文'}" />
            <label class="setting-row" style="border-bottom:0;"><span>停笔自动增量云同步</span><input id="awdAutoChk" type="checkbox" ${wdLocal.autoBackup ? 'checked' : ''} /></label>
            <div class="btn-row">
              <button type="submit" class="btn-secondary">保存</button>
              <button type="button" class="btn-secondary" id="awdTestBtn">测试直连</button>
              <button type="button" class="btn-primary" id="awdPushBtn">上传云端</button>
              <button type="button" class="btn-secondary" id="awdPullBtn">拉取合并</button>
            </div>
            ${wdLocal.lastSyncAt ? `<p class="muted-note">上次同步：${formatRelativeTime(wdLocal.lastSyncAt)}</p>` : ''}
          </form>
        </details>
      ` : ''}

      <section class="sync-block">
        <h2>隔空快传板</h2>
        <form id="beamForm" class="quick-capture-box" style="background:var(--surface);box-shadow:none;margin:0;padding:0.75rem 0.85rem;">
          <label for="beamInput" class="sr-only">输入快传文字</label>
          <textarea id="beamInput" placeholder="发一句台词、链接或参考段落到另一端…"></textarea>
          <div class="quick-capture-foot"><span class="muted-note" style="margin:0;font-size:0.72rem;">双向同步</span><span class="btn-row" style="margin:0;"><button type="button" class="btn-secondary" id="beamPasteBtn">粘贴发送</button><button type="submit" class="btn-primary">发送</button></span></div>
        </form>
        <div class="beam-list">
          ${beams.length ? beams.map((b) => `<div class="beam-item">
            <div class="beam-text">${escapeHtml(b.text)}</div>
            <div class="beam-meta">
              <span>${escapeHtml(b.deviceLabel || '设备')} / ${formatRelativeTime(b.createdAt)}</span>
              <span class="btn-row" style="margin:0;">
                <button type="button" class="mini-btn" data-copy-beam="${escapeHtml(b.id)}">复制</button>
                <button type="button" class="mini-btn" data-beam-to-idea="${escapeHtml(b.id)}">存断片</button>
                <button type="button" class="mini-btn" data-del-beam="${escapeHtml(b.id)}">删</button>
              </span>
            </div>
          </div>`).join('') : `<p class="muted-note">暂无快传记录。</p>`}
        </div>
      </section>

      <section class="sync-block">
        <h2>导出作品、备份与安全自检</h2>
        ${(() => {
          const allBooks = store.listBooks();
          const ideaList = store.listEntries({ bookId: null, kind: 'idea' });
          const chosenBookId = (ui.activeBookId && allBooks.some((b) => b.id === ui.activeBookId)) ? ui.activeBookId : (allBooks[0]?.id || '');
          const curPlat = store.settings.exportPlatform || 'general';
          if (allBooks.length) {
            return `<label for="syncExportBookSelect" class="field-label" style="margin-top:0;">选择要导出的作品</label>
              <select id="syncExportBookSelect" class="full-input">${allBooks.map((b) => `<option value="${escapeHtml(b.id)}" ${b.id === chosenBookId ? 'selected' : ''}>${b.locked ? '🔒 ' : ''}${escapeHtml(b.title)}（${formatNumber(store.bookWordCount(b.id))} 字）</option>`).join('')}</select>
              <label for="syncExportPlatform" class="field-label">TXT 平台排版规范</label>
              <select id="syncExportPlatform" class="full-input">${Object.entries(PLATFORM_PRESETS).map(([k, v]) => `<option value="${k}" ${k === curPlat ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
              <div class="btn-row">
                <button type="button" class="btn-primary" data-sync-exp="docx">Word (.docx)</button>
                <button type="button" class="btn-secondary" data-sync-exp="epub">电子书 (.epub)</button>
                <button type="button" class="btn-secondary" data-sync-exp="txt">纯文本 (.txt)</button>
                <button type="button" class="btn-secondary" data-sync-exp="md">Markdown (.md)</button>
                <button type="button" class="btn-secondary" id="syncOpenExportModalBtn">按卷导出…</button>
              </div>`;
          }
          if (ideaList.length) {
            return `<p class="muted-note">当前暂无作品，可直接导出全部断片（${ideaList.length} 条）。</p>
              <div class="btn-row">
                <button type="button" class="btn-primary" id="syncExportIdeasTxtBtn">导出断片 (.txt)</button>
                <button type="button" class="btn-secondary" id="syncExportIdeasMdBtn">导出断片 (.md)</button>
              </div>`;
          }
          return `<p class="muted-note">暂无可导出的作品或断片。</p>`;
        })()}
        ${apk ? `<div class="field-label" style="margin-top:1rem;">手机本地防丢目录（卸载 App 稿子不丢）</div>
          <p class="muted-note">${escapeHtml(globalThis.AndroidBridge?.getBackupDirLabel?.() || '未选择目录，推荐选 Documents/墨笺备份')} ${store.settings.safLastBackupAt ? `· 上次：${formatRelativeTime(store.settings.safLastBackupAt)}` : ''}</p>
          <label class="setting-row" style="border-bottom:0;padding:0.25rem 0 0.45rem;"><span>退出章节时自动防抖镜像</span><input id="safAutoToggle" type="checkbox" ${s.safAutoBackup !== false ? 'checked' : ''} /></label>
          <div class="btn-row">
            <button type="button" class="btn-secondary" id="chooseSafDirBtn">选择备份目录</button>
            <button type="button" class="btn-secondary" id="runSafBackupBtn">立即全量镜像</button>
            <button type="button" class="btn-secondary" id="clearSafDirBtn">清除</button>
          </div>` : ''}
        <div class="field-label" style="margin-top:1rem;">备份、加密归档与导入</div>
        ${info?.mirrorDir ? `<div class="url-box">${escapeHtml(info.mirrorDir)}</div>` : `<p class="muted-note">支持导入 <code>.docx / .doc / .txt / .md</code>（自动切章）或 <code>.json / .mjenc</code> 加密备份。</p>`}
        <div class="btn-row">
          <button type="button" class="btn-secondary" id="exportBackupBtn">导出备份 (.JSON)</button>
          <button type="button" class="btn-secondary" id="exportEncBackupBtn">加密归档 (.MJENC)</button>
          <button type="button" class="btn-secondary" id="importBackupBtn">导入文件</button>
          <button type="button" class="btn-secondary" id="integrityCheckBtn">完整性自检</button>
          ${isLocalServer ? `<button type="button" class="btn-secondary" id="openServerBackupsBtn">历史自动备份</button>` : ''}
          ${info ? `<button type="button" class="btn-secondary" id="refreshMirrorBtn">刷新 TXT 镜像</button>` : ''}
        </div>
      </section>

      ${isLocalServer ? `
        <details class="details-box" ${info?.webdav?.url ? 'open' : ''}>
          <summary><span>电脑端云同步 (WebDAV · 支持 E2EE 端到端加密)</span><span class="mono" style="font-size:0.75rem;">+</span></summary>
          <p class="muted-note">若手机端已开启端到端加密口令，请在此填写相同口令，确保双端密文互通且不被明文覆盖。</p>
          <form id="webdavForm" style="padding:0.5rem 0 0.75rem;">
            <label for="wdUrl" class="field-label">服务器地址</label><input type="url" id="wdUrl" class="full-input" value="${escapeHtml(info?.webdav?.url || '')}" placeholder="https://dav.jianguoyun.com/dav/" />
            <label for="wdUser" class="field-label">账号</label><input type="text" id="wdUser" class="full-input" value="${escapeHtml(info?.webdav?.username || '')}" />
            <label for="wdPass" class="field-label">应用专用密码 ${info?.webdav?.hasPassword ? '(已保存)' : ''}</label><input type="password" id="wdPass" class="full-input" placeholder="${info?.webdav?.hasPassword ? '留空保持已保存密码，输入 CLEAR 清除' : '应用专用密码'}" />
            <label for="wdPath" class="field-label">远端路径</label><input type="text" id="wdPath" class="full-input" value="${escapeHtml(info?.webdav?.remotePath || 'mojian/mojian-sync.json')}" />
            <label for="wdE2ee" class="field-label">端到端加密口令 ${info?.webdav?.hasE2eeKey ? '(已保存)' : '(可选 · AES-256-GCM)'}</label><input type="password" id="wdE2ee" class="full-input" placeholder="${info?.webdav?.hasE2eeKey ? '留空保持已保存口令；输入 CLEAR 清除' : '与手机端保持一致，留空则不加密'}" />
            <div class="btn-row">
              <button type="submit" class="btn-secondary">保存</button>
              <button type="button" class="btn-secondary" id="wdTestBtn">测试</button>
              <button type="button" class="btn-primary" id="wdPushBtn">上传</button>
              <button type="button" class="btn-secondary" id="wdPullBtn">拉取合并</button>
            </div>
          </form>
        </details>
      ` : ''}
    </div>
  `;

  $$('[data-qr-mode]', container).forEach((b) => b.addEventListener('click', () => { ui.qrMode = b.dataset.qrMode; rerender(); }));
  $('#syncNowBtn')?.addEventListener('click', async () => {
    tap('light');
    const res = await sync.syncNow({ manual: true });
    const okMsg = res.conflicts?.length
      ? `发现 ${res.conflicts.length} 处冲突，已打开合并对比`
      : (res.storeSwitched
          ? `已识别新库并全量同步：推送 ${res.pushed} / 拉取 ${res.pulled}`
          : (sync.status === 'local-ready' ? '本机已存 · 暂无其他设备连接' : '已同步'));
    toast(res.ok ? okMsg : (res.needsPair ? '请输入配对码' : '离线 · 本地已存'));
    if (ui.view === 'sync') rerender();
  });
  $('#fullResyncBtn')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = '全量核对中…';
    tap('light');
    try {
      const res = await sync.forceFullResync();
      if (res.ok) {
        const msg = `全量核对完成：推送 ${res.pushed} 项 / 拉取 ${res.pulled} 项 / 冲突 ${res.conflicts?.length || 0} 项 / 孤儿缺父 ${res.missingParentsCount || 0} 项`;
        toast(msg, 5000);
        renderSidebarTree?.();
      } else {
        toast(res.needsPair ? '请先完成配对码连接' : (res.error || '离线 · 无法连接同步服务'));
      }
      if (ui.view === 'sync') rerender();
    } finally {
      btn.disabled = false;
      btn.textContent = '全量重新同步';
    }
  });
  $('#syncCacheApkBtn')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = '获取版本并缓存中…';
    try {
      const upd = await checkForUpdate({ force: true, store, isLocalServer: true });
      if (!upd?.apkAsset?.url) throw new Error('未获取到新版 APK 信息');
      const res = await cacheLatestApkOnPc(upd, store);
      btn.textContent = `已缓存 v${res.version}`;
      toast(`已校验并缓存 v${res.version}，手机同 Wi-Fi 点检查更新可秒连更新`);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '缓存新版 APK 给手机';
      toast(`缓存失败：${err.message}`);
    }
  });
  $('#autoDiscoverBtn')?.addEventListener('click', async () => {
    const btn = $('#autoDiscoverBtn');
    const box = $('#discoverResults');
    if (btn) { btn.disabled = true; btn.textContent = '正在扫描局域网/热点…'; }
    try {
      const list = await sync.discoverLanServers();
      if (!list.length) {
        const vpnTip = sync.lastDiscoverDiag?.vpnActive ? '（检测到手机 VPN 已开启，请将墨笺或局域网网段设为绕过 VPN）' : '';
        toast(`未扫描到电脑${vpnTip}；请确认电脑端墨笺已运行、防火墙已放行 Private/Public 规则`);
        if (box) box.hidden = true;
        rerender();
      } else {
        if (box) {
          box.hidden = false;
          box.innerHTML = list.map((it) => `<div class="device-row">
            <span class="device-row-main"><span class="online-dot is-live"></span><strong>${escapeHtml(it.hostname || '电脑')}</strong><span class="muted-note mono" style="margin:0;font-size:0.72rem;">${escapeHtml(it.url)}${it.via === 'scan' ? ' · 热点直扫' : ''}</span></span>
            <button type="button" class="mini-btn active" data-pick-server="${escapeHtml(it.url)}">填入连接</button>
          </div>`).join('');
          $$('[data-pick-server]', box).forEach((pb) => pb.addEventListener('click', async () => {
            const url = pb.dataset.pickServer;
            $('#apkServerInput').value = url;
            const prevUrl = store.settings.syncServerUrl;
            store.updateSettings({ syncServerUrl: url });
            const ping = await sync.ping();
            if (ping.ok && ping.authed) {
              await sync.fetchInfo();
              sync.connectEvents();
              await sync.syncNow({ manual: true });
              toast('已自动重连并同步完成');
              rerender(); renderSidebarTree();
            } else if (ping.ok && !ping.authed) {
              toast('已填入地址，请输入电脑上显示的 4 位 PIN');
              $('#apkPinInput')?.focus();
            } else {
              store.updateSettings({ syncServerUrl: prevUrl });
              toast(ping.error || '暂时无法连接到该地址');
            }
          }));
        }
        const firstUrl = list[0].url;
        if (firstUrl) {
          $('#apkServerInput').value = firstUrl;
          if (list.length === 1 && store.settings.syncToken) {
            const prevUrl = store.settings.syncServerUrl;
            store.updateSettings({ syncServerUrl: firstUrl });
            const ping = await sync.ping({ timeoutMs: 3500 });
            if (ping.ok && ping.authed) {
              await sync.fetchInfo();
              sync.connectEvents();
              await sync.syncNow({ manual: true });
              toast(`已自动发现 ${list[0].hostname || firstUrl} 并同步完成`);
              rerender(); renderSidebarTree();
              return;
            }
            store.updateSettings({ syncServerUrl: prevUrl });
          }
          toast(`发现 ${list.length} 台电脑：${list[0].hostname || firstUrl}`);
        }
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '自动发现电脑（支持热点）'; }
    }
  });
  $('#openMirrorDirBtn')?.addEventListener('click', async () => {
    try { await sync.openMirrorDir(); toast('已打开文稿镜像文件夹'); } catch (err) { toast(err.message); }
  });
  $('#beamPasteBtn')?.addEventListener('click', async () => {
    try {
      const txt = (await navigator.clipboard?.readText?.() || '').trim();
      if (!txt) { toast('剪贴板为空'); return; }
      tap('light'); store.addBeam(txt); sync.scheduleSync(200); toast('已粘贴并发送快传'); rerender();
    } catch {
      toast('请手动粘贴到输入框后点发送');
    }
  });
  $('#apkPairForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await sync.pairWithPin($('#apkPinInput').value.trim(), $('#apkServerInput').value.trim()); toast('配对成功'); rerender(); renderSidebarTree(); }
    catch (err) { toast(`配对失败：${err.message}`); }
  });
  $('#pastePairLinkBtn')?.addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard?.readText?.();
      if (txt && txt.startsWith('mojian://')) { await globalThis.__mojianDeepLink(txt); return; }
      openModal({
        title: '粘贴配对链接',
        bodyHtml: `<label for="pLinkIn" class="field-label">配对链接</label><input id="pLinkIn" type="text" class="full-input mono" placeholder="mojian://pair?..." autofocus />`,
        onSubmit: async (form) => {
          const val = $('#pLinkIn', form).value.trim();
          if (!val) return false;
          await globalThis.__mojianDeepLink(val);
        },
      });
    } catch { toast('请长按输入框粘贴 mojian:// 链接'); }
  });
  $('#autoSyncToggle')?.addEventListener('change', (e) => {
    const autoSync = e.target.checked;
    store.updateSettings({ autoSync });
    if (!autoSync) sync.cancelScheduledSync();
    toast(autoSync ? '已开启自动同步' : '已切换手动同步');
  });
  $('#safAutoToggle')?.addEventListener('change', (e) => { store.updateSettings({ safAutoBackup: e.target.checked }); toast(e.target.checked ? '已开启自动防丢镜像' : '已关闭自动防丢镜像'); });
  $('#editDeviceBtn')?.addEventListener('click', openDeviceDialog);
  $('#syncAppearanceBtn')?.addEventListener('click', openAppearanceDialog);
  $('#appLockBtn')?.addEventListener('click', openAppLockSetupDialog);
  $('#syncTrashBtn')?.addEventListener('click', openGlobalTrashModal);
  $('#syncCheckUpdateBtn')?.addEventListener('click', (e) => onCheckUpdate?.(e.currentTarget));
  $('#lanSelect')?.addEventListener('change', (e) => { ui.selectedLanIdx = Number(e.target.value) || 0; rerender(); });
  $('#copyLanUrlBtn')?.addEventListener('click', async () => toast((await copyText(selectedLan?.url || '')) ? '已复制' : '复制失败'));
  $('#copyPairDeepBtn')?.addEventListener('click', async () => toast((await copyText(selectedLan?.apkDeepLink || '')) ? '已复制配对链接' : '复制失败'));
  $('#resetPairBtn')?.addEventListener('click', async () => {
    if (await confirmModal('重置配对码', '重置后已配对设备需重新连接，本地文稿不会丢失。', '重置', true)) {
      try { await sync.resetPairing(); toast('已重置 PIN'); rerender(); } catch (err) { toast(err.message); }
    }
  });
  $('#beamForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('#beamInput'); if (!inp.value.trim()) return;
    tap('light'); store.addBeam(inp.value.trim()); inp.value = ''; sync.scheduleSync(200); toast('已发送快传'); rerender();
  });
  $('#exportBackupBtn')?.addEventListener('click', () => {
    downloadTextFile(`墨笺备份-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(store.exportBackupObject(), null, 2), 'application/json;charset=utf-8');
    toast('已导出 .JSON');
  });
  $('#syncExportPlatform')?.addEventListener('change', (e) => {
    store.updateSettings({ exportPlatform: e.target.value });
    toast(`TXT 排版：${PLATFORM_PRESETS[e.target.value]?.label || '通用排版'}`);
  });
  $$('[data-sync-exp]', container).forEach((b) => b.addEventListener('click', () => {
    const bid = $('#syncExportBookSelect', container)?.value;
    const book = bid ? store.state.books[bid] : null;
    if (!book) { toast('请先选择作品'); return; }
    const doExport = () => {
      const fmt = b.dataset.syncExp;
      const vols = store.listVolumes(bid, 'chapter');
      const chapters = store.listEntries({ bookId: bid, kind: 'chapter' });
      const baseName = book.title.replace(/[\\/:*?"<>|]/g, '_');
      const plat = $('#syncExportPlatform', container)?.value || store.settings.exportPlatform || 'general';
      if (fmt === 'txt') {
        const formattedChapters = plat === 'general'
          ? chapters
          : chapters.map((c) => ({ ...c, content: formatForPlatform(c.content, plat) }));
        const txtOut = plat === 'general'
          ? formatBookAsTxt(book, vols, chapters, { indent: store.settings.autoIndent })
          : formatBookAsTxt(book, vols, formattedChapters, { indent: false });
        downloadTextFile(`${baseName}.txt`, txtOut);
      } else if (fmt === 'md') {
        downloadTextFile(`${baseName}.md`, formatBookAsMarkdown(book, vols, chapters), 'text/markdown;charset=utf-8');
      } else if (fmt === 'epub') {
        downloadBinaryFile(`${baseName}.epub`, buildEpubBytes(book, chapters, { volumes: vols, author: book.author || '' }), 'application/epub+zip');
      } else if (fmt === 'docx') {
        downloadBinaryFile(`${baseName}.docx`, buildDocxBytes(book, chapters, { volumes: vols, author: book.author || '', fontFamily: store.settings.fontFamily }), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      } else if (fmt === 'doc') {
        downloadTextFile(`${baseName}.doc`, buildWordDocHtml(book, chapters), 'application/msword;charset=utf-8');
      }
      toast(`已导出 .${fmt.toUpperCase()}`);
    };
    if (checkBookUnlocked && !checkBookUnlocked(bid, doExport)) return;
    doExport();
  }));
  $('#syncOpenExportModalBtn')?.addEventListener('click', () => {
    const bid = $('#syncExportBookSelect', container)?.value;
    if (!bid) return;
    if (checkBookUnlocked && !checkBookUnlocked(bid, () => openExportBookModal(bid))) return;
    openExportBookModal(bid);
  });
  $('#syncExportIdeasTxtBtn')?.addEventListener('click', () => {
    const list = store.listEntries({ bookId: null, kind: 'idea' });
    const body = list.map((it) => `【${it.title || '断片'}】\n${it.content || ''}`).join('\n\n---\n\n');
    downloadTextFile(`墨笺断片-${new Date().toISOString().slice(0, 10)}.txt`, body);
    toast('已导出 .TXT');
  });
  $('#syncExportIdeasMdBtn')?.addEventListener('click', () => {
    const list = store.listEntries({ bookId: null, kind: 'idea' });
    const body = list.map((it) => `## ${it.title || '断片'}\n\n${it.content || ''}`).join('\n\n---\n\n');
    downloadTextFile(`墨笺断片-${new Date().toISOString().slice(0, 10)}.md`, body, 'text/markdown;charset=utf-8');
    toast('已导出 .MD');
  });
  $('#chooseSafDirBtn')?.addEventListener('click', () => {
    globalThis.__mojianBackupDirChanged = (label) => {
      toast(label ? `已绑定防丢目录：${label}` : '已清除目录绑定');
      if (ui.view === 'sync') rerender();
    };
    globalThis.AndroidBridge?.chooseBackupDir?.();
  });
  const runSafBackup = async () => {
    toast('正在全量镜像到手机目录…');
    try {
      const result = await sync.syncSafMirror({ full: true });
      toast(safMessage(result), result.ok && !result.failed ? 2400 : 5000);
      if (ui.view === 'sync' && !result.skipped) rerender();
    } catch (err) {
      toast(err.message || '备份失败');
      refreshPanel();
    }
  };
  $('#runSafBackupBtn')?.addEventListener('click', runSafBackup);
  $('#clearSafDirBtn')?.addEventListener('click', () => {
    globalThis.__mojianBackupDirChanged = () => {
      if (ui.view === 'sync') rerender();
    };
    globalThis.AndroidBridge?.clearBackupDir?.();
    toast('已清除防丢备份目录绑定');
    rerender();
  });
  $('#exportEncBackupBtn')?.addEventListener('click', () => {
    openModal({
      title: '导出加密归档 (.MJENC)',
      bodyHtml: `<label for="encPassI" class="field-label">设置加密口令（至少 4 位，AES-256-GCM）</label><input id="encPassI" type="password" class="full-input" autofocus placeholder="请牢记此口令，忘记无法解密" /><p class="muted-note">导出文件为高强度密文，可放心存入网盘或发送给自己归档。</p>`,
      footerHtml: `<button type="submit" value="cancel" class="btn-secondary">取消</button><button type="submit" value="ok" class="btn-primary">加密并导出</button>`,
      onSubmit: async (form) => {
        const pass = $('#encPassI', form).value;
        try {
          const encJson = await encryptE2eePayload(JSON.stringify(store.exportBackupObject()), pass);
          downloadTextFile(`墨笺加密备份-${new Date().toISOString().slice(0, 10)}.mjenc`, encJson, 'application/json;charset=utf-8');
          toast('已导出 .MJENC 加密归档');
        } catch (err) {
          toast(`加密失败：${err.message}`);
          return false;
        }
      },
    });
  });
  $('#integrityCheckBtn')?.addEventListener('click', () => {
    const r = verifyLibraryIntegrity(store.state);
    openModal({
      title: '本地书库完整性自检',
      bodyHtml: `<div class="stat-ledger" style="margin-top:0;">
        <div class="stat-cell"><span class="stat-k">在册作品</span><span class="stat-v mono">${r.activeBooks}</span></div>
        <div class="stat-cell"><span class="stat-k">有效条目</span><span class="stat-v mono">${r.activeEntries}</span></div>
        <div class="stat-cell"><span class="stat-k">正文总字数</span><span class="stat-v mono">${formatNumber(r.totalWords)}</span></div>
        <div class="stat-cell"><span class="stat-k">空正文章节</span><span class="stat-v mono">${r.emptyChapters}</span></div>
      </div>
      ${integrityReport(r)}`,
      footerHtml: `<button type="submit" value="cancel" class="btn-primary">完成</button>`,
    });
  });
  $('#importBackupBtn')?.addEventListener('click', () => $('#importFileInput').click());
  $('#openServerBackupsBtn')?.addEventListener('click', async () => {
    try {
      const r = await fetch('/api/backups');
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || '读取失败');
      const list = j.backups || [];
      openModal({
        title: '电脑端历史自动备份',
        bodyHtml: `<p class="muted-note" style="margin-top:0;">每天自动留档一份（按日留 30 份，恢复前自动备份单池留 10 份）。恢复后所有连接设备自动拉取同步。</p>
          <div style="max-height:42dvh;overflow-y:auto;">
            ${list.length ? list.map((it) => `<div class="setting-row">
              <div><strong class="mono" style="font-size:0.8rem;">${escapeHtml(it.name)}</strong><div class="muted-note" style="margin:0;font-size:0.72rem;">${(it.size / 1024).toFixed(1)} KB · ${formatRelativeTime(it.mtime)}</div></div>
              <button type="button" class="mini-btn" data-restore-srvbk="${escapeHtml(it.name)}">恢复</button>
            </div>`).join('') : `<p class="muted-note">暂无历史备份文件。</p>`}
          </div>`,
        footerHtml: `<button type="submit" value="cancel" class="btn-secondary">关闭</button>`,
        onMount: (form, dlg) => {
          $$('[data-restore-srvbk]', form).forEach((btn) => btn.addEventListener('click', async () => {
            const name = btn.dataset.restoreSrvbk;
            if (!await confirmModal('恢复历史备份', `确定将电脑端书库恢复到 ${name} 吗？（当前状态会先留档）`, '恢复', true)) return;
            const buttons = $$('[data-restore-srvbk]', form);
            buttons.forEach((b) => { b.disabled = true; });
            try {
              const rj = await sync.restoreServerBackup(name);
              // The current engine already waits and returns the original server sequence as targetSeq.
              if (!rj.ok && rj.targetSeq == null) { toast(rj.error || '恢复失败'); return; }
              const targetSeq = rj.targetSeq ?? rj.globalSeq;
              const sr = rj.targetSeq != null ? rj : await sync.waitForSyncToReach(rj.globalSeq).catch(() => ({ ok: false }));
              const reached = sr.ok && (store.state.lastPullSeq || 0) >= (targetSeq || 0);
              toast(reached ? '已恢复历史备份并同步至本机' : '电脑端已恢复备份，但本机尚未拉取完成，请点「立即同步」重试', 5000);
              if (form.contains(btn)) dlg.close();
              if (ui.view === 'sync') rerender();
              renderSidebarTree();
            } catch (err) {
              toast(err.message || '恢复失败');
            } finally {
              buttons.forEach((b) => { b.disabled = false; });
            }
          }));
        },
      });
    } catch (err) { toast(`无法读取备份：${err.message}`); }
  });
  $('#refreshMirrorBtn')?.addEventListener('click', async () => {
    try { const r = await sync.triggerMirror(); toast(`已镜像 ${r.fileCount} 份 TXT`); } catch (err) { toast(err.message); }
  });

  const readSecret = (input, saved) => input.value === 'CLEAR' ? '' : (input.value || saved || '');
  const getAwd = () => ({
    url: $('#awdUrl').value.trim(),
    username: $('#awdUser').value.trim(),
    password: readSecret($('#awdPass'), store.settings.webdavLocal?.password),
    remotePath: $('#awdPath').value.trim() || 'mojian/mojian-sync.json',
    e2eeKey: readSecret($('#awdE2ee'), store.settings.webdavLocal?.e2eeKey),
    autoBackup: $('#awdAutoChk').checked,
  });
  const getWd = () => {
    const rawKey = $('#wdE2ee').value;
    const password = $('#wdPass').value;
    const out = {
      url: $('#wdUrl').value.trim(),
      username: $('#wdUser').value.trim(),
      remotePath: $('#wdPath').value.trim() || 'mojian/mojian-sync.json',
    };
    if (password === 'CLEAR') out.clearPassword = true;
    else if (password) out.password = password;
    if (rawKey === 'CLEAR') out.clearE2eeKey = true;
    else if (rawKey) out.e2eeKey = rawKey;
    return out;
  };
  const webdavAction = async (action, mobile) => {
    try {
      const cfg = mobile ? getAwd() : getWd();
      if (action !== 'test') {
        if (mobile) {
          store.updateSettings({ webdavLocal: cfg });
          checkedResult(await store.flush());
        } else {
          checkedResult(await sync.saveWebdavConfig(cfg));
        }
      }
      if (action === 'save') {
        toast(mobile ? '已保存直连 WebDAV' : '已保存 WebDAV');
      } else {
        const result = mobile ? await sync.runLocalWebdav(action, cfg)
          : action === 'push' ? await sync.pcWebdavAction('push')
          : action === 'pull' ? await sync.pcWebdavAction('pull')
          : await sync.pcWebdavAction('test', cfg);
        toast(checkedResult(result).message || '操作完成');
        if (action === 'pull' || (mobile && action === 'push')) renderSidebarTree();
      }
      if (action !== 'test' && ui.view === 'sync') rerender();
    } catch (err) {
      toast(err.message, 5000);
      refreshPanel();
    }
  };
  $('#apkWebdavForm')?.addEventListener('submit', (e) => { e.preventDefault(); webdavAction('save', true); });
  $('#awdTestBtn')?.addEventListener('click', () => webdavAction('test', true));
  $('#awdPushBtn')?.addEventListener('click', () => webdavAction('push', true));
  $('#awdPullBtn')?.addEventListener('click', () => webdavAction('pull', true));
  $('#webdavForm')?.addEventListener('submit', (e) => { e.preventDefault(); webdavAction('save', false); });
  $('#wdTestBtn')?.addEventListener('click', () => webdavAction('test', false));
  $('#wdPushBtn')?.addEventListener('click', () => webdavAction('push', false));
  $('#wdPullBtn')?.addEventListener('click', () => webdavAction('pull', false));

  $('#backupTargetRows').addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-backup-retry]');
    if (!btn || btn.disabled) return;
    const key = btn.dataset.backupRetry;
    btn.disabled = true;
    btn.textContent = '处理中…';
    try {
      if (key === 'saf') return await runSafBackup();
      if (key === 'local') {
        checkedResult(await store.flush());
        toast('本机存储已保存');
      } else if (key === 'lan') {
        checkedResult(await sync.syncNow({ manual: true, awaitInFlight: true }));
        toast('电脑同步完成');
        renderSidebarTree();
      } else if (key === 'webdav') {
        const result = apk ? await sync.runLocalWebdav('push') : await sync.pcWebdavAction('sync');
        toast(checkedResult(result).message || 'WebDAV 同步完成');
        renderSidebarTree();
      }
    } catch (err) {
      toast(err.message, 5000);
    } finally {
      refreshPanel();
    }
  });
}
