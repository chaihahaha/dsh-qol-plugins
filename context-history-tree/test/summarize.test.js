import test from 'node:test'
import assert from 'node:assert/strict'
import {
  capLeafSections,
  fallbackAgentSummary,
  fallbackUserSummary,
  leafAgentPrompt,
  leafSectionTokenBudgets,
  leafUserPrompt,
  parentPrompt,
} from '../lib/sections.js'
import {
  createSessionMeta,
  fullSummaryText,
  makeLeafNode,
} from '../lib/tree.js'

test('leaf token budget is split 1:3 by default and can be set independently', () => {
  assert.deepEqual(leafSectionTokenBudgets({ leafTokens: 1024 }), {
    userTokens: 256,
    agentTokens: 768,
  })
  assert.deepEqual(leafSectionTokenBudgets({
    leafTokens: 4096,
    leafUserTokens: 1024,
    leafAgentTokens: 3072,
  }), {
    userTokens: 1024,
    agentTokens: 3072,
  })
  assert.deepEqual(leafSectionTokenBudgets({
    leafTokens: 1024,
    leafUserTokens: 0,
    leafAgentTokens: 0,
  }), {
    userTokens: 256,
    agentTokens: 768,
  })
})

test('the user and agent leaf prompts carry only their own text and token cap', () => {
  const turnData = {
    turn: 1,
    seqStart: 1,
    seqEnd: 2,
    userText: 'USER: Fix the bug',
    agentText: 'ASSISTANT: Edited a.ts; tests pass.',
    text: 'USER: Fix the bug\n\nASSISTANT: Edited a.ts; tests pass.',
  }
  const config = { leafTokens: 1024, maxInputChars: 120_000 }
  const userPrompt = leafUserPrompt(turnData, config)
  assert.match(userPrompt, /at most 256 tokens/)
  assert.match(userPrompt, /USER: Fix the bug/)
  assert.doesNotMatch(userPrompt, /Edited a\.ts/)

  const agentPrompt = leafAgentPrompt(turnData, config)
  assert.match(agentPrompt, /at most 768 tokens/)
  assert.match(agentPrompt, /Edited a\.ts; tests pass\./)
  assert.doesNotMatch(agentPrompt, /Fix the bug/)
})

test('leaf sections are capped independently', () => {
  const capped = capLeafSections('u'.repeat(2000), 'a'.repeat(6000), { leafTokens: 1024 })
  assert.equal(capped.userSummary.length, 1024)
  assert.equal(capped.agentSummary.length, 3072)

  const explicit = capLeafSections('u'.repeat(8000), 'a'.repeat(16000), {
    leafTokens: 4096,
    leafUserTokens: 1024,
    leafAgentTokens: 3072,
  })
  assert.equal(explicit.userSummary.length, 4096)
  assert.equal(explicit.agentSummary.length, 12288)
})

test('section fallbacks keep the user and agent text separate', () => {
  const turnData = {
    userText: 'Fix the bug',
    agentText: 'ASSISTANT: Edited a.ts',
  }
  assert.equal(fallbackUserSummary(turnData), 'Fix the bug')
  assert.match(fallbackAgentSummary(turnData), /^\[Automatic summary unavailable; truncated transcript follows\]\nASSISTANT: Edited a\.ts$/)
  assert.equal(fallbackUserSummary({ userText: '' }), '[No user message in this turn.]')
  assert.equal(fallbackAgentSummary({ agentText: '' }), '[No agent work in this turn.]')
})

test('parent prompt uses the full stored leaf sections, not digest previews', () => {
  const meta = createSessionMeta('session-test')
  const longUser = `user-${'u'.repeat(1500)}-end`
  const longAgent = `agent-${'a'.repeat(3000)}-end`
  const leaf = makeLeafNode(meta, {
    turn: 1,
    summary: fullSummaryText({ userSummary: longUser, agentSummary: longAgent }),
    userSummary: longUser,
    agentSummary: longAgent,
    tokens: 1000,
    timeStart: 1,
    timeEnd: 2,
    seqStart: 1,
    seqEnd: 2,
  })
  const prompt = parentPrompt([leaf], { leafTokens: 1024, maxInputChars: 120_000 })
  assert.ok(prompt.includes(longUser))
  assert.ok(prompt.includes(longAgent))
  assert.ok(prompt.includes('-end'))
})
