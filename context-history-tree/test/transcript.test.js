import test from 'node:test'
import assert from 'node:assert/strict'
import {
  closedTurnNumbers,
  extractTurn,
  sliceCodePoints,
} from '../lib/transcript.js'

function event(seq, time, type, data) {
  return { seq, time, type, data }
}

function fakeSession() {
  const events = [
    event(0, 1_000, 'turn/start', { turn: 1 }),
    event(1, 1_010, 'user/message', {
      role: 'user',
      id: 'm1',
      content: [{ type: 'text', text: 'Fix the bug' }],
      source: { kind: 'user' },
    }),
    event(2, 1_020, 'step/start', { turn: 1, step: 1 }),
    event(3, 1_030, 'assistant/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        id: 'm2',
        content: [
          { type: 'text', text: 'I will inspect' },
          { type: 'tool-call', id: 'call1', name: 'read', arguments: '{"path":"a.ts"}' },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
    }),
    event(4, 1_040, 'tool/call', { turn: 1, step: 1, callId: 'call1', name: 'read', arguments: '{"path":"a.ts"}' }),
    event(5, 1_050, 'tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        id: 'm3',
        toolCallId: 'call1',
        content: [{ type: 'text', text: 'file contents' }],
        source: { kind: 'tool', callId: 'call1' },
      },
    }),
    event(6, 1_060, 'user/message', {
      role: 'user',
      id: 'm4',
      content: [{ type: 'text', text: 'checkpoint' }],
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
    }),
    event(7, 1_070, 'user/message', {
      role: 'user',
      id: 'm5',
      content: [{ type: 'text', text: 'digest' }],
      source: { kind: 'context-history-tree' },
    }),
    event(8, 1_080, 'step/end', { turn: 1, step: 1 }),
    event(9, 1_090, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  return { events }
}

test('closed turn windows are found', () => {
  const { events } = fakeSession()
  assert.deepEqual(closedTurnNumbers(events), [1])
})

test('a turn window includes messages that carry no turn field', () => {
  const { events } = fakeSession()
  const turn = extractTurn(events, 1)
  assert.ok(turn !== undefined)
  assert.equal(turn.messageCount, 3)
  assert.match(turn.text, /USER: Fix the bug/)
  assert.match(turn.text, /ASSISTANT: I will inspect/)
  assert.match(turn.text, /TOOL RESULT \(read\): file contents/)
  assert.equal(turn.seqStart, 0)
  assert.equal(turn.seqEnd, 9)
})

test('compaction checkpoints and the plugin digest are not resummarized', () => {
  const { events } = fakeSession()
  const turn = extractTurn(events, 1)
  assert.doesNotMatch(turn.text, /checkpoint/)
  assert.doesNotMatch(turn.text, /digest/)
})

test('original mode keeps log sequence numbers', () => {
  const { events } = fakeSession()
  const turn = extractTurn(events, 1, { full: true, includeSeqs: true })
  assert.match(turn.text, /\[seq 1\] USER: Fix the bug/)
  assert.match(turn.text, /\[seq 3\] ASSISTANT: I will inspect/)
  assert.match(turn.text, /\[seq 5\] TOOL RESULT \(read\): file contents/)
})

test('unknown turns are reported as absent', () => {
  const { events } = fakeSession()
  assert.equal(extractTurn(events, 2), undefined)
})

test('character slicing uses code points', () => {
  const text = 'a😀b'
  const slice = sliceCodePoints(text, 1, 1)
  assert.equal(slice.text, '😀')
  assert.equal(slice.total, 3)
})

test('summary input splits user and agent text and drops reasoning while original keeps it', () => {
  const events = [
    event(0, 1_000, 'turn/start', { turn: 1 }),
    event(1, 1_010, 'user/message', {
      role: 'user',
      id: 'u1',
      content: [{ type: 'text', text: 'Do it' }],
      source: { kind: 'user' },
    }),
    event(2, 1_020, 'assistant/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        id: 'a1',
        content: [
          { type: 'reasoning', text: 'secret thoughts' },
          { type: 'text', text: 'Done' },
          { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' },
        ],
        source: { kind: 'model' },
      },
      stream: [],
    }),
    event(3, 1_030, 'tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        id: 't1',
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: 'c1' },
      },
    }),
    event(4, 1_040, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const summaryView = extractTurn(events, 1)
  assert.match(summaryView.userText, /USER: Do it/)
  assert.match(summaryView.agentText, /ASSISTANT: Done/)
  assert.match(summaryView.agentText, /TOOL RESULT \(bash\): ok/)
  assert.doesNotMatch(summaryView.text, /secret thoughts/)

  const original = extractTurn(events, 1, { full: true, includeSeqs: true })
  assert.match(original.text, /\[seq 2\] ASSISTANT: \[reasoning\]\nsecret thoughts\n\[\/reasoning\]/)
  assert.match(original.text, /\[tool call: bash/)
})
