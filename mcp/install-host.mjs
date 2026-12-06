#!/usr/bin/env node
/**
 * 安装 / 卸载 Native Messaging host
 * ================
 * 做四件事：
 *   1. 生成 ~/.cookiesync/host.bat —— Chrome 只能直接启动可执行文件，
 *      bat 里写死 node 的绝对路径（Chrome 启动时不继承终端里的 PATH）
 *   2. 写 host 清单 ~/.cookiesync/host-manifest.json，allowed_origins 限定扩展
 *   3. 在注册表登记清单路径（Chrome 与 Edge 各一份）
 *   4. 提示用户重载扩展
 *
 * 用法：
 *   node mcp/install-host.mjs                       # 用默认扩展 ID
 *   node mcp/install-host.mjs --ext-id abcdef...    # 指定 ID，可逗号分隔多个
 *   node mcp/install-host.mjs --uninstall
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOST_NAME = 'com.cookiesync.host';
/** 本机开发用的 unpacked 扩展 ID；换目录加载后 ID 会变 */
const DEFAULT_EXT_ID = 'jmekkkejjfnikdebfoiedmchpehjomip';

const HOME = process.env.COOKIESYNC_HOME || path.join(os.homedir(), '.cookiesync');
const BAT = path.join(HOME, 'host.bat');
const MANIFEST = path.join(HOME, 'host-manifest.json');
const INFO = path.join(HOME, 'host.json');
const HOST_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'host.mjs');

const args = process.argv.slice(2);
const uninstall = args.includes('--uninstall');
const extArg = args.find((a) => a.startsWith('--ext-id='));
const extIds = (extArg ? extArg.slice('--ext-id='.length) : DEFAULT_EXT_ID)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const REG_KEYS = [
  `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
];

function regAdd(key, value) {
  execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f'], { stdio: 'ignore' });
}

function regDelete(key) {
  try {
    execFileSync('reg', ['delete', key, '/f'], { stdio: 'ignore' });
  } catch {
    // 键本来就不存在
  }
}

if (uninstall) {
  for (const k of REG_KEYS) regDelete(k);
  for (const f of [BAT, MANIFEST, INFO]) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
  console.log('已卸载 host 注册。扩展本身不受影响，只是 Agent 不再能直连。');
  process.exit(0);
}

// node 用绝对路径：Chrome 启动 host 时的环境变量与终端不同
const nodeExe = process.execPath;
const bat = [
  '@echo off',
  `"${nodeExe}" "${HOST_JS}"`,
  'exit /b %errorlevel%',
  '',
].join('\r\n');

const manifest = {
  name: HOST_NAME,
  description: 'Cookie 同步扩展与 Agent 之间的本地桥',
  path: BAT,
  type: 'stdio',
  allowed_origins: extIds.map((id) => `chrome-extension://${id}/`),
};

fs.mkdirSync(HOME, { recursive: true });
fs.writeFileSync(BAT, bat, 'utf8');
fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2), 'utf8');

for (const k of REG_KEYS) regAdd(k, MANIFEST);

console.log('已安装：');
console.log(`  host 脚本  ${HOST_JS}`);
console.log(`  启动器     ${BAT}`);
console.log(`  清单       ${MANIFEST}`);
console.log(`  允许来源   ${extIds.join(', ')}`);
console.log('');
console.log('下一步：');
console.log('  1. 打开 chrome://extensions，对本扩展点「重新加载」');
console.log('  2. 确认扩展 ID 与上面一致；不一致就用 --ext-id=<实际ID> 重跑');
console.log('  3. 在 Agent 里调用 runtime_status，应能看到扩展在线');
