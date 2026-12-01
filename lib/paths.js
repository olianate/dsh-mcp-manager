/**
 * Filesystem locations owned by this plugin.
 *
 * Two scopes exist:
 * - user scope: the Harness home (`$DSH_HOME`, default `~/.dsh`), shared by every
 *   session on this machine;
 * - workspace scope: the workspace directory itself, under its `.dsh/` folder,
 *   so the configuration can be reviewed and committed with the project.
 */

import os from 'node:os'
import path from 'node:path'

/** Harness home directory, mirroring the resolution used by the Host. */
export function dshHome() {
  const fromEnvironment = process.env.DSH_HOME
  if (typeof fromEnvironment === 'string' && fromEnvironment.trim() !== '') {
    return path.resolve(fromEnvironment.trim())
  }
  return path.join(os.homedir(), '.dsh')
}

/** Directory holding this plugin's user-scope data. */
export function userDataDirectory() {
  return path.join(dshHome(), 'mcp-manager')
}

/**
 * Directory the previous release used.
 *
 * It shipped as "MCP and skills", so its data lived under `mcp-skills`. The first
 * start of this release moves the server store forward once; the constant stays
 * so a user who downgrades keeps working.
 */
export function legacyUserDataDirectory() {
  return path.join(dshHome(), 'mcp-skills')
}

/** User-scope MCP server store. */
export function userServersFile() {
  return path.join(userDataDirectory(), 'servers.json')
}

/** User-scope MCP server store of the previous release. */
export function legacyUserServersFile() {
  return path.join(legacyUserDataDirectory(), 'servers.json')
}

/** Exact web route that receives the OAuth authorization redirect. */
export const OAUTH_CALLBACK_PATH = '/plugins/mcp-manager/oauth/callback'

/** Workspace `.dsh` directory. */
export function workspaceConfigDirectory(workspacePath) {
  return path.join(workspacePath, '.dsh')
}

/** Workspace-scope MCP server store. */
export function workspaceServersFile(workspacePath) {
  return path.join(workspaceConfigDirectory(workspacePath), 'mcp.json')
}

/** Whether `child` is `parent` or lives below it, case-insensitively on Windows. */
export function isInside(parent, child) {
  const base = pathKey(parent)
  const target = pathKey(child)
  if (base === target) return true
  const relative = path.relative(base, target)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/** Comparable spelling of a directory, so two keys for one directory never diverge. */
export function pathKey(value) {
  const resolved = path.resolve(String(value))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Short stable hash used to keep credential keys unique per workspace. */
export function shortHash(value) {
  let hash = 0x811c9dc5
  const text = String(value)
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}
