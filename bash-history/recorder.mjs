/**
 * Recording pipeline for `bash-history`.
 *
 * Attribution observes what a command actually wrote instead of guessing from
 * its text:
 *
 * 1. `hook/sitecustomize.py` runs inside every Python the harness starts and
 *    reports the exact paths its file API touched. It is reached through
 *    `PYTHONPATH`, so no script is modified.
 * 2. A bounded `fs.watch` over the session directory and the levels below it
 *    reports files created by anything else — a shell redirect, `curl -o`, or a
 *    C extension writing outside Python's file API.
 *
 * The `tools/result` listener is a synchronous observer that only builds a small
 * object and appends it to an in-memory queue; every filesystem operation
 * happens later, on a background drain loop that yields between batches. A slow
 * or full disk therefore delays history, never the turn. Starting the watcher is
 * the only work on the command path, and it is a single `fs.watch` call.
 * @module bash-history/recorder
 */

import { mkdirSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sessionDirectoryName } from './store.mjs'
import { readTrace } from './trace.mjs'
import { startWatcher } from './watch.mjs'

/** Records handled by one drain pass before yielding to the event loop. */
const BATCH_SIZE = 32

/** Above this many tracked call starts the oldest entries are discarded. */
const MAX_TRACKED_STARTS = 4096

/** Directory holding the Python hook, added to `PYTHONPATH` while loaded. */
const HOOK_DIRECTORY = fileURLToPath(new URL('./hook/', import.meta.url))

/**
 * Wait one macrotask so the drain loop cannot starve timers or I/O callbacks.
 * @returns {Promise<void>} completion.
 */
function yieldToEventLoop() {
  return new Promise(resolveYield => setImmediate(resolveYield))
}

/**
 * Sleep without keeping the process alive.
 * @param {number} ms - delay in milliseconds.
 * @returns {Promise<void>} completion.
 */
function sleep(ms) {
  return new Promise(resolveSleep => {
    const timer = setTimeout(resolveSleep, ms)
    timer.unref?.()
  })
}

/**
 * Create the recorder for one plugin instance.
 * @param {{
 *   ctx: any,
 *   config: ReturnType<typeof import('./config.mjs').resolveConfig>,
 *   store: ReturnType<typeof import('./store.mjs').createStore>,
 * }} options - plugin context, resolved configuration, and storage.
 * @returns {{
 *   onExecute: (exec: any, next: () => Promise<any>) => Promise<any>,
 *   onResult: (exec: any, result: any) => void,
 *   shutdown: (timeoutMs: number) => Promise<void>,
 *   tracePathFor: (sessionId: string, callId: string) => string,
 *   metrics: () => { queued: number, dropped: number, failures: number },
 * }} the recorder.
 */
export function createRecorder({ ctx, config, store }) {
  const tracked = new Set(config.toolNames)
  /** Call id to start timestamp for calls that are still running. */
  const starts = new Map()
  /** Call id to the watcher and baseline of a call that is still running. */
  const watchers = new Map()
  /** Job id to the base record, watcher, and trace still being observed. */
  const jobTracks = new Map()
  /** Records waiting for a background write. */
  const pending = []
  /** The optional job registry used to learn when a background command ends. */
  let jobsService
  /** Disposer for the job-event subscription. */
  let jobUnsubscribe
  let drainPromise = null
  let closed = false
  let dropped = 0
  let failures = 0

  /**
   * Report one contained failure, rate-limited so a broken disk cannot flood
   * the log.
   * @param {unknown} error - the contained failure.
   * @returns {void}
   */
  function report(error) {
    failures++
    if (failures === 1 || failures % 100 === 0) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`bash-history: ${message}`)
    }
  }

  /**
   * Whether a job projection has reached a terminal state.
   * @param {any} job - job projection.
   * @returns {boolean} true when no further writes can arrive.
   */
  function isTerminalJob(job) {
    if (job === null || typeof job !== 'object') return false
    if (typeof job.finishedAt === 'number') return true
    return job.status !== 'running' && job.status !== 'stopping'
  }

  /**
   * Outcome fields a settled background job contributes to its final record.
   * @param {any} job - terminal job projection, when available.
   * @returns {{ e?: number, x?: number | null }} fields to merge.
   */
  function jobRecordFields(job) {
    const fields = {}
    if (job === null || typeof job !== 'object') return fields
    if (typeof job.finishedAt === 'number') fields.e = job.finishedAt
    const detail = typeof job.detail === 'string' ? job.detail : ''
    const exit = /(?:^|; )exit code: (-?\d+)/.exec(detail)
    if (exit !== null) fields.x = Number(exit[1])
    else if (job.status === 'killed' || /^(?:signal:|killed)/.test(detail)) fields.x = null
    return fields
  }

  /**
   * Stop observing one background job and append its final update record.
   *
   * The base record was written when the tool returned. The update carries the
   * final end time, the exit status when the job projection exposes one, and
   * the cumulative write attribution. `u: 1` marks it for query coalescing.
   * @param {string} jobId - job identity.
   * @param {any} [job] - terminal projection from an event or lookup.
   * @returns {void}
   */
  function finalizeJob(jobId, job) {
    const track = jobTracks.get(jobId)
    if (track === undefined) return
    jobTracks.delete(jobId)
    const baseEnd = typeof track.record.e === 'number' ? track.record.e : 0
    const end = typeof job?.finishedAt === 'number' ? job.finishedAt : Date.now()
    const update = {
      ...track.record,
      u: 1,
      e: Math.max(baseEnd, end),
      ...jobRecordFields(job),
    }
    enqueue(track.sessionId, update, track.watch, track.trace)
  }

  /**
   * Start following job events so a background command's later writes are seen.
   *
   * The jobs registry is optional; when it is absent a background record still
   * records what was observed when the tool returned, as before.
   * @param {any} jobs - the `ctx.jobs` service.
   * @returns {() => void} disposer that stops following this service.
   */
  function attachJobs(jobs) {
    if (jobs === null || jobs === undefined || typeof jobs.events?.subscribe !== 'function') {
      return () => {}
    }
    detachJobs()
    jobsService = jobs
    try {
      jobUnsubscribe = jobs.events.subscribe({ owners: 'all' }, (event) => {
        if (event?.type === 'settled' || event?.type === 'removed') {
          finalizeJob(event.job?.id, event.job)
        }
      })
    } catch (error) {
      jobsService = undefined
      report(error)
      return () => {}
    }
    return () => {
      if (jobsService === jobs) detachJobs()
    }
  }

  /**
   * Stop following job events and finalize every still-tracked background call.
   * @returns {void}
   */
  function detachJobs() {
    const service = jobsService
    for (const track of [...jobTracks.values()]) {
      let view
      try {
        view = service?.get?.(track.jobId, track.sessionId)
      } catch {
        view = undefined
      }
      finalizeJob(track.jobId, view)
    }
    if (jobUnsubscribe !== undefined) {
      try {
        jobUnsubscribe()
      } catch {
        // The registry may already be disposed.
      }
      jobUnsubscribe = undefined
    }
    jobsService = undefined
  }

  /**
   * Read the durable session id of one execution.
   * @param {any} exec - the tool execution.
   * @returns {string | undefined} the session id when the session is durable.
   */
  function sessionIdOf(exec) {
    const id = exec?.agent?.session?.header?.id
    return typeof id === 'string' && id !== '' ? id : undefined
  }

  /**
   * Name the trace file the Python hook of one call appends to.
   *
   * The hook receives this path in `DSH_TRACE_FILE`, so this function is the
   * single agreement between the hook and the reader.
   * @param {string} sessionId - durable session id.
   * @param {string} callId - tool call id, unique within the harness process.
   * @returns {string} the absolute trace file path.
   */
  function tracePathFor(sessionId, callId) {
    const safe = String(callId).replace(/[^A-Za-z0-9._-]/g, '_')
    return join(config.traceDir, sessionDirectoryName(sessionId), `${safe}.jsonl`)
  }

  /**
   * Resolve the directory the command actually ran in.
   * @param {any} exec - the tool execution.
   * @param {any} args - parsed model arguments.
   * @param {any} value - canonical result value, absent on failure.
   * @returns {string} the absolute working directory.
   */
  function workingDirectory(exec, args, value) {
    if (value !== null && typeof value === 'object' && typeof value.cwd === 'string') return value.cwd
    const session = exec.agent?.session
    let base
    const service = ctx.get('workingDirectory')
    if (service !== undefined && session !== undefined) {
      try {
        base = service.get(session)
      } catch {
        // The working-directory projection may not be initialized yet; the
        // session header still records the directory the session started in.
        base = undefined
      }
    }
    if (typeof base !== 'string') base = session?.header?.cwd
    if (typeof base !== 'string') base = process.cwd()
    const workdir = args !== null && typeof args === 'object' && typeof args.workdir === 'string' ? args.workdir : undefined
    if (workdir === undefined) return base
    return isAbsolute(workdir) ? workdir : resolve(base, workdir)
  }

  /**
   * Make the Python hook reachable and give each command its own trace file.
   *
   * `PYTHONPATH` is inherited by every child the harness spawns, so prepending
   * the hook directory makes `site` import it at interpreter startup. The
   * `DSH_TRACE_FILE` value comes from the shell environment registry, which is
   * rebuilt for every model shell call, so a Python process started outside one
   * installs no hooks.
   * @returns {void}
   */
  function installHook() {
    if (!config.pythonHook) return
    const previous = process.env.PYTHONPATH
    process.env.PYTHONPATH = previous === undefined || previous === ''
      ? HOOK_DIRECTORY
      : `${HOOK_DIRECTORY}${delimiter}${previous}`
    ctx.effect(() => () => {
      if (previous === undefined) Reflect.deleteProperty(process.env, 'PYTHONPATH')
      else process.env.PYTHONPATH = previous
    })
    const service = ctx.get('shellEnv')
    if (service === undefined) {
      ctx.logger.warn?.('bash-history: shellEnv is not loaded; Python writes will not be traced')
      return
    }
    ctx.effect(() => service.register({
      name: 'bash-history',
      variables: {
        DSH_TRACE_FILE: {
          description: 'File this command\'s Python write trace is appended to.',
        },
      },
      resolve(execution) {
        const sessionId = sessionIdOf(execution)
        if (sessionId === undefined) return {}
        const path = tracePathFor(sessionId, execution.callId)
        try {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        } catch (error) {
          report(error)
          return {}
        }
        return { DSH_TRACE_FILE: path }
      },
    }))
  }

  /**
   * Watch the session directory while one command runs.
   *
   * Runs before the command so no write is missed. The tree below the session
   * directory is walked to `watchDepth` levels within a `watchMaxDirs` budget,
   * so a redirect in the session directory and an archive in a subdirectory are
   * both reported for a bounded number of `inotify` watches.
   * @param {any} exec - the tool execution.
   * @returns {void}
   */
  function beginWatch(exec) {
    if (!config.watch) return
    try {
      const cwd = workingDirectory(exec, exec.arguments, undefined)
      const watcher = startWatcher({
        roots: [cwd],
        depth: config.watchDepth,
        maxDirs: config.watchMaxDirs,
        skipDirs: config.watchSkipDirs,
        graceMs: config.watchGraceMs,
        onError: error => report(error),
      })
      if (watcher !== undefined) watchers.set(exec.callId, { watcher, baseline: watcher.baseline })
    } catch (error) {
      report(error)
    }
  }

  /**
   * Build and queue one record for a completed shell call.
   * @param {any} exec - the tool execution.
   * @param {any} result - the final tool result.
   * @returns {void}
   */
  function capture(exec, result) {
    const args = exec.arguments
    const command = args !== null && typeof args === 'object' && typeof args.command === 'string' ? args.command : undefined
    const session = exec.agent?.session
    const sessionId = sessionIdOf(exec)
    const startedAt = starts.get(exec.callId)
    starts.delete(exec.callId)
    const watch = watchers.get(exec.callId)
    watchers.delete(exec.callId)
    if (command === undefined || command.trim() === '' || sessionId === undefined) {
      // The start listener opened a watcher before validation could reject the
      // call. Drop it even though no record can be built.
      if (watch !== undefined) void watch.watcher.stop()
      return
    }
    const endedAt = Date.now()
    const value = result.isError === true ? undefined : result.value
    const record = {
      v: 1,
      t: exec.name,
      s: startedAt ?? endedAt,
      e: endedAt,
      cwd: workingDirectory(exec, args, value),
      cmd: command,
    }
    // The event log position of this call, so a later reader can jump from a
    // command straight into the conversation that produced it. `seq` is the
    // log length at notification time, which is the index the tool result
    // event takes; parallel results in one batch share it and the reader
    // recovers the exact turn from the surrounding window.
    if (typeof session?.seq === 'number') record.q = session.seq
    if (value !== null && typeof value === 'object') {
      if (typeof value.exitCode === 'number' || value.exitCode === null) record.x = value.exitCode
      if (value.timedOut === true) record.to = 1
      if (value.aborted === true) record.ab = 1
      if (value.kind === 'background' || value.kind === 'promoted') record.bg = 1
      if (typeof value.jobId === 'string') record.job = value.jobId
      if (value.sandbox?.denied === true) record.deny = 1
    } else if (result.isError === true && typeof result.error?.info?.code === 'string') {
      record.err = result.error.info.code
    }
    const trace = config.pythonHook ? tracePathFor(sessionId, exec.callId) : undefined
    const jobId = value !== null && typeof value === 'object'
      && (value.kind === 'background' || value.kind === 'promoted')
      && typeof value.jobId === 'string'
      ? value.jobId
      : undefined
    if (jobId !== undefined && jobsService !== undefined && typeof jobsService.get === 'function') {
      // A background command keeps writing after the tool returns. Record what
      // it has written so far, keep the watcher and trace open, and append the
      // final update when the job settles.
      record.id = exec.callId
      jobTracks.set(jobId, { jobId, sessionId, record, watch, trace })
      enqueue(sessionId, record, watch, trace, { keepTrace: true, snapshotWatch: true })
      try {
        const view = jobsService.get(jobId, sessionId)
        if (isTerminalJob(view)) finalizeJob(jobId, view)
      } catch {
        // The job settled and disappeared before this observer looked it up.
        finalizeJob(jobId, undefined)
      }
      return
    }
    enqueue(sessionId, record, watch, trace)
  }

  /**
   * Append one record to the write queue, dropping the oldest under backpressure.
   * @param {string} sessionId - durable session id.
   * @param {object} record - the record to persist.
   * @param {{ watcher: { stop: () => Promise<string[]>, read: () => string[] }, baseline: Map<string, number> } | undefined} watch
   *   the watcher and its baseline while the command executed.
   * @param {string | undefined} trace - the trace file the Python hook wrote.
   * @param {{ keepTrace?: boolean, snapshotWatch?: boolean }} [options] - for a
   *   background base record, leave the trace file and watcher running for the
   *   later final update.
   * @returns {void}
   */
  function enqueue(sessionId, record, watch, trace, options = {}) {
    if (closed) return
    if (pending.length >= config.maxQueuedRecords) {
      pending.shift()
      dropped++
      if (dropped === 1 || dropped % 1000 === 0) {
        ctx.logger.warn(`bash-history: write queue full, ${dropped} record(s) dropped`)
      }
    }
    pending.push({
      sessionId,
      record,
      watch,
      trace,
      keepTrace: options.keepTrace === true,
      snapshotWatch: options.snapshotWatch === true,
    })
    kick()
  }

  /**
   * Start the drain loop unless one is already running.
   * @returns {void}
   */
  function kick() {
    if (drainPromise !== null || closed) return
    drainPromise = drain().finally(() => {
      drainPromise = null
      if (pending.length > 0 && !closed) kick()
    })
  }

  /**
   * Write queued records in bounded batches, yielding between them.
   * @returns {Promise<void>} completion once the queue is empty.
   */
  async function drain() {
    while (pending.length > 0) {
      const batch = pending.splice(0, BATCH_SIZE)
      try {
        await writeBatch(batch)
      } catch (error) {
        report(error)
      }
      await yieldToEventLoop()
    }
  }

  /**
   * Keep the observed paths that still exist, as files or directories.
   *
   * Every stored path is canonical, so the same file reached through a symlinked
   * directory is one entry: the hook reports what `getcwd` returns while the
   * watcher reports the session's spelling.
   * @param {string[]} paths - absolute paths a hook or watcher reported.
   * @param {Map<string, number> | undefined} baseline - entry times before the
   *   command ran. Omitted for the hook, whose report is exact.
   * @returns {Promise<string[]>} the usable paths, directories with a trailing `/`.
   */
  async function confirmFiles(paths, baseline) {
    const files = []
    for (const path of paths) {
      if (files.length >= config.maxTrackedFiles) break
      let canonical
      try {
        canonical = await realpath(path)
      } catch {
        // A path removed after the command is not a file the session can use.
        continue
      }
      if (files.includes(canonical) || files.includes(`${canonical}/`)) continue
      let info
      try {
        info = await stat(canonical)
      } catch {
        continue
      }
      // `FSEvents` replays events buffered before the watch, so an entry whose
      // time did not advance was written by something else.
      const before = baseline?.get(path)
      if (before !== undefined && !(info.mtimeMs > before)) continue
      if (info.isDirectory()) files.push(`${canonical}/`)
      else if (info.isFile()) files.push(canonical)
    }
    return files
  }

  /**
   * Drop a directory that a reported file inside it already covers.
   * @param {string[]} files - confirmed paths, directories with a trailing `/`.
   * @returns {string[]} the paths worth storing.
   */
  function dropCoveredDirectories(files) {
    return files.filter((file, index) => !file.endsWith('/')
      || !files.some((other, otherIndex) => otherIndex !== index && other.startsWith(file)))
  }

  /**
   * Collect what one queued record wrote.
   *
   * The hook's report comes first because it names the exact file a Python
   * write targeted, including one assembled at run time. The watcher then adds
   * anything written outside Python's file API.
   * @param {{ watch?: { watcher: { stop: () => Promise<string[]>, read: () => string[] }, baseline: Map<string, number> },
   *   trace?: string, keepTrace?: boolean, snapshotWatch?: boolean }} item - queued record.
   * @returns {Promise<string[]>} the paths to store.
   */
  async function observeFiles(item) {
    const files = []
    if (item.trace !== undefined) {
      files.push(...await confirmFiles(
        await readTrace(item.trace, config.maxTraceBytes, { keep: item.keepTrace === true }),
        undefined,
      ))
    }
    if (item.watch !== undefined) {
      const paths = item.snapshotWatch === true
        ? item.watch.watcher.read()
        : await item.watch.watcher.stop()
      files.push(...await confirmFiles(paths, item.watch.baseline))
    }
    return dropCoveredDirectories([...new Set(files)]).slice(0, config.maxTrackedFiles)
  }

  /**
   * Resolve observed outputs, then append one batch per session.
   * @param {Array<{sessionId: string, record: any, watch?: object, trace?: string}>} batch
   *   queued records.
   * @returns {Promise<void>} completion.
   */
  async function writeBatch(batch) {
    await Promise.all(batch.map(async item => {
      item.files = await observeFiles(item)
      try {
        item.record.cwd = await realpath(item.record.cwd)
      } catch {
        // A working directory that no longer exists keeps its recorded spelling.
      }
    }))
    const groups = new Map()
    for (const item of batch) {
      const group = groups.get(item.sessionId)
      if (group === undefined) groups.set(item.sessionId, [item])
      else group.push(item)
    }
    for (const [sessionId, items] of groups) {
      const records = []
      for (const item of items) {
        if (item.files.length > 0) item.record.files = item.files
        records.push(item.record)
      }
      await store.appendSession(sessionId, records)
    }
  }

  /**
   * Stop accepting records and flush what is queued, bounded by a deadline.
   * @param {number} timeoutMs - longest wait before remaining records are abandoned.
   * @returns {Promise<void>} completion.
   */
  async function shutdown(timeoutMs) {
    for (const track of [...jobTracks.values()]) {
      let view
      try {
        view = jobsService?.get?.(track.jobId, track.sessionId)
      } catch {
        view = undefined
      }
      finalizeJob(track.jobId, view)
    }
    closed = true
    for (const watch of watchers.values()) void watch.watcher.stop()
    watchers.clear()
    const inFlight = drainPromise ?? (pending.length > 0 ? drain() : undefined)
    if (inFlight === undefined) return
    if (timeoutMs <= 0) {
      await inFlight.catch(() => undefined)
      return
    }
    await Promise.race([inFlight.catch(() => undefined), sleep(timeoutMs)])
  }

  installHook()

  return {
    onExecute(exec, next) {
      if (!tracked.has(exec.name)) return next()
      starts.set(exec.callId, Date.now())
      if (starts.size > MAX_TRACKED_STARTS) {
        const overflow = starts.size - MAX_TRACKED_STARTS / 2
        let index = 0
        for (const key of starts.keys()) {
          if (index++ >= overflow) break
          starts.delete(key)
        }
      }
      beginWatch(exec)
      return next()
    },
    onResult(exec, result) {
      if (!tracked.has(exec.name)) return
      try {
        capture(exec, result)
      } catch (error) {
        report(error)
      }
    },
    shutdown,
    attachJobs,
    tracePathFor,
    metrics() {
      return { queued: pending.length, dropped, failures }
    },
  }
}
