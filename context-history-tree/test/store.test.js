import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

test('storage domain name matches the DSH unit-name rule', () => {
  const source = fs.readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8')
  const match = source.match(/name:\s*'([^']+)'/)
  assert.ok(match, 'lib/store.js should declare a storage domain name')
  assert.match(match[1], /^[a-z][a-z0-9_]*$/)
})
