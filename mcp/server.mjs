#!/usr/bin/env node
/**
 * cookiesync MCP server
 * ================
 * 零依赖，手写 JSON-RPC 2.0 over stdio（换行分隔，不是 Content-Length 分帧）。
 *
 * 它管的是「模板库」：一份可以直接导入扩展的站点规则集合。
 * 运行时的真实 cookie / header 在浏览器里，进程读不到，也不会去读。
 *
 * 模板文件：~/.cookiesync/templates.json
 *
 * 用法（Claude Code / Codex / DSH 的 MCP 配置里）：
 *   { "command": "node", "args": ["<绝对路径>/mcp/server.mjs"] }
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { createInterface } from 'node:readline';

// 允许用 COOKIESYNC_HOME 覆盖，测试和自定义部署都用得上
const HOME_DIR = process.env.COOKIESYNC_HOME || path.join(os.homedir(), '.cookiesync');
const FILE = path.join(HOME_DIR, 'templates.json');

/* ============================================================
 * 存储
 * ========================================================== */

function ensureDir() {
  if (!fs.existsSync(HOME_DIR)) fs.mkdirSync(HOME_DIR, { recursive: true });
}

function load() {
  ensureDir();
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object') return { version: 1, templates: {} };
    if (!j.templates) j.templates = {};
    return j;
  } catch {
    return { version: 1, templates: {} };
  }
}

function save(db) {
  ensureDir();
  // 先写临时文件再 rename，避免半截 JSON
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, FILE);
  return db;
}

/* ============================================================
 * 规则字段说明（同时用于校验和给 agent 看）
 * ========================================================== */

const FIELDS = {
  enabled: { type: 'boolean', def: false, desc: '同步总开关。模板里一般填 true，导入后立即生效' },
  syncCookies: { type: 'boolean', def: true, desc: '是否同步 cookie' },
  cookieNames: {
    type: 'string[]',
    def: [],
    desc: '要同步的 cookie 名。空数组表示该域名下全部。含 HttpOnly 的也能同步',
  },
  cookieDedup: {
    type: 'enum',
    values: ['none', 'jwt-newest'],
    def: 'none',
    desc: '同名 cookie 出现在多个 domain 上时怎么取舍。值是 JWT 且站点会同时留 .x.com / x.com 两份时用 jwt-newest',
  },
  syncHeaders: { type: 'boolean', def: true, desc: '是否同步请求头' },
  headerNames: {
    type: 'string[]',
    def: [],
    desc: '要捕获并注入的请求头名，全小写。常见：token / authorization / x-api-key',
  },
  autoDetectHeaders: {
    type: 'boolean',
    def: true,
    desc: '页面上出现候选名单里的 header 时自动加入 headerNames',
  },
  autoHeal: {
    type: 'boolean',
    def: true,
    desc: '页面报鉴权失败时自动去通道拉最新凭证',
  },
  authFailCodes: {
    type: 'number[]',
    def: [],
    desc: '响应体里代表鉴权失败的业务错误码，如 [10004, 10005]。很多站点失败也返回 HTTP 200，只能看这个',
  },
  authFailStatus: { type: 'number[]', def: [401, 403], desc: '视为鉴权失败的 HTTP 状态码' },
  healthCheck: {
    type: 'object',
    def: { url: '', headerName: '', jsonPath: '', equals: null },
    desc: '可选探针。url 用当前凭证打一次；jsonPath 指定响应体字段，equals 指定期望值。留空则不探活',
  },
  autoClearDead: {
    type: 'boolean',
    def: false,
    desc: '确认凭证已失效时自动清掉本机 cookie。有些站点登录页见到失效 cookie 就跳走，开着才进得去登录页',
  },
  reloadAfterApply: {
    type: 'boolean',
    def: false,
    desc: '应用云端凭证后自动刷新页面。SPA 把凭证读进内存，不刷新不生效时打开',
  },
  autoDetectStorage: {
    type: 'boolean',
    def: true,
    desc: '自动发现 localStorage 里的登录项：页面按 key 名（token/auth/session/login…）和值的形状（JWT）识别，发现后自动纳入同步，不需要逐个站点配 key',
  },
  storageKeys: {
    type: 'string[]',
    def: [],
    desc: '手工补充或指定 localStorage key（自动发现漏掉时用）。自动发现开着时，发现到的 key 也会追加到这里',
  },
};

const ALLOWED = new Set([
  'origin',
  'enabled',
  'syncCookies',
  'cookieNames',
  'cookieDedup',
  'syncHeaders',
  'headerNames',
  'autoDetectHeaders',
  'autoHeal',
  'authFailCodes',
  'authFailStatus',
  'healthCheck',
  'autoClearDead',
  'reloadAfterApply',
  'autoDetectStorage',
  'storageKeys',
]);

/* ============================================================
 * 校验
 * ========================================================== */

function validate(origin, rule) {
  const errors = [];
  const warnings = [];

  if (!origin || !/^https?:\/\/[^/]+$/.test(origin)) {
    errors.push(`origin 必须是单纯的协议+域名，比如 https://example.com，收到的是 ${JSON.stringify(origin)}`);
  }

  if (!rule || typeof rule !== 'object') {
    errors.push('rule 必须是对象');
    return { errors, warnings };
  }

  for (const k of Object.keys(rule)) {
    if (!ALLOWED.has(k)) warnings.push(`未知字段 ${k}，会被忽略`);
  }

  if (rule.cookieNames && !Array.isArray(rule.cookieNames)) {
    errors.push('cookieNames 必须是字符串数组');
  }
  if (rule.headerNames) {
    if (!Array.isArray(rule.headerNames)) {
      errors.push('headerNames 必须是字符串数组');
    } else {
      rule.headerNames.forEach((h, i) => {
        if (h !== String(h).toLowerCase()) {
          errors.push(`headerNames[${i}] 必须小写：${h}`);
        }
      });
    }
  }
  if (rule.cookieDedup && !['none', 'jwt-newest'].includes(rule.cookieDedup)) {
    errors.push(`cookieDedup 只能是 none 或 jwt-newest，收到 ${rule.cookieDedup}`);
  }
  if (rule.authFailCodes && !Array.isArray(rule.authFailCodes)) {
    errors.push('authFailCodes 必须是数字数组');
  }
  if (rule.storageKeys && !Array.isArray(rule.storageKeys)) {
    errors.push('storageKeys 必须是字符串数组');
  }
  if (rule.autoDetectStorage !== undefined && typeof rule.autoDetectStorage !== 'boolean') {
    errors.push('autoDetectStorage 必须是布尔值');
  }
  if (rule.healthCheck) {
    const hc = rule.healthCheck;
    if (hc.url && !/^https?:\/\//.test(hc.url)) {
      errors.push('healthCheck.url 必须以 http:// 或 https:// 开头');
    }
    if (hc.url && !hc.jsonPath && hc.equals !== null && hc.equals !== undefined) {
      warnings.push('healthCheck 设了 equals 却没设 jsonPath，equals 不会生效');
    }
    if (hc.headerName && hc.headerName !== String(hc.headerName).toLowerCase()) {
      errors.push('healthCheck.headerName 必须小写');
    }
  }

  // 常见的逻辑不一致
  if (rule.syncHeaders && (rule.headerNames || []).length === 0 && rule.autoDetectHeaders === false) {
    warnings.push('开了 header 同步但没指定名字、也关掉了自动发现，等于什么都没同步');
  }
  if (rule.autoClearDead && !rule.healthCheck?.url && (rule.authFailCodes || []).length === 0) {
    warnings.push('开了死凭证清理，但没有任何失效判据（探针或失败码），可能误删');
  }

  return { errors, warnings };
}

/* ============================================================
 * 本地桥（可选）
 * ==========================================================
 * host 由 Chrome 拉起，端口和令牌写在 ~/.cookiesync/host.json。
 * 没装 host 时这里全部静默降级为「未连接」，模板库功能照常可用。
 */

const INFO_FILE = path.join(HOME_DIR, 'host.json');

function readHostInfo() {
  try {
    const j = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8'));
    return j && j.port && j.token ? j : null;
  } catch {
    return null;
  }
}

/**
 * 一问一答，用完就断。每次调用最多几秒，
 * 比维护长连接省掉重连、超时和僵尸 socket 的一堆状态。
 */
function hostRequest(method, params = {}, timeoutMs = 30000) {
  const info = readHostInfo();
  if (!info) {
    return Promise.resolve({
      ok: false,
      error:
        '还没连上浏览器。先在 cookiesync 目录运行 `node mcp/install-host.mjs`，' +
        '再到 chrome://extensions 重新加载扩展，并确认浏览器开着。',
    });
  }

  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    let socket;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket && socket.destroy();
      } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish({ ok: false, error: '扩展响应超时' }), timeoutMs);

    socket = net.connect(info.port, '127.0.0.1');
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(JSON.stringify({ id: 1, token: info.token, method, params }) + '\n');
    });
    socket.on('data', (chunk) => {
      buf += chunk;
      const i = buf.indexOf('\n');
      if (i === -1) return;
      let msg;
      try {
        msg = JSON.parse(buf.slice(0, i));
      } catch {
        return finish({ ok: false, error: 'host 返回了无法解析的数据' });
      }
      if (msg.error) finish({ ok: false, error: String(msg.error) });
      else finish({ ok: true, result: msg.result });
    });
    socket.on('error', (e) => {
      // Chrome 退出时会直接杀 host 进程，来不及删 host.json，留下一个连不上的端口。
      // 这里顺手清掉，避免下次又读到同一个死地址。
      if (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET') {
        try {
          fs.unlinkSync(INFO_FILE);
        } catch {}
        return finish({
          ok: false,
          error: '浏览器里的扩展没在监听：打开浏览器并确认扩展已启用，再重试',
        });
      }
      finish({ ok: false, error: `连不上 host：${e.code || e.message}` });
    });
  });
}

/** 把运行状态翻译成人能看的结论，而不是让 Agent 自己猜 */
function analyze(status) {
  const findings = [];
  const push = (level, text) => findings.push({ level, text });

  if (!status.deviceName) push('warn', '还没有设备名，云端快照里认不出这台机器');
  if (status.channel === 'none') {
    push('error', '没有可用的同步通道：需要在扩展设置里填 WebDAV / 自建服务，或开启浏览器同步存储');
  }
  if (!status.rules.length) push('info', '还没有任何站点规则');

  for (const rule of status.rules) {
    const s = status.stats[rule.origin] || {};
    if (!rule.enabled) {
      push('info', `${rule.origin} 规则存在但未启用`);
      continue;
    }
    if (s.lastResult === 'error') push('error', `${rule.origin} 最近一次同步报错：${s.lastError || '未知'}`);
    if (s.lastResult === 'dead') push('error', `${rule.origin} 凭证已失效，需要在任意设备重新登录一次`);
    if (rule.syncHeaders && !(rule.headerNames || []).length && !rule.autoDetectHeaders) {
      push('warn', `${rule.origin} 开了 header 同步，但没选 header 也没开自动发现，等于没同步 header`);
    }
    if (!s.syncedAt) push('warn', `${rule.origin} 还没有成功同步过`);
    else if (Date.now() - s.syncedAt > 7 * 864e5) {
      push('info', `${rule.origin} 已 ${Math.round((Date.now() - s.syncedAt) / 864e5)} 天没同步`);
    }
    if (!s.cookieCount && !s.headerCount) {
      push('warn', `${rule.origin} 本机还没采集到任何凭证，先打开站点登录一次`);
    }
  }

  return findings;
}

/* ============================================================
 * 工具
 * ========================================================== */

const now = () => new Date().toISOString();

const tools = [
  {
    name: 'schema',
    description:
      '列出规则支持的所有字段、取值和默认值。给某个站点写规则前先调这个，避免凭印象编字段名。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_templates',
    description: '列出模板库里所有站点，返回 origin、标签、备注和精简规则摘要。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_template',
    description: '读取某个站点的完整模板（含完整 rule）。',
    inputSchema: {
      type: 'object',
      properties: { origin: { type: 'string', description: '如 https://example.com' } },
      required: ['origin'],
    },
  },
  {
    name: 'save_template',
    description:
      '新增或覆盖一个站点的模板。会自动补全默认值、校验字段，返回校验问题。校验有 error 时不会写入。',
    inputSchema: {
      type: 'object',
      properties: {
        origin: { type: 'string' },
        rule: { type: 'object', description: '站点规则，字段见 schema' },
        label: { type: 'string', description: '给用户看的短名，如「考得尚」' },
        note: { type: 'string', description: '这条规则为什么这么配，一句话' },
      },
      required: ['origin', 'rule'],
    },
  },
  {
    name: 'delete_template',
    description: '删除某个站点的模板。',
    inputSchema: {
      type: 'object',
      properties: { origin: { type: 'string' } },
      required: ['origin'],
    },
  },
  {
    name: 'validate_rule',
    description: '只校验不写入。写完规则想先确认一下时用。',
    inputSchema: {
      type: 'object',
      properties: { origin: { type: 'string' }, rule: { type: 'object' } },
      required: ['origin', 'rule'],
    },
  },
  {
    name: 'suggest',
    description:
      '给出某站点的推荐配置。内置站点返回精调过的规则，其它站点返回通用起步模板（全量 cookie + 自动发现 header）。',
    inputSchema: {
      type: 'object',
      properties: { origin: { type: 'string' } },
      required: ['origin'],
    },
  },
  {
    name: 'export_json',
    description:
      '导出为扩展可直接导入的 JSON 字符串。用户拿到后粘进扩展设置页的「导入模板」即可。',
    inputSchema: {
      type: 'object',
      properties: {
        origins: {
          type: 'array',
          items: { type: 'string' },
          description: '只导出这些站点；留空导出全部',
        },
      },
    },
  },
  {
    name: 'import_json',
    description:
      '从扩展导出的 JSON 导回来（比如用户从浏览器下载了规则文件，把内容传进来）。已存在的同 origin 会被覆盖。',
    inputSchema: {
      type: 'object',
      properties: { json: { type: 'string' } },
      required: ['json'],
    },
  },
  {
    name: 'runtime_status',
    description:
      '直连浏览器里的扩展，读实时运行状态：设备名、通道、每个站点的规则和最近一次同步结果（版本号、成功与否、采集到的 cookie/header 数量、最近事件）。需要先运行 install-host.mjs 并重载扩展。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'apply_template',
    description:
      '把规则直接写进浏览器里的扩展并启用，不用再导出 JSON 手工粘贴。不传 rule 时按顺序取：已存模板 → 内置推荐 → 通用起步模板。',
    inputSchema: {
      type: 'object',
      properties: {
        origin: { type: 'string', description: '如 https://example.com' },
        rule: { type: 'object', description: '可选，不传就用模板库/内置推荐' },
        enable: {
          type: 'boolean',
          description: '是否立即启用并同步一次，默认 true',
        },
      },
      required: ['origin'],
    },
  },
  {
    name: 'sync_now',
    description: '让扩展立刻对某个站点执行一次同步，返回结果和最新状态。',
    inputSchema: {
      type: 'object',
      properties: {
        origin: { type: 'string' },
        direction: {
          type: 'string',
          enum: ['both', 'push', 'pull'],
          description: 'both=上传并拉取（默认），push=只上传本机，pull=只拉取云端',
        },
      },
      required: ['origin'],
    },
  },
  {
    name: 'diagnose',
    description:
      '读取扩展实时状态并给出结论：通道是否配置、规则是否启用、凭证失效、header 配置空转、长时间没同步等。配置有疑问时先跑这个。',
    inputSchema: {
      type: 'object',
      properties: { origin: { type: 'string', description: '只看某个站点；留空看全部' } },
    },
  },
];

/* ============================================================
 * 工具实现
 * ========================================================== */

const BUILTIN = {
  'https://kaodes.com': {
    label: '考得尚',
    note:
      'JWT 同时出现在 .kaodes.com 和 kaodes.com 上且值不同，必须取最新签发的那份；登录页见到失效 cookie 会跳首页，所以开自动清理',
    rule: {
      enabled: true,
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
  'https://cheaprouter.cc': {
    label: 'CheapRouter',
    note:
      '登录态全在 localStorage，API 用 Authorization 头鉴权。两个都要同步：只注入 header 的话新设备页面照样跳登录页。localStorage 默认自动发现，这里列出的 key 只是保底',
    rule: {
      enabled: true,
      syncCookies: false,
      cookieNames: [],
      syncHeaders: true,
      headerNames: ['authorization'],
      autoDetectHeaders: true,
      authFailStatus: [401, 403],
      autoHeal: true,
      reloadAfterApply: true,
      autoDetectStorage: true,
      storageKeys: ['auth_token', 'auth_user', 'refresh_token', 'token_expires_at'],
    },
  },
};

function genericTemplate() {
  return {
    enabled: true,
    syncCookies: true,
    cookieNames: [],
    cookieDedup: 'none',
    syncHeaders: true,
    headerNames: [],
    autoDetectHeaders: true,
    autoHeal: true,
    authFailCodes: [],
    authFailStatus: [401, 403],
    healthCheck: { url: '', headerName: '', jsonPath: '', equals: null },
    autoClearDead: false,
    reloadAfterApply: false,
    autoDetectStorage: true,
    storageKeys: [],
  };
}

function withDefaults(rule) {
  const out = { ...genericTemplate() };
  for (const [k, v] of Object.entries(rule || {})) {
    if (ALLOWED.has(k)) out[k] = v;
  }
  out.enabled = true; // 模板的语义就是「导进去就用」
  return out;
}

function summarize(rule) {
  const parts = [];
  if (rule.syncCookies) {
    parts.push(`cookie: ${rule.cookieNames?.length ? rule.cookieNames.join(',') : '全部'}`);
  }
  if (rule.syncHeaders) {
    parts.push(`header: ${rule.headerNames?.length ? rule.headerNames.join(',') : '自动发现'}`);
  }
  if (rule.cookieDedup === 'jwt-newest') parts.push('多份 cookie 取最新 JWT');
  if (rule.storageKeys?.length) parts.push(`localStorage: ${rule.storageKeys.join(',')}`);
  else if (rule.autoDetectStorage !== false) parts.push('localStorage: 自动发现');
  if (rule.healthCheck?.url) parts.push('有探针');
  if (rule.autoClearDead) parts.push('自动清死凭证');
  return parts.join(' · ');
}

async function handle(name, args) {
  const db = load();

  switch (name) {
    case 'schema':
      return {
        fields: FIELDS,
        notes: [
          'origin 只填协议 + 域名，不带路径和查询',
          'headerNames 一律小写',
          'cookieNames 留空表示该域名下全部 cookie',
          '鉴权失败码优先看响应体（authFailCodes），很多站点失败也返回 HTTP 200',
          '模板导入扩展后会立即启用，所以 enabled 会被强制设为 true',
        ],
      };

    case 'list_templates': {
      const items = Object.entries(db.templates).map(([origin, t]) => ({
        origin,
        label: t.label || '',
        note: t.note || '',
        summary: summarize(t.rule || {}),
        updatedAt: t.updatedAt || '',
      }));
      return { count: items.length, templates: items, file: FILE };
    }

    case 'get_template': {
      const t = db.templates[args.origin];
      if (!t) return { found: false, origin: args.origin, hint: '模板库里没有，可以调 suggest 生成一个' };
      return { found: true, origin: args.origin, ...t };
    }

    case 'save_template': {
      const rule = withDefaults(args.rule || {});
      const { errors, warnings } = validate(args.origin, rule);
      if (errors.length) {
        return { saved: false, errors, warnings };
      }
      db.templates[args.origin] = {
        label: args.label || db.templates[args.origin]?.label || '',
        note: args.note || db.templates[args.origin]?.note || '',
        rule,
        updatedAt: now(),
      };
      save(db);
      return {
        saved: true,
        origin: args.origin,
        summary: summarize(rule),
        warnings,
        file: FILE,
        next: '让用户在扩展设置页点「从模板库导入」，或调 export_json 拿字符串直接粘进去',
      };
    }

    case 'delete_template': {
      if (!db.templates[args.origin]) return { deleted: false, reason: '不存在' };
      delete db.templates[args.origin];
      save(db);
      return { deleted: true, origin: args.origin };
    }

    case 'validate_rule': {
      const rule = withDefaults(args.rule || {});
      return validate(args.origin, rule);
    }

    case 'suggest': {
      const hit = BUILTIN[args.origin];
      if (hit) {
        return { builtin: true, origin: args.origin, label: hit.label, note: hit.note, rule: hit.rule };
      }
      return {
        builtin: false,
        origin: args.origin,
        rule: genericTemplate(),
        note:
          '通用起步模板：全量 cookie + 自动发现 header。对多数站点够用。' +
          '如果这个站点是 header 鉴权（Authorization / token），打开页面登录一次后调 list 看扩展捕获到哪些，再填 headerNames。',
      };
    }

    case 'export_json': {
      const pick = Array.isArray(args.origins) && args.origins.length
        ? args.origins
        : Object.keys(db.templates);
      const out = {
        version: 1,
        exportedAt: now(),
        templates: pick
          .filter((o) => db.templates[o])
          .map((o) => ({ origin: o, ...db.templates[o] })),
      };
      return { count: out.templates.length, json: JSON.stringify(out, null, 2) };
    }

    case 'import_json': {
      let parsed;
      try {
        parsed = JSON.parse(args.json);
      } catch (e) {
        return { imported: 0, error: `不是合法 JSON：${String(e)}` };
      }
      // 兼容扩展导出的两种形状：{templates:[{origin,...}]} 或 {rules:{origin:rule}}
      const list = [];
      if (Array.isArray(parsed.templates)) {
        for (const t of parsed.templates) {
          if (t && t.origin) list.push({ origin: t.origin, label: t.label, note: t.note, rule: t.rule || {} });
        }
      } else if (parsed.rules && typeof parsed.rules === 'object') {
        for (const [origin, rule] of Object.entries(parsed.rules)) list.push({ origin, rule });
      }
      if (!list.length) return { imported: 0, error: '没找到 templates 或 rules 字段' };

      let n = 0;
      const problems = [];
      for (const item of list) {
        const rule = withDefaults(item.rule);
        const v = validate(item.origin, rule);
        if (v.errors.length) {
          problems.push({ origin: item.origin, errors: v.errors });
          continue;
        }
        db.templates[item.origin] = {
          label: item.label || '',
          note: item.note || '',
          rule,
          updatedAt: now(),
        };
        n += 1;
      }
      save(db);
      return { imported: n, skipped: problems.length, problems };
    }

    /* ---- 直连扩展 ---- */

    case 'runtime_status': {
      const r = await hostRequest('status.get');
      if (!r.ok) return { connected: false, error: r.error };
      const s = r.result;
      return {
        connected: true,
        deviceName: s.deviceName,
        channel: s.channel,
        encrypt: s.encrypt,
        sites: s.rules.map((rule) => {
          const st = s.stats[rule.origin] || {};
          return {
            origin: rule.origin,
            enabled: !!rule.enabled,
            summary: summarize(rule),
            localVer: st.localVer,
            remoteVer: st.remoteVer,
            remoteDevice: st.remoteDevice,
            lastResult: st.lastResult,
            lastError: st.lastError || '',
            syncedAt: st.syncedAt ? new Date(st.syncedAt).toISOString() : '',
            cookieCount: st.cookieCount,
            headerCount: st.headerCount,
            storageCount: st.storageCount,
            headers: st.headers || {},
            storage: st.storage || {},
            events: (st.events || []).slice(0, 5),
          };
        }),
      };
    }

    case 'apply_template': {
      const origin = String(args.origin || '').trim();
      if (!/^https?:\/\/[^/]+$/.test(origin)) {
        return { applied: false, errors: ['origin 必须是 http(s)://host 形式'] };
      }
      let base = args.rule;
      let source = 'inline';
      if (!base) {
        const t = db.templates[origin];
        if (t) {
          base = t.rule;
          source = 'template';
        } else if (BUILTIN[origin]) {
          base = BUILTIN[origin].rule;
          source = 'builtin';
        } else {
          base = genericTemplate();
          source = 'generic';
        }
      }
      const full = withDefaults(base);
      // withDefaults 会把 enabled 强制为 true（模板的语义是「导进去就用」），
      // 但这里显式关掉时规则也不该点亮，否则下次浏览器启动会被 boot() 自动挂上
      const enable = args.enable !== false;
      if (!enable) full.enabled = false;
      const v = validate(origin, full);
      if (v.errors.length) return { applied: false, source, errors: v.errors, warnings: v.warnings };

      const r = await hostRequest('rule.apply', { origin, rule: full, enable }, 50000);
      if (!r.ok) return { applied: false, source, error: r.error, warnings: v.warnings };
      return {
        applied: true,
        source,
        origin,
        enabled: enable,
        warnings: v.warnings,
        rule: r.result.rule,
        stat: r.result.stat,
      };
    }

    case 'sync_now': {
      const origin = String(args.origin || '').trim();
      if (!origin) return { ok: false, error: '需要 origin' };
      const r = await hostRequest(
        'sync.now',
        { origin, direction: args.direction || 'both' },
        50000
      );
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, result: r.result.result, stat: r.result.stat };
    }

    case 'diagnose': {
      const r = await hostRequest('status.get');
      if (!r.ok) return { connected: false, error: r.error };
      let status = r.result;
      if (args.origin) {
        const origin = String(args.origin);
        status = {
          ...status,
          rules: status.rules.filter((x) => x.origin === origin),
          stats: { [origin]: status.stats[origin] || {} },
        };
      }
      const findings = analyze(status);
      return {
        connected: true,
        summary: findings.length
          ? `${findings.filter((f) => f.level === 'error').length} 个错误、` +
            `${findings.filter((f) => f.level === 'warn').length} 个警告`
          : '没发现明显问题',
        findings,
      };
    }

    default:
      throw new Error(`未知工具：${name}`);
  }
}

/* ============================================================
 * JSON-RPC over stdio
 * ========================================================== */

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

let busy = 0; // 正在执行的工具数，stdin 关闭后据此等待收尾

const rl = createInterface({ input: process.stdin });

rl.on('line', async (line) => {
  const text = line.trim();
  if (!text) return;

  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    replyError(null, -32700, 'Parse error');
    return;
  }

  const { id, method, params } = msg;

  // 通知不带 id，不需要回
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case 'initialize':
        reply(id, {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'cookiesync', version: '0.0.3' },
        });
        break;

      case 'ping':
        reply(id, {});
        break;

      case 'tools/list':
        reply(id, { tools });
        break;

      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments || {};
        busy += 1; // stdin 关闭时等这些跑完再退出，别把正在执行的工具切断
        try {
          const result = await handle(name, args);
          reply(id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          });
        } catch (e) {
          reply(id, {
            content: [{ type: 'text', text: `工具执行失败:${String(e)}` }],
            isError: true,
          });
        } finally {
          busy -= 1;
        }
        break;
      }

      default:
        replyError(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    replyError(id, -32603, String(e));
  }
});

process.stdin.on('end', async () => {
  // 一次性调用（把请求 pipe 进来）时 stdin 会立刻关闭；等工具收尾，别丢结果
  const started = Date.now();
  while (busy > 0 && Date.now() - started < 60000) {
    await new Promise((r) => setTimeout(r, 25));
  }
  process.exit(0);
});
