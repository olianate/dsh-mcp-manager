# Tests

Dependency-free tests for `dsh-mcp-manager`. They use only Node builtins
(`node:assert`, `node:fs`, `node:http`, `node:crypto`, global `fetch`) and talk
to nothing but `127.0.0.1`, so **no `npm install` and no network access are
needed**. Node 20 or newer is required.

Run each file directly from the repository root:

```bash
node test/host-smoke.mjs
node test/service-smoke.mjs
node test/client-render-smoke.mjs
node test/mock-oauth-mcp/selftest.mjs
```

`npm run test:smoke` runs the first three in order. Every script prints one
`PASS`/`FAIL` line per check, ends with `<passed>/<total> checks passed`, and
exits with a non-zero status when any check failed.

## Files

| File | What it covers |
| --- | --- |
| `host-smoke.mjs` | Host-side unit smoke test, without DSH. Validates entry normalization (bad names, header injection), the one-time import of the previous release's `$DSH_HOME/mcp-skills/servers.json` into `$DSH_HOME/mcp-manager/servers.json` (including "never overwrite the new file"), OAuth protected-resource/authorization-server discovery, dynamic client registration + PKCE authorization URL, the callback's token exchange, bearer-header resolution, refresh-on-expiry, and disconnect. |
| `service-smoke.mjs` | Integration test of the Host half: the real service, OAuth engine, and runtime against a temporary `$DSH_HOME` and workspace, with stand-ins for the DSH `credentials`, `mcpManager`, `workspaceRegistry`, and `agents` services. Covers both store files, reconciliation into the MCP manager, the per-agent workspace mount (and that it never leaks to other workspaces), the OAuth flow and grant migration on rename, lossless-JSON grant payloads (including a grant written by the previous release under `mcp-skills/…`), and the two authenticated HTTP routes. |
| `client-render-smoke.mjs` | Render-level test of the browser half. A small React-compatible hook runtime renders the real `client.js` against mocked `fetch` responses and asserts on the produced text and DOM: dictionary parity (106 flat keys per language), title and scope switch, server cards with status/OAuth badges, the add form and its `mcp.save` payload, field errors, probe output, the inline delete confirmation, and the workspace scope with its own store path and picker. |
| `mock-oauth-mcp/` | Zero-dependency mock MCP server + OAuth 2.1 authorization server used by the two Host tests, plus its own self-check (`selftest.mjs`, 24 steps: 401 challenge → metadata → DCR → PKCE authorize → token exchange → MCP tools → refresh/rotation → negative cases). See `mock-oauth-mcp/README.md`. |

Each test starts the mock server inside its own process and stops with it, so no
port is left bound and no background service is required. The mock binds port
`8799` in `host-smoke.mjs` and `8798` in `service-smoke.mjs`; set `MOCK_PORT` to
override. `node test/host-smoke.mjs --notion` additionally performs a live
discovery against a real MCP endpoint and is the only check that leaves
loopback — it is off by default.
