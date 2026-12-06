# MCP server

让 AI agent 直接读写这套同步规则。零依赖，纯 stdio。

两种工作方式：

- **模板库**（默认，不需要浏览器）：管 `~/.cookiesync/templates.json`，也就是「这个站点该怎么配」
- **直连扩展**（可选）：通过本地 host 读扩展的实时状态、直接写规则、触发同步

配好直连之后，「导出 JSON → 你手动粘进扩展」这一步就省了。运行时的真实 cookie / header
仍然只在浏览器里，agent 拿到的是指纹和同步状态，不是凭证本身。

## 配置

路径换成你本机的绝对路径。

**Claude Code**（项目根的 `.mcp.json`，或 `~/.claude.json` 的全局配置）

```json
{
  "mcpServers": {
    "cookiesync": {
      "command": "node",
      "args": ["F:/chat/cookiesync/mcp/server.mjs"]
    }
  }
}
```

**Codex**（`~/.codex/config.toml`）

```toml
[mcp_servers.cookiesync]
command = "node"
args = ["F:/chat/cookiesync/mcp/server.mjs"]
```

**DSH**：MCP 配置文件里加同样的 `command` / `args` 即可。

配好后重启客户端，问一句「你有哪些 cookiesync 工具」，能看到 `schema`、`list_templates` 这些就通了。

## 直连扩展（可选）

只用模板库的话跳过这一节。要启用直连：

```bash
node mcp/install-host.mjs
# 扩展 ID 不是默认值时：
node mcp/install-host.mjs --ext-id=<chrome://extensions 里看到的 ID>
```

脚本会生成 `~/.cookiesync/host.bat`、写 host 清单，并在注册表登记（Chrome 和 Edge 各一条，
都在 HKCU 下，不需要管理员权限）。然后到 `chrome://extensions` 对本扩展点「重新加载」。

原理：扩展通过 `chrome.runtime.connectNative` 拉起 host 进程，host 在 `127.0.0.1` 开一个
本地端口并把端口和令牌写进 `~/.cookiesync/host.json`，MCP server 读这个文件连过去。
host 的生命周期跟着 Chrome 走，浏览器一关就没了。

卸载：`node mcp/install-host.mjs --uninstall`。

## 工具

| 工具 | 干什么 |
|---|---|
| `schema` | 列出所有字段、取值、默认值。**写规则前先调这个** |
| `list_templates` | 列出模板库里所有站点 + 规则摘要 |
| `get_template` | 读某个站点的完整规则 |
| `save_template` | 写入/覆盖，自动补默认值并校验，有错误不落盘 |
| `delete_template` | 删除 |
| `validate_rule` | 只校验不写入 |
| `suggest` | 给推荐配置：内置站点返回精调规则，其它返回通用起步模板 |
| `export_json` | 导出成扩展可直接导入的 JSON 字符串 |
| `import_json` | 从扩展导出的 JSON 导回来（`templates` 和 `rules` 两种形状都认） |
| `runtime_status` | **直连**：设备名、通道、每个站点的实时同步状态和最近事件 |
| `apply_template` | **直连**：把规则直接写进扩展并启用，不再需要手工粘贴 |
| `sync_now` | **直连**：立刻对某个站点同步一次 |
| `diagnose` | **直连**：读状态后给结论（通道缺失、规则空转、凭证失效、太久没同步） |

## 典型流程

直连已配置时：

```
你：帮我把 xxx.com 的登录态同步起来

agent：
  1. runtime_status            → 看浏览器里现在是什么情况
  2. suggest xxx.com           → 拿推荐配置
  3. apply_template            → 直接写进扩展并启用
  4. diagnose                  → 确认没有配置问题
```

没配直连时：

```
  1. schema                    → 看清字段
  2. suggest xxx.com           → 拿起步模板
  3. （用浏览器工具打开站点，看它登录后发什么请求）
  4. save_template             → 写进模板库
  5. export_json               → 给你一段 JSON
```

你把那段 JSON 粘进扩展设置页的「模板」区，点「从粘贴内容导入」，规则就生效了。

反过来也行：扩展里点「导出全部模板」，把下载的文件交给 agent，它调 `import_json` 就能看到你现有的配置，再帮你补站点。

## 校验规则

`save_template` 会拦这些：

- `origin` 带路径或查询（必须是 `https://x.com` 这种纯 origin）
- `headerNames` 里有大写（统一小写，不然 DNR 匹配不到）
- `cookieDedup` 不是 `none` / `jwt-newest`
- `healthCheck.url` 不是 http(s)

还会给警告（不拦）：

- 开了 header 同步但没指定名字、也关了自动发现 —— 等于什么也没同步
- 开了死凭证清理但没有任何失效判据 —— 可能误删

## 注意

- 模板**导入即启用**。导入后打开那个站点才会开始采集，在那之前本机什么都不读。
- 一个 origin 一条规则，同 origin 再保存就是覆盖。
- 文件名固定 `templates.json`，可以用 `COOKIESYNC_HOME` 环境变量换目录。
