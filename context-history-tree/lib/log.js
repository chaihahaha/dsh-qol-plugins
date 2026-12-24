/**
 * Append-only JSON-lines diagnostics for the history-tree plugin.
 *
 * The file lives under `$DSH_HOME/logs` (normally `~/.dsh/logs`) so failures
 * are still inspectable after the process or the Host has exited. Logging is
 * best-effort and synchronous: it must never break the agent loop, and a
 * short-lived process should still flush the line that explains a failure.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_LOG_BYTES = 4 * 1024 * 1024
const MAX_JSON_ERROR = 'context-history-tree log record could not be serialized'

function resolveLogDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'logs')
}

const logDir = resolveLogDir()
const logFile = path.join(logDir, 'context-history-tree.log')
let prepared = false
let writes = 0

function rotateIfNeeded() {
  try {
    const info = statSync(logFile)
    if (info.size > MAX_LOG_BYTES) renameSync(logFile, `${logFile}.1`)
  } catch {
    // A missing file is the normal first-run case.
  }
}

function prepare() {
  if (prepared) return
  try {
    mkdirSync(logDir, { recursive: true })
    rotateIfNeeded()
    prepared = true
  } catch {
    // Retry on the next write.
  }
}

function write(level, message, data) {
  prepare()
  if (writes > 0 && writes % 200 === 0) rotateIfNeeded()
  writes += 1
  const record = {
    ...(data !== null && typeof data === 'object' ? data : {}),
    time: new Date().toISOString(),
    level,
    message,
    pid: process.pid,
  }
  let line
  try {
    line = JSON.stringify(record)
  } catch {
    line = JSON.stringify({
      time: record.time,
      level,
      message,
      pid: record.pid,
      serializationError: MAX_JSON_ERROR,
    })
  }
  try {
    appendFileSync(logFile, `${line}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // Diagnostics must never break summarization or the agent loop.
  }
}

export function createFileLogger() {
  return {
    file: logFile,
    info(message, data) { write('info', message, data) },
    warn(message, data) { write('warn', message, data) },
    error(message, data) { write('error', message, data) },
  }
}
