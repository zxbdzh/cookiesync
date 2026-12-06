/**
 * host 桥的端到端测试
 * ================
 * 用子进程模拟 Chrome：向 host 的 stdin 写 native messaging 帧，
 * 扮演扩展回包；同时用 TCP 扮演 MCP 端。覆盖：
 *   - 扩展未连接时的明确报错
 *   - 握手后请求被转发到「扩展」，结果原样回到 TCP
 *   - 令牌错误被拒绝
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HOST = fileURLToPath(new URL('../mcp/host.mjs', import.meta.url));

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

function frameReader(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      try {
        onFrame(JSON.parse(body));
      } catch {}
    }
  };
}

async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, 25));
  }
}

function tcpCall(info, method, params = {}, token = info.token) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const sock = net.connect(info.port, '127.0.0.1');
    sock.setEncoding('utf8');
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('tcp 超时'));
    }, 5000);
    sock.on('connect', () => {
      sock.write(JSON.stringify({ id: 1, token, method, params }) + '\n');
    });
    sock.on('data', (c) => {
      buf += c;
      const i = buf.indexOf('\n');
      if (i === -1) return;
      clearTimeout(timer);
      sock.destroy();
      resolve(JSON.parse(buf.slice(0, i)));
    });
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function startHost() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-host-'));
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, COOKIESYNC_HOME: home },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const seen = [];
  child.stdout.on('data', frameReader((m) => seen.push(m)));
  const infoPath = path.join(home, 'host.json');
  const readInfo = () => {
    try {
      return JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    } catch {
      return null;
    }
  };
  return { home, child, seen, readInfo };
}

test('扩展未连接时给出明确报错', async () => {
  const h = startHost();
  try {
    const info = await waitFor(h.readInfo);
    const r = await tcpCall(info, 'status.get');
    assert.match(r.error, /扩展未连接/);
  } finally {
    h.child.kill();
  }
});

test('令牌错误被拒绝', async () => {
  const h = startHost();
  try {
    const info = await waitFor(h.readInfo);
    const r = await tcpCall(info, 'status.get', {}, 'wrong-token');
    assert.match(r.error, /token/);
  } finally {
    h.child.kill();
  }
});

test('握手后请求转发给扩展，结果回到 TCP', async () => {
  const h = startHost();
  try {
    let info = await waitFor(h.readInfo);
    h.child.stdin.write(frame({ type: 'hello', version: '0.0.3' }));
    info = await waitFor(() => {
      const j = h.readInfo();
      return j && j.extConnected ? j : null;
    });

    const pending = tcpCall(info, 'status.get');
    const req = await waitFor(() => h.seen.find((m) => m.method === 'status.get'));
    // 扮演扩展：把 host 分配的序号原样带回
    h.child.stdin.write(frame({ id: req.id, result: { deviceName: '测试机', rules: [] } }));

    const r = await pending;
    assert.equal(r.result.deviceName, '测试机');
    assert.deepEqual(r.result.rules, []);
  } finally {
    h.child.kill();
  }
});

test('未知方法被拒绝，不会发到扩展', async () => {
  const h = startHost();
  try {
    let info = await waitFor(h.readInfo);
    h.child.stdin.write(frame({ type: 'hello', version: '0.0.3' }));
    info = await waitFor(() => {
      const j = h.readInfo();
      return j && j.extConnected ? j : null;
    });
    const r = await tcpCall(info, 'nope');
    assert.match(r.error, /unknown method/);
    assert.equal(h.seen.length, 0);
  } finally {
    h.child.kill();
  }
});
