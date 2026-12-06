/**
 * 常量与存储层
 * ================
 * 三块数据分开存，都在 chrome.storage.local：
 *   cfg    —— 全局配置（通道、口令、设备名）
 *   rules  —— 每个 origin 一条 SiteRule
 *   stats  —— 每个 origin 的运行时状态（版本、指纹、最近一次采集结果）
 */

export const DEF_CFG = {
  // 通道
  webdavUrl: '',
  webdavUser: '',
  webdavPass: '',
  hubUrl: '',
  hubKey: '',
  useSyncStorage: true,
  // 加密
  encrypt: true,
  passphrase: '',
  // 身份
  deviceName: '',
};

export const DEF_RULE = {
  origin: '',
  enabled: false, // 总闸，默认关
  syncCookies: true,
  cookieNames: [], // 空 = 该 origin 下全部
  /**
   * 同名 cookie 出现在多个 domain 上时的取舍。
   * 实测有些站点会同时留下 `.example.com` 和 `example.com` 两份、值还不一样，
   * 而浏览器发请求时按「path 长、创建时间早」排序，前端很可能先读到旧的那份。
   *   none      —— 原样保留多份
   *   jwt-newest—— 值是 JWT 时按 iat 取最新签发的那份（考得尚就是这种）
   */
  cookieDedup: 'none',
  syncHeaders: true,
  headerNames: [],
  autoDetectHeaders: true,

  /** 页面出现鉴权失败时，自动从通道拉一次最新凭证 */
  autoHeal: true,
  /** 响应体里的业务错误码，命中就当作鉴权失败 */
  authFailCodes: [],
  /** HTTP 状态码，命中就当作鉴权失败 */
  authFailStatus: [401, 403],

  /**
   * 可选探针：用当前凭证打一个接口，判断它到底还有没有效。
   * 不解 JSON 路径的通用做法只能看 HTTP 状态码，但很多站点鉴权失败也返回 200，
   * 所以这里允许指定「响应体里哪个字段等于什么值才算通过」。
   */
  healthCheck: {
    url: '',
    headerName: '', // 用哪个 header 承载凭证；留空则自动取第一个已选 header
    jsonPath: '',
    equals: null,
  },

  /** 确认本机凭证已死时，自动清掉它（否则有些站点会卡在登录页跳不进去） */
  autoClearDead: false,
  /** 应用云端凭证后自动刷新页面 */
  reloadAfterApply: false,

  /**
   * SPA 把登录态存在 localStorage 时，自动发现要同步的 key。
   * 页面脚本枚举 localStorage，按 key 名（token/auth/session/user/login）
   * 或值形如 JWT 自动识别登录相关项，不需要人工挖每个站点的 key。
   * 只对已启用的站点生效；关掉后只同步 storageKeys 里显式列出的项。
   */
  autoDetectStorage: true,
  /** 手工补充的 key（自动发现漏掉时用） */
  storageKeys: [],

  createdAt: 0,
  updatedAt: 0,
  lastSyncAt: 0,
  lastResult: 'idle', // idle | ok | dead | error
  lastError: '',
};

/** 常见鉴权 header。页面上出现过就自动进候选，但要不要同步仍由用户勾 */
export const HEADER_CANDIDATES = [
  'authorization',
  'token',
  'x-token',
  'x-auth-token',
  'x-access-token',
  'x-api-key',
  'apikey',
  'api-key',
  'x-csrf-token',
  'x-xsrf-token',
  'x-session-id',
  'x-session-token',
  'x-user-token',
  'usertoken',
  'sessionid',
  'sid',
];

/**
 * 永久排除的 header。
 * 有两类：一是会导致请求异常（host/content-length），
 * 二是同步了也没意义还平白泄漏（user-agent/referer/accept 这类）。
 */
export const HEADER_DENY = [
  'cookie',
  'host',
  'connection',
  'content-length',
  'content-type',
  'user-agent',
  'referer',
  'origin',
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'pragma',
  'if-none-match',
  'if-modified-since',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-ch-ua',
];

/* ============ 基础存取 ============ */

const clone = (v) => JSON.parse(JSON.stringify(v ?? null));

export async function loadCfg() {
  const { cfg } = await chrome.storage.local.get('cfg');
  return { ...DEF_CFG, ...(cfg || {}) };
}

export async function saveCfg(patch) {
  const cur = await loadCfg();
  const next = { ...cur, ...patch };
  await chrome.storage.local.set({ cfg: next });
  return next;
}

async function allRules() {
  const { rules } = await chrome.storage.local.get('rules');
  return rules || {};
}

export async function listRules() {
  const map = await allRules();
  return Object.values(map).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function getRule(origin) {
  const map = await allRules();
  if (!map[origin]) return null;
  return { ...DEF_RULE, ...map[origin] };
}

/** 建或改一条规则 */
export async function putRule(origin, patch) {
  const map = await allRules();
  const prev = { ...DEF_RULE, ...(map[origin] || {}), origin };
  const next = { ...prev, ...patch, origin, updatedAt: Date.now() };
  if (!next.createdAt) next.createdAt = next.updatedAt;
  map[origin] = next;
  await chrome.storage.local.set({ rules: map });
  return next;
}

export async function removeRule(origin) {
  const map = await allRules();
  delete map[origin];
  await chrome.storage.local.set({ rules: map });
}

/* ============ 运行时状态 ============ */

export const DEF_STAT = {
  origin: '',
  localVer: 0,
  remoteVer: 0,
  remoteDevice: '',
  syncedAt: 0,
  lastResult: 'idle',
  lastError: '',
  // 本机捕获到的 header 值，注入和上传都用它
  headers: {},
  cookieCount: 0,
  headerCount: 0,
  events: [],
};

async function allStats() {
  const { stats } = await chrome.storage.local.get('stats');
  return stats || {};
}

export async function getStat(origin) {
  const map = await allStats();
  return { ...DEF_STAT, ...(map[origin] || {}), origin };
}

export async function putStat(origin, patch) {
  const map = await allStats();
  const next = { ...DEF_STAT, ...(map[origin] || {}), ...patch, origin };
  if (next.events && next.events.length > 20) next.events = next.events.slice(0, 20);
  map[origin] = next;
  await chrome.storage.local.set({ stats: map });
  return next;
}

export async function addEvent(origin, text) {
  const st = await getStat(origin);
  const events = [{ t: Date.now(), text }, ...(st.events || [])].slice(0, 20);
  await putStat(origin, { events });
}

/* ============ 工具 ============ */

/** origin 的稳定短哈希，用作通道里的文件名 */
export async function hashOrigin(origin) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('origin:' + origin));
  return [...new Uint8Array(buf)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

/**
 * 内置预设。
 * 通用版不针对任何站点写死逻辑，但「同一个站点该怎么配」是可以沉淀的：
 * 这里只是把一堆选项预先填好，选中后仍然完全按普通规则跑。
 */
export const PRESETS = {
  'https://kaodes.com': {
    label: '考得尚',
    note: 'JWT 会同时出现在 .kaodes.com 和 kaodes.com 上，取最新签发的那份；登录页见到失效 cookie 会跳走，所以允许自动清理',
    rule: {
      cookieNames: ['token', 'user'],
      cookieDedup: 'jwt-newest',
      headerNames: ['token', 'platform'],
      autoDetectHeaders: true,
      authFailCodes: [10004, 10005],
      authFailStatus: [401, 403],
      healthCheck: {
        url: 'https://beegoapi.beeeeego.com/mobile/question/aiTeacherQuestionType?courseId=03709',
        headerName: 'token',
        jsonPath: 'code',
        equals: 200,
      },
      autoClearDead: true,
      reloadAfterApply: true,
      autoHeal: true,
    },
  },
};

export function presetFor(origin) {
  return PRESETS[origin] || null;
}

/** 凭证只显示指纹，日志和界面里不出现完整值 */
export function fingerprint(v) {
  const s = String(v || '');
  if (!s) return '';
  if (s.length <= 12) return '***';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/** base64url → 字符串（JWT 解析用） */
export function b64urlDecode(s) {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(b64 + pad);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** 取 JWT 的签发时间（秒）；不是 JWT 返回 0 */
export function jwtIssuedAt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return 0;
  try {
    const payload = JSON.parse(b64urlDecode(parts[1]));
    return Number(payload.iat) || 0;
  } catch {
    return 0;
  }
}

/**
 * 同名 cookie 去重。
 * 只在同 name 出现多条时动手；多条里优先保留 JWT 签发时间最新的那条，
 * 全都不是 JWT 时保留第一条（原样，交给浏览器决定）。
 */
export function dedupeCookies(cookies, strategy = 'none') {
  if (strategy !== 'jwt-newest') return cookies;

  const byName = new Map();
  for (const c of cookies) {
    const prev = byName.get(c.name);
    if (!prev) {
      byName.set(c.name, c);
      continue;
    }
    const a = jwtIssuedAt(c.value);
    const b = jwtIssuedAt(prev.value);
    if (a > b) byName.set(c.name, c);
  }
  return [...byName.values()];
}

export async function ensureDeviceName() {
  const cfg = await loadCfg();
  if (cfg.deviceName) return cfg.deviceName;
  const rid =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 6)
      : Math.random().toString(36).slice(2, 8);
  const name = `dev-${rid}`;
  await saveCfg({ deviceName: name });
  return name;
}
