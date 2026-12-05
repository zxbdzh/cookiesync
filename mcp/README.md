# MCP server

让 AI agent 直接读写这套同步规则。零依赖，纯 stdio。

它管的是**模板库**（`~/.cookiesync/templates.json`），也就是「这个站点该怎么配」。
运行时的真实 cookie / header 在浏览器里，这个进程读不到，也不该去读。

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

## 典型流程

```
你：帮我配一下 xxx.com，我要在两台电脑之间同步它的登录态

agent：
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
