// Shared utility helpers for 墨笺 (MoJian)

const localSessions = new Map();

export async function fetchLocalAdmin(baseUrl, pathname, bodyObj = {}, opts = {}) {
  const base = String(baseUrl || globalThis.location?.origin || '').replace(/\/+$/, '');
  const body = JSON.stringify(bodyObj);
  for (let attempt = 0; attempt < 2; attempt++) {
    let token = localSessions.get(base);
    if (!token) {
      const session = await fetch(base + '/api/local-session', {
        cache: 'no-store', redirect: 'error', signal: opts.signal,
      });
      const data = await session.json().catch(() => ({}));
      if (!session.ok || !data.ok || !data.localToken) throw new Error(data.error || '无法获取本机管理令牌');
      token = data.localToken;
      localSessions.set(base, token);
    }
    const response = await fetch(base + pathname, {
      ...opts, method: 'POST', redirect: 'error', body,
      headers: { ...opts.headers, 'Content-Type': 'application/json', 'X-Mojian-Local-Token': token },
    });
    if (response.status !== 403) return response;
    if (localSessions.get(base) === token) localSessions.delete(base);
    if (attempt === 1) return response;
  }
}

export function validateHttpsMirrorUrl(raw) {
  const value = String(raw || '').trim();
  if (!/^https:\/\/[^/]/i.test(value) || /[\\\s?#]/.test(value) || /^https:\/\/[^/]*@/i.test(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (url.protocol !== 'https:' || url.username || url.password || !host ||
        host === 'localhost' || host.endsWith('.localhost')) return false;
    // URL normalizes abbreviated IPv4, integer literals and compressed IPv6.
    if (host.startsWith('[')) {
      // Exclude unspecified, loopback, IPv4-compatible/mapped, ULA, link/site local and multicast.
      return !/^\[(?:::|f[cd][\da-f]{2}:|fe[89a-f][\da-f]:|ff[\da-f]{2}:)/.test(host);
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const [a, b] = host.split('.').map(Number);
      return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
    }
    return true;
  } catch {
    return false;
  }
}

export function uid(prefix = '') {
  const core = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return prefix ? `${prefix}-${core}` : core;
}

export function countNovelWords(text) {
  if (!text) return 0;
  let count = 0;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0x20 && c !== 0x3000 && c !== 0x00a0 && c !== 0xfeff) count++;
  }
  return count;
}

export function countHanOnly(text) {
  if (!text) return 0;
  let count = 0;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x4e00 && c <= 0x9fff) count++;
  }
  return count;
}

export function countParagraphs(text) {
  if (!text) return 0;
  let count = 0;
  let hasContent = false;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10 || c === 13) {
      if (hasContent) { count++; hasContent = false; }
    } else if (c > 0x20 && c !== 0x3000 && c !== 0x00a0) {
      hasContent = true;
    }
  }
  if (hasContent) count++;
  return count;
}

// Single-pass zero-allocation analyzer for 10k-50k word editor hot paths
export function analyzeChapterText(text) {
  if (!text) return { words: 0, han: 0, paragraphs: 0 };
  let words = 0, han = 0, paragraphs = 0;
  let hasParaContent = false;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10 || c === 13) {
      if (hasParaContent) { paragraphs++; hasParaContent = false; }
    } else if (c > 0x20 && c !== 0x3000 && c !== 0x00a0 && c !== 0xfeff) {
      words++;
      hasParaContent = true;
      if (c >= 0x4e00 && c <= 0x9fff) han++;
    }
  }
  if (hasParaContent) paragraphs++;
  return { words, han, paragraphs };
}

export async function sha256Hex(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : new TextEncoder().encode(String(input ?? ''));
  if (globalThis.crypto?.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Deterministic non-crypto fallback for plain HTTP non-localhost origins
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9, h3 = 0x85ebca6b, h4 = 0xc2b2ae35;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (b * 31 + i), 0xc2b2ae35);
    h4 = Math.imul(h4 ^ (b ^ (i & 255)), 0x27d4eb2d);
  }
  return [h1, h2, h3, h4].map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('').repeat(2);
}

export function isPrivateLanUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || '').trim());
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return true;
    if (h.startsWith('192.168.') || h.startsWith('10.')) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    return false;
  } catch {
    return false;
  }
}

export function dateKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatRelativeTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatNumber(n) {
  const v = Number(n || 0);
  if (v >= 10000) return `${(v / 10000).toFixed(v >= 100000 ? 1 : 2).replace(/\.0+$/, '')}万`;
  return v.toLocaleString('zh-CN');
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function stripForPreview(text, maxLen = 72) {
  const clean = String(text || '').replace(/[\s　]+/g, ' ').trim();
  if (!clean) return '暂无正文内容…';
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

// One-tap Chinese novel typography beautifier (no extra blank lines between paragraphs)
export function beautifyNovelText(text, { indent = true, blankLineBetween = false, fixQuotes = true } = {}) {
  if (!text) return '';
  let lines = String(text).replace(/\r\n?/g, '\n').split('\n');

  lines = lines
    .map((line) => line.replace(/^[\s　]+|[\s　]+$/g, ''))
    .filter((line) => line.length > 0);

  lines = lines.map((line) => {
    let out = line;
    if (fixQuotes) {
      // Pair straight double quotes into Chinese curly quotes safely per paragraph
      let open = true;
      out = out.replace(/"/g, () => {
        const q = open ? '“' : '”';
        open = !open;
        return q;
      });
      // Replace 6-dot or 3-dot ASCII ellipsis
      out = out.replace(/\.{3,}/g, '……');
      // Normalize double hyphen inside Chinese prose
      out = out.replace(/--+/g, '——');
    }
    return indent ? `　　${out}` : out;
  });

  return lines.join(blankLineBetween ? '\n\n' : '\n');
}

// Safe clipboard copy with legacy execCommand fallback for plain HTTP LAN origins
function legacyCopy(text) {
  const prev = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none;';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } finally {
    field.remove();
    prev?.focus?.({ preventScroll: true });
  }
}

export async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  return legacyCopy(text);
}

export function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
  // Inside native Android APK wrapper, hand off cleanly to Android Share / Save Sheet
  if (globalThis.AndroidBridge?.saveAndShare) {
    try {
      globalThis.AndroidBridge.saveAndShare(filename, content, mime.split(';')[0] || 'text/plain');
      return;
    } catch { /* fall through to browser download */ }
  }
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function downloadBinaryFile(filename, uint8Array, mime = 'application/epub+zip') {
  if (globalThis.AndroidBridge?.saveBinaryFile) {
    try {
      // Base64 encode in safe chunks for AndroidBridge
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < uint8Array.length; i += chunk) {
        bin += String.fromCharCode.apply(null, uint8Array.subarray(i, i + chunk));
      }
      globalThis.AndroidBridge.saveBinaryFile(filename, btoa(bin), mime);
      return;
    } catch { /* fall through */ }
  }
  const blob = new Blob([uint8Array], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// Gentle tactile feedback (native Android HapticFeedback or Web Vibration API)
export function hapticTap(style = 'light') {
  try {
    if (globalThis.AndroidBridge?.haptic) {
      globalThis.AndroidBridge.haptic(style);
      return;
    }
    if (navigator.vibrate) {
      navigator.vibrate(style === 'strong' ? 16 : 6);
    }
  } catch { /* ignore */ }
}

// Salted SHA-256 legacy verifier + PBKDF2-SHA256 random-salt PIN hashing & AES-256-GCM E2EE
function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function hashPinLegacy(pin, salt = 'mojian-mr001') {
  const input = `${salt}:${String(pin || '')}`;
  if (globalThis.crypto?.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `fb-${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}`;
}

// Returns "pbkdf2$<saltB64>$<hashB64>" using random 16-byte salt & 100k iterations
export async function hashPin(pin) {
  const text = String(pin || '');
  if (globalThis.crypto?.subtle && globalThis.crypto?.getRandomValues) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keyMat = await crypto.subtle.importKey('raw', new TextEncoder().encode(text), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMat, 256);
    return `pbkdf2$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(bits))}`;
  }
  return hashPinLegacy(text);
}

export async function verifyPin(pin, storedHash) {
  if (!storedHash) return false;
  if (storedHash.startsWith('pbkdf2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3 || !globalThis.crypto?.subtle) return false;
    const salt = base64ToBytes(parts[1]);
    const keyMat = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(pin || '')), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMat, 256);
    return bytesToBase64(new Uint8Array(bits)) === parts[2];
  }
  return (await hashPinLegacy(pin)) === storedHash;
}

// End-to-End Encryption (AES-256-GCM + PBKDF2) for WebDAV cloud sync & encrypted .mjenc archive
export async function encryptE2eePayload(plainText, passphrase) {
  if (!globalThis.crypto?.subtle) throw new Error('当前环境不支持 Web Crypto 加密');
  if (!passphrase || passphrase.length < 4) throw new Error('加密口令至少 4 位');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const keyMat = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMat, { name: 'AES-GCM', length: 256 }, false, ['encrypt']
  );
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, new TextEncoder().encode(plainText));
  return JSON.stringify({
    mojianE2EE: 1,
    format: 'mojian-e2ee-v1',
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256',
    iter: 100000,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipher)),
  });
}

export async function decryptE2eePayload(envelopeJson, passphrase) {
  const env = typeof envelopeJson === 'string' ? JSON.parse(envelopeJson) : envelopeJson;
  const isValidEnv = Boolean(env && (env.mojianE2EE || env.format === 'mojian-e2ee-v1') && env.salt && env.iv && env.ct);
  if (!isValidEnv) throw new Error('不是加密备份格式');
  const iter = Number(env.iter ?? 100000);
  if (!Number.isFinite(iter) || !Number.isInteger(iter) || iter < 10000 || iter > 1000000) {
    throw new Error('加密参数迭代次数异常，已拒绝解密');
  }
  if (!globalThis.crypto?.subtle) throw new Error('当前环境不支持 Web Crypto 解密');
  if (!passphrase) throw new Error('请填写加密口令以解密云端数据');
  const salt = base64ToBytes(env.salt);
  const iv = base64ToBytes(env.iv);
  const ct = base64ToBytes(env.ct);
  const keyMat = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    keyMat, { name: 'AES-GCM', length: 256 }, false, ['decrypt']
  );
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error('加密口令错误或云端数据已损坏');
  }
}

export function detectDeviceLabel() {
  const ua = (typeof navigator !== 'undefined' && navigator?.userAgent) ? navigator.userAgent : '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) {
    const m = ua.match(/Android[^;]*;\s*([^)]+)\)/i);
    if (m && m[1]) {
      return m[1].replace(/\s*Build\/.*$/i, '').trim().slice(0, 18) || '安卓手机';
    }
    return '安卓手机';
  }
  if (/Windows/i.test(ua)) return 'Windows 电脑';
  if (/Macintosh/i.test(ua)) return 'Mac 电脑';
  return '浏览器';
}

// IME-safe Enter check (supports Safari WebKit bug 165004 via keyCode 229)
export function isImeComposing(event) {
  return Boolean(event.isComposing || event.keyCode === 229);
}

export function formatBookAsTxt(book, volumes, entries, { indent = false } = {}) {
  const parts = [`${book.title || '未命名作品'}`];
  if (book.subtitle) parts.push(book.subtitle);
  parts.push('='.repeat(24), '');

  const chapterVols = volumes
    .filter((v) => v.bookId === book.id && !v.deletedAt && v.kind === 'chapter')
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  const appendEntry = (e) => {
    const body = indent ? beautifyNovelText(e.content, { indent: true, blankLineBetween: false, fixQuotes: false }) : (e.content || '');
    parts.push(e.title || '未命名章节', '', body, '', '');
  };

  for (const vol of chapterVols) {
    const list = entries
      .filter((e) => e.volumeId === vol.id && !e.deletedAt && e.kind === 'chapter')
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
    if (list.length === 0) continue;
    parts.push(`【${vol.title}】`, '');
    list.forEach(appendEntry);
  }

  // Also include orphan chapters
  const volIds = new Set(chapterVols.map((v) => v.id));
  const orphans = entries
    .filter((e) => e.bookId === book.id && !e.deletedAt && e.kind === 'chapter' && !volIds.has(e.volumeId))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  orphans.forEach(appendEntry);

  return parts.join('\n');
}

export function formatBookAsMarkdown(book, volumes, entries) {
  const parts = [`# ${book.title || '未命名作品'}`];
  if (book.subtitle) parts.push('', `> ${book.subtitle}`);
  parts.push('');

  const bookVols = volumes
    .filter((v) => v.bookId === book.id && !v.deletedAt && !v.purged)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const used = new Set();

  for (const vol of bookVols) {
    const list = entries
      .filter((e) => e.volumeId === vol.id && !e.deletedAt && !e.purged)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (!list.length) continue;
    parts.push(`## ${vol.title}`, '');
    for (const e of list) {
      used.add(e.id);
      parts.push(`### ${e.title || '无标题'}`, '', e.content || '', '');
    }
  }

  const unvolumed = entries
    .filter((e) => !used.has(e.id) && !e.deletedAt && !e.purged)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (unvolumed.length) {
    if (bookVols.length) parts.push('## 未分卷', '');
    for (const e of unvolumed) {
      parts.push(`### ${e.title || '无标题'}`, '', e.content || '', '');
    }
  }
  return parts.join('\n');
}
