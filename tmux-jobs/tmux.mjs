/**
 * Narrow tmux CLI adapter used by `tmux-jobs`.
 *
 * Every operation maps to one tmux invocation. Errors are returned as values
 * rather than thrown, because "no tmux server is running" is a normal state
 * that must not be mistaken for a failed query and must never close every
 * tracked job on a transient command failure.
 * @module tmux-jobs/tmux
 */

import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { shellQuote } from './shell.mjs'

const execFileAsync = promisify(execFile)

/** Pane fields read together in one `list-panes` call. */
const PANE_FIELDS = [
  'pid',
  'session_id',
  'session_name',
  'window_id',
  'pane_id',
  'pane_pid',
  'pane_dead',
  'pane_dead_status',
  'pane_dead_time',
  'session_created',
]

/**
 * A printable per-invocation separator.
 *
 * Older tmux versions are not the place to rely on an unusual control byte in
 * a format string. This token is ordinary printable ASCII, generated for each
 * listing so a session name cannot accidentally contain it. A listing whose
 * fields still do not split into exactly the expected count is retried with a
 * fresh token; it is never silently dropped, because a dropped pane would look
 * like a closed job.
 * @returns {string} a fresh separator.
 */
function newDelimiter() {
  return `__DSH_TJ_${randomUUID().replaceAll('-', '').slice(0, 16)}__`
}

/**
 * Build the per-pane format string with one delimiter.
 * @param {string} delimiter - separator between fields.
 * @returns {string} tmux format string.
 */
function paneFormat(delimiter) {
  return PANE_FIELDS.map(field => `#{${field}}`).join(delimiter)
}

/**
 * Parse one formatted tmux pane line.
 * @param {string} line - line produced with {@link paneFormat}.
 * @param {string} delimiter - separator used to build the format.
 * @returns {object | undefined} the pane reading, or undefined when malformed.
 */
function parsePaneLine(line, delimiter) {
  const parts = line.split(delimiter)
  if (parts.length !== PANE_FIELDS.length) return undefined
  const [
    serverPid,
    sessionId,
    sessionName,
    windowId,
    paneId,
    panePid,
    paneDead,
    paneDeadStatus,
    paneDeadTime,
    sessionCreated,
  ] = parts
  if (paneId === undefined || paneId === '' || sessionName === undefined) return undefined
  return {
    serverPid: Number.parseInt(serverPid, 10) || undefined,
    sessionId,
    sessionName,
    windowId,
    paneId,
    panePid: Number.parseInt(panePid, 10) || undefined,
    dead: paneDead === '1',
    deadStatus: paneDeadStatus === '' ? undefined : Number.parseInt(paneDeadStatus, 10),
    deadTime: paneDeadTime === '' ? undefined : Number.parseInt(paneDeadTime, 10) * 1000,
    sessionCreated: sessionCreated === '' ? undefined : Number.parseInt(sessionCreated, 10) * 1000,
  }
}

/**
 * Whether tmux reported that no server is running (or no sessions exist).
 * @param {string} text - stderr or error message.
 * @returns {boolean} whether the absence is the ordinary "server is gone" case.
 */
function isNoServer(text) {
  return /no server running|no sessions|server exited|can't find session|no current client|error connecting to .*no such file or directory|error connecting to .*connection refused/i.test(text)
}

/**
 * Create the tmux command adapter.
 * @param {{
 *   bin?: string,
 *   socket?: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number,
 * }} [options] - executable, optional test socket, environment, and per-command timeout.
 * @returns {{
 *   listPanes: () => Promise<object>,
 *   newSession: (options: object) => Promise<object>,
 *   capturePane: (paneId: string, lines: number) => Promise<string | undefined>,
 *   paneStartCommand: (paneId: string) => Promise<string | undefined>,
 *   pipePane: (paneId: string, logPath: string) => Promise<boolean>,
 *   panePipeStatus: (paneId: string) => Promise<{ ok: boolean, piped?: boolean, error?: string }>,
 *   setRemainOnExit: (target: string) => Promise<boolean>,
 *   killPane: (paneId: string) => Promise<boolean>,
 *   bin: string,
 * }} the adapter.
 */
export function createTmux({ bin = 'tmux', socket, env = process.env, timeoutMs = 8000 } = {}) {
  /**
   * Run one tmux invocation.
   * @param {string[]} args - tmux arguments after the global socket flag.
   * @param {{ maxBuffer?: number }} [options] - output bound.
   * @returns {Promise<{ ok: boolean, code?: number | string | null, stdout: string, stderr: string, enoent?: boolean, timedOut?: boolean, error?: Error }>} the outcome.
   */
  async function run(args, options = {}) {
    const argv = socket === undefined ? args : ['-L', socket, ...args]
    try {
      const result = await execFileAsync(bin, argv, {
        encoding: 'utf8',
        env,
        timeout: timeoutMs,
        maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
        windowsHide: true,
      })
      return { ok: true, code: 0, stdout: String(result.stdout), stderr: String(result.stderr) }
    } catch (error) {
      const failure = /** @type {Error & { code?: number | string, stdout?: string, stderr?: string, killed?: boolean, signal?: string }} */ (error)
      const stdout = typeof failure.stdout === 'string' ? failure.stdout : ''
      const stderr = typeof failure.stderr === 'string' ? failure.stderr : ''
      if (failure.code === 'ENOENT') {
        return { ok: false, code: 'ENOENT', stdout, stderr: failure.message, enoent: true, error: failure }
      }
      if (failure.killed === true || failure.signal !== undefined) {
        return { ok: false, code: 'TIMEOUT', stdout, stderr: stderr || failure.message, timedOut: true, error: failure }
      }
      if (typeof failure.code === 'number') {
        return { ok: false, code: failure.code, stdout, stderr, error: failure }
      }
      return { ok: false, code: failure.code ?? null, stdout, stderr: stderr || failure.message, error: failure }
    }
  }

  /**
   * Read every pane on the tmux server.
   *
   * `ok: false` means the query itself failed and the caller must not infer
   * that jobs ended. `ok: true, running: false` is the definitive "no tmux
   * server" reading.
   * @returns {Promise<object>} the pane reading.
   */
  async function listPanesOnce() {
    const delimiter = newDelimiter()
    const result = await run(['list-panes', '-a', '-F', paneFormat(delimiter)], { maxBuffer: 64 * 1024 * 1024 })
    if (!result.ok) {
      if (result.enoent === true) {
        return { ok: false, installed: false, error: 'tmux executable not found' }
      }
      if (isNoServer(result.stderr)) {
        return { ok: true, installed: true, running: false, serverPid: null, panes: [] }
      }
      return {
        ok: false,
        installed: true,
        error: (result.stderr.trim() || result.error?.message || `tmux list-panes exited ${String(result.code)}`),
      }
    }
    const panes = []
    for (const line of result.stdout.split('\n')) {
      if (line.length === 0) continue
      const pane = parsePaneLine(line, delimiter)
      if (pane === undefined) {
        return { ok: false, installed: true, parseError: true, error: 'could not parse the tmux pane listing' }
      }
      panes.push(pane)
    }
    if (panes.length === 0) {
      return { ok: true, installed: true, running: false, serverPid: null, panes: [] }
    }
    const serverPid = panes[0].serverPid ?? null
    return { ok: true, installed: true, running: true, serverPid, panes }
  }

  async function listPanes() {
    let last
    for (let attempt = 0; attempt < 2; attempt++) {
      const reading = await listPanesOnce()
      if (reading.ok || reading.parseError !== true) return reading
      last = reading
    }
    return last
  }

  /**
   * Start a detached session with `shellCommand` as its pane process.
   * @param {{ name: string, shellCommand: string, cwd?: string }} request - session name, pane command, and optional directory.
   * @returns {Promise<object>} the new pane fields, or a failure.
   */
  async function newSession({ name, shellCommand, cwd }) {
    const delimiter = newDelimiter()
    const args = ['new-session', '-d', '-P', '-F', paneFormat(delimiter), '-s', name]
    if (cwd !== undefined) args.push('-c', cwd)
    args.push(shellCommand)
    const result = await run(args, { maxBuffer: 16 * 1024 * 1024 })
    if (!result.ok) {
      const detail = result.stderr.trim() || result.error?.message || `tmux new-session exited ${String(result.code)}`
      return { ok: false, error: detail }
    }
    const line = result.stdout.split('\n').find(candidate => candidate.length > 0)
    const pane = line === undefined ? undefined : parsePaneLine(line, delimiter)
    if (pane !== undefined) return { ok: true, pane }
    // tmux created the session but its printed reading was unusable: find it.
    const listed = await listPanes()
    if (listed.ok && listed.running) {
      const found = listed.panes.find(candidate => candidate.sessionName === name)
      if (found !== undefined) return { ok: true, pane: found }
    }
    return { ok: false, error: 'tmux new-session reported success but the new pane could not be located' }
  }

  /**
   * Capture the visible scrollback tail of one pane as plain text.
   * @param {string} paneId - tmux pane id (`%N`).
   * @param {number} lines - lines before the visible top to include; 0 disables.
   * @returns {Promise<string | undefined>} the captured text, or undefined on failure.
   */
  async function capturePane(paneId, lines) {
    if (lines <= 0) return undefined
    const result = await run([
      'capture-pane', '-p', '-J',
      '-S', `-${lines}`, '-E', '-',
      '-t', paneId,
    ], { maxBuffer: 64 * 1024 * 1024 })
    return result.ok ? result.stdout : undefined
  }

  /**
   * Read the command tmux used to start one pane. Recovery matches the unique
   * runner path in this string, so a pre-existing session with the same name
   * is never mistaken for a job whose start was interrupted by a Harness crash.
   * @param {string} paneId - tmux pane id (`%N`).
   * @returns {Promise<string | undefined>} the start command, or undefined on failure.
   */
  async function paneStartCommand(paneId) {
    const result = await run(['display-message', '-p', '-t', paneId, '#{pane_start_command}'], { maxBuffer: 1024 * 1024 })
    return result.ok ? result.stdout : undefined
  }

  /**
   * Whether a pane already has a pipe process.
   *
   * `pipe-pane -o` is a toggle in practice: with an existing pipe it closes
   * that pipe. The caller must check this first and never call `pipePane` for a
   * pane that already has one.
   * @param {string} paneId - tmux pane id (`%N`).
   * @returns {Promise<{ ok: boolean, piped?: boolean, error?: string }>} the reading.
   */
  async function panePipeStatus(paneId) {
    const result = await run(['display-message', '-p', '-t', paneId, '#{pane_pipe}'])
    if (!result.ok) {
      return { ok: false, error: result.stderr.trim() || result.error?.message || 'tmux display-message failed' }
    }
    return { ok: true, piped: result.stdout.trim() === '1' }
  }

  /**
   * Start piping pane output into an append-only log.
   *
   * This intentionally does not pass `-o`: the caller has already checked that
   * the pane has no pipe. A concurrent pipe creation is a narrow race, but the
   * alternative (`-o` against an existing pipe) closes the existing pipe.
   * @param {string} paneId - tmux pane id (`%N`).
   * @param {string} logPath - absolute log file path.
   * @returns {Promise<boolean>} whether tmux accepted the pipe command.
   */
  async function pipePane(paneId, logPath) {
    const command = `cat >> ${shellQuote(logPath)}`
    const result = await run(['pipe-pane', '-t', paneId, command])
    return result.ok
  }

  /**
   * Keep a pane after its process exits so its exit status and final output stay readable.
   * @param {string} target - pane or window id.
   * @returns {Promise<boolean>} whether the option was set.
   */
  async function setRemainOnExit(target) {
    const result = await run(['set-option', '-w', '-t', target, 'remain-on-exit', 'on'])
    return result.ok
  }

  /**
   * Remove one pane. Killing the only pane of its session closes that session too.
   * @param {string} paneId - tmux pane id (`%N`).
   * @returns {Promise<boolean>} whether the removal was accepted.
   */
  async function killPane(paneId) {
    const result = await run(['kill-pane', '-t', paneId])
    return result.ok
  }

  return { listPanes, newSession, capturePane, paneStartCommand, pipePane, panePipeStatus, setRemainOnExit, killPane, bin }
}
