# MCP Manager for DeepSeek Harness

English | [简体中文](README.zh-CN.md)

A DeepSeek Harness (DSH) plugin that manages MCP servers in **two scopes** from one
settings page, with OAuth sign-in for servers that need it.

Open **Settings → MCP servers** and you get:

- **User scope** — servers registered with the shared MCP manager, available in every
  session on this machine.
- **Workspace scope** — servers stored in a workspace's own `.dsh/mcp.json` and mounted
  only for sessions working inside that directory.

![The MCP servers settings page: the user-scope list and the selected workspace's list](docs/preview.svg)

## Why a workspace scope

DSH already has a global MCP manager. This plugin adds the missing dimension: a server
list that travels with a project instead of with the machine.

- The user scope is a normal global MCP server: one instance, every session.
- The workspace scope is **mounted per session** on that agent's own context, using
  `@deepseek-ai/dsh-mcp-client`. Tools therefore appear only in sessions whose working
  directory is inside the workspace. Nothing leaks into other workspaces, and nothing
  changes in the shared manager.

| | User scope | Workspace scope |
| --- | --- | --- |
| Applies to | every session on this machine | sessions working inside that workspace |
| Stored in | `$DSH_HOME/mcp-manager/servers.json` | `<workspace>/.dsh/mcp.json` |
| Runtime | registered with the shared MCP manager | one `dsh-mcp-client` instance per session |

Server names must match `[A-Za-z0-9_-]{1,32}` and be unique across **both** scopes,
because DSH names tools `mcp__<server>__<tool>`.

## Features

- Add, edit, delete, enable/disable, restart and test MCP servers, with live status
  (connected, tool count, failure reason) and the exact file each scope writes.
  Clicking a connected status that reports a tool count expands the tool list
  captured by the last test.
- Transports: Streamable HTTP (`url`, `headers`) and stdio (`command`, `args`, `env`,
  `cwd`), with optional startup and per-tool-call timeouts.
- OAuth for MCP servers, following the spec end to end:
  `WWW-Authenticate` challenge → protected resource metadata (RFC 9728) → authorization
  server metadata (RFC 8414) → dynamic client registration (RFC 7591) → authorization
  code + PKCE (S256) → browser callback → token exchange.
- Token handling keeps secrets out of the JSON files: the access token lives in a
  credential reference (`MCP_OAUTH_*`), while the refresh token and the registration are
  kept in a grant record owned by this plugin. Tokens refresh in the background and on
  demand; signing out removes both.
- Every action is a JSON round-trip to the plugin's own authenticated routes, so the page
  renders only what the Host actually has.
- English and Chinese copy that follows the Harness language setting; all styling uses
  `--dsw-alias-*` theme tokens, so it follows the app theme and dark mode.

## Install

Requires DeepSeek Harness 0.2.2 or newer (developed and verified against 0.2.2-rc.5).

From the GUI: **Settings → Plugins → add plugin → local directory**, then pick this
folder.

From a terminal:

```sh
dsh plugin --profile web install "<path-to>/dsh-mcp-manager"
```

Then open **Settings → MCP servers**. User-scope servers are registered when the Host
starts, so their tools exist before the page is ever opened.

Requirements at runtime:

- user-scope servers need `@deepseek-ai/dsh-mcp-manager` (part of the default web
  profile) — without it the page still works and explains why servers cannot connect;
- workspace-scope servers need `@deepseek-ai/dsh-mcp-client`.

## Upgrading from 1.x (MCP & skills)

Version 1.x also managed skill files and was called "MCP and skills". Skill management
was removed in 2.0, and the bundle was renamed to `dsh-mcp-manager`.

The first start of 2.0 imports the old user store from
`$DSH_HOME/mcp-skills/servers.json` into `$DSH_HOME/mcp-manager/servers.json` (the old
file is left in place as a backup) and moves existing OAuth grants to the new credential
owner on first read, so existing sign-ins keep working. Workspace files
(`<workspace>/.dsh/mcp.json`) are unchanged.

Because the bundle id changed, uninstall the old bundle before installing this one.

## How OAuth works here

A server is OAuth-enabled explicitly (there is a switch in the editor): the plugin then
treats its HTTP endpoint as a protected resource and runs the discovery chain above.
The browser is redirected to `/plugins/mcp-manager/oauth/callback` on the same origin as
the GUI, so a remote authorization server can only be used when it can reach that
address (loopback works out of the box).

Dynamic client registration is used as a public client
(`token_endpoint_auth_method: none`): authorization servers that require a
pre-registered `client_secret` are not supported.

## Data on disk

| Path | Contents |
| --- | --- |
| `$DSH_HOME/mcp-manager/servers.json` | user-scope servers (plain JSON, safe to review or commit) |
| `<workspace>/.dsh/mcp.json` | workspace-scope servers |
| `$DSH_HOME/mcp-manager/diagnostics.json` | last 40 mounting decisions, for troubleshooting |
| DSH credential store | OAuth access-token references and grant records |

`$DSH_HOME` defaults to `~/.dsh`.

## Troubleshooting

### `credentials` fails at startup with `credential key segment "user.…"`

Builds before 2.0.1 wrote OAuth grants under `<owner>/user.<name>` and
`<owner>/ws_<hash>.<name>`. The credentials store now requires each half of a
record key to match `[a-z][a-z0-9-]*`, so a single such record makes the whole
document unreadable at boot. Stop `dsh web`, edit `$DSH_HOME/.credentials.yaml`,
and replace the `.` after the scope with `-` (and `ws_` with `ws-`) in the keys
of the `records:` section only. The file parses again after that: a grant whose
server name was already lowercase and hyphenated is picked up unchanged, while
any other name needs one new sign-in. The current release writes valid ids from
the start.

A workspace server that "does nothing" is almost always a mount decision, and every
decision is recorded in `$DSH_HOME/mcp-manager/diagnostics.json` (the most recent 40
events):

- `mount/skip` with `reason: no-workspace` — no `.dsh/mcp.json` above the session's
  working directory;
- `mount/skip` with `reason: no-client-module` — see `client/anchor-failed` and
  `client/load-failed` in the same file;
- `mount` with `mounted: [...]` — the instance is attached to that session.

## Known limitations

- Workspace positioning is per session: N sessions in one workspace means N connections
  to that server (and N child processes for stdio servers).
- Files edited outside the page are picked up on the next state read (the page polls
  every few seconds); there is no filesystem watcher.
- Token refresh only runs while the Host is running. An expired token without a refresh
  token means signing in again.
- The OAuth callback must be reachable at the GUI origin, as described above.

## Development

The repo is the bundle itself: `index.js` is the Host half, `client.js` the browser half,
`lib/` the implementation, `cordis.patch.yml` the bundle patch that inserts the plugin
row.

```sh
node test/host-smoke.mjs          # validation, discovery, OAuth against a local mock
node test/service-smoke.mjs       # stores, registration, per-session mounts, HTTP routes
node test/client-render-smoke.mjs # page rendering and interaction
node test/mock-oauth-mcp/selftest.mjs  # the mock MCP + OAuth server on its own
```

No install step and no network access are needed: the mock server binds to loopback.

If the plugin is installed from a local path (`link:`), edited `lib/*.js` files are not
re-imported by a running Host — toggle the plugin off and on in Settings → Plugins, or
restart `dsh web`.

## License

MIT — see [LICENSE](LICENSE).
