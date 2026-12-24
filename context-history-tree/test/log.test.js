import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

test('file logger writes JSON lines under DSH_HOME/logs', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'context-history-tree-log-'))
  try {
    const moduleUrl = new URL('../lib/log.js', import.meta.url).href
    const script = [
      `import { createFileLogger } from ${JSON.stringify(moduleUrl)}`,
      'const log = createFileLogger()',
      "log.info('probe', { sessionId: 'session-test' })",
    ].join('\n')
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, DSH_HOME: home },
      stdio: 'pipe',
    })
    const file = path.join(home, 'logs', 'context-history-tree.log')
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    const record = JSON.parse(lines.at(-1))
    assert.equal(record.message, 'probe')
    assert.equal(record.level, 'info')
    assert.equal(record.sessionId, 'session-test')
    assert.equal(typeof record.pid, 'number')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
