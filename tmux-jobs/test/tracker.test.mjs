import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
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
