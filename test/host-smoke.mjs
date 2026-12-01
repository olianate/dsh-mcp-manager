/**
 * Host-side smoke test for the MCP manager, runnable without DSH.
 *
 * It exercises validation, the one-time import of the previous release's data
 * directory, the OAuth discovery/registration/PKCE flow against the local mock
 * authorization server, token refresh, probe with a bearer token, and
 * (optionally) live discovery against a real MCP endpoint.
 *
 *   node test/host-smoke.mjs
 *   node test/host-smoke.mjs --notion
 */

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { migrateLegacyData } from '../lib/legacy.js'
import { normalizeServer } from '../lib/store.js'
import { discoverAuthorization, probeEntry } from '../lib/probe.js'
import { OAuthManager } from '../lib/oauth.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const mockServer = path.join(here, 'mock-oauth-mcp', 'server.mjs')
const MOCK_PORT = process.env.MOCK_PORT ?? '8799'
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`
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
  return {
    async set(ref, value) {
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
      records.set(String(key), next)
      return next
    },
    async deleteRecord(key) {
      records.delete(String(key))
    },
    async listRecords() {
      return [...records.keys()].map((key) => ({ key, kind: 'grant' }))
    },
    describeRecord() {
      return { configured: true, writable: true }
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
  const includeNotion = process.argv.includes('--notion')
  const credentials = fakeCredentials()
  const ctx = { get: (name) => (name === 'credentials' ? credentials : undefined) }
  const logger = { info() {}, warn() {}, error() {} }
  const oauth = new OAuthManager({ ctx, logger })

  // The sandbox refuses piped child stdio, so the mock server is imported into
  // this process; it binds the port and serves until the process exits.
  process.env.PORT = MOCK_PORT
  process.env.MOCK_OAUTH_QUIET = '1'
  await import(`file://${mockServer.replace(/\\/g, '/')}`)

  try {
    await waitForServer(MOCK_BASE)

    await check('server entry validation accepts a streamable HTTP server', () => {
      const { name, entry } = normalizeServer({
        name: 'mock',
        transport: 'streamable-http',
        url: 'http://127.0.0.1:8787/mcp',
        oauth: { enabled: true },
      })
      assert.equal(name, 'mock')
      assert.equal(entry.transport, 'streamable-http')
      assert.equal(entry.oauth.enabled, true)
    })

    await check('server entry validation rejects a bad name and header injection', () => {
      assert.throws(() => normalizeServer({ name: 'bad name', transport: 'streamable-http', url: 'http://x/' }), /name/)
      assert.throws(
        () =>
          normalizeServer({
            name: 'good',
            transport: 'streamable-http',
            url: 'http://127.0.0.1:8787/mcp',
            headers: { 'X-Test': 'a\r\nX-Evil: 1' },
          }),
        /line breaks/,
      )
    })

    await check('the previous release data directory is imported once and never overwrites', async () => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-manager-legacy-'))
      const previousHome = process.env.DSH_HOME
      process.env.DSH_HOME = home
      try {
        const legacyFile = path.join(home, 'mcp-skills', 'servers.json')
        const targetFile = path.join(home, 'mcp-manager', 'servers.json')
        const legacyDocument = {
          version: 1,
          servers: { legacy: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp' } },
        }
        await fs.mkdir(path.dirname(legacyFile), { recursive: true })
        await fs.writeFile(legacyFile, JSON.stringify(legacyDocument), 'utf8')

        const first = await migrateLegacyData()
        assert.equal(first.migrated, true)
        assert.equal(JSON.parse(await fs.readFile(targetFile, 'utf8')).servers.legacy.url, 'http://127.0.0.1:1/mcp')

        // A store the new release already wrote is never replaced by the old copy.
        const current = {
          version: 1,
          servers: { current: { transport: 'streamable-http', url: 'http://127.0.0.1:2/mcp' } },
        }
        await fs.writeFile(targetFile, JSON.stringify(current), 'utf8')
        const second = await migrateLegacyData()
        assert.equal(second.migrated, false)
        assert.deepEqual(JSON.parse(await fs.readFile(targetFile, 'utf8')), current)
        // The old file stays behind as a free backup.
        assert.deepEqual(JSON.parse(await fs.readFile(legacyFile, 'utf8')), legacyDocument)
      } finally {
        if (previousHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previousHome
        await fs.rm(home, { recursive: true, force: true })
      }
    })

    await check('probe reports an OAuth challenge instead of a bare failure', async () => {
      const result = await probeEntry({ transport: 'streamable-http', url: `${MOCK_BASE}/mcp` })
      assert.equal(result.ok, false)
      assert.equal(result.stage, 'auth')
      assert.match(String(result.resourceMetadata), /oauth-protected-resource/)
    })

    await check('discovery finds the mock authorization server metadata', async () => {
      const discovered = await discoverAuthorization({ url: `${MOCK_BASE}/mcp` })
      assert.equal(discovered.authorizationServer, MOCK_BASE)
      assert.equal(discovered.metadata.authorization_endpoint, `${MOCK_BASE}/authorize`)
      assert.equal(discovered.metadata.registration_endpoint, `${MOCK_BASE}/register`)
    })

    const entry = { transport: 'streamable-http', url: `${MOCK_BASE}/mcp`, oauth: { enabled: true } }
    let flow
    await check('oauth start returns a PKCE authorization URL', async () => {
      flow = await oauth.start({
        scope: 'user',
        serverName: 'mock',
        entry,
        origin: 'http://127.0.0.1:3080',
      })
      const url = new URL(flow.url)
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      assert.equal(url.searchParams.get('client_id')?.length > 0, true)
      assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:3080/plugins/mcp-manager/oauth/callback')
      assert.equal(url.searchParams.get('state'), flow.flowId)
    })

    await check('callback completes the token exchange and stores the grant', async () => {
      const authResponse = await fetch(flow.url, { redirect: 'manual' })
      assert.equal(authResponse.status, 302)
      const location = new URL(authResponse.headers.get('location'))
      const completed = await oauth.complete(location.searchParams)
      assert.equal(completed.ok, true, completed.html)
      const info = await oauth.infoFor({ scope: 'user', serverName: 'mock' })
      assert.equal(info.connected, true)
      assert.equal(typeof info.expiresAt, 'number')
    })

    await check('resolved headers carry the bearer token and the probe now succeeds', async () => {
      const headers = await oauth.resolvedHeaders({ scope: 'user', serverName: 'mock', entry })
      assert.match(headers.Authorization, /^Bearer /)
      const probe = await probeEntry(entry, { headers })
      assert.equal(probe.ok, true, JSON.stringify(probe))
      assert.deepEqual(probe.toolNames.sort(), ['add', 'echo', 'whoami'])
    })

    await check('expired grant refreshes and rotates the access token', async () => {
      const ref = oauth.credentialRefFor('user', 'mock')
      const before = await credentials.resolve(ref)
      const recordKey = oauth.recordKeyFor('user', 'mock')
      const record = await credentials.readRecord(recordKey)
      await credentials.modifyRecord(recordKey, async () => ({
        kind: 'grant',
        payload: { ...record.payload, expiresAt: Date.now() - 1000 },
      }))
      const outcome = await oauth.ensureFresh({ scope: 'user', serverName: 'mock', entry })
      assert.equal(outcome.refreshed, true, JSON.stringify(outcome))
      const after = await credentials.resolve(ref)
      assert.notEqual(after.value, before.value)
    })

    await check('disconnect removes both the token and the grant record', async () => {
      await oauth.disconnect({ scope: 'user', serverName: 'mock' })
      const info = await oauth.infoFor({ scope: 'user', serverName: 'mock' })
      assert.equal(info.connected, false)
      assert.equal(info.configured, false)
    })

    if (includeNotion) {
      await check('live discovery against https://mcp.notion.com/mcp', async () => {
        const discovered = await discoverAuthorization({ url: 'https://mcp.notion.com/mcp' })
        assert.equal(discovered.authorizationServer, 'https://mcp.notion.com')
        assert.equal(discovered.metadata.authorization_endpoint, 'https://mcp.notion.com/authorize')
        assert.equal(discovered.resource, 'https://mcp.notion.com/mcp')
      })
    }
  } finally {
    // Nothing to tear down: the mock server lives in this process.
  }

  const failures = results.filter((result) => !result.ok)
  console.log(`\n${results.length - failures.length}/${results.length} checks passed`)
  // The mock server keeps the event loop alive, so end the run explicitly.
  process.exit(failures.length > 0 ? 1 : 0)
}

await main()
