import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startWatcher } from '../watch.mjs'

let workspace

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'bash-history-watch-'))
})

after(async () => {
  await rm(workspace, { recursive: true, force: true })
})

/**
 * Let FSEvents finish registering the watches created immediately before.
 * @returns {Promise<void>} completion.
 */
function watcherReady() {
  return new Promise(resolve => setTimeout(resolve, 100))
}

/**
 * Watch one root with the plugin's defaults.
 * @param {string} root - absolute directory to watch.
 * @param {Record<string, unknown>} [overrides] - fields to replace.
 * @returns {ReturnType<typeof startWatcher>} the watcher.
 */
function watchRoot(root, overrides = {}) {
  return startWatcher({
    roots: [root],
    depth: 3,
    maxDirs: 128,
    skipDirs: ['.git'],
    graceMs: 1000,
    onError: () => {},
    ...overrides,
  })
}

test('reports a file created in the watched root', async () => {
  const directory = join(workspace, 'root')
  await mkdir(directory, { recursive: true })
  const errors = []
  const watcher = watchRoot(directory, { onError: error => errors.push(error) })
  assert.ok(watcher, 'a watcher is returned for an existing directory')
  await watcherReady()
  const target = join(directory, 'out.txt')
  await writeFile(target, 'x')
  const changed = await watcher.stop()
  assert.deepEqual(errors, [])
  assert.ok(changed.includes(target), `expected ${target} in ${JSON.stringify(changed)}`)
})

test('reports a file created below the root, up to the configured depth', async () => {
  const directory = join(workspace, 'nested')
  const nested = join(directory, 'a', 'b')
  await mkdir(nested, { recursive: true })
  const watcher = watchRoot(directory)
  assert.ok(watcher)
  await watcherReady()
  const target = join(nested, 'deep.txt')
  await writeFile(target, 'x')
  const changed = await watcher.stop()
  assert.ok(changed.includes(target), `expected ${target} in ${JSON.stringify(changed)}`)
})

test('ignores a directory deeper than the configured depth', async () => {
  const directory = join(workspace, 'shallow-depth')
  const nested = join(directory, 'a', 'b')
  await mkdir(nested, { recursive: true })
  const watcher = watchRoot(directory, { depth: 1 })
  assert.ok(watcher)
  await watcherReady()
  const target = join(nested, 'too-deep.txt')
  await writeFile(target, 'x')
  const changed = await watcher.stop()
  assert.ok(!changed.includes(target), `did not expect ${target} in ${JSON.stringify(changed)}`)
})

test('does not descend into a skipped directory', async () => {
  const directory = join(workspace, 'skipped')
  const inside = join(directory, '.git', 'objects')
  await mkdir(inside, { recursive: true })
  const watcher = watchRoot(directory)
  assert.ok(watcher)
  await watcherReady()
  const target = join(inside, 'pack')
  await writeFile(target, 'x')
  const changed = await watcher.stop()
  assert.ok(!changed.includes(target), `did not expect ${target} in ${JSON.stringify(changed)}`)
})

test('baselines the entries of every watched directory', async () => {
  const directory = join(workspace, 'baselined')
  const nested = join(directory, 'sub')
  await mkdir(nested, { recursive: true })
  await writeFile(join(directory, 'top.txt'), 'x')
  await writeFile(join(nested, 'inner.txt'), 'x')
  const watcher = watchRoot(directory)
  assert.ok(watcher)
  assert.ok(watcher.baseline.has(join(directory, 'top.txt')))
  assert.ok(watcher.baseline.has(join(nested, 'inner.txt')))
  await watcher.stop()
})

test('stops collecting directories at the configured budget', async () => {
  const directory = join(workspace, 'budget')
  for (const name of ['a', 'b', 'c']) await mkdir(join(directory, name), { recursive: true })
  const watcher = watchRoot(directory, { maxDirs: 1 })
  assert.ok(watcher)
  await watcherReady()
  const target = join(directory, 'a', 'unwatched.txt')
  await writeFile(target, 'x')
  const changed = await watcher.stop()
  assert.ok(!changed.includes(target), `did not expect ${target} in ${JSON.stringify(changed)}`)
})

test('returns no watcher when no directory can be watched', async () => {
  const errors = []
  const watcher = watchRoot(join(workspace, 'missing-directory'), {
    graceMs: 0,
    onError: error => errors.push(error),
  })
  assert.equal(watcher, undefined)
  assert.equal(errors.length, 1)
})

test('stop is idempotent and reports the same paths', async () => {
  const directory = join(workspace, 'idempotent')
  await mkdir(directory, { recursive: true })
  const watcher = watchRoot(directory, { graceMs: 100 })
  assert.ok(watcher)
  await watcherReady()
  const target = join(directory, 'once.txt')
  await writeFile(target, 'x')
  const first = await watcher.stop()
  const second = await watcher.stop()
  assert.deepEqual(first, second)
  assert.ok(first.includes(target))
})

test('baselines entries with both mtime and ctime', async () => {
  const directory = join(workspace, 'baseline-times')
  await mkdir(directory, { recursive: true })
  const existing = join(directory, 'existing.txt')
  await writeFile(existing, 'old')
  const watcher = watchRoot(directory, { graceMs: 0 })
  assert.ok(watcher)
  const entry = watcher.baseline.get(existing)
  assert.ok(entry)
  assert.equal(typeof entry.mtimeMs, 'number')
  assert.equal(typeof entry.ctimeMs, 'number')
  await watcher.stop()
})

test('watches a subdirectory created during the watch and reports a file written inside it', async () => {
  const directory = join(workspace, 'dynamic-subdir')
  await mkdir(directory, { recursive: true })
  const watcher = watchRoot(directory, { graceMs: 300 })
  assert.ok(watcher)
  await watcherReady()
  const nested = join(directory, 'created', 'nested')
  await mkdir(nested, { recursive: true })
  const target = join(nested, 'deep.txt')
  await writeFile(target, 'x')
  const changed = await watcher.stop()
  assert.ok(changed.includes(join(directory, 'created')), 'the new directory is reported')
  assert.ok(changed.includes(target), `expected ${target} in ${JSON.stringify(changed)}`)
})

test('a dynamically created directory respects the depth bound and skip list', async () => {
  const directory = join(workspace, 'dynamic-bounds')
  await mkdir(directory, { recursive: true })
  const watcher = watchRoot(directory, { depth: 1, graceMs: 300 })
  assert.ok(watcher)
  await watcherReady()
  const tooDeep = join(directory, 'a', 'b', 'deep.txt')
  await mkdir(join(directory, 'a', 'b'), { recursive: true })
  await writeFile(tooDeep, 'x')
  const skipped = join(directory, '.git', 'objects', 'pack')
  await mkdir(join(directory, '.git', 'objects'), { recursive: true })
  await writeFile(skipped, 'x')
  const changed = await watcher.stop()
  assert.ok(changed.includes(join(directory, 'a')), 'the level-one directory is reported')
  assert.ok(!changed.includes(tooDeep), `depth 1 must not report ${tooDeep}: ${JSON.stringify(changed)}`)
  assert.ok(!changed.includes(skipped), `skipDirs must not report ${skipped}: ${JSON.stringify(changed)}`)
})

test('newly created directories obey the directory budget', async () => {
  const directory = join(workspace, 'dynamic-budget')
  await mkdir(directory, { recursive: true })
  const watcher = watchRoot(directory, { maxDirs: 1, graceMs: 200 })
  assert.ok(watcher)
  await watcherReady()
  const nested = join(directory, 'created')
  await mkdir(nested, { recursive: true })
  const target = join(nested, 'out.txt')
  await writeFile(target, 'x')
  const changed = await watcher.stop()
  assert.ok(changed.includes(nested), 'the new directory itself is still reported')
  assert.ok(!changed.includes(target), `the budget of one directory excludes ${target}: ${JSON.stringify(changed)}`)
})
