import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HOOK_DIRECTORY = fileURLToPath(new URL('../hook/', import.meta.url))
const PYTHON = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0
  ? 'python3'
  : undefined
const SKIP = PYTHON === undefined ? 'python3 is not installed' : false

let workspace

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'bash-history-hook-'))
})

after(async () => {
  await rm(workspace, { recursive: true, force: true })
})

/**
 * Run one Python program with the hook on `PYTHONPATH`.
 * @param {string} code - program text.
 * @param {{ cwd?: string, trace?: string, createTrace?: boolean, args?: string[], pythonPath?: string }} [options] -
 *   working directory, trace file, whether to pre-create it, interpreter flags, and PYTHONPATH.
 * @returns {Promise<{ status: number | null, stderr: string, stdout: string }>} the outcome.
 */
function runPython(code, options = {}) {
  const env = { ...process.env, PYTHONPATH: options.pythonPath ?? HOOK_DIRECTORY }
  if (options.trace !== undefined) {
    env.DSH_TRACE_FILE = options.trace
    if (options.createTrace !== false) writeFileSync(options.trace, '')
  } else {
    Reflect.deleteProperty(env, 'DSH_TRACE_FILE')
  }
  return new Promise((resolveRun, rejectRun) => {
    const child = spawnSync(PYTHON, [...options.args ?? [], '-c', code], {
      cwd: options.cwd,
      env,
      encoding: 'utf8',
    })
    if (child.error !== undefined) rejectRun(child.error)
    else resolveRun({ status: child.status, stderr: child.stderr, stdout: child.stdout })
  })
}

/**
 * Read the paths a trace file reports.
 * @param {string} path - trace file path.
 * @returns {Promise<string[]>} the reported paths.
 */
async function tracePaths(path) {
  const text = await readFile(path, 'utf8')
  return text.trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line).p)
}

test('reports the exact files a Python program writes', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'writes-')))
  const trace = join(workspace, 'writes.jsonl')
  const code = [
    'import os, pathlib',
    'os.makedirs("ckpt", exist_ok=True)',
    'for i in range(2):',
    '    open(f"ckpt/step_{i}.pt", "w").write("x")',
    'pathlib.Path("runs/exp1").mkdir(parents=True, exist_ok=True)',
    'pathlib.Path("runs/exp1/log.txt").write_text("hi")',
  ].join('\n')
  const { status } = await runPython(code, { cwd: project, trace })
  assert.equal(status, 0)
  const paths = await tracePaths(trace)
  for (const expected of [
    join(project, 'ckpt'),
    join(project, 'ckpt', 'step_0.pt'),
    join(project, 'ckpt', 'step_1.pt'),
    join(project, 'runs', 'exp1', 'log.txt'),
  ]) {
    assert.ok(paths.includes(expected), `expected ${expected} in ${JSON.stringify(paths)}`)
  }
})

test('resolves a relative write against the directory the program changed to', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'chdir-')))
  const nested = join(project, 'nested')
  await mkdir(nested)
  const trace = join(workspace, 'chdir.jsonl')
  const { status } = await runPython('import os\nos.chdir("nested")\nopen("out.txt", "w").write("x")', { cwd: project, trace })
  assert.equal(status, 0)
  assert.deepEqual(await tracePaths(trace), [join(nested, 'out.txt')])
})

test('reports a rename destination and a move destination', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'rename-')))
  const trace = join(workspace, 'rename.jsonl')
  const code = [
    'import os, shutil',
    'open("a.txt", "w").write("x")',
    'os.rename("a.txt", "b.txt")',
    'shutil.move("b.txt", "c.txt")',
  ].join('\n')
  const { status } = await runPython(code, { cwd: project, trace })
  assert.equal(status, 0)
  const paths = await tracePaths(trace)
  assert.ok(paths.includes(join(project, 'b.txt')))
  assert.ok(paths.includes(join(project, 'c.txt')))
})

test('ignores a file the program only reads', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'read-')))
  await writeFile(join(project, 'input.txt'), 'data')
  const trace = join(workspace, 'read.jsonl')
  const { status } = await runPython('print(open("input.txt").read())', { cwd: project, trace })
  assert.equal(status, 0)
  assert.deepEqual(await tracePaths(trace), [], 'a read-only run reports nothing')
})

test('installs nothing when no trace file is requested', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'off-')))
  const { status, stderr } = await runPython('open("out.txt", "w").write("x")\nprint("ok")', { cwd: project })
  assert.equal(status, 0)
  assert.equal(stderr, '')
  assert.equal(await readFile(join(project, 'out.txt'), 'utf8'), 'x')
})

test('leaves the standard library working', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'stdlib-')))
  const trace = join(workspace, 'stdlib.jsonl')
  const code = [
    'import csv, json, pathlib, tempfile',
    'path = pathlib.Path("a.csv")',
    'with path.open("w", newline="") as handle:',
    '    csv.writer(handle).writerow([1, 2])',
    'print(path.read_text().strip())',
    'print(json.dumps({"a": 1}))',
  ].join('\n')
  const { status } = await runPython(code, { cwd: project, trace })
  assert.equal(status, 0)
  assert.ok((await tracePaths(trace)).includes(join(project, 'a.csv')))
})

test('keeps hooked builtins from binding when a class aliases them', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'alias-')))
  const trace = join(workspace, 'alias.jsonl')
  const code = [
    'import builtins, io, os',
    'assert io.open is builtins.open, "open aliases must stay identical"',
    'class Accessor:',
    '    open = io.open',
    '    mkdir = os.mkdir',
    'accessor = Accessor()',
    'with accessor.open("made.txt", "w") as handle:',
    '    handle.write("x")',
    'accessor.mkdir("made-dir", 0o777)',
  ].join('\n')
  const { status, stderr } = await runPython(code, { cwd: project, trace })
  assert.equal(status, 0, stderr)
  const paths = await tracePaths(trace)
  assert.ok(paths.includes(join(project, 'made.txt')))
  assert.ok(paths.includes(join(project, 'made-dir')))
})

test('a program started with -S bypasses the hook', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'nos-')))
  const trace = join(workspace, 'nos.jsonl')
  const { status } = await runPython('open("out.txt", "w").write("x")', { cwd: project, trace, args: ['-S'] })
  assert.equal(status, 0)
  assert.deepEqual(await tracePaths(trace), [], '-S skips site, so no paths are reported')
})

test('does not recreate a trace file that was removed', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'missing-')))
  const trace = join(workspace, 'missing.jsonl')
  const { status, stderr } = await runPython('open("out.txt", "w").write("x")', {
    cwd: project,
    trace,
    createTrace: false,
  })
  assert.equal(status, 0, stderr)
  assert.equal(await readFile(join(project, 'out.txt'), 'utf8'), 'x')
  await assert.rejects(readFile(trace, 'utf8'), /ENOENT/, 'an absent trace path installs nothing')
})

test('reports keyword, bytes-PathLike, and dir_fd writes', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'args-')))
  const trace = join(workspace, 'args.jsonl')
  const code = [
    'import os, shutil',
    'class BytesPath:',
    '    def __fspath__(self): return b"bytes.txt"',
    'with open(file="kw.txt", mode="w") as handle:',
    '    handle.write("x")',
    'with open(BytesPath(), "w") as handle:',
    '    handle.write("x")',
    'os.makedirs(name="kwdir")',
    'os.mkdir("basedir")',
    'dirfd = os.open("basedir", os.O_RDONLY)',
    'os.mkdir("sub", dir_fd=dirfd)',
    'fd = os.open("sub/viadir.txt", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600, dir_fd=dirfd)',
    'os.close(fd)',
    'os.close(dirfd)',
    'open("source.txt", "w").write("x")',
    'shutil.copyfile(src="source.txt", dst="copied.txt")',
  ].join('\n')
  const { status, stderr } = await runPython(code, { cwd: project, trace })
  assert.equal(status, 0, stderr)
  const paths = await tracePaths(trace)
  for (const expected of [
    join(project, 'kw.txt'),
    join(project, 'bytes.txt'),
    join(project, 'kwdir'),
    join(project, 'basedir'),
    join(project, 'basedir', 'sub'),
    join(project, 'basedir', 'sub', 'viadir.txt'),
    join(project, 'copied.txt'),
  ]) {
    assert.ok(paths.includes(expected), `expected ${expected} in ${JSON.stringify(paths)}`)
  }
})

test('chains to another sitecustomize without recursing or leaking descriptors', { skip: SKIP || (process.platform === 'win32' ? 'POSIX /dev/fd required' : false) }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'chain-')))
  const other = await mkdtemp(join(workspace, 'other-sitecustomize-'))
  const marker = join(other, 'ran.txt')
  await writeFile(
    join(other, 'sitecustomize.py'),
    `open(${JSON.stringify(marker)}, 'w').write('ran')\n`,
  )
  const code = "import os\nprint(len(os.listdir('/dev/fd')))"
  const baselineRun = await runPython(code, { cwd: project, pythonPath: other })
  assert.equal(baselineRun.status, 0)
  const baselineFds = Number(baselineRun.stdout.trim())
  await rm(marker, { force: true })
  const trace = join(workspace, 'chain.jsonl')
  const hookedRun = await runPython(code, {
    cwd: project,
    trace,
    pythonPath: `${HOOK_DIRECTORY}${delimiter}${other}`,
  })
  assert.equal(hookedRun.status, 0)
  assert.equal(await readFile(marker, 'utf8'), 'ran', 'the shadowed sitecustomize ran')
  const hookedFds = Number(hookedRun.stdout.trim())
  assert.ok(hookedFds <= baselineFds + 2, `expected about ${baselineFds} descriptors, got ${hookedFds}`)
})

test('reports writes from concurrent Python threads', { skip: SKIP }, async () => {
  const project = await realpath(await mkdtemp(join(workspace, 'threads-')))
  const trace = join(workspace, 'threads.jsonl')
  const threads = 8
  const perThread = 8
  const code = [
    'import threading',
    'def work(i):',
    '    for j in range(8):',
    '        with open(f"{i}_{j}.txt", "w") as f:',
    '            f.write("x")',
    'workers = [threading.Thread(target=work, args=(i,)) for i in range(8)]',
    'for worker in workers: worker.start()',
    'for worker in workers: worker.join()',
  ].join('\n')
  const { status } = await runPython(code, { cwd: project, trace })
  assert.equal(status, 0)
  const paths = new Set(await tracePaths(trace))
  for (let i = 0; i < threads; i++) {
    for (let j = 0; j < perThread; j++) {
      const expected = join(project, `${i}_${j}.txt`)
      assert.ok(paths.has(expected), `expected ${expected} in the trace`)
    }
  }
})
