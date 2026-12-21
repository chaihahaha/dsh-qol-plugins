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
import { normalizeTerminal, shellQuote, tailBytes, trimBlankEdges } from './shell.mjs'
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
 * Wait without keeping the process alive.
 * @param {number} milliseconds - delay.
 * @returns {Promise<void>} completion.
 */
function sleep(milliseconds) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, milliseconds)
    timer.unref?.()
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
      if (record.state === 'running') {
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
          if (record.state !== 'running' && record.state !== 'finished') {
            warn(`ignored record ${String(record.id)} with state ${JSON.stringify(record.state)}`)
            continue
          }
          if (!isJobId(record.id)) continue
          records.set(record.id, record)
          indexPane(record)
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
      if (record.output?.pipeStarted !== true) {
        const logPath = record.output?.logPath ?? store.paths(record.id).log
        const started = await tmux.pipePane(record.tmux.paneId, logPath)
        record.output = { ...record.output, pipeStarted: started, logPath }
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
   * Record one job's terminal outcome, persist its output, then clean its pane.
   * @param {object} record - running job record.
   * @param {{ kind: string, exitCode?: number, reason?: string, pane?: object, suppressNotification?: boolean }} outcome - terminal outcome.
   * @returns {Promise<void>} completion.
   */
  async function finishRecord(record, outcome) {
    if (stopped || record.state === 'finished' || busy.has(record.id)) return
    busy.add(record.id)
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

      let raw = ''
      let logTruncated = false
      try {
        const read = await store.readLogTail(record.id, Math.max(config.inlineOutputBytes * 4, 32_768))
        raw = read.text
        logTruncated = read.truncated
      } catch (error) {
        warnThrottled(`read:${record.id}`, `could not read output for job ${record.id}: ${errorText(error)}`)
      }
      let output = normalizeTerminal(raw)

      const captureFallback = (record.output?.mode !== 'tee' && record.output?.pipeStarted !== true)
        || output.trim() === ''
      if (captureFallback) {
        const pane = outcome.pane ?? await currentPane(record)
        if (pane !== undefined) {
          const captured = await tmux.capturePane(record.tmux.paneId, config.captureLines)
          if (captured !== undefined && captured.trim() !== '') {
            output = normalizeTerminal(captured)
            logTruncated = false
          }
        }
      }

      const bounded = tailBytes(trimBlankEdges(output), config.inlineOutputBytes)
      const logPath = record.output?.logPath ?? store.paths(record.id).log
      const now = Date.now()
      const result = {
        outputTail: bounded.text,
        truncated: bounded.truncated || logTruncated,
        logPath,
        capturedAt: now,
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
      busy.delete(record.id)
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
      const running = [...records.values()].filter(record => record.state === 'running')
      if (running.length > 0) {
        const listing = await tmux.listPanes()
        if (!listing.ok) {
          warnThrottled('list', `tmux pane query failed: ${listing.error}`)
        } else if (listing.installed !== true) {
          warnThrottled('installed', 'tmux executable is unavailable while jobs are running')
        } else if (listing.running !== true) {
          for (const record of running) {
            if (busy.has(record.id)) continue
            await finishRecord(record, { kind: 'session-closed', reason: 'the tmux server is no longer running' })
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
            if (record.preparedAt === undefined || record.preparedAt === null) {
              await prepareRecord(record, pane)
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
    const candidates = freshServer
      ? after.panes
      : after.panes.filter(pane => !known.has(pane.paneId))
    for (const pane of candidates) {
      const key = paneKey(after.serverPid, pane.paneId)
      if (byPane.has(key)) continue
      const id = newJobId()
      const now = Date.now()
      const record = {
        v: 1,
        id,
        kind: 'auto',
        ownerSessionId: info.ownerSessionId,
        ownerOrigin: info.ownerOrigin,
        fallbackSessionId: info.fallbackSessionId,
        ownerSeq: info.ownerSeq,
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
   *   name?: string, cwd?: string,
   * }} request - validated start request.
   * @returns {Promise<object>} the persisted record.
   * @throws {Error} when tmux cannot create the session.
   */
  async function startJob(request) {
    await start()
    const owner = ownerId(request.ownerSessionId)
    if (owner === undefined) throw new Error('tmux_jobs needs a Session; call it from an Agent turn')
    const command = typeof request.command === 'string' ? request.command : ''
    if (command.trim() === '') throw new Error('command must be a non-empty string')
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
    const runner = [
      '#!/usr/bin/env bash',
      'set -u',
      `${shellQuote(tmux.bin)} set-option -w -t "$TMUX_PANE" remain-on-exit on >/dev/null 2>&1 || true`,
      `cd ${shellQuote(request.cwd ?? process.cwd())} || exit 1`,
      'set -o pipefail',
      `bash ${shellQuote(paths.command)} 2>&1 | tee -a ${shellQuote(paths.log)}`,
      'status=${PIPESTATUS[0]}',
      `printf '%s\\n' "$status" > ${shellQuote(paths.status)}.tmp.$$ && mv -f ${shellQuote(paths.status)}.tmp.$$ ${shellQuote(paths.status)}`,
      'exit "$status"',
      '',
    ].join('\n')
    await store.writeRunner(id, runner)
    const created = await tmux.newSession({
      name: sessionName,
      cwd: request.cwd,
      shellCommand: `/bin/bash ${shellQuote(paths.runner)}`,
    })
    if (created.ok !== true) {
      try {
        await store.removeArtifacts(id)
      } catch {
        // The start failure is the actionable error.
      }
      throw new Error(`could not start tmux session "${sessionName}": ${created.error}`)
    }
    const pane = created.pane
    const now = Date.now()
    const record = {
      v: 1,
      id,
      kind: 'tool',
      ownerSessionId: owner,
      ownerOrigin: request.ownerOrigin,
      fallbackSessionId: request.fallbackSessionId,
      ownerSeq: request.ownerSeq,
      command,
      description: typeof request.description === 'string' ? request.description : '',
      cwd: request.cwd,
      tmux: {
        serverPid: pane.serverPid,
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
      preparedAt: now,
      cleanupPane: true,
      output: {
        mode: 'tee',
        logPath: paths.log,
        seeded: true,
        pipeStarted: false,
      },
      commandPath: paths.command,
      runnerPath: paths.runner,
      statusPath: paths.status,
    }
    try {
      await persist(record)
      indexPane(record)
    } catch (error) {
      try {
        await tmux.killPane(pane.paneId)
      } catch {
        // The record failure is the actionable error.
      }
      throw new Error(`could not persist the new job: ${errorText(error)}`)
    }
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
    return record.ownerSessionId === sessionId || record.fallbackSessionId === sessionId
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
    if (output.trim() === '' && record.state === 'running') {
      const captured = await tmux.capturePane(record.tmux.paneId, config.captureLines)
      if (captured !== undefined) {
        output = normalizeTerminal(captured)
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
    if (record.state !== 'running') return false
    await finishRecord(record, { kind: 'killed', suppressNotification: true })
    return record.state === 'finished'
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
    readOutput,
    killJob,
    dispose,
    report(error) {
      warnThrottled('reported', errorText(error))
    },
  }
}
