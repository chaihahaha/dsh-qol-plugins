import test from 'node:test'
import assert from 'node:assert/strict'
import { createDelivery } from '../delivery.mjs'

function fakeSession(id = 'S1', seq = 10) {
  const events = []
  return {
    header: { id },
    seq,
    events,
    snapshotEvents(from = 0) {
      return events.filter(event => event.seq >= from)
    },
  }
}

function fakeAgent(session) {
  const agent = {
    session,
    status: 'idle',
    followups: [],
    steers: [],
    removed: [],
    inbox: {
      nextTurn: [],
      nextStep: [],
      remove(id) {
        agent.removed.push(id)
        const before = agent.inbox.nextTurn.length + agent.inbox.nextStep.length
        agent.inbox.nextTurn = agent.inbox.nextTurn.filter(message => message.id !== id)
        agent.inbox.nextStep = agent.inbox.nextStep.filter(message => message.id !== id)
        return before !== agent.inbox.nextTurn.length + agent.inbox.nextStep.length
      },
    },
    followup(message) {
      agent.followups.push(message)
      agent.inbox.nextTurn.push(message)
    },
    steer(message) {
      agent.steers.push(message)
      agent.inbox.nextStep.push(message)
    },
  }
  return agent
}

function fakeCtx(services) {
  return {
    logger: { warn() {}, info() {} },
    get(name) {
      return services.get(name)
    },
  }
}

function record(overrides = {}) {
  return {
    id: 'tmx-1',
    ownerSessionId: 'S1',
    state: 'finished',
    notification: {
      id: 'notice-1',
      text: 'Job finished.',
      summary: 'job finished',
      createdAt: 1,
    },
    ...overrides,
  }
}

test('delivers to a live idle Agent and flushes the Session', async () => {
  const session = fakeSession()
  const agent = fakeAgent(session)
  let flushes = 0
  const ctx = fakeCtx(new Map([
    ['agents', { get: id => id === 'S1' ? agent : undefined }],
    ['sessions', { flush: async () => { flushes++; return true } }],
  ]))
  const delivery = createDelivery({ ctx })
  const persisted = []
  const outcome = await delivery.attempt(record(), async value => { persisted.push(value) })
  assert.equal(outcome.status, 'delivered')
  assert.equal(agent.steers.length, 1)
  assert.equal(agent.followups.length, 0)
  assert.equal(agent.steers[0].id, 'notice-1')
  assert.equal(agent.steers[0].role, 'user')
  assert.equal(agent.steers[0].source.kind, 'tmux-jobs')
  assert.equal(agent.inbox.nextStep[0].id, 'notice-1')
  assert.equal(flushes, 1)
  assert.equal(persisted.some(value => value.notification.fromSeq === 10), true)
})

test('resumes a cold Session through the Session controller', async () => {
  const session = fakeSession()
  const agent = fakeAgent(session)
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => undefined }],
    ['sessionController', { resolveAgent: async () => ({ agent }) }],
    ['sessions', { flush: async () => true }],
  ]))
  const delivery = createDelivery({ ctx })
  const outcome = await delivery.attempt(record(), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.equal(agent.steers[0].id, 'notice-1')
})

test('does not duplicate a notice already in the Session log', async () => {
  const session = fakeSession()
  session.events.push({ seq: 12, type: 'user/message', data: { id: 'notice-1' } })
  const agent = fakeAgent(session)
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => agent }],
    ['sessions', { flush: async () => true }],
  ]))
  const delivery = createDelivery({ ctx })
  const outcome = await delivery.attempt(record(), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.equal(agent.followups.length, 0)
  assert.equal(agent.steers.length, 0)
})

test('re-wakes an idle restored Agent that already holds the notice in its inbox', async () => {
  const session = fakeSession()
  const agent = fakeAgent(session)
  agent.inbox.nextTurn.push({ id: 'notice-1', role: 'user', content: [], source: { kind: 'tmux-jobs' } })
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => agent }],
    ['sessions', { flush: async () => true }],
  ]))
  const delivery = createDelivery({ ctx })
  const outcome = await delivery.attempt(record(), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.deepEqual(agent.removed, ['notice-1'])
  assert.equal(agent.steers.length, 1)
  assert.deepEqual(agent.steers[0].id, 'notice-1')
})

test('reports a permanently missing Session and an archived Session', async () => {
  const missing = fakeCtx(new Map([
    ['agents', { get: () => undefined }],
    ['sessionController', { resolveAgent: async () => ({ error: { code: 'session/not-found', message: 'gone' } }) }],
  ]))
  assert.equal((await createDelivery({ ctx: missing }).attempt(record(), async () => {})).status, 'permanent')

  const archived = fakeCtx(new Map([
    ['agents', { get: () => undefined }],
    ['workspaceRegistry', { archivedSessionIds: ['S1'] }],
  ]))
  assert.equal((await createDelivery({ ctx: archived }).attempt(record(), async () => {})).status, 'permanent')
})

test('routes a disposed subagent owner to its parent Session', async () => {
  const parentSession = fakeSession('P')
  const parent = fakeAgent(parentSession)
  let steeredParent = 0
  parent.steer = message => {
    steeredParent++
    parent.steers.push(message)
  }
  const ctx = fakeCtx(new Map([
    ['agents', { get: id => id === 'P' ? parent : undefined }],
    ['sessions', { flush: async () => true }],
  ]))
  const delivery = createDelivery({ ctx })
  const outcome = await delivery.attempt(record({
    ownerOrigin: 'subagent',
    fallbackSessionId: 'P',
  }), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.equal(steeredParent, 1)
  assert.equal(parent.steers[0].id, 'notice-1')
})

test('returns retry when the durable flush fails', async () => {
  const session = fakeSession()
  const agent = fakeAgent(session)
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => agent }],
    ['sessions', { flush: async () => false }],
  ]))
  const outcome = await createDelivery({ ctx }).attempt(record(), async () => {})
  assert.equal(outcome.status, 'retry')
  assert.match(outcome.error, /did not acknowledge/)
  assert.equal(agent.steers.length, 1)
})

test('steers ahead of queued follow-up input while the Agent is running', async () => {
  const session = fakeSession()
  const agent = fakeAgent(session)
  agent.status = 'running'
  agent.inbox.nextTurn.push({ id: 'queued-1', role: 'user', content: [], source: { kind: 'user' } })
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => agent }],
    ['sessions', { flush: async () => true }],
  ]))
  const outcome = await createDelivery({ ctx }).attempt(record(), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.equal(agent.steers.length, 1)
  assert.match(agent.inbox.nextStep[0].id, /notice-1/)
  assert.equal(agent.inbox.nextTurn[0].id, 'queued-1')
})

test('promotes a notice already queued for a later turn to next-step steering', async () => {
  const session = fakeSession()
  const agent = fakeAgent(session)
  agent.status = 'running'
  agent.inbox.nextTurn.push({ id: 'notice-1', role: 'user', content: [], source: { kind: 'tmux-jobs' } })
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => agent }],
    ['sessions', { flush: async () => true }],
  ]))
  const outcome = await createDelivery({ ctx }).attempt(record(), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.deepEqual(agent.removed, ['notice-1'])
  assert.equal(agent.steers.length, 1)
  assert.equal(agent.inbox.nextTurn.length, 0)
  assert.equal(agent.inbox.nextStep[0].id, 'notice-1')
})

test('does not re-send a notice already steering while the Agent is running', async () => {
  const session = fakeSession()
  const agent = fakeAgent(session)
  agent.status = 'running'
  agent.inbox.nextStep.push({ id: 'notice-1', role: 'user', content: [], source: { kind: 'tmux-jobs' } })
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => agent }],
    ['sessions', { flush: async () => true }],
  ]))
  const outcome = await createDelivery({ ctx }).attempt(record(), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.equal(agent.steers.length, 0)
  assert.equal(agent.followups.length, 0)
  assert.deepEqual(agent.removed, [])
})

test('delivers an explicitly retargeted notice to the chosen Session', async () => {
  const ownerSession = fakeSession('S1')
  const owner = fakeAgent(ownerSession)
  const targetSession = fakeSession('T')
  const target = fakeAgent(targetSession)
  const ctx = fakeCtx(new Map([
    ['agents', { get: id => id === 'S1' ? owner : id === 'T' ? target : undefined }],
    ['sessions', { flush: async () => true }],
  ]))
  const outcome = await createDelivery({ ctx }).attempt(record({ deliverySessionId: 'T' }), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.equal(target.steers.length, 1)
  assert.equal(owner.steers.length, 0)
})

test('validates explicit target Sessions', async () => {
  const headers = new Map([
    ['good', { id: 'good' }],
    ['sub', { id: 'sub', origin: 'subagent' }],
  ])
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => undefined }],
    ['sessionPersistence', { stat: async id => headers.has(id) ? { header: headers.get(id) } : undefined }],
    ['workspaceRegistry', { archivedSessionIds: ['archived'] }],
  ]))
  const delivery = createDelivery({ ctx })
  assert.equal((await delivery.validateTarget('good')).ok, true)
  assert.equal((await delivery.validateTarget('missing')).ok, false)
  assert.equal((await delivery.validateTarget('sub')).ok, false)
  assert.equal((await delivery.validateTarget('archived')).ok, false)
})

test('followup delivery mode keeps the ordinary next-turn queue', async () => {
  const session = fakeSession()
  const agent = fakeAgent(session)
  const ctx = fakeCtx(new Map([
    ['agents', { get: () => agent }],
    ['sessions', { flush: async () => true }],
  ]))
  const delivery = createDelivery({ ctx, config: { deliveryMode: 'followup' } })
  const outcome = await delivery.attempt(record(), async () => {})
  assert.equal(outcome.status, 'delivered')
  assert.equal(agent.steers.length, 0)
  assert.equal(agent.followups.length, 1)
  assert.equal(agent.inbox.nextTurn[0].id, 'notice-1')
})
