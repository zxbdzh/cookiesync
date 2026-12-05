/**
 * 加解密 + 同步通道
 * ================
 * 同步内容里是完整凭证（含 Authorization），落到网盘前必须加密。
 * 口令只存在本地，不上传；同一 origin 在所有设备用同一个 salt，所以能互相解开。
 */

import { hashOrigin } from './core.js';

/* ============ base64 ============ */

function bytesToB64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64ToBytes(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ============ AES-GCM ============ */

async function deriveKey(passphrase, origin) {
  const base = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      // salt 绑定 origin：同一个口令在不同站点派生出不同密钥
      salt: new TextEncoder().encode('cookiesync:v1:' + origin),
      iterations: 200000,
      hash: 'SHA-256',
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptJson(obj, passphrase, origin) {
  const key = await deriveKey(passphrase, origin);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(JSON.stringify(obj))
  );
  return { v: 1, enc: 'AES-GCM', iv: bytesToB64(iv), data: bytesToB64(new Uint8Array(data)) };
}

export async function decryptJson(blob, passphrase, origin) {
  const key = await deriveKey(passphrase, origin);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(blob.iv) },
    key,
    b64ToBytes(blob.data)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

/** 判断读回来的是密文还是明文快照 */
export function isEncryptedBlob(x) {
  return !!(x && x.enc === 'AES-GCM' && typeof x.iv === 'string' && typeof x.data === 'string');
}

/* ============ 通道选择 ============ */

export function channelOf(cfg) {
  if (String(cfg.hubUrl || '').trim()) return 'hub';
  if (String(cfg.webdavUrl || '').trim()) return 'webdav';
  if (cfg.useSyncStorage) return 'sync';
  return 'off';
}

const hubBase = (cfg) => String(cfg.hubUrl || '').replace(/\/+$/, '');
const davBase = (cfg) => String(cfg.webdavUrl || '').replace(/\/+$/, '');

function basicAuth(user, pass) {
  const bytes = new TextEncoder().encode(`${user || ''}:${pass || ''}`);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

/* ============ 读 ============ */

async function readRaw(cfg, origin) {
  const ch = channelOf(cfg);
  const key = await hashOrigin(origin);

  if (ch === 'hub') {
    const r = await fetch(`${hubBase(cfg)}/slot/${key}`, {
      headers: { 'x-kd-key': cfg.hubKey || '' },
      cache: 'no-store',
    });
    if (!r.ok) throw new Error(`Hub 返回 ${r.status}`);
    const j = await r.json();
    return j && Object.keys(j).length ? j : null;
  }

  if (ch === 'webdav') {
    const url = `${davBase(cfg)}/${key}.json`;
    const r = await fetch(url, {
      headers: { authorization: basicAuth(cfg.webdavUser, cfg.webdavPass), 'cache-control': 'no-cache' },
      cache: 'no-store',
    });
    if (r.status === 404) return null;
    if (r.status === 401 || r.status === 403) throw new Error('WebDAV 认证失败（坚果云要用应用密码）');
    if (!r.ok) throw new Error(`WebDAV 读取失败 ${r.status}`);
    const etag = r.headers.get('etag') || '';
    const j = await r.json().catch(() => null);
    return j ? { ...j, __etag: etag } : null;
  }

  if (ch === 'sync') {
    const key2 = `cs_${key}`;
    const o = await chrome.storage.sync.get(key2);
    return o[key2] || null;
  }

  return null;
}

/* ============ 写 ============ */

async function writeRaw(cfg, origin, body) {
  const ch = channelOf(cfg);
  const key = await hashOrigin(origin);

  if (ch === 'hub') {
    const r = await fetch(`${hubBase(cfg)}/slot/${key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kd-key': cfg.hubKey || '' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`Hub 返回 ${r.status}`);
    return await r.json();
  }

  if (ch === 'webdav') {
    const url = `${davBase(cfg)}/${key}.json`;
    const headers = {
      authorization: basicAuth(cfg.webdavUser, cfg.webdavPass),
      'content-type': 'application/json; charset=utf-8',
    };
    // 有 ETag 就带上做乐观锁，服务器不支持时不影响
    const prev = body && body.__etag;
    delete body.__etag;
    if (prev) headers['if-match'] = prev;

    const r = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
    if (r.status === 412) throw new Error('云端刚被别的设备改写，稍后重试');
    if (r.status === 401 || r.status === 403) throw new Error('WebDAV 认证失败（坚果云要用应用密码）');
    if (r.status === 409) throw new Error('WebDAV 目录不存在，先在网盘里建好');
    if (!r.ok && r.status !== 201 && r.status !== 204 && r.status !== 200) {
      throw new Error(`WebDAV 写入失败 ${r.status}`);
    }
    return { ok: true };
  }

  if (ch === 'sync') {
    const key2 = `cs_${key}`;
    const size = JSON.stringify(body).length;
    // chrome.storage.sync 单项上限 8KB
    if (size > 7500) throw new Error(`数据 ${size} 字节，超过 Chrome 同步存储的 8KB 限制，请改用 WebDAV`);
    await chrome.storage.sync.set({ [key2]: body });
    return { ok: true };
  }

  throw new Error('还没有配置同步通道');
}

/* ============ 对外：带加解密的一层 ============ */

export async function pullSnapshot(cfg, origin) {
  const raw = await readRaw(cfg, origin);
  if (!raw) return null;

  if (isEncryptedBlob(raw)) {
    if (!cfg.passphrase) throw new Error('云端数据已加密，请先在设置里填同步口令');
    const snap = await decryptJson(raw, cfg.passphrase, origin);
    return { ...snap, __etag: raw.__etag };
  }
  return raw; // 明文，或旧版本留下的
}

export async function pushSnapshot(cfg, origin, snapshot) {
  if (cfg.encrypt) {
    if (!cfg.passphrase) throw new Error('还没设置同步口令，无法加密上传');
    const blob = await encryptJson(snapshot, cfg.passphrase, origin);
    return await writeRaw(cfg, origin, blob);
  }
  return await writeRaw(cfg, origin, snapshot);
}

/** 只探活，不解析内容 */
export async function probeChannel(cfg, origin) {
  const ch = channelOf(cfg);
  if (ch === 'off') return { ok: false, channel: ch, error: '没有配置通道' };
  try {
    const raw = await readRaw(cfg, origin);
    return { ok: true, channel: ch, hasData: !!raw, encrypted: isEncryptedBlob(raw) };
  } catch (e) {
    return { ok: false, channel: ch, error: String(e) };
  }
}
