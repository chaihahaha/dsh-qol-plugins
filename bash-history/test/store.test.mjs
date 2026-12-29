import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createStore, dayOf, sessionDirectoryName } from '../store.mjs'

let workspace

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'bash-history-store-'))
})

after(async () => {
  await rm(workspace, { recursive: true, force: true })
})

/**
 * Build one stored record.
 * @param {number} index - record index used for time and command text.
 * @param {string} cwd - working directory.
 * @param {string[]} [files] - declared files.
 * @returns {object} the record.
 */
function record(index, cwd, files) {
  const at = 1_700_000_000_000 + index * 1000
  return {
    v: 1,
    t: 'bash',
    s: at,
    e: at + 500,
    cwd,
    cmd: `step ${index}`,
    ...files === undefined ? {} : { files },
  }
}

test('records the unsanitized session id beside the log', async () => {
  const root = join(workspace, 'header')
  const store = createStore({ root })
  const sessionId = 'session/with:unsafe chars'
  await store.appendSession(sessionId, [record(0, '/work')])
  const header = JSON.parse(await readFile(join(root, sessionDirectoryName(sessionId), 'session.json'), 'utf8'))
  assert.equal(header.id, sessionId)
  const page = await store.scanSession(sessionId, { maxMatches: 5, maxBytes: 1 << 20, maxMs: 5000 })
  assert.equal(page.sessionId, sessionId)
})

test('finds a producer far outside the recent window', async () => {
  const root = join(workspace, 'deep')
  const store = createStore({ root })
  const sessionId = 'deep-session'
  const cwd = '/work/project'
  const target = `${cwd}/dist/bundle.js`
  const total = 20_000
  const batch = []
  for (let index = 0; index < total; index++) {
    batch.push(record(index, cwd, index === 0 ? [target] : [`${cwd}/tmp/${index}.log`]))
    if (batch.length === 500) {
      await store.appendSession(sessionId, batch.splice(0))
    }
  }
  const storePage = await store.scanSession(sessionId, { maxMatches: 5, maxBytes: 1 << 20, maxMs: 5000 })
  assert.equal(storePage.records.length, 5)
  assert.ok(storePage.complete === false, 'a five-record recent window cannot be complete')

  const found = await store.scanSession(sessionId, {
    order: 'oldest',
    maxMatches: 5,
    maxBytes: 256 << 20,
    maxMs: 30_000,
    prefilter: line => line.includes(JSON.stringify(target)),
    accept: entry => entry.files.some(file => file === target),
  })
  assert.equal(found.records.length, 1)
  assert.equal(found.records[0].cmd, 'step 0')
  assert.equal(found.complete, true)
})

test('splits one batch across day directories', async () => {
  const root = join(workspace, 'days')
  const store = createStore({ root })
  const sessionId = 'day-session'
  const midnight = new Date(2026, 11, 4, 0, 0, 0).getTime()
  const batch = [
    { v: 1, t: 'bash', s: midnight - 1000, e: midnight, cwd: '/work', cmd: 'before midnight' },
    { v: 1, t: 'bash', s: midnight + 1000, e: midnight + 2000, cwd: '/work', cmd: 'after midnight' },
  ]
  await store.appendSession(sessionId, batch)
  const dir = join(root, sessionDirectoryName(sessionId))
  assert.deepEqual((await readdir(dir)).sort(), ['2026-12-03', '2026-12-04', 'session.json'])
  const page = await store.scanSession(sessionId, { maxMatches: 10, maxBytes: 1 << 20, maxMs: 5000 })
  assert.deepEqual(page.records.map(entry => entry.cmd), ['after midnight', 'before midnight'])
})

test('skips whole day directories outside a time window', async () => {
  const root = join(workspace, 'skip')
  const store = createStore({ root })
  const sessionId = 'skip-session'
  const days = [new Date(2026, 10, 1, 12), new Date(2026, 10, 5, 12), new Date(2026, 10, 9, 12)]
  for (const [index, day] of days.entries()) {
    await store.appendSession(sessionId, [
      { v: 1, t: 'bash', s: day.getTime(), e: day.getTime() + 1, cwd: '/work', cmd: `day ${index}` },
    ])
  }
  const page = await store.scanSession(sessionId, {
    since: new Date(2026, 10, 5, 0).getTime(),
    until: new Date(2026, 10, 5, 23, 59).getTime(),
    maxMatches: 10,
    maxBytes: 1 << 20,
    maxMs: 5000,
  })
  assert.deepEqual(page.records.map(entry => entry.cmd), ['day 1'])
  assert.equal(page.filesRead, 1)
})

test('stops at the byte budget instead of reading everything', async () => {
  const root = join(workspace, 'budget')
  const store = createStore({ root })
  const sessionId = 'budget-session'
  const batch = []
  for (let index = 0; index < 2_000; index++) batch.push(record(index, '/work', [`/work/${index}.log`]))
  await store.appendSession(sessionId, batch)
  const page = await store.scanSession(sessionId, {
    order: 'oldest',
    maxMatches: 1_000,
    maxBytes: 64 * 1024,
    maxMs: 5000,
  })
  assert.equal(page.complete, false)
  assert.ok(page.bytes <= 128 * 1024, `bounded bytes, got ${page.bytes}`)
  assert.ok(page.records.length < 2_000)
})

test('keeps the window semantics when filtering by time', async () => {
  const root = join(workspace, 'window')
  const store = createStore({ root })
  const sessionId = 'window-session'
  const batch = []
  for (let index = 0; index < 100; index++) batch.push(record(index, '/work'))
  await store.appendSession(sessionId, batch)
  const since = 1_700_000_000_000 + 50_000
  const page = await store.scanSession(sessionId, { since, maxMatches: 100, maxBytes: 1 << 20, maxMs: 5000 })
  assert.equal(page.records.length, 50)
  assert.equal(page.complete, true)
  assert.ok(page.records.every(entry => entry.s >= since))
})

test('orders sessions by newest log activity, not the session directory mtime', async () => {
  const root = join(workspace, 'activity')
  const store = createStore({ root })
  const old = 'old-but-active'
  const fresh = 'new-but-idle'
  const oldRecord = record(0, '/work')
  const newRecord = record(1, '/work')
  await store.appendSession(old, [oldRecord])
  await store.appendSession(fresh, [newRecord])
  const oldDir = join(root, sessionDirectoryName(old))
  const newDir = join(root, sessionDirectoryName(fresh))
  const oldTime = new Date(Date.now() - 60_000)
  const newTime = new Date(Date.now() - 30_000)
  const oldHeader = join(oldDir, 'session.json')
  const newHeader = join(newDir, 'session.json')
  const oldFile = join(oldDir, dayOf(oldRecord.s), 'commands.jsonl')
  const newFile = join(newDir, dayOf(newRecord.s), 'commands.jsonl')
  await utimes(oldDir, oldTime, oldTime)
  await utimes(newDir, newTime, newTime)
  await utimes(oldHeader, oldTime, oldTime)
  await utimes(newHeader, oldTime, oldTime)
  const now = new Date()
  await utimes(oldFile, now, now)
  await utimes(newFile, oldTime, oldTime)
  const names = await store.listSessionIds({ limit: 10 })
  assert.equal(names[0], sessionDirectoryName(old))
})

test('an exact maxMatches cap is complete for both scan orders', async () => {
  const root = join(workspace, 'exact-matches')
  const store = createStore({ root })
  const sessionId = 'exact-session'
  await store.appendSession(sessionId, [
    record(0, '/work', ['/work/0.log']),
    record(1, '/work', ['/work/1.log']),
    record(2, '/work', ['/work/2.log']),
  ])
  const bounds = { maxBytes: 1 << 20, maxMs: 5000 }
  for (const order of ['newest', 'oldest']) {
    const exact = await store.scanSession(sessionId, { ...bounds, order, maxMatches: 3 })
    assert.equal(exact.records.length, 3, `${order} exact length`)
    assert.equal(exact.complete, true, `${order} exact cap is complete`)
    const short = await store.scanSession(sessionId, { ...bounds, order, maxMatches: 2 })
    assert.equal(short.records.length, 2, `${order} short length`)
    assert.equal(short.complete, false, `${order} omitted match is incomplete`)
  }
})

test('probing an older day distinguishes an exact cap from omitted matches', async () => {
  const root = join(workspace, 'exact-days')
  const store = createStore({ root })
  const sessionId = 'day-cap-session'
  const dayOne = new Date(2026, 10, 1, 12).getTime()
  const dayTwo = new Date(2026, 10, 2, 12).getTime()
  await store.appendSession(sessionId, [
    { v: 1, t: 'bash', s: dayOne, e: dayOne + 1, cwd: '/work', cmd: 'one' },
    { v: 1, t: 'bash', s: dayOne + 1000, e: dayOne + 1001, cwd: '/work', cmd: 'two' },
    { v: 1, t: 'bash', s: dayTwo, e: dayTwo + 1, cwd: '/work', cmd: 'three' },
  ])
  const bounds = { maxBytes: 1 << 20, maxMs: 5000, order: 'newest' }
  const exact = await store.scanSession(sessionId, { ...bounds, maxMatches: 3 })
  assert.equal(exact.records.length, 3)
  assert.equal(exact.complete, true)
  const overflowing = await store.scanSession(sessionId, { ...bounds, maxMatches: 2 })
  assert.equal(overflowing.records.length, 2)
  assert.equal(overflowing.complete, false)
  const filtered = await store.scanSession(sessionId, {
    ...bounds,
    maxMatches: 1,
    accept: entry => entry.s >= dayTwo,
  })
  assert.equal(filtered.records.length, 1)
  assert.equal(filtered.complete, true, 'older day has no accepted matches')
})

test('listSessions reports completeness at the exact limit', async () => {
  const root = join(workspace, 'list-exact')
  const store = createStore({ root })
  await store.appendSession('list-a', [record(0, '/work')])
  await store.appendSession('list-b', [record(1, '/work')])
  const exact = await store.listSessions({ limit: 2 })
  assert.equal(exact.names.length, 2)
  assert.equal(exact.complete, true)
  const limited = await store.listSessions({ limit: 1 })
  assert.equal(limited.names.length, 1)
  assert.equal(limited.complete, false)
  const missing = await createStore({ root: join(workspace, 'does-not-exist') }).listSessions({ limit: 2 })
  assert.deepEqual(missing, { names: [], complete: true })
})

test('scanAllSessions is complete when the cap equals every match', async () => {
  const root = join(workspace, 'all-exact')
  const store = createStore({ root })
  await store.appendSession('scan-a', [record(0, '/work', ['/work/0.log'])])
  await store.appendSession('scan-b', [record(1, '/work', ['/work/1.log'])])
  const bounds = { maxBytes: 1 << 20, maxMs: 5000, maxSessions: 10 }
  const exact = await store.scanAllSessions({ ...bounds, maxMatches: 2 })
  assert.equal(exact.records.length, 2)
  assert.equal(exact.complete, true)
  const short = await store.scanAllSessions({ ...bounds, maxMatches: 1 })
  assert.equal(short.records.length, 1)
  assert.equal(short.complete, false)
  const limited = await store.scanAllSessions({ ...bounds, maxSessions: 1, maxMatches: 2 })
  assert.equal(limited.records.length, 1)
  assert.equal(limited.complete, false, 'an omitted session makes the scan incomplete')

  const singleRoot = join(workspace, 'all-single')
  const single = createStore({ root: singleRoot })
  await single.appendSession('only', [record(0, '/work')])
  const one = await single.scanAllSessions({ ...bounds, maxMatches: 1 })
  assert.equal(one.records.length, 1)
  assert.equal(one.complete, true)
})
