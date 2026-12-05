/**
 * 考得尚登录同步 Hub —— Cloudflare Worker 版
 * ------------------------------------------------------------
 * 作用：给多台设备的浏览器扩展 / 油猴脚本提供一个「唯一可信 token 槽」。
 *      任何设备登录后把新 token 写进来，其余设备定时读取并替换本地登录态。
 *
 * 为什么需要服务端：浏览器的 local/sync 存储彼此隔离，油猴的 GM_setValue 也是
 * 每台设备各存一份，靠客户端自身无法互通。旧脚本只写了 GM_setValue，等于把
 * 备份存在本机，另一台设备永远读不到，所以「同步」这件事从来没有发生过。
 *
 * 部署：
 *   1) wrangler kv namespace create KD        -> 拿到 id
 *   2) 把 id 填进 wrangler.toml 的 kv_namespaces
 *   3) wrangler secret put SHARED_KEY         -> 自定义一个长随机串
 *   4) wrangler deploy                        -> 得到 https://xxx.workers.dev
 *   客户端（扩展设置页 / 油猴菜单）填这个地址 + 同一个 SHARED_KEY。
 *
 * 协议（都带 X-KD-Key 头）：
 *   GET  /slot/<name>        -> { token, user, ver, device, ts }
 *   POST /slot/<name>        -> 请求体 { token, user, ver, device }；仅当 ver 更大才写
 *   GET  /health             -> { ok: true }
 *
 * 版本号是唯一的写入仲裁依据：只有更大的 ver 才会覆盖。
 * 这样多台设备同时上报时不会互相踩，慢的那条会被拒绝并拿到当前值。
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'content-type,x-kd-key',
  'Access-Control-Max-Age': '86400',
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS },
  });

/** 取槽位名，只允许简单字符，避免把 KV key 玩坏 */
function slotOf(url) {
  const m = url.pathname.match(/^\/slot\/([A-Za-z0-9_-]{1,40})$/);
  return m ? m[1] : 'default';
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 预检：扩展的 fetch 带自定义头会先发 OPTIONS
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (url.pathname === '/health') {
      return json({ ok: true, ts: Date.now() });
    }

    // 鉴权：共享密钥。这里不是账号体系，只是防陌生人往你的槽里写垃圾。
    const key = request.headers.get('x-kd-key') || url.searchParams.get('k') || '';
    if (!env.SHARED_KEY || key !== env.SHARED_KEY) {
      return json({ error: 'bad-key' }, 401);
    }

    const kvKey = `kd:${slotOf(url)}`;

    if (request.method === 'GET') {
      const cur = (await env.KD.get(kvKey, 'json')) || null;
      return json(cur || { token: '', user: '', ver: 0, device: '', ts: 0 });
    }

    if (request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'bad-json' }, 400);
      }

      const token = String(body.token || '');
      if (token.length < 16) return json({ error: 'bad-token' }, 400);

      const incomingVer = Number(body.ver) || 0;
      const cur = (await env.KD.get(kvKey, 'json')) || { token: '', ver: 0 };

      // 单调版本：旧版本永远覆盖不了新版本，避免设备 A 的过期 token 回头把 B 冲掉
      if (incomingVer <= Number(cur.ver || 0)) {
        return json({ ok: false, reason: 'stale', current: cur });
      }

      const next = {
        token,
        user: String(body.user || '').slice(0, 20000), // 用户信息 JSON，超长直接截断
        ver: incomingVer,
        device: String(body.device || '').slice(0, 64),
        ts: Date.now(),
      };
      await env.KD.put(kvKey, JSON.stringify(next));
      return json({ ok: true, current: next });
    }

    return json({ error: 'method-not-allowed' }, 405);
  },
};
