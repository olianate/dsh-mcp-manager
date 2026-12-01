/**
 * The management service behind the settings page: it owns the two server
 * stores, the live runtime, and the OAuth flows, and it assembles the single
 * state document the browser renders.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'

import { migrateLegacyData } from './legacy.js'
import {
  dshHome,
  isInside,
  userServersFile,
  workspaceServersFile,
} from './paths.js'
import { normalizeServer, readStore, removeServer, StoreError, writeStore } from './store.js'

/** Failure carrying a machine code and an English message for the API envelope. */
export class ServiceError extends Error {
  constructor(code, message, field) {
    super(message)
    this.name = 'ServiceError'
    this.code = code
    this.field = field
  }
}

/** Serialize mutations so two writes can never interleave. */
function createLock() {
  let tail = Promise.resolve()
  return (operation) => {
    const run = tail.then(operation, operation)
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

/**
 * @param {object} options - wiring from the plugin entry.
 * @param {object} options.ctx - Host context.
 * @param {object} options.oauth - OAuth manager.
 * @param {object} options.runtime - MCP runtime.
 * @param {object} options.logger - logger.
 * @returns {McpManagerService}
 */
export function createService(options) {
  return new McpManagerService(options)
}

class McpManagerService {
  constructor({ ctx, oauth, runtime, logger }) {
    this.ctx = ctx
    this.oauth = oauth
    this.runtime = runtime
    this.logger = logger
    this.lock = createLock()
    /** @type {{ userServers: Record<string, object>, workspaceServers: Map<string, Record<string, object>> }} */
    this.snapshot = { userServers: {}, workspaceServers: new Map() }
    this.workspaceSignature = ''
    this.initialized = false
    this.legacyChecked = false
    /** @type {Map<string, object>} last probe per scope/server for the UI */
    this.lastProbes = new Map()
  }

  /** Every registered workspace, newest first. */
  workspaces() {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return []
    try {
      return registry
        .list()
        .map((workspace) => ({
          id: String(workspace.id),
          title: String(workspace.title ?? path.basename(workspace.path)),
          path: String(workspace.path),
        }))
        .sort((left, right) => left.title.localeCompare(right.title))
    } catch (error) {
      this.logger.warn?.(`mcp-manager: cannot list workspaces: ${String(error?.message ?? error)}`)
      return []
    }
  }

  /**
   * Resolve the workspace a session directory belongs to.
   *
   * A registered workspace wins (longest matching path), but the filesystem is
   * the fallback and the real contract: `<dir>/.dsh/mcp.json` marks a workspace
   * scope, so a session mounts those servers even when the registry service is
   * unavailable in this plugin's context.
   * @param {string} cwd - session working directory.
   * @returns {string|undefined} absolute workspace path.
   */
  resolveWorkspacePath(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return undefined
    let best
    for (const workspace of this.workspaces()) {
      if (!isInside(workspace.path, cwd)) continue
      if (best === undefined || workspace.path.length > best.length) best = workspace.path
    }
    if (best !== undefined) return best
    let directory = path.resolve(cwd)
    for (;;) {
      if (existsSync(workspaceServersFile(directory))) return directory
      const parent = path.dirname(directory)
      if (parent === directory) return undefined
      directory = parent
    }
  }

  findWorkspace(workspaceId) {
    if (typeof workspaceId !== 'string' || workspaceId === '') return undefined
    return this.workspaces().find((workspace) => workspace.id === workspaceId)
  }

  requireWorkspace(workspaceId) {
    const workspace = this.findWorkspace(workspaceId)
    if (workspace === undefined) throw new ServiceError('workspace-unknown', '请选择一个工作区', 'workspaceId')
    return workspace
  }

  /** Import the previous release's store once, before the first read. */
  async migrateLegacyOnce() {
    if (this.legacyChecked) return
    this.legacyChecked = true
    await migrateLegacyData({ logger: this.logger })
  }

  /** Read both stores and reconcile the runtime. */
  async reconcile({ force = false } = {}) {
    await this.migrateLegacyOnce()
    const userStore = await readStore(userServersFile())
    const workspaceServers = new Map()
    for (const workspace of this.workspaces()) {
      const store = await readStore(workspaceServersFile(workspace.path))
      if (store.exists || Object.keys(store.servers).length > 0) {
        workspaceServers.set(workspace.path, store.servers)
      }
    }
    this.snapshot = { userServers: userStore.servers, workspaceServers }
    this.runtime.setUserServers(userStore.servers)
    const signature = JSON.stringify([...workspaceServers.entries()].sort((left, right) => left[0].localeCompare(right[0])))
    if (force || signature !== this.workspaceSignature) {
      this.workspaceSignature = signature
      await this.runtime.setWorkspaceServers(workspaceServers)
    }
    this.initialized = true
  }

  /** Ensure the runtime is reconciled at least once. */
  async ready() {
    if (!this.initialized) await this.reconcile({ force: true })
  }

  serversOf(scope, workspace) {
    if (scope === 'user') return this.snapshot.userServers
    if (workspace === undefined) return {}
    return this.snapshot.workspaceServers.get(workspace.path) ?? {}
  }

  /**
   * Names used by the other scope or by siblings, used to reject tool-name
   * collisions. The entry being edited is removed so a same-name edit passes.
   */
  reservedNames(scope, workspace, previousName) {
    const reserved = new Set()
    if (scope === 'user') {
      for (const key of Object.keys(this.snapshot.userServers)) reserved.add(key)
      for (const servers of this.snapshot.workspaceServers.values()) {
        for (const key of Object.keys(servers)) reserved.add(key)
      }
    } else {
      for (const key of Object.keys(this.snapshot.userServers)) reserved.add(key)
      const servers = this.serversOf('workspace', workspace)
      for (const key of Object.keys(servers)) reserved.add(key)
    }
    if (previousName !== undefined) reserved.delete(previousName)
    return [...reserved]
  }

  /** UI view of one stored server. */
  async serverView(scope, workspace, name, entry) {
    const workspacePath = scope === 'workspace' ? workspace?.path : undefined
    const oauth = entry.oauth?.enabled === true
    let oauthInfo = { enabled: false }
    if (oauth) {
      oauthInfo = { enabled: true, ...(await this.oauth.infoFor({ scope, serverName: name, workspacePath })) }
    }
    const status =
      scope === 'user' ? this.runtime.userStatus(name) : this.runtime.workspaceStatus(workspacePath, name)
    const probeKey = `${scope}\u0000${workspacePath ?? ''}\u0000${name}`
    return {
      name,
      enabled: entry.enabled !== false,
      transport: entry.transport,
      url: entry.url,
      headers: entry.headers ?? {},
      command: entry.command,
      args: entry.args ?? [],
      env: entry.env ?? {},
      cwd: entry.cwd,
      startupTimeoutMs: entry.startupTimeoutMs,
      toolCallTimeoutMs: entry.toolCallTimeoutMs,
      oauth: oauthInfo,
      status,
      lastProbe: this.lastProbes.get(probeKey),
    }
  }

  /**
   * Assemble the state document the settings page renders.
   * @param {{ workspaceId?: string }} [query] - selected workspace.
   * @returns {Promise<object>} state.
   */
  async state(query = {}) {
    await this.reconcile()
    const workspaces = this.workspaces()
    const selected = this.findWorkspace(query.workspaceId) ?? workspaces[0]

    const userServers = []
    for (const [name, entry] of Object.entries(this.snapshot.userServers)) {
      userServers.push(await this.serverView('user', undefined, name, entry))
    }
    userServers.sort((left, right) => left.name.localeCompare(right.name))

    let workspaceView
    if (selected !== undefined) {
      const servers = []
      for (const [name, entry] of Object.entries(this.serversOf('workspace', selected))) {
        servers.push(await this.serverView('workspace', selected, name, entry))
      }
      servers.sort((left, right) => left.name.localeCompare(right.name))
      workspaceView = {
        ...selected,
        serversFile: workspaceServersFile(selected.path),
        servers,
      }
    }

    const managedNames = new Set()
    for (const servers of this.snapshot.workspaceServers.values()) {
      for (const name of Object.keys(servers)) managedNames.add(name)
    }
    for (const name of Object.keys(this.snapshot.userServers)) managedNames.add(name)

    const userStore = await readStore(userServersFile())
    return {
      ok: true,
      now: Date.now(),
      home: dshHome(),
      platform: process.platform,
      user: {
        scope: 'user',
        serversFile: userServersFile(),
        serversFileExists: userStore.exists,
        serversError: userStore.error,
        servers: userServers,
      },
      workspace: workspaceView,
      workspaces: workspaces.map((workspace) => ({
        ...workspace,
        serverCount: Object.keys(this.snapshot.workspaceServers.get(workspace.path) ?? {}).length,
      })),
      manager: {
        available: this.ctx.get('mcpManager') !== undefined,
        servers: this.runtime.managerServers(),
      },
      diagnostics: {
        managedNames: [...managedNames],
        mountErrors: [...this.runtime.mountErrors.entries()].map(([key, message]) => {
          const [workspacePath, name] = key.split('\u0000')
          return { workspacePath, name, message }
        }),
      },
    }
  }

  /** Persist one server and reconcile. */
  async saveServer(body) {
    return await this.lock(async () => {
      await this.ready()
      const scope = body.scope === 'workspace' ? 'workspace' : 'user'
      const workspace = scope === 'workspace' ? this.requireWorkspace(body.workspaceId) : undefined
      const previousName = typeof body.previousName === 'string' && body.previousName !== '' ? body.previousName : undefined
      const { name, entry } = normalizeServer(body.server, {
        previousName,
        reserved: this.reservedNames(scope, workspace, previousName),
      })
      const file = scope === 'user' ? userServersFile() : workspaceServersFile(workspace.path)
      const store = await readStore(file)
      if (previousName !== undefined && previousName !== name) removeServer(store.servers, previousName)
      store.servers[name] = { ...entry, updatedAt: new Date().toISOString() }
      await writeStore(file, store.servers)
      if (previousName !== undefined && previousName !== name) {
        // A rename must not silently sign the user out: move the grant first.
        await this.oauth.migrateGrant(
          { scope, serverName: previousName, workspacePath: workspace?.path },
          { scope, serverName: name, workspacePath: workspace?.path },
        )
        this.oauth.cancelFlows(
          (flow) => flow.scope === scope && flow.serverName === previousName && flow.workspacePath === workspace?.path,
        )
      }
      await this.reconcile({ force: scope === 'workspace' })
      return { ok: true, name, scope }
    })
  }

  /** Delete one server and withdraw its instance. */
  async deleteServer(body) {
    return await this.lock(async () => {
      await this.ready()
      const scope = body.scope === 'workspace' ? 'workspace' : 'user'
      const workspace = scope === 'workspace' ? this.requireWorkspace(body.workspaceId) : undefined
      const name = String(body.name ?? '')
      const file = scope === 'user' ? userServersFile() : workspaceServersFile(workspace.path)
      const store = await readStore(file)
      if (!removeServer(store.servers, name)) {
        throw new ServiceError('unknown-server', `没有名为 ${name} 的服务器`, 'name')
      }
      await writeStore(file, store.servers)
      await this.oauth.disconnect({ scope, serverName: name, workspacePath: workspace?.path })
      this.oauth.cancelFlows((flow) => flow.scope === scope && flow.serverName === name && flow.workspacePath === workspace?.path)
      this.lastProbes.delete(`${scope}\u0000${workspace?.path ?? ''}\u0000${name}`)
      await this.reconcile({ force: scope === 'workspace' })
      return { ok: true }
    })
  }

  /** Enable or disable one stored server. */
  async toggleServer(body) {
    return await this.lock(async () => {
      await this.ready()
      const scope = body.scope === 'workspace' ? 'workspace' : 'user'
      const workspace = scope === 'workspace' ? this.requireWorkspace(body.workspaceId) : undefined
      const name = String(body.name ?? '')
      const file = scope === 'user' ? userServersFile() : workspaceServersFile(workspace.path)
      const store = await readStore(file)
      const entry = store.servers[name]
      if (entry === undefined) throw new ServiceError('unknown-server', `没有名为 ${name} 的服务器`, 'name')
      store.servers[name] = { ...entry, enabled: body.enabled === true, updatedAt: new Date().toISOString() }
      await writeStore(file, store.servers)
      await this.reconcile({ force: scope === 'workspace' })
      return { ok: true }
    })
  }

  /** Restart one live server. */
  async restartServer(body) {
    await this.ready()
    const scope = body.scope === 'workspace' ? 'workspace' : 'user'
    const workspace = scope === 'workspace' ? this.requireWorkspace(body.workspaceId) : undefined
    const name = String(body.name ?? '')
    const entry = this.serversOf(scope, workspace)[name]
    if (entry === undefined) throw new ServiceError('unknown-server', `没有名为 ${name} 的服务器`, 'name')
    await this.oauth.ensureFresh({ scope, serverName: name, entry, workspacePath: workspace?.path }).catch(() => undefined)
    await this.runtime.restart(scope, workspace?.path, name)
    return { ok: true }
  }

  /** Probe one stored server without touching live instances. */
  async probeServer(body) {
    await this.ready()
    const scope = body.scope === 'workspace' ? 'workspace' : 'user'
    const workspace = scope === 'workspace' ? this.requireWorkspace(body.workspaceId) : undefined
    const name = String(body.name ?? '')
    const entry = this.serversOf(scope, workspace)[name]
    if (entry === undefined) throw new ServiceError('unknown-server', `没有名为 ${name} 的服务器`, 'name')
    const result = await this.runtime.probe(scope, workspace?.path, name, entry)
    const key = `${scope}\u0000${workspace?.path ?? ''}\u0000${name}`
    this.lastProbes.set(key, { ...result, at: Date.now() })
    return { ok: true, probe: result }
  }

  /** Begin an OAuth authorization for one server. */
  async startOAuth(body) {
    await this.ready()
    const scope = body.scope === 'workspace' ? 'workspace' : 'user'
    const workspace = scope === 'workspace' ? this.requireWorkspace(body.workspaceId) : undefined
    const name = String(body.name ?? '')
    const entry = this.serversOf(scope, workspace)[name]
    if (entry === undefined) throw new ServiceError('unknown-server', `没有名为 ${name} 的服务器`, 'name')
    const origin = String(body.origin ?? '')
    const flow = await this.oauth.start({ scope, serverName: name, entry, workspacePath: workspace?.path, origin })
    return { ok: true, ...flow }
  }

  /** Poll one authorization flow and rewire the instance once it succeeds. */
  async oauthStatus(body) {
    const flowId = String(body.flowId ?? '')
    const status = this.oauth.status(flowId)
    if (status.status === 'connected' && body.applied !== true) {
      const scope = status.scope === 'workspace' ? 'workspace' : 'user'
      const workspace = scope === 'workspace' ? this.findWorkspace(body.workspaceId) : undefined
      const servers = this.serversOf(scope, workspace)
      const entry = servers[status.serverName]
      if (entry !== undefined) {
        this.logger.info?.(`mcp-manager: authorization completed for ${status.serverName}`)
        await this.oauth.ensureFresh({ scope, serverName: status.serverName, entry, workspacePath: workspace?.path }).catch(() => undefined)
        await this.runtime.restart(scope, workspace?.path, status.serverName).catch((error) => {
          this.logger.warn?.(`mcp-manager: restart after authorization failed: ${String(error?.message ?? error)}`)
        })
      }
    }
    return { ok: true, flow: status }
  }

  /** Forget one server's grant. */
  async disconnectOAuth(body) {
    await this.ready()
    const scope = body.scope === 'workspace' ? 'workspace' : 'user'
    const workspace = scope === 'workspace' ? this.requireWorkspace(body.workspaceId) : undefined
    const name = String(body.name ?? '')
    await this.oauth.disconnect({ scope, serverName: name, workspacePath: workspace?.path })
    await this.runtime.restart(scope, workspace?.path, name).catch(() => undefined)
    return { ok: true }
  }

  /** Dispatch one action from the browser. */
  async action(body) {
    const action = String(body?.action ?? '')
    switch (action) {
      case 'mcp.save':
        return await this.saveServer(body)
      case 'mcp.delete':
        return await this.deleteServer(body)
      case 'mcp.toggle':
        return await this.toggleServer(body)
      case 'mcp.restart':
        return await this.restartServer(body)
      case 'mcp.probe':
        return await this.probeServer(body)
      case 'oauth.start':
        return await this.startOAuth(body)
      case 'oauth.status':
        return await this.oauthStatus(body)
      case 'oauth.disconnect':
        return await this.disconnectOAuth(body)
      case 'state.refresh':
        await this.reconcile()
        return { ok: true }
      default:
        throw new ServiceError('unknown-action', `未知操作：${action}`)
    }
  }
}

export { StoreError }
