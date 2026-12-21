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

async function setup(t, overrides = {}) {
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
  const ctx = {
    logger: { warn() {}, info() {} },
    get() { return undefined },
  }
  const tracker = createTracker({ ctx, config, store, tmux, delivery })
  await tracker.start()
  t.after(async () => {
    await tracker.dispose()
    await run(bin, ['-L', socket, 'kill-server'], { env }).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  })
  return { bin, socket, env, root, config, store, tmux, delivery, ctx, tracker }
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
