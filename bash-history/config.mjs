/**
 * Configuration resolution for the local `bash-history` plugin.
 *
 * The Loader passes the `config` object of the plugin row straight to
 * {@link resolveConfig}; this module owns every default and rejects an invalid
 * value at load time so a misconfigured row fails loudly instead of silently
 * recording nothing.
 * @module bash-history/config
 */

import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** Field defaults, applied when the plugin row omits a field. */
export const DEFAULTS = Object.freeze({
  maxQueuedRecords: 512,
  maxTrackedFiles: 24,
  watch: true,
  watchGraceMs: 150,
  watchDepth: 3,
  watchMaxDirs: 128,
  watchSkipDirs: Object.freeze(['.git']),
  pythonHook: true,
  maxTraceBytes: 256 * 1024,
  flushTimeoutMs: 2000,
  queryMaxBytes: 8 * 1024 * 1024,
  queryMaxRecords: 20_000,
  scanMaxBytes: 256 * 1024 * 1024,
  scanMaxMs: 5000,
  queryMaxSessions: 200,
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
 * Resolve the history root. A configured path wins; a relative one resolves
 * against the harness home so the default stays one directory below it.
 * @param {unknown} configured - `root` field from the plugin row.
 * @returns {string} the absolute history root.
 */
function resolveRoot(configured) {
  if (configured === undefined) return join(resolveDshHome(), 'bash_his')
  if (typeof configured !== 'string' || configured.trim() === '') {
    throw new TypeError('bash-history: root must be a non-empty string')
  }
  const expanded = expandHome(configured.trim())
  return expanded.startsWith('/') || /^[A-Za-z]:[\\/]/.test(expanded)
    ? resolve(expanded)
    : resolve(resolveDshHome(), expanded)
}

/**
 * Resolve the directory holding the Python write traces.
 *
 * Traces are ephemeral and deleted after every read, so the default lives under
 * the operating system temporary directory and is scoped to this harness
 * process. Keeping it out of the history root also keeps it out of session
 * listings.
 * @param {unknown} configured - `traceDir` field from the plugin row.
 * @returns {string} the absolute trace directory.
 */
function resolveTraceDir(configured) {
  if (configured === undefined) return join(tmpdir(), 'dsh-bash-history', String(process.pid))
  if (typeof configured !== 'string' || configured.trim() === '') {
    throw new TypeError('bash-history: traceDir must be a non-empty string')
  }
  const expanded = expandHome(configured.trim())
  return expanded.startsWith('/') || /^[A-Za-z]:[\\/]/.test(expanded)
    ? resolve(expanded)
    : resolve(resolveDshHome(), expanded)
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
    throw new TypeError(`bash-history: ${name} must be an integer between ${min} and ${max}`)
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
  if (typeof value !== 'boolean') throw new TypeError(`bash-history: ${name} must be a boolean`)
  return value
}

/**
 * Read the recorded tool names.
 * @param {unknown} value - raw field value.
 * @returns {readonly string[]} the tool names to record.
 */
function toolNames(value) {
  if (value === undefined) return DEFAULTS.toolNames
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('bash-history: toolNames must be a non-empty array of tool names')
  }
  for (const name of value) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError('bash-history: toolNames entries must be non-empty strings')
    }
  }
  return Object.freeze([...new Set(value.map(name => name.trim()))])
}

/**
 * Read the directory names the watcher never descends into.
 * @param {unknown} value - raw field value.
 * @returns {readonly string[]} the entry names to skip.
 */
function watchSkipDirs(value) {
  if (value === undefined) return DEFAULTS.watchSkipDirs
  if (!Array.isArray(value)) {
    throw new TypeError('bash-history: watchSkipDirs must be an array of directory names')
  }
  for (const name of value) {
    if (typeof name !== 'string' || name.trim() === '' || name.includes('/')) {
      throw new TypeError('bash-history: watchSkipDirs entries must be single directory names')
    }
  }
  return Object.freeze([...new Set(value.map(name => name.trim()))])
}

/**
 * Validate one plugin row and fill every default.
 * @param {unknown} raw - `config` object supplied by the Loader.
 * @returns {Readonly<{
 *   root: string,
 *   traceDir: string,
 *   maxQueuedRecords: number,
 *   maxTrackedFiles: number,
 *   watch: boolean,
 *   watchGraceMs: number,
 *   watchDepth: number,
 *   watchMaxDirs: number,
 *   watchSkipDirs: readonly string[],
 *   pythonHook: boolean,
 *   maxTraceBytes: number,
 *   flushTimeoutMs: number,
 *   queryMaxBytes: number,
 *   queryMaxRecords: number,
 *   scanMaxBytes: number,
 *   scanMaxMs: number,
 *   queryMaxSessions: number,
 *   toolNames: readonly string[],
 *   enabled: boolean,
 * }>} the resolved configuration.
 * @throws {TypeError} when a field is invalid.
 */
export function resolveConfig(raw) {
  const config = raw ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('bash-history: config must be an object')
  }
  return Object.freeze({
    root: resolveRoot(config.root),
    traceDir: resolveTraceDir(config.traceDir),
    maxQueuedRecords: integer(config.maxQueuedRecords, 'maxQueuedRecords', DEFAULTS.maxQueuedRecords, 1, 100_000),
    maxTrackedFiles: integer(config.maxTrackedFiles, 'maxTrackedFiles', DEFAULTS.maxTrackedFiles, 0, 256),
    watch: boolean(config.watch, 'watch', DEFAULTS.watch),
    watchGraceMs: integer(config.watchGraceMs, 'watchGraceMs', DEFAULTS.watchGraceMs, 0, 5000),
    watchDepth: integer(config.watchDepth, 'watchDepth', DEFAULTS.watchDepth, 0, 8),
    watchMaxDirs: integer(config.watchMaxDirs, 'watchMaxDirs', DEFAULTS.watchMaxDirs, 1, 4096),
    watchSkipDirs: watchSkipDirs(config.watchSkipDirs),
    pythonHook: boolean(config.pythonHook, 'pythonHook', DEFAULTS.pythonHook),
    maxTraceBytes: integer(config.maxTraceBytes, 'maxTraceBytes', DEFAULTS.maxTraceBytes, 1024, 64 * 1024 * 1024),
    flushTimeoutMs: integer(config.flushTimeoutMs, 'flushTimeoutMs', DEFAULTS.flushTimeoutMs, 0, 60_000),
    queryMaxBytes: integer(config.queryMaxBytes, 'queryMaxBytes', DEFAULTS.queryMaxBytes, 64 * 1024),
    queryMaxRecords: integer(config.queryMaxRecords, 'queryMaxRecords', DEFAULTS.queryMaxRecords, 1, 1_000_000),
    scanMaxBytes: integer(config.scanMaxBytes, 'scanMaxBytes', DEFAULTS.scanMaxBytes, 1024 * 1024),
    scanMaxMs: integer(config.scanMaxMs, 'scanMaxMs', DEFAULTS.scanMaxMs, 100, 120_000),
    queryMaxSessions: integer(config.queryMaxSessions, 'queryMaxSessions', DEFAULTS.queryMaxSessions, 1, 10_000),
    toolNames: toolNames(config.toolNames),
    enabled: boolean(config.enabled, 'enabled', true),
  })
}
