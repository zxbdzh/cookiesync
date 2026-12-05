# 设计：通用登录态同步

## 目标

把「某站点的登录凭证」从一台设备搬到另一台。凭证有两种形态：

- **cookie**（含 HttpOnly，`document.cookie` 读不到，但扩展 API 能读）
- **自定义 header**（`token`、`Authorization`、`X-Api-Key` 这类，值不在 cookie 里）

范围：任意站点。每次只处理一个 origin，用户点了才处理。

## 与 CookieCloud 的差别

| | CookieCloud | 这里 |
|---|---|---|
| 范围 | 打开就同步全部 cookie | **默认一个站点都不同步** |
| 粒度 | 按域名整包 | 按 origin，可挑具体的 cookie 名和 header 名 |
| header | 不支持 | 支持，且能自动发现页面用过的 |
| 注入 | 只写 cookie | 写 cookie **并且**用 DNR 改请求头 |
| 加密 | AES + 固定口令 | AES-GCM + 用户口令，同样端到端 |

关键差异是「默认全关」：不点就不读、不传、不注入。这既是隐私要求，也避免误把别人的登录态传上去。

## 数据模型

### SiteRule —— 每站点一条，存 `chrome.storage.local`

```js
{
  origin: 'https://kaodes.com',   // 主键
  enabled: false,                 // 总闸，默认 false
  syncCookies: true,
  cookieNames: [],                // 空数组 = 该 origin 下全部 cookie
  syncHeaders: true,
  headerNames: [],                // 要捕获与注入的 header 名
  autoDetectHeaders: true,        // 页面上出现过就自动加进候选
  createdAt: 0,
  updatedAt: 0,
  lastSyncAt: 0,
  lastResult: 'idle'              // idle | ok | dead | error
}
```

### Snapshot —— 同步单元，加密后落到通道

```js
{
  v: 1,
  origin: 'https://kaodes.com',
  device: 'dev-3f2a',
  ts: 1796...,
  ver: 1796...,                   // 单调递增，冲突仲裁用
  cookies: [
    { name, value, domain, path, secure, httpOnly, sameSite, expirationDate }
  ],
  headers: { token: '...', authorization: 'Bearer ...' }
}
```

## 默认关闭的三层语义

| 状态 | 行为 |
|---|---|
| 没有 SiteRule | 该站点**完全不读**。`chrome.cookies` 都不调 |
| 有规则但 `enabled=false` | 只在 popup 里显示"未启用"，不采集、不注入、不联网 |
| `enabled=true` | 采集、注入、上传、拉取才全部打开 |

popup 上那个大按钮就是切换第三层。点「开始同步」时做三件事：写规则 → 立刻采集一次 → 上传。

## 采集

**cookie**：`chrome.cookies.getAll({ domain: origin 的 host })`。
这是扩展 API，HttpOnly 的也能读——这是相对油猴类方案的核心优势。
写入时逐条 `cookies.set` 并把 `secure` / `httpOnly` / `sameSite` 带回原值，
`httpOnly` 尤其不能改，写错会让前端读不到、或削弱安全性。

**header**：由 `main-hook` 在页面世界里拦 `XMLHttpRequest.setRequestHeader` 和 `fetch`，
把「名字 + 值」报上来。只在规则允许的名字范围内上报。

## 注入

两处一起做，缺一不可：

1. **cookie**：写进浏览器，页面刷新后自己读
2. **header**：DNR 动态规则，按 origin 强制覆盖请求头

为什么必须动 header：页面框架（axios、fetch 封装）通常在初始化时把 token 取进内存，
之后一直用内存里那份。只改 cookie，页面不刷新就不会重读。

DNR 规则 id 用 `origin + header 名` 的稳定哈希，规则上限 5000 条，够用。
每条规则一个 header，互不影响，改一个不用重建全部。

## 加密

同步内容里是完整凭证，落网盘前必须加密。

```
key = PBKDF2-SHA256(用户口令, salt = "cookiesync:v1:" + origin, 200000 次) → 256 bit
密文 = AES-GCM(key, iv = 随机 12 字节, 明文 = JSON(Snapshot))
存储 = { v: 1, iv: base64, data: base64 }
```

- 口令只存在本地 `chrome.storage.local`，不上传
- 同一 origin 在所有设备上用同一个 salt，所以能互相解开
- **口令忘了就解不开**，这是设计如此，界面上要明说
- 不加密的模式保留一个开关，默认关掉

## 通道

三种，优先级从高到低：

| 通道 | 路径 | 适用 |
|---|---|---|
| WebDAV | `<目录>/<originHash>.json` | 有网盘，跨网络 |
| Hub | `/slot/<originHash>` | 自建 Worker / 本机 Node |
| chrome.storage.sync | `cs_<originHash>` | 同 Chrome 账号的几台电脑 |

`originHash = sha256(origin).slice(0, 16)`，固定长度、无特殊字符，避免路径问题。

## 冲突

`ver` 单调递增（`max(Date.now(), 云端 ver + 1, 本地 ver + 1)`）。
只有更大的 ver 能覆盖。旧版本上传被拒时，反过来采纳云端。

**空数据保护**：采集结果里 cookie 和 header 都为空时不上传。
否则一次失败的采集会把云端的好数据冲掉。

## 界面

**popup（点图标）** —— 站点级，300px：

```
当前站点  kaodes.com                    [ 开始同步 ]
□ Cookie    已选 2 项：token, user
□ Header    已选 1 项：token        [自动发现]
状态  正常 · 12-05 11:48
[ 立即同步 ]  [ 用云端覆盖本机 ]  [ 设置 ]
```

**options** —— 全局：

- 通道（WebDAV / Hub / sync）
- 同步口令
- 设备名
- 站点列表：origin、开关、同步项数、最近同步、删除

## 不做的事

- 不做定时全站扫描。只处理用户点过的站点。
- 不做上传历史版本。通道里只有当前一份。
- 不处理 SPA 内的跨 origin iframe。一个 origin 一条规则。
