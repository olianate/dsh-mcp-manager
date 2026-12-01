#!/usr/bin/env node
/**
 * mock-oauth-mcp —— 零依赖 mock 服务，同时扮演：
 *   1) MCP 服务器（Streamable HTTP 传输，端口 8787，路径 /mcp）
 *   2) OAuth 2.1 授权服务器（元数据 / DCR / authorize / token）
 *
 * 仅使用 node: 内置模块（node:http、node:crypto、node:url）。
 * 所有状态（client / code / access token / refresh token / session）都保存在内存，
 * 重启进程即完全重置。
 *
 * 环境变量：
 *   HOST               监听地址，默认 127.0.0.1
 *   PORT               监听端口，默认 8787（设为 0 则由系统分配）
 *   MOCK_OAUTH_QUIET   设为 1 时关闭请求日志
 */

import http from 'node:http';
import crypto from 'node:crypto';

/* ──────────────────────────── 配置 ──────────────────────────── */

const HOST = process.env.HOST ?? '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT ?? '8787', 10);
const QUIET = process.env.MOCK_OAUTH_QUIET === '1';

const ACCESS_TOKEN_TTL_S = 120; // access token 有效期（秒）
const REFRESH_TOKEN_TTL_S = 3600; // refresh token 有效期（秒）
const AUTH_CODE_TTL_MS = 60_000; // 授权码 60 秒过期
const MAX_BODY_BYTES = 1 << 20; // 请求体上限 1 MiB

const SUPPORTED_SCOPES = ['mcp.read', 'mcp.write'];
const DEFAULT_SCOPE = 'mcp.read';
const SUBJECT = 'demo@example.com'; // 固定的授权主体（whoami 返回它）

const PROTOCOL_VERSION_FALLBACK = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const SERVER_INFO = { name: 'mock-oauth-mcp', version: '1.0.0' };

// 监听成功后按真实端口修正（PORT=0 时尤其重要）
let BASE_URL = `http://${HOST}:${PORT}`;

/* ──────────────────────────── 内存状态 ──────────────────────────── */

/** @type {Map<string, any>} client_id -> 动态注册的客户端记录 */
const clients = new Map();
/** @type {Map<string, any>} code -> 授权码记录（一次性） */
const codes = new Map();
/** @type {Map<string, any>} access_token -> 令牌记录 */
const accessTokens = new Map();
/** @type {Map<string, any>} refresh_token -> 令牌记录 */
const refreshTokens = new Map();
/** @type {Map<string, any>} Mcp-Session-Id -> 会话记录 */
const sessions = new Map();

/* ──────────────────────────── 小工具 ──────────────────────────── */

const log = (...args) => {
  if (!QUIET) console.error('[mock-oauth-mcp]', ...args);
};

const now = () => Date.now();

const randomToken = (prefix) => prefix + crypto.randomBytes(32).toString('base64url');

const base64url = (buf) => Buffer.from(buf).toString('base64url');

const sha256 = (input) => crypto.createHash('sha256').update(input, 'utf8').digest();

/** 定长比较，避免时序侧信道 */
function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class HttpError extends Error {
  constructor(status, payload) {
    super(payload?.message ?? 'HttpError');
    this.status = status;
    this.payload = payload;
  }
}

/** 路径归一化：去掉尾部斜杠（根路径保留） */
function normalizePath(pathname) {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.replace(/\/+$/, '') || '/';
  return pathname;
}

/** 读取请求体（带大小上限） */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, { error: 'payload_too_large', error_description: '请求体超过 1 MiB' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 统一 JSON 响应 */
function sendJson(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

/** 空响应（202 / 204） */
function sendEmpty(res, status, headers = {}) {
  res.writeHead(status, { 'content-length': '0', ...headers });
  res.end();
}

function sendRedirect(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store', 'content-length': '0' });
  res.end();
}

/** 405：附带 Allow 头 */
function methodNotAllowed(res, allowed) {
  const allow = allowed.join(', ');
  sendJson(res, 405, { error: 'method_not_allowed', error_description: `该路径仅支持: ${allow}` }, { allow });
}

/* ──────────────────────────── 授权服务器：元数据 ──────────────────────────── */

function protectedResourceMetadata() {
  return {
    resource: `${BASE_URL}/mcp`,
    authorization_servers: [BASE_URL],
    scopes_supported: [...SUPPORTED_SCOPES],
  };
}

function authorizationServerMetadata() {
  return {
    issuer: BASE_URL,
    authorization_endpoint: `${BASE_URL}/authorize`,
    token_endpoint: `${BASE_URL}/token`,
    registration_endpoint: `${BASE_URL}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };
}

/* ──────────────────────────── 授权服务器：动态客户端注册 ──────────────────────────── */

async function handleRegister(req, res) {
  let meta;
  try {
    const raw = (await readBody(req)).toString('utf8');
    meta = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return sendJson(res, 400, {
      error: 'invalid_client_metadata',
      error_description: '请求体必须是合法 JSON',
    });
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return sendJson(res, 400, {
      error: 'invalid_client_metadata',
      error_description: '请求体必须是 JSON 对象',
    });
  }

  // redirect_uris 必填，且必须是绝对 http(s) URL、不得带 fragment
  const redirectUris = meta.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    return sendJson(res, 400, {
      error: 'invalid_redirect_uri',
      error_description: 'redirect_uris 必须是非空数组',
    });
  }
  for (const uri of redirectUris) {
    if (typeof uri !== 'string') {
      return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris 元素必须是字符串' });
    }
    let parsed;
    try {
      parsed = new URL(uri);
    } catch {
      return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: `无法解析的 redirect_uri: ${uri}` });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: `不支持的 redirect_uri 协议: ${parsed.protocol}` });
    }
    if (parsed.hash) {
      return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uri 不得包含 fragment' });
    }
  }

  // 本项目只支持公共客户端（none + PKCE）
  const authMethod = meta.token_endpoint_auth_method ?? 'none';
  if (authMethod !== 'none') {
    return sendJson(res, 400, {
      error: 'invalid_client_metadata',
      error_description: '仅支持 token_endpoint_auth_method="none"（公共客户端 + PKCE）',
    });
  }

  const grantTypes = Array.isArray(meta.grant_types) && meta.grant_types.length
    ? meta.grant_types
    : ['authorization_code', 'refresh_token'];
  if (grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
    return sendJson(res, 400, { error: 'invalid_client_metadata', error_description: '不支持的 grant_types' });
  }

  const responseTypes = Array.isArray(meta.response_types) && meta.response_types.length
    ? meta.response_types
    : ['code'];
  if (responseTypes.some((r) => r !== 'code')) {
    return sendJson(res, 400, { error: 'invalid_client_metadata', error_description: '仅支持 response_types=["code"]' });
  }

  const client = {
    client_id: `client_${crypto.randomBytes(12).toString('hex')}`,
    client_id_issued_at: Math.floor(now() / 1000),
    client_name: typeof meta.client_name === 'string' && meta.client_name ? meta.client_name : 'mock-oauth-client',
    redirect_uris: [...new Set(redirectUris)],
    token_endpoint_auth_method: 'none',
    grant_types: grantTypes,
    response_types: responseTypes,
  };
  clients.set(client.client_id, client);
  log(`client registered: ${client.client_id} (${client.redirect_uris.join(', ')})`);

  // RFC 7591：成功注册返回 201
  return sendJson(res, 201, client);
}

/* ──────────────────────────── 授权服务器：/authorize ──────────────────────────── */

function handleAuthorize(res, url) {
  const q = url.searchParams;
  const clientId = q.get('client_id');
  const redirectUri = q.get('redirect_uri');
  const state = q.get('state');

  // 先校验 client 与 redirect_uri；这两项不可信时不能回跳，直接返回 400
  const client = clientId ? clients.get(clientId) : undefined;
  if (!client) {
    return sendJson(res, 400, {
      error: 'invalid_client',
      error_description: '未知或缺失的 client_id（请先调用 /register 注册）',
    });
  }
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    return sendJson(res, 400, {
      error: 'invalid_request',
      error_description: 'redirect_uri 缺失或与注册时不一致',
    });
  }

  // redirect_uri 可信后，后续错误按 OAuth 规范回跳带 error 参数
  const redirectError = (error, description) => {
    const loc = new URL(redirectUri);
    loc.searchParams.set('error', error);
    if (description) loc.searchParams.set('error_description', description);
    if (state !== null) loc.searchParams.set('state', state);
    return sendRedirect(res, loc.toString());
  };

  if (q.get('response_type') !== 'code') {
    return redirectError('unsupported_response_type', '仅支持 response_type=code');
  }

  const codeChallenge = q.get('code_challenge');
  const codeChallengeMethod = q.get('code_challenge_method');
  if (!codeChallenge) {
    return redirectError('invalid_request', '缺少 code_challenge（PKCE 必填）');
  }
  if (codeChallengeMethod !== 'S256') {
    return redirectError('invalid_request', 'code_challenge_method 必须为 S256');
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return redirectError('invalid_request', 'code_challenge 不是合法的 base64url 编码');
  }

  const rawScope = (q.get('scope') ?? '').trim();
  const scopeList = rawScope ? rawScope.split(/\s+/) : [DEFAULT_SCOPE];
  const badScope = scopeList.find((s) => !SUPPORTED_SCOPES.includes(s));
  if (badScope) {
    return redirectError('invalid_scope', `不支持的 scope: ${badScope}`);
  }

  // 授权码：一次性，60 秒过期
  const code = randomToken('code_');
  codes.set(code, {
    code,
    clientId,
    redirectUri,
    codeChallenge,
    codeChallengeMethod: 'S256',
    scope: scopeList.join(' '),
    resource: q.get('resource') || `${BASE_URL}/mcp`,
    expiresAt: now() + AUTH_CODE_TTL_MS,
    used: false,
  });
  log(`authorize: 已为 ${clientId} 签发授权码（60s 有效）`);

  // 无人工交互：直接 302 回 redirect_uri
  const loc = new URL(redirectUri);
  loc.searchParams.set('code', code);
  if (state !== null) loc.searchParams.set('state', state);
  return sendRedirect(res, loc.toString());
}

/* ──────────────────────────── 令牌签发 ──────────────────────────── */

/**
 * 签发一对新令牌。familyId 用于把同一条授权链上的令牌串起来，
 * 刷新时据此把这一族的旧 access token 立即吊销（保证旧 token 401）。
 */
function issueTokenPair({ clientId, scope, familyId }) {
  const accessToken = randomToken('at_');
  accessTokens.set(accessToken, {
    token: accessToken,
    clientId,
    scope,
    subject: SUBJECT,
    familyId,
    expiresAt: now() + ACCESS_TOKEN_TTL_S * 1000,
  });

  const refreshToken = randomToken('rt_');
  refreshTokens.set(refreshToken, {
    token: refreshToken,
    clientId,
    scope,
    subject: SUBJECT,
    familyId,
    expiresAt: now() + REFRESH_TOKEN_TTL_S * 1000,
  });

  return { accessToken, refreshToken };
}

function tokenResponse({ accessToken, refreshToken, scope }) {
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_S,
    refresh_token: refreshToken,
    scope,
  };
}

function tokenError(res, error, description) {
  return sendJson(
    res,
    400,
    { error, ...(description ? { error_description: description } : {}) },
    { pragma: 'no-cache' },
  );
}

async function handleToken(req, res) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();

  let params;
  try {
    const raw = (await readBody(req)).toString('utf8');
    if (contentType.includes('application/json')) {
      params = raw.trim() ? JSON.parse(raw) : {};
      if (!params || typeof params !== 'object' || Array.isArray(params)) params = {};
    } else {
      // 规范要求 application/x-www-form-urlencoded
      params = Object.fromEntries(new URLSearchParams(raw));
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return tokenError(res, 'invalid_request', '无法解析 token 请求体');
  }

  const grantType = params.grant_type;
  const clientId = params.client_id;
  const client = typeof clientId === 'string' ? clients.get(clientId) : undefined;
  if (!client) {
    return tokenError(res, 'invalid_client', '未知或缺失的 client_id');
  }

  const noStore = { pragma: 'no-cache' };

  if (grantType === 'authorization_code') {
    const codeValue = typeof params.code === 'string' ? params.code : '';
    const record = codeValue ? codes.get(codeValue) : undefined;

    if (!record) return tokenError(res, 'invalid_grant', '授权码不存在或已被使用');
    if (record.used) {
      codes.delete(codeValue);
      return tokenError(res, 'invalid_grant', '授权码已被使用（一次性）');
    }
    if (record.expiresAt <= now()) {
      codes.delete(codeValue);
      return tokenError(res, 'invalid_grant', '授权码已过期');
    }
    if (record.clientId !== clientId) return tokenError(res, 'invalid_grant', 'client_id 与授权码不匹配');
    if (typeof params.redirect_uri !== 'string' || params.redirect_uri !== record.redirectUri) {
      return tokenError(res, 'invalid_grant', 'redirect_uri 与授权请求不一致');
    }

    const verifier = typeof params.code_verifier === 'string' ? params.code_verifier : '';
    if (!verifier) return tokenError(res, 'invalid_grant', '缺少 code_verifier');
    if (verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9_-]+$/.test(verifier)) {
      return tokenError(res, 'invalid_grant', 'code_verifier 格式不合法');
    }
    const computedChallenge = base64url(sha256(verifier));
    if (!timingSafeEqualStr(computedChallenge, record.codeChallenge)) {
      return tokenError(res, 'invalid_grant', 'code_verifier 与 code_challenge 不匹配');
    }

    // 授权码一次性：无论后续如何都立即作废
    record.used = true;
    codes.delete(codeValue);

    const familyId = crypto.randomUUID();
    const pair = issueTokenPair({ clientId, scope: record.scope, familyId });
    log(`token: authorization_code 换发成功（client=${clientId}, scope=${record.scope}）`);
    return sendJson(res, 200, tokenResponse({ ...pair, scope: record.scope }), noStore);
  }

  if (grantType === 'refresh_token') {
    const refreshValue = typeof params.refresh_token === 'string' ? params.refresh_token : '';
    const record = refreshValue ? refreshTokens.get(refreshValue) : undefined;

    if (!record) return tokenError(res, 'invalid_grant', 'refresh_token 无效或已被轮换');
    if (record.expiresAt <= now()) {
      refreshTokens.delete(refreshValue);
      return tokenError(res, 'invalid_grant', 'refresh_token 已过期');
    }
    if (record.clientId !== clientId) return tokenError(res, 'invalid_grant', 'client_id 与 refresh_token 不匹配');

    // 轮换 refresh token，并吊销同一家族的旧 access token
    refreshTokens.delete(refreshValue);
    for (const [token, entry] of accessTokens) {
      if (entry.familyId === record.familyId) accessTokens.delete(token);
    }

    const pair = issueTokenPair({ clientId, scope: record.scope, familyId: record.familyId });
    log(`token: refresh_token 轮换成功（client=${clientId}）`);
    return sendJson(res, 200, tokenResponse({ ...pair, scope: record.scope }), noStore);
  }

  return tokenError(res, 'unsupported_grant_type', `不支持的 grant_type: ${grantType ?? '(缺失)'}`);
}

/* ──────────────────────────── MCP：鉴权 ──────────────────────────── */

const WWW_AUTHENTICATE = () =>
  `Bearer resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource"`;

/** 从 Authorization: Bearer 中解析并校验 access token */
function authenticateBearer(req) {
  const header = String(req.headers.authorization ?? '').trim();
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return null;
  const token = match[1];
  const record = accessTokens.get(token);
  if (!record) return null;
  if (record.expiresAt <= now()) {
    accessTokens.delete(token);
    return null;
  }
  return record;
}

/* ──────────────────────────── MCP：工具 ──────────────────────────── */

const TOOLS = [
  {
    name: 'echo',
    description: '原样回显输入文本',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: '要回显的文本' } },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'whoami',
    description: '返回当前 access token 对应的授权主体（邮箱）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'add',
    description: '计算两个数字之和',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'number', description: '第一个加数' },
        b: { type: 'number', description: '第二个加数' },
      },
      required: ['a', 'b'],
      additionalProperties: false,
    },
  },
];

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** 执行工具，返回 MCP content[].text 文本；参数错误抛 RpcError(-32602) */
function runTool(name, args, auth) {
  switch (name) {
    case 'echo': {
      if (typeof args.message !== 'string') {
        throw new RpcError(-32602, '参数错误：message 必须是 string');
      }
      return args.message;
    }
    case 'whoami': {
      // 授权主体来自 access token 记录，而不是任意客户端输入
      return auth.subject;
    }
    case 'add': {
      const a = typeof args.a === 'string' && args.a.trim() !== '' ? Number(args.a) : args.a;
      const b = typeof args.b === 'string' && args.b.trim() !== '' ? Number(args.b) : args.b;
      if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
        throw new RpcError(-32602, '参数错误：a 与 b 必须是 number');
      }
      return String(a + b);
    }
    default:
      throw new RpcError(-32602, `未知工具: ${name}`);
  }
}

/* ──────────────────────────── MCP：HTTP 处理 ──────────────────────────── */

async function handleMcp(req, res) {
  // Streamable HTTP：我们只实现 POST。DELETE 用于客户端主动结束会话。
  if (req.method === 'DELETE') {
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string') sessions.delete(sessionId);
    return sendEmpty(res, 204);
  }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST', 'DELETE']);

  const auth = authenticateBearer(req);
  if (!auth) {
    // 401 challenge：客户端据此去发现 resource metadata 并走 OAuth 流程
    return sendJson(
      res,
      401,
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized: 需要有效的 Bearer access token' },
      },
      { 'www-authenticate': WWW_AUTHENTICATE() },
    );
  }

  let payload;
  try {
    const raw = (await readBody(req)).toString('utf8');
    if (!raw.trim()) throw new SyntaxError('empty body');
    payload = JSON.parse(raw);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    // JSON 解析错误 -> 400 + JSON-RPC Parse error
    return sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: 请求体不是合法 JSON' },
    });
  }

  if (Array.isArray(payload)) {
    return sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request: 不支持 JSON-RPC 批量请求' },
    });
  }
  if (!payload || typeof payload !== 'object' || typeof payload.method !== 'string') {
    return sendJson(res, 400, {
      jsonrpc: '2.0',
      id: payload?.id ?? null,
      error: { code: -32600, message: 'Invalid Request: 缺少 jsonrpc 2.0 或 method 字段' },
    });
  }

  const method = payload.method;
  const params = payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params)
    ? payload.params
    : {};

  // JSON-RPC 通知没有 id：按 MCP 约定返回 202 Accepted、空 body
  const isNotification = payload.id === undefined || payload.id === null;
  if (isNotification) {
    return sendEmpty(res, 202);
  }

  const requestId = payload.id;

  // 会话校验：initialize 之外都必须带上 initialize 返回的 Mcp-Session-Id
  if (method !== 'initialize') {
    const sessionId = req.headers['mcp-session-id'];
    const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
    if (!session) {
      return sendJson(res, 400, {
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32000, message: 'Bad Request: 缺少或无效的 Mcp-Session-Id（请先 initialize）' },
      });
    }
    session.lastSeen = now();
  }

  switch (method) {
    case 'initialize': {
      const sessionId = crypto.randomBytes(16).toString('hex');
      sessions.set(sessionId, {
        id: sessionId,
        createdAt: now(),
        lastSeen: now(),
        clientInfo: params.clientInfo ?? null,
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : null,
      });

      // 回显客户端请求的版本；不认识的版本退回 2025-06-18
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : PROTOCOL_VERSION_FALLBACK;

      return sendJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id: requestId,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        },
        { 'mcp-session-id': sessionId },
      );
    }

    case 'ping':
      return sendJson(res, 200, { jsonrpc: '2.0', id: requestId, result: {} });

    case 'tools/list':
      return sendJson(res, 200, { jsonrpc: '2.0', id: requestId, result: { tools: TOOLS } });

    case 'tools/call': {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments
        : {};
      try {
        const text = runTool(toolName, args, auth);
        return sendJson(res, 200, {
          jsonrpc: '2.0',
          id: requestId,
          result: { content: [{ type: 'text', text }], isError: false },
        });
      } catch (err) {
        if (err instanceof RpcError) {
          return sendJson(res, 200, { jsonrpc: '2.0', id: requestId, error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    }

    default:
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
  }
}

/* ──────────────────────────── 路由 ──────────────────────────── */

async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url ?? '/', BASE_URL);
  } catch {
    return sendJson(res, 400, { error: 'invalid_request', error_description: '无法解析请求 URL' });
  }
  const path = normalizePath(url.pathname);

  // OAuth 2.0 Protected Resource Metadata（RFC 9728）
  if (path === '/.well-known/oauth-protected-resource') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    return sendJson(res, 200, protectedResourceMetadata());
  }

  // OAuth 2.0 Authorization Server Metadata（RFC 8414）
  if (path === '/.well-known/oauth-authorization-server') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    return sendJson(res, 200, authorizationServerMetadata());
  }

  // 动态客户端注册（RFC 7591）
  if (path === '/register') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    return await handleRegister(req, res);
  }

  // 授权端点（无人工交互，直接 302 发码）
  if (path === '/authorize') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    return handleAuthorize(res, url);
  }

  // 令牌端点
  if (path === '/token') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    return await handleToken(req, res);
  }

  // MCP 端点（Streamable HTTP）
  if (path === '/mcp') return await handleMcp(req, res);

  // 简易健康检查，方便脚本判断服务就绪
  if (path === '/health') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    return sendJson(res, 200, { ok: true, base: BASE_URL, uptime: Math.round(process.uptime()) });
  }

  return sendJson(res, 404, { error: 'not_found', error_description: `未知路径: ${path}` });
}

/* ──────────────────────────── 启动 ──────────────────────────── */

const server = http.createServer((req, res) => {
  const startedAt = now();
  res.on('finish', () => {
    log(`${req.method} ${req.url} → ${res.statusCode} (${now() - startedAt}ms)`);
  });
  handleRequest(req, res).catch((err) => {
    if (err instanceof HttpError) {
      if (!res.headersSent) sendJson(res, err.status, err.payload);
      return;
    }
    log('unhandled error:', err?.stack ?? err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'internal_error', error_description: '服务内部错误' });
    }
  });
});

// 定期清理过期状态，避免长时间运行时内存膨胀
const sweeper = setInterval(() => {
  const t = now();
  for (const [code, rec] of codes) if (rec.expiresAt <= t || rec.used) codes.delete(code);
  for (const [token, rec] of accessTokens) if (rec.expiresAt <= t) accessTokens.delete(token);
  for (const [token, rec] of refreshTokens) if (rec.expiresAt <= t) refreshTokens.delete(token);
  for (const [sid, s] of sessions) if (t - s.lastSeen > 60 * 60 * 1000) sessions.delete(sid);
}, 60_000);
sweeper.unref();

server.on('error', (err) => {
  console.error(`[mock-oauth-mcp] 启动失败: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : PORT;
  BASE_URL = `http://${HOST}:${actualPort}`;
  // 就绪行（stdout，便于父进程/脚本解析）
  console.log(`[mock-oauth-mcp] listening on ${BASE_URL}`);
  console.log(`[mock-oauth-mcp] MCP endpoint: ${BASE_URL}/mcp`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    // 兜底：强制退出，避免残留连接阻塞
    setTimeout(() => process.exit(0), 500).unref();
  });
}
