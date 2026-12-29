import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../config.mjs'
import { createStore } from '../store.mjs'
import { createTmux } from '../tmux.mjs'
import { createTracker } from '../tracker.mjs'

const run = promisify(execFile)
let counter = 0

async function tmuxAvailable(bin) {
  try {
    await run(bin, ['-V'])
    return true
  } catch {
    return false
  }
}

async function sleep(milliseconds) {
  await new Promise(resolve => setTimeout(resolve, milliseconds))
}

async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(50)
  }
  throw new Error('timed out waiting for condition')
}

function createDelivery() {
  const attempts = []
  return {
    attempts,
    async attempt(record) {
      attempts.push(record.id)
      return { status: 'delivered' }
    },
    async validateTarget(sessionId) {
      return typeof sessionId === 'string' && sessionId.trim() !== ''
        ? { ok: true }
        : { ok: false, error: 'target Session id must be a non-empty string' }
    },
  }
}

function createHistory(handler = {}) {
  const events = []
  return {
    events,
    service: {
      async beginTmuxJob(info) {
        events.push({ name: 'begin', info: JSON.parse(JSON.stringify(info)) })
        return typeof handler.begin === 'function' ? handler.begin(info) : {}
      },
      async markTmuxJobStarted(jobId) {
        events.push({ name: 'mark', jobId })
        if (typeof handler.mark === 'function') return handler.mark(jobId)
        return undefined
      },
      async endTmuxJob(jobId, outcome) {
        events.push({
          name: 'end',
          jobId,
          outcome: outcome === undefined ? undefined : JSON.parse(JSON.stringify(outcome)),
        })
        if (typeof handler.end === 'function') return handler.end(jobId, outcome)
        return undefined
      },
      async abortTmuxJob(jobId) {
        events.push({ name: 'abort', jobId })
        if (typeof handler.abort === 'function') return handler.abort(jobId)
        return undefined
      },
    },
  }
}

function createHistoryContext(history, warnings = []) {
  return {
    warnings,
    logger: {
      warn(message) { warnings.push(String(message)) },
      info() {},
    },
    get(name) {
      return name === 'bashHistory' ? history : undefined
    },
  }
}

async function setup(t, overrides = {}, options = {}) {
  const bin = resolveConfig({}).tmuxPath
  if (!await tmuxAvailable(bin)) {
    t.skip('tmux is not installed')
    return undefined
  }
  const socket = `dsh-tj-${process.pid}-${++counter}`
  const env = { ...process.env }
  delete env.TMUX
  delete env.TMUX_PANE
  const root = await mkdtemp(join(tmpdir(), 'tmux-jobs-tracker-'))
  const config = resolveConfig({
    root,
    tmuxPath: bin,
    pollIntervalMs: 250,
    pipeSettleMs: 0,
    captureLines: 300,
    inlineOutputBytes: 4096,
    ...overrides,
  })
  const store = createStore({ root })
  const tmux = createTmux({ bin, socket, env })
  const delivery = createDelivery()
  const warnings = []
  const ctx = createHistoryContext(options.history, warnings)
  const tracker = createTracker({ ctx, config, store, tmux, delivery })
  await tracker.start()
  t.after(async () => {
    await tracker.dispose()
    await run(bin, ['-L', socket, 'kill-server'], { env }).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  })
  return { bin, socket, env, root, config, store, tmux, delivery, ctx, tracker, warnings }
}

test('a started job records its exit code, output, and notice', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, delivery, tmux } = setupState
  const record = await tracker.startJob({
    ownerSessionId: 'S1',
    command: 'echo hello-from-tmux; sleep 0.2',
    description: 'say hello',
    cwd: setupState.root,
  })
  await waitFor(() => {
    const current = tracker.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = tracker.findJob('S1', record.id)
  assert.equal(finished.finish.kind, 'exited')
  assert.equal(finished.finish.exitCode, 0)
  assert.match(finished.result.outputTail, /hello-from-tmux/)
  assert.equal(delivery.attempts.filter(id => id === record.id).length, 1)
  await waitFor(async () => {
    const listing = await tmux.listPanes()
    return listing.ok && (listing.running !== true || !listing.panes.some(pane => pane.paneId === record.tmux.paneId))
  })
})

test('a job that finishes while the Harness is restarting is delivered after reload', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { root, config, store, tmux, delivery, ctx, tracker: first } = setupState
  const record = await first.startJob({
    ownerSessionId: 'S1',
    command: 'sleep 1; echo survived-restart',
    cwd: root,
  })
  await first.dispose()
  const second = createTracker({ ctx, config, store, tmux, delivery })
  t.after(async () => { await second.dispose() })
  await second.start()
  await waitFor(() => {
    const current = second.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = second.findJob('S1', record.id)
  assert.equal(finished.finish.exitCode, 0)
  assert.match(finished.result.outputTail, /survived-restart/)
  assert.equal(delivery.attempts.filter(id => id === record.id).length, 1)
})

test('a tmux session created by a shell command is adopted automatically', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, tmux, root, delivery } = setupState
  const before = await tmux.listPanes()
  const created = await tmux.newSession({
    name: 'adopted-session',
    cwd: root,
    shellCommand: 'sleep 0.6; echo adopted-output',
  })
  assert.equal(created.ok, true)
  const after = await tmux.listPanes()
  await tracker.adoptShellCall({
    ownerSessionId: 'S2',
    ownerSeq: 5,
    command: "tmux new-session -d -s adopted-session 'sleep 0.6; echo adopted-output'",
    description: 'adopted shell session',
    cwd: root,
  }, before, after)
  const adopted = tracker.listJobs('S2', 10)[0]
  assert.ok(adopted)
  assert.equal(adopted.tmux.paneId, created.pane.paneId)
  await waitFor(() => {
    const current = tracker.findJob('S2', adopted.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = tracker.findJob('S2', adopted.id)
  assert.equal(finished.finish.exitCode, 0)
  assert.match(finished.result.outputTail, /adopted-output/)
  assert.equal(delivery.attempts.includes(adopted.id), true)
})

test('killing a running job suppresses its completion notice', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, delivery, root } = setupState
  const record = await tracker.startJob({
    ownerSessionId: 'S1',
    command: 'sleep 5; echo never',
    cwd: root,
  })
  assert.equal(await tracker.killJob(record), true)
  const stopped = tracker.findJob('S1', record.id)
  assert.equal(stopped.state, 'finished')
  assert.equal(stopped.finish.kind, 'killed')
  assert.equal(stopped.notification.suppressed, true)
  await sleep(400)
  assert.equal(delivery.attempts.includes(record.id), false)
})

test('a parent Session may inspect a job that fell back from a subagent', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, root } = setupState
  const record = await tracker.startJob({
    ownerSessionId: 'child',
    ownerOrigin: 'subagent',
    fallbackSessionId: 'parent',
    command: 'true',
    cwd: root,
  })
  assert.equal(tracker.findJob('parent', record.id)?.id, record.id)
  assert.equal(tracker.findJob('stranger', record.id), undefined)
})

test('a pane the command did not name is not adopted', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, tmux, root } = setupState
  const before = await tmux.listPanes()
  const created = await tmux.newSession({
    name: 'foreign-session',
    cwd: root,
    shellCommand: 'sleep 1; echo foreign-output',
  })
  assert.equal(created.ok, true)
  const after = await tmux.listPanes()
  await tracker.adoptShellCall({
    ownerSessionId: 'S3',
    command: "tmux new-session -d -s named-session 'echo mine'",
    description: 'unrelated concurrent pane',
    cwd: root,
  }, before, after)
  assert.equal(tracker.listJobs('S3', 10).length, 0)
})

test('a starting record left by a crash is recovered through the runner path', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { root, config, store, tmux, delivery, ctx, tracker: first } = setupState
  const record = await first.startJob({
    ownerSessionId: 'S1',
    command: 'sleep 1.5; echo recovered-start',
    cwd: root,
  })
  const starting = JSON.parse(JSON.stringify(record))
  starting.state = 'starting'
  delete starting.preparedAt
  starting.tmux = { sessionName: record.tmux.sessionName }
  await store.put(starting)
  await first.dispose()

  const second = createTracker({ ctx, config, store, tmux, delivery })
  t.after(async () => { await second.dispose() })
  await second.start()
  await waitFor(() => {
    const current = second.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = second.findJob('S1', record.id)
  assert.equal(finished.finish.exitCode, 0)
  assert.match(finished.result.outputTail, /recovered-start/)
  assert.equal(delivery.attempts.filter(id => id === record.id).length, 1)
})

test('output capture retries and then delivers a capture-failed notice without killing the pane', async t => {
  const setupState = await setup(t, { outputRetryLimit: 1 })
  if (setupState === undefined) return
  const { tracker, store, tmux, root, delivery } = setupState
  let reads = 0
  store.readLogTail = async () => {
    reads += 1
    throw new Error('simulated output read failure')
  }
  tmux.capturePane = async () => undefined
  const record = await tracker.startJob({
    ownerSessionId: 'S1',
    command: 'echo capture-retry',
    cwd: root,
  })
  await waitFor(() => {
    const current = tracker.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = tracker.findJob('S1', record.id)
  assert.equal(finished.result.captureFailed, true)
  assert.equal(finished.result.captureAttempts, 2)
  assert.equal(finished.cleanupPane, false)
  assert.match(finished.notification.text, /Output capture failed/)
  assert.equal(reads >= 2, true)
  assert.equal(delivery.attempts.includes(record.id), true)
  const listing = await tmux.listPanes()
  assert.equal(listing.ok, true)
  assert.equal(listing.running === true && listing.panes.some(pane => pane.paneId === record.tmux.paneId && pane.dead), true)
})

test('kill escalates to process-group signals for a process that ignores HUP and TERM', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, root } = setupState
  const record = await tracker.startJob({
    ownerSessionId: 'S1',
    command: "trap '' HUP TERM; sleep 30",
    cwd: root,
  })
  await sleep(350)
  assert.equal(await tracker.killJob(record), true)
  const stopped = tracker.findJob('S1', record.id)
  assert.equal(stopped.state, 'finished')
  assert.equal(stopped.finish.kind, 'killed')
  assert.equal(stopped.notification.suppressed, true)
})

test('the launching Session can retarget a running job to another Session', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, root } = setupState
  const record = await tracker.startJob({
    ownerSessionId: 'S1',
    command: 'sleep 5',
    cwd: root,
    targetSessionId: 'T',
  })
  assert.equal(record.deliverySessionId, 'T')
  assert.equal(tracker.findJob('T', record.id)?.id, record.id)
  const retargeted = await tracker.retargetJob(record, 'U', 'S1')
  assert.equal(retargeted.deliverySessionId, 'U')
  assert.equal(tracker.findJob('U', record.id)?.id, record.id)
  assert.equal(tracker.findJob('T', record.id), undefined)
  await assert.rejects(tracker.retargetJob(record, 'T', 'U'), /only the Session that launched/)
  const restored = await tracker.retargetJob(record, undefined, 'S1')
  assert.equal(restored.deliverySessionId, undefined)
  assert.equal(await tracker.killJob(record), true)
})

test('a starting record with no surviving pane becomes a start-failed notice after the grace period', async t => {
  const setupState = await setup(t, { startingGraceMs: 200 })
  if (setupState === undefined) return
  const { config, store, tmux, delivery, ctx, tracker } = setupState
  const id = 'tmx-orphan-start'
  const paths = store.paths(id)
  const createdAt = Date.now() - 10_000
  await store.put({
    v: 1,
    id,
    kind: 'tool',
    ownerSessionId: 'S1',
    command: 'true',
    description: 'orphan start',
    tmux: { sessionName: 'never-created' },
    createdAt,
    startedAt: createdAt,
    state: 'starting',
    cleanupPane: false,
    output: { mode: 'tee', logPath: paths.log, seeded: true, pipeStarted: false },
    commandPath: paths.command,
    runnerPath: paths.runner,
    startedPath: paths.started,
    statusPath: paths.status,
  })
  await tracker.dispose()
  const second = createTracker({ ctx, config, store, tmux, delivery })
  t.after(async () => { await second.dispose() })
  await second.start()
  await waitFor(() => {
    const current = second.findJob('S1', id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = second.findJob('S1', id)
  assert.equal(finished.finish.kind, 'start-failed')
  assert.match(finished.finish.reason, /not found after the Harness restarted/)
})

test('a transient pipe-pane failure is retried and later output is captured', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, tmux, root } = setupState
  const before = await tmux.listPanes()
  const created = await tmux.newSession({
    name: 'pipe-retry-session',
    cwd: root,
    shellCommand: 'sleep 0.8; echo late-pipe-output; sleep 0.6',
  })
  assert.equal(created.ok, true)
  const after = await tmux.listPanes()
  let pipeCalls = 0
  const realPipePane = tmux.pipePane.bind(tmux)
  tmux.pipePane = async (...args) => {
    pipeCalls += 1
    if (pipeCalls === 1) return false
    return realPipePane(...args)
  }
  await tracker.adoptShellCall({
    ownerSessionId: 'S4',
    command: "tmux new-session -d -s pipe-retry-session 'sleep 0.8; echo late-pipe-output'",
    description: 'transient pipe failure',
    cwd: root,
  }, before, after)
  const adopted = tracker.listJobs('S4', 10)[0]
  assert.ok(adopted)
  await waitFor(() => {
    const current = tracker.findJob('S4', adopted.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = tracker.findJob('S4', adopted.id)
  assert.equal(pipeCalls >= 2, true)
  assert.equal(finished.output.pipeStarted, true)
  assert.match(finished.result.outputTail, /late-pipe-output/)
  assert.equal(finished.result.livePipeUnavailable, undefined)
})

test('when pipe-pane never starts, final pane capture replaces the seeded log', async t => {
  const setupState = await setup(t, { pipeRetryLimit: 0 })
  if (setupState === undefined) return
  const { tracker, tmux, root, store } = setupState
  const before = await tmux.listPanes()
  const created = await tmux.newSession({
    name: 'pipe-never-session',
    cwd: root,
    shellCommand: "printf 'early-seed-output\\n'; sleep 0.5; printf 'late-final-output\\n'; sleep 0.5",
  })
  assert.equal(created.ok, true)
  await sleep(200)
  const after = await tmux.listPanes()
  tmux.pipePane = async () => false
  await tracker.adoptShellCall({
    ownerSessionId: 'S5',
    command: "tmux new-session -d -s pipe-never-session 'printf early; sleep 0.5; printf late'",
    description: 'pipe never starts',
    cwd: root,
  }, before, after)
  const adopted = tracker.listJobs('S5', 10)[0]
  assert.ok(adopted)
  await waitFor(() => {
    const current = tracker.findJob('S5', adopted.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = tracker.findJob('S5', adopted.id)
  assert.equal(finished.output.pipeExhausted, true)
  assert.equal(finished.result.livePipeUnavailable, true)
  assert.match(finished.result.outputTail, /late-final-output/)
  assert.match(finished.notification.text, /Live output pipe was not attached/)
  const log = await store.readLogTail(finished.id, 4096)
  assert.match(log.text, /late-final-output/)
})

test('an existing user pipe is preserved and final output still reaches the plugin log', async t => {
  const setupState = await setup(t)
  if (setupState === undefined) return
  const { tracker, tmux, root, store } = setupState
  const before = await tmux.listPanes()
  const created = await tmux.newSession({
    name: 'user-pipe-session',
    cwd: root,
    shellCommand: 'sleep 0.5; echo user-pipe-output; sleep 0.8',
  })
  assert.equal(created.ok, true)
  const userLog = join(root, 'user-pipe.log')
  assert.equal(await tmux.pipePane(created.pane.paneId, userLog), true)
  await sleep(100)
  assert.equal((await tmux.panePipeStatus(created.pane.paneId)).piped, true)
  const after = await tmux.listPanes()
  let ourPipeCalls = 0
  const realPipePane = tmux.pipePane.bind(tmux)
  tmux.pipePane = async (...args) => {
    ourPipeCalls += 1
    return realPipePane(...args)
  }
  await tracker.adoptShellCall({
    ownerSessionId: 'S6',
    command: "tmux new-session -d -s user-pipe-session 'sleep 0.5; echo user-pipe-output'",
    description: 'pane already piped by the user',
    cwd: root,
  }, before, after)
  const adopted = tracker.listJobs('S6', 10)[0]
  assert.ok(adopted)
  await waitFor(() => {
    const current = tracker.findJob('S6', adopted.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = tracker.findJob('S6', adopted.id)
  assert.equal(ourPipeCalls, 0)
  assert.equal(finished.output.pipeSkipped, true)
  assert.equal(finished.output.pipeStarted, false)
  assert.match(finished.result.outputTail, /user-pipe-output/)
  assert.match(await readFile(userLog, 'utf8'), /user-pipe-output/)
  assert.match((await store.readLogTail(finished.id, 4096)).text, /user-pipe-output/)
})

test('explicit start calls history in order, exports its trace environment, and records the exit update', async t => {
  const history = createHistory({
    begin: () => ({
      tracePath: '/tmp/trace-one.jsonl',
      env: {
        DSH_TRACE_FILE: '/tmp/trace-one.jsonl',
        PYTHONPATH: '/hooks',
        'BAD-KEY': 'ignored',
        NUM: 5,
      },
    }),
  })
  const setupState = await setup(t, {}, { history: history.service })
  if (setupState === undefined) return
  const { tracker, store, delivery, root } = setupState
  const record = await tracker.startJob({
    ownerSessionId: 'S1',
    ownerSeq: 7,
    command: `printf 'trace=%s hook=%s\\n' "$DSH_TRACE_FILE" "$PYTHONPATH"; sleep 0.2`,
    cwd: root,
  })
  assert.equal(record.historyTracePath, '/tmp/trace-one.jsonl')
  assert.deepEqual(history.events.map(event => event.name), ['begin', 'mark'])
  const begin = history.events[0].info
  assert.equal(begin.jobId, record.id)
  assert.equal(begin.sessionId, 'S1')
  assert.equal(begin.toolName, 'tmux_jobs')
  assert.equal(begin.ownerSeq, 7)
  assert.equal(begin.command, record.command)
  assert.equal(begin.cwd, root)
  assert.equal(begin.trace, true)
  assert.equal(begin.writeBase, false)
  assert.equal(typeof begin.startedAt, 'number')
  assert.equal(history.events[1].jobId, record.id)
  const runner = await readFile(store.paths(record.id).runner, 'utf8')
  const unsetAt = runner.indexOf('unset DSH_TRACE_FILE')
  const traceAt = runner.indexOf("export DSH_TRACE_FILE='/tmp/trace-one.jsonl'")
  assert.ok(unsetAt >= 0, runner)
  assert.ok(traceAt > unsetAt, runner)
  assert.match(runner, /export PYTHONPATH='\/hooks'/)
  assert.doesNotMatch(runner, /BAD-KEY/)
  assert.doesNotMatch(runner, /NUM=/)
  const persisted = JSON.parse(await readFile(store.paths(record.id).record, 'utf8'))
  assert.equal(persisted.historyTracePath, '/tmp/trace-one.jsonl')

  await waitFor(() => {
    const current = tracker.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = tracker.findJob('S1', record.id)
  assert.equal(finished.finish.exitCode, 0)
  assert.match(finished.result.outputTail, /trace=\/tmp\/trace-one\.jsonl hook=\/hooks/)
  const end = history.events.find(event => event.name === 'end')
  assert.ok(end, 'history received the finish update')
  assert.equal(end.jobId, record.id)
  assert.deepEqual(end.outcome, { endedAt: finished.finishedAt, exitCode: 0 })
  assert.deepEqual(history.events.map(event => event.name), ['begin', 'mark', 'end'])
  assert.equal(delivery.attempts.filter(id => id === record.id).length, 1)
})

test('killing a tracked job sends a null exit code to history', async t => {
  const history = createHistory({
    begin: () => ({ tracePath: '/tmp/killed-trace.jsonl', env: {} }),
  })
  const setupState = await setup(t, {}, { history: history.service })
  if (setupState === undefined) return
  const { tracker, root } = setupState
  const record = await tracker.startJob({
    ownerSessionId: 'S1',
    command: 'sleep 5',
    cwd: root,
  })
  assert.equal(await tracker.killJob(record), true)
  const end = history.events.find(event => event.name === 'end')
  assert.ok(end, 'history received the kill update')
  assert.equal(end.jobId, record.id)
  assert.deepEqual(Object.keys(end.outcome).sort(), ['endedAt', 'exitCode'])
  assert.equal(end.outcome.exitCode, null)
  assert.equal(typeof end.outcome.endedAt, 'number')
  assert.equal(history.events.some(event => event.name === 'abort'), false)
})

test('a failed runner write aborts history tracking and rethrows the write error', async t => {
  const history = createHistory({
    begin: () => ({ tracePath: '/tmp/abort-write.jsonl', env: { DSH_TRACE_FILE: '/tmp/abort-write.jsonl' } }),
  })
  const setupState = await setup(t, {}, { history: history.service })
  if (setupState === undefined) return
  const { tracker, store, root } = setupState
  store.writeRunner = async () => { throw new Error('simulated runner write failure') }
  await assert.rejects(
    tracker.startJob({ ownerSessionId: 'S1', command: 'echo never', cwd: root }),
    /simulated runner write failure/,
  )
  assert.equal(history.events.length, 2)
  assert.equal(history.events[0].name, 'begin')
  assert.equal(history.events[1].name, 'abort')
  assert.equal(history.events[1].jobId, history.events[0].info.jobId)
})

test('a failed tmux session creation aborts history tracking and rethrows the start error', async t => {
  const history = createHistory({
    begin: () => ({ tracePath: '/tmp/abort-session.jsonl', env: { DSH_TRACE_FILE: '/tmp/abort-session.jsonl' } }),
  })
  const setupState = await setup(t, {}, { history: history.service })
  if (setupState === undefined) return
  const { tracker, tmux, root } = setupState
  tmux.newSession = async () => ({ ok: false, error: 'simulated tmux failure' })
  await assert.rejects(
    tracker.startJob({ ownerSessionId: 'S1', command: 'echo never', cwd: root }),
    /simulated tmux failure/,
  )
  assert.equal(history.events.length, 2)
  assert.equal(history.events[0].name, 'begin')
  assert.equal(history.events[1].name, 'abort')
  assert.equal(history.events[1].jobId, history.events[0].info.jobId)
  assert.equal(tracker.listJobs('S1', 10).length, 0)
})

test('a failed record persist aborts history tracking and removes the failed job', async t => {
  const history = createHistory({
    begin: () => ({ tracePath: '/tmp/abort-persist.jsonl', env: { DSH_TRACE_FILE: '/tmp/abort-persist.jsonl' } }),
  })
  const setupState = await setup(t, {}, { history: history.service })
  if (setupState === undefined) return
  const { tracker, store, root } = setupState
  store.put = async () => { throw new Error('simulated persist failure') }
  await assert.rejects(
    tracker.startJob({ ownerSessionId: 'S1', command: 'echo never', cwd: root }),
    /simulated persist failure/,
  )
  assert.equal(history.events.length, 2)
  assert.equal(history.events[0].name, 'begin')
  assert.equal(history.events[1].name, 'abort')
  assert.equal(history.events[1].jobId, history.events[0].info.jobId)
})

test('auto-adopted jobs forward shell attribution to history without tracing', async t => {
  const history = createHistory({ begin: () => ({}) })
  const setupState = await setup(t, {}, { history: history.service })
  if (setupState === undefined) return
  const { tracker, tmux, root } = setupState
  const before = await tmux.listPanes()
  const created = await tmux.newSession({
    name: 'adopted-history-session',
    cwd: root,
    shellCommand: 'sleep 0.4; echo adopted-history-output',
  })
  assert.equal(created.ok, true)
  const after = await tmux.listPanes()
  const startedAt = Date.now()
  await tracker.adoptShellCall({
    ownerSessionId: 'S2',
    callId: 'call-adopt-history',
    toolName: 'bash',
    ownerSeq: 9,
    command: "tmux new-session -d -s adopted-history-session 'sleep 0.4; echo adopted-history-output'",
    description: 'adopted with history attribution',
    cwd: root,
    startedAt,
  }, before, after)
  const adopted = tracker.listJobs('S2', 10)[0]
  assert.ok(adopted)
  const begin = history.events.find(event => event.name === 'begin')
  assert.ok(begin, 'history begin was called for the adopted job')
  assert.equal(begin.info.jobId, adopted.id)
  assert.equal(begin.info.sessionId, 'S2')
  assert.equal(begin.info.callId, 'call-adopt-history')
  assert.equal(begin.info.toolName, 'bash')
  assert.equal(begin.info.ownerSeq, 9)
  assert.equal(begin.info.cwd, root)
  assert.equal(begin.info.startedAt, startedAt)
  assert.equal(begin.info.trace, false)
  assert.equal(begin.info.writeBase, false)
  const persisted = JSON.parse(await readFile(setupState.store.paths(adopted.id).record, 'utf8'))
  assert.equal(persisted.historyId, 'call-adopt-history')
  assert.equal(persisted.historyToolName, 'bash')
  assert.equal(persisted.historyStartedAt, startedAt)
  await waitFor(() => {
    const current = tracker.findJob('S2', adopted.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const end = history.events.find(event => event.name === 'end')
  assert.ok(end)
  assert.equal(end.jobId, adopted.id)
  assert.equal(end.outcome.exitCode, 0)
  assert.equal(history.events.some(event => event.name === 'mark'), false)
})

test('errors thrown by the history service never break job tracking', async t => {
  const history = createHistory({
    begin: () => { throw new Error('begin exploded') },
    mark: () => { throw new Error('mark exploded') },
    end: () => { throw new Error('end exploded') },
    abort: () => { throw new Error('abort exploded') },
  })
  const setupState = await setup(t, {}, { history: history.service })
  if (setupState === undefined) return
  const { tracker, tmux, root, warnings } = setupState
  const record = await tracker.startJob({
    ownerSessionId: 'S1',
    command: 'echo tracking-survives; sleep 0.1',
    cwd: root,
  })
  await waitFor(() => {
    const current = tracker.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = tracker.findJob('S1', record.id)
  assert.equal(finished.finish.exitCode, 0)
  assert.match(finished.result.outputTail, /tracking-survives/)
  tmux.newSession = async () => ({ ok: false, error: 'tmux creation broke' })
  await assert.rejects(
    tracker.startJob({ ownerSessionId: 'S1', command: 'echo never', cwd: root }),
    /tmux creation broke/,
  )
  assert.equal(warnings.some(message => message.includes('bash-history beginTmuxJob failed: begin exploded')), true)
  assert.equal(warnings.some(message => message.includes('bash-history markTmuxJobStarted failed: mark exploded')), true)
  assert.equal(warnings.some(message => message.includes('bash-history endTmuxJob failed: end exploded')), true)
  assert.equal(warnings.some(message => message.includes('bash-history abortTmuxJob failed: abort exploded')), true)
})

test('restarting resumes history for running jobs with the persisted trace path', async t => {
  const persistedTrace = '/tmp/resume-persisted-trace.jsonl'
  const firstHistory = createHistory({
    begin: () => ({ tracePath: persistedTrace, env: { DSH_TRACE_FILE: persistedTrace } }),
  })
  const setupState = await setup(t, {}, { history: firstHistory.service })
  if (setupState === undefined) return
  const { root, config, store, tmux, delivery, tracker: first } = setupState
  const record = await first.startJob({
    ownerSessionId: 'S1',
    command: 'sleep 1.2; echo resumed-history-running',
    cwd: root,
  })
  await first.dispose()
  const secondHistory = createHistory({
    begin: () => ({ tracePath: persistedTrace, env: {} }),
  })
  const ctx2 = createHistoryContext(secondHistory.service)
  const second = createTracker({ ctx: ctx2, config, store, tmux, delivery })
  t.after(async () => { await second.dispose() })
  await second.start()
  const begin = secondHistory.events.find(event => event.name === 'begin')
  assert.ok(begin, 'resume called history begin')
  assert.equal(begin.info.jobId, record.id)
  assert.equal(begin.info.sessionId, 'S1')
  assert.equal(begin.info.toolName, 'tmux_jobs')
  assert.equal(begin.info.callId, undefined)
  assert.equal(begin.info.command, record.command)
  assert.equal(begin.info.cwd, root)
  assert.equal(begin.info.startedAt, record.startedAt)
  assert.equal(begin.info.trace, true)
  assert.equal(begin.info.tracePath, persistedTrace)
  assert.equal(begin.info.resume, true)
  assert.equal(begin.info.writeBase, false)
  await waitFor(() => {
    const current = second.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = second.findJob('S1', record.id)
  assert.equal(finished.finish.exitCode, 0)
  assert.match(finished.result.outputTail, /resumed-history-running/)
  const end = secondHistory.events.find(event => event.name === 'end')
  assert.ok(end)
  assert.equal(end.jobId, record.id)
  assert.equal(end.outcome.exitCode, 0)
})

test('resume persists a trace path returned for a job that had none', async t => {
  const firstHistory = createHistory({ begin: () => ({}) })
  const setupState = await setup(t, {}, { history: firstHistory.service })
  if (setupState === undefined) return
  const { root, config, store, tmux, delivery, tracker: first } = setupState
  const record = await first.startJob({
    ownerSessionId: 'S1',
    command: 'sleep 1.2; echo resumed-new-trace',
    cwd: root,
  })
  const initial = JSON.parse(await readFile(store.paths(record.id).record, 'utf8'))
  assert.equal(initial.historyTracePath, undefined)
  await first.dispose()
  const newTrace = '/tmp/new-trace-from-resume.jsonl'
  const secondHistory = createHistory({ begin: () => ({ tracePath: newTrace, env: {} }) })
  const ctx2 = createHistoryContext(secondHistory.service)
  const second = createTracker({ ctx: ctx2, config, store, tmux, delivery })
  t.after(async () => { await second.dispose() })
  await second.start()
  const begin = secondHistory.events.find(event => event.name === 'begin')
  assert.ok(begin)
  assert.equal(begin.info.tracePath, undefined)
  assert.equal(begin.info.resume, true)
  assert.equal(begin.info.trace, true)
  const persisted = JSON.parse(await readFile(store.paths(record.id).record, 'utf8'))
  assert.equal(persisted.historyTracePath, newTrace)
  assert.equal(second.findJob('S1', record.id)?.historyTracePath, newTrace)
  await waitFor(() => {
    const current = second.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  assert.equal(second.findJob('S1', record.id).finish.exitCode, 0)
})

test('recovering a starting job resumes history with its persisted trace path', async t => {
  const tracePath = '/tmp/recover-starting-trace.jsonl'
  const firstHistory = createHistory({
    begin: () => ({ tracePath, env: { DSH_TRACE_FILE: tracePath } }),
  })
  const setupState = await setup(t, {}, { history: firstHistory.service })
  if (setupState === undefined) return
  const { root, config, store, tmux, delivery, tracker: first } = setupState
  const record = await first.startJob({
    ownerSessionId: 'S1',
    command: 'sleep 1.2; echo recovered-history-starting',
    cwd: root,
  })
  const starting = JSON.parse(JSON.stringify(record))
  starting.state = 'starting'
  delete starting.preparedAt
  starting.tmux = { sessionName: record.tmux.sessionName }
  await store.put(starting)
  await first.dispose()
  const secondHistory = createHistory({ begin: () => ({ tracePath, env: {} }) })
  const ctx2 = createHistoryContext(secondHistory.service)
  const second = createTracker({ ctx: ctx2, config, store, tmux, delivery })
  t.after(async () => { await second.dispose() })
  await second.start()
  await waitFor(() => secondHistory.events.some(event => event.name === 'begin'))
  const begin = secondHistory.events.find(event => event.name === 'begin')
  assert.equal(begin.info.jobId, record.id)
  assert.equal(begin.info.sessionId, 'S1')
  assert.equal(begin.info.tracePath, tracePath)
  assert.equal(begin.info.resume, true)
  assert.equal(begin.info.trace, true)
  assert.equal(begin.info.writeBase, false)
  const resuming = JSON.parse(await readFile(store.paths(record.id).record, 'utf8'))
  assert.equal(resuming.state, 'running')
  await waitFor(() => {
    const current = second.findJob('S1', record.id)
    return current?.state === 'finished' && current.notification?.deliveredAt !== undefined
  })
  const finished = second.findJob('S1', record.id)
  assert.equal(finished.finish.exitCode, 0)
  assert.match(finished.result.outputTail, /recovered-history-starting/)
  const end = secondHistory.events.find(event => event.name === 'end')
  assert.ok(end)
  assert.equal(end.jobId, record.id)
  assert.equal(end.outcome.exitCode, 0)
})
