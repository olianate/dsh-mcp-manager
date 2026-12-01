/**
 * Authenticated browser routes for the settings page.
 *
 * These paths live below `/api` in the shared connection channel, so only the
 * page's owner peer reaches them; no token handling is repeated here.
 */

import { ServiceError } from './service.js'
import { StoreError } from './store.js'

const BASE = '/api/plugins/mcp-manager'

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function errorPayload(error) {
  if (error instanceof ServiceError || error instanceof StoreError) {
    return { ok: false, error: { code: error.code, message: error.message, field: error.field } }
  }
  const code = error && typeof error.code === 'string' && error.code.startsWith('E') ? 'io-error' : 'internal'
  return {
    ok: false,
    error: {
      code,
      message: String(error?.message ?? error),
    },
  }
}

async function readJsonBody(request) {
  const text = await request.text()
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new ServiceError('body-invalid', '请求体不是合法 JSON')
  }
}

/**
 * Register the two routes of this plugin.
 * @param {object} ctx - context that provides `connection`.
 * @param {object} service - management service.
 * @param {object} logger - logger.
 * @returns {Array<() => Promise<void>>} disposers.
 */
export function registerRoutes(ctx, service, logger) {
  const disposers = []

  disposers.push(
    ctx.connection.fetch.register({
      path: `${BASE}/state`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url)
          const workspaceId = url.searchParams.get('workspaceId') ?? undefined
          return jsonResponse(await service.state({ workspaceId }))
        } catch (error) {
          logger.warn?.(`mcp-manager: state failed: ${String(error?.message ?? error)}`)
          return jsonResponse(errorPayload(error), 500)
        }
      },
    }),
  )

  disposers.push(
    ctx.connection.fetch.register({
      path: `${BASE}/action`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonBody(request)
          return jsonResponse(await service.action(body))
        } catch (error) {
          if (!(error instanceof ServiceError || error instanceof StoreError)) {
            logger.warn?.(`mcp-manager: action failed: ${String(error?.message ?? error)}`)
          }
          return jsonResponse(errorPayload(error), 400)
        }
      },
    }),
  )

  return disposers
}

export { BASE }
