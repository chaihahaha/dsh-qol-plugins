import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../store.mjs'

test('store round-trips records and artifacts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tmux-jobs-store-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const store = createStore({ root })
  await store.init()
  const record = {
    id: 'tmx-test',
    ownerSessionId: 'session-1',
    state: 'running',
    notification: { id: 'message-1' },
  }
  await store.put(record)
  const loaded = await store.load()
  assert.deepEqual(loaded.records, [record])
  assert.deepEqual(loaded.errors, [])

  await store.writeCommand(record.id, 'echo hi\n')
  await store.writeRunner(record.id, '#!/usr/bin/env bash\nexit 0\n')
  assert.equal((await store.load()).records[0].id, 'tmx-test')

  assert.equal(await store.seedLog(record.id, 'seed\n'), true)
  assert.equal(await store.seedLog(record.id, 'duplicate\n'), false)
  await store.appendLog(record.id, 'tail\n')
  const tail = await store.readLogTail(record.id, 1024)
  assert.equal(tail.text, 'seed\ntail\n')
  assert.equal(tail.truncated, false)

  await store.put({ ...record, state: 'finished' })
  assert.equal((await store.load()).records[0].state, 'finished')
})

test('store ignores corrupt records instead of throwing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tmux-jobs-store-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const store = createStore({ root })
  await store.init()
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(root, 'jobs', 'broken.json'), '{not json')
  await writeFile(join(root, 'jobs', 'bad-id.json'), JSON.stringify({ id: '../escape', ownerSessionId: 's' }))
  const loaded = await store.load()
  assert.deepEqual(loaded.records, [])
  assert.equal(loaded.errors.length, 2)
})
