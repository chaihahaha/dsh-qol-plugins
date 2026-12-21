/**
 * Configuration resolution for the local `tmux-jobs` plugin.
 *
 * The Loader passes the `config` object of the plugin row straight to
 * {@link resolveConfig}; every default lives here and an invalid value fails
 * plugin load instead of silently disabling tracking.
 * @module tmux-jobs/config
 */

import { accessSync, constants as fsConstants } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Field defaults applied when the plugin row omits a field. */
export const DEFAULTS = Object.freeze({
  pollIntervalMs: 1000,
  captureLines: 2000,
  inlineOutputBytes: 8192,
  toolOutputMaxBytes: 256 * 1024,
  pipeSettleMs: 150,
  pipeRetryLimit: 5,
  outputRetryLimit: 3,
  killGraceMs: 200,
  startingGraceMs: 5000,
  notificationRetryMaxMs: 60_000,
  listLimit: 50,
  autoAdopt: true,
  autoAdoptRequireName: true,
  deliveryMode: 'steer',
  toolNames: Object.freeze(['bash', 'pwsh']),
})

/**
 * Expand a leading `~` against the operating-system home.
 * @param {string} path - configured path that may start with `~`, `~/`, or `~\`.
 * @returns {string} the expanded path.
 */
function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Resolve the harness home the same way the harness itself does: an explicit
 * value, then `$DSH_HOME`, then `~/.dsh`.
 * @returns {string} the absolute harness home.
 */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return resolve(expandHome(fromEnv.trim()))
  return join(homedir(), '.dsh')
}

/**
 * Resolve the plugin state root. A configured path wins; a relative path
 * resolves against the harness home so the default stays one directory below it.
 * @param {unknown} configured - `root` field from the plugin row.
 * @returns {string} the absolute state root.
 */
function resolveRoot(configured) {
  if (configured === undefined) return join(resolveDshHome(), 'tmux_jobs')
  if (typeof configured !== 'string' || configured.trim() === '') {
    throw new TypeError('tmux-jobs: root must be a non-empty string')
  }
  const expanded = expandHome(configured.trim())
  return expanded.startsWith('/') || /^[A-Za-z]:[\\/]/.test(expanded)
    ? resolve(expanded)
    : resolve(resolveDshHome(), expanded)
}

/**
 * Whether a path is an executable regular file.
 * @param {string} path - candidate absolute path.
 * @returns {boolean} whether it can be executed.
 */
function executable(path) {
  try {
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the tmux executable.
 *
 * The desktop application can start with a PATH smaller than an interactive
 * shell's, so a bare `tmux` may not resolve even though Homebrew installed it.
 * A configured absolute path is trusted; otherwise known absolute locations are
 * tried before the bare command name.
 * @param {unknown} configured - `tmuxPath` field from the plugin row.
 * @returns {string} the command or absolute executable to run.
 */
function resolveTmuxPath(configured) {
  if (configured !== undefined) {
    if (typeof configured !== 'string' || configured.trim() === '') {
      throw new TypeError('tmux-jobs: tmuxPath must be a non-empty string')
    }
    const expanded = expandHome(configured.trim())
    return expanded.includes('/') || /^[A-Za-z]:[\\/]/.test(expanded) ? resolve(expanded) : expanded
  }
  const candidates = [
    process.env.TMUX_BIN,
    '/opt/homebrew/bin/tmux',
    '/usr/local/bin/tmux',
    '/usr/bin/tmux',
    '/bin/tmux',
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '' && executable(candidate)) return candidate
  }
  return 'tmux'
}

/**
 * Read an optional integer field.
 * @param {unknown} value - raw field value.
 * @param {string} name - field name used in the error message.
 * @param {number} fallback - value used when the field is omitted.
 * @param {number} min - smallest accepted value.
 * @param {number} [max] - largest accepted value.
 * @returns {number} the accepted integer.
 */
function integer(value, name, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`tmux-jobs: ${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

/**
 * Read an optional boolean field.
 * @param {unknown} value - raw field value.
 * @param {string} name - field name used in the error message.
 * @param {boolean} fallback - value used when the field is omitted.
 * @returns {boolean} the accepted boolean.
 */
function boolean(value, name, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`tmux-jobs: ${name} must be a boolean`)
  return value
}

/**
 * Read the shell tool names whose tmux invocations are adopted.
 * @param {unknown} value - raw field value.
 * @returns {readonly string[]} the tool names to observe.
 */
function toolNames(value) {
  if (value === undefined) return DEFAULTS.toolNames
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('tmux-jobs: toolNames must be a non-empty array of tool names')
  }
  for (const name of value) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError('tmux-jobs: toolNames entries must be non-empty strings')
    }
  }
  return Object.freeze([...new Set(value.map(name => name.trim()))])
}

/**
 * Read the notice delivery queue position.
 * @param {unknown} value - raw field value.
 * @returns {'steer' | 'followup'} `steer` for the highest-priority next-step queue, `followup` for the next-turn queue.
 */
function deliveryMode(value) {
  if (value === undefined) return DEFAULTS.deliveryMode
  if (value !== 'steer' && value !== 'followup') {
    throw new TypeError('tmux-jobs: deliveryMode must be "steer" or "followup"')
  }
  return value
}

/**
 * Validate one plugin row and fill every default.
 * @param {unknown} raw - `config` object supplied by the Loader.
 * @returns {Readonly<{
 *   root: string,
 *   tmuxPath: string,
 *   enabled: boolean,
 *   autoAdopt: boolean,
 *   toolNames: readonly string[],
 *   pollIntervalMs: number,
 *   captureLines: number,
 *   inlineOutputBytes: number,
 *   toolOutputMaxBytes: number,
 *   pipeSettleMs: number,
 *   pipeRetryLimit: number,
 *   outputRetryLimit: number,
 *   killGraceMs: number,
 *   startingGraceMs: number,
 *   notificationRetryMaxMs: number,
 *   listLimit: number,
 *   autoAdoptRequireName: boolean,
 *   deliveryMode: 'steer' | 'followup',
 * }>} the resolved configuration.
 * @throws {TypeError} when a field is invalid.
 */
export function resolveConfig(raw) {
  const config = raw ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('tmux-jobs: config must be an object')
  }
  return Object.freeze({
    root: resolveRoot(config.root),
    tmuxPath: resolveTmuxPath(config.tmuxPath),
    enabled: boolean(config.enabled, 'enabled', true),
    autoAdopt: boolean(config.autoAdopt, 'autoAdopt', DEFAULTS.autoAdopt),
    toolNames: toolNames(config.toolNames),
    pollIntervalMs: integer(config.pollIntervalMs, 'pollIntervalMs', DEFAULTS.pollIntervalMs, 250, 60_000),
    captureLines: integer(config.captureLines, 'captureLines', DEFAULTS.captureLines, 0, 100_000),
    inlineOutputBytes: integer(config.inlineOutputBytes, 'inlineOutputBytes', DEFAULTS.inlineOutputBytes, 256, 1024 * 1024),
    toolOutputMaxBytes: integer(config.toolOutputMaxBytes, 'toolOutputMaxBytes', DEFAULTS.toolOutputMaxBytes, 256, 16 * 1024 * 1024),
    pipeSettleMs: integer(config.pipeSettleMs, 'pipeSettleMs', DEFAULTS.pipeSettleMs, 0, 5000),
    pipeRetryLimit: integer(config.pipeRetryLimit, 'pipeRetryLimit', DEFAULTS.pipeRetryLimit, 0, 100),
    outputRetryLimit: integer(config.outputRetryLimit, 'outputRetryLimit', DEFAULTS.outputRetryLimit, 0, 100),
    killGraceMs: integer(config.killGraceMs, 'killGraceMs', DEFAULTS.killGraceMs, 10, 5000),
    startingGraceMs: integer(config.startingGraceMs, 'startingGraceMs', DEFAULTS.startingGraceMs, 100, 60_000),
    notificationRetryMaxMs: integer(config.notificationRetryMaxMs, 'notificationRetryMaxMs', DEFAULTS.notificationRetryMaxMs, 1000, 600_000),
    listLimit: integer(config.listLimit, 'listLimit', DEFAULTS.listLimit, 1, 1000),
    autoAdoptRequireName: boolean(config.autoAdoptRequireName, 'autoAdoptRequireName', DEFAULTS.autoAdoptRequireName),
    deliveryMode: deliveryMode(config.deliveryMode),
  })
}
