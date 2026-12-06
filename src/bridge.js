/**
 * 隔离世界桥接（world: ISOLATED）
 * ================
 * 只做转发，不含任何站点逻辑：
 *   页面世界 → 这里 → background
 *   background → 这里 → 页面世界
 *
 * 动态注册的 content script 只在「用户点过开始同步」的 origin 上注入，
 * 没启用的站点根本不会执行到这里。
 */
(() => {
  'use strict';
  if (window.__csBridge) return;
  window.__csBridge = true;

  const P = '__CS__';
  const origin = location.origin;

  // 调试标记：页面世界能读，用来确认注入和规则下发是否正常
  try {
    document.documentElement.setAttribute('data-cs-bridge', '1');
  } catch (_) {}

  const toMain = (type, data) => {
    try {
      window.postMessage(Object.assign({ [P]: 1, from: 'cs-bridge', type }, data || {}), '*');
    } catch (_) {}
  };

  const call = async (type, extra) => {
    try {
      return await chrome.runtime.sendMessage(Object.assign({ type }, extra || {}));
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  };

  let watchLoaded = false;
  let enabled = false;
  let storageKeys = [];

  /**
   * 读规则里配置的 localStorage key 报给 background。
   * 只读显式配置过的 key；没配的站点一个都不碰。
   */
  async function readStorageAndReport() {
    if (!storageKeys.length) return;
    const out = {};
    for (const k of storageKeys) {
      try {
        const v = localStorage.getItem(k);
        if (v) out[k] = v;
      } catch (_) {}
    }
    if (Object.keys(out).length) await call('storage-snapshot', { origin, storage: out });
  }

  async function loadWatch() {
    const r = await call('watch-list', { origin });
    if (r && !r.error) {
      watchLoaded = true;
      enabled = !!(r.names && r.names.length) || !!r.autoDetect || r.enabled === true;
      storageKeys = Array.isArray(r.storageKeys) ? r.storageKeys : [];
      try {
        document.documentElement.setAttribute('data-cs-keys', storageKeys.join(','));
      } catch (_) {}
      toMain('watch', {
        names: r.names || [],
        candidates: r.candidates || [],
        autoDetect: !!r.autoDetect,
        deny: r.deny || [],
        // 页面世界拿不到规则，鉴权失败的判定标准也从这里下发
        failCodes: r.failCodes || [],
        failStatus: r.failStatus || [401, 403],
      });
      // 登录页正在建立新会话：先把 DNR 旧 token 撤掉，避免登录接口返回的新 token
      // 被网络层覆盖成云端旧值，页面立刻判定「登录已过期」。
      // 登录成功页面跳转后，下一次同步会自动用新凭证恢复注入。
      if (/^\/login(\/|$)/i.test(location.pathname)) {
        await call('suspend-headers', { origin });
      }
      readStorageAndReport();
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[P] !== 1 || d.from !== 'cs-main') return;

    if (d.type === 'seen' && d.name) {
      call('header-seen', { origin, name: d.name, value: d.value });
    } else if (d.type === 'snapshot' && d.headers) {
      call('headers-snapshot', { origin, headers: d.headers });
    } else if (d.type === 'auth-fail') {
      // 页面自己发现鉴权挂了，转给后台去云端找新凭证
      call('auth-fail', { origin, code: d.code, status: d.status, url: d.url });
    } else if (d.type === 'ready') {
      loadWatch();
    }
  });

  // 扩展叫我们应用云端 header 时，转进页面世界
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'apply-headers') {
      toMain('apply-headers', { headers: msg.headers || {} });
    }
    // 云端 localStorage 只能由页面自己写：写进去后刷新，页面重走路由守卫
    if (msg && msg.type === 'apply-storage' && msg.storage) {
      let wrote = false;
      for (const [k, v] of Object.entries(msg.storage)) {
        if (!storageKeys.includes(k)) continue;
        try {
          if (localStorage.getItem(k) !== v) {
            localStorage.setItem(k, v);
            wrote = true;
          }
        } catch (_) {}
      }
      if (wrote && msg.reload) setTimeout(() => location.reload(), 50);
    }
  });

  // 首次进入时问一次名单；页面世界已经 ready 过就主动补发一次
  loadWatch().then(() => {
    if (watchLoaded) {
      setTimeout(() => toMain('flush', {}), 1500);
    }
  });

  /**
   * 已启用的页面上每 15 秒拉一次。
   * 比 background 的 3 分钟 alarm 快得多——用户切到另一台设备登录后，
   * 这边打开着的页面能在一刻钟内自己跟上来。
   * 没启用的站点 enabled=false，这段等于空转。
   */
  setInterval(() => {
    if (!enabled) return;
    readStorageAndReport();
    call('sync-now', { origin, direction: 'pull' });
  }, 15000);
})();
