#!/usr/bin/env node
/**
 * Native Messaging host
 * ================
 * Chrome 按 native messaging 协议拉起本进程：
 *   stdin/stdout，4 字节小端长度 + UTF-8 JSON 帧。
 *
 * 本进程同时在本机回环地址开一个最简 TCP 行协议，供 MCP server 连接：
 *   请求 {"id":1,"token":"…","method":"status.get","params":{}}\n
 *   响应 {"id":1,"result":{…}}\n 或 {"id":1,"error":"…"}\n
 *
 * 端口和令牌写到 ~/.cookiesync/host.json，MCP 读到即可连。
 * 只监听 127.0.0.1；令牌用于挡掉本机其他程序的误连，不构成强隔离
 * （同一用户下的进程本来就能读到那个文件）。
 *
 * 生命周期跟随 Chrome：扩展断开（浏览器退出 / 扩展被卸载）时 stdin 结束，本进程退出。
 */

import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HOME = process.env.COOKIESYNC_HOME || path.join(os.homedir(), '.cookiesync');
const INFO_FILE = path.join(HOME, 'host.json');
const TOKEN = crypto.randomBytes(24).toString('hex');

/** 单个请求最多等这么久；同步要真正走网络，留足时间 */
const REQUEST_TIMEOUT_MS = 45000;

let extConnected = false;
let extVersion = '';
let stdinDone = false;
/** seq → { socket, id, timer }：扩展只认 host 自己的序号，回包时再映射回各客户端 */
const pending = new Map();
let seq = 0;
let tcpServer = null;

/* ---------- Chrome 帧 ---------- */

function sendToExtension(obj) {
  if (!extConnected) return false;
  const json = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(json.length, 0);
  try {
    process.stdout.write(Buffer.concat([head, json]));
    return true;
  } catch {
    return false;
  }
}

let inBuf = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length >= 4) {
    const len = inBuf.readUInt32LE(0);
    // Chrome 单条消息上限 1MB（扩展发来的一般只有几百字节）
    if (len > 1024 * 1024) {
      process.exit(1);
    }
    if (inBuf.length < 4 + len) break;
    const body = inBuf.subarray(4, 4 + len).toString('utf8');
    inBuf = inBuf.subarray(4 + len);
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      continue;
    }
    onExtensionMessage(msg);
  }
});

function onExtensionMessage(msg) {
  if (msg && msg.type === 'hello') {
    extConnected = true;
    extVersion = String(msg.version || '');
    writeInfo();
    broadcast({ event: 'extension-connected', version: extVersion });
    return;
  }

  const id = msg && msg.id;
  const slot = id && pending.get(id);
  if (!slot) return;
  pending.delete(id);
  clearTimeout(slot.timer);
  const reply = msg.error ? { id: slot.id, error: String(msg.error) } : { id: slot.id, result: msg.result };
  sendLine(slot.socket, reply);
}

process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/* ---------- TCP 行协议 ---------- */

function sendLine(socket, obj) {
  if (socket.destroyed) return;
  try {
    socket.write(JSON.stringify(obj) + '\n');
  } catch {}
}

function broadcast(obj) {
  for (const s of tcpServer ? tcpServer.__sockets : []) sendLine(s, obj);
}

function handleRequest(socket, req) {
  const id = req && req.id;
  if (!id) return;

  if (!req.token || req.token !== TOKEN) {
    sendLine(socket, { id, error: 'token 不匹配，重新读 ~/.cookiesync/host.json' });
    return;
  }

  const known = new Set(['ping', 'status.get', 'rule.apply', 'rule.remove', 'sync.now']);
  if (!known.has(req.method)) {
    sendLine(socket, { id, error: `unknown method: ${req.method}` });
    return;
  }

  if (!extConnected) {
    sendLine(socket, { id, error: '扩展未连接：先打开浏览器并启用本扩展' });
    return;
  }

  const extId = ++seq;
  const timer = setTimeout(() => {
    pending.delete(extId);
    sendLine(socket, { id, error: '扩展响应超时' });
  }, REQUEST_TIMEOUT_MS);
  pending.set(extId, { socket, id, timer });

  if (!sendToExtension({ id: extId, method: req.method, params: req.params || {} })) {
    clearTimeout(timer);
    pending.delete(extId);
    sendLine(socket, { id, error: '扩展通道已关闭' });
  }
}

tcpServer = net.createServer((socket) => {
  socket.setEncoding('utf8');
  tcpServer.__sockets.add(socket);

  let buf = '';
  socket.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        continue;
      }
      handleRequest(socket, req);
    }
    // 单行超过 1MB 视为异常客户端，断开
    if (buf.length > 1024 * 1024) socket.destroy();
  });

  socket.on('close', () => tcpServer.__sockets.delete(socket));
  socket.on('error', () => {});
});

tcpServer.__sockets = new Set();

tcpServer.listen(0, '127.0.0.1', () => {
  writeInfo();
});

tcpServer.on('error', () => {
  // 端口没开成功就没法给 MCP 用，但扩展侧仍能工作；直接退出让 Chrome 知道 host 挂了
  process.exit(1);
});

/* ---------- 状态文件 ---------- */

function writeInfo() {
  const port = tcpServer && tcpServer.address() ? tcpServer.address().port : 0;
  if (!port) return;
  try {
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(
      INFO_FILE,
      JSON.stringify(
        {
          port,
          token: TOKEN,
          pid: process.pid,
          startedAt: Date.now(),
          extConnected,
          extVersion,
        },
        null,
        2
      )
    );
  } catch {}
}

function cleanupInfo() {
  try {
    const cur = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8'));
    // 只删自己的记录：重装/重连时可能有新 host 已经接管
    if (cur && cur.pid === process.pid) fs.unlinkSync(INFO_FILE);
  } catch {}
}

function shutdown() {
  if (stdinDone) return;
  stdinDone = true;
  cleanupInfo();
  for (const slot of pending.values()) {
    clearTimeout(slot.timer);
    sendLine(slot.socket, { id: slot.id, error: 'host 已退出' });
  }
  pending.clear();
  try {
    tcpServer && tcpServer.close();
  } catch {}
  process.exit(0);
}
