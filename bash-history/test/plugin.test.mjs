import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { apply } from '../index.mjs'
import { formatBytes } from '../query.mjs'
import { createStore, dayOf } from '../store.mjs'

let workspace

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'bash-history-test-'))
})

after(async () => {
  await rm(workspace, { recursive: true, force: true })
})

/**
 * Build a context stub that exposes only what the plugin uses.
 * @param {{ jobs?: any }} [options] - optional job registry.
 * @returns {{ctx: any, listeners: Map<string, Function[]>, tools: any[],
 *   contributors: any[]}} the harness.
 */
function createContext(options = {}) {
  const jobs = options.jobs
  const listeners = new Map()
  const tools = []
  const disposers = []
  const contributors = []
  const services = new Map()
  const shellEnv = {
    register(contributor) {
      contributors.push(contributor)
      return () => {
        const index = contributors.indexOf(contributor)
        if (index >= 0) contributors.splice(index, 1)
      }
    },
  }
  const ctx = {
    jobs,
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    get(name) {
      if (services.has(name)) return services.get(name)
      if (name === 'shellEnv') return shellEnv
      if (name === 'jobs') return jobs
      return undefined
    },
    provide(name, value) {
      if (services.has(name)) throw new Error(`service ${name} already provided`)
      services.set(name, value)
      return () => services.delete(name)
    },
    inject(dependencies, callback) {
      if (dependencies.includes('jobs') && jobs !== undefined) callback(ctx)
      return () => {}
    },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
    effect(body) {
      disposers.push(body())
      return () => {}
    },
    logger: { info() {}, warn() {} },
    async dispose() {
      for (const dispose of disposers.splice(0)) await dispose()
    },
  }
  return { ctx, listeners, tools, contributors, services }
}

/**
 * Build a minimal job registry for background-call tests.
 * @returns {any} a jobs service whose events end a tracked background call.
 */
function createJobs() {
  const listeners = new Set()
  const views = new Map()
  return {
    events: {
      subscribe(_filter, listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    get(id) {
      const view = views.get(id)
      if (view === undefined) throw new Error(`unknown job ${id}`)
      return view
    },
    start(view) {
      views.set(view.id, view)
    },
    settle(view) {
      views.set(view.id, view)
      for (const listener of listeners) listener({ type: 'settled', job: view, cause: 'producer', awaited: false })
    },
  }
}

/**
 * Build one tool execution for a session.
 * @param {{command: string, workdir?: string}} args - model arguments.
 * @param {string} project - session directory.
 * @param {string} [callId] - call identity.
 * @returns {any} the execution object.
 */
function execution(args, project, callId = 'call-1') {
  return {
    name: 'bash',
    callId,
    arguments: { description: 'test', ...args },
    agent: { session: { seq: 42, header: { id: 'session-1', cwd: project } } },
  }
}

/**
 * Record one completed call through the plugin's listeners.
 * @param {Map<string, Function[]>} listeners - registered listeners.
 * @param {any} exec - tool execution.
 * @param {object} value - canonical bash result value.
 * @param {() => Promise<void>} [effect] - the filesystem change the command
 *   makes; it runs after the start timestamp is taken and before the result, as
 *   the real command would.
 * @returns {Promise<void>} completion.
 */
async function recordCall(listeners, exec, value, effect) {
  for (const handler of listeners.get('tools/execute') ?? []) await handler(exec, async () => ({}))
  // Give inotify/FSEvents a moment to register before the command writes.
  await new Promise(resolve => setTimeout(resolve, 100))
  if (effect !== undefined) await effect()
  for (const handler of listeners.get('tools/result') ?? []) {
    handler(exec, { isError: false, value: { kind: 'foreground', timedOut: false, aborted: false, ...value } })
  }
}

/**
 * Poll for a file to appear.
 * @param {string} path - file path.
 * @param {number} [timeoutMs] - deadline.
 * @returns {Promise<string>} the file text.
 */
async function waitForText(path, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8')
    } catch {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  throw new Error(`timed out waiting for ${path}`)
}

/**
 * Poll until a record file holds at least `count` records.
 * @param {string} path - record file path.
 * @param {number} count - records to wait for.
 * @param {number} [timeoutMs] - deadline.
 * @returns {Promise<any[]>} the parsed records.
 */
async function waitForRecords(path, count, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const lines = (await readFile(path, 'utf8')).trim().split('\n').filter(line => line !== '')
      if (lines.length >= count) return lines.map(line => JSON.parse(line))
    } catch {
      // The record file does not exist yet.
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${count} record(s) in ${path}`)
}

test('rejects an invalid queue depth', () => {
  const { ctx } = createContext()
  assert.throws(() => apply(ctx, { maxQueuedRecords: 0 }), /maxQueuedRecords/)
})

test('records commands with their directory, status, and produced files', async () => {
  const project = join(workspace, 'project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const canonical = await realpath(project)
  const root = join(workspace, 'history')
  const { ctx, listeners, tools } = createContext()
  apply(ctx, { root, maxTrackedFiles: 8, watchGraceMs: 1000 })

  const exec = execution({ command: 'touch produced.txt' }, project)
  await recordCall(listeners, exec, { cwd: project, exitCode: 0 }, async () => {
    await writeFile(join(project, 'produced.txt'), 'hello')
  })

  const recordFile = join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl')
  const text = await waitForText(recordFile)
  const records = text.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(records.length, 1)
  assert.equal(records[0].cmd, 'touch produced.txt')
  assert.equal(records[0].cwd, canonical)
  assert.equal(records[0].x, 0)
  assert.deepEqual(records[0].files, [join(canonical, 'produced.txt')])
  assert.ok(records[0].s <= records[0].e)
  assert.equal(records[0].q, 42)

  const tool = tools.find(entry => entry.name === 'bash_history')
  assert.ok(tool, 'the bash_history tool is registered')

  const listed = await tool.execute({ action: 'list' }, exec)
  assert.match(listed, /touch produced\.txt/)
  assert.match(listed, /produced\.txt/)
  assert.match(listed, /seq 42/)
  assert.match(listed, /session_event_read \{"session_id":"session-1","seq":42/)

  const attributed = await tool.execute({ action: 'file', path: 'produced.txt' }, exec)
  assert.match(attributed, /touch produced\.txt/)
  assert.match(attributed, /written by 1 command/)

  const searched = await tool.execute({ action: 'search', query: 'TOUCH' }, exec)
  assert.match(searched, /touch produced\.txt/)

  const stats = await tool.execute({ action: 'stats' }, exec)
  assert.match(stats, /this session: 1 command/)

  await ctx.dispose()
})

test('attributes a file written below the session directory by the shell', async () => {
  const project = join(workspace, 'subdirectory-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(join(project, 'runs', 'step'), { recursive: true })
  const canonical = await realpath(project)
  const root = join(workspace, 'subdirectory-history')
  const { ctx, listeners } = createContext()
  apply(ctx, { root, pythonHook: false, watchGraceMs: 1000 })

  const exec = execution({ command: 'tar czf runs/step/out.tgz .' }, project)
  await recordCall(listeners, exec, { cwd: project, exitCode: 0 }, async () => {
    await writeFile(join(project, 'runs', 'step', 'out.tgz'), 'archive')
  })

  const text = await waitForText(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'))
  const records = text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(records[0].files, [join(canonical, 'runs', 'step', 'out.tgz')])

  await ctx.dispose()
})

test('records a failed call without a canonical value', async () => {
  const project = join(workspace, 'failed-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const root = join(workspace, 'history-failed')
  const { ctx, listeners } = createContext()
  apply(ctx, { root })
  const canonical = await realpath(project)
  const exec = execution({ command: 'false' }, project)
  for (const handler of listeners.get('tools/execute') ?? []) await handler(exec, async () => ({}))
  for (const handler of listeners.get('tools/result') ?? []) {
    handler(exec, { isError: true, error: { message: 'failed', info: { code: 'TOOL_FAILED' } }, content: [] })
  }
  const text = await waitForText(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'))
  const record = JSON.parse(text.trim())
  assert.equal(record.cmd, 'false')
  assert.equal(record.cwd, canonical)
  assert.equal(record.err, 'TOOL_FAILED')
  await ctx.dispose()
})

test('ignores tools outside the configured set', async () => {
  const root = join(workspace, 'history-ignored')
  const { ctx, listeners } = createContext()
  apply(ctx, { root })
  const exec = { ...execution({ command: 'ls' }, workspace), name: 'read' }
  for (const handler of listeners.get('tools/execute') ?? []) await handler(exec, async () => ({}))
  for (const handler of listeners.get('tools/result') ?? []) handler(exec, { isError: false, value: {} })
  await new Promise(resolve => setTimeout(resolve, 100))
  await assert.rejects(readFile(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl')), /ENOENT/)
  await ctx.dispose()
})

test('flushes queued records on dispose', async () => {
  const project = join(workspace, 'flush-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const root = join(workspace, 'history-flush')
  const { ctx, listeners } = createContext()
  apply(ctx, { root })
  const exec = execution({ command: 'echo flushed > flushed.txt' }, project)
  for (const handler of listeners.get('tools/execute') ?? []) await handler(exec, async () => ({}))
  for (const handler of listeners.get('tools/result') ?? []) {
    handler(exec, { isError: false, value: { kind: 'foreground', cwd: project, exitCode: 0 } })
  }
  await ctx.dispose()
  const text = await readFile(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'), 'utf8')
  assert.match(text, /echo flushed/)
})

test('rejects malformed tool arguments', async () => {
  const root = join(workspace, 'history-args')
  const { ctx, tools } = createContext()
  apply(ctx, { root })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'ls' }, workspace)
  await assert.rejects(tool.execute({ action: 'nope' }, exec), /action must be one of/)
  await assert.rejects(tool.execute({ action: 'search' }, exec), /query is required/)
  await assert.rejects(tool.execute({ action: 'list', limit: 0 }, exec), /limit must be an integer/)
  await assert.rejects(tool.execute({ action: 'list', extra: 1 }, exec), /unknown argument/)
  await ctx.dispose()
})

/**
 * Seed one session's stored history directly.
 * @param {string} root - history root.
 * @param {string} sessionId - durable session id.
 * @param {number} count - how many commands to write.
 * @param {(index: number) => string[]} files - declared files per command.
 * @returns {Promise<void>} completion.
 */
async function seed(root, sessionId, count, files) {
  const store = createStore({ root })
  const cwd = '/work/project'
  const batch = []
  for (let index = 0; index < count; index++) {
    const at = 1_700_000_000_000 + index * 1000
    batch.push({ v: 1, t: 'bash', s: at, e: at + 10, cwd, cmd: `step ${index}`, q: 1000 + index, files: files(index) })
    if (batch.length === 500) await store.appendSession(sessionId, batch.splice(0))
  }
  if (batch.length > 0) await store.appendSession(sessionId, batch)
}

test('lists the newest commands, not the oldest', async () => {
  const root = join(workspace, 'history-newest')
  await seed(root, 'session-1', 300, index => [`/work/project/out/${index}.log`])
  const { ctx, tools } = createContext()
  apply(ctx, { root })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const listed = await tool.execute({ action: 'list', limit: 3 }, exec)
  const order = [...listed.matchAll(/\$ step (\d+)/g)].map(match => Number(match[1]))
  assert.deepEqual(order, [299, 298, 297])
  await ctx.dispose()
})

test('attributes a file whose producer is far outside the recent window', async () => {
  const root = join(workspace, 'history-deep')
  const target = '/work/project/dist/bundle.js'
  await seed(root, 'session-1', 5_000, index => index === 0 ? [target] : [`/work/project/tmp/${index}.log`])
  const { ctx, tools } = createContext()
  apply(ctx, { root })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const answer = await tool.execute({ action: 'file', path: 'dist/bundle.js' }, exec)
  assert.match(answer, /written by 1 command\b/)
  assert.doesNotMatch(answer, /matched by file name/)
  assert.match(answer, /step 0/)
  assert.match(answer, /seq 1000/)
  assert.match(answer, /session_event_read/)
  await ctx.dispose()
})

test('answers a query for a file that degrades to a recorded directory', async () => {
  const root = join(workspace, 'history-cover')
  const store = createStore({ root })
  const at = 1_700_000_000_000
  await store.appendSession('session-1', [{
    v: 1, t: 'bash', s: at, e: at + 5, cwd: '/work/project', cmd: 'python3 run.py', q: 7, x: 0,
    files: ['/work/project/runs/exp1/'],
  }])
  const { ctx, tools } = createContext()
  apply(ctx, { root })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const answer = await tool.execute({ action: 'file', path: 'runs/exp1/step_2.pt' }, exec)
  assert.match(answer, /written by 1 command/)
  assert.match(answer, /python3 run\.py/)
  assert.match(answer, /→ runs\/exp1\//)
  await ctx.dispose()
})

test('searches command text across the whole stored history', async () => {
  const root = join(workspace, 'history-search')
  await seed(root, 'session-1', 5_000, index => [`/work/project/tmp/${index}.log`])
  const { ctx, tools } = createContext()
  apply(ctx, { root })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const answer = await tool.execute({ action: 'search', query: 'step 0' }, exec)
  assert.match(answer, /\$ step 0\b/)
  await ctx.dispose()
})

test('records each run that overwrites the same output of a script', async () => {
  const project = join(workspace, 'overwrite-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  await writeFile(join(project, 'train.py'), 'CKPT = "ckpt/model.pt"\n')
  const root = join(workspace, 'history-overwrite')
  const { ctx, listeners, tools, contributors } = createContext()
  apply(ctx, { root, maxTrackedFiles: 8 })
  const hook = contributors.find(entry => entry.name === 'bash-history')
  assert.ok(hook, 'the plugin registers a shell-environment contributor')
  const target = join(await realpath(project), 'ckpt', 'model.pt')

  const run = async step => {
    const exec = execution({ command: 'python train.py' }, project, `call-${step}`)
    await recordCall(listeners, exec, { cwd: project, exitCode: 0 }, async () => {
      await mkdir(join(project, 'ckpt'), { recursive: true })
      await writeFile(target, `weights ${step}`)
      const trace = hook.resolve(exec).DSH_TRACE_FILE
      assert.ok(trace, 'each call gets its own trace file')
      await writeFile(trace, `${JSON.stringify({ p: target })}\n`)
    })
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  await run('first')
  await run('second')

  const records = await waitForRecords(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'), 2)
  const tool = tools.find(entry => entry.name === 'bash_history')
  const answer = await tool.execute({ action: 'file', path: 'ckpt/model.pt' }, execution({ command: 'true' }, project))
  await ctx.dispose()

  assert.equal(records.length, 2)
  for (const record of records) {
    assert.deepEqual(record.files, [target], 'the overwritten file is recorded on every run')
    assert.ok(!record.files.includes(join(project, 'train.py')), 'the script is read, not produced')
  }
  assert.match(answer, /written by 2 commands \(newest first\)/)
})

test('traces a real python3 run through the injected environment', {
  skip: spawnSync('python3', ['--version']).status === 0 ? false : 'python3 is not installed',
}, async () => {
  const project = join(workspace, 'real-python-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const root = join(workspace, 'history-real-python')
  const { ctx, listeners, contributors } = createContext()
  apply(ctx, { root, maxTrackedFiles: 8 })
  const hook = contributors.find(entry => entry.name === 'bash-history')
  const exec = execution({ command: 'python3 train.py' }, project, 'call-real')
  const target = join(await realpath(project), 'ckpt', 'model.pt')

  await recordCall(listeners, exec, { cwd: project, exitCode: 0 }, async () => {
    // `apply` put the hook directory on PYTHONPATH, and the contributor named
    // the trace file, so this is the environment the harness really produces.
    const trace = hook.resolve(exec).DSH_TRACE_FILE
    const child = spawnSync('python3', ['-c', [
      'import os',
      'os.makedirs("ckpt", exist_ok=True)',
      'open("ckpt/model.pt", "w").write("weights")',
    ].join('\n')], { cwd: project, env: { ...process.env, DSH_TRACE_FILE: trace }, encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
  })

  const text = await waitForText(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'))
  const record = JSON.parse(text.trim())
  assert.deepEqual(record.files, [target])
  await ctx.dispose()
})

test('traces the files a real Python program writes end to end', async () => {
  const project = join(workspace, 'python-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const root = join(workspace, 'history-python')
  const { ctx, listeners, contributors } = createContext()
  apply(ctx, { root, maxTrackedFiles: 8 })
  const hook = contributors.find(entry => entry.name === 'bash-history')
  const exec = execution({ command: 'python3 run.py' }, project, 'call-python')
  const target = join(await realpath(project), 'out', 'result.json')

  await recordCall(listeners, exec, { cwd: project, exitCode: 0 }, async () => {
    const trace = hook.resolve(exec).DSH_TRACE_FILE
    await mkdir(join(project, 'out'), { recursive: true })
    await writeFile(target, '{}')
    await writeFile(trace, `${JSON.stringify({ p: target })}\n`)
  })

  const text = await waitForText(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'))
  const record = JSON.parse(text.trim())
  assert.deepEqual(record.files, [target], 'the exact file replaces the directory the watcher saw')
  await ctx.dispose()
})

test('reports when a file has no attribution and how far it scanned', async () => {
  const root = join(workspace, 'history-miss')
  await seed(root, 'session-1', 20, index => [`/work/project/tmp/${index}.log`])
  const { ctx, tools } = createContext()
  apply(ctx, { root })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const answer = await tool.execute({ action: 'file', path: 'never/declared.txt' }, exec)
  assert.match(answer, /No recorded command/)
  assert.match(answer, /whole stored history was scanned/)
  assert.match(answer, /session_event_search/)
  await ctx.dispose()
})

test('file lookup ignores records that never wrote a file', async () => {
  const root = join(workspace, 'history-missing-files')
  const store = createStore({ root })
  const at = 1_700_000_000_000
  const target = '/work/project/out.txt'
  await store.appendSession('session-1', [
    { v: 1, t: 'bash', s: at, e: at + 5, cwd: '/work/project', cmd: `cat ${target}`, q: 1, x: 0 },
    { v: 1, t: 'bash', s: at + 1000, e: at + 1005, cwd: '/work/project', cmd: 'python write.py', q: 2, x: 0, files: [target] },
    { v: 1, t: 'bash', s: at + 2000, e: at + 2005, cwd: '/work/project', cmd: 'ls model.pt', q: 3, x: 0 },
  ])
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const exact = await tool.execute({ action: 'file', path: 'out.txt' }, exec)
  assert.match(exact, /python write\.py/)
  assert.doesNotMatch(exact, /cat \/work\/project\/out\.txt/)
  assert.match(exact, /written by 1 command/)
  const fallback = await tool.execute({ action: 'file', path: 'model.pt' }, exec)
  assert.match(fallback, /No recorded command/)
  await ctx.dispose()
})

test('matches a recorded directory by exact path', async () => {
  const root = join(workspace, 'history-directory-exact')
  const store = createStore({ root })
  const at = 1_700_000_000_000
  await store.appendSession('session-1', [{
    v: 1, t: 'bash', s: at, e: at + 5, cwd: '/work/project', cmd: 'python run.py', q: 7, x: 0,
    files: ['/work/project/runs/exp1/'],
  }])
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const answer = await tool.execute({ action: 'file', path: 'runs/exp1' }, exec)
  assert.match(answer, /python run\.py/)
  assert.match(answer, /written by 1 command/)
  assert.doesNotMatch(answer, /matched by file name/)
  await ctx.dispose()
})

test('file lookup resolves a symlinked session directory', { skip: process.platform === 'win32' ? 'symlinks need privileges' : false }, async () => {
  const root = join(workspace, 'history-symlink')
  const realProject = join(workspace, 'real-project')
  await mkdir(realProject, { recursive: true })
  const canonical = await realpath(realProject)
  await writeFile(join(canonical, 'out.txt'), 'x')
  const linkProject = join(workspace, 'link-project')
  await rm(linkProject, { recursive: true, force: true })
  await symlink(realProject, linkProject)
  const at = 1_700_000_000_000
  const store = createStore({ root })
  await store.appendSession('session-1', [
    { v: 1, t: 'bash', s: at, e: at + 5, cwd: canonical, cmd: 'python make.py', q: 1, x: 0, files: [join(canonical, 'out.txt')] },
    { v: 1, t: 'bash', s: at + 1000, e: at + 1005, cwd: '/other', cmd: 'touch out.txt', q: 2, x: 0, files: ['/other/out.txt'] },
  ])
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, linkProject)
  const answer = await tool.execute({ action: 'file', path: 'out.txt' }, exec)
  assert.match(answer, /python make\.py/)
  assert.doesNotMatch(answer, /touch out\.txt/)
  assert.doesNotMatch(answer, /matched by file name/)
  await ctx.dispose()
})

test('tracks writes that continue after a background call returns', async () => {
  const project = join(workspace, 'background-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const canonical = await realpath(project)
  const root = join(workspace, 'history-background')
  const jobs = createJobs()
  const { ctx, listeners, tools, contributors } = createContext({ jobs })
  apply(ctx, { root, maxTrackedFiles: 8, watchGraceMs: 250 })
  const hook = contributors.find(entry => entry.name === 'bash-history')
  assert.ok(hook)
  const exec = execution({ command: 'python train.py' }, project, 'call-bg')
  const startedAt = Date.now()
  await recordCall(listeners, exec, { kind: 'background', jobId: 'bash-bg', cwd: project }, async () => {
    jobs.start({
      id: 'bash-bg', kind: 'bash', owner: 'session-1', status: 'running', label: 'python',
      startedAt, output: { total: 0, earliest: 0 },
    })
    const trace = hook.resolve(exec).DSH_TRACE_FILE
    await writeFile(join(project, 'initial.txt'), 'a')
    await writeFile(trace, `${JSON.stringify({ p: join(canonical, 'initial.txt') })}\n`)
  })
  const recordFile = join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl')
  await waitForRecords(recordFile, 1)
  const trace = hook.resolve(exec).DSH_TRACE_FILE
  await writeFile(join(project, 'late.txt'), 'b')
  await appendFile(trace, `${JSON.stringify({ p: join(canonical, 'late.txt') })}\n`)
  const finishedAt = Date.now()
  jobs.settle({
    id: 'bash-bg', kind: 'bash', owner: 'session-1', status: 'completed', label: 'python',
    startedAt, finishedAt, detail: 'exit code: 0', output: { total: 0, earliest: 0 },
  })
  const records = await waitForRecords(recordFile, 2)
  assert.equal(records[0].id, 'call-bg')
  assert.equal(records[0].u, undefined)
  assert.equal(records[0].bg, 1)
  assert.ok(records[0].files.includes(join(canonical, 'initial.txt')))
  assert.equal(records[1].id, 'call-bg')
  assert.equal(records[1].u, 1)
  assert.equal(records[1].x, 0)
  assert.equal(records[1].e, finishedAt)
  assert.ok(records[1].files.includes(join(canonical, 'initial.txt')))
  assert.ok(records[1].files.includes(join(canonical, 'late.txt')))
  const tool = tools.find(entry => entry.name === 'bash_history')
  const listed = await tool.execute({ action: 'list' }, exec)
  assert.equal((listed.match(/python train\.py/g) ?? []).length, 1)
  assert.match(listed, /1 most recent command/)
  const attributed = await tool.execute({ action: 'file', path: 'late.txt' }, exec)
  assert.match(attributed, /python train\.py/)
  assert.match(attributed, /written by 1 command/)
  await ctx.dispose()
})

test('keeps trace files inside the configured directory for unsafe session ids', async () => {
  const root = join(workspace, 'history-trace-safe')
  const traceDir = join(workspace, 'trace-safe')
  const { ctx, contributors } = createContext()
  apply(ctx, { root, traceDir })
  const hook = contributors.find(entry => entry.name === 'bash-history')
  const exec = execution({ command: 'true' }, workspace)
  exec.agent.session.header.id = '../escape'
  const trace = hook.resolve(exec).DSH_TRACE_FILE
  assert.equal(dirname(dirname(trace)), traceDir)
  await ctx.dispose()
})

test('omits the conversation pointer when no session reader is available', async () => {
  const root = join(workspace, 'history-no-reader')
  const store = createStore({ root })
  const at = 1_700_000_000_000
  await store.appendSession('session-1', [
    { v: 1, t: 'bash', s: at, e: at + 5, cwd: '/work/project', cmd: 'true', q: 42, x: 0 },
  ])
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false })
  ctx.tools.get = () => undefined
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const listed = await tool.execute({ action: 'list' }, exec)
  assert.match(listed, /seq 42/)
  assert.doesNotMatch(listed, /conversation:/)
  await ctx.dispose()
})

test('precreates an empty trace file before the command starts', async () => {
  const root = join(workspace, 'history-trace-precreate')
  const traceDir = join(workspace, 'trace-precreate')
  const { ctx, contributors } = createContext()
  apply(ctx, { root, traceDir })
  const hook = contributors.find(entry => entry.name === 'bash-history')
  const exec = execution({ command: 'true' }, workspace)
  const trace = hook.resolve(exec).DSH_TRACE_FILE
  assert.ok(trace)
  assert.equal(await readFile(trace, 'utf8'), '', 'the trace exists and starts empty')
  await ctx.dispose()
})

test('records an overwrite that preserves the old mtime but advances ctime', async () => {
  const project = join(workspace, 'ctime-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const canonical = await realpath(project)
  const target = join(canonical, 'weights.bin')
  const untouched = join(canonical, 'untouched.txt')
  await writeFile(target, 'old')
  await writeFile(untouched, 'same')
  const oldTime = new Date(Date.now() - 120_000)
  await utimes(target, oldTime, oldTime)
  await utimes(untouched, oldTime, oldTime)
  const root = join(workspace, 'history-ctime')
  const { ctx, listeners } = createContext()
  apply(ctx, { root, pythonHook: false, watchGraceMs: 350 })
  const exec = execution({ command: 'cp -p source weights.bin' }, project)
  await recordCall(listeners, exec, { cwd: project, exitCode: 0 }, async () => {
    await writeFile(target, 'new')
    await utimes(target, oldTime, oldTime)
  })
  const text = await waitForText(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'))
  const record = JSON.parse(text.trim())
  assert.ok(record.files.includes(target), `ctime overwrite was recorded: ${JSON.stringify(record.files)}`)
  assert.ok(!record.files.includes(untouched), 'untouched baseline entry is filtered out')
  await ctx.dispose()
})

test('records a file written inside a subdirectory created by the command', async () => {
  const project = join(workspace, 'dynamic-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const canonical = await realpath(project)
  const root = join(workspace, 'history-dynamic-subdir')
  const { ctx, listeners } = createContext()
  apply(ctx, { root, pythonHook: false, watchGraceMs: 400 })
  const target = join(canonical, 'created', 'nested', 'out.txt')
  const exec = execution({ command: 'mkdir -p created/nested && touch created/nested/out.txt' }, project)
  await recordCall(listeners, exec, { cwd: project, exitCode: 0 }, async () => {
    await mkdir(join(project, 'created', 'nested'), { recursive: true })
    await writeFile(target, 'x')
  })
  const text = await waitForText(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'))
  const record = JSON.parse(text.trim())
  assert.ok(record.files.includes(target), `dynamic subdir write was recorded: ${JSON.stringify(record.files)}`)
  await ctx.dispose()
})

test('exposes a bashHistory service that tracks an explicit tmux job through finish', async () => {
  const project = join(workspace, 'tmux-history-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const canonical = await realpath(project)
  const root = join(workspace, 'history-tmux-explicit')
  const traceDir = join(workspace, 'trace-tmux-explicit')
  const { ctx, services, tools } = createContext()
  apply(ctx, { root, traceDir, pythonHook: true, watchGraceMs: 400 })
  const history = services.get('bashHistory')
  assert.ok(history, 'the bashHistory service is provided')

  const startedAt = Date.now()
  const target = join(canonical, 'out', 'result.pt')
  const begun = history.beginTmuxJob({
    jobId: 'tmx-j1',
    sessionId: 'session-1',
    callId: 'call-tmux-1',
    toolName: 'tmux_jobs',
    command: 'python train.py',
    cwd: project,
    startedAt,
    ownerSeq: 42,
    trace: true,
    writeBase: false,
  })
  assert.ok(begun.env, 'begin returns runner environment')
  assert.equal(begun.env.DSH_TRACE_FILE, begun.tracePath)
  assert.ok(begun.env.PYTHONPATH.split(delimiter).some(entry => entry.replace(/\/$/, '').endsWith('/hook')), begun.env.PYTHONPATH)
  assert.equal(await readFile(begun.tracePath, 'utf8'), '', 'the tmux trace file is precreated')
  assert.equal(dirname(dirname(begun.tracePath)), traceDir)

  await mkdir(join(project, 'out'), { recursive: true })
  await writeFile(target, 'weights')
  await appendFile(begun.tracePath, `${JSON.stringify({ p: target })}\n`)
  history.markTmuxJobStarted('tmx-j1')
  const recordFile = join(root, 'session-1', dayOf(startedAt), 'commands.jsonl')
  const baseRecords = await waitForRecords(recordFile, 1)
  assert.equal(baseRecords[0].u, undefined)
  assert.equal(baseRecords[0].bg, 1)
  assert.equal(baseRecords[0].job, 'tmx-j1')
  assert.equal(baseRecords[0].id, 'call-tmux-1')
  assert.equal(baseRecords[0].t, 'tmux_jobs')
  assert.equal(baseRecords[0].q, 42)
  assert.ok(baseRecords[0].files.includes(target))

  await new Promise(resolve => setTimeout(resolve, 100))
  const late = join(canonical, 'late.txt')
  await writeFile(late, 'late')
  await new Promise(resolve => setTimeout(resolve, 100))
  const endedAt = Date.now()
  history.endTmuxJob('tmx-j1', { endedAt, exitCode: 0 })
  const records = await waitForRecords(recordFile, 2)
  const update = records[1]
  assert.equal(update.u, 1)
  assert.equal(update.x, 0)
  assert.equal(update.e, endedAt)
  assert.equal(update.id, 'call-tmux-1')
  assert.ok(update.files.includes(target))
  assert.ok(update.files.includes(late), `late write included: ${JSON.stringify(update.files)}`)
  await assert.rejects(readFile(begun.tracePath), /ENOENT/, 'the trace is deleted after the final update')

  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, project)
  const listed = await tool.execute({ action: 'list', limit: 1 }, exec)
  assert.equal((listed.match(/python train\.py/g) ?? []).length, 1)
  assert.match(listed, /1 most recent command/)
  assert.match(listed, /background tmx-j1/)
  assert.match(listed, /late\.txt/)
  await ctx.dispose()
})

test('abortTmuxJob removes tracking and its precreated trace without recording', async () => {
  const project = join(workspace, 'tmux-abort-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const root = join(workspace, 'history-tmux-abort')
  const traceDir = join(workspace, 'trace-tmux-abort')
  const { ctx, services } = createContext()
  apply(ctx, { root, traceDir, pythonHook: true, watchGraceMs: 100 })
  const history = services.get('bashHistory')
  const begun = history.beginTmuxJob({
    jobId: 'tmx-abort',
    sessionId: 'session-1',
    command: 'true',
    cwd: project,
    startedAt: Date.now(),
    trace: true,
    writeBase: false,
  })
  assert.ok(begun.tracePath)
  await readFile(begun.tracePath, 'utf8')
  history.abortTmuxJob('tmx-abort')
  await assert.rejects(readFile(begun.tracePath), /ENOENT/)
  await ctx.dispose()
  await assert.rejects(readFile(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl')), /ENOENT/)
})

test('resumeTmuxJob appends to an existing trace and keeps earlier paths', async () => {
  const project = join(workspace, 'tmux-resume-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const canonical = await realpath(project)
  const earlier = join(canonical, 'earlier.pt')
  const later = join(canonical, 'later.pt')
  await writeFile(earlier, 'old')
  const tracePath = join(workspace, 'resume-trace.jsonl')
  await writeFile(tracePath, `${JSON.stringify({ p: earlier })}\n`)
  const root = join(workspace, 'history-tmux-resume')
  const { ctx, services } = createContext()
  apply(ctx, { root, pythonHook: true, watchGraceMs: 150 })
  const history = services.get('bashHistory')
  const begun = history.beginTmuxJob({
    jobId: 'tmx-resume',
    sessionId: 'session-1',
    command: 'python long.py',
    cwd: project,
    startedAt: Date.now() - 1000,
    trace: true,
    tracePath,
    resume: true,
    writeBase: false,
  })
  assert.equal(begun.tracePath, tracePath)
  assert.equal(await readFile(tracePath, 'utf8'), `${JSON.stringify({ p: earlier })}\n`,
    'resume preserves the trace written before the restart')
  await writeFile(later, 'new')
  await appendFile(tracePath, `${JSON.stringify({ p: later })}\n`)
  history.endTmuxJob('tmx-resume', { endedAt: Date.now(), exitCode: 1 })
  const records = await waitForRecords(join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl'), 1)
  assert.equal(records[0].id, 'tmx-resume')
  assert.equal(records[0].u, 1)
  assert.equal(records[0].x, 1)
  assert.ok(records[0].files.includes(earlier))
  assert.ok(records[0].files.includes(later))
  await assert.rejects(readFile(tracePath), /ENOENT/)
  await ctx.dispose()
})

test('coalesces an auto-adopted tmux job with its original shell call even when it ended earlier', async () => {
  const project = join(workspace, 'tmux-adopt-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const canonical = await realpath(project)
  const root = join(workspace, 'history-tmux-adopt')
  const { ctx, listeners, tools, services } = createContext()
  apply(ctx, { root, pythonHook: false, watchGraceMs: 350 })
  const history = services.get('bashHistory')
  const command = "tmux new-session -d -s adopted 'python train.py'"
  const exec = execution({ command }, project, 'call-adopt')
  await recordCall(listeners, exec, { cwd: project, exitCode: 0 }, async () => {
    await writeFile(join(project, 'early.txt'), 'a')
  })
  const recordFile = join(root, 'session-1', dayOf(Date.now()), 'commands.jsonl')
  const [base] = await waitForRecords(recordFile, 1)
  assert.equal(base.id, 'call-adopt')
  assert.ok(base.files.includes(join(canonical, 'early.txt')))

  history.beginTmuxJob({
    jobId: 'tmx-adopted',
    sessionId: 'session-1',
    callId: 'call-adopt',
    toolName: 'bash',
    command,
    cwd: project,
    startedAt: base.e - 5000,
    ownerSeq: 42,
    trace: false,
    writeBase: false,
  })
  await new Promise(resolve => setTimeout(resolve, 100))
  const late = join(canonical, 'late.txt')
  await writeFile(late, 'b')
  await new Promise(resolve => setTimeout(resolve, 100))
  history.endTmuxJob('tmx-adopted', { endedAt: base.e - 1000, exitCode: 0 })
  const records = await waitForRecords(recordFile, 2)
  assert.equal(records[1].u, 1)
  assert.ok(records[1].e < base.e, 'the update end time is earlier than the base record end time')

  const tool = tools.find(entry => entry.name === 'bash_history')
  const listed = await tool.execute({ action: 'list', limit: 1 }, execution({ command: 'true' }, project))
  assert.equal((listed.match(/tmux new-session/g) ?? []).length, 1)
  assert.match(listed, /1 most recent command/)
  assert.match(listed, /background tmx-adopted/)
  assert.match(listed, /early\.txt/)
  assert.match(listed, /late\.txt/)
  assert.doesNotMatch(listed, /more history exists/)

  const attributed = await tool.execute({ action: 'file', path: 'late.txt', limit: 1 }, execution({ command: 'true' }, project))
  assert.match(attributed, /written by 1 command\b/)
  assert.match(attributed, /tmux new-session/)
  assert.doesNotMatch(attributed, /more history exists/)
  await ctx.dispose()
})

test('list and file queries grow the raw match budget so coalesced base/update pairs still fill the limit', async () => {
  const root = join(workspace, 'history-coalesce-limit')
  const store = createStore({ root })
  const batch = []
  for (let index = 0; index < 5; index++) {
    const at = 1_700_000_000_000 + index * 1000
    const base = {
      v: 1, t: 'bash', s: at, e: at + 100, cwd: '/work/project', cmd: `step ${index}`,
      q: index, x: 0, id: `bg-${index}`, bg: 1, job: `job-${index}`,
      files: ['/work/project/out/'],
    }
    const update = {
      ...base, u: 1, e: at + 500,
      files: [`/work/project/out/${index}.txt`],
    }
    batch.push(base, update)
  }
  await store.appendSession('session-1', batch)
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const listed = await tool.execute({ action: 'list', limit: 3 }, exec)
  assert.deepEqual([...listed.matchAll(/\$ step (\d+)/g)].map(match => Number(match[1])), [4, 3, 2])
  assert.match(listed, /3 most recent command\(s\) in this session \(newest first\)/)
  assert.match(listed, /more history exists/)
  assert.doesNotMatch(listed, /→ out\/,/)
  assert.doesNotMatch(listed, /→ out\/\n/)
  assert.match(listed, /→ out\/4\.txt/)

  const attributed = await tool.execute({ action: 'file', path: 'out/3.txt', limit: 1 }, exec)
  assert.match(attributed, /written by 1 command\b/)
  assert.match(attributed, /\$ step 3\b/)
  assert.doesNotMatch(attributed, /more history exists/)
  await ctx.dispose()
})

test('file lookup prefers exact matches over a covering directory and falls back to weak only when needed', async () => {
  const root = join(workspace, 'history-strong-weak')
  const store = createStore({ root })
  const at = 1_700_000_000_000
  await store.appendSession('session-1', [
    {
      v: 1, t: 'bash', s: at, e: at + 5, cwd: '/work/project', cmd: 'weak command', q: 1, x: 0,
      files: ['/work/project/runs/exp1/'],
    },
    {
      v: 1, t: 'bash', s: at + 1000, e: at + 1005, cwd: '/work/project', cmd: 'strong command', q: 2, x: 0,
      files: ['/work/project/runs/exp1/step_2.pt'],
    },
  ])
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const strong = await tool.execute({ action: 'file', path: 'runs/exp1/step_2.pt' }, exec)
  assert.match(strong, /strong command/)
  assert.doesNotMatch(strong, /weak command/)
  assert.match(strong, /written by 1 command\b/)
  const weak = await tool.execute({ action: 'file', path: 'runs/exp1/step_3.pt' }, exec)
  assert.match(weak, /weak command/)
  assert.match(weak, /→ runs\/exp1\//)
  assert.doesNotMatch(weak, /matched by file name/)
  await ctx.dispose()
})

test('file lookup name fallback finds a path whose name contains JSON-escaped characters', async () => {
  const root = join(workspace, 'history-escaped-name')
  const store = createStore({ root })
  const at = 1_700_000_000_000
  await store.appendSession('session-1', [{
    v: 1, t: 'bash', s: at, e: at + 5, cwd: '/work/project', cmd: 'make quoted', q: 1, x: 0,
    files: ['/other/dir/foo"bar.txt'],
  }])
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const exec = execution({ command: 'true' }, '/work/project')
  const answer = await tool.execute({ action: 'file', path: '/work/project/foo"bar.txt' }, exec)
  assert.match(answer, /make quoted/)
  assert.match(answer, /matched by file name/)
  await ctx.dispose()
})

test('displayPath handles a stored trailing slash and keeps directory trailing slashes', async () => {
  const project = join(workspace, 'display-project')
  await rm(project, { recursive: true, force: true })
  await mkdir(project, { recursive: true })
  const canonical = await realpath(project)
  const root = join(workspace, 'history-display')
  const store = createStore({ root })
  const at = 1_700_000_000_000
  await store.appendSession('session-1', [{
    v: 1, t: 'bash', s: at, e: at + 5, cwd: `${canonical}/`, cmd: 'make dirs', q: 1, x: 0,
    files: [`${canonical}/runs/exp1/`],
  }])
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false })
  const tool = tools.find(entry => entry.name === 'bash_history')
  const listed = await tool.execute({ action: 'list' }, execution({ command: 'true' }, project))
  assert.match(listed, /cwd \./)
  assert.match(listed, /→ runs\/exp1\//)
  await ctx.dispose()
})

test('stats scope all sums every listed session even past the twenty rendered rows', async () => {
  const root = join(workspace, 'history-stats-all')
  const store = createStore({ root })
  const at = 1_700_000_000_000
  let expectedBytes = 0
  for (let index = 0; index < 25; index++) {
    const sessionId = `stats-${String(index).padStart(2, '0')}`
    await store.appendSession(sessionId, [{
      v: 1, t: 'bash', s: at + index, e: at + index + 5, cwd: '/work', cmd: `cmd ${index}`, q: index, x: 0,
      files: [`/work/out/${index}.txt`],
    }])
    const info = await stat(join(root, sessionId, dayOf(at + index), 'commands.jsonl'))
    expectedBytes += info.size
  }
  const { ctx, tools } = createContext()
  apply(ctx, { root, watch: false, pythonHook: false, queryMaxSessions: 25 })
  const exec = execution({ command: 'true' }, '/work')
  const tool = tools.find(entry => entry.name === 'bash_history')
  const answer = await tool.execute({ action: 'stats', scope: 'all' }, exec)
  assert.match(answer, /sessions 25\n/)
  assert.equal((answer.match(/^  \[stats-/gm) ?? []).length, 20)
  assert.match(answer, /… 5 more session\(s\)/)
  assert.ok(answer.includes(`total ${formatBytes(expectedBytes)}`), answer)
  await ctx.dispose()

  const capped = createContext()
  apply(capped.ctx, { root, watch: false, pythonHook: false, queryMaxSessions: 24 })
  const cappedTool = capped.tools.find(entry => entry.name === 'bash_history')
  const cappedAnswer = await cappedTool.execute({ action: 'stats', scope: 'all' }, exec)
  assert.match(cappedAnswer, /sessions 24\+\n/)
  await capped.ctx.dispose()
})
