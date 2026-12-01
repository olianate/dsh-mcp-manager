/**
 * A small standalone MCP probe plus OAuth discovery helpers.
 *
 * The probe deliberately does not reuse the live client instances: "test this
 * server" must work for a disabled or not-yet-connected entry, must report an
 * authentication challenge instead of a bare connection failure, and must not
 * disturb tools the model can already call.
 */

const PROBE_VERSION = '2025-06-18'
const CLIENT_INFO = { name: 'dsh-mcp-manager', version: '2.0.0' }
const DEFAULT_TIMEOUT_MS = 20000

/** An MCP endpoint answered an OAuth challenge instead of a session. */
export class ProbeAuthorizationRequired extends Error {
  /**
   * @param {string} message - diagnostic text.
   * @param {{ challenge?: string, resourceMetadata?: string, scope?: string }} details - parsed challenge.
   */
  constructor(message, details = {}) {
    super(message)
    this.name = 'ProbeAuthorizationRequired'
    this.challenge = details.challenge
    this.resourceMetadata = details.resourceMetadata
    this.scope = details.scope
  }
}

/**
 * Parse the parameters of a `WWW-Authenticate: Bearer ...` header.
 * @param {string | null} header - raw header value.
 * @returns {{ scheme?: string, challenge: string, resourceMetadata?: string, scope?: string }}
 */
export function parseAuthenticateHeader(header) {
  const value = header ?? ''
  const parameters = {}
  const pattern = /([A-Za-z0-9_]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^,\s]+)/g
  let match
  while ((match = pattern.exec(value)) !== null) {
    const raw = match[2]
    parameters[match[1].toLowerCase()] = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : raw
  }
  return {
    challenge: value,
    resourceMetadata: parameters.resource_metadata,
    scope: parameters.scope,
  }
}

function isJsonRpcResponse(candidate) {
  return candidate !== null && typeof candidate === 'object' && (candidate.result !== undefined || candidate.error !== undefined)
}

function jsonRpcErrorText(candidate) {
  const error = candidate?.error
  if (error === undefined || error === null) return '未知错误'
  if (typeof error === 'string') return error
  return String(error.message ?? error.code ?? JSON.stringify(error))
}

/**
 * Read the next JSON-RPC payload from a fetch body that is either plain JSON or
 * a server-sent event stream (Streamable HTTP allows both for one request).
 * @param {Response} response - initialize or list response.
 * @returns {Promise<any>} parsed JSON-RPC payload.
 */
async function readRpcPayload(response) {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const text = await response.text()
  if (contentType.includes('text/event-stream')) {
    const events = []
    let current = []
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) current.push(line.slice(5).trimStart())
      else if (line.trim() === '' && current.length > 0) {
        events.push(current.join('\n'))
        current = []
      }
    }
    if (current.length > 0) events.push(current.join('\n'))
    for (const event of events) {
      try {
        const payload = JSON.parse(event)
        if (isJsonRpcResponse(payload)) return payload
      } catch {
        // Not a JSON-RPC frame (for example a keep-alive comment); keep scanning.
      }
    }
    throw new Error(`SSE 响应中没有 JSON-RPC 结果：${text.slice(0, 300)}`)
  }
  const trimmed = text.trim()
  if (trimmed === '') return {}
  return JSON.parse(trimmed)
}

/**
 * Probe one Streamable HTTP MCP endpoint.
 * @param {{ url: string, headers?: Record<string, string>, timeoutMs?: number }} options - target and budget.
 * @returns {Promise<object>} probe result shaped like the UI expects.
 */
export async function probeStreamableHttp(options) {
  const startedAt = Date.now()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const headers = {
    accept: 'application/json, text/event-stream',
    ...options.headers,
  }
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    const initialize = await fetch(options.url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: PROBE_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      }),
      signal,
      redirect: 'follow',
    })

    if (initialize.status === 401 || initialize.status === 403) {
      const parsed = parseAuthenticateHeader(initialize.headers.get('www-authenticate'))
      throw new ProbeAuthorizationRequired('服务器要求授权', parsed)
    }
    if (!initialize.ok) {
      throw new Error(`HTTP ${initialize.status} ${initialize.statusText}`)
    }

    const sessionId = initialize.headers.get('mcp-session-id') ?? undefined
    const payload = await readRpcPayload(initialize)
    if (payload.error !== undefined) throw new Error(jsonRpcErrorText(payload))
    const serverInfo = payload.result?.serverInfo
    const protocolVersion = payload.result?.protocolVersion

    const sessionHeaders = { ...headers, ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }) }
    await fetch(options.url, {
      method: 'POST',
      headers: { ...sessionHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal,
    }).catch(() => undefined)

    const listed = await fetch(options.url, {
      method: 'POST',
      headers: { ...sessionHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      signal,
    })
    const listPayload = listed.ok ? await readRpcPayload(listed) : {}
    if (listPayload.error !== undefined) throw new Error(jsonRpcErrorText(listPayload))
    const tools = Array.isArray(listPayload.result?.tools) ? listPayload.result.tools : []
    const truncated = listPayload.result?.nextCursor !== undefined

    return {
      ok: true,
      serverInfo: serverInfo === undefined ? undefined : { name: serverInfo.name, version: serverInfo.version },
      protocolVersion,
      toolNames: tools.map((tool) => String(tool?.name ?? '')).filter((name) => name !== ''),
      truncated,
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    if (error instanceof ProbeAuthorizationRequired) {
      return {
        ok: false,
        stage: 'auth',
        message: error.message,
        resourceMetadata: error.resourceMetadata,
        scope: error.scope,
        durationMs: Date.now() - startedAt,
      }
    }
    return {
      ok: false,
      stage: 'connect',
      message: String(error?.message ?? error),
      durationMs: Date.now() - startedAt,
    }
  }
}

/**
 * Probe one stdio MCP server by speaking newline-delimited JSON-RPC.
 * @param {{ command: string, args?: string[], env?: Record<string, string>, cwd?: string, timeoutMs?: number }} options
 * @returns {Promise<object>} probe result shaped like the UI expects.
 */
export async function probeStdio(options) {
  const startedAt = Date.now()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const { spawn } = await import('node:child_process')
  return await new Promise((resolve) => {
    let settled = false
    let stdoutBuffer = ''
    let stderrText = ''
    let child
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child?.kill()
      } catch {
        // already gone
      }
      resolve({ ...result, durationMs: Date.now() - startedAt })
    }
    const timer = setTimeout(() => finish({ ok: false, stage: 'connect', message: `启动超时（${timeoutMs} ms）` }), timeoutMs)

    try {
      child = spawn(options.command, options.args ?? [], {
        env: { ...process.env, ...(options.env ?? {}) },
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      finish({ ok: false, stage: 'connect', message: String(error?.message ?? error) })
      return
    }

    const send = (message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk
      let newline = stdoutBuffer.indexOf('\n')
      while (newline !== -1) {
        const line = stdoutBuffer.slice(0, newline).trim()
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        newline = stdoutBuffer.indexOf('\n')
        if (line === '') continue
        let payload
        try {
          payload = JSON.parse(line)
        } catch {
          continue
        }
        if (payload.id === 1) {
          if (payload.error !== undefined) {
            finish({ ok: false, stage: 'connect', message: jsonRpcErrorText(payload) })
            return
          }
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
          continue
        }
        if (payload.id === 2) {
          if (payload.error !== undefined) {
            finish({ ok: false, stage: 'list', message: jsonRpcErrorText(payload) })
            return
          }
          const tools = Array.isArray(payload.result?.tools) ? payload.result.tools : []
          finish({
            ok: true,
            toolNames: tools.map((tool) => String(tool?.name ?? '')).filter((name) => name !== ''),
            truncated: payload.result?.nextCursor !== undefined,
          })
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderrText = `${stderrText}${chunk}`.slice(-2000)
    })
    child.on('error', (error) => finish({ ok: false, stage: 'connect', message: String(error?.message ?? error) }))
    child.on('exit', (code) => {
      finish({
        ok: false,
        stage: 'connect',
        message: `进程已退出（code ${code}）${stderrText.trim() === '' ? '' : `：${stderrText.trim().split('\n').slice(-3).join(' ')}`}`,
      })
    })

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROBE_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    })
  })
}

/**
 * Probe a stored entry through the transport it declares.
 * @param {object} entry - normalized server entry.
 * @param {{ headers?: Record<string, string>, timeoutMs?: number }} [options] - resolved headers.
 * @returns {Promise<object>} probe result.
 */
export async function probeEntry(entry, options = {}) {
  const timeoutMs = options.timeoutMs ?? entry.startupTimeoutMs ?? DEFAULT_TIMEOUT_MS
  if (entry.transport === 'stdio') {
    return probeStdio({ command: entry.command, args: entry.args, env: entry.env, cwd: entry.cwd, timeoutMs })
  }
  const headers = { ...(entry.headers ?? {}), ...(options.headers ?? {}) }
  return probeStreamableHttp({ url: entry.url, headers, timeoutMs })
}

/**
 * Fetch JSON, reporting HTTP failures with their status text.
 * @param {string} url - absolute URL.
 * @param {{ timeoutMs?: number }} [options] - budget.
 * @returns {Promise<any>} parsed JSON body.
 */
export async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText} (${url})`)
  return await response.json()
}

/** Candidate well-known locations for one metadata document. */
function wellKnownCandidates(issuer, suffix, suffixFirst) {
  const parsed = new URL(issuer)
  const path = parsed.pathname.replace(/\/$/, '')
  const origin = parsed.origin
  const inserted = `${origin}/.well-known/${suffix}${path}`
  const appended = `${origin}/.well-known/${suffix}${path === '' ? '' : path}`
  const atOrigin = `${origin}/.well-known/${suffix}`
  return suffixFirst ? [inserted, atOrigin, appended] : [atOrigin, inserted]
}

/** Fetch the first metadata document that answers. */
async function firstJson(candidates) {
  const failures = []
  for (const candidate of candidates) {
    try {
      const document = await fetchJson(candidate)
      return { document, url: candidate }
    } catch (error) {
      failures.push(`${candidate}: ${String(error?.message ?? error)}`)
    }
  }
  throw new Error(`无法读取元数据：${failures.join('；')}`)
}

/**
 * Discover the authorization server that protects an MCP endpoint (RFC 9728 + 8414).
 * @param {{ url: string, headers?: Record<string, string>, authorizationServerUrl?: string }} options
 * @returns {Promise<object>} `{ resource, authorizationServer, resourceMetadata, metadata, challengeScope }`
 */
export async function discoverAuthorization(options) {
  const endpoint = new URL(options.url)
  const probe = await probeStreamableHttp({ url: endpoint.toString(), headers: options.headers, timeoutMs: 15000 })

  let resourceMetadataUrl = probe.ok === false && probe.stage === 'auth' ? probe.resourceMetadata : undefined
  let resourceMetadata
  const resourceCandidates = []
  if (resourceMetadataUrl !== undefined) resourceCandidates.push(resourceMetadataUrl)
  resourceCandidates.push(
    `${endpoint.origin}/.well-known/oauth-protected-resource${endpoint.pathname.replace(/\/$/, '')}`,
    `${endpoint.origin}/.well-known/oauth-protected-resource`,
  )
  const resourceResult = await firstJson(resourceCandidates)
  resourceMetadata = resourceResult.document

  const authorizationServer =
    options.authorizationServerUrl ??
    (Array.isArray(resourceMetadata?.authorization_servers) ? resourceMetadata.authorization_servers[0] : undefined) ??
    endpoint.origin

  const asCandidates = [
    ...wellKnownCandidates(authorizationServer, 'oauth-authorization-server', true),
    ...wellKnownCandidates(authorizationServer, 'openid-configuration', true),
  ]
  const metadataResult = await firstJson(asCandidates)
  const metadata = metadataResult.document
  if (typeof metadata?.authorization_endpoint !== 'string' || typeof metadata?.token_endpoint !== 'string') {
    throw new Error('授权服务器元数据缺少 authorization_endpoint 或 token_endpoint')
  }

  return {
    resource: typeof resourceMetadata?.resource === 'string' ? resourceMetadata.resource : endpoint.toString(),
    authorizationServer,
    resourceMetadataUrl,
    resourceMetadata,
    metadata,
    metadataUrl: metadataResult.url,
    challengeScope: probe.ok === false && probe.stage === 'auth' ? probe.scope : undefined,
  }
}

/**
 * Register a public client dynamically (RFC 7591).
 * @param {object} input - registration request.
 * @returns {Promise<object>} registration response.
 */
export async function registerClient(input) {
  const response = await fetch(input.registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: input.clientName,
      redirect_uris: [input.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    }),
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) {
    throw new Error(`动态客户端注册失败：HTTP ${response.status} ${await response.text().catch(() => '')}`.slice(0, 400))
  }
  const registration = await response.json()
  if (typeof registration?.client_id !== 'string' || registration.client_id === '') {
    throw new Error('动态客户端注册未返回 client_id')
  }
  return registration
}

/**
 * Exchange an authorization code or refresh token at the token endpoint.
 * @param {object} input - token request.
 * @returns {Promise<object>} token response plus the absolute expiry instant.
 */
export async function requestToken(input) {
  const parameters = new URLSearchParams()
  parameters.set('grant_type', input.grantType)
  parameters.set('client_id', input.clientId)
  if (input.grantType === 'authorization_code') {
    parameters.set('code', input.code)
    parameters.set('code_verifier', input.codeVerifier)
  } else {
    parameters.set('refresh_token', input.refreshToken)
  }
  parameters.set('redirect_uri', input.redirectUri)
  if (input.resource !== undefined) parameters.set('resource', input.resource)
  if (input.clientSecret !== undefined) parameters.set('client_secret', input.clientSecret)

  const response = await fetch(input.tokenEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ...(input.clientSecret === undefined
        ? {}
        : { authorization: `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`).toString('base64')}` }),
    },
    body: parameters.toString(),
    signal: AbortSignal.timeout(20000),
  })
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    payload = undefined
  }
  if (!response.ok || payload === undefined || typeof payload.access_token !== 'string') {
    const detail = payload?.error_description ?? payload?.error ?? text.slice(0, 300)
    throw new Error(`令牌请求失败：HTTP ${response.status} ${detail}`)
  }
  const expiresIn = Number(payload.expires_in)
  return {
    ...payload,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + Math.round(expiresIn * 1000) : undefined,
  }
}
