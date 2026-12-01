/**
 * Persistence and validation for the two MCP server stores.
 *
 * A store file is ordinary JSON so it can be reviewed, diffed, and committed:
 *
 *   {
 *     "version": 1,
 *     "servers": {
 *       "notion": { "transport": "streamable-http", "url": "https://mcp.notion.com/mcp",
 *                   "enabled": true, "oauth": { "enabled": true } }
 *     }
 *   }
 */

import fs from 'node:fs/promises'
import path from 'node:path'

/** Stable server namespace accepted by the MCP client (`[A-Za-z0-9_-]{1,32}`). */
export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const STORE_VERSION = 1

/** A validation or storage failure whose message is safe to show in the UI. */
export class StoreError extends Error {
  /**
   * @param {string} code - stable machine code the client maps to localized text.
   * @param {string} message - human readable English detail.
   * @param {string} [field] - offending field for form-level highlighting.
   */
  constructor(code, message, field) {
    super(message)
    this.name = 'StoreError'
    this.code = code
    this.field = field
  }
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function asString(value) {
  return typeof value === 'string' ? value : undefined
}

function positiveInteger(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

function checkSecret(value, field) {
  if (/[\r\n]/.test(value)) {
    throw new StoreError('value-invalid', `${field} must not contain line breaks`, field)
  }
}

/**
 * Normalize a string map (headers, env) and reject values that could split a header or env line.
 * @param {unknown} raw - candidate map.
 * @param {string} field - field name used in diagnostics.
 * @returns {Record<string, string>} normalized map.
 */
function normalizeStringMap(raw, field) {
  const source = asObject(raw)
  if (source === undefined) return {}
  const result = {}
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'string') {
      throw new StoreError('value-invalid', `${field} values must be strings`, field)
    }
    if (value === '') continue
    if (field === 'headers' && !HEADER_NAME_PATTERN.test(key)) {
      throw new StoreError('value-invalid', `invalid header name: ${key}`, field)
    }
    checkSecret(value, field)
    result[key] = value
  }
  return result
}

/**
 * Validate and normalize one editable server entry.
 * @param {unknown} raw - candidate entry supplied by the UI.
 * @param {{ previousName?: string, reserved?: string[] }} options - duplicate checks.
 * @returns {{ name: string, entry: object }} the normalized name and entry.
 */
export function normalizeServer(raw, options = {}) {
  const input = asObject(raw)
  if (input === undefined) throw new StoreError('entry-invalid', 'server must be an object')

  const name = asString(input.name)?.trim() ?? ''
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new StoreError(
      'name-invalid',
      'name must match [A-Za-z0-9_-] and be 1-32 characters long',
      'name',
    )
  }
  const reserved = options.reserved ?? []
  // The entry being edited may keep its own name; any other collision is refused.
  if (reserved.includes(name) && name !== options.previousName) {
    throw new StoreError('name-duplicate', `a server named "${name}" already exists in this scope`, 'name')
  }

  const transport = asString(input.transport)
  if (transport !== 'streamable-http' && transport !== 'stdio') {
    throw new StoreError('transport-invalid', 'transport must be "streamable-http" or "stdio"', 'transport')
  }

  const entry = {
    transport,
    enabled: input.enabled === undefined ? true : Boolean(input.enabled),
  }

  if (transport === 'streamable-http') {
    const url = asString(input.url)?.trim() ?? ''
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new StoreError('url-invalid', 'a valid URL is required for a streamable HTTP server', 'url')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new StoreError('url-invalid', 'only http and https URLs are supported', 'url')
    }
    entry.url = parsed.toString()
    entry.headers = normalizeStringMap(input.headers, 'headers')
  } else {
    const command = asString(input.command)?.trim() ?? ''
    if (command === '') {
      throw new StoreError('command-required', 'a command is required for a stdio server', 'command')
    }
    const args = Array.isArray(input.args) ? input.args : []
    if (!args.every((item) => typeof item === 'string')) {
      throw new StoreError('value-invalid', 'args must be a list of strings', 'args')
    }
    entry.command = command
    entry.args = args
    entry.env = normalizeStringMap(input.env, 'env')
    const cwd = asString(input.cwd)?.trim()
    if (cwd !== undefined && cwd !== '') {
      if (!path.isAbsolute(cwd)) {
        throw new StoreError('value-invalid', 'cwd must be an absolute path', 'cwd')
      }
      entry.cwd = cwd
    }
  }

  const oauthInput = asObject(input.oauth)
  if (oauthInput !== undefined && Boolean(oauthInput.enabled)) {
    if (transport !== 'streamable-http') {
      throw new StoreError('oauth-unsupported', 'OAuth requires a streamable HTTP server', 'oauth')
    }
    entry.oauth = { enabled: true }
    const authorizationServerUrl = asString(oauthInput.authorizationServerUrl)?.trim()
    if (authorizationServerUrl !== undefined && authorizationServerUrl !== '') {
      let parsed
      try {
        parsed = new URL(authorizationServerUrl)
      } catch {
        throw new StoreError('value-invalid', 'the authorization server URL is invalid', 'oauth')
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new StoreError('value-invalid', 'the authorization server URL must be http(s)', 'oauth')
      }
      entry.oauth.authorizationServerUrl = parsed.toString()
    }
    const scopes = Array.isArray(oauthInput.scopes) ? oauthInput.scopes : undefined
    if (scopes !== undefined) {
      if (!scopes.every((item) => typeof item === 'string' && item.trim() !== '')) {
        throw new StoreError('value-invalid', 'scopes must be non-empty strings', 'oauth')
      }
      if (scopes.length > 0) entry.oauth.scopes = scopes.map((item) => item.trim())
    }
  }

  const startupTimeoutMs = positiveInteger(input.startupTimeoutMs)
  if (startupTimeoutMs !== undefined) entry.startupTimeoutMs = startupTimeoutMs
  const toolCallTimeoutMs = positiveInteger(input.toolCallTimeoutMs)
  if (toolCallTimeoutMs !== undefined) entry.toolCallTimeoutMs = toolCallTimeoutMs

  return { name, entry }
}

/**
 * Read one store file without throwing on absence or corruption.
 * @param {string} file - absolute store path.
 * @returns {Promise<{ exists: boolean, servers: Record<string, object>, error?: string }>}
 */
export async function readStore(file) {
  let text
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, servers: {} }
    return { exists: false, servers: {}, error: `无法读取 ${file}：${String(error?.message ?? error)}` }
  }
  try {
    const document = JSON.parse(text)
    const servers = asObject(document?.servers) ?? {}
    return { exists: true, servers }
  } catch (error) {
    return { exists: true, servers: {}, error: `无法解析 ${file}：${String(error?.message ?? error)}` }
  }
}

/**
 * Write one store file atomically, creating its directory when needed.
 * @param {string} file - absolute store path.
 * @param {Record<string, object>} servers - normalized entries.
 * @returns {Promise<void>}
 */
export async function writeStore(file, servers) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const document = { version: STORE_VERSION, servers }
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  await fs.rename(temporary, file)
}

/**
 * Remove a server key from a store in memory.
 * @param {Record<string, object>} servers - current entries.
 * @param {string} name - server to remove.
 * @returns {boolean} whether the key existed.
 */
export function removeServer(servers, name) {
  if (!Object.prototype.hasOwnProperty.call(servers, name)) return false
  delete servers[name]
  return true
}
