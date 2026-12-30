import test from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultSummaryMaxTokens,
  selectSummaryReasoningEffort,
  summaryRequestLimits,
} from '../lib/limits.js'

test('summary output headroom is separate from the leaf target', () => {
  assert.equal(defaultSummaryMaxTokens({ leafTokens: 1024 }), 4096)
  assert.equal(defaultSummaryMaxTokens({ leafTokens: 8192 }), 32768)
  assert.ok(defaultSummaryMaxTokens({ leafTokens: 1024 }) > 1024)
})

test('request limits use configured values without a context window', () => {
  const limits = summaryRequestLimits({
    leafTokens: 1024,
    summaryMaxTokens: 0,
    maxInputChars: 120_000,
  }, undefined)
  assert.equal(limits.requestedMaxTokens, 4096)
  assert.equal(limits.maxOutputTokens, 4096)
  assert.equal(limits.maxInputChars, 120_000)
  assert.equal(limits.contextWindow, undefined)
  assert.equal(limits.outputClamped, false)
})

test('an explicit summaryMaxTokens wins over the automatic headroom', () => {
  const limits = summaryRequestLimits({
    leafTokens: 1024,
    summaryMaxTokens: 2048,
    maxInputChars: 120_000,
  }, undefined)
  assert.equal(limits.requestedMaxTokens, 2048)
  assert.equal(limits.maxOutputTokens, 2048)
})

test('a known context window reduces the input limit conservatively', () => {
  const limits = summaryRequestLimits({
    leafTokens: 1024,
    summaryMaxTokens: 0,
    maxInputChars: 120_000,
  }, { context: { contextWindow: 20_000 } })
  assert.equal(limits.contextWindow, 20_000)
  assert.equal(limits.maxOutputTokens, 4096)
  // (20000 - 4096 - 1024) * 3 chars per token
  assert.equal(limits.maxInputChars, 44_640)
})

test('the output cap is clamped to keep room for input', () => {
  const limits = summaryRequestLimits({
    leafTokens: 1024,
    summaryMaxTokens: 0,
    maxInputChars: 120_000,
  }, { context: { contextWindow: 3_000 } })
  assert.equal(limits.maxOutputTokens, 1500)
  assert.equal(limits.outputClamped, true)
  assert.equal(limits.maxInputChars, 1428)
})

test('negative summaryMaxTokens omits the request output cap', () => {
  const limits = summaryRequestLimits({
    leafTokens: 1024,
    summaryMaxTokens: -1,
    maxInputChars: 120_000,
  }, { context: { contextWindow: 1_048_576 } })
  assert.equal(limits.unbounded, true)
  assert.equal(limits.requestedMaxTokens, -1)
  assert.equal(limits.maxOutputTokens, undefined)
  assert.equal(limits.maxInputChars, 120_000)
})

test('unbounded mode still leaves half of a small context for output', () => {
  const limits = summaryRequestLimits({
    leafTokens: 1024,
    summaryMaxTokens: -1,
    maxInputChars: 120_000,
  }, { context: { contextWindow: 20_000 } })
  assert.equal(limits.unbounded, true)
  assert.equal(limits.maxInputChars, 30_000)
})

test('summary calls prefer an advertised off effort when none is configured', () => {
  const modelInfo = { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }
  assert.deepEqual(
    selectSummaryReasoningEffort({ summaryReasoningEffort: '' }, modelInfo),
    { requested: '', effort: 'off', source: 'auto-off' },
  )
  assert.deepEqual(
    selectSummaryReasoningEffort({ summaryReasoningEffort: 'high' }, modelInfo),
    { requested: 'high', effort: 'high', source: 'configured' },
  )
  assert.deepEqual(
    selectSummaryReasoningEffort({ summaryReasoningEffort: 'low' }, modelInfo),
    { requested: 'low', effort: undefined, source: 'ignored-unsupported' },
  )
  assert.deepEqual(
    selectSummaryReasoningEffort({ summaryReasoningEffort: '' }, undefined),
    { requested: '', effort: undefined, source: 'model-default' },
  )
})

test('reasoning-off summaries use the leaf target as the automatic output cap', () => {
  const limits = summaryRequestLimits({
    leafTokens: 1024,
    summaryMaxTokens: 0,
    maxInputChars: 120_000,
  }, undefined, { reasoningOff: true })
  assert.equal(limits.requestedMaxTokens, 1024)
  assert.equal(limits.maxOutputTokens, 1024)
})

test('a section target overrides the automatic output cap per call', () => {
  const config = {
    leafTokens: 1024,
    summaryMaxTokens: 0,
    maxInputChars: 120_000,
  }
  const user = summaryRequestLimits(config, undefined, { reasoningOff: true, targetTokens: 256 })
  assert.equal(user.targetTokens, 256)
  assert.equal(user.requestedMaxTokens, 256)
  assert.equal(user.maxOutputTokens, 256)

  const agent = summaryRequestLimits(config, undefined, { reasoningOff: true, targetTokens: 768 })
  assert.equal(agent.targetTokens, 768)
  assert.equal(agent.requestedMaxTokens, 768)
  assert.equal(agent.maxOutputTokens, 768)

  assert.equal(defaultSummaryMaxTokens({ leafTokens: 1024 }, { targetTokens: 256 }), 2304)
  assert.equal(defaultSummaryMaxTokens({ leafTokens: 1024 }, { reasoningOff: true, targetTokens: 256 }), 256)
  assert.equal(defaultSummaryMaxTokens({ leafTokens: 1024 }, { targetTokens: 768 }), 3072)
})
