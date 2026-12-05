/**
 * 考得尚登录同步 Hub —— 本地 Node 版（零依赖）
 * ------------------------------------------------------------
 * 和 Cloudflare Worker 版协议完全一致，用在哪台机器都行：
 *   node server.mjs                     # 默认 0.0.0.0:8787，密钥自动生成
 *   KD_KEY=mysecret node server.mjs     # 指定密钥
 *   KD_PORT=9000 node server.mjs
 *
 * 适合同一局域网（家里电脑 + 手机连同一 WiFi）。手机在外网时用
 * Cloudflare Worker 版，或者给本机做端口映射。
 *
 * 数据落在同目录 hub-data.json，重启不丢。
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, 'hub-data.json');

const PORT = Number(process.env.KD_PORT || 8787);
const KEY = process.env.KD_KEY || crypto.randomBytes(9).toString('hex');

if (!fs.existsSync(DATA)) fs.writeFileSync(DATA, '{}');

/** 每次读盘，避免多个进程各持一份内存视图导致覆盖 */
function load() {
  try {
    return JSON.parse(fs.readFileSync(DATA, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function save(obj) {
  // 先写临时文件再 rename，避免进程被杀时留下半个 JSON
  const tmp = DATA + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 0));
  fs.renameSync(tmp, DATA);
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'content-type,x-kd-key',
  'Access-Control-Max-Age': '86400',
};

function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...CORS });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 1e6) req.destroy(); // 防御超大请求体
    });
    req.on('end', () => resolve(buf));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  if (url.pathname === '/health') return json(res, { ok: true, ts: Date.now() });

  const key = req.headers['x-kd-key'] || url.searchParams.get('k') || '';
  if (key !== KEY) return json(res, { error: 'bad-key' }, 401);

  const m = url.pathname.match(/^\/slot\/([A-Za-z0-9_-]{1,40})$/);
  const slot = m ? m[1] : 'default';
  const db = load();
  const cur = db[slot] || { token: '', user: '', ver: 0, device: '', ts: 0 };

  if (req.method === 'GET') return json(res, cur);

  if (req.method === 'POST') {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, { error: 'bad-json' }, 400);
    }
    const token = String(body.token || '');
    if (token.length < 16) return json(res, { error: 'bad-token' }, 400);

    const ver = Number(body.ver) || 0;
    if (ver <= Number(cur.ver || 0)) {
      return json(res, { ok: false, reason: 'stale', current: cur });
    }

    const next = {
      token,
      user: String(body.user || '').slice(0, 20000),
      ver,
      device: String(body.device || '').slice(0, 64),
      ts: Date.now(),
    };
    db[slot] = next;
    save(db);
    return json(res, { ok: true, current: next });
  }

  return json(res, { error: 'method-not-allowed' }, 405);
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);

  console.log('考得尚同步 Hub 已启动');
  console.log(`  本机:   http://127.0.0.1:${PORT}`);
  ips.forEach((ip) => console.log(`  局域网: http://${ip}:${PORT}`));
  console.log(`  密钥:   ${KEY}`);
  console.log('  把上面的地址和密钥填进扩展设置页；手机装不了扩展就用油猴脚本。');
});
