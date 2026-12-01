/**
 * One-way migration from the previous release of this bundle.
 *
 * The bundle used to be called "MCP and skills" and kept its user-scope data in
 * `$DSH_HOME/mcp-skills`. It is now "MCP manager" and owns `$DSH_HOME/mcp-manager`.
 * The very first reconcile of a new install copies the old server store forward so
 * an upgrade does not look like "all my servers disappeared".
 *
 * The workspace store (`<workspace>/.dsh/mcp.json`) and the OAuth credential
 * references never carried the bundle name, so they need no migration at all.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { legacyUserDataDirectory, legacyUserServersFile, pathKey, userDataDirectory, userServersFile } from './paths.js'

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

/**
 * Copy the user-scope server store of the previous release next to the new one.
 *
 * The old file is left in place on purpose: it is a free backup of everything the
 * user had configured before the upgrade.
 * @param {{ logger?: object }} [options] - logger.
 * @returns {Promise<{ migrated: boolean, from?: string, to?: string, error?: string }>} outcome.
 */
export async function migrateLegacyData(options = {}) {
  const legacy = legacyUserServersFile()
  const target = userServersFile()
  if (pathKey(legacyUserDataDirectory()) === pathKey(userDataDirectory())) return { migrated: false }
  if (!(await exists(legacy))) return { migrated: false }
  if (await exists(target)) return { migrated: false }
  try {
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(legacy, target)
    options.logger?.info?.(`mcp-manager: imported the user-scope server store from ${legacy}`)
    return { migrated: true, from: legacy, to: target }
  } catch (error) {
    const message = String(error?.message ?? error)
    options.logger?.warn?.(`mcp-manager: cannot import ${legacy}: ${message}`)
    return { migrated: false, from: legacy, to: target, error: message }
  }
}
