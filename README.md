# 登录态同步

按站点手动开启的 **cookie + header** 同步。默认一个网站都不同步。

设计取舍见 [docs/DESIGN.md](docs/DESIGN.md)。

## 为什么不是 CookieCloud 那样

| | CookieCloud | 这里 |
|---|---|---|
| 默认行为 | 装了就开始同步全部 cookie | **不点就不读、不传、不注入** |
| 粒度 | 按域名整包 | 按 origin，可挑具体的 cookie 名和 header 名 |
| header | 不支持 | 支持，能自动发现页面用过的 |
| 注入方式 | 只写 cookie | 写 cookie **并且**用 DNR 改请求头 |
| 加密 | 有 | 有，AES-GCM + 每次随机 IV |

第三行是关键。很多站点的登录态不在 cookie 里，而在请求头（`Authorization`、`token`、`X-Api-Key`）。
只同步 cookie，对这些站点完全无效——因为页面框架启动时就把 token 读进内存了，之后一直用内存里那份。

## 安装

需要：Windows 10/11、Chrome / Edge / ego lite（Chromium 111 及以上）。
接 Agent 的那部分另外需要 Node.js 18+。

### 1. 加载扩展

`chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选这个目录。

顺手记下卡片上的扩展 ID（一串小写字母），接 Agent 时会用到。同一个目录加载出来的 ID 是固定的，
把目录挪走会变。

### 2. 填通道和口令

点扩展图标 → 右下角「设置」，按下文「配置」填好，点「测试通道」看到「通道正常」。

### 3. 跑通第一个站点

打开一个已经登录的网站 → 点扩展图标 →「开始同步」。面板上应该能看到采集到的 cookie 和 header。

三条都过了，扩展本身就算装好了。下面「接 Agent」是可选的。

## 配置（只需要一次）

点扩展图标 → 右下角「设置」。

**通道**三选一，优先级 Hub > WebDAV > Chrome 同步存储：

| 通道 | 填什么 |
|---|---|
| WebDAV | 目录地址 + 用户名 + 密码。坚果云要用**应用密码** |
| Hub | 自建 Worker 地址 + 密钥（见 `hub/`） |
| Chrome 同步存储 | 都不用填，同 Google 账号的几台电脑直接互通 |

**同步口令**：务必填。上传前用 `PBKDF2-SHA256(20万次) → AES-GCM-256` 加密，
口令只存在本地。**忘了就解不开**，网盘里只剩密文。

填完点「测试通道」，看到「通道正常」即可。

## 用起来

### 第一次（在有登录态的那台设备上）

1. 打开目标网站，确认已登录
2. 点扩展图标
3. 按 **「开始同步」**

这一步做三件事：建规则 → 注册页面脚本 → 立刻采集并上传一次。

采集完面板上会显示：

```
Cookie   全部（未筛选）
Header   已选 1 项
  [✓] token          已捕获 xxxx…xxxx
  [ ] authorization  未捕获
```

`[✓]` 是按规则同步的，`[ ]` 是发现了但还没选的。勾上就加入同步。

### 第二台设备

打开同一个网站 → 点图标 → 按「开始同步」。

扩展会先拉云端，把 cookie 写进浏览器、把 header 注入请求，页面刷新后就是登录状态。
站点规则也随快照一起存着，本机没有这条规则时会自动从云端补上——换设备不用再导入模板。

### 日常

- 改了同步项，下次同步生效
- 点「用云端覆盖」强制用另一台设备的凭证覆盖本机
- 点「清掉本机凭证」删掉本地 cookie 和 header 记录（云端不动），用于「登录页进不去」的情况
- 点「删除规则」停止同步并清掉本机规则

## 怎么测试

### 1. 加载扩展

```
chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选 cookiesync 目录
```

加载后点图标，应该看到 `这个页面上没法用`（在 chrome:// 页面上），或者当前站点的面板。

### 2. 先配通道

点图标 → 设置 → 填 WebDAV（或留空用 Chrome 同步存储）+ 同步口令 → 保存 → 点「测试通道」。

看到「通道正常」才能继续。

### 3. 用考得尚跑通（最快验证整条链路）

1. 打开 `kaodes.com`，确认已登录
2. 点图标，面板顶部会出现「考得尚：…」的一行说明
3. 点 **「套用预设」** —— 会把下面这些一次性配好：

   | 项 | 值 | 为什么要这么配 |
   |---|---|---|
   | cookie | `token`, `user` | 站点只认这两个 |
   | 多份取舍 | JWT 取最新签发 | 站点会同时留 `.kaodes.com` 和 `kaodes.com` 两份，旧的那份会让前端读到死凭证 |
   | header | `token`, `platform` | 接口鉴权走请求头，不认 cookie |
   | 失败码 | `10004`, `10005` | 站点用这两个表示登录过期 |
   | 探针 | `aiTeacherQuestionType` + `code==200` | 无效 token 也返回 HTTP 200，必须看响应体 |
   | 死凭证清理 | 开 | 登录页见到失效 cookie 会跳回首页，不清就进不去 |
   | 应用后刷新 | 开 | 页面启动时把 token 读进内存，不刷新不生效 |

4. 面板显示「正常」后，打开另一台设备同一个站点，点图标 → 「开始同步」

**预期结果**：第二台设备不用输密码、不用过滑块，刷新后直接是登录状态。

### 4. 验证「被踢能自愈」

1. 在 A 设备上退出再登录（产生新 token）
2. B 设备保持在课程页，15 秒内面板状态应该从「失效」变回「正常」
3. B 页面可能闪一下，但不需要手动操作

如果 B 一直不恢复，看面板的事件日志，多半是：
- 通道没配对（`test-channel` 报错）
- 口令不一致（解密失败）
- 云端 token 本身也过期了

### 5. 验证「默认不同步」

打开一个从没点过的网站，点图标 —— 应该显示「开始同步」，且**面板里没有任何 cookie / header 信息**。
这说明没启用的站点确实没被读取。

### 6. 跑单元测试

```bash
cd cookiesync
node test/core.test.mjs   # 30 项
```

覆盖：加解密往返、明文不泄漏、错误口令或 origin 不匹配时拒绝、通道优先级、origin 哈希、
WebDAV 往返、规则 CRUD、状态上限、同名 cookie 去重、内置预设完整性。

## header 是怎么工作的

两件事同时做：

1. **捕获**：页面世界里拦 `XMLHttpRequest.setRequestHeader` 和 `fetch`，
   看到名单内的 header 就把「名 + 值」报给扩展
2. **注入**：用 DNR 动态规则，按「谁发起的请求」匹配，强制覆盖该 header

只改 cookie 不改 header，对 header 鉴权的站点等于没做。

`HEADER_CANDIDATES` 里是一批常见鉴权头（`authorization`、`token`、`x-api-key` 等）。
页面上出现过、且 `autoDetectHeaders` 开着，就自动进候选列表，但仍要你勾选才真正同步。

`HEADER_DENY` 里的是永不同步的（`cookie`、`host`、`content-length`、`user-agent` 等），
改这些要么让请求坏掉，要么纯属泄漏。

## localStorage 是怎么工作的

有些站点的登录态不在 cookie 也不在请求头，而是存在页面自己的 localStorage 里
（CheapRouter 这类 SPA）。光注入 header 不够：新设备 localStorage 为空，
前端路由守卫在发请求之前就跳登录页，注入根本没有对象。

默认**自动发现**，不需要为每个站点手工挖 key：页面脚本枚举该站点的 localStorage，
按 key 名（含 `token` / `auth` / `session` / `login` / `jwt` / `userinfo` 等）
或值形如 JWT 识别登录相关项，发现后自动纳入同步并记一条事件。

1. **捕获**：页面脚本读取命中的 key，随快照一起上传
2. **注入**：拉取云端后，页面脚本把值写回本机 localStorage 并刷新；页面重走路由守卫，读到登录态就进去了

自动发现漏掉时，在规则里加 `storageKeys`（如 `["my_custom_key"]`）做显式补充；
把 `autoDetectStorage` 关掉则只同步显式列出的 key。只碰已启用的站点，其他数据不动。

## 安全边界

- **不点不同步**：没有规则的站点，扩展连 `chrome.cookies` 都不调
- **注入也是按站点**：动态 content script 只在点过「开始同步」的 origin 上注册
- **上传前加密**：默认开，关掉会有明显提示
- **口令不上传**：只在 `chrome.storage.local`
- **盐绑定 origin**：同一个口令在不同站点派生出不同密钥，一个站点泄漏不影响别处

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 面板显示「未捕获」 | 页面还没发出带 header 的请求 | 在站点上登录一次或点个会调接口的按钮 |
| 第二台设备没变成登录态 | 只写了 cookie，页面没刷新 | 刷新页面；或点「立即同步」再刷新 |
| 上传时报「还没设置同步口令」 | 加密开着但口令空着 | 设置里填口令，或关掉加密 |
| 上传时报「超过 8KB」 | 用了 Chrome 同步存储 | 换 WebDAV 或 Hub |
| 报 401/403 | WebDAV 用了登录密码 | 坚果云必须用应用密码 |
| 报 409 | 目录不存在 | 先在网盘建好目录 |
| 拉下来但页面还是未登录 | header 注入了，cookie 也写了，但页面 store 里还是旧值 | 刷新；扩展已经通过消息通知页面，但页面不一定接 |
| Chrome 提示"读取所有网站数据" | 通用同步工具必然要这个权限 | 实际行为受站点规则约束，没有规则的站点不读 |

## 自测

```bash
cd cookiesync
node test/core.test.mjs   # 30 项：加解密、通道、哈希、WebDAV 往返、规则、状态、cookie 去重、预设
node test/mcp.test.mjs    # 19 项：MCP 握手、九个工具、校验、导入导出
node test/host.test.mjs   # 4 项：本地桥的转发、令牌校验、扩展离线报错
```

## 接 Agent（可选）

仓库里带了一个 MCP server（`mcp/server.mjs`，零依赖）。不接也能用，只是配置规则要靠手工粘贴。

装好之后，Agent 能读扩展的实时状态、把规则直接写进去、触发同步。

### 1. 装本地桥

在项目目录里跑：

```bash
node mcp/install-host.mjs
```

默认用本机开发目录的扩展 ID。如果 `chrome://extensions` 里看到的不是那个 ID：

```bash
node mcp/install-host.mjs --ext-id=<实际扩展 ID>
```

脚本会生成 `%USERPROFILE%\.cookiesync\host.bat`，并在 Chrome 和 Edge 的 HKCU 注册表登记
（不需要管理员权限）。卸载用 `--uninstall`。

### 2. 重载扩展

`chrome://extensions` → 对本扩展点「重新加载」。

`nativeMessaging` 权限是 0.0.3 才加的，旧版本加载的扩展不会连本地桥，必须重载一次。

### 3. 配置 MCP 客户端

**Claude Code**：

```bash
claude mcp add --scope user cookiesync -- node <项目绝对路径>/mcp/server.mjs
```

**Codex / DSH**：配置文件里加同样的 `command` / `args`，见 [mcp/README.md](mcp/README.md)。

装完重启客户端。

### 4. 验证

重启后说一句「看一下 cookiesync 状态」。能返回设备名和站点列表就通了。

也可以直接看文件：浏览器开着时 `%USERPROFILE%\.cookiesync\host.json` 存在；
关掉浏览器它会消失（本地桥跟着浏览器走）。

### 5. 把这段话发给 AI（会自动帮你配）

没配过 MCP 也能直接发。这段会先让 AI 检查自己的工具表，缺什么补什么：装桥、重载扩展、注册 MCP，
然后让你重启一次。重启后再说一句就能验证。

```text
我装了 cookiesync 扩展，用途是跨设备同步指定网站的登录态（cookie + 请求头）。
请先把它的 MCP 工具接到当前客户端，然后开始工作。

先看你自己的工具表：如果已经有 runtime_status、apply_template、diagnose 这些工具，
跳过下面的配置，直接按最后的工作顺序来。

配置（工具表里没有时）：
1. 找源码：在本机找 cookiesync 目录（里面有 mcp/server.mjs 和 mcp/install-host.mjs）。
   找不到就从 https://github.com/zxbdzh/cookiesync 克隆一份，告诉我放在哪。
2. 装桥：在源码目录跑 node mcp/install-host.mjs
   扩展 ID 不是默认值 jmekkkejjfnikdebfoiedmchpehjomip 时加 --ext-id=<ID>，ID 在 chrome://extensions 里看。
   然后到 chrome://extensions 对 cookiesync 扩展点一次「重新加载」。
   端口不用管：桥是 native messaging host，端口由 MCP server 自己从 ~/.cookiesync/host.json 读，
   扩展界面里没有端口可填。
3. 注册 MCP：
   - Claude Code：claude mcp add --scope user cookiesync -- node <源码绝对路径>/mcp/server.mjs
   - Codex：~/.codex/config.toml 里加 [mcp_servers.cookiesync]，command = "node"，args = ["<路径>"]
   - 其它客户端：找它自己的 MCP 配置文件，写同样的 command 和 args
4. 告诉我需要重启。我重启后你再调 runtime_status 验证。

之后的工作顺序：
1. 先调 runtime_status，看每个站点的实时同步状态和最近事件
2. 新增站点：先 schema 看清字段，再 suggest <origin> 拿推荐配置，最后 apply_template 写进扩展
3. 配完调 diagnose 确认没有配置问题；需要立即生效就 sync_now
4. 凭证只会以指纹形式返回，不要读取或索要明文
如果报「还没连上浏览器」，先确认扩展重新加载过、浏览器开着，再重试。
```

之后可以直接说「帮我把 xxx.com 的登录态同步起来」「看看怎么没同步」。

### 能做什么

| 你说 | Agent 做什么 |
|---|---|
| 「看一下同步得怎么样」 | 读实时状态，列出每个站点的版本、最近结果 |
| 「帮我配一下 xxx.com」 | 写规则并启用，不用你粘 JSON |
| 「怎么没同步」 | 诊断：通道缺失、规则空转、凭证失效、太久没同步 |
| 「现在同步一次」 | 立刻上传或拉取 |

### 排错

| 现象 | 原因 |
|---|---|
| 工具报「还没连上浏览器」 | host 没装、扩展没重载，或浏览器没开 |
| 改了 node 版本后连不上 | `host.bat` 里写的是装的时候的 node 路径，重跑 `install-host.mjs` |
| 多个浏览器同时开，只连到一个 | 连接文件只有一个，后启动的会覆盖前面的 |
| `--ext-id` 对不上 | 把扩展目录挪过位置，ID 会变，去 `chrome://extensions` 重新看 |

一句话概括分工：

- **MCP** 管「这个站点该怎么配」和（装了桥之后）「现在同步得怎么样」
- **扩展** 管「现在这个站点有什么」，凭证本身不出浏览器
- 没装桥时靠 JSON 互导，谁都不需要读对方的内部存储

## 还没做

- 站点列表批量导入/导出（现在是整包导出，不能选）
- 定时全站巡检（现在只有已启用站点每 3 分钟拉一次）
- 密码接管的 UI（现在完全靠用户手动点开关）
- 同步历史版本（通道里只保留最新一份）
