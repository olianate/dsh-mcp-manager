![Two scopes side by side: the user-scope MCP server list on the left and the selected workspace's own list on the right, with one server showing an OAuth sign-in badge](preview.svg)

**MCP servers, in the scope that fits.** The page manages two lists from one place:

- **User scope** — registered with the shared MCP manager, so every session on this machine
  gets the same servers. Stored in `$DSH_HOME/mcp-manager/servers.json`.
- **Workspace scope** — stored in `<workspace>/.dsh/mcp.json` and mounted per session on
  that agent's own context, so its tools only appear in sessions working inside the
  workspace. The shared manager is never touched.

Servers can be Streamable HTTP or stdio. OAuth servers run the spec flow
(challenge → resource metadata → authorization server metadata → dynamic client
registration → code + PKCE) and keep only credential references in the JSON files; the
refresh token and registration live in the credential store and refresh in the
background.

Server names must match `[A-Za-z0-9_-]{1,32}` and stay unique across both scopes, because
tools are named `mcp__<server>__<tool>`. If a workspace server does not show up, its mount
decision is in `$DSH_HOME/mcp-manager/diagnostics.json`.
