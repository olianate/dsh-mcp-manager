/**
 * Integration test for the Host half of the MCP manager.
 *
 * Runs the real service, OAuth engine, and runtime against a temporary Harness
 * home and workspace, with stand-ins for the DSH services. It verifies the store
 * files, reconciliation into the MCP manager, the per-agent workspace mounts,
 * the OAuth flow (including a grant written by the previous release), and the
 * authenticated HTTP routes.
 *
 *   node test/service-smoke.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const MOCK_PORT = process.env.MOCK_PORT ?? '8798'
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`
const OAUTH_CALLBACK = 'http://127.0.0.1:3080/plugins/mcp-manager/oauth/callback'

const results = []
async function check(name, operation) {
  try {
    await operation()
    results.push({ name, ok: true })
    console.log(`PASS ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`FAIL ${name}: ${String(error?.stack ?? error)}`)
  }
}

function fakeCredentials() {
  const refs = new Map()
  const records = new Map()
  // Mirror credentials-local: a stored value must survive a lossless-JSON check.
  const assertJsonSafe = (value, path) => {
    if (value === undefined) throw new Error(`payload holds a value JSON cannot represent at ${path}`)
    if (Array.isArray(value)) {
      value.forEach((item, index) => assertJsonSafe(item, `${path}[${index}]`))
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) assertJsonSafe(item, `${path}.${key}`)
    }
  }
  return {
    refs,
    async set(ref, value) {
      assertJsonSafe(value, String(ref))
      refs.set(String(ref), value)
    },
    async unset(ref) {
      refs.delete(String(ref))
    },
    async resolve(ref) {
      const value = refs.get(String(ref))
      return value === undefined ? undefined : { value, source: 'test' }
    },
    async describe(ref) {
      return { configured: refs.has(String(ref)), writable: true }
    },
    async readRecord(key) {
      return records.get(String(key))
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(String(key)))
      if (next === undefined) return records.get(String(key))
      assertJsonSafe(next, String(key))
      records.set(String(key), next)
      return next
    },
    async deleteRecord(key) {
      records.delete(String(key))
    },
    async listRecords() {
      return [...records.keys()].map((key) => ({ key, kind: 'grant' }))
    },
  }
}

function fakeManager() {
  return {
    registered: new Map(),
    restarts: [],
    register(name, config) {
      if (this.registered.has(name)) throw new Error('serverName collision')
      this.registered.set(name, config)
      return () => this.registered.delete(name)
    },
    list() {
      return [...this.registered.entries()].map(([name]) => ({
        name,
        configured: false,
        status: { state: 'connected', toolCount: 3, connectedAt: Date.now() },
      }))
    },
    async restart(name) {
      this.restarts.push(name)
    },
  }
}

function fakeFiberModule() {
  return {
    connectionStatusOf() {
      return { current: () => ({ state: 'connected', toolCount: 2, connectedAt: Date.now() }) }
    },
  }
}

async function waitForServer(url, attempts = 100) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const response = await fetch(`${url}/health`)
      if (response.ok) return
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('mock server did not start')
}

async function main() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-manager-service-'))
  const home = path.join(tempRoot, 'home')
  const workspacePath = path.join(tempRoot, 'workspace')
  await fs.mkdir(workspacePath, { recursive: true })
  process.env.DSH_HOME = home

  process.env.PORT = MOCK_PORT
  process.env.MOCK_OAUTH_QUIET = '1'
  await import(`file://${path.join(import.meta.dirname, 'mock-oauth-mcp', 'server.mjs').replace(/\\/g, '/')}`)
  await waitForServer(MOCK_BASE)

  const credentials = fakeCredentials()
  const manager = fakeManager()
  const workspaceRegistry = {
    list: () => [
      {
        id: 'w-demo',
        title: '演示工作区',
        path: workspacePath,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
  }
  const services = {
    credentials,
    mcpManager: manager,
    workspaceRegistry,
    agents: { list: () => [] },
    workingDirectory: { get: (session) => session.header.cwd },
  }
  const ctx = {
    get: (name) => services[name],
    logger: { info() {}, warn() {}, error() {} },
  }

  const { OAuthManager } = await import('../lib/oauth.js')
  const { McpRuntime } = await import('../lib/runtime.js')
  const { createService } = await import('../lib/service.js')
  const { registerRoutes } = await import('../lib/api.js')

  const oauth = new OAuthManager({ ctx, logger: ctx.logger })
  const service = createService({ ctx, oauth, runtime: undefined, logger: ctx.logger })
  const runtime = new McpRuntime({
    ctx,
    oauth,
    logger: ctx.logger,
    resolveWorkspace: (cwd) => service.resolveWorkspacePath(cwd),
  })
  service.runtime = runtime

  try {
    await check('empty state reports both scopes and the manager', async () => {
      const state = await service.state()
      assert.equal(state.ok, true)
      assert.deepEqual(state.user.servers, [])
      assert.equal(state.workspace.id, 'w-demo')
      assert.equal(state.user.serversFile.endsWith('servers.json'), true)
      assert.equal(state.user.serversFile.includes(`${path.sep}mcp-manager${path.sep}`), true)
      assert.equal(state.manager.available, true)
      assert.equal(state.workspaces.length, 1)
    })

    await check('saving a user-scope OAuth server writes the store and registers a template header', async () => {
      await service.saveServer({
        scope: 'user',
        server: {
          name: 'mock',
          transport: 'streamable-http',
          url: `${MOCK_BASE}/mcp`,
          oauth: { enabled: true },
          enabled: true,
        },
      })
      const raw = JSON.parse(await fs.readFile(path.join(home, 'mcp-manager', 'servers.json'), 'utf8'))
      assert.equal(raw.version, 1)
      assert.equal(raw.servers.mock.transport, 'streamable-http')
      const registered = manager.registered.get('mock')
      assert.ok(registered, 'the manager received the server')
      assert.equal(registered.headers.Authorization, 'Bearer ${credential:MCP_OAUTH_USER_MOCK}')
      const state = await service.state()
      assert.equal(state.user.servers[0].name, 'mock')
      assert.equal(state.user.servers[0].status.state, 'connected')
      assert.equal(state.user.servers[0].oauth.connected, false)
    })

    await check('duplicate names are refused with a field error', async () => {
      await assert.rejects(
        () =>
          service.saveServer({
            scope: 'user',
            server: { name: 'mock', transport: 'streamable-http', url: `${MOCK_BASE}/mcp` },
          }),
        (error) => error.code === 'name-duplicate' && error.field === 'name',
      )
    })

    await check('probing an unauthenticated server reports the OAuth challenge', async () => {
      const result = await service.probeServer({ scope: 'user', name: 'mock' })
      assert.equal(result.probe.ok, false)
      assert.equal(result.probe.stage, 'auth')
      assert.equal(result.probe.needsAuth, true)
    })

    let flow
    await check('oauth start returns an authorization URL', async () => {
      flow = await service.startOAuth({ scope: 'user', name: 'mock', origin: 'http://127.0.0.1:3080' })
      assert.match(flow.url, /^http:\/\/127\.0\.0\.1:\d+\/authorize\?/)
      assert.ok(flow.flowId)
      assert.equal(new URL(flow.url).searchParams.get('redirect_uri'), OAUTH_CALLBACK)
    })

    await check('the callback stores the grant and rewires the server', async () => {
      const authorize = await fetch(flow.url, { redirect: 'manual' })
      assert.equal(authorize.status, 302)
      const location = new URL(authorize.headers.get('location'))
      const completed = await oauth.complete(location.searchParams)
      assert.equal(completed.ok, true, completed.html)
      const status = await service.oauthStatus({ flowId: flow.flowId })
      assert.equal(status.flow.status, 'connected')
      assert.deepEqual(manager.restarts, ['mock'], 'the server was restarted so the token applies')
      const info = await oauth.infoFor({ scope: 'user', serverName: 'mock' })
      assert.equal(info.connected, true)
    })

    await check('an authenticated probe lists the server tools', async () => {
      const result = await service.probeServer({ scope: 'user', name: 'mock' })
      assert.equal(result.probe.ok, true, JSON.stringify(result.probe))
      assert.deepEqual(result.probe.toolNames.sort(), ['add', 'echo', 'whoami'])
      const state = await service.state()
      assert.equal(state.user.servers[0].lastProbe.ok, true)
    })

    await check('disabling a server withdraws it from the manager and re-enabling restores it', async () => {
      await service.toggleServer({ scope: 'user', name: 'mock', enabled: false })
      assert.equal(manager.registered.has('mock'), false)
      await service.toggleServer({ scope: 'user', name: 'mock', enabled: true })
      assert.equal(manager.registered.has('mock'), true)
    })

    await check('workspace scope writes the workspace store and mounts per agent only there', async () => {
      await service.saveServer({
        scope: 'workspace',
        workspaceId: 'w-demo',
        server: {
          name: 'ws-mock',
          transport: 'streamable-http',
          url: `${MOCK_BASE}/mcp`,
          headers: { 'X-Workspace': 'demo' },
        },
      })
      const raw = JSON.parse(await fs.readFile(path.join(workspacePath, '.dsh', 'mcp.json'), 'utf8'))
      assert.equal(raw.servers['ws-mock'].url, `${MOCK_BASE}/mcp`)
      assert.equal(manager.registered.has('ws-mock'), false, 'workspace servers never join the global manager')

      // The MCP client package cannot resolve outside DSH, so a stub stands in.
      runtime.mcpModule = fakeFiberModule()
      const mounts = []
      const agent = {
        id: 's1',
        session: { id: 's1', header: { cwd: path.join(workspacePath, 'sub') } },
        ctx: {
          plugin(module, config) {
            mounts.push(config)
            return { dispose: async () => undefined }
          },
        },
      }
      await runtime.mountForAgent(agent)
      assert.equal(mounts.length, 1)
      assert.equal(mounts[0].serverName, 'ws-mock')
      assert.equal(mounts[0].expandTemplates, true)
      assert.equal(mounts[0].failOnStartupError, false)
      assert.equal(mounts[0].headers['X-Workspace'], 'demo')

      const state = await service.state({ workspaceId: 'w-demo' })
      assert.equal(state.workspace.servers.length, 1)
      assert.equal(state.workspace.servers[0].status.state, 'connected')
      assert.equal(state.workspace.servers[0].status.agents, 1)

      // A session outside the workspace never mounts it.
      const outside = {
        id: 's2',
        session: { id: 's2', header: { cwd: os.tmpdir() } },
        ctx: { plugin() { throw new Error('should not mount') } },
      }
      await runtime.mountForAgent(outside)
      assert.equal(mounts.length, 1)
    })

    await check('cross-scope name collisions are refused', async () => {
      await assert.rejects(
        () =>
          service.saveServer({
            scope: 'workspace',
            workspaceId: 'w-demo',
            server: { name: 'mock', transport: 'streamable-http', url: `${MOCK_BASE}/mcp` },
          }),
        (error) => error.code === 'name-duplicate',
      )
    })

    await check('the HTTP routes answer state and actions for the owner peer', async () => {
      const routes = new Map()
      const routeCtx = {
        connection: {
          fetch: {
            register(route) {
              routes.set(`${route.path}:${route.methods.join(',')}`, route)
              return async () => routes.delete(`${route.path}:${route.methods.join(',')}`)
            },
          },
        },
      }
      registerRoutes(routeCtx, service, ctx.logger)
      assert.equal(routes.size, 2)
      assert.deepEqual(
        [...routes.keys()].sort(),
        ['/api/plugins/mcp-manager/action:POST', '/api/plugins/mcp-manager/state:GET'],
      )

      const stateRoute = routes.get('/api/plugins/mcp-manager/state:GET')
      const response = await stateRoute.fetch(new Request('http://127.0.0.1/api/plugins/mcp-manager/state'))
      assert.equal(response.status, 200)
      const payload = await response.json()
      assert.equal(payload.ok, true)
      assert.equal(payload.user.servers[0].name, 'mock')

      const actionRoute = routes.get('/api/plugins/mcp-manager/action:POST')
      const denied = await actionRoute.fetch(
        new Request('http://127.0.0.1/api/plugins/mcp-manager/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'mcp.save', scope: 'user', server: { name: 'bad name' } }),
        }),
      )
      const errorPayload = await denied.json()
      assert.equal(errorPayload.ok, false)
      assert.equal(errorPayload.error.code, 'name-invalid')

      const hostile = await actionRoute.fetch(
        new Request('http://127.0.0.1/api/plugins/mcp-manager/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'mcp.save',
            scope: 'user',
            server: {
              name: 'header-injection',
              transport: 'streamable-http',
              url: 'http://127.0.0.1:1/mcp',
              headers: { 'X-Test': 'a\r\nX-Evil: 1' },
            },
          }),
        }),
      )
      const headerPayload = await hostile.json()
      assert.equal(headerPayload.ok, false)
      assert.equal(headerPayload.error.code, 'value-invalid')
    })

    await check('deleting a server removes it from the store and the manager', async () => {
      await service.deleteServer({ scope: 'user', name: 'mock' })
      assert.equal(manager.registered.has('mock'), false)
      const state = await service.state()
      assert.equal(state.user.servers.length, 0)
      assert.equal((await oauth.infoFor({ scope: 'user', serverName: 'mock' })).connected, false)
    })

    await check('a workspace server reports inactive when no session mounts it', async () => {
      runtime.forgetAgent('s1')
      const status = runtime.workspaceStatus(workspacePath, 'ws-mock')
      assert.equal(status.state, 'inactive')
      assert.equal(status.agents, 0)
    })

    await check('grant payloads with missing token fields stay lossless-JSON', async () => {
      await oauth.storeGrant(
        { scope: 'user', serverName: 'sparse' },
        {
          accessToken: 'at_sparse',
          refreshToken: undefined,
          expiresAt: undefined,
          clientId: 'client_sparse',
          clientSecret: undefined,
          redirectUri: OAUTH_CALLBACK,
          installId: undefined,
          tokenEndpoint: `${MOCK_BASE}/token`,
          authorizationServer: MOCK_BASE,
          resource: undefined,
          scopes: undefined,
          account: undefined,
        },
      )
      const info = await oauth.infoFor({ scope: 'user', serverName: 'sparse' })
      assert.equal(info.connected, true, 'the grant stores even when the token response omits fields')
      await oauth.disconnect({ scope: 'user', serverName: 'sparse' })
    })

    await check('grant payloads survive exotic values the store cannot represent', async () => {
      await oauth.storeGrant(
        { scope: 'user', serverName: 'exotic' },
        {
          accessToken: 'at_exotic',
          refreshToken: undefined,
          expiresAt: new Date('2030-01-01T00:00:00Z'),
          clientId: 'client_exotic',
          clientSecret: null,
          redirectUri: OAUTH_CALLBACK,
          installId: 12345678901234567890n,
          tokenEndpoint: `${MOCK_BASE}/token`,
          authorizationServer: MOCK_BASE,
          resource: undefined,
          scopes: new Set(['default']),
          account: undefined,
        },
      )
      const record = await credentials.readRecord(oauth.recordKeyFor('user', 'exotic'))
      assert.equal(record.kind, 'grant')
      assert.equal(typeof record.payload.expiresAt, 'string', 'a Date becomes an ISO string')
      assert.equal(typeof record.payload.installId, 'string', 'a bigint becomes a string')
      assert.deepEqual(record.payload.scopes, ['default'], 'a Set becomes an array')
      await oauth.disconnect({ scope: 'user', serverName: 'exotic' })
    })

    await check('a grant from the previous release is adopted and moved to the new record owner', async () => {
      const [currentKey, legacyKey] = oauth.recordKeysFor('user', 'legacy-grant')
      assert.equal(currentKey, 'mcp-manager/user-legacy-grant')
      assert.equal(legacyKey, 'mcp-skills/user-legacy-grant')
      const legacyRecord = {
        kind: 'grant',
        payload: {
          version: 1,
          scope: 'user',
          serverName: 'legacy-grant',
          clientId: 'client_legacy',
          refreshToken: 'rt_legacy',
          tokenEndpoint: `${MOCK_BASE}/token`,
          authorizationServer: MOCK_BASE,
        },
      }
      await credentials.modifyRecord(legacyKey, async () => legacyRecord)
      assert.equal(await credentials.readRecord(currentKey), undefined)

      const record = await oauth.readGrantRecord('user', 'legacy-grant')
      assert.deepEqual(record, legacyRecord, 'the old record is read as-is')
      assert.deepEqual(await credentials.readRecord(currentKey), legacyRecord, 'it is written under the new owner')
      assert.equal(await credentials.readRecord(legacyKey), undefined, 'the old copy is dropped')
    })

    await check('credential record ids satisfy the credentials key grammar', () => {
      const names = ['firecrawl', 'my-server', 'my_server', 'My Server', 'a.b', '123server', '_leading']
      for (const name of names) {
        for (const [scope, target] of [['user', undefined], ['workspace', workspacePath]]) {
          const [key, legacyKey] = oauth.recordKeysFor(scope, name, target)
          for (const candidate of [key, legacyKey]) {
            const [owner, id, ...rest] = candidate.split('/')
            assert.equal(rest.length, 0, `${candidate} must have exactly one slash`)
            assert.match(owner, /^[a-z][a-z0-9-]*$/)
            assert.match(id, /^[a-z][a-z0-9-]*$/, `${name} produced an invalid id: ${id}`)
          }
        }
      }
      assert.equal(oauth.recordKeyFor('user', 'firecrawl'), 'mcp-manager/user-firecrawl')
      assert.notEqual(
        oauth.recordKeyFor('user', 'my_server'),
        oauth.recordKeyFor('user', 'my-server'),
        'names a slug conflates must keep distinct grants',
      )
    })

    await check('a workspace is resolved from the filesystem when the registry is unavailable', async () => {
      const saved = services.workspaceRegistry
      delete services.workspaceRegistry
      try {
        const nested = path.join(workspacePath, 'packages', 'app')
        assert.equal(service.resolveWorkspacePath(nested), workspacePath)
        assert.equal(service.resolveWorkspacePath(path.join(tempRoot, 'elsewhere')), undefined)
      } finally {
        services.workspaceRegistry = saved
      }
    })

    await check('renaming a server moves its OAuth grant instead of signing out', async () => {
      await service.saveServer({
        scope: 'user',
        server: {
          name: 'rename-src',
          transport: 'streamable-http',
          url: `${MOCK_BASE}/mcp`,
          oauth: { enabled: true },
        },
      })
      const flow = await service.startOAuth({ scope: 'user', name: 'rename-src', origin: 'http://127.0.0.1:3080' })
      const authorize = await fetch(flow.url, { redirect: 'manual' })
      const location = new URL(authorize.headers.get('location'))
      const completed = await oauth.complete(location.searchParams)
      assert.equal(completed.ok, true, completed.html)
      assert.equal((await oauth.infoFor({ scope: 'user', serverName: 'rename-src' })).connected, true)

      await service.saveServer({
        scope: 'user',
        previousName: 'rename-src',
        server: {
          name: 'rename-dst',
          transport: 'streamable-http',
          url: `${MOCK_BASE}/mcp`,
          oauth: { enabled: true },
        },
      })
      assert.equal((await oauth.infoFor({ scope: 'user', serverName: 'rename-src' })).connected, false)
      assert.equal((await oauth.infoFor({ scope: 'user', serverName: 'rename-dst' })).connected, true)
      const headers = await oauth.resolvedHeaders({
        scope: 'user',
        serverName: 'rename-dst',
        entry: { transport: 'streamable-http', url: `${MOCK_BASE}/mcp`, oauth: { enabled: true } },
      })
      assert.match(headers.Authorization, /^Bearer /)
      assert.equal(manager.registered.has('rename-dst'), true)
      assert.equal(manager.registered.has('rename-src'), false)
    })
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  }

  const failures = results.filter((result) => !result.ok)
  console.log(`\n${results.length - failures.length}/${results.length} checks passed`)
  process.exit(failures.length > 0 ? 1 : 0)
}

await main()
