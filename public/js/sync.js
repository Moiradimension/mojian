// Conflict-safe bidirectional sync client for 墨笺 v2.0
// Fixes in-flight baseSeq conflict overwrite (NEW-04), adds chunked sync, lazy media blob sync,
// WebDAV ETag/If-Match optimistic locking, and serialized debounced SAF mirroring.
import { countNovelWords, encryptE2eePayload, decryptE2eePayload, isPrivateLanUrl, fetchLocalAdmin, uid } from './utils.js';

const COLLECTIONS = ['books', 'volumes', 'entries', 'beams'];
const MAX_BATCH = 80;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_ITEM_BYTES = 20 * 1024 * 1024;
const READ_ERROR = '本地数据库读取失败，已暂停同步保护数据';
const utf8 = new TextEncoder();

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
    this.pendingSyncOpts = null;
    this._confirmedMediaByStore = new Map();
    this._lastMediaRefs = new Set();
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

  _resetForStore(storeId) {
    this.store.resetSyncCursorForNewStore(storeId);
    this._reuploadTriedParents.clear();
    this._confirmedMediaByStore.clear();
    this._lastMediaRefs.clear();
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
      this._resetForStore(nextStoreId);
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
    if (nextTok && nextTok !== prevTok) this._resetForStore('');
    this.store.updateSettings({ syncToken: nextTok });
    await this._flush();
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
    // Existing views pass PIN first. Also accept (serverUrl, pin).
    if (serverUrlOverride && /^\d+$/.test(serverUrlOverride) && !/^\d+$/.test(pin)) {
      [pin, serverUrlOverride] = [serverUrlOverride, pin];
    }
    const prevUrl = this._normalizeServerUrl(this.baseUrl);
    const cleanUrl = this._normalizeServerUrl(serverUrlOverride || prevUrl);
    if (!cleanUrl) throw new Error('请先填写电脑端同步地址（例如 http://192.168.1.100:3780）');
    let resp;
    try {
      resp = await fetchWithTimeout(`${cleanUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: String(pin || '').trim() }),
      }, 6500);
    } catch (err) {
      throw new Error(describeFetchError(err, cleanUrl));
    }
    const data = await resp.json();
    if (!resp.ok || !data.ok || !data.token) throw new Error(data.error || '配对失败');
    const nextTok = String(data.token);
    if (cleanUrl !== prevUrl || nextTok !== this.store.settings.syncToken) this._resetForStore('');
    this.store.updateSettings({ syncServerUrl: cleanUrl, syncToken: nextTok });
    await this._flush();
    await this.fetchInfo();
    this.connectEvents();
    await this.syncNow({ manual: true });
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
    const resp = await fetchLocalAdmin(this.baseUrl, '/api/reset-pair');
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || '重置失败');
    await this.fetchInfo();
    return data;
  }

  async openMirrorDir() {
    if (!this.baseUrl) throw new Error('仅在电脑桌面端可用');
    const resp = await fetchLocalAdmin(this.baseUrl, '/api/open-mirror');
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
    if (!this.baseUrl || !globalThis.EventSource) return;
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
          const seq = Number(msg.globalSeq);
          const last = this.store.state.lastPullSeq || 0;
          const switched = msg.storeId && msg.storeId !== this.store.state.lastServerStoreId;
          if (seq < last || switched) {
            this.ping().then(p => {
              if (p.authed && (p.storeSwitched || p.globalSeq > this.store.state.lastPullSeq)) this.scheduleSync(0);
            });
          } else if (seq > last) {
            this.scheduleSync(0);
          }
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

  cancelScheduledSync() {
    clearTimeout(this.debouncedTimer);
    this.debouncedTimer = null;
    if (this.pendingSyncOpts && !this.pendingSyncOpts.manual) {
      this.pendingSyncOpts = null;
      for (const resolve of this._syncWaiters || []) {
        resolve({ ok: false, queued: false, skipped: true, globalSeq: this.store.state.lastPullSeq || 0 });
      }
      this._syncWaiters = [];
    }
  }

  scheduleSync(delayMs = 900) {
    if (this.store.settings.autoSync === false) {
      this.cancelScheduledSync();
      if (this.store.hasDirty()) this.setStatus('pending', `待同步 (${this.store.dirtyCount()})`);
      return;
    }
    clearTimeout(this.debouncedTimer);
    if (this.store.hasDirty() && this.status !== 'syncing') this.setStatus('pending', '待同步…');
    this.debouncedTimer = setTimeout(() => {
      this.debouncedTimer = null;
      if (this.store.settings.autoSync === false) return this.cancelScheduledSync();
      this.syncNow();
    }, delayMs);
  }

  async syncReferencedMedia(fullResync = false) {
    const base = this.baseUrl;
    if (!base || !this.store.listReferencedMediaHashes) return false;
    const storeId = this.store.state.lastServerStoreId || base;
    const confirmed = this._confirmedMediaByStore.get(storeId) || new Set();
    this._confirmedMediaByStore.set(storeId, confirmed);
    if (fullResync) confirmed.clear();
    const hashes = this.store.listReferencedMediaHashes().filter(h => /^[a-f0-9]{64}$/i.test(h));
    const queue = hashes.filter(h => !confirmed.has(h) || !this.store.getMediaDataUrl(h))
      .sort((a, b) => Number(this._lastMediaRefs.has(a)) - Number(this._lastMediaRefs.has(b)));
    this._lastMediaRefs = new Set(hashes);
    const headers = this.headers();
    let changed = false;
    let index = 0;
    const worker = async () => {
      while (index < queue.length) {
        const h = queue[index++];
        const url = `${base}/api/media/${h}`;
        const localUrl = this.store.getMediaDataUrl(h);
        try {
          if (localUrl) {
            const head = await fetchWithTimeout(url, { method: 'HEAD', headers, cache: 'no-store' }, 6000);
            if (head.status === 404) {
              const upload = await fetchWithTimeout(url, {
                method: 'POST', headers, body: JSON.stringify({ dataUrl: localUrl }),
              }, 20000);
              if (!upload.ok) continue;
            } else if (!head.ok) continue;
          } else {
            const resp = await fetchWithTimeout(url, { method: 'GET', headers }, 8000);
            if (!resp.ok) continue;
            const data = await resp.json();
            if (!data?.dataUrl) continue;
            await this.store.putMediaDataUrl(data.dataUrl);
            changed = true;
          }
          confirmed.add(h);
        } catch { /* retry unconfirmed media on the next sync */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    return changed;
  }

  async forceFullResync() {
    this._reuploadTriedParents.clear();
    return this.syncNow({ manual: true, fullResync: true });
  }

  getBackupTargetStatuses() {
    const s = this.store;
    const { backupTargets = {}, lastPullSeq, lastSyncAt, webdavLastPushedVersion } = s.state;
    const localError = s.storageReadError || s.lastFlushError;
    return {
      local: {
        ok: !localError, lastAt: s.lastFlushedAt || null, version: s.lastFlushedAt || 0,
        pending: Boolean(s.hasPendingWrites?.()), error: localError?.message || String(localError || ''),
      },
      lan: {
        ok: null, error: '', ...backupTargets.lan, lastAt: lastSyncAt || backupTargets.lan?.lastAt || null,
        version: lastPullSeq || 0, globalSeq: lastPullSeq || 0, pending: s.dirtyCount(),
      },
      webdav: {
        ok: null, error: '', lastAt: s.settings.webdavLocal?.lastSyncAt || null,
        version: webdavLastPushedVersion || 0, ...backupTargets.webdav, pending: Boolean(s.hasWebdavPending?.()),
      },
      saf: {
        ok: null, error: '', lastAt: s.settings.safLastBackupAt || null, version: 0,
        written: 0, failed: 0, ...backupTargets.saf,
        pending: backupTargets.saf?.ok === false || !s.settings.safLastBackupAt || backupTargets.saf?.version !== s.state.webdavDirtyVersion,
      },
    };
  }

  async _flush() {
    const fl = await this.store.flush();
    const local = this.getBackupTargetStatuses().local;
    this.store.updateBackupTargetStatus?.('local', local);
    if (fl?.ok !== true) throw fl?.error || new Error('本地数据库写入失败');
  }

  _entityFingerprint(col, item) {
    if (!item || typeof item !== 'object') return '';
    return JSON.stringify([
      item.rev ?? 1,
      item.updatedAt ?? 0,
      item.deletedAt ? 1 : 0,
      item.purged ? 1 : 0,
      item.title ?? '',
      col === 'beams' ? (item.text ?? '') : (item.content ?? ''),
      item.bookId ?? '',
      item.volumeId ?? '',
      item.order ?? '',
      item.status ?? '',
      item.authorNote ?? '',
      item.clueStatus ?? '',
    ]);
  }

  _buildBatch(oversized) {
    const { state, settings } = this.store;
    const changes = { books: [], volumes: [], entries: [], beams: [] };
    const payload = {
      deviceId: settings.deviceId, deviceLabel: settings.deviceName || '设备',
      expectedStoreId: this.store.state.lastServerStoreId || '',
      lastPullSeq: state.lastPullSeq || 0, changes,
      dailyStats: state.dailyStats, hourlyStats: state.hourlyStats, bookDailyStats: state.bookDailyStats,
    };
    const sent = new Map();
    const overhead = utf8.encode(JSON.stringify(payload)).length;
    if (overhead > MAX_BATCH_BYTES) throw new Error('同步统计信息超过 8 MiB，已暂停发送');
    let bytes = overhead;
    for (const col of COLLECTIONS) {
      for (const id of Object.keys(state.dirty[col])) {
        const key = col + ':' + id;
        if (oversized.has(key)) continue;
        const item = state[col][id];
        if (!item) { this.store.clearDirty(col, id); continue; }
        if (sent.size >= MAX_BATCH) return { payload, sent, more: true };
        const fields = this.store.getChangedFields(col, id);
        const change = { ...item, baseSeq: item.serverSeq || item.baseSeq || 0 };
        if (fields.length) change.changedFields = fields;
        const size = utf8.encode(JSON.stringify(change)).length;
        if (size > MAX_ITEM_BYTES || size + overhead > MAX_BATCH_BYTES) {
          const reason = size > MAX_ITEM_BYTES ? '单项超过 20 MiB' : '单项无法放入 8 MiB 同步请求';
          oversized.set(key, { col, id, bytes: size, warning: `${item.title || id}：${reason}，请拆分后重试` });
          continue;
        }
        const added = size + (changes[col].length ? 1 : 0);
        if (bytes + added > MAX_BATCH_BYTES) return { payload, sent, more: true };
        bytes += added;
        sent.set(key, this._entityFingerprint(col, item));
        changes[col].push(change);
      }
    }
    return { payload, sent, more: false };
  }

  // Plan the whole response before acknowledging anything. A book purge can
  // supersede an accepted child upload in the very same server transaction.
  async _mergeBatch(data, sent, run) {
    const { state } = this.store;
    const incoming = {};
    const acknowledgements = new Map();
    const put = (col, entity) => {
      if (!entity?.id) return;
      const prev = incoming[col].get(entity.id);
      if (!prev || (entity.serverSeq || 0) >= (prev.serverSeq || 0)) incoming[col].set(entity.id, entity);
    };
    for (const col of COLLECTIONS) {
      incoming[col] = new Map();
      for (const remote of data.pulled?.[col] || []) put(col, remote);
      for (const ack of data.applied?.[col] || []) {
        const key = col + ':' + ack.id;
        if (!sent.has(key)) continue;
        acknowledgements.set(key, ack);
        if (ack.accepted !== false && !ack.conflictCopy) run.pushedIds.add(key);
        if (ack.entity) put(col, ack.entity);
        if (col === 'entries' && ack.conflictCopy) put(col, ack.conflictCopy);
      }
    }

    const deadBooks = new Set(Object.values(state.books).filter(b => b?.purged).map(b => b.id));
    for (const b of incoming.books.values()) {
      if (b.purged && (b.serverSeq || 0) >= (state.books[b.id]?.serverSeq || 0)) deadBooks.add(b.id);
      else if (!b.purged && state.books[b.id]?.purged && b.deviceId !== 'seed' && !state.dirty.books[b.id]) deadBooks.delete(b.id);
    }
    if (deadBooks.size) {
      for (const col of ['volumes', 'entries']) {
        for (const local of Object.values(state[col])) {
          if (!local || local.purged || !deadBooks.has(local.bookId)) continue;
          const remote = incoming[col].get(local.id);
          if (remote?.purged) continue;
          incoming[col].set(local.id, {
            id: local.id, purged: true, deletedAt: Date.now(), updatedAt: Date.now(),
            serverSeq: remote?.serverSeq || local.serverSeq || 0, rev: (local.rev || 1) + 1,
          });
        }
      }
    }

    if (this.beforeApplyRemoteEntry) {
      for (const [id, remote] of incoming.entries) {
        const local = state.entries[id];
        if (local && (remote.serverSeq || 0) >= (local.serverSeq || 0)) {
          await this.beforeApplyRemoteEntry(local, remote);
        }
      }
    }
    const rescues = [];
    const purgeContents = new Map();
    for (const [id, remote] of incoming.entries) {
      const cur = state.entries[id];
      if (!remote.purged || !cur || cur.purged || (remote.serverSeq || 0) < (cur.serverSeq || 0)) continue;
      purgeContents.set(id, cur.content);
      if (!cur.content?.trim()) continue;
      if (!state.dirty.entries[id] && cur.serverSeq && !this.store.getChangedFields('entries', id).includes('content')) continue;
      const copy = {
        ...cur, id: uid('entry'), title: '[远端删除前抢救] ' + (cur.title || '无题'),
        bookId: null, volumeId: null, kind: cur.kind || 'chapter', deletedAt: null, purged: false,
        serverSeq: 0, baseSeq: 0, rev: 1, createdAt: Date.now(), updatedAt: Date.now(),
        wordCount: countNovelWords(cur.content),
      };
      delete copy.conflictOf;
      state.entries[copy.id] = copy;
      this.store.markDirty('entries', copy.id);
      rescues.push({ originalId: id, id: copy.id, title: copy.title });
    }
    if (rescues.length) {
      await this._flush();
      run.rescuedEntries.push(...rescues);
      // A different chapter in this book may have been edited during the flush.
      for (const [id, content] of purgeContents) {
        if (state.entries[id]?.content !== content) throw new Error('抢救期间正文有新修改，已暂停应用远端删除');
      }
      for (const copy of rescues) {
        if (state.entries[copy.id]?.content !== purgeContents.get(copy.originalId)) {
          throw new Error('抢救副本已修改，已暂停应用远端删除');
        }
      }
    }

    for (const col of COLLECTIONS) {
      const ids = new Set([...incoming[col].keys(), ...(data.applied?.[col] || []).map(a => a.id)]);
      for (const id of ids) {
        const key = col + ':' + id;
        const ack = acknowledgements.get(key);
        const local = state[col][id];
        const unchanged = ack && local && this._entityFingerprint(col, local) === sent.get(key);
        const accepted = ack && ack.accepted !== false && !ack.conflictCopy;
        const remote = incoming[col].get(id);
        const dirty = state.dirty[col][id];
        if (dirty && !unchanged && !remote?.purged) {
          if (remote) run.skippedDirtyPull.add(key);
          // Accepted edits form the base of any subsequent in-flight edits.
          if (accepted && local && ack.serverSeq > (local.serverSeq || 0)) {
            local.serverSeq = local.baseSeq = ack.serverSeq;
            this.store.queuePersist(col, id);
            if (col === 'entries') run.remoteEntries[id] = { ...(ack.entity || local) };
          }
          continue;
        }
        let next = remote;
        if (!next && unchanged && accepted) next = { ...local, serverSeq: ack.serverSeq };
        if (!next || (local?.purged && !next.purged && next.deviceId === 'seed')) continue;
        if ((next.serverSeq || 0) < (local?.serverSeq || 0)) continue;
        run.skippedDirtyPull.delete(key);
        if (dirty) this.store.clearDirty(col, id);
        if (!dirty && local && next.serverSeq === local.serverSeq && !!next.purged === !!local.purged) continue;
        const entity = { ...next, baseSeq: next.serverSeq || 0 };
        if (col === 'entries') {
          if (!next.purged) entity.wordCount = countNovelWords(next.content);
          run.remoteEntries[id] = { ...entity };
          if (!local && !next.deletedAt && !next.purged && next.conflictOf && !run.conflicts.has(id)) {
            run.conflicts.set(id, {
              originalId: next.conflictOf, originalTitle: next.conflictOrigTitle || '',
              copyId: id, copyTitle: next.title || '',
            });
          }
        }
        // LAN pulls must also invalidate a previously completed cloud/SAF snapshot.
        if (!accepted && !run.backupInvalidated) {
          state.webdavDirtyVersion = (state.webdavDirtyVersion || 0) + 1;
          run.backupInvalidated = true;
        }
        state[col][id] = entity;
        this.store.queuePersist(col, id);
        run.pulledIds.add(key);
        if (next.purged && col === 'entries') this.store.deleteSnapshotsForKey(id);
        if (next.purged && col === 'books') this.store.deleteSnapshotsForKey('booksnap:' + id);
      }
    }
  }

  async syncNow({ manual = false, fullResync = false, awaitInFlight = false } = {}) {
    manual = manual || fullResync;
    const result = { ok: false, queued: false, globalSeq: this.store.state.lastPullSeq || 0 };
    if (this.store.storageReadError) return { ...result, error: READ_ERROR };
    if (!manual && this.store.settings.autoSync === false) {
      this.cancelScheduledSync();
      return { ...result, skipped: true };
    }
    clearTimeout(this.debouncedTimer);
    this.debouncedTimer = null;
    if (this.syncing) {
      this.pendingSyncOpts = {
        manual: manual || Boolean(this.pendingSyncOpts?.manual),
        fullResync: fullResync || Boolean(this.pendingSyncOpts?.fullResync),
      };
      if (!awaitInFlight) return { ...result, ok: true, queued: true };
      return new Promise(resolve => (this._syncWaiters ??= []).push(resolve));
    }
    if (!this.baseUrl) {
      if (manual) this.setStatus('offline', '未连接同步服务');
      return { ...result, offline: true, error: '未连接同步服务' };
    }
    this.syncing = true;
    try {
      const sr = await this._runSync({ manual, fullResync });
      const globalSeq = this.store.state.lastPullSeq || 0;
      const error = sr.error || (sr.needsPair ? '需要配对码' : sr.oversizedItems?.[0]?.warning || '');
      this.store.updateBackupTargetStatus?.('lan', {
        ok: sr.ok && !error, error, version: globalSeq, globalSeq,
        lastAt: this.store.state.lastSyncAt || null, pending: this.store.dirtyCount(),
      });
      return { ...result, ...sr, globalSeq };
    } finally {
      this.syncing = false;
      const pending = this.pendingSyncOpts;
      const waiters = this._syncWaiters || [];
      this.pendingSyncOpts = null;
      this._syncWaiters = [];
      if (pending) {
        this.syncNow(pending).then(sr => waiters.forEach(resolve => resolve(sr)),
          err => waiters.forEach(resolve => resolve({ ...result, error: err.message })));
      }
    }
  }

  async waitForSyncToReach(minSeq) {
    const sr = await this.syncNow({ manual: true, awaitInFlight: true });
    if (!sr.ok || sr.globalSeq >= minSeq) return sr;
    return { ...sr, ok: false, error: `未同步至目标版本 ${minSeq}（当前 ${sr.globalSeq}）` };
  }

  async _runSync({ manual, fullResync }) {
    const run = {
      pushedIds: new Set(), pulledIds: new Set(), skippedDirtyPull: new Set(),
      conflicts: new Map(), remoteEntries: Object.create(null), rescuedEntries: [],
    };
    const oversized = new Map();
    let anyPulledChanged = false;
    let storeSwitched = false;
    let switches = 0;
    let lastMissing = { books: [], volumes: [] };
    let retried = false;
    try {
      if (manual) this._reuploadTriedParents.clear();
      if (fullResync) this.store.markAllForFullResync();
      this.setStatus('syncing', fullResync ? '全量核对中…' : '同步中…');

      for (;;) {
        if (this.store.storageReadError) throw new Error(READ_ERROR);
        if (!manual && this.store.settings.autoSync === false) {
          this.cancelScheduledSync();
          break;
        }
        run.backupInvalidated = false;
        const { payload, sent, more } = this._buildBatch(oversized);
        const base = this.baseUrl;
        let resp;
        try {
          resp = await fetchWithTimeout(base + '/api/sync', {
            method: 'POST', headers: this.headers(), body: JSON.stringify(payload),
          }, 15000);
        } catch (err) {
          if (manual && !retried && this.store.settings.syncToken && await this.tryAutoRediscoverAndReconnect()) {
            retried = true;
            continue;
          }
          throw err;
        }
        if (resp.status === 401) {
          this.setStatus('needs-pair', '需要配对码');
          this.onUpdate?.({ type: 'needs-pair' });
          return { ok: false, needsPair: true };
        }
        const data = await resp.json();
        if (!resp.ok || data.ok === false) throw new Error(data.error || `HTTP ${resp.status}`);
        if (base !== this.baseUrl || payload.expectedStoreId !== (this.store.state.lastServerStoreId || '')) throw new Error('同步地址已更改，请重新同步');
        const nextStoreId = String(data.storeId || '');
        const storeChanged = nextStoreId && payload.expectedStoreId && nextStoreId !== payload.expectedStoreId;
        if (data.storeMismatch === true || storeChanged || data.globalSeq < payload.lastPullSeq) {
          if (++switches > 2) throw new Error('服务端文稿库连续变化，已暂停同步');
          this._resetForStore(nextStoreId);
          storeSwitched = true;
          run.skippedDirtyPull.clear();
          continue;
        }

        for (const conflict of data.conflicts || []) run.conflicts.set(conflict.copyId, conflict);
        await this._mergeBatch(data, sent, run);
        let pulledChanged = false;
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
        // Preserve the pull window across batches, including a failed later POST.
        if (!run.skippedDirtyPull.size) {
          this.store.state.lastPullSeq = Math.max(this.store.state.lastPullSeq || 0, Number(data.globalSeq || 0));
        }
        this.store.state.lastSyncAt = Date.now();
        this.store.queuePersist('meta');
        if (pulledChanged) anyPulledChanged = true;
        if (!more && !queuedMissing) break;
        if (more && !COLLECTIONS.some(col => data.applied?.[col]?.length)) {
          throw new Error('服务端未确认本批更改，已保留本地待同步内容');
        }
      }

      await this._flush();
      if (await this.syncReferencedMedia(fullResync || storeSwitched)) anyPulledChanged = true;
      const missingParentsCount = lastMissing.books.length + lastMissing.volumes.length;
      const conflicts = [...run.conflicts.values()];
      const oversizedItems = [...oversized.values()];
      this.lastResyncSummary = {
        pushed: run.pushedIds.size, pulled: run.pulledIds.size,
        conflicts: conflicts.length, missingParents: missingParentsCount,
        storeSwitched, fullResync: fullResync || storeSwitched, at: Date.now(),
      };
      this.lastError = oversizedItems[0]?.warning || '';
      if (conflicts.length) {
        this.lastConflicts = [...conflicts, ...this.lastConflicts].slice(0, 10);
        this.setStatus('conflict', `已保留 ${conflicts.length} 处冲突副本`);
        this.onUpdate?.({ type: 'conflicts', conflicts });
      } else if (this.store.hasDirty()) {
        this.setStatus('pending', this.lastError || '待同步…');
      } else {
        this._applySyncedStatus(missingParentsCount ? `（缺父 ${missingParentsCount} 项）` : '');
      }
      if (this.store.dirtyCount() > oversized.size && this.store.settings.autoSync !== false) this.scheduleSync(350);
      const changed = anyPulledChanged || run.pulledIds.size > 0 || Object.keys(run.remoteEntries).length > 0;
      return {
        ok: true, pushed: run.pushedIds.size, pulled: run.pulledIds.size, pulledChanged: changed, changed,
        updatedEntryIds: Object.keys(run.remoteEntries), remoteEntries: run.remoteEntries,
        conflicts, missingParents: lastMissing, missingParentsCount, storeSwitched,
        rescuedEntries: run.rescuedEntries, oversizedItems,
      };
    } catch (err) {
      this.lastError = this.store.storageReadError ? READ_ERROR : describeFetchError(err, this.baseUrl);
      this.setStatus('error', this.lastError);
      return { ok: false, error: this.lastError, rescuedEntries: run.rescuedEntries, oversizedItems: [...oversized.values()] };
    } finally {
      // A later batch can fail after an earlier one changed an open editor.
      const updatedEntryIds = Object.keys(run.remoteEntries);
      const changed = Boolean(anyPulledChanged || run.pulledIds.size || updatedEntryIds.length || run.rescuedEntries.length);
      if (changed || manual || oversized.size) {
        this.onUpdate?.({
          type: 'data-changed', changed, pulledChanged: changed, updatedEntryIds, remoteEntries: run.remoteEntries,
          conflicts: [...run.conflicts.values()], missingParents: lastMissing, rescuedEntries: run.rescuedEntries,
          oversizedItems: [...oversized.values()],
        });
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

  async _admin(path, body, fallback) {
    const resp = await fetchLocalAdmin(this.baseUrl, path, body);
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || fallback);
    return data;
  }

  async restoreServerBackup(name) {
    if (this.store.storageReadError) return { ok: false, error: READ_ERROR };
    const restored = await this._admin('/api/backups/restore', { name }, '恢复备份失败');
    const targetSeq = restored.globalSeq;
    const sr = await this.waitForSyncToReach(targetSeq);
    return { ...restored, targetSeq, globalSeq: sr.globalSeq, ok: sr.ok, error: sr.error };
  }

  shutdownServer() {
    return this._admin('/api/shutdown', {}, '关闭服务失败');
  }

  async saveWebdavConfig(cfg) {
    if (this.store.storageReadError) return { ok: false, error: READ_ERROR };
    const data = await this._admin('/api/webdav/config', cfg, '保存失败');
    await this.fetchInfo();
    return data;
  }

  _webdavStatus(error = '', lastAt = Date.now()) {
    const status = this.getBackupTargetStatuses().webdav;
    this.store.updateBackupTargetStatus('webdav', {
      ...status, ok: !error, error,
      lastAt: error ? status.lastAt : lastAt,
      version: this.store.state.webdavLastPushedVersion || 0,
    });
  }

  runWebdavAction(action, cfg) {
    return this.pcWebdavAction(action, cfg);
  }

  async pcWebdavAction(action, extraConfig = {}) {
    if (this.store.storageReadError) return { ok: false, error: READ_ERROR };
    try {
      let snapshot;
      if (action === 'push' || action === 'sync') {
        await this._flush();
        const sr = await this.syncNow({ manual: true, awaitInFlight: true });
        if (!sr.ok || sr.queued || this.store.hasDirty()) {
          throw new Error('电脑端尚未同步完成，已暂停 WebDAV 上传。' + (sr.error || '仍有本地更改待同步'));
        }
        snapshot = this.store.exportBackupObject({ includeMedia: false });
      }
      const data = await this._admin('/api/webdav/action', { action, config: extraConfig }, '操作失败');
      if (snapshot) this.store.markWebdavSynced(snapshot.entries);
      if (action === 'pull' || action === 'sync') {
        const sr = await this.waitForSyncToReach(data.globalSeq || 0);
        if (!sr.ok) throw new Error(sr.error || '云端已合并，客户端尚未同步完成');
      }
      if (action !== 'test' && !data.empty) {
        this._webdavStatus('', data.lastWebdavSyncAt);
        await this._flush();
      }
      await this.fetchInfo();
      return data;
    } catch (err) {
      if (action !== 'test') this._webdavStatus(err.message);
      throw err;
    }
  }

  async triggerMirror() {
    // Paired LAN peers use the shared JSON endpoint, local-session is loopback only.
    if (!this.isLocal && this.store.settings.syncToken && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(this.baseUrl).hostname)) {
      const resp = await fetch(this.baseUrl + '/api/mirror', { method: 'POST', headers: this.headers(), body: '{}' });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || '镜像导出失败');
      return data;
    }
    return this._admin('/api/mirror', {}, '镜像导出失败');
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

  async runLocalWebdav(action, cfg = {}) {
    if (this.store.storageReadError) return { ok: false, error: READ_ERROR };
    const auto = action === 'auto-sync';
    if (this._wdAutoBusy) {
      if (auto) return { ok: true, skipped: true };
      throw new Error('正在同步 WebDAV，请稍后再试');
    }
    if (auto && !cfg.force && this._lastWdAutoAt && Date.now() - this._lastWdAutoAt < 120_000) {
      return { ok: true, skipped: true };
    }
    if (auto) this._lastWdAutoAt = Date.now();
    this._wdAutoBusy = true;
    try {
      return await this._syncLocalWebdav(action, cfg);
    } catch (err) {
      if (action !== 'test') this._webdavStatus(err.message);
      throw err;
    } finally {
      this._wdAutoBusy = false;
    }
  }

  async _syncLocalWebdav(action, cfg) {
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

    if (!['auto-sync', 'push', 'pull'].includes(action)) throw new Error('未知操作');
    const target = JSON.stringify([base, wd.username, rel]);
    const initial = this.store.settings.webdavLocal;
    const sameTarget = wd.lastEtagTarget === target;
    if (!sameTarget) {
      wd.lastEtag = '';
      this.store.resetWebdavBase?.();
      this.store.updateSettings({ webdavLocal: { lastEtag: '', lastEtagTarget: '' } });
    }
    const commit = async (etag, exported) => {
      const current = this.store.settings.webdavLocal;
      if (['url', 'username', 'remotePath'].some(key => current[key] !== initial[key])) {
        throw new Error('同步期间 WebDAV 目标已切换，请重新同步');
      }
      if (exported) this.store.markWebdavSynced(exported.entries);
      const lastSyncAt = Date.now();
      this.store.updateSettings({ webdavLocal: {
        url: wd.url, username: wd.username, remotePath: rel,
        lastSyncAt, lastEtag: etag || '', lastEtagTarget: target,
      } });
      this._webdavStatus('', lastSyncAt);
      await this._flush();
    };

    // Manual uploads also read the current remote draft before replacing it.
    const pull = async () => {
      const res = await this.nativeWebdavCall('GET', targetUrl, wd.username, wd.password, '');
      if (res.status === 404) return { ok: true, empty: true, etag: '', message: '云端尚无备份，请先上传' };
      if (!(res.status >= 200 && res.status < 300)) throw new Error(`拉取失败 (HTTP ${res.status})`);
      const parsed = JSON.parse(res.body);
      const remoteData = (parsed?.mojianE2EE || parsed?.format === 'mojian-e2ee-v1')
        ? JSON.parse(await decryptE2eePayload(parsed, wd.e2eeKey))
        : parsed;
      const merged = this.store.importBackupObject(remoteData, { webdavMode: true });
      await this._flush();
      return { ok: true, merged, etag: res.etag || '', message: `已从云端合并：+${merged.added} / 更新 ${merged.merged}${merged.conflicts ? ` / 冲突另存 ${merged.conflicts}` : ''}` };
    };

    let pulled = await pull();
    if (action === 'pull' || (action === 'auto-sync' && sameTarget && !pulled.empty && !this.store.hasWebdavPending())) {
      if (!pulled.empty) await commit(pulled.etag);
      else this.store.updateSettings({ webdavLocal: { lastEtag: '', lastEtagTarget: '' } });
      return pulled;
    }

    const parts = rel.split('/').filter(Boolean);
    parts.pop();
    let cur = base;
    for (const p of parts) {
      cur = `${cur}/${encodeURIComponent(p)}`;
      try { await this.nativeWebdavCall('MKCOL', cur, wd.username, wd.password, ''); } catch { /* already exists */ }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.store.storageReadError) throw new Error(READ_ERROR);
      const exported = this.store.exportBackupObject();
      const rawJson = JSON.stringify(exported);
      const payload = wd.e2eeKey ? await encryptE2eePayload(rawJson, wd.e2eeKey) : rawJson;
      const res = await this.nativeWebdavCall('PUT', targetUrl, wd.username, wd.password, payload, pulled.etag);
      if (res.status === 412 && !attempt) {
        pulled = await pull();
        continue;
      }
      if (res.status === 412) throw Object.assign(new Error('云端版本已更新（ETag 冲突），请先拉取合并后再上传'), { code: 412 });
      if (!(res.status >= 200 && res.status < 300)) throw new Error(`上传失败 (HTTP ${res.status})`);
      await commit(res.etag, exported);
      try {
        const histDir = cur + '/history';
        try { await this.nativeWebdavCall('MKCOL', histDir, wd.username, wd.password, ''); } catch { /* already exists */ }
        const dayStr = new Date().toISOString().slice(0, 10);
        await this.nativeWebdavCall('PUT', `${histDir}/mojian-${dayStr}.json`, wd.username, wd.password, payload);
      } catch { /* non-fatal */ }
      return { ok: true, merged: pulled.merged, message: wd.e2eeKey ? '已端到端加密上传' : '已直连上传至 WebDAV' };
    }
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
    const result = { ok: false, mainBackupOk: false, written: 0, failed: 0, skipped: false };
    if (this.store.storageReadError) return { ...result, error: READ_ERROR };
    if (this._safBusy) return { ...result, skipped: true };
    if (!globalThis.AndroidBridge?.getBackupDirLabel?.()) return { ...result, skipped: true, noDir: true };
    this._safBusy = true;
    const version = this.store.state.webdavDirtyVersion;
    const write = async (path, content, mime) => {
      try {
        if (await this.safWrite(path, content, mime)) {
          result.written++;
          return true;
        }
      } catch { /* count this file and continue */ }
      result.failed++;
      return false;
    };
    try {
      const json = JSON.stringify(this.store.exportBackupObject());
      result.mainBackupOk = await write('墨笺全库备份.json', json, 'application/json');
      result.ok = result.mainBackupOk;
      if (result.mainBackupOk) {
        this._lastSafAt = Date.now();
        this.store.updateSettings({ safLastBackupAt: this._lastSafAt });
      } else result.error = '墨笺全库备份.json 写入失败';
      if (full) {
        const dayStr = new Date().toISOString().slice(0, 10);
        await write(`历史快照/store-${dayStr}.json`, json, 'application/json');
        const usedPaths = new Set();
        const unique = (parent, item, fallback, ext = '') => {
          const title = (item.title || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40).trim().replace(/\.+$/, '') || fallback;
          const stem = parent + '/' + title;
          let path = stem + ext;
          let n = 0;
          while (usedPaths.has(path.toLowerCase())) {
            path = stem + '_' + item.id.slice(-6) + (n ? '_' + n : '') + ext;
            n++;
          }
          usedPaths.add(path.toLowerCase());
          return path;
        };
        for (const book of this.store.listBooks()) {
          const folder = unique('作品文稿', book, '未命名作品');
          const volumes = new Map();
          for (const vol of this.store.listVolumes(book.id, 'chapter')) {
            volumes.set(vol.id, unique(folder, vol, '未命名卷'));
          }
          for (const entry of this.store.listEntries({ bookId: book.id, kind: 'chapter' })) {
            const path = unique(volumes.get(entry.volumeId) || folder, entry, '无题', '.txt');
            await write(path, `${entry.title || ''}\n\n${entry.content || ''}`, 'text/plain');
          }
        }
      }
    } catch (err) {
      result.error = err.message;
      result.failed++;
    } finally {
      this._safBusy = false;
    }
    this.store.updateBackupTargetStatus('saf', {
      ...result, lastAt: this.store.settings.safLastBackupAt || null,
      version: result.ok ? version : this.store.state.backupTargets.saf?.version || 0,
      pending: !result.ok || this.store.state.webdavDirtyVersion !== version,
      error: result.error || (result.failed ? `${result.failed} 个附加文件写入失败` : ''),
    });
    const fl = await this.store.flush();
    if (!fl.ok) result.error = fl.error?.message || '本地备份状态保存失败';
    return result;
  }
}
