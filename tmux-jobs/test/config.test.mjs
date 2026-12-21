import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../config.mjs'

test('resolveConfig fills defaults and resolves a relative root under DSH_HOME', () => {
  const config = resolveConfig({ root: 'state-dir', pollIntervalMs: 500 })
  assert.equal(config.enabled, true)
  assert.equal(config.autoAdopt, true)
  assert.equal(config.pollIntervalMs, 500)
  assert.equal(config.captureLines, 2000)
  assert.equal(config.deliveryMode, 'steer')
  assert.equal(config.outputRetryLimit, 3)
  assert.equal(config.killGraceMs, 200)
  assert.equal(config.startingGraceMs, 5000)
  assert.equal(config.autoAdoptRequireName, true)
  assert.deepEqual(config.toolNames, ['bash', 'pwsh'])
  assert.match(config.root, /state-dir$/)
})

test('resolveConfig rejects invalid values', () => {
  assert.throws(() => resolveConfig({ pollIntervalMs: 1 }), /pollIntervalMs/)
  assert.throws(() => resolveConfig({ autoAdopt: 'yes' }), /autoAdopt/)
  assert.throws(() => resolveConfig({ toolNames: [] }), /toolNames/)
  assert.throws(() => resolveConfig({ root: '' }), /root/)
  assert.throws(() => resolveConfig({ deliveryMode: 'immediate' }), /deliveryMode/)
  assert.throws(() => resolveConfig({ autoAdoptRequireName: 'yes' }), /autoAdoptRequireName/)
  assert.throws(() => resolveConfig({ outputRetryLimit: -1 }), /outputRetryLimit/)
  assert.throws(() => resolveConfig([]), /config must be an object/)
})

test('execute a configured command path is kept as given', () => {
  const config = resolveConfig({ tmuxPath: '/custom/bin/tmux' })
  assert.equal(config.tmuxPath, '/custom/bin/tmux')
})
