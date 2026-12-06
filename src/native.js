/**
 * 本地桥（Native Messaging）
 * ================
 * Agent（MCP）→ host 进程 → 这里。让助手能直接读扩展的运行状态、写规则、
 * 触发同步，不用再手工导出 JSON 粘回扩展。
 *
 * host 由 Chrome 按 native messaging 拉起，扩展重载或浏览器退出时会断开；
 * MV3 的 service worker 也会被回收，所以这里不保存任何跨会话状态，
 * 断开后定时重连，service worker 再次启动时 boot() 会重新调用 initNative()。
 */

import {
  loadCfg,
  listRules,
  getRule,
  putRule,
  removeRule,
  getStat,
  fingerprint,
} from './core.js';

const HOST_NAME = 'com.cookiesync.host';
const RETRY_MS = 15000;

/** 允许 Agent 改的规则字段。运行时字段（版本、结果、时间戳）一律不接受。 */
const APPLY_FIELDS = [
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
];

let port = null;
let retryTimer = null;
let api = null;

/** background 末尾调用，注入需要它自身状态的函数（syncNow 等） */
export function initNative(runtime) {
  api = runtime;
  connect();
}

function connect() {
  if (port || !api) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch {
    port = null;
    scheduleRetry();
    return;
  }

  port.onMessage.addListener(handle);
  port.onDisconnect.addListener(() => {
    // 必须读一次 lastError，否则未安装 host 时控制台会刷 unchecked runtime.lastError
    void chrome.runtime.lastError;
    port = null;
    scheduleRetry();
  });

  port.postMessage({ type: 'hello', version: chrome.runtime.getManifest().version });
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, RETRY_MS);
}

async function handle(msg) {
  const id = msg && msg.id;
  if (!id) return; // hello 之类的无 id 消息不需要回应

  try {
    const result = await route(msg.method, msg.params || {});
    port && port.postMessage({ id, result });
  } catch (e) {
    port && port.postMessage({ id, error: String((e && e.message) || e) });
  }
}

async function route(method, p) {
  switch (method) {
    case 'ping':
      return { ok: true, version: chrome.runtime.getManifest().version };

    case 'status.get': {
      const cfg = await loadCfg();
      const rules = await listRules();
      const stats = {};
      for (const r of rules) {
        const st = await getStat(r.origin);
        stats[r.origin] = {
          localVer: st.localVer,
          remoteVer: st.remoteVer,
          remoteDevice: st.remoteDevice,
          syncedAt: st.syncedAt,
          lastResult: st.lastResult,
          lastError: st.lastError,
          cookieCount: st.cookieCount,
          headerCount: st.headerCount,
          storageCount: st.storageCount,
          // 状态里带着真实凭证，给 Agent 看的只能是指纹
          headers: Object.fromEntries(
            Object.entries(st.headers || {}).map(([k, v]) => [k, fingerprint(v)])
          ),
          storage: Object.fromEntries(
            Object.entries(st.storage || {}).map(([k, v]) => [k, fingerprint(v)])
          ),
          events: (st.events || []).slice(0, 10),
        };
      }
      return {
        deviceName: cfg.deviceName,
        channel: cfg.webdavUrl ? 'webdav' : cfg.hubUrl ? 'hub' : cfg.useSyncStorage ? 'sync' : 'none',
        encrypt: !!cfg.encrypt,
        rules,
        stats,
      };
    }

    case 'rule.apply': {
      const origin = String(p.origin || '');
      if (!/^https?:\/\/[^/]+$/.test(origin)) throw new Error('origin 必须是 http(s)://host 形式');
      const patch = {};
      for (const k of APPLY_FIELDS) {
        if (p.rule && Object.prototype.hasOwnProperty.call(p.rule, k)) patch[k] = p.rule[k];
      }
      const rule = await putRule(origin, patch);
      if (p.enable) await api.enableSite(origin);
      return { rule, stat: await getStat(origin) };
    }

    case 'rule.remove': {
      const origin = String(p.origin || '');
      if (await getRule(origin)) {
        await api.disableSite(origin);
        await removeRule(origin);
      }
      return { ok: true };
    }

    case 'sync.now': {
      const origin = String(p.origin || '');
      if (!(await getRule(origin))) throw new Error('该站点还没有规则');
      const direction = ['push', 'pull', 'both'].includes(p.direction) ? p.direction : 'both';
      const out = await api.syncNow(origin, direction, !!p.force);
      return { result: out, stat: await getStat(origin) };
    }

    default:
      throw new Error(`unknown method: ${method}`);
  }
}
