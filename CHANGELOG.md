# Changelog

## Unreleased

### Added

- Clicking a connected status that reports a tool count expands the raw tool
  names captured by the last test.

### Changed

- Server cards keep the OAuth state and the MCP connection state on one line,
  with the OAuth state first, and give the endpoint the full card width so a
  normal URL no longer wraps.
- The probe line no longer repeats the connection state and tool count already
  shown by the status badge.

## 2.0.0

Renamed from "MCP & skills" (`@local/dsh-mcp-skills`) to MCP manager
(`dsh-mcp-manager`), and reduced to MCP server management.

### Added

- Workspace-scope servers are mounted per session with `@deepseek-ai/dsh-mcp-client`,
  so their tools exist only in sessions working inside that workspace.
- One-time import of the 1.x user store (`$DSH_HOME/mcp-skills/servers.json`) and of
  existing OAuth grants, so upgrading does not lose servers or sign-ins.
- `test/` with four self-contained suites (host, service, client render, mock
  MCP + OAuth server) and a CI workflow.
- English README, Chinese README, `LICENSE` (MIT), changelog.

### Changed

- Settings page is now one section, **MCP servers**, without tabs.
- Bundle id, client module id, API base, OAuth callback path, data directory and
  credential record owner all use `mcp-manager`.
- OAuth callback is `/plugins/mcp-manager/oauth/callback`.

### Removed

- Skill management: the skill file editor, the skill catalog view, the
  `/api/plugins/mcp-skills/read-skill` route, `lib/skills.js` and all skill locale keys.
