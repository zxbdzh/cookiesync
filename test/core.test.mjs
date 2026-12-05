/**
 * 通用版自测
 * ================
 * 覆盖：加解密往返、错误口令/错误 origin 拒绝、通道选择、
 *      WebDAV 往返、版本仲裁、规则 CRUD、origin 哈希稳定性。
 *
 * 跑法：node test/core.test.mjs
 */

import assert from 'node:assert';

let pass = 0;
let fail = 0;

async function ok(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name} — ${e.message}`);
  }
}

/* ============ 假 chrome ============ */

const ls = {};
const sy = {};

globalThis.chrome = {
  storage: {
    local: {
      async get(k) {
        if (typeof k === 'string') return { [k]: ls[k] };
        return JSON.parse(JSON.stringify(ls));
      },
      async set(o) {
        Object.assign(ls, JSON.parse(JSON.stringify(o)));
      },
    },
    sync: {
      async get(k) {
        return { [k]: sy[k] };
      },
      async set(o) {
        Object.assign(sy, JSON.parse(JSON.stringify(o)));
      },
    },
    onChanged: { addListener() {} },
  },
  cookies: {
    async getAll() {
      return [];
    },
    async set() {
      return true;
    },
    async remove() {
      return true;
    },
  },
  action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
  declarativeNetRequest: {
    async getDynamicRules() {
      return [];
    },
    async updateDynamicRules() {},
  },
  scripting: {
    async getRegisteredContentScripts() {
      return [];
    },
    async registerContentScripts() {},
    async unregisterContentScripts() {},
  },
  tabs: { async query() { return []; }, async sendMessage() {} },
  alarms: { async create() {}, onAlarm: { addListener() {} } },
  runtime: {
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    async openOptionsPage() {},
  },
};

/* ============ 假 WebDAV ============ */

const davStore = new Map();
let etagSeq = 0;

globalThis.fetch = async (url, init = {}) => {
  const key = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const empty = { get: () => null };

  if (method === 'PUT') {
    const etag = `"e${++etagSeq}"`;
    davStore.set(key, { body: init.body, etag });
    return { ok: true, status: 204, headers: { get: () => null } };
  }
  if (method === 'POST') {
    const body = JSON.parse(init.body || '{}');
    const cur = davStore.get(key);
    if (cur) {
      const prev = JSON.parse(cur.body);
      if (Number(body.ver) <= Number(prev.ver)) {
        return { ok: true, status: 200, headers: empty, async json() { return { ok: false, reason: 'stale', current: prev }; } };
      }
    }
    davStore.set(key, { body: init.body, etag: `"e${++etagSeq}"` });
    return { ok: true, status: 200, headers: empty, async json() { return { ok: true }; } };
  }

  const hit = davStore.get(key);
  if (!hit) return { ok: false, status: 404, headers: empty, async json() { return null; } };
  return {
    ok: true,
    status: 200,
    headers: { get: (h) => (String(h).toLowerCase() === 'etag' ? hit.etag : null) },
    async json() { return JSON.parse(hit.body); },
  };
};

/* ============ 开跑 ============ */

const core = await import('../src/core.js');
const crypt = await import('../src/crypto.js');

// 造一个结构真实的 JWT，只有 iat 不同
const fakeJwt = (offsetSec) => {
  const iat = Math.floor(Date.now() / 1000) + offsetSec;
  const h = Buffer.from('{"typ":"JWT","alg":"HS256"}').toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub: '1', iat, exp: iat + 604800 })).toString('base64url');
  return `${h}.${p}.SIG`;
};

const DAV = {
  webdavUrl: 'https://dav.test/cs',
  webdavUser: 'u',
  webdavPass: 'p',
  hubUrl: '',
  hubKey: '',
  useSyncStorage: false,
  encrypt: true,
  passphrase: 'my-secret-pass',
  deviceName: 'dev-test',
};

console.log('\n[1] 加解密');
await ok('同口令同 origin 能解回原样', async () => {
  const obj = { v: 1, origin: 'https://a.com', cookies: [{ name: 'token', value: 'abc' }], headers: { token: 'xyz' } };
  const blob = await crypt.encryptJson(obj, 'pw', 'https://a.com');
  const back = await crypt.decryptJson(blob, 'pw', 'https://a.com');
  assert.deepEqual(back, obj);
});

await ok('密文里看不到明文', async () => {
  const blob = await crypt.encryptJson({ token: 'SUPER_SECRET_VALUE' }, 'pw', 'https://a.com');
  const raw = JSON.stringify(blob);
  assert.ok(!raw.includes('SUPER_SECRET_VALUE'), '明文泄漏了');
  assert.ok(blob.enc === 'AES-GCM' && blob.iv && blob.data, '格式不对');
});

await ok('口令错了解不开', async () => {
  const blob = await crypt.encryptJson({ a: 1 }, 'pw', 'https://a.com');
  await assert.rejects(() => crypt.decryptJson(blob, 'wrong', 'https://a.com'));
});

await ok('origin 不同解不开（盐绑定站点）', async () => {
  const blob = await crypt.encryptJson({ a: 1 }, 'pw', 'https://a.com');
  await assert.rejects(() => crypt.decryptJson(blob, 'pw', 'https://b.com'));
});

await ok('isEncryptedBlob 能区分密文和明文快照', () => {
  assert.equal(crypt.isEncryptedBlob({ enc: 'AES-GCM', iv: 'x', data: 'y' }), true);
  assert.equal(crypt.isEncryptedBlob({ v: 1, cookies: [], headers: {} }), false);
});

console.log('\n[2] 通道选择');
await ok('Hub 优先于 WebDAV', () => {
  assert.equal(crypt.channelOf({ ...DAV, hubUrl: 'https://h.test' }), 'hub');
});
await ok('没 Hub 时用 WebDAV', () => {
  assert.equal(crypt.channelOf(DAV), 'webdav');
});
await ok('都没有时用 chrome 同步存储', () => {
  assert.equal(crypt.channelOf({ ...DAV, webdavUrl: '', useSyncStorage: true }), 'sync');
});
await ok('全关就是 off', () => {
  assert.equal(crypt.channelOf({ ...DAV, webdavUrl: '', useSyncStorage: false }), 'off');
});

console.log('\n[3] origin 哈希');
await ok('同一 origin 每次都一样', async () => {
  const a = await core.hashOrigin('https://kaodes.com');
  const b = await core.hashOrigin('https://kaodes.com');
  assert.equal(a, b);
  assert.equal(a.length, 16, `长度 ${a.length}，期望 16`);
});
await ok('不同 origin 不撞', async () => {
  const a = await core.hashOrigin('https://a.com');
  const b = await core.hashOrigin('https://b.com');
  assert.notEqual(a, b);
});
await ok('originOf 只接受 http/https', () => {
  assert.equal(core.originOf('https://x.com/a/b?c=1'), 'https://x.com');
  assert.equal(core.originOf('chrome://extensions'), '');
  assert.equal(core.originOf('about:blank'), '');
});

console.log('\n[4] WebDAV 往返');
await ok('推上去再拉下来，内容一致', async () => {
  const snap = {
    v: 1,
    origin: 'https://kaodes.com',
    device: 'dev-test',
    ts: Date.now(),
    ver: Date.now(),
    cookies: [{ name: 'token', value: 'T', domain: '.kaodes.com', path: '/', secure: false, httpOnly: false, sameSite: 'unspecified' }],
    headers: { token: 'T' },
  };
  await crypt.pushSnapshot(DAV, 'https://kaodes.com', snap);
  const back = await crypt.pullSnapshot(DAV, 'https://kaodes.com');
  assert.equal(back.cookies[0].value, 'T');
  assert.equal(back.headers.token, 'T');
  assert.equal(back.ver, snap.ver);
});

await ok('网盘里存的是密文，没有明文 token', async () => {
  const hash = await core.hashOrigin('https://kaodes.com');
  const hit = davStore.get(`https://dav.test/cs/${hash}.json`);
  assert.ok(hit, '没找到写上去的文件');
  assert.ok(!String(hit.body).includes('"T"'), '明文泄漏到网盘');
  const parsed = JSON.parse(hit.body);
  assert.equal(parsed.enc, 'AES-GCM');
});

await ok('没数据时 pull 返回 null 而不是报错', async () => {
  const r = await crypt.pullSnapshot(DAV, 'https://never-used.example');
  assert.equal(r, null);
});

await ok('没设口令时加密上传会明确报错', async () => {
  await assert.rejects(
    () => crypt.pushSnapshot({ ...DAV, passphrase: '' }, 'https://x.com', { ver: 1, cookies: [], headers: {} }),
    /口令/
  );
});

console.log('\n[5] 规则 CRUD');
await ok('新规则默认不启用', async () => {
  const r = await core.getRule('https://new.example');
  assert.equal(r, null, '不该凭空造出规则');
});

await ok('putRule 建规则，默认 enabled=false', async () => {
  const r = await core.putRule('https://new.example', {});
  assert.equal(r.enabled, false);
  assert.ok(r.createdAt > 0);
});

await ok('改字段不会丢掉其它字段', async () => {
  await core.putRule('https://new.example', { syncCookies: true, cookieNames: ['token', 'user'] });
  const r = await core.putRule('https://new.example', { enabled: true });
  assert.equal(r.enabled, true);
  assert.deepEqual(r.cookieNames, ['token', 'user']);
});

await ok('列表能拿到，删除后消失', async () => {
  let list = await core.listRules();
  assert.ok(list.some((x) => x.origin === 'https://new.example'));
  await core.removeRule('https://new.example');
  list = await core.listRules();
  assert.ok(!list.some((x) => x.origin === 'https://new.example'));
});

console.log('\n[6] 状态');
await ok('默认状态是 idle 且没有 header', async () => {
  const s = await core.getStat('https://x.com');
  assert.equal(s.lastResult, 'idle');
  assert.deepEqual(s.headers, {});
});

await ok('事件最多留 20 条', async () => {
  for (let i = 0; i < 30; i++) await core.addEvent('https://x.com', `e${i}`);
  const s = await core.getStat('https://x.com');
  assert.equal(s.events.length, 20);
  assert.equal(s.events[0].text, 'e29');
});

console.log('\n[7] 同名 cookie 去重');
await ok('jwt-newest 取签发最新那份', () => {
  const oldV = fakeJwt(-86400 * 5);
  const newV = fakeJwt(-60);
  const out = core.dedupeCookies(
    [
      { name: 'token', value: oldV, domain: '.a.com', path: '/' },
      { name: 'token', value: newV, domain: 'a.com', path: '/' },
    ],
    'jwt-newest'
  );
  assert.equal(out.length, 1, `还剩 ${out.length} 条`);
  assert.equal(out[0].value, newV, '取的还是旧的');
});

await ok('顺序反过来也能取到新的', () => {
  const oldV = fakeJwt(-86400 * 5);
  const newV = fakeJwt(-60);
  const out = core.dedupeCookies(
    [
      { name: 'token', value: newV },
      { name: 'token', value: oldV },
    ],
    'jwt-newest'
  );
  assert.equal(out[0].value, newV);
});

await ok('不同名的 cookie 各留一条', () => {
  const out = core.dedupeCookies(
    [
      { name: 'token', value: fakeJwt(-10) },
      { name: 'user', value: '{"a":1}' },
    ],
    'jwt-newest'
  );
  assert.equal(out.length, 2);
});

await ok('都不是 JWT 时保留第一条，不瞎猜', () => {
  const out = core.dedupeCookies(
    [
      { name: 'sid', value: 'plain-1' },
      { name: 'sid', value: 'plain-2' },
    ],
    'jwt-newest'
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].value, 'plain-1');
});

await ok('none 策略原样返回', () => {
  const list = [
    { name: 'token', value: 'a' },
    { name: 'token', value: 'b' },
  ];
  assert.equal(core.dedupeCookies(list, 'none').length, 2);
});

await ok('jwtIssuedAt 对非 JWT 返回 0', () => {
  assert.equal(core.jwtIssuedAt('not-a-jwt'), 0);
  assert.equal(core.jwtIssuedAt(''), 0);
  assert.ok(core.jwtIssuedAt(fakeJwt(0)) > 0);
});

console.log('\n[8] 内置预设');
await ok('考得尚预设把踩过的坑都覆盖了', () => {
  const p = core.presetFor('https://kaodes.com');
  assert.ok(p, '预设不存在');
  assert.equal(p.rule.cookieDedup, 'jwt-newest', '没开启多份 cookie 取最新');
  assert.ok(p.rule.authFailCodes.includes(10005), '没配鉴权失败码');
  assert.ok(p.rule.healthCheck.url, '没配探针地址');
  assert.equal(p.rule.healthCheck.jsonPath, 'code', '探针没看响应体');
  assert.equal(p.rule.autoClearDead, true, '没开死凭证清理');
});

await ok('未知站点没有预设', () => {
  assert.equal(core.presetFor('https://nothing.example'), null);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
