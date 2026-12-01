/**
 * Host half of the MCP manager.
 *
 * It owns two things:
 * - the two MCP server stores (user scope in the Harness home, workspace scope
 *   in `<workspace>/.dsh/mcp.json`) and the live MCP instances they describe;
 * - the OAuth flows that produce bearer tokens for MCP servers.
 *
 * The browser half talks to this file only through the authenticated routes in
 * `lib/api.js`.
 */

import { registerRoutes } from './lib/api.js'
import { Diagnostics } from './lib/diagnostics.js'
import { OAuthManager } from './lib/oauth.js'
import { OAUTH_CALLBACK_PATH } from './lib/paths.js'
import { McpRuntime } from './lib/runtime.js'
import { createService } from './lib/service.js'

export const name = 'mcp-manager-ui'

/** No hard service dependency: the page still loads when a service is absent. */
export const inject = []

const REFRESH_INTERVAL_MS = 60 * 1000

/**
 * Mount the manager.
 * @param {object} ctx - Cordis context.
 */
export function apply(ctx) {
  const logger = ctx.logger ?? console
  const diagnostics = new Diagnostics({ logger })
  const oauth = new OAuthManager({ ctx, logger })
  let runtime
  const service = createService({
    ctx,
    oauth,
    runtime: undefined,
    logger,
  })
  runtime = new McpRuntime({
    ctx,
    oauth,
    logger,
    diagnostics,
    resolveWorkspace: (cwd) => service.resolveWorkspacePath(cwd),
    onStatusChange: () => undefined,
  })
  // The service needs the runtime for live status; wiring after construction keeps
  // the two objects free of a construction cycle.
  service.runtime = runtime

  const reconcile = (label) => {
    service.reconcile({ force: true }).catch((error) => {
      logger.warn?.(`mcp-manager: ${label} reconcile failed: ${String(error?.message ?? error)}`)
    })
  }

  // Register stored user-scope servers at startup so their tools exist before the
  // settings page is ever opened, and mount workspace servers for live agents.
  ctx.effect(() => {
    reconcile('startup')
    return () => runtime.dispose()
  }, 'mcp-manager: startup reconcile')

  // Per-agent workspace mounts.
  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      diagnostics.record('agent/created', {
        sessionId: String(agent.session?.id ?? agent.id),
        hasCtx: agent.ctx !== undefined,
      })
      void runtime.mountForAgent(agent).catch((error) => {
        diagnostics.record('mount/error', { message: String(error?.message ?? error) })
        logger.warn?.(`mcp-manager: mounting workspace servers failed: ${String(error?.message ?? error)}`)
      })
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      runtime.forgetAgent(agent.session?.id ?? agent.id)
    })
    return () => {
      offCreated()
      offDisposed()
    }
  }, 'mcp-manager: workspace mounts')

  // Keep OAuth access tokens fresh while the Host runs.
  ctx.effect(() => {
    const timer = setInterval(() => {
      void runtime.maintainTokens().catch(() => undefined)
    }, REFRESH_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'mcp-manager: token refresh')

  // Browser routes.
  ctx.inject(['connection'], (inner) => {
    inner.effect(() => {
      const disposers = registerRoutes(inner, service, logger)
      return async () => {
        for (const dispose of disposers) {
          try {
            await dispose()
          } catch (error) {
            logger.warn?.(`mcp-manager: route disposal failed: ${String(error?.message ?? error)}`)
          }
        }
      }
    }, 'mcp-manager: api routes')
  })

  // OAuth redirect target. This one route is intentionally outside `/api`: the
  // authorization server redirects the user's browser here with a one-time code
  // and state, which `complete()` validates before any token exchange.
  ctx.inject(['webServer'], (inner) => {
    inner.effect(
      () =>
        inner.webServer.register({
          kind: 'exact',
          path: OAUTH_CALLBACK_PATH,
          handler: async (request, response) => {
            let result
            try {
              const url = new URL(request.url ?? '/', `http://${request.headers?.host ?? '127.0.0.1'}`)
              result = await oauth.complete(url.searchParams)
            } catch (error) {
              logger.warn?.(`mcp-manager: oauth callback failed: ${String(error?.message ?? error)}`)
              result = { ok: false, html: '授权回调处理失败' }
            }
            response.statusCode = result.ok ? 200 : 400
            response.setHeader('content-type', 'text/html; charset=utf-8')
            response.setHeader('cache-control', 'no-store')
            response.end(result.html)
          },
        }),
      'mcp-manager: oauth callback',
    )
  })
}
