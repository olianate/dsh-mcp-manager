/**
 * Live MCP runtime.
 *
 * User-scope servers are registered with the shared MCP manager, so they become
 * ordinary host-wide MCP instances with status, restart, and tool discovery.
 *
 * Workspace-scope servers are mounted per agent: a session working inside a
 * workspace gets its own MCP client instance mounted on that agent's context,
 * which is what keeps those tools from leaking into other workspaces.
 */

import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { pathKey } from './paths.js'
import { probeEntry } from './probe.js'

/** Credential template the MCP client expands at connect time. */
function credentialTemplate(reference) {
  return `Bearer \${credential:${reference}}`
}

/**
 * Build the entry one MCP client instance receives.
 * @param {object} entry - normalized stored entry.
 * @param {object} options - scope context.
 * @returns {object} config for `dsh-mcp-client` or the MCP manager.
 */
export function clientConfig(entry, options) {
  const config = { transport: entry.transport }
  if (entry.transport === 'streamable-http') {
    const headers = { ...(entry.headers ?? {}) }
    if (entry.oauth?.enabled === true && options.credentialRef !== undefined) {
      headers.Authorization = credentialTemplate(options.credentialRef)
    }
    config.url = entry.url
    config.headers = headers
  } else {
    config.command = entry.command
    config.args = entry.args ?? []
    config.env = entry.env ?? {}
    if (entry.cwd !== undefined) config.cwd = entry.cwd
  }
  if (entry.startupTimeoutMs !== undefined) config.startupTimeoutMs = entry.startupTimeoutMs
  if (entry.toolCallTimeoutMs !== undefined) config.toolCallTimeoutMs = entry.toolCallTimeoutMs
  return config
}

/** Normalize one MCP connection status into the compact view the UI renders. */
export function describeStatus(status) {
  if (status === undefined || status === null) return { state: 'idle' }
  switch (status.state) {
    case 'connected':
      return { state: 'connected', toolCount: status.toolCount, connectedAt: status.connectedAt }
    case 'connecting':
      return { state: 'connecting', attempt: status.attempt }
    case 'reconnecting':
      return { state: 'reconnecting', attempt: status.attempt, maxAttempts: status.maxAttempts, nextRetryAtMs: status.nextRetryAtMs, detail: status.lastError }
    case 'waiting-credentials':
      return { state: 'waiting-credentials', detail: status.lastError }
    case 'failed':
      return { state: 'failed', reason: status.reason, detail: status.lastError }
    case 'disabled':
      return { state: 'disabled' }
    case 'closed':
      return { state: 'closed' }
    default:
      return { state: String(status.state ?? 'idle'), detail: status.lastError ?? status.reason }
  }
}

/** Registered, managed MCP fleet plus the per-agent workspace instances. */
export class McpRuntime {
  /**
   * @param {{ ctx: object, oauth: object, logger: object, resolveWorkspace: Function, onStatusChange?: Function }} options
   */
  constructor(options) {
    this.ctx = options.ctx
    this.oauth = options.oauth
    this.logger = options.logger
    this.resolveWorkspace = options.resolveWorkspace
    this.onStatusChange = options.onStatusChange
    this.diagnostics = options.diagnostics

    /** @type {Map<string, { signature: string, dispose: () => void }>} */
    this.userRegistrations = new Map()
    /** @type {Map<string, string>} names the manager refused, with the reason */
    this.userErrors = new Map()
    /** @type {Record<string, object>} enabled user servers, by name */
    this.userServers = {}
    /** @type {Map<string, Record<string, object>>} workspacePath -> servers */
    this.workspaceServers = new Map()
    /** @type {Map<string, { workspacePath: string, servers: Map<string, { fiber: object, signature: string }> }>} sessionId -> mounts */
    this.agentMounts = new Map()
    /** @type {Map<string, string>} `${workspacePath}\u0000${name}` -> mount failure */
    this.mountErrors = new Map()
    /** @type {Map<string, object>} mounted fibers by session and server for status reads */
    this.statusSources = new Map()
    this.mcpModule = undefined
    this.mcpModuleFailed = false
  }

  /** Load the MCP client plugin lazily so a profile without it still serves the UI. */
  /**
   * Load the MCP client plugin.
   *
   * A `link:`-installed bundle lives outside the profile, so the bare specifier
   * does not resolve from it, and the Host process does not necessarily carry
   * `DSH_INSTALL_DIR` in its own environment (that variable is injected into tool
   * shells). Anchors are tried in turn: the two Harness environment variables
   * when present, the launcher entry script, and the process directory. The first
   * hit wins, and ESM caching keeps it the same module instance the Host loaded.
   * @returns {Promise<object|undefined>} the module namespace, or undefined.
   */
  async loadClient() {
    if (this.mcpModule !== undefined) return this.mcpModule
    if (this.mcpModuleFailed) return undefined
    const specifier = '@deepseek-ai/dsh-mcp-client'
    const anchors = [
      process.env.DSH_INSTALL_DIR,
      process.env.DSH_PROFILE_DIR,
      typeof process.argv[1] === 'string' ? path.resolve(process.argv[1]) : undefined,
      path.join(process.cwd(), 'package.json'),
    ].filter((value) => typeof value === 'string' && value !== '')

    const attempts = []
    for (const anchor of anchors) {
      try {
        const require = createRequire(anchor.endsWith('package.json') ? anchor : path.join(anchor, 'noop.js'))
        attempts.push(pathToFileURL(require.resolve(specifier)).href)
      } catch (error) {
        this.diagnostics?.record('client/anchor-failed', { anchor, message: String(error?.message ?? error) })
      }
    }
    attempts.push(specifier)

    for (const target of attempts) {
      try {
        this.mcpModule = await import(target)
        this.diagnostics?.record('client/loaded', { via: target })
        return this.mcpModule
      } catch (error) {
        this.diagnostics?.record('client/load-failed', { via: target, message: String(error?.message ?? error) })
      }
    }
    this.mcpModuleFailed = true
    this.logger.warn?.(`mcp-manager: cannot load ${specifier} from ${attempts.length} location(s)`)
    return undefined
  }

  manager() {
    return this.ctx.get('mcpManager')
  }

  credentialRef(scope, name, workspacePath) {
    return this.oauth.credentialRefFor(scope, name, workspacePath)
  }

  /**
   * Reconcile the user-scope fleet with the stored configuration.
   * @param {Record<string, object>} servers - all stored user-scope servers.
   */
  setUserServers(servers) {
    this.userServers = servers
    const manager = this.manager()
    if (manager === undefined) return

    const desired = new Map()
    for (const [name, entry] of Object.entries(servers)) {
      if (entry.enabled === false) continue
      desired.set(name, entry)
    }

    for (const [name, registration] of [...this.userRegistrations]) {
      if (!desired.has(name)) {
        try {
          registration.dispose()
        } catch (error) {
          this.logger.warn?.(`mcp-manager: failed to unregister ${name}: ${String(error?.message ?? error)}`)
        }
        this.userRegistrations.delete(name)
      }
    }

    for (const [name, entry] of desired) {
      const config = clientConfig(entry, { credentialRef: this.credentialRef('user', name) })
      const signature = JSON.stringify(config)
      const current = this.userRegistrations.get(name)
      if (current !== undefined && current.signature === signature) continue
      if (current !== undefined) {
        try {
          current.dispose()
        } catch {
          // ignore, replaced below
        }
        this.userRegistrations.delete(name)
      }
      try {
        const dispose = manager.register(name, config)
        this.userRegistrations.set(name, { signature, dispose })
        this.userErrors.delete(name)
      } catch (error) {
        const message = String(error?.message ?? error)
        this.userErrors.set(name, message)
        this.logger.warn?.(`mcp-manager: cannot register ${name}: ${message}`)
      }
    }
  }

  /**
   * Replace the workspace-scope configuration and remount affected live agents.
   * @param {Map<string, Record<string, object>>} workspaceServers
   * @returns {Promise<void>}
   */
  async setWorkspaceServers(workspaceServers) {
    this.workspaceServers = workspaceServers
    await this.remountAll()
  }

  /** Every workspace path that currently has at least one enabled server. */
  workspacePathsWithServers() {
    return [...this.workspaceServers.keys()]
  }

  /**
   * Mount the workspace servers of one agent's working directory.
   * @param {object} agent - live Agent from `agent/created`.
   * @returns {Promise<void>}
   */
  async mountForAgent(agent) {
    const sessionId = String(agent.session?.id ?? agent.id)
    const record = (event, details) => this.diagnostics?.record(event, { sessionId, ...details })
    const workingDirectory = this.ctx.get('workingDirectory')
    const cwd =
      workingDirectory !== undefined
        ? workingDirectory.get(agent.session)
        : agent.session?.header?.cwd
    if (typeof cwd !== 'string' || cwd === '') {
      record('mount/skip', { reason: 'no-cwd', hasWorkingDirectory: workingDirectory !== undefined })
      this.logger.warn?.(`mcp-manager: session ${sessionId} has no working directory; workspace servers not mounted`)
      return
    }
    const workspacePath = this.resolveWorkspace(cwd)
    if (workspacePath === undefined) {
      record('mount/skip', { reason: 'no-workspace', cwd })
      return
    }
    const servers = this.serversForWorkspace(workspacePath)
    if (servers === undefined) {
      record('mount/skip', { reason: 'no-servers', cwd, workspacePath, known: [...this.workspaceServers.keys()] })
      this.logger.warn?.(`mcp-manager: no workspace servers loaded for ${workspacePath}`)
      return
    }

    const module = await this.loadClient()
    if (module === undefined) {
      this.mountErrors.set(`${workspacePath}\u0000*`, '无法加载 @deepseek-ai/dsh-mcp-client')
      record('mount/skip', { reason: 'no-client-module', workspacePath })
      return
    }

    const mounts = { workspacePath, servers: new Map() }
    this.agentMounts.set(sessionId, mounts)

    for (const [name, entry] of Object.entries(servers)) {
      if (entry.enabled === false) continue
      await this.mountOnAgent(agent, sessionId, mounts, name, entry)
    }
    record('mount', { cwd, workspacePath, mounted: [...mounts.servers.keys()] })
    this.logger.info?.(`mcp-manager: session ${sessionId} mounted ${mounts.servers.size} workspace server(s) from ${workspacePath}`)
  }

  /**
   * Workspace entries for a path, tolerating a differently spelled (or
   * differently cased) key than the one the registry produced.
   * @param {string} workspacePath - resolved session workspace directory.
   * @returns {Record<string, object>|undefined} stored entries.
   */
  serversForWorkspace(workspacePath) {
    const direct = this.workspaceServers.get(workspacePath)
    if (direct !== undefined) return direct
    const key = pathKey(workspacePath)
    for (const [candidate, servers] of this.workspaceServers) {
      if (pathKey(candidate) === key) return servers
    }
    return undefined
  }

  /** Mount one server on one agent context. */
  async mountOnAgent(agent, sessionId, mounts, name, entry) {
    const module = await this.loadClient()
    if (module === undefined) return
    const config = {
      serverName: name,
      ...clientConfig(entry, { credentialRef: this.credentialRef('workspace', name, mounts.workspacePath) }),
      expandTemplates: true,
      failOnStartupError: false,
    }
    // A module namespace object works, but a plain plugin object avoids ESM
    // interop quirks in the plugin registry.
    const pluginObject = {
      name: module.name ?? 'mcp-client',
      inject: module.inject,
      Config: module.Config,
      apply: module.apply,
    }
    const signature = JSON.stringify(config)
    const key = `${mounts.workspacePath}\u0000${name}`
    try {
      const fiber = agent.ctx.plugin(pluginObject, config)
      mounts.servers.set(name, { fiber, signature })
      this.mountErrors.delete(key)
      Promise.resolve(fiber).catch((error) => {
        const message = String(error?.message ?? error)
        this.mountErrors.set(key, message)
        this.logger.warn?.(`mcp-manager: workspace server ${name} failed: ${message}`)
        this.onStatusChange?.()
      })
    } catch (error) {
      const message = String(error?.message ?? error)
      this.mountErrors.set(key, message)
      this.logger.warn?.(`mcp-manager: cannot mount workspace server ${name}: ${message}`)
    }
  }

  /** Drop every agent mount and remount from the current configuration. */
  async remountAll() {
    const agents = this.liveAgents()
    for (const agent of agents) {
      const sessionId = String(agent.session?.id ?? agent.id)
      const mounts = this.agentMounts.get(sessionId)
      if (mounts === undefined) continue
      for (const [, mount] of mounts.servers) {
        try {
          await mount.fiber.dispose?.()
        } catch {
          // disposal failures are logged by the owning plugin
        }
      }
      this.agentMounts.delete(sessionId)
      await this.mountForAgent(agent)
    }
  }

  /** Remount one workspace after its configuration changed. */
  async remountWorkspace(workspacePath) {
    for (const agent of this.liveAgents()) {
      const sessionId = String(agent.session?.id ?? agent.id)
      const mounts = this.agentMounts.get(sessionId)
      if (mounts === undefined || pathKey(mounts.workspacePath) !== pathKey(workspacePath)) continue
      for (const [, mount] of mounts.servers) {
        try {
          await mount.fiber.dispose?.()
        } catch {
          // ignore
        }
      }
      this.agentMounts.delete(sessionId)
      await this.mountForAgent(agent)
    }
  }

  liveAgents() {
    const agents = this.ctx.get('agents')
    if (agents === undefined) return []
    try {
      return agents.list()
    } catch {
      return []
    }
  }

  /** Forget one agent's mounts (agent disposal already unwinds the fibers). */
  forgetAgent(sessionId) {
    this.agentMounts.delete(String(sessionId))
  }

  /** Status of one user-scope server, read from the shared manager. */
  userStatus(name) {
    const manager = this.manager()
    if (manager === undefined) return { state: 'unavailable' }
    if (this.userErrors.has(name)) return { state: 'failed', detail: this.userErrors.get(name) }
    try {
      const view = manager.list().find((item) => item.name === name)
      if (view === undefined) return { state: 'idle' }
      return describeStatus(view.status)
    } catch (error) {
      return { state: 'unknown', detail: String(error?.message ?? error) }
    }
  }

  /** Every server the shared manager knows about, including servers other plugins configured. */
  managerServers() {
    const manager = this.manager()
    if (manager === undefined) return []
    try {
      return manager.list().map((view) => ({
        name: view.name,
        configured: view.configured,
        managed: this.userRegistrations.has(view.name),
        status: describeStatus(view.status),
      }))
    } catch {
      return []
    }
  }

  /** Aggregate workspace status across the live agents of one workspace. */
  workspaceStatus(workspacePath, name) {
    const key = `${workspacePath}\u0000${name}`
    if (this.mountErrors.has(key)) return { state: 'failed', detail: this.mountErrors.get(key) }
    let mounted = 0
    let connected = 0
    let pending = 0
    let failure
    for (const [sessionId, mounts] of this.agentMounts) {
      if (pathKey(mounts.workspacePath) !== pathKey(workspacePath)) continue
      const mount = mounts.servers.get(name)
      if (mount === undefined) continue
      mounted += 1
      const status = this.statusOfFiber(sessionId, name, mount.fiber)
      if (status?.state === 'connected') connected += 1
      else if (status?.state === 'failed') failure ??= status
      else pending += 1
    }
    if (mounted === 0) return { state: 'inactive', agents: 0 }
    if (connected === mounted) return { state: 'connected', agents: mounted, toolCount: undefined }
    if (failure !== undefined) return { ...failure, agents: mounted }
    return { state: 'connecting', agents: mounted, detail: `${pending}/${mounted} 个会话正在连接` }
  }

  statusOfFiber(sessionId, name, fiber) {
    const module = this.mcpModule
    if (module === undefined || typeof module.connectionStatusOf !== 'function') return undefined
    try {
      const handle = module.connectionStatusOf(fiber)
      return handle === undefined ? undefined : describeStatus(handle.current())
    } catch {
      return undefined
    }
  }

  /** Restart one server in whichever scope it lives. */
  async restart(scope, workspacePath, name) {
    if (scope === 'user') {
      const manager = this.manager()
      if (manager === undefined) throw new Error('MCP 管理器不可用')
      await manager.restart(name)
      return
    }
    for (const agent of this.liveAgents()) {
      const sessionId = String(agent.session?.id ?? agent.id)
      const mounts = this.agentMounts.get(sessionId)
      if (mounts?.workspacePath !== workspacePath) continue
      const mount = mounts.servers.get(name)
      if (mount === undefined) continue
      await mount.fiber.dispose?.()
      mounts.servers.delete(name)
      await this.mountOnAgent(agent, sessionId, mounts, name, this.workspaceServers.get(workspacePath)?.[name])
    }
  }

  /**
   * Probe one stored entry with its current credentials.
   * @param {string} scope - `user` or `workspace`.
   * @param {string|undefined} workspacePath - workspace for workspace scope.
   * @param {string} name - server name.
   * @param {object} entry - stored entry.
   * @returns {Promise<object>} probe result, annotated with an OAuth hint.
   */
  async probe(scope, workspacePath, name, entry) {
    const headers = await this.oauth
      .resolvedHeaders({ scope, serverName: name, entry, workspacePath })
      .catch(() => ({ ...(entry.headers ?? {}) }))
    const result = await probeEntry(entry, { headers })
    if (result.ok === false && result.stage === 'auth') {
      return { ...result, needsAuth: entry.oauth?.enabled === true }
    }
    return { ...result, needsAuth: false }
  }

  /** Refresh every OAuth grant that is close to expiry. */
  async maintainTokens() {
    const targets = []
    for (const [name, entry] of Object.entries(this.userServers)) {
      if (entry.enabled !== false && entry.oauth?.enabled === true) {
        targets.push({ scope: 'user', serverName: name, entry })
      }
    }
    for (const [workspacePath, servers] of this.workspaceServers) {
      for (const [name, entry] of Object.entries(servers)) {
        if (entry.enabled !== false && entry.oauth?.enabled === true) {
          targets.push({ scope: 'workspace', serverName: name, entry, workspacePath })
        }
      }
    }
    for (const target of targets) {
      await this.oauth.ensureFresh(target).catch(() => undefined)
    }
  }

  dispose() {
    for (const [, registration] of this.userRegistrations) {
      try {
        registration.dispose()
      } catch {
        // ignore
      }
    }
    this.userRegistrations.clear()
    this.agentMounts.clear()
  }
}
