/**
 * 页面主世界钩子（world: MAIN）
 * ================
 * 通用版：不认识任何具体站点，只按 bridge 下发的名单干活。
 *
 *   - 看一下页面发请求时用了哪些 header，在名单里的就把「名 + 值」报上去
 *   - 扩展把云端值下发下来后，页面再发同名 header 时就地替换
 *
 * 名单为空时这个脚本什么都不做，连 header 都不记。
 */
(() => {
  'use strict';
  if (window.__csHook) return;
  window.__csHook = true;

  const P = '__CS__';

  // 与 core.js 的 HEADER_DENY 保持一致；content script 不能 import，只能复制一份
  const DENY = [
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

  let watch = new Set();
  let candidates = [];
  let autoDetect = false;
  let deny = new Set(DENY);
  let current = {}; // 云端下发、用来替换页面旧值的 header
  const captured = {};

  const post = (type, data) => {
    try {
      window.postMessage(Object.assign({ [P]: 1, from: 'cs-main', type }, data || {}), '*');
    } catch (_) {}
  };

  const interesting = (n) =>
    !!n && !deny.has(n) && (watch.has(n) || (autoDetect && candidates.includes(n)));

  const report = (n, v) => {
    if (!interesting(n) || v === undefined || v === null || v === '') return;
    const s = String(v);
    if (captured[n] === s) return;
    captured[n] = s;
    post('seen', { name: n, value: s });
  };

  // 登录页正在建立新会话：页面值优先，扩展自己也不注入旧 token。
  // 否则登录接口返回的新 token 会被云端旧值顶掉，页面立刻判定「登录已过期」。
  const isLoginPage = () => /^\/login(\/|$)/i.test(location.pathname);

  /* ---------- 响应侧：把鉴权失败报上去 ---------- */

  let failCodes = [];
  let failStatus = [401, 403];
  let lastFailAt = 0;

  /** 同一类失败 5 秒内只报一次，避免一个页面几十个请求同时 401 把扩展淹了 */
  const reportFail = (detail) => {
    const now = Date.now();
    if (now - lastFailAt < 5000) return;
    lastFailAt = now;
    post('auth-fail', detail);
  };

  const inspectBody = (text) => {
    if (!text || text.length > 20000) return;
    if (!failCodes.length) return;
    // 粗筛，避免每个响应都 JSON.parse
    let hit = false;
    for (const c of failCodes) {
      if (text.indexOf(String(c)) !== -1) {
        hit = true;
        break;
      }
    }
    if (!hit) return;
    try {
      const j = JSON.parse(text);
      if (j && failCodes.includes(Number(j.code))) {
        reportFail({ code: Number(j.code) });
      }
    } catch (_) {}
  };

  /* ---------- XHR ---------- */

  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const proto = XHR.prototype;
    const origSet = proto.setRequestHeader;
    const origSend = proto.send;

    proto.setRequestHeader = function (name, value) {
      try {
        const n = String(name).toLowerCase();
        if (interesting(n)) {
          const v = String(value);
          if (isLoginPage()) {
            // 登录页只上报，不用云端旧值替换页面自己的新 token
            report(n, v);
          } else if (watch.has(n) && current[n] && v !== current[n]) {
            // 页面自己换了新值（典型：重新登录后拿到的 token）就以页面为准。
            // 继续用云端旧值覆盖，会让刚登录成功的请求立刻被判过期。
            if (captured[n] !== v) {
              captured[n] = v;
              current[n] = v;
              post('seen', { name: n, value: v });
            } else {
              return origSet.call(this, name, current[n]);
            }
          } else {
            report(n, v);
          }
        }
      } catch (_) {}
      return origSet.apply(this, arguments);
    };

    proto.send = function () {
      const self = this;
      if (!self.__csBound) {
        self.__csBound = 1;
        self.addEventListener('load', () => {
          try {
            if (failStatus.includes(self.status)) {
              reportFail({ status: self.status, url: self.__csUrl || '' });
              return;
            }
            const readable = self.responseType === '' || self.responseType === 'text';
            if (readable) inspectBody(self.responseText);
          } catch (_) {}
        });
      }
      return origSend.apply(this, arguments);
    };

    const origOpen = proto.open;
    proto.open = function (m, url) {
      try {
        this.__csUrl = String(url || '');
      } catch (_) {}
      return origOpen.apply(this, arguments);
    };
  }

  /* ---------- fetch ---------- */

  const origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = function (input, init) {
      const opt = init ? { ...init } : init;
      try {
        const h = new Headers(
          (init && init.headers) ||
            (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
        );
        let changed = false;
        for (const [k, v] of h.entries()) {
          const n = String(k).toLowerCase();
          if (!interested(n)) continue;
          if (isLoginPage()) {
            // 同 XHR：登录页放行页面值
            report(n, v);
            continue;
          }
          if (watch.has(n) && current[n] && v !== current[n]) {
            // 同 XHR：页面已经换了新值就让页面赢，别拿云端旧值盖回去。
            if (captured[n] !== v) {
              captured[n] = v;
              current[n] = v;
              post('seen', { name: n, value: v });
            } else {
              h.set(k, current[n]);
              changed = true;
            }
          } else {
            report(n, v);
          }
        }
        if (changed) {
          if (typeof Request !== 'undefined' && input instanceof Request) {
            input = new Request(input, { headers: h });
          } else {
            opt.headers = h;
          }
        }
      } catch (_) {}

      const p = origFetch(input, opt);
      try {
        p.then((res) => {
          if (failStatus.includes(res.status)) {
            reportFail({ status: res.status });
            return;
          }
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('json')) {
            res
              .clone()
              .text()
              .then(inspectBody)
              .catch(() => {});
          }
        }).catch(() => {});
      } catch (_) {}
      return p;
    };
  }

  /* ---------- 接收 bridge 的指令 ---------- */

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[P] !== 1 || d.from !== 'cs-bridge') return;

    if (d.type === 'watch') {
      watch = new Set((d.names || []).map((x) => String(x).toLowerCase()));
      candidates = (d.candidates || []).map((x) => String(x).toLowerCase());
      autoDetect = !!d.autoDetect;
      deny = new Set((d.deny || DENY).map((x) => String(x).toLowerCase()));
      failCodes = (d.failCodes || []).map(Number).filter((x) => !Number.isNaN(x));
      failStatus = (d.failStatus || [401, 403]).map(Number).filter((x) => !Number.isNaN(x));
    }

    if (d.type === 'apply-headers' && d.headers) {
      for (const [k, v] of Object.entries(d.headers)) {
        const n = k.toLowerCase();
        if (deny.has(n)) continue;
        current[n] = String(v);
      }
    }

    if (d.type === 'flush') {
      post('snapshot', { headers: captured });
    }
  });

  // 页面要走了，把这一趟抓到的全部交出去
  window.addEventListener('pagehide', () => post('snapshot', { headers: captured }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') post('snapshot', { headers: captured });
  });

  post('ready', { href: location.href });
})();
