/**
 * Render-level test for the browser half.
 *
 * There is no React package outside the DSH web bundle, so this file provides a
 * small hook runtime with the same semantics the page relies on (state,
 * effects with dependencies, refs, memo) and renders the real `client.js`
 * against mocked `fetch` responses. It exercises loading, the scope switch, the
 * add form, submit payloads, probe output, and the inline delete confirmation.
 *
 *   node test/client-render-smoke.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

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

// --------------------------------------------------------------- mini React

const Fragment = Symbol('fragment')
const instances = new Map()
let renderingPath = ''
let hookIndex = 0
let currentInstance
let pendingRender = false
let renderInProgress = false
let rootNode = null
let scheduleRender = () => {}

function createElement(type, props, ...children) {
  const flat = []
  const push = (value) => {
    if (value === null || value === undefined || value === false || value === true) return
    if (Array.isArray(value)) {
      for (const item of value) push(item)
      return
    }
    flat.push(value)
  }
  for (const child of children) push(child)
  return { type, props: { ...(props ?? {}), children: flat }, key: props?.key }
}

function sameDeps(left, right) {
  if (left === undefined || right === undefined) return false
  if (left.length !== right.length) return false
  return left.every((value, index) => Object.is(value, right[index]))
}

function useState(initial) {
  const index = hookIndex++
  let slot = currentInstance.hooks[index]
  if (slot === undefined) {
    slot = { value: typeof initial === 'function' ? initial() : initial }
    currentInstance.hooks[index] = slot
  }
  const set = (next) => {
    const value = typeof next === 'function' ? next(slot.value) : next
    if (Object.is(value, slot.value)) return
    slot.value = value
    scheduleRender()
  }
  return [slot.value, set]
}

function useEffect(callback, deps) {
  const index = hookIndex++
  let slot = currentInstance.hooks[index]
  if (slot === undefined) {
    slot = { deps: undefined, cleanup: undefined, pending: undefined }
    currentInstance.hooks[index] = slot
  }
  if (!sameDeps(slot.deps, deps)) {
    slot.pending = callback
    slot.deps = deps === undefined ? undefined : [...deps]
  }
}

function useRef(initial) {
  const index = hookIndex++
  let slot = currentInstance.hooks[index]
  if (slot === undefined) {
    slot = { current: initial }
    currentInstance.hooks[index] = slot
  }
  return slot
}

function useMemo(factory, deps) {
  const index = hookIndex++
  let slot = currentInstance.hooks[index]
  if (slot === undefined || !sameDeps(slot.deps, deps)) {
    slot = { deps: deps === undefined ? undefined : [...(deps ?? [])], value: factory() }
    currentInstance.hooks[index] = slot
  }
  return slot.value
}

function useCallback(callback, deps) {
  return useMemo(() => callback, deps)
}

const React = { createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback }

// ------------------------------------------------------------------ renderer

function renderNode(node, keyPath) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return { text: String(node), key: keyPath }
  if (Array.isArray(node)) {
    return node.map((child, index) => renderNode(child, `${keyPath}.${index}`)).filter(Boolean)
  }
  const { type, props } = node
  if (type === Fragment) return renderNode(props.children, keyPath)
  if (typeof type === 'function') {
    let instance = instances.get(keyPath)
    if (instance === undefined || instance.type !== type) {
      instance = { type, hooks: [], rendered: false, output: null }
      instances.set(keyPath, instance)
    }
    instance.rendered = true
    const previousInstance = currentInstance
    const previousPath = renderingPath
    const previousHooks = hookIndex
    currentInstance = instance
    renderingPath = keyPath
    hookIndex = 0
    try {
      instance.output = renderNode(type(props), keyPath)
    } finally {
      currentInstance = previousInstance
      renderingPath = previousPath
      hookIndex = previousHooks
    }
    return instance.output
  }
  const children = props.children ?? []
  return {
    type,
    props,
    key: keyPath,
    children: children.map((child, index) => renderNode(child, `${keyPath}.${index}`)).filter(Boolean),
  }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string') return node
  if (node.text !== undefined) return node.text
  return textOf(node.children ?? [])
}

function findByText(node, text) {
  if (node === null || node === undefined) return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByText(child, text)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (node.type === 'button' && textOf(node).trim() === text) return node
  return findByText(node.children, text)
}

function findByType(node, type, predicate = () => true) {
  if (node === null || node === undefined) return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByType(child, type, predicate)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (node.type === type && predicate(node)) return node
  return findByType(node.children, type, predicate)
}

function collect(node, predicate, found = []) {
  if (node === null || node === undefined) return found
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, found)
    return found
  }
  if (predicate(node)) found.push(node)
  collect(node.children, predicate, found)
  return found
}

function buttonsWithText(node, label) {
  return collect(node, (candidate) => candidate.type === 'button' && textOf(candidate).trim() === label)
}

function click(node) {
  node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: { value: '', checked: false } })
}

function type(node, value) {
  node.props.onChange({ target: { value } })
}

function submit(form) {
  form.props.onSubmit({ preventDefault() {} })
}

function flushEffects() {
  for (const [keyPath, instance] of [...instances]) {
    if (!instance.rendered) {
      for (const slot of instance.hooks) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
      }
      instances.delete(keyPath)
      continue
    }
    for (const slot of instance.hooks) {
      if (slot?.pending !== undefined) {
        const callback = slot.pending
        slot.pending = undefined
        if (typeof slot.cleanup === 'function') slot.cleanup()
        const cleanup = callback()
        slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      }
    }
    instance.rendered = false
  }
}

async function render(component, props) {
  rootNode = renderNode(createElement(component, props), 'root')
  await settle()
  return rootNode
}

let lastComponent
let lastProps

async function settle(limit = 40) {
  for (let index = 0; index < limit; index += 1) {
    pendingRender = false
    renderInProgress = true
    try {
      rootNode = renderNode(createElement(lastComponent, lastProps), 'root')
    } finally {
      renderInProgress = false
    }
    flushEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!pendingRender) return
  }
}

// ---------------------------------------------------------------- fixtures

const NOW = Date.now()
const stateDocument = {
  ok: true,
  now: NOW,
  home: 'C:\\Users\\demo\\.dsh',
  platform: 'win32',
  user: {
    scope: 'user',
    serversFile: 'C:\\Users\\demo\\.dsh\\mcp-manager\\servers.json',
    serversFileExists: true,
    servers: [
      {
        name: 'notion',
        enabled: true,
        transport: 'streamable-http',
        url: 'https://mcp.notion.com/mcp',
        headers: {},
        oauth: { enabled: true, connected: true, expiresAt: NOW + 3600_000, account: 'demo@example.com' },
        status: { state: 'connected', toolCount: 12 },
      },
      {
        name: 'linear',
        enabled: false,
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/mcp',
        headers: {},
        oauth: { enabled: true, connected: false },
        status: { state: 'disabled' },
      },
    ],
  },
  workspace: {
    id: 'w-demo',
    title: '演示工作区',
    path: 'D:\\repo',
    serversFile: 'D:\\repo\\.dsh\\mcp.json',
    servers: [],
  },
  workspaces: [{ id: 'w-demo', title: '演示工作区', path: 'D:\\repo', serverCount: 0 }],
  manager: { available: true, servers: [] },
  diagnostics: { managedNames: ['notion', 'linear'], mountErrors: [] },
}

const calls = []
let probeResult = {
  ok: true,
  serverInfo: { name: 'mock-oauth-mcp', version: '1.0.0' },
  toolNames: ['echo', 'add', 'whoami'],
  durationMs: 42,
}

async function mockFetch(input, init) {
  const url = new URL(typeof input === 'string' ? input : input.url, 'http://127.0.0.1:3080/')
  calls.push({ url: url.pathname + url.search, method: init?.method ?? 'GET', body: init?.body })
  if (url.pathname.endsWith('/state')) {
    return { ok: true, status: 200, json: async () => stateDocument }
  }
  const payload = JSON.parse(init?.body ?? '{}')
  if (payload.action === 'mcp.probe') {
    // The Host keeps the last probe and returns it with the next state read.
    stateDocument.user.servers[0].status = { state: 'connected', toolCount: probeResult.toolNames.length }
    stateDocument.user.servers[0].lastProbe = probeResult
    return { ok: true, status: 200, json: async () => ({ ok: true, probe: probeResult }) }
  }
  if (payload.action === 'oauth.start') {
    return { ok: true, status: 200, json: async () => ({ ok: true, url: 'https://mcp.notion.com/authorize?x=1', flowId: 'flow-1' }) }
  }
  if (payload.action === 'oauth.status') {
    return { ok: true, status: 200, json: async () => ({ ok: true, flow: { status: 'connected' } }) }
  }
  if (payload.action === 'mcp.save' && payload.server?.name === 'bad') {
    return {
      ok: true,
      status: 400,
      json: async () => ({ ok: false, error: { code: 'name-duplicate', message: 'duplicate', field: 'name' } }),
    }
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) }
}

/** Keys declared in one `const <name> = { … }` block of the client source. */
function dictionaryKeys(source, name) {
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === `const ${name} = {`)
  assert.notEqual(start, -1, `client.js declares \`const ${name} = {\``)
  const keys = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '}') return keys
    const match = /^\s*"([^"]+)"\s*:/.exec(line)
    if (match !== null) keys.push(match[1])
  }
  throw new Error(`the ${name} dictionary in client.js is not terminated`)
}

// ------------------------------------------------------------------- harness

async function main() {
  const source = await fs.readFile(path.join(import.meta.dirname, '..', 'client.js'), 'utf8')

  await check('the page ships one flat dictionary per language and the test mirrors it', () => {
    const enKeys = dictionaryKeys(source, 'en')
    const zhKeys = dictionaryKeys(source, 'zh')
    assert.equal(enKeys.length, 112, '112 English keys')
    assert.equal(zhKeys.length, 112, '112 Chinese keys')
    assert.deepEqual([...enKeys].sort(), [...zhKeys].sort(), 'both languages define the same keys')
    assert.deepEqual([...zhKeys].sort(), Object.keys(TEST_DICT).sort(), 'the test copy matches the page copy')
  })

  globalThis.window = {
    __ModuleLoader__: {
      load(entry) {
        globalThis.__pluginId = entry.id
        globalThis.__plugin = entry.factory((name) => {
          if (name === 'react') return React
          throw new Error(`unexpected module ${name}`)
        })
      },
    },
    location: { origin: 'http://127.0.0.1:3080' },
    open: () => ({ location: { replace() {} }, close() {} }),
  }
  globalThis.document = {
    baseURI: 'http://127.0.0.1:3080/',
    documentElement: { lang: 'zh' },
    visibilityState: 'visible',
  }
  globalThis.fetch = mockFetch

  const evalSource = `${source}\n`
  const load = new Function('window', 'document', 'navigator', 'fetch', 'setTimeout', 'clearTimeout', evalSource)
  load(globalThis.window, globalThis.document, globalThis.navigator, mockFetch, setTimeout, clearTimeout)

  const plugin = globalThis.__plugin
  assert.ok(plugin, 'the client module registered a plugin')
  assert.equal(globalThis.__pluginId, 'dsh-mcp-manager')

  const sections = []
  const ctx = {
    locale: {
      bind: () => translate,
      register: () => () => {},
    },
    slots: {
      inject: (owner, callback) => callback(),
      register: (options, component) => {
        sections.push({ options, component })
        return () => {}
      },
    },
    effect: (callback) => {
      const disposer = callback()
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
  }
  plugin.apply(ctx)
  const section = sections.find((entry) => entry.options.name === 'settings.section')
  assert.ok(section, 'the settings section is registered')
  assert.equal(section.options.id, 'mcp-manager')
  assert.equal(typeof section.options.label, 'function')
  assert.ok(sections.find((entry) => entry.options.name === 'settings.section.icon'), 'the nav icon is registered')

  const Page = section.component
  lastComponent = Page
  lastProps = {
    t: translate,
    close: () => {},
  }
  scheduleRender = () => {
    if (renderInProgress) {
      pendingRender = true
      return
    }
    pendingRender = true
  }

  await render(Page, lastProps)
  let text = textOf(rootNode)

  await check('the page renders its title, the scope switch, and the user-scope servers', () => {
    assert.match(text, /MCP 服务器/)
    assert.match(text, /用户/)
    assert.match(text, /工作区/)
    assert.match(text, /notion/)
    assert.match(text, /linear/)
    assert.match(text, /已连接/)
    assert.match(text, /12 个工具/)
    assert.match(text, /OAuth · 已登录/)
    assert.ok(text.indexOf('OAuth · 已登录') < text.indexOf('已连接'), 'the OAuth state precedes the MCP state on one line')
    assert.match(text, /新增服务器/)
    assert.match(text, /C:\\Users\\demo\\.dsh\\mcp-manager\\servers\.json/)
    assert.match(text, /DSH 中没有配置其他服务器/)
    assert.ok(
      findByType(rootNode, 'div', (node) => node.props.role === 'radiogroup'),
      'the scope switch is a named radiogroup',
    )
  })

  await check('a connected status without a probe offers a test instead of an empty list', async () => {
    const disclosures = collect(rootNode, (candidate) => candidate.type === 'button' && candidate.props['aria-expanded'] !== undefined)
    assert.equal(disclosures.length, 1, 'only the connected server exposes a tool disclosure')
    click(disclosures[0])
    await settle()
    text = textOf(rootNode)
    assert.match(text, /点「测试」读取该服务器的工具列表。/)
    const open = collect(rootNode, (candidate) => candidate.type === 'button' && candidate.props['aria-expanded'] === 'true')
    assert.equal(open.length, 1)
    click(open[0])
    await settle()
  })

  await check('the add form submits an mcp.save action', async () => {
    click(findByText(rootNode, '新增服务器'))
    await settle()
    text = textOf(rootNode)
    assert.match(text, /新增 MCP 服务器/)
    const nameInput = findByType(rootNode, 'input', (node) => node.props.id === 'msk-server-name')
    const urlInput = findByType(rootNode, 'input', (node) => node.props.id === 'msk-server-url')
    type(nameInput, 'mock')
    type(urlInput, 'http://127.0.0.1:8798/mcp')
    await settle()
    const form = findByType(rootNode, 'form')
    const before = calls.length
    submit(form)
    await settle()
    const saved = calls
      .slice(before)
      .map((call) => (call.body ? JSON.parse(call.body) : undefined))
      .find((body) => body?.action === 'mcp.save')
    assert.ok(saved, 'mcp.save was sent')
    assert.equal(saved.server.name, 'mock')
    assert.equal(saved.server.transport, 'streamable-http')
    assert.equal(saved.server.oauth, undefined, 'OAuth is off by default')
    assert.equal(saved.scope, 'user')
  })

  await check('a rejected field is reported on the editor', async () => {
    click(findByText(rootNode, '新增服务器'))
    await settle()
    const nameInput = findByType(rootNode, 'input', (node) => node.props.id === 'msk-server-name')
    type(nameInput, 'bad')
    await settle()
    const form = findByType(rootNode, 'form')
    submit(form)
    await settle()
    await settle()
    text = textOf(rootNode)
    assert.match(text, /该作用域内已有同名服务器/)
  })

  await check('testing a server shows the probe result without repeating the connection state', async () => {
    click(findByText(rootNode, '取消'))
    await settle()
    probeResult = {
      ok: true,
      serverInfo: { name: 'mock-oauth-mcp', version: '1.0.0' },
      toolNames: ['echo', 'add', 'whoami'],
      durationMs: 42,
    }
    const testButtons = buttonsWithText(rootNode, '测试')
    assert.ok(testButtons.length >= 1, 'a test button exists')
    click(testButtons[0])
    await settle()
    await settle()
    text = textOf(rootNode)
    assert.match(text, /测试：mock-oauth-mcp/)
    assert.match(text, /42 ms/)
    assert.match(text, /3 个工具/)
    assert.equal((text.match(/已连接/g) ?? []).length, 1, 'the connected state appears once')
  })

  await check('clicking a connected status expands the tool list', async () => {
    const disclosures = collect(rootNode, (candidate) => candidate.type === 'button' && candidate.props['aria-expanded'] !== undefined)
    assert.equal(disclosures.length, 1, 'only the connected server exposes a tool disclosure')
    assert.equal(disclosures[0].props['aria-expanded'], 'false')
    click(disclosures[0])
    await settle()
    text = textOf(rootNode)
    assert.match(text, /工具（3）/)
    assert.match(text, /echo/)
    assert.match(text, /add/)
    assert.match(text, /whoami/)
    const open = collect(rootNode, (candidate) => candidate.type === 'button' && candidate.props['aria-expanded'] === 'true')
    assert.equal(open.length, 1, 'the disclosure reports the expanded state')
    click(open[0])
    await settle()
    text = textOf(rootNode)
    assert.doesNotMatch(text, /工具（3）/)
  })

  await check('delete asks next to the row and can be cancelled', async () => {
    const deletes = buttonsWithText(rootNode, '删除')
    assert.ok(deletes.length >= 1, 'row delete buttons exist')
    click(deletes[0])
    await settle()
    text = textOf(rootNode)
    assert.match(text, /删除 notion？/)
    assert.ok(
      findByType(rootNode, 'div', (node) => node.props.role === 'alertdialog'),
      'the inline confirmation is an alertdialog',
    )
    click(findByText(rootNode, '取消'))
    await settle()
    assert.equal(
      findByType(rootNode, 'div', (node) => node.props.role === 'alertdialog'),
      undefined,
      'cancelling closes the confirmation',
    )
  })

  await check('switching to the workspace scope renders that workspace and its store', async () => {
    click(findByText(rootNode, '工作区'))
    await settle()
    text = textOf(rootNode)
    assert.match(text, /演示工作区/)
    assert.match(text, /该作用域还没有 MCP 服务器。/)
    assert.match(text, /D:\\repo\\.dsh\\mcp\.json/)
    assert.ok(
      findByType(rootNode, 'select', (node) => node.props['aria-label'] === '选择工作区'),
      'the workspace picker is the named reference selector',
    )
  })

  const failures = results.filter((result) => !result.ok)
  console.log(`\n${results.length - failures.length}/${results.length} checks passed`)
  process.exit(failures.length > 0 ? 1 : 0)
}

/** Minimal mirror of the page dictionaries, enough to assert rendered copy. */
const TEST_DICT = {
  nav: 'MCP 服务器',
  title: 'MCP 服务器',
  intro:
    '两种作用域的 MCP 服务器。用户作用域对本机的所有会话生效；工作区作用域保存在该工作区的 .dsh 目录，只为其会话挂载。',
  'scope.user': '用户',
  'scope.workspace': '工作区',
  'scope.label': '作用域',
  'scopeHint.user': '对本机所有会话生效。',
  'scopeHint.workspace': '只对在 {title} 内工作的会话生效。',
  'scopeHint.noWorkspace': '还没有已注册的工作区。',
  'workspace.select': '选择工作区',
  'action.add': '新增服务器',
  'action.edit': '编辑',
  'action.delete': '删除',
  'action.restart': '重启',
  'action.probe': '测试',
  'action.connect': '登录授权',
  'action.disconnect': '退出登录',
  'action.save': '保存',
  'action.saving': '保存中…',
  'action.cancel': '取消',
  'state.idle': '未启动',
  'state.connected': '已连接',
  'state.connecting': '连接中',
  'state.reconnecting': '重连中',
  'state.failed': '失败',
  'state.waiting-credentials': '等待凭证',
  'state.disabled': '已禁用',
  'state.closed': '已关闭',
  'state.inactive': '无会话使用',
  'state.unavailable': 'MCP 管理器不可用',
  'state.unknown': '未知',
  'status.tools': '{count} 个工具',
  'status.agents': '{count} 个会话',
  'tools.expand': '展开工具列表',
  'tools.collapse': '收起工具列表',
  'tools.title': '工具（{count}）',
  'tools.empty': '该服务器没有报告工具。',
  'tools.needProbe': '点「测试」读取该服务器的工具列表。',
  'tools.truncated': '列表已被服务器截断。',
  'empty.mcp': '该作用域还没有 MCP 服务器。',
  'empty.mcpHint': '新增一个，让模型可以使用它的工具。',
  'oauth.label': 'OAuth',
  'oauth.connected': '已登录',
  'oauth.notConnected': '未登录',
  'oauth.expires': '令牌到期：{when}',
  'oauth.expired': '令牌需要续期',
  'oauth.account': '账号 {account}',
  'oauth.waiting': '等待浏览器完成授权…',
  'oauth.success': '授权完成。',
  'oauth.failed': '授权失败。',
  'oauth.popupBlocked': '请允许本页面弹出窗口后重试。',
  'oauth.open': '打开授权页面',
  'oauth.cancel': '停止等待',
  'oauth.timeout': '授权超时，请重新发起。',
  'oauth.needsAuth': '该服务器需要登录授权。',
  'form.newServer': '新增 MCP 服务器',
  'form.editServer': '编辑 {name}',
  'form.name': '名称',
  'form.nameHint': '用于工具名（mcp__{name}…），在同一作用域内必须唯一。',
  'form.transport': '传输方式',
  'form.url': '端点地址',
  'form.urlHint': 'Streamable HTTP 端点，例如 https://mcp.example.com/mcp',
  'form.command': '命令',
  'form.commandHint': '作为子进程启动的可执行文件。',
  'form.args': '参数',
  'form.argsHint': '每行一个参数。',
  'form.env': '环境变量',
  'form.envHint': '每行 KEY=value。${credential:NAME} 会读取已保存的凭证。',
  'form.cwd': '工作目录',
  'form.cwdHint': '可选的绝对路径，作为子进程的工作目录。',
  'form.headers': '请求头',
  'form.headersHint': '每行 Name: value。${credential:NAME} 会读取已保存的凭证。',
  'form.oauth': '使用 OAuth',
  'form.oauthHint': '在浏览器中走授权码 + PKCE 流程，授权结果保存在凭证存储。',
  'form.oauthServer': '授权服务器',
  'form.oauthServerHint': '可选，留空则从 MCP 端点自动发现。',
  'form.scopes': '授权范围',
  'form.scopesHint': '可选，用逗号分隔；留空则使用服务器声明的范围。',
  'form.enabled': '启用',
  'form.enabledHint': '禁用的服务器保留配置，但不挂载实例。',
  'probe.ok': '测试：{server} · {ms} ms',
  'probe.fail': '连接失败（{stage}）：{message}',
  'probe.auth': '服务器返回了授权质询。',
  'file.label': '存储位置',
  'file.missing': '文件尚未创建',
  'file.manager': 'MCP 管理器',
  'file.managerMissing': '当前 profile 未挂载 MCP 管理器，用户级服务器无法连接。',
  'file.emptyManager': 'DSH 中没有配置其他服务器。',
  'confirm.deleteServerTitle': '删除 {name}？',
  'confirm.deleteServerBody': '条目会被删除，对应的 MCP 实例会停止，相关 OAuth 授权也会一并移除。',
  'confirm.confirm': '删除',
  saved: '已保存。',
  deleted: '已删除。',
  probeDone: '测试完成。',
  retry: '重试',
  loading: '加载中…',
  loadFailed: '无法读取管理状态。',
  writeFailed: '部署没有接受这个值。',
  'errors.name-invalid': '请使用 1–32 个字符：字母、数字、短横线或下划线。',
  'errors.name-duplicate': '该作用域内已有同名服务器。',
  'errors.url-invalid': '请填写合法的 http(s) 地址。',
  'errors.command-required': '请填写启动命令。',
  'errors.transport-invalid': '请选择传输方式。',
  'errors.value-invalid': '请检查标出的字段。',
  'errors.body-invalid': '无法解析请求内容。',
  'errors.workspace-unknown': '请先选择一个工作区。',
  'errors.unknown-server': '该服务器已不存在。',
  'errors.description-required': '请填写描述。',
  'errors.oauth-unsupported': 'OAuth 仅支持 Streamable HTTP 服务器。',
  'errors.io-error': '文件写入失败。',
  'errors.internal': '意外错误：{message}',
  'errors.unknown-action': '不支持的操作。',
}

function translate(key, params) {
  const text = Object.prototype.hasOwnProperty.call(TEST_DICT, key) ? TEST_DICT[key] : key
  if (!params) return text
  let result = text
  for (const [name, replacement] of Object.entries(params)) {
    result = result.split(`{${name}}`).join(String(replacement))
  }
  return result
}

await main()
