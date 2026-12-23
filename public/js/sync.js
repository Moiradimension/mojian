// Conflict-safe bidirectional sync client for 墨笺 (MoJian)
import { countNovelWords, encryptE2eePayload, decryptE2eePayload } from './utils.js';

export class SyncEngine {
  constructor(store, onUpdate) {
    this.store = store;
    this.onUpdate = onUpdate; // (event) => void
    this.status = 'offline';  // synced | syncing | pending | offline | needs-pair | conflict | error
    this.statusMessage = '本地模式';
    this.lastError = '';
    this.serverInfo = null;
    this.isLocal = false;
    this.eventSource = null;
    this.syncing = false;
    this.syncAgain = false;
    this.debouncedTimer = null;
    this.lastConflicts = [];
  }

  get baseUrl() {
    const custom = (this.store.settings.syncServerUrl || '').trim().replace(/\/+$/, '');
    if (custom) return /^https?:\/\//i.test(custom) ? custom : `http://${custom}`;
    // Inside bundled Android APK (appassets.androidplatform.net), never treat asset host as sync server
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

  async checkUrlPairing() {
    const params = new URLSearchParams(location.search);
    const pairToken = params.get('pair');
    if (!pairToken) return false;
    this.store.updateSettings({ syncToken: pairToken.trim() });
    await this.store.flush();
    // Clean token out of address bar so sharing URL won't leak it
    params.delete('pair');
    const cleanSearch = params.toString();
    const cleanUrl = `${location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${location.hash}`;
    history.replaceState(null, '', cleanUrl);
    return true;
  }

  async ping() {
    if (!this.baseUrl) {
      this.setStatus('offline', '仅本地保存');
      return { ok: false, offline: true };
    }
    try {
      const resp = await fetch(`${this.baseUrl}/api/ping`, {
        method: 'GET',
        headers: this.headers(),
        cache: 'no-store',
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      this.isLocal = Boolean(data.isLocal);
      if (!data.authed) {
        this.setStatus('needs-pair', '需要配对码');
        return { ok: true, authed: false, isLocal: this.isLocal };
      }
      return { ok: true, authed: true, isLocal: this.isLocal, globalSeq: data.globalSeq };
    } catch {
      this.setStatus('offline', '离线·本地已存');
      return { ok: false, offline: true };
    }
  }

  async pairWithPin(pin, serverUrlOverride = '') {
    if (serverUrlOverride) {
      const normalized = /^https?:\/\//i.test(serverUrlOverride.trim())
        ? serverUrlOverride.trim().replace(/\/+$/, '')
        : `http://${serverUrlOverride.trim().replace(/\/+$/, '')}`;
      this.store.updateSettings({ syncServerUrl: normalized });
    }
    if (!this.baseUrl) throw new Error('请先填写电脑端同步地址（例如 http://192.168.1.100:3780）');
    const resp = await fetch(`${this.baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: String(pin || '').trim() }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || '配对失败');
    }
    this.store.updateSettings({ syncToken: data.token });
    await this.store.flush();
    await this.fetchInfo();
    this.connectEvents();
    await this.syncNow();
    return true;
  }

  async fetchInfo() {
    if (!this.baseUrl) return null;
    try {
      const resp = await fetch(`${this.baseUrl}/api/info`, {
        headers: this.headers(),
        cache: 'no-store',
      });
      if (resp.status === 401) {
        this.setStatus('needs-pair', '需要配对码');
        return null;
      }
      if (!resp.ok) return null;
      const data = await resp.json();
      if (data.ok) {
        this.serverInfo = data;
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

  discoverLanServers() {
    return new Promise((resolve) => {
      if (!globalThis.AndroidBridge?.discoverLanServers) return resolve([]);
      const reqId = `dsc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      globalThis.__mojianDiscoverCb = globalThis.__mojianDiscoverCb || {};
      const timer = setTimeout(() => {
        delete globalThis.__mojianDiscoverCb[reqId];
        resolve([]);
      }, 2800);
      globalThis.__mojianDiscoverCb[reqId] = (jsonStr) => {
        clearTimeout(timer);
        delete globalThis.__mojianDiscoverCb[reqId];
        try {
          const arr = JSON.parse(jsonStr || '[]');
          resolve(Array.isArray(arr) ? arr : []);
        } catch {
          resolve([]);
        }
      };
      globalThis.AndroidBridge.discoverLanServers(reqId);
    });
  }

  connectEvents() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (!this.baseUrl || !('EventSource' in window)) return;
    const tok = this.store.settings.syncToken;
    const url = `${this.baseUrl}/api/events${tok ? `?token=${encodeURIComponent(tok)}` : ''}`;
    try {
      const es = new EventSource(url);
      es.addEventListener('sync-update', (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.fromDeviceId === this.store.settings.deviceId) return;
          if (msg.globalSeq > this.store.state.lastPullSeq) {
            this.scheduleSync(250);
          }
        } catch { /* ignore */ }
      });
      es.onerror = () => {
        // EventSource auto-reconnects; just don't spam errors
      };
      this.eventSource = es;
    } catch {
      // Ignore on restricted browsers
    }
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

  async syncNow({ manual = false } = {}) {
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

    this.syncing = true;
    this.setStatus('syncing', '同步中…');

    try {
      const changes = {};
      const sentIds = {};
      for (const colName of ['books', 'volumes', 'entries', 'beams']) {
        const dirtyMap = this.store.state.dirty[colName] || {};
        const ids = Object.keys(dirtyMap);
        sentIds[colName] = new Map();
        changes[colName] = ids
          .map((id) => {
            const item = this.store.state[colName][id];
            if (!item) return null;
            sentIds[colName].set(id, item.rev || 1);
            return { ...item, baseSeq: item.serverSeq || item.baseSeq || 0 };
          })
          .filter(Boolean);
      }

      const resp = await fetch(`${this.baseUrl}/api/sync`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          deviceId: this.store.settings.deviceId,
          deviceLabel: this.store.settings.deviceName || '设备',
          lastPullSeq: this.store.state.lastPullSeq || 0,
          changes,
          dailyStats: this.store.state.dailyStats,
          hourlyStats: this.store.state.hourlyStats,
          bookDailyStats: this.store.state.bookDailyStats,
        }),
      });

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
      let pulledChanged = false;

      // 1) Acknowledge applied items (only clear dirty if rev hasn't advanced while in-flight!)
      for (const colName of ['books', 'volumes', 'entries', 'beams']) {
        for (const ack of data.applied?.[colName] || []) {
          const cur = this.store.state[colName][ack.id];
          const sentRev = sentIds[colName]?.get(ack.id);
          if (cur) {
            cur.serverSeq = Math.max(cur.serverSeq || 0, ack.serverSeq || 0);
            cur.baseSeq = cur.serverSeq;
            if (sentRev !== undefined && (cur.rev || 1) === sentRev) {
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
            pulledChanged = true;
          }
        }
      }

      // 2) Merge pulled remote updates (never clobber locally dirty title/status/content edits!)
      for (const colName of ['books', 'volumes', 'entries', 'beams']) {
        for (const remote of data.pulled?.[colName] || []) {
          const local = this.store.state[colName][remote.id];
          const isLocalDirty = Boolean(this.store.state.dirty[colName]?.[remote.id]);
          if (isLocalDirty && local && !remote.purged) {
            continue;
          }
          if (!local || (remote.serverSeq || 0) >= (local.serverSeq || 0)) {
            this.store.state[colName][remote.id] = {
              ...remote,
              baseSeq: remote.serverSeq || 0,
              ...(colName === 'entries' && !remote.purged ? { wordCount: countNovelWords(remote.content) } : {}),
            };
            delete this.store.state.dirty[colName][remote.id];
            this.store.queuePersist(colName, remote.id);
            pulledChanged = true;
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
              pulledChanged = true;
            }
          }
        }
      }

      // 3) Merge daily stats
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

      this.store.mergeHourlyStats?.(data.hourlyStats);
      this.store.mergeBookDailyStats?.(data.bookDailyStats);
      if (data.hourlyStats || data.bookDailyStats) pulledChanged = true;

      this.store.state.lastPullSeq = Math.max(this.store.state.lastPullSeq || 0, Number(data.globalSeq || 0));
      this.store.state.lastSyncAt = Date.now();
      this.store.queuePersist('meta');
      await this.store.flush();

      const conflicts = data.conflicts || [];
      if (conflicts.length > 0) {
        this.lastConflicts = [...conflicts, ...this.lastConflicts].slice(0, 10);
        this.setStatus('conflict', `已保留 ${conflicts.length} 处冲突副本`);
        this.onUpdate?.({ type: 'conflicts', conflicts });
      } else if (this.store.hasDirty()) {
        this.setStatus('pending', '待同步…');
        this.syncAgain = true;
      } else {
        this.lastError = '';
        this.setStatus('synced', '已同步');
      }

      if (pulledChanged || manual) {
        this.onUpdate?.({ type: 'data-changed', pulledChanged, conflicts });
      }
      return { ok: true, pulledChanged, conflicts };
    } catch (err) {
      this.lastError = err.message || String(err);
      this.setStatus('offline', '离线·本地已存');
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

  // Direct Native Android WebDAV Client (zero PC needed, bypasses browser CORS!)
  nativeWebdavCall(method, url, username, password, body = '') {
    return new Promise((resolve, reject) => {
      if (!globalThis.AndroidBridge?.webdavFetch) {
        return reject(new Error('浏览器直连受跨域限制，请在电脑端或 Android APK 内使用直连 WebDAV'));
      }
      const reqId = `wd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      globalThis.__mojianWebdavCallbacks = globalThis.__mojianWebdavCallbacks || {};
      globalThis.__mojianWebdavCallbacks[reqId] = (status, respBody, err) => {
        delete globalThis.__mojianWebdavCallbacks[reqId];
        if (err) reject(new Error(err));
        else resolve({ status, body: respBody });
      };
      globalThis.AndroidBridge.webdavFetch(reqId, method, url, username, password, body);
    });
  }

  async runLocalWebdav(action, cfg) {
    const wd = { ...this.store.settings.webdavLocal, ...(cfg || {}) };
    if (!wd.url || !wd.username || !wd.password) throw new Error('请填写完整的 WebDAV 地址、账号和应用专用密码');
    const base = wd.url.trim().replace(/\/+$/, '');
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
      const res = await this.nativeWebdavCall('PUT', targetUrl, wd.username, wd.password, payload);
      if (res.status < 200 || res.status >= 300) throw new Error(`上传失败 (HTTP ${res.status})`);
      // Daily rotated remote history snapshot (prevents single-file overwrite disaster!)
      try {
        const dirBase = parts.length ? `${base}/${parts.map(encodeURIComponent).join('/')}` : base;
        const histDir = `${dirBase}/history`;
        try { await this.nativeWebdavCall('MKCOL', histDir, wd.username, wd.password, ''); } catch { /* ignore */ }
        const dayStr = new Date().toISOString().slice(0, 10);
        await this.nativeWebdavCall('PUT', `${histDir}/mojian-${dayStr}.json`, wd.username, wd.password, payload);
      } catch { /* non-fatal */ }
      this.store.updateSettings({ webdavLocal: { ...wd, lastSyncAt: Date.now() } });
      await this.store.flush();
      return { ok: true, message: wd.e2eeKey ? '已端到端加密上传（含今日快照）' : '已直连上传至 WebDAV（含今日快照）' };
    }

    if (action === 'pull') {
      const res = await this.nativeWebdavCall('GET', targetUrl, wd.username, wd.password, '');
      if (res.status === 404) return { ok: true, empty: true, message: '云端尚无备份，请先上传' };
      if (res.status < 200 || res.status >= 300) throw new Error(`拉取失败 (HTTP ${res.status})`);
      let bodyText = res.body;
      const parsed = JSON.parse(bodyText);
      const remoteData = parsed?.mojianE2EE
        ? JSON.parse(await decryptE2eePayload(parsed, wd.e2eeKey))
        : parsed;
      const merged = this.store.importBackupObject(remoteData);
      this.store.updateSettings({ webdavLocal: { ...wd, lastSyncAt: Date.now() } });
      await this.store.flush();
      return { ok: true, merged, message: `已从云端合并：+${merged.added} / 更新 ${merged.merged}${merged.conflicts ? ` / 冲突另存 ${merged.conflicts}` : ''}` };
    }

    if (action === 'auto-sync') {
      // Safe incremental pull-merge-push cycle for background WebDAV with cooldown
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
          await this.runLocalWebdav('push', wd);
        }
        return { ok: true, message: '云端自动增量同步完成', merged: pullRes.merged };
      } finally {
        this._wdAutoBusy = false;
      }
    }

    throw new Error('未知操作');
  }

  // Write local SAF mirror (survives app uninstall!)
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

  async syncSafMirror({ full = false } = {}) {
    if (!globalThis.AndroidBridge?.getBackupDirLabel?.()) return { ok: false, noDir: true };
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
      this.store.updateSettings({ safLastBackupAt: Date.now() });
      await this.store.flush();
    }
    return { ok: written > 0, written };
  }
}
