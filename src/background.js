/**
 * 同步引擎
 * ================
 * 只管三件事：
 *   1. 站点规则打开/关闭时，注册或注销页面脚本、DNR 规则
 *   2. 采集（cookie + header）与施加（写回 cookie + 注入 header）
 *   3. 和通道交换快照，版本号单调仲裁
 *
 * 默认什么都不做：没建规则的站点，连 chrome.cookies 都不会去调。
 */

import {
  DEF_RULE,
  HEADER_CANDIDATES,
  HEADER_DENY,
  loadCfg,
  saveCfg,
  listRules,
  getRule,
  putRule,
  removeRule,
  getStat,
  putStat,
  addEvent,
  hashOrigin,
  ensureDeviceName,
  fingerprint,
  dedupeCookies,
  jwtIssuedAt,
} from './core.js';
import { channelOf, pullSnapshot, pushSnapshot, probeChannel } from './crypto.js';
import { initNative } from './native.js';

const log = (...a) => console.log('[CS]', ...a);

/* ============================================================
 * DNR：按 origin 注入 header
 * ========================================================== */

/**
 * 用 initiatorDomains 而不是 requestDomains：
 * 页面要同步的 API 往往在另一个域，按「谁发起的请求」匹配才抓得到。
 */
function dnrIdFor(origin, name) {
  let h = 2166136261;
  const s = `${origin}|${name}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 1900000000) + 1000;
}

async function clearDnrFor(origin) {
  const host = new URL(origin).hostname;
  const rules = await chrome.declarativeNetRequest.getDynamicRules().catch(() => []);
  const ids = rules
    .filter(
      (r) =>
        r.condition &&
        Array.isArray(r.condition.initiatorDomains) &&
        r.condition.initiatorDomains.includes(host)
    )
    .map((r) => r.id);
  if (ids.length) {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: ids }).catch(() => {});
  }
  return ids.length;
}

async function applyHeaders(origin, headers) {
  await clearDnrFor(origin);

  const host = new URL(origin).hostname;
  const entries = Object.entries(headers || {}).filter(
    ([k, v]) => v && !HEADER_DENY.includes(k.toLowerCase())
  );
  if (!entries.length) return 0;

  const rules = entries.map(([name, value]) => ({
    id: dnrIdFor(origin, name),
    priority: 100,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: name, operation: 'set', value: String(value) }],
    },
    condition: {
      initiatorDomains: [host],
      resourceTypes: ['xmlhttprequest', 'other'],
    },
  }));

  await chrome.declarativeNetRequest
    .updateDynamicRules({ addRules: rules })
    .catch((e) => log('DNR 写入失败', String(e)));
  return rules.length;
}

/* ============================================================
 * 页面脚本的注册 / 注销
 * ========================================================== */

async function registerScripts(origin) {
  const id = `cs-${await hashOrigin(origin)}`;
  const ids = [id, `${id}-b`];
  const exists = await chrome.scripting.getRegisteredContentScripts({ ids }).catch(() => []);
  if (exists.length === 2) return;

  const match = `${origin}/*`;
  try {
    await chrome.scripting.registerContentScripts([
      {
        id,
        matches: [match],
        js: ['src/main-hook.js'],
        runAt: 'document_start',
        world: 'MAIN',
        allFrames: false,
      },
      {
        id: `${id}-b`,
        matches: [match],
        js: ['src/bridge.js'],
        runAt: 'document_start',
        world: 'ISOLATED',
        allFrames: false,
      },
    ]);
    await addEvent(origin, '已注入页面脚本');
  } catch (e) {
    await addEvent(origin, `注入失败：${String(e).slice(0, 80)}`);
  }
}

async function unregisterScripts(origin) {
  const id = `cs-${await hashOrigin(origin)}`;
  await chrome.scripting
    .unregisterContentScripts({ ids: [id, `${id}-b`] })
    .catch(() => {});
}

/* ============================================================
 * 采集
 * ========================================================== */

async function collectCookies(origin, rule) {
  const host = new URL(origin).hostname;
  const all = await chrome.cookies.getAll({ domain: host }).catch(() => []);
  const named =
    Array.isArray(rule.cookieNames) && rule.cookieNames.length
      ? all.filter((c) => rule.cookieNames.includes(c.name))
      : all;

  const list = named.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    sameSite: c.sameSite || 'unspecified',
    expirationDate: c.expirationDate || undefined,
  }));

  // 同名多份时按规则取舍，默认原样保留
  return dedupeCookies(list, rule.cookieDedup);
}

async function collectHeaders(origin, rule, stat) {
  const allowed = new Set(
    (rule.headerNames || []).map((n) => n.toLowerCase()).filter((n) => !HEADER_DENY.includes(n))
  );
  if (!allowed.size) return {};
  const out = {};
  for (const [k, v] of Object.entries(stat.headers || {})) {
    if (allowed.has(k.toLowerCase()) && v) out[k] = v;
  }
  return out;
}

/** 只取规则里显式列出的 localStorage key，未配置时一个都不碰 */
function collectStorage(rule, stat) {
  const keys = Array.isArray(rule.storageKeys) ? rule.storageKeys : [];
  if (!keys.length) return {};
  const src = stat.storage || {};
  const out = {};
  for (const k of keys) {
    if (typeof src[k] === 'string' && src[k]) out[k] = src[k];
  }
  return out;
}

async function buildSnapshot(origin, rule, stat, cfg, device) {
  const cookies = rule.syncCookies ? await collectCookies(origin, rule) : [];
  const headers = rule.syncHeaders ? await collectHeaders(origin, rule, stat) : {};
  const storage = collectStorage(rule, stat);
  const ver = Math.max(Date.now(), Number(stat.remoteVer || 0) + 1, Number(stat.localVer || 0) + 1);
  // 快照带上规则本身：换设备后点一次「开始同步」就能把策略和凭证一起取回，
  // 不用再手工导入模板。规则里只有配置，没有密钥。
  return { v: 1, origin, device, ts: Date.now(), ver, cookies, headers, storage, rule: rule || null };
}

/* ============================================================
 * 探针：这份凭证到底还有没有效
 * ========================================================== */

/**
 * 很多站点鉴权失败也返回 HTTP 200，只包了一层 `{"code":10005}`。
 * 所以 healthCheck 允许配「响应体里哪个字段等于什么才算通过」。
 */
async function runHealthCheck(origin, rule, stat) {
  const hc = rule.healthCheck || {};
  if (!hc.url) return { verdict: 'skip' };

  const headerName =
    hc.headerName || (rule.headerNames || [])[0] || '';
  const headers = {};
  if (headerName && stat.headers && stat.headers[headerName]) {
    headers[headerName] = stat.headers[headerName];
  }

  try {
    const r = await fetch(hc.url, {
      headers,
      cache: 'no-store',
      credentials: 'include', // cookie 型鉴权也带得上
    });

    if (hc.jsonPath) {
      const j = await r.json().catch(() => null);
      const v = String(hc.jsonPath)
        .split('.')
        .reduce((o, k) => (o == null ? o : o[k]), j);
      const pass = hc.equals === null || hc.equals === undefined ? v != null : v === hc.equals;
      return { verdict: pass ? 'ok' : 'dead', value: v, http: r.status };
    }

    return { verdict: r.ok ? 'ok' : 'dead', http: r.status };
  } catch (e) {
    // 网络问题不等于凭证失效，不要因此清数据
    return { verdict: 'error', error: String(e).slice(0, 120) };
  }
}

/* ============================================================
 * 施加
 * ========================================================== */

/** 站点自己写 cookie 的时间：用户刚登录时旧请求的失败不能拿来判死。 */
const localCookieWrites = new Map();
let applyingCookies = 0;

chrome.cookies.onChanged.addListener((info) => {
  // 扩展自己写 cookie 不算用户操作
  if (applyingCookies > 0 || info.removed) return;
  const host = String(info.cookie.domain || '').replace(/^\./, '');
  if (host) localCookieWrites.set(host, Date.now());
});

/** 本机 cookie 是否比云端快照更新：JWT 比签发时间，普通 cookie 比过期时间。 */
function isNewerLocal(local, remote) {
  const localIssued = jwtIssuedAt(local.value);
  const remoteIssued = jwtIssuedAt(remote.value);
  if (localIssued && remoteIssued) return localIssued > remoteIssued;
  if (local.expirationDate && remote.expirationDate) {
    return local.expirationDate > remote.expirationDate + 1;
  }
  return false;
}

/**
 * 写入云端 cookie。
 * 覆盖策略（实测抖音踩过的坑）：
 *   - 本机从未同步过，或云端版本比本机记录新 → 远程优先，直接覆盖。
 *     否则站点自己生成的匿名 cookie（ttwid、csrf 之类）过期时间更晚，
 *     会被误判成「本机更新」，登录关键项反而写不进去，越同步越少。
 *   - 只有本机用户刚写入的 cookie（60 秒内）才保留本机值，避免顶掉刚登录的新会话。
 *   - force（「用云端覆盖」按钮）一律远程优先。
 */
const FRESH_WRITE_MS = 60000;

async function applyCookies(cookies, origin, opts = {}) {
  const { force = false, remoteVer = 0, localVer = 0 } = opts;
  const remoteWins = force || !localVer || remoteVer > localVer;
  let n = 0;
  applyingCookies += 1;
  try {
    for (const c of cookies || []) {
      const raw = String(c.domain || new URL(origin).hostname);
      const host = raw.replace(/^\./, '');
      const detail = {
        url: `https://${host}${c.path || '/'}`,
        name: c.name,
        value: c.value,
        path: c.path || '/',
        // 属性全部跟随云端原值：httpOnly 写错会让前端读不到或削弱安全
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        sameSite: c.sameSite || 'unspecified',
      };
      if (raw.startsWith('.')) detail.domain = raw;
      if (c.expirationDate) detail.expirationDate = c.expirationDate;
      try {
        const existing = await chrome.cookies.get({ url: detail.url, name: c.name });
        if (existing && existing.value !== c.value) {
          // 本机刚写入的凭证（用户刚登录）不顶掉，无论版本
          const fresh = Date.now() - (localCookieWrites.get(host) || 0) < FRESH_WRITE_MS;
          if (fresh) continue;
          // 版本相同才比新旧；云端版本领先时远程优先
          if (!remoteWins && isNewerLocal(existing, c)) continue;
        }
        if (await chrome.cookies.set(detail)) n += 1;
      } catch (e) {
        log('写 cookie 失败', c.name, String(e));
      }
    }
  } finally {
    applyingCookies -= 1;
  }
  return n;
}

/** 通知该 origin 下已打开的页面：换了凭证，去修内存里的值 */
async function broadcast(origin, headers) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: [`${origin}/*`] });
  } catch {
    return 0;
  }
  let n = 0;
  for (const t of tabs) {
    if (!t.id) continue;
    try {
      await chrome.tabs.sendMessage(t.id, { type: 'apply-headers', headers });
      n += 1;
    } catch {}
  }
  return n;
}

/**
 * 把云端 localStorage 写给页面脚本。
 * 必须由页面自己写：扩展的隔离世界和 background 都碰不到页面的 localStorage。
 * reload=true 让页面重新走一遍路由守卫，读到刚写进去的登录态。
 */
async function broadcastStorage(origin, storage, reload) {
  const keys = Object.keys(storage || {});
  if (!keys.length) return 0;
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: [`${origin}/*`] });
  } catch {
    return 0;
  }
  let n = 0;
  for (const t of tabs) {
    if (!t.id) continue;
    try {
      await chrome.tabs.sendMessage(t.id, { type: 'apply-storage', storage, reload: !!reload });
      n += 1;
    } catch {}
  }
  return n;
}

/* ============================================================
 * 同步
 * ========================================================== */

let busy = new Set();

async function doPush(origin) {
  const cfg = await loadCfg();
  const rule = await getRule(origin);
  if (!rule || !rule.enabled) return { skipped: 'not-enabled' };

  const stat = await getStat(origin);
  const device = await ensureDeviceName();
  const snap = await buildSnapshot(origin, rule, stat, cfg, device);

  // 空数据保护：一次失败的采集不能把云端的好数据冲掉
  if (
    !snap.cookies.length &&
    !Object.keys(snap.headers).length &&
    !Object.keys(snap.storage || {}).length
  ) {
    await putStat(origin, { lastResult: 'idle', lastError: '本地没有可同步的内容' });
    return { skipped: 'empty' };
  }

  const r = await pushSnapshot(cfg, origin, snap);
  await putStat(origin, {
    localVer: snap.ver,
    remoteVer: snap.ver,
    syncedAt: Date.now(),
    lastResult: 'ok',
    lastError: '',
    cookieCount: snap.cookies.length,
    headerCount: Object.keys(snap.headers).length,
    storageCount: Object.keys(snap.storage || {}).length,
  });
  const storageCount = Object.keys(snap.storage || {}).length;
  await addEvent(
    origin,
    `上传 ${snap.cookies.length} cookie / ${Object.keys(snap.headers).length} header${
      storageCount ? ` / ${storageCount} storage` : ''
    }`
  );
  return { ok: true, ver: snap.ver, r };
}

async function doPull(origin, { force = false, reload = false } = {}) {
  const cfg = await loadCfg();
  const rule = await getRule(origin);
  if (!rule || !rule.enabled) return { skipped: 'not-enabled' };

  const stat = await getStat(origin);
  const before = Number(stat.localVer || 0);
  const remote = await pullSnapshot(cfg, origin);
  if (!remote) return { skipped: 'empty-remote' };

  const rv = Number(remote.ver) || 0;
  if (!force && rv <= before) {
    // 版本没变一般直接返回。但本机可能在上次拉取时还不会写 localStorage
    // （旧版本只认显式 key），云端有 storage 而本机一条都没有，这里补一次。
    // 只补缺的 key，不覆盖已有值，避免和页面自己刷新的 token 打架。
    const missing = {};
    if (remote.storage && rule.autoDetectStorage !== false) {
      for (const [k, v] of Object.entries(remote.storage)) {
        if (typeof v === 'string' && v && !(stat.storage && stat.storage[k])) missing[k] = v;
      }
    }
    if (Object.keys(missing).length) {
      const n = await broadcastStorage(origin, missing, true);
      if (n) {
        await putStat(origin, {
          storage: { ...(stat.storage || {}), ...missing },
          storageCount: Object.keys({ ...(stat.storage || {}), ...missing }).length,
          syncedAt: Date.now(),
          lastResult: 'ok',
          lastError: '',
        });
        await addEvent(origin, `补写云端 localStorage：${Object.keys(missing).join(', ')}`);
        return { inSync: true, patched: n };
      }
    }
    await putStat(origin, { syncedAt: Date.now(), lastResult: 'ok', lastError: '' });
    return { inSync: true };
  }

  const nc = await applyCookies(remote.cookies, origin, {
    force,
    remoteVer: rv,
    localVer: before,
  });
  const nh = rule.syncHeaders ? await applyHeaders(origin, remote.headers) : 0;

  // localStorage 只能由页面脚本写；页面脚本收到后自己刷新一次
  let ns = 0;
  const configured = Array.isArray(rule.storageKeys) ? rule.storageKeys : [];
  const auto = rule.autoDetectStorage !== false;
  if (remote.storage && (configured.length || auto)) {
    const data = {};
    for (const [k, v] of Object.entries(remote.storage)) {
      if (typeof v !== 'string' || !v) continue;
      // 自动发现开着时云端带来的 key 全部采纳：对方上传前已按同一套启发式筛过，
      // 拉取方本机往往还没有登录态，靠它自己枚举是发现不了任何 key 的
      if (auto || configured.includes(k)) data[k] = v;
    }
    if (Object.keys(data).length) {
      ns = await broadcastStorage(origin, data, true);
      if (ns) {
        await putStat(origin, { storage: data, storageCount: Object.keys(data).length });
        // 补进规则，之后本机再上传时才会带上这些 key
        const merged = [...new Set([...configured, ...Object.keys(data)])];
        if (merged.length !== configured.length) await putRule(origin, { storageKeys: merged });
      }
    }
  }

  await putStat(origin, {
    localVer: rv,
    remoteVer: rv,
    remoteDevice: remote.device || '',
    syncedAt: Date.now(),
    lastResult: 'ok',
    lastError: '',
    cookieCount: nc,
    headerCount: nh,
  });
  await broadcast(origin, remote.headers || {});
  await addEvent(
    origin,
    `采纳云端 v${rv}（${nc} cookie / ${nh} header${ns ? ` / ${ns} 页 storage` : ''}${
      remote.device ? ` ← ${remote.device}` : ''
    }）`
  );

  // 有些站点的路由守卫只看 cookie 在不在，页面不刷新就不会重读。
  // 只有版本前进才自动刷新；只有用户手动「用云端覆盖」才强制刷一次。
  // 版本没变还自动刷新，页面会再次鉴权失败、再次触发自愈，来回刷个不停。
  if (rule.reloadAfterApply && (rv > before || reload)) {
    const tabs = await chrome.tabs.query({ url: [`${origin}/*`] }).catch(() => []);
    for (const t of tabs) {
      if (t.id) chrome.tabs.reload(t.id).catch(() => {});
    }
  }

  return { adopted: true, ver: rv, cookies: nc, headers: nh };
}

/* ============================================================
 * 自愈：页面报鉴权失败时
 * ========================================================== */

/**
 * 通用做法：不猜站点，直接听页面反馈。
 * 页面请求出现 401/403 或配置的业务错误码 → 去通道拉一次最新的。
 * 拉到更新就换，拉不到才认为凭证真的死了。
 */
async function clearLocalCredentials(origin, rule) {
  const host = new URL(origin).hostname;
  const all = await chrome.cookies.getAll({ domain: host }).catch(() => []);
  const names =
    Array.isArray(rule.cookieNames) && rule.cookieNames.length
      ? rule.cookieNames
      : [...new Set(all.map((c) => c.name))];

  let n = 0;
  for (const c of all) {
    if (!names.includes(c.name)) continue;
    const hostPart = String(c.domain || host).replace(/^\./, '');
    try {
      await chrome.cookies.remove({ url: `https://${hostPart}${c.path || '/'}`, name: c.name });
      n += 1;
    } catch {}
  }
  await clearDnrFor(origin);
  await putStat(origin, { headers: {}, cookieCount: 0, headerCount: 0 });
  return n;
}

/** 同一站点最近一次自动自愈的时间，防止凭证真失效时反复拉取和刷新。 */
const authFailAt = new Map();
const AUTH_FAIL_COOLDOWN = 30000;

async function onAuthFail(origin, detail) {
  const rule = await getRule(origin);
  if (!rule || !rule.enabled) return { ignored: 'not-enabled' };
  if (!rule.autoHeal) return { ignored: 'autoHeal-off' };

  // 用户刚在本机登录时，登录前发出的旧请求可能还在报失败。
  // 这一会儿拉云端、跑健康检查都会把刚拿到的会话判死甚至清掉。
  const host = new URL(origin).hostname;
  const now0 = Date.now();
  const freshLogin = [...localCookieWrites].some(
    ([h, t]) =>
      now0 - t < 20000 && (h === host || host.endsWith(`.${h}`) || h.endsWith(`.${host}`))
  );
  if (freshLogin) return { ignored: 'fresh-login' };

  // 页面每 5 秒就会报一次失败，但云端凭证通常不会这么快更新。
  // 30 秒内只处理一次，避免后台日志和通道请求被刷屏。
  const now = Date.now();
  if (now - (authFailAt.get(origin) || 0) < AUTH_FAIL_COOLDOWN) return { ignored: 'cooldown' };
  authFailAt.set(origin, now);

  const tag = detail.code || detail.status || '?';
  await addEvent(origin, `页面报鉴权失败（${tag}），去云端找新凭证`);

  const before = (await getStat(origin)).localVer;
  // 版本没前进时 doPull 不会刷新页面，所以这里直接 force 拉取是安全的。
  const r = await doPull(origin, { force: true }).catch((e) => ({ error: String(e) }));
  const after = (await getStat(origin)).localVer;

  if (after > before) {
    await putStat(origin, { lastResult: 'ok', lastError: '' });
    return { recovered: true, pulled: r };
  }

  // 云端也没有更新的 → 本机这份确实死了
  const hc = await runHealthCheck(origin, rule, await getStat(origin));
  await putStat(origin, { lastResult: 'dead', lastError: `鉴权失败 ${tag}` });

  let cleared = 0;
  if (rule.autoClearDead) {
    cleared = await clearLocalCredentials(origin, rule);
    await addEvent(origin, `凭证已失效，清掉 ${cleared} 条本地记录`);
  }
  return { recovered: false, cleared, health: hc };
}

/**
 * force 只表示「忽略版本检查、照样写一遍」，要显式传。
 * 定时轮询用的是普通 pull，否则每 15 秒都会重复采纳同一份云端数据。
 */
async function syncNow(origin, direction = 'both', force = false) {
  if (busy.has(origin)) return { busy: true };
  busy.add(origin);
  try {
    const out = {};
    if (direction === 'push' || direction === 'both') out.push = await doPush(origin);
    if (direction === 'pull' || direction === 'both') out.pull = await doPull(origin, { force, reload: force });
    return out;
  } catch (e) {
    await putStat(origin, { lastResult: 'error', lastError: String(e).slice(0, 200) });
    await addEvent(origin, `同步失败：${String(e).slice(0, 80)}`);
    return { error: String(e) };
  } finally {
    busy.delete(origin);
  }
}

/* ============================================================
 * 站点开关
 * ========================================================== */

async function enableSite(origin) {
  // 新设备第一次开这个站点：本地没有规则时先从云端取一次。
  // 云端快照带着规则，这样换设备只需要「装扩展 → 填通道口令 → 点开始同步」。
  if (!(await getRule(origin))) {
    const cfg = await loadCfg();
    let remote = null;
    try {
      remote = await pullSnapshot(cfg, origin);
    } catch (e) {
      // 通道没配、口令不一致都会走到这里；记下来，用户能在事件里看到原因
      await addEvent(origin, `云端配置读取失败：${String(e).slice(0, 80)}`);
    }
    if (remote && remote.rule) {
      await putRule(origin, { ...remote.rule, enabled: true });
      await addEvent(origin, '从云端导入站点规则');
    }
  }
  const rule = (await getRule(origin)) || (await putRule(origin, { enabled: true }));
  await putRule(origin, { enabled: true });
  await registerScripts(origin);
  await addEvent(origin, '开始同步');
  // 打开后立刻上传一次，让其他设备马上能用
  const r = await syncNow(origin, 'both');
  return { rule: await getRule(origin), result: r };
}

async function disableSite(origin) {
  await putRule(origin, { enabled: false });
  await unregisterScripts(origin);
  await clearDnrFor(origin);
  await addEvent(origin, '已停止同步');
  return { rule: await getRule(origin) };
}

/* ============================================================
 * 消息路由
 * ========================================================== */

async function siteInfo(origin) {
  const cfg = await loadCfg();
  const rule = await getRule(origin);
  const stat = await getStat(origin);
  return {
    origin,
    channel: channelOf(cfg),
    encrypt: cfg.encrypt,
    rule,
    stat: {
      ...stat,
      headers: Object.fromEntries(
        Object.entries(stat.headers || {}).map(([k, v]) => [k, fingerprint(v)])
      ),
      // localStorage 值同样只给指纹，UI 不需要明文
      storage: Object.fromEntries(
        Object.entries(stat.storage || {}).map(([k, v]) => [k, fingerprint(v)])
      ),
    },
    candidates: HEADER_CANDIDATES,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case 'site-info':
          sendResponse(await siteInfo(msg.origin));
          break;

        case 'site-enable':
          sendResponse(await enableSite(msg.origin));
          break;

        case 'site-disable':
          sendResponse(await disableSite(msg.origin));
          break;

        case 'rule-update':
          sendResponse({ rule: await putRule(msg.origin, msg.patch || {}) });
          break;

        case 'sync-now':
          sendResponse(await syncNow(msg.origin, msg.direction || 'both', !!msg.force));
          break;

        case 'rules-list':
          sendResponse(await listRules());
          break;

        case 'rule-delete': {
          await disableSite(msg.origin);
          await removeRule(msg.origin);
          sendResponse({ ok: true });
          break;
        }

        case 'test-channel': {
          const cfg = await loadCfg();
          const r = await probeChannel(cfg, msg.origin || 'https://example.com');
          sendResponse(r);
          break;
        }

        case 'auth-fail':
          sendResponse(
            await onAuthFail(msg.origin, { code: msg.code, status: msg.status, url: msg.url })
          );
          break;

        case 'clear-local': {
          const rule = (await getRule(msg.origin)) || DEF_RULE;
          const n = await clearLocalCredentials(msg.origin, rule);
          await addEvent(msg.origin, `手动清掉本地凭证 ${n} 条`);
          sendResponse({ ok: true, cleared: n });
          break;
        }

        case 'health-check': {
          const rule = await getRule(msg.origin);
          if (!rule) {
            sendResponse({ verdict: 'skip' });
            break;
          }
          const st = await getStat(msg.origin);
          sendResponse(await runHealthCheck(msg.origin, rule, st));
          break;
        }

        case 'cfg-changed':
          sendResponse({ ok: true });
          break;

        case 'open-options':
          chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          break;

        /* ---- 页面世界报上来的东西 ---- */

        case 'header-seen': {
          // 只有已启用的站点才收，未启用的站点什么都不记
          const origin = msg.origin;
          const rule = await getRule(origin);
          if (!rule || !rule.enabled) {
            sendResponse({ ignored: true });
            break;
          }
          const name = String(msg.name || '').toLowerCase();
          if (!name || HEADER_DENY.includes(name)) {
            sendResponse({ ignored: true });
            break;
          }

          const stat = await getStat(origin);
          const headers = { ...(stat.headers || {}) };
          // 值变了才写，避免每个请求都刷一次 storage
          if (headers[name] !== msg.value) {
            headers[name] = String(msg.value).slice(0, 8192);
            await putStat(origin, { headers });
            // 页面换了新值（典型：重新登录后拿到的 token），DNR 规则也要跟着换。
            // 否则网络层仍把云端旧 token 塞进请求，页面刚登录就被判过期。
            const watched = (rule.headerNames || []).map((x) => String(x).toLowerCase());
            if (rule.syncHeaders && watched.includes(name)) {
              await applyHeaders(origin, headers);
            }
          }

          // 自动发现：候选名单里的 header 直接进规则
          if (
            rule.autoDetectHeaders &&
            HEADER_CANDIDATES.includes(name) &&
            !(rule.headerNames || []).map((x) => x.toLowerCase()).includes(name)
          ) {
            const next = [...(rule.headerNames || []), name];
            await putRule(origin, { headerNames: next });
            await addEvent(origin, `发现新 header：${name}`);
          }
          sendResponse({ ok: true });
          break;
        }

        case 'suspend-headers': {
          // 登录页正在换会话，先撤掉 DNR 旧 token；登录成功后的下一次同步会恢复。
          const removed = await clearDnrFor(msg.origin);
          sendResponse({ ok: true, removed });
          break;
        }

        case 'headers-snapshot': {
          // 页面刷新前把内存里所有 header 一次性交出来
          const origin = msg.origin;
          const rule = await getRule(origin);
          if (!rule || !rule.enabled) {
            sendResponse({ ignored: true });
            break;
          }
          const stat = await getStat(origin);
          const merged = { ...(stat.headers || {}) };
          for (const [k, v] of Object.entries(msg.headers || {})) {
            const name = k.toLowerCase();
            if (HEADER_DENY.includes(name)) continue;
            if (v) merged[name] = String(v).slice(0, 8192);
          }
          await putStat(origin, { headers: merged });
          sendResponse({ ok: true, count: Object.keys(merged).length });
          break;
        }

        case 'storage-snapshot': {
          // 页面脚本把配置过的 key + 自动发现的登录相关项报上来
          const origin = msg.origin;
          const rule = await getRule(origin);
          if (!rule || !rule.enabled) {
            sendResponse({ ignored: true });
            break;
          }
          const configured = Array.isArray(rule.storageKeys) ? rule.storageKeys : [];
          const incoming =
            msg.storage && typeof msg.storage === 'object' ? msg.storage : {};
          const keys = new Set(configured);
          // 自动发现：像 autoDetectHeaders 一样，把新 key 纳入规则并记事件
          if (rule.autoDetectStorage !== false) {
            const discovered = Object.keys(incoming).filter((k) => !keys.has(k));
            if (discovered.length) {
              for (const k of discovered) keys.add(k);
              await putRule(origin, { storageKeys: [...keys] });
              await addEvent(origin, `自动发现 localStorage：${discovered.join(', ')}`);
            }
          }
          if (!keys.size) {
            sendResponse({ ignored: true });
            break;
          }
          const stat = await getStat(origin);
          const cur = { ...(stat.storage || {}) };
          let changed = false;
          for (const k of keys) {
            const v = incoming[k];
            // 值变了才写，避免每次上报都刷一次 storage
            if (typeof v === 'string' && v && cur[k] !== v) {
              cur[k] = v.slice(0, 64 * 1024);
              changed = true;
            }
          }
          if (changed) {
            await putStat(origin, {
              storage: cur,
              storageCount: Object.keys(cur).length,
            });
          }
          sendResponse({ ok: true, count: Object.keys(cur).length });
          break;
        }

        case 'watch-list': {
          // bridge 问「这个站点要盯哪些 header、按什么标准判失效」
          const rule = await getRule(msg.origin);
          if (!rule || !rule.enabled) {
            sendResponse({ names: [], autoDetect: false, enabled: false, storageKeys: [], autoDetectStorage: false });
            break;
          }
          sendResponse({
            enabled: true,
            names: rule.headerNames || [],
            autoDetect: !!rule.autoDetectHeaders,
            candidates: HEADER_CANDIDATES,
            deny: HEADER_DENY,
            failCodes: rule.authFailCodes || [],
            failStatus: rule.authFailStatus || [401, 403],
            storageKeys: rule.storageKeys || [],
            // 自动发现开关也下发，页面脚本据此决定要不要枚举 localStorage
            autoDetectStorage: rule.autoDetectStorage !== false,
          });
          break;
        }

        default:
          sendResponse({ ok: false, error: 'unknown-message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  })();
  return true;
});

/* ============================================================
 * 启动
 * ========================================================== */

async function boot() {
  await ensureDeviceName();

  // 把已启用的站点重新挂上（扩展更新/浏览器重启后动态脚本会丢）
  const rules = await listRules();
  for (const r of rules) {
    if (!r.enabled) continue;
    await registerScripts(r.origin);
    const stat = await getStat(r.origin);
    if (Object.keys(stat.headers || {}).length) {
      await applyHeaders(r.origin, stat.headers);
    }
  }

  try {
    await chrome.alarms.create('cs-tick', { periodInMinutes: 3 });
  } catch {}
  log('boot 完成，已启用站点', rules.filter((r) => r.enabled).length);
}

chrome.runtime.onInstalled.addListener(() => boot().catch((e) => log('boot 失败', String(e))));
chrome.runtime.onStartup.addListener(() => boot().catch((e) => log('boot 失败', String(e))));

chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name !== 'cs-tick') return;
  // 每 3 分钟给已启用的站点做一次「拉取」，让别的设备登录后能跟上来
  const rules = await listRules();
  for (const r of rules) {
    if (!r.enabled) continue;
    await doPull(r.origin).catch(() => {});
  }
});

boot().catch((e) => log('boot 失败', String(e)));

globalThis.__CS__ = {
  enableSite,
  disableSite,
  syncNow,
  doPush,
  doPull,
  collectCookies,
  applyCookies,
  applyHeaders,
  siteInfo,
};

// 连接本地 host（未安装时静默重试，不影响扩展本身工作）
initNative(globalThis.__CS__);
