# MCP Manager for DeepSeek Harness

[English](README.md) | 简体中文

一个 DeepSeek Harness（DSH）插件：在 **设置 → MCP 服务器** 里用一个页面管理**两种作用域**的 MCP
服务器，并为需要它的服务器提供 OAuth 登录。

![MCP 服务器设置页：左边的用户作用域列表与所选工作区自己的列表](docs/preview.svg)

## 为什么需要工作区作用域

DSH 本身已经有全局的 MCP 管理器。这个插件补上缺失的一个维度：让服务器列表跟着项目走，而不是跟着机器走。

- **用户作用域**是普通的全局 MCP 服务器：一个实例，对所有会话生效。
- **工作区作用域**按会话挂载：会话的工作目录落在某个工作区里时，才在该 agent 的 context 上挂一个
  `@deepseek-ai/dsh-mcp-client` 实例。因此这些工具只出现在该工作区的会话里，不会泄漏到别的工作区，也不改动
  共享的 MCP 管理器。

| | 用户作用域 | 工作区作用域 |
| --- | --- | --- |
| 生效范围 | 本机的所有会话 | 只对该工作区目录内工作的会话 |
| 存储位置 | `$DSH_HOME/mcp-manager/servers.json` | `<工作区>/.dsh/mcp.json` |
| 运行方式 | 注册到共享的 MCP 管理器 | 每个会话一个 `dsh-mcp-client` 实例 |

服务器名称必须匹配 `[A-Za-z0-9_-]{1,32}`，且在**两种作用域之间**唯一 —— DSH 的工具名是
`mcp__<server>__<tool>`。

## 功能

- 新增 / 编辑 / 删除 / 启用开关 / 重启 / 连接测试，实时状态（已连接、工具数、失败原因）以及每个作用域实际写入的
  文件路径；点击带工具数的已连接状态，可展开最近一次测试得到的工具列表。
- 传输方式：Streamable HTTP（`url`、`headers`）与 stdio（`command`、`args`、`env`、`cwd`），可配置启动超时与
  单次工具调用超时。
- 按 MCP 规范实现的完整 OAuth 流程：`WWW-Authenticate` 质询 → 受保护资源元数据（RFC 9728）→ 授权服务器元数据
  （RFC 8414）→ 动态客户端注册（RFC 7591）→ 授权码 + PKCE(S256) → 浏览器回跳 → 令牌交换。
- 凭证不进 JSON 文件：访问令牌写入凭证引用（`MCP_OAUTH_*`），刷新令牌与客户端注册信息保存在本插件拥有的凭证记录
  里；后台与按需自动刷新，退出登录会同时删掉两者。
- 页面上的每个动作都是一次到插件自有认证路由的 JSON 往返，因此渲染出来的就是 Host 真实持有的状态。
- 中英双语，跟随宿主语言设置；样式只使用 `--dsw-alias-*` 主题令牌，跟随应用主题与深色模式。

## 安装

需要 DeepSeek Harness 0.2.2 或更新版本（在 0.2.2-rc.5 上开发与验证）。

图形界面：**设置 → 插件 → 添加插件 → 本地目录**，选择本目录。

命令行：

```sh
dsh plugin --profile web install "<path-to>/dsh-mcp-manager"
```

安装后打开 **设置 → MCP 服务器**。用户作用域的服务器在 Host 启动时就注册，不需要先打开页面。

运行期依赖：

- 用户作用域需要 `@deepseek-ai/dsh-mcp-manager`（默认 web profile 自带）；缺少它时页面仍可用，只是在状态区
  说明用户级服务器无法连接；
- 工作区作用域需要 `@deepseek-ai/dsh-mcp-client`。

## 从 1.x 升级（MCP 与技能）

1.x 还带技能文件管理，名字是「MCP 与技能」。2.0 去掉了技能管理，插件改名为 `dsh-mcp-manager`。

2.0 第一次启动时会把旧的用户级存储（`$DSH_HOME/mcp-skills/servers.json`）复制到
`$DSH_HOME/mcp-manager/servers.json`（旧文件保留作备份），并在首次读取时把已有的 OAuth 授权迁移到新的凭证
owner，所以原来的登录状态继续有效。工作区文件（`<工作区>/.dsh/mcp.json`）不变。

由于 bundle id 变了，请先卸载旧插件再安装这个版本。

## OAuth 说明

服务器是否使用 OAuth 由编辑器里的开关显式决定：打开后插件把它的 HTTP 端点当作受保护资源，执行上面的发现链。
浏览器会回跳到 GUI 同源的 `/plugins/mcp-manager/oauth/callback`，因此远程授权服务器必须能访问这个地址
（本机回环开箱可用）。

动态客户端注册按公共客户端（`token_endpoint_auth_method: none`）进行：需要预置 `client_secret` 的授权服务器
不受支持。

## 磁盘上的数据

| 路径 | 内容 |
| --- | --- |
| `$DSH_HOME/mcp-manager/servers.json` | 用户作用域的服务器（纯 JSON，可直接查看或提交） |
| `<工作区>/.dsh/mcp.json` | 工作区作用域的服务器 |
| `$DSH_HOME/mcp-manager/diagnostics.json` | 最近 40 条挂载决策，用于排错 |
| DSH 凭证存储 | OAuth 访问令牌引用与授权记录 |

`$DSH_HOME` 默认是 `~/.dsh`。

## 排错

### 启动时 `credentials` 报 `credential key segment "user.…"`

2.0.1 之前的版本把 OAuth 授权写在 `<owner>/user.<name>` 和
`<owner>/ws_<hash>.<name>` 下。凭证存储现在要求记录键的两段都匹配
`[a-z][a-z0-9-]*`，所以只要有一条这样的记录，整个文件在启动时都无法解析。先停掉
`dsh web`，打开 `$DSH_HOME/.credentials.yaml`，只改 `records:` 下各条记录的键：
把作用域后面的 `.` 改成 `-`，把 `ws_` 改成 `ws-`。改完文件即可正常解析；服务器名本身
就是小写连字符形式的授权会原样恢复，其他名字需要重新登录一次。当前版本写入的键从一开始
就符合规则。

工作区级服务器「没生效」基本都是挂载决策问题，决策会写进
`$DSH_HOME/mcp-manager/diagnostics.json`（最近 40 条）：

- `mount/skip` 且 `reason: no-workspace` —— 会话工作目录之上没有 `.dsh/mcp.json`；
- `mount/skip` 且 `reason: no-client-module` —— 看同一个文件里的 `client/anchor-failed` / `client/load-failed`；
- `mount` 里有 `mounted: [...]` —— 实例已经挂到该会话。

## 已知限制

- 工作区作用域按会话挂载：同一工作区开 N 个会话就有 N 条连接（stdio 服务器则是 N 个子进程）。
- 页面之外直接改文件，会在下一次状态读取时才生效（页面每隔几秒轮询），没有文件监听。
- 令牌刷新只在 Host 运行期间发生；过期又没有刷新令牌时需要重新登录。
- OAuth 回跳地址必须在 GUI 同源可达，见上一节。

## 开发

仓库本身就是 bundle：`index.js` 是 Host 半边，`client.js` 是浏览器半边，`lib/` 是实现，
`cordis.patch.yml` 是插入插件行的 bundle patch。

```sh
node test/host-smoke.mjs          # 校验、发现链、本地 mock 的完整 OAuth
node test/service-smoke.mjs       # 存储、注册、按会话挂载、HTTP 路由
node test/client-render-smoke.mjs # 页面渲染与交互
node test/mock-oauth-mcp/selftest.mjs  # mock MCP + OAuth 服务器自身
```

不需要安装依赖，也不需要网络：mock 服务器绑定回环地址。

如果插件是以本地路径（`link:`）安装的，改完 `lib/*.js` 后运行中的 Host 不会重新 import —— 在
设置 → 插件 里禁用再启用，或者重启 `dsh web`。

## 许可证

MIT，见 [LICENSE](LICENSE)。
