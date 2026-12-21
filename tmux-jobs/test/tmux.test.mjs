import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../config.mjs'
import { createTmux } from '../tmux.mjs'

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

async function waitDead(tmux, paneId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const listing = await tmux.listPanes()
    if (listing.ok && listing.running) {
      const pane = listing.panes.find(candidate => candidate.paneId === paneId)
      if (pane?.dead === true) return pane
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return undefined
}

test('tmux adapter creates, logs, captures, and reports pane exit', async t => {
  const bin = resolveConfig({}).tmuxPath
  if (!await tmuxAvailable(bin)) {
    t.skip('tmux is not installed')
    return
  }
  const socket = `dsh-tj-${process.pid}-${++counter}`
  const env = { ...process.env }
  delete env.TMUX
  delete env.TMUX_PANE
  const tmux = createTmux({ bin, socket, env })
  const root = await mkdtemp(join(tmpdir(), 'tmux-jobs-tmux-'))
  t.after(async () => {
    await run(bin, ['-L', socket, 'kill-server'], { env }).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  })

  const before = await tmux.listPanes()
  assert.equal(before.ok, true)
  assert.equal(before.running, false)

  const created = await tmux.newSession({
    name: 'adapter-test',
    cwd: root,
    shellCommand: 'sleep 0.3; printf \'hello\\n\'',
  })
  assert.equal(created.ok, true)
  assert.equal(created.pane.sessionName, 'adapter-test')
  assert.equal(created.pane.dead, false)
  assert.match(await tmux.paneStartCommand(created.pane.paneId) ?? '', /sleep 0\.3/)

  assert.equal(await tmux.setRemainOnExit(created.pane.paneId), true)
  assert.equal((await tmux.panePipeStatus(created.pane.paneId)).piped, false)
  const log = join(root, 'out.log')
  assert.equal(await tmux.pipePane(created.pane.paneId, log), true)
  assert.equal((await tmux.panePipeStatus(created.pane.paneId)).piped, true)

  const dead = await waitDead(tmux, created.pane.paneId)
  assert.ok(dead, 'pane should remain dead after its process exits')
  assert.equal(dead.deadStatus, 0)
  assert.match(await readFile(log, 'utf8'), /hello/)
  const captured = await tmux.capturePane(created.pane.paneId, 100)
  assert.match(captured ?? '', /hello/)

  assert.equal(await tmux.killPane(created.pane.paneId), true)
  const afterKill = await tmux.listPanes()
  assert.equal(afterKill.ok, true)
  assert.equal(afterKill.running, false)
})
