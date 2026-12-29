/**
 * Durable watcher and lifecycle owner for `tmux-jobs`.
 *
 * Jobs are keyed by tmux pane id within one tmux server. The watcher polls that
 * server, marks a pane dead or gone, captures the final output, persists the
 * outcome, and wakes the owning Session through {@link createDelivery}. The
 * same loop is replayed after a Harness restart, so a pane that finished while
 * the Harness was gone still produces its notice.
 * @module tmux-jobs/tracker
 */

import { randomUUID } from 'node:crypto'
import { normalizeTerminal, shellQuote, stripPaneDeadBanner, tailBytes, trimBlankEdges } from './shell.mjs'
import { renderNotification } from './notice.mjs'
import { isJobId } from './store.mjs'

/** Session id accepted for a job owner. */
function ownerId(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Generate one collision-resistant job id.
 * @returns {string} a filename-safe id.
 */
function newJobId() {
  return `tmx-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
}

/**
 * Wait for an active operation (kill grace or pipe flush).
 * @param {number} milliseconds - delay.
 * @returns {Promise<void>} completion.
 */
function sleep(milliseconds) {
  return new Promise(resolve => {
    setTimeout(resolve, milliseconds)
  })
}

/**
 * Key one pane within one tmux server. Pane ids restart when the server does.
 * @param {number | undefined | null} serverPid - tmux server process id.
 * @param {string} paneId - pane id.
 * @returns {string} the lookup key.
 */
function paneKey(serverPid, paneId) {
  return `${serverPid ?? ''}\u0000${paneId}`
}

/**
 * Whether a command string mentions a tmux session, window, or pane id as a
 * standalone token rather than as a substring of another word.
 * @param {string} command - shell command text.
 * @param {string} token - session name, session id, or window id.
 * @returns {boolean} whether the token is mentioned.
 */
function mentionsToken(command, token) {
  if (typeof command !== 'string' || typeof token !== 'string' || token === '') return false
  let index = command.indexOf(token)
  while (index !== -1) {
    const before = index === 0 ? '' : command[index - 1]
    const after = command[index + token.length] ?? ''
    if (!/[A-Za-z0-9._-]/.test(before) && !/[A-Za-z0-9._-]/.test(after)) return true
    index = command.indexOf(token, index + 1)
  }
  return false
}

/**
 * Whether a process group still has a live member.
 * @param {number | undefined} pid - group leader pid (tmux pane pid).
 * @returns {boolean} whether the group (or the leader pid) is live.
 */
function processGroupAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (error?.code !== 'ESRCH') return true
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
}

/**
 * Send a signal to a pane's process group, falling back to the leader pid.
 * @param {number | undefined} pid - group leader pid.
 * @param {NodeJS.Signals} signal - signal to send.
 * @returns {boolean} whether the signal was delivered to at least one target.
 */
function signalProcessGroup(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if (error?.code !== 'ESRCH') return false
    try {
      process.kill(pid, signal)
      return true
    } catch {
      return false
    }
  }
}

/**
 * Create the job tracker.
 * @param {{
 *   ctx: any,
 *   config: ReturnType<typeof import('./config.mjs').resolveConfig>,
 *   store: ReturnType<typeof import('./store.mjs').createStore>,
 *   tmux: ReturnType<typeof import('./tmux.mjs').createTmux>,
 *   delivery: ReturnType<typeof import('./delivery.mjs').createDelivery>,
 * }} options - plugin context, resolved configuration, and collaborators.
 * @returns {object} the tracker.
 */
export function createTracker({ ctx, config, store, tmux, delivery }) {
  const records = new Map()
  const byPane = new Map()
  const busy = new Set()
  const notifying = new Set()
  const warned = new Map()
  let timer = null
  let timerDue = 0
  let ticking = false
  let stopped = false
  let readyPromise

  /**
   * Log one warning without letting logging failure affect tracking.
   * @param {string} message - message body.
   */
  function warn(message) {
    try {
      ctx.logger?.warn?.(`tmux-jobs: ${message}`)
    } catch {
      // A logger failure must not break the watcher.
    }
  }

  /**
   * Log the same condition at most once per minute per key.
   * @param {string} key - condition key.
   * @param {string} message - message body.
   */
  function warnThrottled(key, message) {
    const now = Date.now()
    const previous = warned.get(key) ?? 0
    if (now - previous < 60_000) return
    warned.set(key, now)
    warn(message)
  }

  /** @param {unknown} error @returns {string} a printable message. */
  function errorText(error) {
    return error instanceof Error ? error.message : String(error)
  }

  /**
   * Optional `bashHistory` service provided by the bash-history plugin.
   * @returns {any} the service, or undefined when that plugin is not loaded.
   */
  function historyService() {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('bashHistory') : undefined
      return service !== null && typeof service === 'object' ? service : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Call one optional history service method, never letting it break tracking.
   * @param {string} method - method name.
   * @param {...any} args - method arguments.
   * @returns {Promise<any>} the method result, or undefined.
   */
  async function historyCall(method, ...args) {
    const service = historyService()
    const call = service?.[method]
    if (typeof call !== 'function') return undefined
    try {
      return await call.apply(service, args)
    } catch (error) {
      warnThrottled(`history:${method}`, `bash-history ${method} failed: ${errorText(error)}`)
      return undefined
    }
  }

  /**
   * Resume file attribution for a job that was running before a restart.
   *
   * The persisted trace path keeps a running Python process's open trace file
   * readable and appendable even though the new Harness process has a new
   * default trace directory. A watcher starts from the current directory state.
   * @param {object} record - persisted tmux job record.
   * @returns {Promise<void>} completion.
   */
  async function resumeHistory(record) {
    if (record === null || typeof record !== 'object') return
    const jobId = typeof record.id === 'string' && record.id !== '' ? record.id : undefined
    const sessionId = typeof record.ownerSessionId === 'string' && record.ownerSessionId !== ''
      ? record.ownerSessionId
      : undefined
    if (jobId === undefined || sessionId === undefined) return
    const tracePath = typeof record.historyTracePath === 'string' && record.historyTracePath !== ''
      ? record.historyTracePath
      : undefined
    const historyId = typeof record.historyId === 'string' && record.historyId !== ''
      ? record.historyId
      : undefined
    const begun = await historyCall('beginTmuxJob', {
      jobId,
      sessionId,
      callId: historyId,
      toolName: typeof record.historyToolName === 'string' && record.historyToolName !== ''
        ? record.historyToolName
        : 'tmux_jobs',
      command: typeof record.command === 'string' ? record.command : '',
      cwd: typeof record.cwd === 'string' && record.cwd !== '' ? record.cwd : process.cwd(),
      startedAt: typeof record.historyStartedAt === 'number'
        ? record.historyStartedAt
        : typeof record.startedAt === 'number'
          ? record.startedAt
          : typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
      ownerSeq: typeof record.ownerSeq === 'number' ? record.ownerSeq : undefined,
      trace: true,
      tracePath,
      resume: true,
      writeBase: false,
    })
    if (begun !== null && typeof begun === 'object'
      && typeof begun.tracePath === 'string' && begun.tracePath !== ''
      && record.historyTracePath !== begun.tracePath) {
      record.historyTracePath = begun.tracePath
      try {
        await store.put(record)
      } catch (error) {
        warnThrottled(`history-persist:${record.id}`,
          `could not persist the history trace path for job ${record.id}: ${errorText(error)}`)
      }
    }
  }

  /**
   * Index one record's pane for duplicate suppression.
   * @param {object} record - job record.
   */
  function indexPane(record) {
    if (record?.tmux?.paneId !== undefined && record.tmux.paneId !== null) {
      byPane.set(paneKey(record.tmux.serverPid, record.tmux.paneId), record.id)
    }
  }

  /**
   * Persist a record after updating the in-memory map.
   * @param {object} record - complete job record.
   * @returns {Promise<void>} completion.
   */
  async function persist(record) {
    records.set(record.id, record)
    await store.put(record)
  }

  /**
   * Whether a finished record still needs delivery attempts.
   * @param {object} record - job record.
   * @returns {boolean} whether a notice is pending.
   */
  function needsNotification(record) {
    const notification = record.notification
    if (record.state !== 'finished' || notification === undefined || notification === null) return false
    if (notification.suppressed === true) return false
    if (typeof notification.deliveredAt === 'string') return false
    if (typeof notification.undeliverableAt === 'string') return false
    return true
  }

  /**
   * Schedule the next watcher pass, keeping the earliest already-armed one.
   * @param {number} delay - milliseconds from now.
   */
  function ensureTick(delay) {
    if (stopped) return
    const at = Date.now() + Math.max(0, delay)
    if (timer !== null && timerDue <= at) return
    if (timer !== null) clearTimeout(timer)
    timerDue = at
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, Math.max(0, at - Date.now()))
    timer.unref?.()
  }

  /**
   * Arm a pass for running jobs or pending notices, then stop when idle.
   */
  function scheduleNext() {
    if (stopped) return
    const now = Date.now()
    let delay = Number.POSITIVE_INFINITY
    for (const record of records.values()) {
      if (record.state === 'running' || record.state === 'starting') {
        delay = Math.min(delay, config.pollIntervalMs)
        continue
      }
      if (!needsNotification(record)) continue
      if (notifying.has(record.id)) {
        delay = Math.min(delay, config.pollIntervalMs)
        continue
      }
      const at = typeof record.notification?.nextAttemptAt === 'number'
        ? record.notification.nextAttemptAt
        : 0
      delay = Math.min(delay, Math.max(0, at - now))
    }
    if (delay !== Number.POSITIVE_INFINITY) ensureTick(delay)
  }

  /**
   * Load persisted jobs and begin watching. Repeated calls share one load.
   * @returns {Promise<void>} completion once state is loaded.
   */
  function start() {
    if (readyPromise !== undefined) return readyPromise
    readyPromise = (async () => {
      try {
        await store.init()
        const { records: loaded, errors } = await store.load()
        for (const problem of errors) warn(`ignored a stored record: ${problem}`)
        for (const record of loaded) {
          if (record.state !== 'running' && record.state !== 'starting' && record.state !== 'finished') {
            warn(`ignored record ${String(record.id)} with state ${JSON.stringify(record.state)}`)
            continue
          }
          if (!isJobId(record.id)) continue
          records.set(record.id, record)
          indexPane(record)
        }
        for (const record of records.values()) {
          if (record.state === 'running') await resumeHistory(record)
        }
      } catch (error) {
        warn(`could not initialize storage: ${errorText(error)}`)
      }
      ensureTick(0)
    })()
    return readyPromise
  }

  /**
   * Current pane reading for one record, when the server is still the same one.
   * @param {object} record - job record.
   * @returns {Promise<object | undefined>} the pane reading.
   */
  async function currentPane(record) {
    const listing = await tmux.listPanes()
    if (!listing.ok || listing.installed !== true || listing.running !== true) return undefined
    const expected = record.tmux?.serverPid
    if (typeof expected === 'number' && typeof listing.serverPid === 'number' && expected !== listing.serverPid) return undefined
    return listing.panes.find(pane => pane.paneId === record.tmux?.paneId)
  }

  /**
   * Whether an auto-adopted track still needs a live pipe attempt.
   * @param {object} record - job record.
   * @returns {boolean} whether preparation should run again.
   */
  function needsPreparation(record) {
    if (record.output?.mode === 'tee') return false
    return record.output?.pipeStarted !== true
      && record.output?.pipeSkipped !== true
      && record.output?.pipeExhausted !== true
  }

  /**
   * Keep an adopted pane after death, seed its scrollback, and start capturing
   * the live stream. Every step is idempotent so a restart can retry it.
   * @param {object} record - running job record.
   * @param {object} pane - current pane reading.
   * @returns {Promise<void>} completion.
   */
  async function prepareRecord(record, pane) {
    if (stopped || record.state !== 'running' || busy.has(record.id)) return
    busy.add(record.id)
    try {
      if (record.output?.mode === 'tee') {
        record.preparedAt = Date.now()
        await persist(record)
        return
      }
      if (pane.dead === true) return
      if (record.cleanupPane === true) {
        await tmux.setRemainOnExit(record.tmux.windowId ?? record.tmux.paneId)
      }
      if (record.output?.seeded !== true) {
        const captured = await tmux.capturePane(record.tmux.paneId, config.captureLines)
        if (captured !== undefined && captured !== '') {
          await store.seedLog(record.id, captured)
        }
        record.output = { ...record.output, seeded: true }
      }
      if (record.output?.pipeStarted !== true
        && record.output?.pipeSkipped !== true
        && record.output?.pipeExhausted !== true) {
        const logPath = record.output?.logPath ?? store.paths(record.id).log
        const status = await tmux.panePipeStatus(record.tmux.paneId)
        if (status.ok !== true) {
          const attempts = (record.output?.pipeAttempts ?? 0) + 1
          record.output = { ...record.output, logPath, pipeAttempts: attempts, pipeLastError: status.error }
          if (attempts > config.pipeRetryLimit) {
            record.output = { ...record.output, pipeExhausted: true }
            record.preparedAt = Date.now()
          }
          await persist(record)
          warnThrottled(`pipe-status:${record.id}`, `could not inspect the live pipe state for job ${record.id}: ${status.error}`)
          return
        }
        if (status.piped === true) {
          record.output = {
            ...record.output,
            logPath,
            pipeSkipped: true,
            pipeLastError: 'the pane already has a pipe',
          }
          record.preparedAt = Date.now()
          await persist(record)
          warnThrottled(`pipe-existing:${record.id}`, `job ${record.id} shares a pane that already has a pipe; using final pane capture instead`)
          return
        }
        let started = await tmux.pipePane(record.tmux.paneId, logPath)
        if (started) {
          const after = await tmux.panePipeStatus(record.tmux.paneId)
          if (after.ok === true) started = after.piped === true
        }
        if (started) {
          record.output = { ...record.output, pipeStarted: true, pipeAttempts: 0, logPath }
          delete record.output.pipeLastError
        } else {
          const attempts = (record.output?.pipeAttempts ?? 0) + 1
          record.output = { ...record.output, pipeAttempts: attempts, pipeLastError: 'tmux pipe-pane failed', logPath }
          if (attempts > config.pipeRetryLimit) {
            record.output = { ...record.output, pipeExhausted: true }
            record.preparedAt = Date.now()
            warnThrottled(`pipe-exhausted:${record.id}`, `live pipe capture for job ${record.id} failed ${attempts} times; using final pane capture instead`)
          } else {
            warnThrottled(`pipe-retry:${record.id}`, `live pipe capture for job ${record.id} failed (attempt ${attempts}); retrying`)
          }
          await persist(record)
          return
        }
      }
      record.preparedAt = Date.now()
      await persist(record)
    } catch (error) {
      warnThrottled(`prepare:${record.id}`, `could not attach output capture for job ${record.id}: ${errorText(error)}`)
    } finally {
      busy.delete(record.id)
      ensureTick(0)
    }
  }

  /**
   * Whether a tracked pane is still alive.
   * @param {object} record - job record.
   * @returns {Promise<boolean | undefined>} true alive, false gone/dead, undefined when tmux could not be queried.
   */
  async function paneAliveStatus(record) {
    const listing = await tmux.listPanes()
    if (!listing.ok || listing.installed !== true) return undefined
    if (listing.running !== true) return false
    const expected = record.tmux?.serverPid
    if (typeof expected === 'number' && typeof listing.serverPid === 'number' && expected !== listing.serverPid) return false
    const pane = listing.panes.find(candidate => candidate.paneId === record.tmux?.paneId)
    if (pane === undefined) return false
    return pane.dead !== true
  }

  /**
   * Capture a job's final output from its log and, when necessary, its pane.
   *
   * A live pipe is trusted only after it started. When it never started, the
   * seeded log is an early snapshot, so the final pane capture is authoritative
   * even when the seed is non-empty. A capture failure then retries instead of
   * silently settling with the snapshot.
   * @param {object} record - job record.
   * @param {{ pane?: object }} outcome - terminal outcome.
   * @returns {Promise<{ ok: boolean, output: string, truncated: boolean, source: string, pipeUnavailable: boolean, error?: string }>} collected output.
   */
  async function collectOutput(record, outcome) {
    let raw = ''
    let logTruncated = false
    let readError
    try {
      const read = await store.readLogTail(record.id, Math.max(config.inlineOutputBytes * 4, 32_768))
      raw = read.text
      logTruncated = read.truncated
    } catch (error) {
      readError = error
    }
    const tee = record.output?.mode === 'tee'
    const pipeTrusted = !tee && record.output?.pipeStarted === true
    const pipeUnavailable = !tee && record.output?.pipeStarted !== true
    let output = normalizeTerminal(raw)
    let source = output.trim() === '' ? 'empty' : 'log'
    let captureError
    const needsCapture = readError !== undefined
      || (!pipeTrusted && (tee ? output.trim() === '' : true))
    if (needsCapture) {
      const pane = outcome.pane ?? await currentPane(record)
      if (pane !== undefined) {
        const captured = await tmux.capturePane(record.tmux.paneId, config.captureLines)
        if (captured !== undefined) {
          const normalized = normalizeTerminal(stripPaneDeadBanner(captured))
          if (normalized.trim() !== '') {
            output = normalized
            source = 'capture'
            logTruncated = false
          }
        } else {
          captureError = 'tmux capture-pane did not return a reading'
        }
      }
    }
    if (readError !== undefined && output.trim() === '') {
      return {
        ok: false,
        output: '',
        truncated: logTruncated,
        source,
        pipeUnavailable,
        error: `could not read the output log: ${errorText(readError)}`,
      }
    }
    if (captureError !== undefined && (output.trim() === '' || (!pipeTrusted && !tee))) {
      return {
        ok: false,
        output,
        truncated: logTruncated,
        source,
        pipeUnavailable,
        error: captureError,
      }
    }
    return { ok: true, output, truncated: logTruncated, source, pipeUnavailable }
  }

  /**
   * Reconcile a job whose start was persisted before its tmux session became
   * a running record. This closes the crash window between creating the tmux
   * session and persisting its pane identity.
   * @param {object} record - record in state `starting`.
   * @param {object} listing - current pane listing.
   * @returns {Promise<void>} completion.
   */
  async function recoverStarting(record, listing) {
    if (stopped || record.state !== 'starting' || busy.has(record.id)) return
    busy.add(record.id)
    try {
      if (listing?.ok !== true || listing.installed !== true) return
      let matched
      if (listing.running === true) {
        for (const pane of listing.panes) {
          const start = await tmux.paneStartCommand(pane.paneId)
          if (start === undefined) return
          const marker = typeof record.runnerPath === 'string' && record.runnerPath !== ''
            ? start.includes(record.runnerPath)
            : false
          if (marker || start.includes(record.id)) {
            matched = pane
            break
          }
        }
      }
      if (matched !== undefined) {
        record.tmux = {
          ...record.tmux,
          serverPid: listing.serverPid,
          sessionId: matched.sessionId,
          sessionName: matched.sessionName,
          windowId: matched.windowId,
          paneId: matched.paneId,
          panePid: matched.panePid,
          sessionCreated: matched.sessionCreated,
        }
        record.state = 'running'
        record.preparedAt = Date.now()
        record.cleanupPane = true
        await persist(record)
        indexPane(record)
        await resumeHistory(record)
        return
      }

      let started = false
      let status
      try {
        started = await store.hasStarted(record.id)
        status = await store.readStatus(record.id)
      } catch (error) {
        warnThrottled(`recover-read:${record.id}`, `could not inspect starting job ${record.id}: ${errorText(error)}`)
        return
      }
      const now = Date.now()
      const graceExpired = now - (typeof record.createdAt === 'number' ? record.createdAt : 0) >= config.startingGraceMs
      if (status === undefined && !graceExpired) return
      record.cleanupPane = false
      if (status !== undefined) {
        await resumeHistory(record)
        await finishRecord(record, { kind: 'exited', exitCode: status, reason: 'recovered after a Harness restart' }, { ignoreBusy: true })
      } else if (started) {
        await resumeHistory(record)
        await finishRecord(record, { kind: 'session-closed', reason: 'the tmux session ended before tracking attached' }, { ignoreBusy: true })
      } else {
        await finishRecord(record, { kind: 'start-failed', reason: 'the tmux session was not found after the Harness restarted' }, { ignoreBusy: true })
      }
    } catch (error) {
      warnThrottled(`recover:${record.id}`, `could not recover starting job ${record.id}: ${errorText(error)}`)
    } finally {
      busy.delete(record.id)
      ensureTick(0)
    }
  }

  /**
   * Record one job's terminal outcome, persist its output, then clean its pane.
   * @param {object} record - running or recovered job record.
   * @param {{ kind: string, exitCode?: number, reason?: string, pane?: object, suppressNotification?: boolean, forceFinalize?: boolean }} outcome - terminal outcome.
   * @param {{ ignoreBusy?: boolean }} [options] - caller already holds the per-job busy claim.
   * @returns {Promise<void>} completion.
   */
  async function finishRecord(record, outcome, options = {}) {
    const ownsBusy = options.ignoreBusy !== true
    if (stopped || record.state === 'finished') return
    if (ownsBusy) {
      if (busy.has(record.id)) return
      busy.add(record.id)
    }
    try {
      let exitCode = outcome.exitCode
      if (exitCode === undefined && record.output?.mode === 'tee') {
        try {
          exitCode = await store.readStatus(record.id)
        } catch {
          exitCode = undefined
        }
      }
      if (exitCode === undefined && typeof outcome.pane?.deadStatus === 'number') {
        exitCode = outcome.pane.deadStatus
      }

      if (outcome.kind === 'exited' && record.output?.pipeStarted === true && config.pipeSettleMs > 0) {
        await sleep(config.pipeSettleMs)
      }

      const now = Date.now()
      const collection = await collectOutput(record, outcome)
      let attempts = record.outputRetry?.attempts ?? 0
      if (!collection.ok) {
        attempts += 1
        if (outcome.forceFinalize !== true && attempts <= config.outputRetryLimit) {
          record.outputRetry = { attempts, lastError: collection.error, updatedAt: now }
          try {
            await persist(record)
          } catch (error) {
            warnThrottled(`capture-persist:${record.id}`, `could not persist output retry for job ${record.id}: ${errorText(error)}`)
          }
          warnThrottled(`capture:${record.id}`, `output capture for job ${record.id} failed (attempt ${attempts}): ${collection.error}; retrying`)
          return
        }
      } else {
        delete record.outputRetry
      }
      const captureFailed = !collection.ok

      const bounded = tailBytes(trimBlankEdges(collection.output ?? ''), config.inlineOutputBytes)
      const logPath = record.output?.logPath ?? store.paths(record.id).log
      if (collection.source === 'capture'
        && (record.output?.mode === 'tee' || record.output?.pipeStarted !== true)) {
        try {
          // A final pane capture supersedes the early seed when no live pipe
          // exists, so the durable log reflects what the notice reports.
          await store.writeLog(record.id, collection.output)
        } catch (error) {
          warnThrottled(`log-write:${record.id}`, `could not store the final capture of job ${record.id}: ${errorText(error)}`)
        }
      }
      const result = {
        outputTail: bounded.text,
        truncated: bounded.truncated || collection.truncated === true,
        logPath,
        capturedAt: now,
        ...(collection.pipeUnavailable === true && !captureFailed ? { livePipeUnavailable: true } : {}),
        ...(captureFailed ? {
          captureFailed: true,
          captureAttempts: attempts,
          ...(collection.error === undefined ? {} : { captureError: collection.error }),
        } : {}),
      }

      const previous = record.notification
      record.state = 'finished'
      record.finishedAt = now
      record.finish = {
        kind: outcome.kind,
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      }
      record.result = result
      if (captureFailed) record.cleanupPane = false
      delete record.outputRetry
      const notification = previous !== undefined && previous !== null
        ? { ...previous }
        : { id: randomUUID(), createdAt: now }
      if (typeof notification.id !== 'string' || notification.id === '') notification.id = randomUUID()
      const rendered = renderNotification(record, result)
      notification.text = rendered.text
      notification.summary = rendered.summary
      if (outcome.suppressNotification === true) notification.suppressed = true
      record.notification = notification

      await persist(record)

      const historyOutcome = { endedAt: record.finishedAt }
      if (typeof record.finish?.exitCode === 'number') historyOutcome.exitCode = record.finish.exitCode
      else if (record.finish?.kind === 'killed') historyOutcome.exitCode = null
      await historyCall('endTmuxJob', record.id, historyOutcome)

      if (record.cleanupPane === true) {
        try {
          await tmux.killPane(record.tmux.paneId)
        } catch {
          // A pane that is already gone needs no cleanup.
        }
      }

      if (!notification.suppressed) void maybeNotify(record)
    } catch (error) {
      warnThrottled(`finish:${record.id}`, `could not finish job ${record.id}: ${errorText(error)}`)
    } finally {
      if (ownsBusy) busy.delete(record.id)
      ensureTick(0)
    }
  }

  /**
   * Attempt one pending notice with per-job exponential backoff.
   * @param {object} record - finished job record.
   * @returns {Promise<void>} completion.
   */
  async function maybeNotify(record) {
    if (stopped || !needsNotification(record) || notifying.has(record.id)) return
    const notification = record.notification
    const now = Date.now()
    if (typeof notification.nextAttemptAt === 'number' && now < notification.nextAttemptAt) return
    notifying.add(record.id)
    try {
      const outcome = await delivery.attempt(record, async (changed) => {
        await store.put(changed)
      })
      if (outcome.status === 'delivered') {
        notification.deliveredAt = new Date().toISOString()
        delete notification.nextAttemptAt
        delete notification.lastError
        try {
          await store.put(record)
        } catch (error) {
          warnThrottled(`delivered:${record.id}`, `could not persist delivered notice for job ${record.id}: ${errorText(error)}`)
        }
      } else if (outcome.status === 'permanent') {
        notification.undeliverableAt = new Date().toISOString()
        notification.lastError = outcome.error
        warn(`notice for job ${record.id} cannot be delivered: ${outcome.error}`)
        try {
          await store.put(record)
        } catch (error) {
          warnThrottled(`undeliverable:${record.id}`, `could not persist undeliverable notice for job ${record.id}: ${errorText(error)}`)
        }
      } else if (outcome.status === 'retry') {
        notification.attempts = (notification.attempts ?? 0) + 1
        notification.lastError = outcome.error
        const delay = Math.min(config.notificationRetryMaxMs, 1000 * 2 ** Math.min(notification.attempts - 1, 10))
        notification.nextAttemptAt = Date.now() + delay
        warnThrottled(`retry:${record.id}`, `could not deliver job ${record.id} yet: ${outcome.error}; retrying`)
        try {
          await store.put(record)
        } catch (error) {
          warnThrottled(`retry-persist:${record.id}`, `could not persist retry state for job ${record.id}: ${errorText(error)}`)
        }
      }
    } catch (error) {
      notification.attempts = (notification.attempts ?? 0) + 1
      notification.lastError = errorText(error)
      const delay = Math.min(config.notificationRetryMaxMs, 1000 * 2 ** Math.min(notification.attempts - 1, 10))
      notification.nextAttemptAt = Date.now() + delay
      warnThrottled(`notify:${record.id}`, `could not deliver job ${record.id}: ${errorText(error)}`)
      try {
        await store.put(record)
      } catch {
        // The record stays pending in memory and is retried next pass.
      }
    } finally {
      notifying.delete(record.id)
      scheduleNext()
    }
  }

  /**
   * One watcher pass: prepare live panes, settle dead or gone ones, retry notices.
   * @returns {Promise<void>} completion.
   */
  async function tick() {
    if (stopped || ticking) return
    ticking = true
    try {
      const active = [...records.values()].filter(record => record.state === 'running' || record.state === 'starting')
      if (active.length > 0) {
        const listing = await tmux.listPanes()
        if (!listing.ok) {
          warnThrottled('list', `tmux pane query failed: ${listing.error}`)
        } else if (listing.installed !== true) {
          warnThrottled('installed', 'tmux executable is unavailable while jobs are active')
        } else {
          const running = active.filter(record => record.state === 'running')
          const starting = active.filter(record => record.state === 'starting')
          if (listing.running !== true) {
            for (const record of running) {
              if (busy.has(record.id)) continue
              await finishRecord(record, { kind: 'session-closed', reason: 'the tmux server is no longer running' })
            }
            for (const record of starting) {
              if (busy.has(record.id)) continue
              await recoverStarting(record, listing)
            }
          } else {
            const panes = new Map(listing.panes.map(pane => [pane.paneId, pane]))
            for (const record of running) {
              if (busy.has(record.id)) continue
              const expected = record.tmux?.serverPid
              if (typeof expected === 'number' && typeof listing.serverPid === 'number' && expected !== listing.serverPid) {
                await finishRecord(record, { kind: 'session-closed', reason: 'the tmux server restarted' })
                continue
              }
              const pane = panes.get(record.tmux?.paneId)
              if (pane === undefined) {
                await finishRecord(record, { kind: 'session-closed', reason: 'the pane is gone' })
                continue
              }
              if (pane.dead === true) {
                await finishRecord(record, { kind: 'exited', exitCode: pane.deadStatus, pane })
                continue
              }
              if (record.preparedAt === undefined || record.preparedAt === null || needsPreparation(record)) {
                await prepareRecord(record, pane)
              }
            }
            for (const record of starting) {
              if (busy.has(record.id)) continue
              await recoverStarting(record, listing)
            }
          }
        }
      }
      for (const record of [...records.values()]) {
        if (needsNotification(record)) void maybeNotify(record)
      }
    } catch (error) {
      warnThrottled('tick', `watch loop failed: ${errorText(error)}`)
    } finally {
      ticking = false
      scheduleNext()
    }
  }

  /**
   * Adopt every pane newly created during one shell tool call.
   * @param {{
   *   ownerSessionId: string, ownerOrigin?: string, fallbackSessionId?: string,
   *   ownerSeq?: number, command: string, description?: string, cwd?: string,
   *   startedAt?: number, endedAt?: number,
   * }} info - attribution of the shell call.
   * @param {object} before - pane listing before the command.
   * @param {object} after - pane listing after the command.
   * @returns {Promise<void>} completion.
   */
  async function adoptShellCallInner(info, before, after) {
    if (after?.ok !== true || after.installed !== true || after.running !== true) return
    if (before?.ok !== true || before.installed !== true) return
    if (typeof after.serverPid !== 'number') return
    const freshServer = before.running !== true || before.serverPid !== after.serverPid
    const known = new Set(before.running === true ? before.panes.map(pane => pane.paneId) : [])
    const beforeSessions = new Set(before.running === true ? before.panes.map(pane => pane.sessionId) : [])
    const candidates = freshServer
      ? after.panes
      : after.panes.filter(pane => !known.has(pane.paneId))
    for (const pane of candidates) {
      const key = paneKey(after.serverPid, pane.paneId)
      if (byPane.has(key)) continue
      if (config.autoAdoptRequireName) {
        // Attribute only a pane the command names or targets. A pane the user
        // or another Session created concurrently is not mentioned and stays
        // untracked. This is a heuristic, not a security boundary.
        const mentioned = mentionsToken(info.command, pane.sessionName)
          || mentionsToken(info.command, pane.sessionId)
          || mentionsToken(info.command, pane.windowId)
        if (!mentioned) continue
        if (!beforeSessions.has(pane.sessionId) && typeof pane.sessionCreated === 'number' && typeof info.startedAt === 'number') {
          const tolerance = 2000
          if (pane.sessionCreated < info.startedAt - tolerance) continue
          if (typeof info.endedAt === 'number' && pane.sessionCreated > info.endedAt + tolerance) continue
        }
      }
      const id = newJobId()
      const now = Date.now()
      const historyId = typeof info.callId === 'string' && info.callId !== ''
        ? info.callId
        : undefined
      const historyToolName = typeof info.toolName === 'string' && info.toolName !== ''
        ? info.toolName
        : undefined
      const historyStartedAt = typeof info.startedAt === 'number' ? info.startedAt : undefined
      const record = {
        v: 1,
        id,
        kind: 'auto',
        ownerSessionId: info.ownerSessionId,
        ownerOrigin: info.ownerOrigin,
        fallbackSessionId: info.fallbackSessionId,
        ownerSeq: info.ownerSeq,
        ...(historyId === undefined ? {} : { historyId }),
        ...(historyToolName === undefined ? {} : { historyToolName }),
        ...(historyStartedAt === undefined ? {} : { historyStartedAt }),
        command: info.command,
        description: typeof info.description === 'string' ? info.description : '',
        cwd: info.cwd,
        tmux: {
          serverPid: after.serverPid,
          sessionId: pane.sessionId,
          sessionName: pane.sessionName,
          windowId: pane.windowId,
          paneId: pane.paneId,
          panePid: pane.panePid,
          sessionCreated: pane.sessionCreated,
        },
        createdAt: now,
        startedAt: now,
        state: 'running',
        cleanupPane: pane.dead !== true,
        output: {
          mode: 'pipe',
          logPath: store.paths(id).log,
          seeded: false,
          pipeStarted: false,
        },
      }
      // Protect the pane before persisting: a process that exits while the
      // record is being written must keep its exit status available.
      if (record.cleanupPane) {
        try {
          await tmux.setRemainOnExit(record.tmux.windowId ?? record.tmux.paneId)
        } catch {
          // The next pass can retry; a missing pane is handled then.
        }
      }
      try {
        await persist(record)
        indexPane(record)
      } catch (error) {
        warnThrottled(`adopt:${id}`, `could not persist adopted job ${id}: ${errorText(error)}`)
        continue
      }
      await historyCall('beginTmuxJob', {
        jobId: id,
        sessionId: info.ownerSessionId,
        callId: historyId,
        toolName: historyToolName ?? 'bash',
        command: info.command,
        cwd: typeof info.cwd === 'string' && info.cwd !== '' ? info.cwd : process.cwd(),
        startedAt: historyStartedAt ?? record.startedAt,
        ownerSeq: typeof info.ownerSeq === 'number' ? info.ownerSeq : undefined,
        trace: false,
        writeBase: false,
      })
      if (pane.dead === true) {
        void finishRecord(record, { kind: 'exited', exitCode: pane.deadStatus, pane })
      } else {
        void prepareRecord(record, pane)
      }
    }
    ensureTick(0)
  }

  let adoptQueue = Promise.resolve()

  /**
   * Serialize adoption so two concurrent shell calls cannot claim one pane.
   * @param {object} info - shell call attribution.
   * @param {object} before - pane listing before the command.
   * @param {object} after - pane listing after the command.
   * @returns {Promise<void>} completion.
   */
  function adoptShellCall(info, before, after) {
    const run = adoptQueue.then(() => adoptShellCallInner(info, before, after))
    adoptQueue = run.catch(() => undefined)
    return run
  }

  /**
   * Start a new job owned by a Session.
   * @param {{
   *   ownerSessionId: string, ownerOrigin?: string, fallbackSessionId?: string,
   *   ownerSeq?: number, command: string, description?: string,
   *   name?: string, cwd?: string, targetSessionId?: string,
   * }} request - validated start request.
   * @returns {Promise<object>} the persisted record.
   * @throws {Error} when tmux cannot create the session or the target Session is invalid.
   */
  async function startJob(request) {
    await start()
    const owner = ownerId(request.ownerSessionId)
    if (owner === undefined) throw new Error('tmux_jobs needs a Session; call it from an Agent turn')
    const command = typeof request.command === 'string' ? request.command : ''
    if (command.trim() === '') throw new Error('command must be a non-empty string')
    let targetSessionId
    if (request.targetSessionId !== undefined) {
      const valid = await delivery.validateTarget(request.targetSessionId)
      if (valid.ok !== true) throw new Error(valid.error)
      targetSessionId = request.targetSessionId.trim()
    }
    let sessionName = request.name
    if (sessionName !== undefined) {
      if (typeof sessionName !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(sessionName)) {
        throw new Error('name may contain only letters, digits, ".", "_", and "-" (1-128 characters)')
      }
    }
    const id = newJobId()
    if (sessionName === undefined) sessionName = `dsh-${id}`
    const paths = store.paths(id)
    await store.writeCommand(id, command)
    const now = Date.now()
    const history = await historyCall('beginTmuxJob', {
      jobId: id,
      sessionId: owner,
      toolName: 'tmux_jobs',
      command,
      cwd: request.cwd ?? process.cwd(),
      startedAt: now,
      ownerSeq: typeof request.ownerSeq === 'number' ? request.ownerSeq : undefined,
      trace: true,
      writeBase: false,
    })
    const historyEnv = history !== null && typeof history === 'object' && history.env !== null && typeof history.env === 'object'
      ? Object.entries(history.env)
        .filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string')
        .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
      : []
    const runner = [
      '#!/usr/bin/env bash',
      'set -u',
      'unset DSH_TRACE_FILE',
      ...historyEnv,
      `printf 'started\n' > ${shellQuote(paths.started)} 2>/dev/null || true`,
      `${shellQuote(tmux.bin)} set-option -w -t "$TMUX_PANE" remain-on-exit on >/dev/null 2>&1 || true`,
      `cd ${shellQuote(request.cwd ?? process.cwd())} || exit 1`,
      'set -o pipefail',
      `bash ${shellQuote(paths.command)} 2>&1 | tee -a ${shellQuote(paths.log)}`,
      'status=${PIPESTATUS[0]}',
      `printf '%s\n' "$status" > ${shellQuote(paths.status)}.tmp.$$ && mv -f ${shellQuote(paths.status)}.tmp.$$ ${shellQuote(paths.status)}`,
      'exit "$status"',
      '',
    ].join('\n')
    try {
      await store.writeRunner(id, runner)
    } catch (error) {
      await historyCall('abortTmuxJob', id)
      throw error
    }

    const historyTracePath = history !== null && typeof history === 'object'
      && typeof history.tracePath === 'string' && history.tracePath !== ''
      ? history.tracePath
      : undefined
    const record = {
      v: 1,
      id,
      kind: 'tool',
      ownerSessionId: owner,
      ownerOrigin: request.ownerOrigin,
      fallbackSessionId: request.fallbackSessionId,
      ...(targetSessionId !== undefined && targetSessionId !== owner ? { deliverySessionId: targetSessionId } : {}),
      ...(historyTracePath === undefined ? {} : { historyTracePath }),
      ownerSeq: request.ownerSeq,
      command,
      description: typeof request.description === 'string' ? request.description : '',
      cwd: request.cwd,
      tmux: { sessionName },
      createdAt: now,
      startedAt: now,
      state: 'starting',
      cleanupPane: true,
      output: {
        mode: 'tee',
        logPath: paths.log,
        seeded: true,
        pipeStarted: false,
      },
      commandPath: paths.command,
      runnerPath: paths.runner,
      startedPath: paths.started,
      statusPath: paths.status,
    }
    // Persist the intent before touching tmux. A crash after this point can be
    // reconciled by matching the unique runner path on the surviving pane.
    try {
      await persist(record)
    } catch (error) {
      await historyCall('abortTmuxJob', id)
      records.delete(id)
      try { await store.removeArtifacts(id) } catch { /* the persist failure is the actionable error */ }
      throw new Error(`could not persist the new job: ${errorText(error)}`)
    }

    const created = await tmux.newSession({
      name: sessionName,
      cwd: request.cwd,
      shellCommand: `/bin/bash ${shellQuote(paths.runner)}`,
    })
    if (created.ok !== true) {
      await historyCall('abortTmuxJob', id)
      records.delete(id)
      try { await store.removeArtifacts(id) } catch { /* the start failure is the actionable error */ }
      throw new Error(`could not start tmux session "${sessionName}": ${created.error}`)
    }
    const pane = created.pane
    record.tmux = {
      serverPid: pane.serverPid,
      sessionId: pane.sessionId,
      sessionName: pane.sessionName,
      windowId: pane.windowId,
      paneId: pane.paneId,
      panePid: pane.panePid,
      sessionCreated: pane.sessionCreated,
    }
    record.state = 'running'
    record.preparedAt = Date.now()
    record.cleanupPane = true
    try {
      await persist(record)
    } catch (error) {
      // The durable starting record still lets a restart recover the pane.
      warnThrottled(`start-persist:${id}`, `could not persist the running state for job ${id}: ${errorText(error)}`)
    }
    indexPane(record)
    await historyCall('markTmuxJobStarted', id)
    ensureTick(0)
    return record
  }

  /**
   * Whether a Session may read or stop one job.
   * @param {object} record - job record.
   * @param {string} sessionId - acting Session id.
   * @returns {boolean} whether the Session owns the job or its subagent fallback.
   */
  function authorized(record, sessionId) {
    return record.ownerSessionId === sessionId
      || record.fallbackSessionId === sessionId
      || record.deliverySessionId === sessionId
  }

  /**
   * List jobs visible to one Session, newest first.
   * @param {string} sessionId - acting Session id.
   * @param {number} limit - maximum rows.
   * @returns {object[]} matching records.
   */
  function listJobs(sessionId, limit) {
    return [...records.values()]
      .filter(record => authorized(record, sessionId))
      .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
      .slice(0, limit)
  }

  /**
   * Find one job visible to a Session.
   * @param {string} sessionId - acting Session id.
   * @param {string} jobId - requested job id.
   * @returns {object | undefined} the record.
   */
  function findJob(sessionId, jobId) {
    const record = records.get(jobId)
    if (record === undefined || !authorized(record, sessionId)) return undefined
    return record
  }

  /**
   * Redirect a job's completion notice to another Session. Only the launching
   * Session (or its subagent parent fallback) may retarget it.
   * @param {object} record - job record.
   * @param {string | undefined} targetSessionId - new target, or undefined to restore the launching Session.
   * @param {string} actorSessionId - Session requesting the change.
   * @returns {Promise<object>} the updated record.
   * @throws {Error} when the actor may not retarget, the target is invalid, or the notice is already queued/delivered.
   */
  async function retargetJob(record, targetSessionId, actorSessionId) {
    if (record.ownerSessionId !== actorSessionId && record.fallbackSessionId !== actorSessionId) {
      throw new Error('only the Session that launched the job can retarget its completion notice')
    }
    const notification = record.notification
    if (notification?.deliveredAt !== undefined) {
      throw new Error('the completion notice has already been delivered')
    }
    if (notification?.targetSessionId !== undefined) {
      throw new Error('a delivery for the completion notice has already been attempted; retarget the job before it finishes')
    }
    let next
    if (targetSessionId !== undefined) {
      const valid = await delivery.validateTarget(targetSessionId)
      if (valid.ok !== true) throw new Error(valid.error)
      const trimmed = targetSessionId.trim()
      next = trimmed === record.ownerSessionId ? undefined : trimmed
    }
    if (next === record.deliverySessionId) return record
    if (next === undefined) delete record.deliverySessionId
    else record.deliverySessionId = next
    if (notification !== undefined && notification !== null) {
      delete notification.undeliverableAt
      delete notification.lastError
      delete notification.attempts
      delete notification.nextAttemptAt
      delete notification.targetSessionId
      delete notification.fromSeq
    }
    await persist(record)
    if (record.state === 'finished') void maybeNotify(record)
    return record
  }

  /**
   * Read the current tail of a job's output, falling back to the live pane.
   * @param {object} record - job record.
   * @param {number} maxBytes - output byte budget.
   * @returns {Promise<{ text: string, truncated: boolean }>} the bounded normalized tail.
   */
  async function readOutput(record, maxBytes) {
    await start()
    let raw = ''
    let truncated = false
    try {
      const read = await store.readLogTail(record.id, Math.max(maxBytes * 4, 32_768))
      raw = read.text
      truncated = read.truncated
    } catch (error) {
      warnThrottled(`tool-read:${record.id}`, `could not read output for job ${record.id}: ${errorText(error)}`)
    }
    let output = normalizeTerminal(raw)
    if (output.trim() === '' && (record.state === 'running' || record.result?.captureFailed === true)) {
      const captured = await tmux.capturePane(record.tmux.paneId, config.captureLines)
      if (captured !== undefined) {
        output = normalizeTerminal(stripPaneDeadBanner(captured))
        truncated = false
      }
    }
    if (output.trim() === '' && record.state === 'finished' && typeof record.result?.outputTail === 'string') {
      output = record.result.outputTail
      truncated = record.result.truncated === true
    }
    return tailBytes(trimBlankEdges(output), maxBytes)
  }

  /**
   * Stop a running job and suppress its completion notice.
   * @param {object} record - authorized job record.
   * @returns {Promise<boolean>} whether the job was running and is now stopped.
   */
  async function killJob(record) {
    if (record.state !== 'running' || busy.has(record.id)) return false
    busy.add(record.id)
    try {
      const paneId = record.tmux?.paneId
      if (typeof paneId !== 'string' || paneId === '') return false
      const panePid = record.tmux?.panePid
      try {
        await tmux.killPane(paneId)
      } catch {
        // Verification below decides whether the pane actually stopped.
      }
      await sleep(config.killGraceMs)
      let alive = await paneAliveStatus(record)
      let groupAlive = processGroupAlive(panePid)
      if (alive !== false || groupAlive) {
        signalProcessGroup(panePid, 'SIGTERM')
        await sleep(config.killGraceMs)
        alive = await paneAliveStatus(record)
        groupAlive = processGroupAlive(panePid)
      }
      if (alive === true || groupAlive) {
        signalProcessGroup(panePid, 'SIGKILL')
        await sleep(config.killGraceMs)
        alive = await paneAliveStatus(record)
        groupAlive = processGroupAlive(panePid)
      }
      if (alive !== false || groupAlive) {
        warnThrottled(`kill:${record.id}`,
          `could not confirm that job ${record.id} stopped (pane alive=${String(alive)}, process group alive=${String(groupAlive)})`)
        return false
      }
      await finishRecord(record, { kind: 'killed', suppressNotification: true, forceFinalize: true }, { ignoreBusy: true })
      return record.state === 'finished'
    } catch (error) {
      warnThrottled(`kill:${record.id}`, `could not stop job ${record.id}: ${errorText(error)}`)
      return false
    } finally {
      busy.delete(record.id)
      ensureTick(0)
    }
  }

  /**
   * Stop timers on plugin unload. Running tmux sessions are deliberately left alone.
   * @returns {Promise<void>} completion.
   */
  async function dispose() {
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    await adoptQueue.catch(() => undefined)
  }

  return {
    start,
    adoptShellCall,
    startJob,
    listJobs,
    findJob,
    retargetJob,
    readOutput,
    killJob,
    dispose,
    report(error) {
      warnThrottled('reported', errorText(error))
    },
  }
}
