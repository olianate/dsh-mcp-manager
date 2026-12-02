/**
 * OAuth 2.1 for MCP servers.
 *
 * The flow implemented here is the one MCP servers expect: discover the
 * protected-resource and authorization-server metadata, register a public
 * client dynamically, run authorization code + PKCE in the user's browser, and
 * keep the resulting grant in the credential store. The access token lives in a
 * credential reference (`MCP_OAUTH_…`) so the MCP client can read it through a
 * `${credential:…}` template, and the refresh token plus registration live in a
 * durable credential record owned by this plugin.
 */

import crypto from 'node:crypto'
import { OAUTH_CALLBACK_PATH, shortHash } from './paths.js'
import {
  discoverAuthorization,
  parseAuthenticateHeader,
  probeEntry,
  registerClient,
  requestToken,
} from './probe.js'

/** Owner name used for this plugin's credential records. */
const RECORD_OWNER = 'mcp-manager'

/**
 * Owner the previous release wrote grants under. Reading falls back to it once per
 * server and moves the record forward, so an upgrade keeps existing sign-ins.
 */
const LEGACY_RECORD_OWNER = 'mcp-skills'
const FLOW_TTL_MS = 10 * 60 * 1000
const REFRESH_SKEW_MS = 120 * 1000

/**
 * Grammar of one half of a credential record key (`<scope>/<id>`).
 *
 * The credentials store splits the key on the single `/` and then validates both
 * halves with this pattern; a dot or an underscore anywhere in the id makes the
 * whole credentials document unreadable at the next boot. Server names are
 * `[A-Za-z0-9_-]{1,32}`, so they can never be copied into the id verbatim:
 * `firecrawl` is fine, `my_server` and `a.b` are not.
 */
const CREDENTIAL_KEY_SEGMENT = /^[a-z][a-z0-9-]*$/

/**
 * Fold one server name into a credential-key id part.
 *
 * A name that is already a lowercase hyphenated word keeps a readable id
 * (`firecrawl` -> `firecrawl`). Any other spelling gets a stable hash suffix so
 * that names the slug would otherwise conflate — `my_server` and `my-server`,
 * `Firecrawl` and `firecrawl` — still address distinct grants.
 * @param {string} serverName - stored server name.
 * @returns {string} a segment matching {@link CREDENTIAL_KEY_SEGMENT}.
 */
function recordNamePart(serverName) {
  const raw = String(serverName)
  let slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  if (slug === '') slug = 'server'
  if (!/^[a-z]/.test(slug)) slug = `s-${slug}`.slice(0, 32)
  return slug === raw ? slug : `${slug}-${shortHash(raw)}`
}

/**
 * Scope half of a credential-key id.
 * @param {string} scope - `user` or `workspace`.
 * @param {string} [workspacePath] - workspace path for the workspace scope.
 * @returns {string} `user`, or `ws-<8 hex>`.
 */
function recordScopePart(scope, workspacePath) {
  if (scope === 'user') return 'user'
  return `ws-${crypto.createHash('sha256').update(String(workspacePath)).digest('hex').slice(0, 8)}`
}

function base64Url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function sanitizeKeyPart(value) {
  return String(value)
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
}

function scopeSuffix(scope, workspacePath) {
  if (scope === 'user') return ''
  const hash = crypto.createHash('sha256').update(String(workspacePath)).digest('hex').slice(0, 8).toUpperCase()
  return `_${hash}`
}

/**
 * Reduce an arbitrary value to lossless JSON.
 *
 * The credentials store refuses a payload whose values a JSON round trip cannot
 * reproduce (`undefined`, `Date`, class instances, `Map`, `bigint`, …). Token
 * and registration responses legitimately omit fields — `refresh_token`,
 * `expires_in`, `client_id_issued_at` — and every omission reaches the payload
 * as `undefined`, so the grant is normalized once, here, before it is written.
 * @param {unknown} value - candidate value.
 * @returns {unknown} the same shape with only JSON-representable values.
 */
function compactPayload(value) {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'symbol' || typeof value === 'function') return undefined
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  if (Array.isArray(value)) {
    return value.map((item) => compactPayload(item)).filter((item) => item !== undefined)
  }
  if (value instanceof Map) return compactPayload(Object.fromEntries(value))
  if (value instanceof Set) return compactPayload([...value])
  const result = {}
  for (const [key, item] of Object.entries(value)) {
    const normalized = compactPayload(item)
    if (normalized !== undefined) result[key] = normalized
  }
  return result
}

/** Escape text for the tiny standalone callback page. */
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function callbackPage({ title, message, detail, tone }) {
  const accent = tone === 'error' ? '#c0392b' : '#1f7a4d'
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 15px/1.6 ui-sans-serif, system-ui, "Segoe UI", sans-serif;
    background: #f6f7f9; color: #1d2129; }
  main { max-width: 420px; padding: 32px 28px; text-align: center; }
  .mark { width: 44px; height: 44px; margin: 0 auto 18px; border-radius: 50%;
    display: grid; place-items: center; background: ${accent}; color: #fff; font-size: 22px; }
  h1 { font-size: 18px; margin: 0 0 8px; font-weight: 600; }
  p { margin: 0; color: #5b6472; }
  code { font-size: 12px; word-break: break-all; }
  @media (prefers-color-scheme: dark) {
    body { background: #14161a; color: #eef1f5; }
    p { color: #9aa4b2; }
  }
</style></head>
<body><main>
  <div class="mark" aria-hidden="true">${tone === 'error' ? '!' : '✓'}</div>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
  ${detail === undefined ? '' : `<p><code>${escapeHtml(detail)}</code></p>`}
</main></body></html>`
}

/** OAuth state machine for every managed MCP server. */
export class OAuthManager {
  /**
   * @param {{ ctx: object, logger: {info: Function, warn: Function, error: Function} }} options
   */
  constructor(options) {
    this.ctx = options.ctx
    this.logger = options.logger
    /** @type {Map<string, object>} flowId -> pending authorization flow */
    this.flows = new Map()
  }

  /** Credential reference holding the current access token. */
  credentialRefFor(scope, serverName, workspacePath) {
    const prefix = scope === 'user' ? 'MCP_OAUTH_USER' : 'MCP_OAUTH_WS'
    const name = sanitizeKeyPart(serverName).slice(0, 40)
    return `${prefix}_${name}${scopeSuffix(scope, workspacePath)}`
  }

  /** Credential record id for one (scope, server) pair. */
  recordKeyFor(scope, serverName, workspacePath) {
    return this.recordKeysFor(scope, serverName, workspacePath)[0]
  }

  /** Credential record ids for one pair: current owner first, previous owner second. */
  recordKeysFor(scope, serverName, workspacePath) {
    const id = this.recordIdFor(scope, serverName, workspacePath)
    return [`${RECORD_OWNER}/${id}`, `${LEGACY_RECORD_OWNER}/${id}`]
  }

  /**
   * Id half of this plugin's credential record keys.
   *
   * The credentials store validates `<scope>/<id>` at boot, so this must never
   * return a value outside the documented grammar even for an exotic server
   * name; the hash-only fallback keeps a future name rule from breaking boot.
   * @param {string} scope - `user` or `workspace`.
   * @param {string} serverName - server name.
   * @param {string} [workspacePath] - workspace path for the workspace scope.
   * @returns {string} a valid credential key id.
   */
  recordIdFor(scope, serverName, workspacePath) {
    const candidate = `${recordScopePart(scope, workspacePath)}-${recordNamePart(serverName)}`
    if (CREDENTIAL_KEY_SEGMENT.test(candidate)) return candidate
    return `grant-${shortHash(`${scope}\u0000${workspacePath ?? ''}\u0000${serverName}`)}`
  }

  /**
   * Read one grant record, importing the record of the previous release on first use.
   * @param {string} scope - `user` or `workspace`.
   * @param {string} serverName - server name.
   * @param {string} [workspacePath] - workspace path for the workspace scope.
   * @returns {Promise<object|undefined>} stored record.
   */
  async readGrantRecord(scope, serverName, workspacePath) {
    const credentials = this.credentials()
    if (credentials === undefined) return undefined
    const [recordKey, legacyKey] = this.recordKeysFor(scope, serverName, workspacePath)
    const current = await credentials.readRecord(recordKey).catch(() => undefined)
    if (current !== undefined) return current
    const legacy = await credentials.readRecord(legacyKey).catch(() => undefined)
    if (legacy === undefined) return undefined
    // Import once: write the current owner's record, then drop the old copy.
    await credentials.modifyRecord(recordKey, async () => legacy).catch(() => undefined)
    await credentials.deleteRecord(legacyKey).catch(() => undefined)
    return legacy
  }

  credentials() {
    return this.ctx.get('credentials')
  }

  /**
   * Read the durable grant without exposing secrets.
   * @param {{ scope: string, serverName: string, workspacePath?: string }} target
   * @returns {Promise<object>} UI-safe grant information.
   */
  async infoFor(target) {
    const credentials = this.credentials()
    const ref = this.credentialRefFor(target.scope, target.serverName, target.workspacePath)
    if (credentials === undefined) {
      return { available: false, configured: false, connected: false }
    }
    let record
    let info
    try {
      record = await this.readGrantRecord(target.scope, target.serverName, target.workspacePath)
      info = await credentials.describe(ref)
    } catch (error) {
      return { available: true, configured: false, connected: false, error: String(error?.message ?? error) }
    }
    const grant = record?.kind === 'grant' ? record.payload : undefined
    const expiresAt = typeof grant?.expiresAt === 'number' ? grant.expiresAt : undefined
    return {
      available: true,
      configured: info?.configured === true,
      connected: info?.configured === true && record !== undefined,
      writable: info?.writable !== false,
      expiresAt,
      expiresSoon: expiresAt !== undefined && expiresAt - Date.now() < REFRESH_SKEW_MS,
      account: typeof grant?.account === 'string' ? grant.account : undefined,
      authorizationServer: typeof grant?.authorizationServer === 'string' ? grant.authorizationServer : undefined,
      scope: typeof grant?.scope === 'string' ? grant.scope : undefined,
      redirectUri: typeof grant?.redirectUri === 'string' ? grant.redirectUri : undefined,
      credentialRef: ref,
    }
  }

  /** Persist one grant (access token as a reference, refresh material as a record). */
  async storeGrant(target, grant) {
    const credentials = this.credentials()
    if (credentials === undefined) throw new Error('凭据服务不可用，无法保存授权')
    const ref = this.credentialRefFor(target.scope, target.serverName, target.workspacePath)
    const recordKey = this.recordKeyFor(target.scope, target.serverName, target.workspacePath)
    await credentials.set(ref, grant.accessToken)
    const payload = {
      version: 1,
      scope: target.scope,
      serverName: target.serverName,
      workspacePath: target.workspacePath,
      clientId: grant.clientId,
      clientSecret: grant.clientSecret,
      redirectUri: grant.redirectUri,
      installId: grant.installId,
      tokenEndpoint: grant.tokenEndpoint,
      authorizationServer: grant.authorizationServer,
      resource: grant.resource,
      scopes: grant.scopes,
      expiresAt: grant.expiresAt,
      refreshToken: grant.refreshToken,
      account: grant.account,
      obtainedAt: Date.now(),
    }
    await credentials.modifyRecord(recordKey, async () => ({ kind: 'grant', payload: compactPayload(payload) }))
    return ref
  }

  /** Drop the token reference and the grant record for one server. */
  async disconnect(target) {
    const credentials = this.credentials()
    if (credentials === undefined) return
    const ref = this.credentialRefFor(target.scope, target.serverName, target.workspacePath)
    for (const recordKey of this.recordKeysFor(target.scope, target.serverName, target.workspacePath)) {
      await credentials.deleteRecord(recordKey).catch(() => undefined)
    }
    await credentials.unset(ref).catch(() => undefined)
  }

  /** Drop every pending flow of one server (for example when it is deleted). */
  cancelFlows(predicate) {
    for (const [flowId, flow] of this.flows) {
      if (predicate(flow)) this.flows.delete(flowId)
    }
  }

  /**
   * Move one grant to a renamed server so a rename does not silently sign out.
   * @param {object} from - previous target.
   * @param {object} to - new target.
   * @returns {Promise<boolean>} whether anything was migrated.
   */
  async migrateGrant(from, to) {
    const credentials = this.credentials()
    if (credentials === undefined) return false
    const fromRef = this.credentialRefFor(from.scope, from.serverName, from.workspacePath)
    const toRef = this.credentialRefFor(to.scope, to.serverName, to.workspacePath)
    const toRecordKey = this.recordKeyFor(to.scope, to.serverName, to.workspacePath)
    try {
      const resolved = await credentials.resolve(fromRef)
      const record = await this.readGrantRecord(from.scope, from.serverName, from.workspacePath)
      if (resolved?.value === undefined && record === undefined) return false
      if (resolved?.value !== undefined) await credentials.set(toRef, resolved.value)
      if (record?.kind === 'grant') {
        await credentials.modifyRecord(toRecordKey, async () => ({
          kind: 'grant',
          payload: { ...record.payload, serverName: to.serverName },
        }))
      }
      for (const legacyKey of this.recordKeysFor(from.scope, from.serverName, from.workspacePath)) {
        await credentials.deleteRecord(legacyKey).catch(() => undefined)
      }
      await credentials.unset(fromRef).catch(() => undefined)
      return true
    } catch (error) {
      this.logger.warn?.(`oauth: cannot migrate grant for ${from.serverName}: ${String(error?.message ?? error)}`)
      return false
    }
  }

  /**
   * Begin authorization: discover metadata, register the client when needed,
   * and return the URL the browser should open.
   * @param {{ scope: string, serverName: string, entry: object, workspacePath?: string, origin: string }} request
   * @returns {Promise<{ url: string, flowId: string }>}
   */
  async start(request) {
    const credentials = this.credentials()
    if (credentials === undefined) throw new Error('凭据服务不可用')
    const oauth = request.entry?.oauth
    if (oauth?.enabled !== true) throw new Error('该服务器未启用 OAuth')

    const origin = String(request.origin ?? '').trim().replace(/\/$/, '')
    let parsedOrigin
    try {
      parsedOrigin = new URL(origin)
    } catch {
      throw new Error('浏览器来源无效')
    }
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      throw new Error('浏览器来源必须是 http(s)')
    }
    const redirectUri = `${parsedOrigin.origin}${OAUTH_CALLBACK_PATH}`

    const discovery = await discoverAuthorization({
      url: request.entry.url,
      headers: request.entry.headers,
      authorizationServerUrl: oauth.authorizationServerUrl,
    })

    const metadata = discovery.metadata
    const registrationEndpoint = metadata.registration_endpoint
    const existing = await this.readGrantRecord(request.scope, request.serverName, request.workspacePath)
    const previous = existing?.kind === 'grant' ? existing.payload : undefined

    let clientId = previous?.clientId
    let clientSecret = previous?.clientSecret
    let installId = previous?.installId
    const reusable =
      typeof clientId === 'string' &&
      clientId !== '' &&
      previous?.redirectUri === redirectUri &&
      previous?.authorizationServer === discovery.authorizationServer &&
      previous?.tokenEndpoint === metadata.token_endpoint
    if (!reusable) {
      if (typeof registrationEndpoint !== 'string' || registrationEndpoint === '') {
        throw new Error('该授权服务器不支持动态客户端注册，且没有可复用的客户端')
      }
      const scopes = oauth.scopes ?? (discovery.challengeScope === undefined ? undefined : discovery.challengeScope)
      const registration = await registerClient({
        registrationEndpoint,
        clientName: 'DeepSeek Harness MCP manager',
        redirectUri,
        scope: scopes === undefined ? undefined : Array.isArray(scopes) ? scopes.join(' ') : scopes,
      })
      clientId = registration.client_id
      clientSecret = registration.client_secret
      installId = registration.client_id_issued_at
    }

    const verifier = base64Url(crypto.randomBytes(32))
    const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest())
    const state = base64Url(crypto.randomBytes(24))
    const scopes =
      oauth.scopes ?? (discovery.challengeScope === undefined ? undefined : [discovery.challengeScope])

    const authorizationUrl = new URL(metadata.authorization_endpoint)
    authorizationUrl.searchParams.set('response_type', 'code')
    authorizationUrl.searchParams.set('client_id', clientId)
    authorizationUrl.searchParams.set('redirect_uri', redirectUri)
    authorizationUrl.searchParams.set('state', state)
    authorizationUrl.searchParams.set('code_challenge', challenge)
    authorizationUrl.searchParams.set('code_challenge_method', 'S256')
    if (Array.isArray(scopes) && scopes.length > 0) authorizationUrl.searchParams.set('scope', scopes.join(' '))
    if (typeof discovery.resource === 'string' && discovery.resource !== '') {
      authorizationUrl.searchParams.set('resource', discovery.resource)
    }
    if (metadata.issuer !== undefined) authorizationUrl.searchParams.set('iss', String(metadata.issuer))

    const flow = {
      state,
      scope: request.scope,
      serverName: request.serverName,
      workspacePath: request.workspacePath,
      verifier,
      redirectUri,
      clientId,
      clientSecret,
      installId,
      tokenEndpoint: metadata.token_endpoint,
      authorizationServer: discovery.authorizationServer,
      resource: discovery.resource,
      scopes,
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + FLOW_TTL_MS,
      error: undefined,
    }
    this.flows.set(state, flow)
    this.sweep()
    return { url: authorizationUrl.toString(), flowId: state }
  }

  sweep() {
    const now = Date.now()
    for (const [state, flow] of this.flows) {
      if (flow.status === 'pending' && flow.expiresAt < now) {
        flow.status = 'error'
        flow.error = '授权超时，请重新发起'
      }
      if (now - flow.createdAt > FLOW_TTL_MS * 3) this.flows.delete(state)
    }
  }

  /** Poll one authorization flow. */
  status(flowId) {
    this.sweep()
    const flow = this.flows.get(flowId)
    if (flow === undefined) return { status: 'unknown' }
    return {
      status: flow.status,
      error: flow.error,
      serverName: flow.serverName,
      scope: flow.scope,
    }
  }

  /**
   * Finish one authorization: validate the state, exchange the code, and store the grant.
   * @param {URLSearchParams} query - callback query parameters.
   * @returns {Promise<{ ok: boolean, html: string }>}
   */
  async complete(query) {
    const state = query.get('state') ?? ''
    const code = query.get('code') ?? ''
    const providerError = query.get('error')
    const flow = this.flows.get(state)
    if (flow === undefined) {
      return {
        ok: false,
        html: callbackPage({
          title: '授权链接已失效',
          message: '这个回调不属于任何进行中的授权，请回到 DeepSeek Harness 重新发起连接。',
          tone: 'error',
        }),
      }
    }
    if (providerError !== null) {
      flow.status = 'error'
      flow.error = query.get('error_description') ?? providerError
      return {
        ok: false,
        html: callbackPage({ title: '授权未完成', message: flow.error, tone: 'error' }),
      }
    }
    if (code === '') {
      flow.status = 'error'
      flow.error = '回调缺少 code 参数'
      return {
        ok: false,
        html: callbackPage({ title: '授权未完成', message: flow.error, tone: 'error' }),
      }
    }

    try {
      const token = await requestToken({
        tokenEndpoint: flow.tokenEndpoint,
        grantType: 'authorization_code',
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        code,
        codeVerifier: flow.verifier,
        redirectUri: flow.redirectUri,
        resource: flow.resource,
      })
      await this.storeGrant(
        { scope: flow.scope, serverName: flow.serverName, workspacePath: flow.workspacePath },
        {
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresAt: token.expiresAt,
          clientId: flow.clientId,
          clientSecret: flow.clientSecret,
          redirectUri: flow.redirectUri,
          installId: flow.installId,
          tokenEndpoint: flow.tokenEndpoint,
          authorizationServer: flow.authorizationServer,
          resource: flow.resource,
          scopes: flow.scopes,
          account: this.describeAccount(token),
        },
      )
      flow.status = 'connected'
      return {
        ok: true,
        html: callbackPage({
          title: '已连接',
          message: `“${flow.serverName}”的授权完成，可以关闭此窗口并回到 DeepSeek Harness。`,
          tone: 'success',
        }),
      }
    } catch (error) {
      flow.status = 'error'
      flow.error = String(error?.message ?? error)
      this.logger.warn?.(`oauth: token exchange failed for ${flow.serverName}: ${flow.error}`)
      return {
        ok: false,
        html: callbackPage({ title: '授权未完成', message: '令牌交换失败', detail: flow.error, tone: 'error' }),
      }
    }
  }

  /** Best-effort account label from token claims (no verification, display only). */
  describeAccount(token) {
    try {
      const payload = token.access_token.split('.')[1]
      if (payload === undefined) return undefined
      const claims = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
      return typeof claims.email === 'string' ? claims.email : typeof claims.sub === 'string' ? claims.sub : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Refresh one grant when it is close to expiry.
   * @param {{ scope: string, serverName: string, workspacePath?: string, entry?: object }} target
   * @returns {Promise<{ refreshed: boolean, error?: string }>}
   */
  async ensureFresh(target) {
    const credentials = this.credentials()
    if (credentials === undefined) return { refreshed: false }
    const recordKey = this.recordKeyFor(target.scope, target.serverName, target.workspacePath)
    const ref = this.credentialRefFor(target.scope, target.serverName, target.workspacePath)
    let record
    try {
      record = await this.readGrantRecord(target.scope, target.serverName, target.workspacePath)
    } catch {
      return { refreshed: false }
    }
    const grant = record?.kind === 'grant' ? record.payload : undefined
    if (grant === undefined || typeof grant.refreshToken !== 'string' || grant.refreshToken === '') {
      return { refreshed: false }
    }
    const expiresAt = typeof grant.expiresAt === 'number' ? grant.expiresAt : undefined
    if (expiresAt !== undefined && expiresAt - Date.now() > REFRESH_SKEW_MS) return { refreshed: false }

    try {
      const token = await requestToken({
        tokenEndpoint: grant.tokenEndpoint,
        grantType: 'refresh_token',
        clientId: grant.clientId,
        clientSecret: grant.clientSecret,
        refreshToken: grant.refreshToken,
        redirectUri: grant.redirectUri,
        resource: grant.resource,
      })
      await credentials.set(ref, token.access_token)
      await credentials.modifyRecord(recordKey, async (current) => ({
        kind: 'grant',
        payload: compactPayload({
          ...(current?.kind === 'grant' ? current.payload : grant),
          expiresAt: token.expiresAt,
          refreshToken: token.refresh_token ?? grant.refreshToken,
          refreshedAt: Date.now(),
        }),
      }))
      return { refreshed: true }
    } catch (error) {
      const message = String(error?.message ?? error)
      this.logger.warn?.(`oauth: refresh failed for ${target.serverName}: ${message}`)
      return { refreshed: false, error: message }
    }
  }

  /**
   * Resolve request headers for one server, refreshing the token when needed.
   * @param {{ scope: string, serverName: string, entry: object, workspacePath?: string }} target
   * @returns {Promise<Record<string, string>>} headers to use for a probe.
   */
  async resolvedHeaders(target) {
    const headers = { ...(target.entry?.headers ?? {}) }
    const oauth = target.entry?.oauth
    if (oauth?.enabled !== true) return headers
    const credentials = this.credentials()
    if (credentials === undefined) return headers
    await this.ensureFresh(target)
    const ref = this.credentialRefFor(target.scope, target.serverName, target.workspacePath)
    try {
      const resolved = await credentials.resolve(ref)
      if (resolved?.value) headers.Authorization = `Bearer ${resolved.value}`
    } catch {
      // Missing credentials surface as an auth challenge from the probe.
    }
    return headers
  }

  /**
   * Detect whether an unauthenticated probe would need authorization.
   * @param {object} entry - server entry.
   * @returns {Promise<{ needsAuth: boolean, message?: string }>}
   */
  async detectChallenge(entry) {
    const headers = await this.resolvedHeaders({
      scope: 'user',
      serverName: 'probe',
      entry,
    }).catch(() => ({}))
    const result = await probeEntry(entry, { headers, timeoutMs: 15000 })
    if (result.ok === false && result.stage === 'auth') return { needsAuth: true, message: result.message }
    return { needsAuth: false }
  }
}

export { parseAuthenticateHeader }
