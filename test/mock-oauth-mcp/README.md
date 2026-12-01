# mock-oauth-mcp

一个**零依赖**（只用 `node:http` / `node:crypto` / `node:url` 等内置模块）的本地 mock 服务，同时扮演三件事，用于端到端验证 **MCP 服务器的 OAuth 认证**流程：

1. **MCP 服务器**（Streamable HTTP 传输）：`http://127.0.0.1:8787/mcp`
2. **OAuth 2.1 授权服务器**：元数据 / 动态客户端注册（DCR）/ PKCE authorize / token / refresh
3. **自检脚本**：一条命令走完「401 → 发现 → 注册 → 授权 → 换 token → 调工具 → 刷新 → 旧 token 失效」

无需 `npm install`，Node ≥ 20（实测 Node 24）。

## 文件清单

| 文件 | 说明 |
| --- | --- |
| `server.mjs` | mock 服务本体（MCP + OAuth AS），约 800 行，含注释 |
| `selftest.mjs` | 自检脚本，24 项断言，逐项打印 PASS / FAIL |
| `package.json` | `"type": "module"`，脚本 `start` / `selftest`，**无依赖** |
| `README.md` | 本文档 |

## 启动

```bash
cd test/mock-oauth-mcp
node server.mjs            # 或 npm start
```

默认监听 **`127.0.0.1:8787`**，启动后打印：

```
[mock-oauth-mcp] listening on http://127.0.0.1:8787
[mock-oauth-mcp] MCP endpoint: http://127.0.0.1:8787/mcp
```

环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `8787` | 监听端口；设为 `0` 由系统分配 |
| `MOCK_OAUTH_QUIET` | 未设置 | 设为 `1` 关闭请求日志（自检脚本会自动开启） |

## 端点清单

### MCP（资源服务器）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/mcp` | JSON-RPC 2.0 请求；响应为 `application/json`（**非 SSE**） |
| `DELETE` | `/mcp` | 结束 `Mcp-Session-Id` 会话，返回 `204` |
| `GET` | `/mcp` | 未实现 SSE 流，返回 `405`（`Allow: POST, DELETE`） |

鉴权与协议行为：

- 缺少/无效/过期 `Authorization: Bearer <access_token>` → **401**，并带
  `WWW-Authenticate: Bearer resource_metadata="http://127.0.0.1:8787/.well-known/oauth-protected-resource"`。
- `initialize` 响应头返回 `Mcp-Session-Id`；除 `initialize` 外的请求都必须带回同一 id，缺失/未知 → **400**（JSON-RPC `-32000`）。
- `initialize` 回显客户端请求的 `protocolVersion`（支持 `2025-06-18` / `2025-03-26` / `2024-11-05`），其它版本回退 `2025-06-18`；并返回 `capabilities: { tools: {} }`、`serverInfo: { name: "mock-oauth-mcp", version: "1.0.0" }`。
- 已实现方法：`initialize`、`notifications/*`（返回 `202` 空 body）、`tools/list`、`tools/call`、`ping`；未知方法 → JSON-RPC `-32601`。
- 错误约定：非法 JSON → **400** + `-32700`；未知路径 → **404**；方法不允许 → **405**（带 `Allow` 头）。

内置工具：

| 工具 | 参数 | 返回（`content[0].text`） |
| --- | --- | --- |
| `echo` | `message: string` | 原样文本 |
| `whoami` | 无 | 当前 token 的授权主体：`demo@example.com` |
| `add` | `a: number, b: number` | 两数之和（如 `5`） |

### OAuth 2.1 授权服务器

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/.well-known/oauth-protected-resource` | RFC 9728 PRM：`resource` / `authorization_servers` / `scopes_supported: ["mcp.read","mcp.write"]` |
| `GET` | `/.well-known/oauth-authorization-server` | RFC 8414 AS 元数据（issuer、authorize/token/registration 端点、`S256`、`none`） |
| `POST` | `/register` | RFC 7591 DCR，接收 `redirect_uris` / `client_name` / `token_endpoint_auth_method: "none"`，返回 **201** + `client_id` |
| `GET` | `/authorize` | 校验 client、`redirect_uri`（须与注册一致）、`response_type=code`、`code_challenge`（必填，S256），**无人工交互**，直接 `302` 回 `redirect_uri?code=…&state=…` |
| `POST` | `/token` | `application/x-www-form-urlencoded`；`authorization_code`（校验 PKCE）与 `refresh_token`（轮换） |
| `GET` | `/health` | 就绪探针：`{ ok: true, base, uptime }` |

令牌与授权码：

- 授权码：一次性、**60 秒**过期；重复使用或 verifier 不匹配 → `400 {"error":"invalid_grant"}`。
- access token：**120 秒**（`expires_in: 120`），`token_type: "Bearer"`。
- refresh token：3600 秒；刷新时**轮换** refresh token，并立即吊销同一授权链上的旧 access token（旧 token 马上 401）。
- 全部状态在内存 `Map`，同一进程支持多个并发 client。

## 自检

```bash
node selftest.mjs                                  # 自动拉起服务器（优先 8787，占用则随机端口）
node selftest.mjs --port 8899                      # 指定端口
node selftest.mjs --base http://127.0.0.1:8787     # 测已在运行的实例（不启动/不杀进程）
node selftest.mjs --keep                           # 自启动的服务器保留运行
```

预期输出（节选）：

```
PASS  01. MCP 未带 token → 401 + WWW-Authenticate(resource_metadata)
PASS  04. POST /register 完成动态客户端注册（201）
PASS  07. POST /token (authorization_code + PKCE) 签发令牌
PASS  11. tools/call echo 返回原文
PASS  18. refresh_token 换发新令牌并轮换，旧 access_token → 401
结果: 24/24 项通过，失败 0 项
自检全部通过 ✅
```

全部通过退出码 `0`；任一失败打印 `FAIL` 并以 `1` 退出。

> 说明：脚本优先 `spawn` 独立子进程；若当前环境禁止子进程（例如受限沙箱下 `spawn EPERM`），会自动退化为**同进程启动**（直接 `import server.mjs` + 轮询 `/health`），流程断言完全相同。

## 如何重置

所有状态（客户端、授权码、access/refresh token、MCP 会话）都在**内存**中：

- **重启进程**即完全重置（`Ctrl+C` 后重新 `node server.mjs`）。
- 无需清数据库/缓存；也没有落盘文件。
- 单个授权码/令牌过期由服务端懒清除 + 每 60 秒一次后台清扫。

## 手动跑一遍（可选）

```bash
# 1) 未认证 → 401
curl -i -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}'

# 2) 元数据
curl http://127.0.0.1:8787/.well-known/oauth-protected-resource
curl http://127.0.0.1:8787/.well-known/oauth-authorization-server

# 3) 注册客户端
curl -X POST http://127.0.0.1:8787/register -H 'content-type: application/json' \
  -d '{"client_name":"demo","redirect_uris":["http://127.0.0.1:9999/cb"],"token_endpoint_auth_method":"none"}'
```

完整可执行流程（含 PKCE、token 交换、工具调用、刷新）直接看 `selftest.mjs`。
