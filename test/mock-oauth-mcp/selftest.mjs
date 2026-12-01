#!/usr/bin/env node
/**
 * mock-oauth-mcp 自检脚本（零依赖，仅用 node: 内置模块 + 全局 fetch）
 *
 * 用法：
 *   node selftest.mjs                  # 自动拉起一份 server.mjs（优先 8787，占用则用随机端口）
 *   node selftest.mjs --port 8899      # 用指定端口拉起
 *   node selftest.mjs --base http://127.0.0.1:8787   # 直接测已在运行的实例（不启动/不杀死进程）
 *   node selftest.mjs --keep           # 测试结束后不关闭自启动的服务器
 *
 * 覆盖流程：
 *   401 challenge → resource metadata → AS metadata → DCR → PKCE authorize（不跟随 302）
 *   → token 交换 → MCP initialize / notifications/initialized / tools/list / tools/call（echo/add/whoami）
 *   → ping → 会话缺失 400 → 无效 token 401 → refresh（轮换 + 旧 token 401）→ 负例（错误 verifier / 码复用 / 404 / 405 / 400）
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(HERE, 'server.mjs');

/* ──────────────────────────── 断言工具 ──────────────────────────── */

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  assert(same, `${label} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

function assertIncludes(haystack, needle, label) {
  assert(
    typeof haystack === 'string' && haystack.includes(needle),
    `${label} 期望包含 ${JSON.stringify(needle)}，实际 ${JSON.stringify(haystack)}`,
  );
}

const results = [];
let stepIndex = 0;

async function step(name, fn) {
  stepIndex += 1;
  const label = `${String(stepIndex).padStart(2, '0')}. ${name}`;
  try {
    const detail = await fn();
    results.push({ label, ok: true, detail });
    console.log(`PASS  ${label}${detail ? `  — ${detail}` : ''}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ label, ok: false, detail: message });
    console.log(`FAIL  ${label}  — ${message}`);
  }
}

/* ──────────────────────────── 启动 / 停止服务器 ──────────────────────────── */

/** 拉起 server.mjs，等它打印 "listening on <base>" */
function startServer(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', MOCK_OAUTH_QUIET: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let settled = false;
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`服务器 10s 内未就绪。stdout=${stdout} stderr=${stderr}`));
    }, 10_000);

    const onData = (chunk) => {
      stdout += chunk.toString();
      const match = /listening on (\S+)/.exec(stdout);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ base: match[1].replace(/\/+$/, ''), child });
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`服务器提前退出 code=${code} signal=${signal} stderr=${stderr}`));
    });
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve();
    }, 3000).unref();
  });
}

/** 探测一个空闲端口 */
function pickFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** 轮询 /health 直到服务可用 */
async function waitForHealth(base, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return true;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`轮询 ${base}/health 超时：${lastError?.message ?? 'no response'}`);
}

/**
 * 同进程启动服务（当前进程无法 spawn 子进程时的兜底，例如受限沙箱环境）。
 * 直接 import server.mjs，由它自己 listen，然后通过 /health 等待就绪。
 */
async function startInProcess(port) {
  const listenPort = port ?? (await pickFreePort());
  process.env.HOST = '127.0.0.1';
  process.env.PORT = String(listenPort);
  process.env.MOCK_OAUTH_QUIET = '1';
  const base = `http://127.0.0.1:${listenPort}`;
  await import(new URL('./server.mjs', import.meta.url).href);
  await waitForHealth(base);
  return { base, child: null, inProcess: true };
}

/* ──────────────────────────── HTTP 小工具 ──────────────────────────── */

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (input) => crypto.createHash('sha256').update(input, 'utf8').digest();
const newVerifier = () => b64url(crypto.randomBytes(32));
const challengeOf = (verifier) => b64url(sha256(verifier));

async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`响应体不是 JSON: ${text.slice(0, 200)}`);
  }
}

/* ──────────────────────────── 参数解析 ──────────────────────────── */

function parseArgs(argv) {
  const opts = { base: null, port: null, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') opts.base = argv[++i];
    else if (arg.startsWith('--base=')) opts.base = arg.slice('--base='.length);
    else if (arg === '--port') opts.port = Number.parseInt(argv[++i], 10);
    else if (arg.startsWith('--port=')) opts.port = Number.parseInt(arg.slice('--port='.length), 10);
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('用法: node selftest.mjs [--base <url>] [--port <n>] [--keep]');
      process.exit(0);
    } else {
      console.error(`未知参数: ${arg}`);
      process.exit(2);
    }
  }
  if (opts.base) opts.base = opts.base.replace(/\/+$/, '');
  return opts;
}

/* ──────────────────────────── 主流程 ──────────────────────────── */

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  let base = opts.base;
  let child = null;
  let inProcess = false;

  if (!base) {
    // 优先拉起独立子进程（默认端口 8787，被占用则退化为系统分配端口）；
    // 若环境不允许 spawn（例如受限沙箱），退回同进程启动。
    try {
      try {
        const started = await startServer(opts.port ?? 8787);
        base = started.base;
        child = started.child;
      } catch (err) {
        if (opts.port) throw err;
        const note = err instanceof Error ? err.message.split('\n')[0] : String(err);
        console.log(`INFO  子进程 8787 启动失败（${note}），改用系统分配端口重试`);
        const started = await startServer(0);
        base = started.base;
        child = started.child;
      }
    } catch (err) {
      const note = err instanceof Error ? err.message.split('\n')[0] : String(err);
      console.log(`INFO  无法 spawn 子进程（${note}），改为同进程启动服务器`);
      const started = await startInProcess(opts.port ?? null);
      base = started.base;
      inProcess = true;
    }
    console.log(`INFO  已启动测试服务器: ${base}${inProcess ? ' (同进程)' : ' (子进程)'}`);
  } else {
    console.log(`INFO  使用已运行的服务器: ${base}`);
  }

  // 辅助：带 token / 会话的 MCP JSON-RPC 调用
  const mcpUrl = `${base}/mcp`;
  let rpcId = 0;
  async function rpc(method, params, { token, session } = {}) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (session) headers['mcp-session-id'] = session;
    rpcId += 1;
    const body = { jsonrpc: '2.0', id: rpcId, method };
    if (params !== undefined) body.params = params;
    const res = await fetch(mcpUrl, { method: 'POST', headers, body: JSON.stringify(body) });
    const json = await readJson(res);
    return { res, json };
  }

  const ctx = { base };

  /* 1) 未认证请求：401 + WWW-Authenticate challenge */
  await step('MCP 未带 token → 401 + WWW-Authenticate(resource_metadata)', async () => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      redirect: 'manual',
    });
    assertEqual(res.status, 401, 'HTTP status');
    const header = res.headers.get('www-authenticate') ?? '';
    assertIncludes(header, 'Bearer', 'WWW-Authenticate 前缀');
    assertIncludes(header, 'resource_metadata="', 'WWW-Authenticate 含 resource_metadata');
    const match = /resource_metadata="([^"]+)"/.exec(header);
    ctx.resourceMetadataUrl = match[1];
    return header.trim();
  });

  /* 2) Protected Resource Metadata */
  await step('GET /.well-known/oauth-protected-resource 返回正确元数据', async () => {
    assert(ctx.resourceMetadataUrl, '前置步骤未拿到 resource_metadata URL');
    const res = await fetch(ctx.resourceMetadataUrl);
    assertEqual(res.status, 200, 'HTTP status');
    const meta = await readJson(res);
    assertEqual(meta.resource, `${base}/mcp`, 'resource');
    assert(Array.isArray(meta.authorization_servers) && meta.authorization_servers.length > 0, 'authorization_servers 不能为空');
    assertEqual(meta.authorization_servers[0], base, 'authorization_servers[0]');
    assertEqual(meta.scopes_supported, ['mcp.read', 'mcp.write'], 'scopes_supported');
    ctx.issuer = meta.authorization_servers[0].replace(/\/+$/, '');
    return `resource=${meta.resource}`;
  });

  /* 3) AS Metadata */
  await step('GET /.well-known/oauth-authorization-server 返回完整端点', async () => {
    const res = await fetch(new URL('/.well-known/oauth-authorization-server', ctx.issuer));
    assertEqual(res.status, 200, 'HTTP status');
    const meta = await readJson(res);
    assertEqual(meta.issuer, base, 'issuer');
    assertEqual(meta.authorization_endpoint, `${base}/authorize`, 'authorization_endpoint');
    assertEqual(meta.token_endpoint, `${base}/token`, 'token_endpoint');
    assertEqual(meta.registration_endpoint, `${base}/register`, 'registration_endpoint');
    assertEqual(meta.response_types_supported, ['code'], 'response_types_supported');
    assertEqual(meta.grant_types_supported, ['authorization_code', 'refresh_token'], 'grant_types_supported');
    assertEqual(meta.code_challenge_methods_supported, ['S256'], 'code_challenge_methods_supported');
    assertEqual(meta.token_endpoint_auth_methods_supported, ['none'], 'token_endpoint_auth_methods_supported');
    ctx.asMeta = meta;
    return 'endpoints OK';
  });

  /* 4) 动态客户端注册 */
  await step('POST /register 完成动态客户端注册（201）', async () => {
    const redirectUri = 'http://127.0.0.1:8799/oauth/callback';
    const res = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'mock-oauth-selftest',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      }),
    });
    assertEqual(res.status, 201, 'HTTP status');
    const client = await readJson(res);
    assert(typeof client.client_id === 'string' && client.client_id.length > 0, 'client_id 缺失');
    assertEqual(client.redirect_uris, [redirectUri], 'redirect_uris');
    assertEqual(client.token_endpoint_auth_method, 'none', 'token_endpoint_auth_method');
    assert(Array.isArray(client.grant_types) && client.grant_types.includes('authorization_code'), 'grant_types 缺失');
    assert(Array.isArray(client.response_types) && client.response_types.includes('code'), 'response_types 缺失');
    ctx.client = client;
    ctx.redirectUri = redirectUri;
    return `client_id=${client.client_id}`;
  });

  /* 5) 生成 PKCE */
  await step('生成 PKCE code_verifier / S256 code_challenge', async () => {
    ctx.verifier = newVerifier();
    ctx.challenge = challengeOf(ctx.verifier);
    assertEqual(ctx.verifier.length, 43, 'verifier 长度');
    assert(/^[A-Za-z0-9_-]{43}$/.test(ctx.challenge), 'challenge 不是 43 位 base64url');
    return `challenge=${ctx.challenge.slice(0, 12)}…`;
  });

  /** 走一次 /authorize，拿到授权码（不跟随 302） */
  async function authorize({ scope = 'mcp.read mcp.write', state = 'st-' + crypto.randomBytes(6).toString('hex'), challenge = ctx.challenge } = {}) {
    const url = new URL('/authorize', ctx.issuer);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', ctx.client.client_id);
    url.searchParams.set('redirect_uri', ctx.redirectUri);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('scope', scope);
    url.searchParams.set('state', state);
    url.searchParams.set('resource', `${base}/mcp`);
    const res = await fetch(url, { redirect: 'manual' });
    const location = res.headers.get('location');
    return { res, location, state };
  }

  /* 6) /authorize 302 发码 */
  await step('GET /authorize → 302 且 location 携带 code/state', async () => {
    const { res, location, state } = await authorize();
    assertEqual(res.status, 302, 'HTTP status');
    assert(location, '缺少 location 响应头');
    const loc = new URL(location);
    assertEqual(loc.origin + loc.pathname, ctx.redirectUri, '回跳地址');
    const code = loc.searchParams.get('code');
    assert(code, 'location 中没有 code');
    assertEqual(loc.searchParams.get('state'), state, 'state 回显');
    ctx.code = code;
    ctx.authorizeLocation = location;
    return `302 → ${loc.origin}${loc.pathname}?code=…`;
  });

  /* 7) token 交换 */
  await step('POST /token (authorization_code + PKCE) 签发令牌', async () => {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: ctx.code,
      client_id: ctx.client.client_id,
      redirect_uri: ctx.redirectUri,
      code_verifier: ctx.verifier,
    });
    const res = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    assertEqual(res.status, 200, 'HTTP status');
    const tokens = await readJson(res);
    assertEqual(tokens.token_type, 'Bearer', 'token_type');
    assertEqual(tokens.expires_in, 120, 'expires_in');
    assert(typeof tokens.access_token === 'string' && tokens.access_token.length > 0, 'access_token 缺失');
    assert(typeof tokens.refresh_token === 'string' && tokens.refresh_token.length > 0, 'refresh_token 缺失');
    assertIncludes(tokens.scope, 'mcp.read', 'scope');
    ctx.tokens = tokens;
    return `access_token=${tokens.access_token.slice(0, 10)}… expires_in=${tokens.expires_in}`;
  });

  /* 8) initialize */
  await step('POST /mcp initialize → 回显协议版本、capabilities.tools、Mcp-Session-Id', async () => {
    const session = ctx.tokens?.access_token;
    const { res, json } = await rpc(
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock-oauth-selftest', version: '1.0.0' } },
      { token: session },
    );
    assertEqual(res.status, 200, 'HTTP status');
    assertIncludes(res.headers.get('content-type') ?? '', 'application/json', 'content-type');
    const sid = res.headers.get('mcp-session-id');
    assert(typeof sid === 'string' && sid.length > 0, '缺少 Mcp-Session-Id 响应头');
    assertEqual(json?.result?.protocolVersion, '2025-06-18', 'protocolVersion');
    assert(json?.result?.capabilities?.tools, 'capabilities.tools 缺失');
    assertEqual(json?.result?.serverInfo, { name: 'mock-oauth-mcp', version: '1.0.0' }, 'serverInfo');
    ctx.session = sid;
    return `session=${sid.slice(0, 8)}… protocolVersion=${json.result.protocolVersion}`;
  });

  /* 9) notifications/initialized */
  await step('POST /mcp notifications/initialized → 202 且无响应体', async () => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ctx.tokens.access_token}`,
        'mcp-session-id': ctx.session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assertEqual(res.status, 202, 'HTTP status');
    const text = await res.text();
    assertEqual(text, '', '通知响应体');
    return '202 Accepted';
  });

  /* 10) tools/list */
  await step('POST /mcp tools/list → 暴露 echo / whoami / add', async () => {
    const { res, json } = await rpc('tools/list', {}, { token: ctx.tokens.access_token, session: ctx.session });
    assertEqual(res.status, 200, 'HTTP status');
    const tools = json?.result?.tools;
    assert(Array.isArray(tools), 'result.tools 不是数组');
    const names = tools.map((t) => t.name).sort();
    assertEqual(names, ['add', 'echo', 'whoami'], '工具列表');
    for (const tool of tools) {
      assert(tool.inputSchema && tool.inputSchema.type === 'object', `${tool.name} 缺少 inputSchema`);
    }
    return names.join(', ');
  });

  /* 11) tools/call echo */
  await step('tools/call echo 返回原文', async () => {
    const message = '你好，MCP OAuth！';
    const { res, json } = await rpc(
      'tools/call',
      { name: 'echo', arguments: { message } },
      { token: ctx.tokens.access_token, session: ctx.session },
    );
    assertEqual(res.status, 200, 'HTTP status');
    assertEqual(json?.result?.content?.[0]?.text, message, 'echo 文本');
    assertEqual(json?.result?.isError, false, 'isError');
    return `echo → ${message}`;
  });

  /* 12) tools/call add */
  await step('tools/call add(2, 3) 返回 5', async () => {
    const { res, json } = await rpc(
      'tools/call',
      { name: 'add', arguments: { a: 2, b: 3 } },
      { token: ctx.tokens.access_token, session: ctx.session },
    );
    assertEqual(res.status, 200, 'HTTP status');
    assertEqual(json?.result?.content?.[0]?.text, '5', 'add 结果');
    return 'add(2,3) = 5';
  });

  /* 13) tools/call whoami */
  await step('tools/call whoami 返回 token 对应授权主体', async () => {
    const { res, json } = await rpc(
      'tools/call',
      { name: 'whoami', arguments: {} },
      { token: ctx.tokens.access_token, session: ctx.session },
    );
    assertEqual(res.status, 200, 'HTTP status');
    assertEqual(json?.result?.content?.[0]?.text, 'demo@example.com', 'whoami 主体');
    return 'whoami → demo@example.com';
  });

  /* 14) ping */
  await step('ping 返回空结果对象', async () => {
    const { res, json } = await rpc('ping', {}, { token: ctx.tokens.access_token, session: ctx.session });
    assertEqual(res.status, 200, 'HTTP status');
    assertEqual(json, { jsonrpc: '2.0', id: json.id, result: {} }, 'ping 响应');
    return '{}';
  });

  /* 15) 未知协议版本回退 */
  await step('initialize 未知 protocolVersion → 回退 2025-06-18', async () => {
    const { res, json } = await rpc(
      'initialize',
      { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'selftest-legacy', version: '0.0.1' } },
      { token: ctx.tokens.access_token },
    );
    assertEqual(res.status, 200, 'HTTP status');
    assertEqual(json?.result?.protocolVersion, '2025-06-18', 'protocolVersion 回退');
    // 顺手结束这个多余会话
    const extraSession = res.headers.get('mcp-session-id');
    if (extraSession) {
      await fetch(mcpUrl, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${ctx.tokens.access_token}`, 'mcp-session-id': extraSession },
      }).catch(() => {});
    }
    return 'fallback=2025-06-18';
  });

  /* 16) 缺少会话头 → 400 */
  await step('tools/list 缺少 Mcp-Session-Id → 400', async () => {
    const { res, json } = await rpc('tools/list', {}, { token: ctx.tokens.access_token });
    assertEqual(res.status, 400, 'HTTP status');
    assert(json?.error?.code === -32000, `JSON-RPC error.code 期望 -32000，实际 ${json?.error?.code}`);
    return '400 Bad Request';
  });

  /* 17) 无效 token → 401 */
  await step('无效 access_token → 401 且带 challenge 头', async () => {
    const { res } = await rpc('ping', {}, { token: 'at_definitely_invalid', session: ctx.session });
    assertEqual(res.status, 401, 'HTTP status');
    assertIncludes(res.headers.get('www-authenticate') ?? '', 'resource_metadata', 'WWW-Authenticate');
    return '401 invalid_token';
  });

  /* 18) refresh token 轮换 + 旧 access token 失效 */
  await step('refresh_token 换发新令牌并轮换，旧 access_token → 401', async () => {
    const oldAccess = ctx.tokens.access_token;
    const oldRefresh = ctx.tokens.refresh_token;
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: oldRefresh,
      client_id: ctx.client.client_id,
    });
    const res = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    assertEqual(res.status, 200, 'HTTP status');
    const fresh = await readJson(res);
    assert(fresh.access_token && fresh.access_token !== oldAccess, 'access_token 未变化');
    assert(fresh.refresh_token && fresh.refresh_token !== oldRefresh, 'refresh_token 未轮换');
    assertEqual(fresh.expires_in, 120, 'expires_in');

    // 旧 access token 必须立刻失效
    const stale = await rpc('ping', {}, { token: oldAccess, session: ctx.session });
    assertEqual(stale.res.status, 401, '旧 access_token 的 HTTP status');

    // 新 access token 可用
    const ok = await rpc('ping', {}, { token: fresh.access_token, session: ctx.session });
    assertEqual(ok.res.status, 200, '新 access_token 的 HTTP status');

    ctx.tokens = fresh;
    return `rotated: ${oldAccess.slice(0, 8)}… → ${fresh.access_token.slice(0, 8)}…（旧 token 401）`;
  });

  /* 19) 错误 code_verifier → invalid_grant */
  await step('错误 code_verifier → 400 invalid_grant', async () => {
    const auth = await authorize();
    const loc = new URL(auth.location);
    const code = loc.searchParams.get('code');
    assert(code, '未拿到新授权码');
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: ctx.client.client_id,
      redirect_uri: ctx.redirectUri,
      code_verifier: newVerifier(), // 故意用错的 verifier
    });
    const res = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    assertEqual(res.status, 400, 'HTTP status');
    const body = await readJson(res);
    assertEqual(body.error, 'invalid_grant', 'error');
    return '400 invalid_grant';
  });

  /* 20) 授权码一次性（复用 → invalid_grant） */
  await step('重复使用同一授权码 → 400 invalid_grant', async () => {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: ctx.code,
      client_id: ctx.client.client_id,
      redirect_uri: ctx.redirectUri,
      code_verifier: ctx.verifier,
    });
    const res = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    assertEqual(res.status, 400, 'HTTP status');
    const body = await readJson(res);
    assertEqual(body.error, 'invalid_grant', 'error');
    return '400 invalid_grant（一次性）';
  });

  /* 21) 未知路径 404 */
  await step('未知路径 → 404', async () => {
    const res = await fetch(`${base}/no-such-endpoint`);
    assertEqual(res.status, 404, 'HTTP status');
    const body = await readJson(res);
    assertEqual(body.error, 'not_found', 'error');
    return '404 not_found';
  });

  /* 22) 方法不允许 405 */
  await step('GET /mcp → 405（Allow: POST, DELETE）', async () => {
    const res = await fetch(mcpUrl);
    assertEqual(res.status, 405, 'HTTP status');
    assertIncludes(res.headers.get('allow') ?? '', 'POST', 'Allow 头');
    return '405 method_not_allowed';
  });

  /* 23) JSON 解析错误 400 */
  await step('POST /mcp 非法 JSON → 400 Parse error', async () => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ctx.tokens.access_token}`,
        'mcp-session-id': ctx.session,
      },
      body: '{"jsonrpc":"2.0", id:1, ',
    });
    assertEqual(res.status, 400, 'HTTP status');
    const body = await readJson(res);
    assertEqual(body?.error?.code, -32700, 'error.code');
    return '400 -32700';
  });

  /* 24) 未知工具 → JSON-RPC 错误 */
  await step('tools/call 未知工具 → JSON-RPC -32602', async () => {
    const { res, json } = await rpc('tools/call', { name: 'nope', arguments: {} }, { token: ctx.tokens.access_token, session: ctx.session });
    assertEqual(res.status, 200, 'HTTP status');
    assertEqual(json?.error?.code, -32602, 'error.code');
    return '-32602 unknown tool';
  });

  /* ── 汇总 ── */
  const failed = results.filter((r) => !r.ok);
  const passed = results.length - failed.length;
  console.log('');
  console.log(`结果: ${passed}/${results.length} 项通过，失败 ${failed.length} 项`);
  if (failed.length) {
    for (const item of failed) console.log(`  FAILED  ${item.label}  — ${item.detail}`);
  }
  console.log(failed.length ? '自检失败' : '自检全部通过 ✅');

  if (child) {
    if (opts.keep) {
      console.log(`INFO  --keep 生效，服务器仍在运行: ${base} (pid=${child.pid})`);
      child.unref();
      child.stdout?.destroy();
      child.stderr?.destroy();
      return failed.length ? 1 : 0;
    }
    await stopServer(child);
    console.log('INFO  已停止测试服务器');
  } else if (inProcess) {
    if (opts.keep) {
      console.log(`INFO  --keep 生效，同进程服务器仍在运行: ${base}（Ctrl+C 退出）`);
      keepAlive = true;
      return failed.length ? 1 : 0;
    }
    console.log('INFO  同进程服务器随脚本退出');
  }

  return failed.length ? 1 : 0;
}

let exitCode = 1;
let keepAlive = false;
try {
  exitCode = await main();
} catch (err) {
  console.error(`自检异常终止: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  exitCode = 1;
}
if (keepAlive) {
  // --keep + 同进程：脚本返回后仍保持进程存活（服务器事件循环在跑）
} else {
  process.exit(exitCode);
}
