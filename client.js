/**
 * Browser half of the MCP manager.
 *
 * Renders one settings section with a scope switch (user, or the selected
 * workspace) and the server cards of that scope. All reads and writes go
 * through the plugin's own authenticated `/api/plugins/mcp-manager/*` routes;
 * the page keeps no state the Host does not own.
 */

window.__ModuleLoader__.load({
  id: 'dsh-mcp-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback, useMemo } = React

    const NS = 'mcp-manager'
    const API_BASE = 'api/plugins/mcp-manager'
    const POLL_INTERVAL_MS = 6000
    const OAUTH_POLL_MS = 1500
    const OAUTH_TIMEOUT_MS = 5 * 60 * 1000

    // ---------------------------------------------------------------- copy

    const en = {
      "nav": "MCP servers",
      "title": "MCP servers",
      "intro": "MCP servers in two scopes. User scope applies to every session on this machine; a workspace scope is stored in that workspace’s .dsh folder and mounted only for its sessions.",
      "scope.user": "User",
      "scope.workspace": "Workspace",
      "scope.label": "Scope",
      "scopeHint.user": "Applies to every session on this machine.",
      "scopeHint.workspace": "Applies only to sessions working inside {title}.",
      "scopeHint.noWorkspace": "No workspace is registered yet.",
      "workspace.select": "Workspace",
      "action.add": "Add server",
      "action.edit": "Edit",
      "action.delete": "Delete",
      "action.restart": "Restart",
      "action.probe": "Test",
      "action.connect": "Sign in",
      "action.disconnect": "Sign out",
      "action.save": "Save",
      "action.saving": "Saving…",
      "action.cancel": "Cancel",
      "state.idle": "Not started",
      "state.connected": "Connected",
      "state.connecting": "Connecting",
      "state.reconnecting": "Reconnecting",
      "state.failed": "Failed",
      "state.waiting-credentials": "Waiting for credentials",
      "state.disabled": "Disabled",
      "state.closed": "Closed",
      "state.inactive": "No session uses it",
      "state.unavailable": "MCP manager unavailable",
      "state.unknown": "Unknown",
      "status.tools": "{count} tools",
      "status.agents": "{count} sessions",
      "tools.expand": "Show tools",
      "tools.collapse": "Hide tools",
      "tools.title": "Tools ({count})",
      "tools.empty": "This server reported no tools.",
      "tools.needProbe": "Run Test to read this server's tool list.",
      "tools.truncated": "The server truncated the list.",
      "empty.mcp": "No MCP servers in this scope.",
      "empty.mcpHint": "Add one to expose its tools to the model.",
      "oauth.label": "OAuth",
      "oauth.connected": "Signed in",
      "oauth.notConnected": "Not signed in",
      "oauth.expires": "Token expires {when}",
      "oauth.expired": "Token needs renewal",
      "oauth.account": "Account {account}",
      "oauth.waiting": "Waiting for browser authorization…",
      "oauth.success": "Authorization completed.",
      "oauth.failed": "Authorization failed.",
      "oauth.popupBlocked": "Allow pop-ups for this page, then try again.",
      "oauth.open": "Open the authorization page",
      "oauth.cancel": "Stop waiting",
      "oauth.timeout": "Authorization timed out. Start it again.",
      "oauth.needsAuth": "This server requires signing in.",
      "form.newServer": "Add MCP server",
      "form.editServer": "Edit {name}",
      "form.name": "Name",
      "form.nameHint": "Used in tool names (mcp__{name}__…) and must be unique in this scope.",
      "form.transport": "Transport",
      "form.url": "Endpoint URL",
      "form.urlHint": "Streamable HTTP endpoint, for example https://mcp.example.com/mcp",
      "form.command": "Command",
      "form.commandHint": "Executable started as a child process.",
      "form.args": "Arguments",
      "form.argsHint": "One argument per line.",
      "form.env": "Environment",
      "form.envHint": "KEY=value per line. ${credential:NAME} reads a stored credential.",
      "form.cwd": "Working directory",
      "form.cwdHint": "Optional absolute path for the child process.",
      "form.headers": "Headers",
      "form.headersHint": "Name: value per line. ${credential:NAME} reads a stored credential.",
      "form.oauth": "Use OAuth",
      "form.oauthHint": "Runs authorization code + PKCE in the browser and keeps the grant in the credential store.",
      "form.oauthServer": "Authorization server",
      "form.oauthServerHint": "Optional. Leave empty to discover it from the MCP endpoint.",
      "form.scopes": "Scopes",
      "form.scopesHint": "Optional, comma separated. Leave empty to use what the server advertises.",
      "form.enabled": "Enabled",
      "form.enabledHint": "Disabled servers keep their configuration but mount no instance.",
      "probe.ok": "Tested {server} · {ms} ms",
      "probe.fail": "Connection failed ({stage}): {message}",
      "probe.auth": "Server answered with an authorization challenge.",
      "file.label": "Store",
      "file.missing": "File not created yet",
      "file.manager": "MCP manager",
      "file.managerMissing": "The MCP manager is not mounted in this profile, so user-scope servers cannot connect.",
      "file.emptyManager": "No other servers are configured in DSH.",
      "confirm.deleteServerTitle": "Delete {name}?",
      "confirm.deleteServerBody": "The entry is removed and its MCP instance stops. OAuth grants for it are removed too.",
      "confirm.confirm": "Delete",
      "saved": "Saved.",
      "deleted": "Deleted.",
      "probeDone": "Test finished.",
      "retry": "Retry",
      "loading": "Loading…",
      "loadFailed": "Could not load the manager state.",
      "writeFailed": "The deployment rejected this value.",
      "errors.name-invalid": "Use 1–32 characters: letters, digits, dot-free dash or underscore.",
      "errors.name-duplicate": "Another server already uses this name in this scope.",
      "errors.url-invalid": "Enter a valid http(s) URL.",
      "errors.command-required": "Enter the command to start.",
      "errors.transport-invalid": "Choose a transport.",
      "errors.value-invalid": "Check the highlighted value.",
      "errors.body-invalid": "The request could not be read.",
      "errors.workspace-unknown": "Select a workspace first.",
      "errors.unknown-server": "The server no longer exists.",
      "errors.description-required": "Enter a description.",
      "errors.oauth-unsupported": "OAuth needs a streamable HTTP server.",
      "errors.io-error": "The file could not be written.",
      "errors.internal": "Unexpected failure: {message}",
      "errors.unknown-action": "Unsupported action.",
    }

    const zh = {
      "nav": "MCP 服务器",
      "title": "MCP 服务器",
      "intro": "两种作用域的 MCP 服务器。用户作用域对本机的所有会话生效；工作区作用域保存在该工作区的 .dsh 目录，只为其会话挂载。",
      "scope.user": "用户",
      "scope.workspace": "工作区",
      "scope.label": "作用域",
      "scopeHint.user": "对本机所有会话生效。",
      "scopeHint.workspace": "只对在 {title} 内工作的会话生效。",
      "scopeHint.noWorkspace": "还没有已注册的工作区。",
      "workspace.select": "选择工作区",
      "action.add": "新增服务器",
      "action.edit": "编辑",
      "action.delete": "删除",
      "action.restart": "重启",
      "action.probe": "测试",
      "action.connect": "登录授权",
      "action.disconnect": "退出登录",
      "action.save": "保存",
      "action.saving": "保存中…",
      "action.cancel": "取消",
      "state.idle": "未启动",
      "state.connected": "已连接",
      "state.connecting": "连接中",
      "state.reconnecting": "重连中",
      "state.failed": "失败",
      "state.waiting-credentials": "等待凭证",
      "state.disabled": "已禁用",
      "state.closed": "已关闭",
      "state.inactive": "无会话使用",
      "state.unavailable": "MCP 管理器不可用",
      "state.unknown": "未知",
      "status.tools": "{count} 个工具",
      "status.agents": "{count} 个会话",
      "tools.expand": "展开工具列表",
      "tools.collapse": "收起工具列表",
      "tools.title": "工具（{count}）",
      "tools.empty": "该服务器没有报告工具。",
      "tools.needProbe": "点「测试」读取该服务器的工具列表。",
      "tools.truncated": "列表已被服务器截断。",
      "empty.mcp": "该作用域还没有 MCP 服务器。",
      "empty.mcpHint": "新增一个，让模型可以使用它的工具。",
      "oauth.label": "OAuth",
      "oauth.connected": "已登录",
      "oauth.notConnected": "未登录",
      "oauth.expires": "令牌到期：{when}",
      "oauth.expired": "令牌需要续期",
      "oauth.account": "账号 {account}",
      "oauth.waiting": "等待浏览器完成授权…",
      "oauth.success": "授权完成。",
      "oauth.failed": "授权失败。",
      "oauth.popupBlocked": "请允许本页面弹出窗口后重试。",
      "oauth.open": "打开授权页面",
      "oauth.cancel": "停止等待",
      "oauth.timeout": "授权超时，请重新发起。",
      "oauth.needsAuth": "该服务器需要登录授权。",
      "form.newServer": "新增 MCP 服务器",
      "form.editServer": "编辑 {name}",
      "form.name": "名称",
      "form.nameHint": "用于工具名（mcp__{name}__…），在同一作用域内必须唯一。",
      "form.transport": "传输方式",
      "form.url": "端点地址",
      "form.urlHint": "Streamable HTTP 端点，例如 https://mcp.example.com/mcp",
      "form.command": "命令",
      "form.commandHint": "作为子进程启动的可执行文件。",
      "form.args": "参数",
      "form.argsHint": "每行一个参数。",
      "form.env": "环境变量",
      "form.envHint": "每行 KEY=value。${credential:NAME} 会读取已保存的凭证。",
      "form.cwd": "工作目录",
      "form.cwdHint": "可选的绝对路径，作为子进程的工作目录。",
      "form.headers": "请求头",
      "form.headersHint": "每行 Name: value。${credential:NAME} 会读取已保存的凭证。",
      "form.oauth": "使用 OAuth",
      "form.oauthHint": "在浏览器中走授权码 + PKCE 流程，授权结果保存在凭证存储。",
      "form.oauthServer": "授权服务器",
      "form.oauthServerHint": "可选，留空则从 MCP 端点自动发现。",
      "form.scopes": "授权范围",
      "form.scopesHint": "可选，用逗号分隔；留空则使用服务器声明的范围。",
      "form.enabled": "启用",
      "form.enabledHint": "禁用的服务器保留配置，但不挂载实例。",
      "probe.ok": "测试：{server} · {ms} ms",
      "probe.fail": "连接失败（{stage}）：{message}",
      "probe.auth": "服务器返回了授权质询。",
      "file.label": "存储位置",
      "file.missing": "文件尚未创建",
      "file.manager": "MCP 管理器",
      "file.managerMissing": "当前 profile 未挂载 MCP 管理器，用户级服务器无法连接。",
      "file.emptyManager": "DSH 中没有配置其他服务器。",
      "confirm.deleteServerTitle": "删除 {name}？",
      "confirm.deleteServerBody": "条目会被删除，对应的 MCP 实例会停止，相关 OAuth 授权也会一并移除。",
      "confirm.confirm": "删除",
      "saved": "已保存。",
      "deleted": "已删除。",
      "probeDone": "测试完成。",
      "retry": "重试",
      "loading": "加载中…",
      "loadFailed": "无法读取管理状态。",
      "writeFailed": "部署没有接受这个值。",
      "errors.name-invalid": "请使用 1–32 个字符：字母、数字、短横线或下划线。",
      "errors.name-duplicate": "该作用域内已有同名服务器。",
      "errors.url-invalid": "请填写合法的 http(s) 地址。",
      "errors.command-required": "请填写启动命令。",
      "errors.transport-invalid": "请选择传输方式。",
      "errors.value-invalid": "请检查标出的字段。",
      "errors.body-invalid": "无法解析请求内容。",
      "errors.workspace-unknown": "请先选择一个工作区。",
      "errors.unknown-server": "该服务器已不存在。",
      "errors.description-required": "请填写描述。",
      "errors.oauth-unsupported": "OAuth 仅支持 Streamable HTTP 服务器。",
      "errors.io-error": "文件写入失败。",
      "errors.internal": "意外错误：{message}",
      "errors.unknown-action": "不支持的操作。",
    }

    const DICTIONARIES = { en, zh }

    function detectLanguage() {
      const tag = String(document.documentElement?.lang || navigator.language || 'en').toLowerCase()
      return tag.startsWith('zh') ? 'zh' : 'en'
    }

    function makeTranslator() {
      const language = detectLanguage()
      const dictionary = DICTIONARIES[language] ?? en
      return (key, params) => {
        let text = dictionary[key] ?? en[key] ?? key
        if (params) {
          for (const [name, value] of Object.entries(params)) {
            text = text.split(`{${name}}`).join(String(value))
          }
        }
        return text
      }
    }

    // ---------------------------------------------------------------- data

    function endpoint(suffix) {
      return new URL(`${API_BASE}/${suffix}`, document.baseURI).href
    }

    async function readJson(response) {
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (payload?.ok === false) {
        const failure = new Error(payload.error?.message ?? `HTTP ${response.status}`)
        failure.code = payload.error?.code
        failure.field = payload.error?.field
        throw failure
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return payload
    }

    async function fetchState(workspaceId, signal) {
      const url = new URL(endpoint('state'))
      if (workspaceId) url.searchParams.set('workspaceId', workspaceId)
      const response = await fetch(url.href, { credentials: 'include', signal, headers: { accept: 'application/json' } })
      return await readJson(response)
    }

    async function runAction(payload) {
      const response = await fetch(endpoint('action'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      })
      return await readJson(response)
    }

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    }

    // ------------------------------------------------------------- parsing

    /** Parse `Name: value` lines into an object; a bare `Name` line clears it. */
    function parsePairs(text) {
      const result = {}
      for (const rawLine of String(text ?? '').split(/\r?\n/)) {
        const line = rawLine.trim()
        if (line === '' || line.startsWith('#')) continue
        const separator = line.indexOf(':')
        const equals = line.indexOf('=')
        const index = separator === -1 ? equals : equals === -1 ? separator : Math.min(separator, equals)
        if (index === -1) {
          result[line] = ''
          continue
        }
        const key = line.slice(0, index).trim()
        if (key === '') continue
        result[key] = line.slice(index + 1).trim()
      }
      return result
    }

    function formatPairs(map) {
      return Object.entries(map ?? {})
        .map(([key, value]) => `${key}: ${value}`)
        .join('\n')
    }

    function formatExpiry(t, milliseconds) {
      if (typeof milliseconds !== 'number') return t('oauth.expired')
      const minutes = Math.round((milliseconds - Date.now()) / 60000)
      if (minutes <= 0) return t('oauth.expired')
      if (minutes < 60) return `${minutes} min`
      const hours = Math.round(minutes / 60)
      if (hours < 48) return `${hours} h`
      return `${Math.round(hours / 24)} d`
    }

    // ---------------------------------------------------------- primitives

    function Button({ children, tone = 'outline', size = 'md', disabled, onClick, title, type = 'button' }) {
      return h(
        'button',
        {
          type,
          className: `msk-btn msk-btn-${tone}${size === 'sm' ? ' msk-btn-sm' : ''}`,
          disabled,
          onClick,
          title,
        },
        children,
      )
    }

    function Switch({ checked, onChange, label, disabled }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked ? 'true' : 'false',
          'aria-label': label,
          className: 'msk-switch',
          'data-on': checked ? 'true' : 'false',
          disabled,
          onClick: () => onChange(!checked),
        },
        h('span', { className: 'msk-switch-knob', 'aria-hidden': 'true' }),
      )
    }

    function Field({ label, hint, error, children, id }) {
      return h(
        'div',
        { className: 'msk-field' },
        label === undefined ? null : h('label', { className: 'msk-label', htmlFor: id }, label),
        children,
        hint === undefined ? null : h('p', { className: 'msk-hint' }, hint),
        error === undefined ? null : h('p', { className: 'msk-error', role: 'alert' }, error),
      )
    }

    function TextInput({ id, value, onChange, placeholder, disabled, monospace, invalid }) {
      return h('input', {
        id,
        className: `msk-input${monospace ? ' msk-mono' : ''}${invalid ? ' msk-invalid' : ''}`,
        value,
        placeholder,
        disabled,
        spellCheck: false,
        'aria-invalid': invalid ? 'true' : undefined,
        onChange: (event) => onChange(event.target.value),
      })
    }

    function TextArea({ id, value, onChange, rows = 4, placeholder, disabled, monospace, invalid }) {
      return h('textarea', {
        id,
        className: `msk-textarea${monospace ? ' msk-mono' : ''}${invalid ? ' msk-invalid' : ''}`,
        value,
        rows,
        placeholder,
        disabled,
        spellCheck: false,
        'aria-invalid': invalid ? 'true' : undefined,
        onChange: (event) => onChange(event.target.value),
      })
    }

    function Select({ id, value, onChange, options, disabled, ariaLabel }) {
      return h(
        'select',
        {
          id,
          className: 'msk-select',
          value,
          disabled,
          'aria-label': ariaLabel,
          onChange: (event) => onChange(event.target.value),
        },
        options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
      )
    }

    function StatusBadge({ t, status, expanded, onToggle }) {
      const state = status?.state ?? 'idle'
      const tone =
        state === 'connected'
          ? 'success'
          : state === 'failed'
            ? 'error'
            : state === 'connecting' || state === 'reconnecting' || state === 'waiting-credentials'
              ? 'warn'
              : 'idle'
      const parts = [t(`state.${state}`) ?? state]
      if (state === 'connected' && typeof status.toolCount === 'number') {
        parts.push(t('status.tools', { count: status.toolCount }))
      }
      if (typeof status?.agents === 'number' && status.agents > 0) {
        parts.push(t('status.agents', { count: status.agents }))
      }
      const content = [
        h('span', { key: 'dot', className: 'msk-dot', 'data-state': state, 'aria-hidden': 'true' }),
        h('span', { key: 'text' }, parts.join(' · ')),
        onToggle === undefined
          ? null
          : h('span', { key: 'caret', className: 'msk-caret', 'aria-hidden': 'true' }, expanded ? '▴' : '▾'),
      ]
      if (onToggle === undefined) {
        return h('span', { className: 'msk-badge', 'data-tone': tone, title: status?.detail }, ...content)
      }
      const hint = expanded ? t('tools.collapse') : t('tools.expand')
      return h(
        'button',
        {
          type: 'button',
          className: 'msk-badge msk-badge-button',
          'data-tone': tone,
          title: hint,
          'aria-expanded': expanded ? 'true' : 'false',
          'aria-label': `${parts.join(' · ')} · ${hint}`,
          onClick: onToggle,
        },
        ...content,
      )
    }

    function Tag({ children, tone = 'neutral' }) {
      return h('span', { className: 'msk-tag', 'data-tone': tone }, children)
    }

    function Banner({ tone = 'error', children, onRetry, retryLabel }) {
      return h(
        'div',
        { className: 'msk-banner', 'data-tone': tone, role: tone === 'error' ? 'alert' : 'status' },
        h('span', { className: 'msk-banner-text' }, children),
        onRetry === undefined ? null : h(Button, { size: 'sm', tone: 'ghost', onClick: onRetry }, retryLabel),
      )
    }

    function EmptyState({ title, hint }) {
      return h('div', { className: 'msk-empty' }, h('p', { className: 'msk-empty-title' }, title), h('p', { className: 'msk-hint' }, hint))
    }

    function errorText(t, error) {
      if (!error) return undefined
      const key = error.code
      const known = key ? t(`errors.${key}`) : undefined
      if (known !== undefined && known !== `errors.${key}`) {
        if (key === 'internal') return t('errors.internal', { message: error.message })
        return known
      }
      return error.message ?? t('writeFailed')
    }

    // ------------------------------------------------------------ MCP rows

    function endpointLabel(server) {
      if (server.transport === 'stdio') return `${server.command} ${(server.args ?? []).join(' ')}`.trim()
      return server.url ?? ''
    }

    function ServerRow({
      t,
      server,
      disabled,
      confirming,
      onEdit,
      onToggle,
      onRestart,
      onProbe,
      onConnect,
      onDisconnect,
      onConfirmDelete,
      onCancelDelete,
      onDelete,
    }) {
      const oauth = server.oauth ?? {}
      const status = server.status ?? {}
      const probe = server.lastProbe
      const showDisabledTag = server.enabled === false && status.state !== 'disabled'
      const endpoint = endpointLabel(server)
      const hasProbeList = probe?.ok === true && Array.isArray(probe.toolNames)
      const probedTools = hasProbeList ? probe.toolNames : []
      const liveToolCount = typeof status.toolCount === 'number' ? status.toolCount : undefined
      const expandable = status.state === 'connected' && liveToolCount !== undefined
      const [toolsOpen, setToolsOpen] = useState(false)
      const toolsCount = hasProbeList ? probedTools.length : liveToolCount ?? 0
      const card = h(
        'li',
        { className: 'msk-card msk-card-row' },
        h(
          'div',
          { className: 'msk-row-head' },
          h(
            'div',
            { className: 'msk-row-title' },
            h('span', { className: 'msk-name' }, server.name),
            h(Tag, { tone: server.transport === 'stdio' ? 'neutral' : 'info' }, server.transport),
            showDisabledTag ? h(Tag, { tone: 'neutral' }, t('state.disabled')) : null,
          ),
          h(
            'div',
            { className: 'msk-row-actions' },
            h(Switch, {
              checked: server.enabled !== false,
              onChange: () => onToggle(server),
              label: `${t('form.enabled')} ${server.name}`,
              disabled,
            }),
            h(Button, { size: 'sm', onClick: () => onProbe(server), disabled }, t('action.probe')),
            h(Button, { size: 'sm', onClick: () => onRestart(server), disabled }, t('action.restart')),
            oauth.enabled
              ? h(
                  Button,
                  {
                    size: 'sm',
                    tone: oauth.connected ? 'ghost' : 'primary',
                    onClick: () => (oauth.connected ? onDisconnect(server) : onConnect(server)),
                    disabled,
                  },
                  oauth.connected ? t('action.disconnect') : t('action.connect'),
                )
              : null,
            h(Button, { size: 'sm', tone: 'ghost', onClick: () => onEdit(server), disabled }, t('action.edit')),
            h(Button, { size: 'sm', tone: 'danger', onClick: () => onConfirmDelete(server), disabled: disabled || confirming }, t('action.delete')),
          ),
        ),
        h(
          'div',
          { className: 'msk-row-status' },
          oauth.enabled
            ? h(
                Tag,
                { tone: oauth.connected ? 'success' : 'warn' },
                oauth.connected ? `${t('oauth.label')} · ${t('oauth.connected')}` : `${t('oauth.label')} · ${t('oauth.notConnected')}`,
              )
            : null,
          h(StatusBadge, {
            t,
            status,
            expanded: toolsOpen,
            onToggle: expandable ? () => setToolsOpen((open) => !open) : undefined,
          }),
        ),
        h('div', { className: 'msk-row-sub msk-endpoint', title: endpoint }, endpoint),
        status.detail !== undefined && status.state !== 'connected'
          ? h('div', { className: 'msk-row-sub msk-error' }, status.detail)
          : null,
        oauth.enabled && oauth.connected
          ? h(
              'div',
              { className: 'msk-row-sub' },
              [
                typeof oauth.expiresAt === 'number' ? t('oauth.expires', { when: formatExpiry(t, oauth.expiresAt) }) : undefined,
                oauth.account ? t('oauth.account', { account: oauth.account }) : undefined,
              ]
                .filter(Boolean)
                .join(' · '),
            )
          : null,
        probe !== undefined
          ? h(
              'div',
              { className: `msk-row-sub${probe.ok ? '' : ' msk-error'}` },
              probe.ok
                ? `${t('probe.ok', {
                    server: probe.serverInfo?.name ?? server.name,
                    ms: probe.durationMs ?? 0,
                  })}${probe.at ? ` · ${new Date(probe.at).toLocaleTimeString()}` : ''}`
                : probe.stage === 'auth'
                  ? `${t('probe.auth')} ${t('oauth.needsAuth')}`
                  : t('probe.fail', { stage: probe.stage ?? 'connect', message: probe.message ?? '' }),
            )
          : null,
        toolsOpen && expandable
          ? h(
              'div',
              { className: 'msk-tools', role: 'region', 'aria-label': t('tools.title', { count: toolsCount }) },
              h(
                'div',
                { className: 'msk-tools-head' },
                h('span', { className: 'msk-tools-title' }, t('tools.title', { count: toolsCount })),
                probe?.ok === true && probe.truncated ? h('span', { className: 'msk-hint' }, t('tools.truncated')) : null,
              ),
              probedTools.length > 0
                ? h(
                    'ul',
                    { className: 'msk-tools-list' },
                    probedTools.map((toolName) =>
                      h('li', { key: toolName, className: 'msk-tool' }, h('code', { className: 'msk-tool-name' }, toolName)),
                    ),
                  )
                : h(
                    'div',
                    { className: 'msk-tools-empty' },
                    h('p', { className: 'msk-hint' }, toolsCount > 0 ? t('tools.needProbe') : t('tools.empty')),
                    toolsCount > 0
                      ? h(Button, { size: 'sm', tone: 'ghost', onClick: () => onProbe(server), disabled }, t('action.probe'))
                      : null,
                  ),
            )
          : null,
      )
      if (!confirming) return card
      return h(
        React.Fragment,
        null,
        card,
        h(ConfirmBar, {
          t,
          title: t('confirm.deleteServerTitle', { name: server.name }),
          body: t('confirm.deleteServerBody'),
          busy: disabled,
          onConfirm: () => onDelete(server),
          onCancel: onCancelDelete,
        }),
      )
    }

    function ServerEditor({ t, scope, workspace, initial, busy, fieldError, onSave, onCancel }) {
      const editing = typeof initial?.name === 'string' && initial.name !== ''
      const [name, setName] = useState(editing ? initial.name : '')
      const [transport, setTransport] = useState(editing ? initial.transport : 'streamable-http')
      const [url, setUrl] = useState(editing ? initial.url ?? '' : '')
      const [headers, setHeaders] = useState(editing ? formatPairs(initial.headers) : '')
      const [command, setCommand] = useState(editing ? initial.command ?? '' : '')
      const [args, setArgs] = useState(editing ? (initial.args ?? []).join('\n') : '')
      const [env, setEnv] = useState(editing ? formatPairs(initial.env) : '')
      const [cwd, setCwd] = useState(editing ? initial.cwd ?? '' : '')
      const [oauth, setOauth] = useState(editing ? initial.oauth?.enabled === true : false)
      const [oauthServer, setOauthServer] = useState(editing ? initial.oauth?.authorizationServerUrl ?? '' : '')
      const [scopes, setScopes] = useState(
        editing && Array.isArray(initial.oauth?.scopes) ? initial.oauth.scopes.join(', ') : '',
      )
      const [enabled, setEnabled] = useState(editing ? initial.enabled !== false : true)

      const submit = () => {
        const server = {
          name: name.trim(),
          transport,
          enabled,
          ...(transport === 'streamable-http'
            ? { url: url.trim(), headers: parsePairs(headers) }
            : {
                command: command.trim(),
                args: args
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .filter((line) => line !== ''),
                env: parsePairs(env),
                ...(cwd.trim() === '' ? {} : { cwd: cwd.trim() }),
              }),
          ...(transport === 'streamable-http' && oauth
            ? {
                oauth: {
                  enabled: true,
                  ...(oauthServer.trim() === '' ? {} : { authorizationServerUrl: oauthServer.trim() }),
                  ...(scopes.trim() === ''
                    ? {}
                    : {
                        scopes: scopes
                          .split(',')
                          .map((item) => item.trim())
                          .filter((item) => item !== ''),
                      }),
                },
              }
            : {}),
        }
        onSave(server)
      }

      return h(
        'form',
        {
          className: 'msk-editor',
          onSubmit: (event) => {
            event.preventDefault()
            submit()
          },
        },
        h(
          'div',
          { className: 'msk-editor-head' },
          h('h3', { className: 'msk-editor-title' }, editing ? t('form.editServer', { name: initial.name }) : t('form.newServer')),
          h(Tag, { tone: 'neutral' }, scope === 'user' ? t('scope.user') : workspace?.title ?? t('scope.workspace')),
        ),
        h(
          'div',
          { className: 'msk-grid2' },
          h(
            Field,
            {
              label: t('form.name'),
              hint: t('form.nameHint', { name: name || 'server' }),
              error: fieldError('name'),
              id: 'msk-server-name',
            },
            h(TextInput, {
              id: 'msk-server-name',
              value: name,
              onChange: setName,
              placeholder: 'notion',
              monospace: true,
              invalid: fieldError('name') !== undefined,
            }),
          ),
          h(
            Field,
            { label: t('form.transport'), id: 'msk-server-transport' },
            h(Select, {
              id: 'msk-server-transport',
              value: transport,
              onChange: setTransport,
              options: [
                { value: 'streamable-http', label: 'streamable-http' },
                { value: 'stdio', label: 'stdio' },
              ],
            }),
          ),
        ),
        transport === 'streamable-http'
          ? h(
              Field,
              { label: t('form.url'), hint: t('form.urlHint'), error: fieldError('url'), id: 'msk-server-url' },
              h(TextInput, {
                id: 'msk-server-url',
                value: url,
                onChange: setUrl,
                placeholder: 'https://mcp.example.com/mcp',
                monospace: true,
                invalid: fieldError('url') !== undefined,
              }),
            )
          : h(
              'div',
              { className: 'msk-grid2' },
              h(
                Field,
                { label: t('form.command'), hint: t('form.commandHint'), error: fieldError('command'), id: 'msk-server-command' },
                h(TextInput, {
                  id: 'msk-server-command',
                  value: command,
                  onChange: setCommand,
                  placeholder: 'npx',
                  monospace: true,
                  invalid: fieldError('command') !== undefined,
                }),
              ),
              h(
                Field,
                { label: t('form.cwd'), hint: t('form.cwdHint'), error: fieldError('cwd'), id: 'msk-server-cwd' },
                h(TextInput, { id: 'msk-server-cwd', value: cwd, onChange: setCwd, monospace: true }),
              ),
            ),
        transport === 'stdio'
          ? h(
              'div',
              { className: 'msk-grid2' },
              h(
                Field,
                { label: t('form.args'), hint: t('form.argsHint'), error: fieldError('args'), id: 'msk-server-args' },
                h(TextArea, { id: 'msk-server-args', value: args, onChange: setArgs, rows: 3, monospace: true }),
              ),
              h(
                Field,
                { label: t('form.env'), hint: t('form.envHint'), error: fieldError('env'), id: 'msk-server-env' },
                h(TextArea, {
                  id: 'msk-server-env',
                  value: env,
                  onChange: setEnv,
                  rows: 3,
                  monospace: true,
                  placeholder: 'GITHUB_TOKEN: ${credential:GITHUB_TOKEN}',
                }),
              ),
            )
          : h(
              Field,
              { label: t('form.headers'), hint: t('form.headersHint'), error: fieldError('headers'), id: 'msk-server-headers' },
              h(TextArea, {
                id: 'msk-server-headers',
                value: headers,
                onChange: setHeaders,
                rows: 3,
                monospace: true,
                placeholder: 'Authorization: Bearer ${credential:MY_TOKEN}',
              }),
            ),
        transport === 'streamable-http'
          ? h(
              'div',
              { className: 'msk-subsection' },
              h(
                'label',
                { className: 'msk-check' },
                h('input', { type: 'checkbox', checked: oauth, onChange: (event) => setOauth(event.target.checked) }),
                h('span', null, t('form.oauth')),
              ),
              h('p', { className: 'msk-hint' }, t('form.oauthHint')),
              fieldError('oauth') ? h('p', { className: 'msk-error', role: 'alert' }, fieldError('oauth')) : null,
              oauth
                ? h(
                    'div',
                    { className: 'msk-grid2' },
                    h(
                      Field,
                      { label: t('form.oauthServer'), hint: t('form.oauthServerHint'), id: 'msk-server-oauth-server' },
                      h(TextInput, {
                        id: 'msk-server-oauth-server',
                        value: oauthServer,
                        onChange: setOauthServer,
                        placeholder: 'https://mcp.example.com',
                        monospace: true,
                      }),
                    ),
                    h(
                      Field,
                      { label: t('form.scopes'), hint: t('form.scopesHint'), id: 'msk-server-scopes' },
                      h(TextInput, { id: 'msk-server-scopes', value: scopes, onChange: setScopes, placeholder: 'mcp.read, mcp.write', monospace: true }),
                    ),
                  )
                : null,
            )
          : null,
        h(
          'div',
          { className: 'msk-inline-switch' },
          h(Switch, { checked: enabled, onChange: setEnabled, label: t('form.enabled') }),
          h('div', null, h('div', { className: 'msk-label' }, t('form.enabled')), h('p', { className: 'msk-hint' }, t('form.enabledHint'))),
        ),
        h(
          'div',
          { className: 'msk-editor-actions' },
          h(Button, { tone: 'primary', type: 'submit', disabled: busy }, busy ? t('action.saving') : t('action.save')),
          h(Button, { tone: 'ghost', onClick: onCancel, disabled: busy }, t('action.cancel')),
        ),
      )
    }

    function ConfirmBar({ t, title, body, busy, onConfirm, onCancel }) {
      const container = useRef(null)
      useEffect(() => {
        const node = container.current
        const target = node?.querySelector('button')
        target?.focus({ preventScroll: true })
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          onCancel()
        }
        node?.addEventListener('keydown', onKeyDown)
        return () => node?.removeEventListener('keydown', onKeyDown)
      }, [])
      return h(
        'div',
        { className: 'msk-confirm', role: 'alertdialog', 'aria-label': title, ref: container },
        h('div', null, h('div', { className: 'msk-label' }, title), h('p', { className: 'msk-hint' }, body)),
        h(
          'div',
          { className: 'msk-confirm-actions' },
          h(Button, { tone: 'danger', size: 'sm', onClick: onConfirm, disabled: busy }, t('confirm.confirm')),
          h(Button, { tone: 'ghost', size: 'sm', onClick: onCancel, disabled: busy }, t('action.cancel')),
        ),
      )
    }

    // -------------------------------------------------------------- panels

    function useManagerState(workspaceId) {
      const [state, setState] = useState(null)
      const [error, setError] = useState(undefined)
      const [loading, setLoading] = useState(true)

      const reload = useCallback(
        async (signal) => {
          try {
            const next = await fetchState(workspaceId, signal)
            setState(next)
            setError(undefined)
            return next
          } catch (failure) {
            if (failure?.name === 'AbortError') return undefined
            setError({ code: failure.code, message: failure.message })
            return undefined
          } finally {
            setLoading(false)
          }
        },
        [workspaceId],
      )

      useEffect(() => {
        let cancelled = false
        const controller = new AbortController()
        let timer
        const tick = async () => {
          if (cancelled) return
          await reload(controller.signal)
          if (cancelled) return
          timer = setTimeout(tick, document.visibilityState === 'hidden' ? POLL_INTERVAL_MS * 4 : POLL_INTERVAL_MS)
        }
        tick()
        return () => {
          cancelled = true
          controller.abort()
          clearTimeout(timer)
        }
      }, [reload])

      return { state, error, loading, reload }
    }

    function ScopeSegmented({ t, value, onChange }) {
      return h(
        'div',
        { className: 'msk-segment', role: 'radiogroup', 'aria-label': t('scope.label') },
        ['user', 'workspace'].map((scope) =>
          h(
            'button',
            {
              key: scope,
              type: 'button',
              role: 'radio',
              'aria-checked': value === scope ? 'true' : 'false',
              'data-active': value === scope ? 'true' : 'false',
              tabIndex: value === scope ? 0 : -1,
              onClick: () => onChange(scope),
            },
            t(`scope.${scope}`),
          ),
        ),
      )
    }

    function WorkspaceSelect({ t, value, onChange, workspaces, label }) {
      const options = workspaces.map((workspace) => ({ value: workspace.id, label: `${workspace.title} — ${workspace.path}` }))
      return h(Select, {
        value,
        onChange,
        ariaLabel: label ?? t('workspace.select'),
        options: options.length === 0 ? [{ value: '', label: t('scopeHint.noWorkspace') }] : options,
      })
    }

    function McpPanel({ t, state, reload, workspaceId, setWorkspaceId, notice, setNotice }) {
      const [scope, setScope] = useState('user')
      const [editor, setEditor] = useState(null)
      const [confirmName, setConfirmName] = useState(null)
      const [busyLabel, setBusyLabel] = useState(undefined)
      const [failure, setFailure] = useState(undefined)
      const [oauthPending, setOauthPending] = useState(null)
      const mounted = useRef(true)
      const pollToken = useRef(0)

      useEffect(() => {
        mounted.current = true
        return () => {
          mounted.current = false
          pollToken.current += 1
        }
      }, [])

      const workspace = state?.workspace
      const servers = scope === 'user' ? state?.user.servers ?? [] : workspace?.servers ?? []
      const scopeReady = scope === 'user' || workspace !== undefined
      const busy = busyLabel !== undefined
      const managerMissing = scope === 'user' && state?.manager?.available === false

      const perform = async (payload, successKey, labelKey) => {
        setBusyLabel(labelKey ?? 'action.saving')
        setFailure(undefined)
        try {
          const result = await runAction({ ...payload, scope, workspaceId: workspace?.id })
          await reload()
          if (successKey) setNotice(successKey)
          return result
        } catch (error) {
          setFailure(error)
          return undefined
        } finally {
          setBusyLabel(undefined)
        }
      }

      const onSave = async (server) => {
        const result = await perform({ action: 'mcp.save', previousName: editor?.name, server }, 'saved')
        if (result !== undefined) setEditor(null)
      }

      const pollOAuth = async (flowId) => {
        const token = ++pollToken.current
        const startedAt = Date.now()
        setOauthPending({ flowId })
        let finished = false
        while (mounted.current && pollToken.current === token && Date.now() - startedAt < OAUTH_TIMEOUT_MS) {
          await sleep(OAUTH_POLL_MS)
          if (!mounted.current || pollToken.current !== token) return
          let result
          try {
            result = await runAction({ action: 'oauth.status', flowId, workspaceId: workspace?.id })
          } catch (error) {
            if (mounted.current) setFailure(error)
            finished = true
            break
          }
          if (!mounted.current || pollToken.current !== token) return
          const status = result?.flow?.status
          if (status === 'connected') {
            setNotice('oauth.success')
            await reload()
            finished = true
            break
          }
          if (status === 'error' || status === 'unknown') {
            setFailure({ message: result?.flow?.error ?? t('oauth.failed') })
            await reload()
            finished = true
            break
          }
        }
        if (!finished && mounted.current && pollToken.current === token) {
          setFailure({ message: t('oauth.timeout') })
        }
        if (mounted.current && pollToken.current === token) setOauthPending(null)
      }

      const onConnect = async (server) => {
        setFailure(undefined)
        const popup = window.open('about:blank', '_blank', 'width=720,height=820')
        setBusyLabel('action.connect')
        try {
          const result = await runAction({
            action: 'oauth.start',
            scope,
            workspaceId: workspace?.id,
            name: server.name,
            origin: window.location.origin,
          })
          if (popup) popup.location.replace(result.url)
          else setFailure({ message: `${t('oauth.popupBlocked')} ${result.url}` })
          setOauthPending({ flowId: result.flowId, url: result.url })
          void pollOAuth(result.flowId)
        } catch (error) {
          if (popup) popup.close()
          setFailure(error)
        } finally {
          setBusyLabel(undefined)
        }
      }

      const stopOAuth = () => {
        pollToken.current += 1
        setOauthPending(null)
        setFailure(undefined)
      }

      const fieldError = (field) => (failure?.field === field ? errorText(t, failure) : undefined)

      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'msk-toolbar' },
          h(ScopeSegmented, { t, value: scope, onChange: (next) => { setScope(next); setEditor(null); setConfirmName(null); setOauthPending(null); stopOAuth() } }),
          scope === 'workspace'
            ? h(
                'div',
                { className: 'msk-workspace' },
                h(WorkspaceSelect, { t, value: workspace?.id ?? '', onChange: setWorkspaceId, workspaces: state?.workspaces ?? [] }),
              )
            : null,
          h('span', { className: 'msk-spacer' }),
          h(
            Button,
            {
              tone: 'primary',
              onClick: () => {
                setEditor({})
                setConfirmName(null)
              },
              disabled: busy || !scopeReady,
            },
            t('action.add'),
          ),
        ),
        h(
          'p',
          { className: 'msk-hint' },
          scope === 'user'
            ? t('scopeHint.user')
            : workspace === undefined
              ? t('scopeHint.noWorkspace')
              : t('scopeHint.workspace', { title: workspace.title }),
        ),
        managerMissing ? h(Banner, { tone: 'info' }, t('file.managerMissing')) : null,
        failure !== undefined ? h(Banner, { tone: 'error' }, errorText(t, failure)) : null,
        oauthPending !== null
          ? h(
              Banner,
              { tone: 'info' },
              oauthPending.url === undefined
                ? t('oauth.waiting')
                : h(
                    'span',
                    null,
                    `${t('oauth.waiting')} `,
                    h(
                      'a',
                      { className: 'msk-link', href: oauthPending.url, target: '_blank', rel: 'noopener noreferrer' },
                      t('oauth.open'),
                    ),
                  ),
            )
          : null,
        oauthPending !== null ? h(Button, { size: 'sm', tone: 'ghost', onClick: stopOAuth }, t('oauth.cancel')) : null,
        busy ? h('p', { className: 'msk-hint', role: 'status' }, t(busyLabel)) : null,
        editor !== null
          ? h(ServerEditor, {
              key: editor?.name ?? 'new-server',
              t,
              scope,
              workspace,
              initial: editor,
              busy,
              fieldError,
              onSave,
              onCancel: () => {
                setEditor(null)
                setFailure(undefined)
              },
            })
          : null,
        servers.length === 0
          ? h(EmptyState, { title: t('empty.mcp'), hint: t('empty.mcpHint') })
          : h(
              'ul',
              { className: 'msk-list' },
              servers.map((server) =>
                h(ServerRow, {
                  key: server.name,
                  t,
                  server,
                  disabled: busy,
                  confirming: confirmName === server.name,
                  onEdit: () => {
                    setEditor(server)
                    setConfirmName(null)
                  },
                  onConfirmDelete: (target) => setConfirmName(target.name),
                  onCancelDelete: () => setConfirmName(null),
                  onDelete: async (target) => {
                    const result = await perform({ action: 'mcp.delete', name: target.name }, 'deleted')
                    if (result !== undefined) setConfirmName(null)
                  },
                  onToggle: (target) =>
                    perform({ action: 'mcp.toggle', name: target.name, enabled: target.enabled === false }, 'saved'),
                  onRestart: (target) => perform({ action: 'mcp.restart', name: target.name }, 'saved', 'action.restart'),
                  onProbe: (target) => perform({ action: 'mcp.probe', name: target.name }, 'probeDone', 'action.probe'),
                  onConnect,
                  onDisconnect: async (target) => perform({ action: 'oauth.disconnect', name: target.name }, 'saved'),
                }),
              ),
            ),
        notice !== undefined ? h(Banner, { tone: 'success' }, t(notice)) : null,
        h(
          'div',
          { className: 'msk-meta' },
          h(
            'div',
            { className: 'msk-meta-line' },
            h('span', { className: 'msk-meta-key' }, t('file.label')),
            h('span', { className: 'msk-mono msk-meta-value' }, scope === 'user' ? state?.user.serversFile : workspace?.serversFile ?? '—'),
          ),
          scope === 'user' && state?.user.serversFileExists === false
            ? h('div', { className: 'msk-meta-line msk-hint' }, t('file.missing'))
            : null,
          state?.user.serversError !== undefined ? h('div', { className: 'msk-meta-line msk-error' }, state.user.serversError) : null,
          h(
            'div',
            { className: 'msk-meta-line' },
            h('span', { className: 'msk-meta-key' }, t('file.manager')),
            h(
              'span',
              { className: 'msk-meta-value msk-hint' },
              state?.manager?.available === false
                ? t('file.managerMissing')
                : (state?.manager?.servers ?? []).filter((item) => !item.managed).length === 0
                  ? t('file.emptyManager')
                  : (state?.manager?.servers ?? [])
                      .filter((item) => !item.managed)
                      .map((item) => `${item.name} (${t(`state.${item.status?.state ?? 'idle'}`) ?? item.status?.state})`)
                      .join(' · '),
            ),
          ),
        ),
      )
    }

    // ---------------------------------------------------------------- page

    function Page(props) {
      const t = props.t ?? makeTranslator()
      const [workspaceId, setWorkspaceId] = useState(undefined)
      const [notice, setNotice] = useState(undefined)
      const { state, error, loading, reload } = useManagerState(workspaceId)

      useEffect(() => {
        if (notice === undefined) return undefined
        const timer = setTimeout(() => setNotice(undefined), 4000)
        return () => clearTimeout(timer)
      }, [notice])

      const workspaceMissing = state !== null && state.workspaces.length === 0

      return h(
        'div',
        { className: 'msk-page' },
        h('style', null, CSS),
        h('h2', { className: 'msk-title' }, t('title')),
        h('p', { className: 'msk-intro' }, t('intro')),
        loading && state === null ? h('p', { className: 'msk-hint', role: 'status' }, t('loading')) : null,
        error !== undefined && state === null
          ? h(Banner, { tone: 'error', onRetry: () => reload(), retryLabel: t('retry') }, `${t('loadFailed')} ${error.message ?? ''}`)
          : null,
        error !== undefined && state !== null
          ? h(Banner, { tone: 'error', onRetry: () => reload(), retryLabel: t('retry') }, `${t('loadFailed')} ${error.message ?? ''}`)
          : null,
        workspaceMissing ? h(Banner, { tone: 'info' }, t('scopeHint.noWorkspace')) : null,
        state !== null
          ? h('div', { className: 'msk-panel' }, h(McpPanel, { t, state, reload, workspaceId, setWorkspaceId, notice, setNotice }))
          : null,
      )
    }

    function SectionIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      const active = props?.active === true
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 36 36',
          role: 'img',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('rect', { x: 4.5, y: 12, width: 9, height: 13.5, rx: 2.8, fill: active ? 'currentColor' : 'var(--dsw-alias-label-secondary)' }),
        h('rect', { x: 22.5, y: 12, width: 9, height: 13.5, rx: 2.8, fill: 'currentColor', opacity: active ? 0.9 : 0.55 }),
        h('path', { d: 'M15.2 18.6h5.6', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', fill: 'none' }),
        h('path', { d: 'M15.2 21.4h5.6', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', fill: 'none', opacity: 0.6 }),
        h('path', { d: 'M27.6 4.6l.85 2.25 2.25.85-2.25.85-.85 2.25-.85-2.25-2.25-.85 2.25-.85z', fill: 'currentColor', opacity: 0.45 }),
      )
    }

    // ----------------------------------------------------------------- css

    const CSS = `
.msk-page{max-width:820px;display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.55;font-family:var(--dsw-font-family,inherit)}
.msk-panel{display:flex;flex-direction:column;gap:12px}
.msk-panel[hidden]{display:none}
.msk-title{margin:0;font-size:18px;font-weight:600;line-height:26px}
.msk-intro{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px}
.msk-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:2px}
.msk-workspace{min-width:220px;max-width:340px;flex:1 1 220px}
.msk-spacer{flex:1 1 auto}
.msk-segment{display:inline-flex;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);overflow:hidden}
.msk-segment button{background:transparent;border:0;padding:6px 12px;font:inherit;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.msk-segment button[data-active="true"]{background:color-mix(in oklab,var(--dsw-alias-label-primary) 10%,transparent);color:var(--dsw-alias-label-primary);font-weight:500}
.msk-btn{font:inherit;font-size:13px;line-height:18px;padding:7px 14px;border-radius:var(--dsw-radius-sm,8px);border:1px solid transparent;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.msk-btn-sm{padding:4px 10px;font-size:12px}
.msk-btn:disabled{opacity:.55;cursor:default}
.msk-btn-primary{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-inverted);border-color:transparent;font-weight:500}
.msk-btn-outline{border-color:var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary)}
.msk-btn-ghost{background:transparent;color:var(--dsw-alias-label-secondary)}
.msk-btn-danger{border-color:color-mix(in oklab,var(--dsw-alias-state-error-primary) 45%,transparent);background:transparent;color:var(--dsw-alias-state-error-primary)}
.msk-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.msk-btn:not(:disabled):hover{background:color-mix(in oklab,var(--dsw-alias-label-primary) 7%,transparent)}
.msk-btn-primary:not(:disabled):hover{background:color-mix(in oklab,var(--dsw-alias-brand-primary) 86%,var(--dsw-alias-label-primary-inverted))}
.msk-icon-btn{background:none;border:0;color:var(--dsw-alias-label-secondary);font-size:16px;line-height:1;cursor:pointer;padding:2px 6px;border-radius:var(--dsw-radius-xs,4px)}
.msk-input,.msk-textarea,.msk-select{width:100%;box-sizing:border-box;font:inherit;font-size:13px;padding:7px 10px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l2));background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.msk-textarea{resize:vertical;min-height:64px;line-height:1.5}
.msk-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.msk-input:focus-visible,.msk-textarea:focus-visible,.msk-select:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:0;border-color:transparent}
.msk-invalid,.msk-input[aria-invalid="true"],.msk-textarea[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary) !important}
@media (pointer:coarse){.msk-input,.msk-textarea,.msk-select{font-size:16px}}
.msk-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.msk-label{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}
.msk-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.msk-error{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary)}
.msk-warn{color:var(--dsw-alias-state-warn-primary)}
.msk-link{color:var(--dsw-alias-state-business-primary);text-decoration:none}
.msk-link:hover{text-decoration:underline}
.msk-grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media (max-width:640px){.msk-grid2{grid-template-columns:1fr}.msk-row-actions{justify-content:flex-start;margin-left:0}}
.msk-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.msk-card{border:1px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1);padding:12px 14px}
.msk-card-row{display:flex;flex-direction:column;gap:7px}
.msk-row-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.msk-row-title{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;font-size:14px;font-weight:500}
.msk-name{font-size:14px;font-weight:600}
.msk-row-status{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.msk-row-sub{font-size:13px;color:var(--dsw-alias-label-secondary);word-break:break-word}
.msk-endpoint{word-break:normal;overflow-wrap:anywhere;min-width:0}
.msk-row-actions{display:flex;flex-wrap:wrap;gap:4px;align-items:center;justify-content:flex-end;flex:0 0 auto;margin-left:auto}
.msk-badge{display:inline-flex;align-items:center;gap:5px;font-size:12px;padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.msk-badge-button{font:inherit;font-family:inherit;font-size:12px;line-height:17px;background:transparent;cursor:pointer}
.msk-badge-button:hover{background:color-mix(in oklab,var(--dsw-alias-label-primary) 7%,transparent)}
.msk-badge-button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.msk-caret{font-size:9px;line-height:1;opacity:.75}
.msk-tools{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px;margin-top:1px}
.msk-tools-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.msk-tools-title{font-weight:500}
.msk-tools-list{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:5px;max-height:180px;overflow:auto}
.msk-tools-empty{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.msk-tool{min-width:0}
.msk-tool-name{display:inline-block;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:17px;padding:1px 7px;border-radius:var(--dsw-radius-xs,4px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.msk-badge[data-tone="success"]{border-color:color-mix(in oklab,var(--dsw-alias-state-success-primary) 45%,transparent);color:var(--dsw-alias-state-success-primary)}
.msk-badge[data-tone="error"]{border-color:color-mix(in oklab,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary)}
.msk-badge[data-tone="warn"]{border-color:color-mix(in oklab,var(--dsw-alias-state-warn-primary) 45%,transparent);color:var(--dsw-alias-state-warn-primary)}
.msk-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.msk-dot[data-state="connected"]{background:var(--dsw-alias-state-success-primary)}
.msk-dot[data-state="failed"]{background:var(--dsw-alias-state-error-primary)}
.msk-dot[data-state="connecting"],.msk-dot[data-state="reconnecting"]{background:var(--dsw-alias-state-warn-primary)}
.msk-tag{display:inline-flex;align-items:center;font-size:12px;line-height:17px;padding:0 6px;border-radius:var(--dsw-radius-xs,4px);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.msk-tag[data-tone="success"]{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in oklab,var(--dsw-alias-state-success-primary) 40%,transparent)}
.msk-tag[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in oklab,var(--dsw-alias-state-warn-primary) 40%,transparent)}
.msk-tag[data-tone="info"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.msk-switch{position:relative;width:34px;height:20px;flex:none;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));cursor:pointer;padding:0}
.msk-switch[data-on="true"]{background:var(--dsw-alias-brand-primary);border-color:transparent}
.msk-switch:disabled{opacity:.55;cursor:default}
.msk-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.msk-switch-knob{position:absolute;top:1px;left:1px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .12s ease}
.msk-switch[data-on="true"] .msk-switch-knob{transform:translateX(14px)}
.msk-check{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:500;cursor:pointer}
.msk-check input{width:15px;height:15px;accent-color:var(--dsw-alias-state-business-primary)}
.msk-inline-switch{display:flex;align-items:center;gap:10px}
.msk-inline-switches{display:flex;flex-wrap:wrap;gap:18px}
.msk-subsection{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,transparent);border:1px solid var(--dsw-alias-border-l1)}
.msk-editor{border:1px solid var(--dsw-alias-border-l4,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-md,12px);padding:14px;display:flex;flex-direction:column;gap:12px;background:var(--dsw-alias-bg-layer-1)}
.msk-editor-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.msk-editor-title{margin:0;font-size:15px;font-weight:600}
.msk-editor-actions{display:flex;gap:8px;justify-content:flex-end}
.msk-confirm{border:1px solid color-mix(in oklab,var(--dsw-alias-state-error-primary) 40%,transparent);border-radius:var(--dsw-radius-md,12px);padding:12px 14px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;background:color-mix(in oklab,var(--dsw-alias-state-error-primary) 6%,transparent)}
.msk-confirm-actions{display:flex;gap:8px}
.msk-banner{display:flex;align-items:center;gap:12px;justify-content:space-between;font-size:13px;border-radius:var(--dsw-radius-sm,8px);padding:8px 12px;border:1px solid var(--dsw-alias-border-l2)}
.msk-banner[data-tone="error"]{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in oklab,var(--dsw-alias-state-error-primary) 40%,transparent)}
.msk-banner[data-tone="success"]{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in oklab,var(--dsw-alias-state-success-primary) 40%,transparent)}
.msk-banner[data-tone="info"]{color:var(--dsw-alias-label-secondary)}
.msk-banner-text{min-width:0}
.msk-empty{border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,12px);padding:20px 18px;text-align:center;display:flex;flex-direction:column;gap:4px}
.msk-empty-title{margin:0;font-size:14px;color:var(--dsw-alias-label-primary)}
.msk-meta{display:flex;flex-direction:column;gap:3px;border-top:0.5px solid var(--dsw-alias-border-l2);padding-top:10px}
.msk-meta-line{display:flex;gap:8px;flex-wrap:wrap;font-size:12px}
.msk-meta-key{color:var(--dsw-alias-label-secondary);min-width:76px}
.msk-meta-value{color:var(--dsw-alias-label-secondary);word-break:break-all}
`

    // --------------------------------------------------------------- mount

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // Dictionaries first: `bind` resolves against the registered namespace,
        // and the shipped settings plugins follow the same order.
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'mcp-manager: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'mcp-manager',
                  order: 55,
                  label: () => t('nav'),
                  locale: NS,
                },
                Page,
              ),
            ),
          'mcp-manager: settings section',
        )
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section.icon', () =>
              ctx.slots.register({ name: 'settings.section.icon', id: 'mcp-manager', order: 55, locale: NS }, SectionIcon),
            ),
          'mcp-manager: settings icon',
        )
      },
    }
  },
})
