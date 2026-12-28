// Conflict-safe bidirectional sync client for 墨笺 v2.0
// Fixes in-flight baseSeq conflict overwrite (NEW-04), adds chunked sync, lazy media blob sync,
// WebDAV ETag/If-Match optimistic locking, and serialized debounced SAF mirroring.
import { countNovelWords, encryptE2eePayload, decryptE2eePayload, isPrivateLanUrl } from './utils.js';

// WebView-safe fetch timeout wrapper (compatible with older Chromium/WebView without AbortSignal.timeout)
function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  if (typeof AbortController === 'undefined' || !timeoutMs) return fetch(url, options);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(url, { ...options, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

function describeFetchError(err, baseUrl) {
  if (!err) return `无法连接 ${baseUrl}`;
  const msg = String(err.message || err);
  const cause = String(err.cause?.code || err.cause?.message || '');
  if (err.name === 'AbortError' || /abort|timeout|etimedout/i.test(`${msg} ${cause}`)) {
    return `连接超时（${baseUrl}）：热点/Wi-Fi IP 可能已变化，或 Windows 防火墙未同时放行 Private（专用）与 Public（公用）网络的 TCP 3780 / UDP 3781`;
  }
  if (/failed to fetch|fetch failed|networkerror|load failed|econnrefused|ehostunreach|enetunreach/i.test(`${msg} ${cause}`)) {
    return `无法连接 ${baseUrl}：请确认电脑端墨笺已运行、Windows 防火墙已同时放行 Private 与 Public 入站（TCP 3780 / UDP 3781），且手机未用 VPN 拦截局域网`;
  }
  return `${msg}（${baseUrl}）`;
}

export class SyncEngine {
  constructor(store, onUpdate) {
    this.store = store;
    this.onUpdate = onUpdate; // (event) => void
    this.status = 'offline';  // synced | syncing | pending | offline | needs-pair | conflict | error
    this.statusMessage = '本地模式';
    this.lastError = '';
    this.serverInfo = null;
    this.isLocal = false;
    this.onlineRemoteCount = 0;
    this.eventSource = null;
    this.syncing = false;
    this.syncAgain = false;
    this.debouncedTimer = null;
    this.lastConflicts = [];
    this._safBusy = false;
    this._safTimer = null;
    this._lastSafAt = 0;
    this._sseRetryTimer = null;
    this._sseFailCount = 0;
    this._lastAutoRediscoverAt = 0;
    this.lastDiscoverDiag = null;
    this.lastMissingParents = { books: [], volumes: [] };
    this._reuploadTriedParents = new Set();
    this.lastResyncSummary = null;
  }

  _normalizeServerUrl(raw) {
    const clean = String(raw || '').trim().replace(/\/+$/, '');
    if (!clean) return '';
    return /^https?:\/\//i.test(clean) ? clean : `http://${clean}`;
  }

  _maybeHandleServerStoreSwitch(serverStoreId, serverGlobalSeq) {
    const prevStoreId = String(this.store.state.lastServerStoreId || '');
    const prevPullSeq = Number(this.store.state.lastPullSeq || 0);
    const nextStoreId = String(serverStoreId || '');
    const hasGlobalSeq = serverGlobalSeq !== undefined && serverGlobalSeq !== null;
    const nextGlobalSeq = Number(serverGlobalSeq || 0);
    const storeChanged = Boolean(nextStoreId && prevStoreId && nextStoreId !== prevStoreId);
    const seqRegressed = hasGlobalSeq && prevPullSeq > 0 && nextGlobalSeq < prevPullSeq;
    if (storeChanged || seqRegressed) {
      this.store.resetSyncCursorForNewStore(nextStoreId);
      this._reuploadTriedParents.clear();
      return true;
    }
    if (nextStoreId && !prevStoreId) {
      this.store.state.lastServerStoreId = nextStoreId;
      this.store.queuePersist('meta');
    }
    return false;
  }

  get baseUrl() {
    const custom = (this.store.settings.syncServerUrl || '').trim().replace(/\/+$/, '');
    if (custom) return /^https?:\/\//i.test(custom) ? custom : `http://${custom}`;
    if (location.hostname === 'appassets.androidplatform.net') return '';
    if (location.protocol === 'http:' || location.protocol === 'https:') return location.origin;
    return '';
  }

  headers() {
    const h = { 'Content-Type': 'application/json' };
    const tok = this.store.settings.syncToken;
    if (tok) h['Authorization'] = `Bearer ${tok}`;
    return h;
  }

  setStatus(status, message) {
    this.status = status;
    this.statusMessage = message;
    this.onUpdate?.({ type: 'status', status, message });
  }

  _applySyncedStatus(extra = '') {
    if (this.isLocal && Number(this.onlineRemoteCount || 0) === 0) {
      this.setStatus('local-ready', extra ? `本机已存${extra}` : '本机已存 · 待连接');
    } else {
      const peerSuffix = this.isLocal && this.onlineRemoteCount > 0 ? ` · ${this.onlineRemoteCount} 台` : '';
      this.setStatus('synced', `已同步${peerSuffix}${extra}`);
    }
  }

  async checkUrlPairing() {
    const params = new URLSearchParams(location.search);
    const pairToken = params.get('pair');
    if (!pairToken) return false;
    const nextTok = pairToken.trim();
    const prevTok = String(this.store.settings.syncToken || '');
    if (nextTok && nextTok !== prevTok) {
      this.store.resetSyncCursorForNewStore('');
      this._reuploadTriedParents.clear();
    }
    this.store.updateSettings({ syncToken: nextTok });
    await this.store.flush();
    params.delete('pair');
    const cleanSearch = params.toString();
    const cleanUrl = `${location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${location.hash}`;
    history.replaceState(null, '', cleanUrl);
    return true;
  }

  async ping({ timeoutMs = 4500 } = {}) {
    if (!this.baseUrl) {
      this.lastError = '';
      this.setStatus('offline', '仅本地保存');
      return { ok: false, offline: true, reason: 'no-url' };
    }
    try {
      const resp = await fetchWithTimeout(`${this.baseUrl}/api/ping`, {
        method: 'GET',
        headers: this.headers(),
        cache: 'no-store',
      }, timeoutMs);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      this.isLocal = Boolean(data.isLocal);
      if (data.onlineRemoteCount !== undefined) {
        this.onlineRemoteCount = Number(data.onlineRemoteCount || 0);
      }
      if (!data.authed) {
        this.lastError = '';
        this.setStatus('needs-pair', '需要配对码');
        return { ok: true, authed: false, isLocal: this.isLocal, storeId: data.storeId || '' };
      }
      const storeSwitched = this._maybeHandleServerStoreSwitch(data.storeId, data.globalSeq);
      this.lastError = '';
      return { ok: true, authed: true, isLocal: this.isLocal, globalSeq: data.globalSeq, storeId: data.storeId || '', storeSwitched };
    } catch (err) {
      this.lastError = describeFetchError(err, this.baseUrl);
      this.setStatus('offline', '离线·本地已存');
      const reason = (err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''))) ? 'timeout' : 'network';
      return { ok: false, offline: true, reason, error: this.lastError };
    }
  }

  async pairWithPin(pin, serverUrlOverride = '') {
    const prevUrl = this._normalizeServerUrl(this.baseUrl);
    const prevTok = String(this.store.settings.syncToken || '');
    if (serverUrlOverride) {
      const normalized = this._normalizeServerUrl(serverUrlOverride);
      this.store.updateSettings({ syncServerUrl: normalized });
    }
    if (!this.baseUrl) throw new Error('请先填写电脑端同步地址（例如 http://192.168.1.100:3780）');
    let resp;
    try {
      resp = await fetchWithTimeout(`${this.baseUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: String(pin || '').trim() }),
      }, 6500);
    } catch (err) {
      throw new Error(describeFetchError(err, this.baseUrl));
    }
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || '配对失败');
    }
    const nextUrl = this._normalizeServerUrl(this.baseUrl);
    const nextTok = String(data.token || '');
    if (nextUrl !== prevUrl || nextTok !== prevTok) {
      this.store.resetSyncCursorForNewStore('');
      this._reuploadTriedParents.clear();
    }
    this.store.updateSettings({ syncToken: nextTok });
    await this.store.flush();
    await this.fetchInfo();
    this.connectEvents();
    await this.syncNow();
    return true;
  }

  async fetchInfo() {
    if (!this.baseUrl) return null;
    try {
      const resp = await fetchWithTimeout(`${this.baseUrl}/api/info`, {
        headers: this.headers(),
        cache: 'no-store',
      }, 5000);
      if (resp.status === 401) {
        this.setStatus('needs-pair', '需要配对码');
        return null;
      }
      if (!resp.ok) return null;
      const data = await resp.json();
      if (data.ok) {
        this.serverInfo = data;
        if (data.onlineRemoteCount !== undefined) {
          this.onlineRemoteCount = Number(data.onlineRemoteCount || 0);
          if (this.status === 'synced' || this.status === 'local-ready') this._applySyncedStatus();
        }
        this.onUpdate?.({ type: 'info', info: data });
      }
      return data;
    } catch {
      return null;
    }
  }

  async resetPairing() {
    const resp = await fetch(`${this.baseUrl}/api/reset-pair`, {
      method: 'POST',
      headers: this.headers(),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || '重置失败');
    await this.fetchInfo();
    return data;
  }

  async openMirrorDir() {
    if (!this.baseUrl) throw new Error('仅在电脑桌面端可用');
    const resp = await fetch(`${this.baseUrl}/api/open-mirror`, {
      method: 'POST',
      headers: this.headers(),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || '打开目录失败');
    return data;
  }

  discoverLanServers({ timeoutMs = 20000 } = {}) {
    return new Promise((resolve) => {
      if (!globalThis.AndroidBridge?.discoverLanServers && !globalThis.AndroidBridge?.discoverLanServersEx) {
        this.lastDiscoverDiag = { vpnActive: false, scannedSubnets: [], diag: '' };
        return resolve([]);
      }
      const reqId = `dsc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      globalThis.__mojianDiscoverCb = globalThis.__mojianDiscoverCb || {};
      const timer = setTimeout(() => {
        delete globalThis.__mojianDiscoverCb[reqId];
        this.lastDiscoverDiag = { vpnActive: false, scannedSubnets: [], diag: '局域网/热点扫描超时，请检查电脑端墨笺是否已启动及防火墙 Private/Public 规则' };
        resolve([]);
      }, timeoutMs);
      globalThis.__mojianDiscoverCb[reqId] = (jsonStr) => {
        clearTimeout(timer);
        delete globalThis.__mojianDiscoverCb[reqId];
        try {
          const parsed = JSON.parse(jsonStr || '[]');
          if (Array.isArray(parsed)) {
            this.lastDiscoverDiag = { vpnActive: false, scannedSubnets: [], diag: '' };
            resolve(parsed);
          } else if (parsed && Array.isArray(parsed.servers)) {
            this.lastDiscoverDiag = {
              vpnActive: Boolean(parsed.vpnActive),
              scannedSubnets: Array.isArray(parsed.scannedSubnets) ? parsed.scannedSubnets : [],
              diag: String(parsed.diag || ''),
            };
            resolve(parsed.servers);
          } else {
            this.lastDiscoverDiag = { vpnActive: false, scannedSubnets: [], diag: '' };
            resolve([]);
          }
        } catch {
          this.lastDiscoverDiag = { vpnActive: false, scannedSubnets: [], diag: '' };
          resolve([]);
        }
      };
      if (globalThis.AndroidBridge.discoverLanServersEx) {
        const hint = JSON.stringify({
          lastUrl: String(this.store.settings.syncServerUrl || '').trim(),
          ports: [3780, 3782, 3783, 3784, 3785],
        });
        globalThis.AndroidBridge.discoverLanServersEx(reqId, hint);
      } else {
        globalThis.AndroidBridge.discoverLanServers(reqId);
      }
    });
  }

  // One-shot throttled auto-rediscovery when a previously paired Android APK loses reachability (e.g. switched to hotspot!)
  async tryAutoRediscoverAndReconnect() {
    if (!this.store.settings.syncToken) return false;
    if (!globalThis.AndroidBridge?.discoverLanServers && !globalThis.AndroidBridge?.discoverLanServersEx) return false;
    if (this._lastAutoRediscoverAt && Date.now() - this._lastAutoRediscoverAt < 60_000) return false;
    this._lastAutoRediscoverAt = Date.now();
    const list = await this.discoverLanServers();
    if (list.length !== 1 || !list[0]?.url) return false;
    const prevUrl = this.store.settings.syncServerUrl;
    const nextUrl = list[0].url;
    if (nextUrl === prevUrl) return false;
    this.store.updateSettings({ syncServerUrl: nextUrl });
    const ping = await this.ping({ timeoutMs: 4000 });
    if (ping.ok && ping.authed) {
      await this.fetchInfo();
      this.connectEvents();
      return true;
    }
    this.store.updateSettings({ syncServerUrl: prevUrl });
    return false;
  }

  connectEvents() {
    if (this._sseRetryTimer) {
      clearTimeout(this._sseRetryTimer);
      this._sseRetryTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (!this.baseUrl || !('EventSource' in window)) return;
    const tok = this.store.settings.syncToken;
    const qs = new URLSearchParams();
    if (tok) qs.set('token', tok);
    if (this.store.settings.deviceId) qs.set('deviceId', this.store.settings.deviceId);
    if (this.store.settings.deviceName) qs.set('label', this.store.settings.deviceName);
    const url = `${this.baseUrl}/api/events${qs.toString() ? `?${qs}` : ''}`;
    try {
      const es = new EventSource(url);
      es.addEventListener('open', () => {
        this._sseFailCount = 0;
      });
      es.addEventListener('hello', (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.onlineRemoteCount !== undefined) {
            this.onlineRemoteCount = Number(msg.onlineRemoteCount || 0);
            if (this.status === 'synced' || this.status === 'local-ready') this._applySyncedStatus();
            this.onUpdate?.({ type: 'presence', onlineRemoteCount: this.onlineRemoteCount });
          }
        } catch { /* ignore */ }
      });
      es.addEventListener('presence', (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          this.onlineRemoteCount = Number(msg.onlineRemoteCount || 0);
          if (this.serverInfo) this.serverInfo.onlineRemoteCount = this.onlineRemoteCount;
          if (this.status === 'synced' || this.status === 'local-ready') this._applySyncedStatus();
          this.fetchInfo().catch(() => {});
          this.onUpdate?.({ type: 'presence', onlineRemoteCount: this.onlineRemoteCount });
        } catch { /* ignore */ }
      });
      es.addEventListener('sync-update', (ev) => {
        this._sseFailCount = 0;
        try {
          const msg = JSON.parse(ev.data);
          if (msg.fromDeviceId === this.store.settings.deviceId) return;
          if (msg.globalSeq > this.store.state.lastPullSeq) {
            this.scheduleSync(250);
          }
        } catch { /* ignore */ }
      });
      es.onerror = () => {
        try { es.close(); } catch { /* ignore */ }
        if (this.eventSource === es) this.eventSource = null;
        this._sseFailCount = (this._sseFailCount || 0) + 1;
        if (this._sseFailCount >= 3 && !this.lastError) {
          this.lastError = '实时连接已连续断开，热点或 Wi-Fi IP 可能已变更；请点「自动发现电脑」重连（或检查防火墙 Private/Public 规则）';
          this.setStatus('offline', '连接中断·待重连');
        }
        // Exponential backoff: 2s, 4s, 8s, 16s, 30s
        const delay = Math.min(30_000, 1000 * Math.pow(2, Math.min(this._sseFailCount, 5)));
        this._sseRetryTimer = setTimeout(() => {
          this._sseRetryTimer = null;
          if (this.baseUrl) this.connectEvents();
        }, delay);
      };
      this.eventSource = es;
    } catch { /* ignore */ }
  }

  scheduleSync(delayMs = 900) {
    if (!this.store.settings.autoSync) {
      if (this.store.hasDirty()) this.setStatus('pending', `待同步 (${this.store.dirtyCount()})`);
      return;
    }
    if (this.debouncedTimer) clearTimeout(this.debouncedTimer);
    if (this.store.hasDirty() && this.status !== 'syncing') {
      this.setStatus('pending', '待同步…');
    }
    this.debouncedTimer = setTimeout(() => {
      this.debouncedTimer = null;
      this.syncNow();
    }, delayMs);
  }

  // Lazy content-addressed cover media upload / fetch (never blocks or bloats text sync)
  async syncReferencedMedia() {
    if (!this.baseUrl) return false;
    let changed = false;
    const hashes = this.store.listReferencedMediaHashes();
    for (const h of hashes) {
      if (!/^[a-f0-9]{64}$/i.test(h)) continue;
      const localUrl = this.store.getMediaDataUrl(h);
      if (localUrl) {
        // Upload only if server does not already have this immutable hash
        try {
          const head = await fetchWithTimeout(`${this.baseUrl}/api/media/${h}`, { method: 'HEAD', headers: this.headers() }, 6000);
          if (head.status === 404) {
            await fetchWithTimeout(`${this.baseUrl}/api/media/${h}`, {
              method: 'POST',
              headers: this.headers(),
              body: JSON.stringify({ dataUrl: localUrl }),
            }, 20000);
          }
        } catch { /* non-fatal */ }
      } else {
        // Fetch missing cover blob from server
        try {
          const resp = await fetchWithTimeout(`${this.baseUrl}/api/media/${h}`, { method: 'GET', headers: this.headers() }, 8000);
          if (resp.ok) {
            const j = await resp.json();
            if (j?.dataUrl) {
              await this.store.putMediaDataUrl(j.dataUrl);
              changed = true;
            }
          }
        } catch { /* non-fatal */ }
      }
    }
    return changed;
  }

  async forceFullResync() {
    this._reuploadTriedParents.clear();
    return this.syncNow({ manual: true, fullResync: true });
  }

  async syncNow({ manual = false, fullResync = false } = {}) {
    if (this.debouncedTimer) {
      clearTimeout(this.debouncedTimer);
      this.debouncedTimer = null;
    }
    if (!this.baseUrl) {
      if (manual) this.setStatus('offline', '未连接同步服务');
      return { ok: false, offline: true };
    }
    if (this.syncing) {
      this.syncAgain = true;
      return { ok: true, queued: true };
    }

    if (manual) this._reuploadTriedParents.clear();
    if (fullResync) this.store.markAllForFullResync();

    this.syncing = true;
    this.setStatus('syncing', fullResync ? '全量核对中…' : '同步中…');

    const MAX_BATCH = 80;
    const MAX_PASSES = 25;
    const pushedIds = new Set();
    const pulledIds = new Set();
    let allConflicts = [];
    let anyPulledChanged = false;
    let storeSwitchedAny = false;
    let lastMissing = { books: [], volumes: [] };
    let hasMorePending = false;

    try {
      for (let pass = 0; pass < MAX_PASSES; pass++) {
        const changes = { books: [], volumes: [], entries: [], beams: [] };
        const sentIds = {};
        let batchCount = 0;
        let hasMoreDirty = false;

        for (const colName of ['books', 'volumes', 'entries', 'beams']) {
          const dirtyMap = this.store.state.dirty[colName] || {};
          const ids = Object.keys(dirtyMap);
          sentIds[colName] = new Map();
          for (const id of ids) {
            const item = this.store.state[colName][id];
            if (!item) { delete dirtyMap[id]; continue; }
            if (batchCount >= MAX_BATCH) {
              hasMoreDirty = true;
              break;
            }
            sentIds[colName].set(id, item.rev || 1);
            changes[colName].push({ ...item, baseSeq: item.serverSeq || item.baseSeq || 0 });
            batchCount++;
          }
        }

        const prevStoreId = String(this.store.state.lastServerStoreId || '');
        const prevPullSeq = Number(this.store.state.lastPullSeq || 0);

        const resp = await fetchWithTimeout(`${this.baseUrl}/api/sync`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({
            deviceId: this.store.settings.deviceId,
            deviceLabel: this.store.settings.deviceName || '设备',
            lastPullSeq: prevPullSeq,
            changes,
            dailyStats: this.store.state.dailyStats,
            hourlyStats: this.store.state.hourlyStats,
            bookDailyStats: this.store.state.bookDailyStats,
          }),
        }, 15000);

        if (resp.status === 401) {
          this.setStatus('needs-pair', '需要配对码');
          this.onUpdate?.({ type: 'needs-pair' });
          return { ok: false, needsPair: true };
        }
        if (!resp.ok) {
          const errData = await resp.json().catch(() => ({}));
          throw new Error(errData.error || `HTTP ${resp.status}`);
        }

        const data = await resp.json();

        // Detect switched server storeId or regressed globalSeq BEFORE advancing cursor or applying stale acks!
        const nextStoreId = String(data.storeId || '');
        const storeChanged = Boolean(nextStoreId && prevStoreId && nextStoreId !== prevStoreId);
        const seqRegressed = Number(data.globalSeq || 0) < prevPullSeq;
        if ((storeChanged || seqRegressed) && pass < 2) {
          storeSwitchedAny = true;
          this.store.resetSyncCursorForNewStore(nextStoreId);
          this._reuploadTriedParents.clear();
          continue; // Immediately re-sync everything cleanly with lastPullSeq=0 and baseSeq=0!
        }

        let pulledChanged = false;

        // 1) Acknowledge applied items (FIXED NEW-04: never advance baseSeq/serverSeq on rejected/conflict ack while rev changed in-flight!)
        for (const colName of ['books', 'volumes', 'entries', 'beams']) {
          for (const ack of data.applied?.[colName] || []) {
            const cur = this.store.state[colName][ack.id];
            const sentRev = sentIds[colName]?.get(ack.id);
            const accepted = ack.accepted !== false && !ack.conflictCopy;
            if (accepted) pushedIds.add(`${colName}:${ack.id}`);
            if (cur) {
              const unchangedInFlight = sentRev !== undefined && (cur.rev || 1) === sentRev;
              if (accepted || unchangedInFlight) {
                cur.serverSeq = Math.max(cur.serverSeq || 0, ack.serverSeq || 0);
                cur.baseSeq = cur.serverSeq;
              }
              if (unchangedInFlight) {
                delete this.store.state.dirty[colName][ack.id];
              }
              this.store.queuePersist(colName, ack.id);
            }
            if (ack.conflictCopy && colName === 'entries') {
              this.store.state.entries[ack.conflictCopy.id] = {
                ...ack.conflictCopy,
                baseSeq: ack.conflictCopy.serverSeq || 0,
              };
              this.store.queuePersist('entries', ack.conflictCopy.id);
              pulledIds.add(`entries:${ack.conflictCopy.id}`);
              pulledChanged = true;
            }
          }
        }

        // 2) Merge pulled remote updates (never clobber locally dirty edits unless remote purged,
        //    and never let a fresh server's untouched seed resurrect a locally purged tombstone!)
        const pulledNewConflicts = [];
        for (const colName of ['books', 'volumes', 'entries', 'beams']) {
          for (const remote of data.pulled?.[colName] || []) {
            const local = this.store.state[colName][remote.id];
            const isLocalDirty = Boolean(this.store.state.dirty[colName]?.[remote.id]);
            if (isLocalDirty && local && !remote.purged) {
              continue;
            }
            if (local?.purged && !remote.purged && remote.deviceId === 'seed') {
              continue;
            }
            if (!local || (remote.serverSeq || 0) >= (local.serverSeq || 0)) {
              const isNewOrChanged = !local || remote.serverSeq !== local.serverSeq || Boolean(remote.purged) !== Boolean(local.purged);
              this.store.state[colName][remote.id] = {
                ...remote,
                baseSeq: remote.serverSeq || 0,
                ...(colName === 'entries' && !remote.purged ? { wordCount: countNovelWords(remote.content) } : {}),
              };
              delete this.store.state.dirty[colName][remote.id];
              this.store.queuePersist(colName, remote.id);
              if (isNewOrChanged) pulledIds.add(`${colName}:${remote.id}`);
              if (colName === 'entries' && !local && !remote.deletedAt && !remote.purged && remote.conflictOf) {
                pulledNewConflicts.push({
                  originalId: remote.conflictOf,
                  originalTitle: remote.conflictOrigTitle || '',
                  copyId: remote.id,
                  copyTitle: remote.title || '',
                });
              }
              pulledChanged = true;
              if (remote.purged && colName === 'entries') this.store.deleteSnapshotsForKey(remote.id);
              if (remote.purged && colName === 'books') this.store.deleteSnapshotsForKey(`booksnap:${remote.id}`);
            }
          }
        }
        if (pulledNewConflicts.length > 0) {
          const seenCopy = new Set(allConflicts.map((c) => c?.copyId).filter(Boolean));
          for (const nc of pulledNewConflicts) {
            if (!seenCopy.has(nc.copyId)) {
              seenCopy.add(nc.copyId);
              allConflicts.push(nc);
            }
          }
        }

        // 2b) Cascade purge locally for any purged books so zero ghost chapters remain
        const deadBooks = new Set(Object.values(this.store.state.books).filter((b) => b && b.purged).map((b) => b.id));
        if (deadBooks.size) {
          for (const colName of ['volumes', 'entries']) {
            for (const item of Object.values(this.store.state[colName])) {
              if (item && !item.purged && item.bookId && deadBooks.has(item.bookId)) {
                this.store.state[colName][item.id] = { id: item.id, purged: true, deletedAt: item.deletedAt || Date.now(), updatedAt: Date.now(), serverSeq: item.serverSeq || 0, rev: (item.rev || 1) + 1 };
                delete this.store.state.dirty[colName][item.id];
                this.store.queuePersist(colName, item.id);
                if (colName === 'entries') this.store.deleteSnapshotsForKey(item.id);
                pulledChanged = true;
              }
            }
          }
        }

        // 2c) Auto-reupload missing parent books/volumes reported by server (loop-guarded by _reuploadTriedParents)
        const mp = data.missingParents || { books: [], volumes: [] };
        lastMissing = {
          books: Array.isArray(mp.books) ? mp.books : [],
          volumes: Array.isArray(mp.volumes) ? mp.volumes : [],
        };
        this.lastMissingParents = lastMissing;
        let queuedMissing = false;
        for (const bid of lastMissing.books) {
          const k = `b:${bid}`;
          if (this._reuploadTriedParents.has(k)) continue;
          const b = this.store.state.books[bid];
          if (b && !b.purged) {
            this.store.markDirty('books', bid);
            this._reuploadTriedParents.add(k);
            queuedMissing = true;
          }
        }
        for (const vid of lastMissing.volumes) {
          const k = `v:${vid}`;
          if (this._reuploadTriedParents.has(k)) continue;
          const v = this.store.state.volumes[vid];
          if (v && !v.purged) {
            this.store.markDirty('volumes', vid);
            this._reuploadTriedParents.add(k);
            queuedMissing = true;
          }
        }

        // 3) Merge stats
        if (data.dailyStats && typeof data.dailyStats === 'object') {
          for (const [day, val] of Object.entries(data.dailyStats)) {
            const cur = this.store.state.dailyStats[day] || { words: 0, netWords: 0, grossWords: 0, goal: this.store.settings.dailyGoal || 2000 };
            const maxW = Math.max(Number(cur.netWords ?? cur.words ?? 0), Number(val?.netWords ?? val?.words ?? 0));
            const maxG = Math.max(Number(cur.grossWords || 0), Number(val?.grossWords || 0));
            if (maxW !== cur.words || maxG !== cur.grossWords) {
              this.store.state.dailyStats[day] = { words: maxW, netWords: maxW, grossWords: maxG, goal: Number(val?.goal || cur.goal || 2000), updatedAt: Date.now() };
              pulledChanged = true;
            }
          }
        }

        if (this.store.mergeHourlyStats?.(data.hourlyStats)) pulledChanged = true;
        if (this.store.mergeBookDailyStats?.(data.bookDailyStats)) pulledChanged = true;

        if (nextStoreId) this.store.state.lastServerStoreId = nextStoreId;
        this.store.state.lastPullSeq = Math.max(this.store.state.lastPullSeq || 0, Number(data.globalSeq || 0));
        this.store.state.lastSyncAt = Date.now();
        this.store.queuePersist('meta');

        if (pulledChanged) anyPulledChanged = true;
        if (Array.isArray(data.conflicts) && data.conflicts.length > 0) {
          allConflicts = [...data.conflicts, ...allConflicts];
        }

        hasMorePending = hasMoreDirty || queuedMissing;
        if (hasMorePending && pass + 1 < MAX_PASSES && (queuedMissing || fullResync || storeSwitchedAny || manual)) {
          continue;
        }
        break;
      }

      await this.store.flush();

      // 4) Lazy sync referenced cover media attachments in background
      if (await this.syncReferencedMedia()) anyPulledChanged = true;

      const missingParentsCount = (lastMissing.books?.length || 0) + (lastMissing.volumes?.length || 0);
      this.lastResyncSummary = {
        pushed: pushedIds.size,
        pulled: pulledIds.size,
        conflicts: allConflicts.length,
        missingParents: missingParentsCount,
        storeSwitched: storeSwitchedAny,
        fullResync: Boolean(fullResync || storeSwitchedAny),
        at: Date.now(),
      };

      if (allConflicts.length > 0) {
        this.lastConflicts = [...allConflicts, ...this.lastConflicts].slice(0, 10);
        this.setStatus('conflict', `已保留 ${allConflicts.length} 处冲突副本`);
        this.onUpdate?.({ type: 'conflicts', conflicts: allConflicts });
      } else if (hasMorePending || this.store.hasDirty()) {
        this.setStatus('pending', '待同步…');
        this.syncAgain = true;
      } else if (missingParentsCount > 0) {
        this.lastError = '';
        this._applySyncedStatus(`（缺父 ${missingParentsCount} 项）`);
      } else {
        this.lastError = '';
        this._applySyncedStatus();
      }

      if (anyPulledChanged || manual) {
        this.onUpdate?.({ type: 'data-changed', pulledChanged: anyPulledChanged, conflicts: allConflicts, missingParents: lastMissing });
      }
      return {
        ok: true,
        pushed: pushedIds.size,
        pulled: pulledIds.size,
        pulledChanged: anyPulledChanged,
        conflicts: allConflicts,
        missingParents: lastMissing,
        missingParentsCount,
        storeSwitched: storeSwitchedAny,
      };
    } catch (err) {
      this.lastError = describeFetchError(err, this.baseUrl);
      this.setStatus('offline', '离线·本地已存');
      // If manual sync fails on a previously paired Android APK, try one throttled auto-rediscovery!
      if (manual && this.store.settings.syncToken && !this._inAutoRetry) {
        this._inAutoRetry = true;
        try {
          const reconnected = await this.tryAutoRediscoverAndReconnect();
          if (reconnected) {
            this.syncing = false;
            return await this.syncNow({ manual: false, fullResync });
          }
        } finally {
          this._inAutoRetry = false;
        }
      }
      return { ok: false, error: this.lastError };
    } finally {
      this.syncing = false;
      if (this.syncAgain) {
        this.syncAgain = false;
        setTimeout(() => this.syncNow(), 350);
      }
    }
  }

  async fetchServerSnapshots(entryId) {
    if (!this.baseUrl) return [];
    try {
      const resp = await fetch(`${this.baseUrl}/api/snapshots?entryId=${encodeURIComponent(entryId)}`, {
        headers: this.headers(),
        cache: 'no-store',
      });
      if (!resp.ok) return [];
      const data = await resp.json();
      return data.snapshots || [];
    } catch {
      return [];
    }
  }

  async saveWebdavConfig(cfg) {
    const resp = await fetch(`${this.baseUrl}/api/webdav/config`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(cfg),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || '保存失败');
    await this.fetchInfo();
    return data;
  }

  async runWebdavAction(action, cfg) {
    const resp = await fetch(`${this.baseUrl}/api/webdav/action`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ action, config: cfg }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || '操作失败');
    if (action === 'pull') await this.syncNow();
    await this.fetchInfo();
    return data;
  }

  async triggerMirror() {
    const resp = await fetch(`${this.baseUrl}/api/mirror`, {
      method: 'POST',
      headers: this.headers(),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || '镜像导出失败');
    return data;
  }

  // Direct Native Android WebDAV Client (zero PC needed, supports real HTTPS MKCOL + ETag/If-Match!)
  nativeWebdavCall(method, url, username, password, body = '', ifMatch = '') {
    return new Promise((resolve, reject) => {
      if (!globalThis.AndroidBridge?.webdavFetch) {
        return reject(new Error('浏览器直连受跨域限制，请在电脑端或 Android APK 内使用直连 WebDAV'));
      }
      if (/^http:\/\//i.test(url) && !isPrivateLanUrl(url)) {
        return reject(new Error('公网 WebDAV 仅支持 HTTPS 加密连接（局域网私网 IP 才允许 HTTP）'));
      }
      const reqId = `wd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      globalThis.__mojianWebdavCallbacks = globalThis.__mojianWebdavCallbacks || {};
      globalThis.__mojianWebdavCallbacks[reqId] = (status, respBody, err, etag = '') => {
        delete globalThis.__mojianWebdavCallbacks[reqId];
        if (err) reject(new Error(err));
        else resolve({ status, body: respBody, etag: String(etag || '') });
      };
      if (globalThis.AndroidBridge.webdavFetchEx) {
        globalThis.AndroidBridge.webdavFetchEx(reqId, method, url, username, password, body, ifMatch || '');
      } else {
        globalThis.AndroidBridge.webdavFetch(reqId, method, url, username, password, body);
      }
    });
  }

  async runLocalWebdav(action, cfg) {
    const wd = { ...this.store.settings.webdavLocal, ...(cfg || {}) };
    if (!wd.url || !wd.username || !wd.password) throw new Error('请填写完整的 WebDAV 地址、账号和应用专用密码');
    const base = wd.url.trim().replace(/\/+$/, '');
    if (/^http:\/\//i.test(base) && !isPrivateLanUrl(base)) {
      throw new Error('公网 WebDAV 请使用 https:// 地址，防止密码与书稿明文泄露');
    }
    const rel = (wd.remotePath || 'mojian/mojian-sync.json').trim().replace(/^\/+/, '');
    const targetUrl = `${base}/${rel.split('/').map(encodeURIComponent).join('/')}`;

    if (action === 'test') {
      const res = await this.nativeWebdavCall('GET', targetUrl, wd.username, wd.password, '');
      if (res.status === 401 || res.status === 403) throw new Error(`认证失败 (HTTP ${res.status})，请检查账号或应用专用密码`);
      if (res.status >= 500 || res.status === 0) throw new Error(`连接失败 (HTTP ${res.status})`);
      return { ok: true, message: res.status === 404 ? '认证通过（云端尚无备份文件）' : '直连成功' };
    }

    if (action === 'push') {
      const parts = rel.split('/').filter(Boolean);
      parts.pop();
      let cur = base;
      for (const p of parts) {
        cur = `${cur}/${encodeURIComponent(p)}`;
        try { await this.nativeWebdavCall('MKCOL', cur, wd.username, wd.password, ''); } catch { /* ignore */ }
      }
      const rawJson = JSON.stringify(this.store.exportBackupObject());
      const payload = wd.e2eeKey ? await encryptE2eePayload(rawJson, wd.e2eeKey) : rawJson;
      const ifMatch = cfg?.useEtag && wd.lastEtag ? wd.lastEtag : '';
      const res = await this.nativeWebdavCall('PUT', targetUrl, wd.username, wd.password, payload, ifMatch);
      if (res.status === 412) {
        const e = new Error('云端版本已更新（ETag 冲突），请先拉取合并后再上传');
        e.code = 412;
        throw e;
      }
      if (res.status < 200 || res.status >= 300) throw new Error(`上传失败 (HTTP ${res.status})`);
      // Daily rotated remote history snapshot (prevents single-file overwrite disaster!)
      try {
        const dirBase = parts.length ? `${base}/${parts.map(encodeURIComponent).join('/')}` : base;
        const histDir = `${dirBase}/history`;
        try { await this.nativeWebdavCall('MKCOL', histDir, wd.username, wd.password, ''); } catch { /* ignore */ }
        const dayStr = new Date().toISOString().slice(0, 10);
        await this.nativeWebdavCall('PUT', `${histDir}/mojian-${dayStr}.json`, wd.username, wd.password, payload);
      } catch { /* non-fatal */ }
      this.store.updateSettings({ webdavLocal: { ...wd, lastSyncAt: Date.now(), lastEtag: res.etag || '' } });
      await this.store.flush();
      return { ok: true, message: wd.e2eeKey ? '已端到端加密上传（含今日快照）' : '已直连上传至 WebDAV（含今日快照）' };
    }

    if (action === 'pull') {
      const res = await this.nativeWebdavCall('GET', targetUrl, wd.username, wd.password, '');
      if (res.status === 404) return { ok: true, empty: true, etag: '', message: '云端尚无备份，请先上传' };
      if (res.status < 200 || res.status >= 300) throw new Error(`拉取失败 (HTTP ${res.status})`);
      const parsed = JSON.parse(res.body);
      const remoteData = (parsed?.mojianE2EE || parsed?.format === 'mojian-e2ee-v1')
        ? JSON.parse(await decryptE2eePayload(parsed, wd.e2eeKey))
        : parsed;
      const merged = this.store.importBackupObject(remoteData);
      this.store.updateSettings({ webdavLocal: { ...wd, lastSyncAt: Date.now(), lastEtag: res.etag || '' } });
      await this.store.flush();
      return { ok: true, merged, etag: res.etag || '', message: `已从云端合并：+${merged.added} / 更新 ${merged.merged}${merged.conflicts ? ` / 冲突另存 ${merged.conflicts}` : ''}` };
    }

    if (action === 'auto-sync') {
      if (this._wdAutoBusy) return { ok: true, skipped: true };
      const minGap = cfg?.force ? 0 : 120_000;
      if (minGap && this._lastWdAutoAt && Date.now() - this._lastWdAutoAt < minGap) {
        return { ok: true, skipped: true };
      }
      this._wdAutoBusy = true;
      this._lastWdAutoAt = Date.now();
      try {
        const pullRes = await this.runLocalWebdav('pull', wd);
        if (pullRes.empty || this.store.hasDirty() || pullRes.merged?.added || pullRes.merged?.merged) {
          try {
            await this.runLocalWebdav('push', { ...wd, lastEtag: pullRes.etag || '', useEtag: Boolean(pullRes.etag) });
          } catch (pushErr) {
            if (pushErr?.code === 412) {
              // Concurrent remote write detected via ETag — pull once more and retry safely
              const pull2 = await this.runLocalWebdav('pull', wd);
              await this.runLocalWebdav('push', { ...wd, lastEtag: pull2.etag || '', useEtag: Boolean(pull2.etag) });
            } else {
              throw pushErr;
            }
          }
        }
        return { ok: true, message: '云端自动增量同步完成', merged: pullRes.merged };
      } finally {
        this._wdAutoBusy = false;
      }
    }

    throw new Error('未知操作');
  }

  // Write local SAF mirror (serialized & debounced so rapid chapter turns never race/stutter!)
  safWrite(relPath, content, mimeType = 'text/plain') {
    return new Promise((resolve) => {
      if (!globalThis.AndroidBridge?.writeBackupFile) return resolve(false);
      const reqId = `saf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      globalThis.__mojianSafCallbacks = globalThis.__mojianSafCallbacks || {};
      globalThis.__mojianSafCallbacks[reqId] = (ok) => {
        delete globalThis.__mojianSafCallbacks[reqId];
        resolve(Boolean(ok));
      };
      globalThis.AndroidBridge.writeBackupFile(reqId, relPath, content, mimeType);
    });
  }

  scheduleSafMirror() {
    if (this.store.settings.safAutoBackup === false) return;
    if (!globalThis.AndroidBridge?.getBackupDirLabel?.()) return;
    if (this._safTimer) clearTimeout(this._safTimer);
    const wait = this._lastSafAt && Date.now() - this._lastSafAt < 15_000 ? 15_000 : 1200;
    this._safTimer = setTimeout(() => {
      this._safTimer = null;
      this.syncSafMirror({ full: false }).catch(() => {});
    }, wait);
  }

  async syncSafMirror({ full = false } = {}) {
    if (!globalThis.AndroidBridge?.getBackupDirLabel?.()) return { ok: false, noDir: true };
    if (this._safBusy) return { ok: true, skipped: true };
    this._safBusy = true;
    try {
      const json = JSON.stringify(this.store.exportBackupObject(), null, 0);
      const dayStr = new Date().toISOString().slice(0, 10);
      let written = 0;
      if (await this.safWrite('墨笺全库备份.json', json, 'application/json')) written++;
      if (full) {
        if (await this.safWrite(`历史快照/store-${dayStr}.json`, json, 'application/json')) written++;
        for (const b of this.store.listBooks()) {
          const bName = b.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) || '未命名作品';
          const chs = this.store.listEntries({ bookId: b.id, kind: 'chapter' });
          for (let i = 0; i < chs.length; i++) {
            const ch = chs[i];
            const fName = `${String(i + 1).padStart(3, '0')}_${(ch.title || '无题').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)}.txt`;
            if (await this.safWrite(`作品文稿/${bName}/${fName}`, `${ch.title || ''}\n\n${ch.content || ''}`, 'text/plain')) written++;
          }
        }
      }
      if (written > 0) {
        this._lastSafAt = Date.now();
        this.store.updateSettings({ safLastBackupAt: this._lastSafAt });
        await this.store.flush();
      }
      return { ok: written > 0, written };
    } finally {
      this._safBusy = false;
    }
  }
}
