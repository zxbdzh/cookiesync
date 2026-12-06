/**
 * MCP server 自测
 * ================
 * 直接 spawn 子进程，用 JSON-RPC 报文喂它，验证工具行为。
 * 跑法：node test/mcp.test.mjs
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_HOME = path.join(os.tmpdir(), 'cookiesync-mcp-test-' + Date.now());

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

/* ============ 启动并建立请求/响应配对 ============ */

const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
  env: { ...process.env, COOKIESYNC_HOME: TMP_HOME },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buf = '';
const waiters = new Map();
let seq = 0;

child.stdout.on('data', (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      w(msg);
    }
  }
});

child.stderr.on('data', (d) => console.log('[mcp]', String(d).trim()));

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`超时：${method}`)), 8000);
    waiters.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function callTool(name, args = {}) {
  const r = await rpc('tools/call', { name, arguments: args });
  if (r.error) throw new Error(r.error.message);
  const text = r.result?.content?.[0]?.text || '{}';
  return JSON.parse(text);
}

/* ============ 开跑 ============ */

await ok('initialize 返回协议版本和 tools 能力', async () => {
  const r = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  if (!r.result) throw new Error('没有 result');
  if (!r.result.capabilities?.tools) throw new Error('没有声明 tools 能力');
  if (r.result.serverInfo?.name !== 'cookiesync') throw new Error('serverInfo 不对');
});

await ok('tools/list 列出全部工具', async () => {
  const r = await rpc('tools/list', {});
  const names = r.result.tools.map((t) => t.name);
  const expect = [
    'schema',
    'list_templates',
    'get_template',
    'save_template',
    'delete_template',
    'validate_rule',
    'suggest',
    'export_json',
    'import_json',
  ];
  for (const e of expect) {
    if (!names.includes(e)) throw new Error(`缺工具 ${e}`);
  }
});

await ok('schema 给出字段说明', async () => {
  const s = await callTool('schema');
  if (!s.fields?.cookieDedup) throw new Error('缺 cookieDedup 字段说明');
  if (!s.fields.healthCheck) throw new Error('缺 healthCheck 字段说明');
});

await ok('suggest 对内置站点返回精调规则', async () => {
  const s = await callTool('suggest', { origin: 'https://kaodes.com' });
  if (!s.builtin) throw new Error('没命中内置');
  if (s.rule.cookieDedup !== 'jwt-newest') throw new Error('规则不对');
});

await ok('suggest 对未知站点返回通用模板', async () => {
  const s = await callTool('suggest', { origin: 'https://nothing.example' });
  if (s.builtin) throw new Error('不该命中内置');
  if (!s.rule.syncCookies) throw new Error('通用模板缺 syncCookies');
});

await ok('通用模板默认开启 localStorage 自动发现', async () => {
  const s = await callTool('suggest', { origin: 'https://nothing.example' });
  if (s.rule.autoDetectStorage !== true) throw new Error('autoDetectStorage 默认值应为 true');
  if (!Array.isArray(s.rule.storageKeys) || s.rule.storageKeys.length) {
    throw new Error('storageKeys 应默认空数组');
  }
});

await ok('validate_rule 拦住非布尔的 autoDetectStorage', async () => {
  const r = await callTool('validate_rule', {
    origin: 'https://z.example',
    rule: { autoDetectStorage: 'yes' },
  });
  if (!r.errors.some((e) => e.includes('autoDetectStorage'))) throw new Error('没报错');
});

await ok('save_template 写入并补默认值', async () => {
  const r = await callTool('save_template', {
    origin: 'https://demo.example',
    label: '演示站',
    rule: { cookieNames: ['sid'], headerNames: ['authorization'] },
  });
  if (!r.saved) throw new Error(`没保存：${JSON.stringify(r)}`);
  if (!r.summary.includes('sid')) throw new Error('摘要不对');
});

await ok('保存后写入的文件真实存在', () => {
  const f = path.join(TMP_HOME, 'templates.json');
  if (!fs.existsSync(f)) throw new Error('文件没生成');
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!j.templates['https://demo.example']) throw new Error('内容里没有这条');
});

await ok('save_template 拒绝带路径的 origin', async () => {
  const r = await callTool('save_template', {
    origin: 'https://x.com/some/path',
    rule: {},
  });
  if (r.saved) throw new Error('竟然保存成功了');
  if (!r.errors?.length) throw new Error('没给错误原因');
});

await ok('headerNames 大写会被拒绝', async () => {
  const r = await callTool('save_template', {
    origin: 'https://y.example',
    rule: { headerNames: ['Authorization'] },
  });
  if (r.saved) throw new Error('没拦住大写');
});

await ok('validate_rule 只校验不落盘', async () => {
  const r = await callTool('validate_rule', { origin: 'https://z.example', rule: {} });
  if (r.errors?.length) throw new Error('空规则不该报错');
  const list = await callTool('list_templates');
  if (list.templates.some((t) => t.origin === 'https://z.example')) {
    throw new Error('validate 竟然写进去了');
  }
});

await ok('list_templates 能列出并带摘要', async () => {
  const r = await callTool('list_templates');
  const hit = r.templates.find((t) => t.origin === 'https://demo.example');
  if (!hit) throw new Error('没列出来');
  if (!hit.summary) throw new Error('缺摘要');
});

await ok('get_template 返回完整规则', async () => {
  const r = await callTool('get_template', { origin: 'https://demo.example' });
  if (!r.found) throw new Error('没找到');
  if (!r.rule.cookieNames.includes('sid')) throw new Error('规则内容不对');
});

await ok('export_json 产出扩展能读的结构', async () => {
  const r = await callTool('export_json', {});
  const j = JSON.parse(r.json);
  if (!Array.isArray(j.templates)) throw new Error('缺 templates 数组');
  if (!j.templates.every((t) => t.origin && t.rule)) throw new Error('结构不对');
});

await ok('export_json 支持只导指定站点', async () => {
  const r = await callTool('export_json', { origins: ['https://demo.example'] });
  const j = JSON.parse(r.json);
  if (j.templates.length !== 1) throw new Error(`应该 1 条，实际 ${j.templates.length}`);
});

await ok('import_json 能吃回自己导出的内容', async () => {
  const exp = await callTool('export_json', {});
  await callTool('delete_template', { origin: 'https://demo.example' });
  const r = await callTool('import_json', { json: exp.json });
  if (r.imported < 1) throw new Error(`没导进来：${JSON.stringify(r)}`);
  const g = await callTool('get_template', { origin: 'https://demo.example' });
  if (!g.found) throw new Error('导回来又被删了');
});

await ok('import_json 兼容扩展的 rules 形态', async () => {
  const payload = JSON.stringify({
    rules: { 'https://fromext.example': { cookieNames: ['token'], enabled: false } },
  });
  const r = await callTool('import_json', { json: payload });
  if (r.imported !== 1) throw new Error(`没导进来：${JSON.stringify(r)}`);
  const g = await callTool('get_template', { origin: 'https://fromext.example' });
  if (g.rule.enabled !== true) throw new Error('模板导入后应该是启用状态');
});

await ok('import_json 对坏 JSON 明确报错', async () => {
  const r = await callTool('import_json', { json: '{oops' });
  if (!r.error) throw new Error('没报错');
});

await ok('delete_template 能删掉', async () => {
  await callTool('delete_template', { origin: 'https://fromext.example' });
  const g = await callTool('get_template', { origin: 'https://fromext.example' });
  if (g.found) throw new Error('没删掉');
});

await ok('未知工具返回 isError', async () => {
  const r = await rpc('tools/call', { name: 'nope', arguments: {} });
  if (!r.result?.isError) throw new Error('没有标成错误');
});

child.kill();
try {
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
} catch {}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
