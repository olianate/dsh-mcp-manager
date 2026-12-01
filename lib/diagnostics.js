/**
 * Rolling diagnostics for workspace mounting.
 *
 * Workspace-scope servers depend on a per-session decision (which workspace does
 * this session belong to, and did its client instance start), so a silent skip
 * is indistinguishable from "no servers configured". This module keeps the last
 * few decisions on disk, which makes that difference inspectable from the
 * Harness home without turning on global debug logging.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { userDataDirectory } from './paths.js'

const LIMIT = 40

/** Ring buffer of the most recent mount decisions. */
export class Diagnostics {
  /**
   * @param {{ enabled?: boolean, logger?: object }} [options] - `enabled` keeps entries in memory only.
   */
  constructor(options = {}) {
    this.enabled = options.enabled !== false
    this.logger = options.logger
    /** @type {object[]} */
    this.entries = []
    this.pending = undefined
  }

  /** Absolute path of the diagnostics document. */
  get file() {
    return path.join(userDataDirectory(), 'diagnostics.json')
  }

  /**
   * Record one event and schedule a flush.
   * @param {string} event - stable event name such as `agent/created` or `mount`.
   * @param {object} [details] - JSON-safe details.
   */
  record(event, details = {}) {
    if (!this.enabled) return
    this.entries.push({ at: new Date().toISOString(), event, ...details })
    if (this.entries.length > LIMIT) this.entries.splice(0, this.entries.length - LIMIT)
    this.scheduleFlush()
  }

  scheduleFlush() {
    if (this.pending !== undefined) return
    this.pending = Promise.resolve()
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true })
        await fs.writeFile(this.file, `${JSON.stringify({ version: 1, entries: this.entries }, null, 2)}\n`, 'utf8')
      })
      .catch((error) => {
        this.logger?.warn?.(`mcp-manager: cannot write diagnostics: ${String(error?.message ?? error)}`)
      })
      .finally(() => {
        this.pending = undefined
      })
  }
}
