/**
 * Idempotent delivery of a finished tmux job's notice to its launching Session.
 *
 * Delivery mirrors the harness's own background-job settlement path: the notice
 * is a durable user message that wakes an idle Agent, and a cold Session is
 * restored through the API Session controller before the message is sent. The
 * message identity is persisted before the first send, so a Harness restart can
 * find an already committed or still queued notice instead of repeating it.
 * @module tmux-jobs/delivery
 */

/**
 * Build the immutable-shaped user message persisted for one notice.
 * @param {{ id: string, text: string, summary: string }} notification - stored notice fields.
 * @returns {object} the model-facing user message.
 */
function buildMessage({ id, text, summary }) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'tmux-jobs', form: 'notice', summary },
  }
}

/**
 * Whether one Session log already contains the identified user message.
 * @param {object} session - live Session.
 * @param {number} fromSeq - first durable position worth scanning.
 * @param {string} id - message id.
 * @returns {boolean} whether the message is already durable.
 */
function messageInLog(session, fromSeq, id) {
  const start = Number.isSafeInteger(fromSeq) && fromSeq >= 0 ? fromSeq : 0
  let events
  try {
    events = session.snapshotEvents(start)
  } catch {
    try {
      events = session.snapshotEvents(0)
    } catch {
      return false
    }
  }
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'user/message' && event.data?.id === id) return true
  }
  return false
}

/**
 * Create the delivery service over live Host services.
 * @param {{ ctx: any, config?: { deliveryMode?: 'steer' | 'followup' } }} options - plugin context and delivery policy.
 * @returns {{ attempt: (record: object, persist: (record: object) => Promise<void>) => Promise<object> }} the service.
 */
export function createDelivery({ ctx, config }) {
  const deliveryMode = config?.deliveryMode ?? 'steer'

  /**
   * Put one notice into the Agent's inbox at the configured priority.
   *
   * `steer` targets the next step, which is the highest-priority inbox boundary:
   * a running Agent consumes it at the next step boundary (ahead of queued
   * follow-ups) and an idle Agent starts a turn immediately. A notice already
   * waiting in the next-turn queue is promoted the same way the Client's steer
   * button does (`inbox.remove` then `steer`). `followup` keeps the ordinary
   * next-turn queue behavior.
   * @param {object} agent - target Agent.
   * @param {object} message - identified user message.
   */
  function queueNotice(agent, message) {
    const id = message.id
    const inTurn = agent.inbox.nextTurn.some(candidate => candidate.id === id)
    const inStep = agent.inbox.nextStep.some(candidate => candidate.id === id)
    if (deliveryMode === 'steer') {
      if (inStep) {
        if (agent.status === 'idle') {
          agent.inbox.remove(id)
          agent.steer(message)
        }
        return
      }
      if (inTurn) {
        agent.inbox.remove(id)
        agent.steer(message)
        return
      }
      agent.steer(message)
      return
    }
    if (inTurn || inStep) {
      if (agent.status === 'idle') {
        agent.inbox.remove(id)
        agent.followup(message)
      }
      return
    }
    agent.followup(message)
  }
  /** Warn only once per condition so a long outage does not flood the log. */
  const warned = new Set()
  function warnOnce(key, message) {
    if (warned.has(key)) return
    warned.add(key)
    try {
      ctx.logger?.warn?.(`tmux-jobs: ${message}`)
    } catch {
      // Logging must never affect delivery.
    }
  }

  /** @returns {object | undefined} the live Agent registered for a Session. */
  function liveAgent(sessionId) {
    try {
      return ctx.get('agents')?.get(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * Whether a Session header identifies a subagent-owned (non-continuable) Session.
   * @param {object | undefined} header - Session header.
   * @returns {boolean} whether the Session belongs to subagent routing.
   */
  function isSubagentSession(header) {
    return header?.origin === 'subagent' || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
  }

  /** @returns {boolean} whether the Workspace registry lists this Session as archived. */
  function archived(sessionId) {
    try {
      return ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(sessionId) === true
    } catch {
      return false
    }
  }

  /**
   * Resolve a Session's Agent, resuming it through the API controller when cold.
   * @param {string} sessionId - target Session id.
   * @returns {Promise<object>} success, retry, or permanent refusal.
   */
  async function resolveAgent(sessionId) {
    const live = liveAgent(sessionId)
    if (live !== undefined) return { ok: true, agent: live, sessionId }
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      return { ok: false, retry: true, error: 'Session activation is unavailable' }
    }
    try {
      const result = await controller.resolveAgent(sessionId)
      if (result?.agent !== undefined) return { ok: true, agent: result.agent, sessionId }
      const error = result?.error
      const code = error?.code
      const message = error?.message ?? 'The Session controller could not resolve the Session'
      if (code === 'session/not-found') {
        return { ok: false, permanent: true, error: message }
      }
      if (code === 'session/agent-busy' && /subagent/i.test(message)) {
        return { ok: false, permanent: true, error: message }
      }
      return { ok: false, retry: true, error: message }
    } catch (error) {
      return { ok: false, retry: true, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Validate a Session that an explicit notice should target.
   * @param {string} sessionId - candidate target Session id.
   * @returns {Promise<{ ok: boolean, error?: string }>} whether the Session exists and can receive a notice.
   */
  async function validateTarget(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return { ok: false, error: 'target Session id must be a non-empty string' }
    }
    const target = sessionId.trim()
    if (archived(target)) return { ok: false, error: `target Session "${target}" is archived` }
    const live = liveAgent(target)
    if (live !== undefined) {
      if (isSubagentSession(live.session?.header)) {
        return { ok: false, error: `target Session "${target}" belongs to subagent routing` }
      }
      return { ok: true }
    }
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.stat !== 'function') {
      return { ok: false, error: 'Session persistence is unavailable, so the target Session cannot be validated' }
    }
    let stored
    try {
      stored = await persistence.stat(target)
    } catch (error) {
      return { ok: false, error: `target Session "${target}" cannot be inspected: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (stored === undefined) return { ok: false, error: `target Session "${target}" does not exist` }
    if (isSubagentSession(stored.header)) {
      return { ok: false, error: `target Session "${target}" belongs to subagent routing` }
    }
    return { ok: true }
  }

  /**
   * Choose the Session that should receive the notice.
   *
   * An explicit redirect target wins. Otherwise a live owner always wins, even
   * a subagent that is still running. A subagent owner that is no longer live
   * falls back to its parent Session, because subagent identities are not
   * resumable through the Session controller. Every other owner is resolvable
   * by id.
   * @param {object} record - finished job record.
   * @returns {Promise<object>} the resolution outcome plus its target Session id.
   */
  async function chooseTarget(record) {
    if (typeof record.deliverySessionId === 'string' && record.deliverySessionId !== '') {
      const targetId = record.deliverySessionId
      if (archived(targetId)) {
        return { ok: false, permanent: true, error: `target Session "${targetId}" is archived`, sessionId: targetId }
      }
      const resolved = await resolveAgent(targetId)
      return { ...resolved, sessionId: resolved.sessionId ?? targetId }
    }
    const ownerId = record.ownerSessionId
    if (archived(ownerId)) {
      return { ok: false, permanent: true, error: `Session "${ownerId}" is archived`, sessionId: ownerId }
    }
    if (liveAgent(ownerId) !== undefined) return { ok: true, agent: liveAgent(ownerId), sessionId: ownerId }
    if (record.ownerOrigin === 'subagent' && typeof record.fallbackSessionId === 'string' && record.fallbackSessionId !== '') {
      if (archived(record.fallbackSessionId)) {
        return { ok: false, permanent: true, error: `Parent Session "${record.fallbackSessionId}" is archived`, sessionId: record.fallbackSessionId }
      }
      const parent = await resolveAgent(record.fallbackSessionId)
      return { ...parent, sessionId: parent.sessionId ?? record.fallbackSessionId }
    }
    const resolved = await resolveAgent(ownerId)
    return { ...resolved, sessionId: resolved.sessionId ?? ownerId }
  }

  /**
   * Attempt one delivery of a record's stored notice.
   * @param {object} record - finished job record with `notification`.
   * @param {(record: object) => Promise<void>} persist - persist a record before the first send.
   * @returns {Promise<{ status: 'delivered' | 'retry' | 'permanent' | 'skip', error?: string }>} the outcome.
   */
  async function attempt(record, persist) {
    const notification = record.notification
    if (notification === undefined || notification === null) return { status: 'skip' }
    if (notification.suppressed === true || typeof notification.deliveredAt === 'string') return { status: 'skip' }
    if (typeof notification.undeliverableAt === 'string') return { status: 'skip' }
    if (typeof notification.id !== 'string' || notification.id === '') return { status: 'permanent', error: 'The notice has no message identity' }

    const target = await chooseTarget(record)
    if (target.ok !== true) {
      return target.permanent === true
        ? { status: 'permanent', error: target.error }
        : { status: 'retry', error: target.error }
    }
    const agent = target.agent
    const targetSessionId = target.sessionId

    // Persist the target and the search start before the first send, so a
    // restart finds the same message instead of minting a second one.
    const targetChanged = notification.targetSessionId !== targetSessionId
    if (targetChanged || !Number.isSafeInteger(notification.fromSeq)) {
      notification.targetSessionId = targetSessionId
      notification.fromSeq = targetChanged || !Number.isSafeInteger(notification.fromSeq)
        ? agent.session.seq
        : notification.fromSeq
      await persist(record)
    }

    const message = buildMessage({
      id: notification.id,
      text: notification.text,
      summary: notification.summary,
    })
    if (messageInLog(agent.session, notification.fromSeq, notification.id)) {
      return { status: 'delivered' }
    }

    queueNotice(agent, message)

    const sessions = ctx.get('sessions')
    if (typeof sessions?.flush === 'function') {
      let flushed
      try {
        flushed = await sessions.flush(agent.session)
      } catch (error) {
        return { status: 'retry', error: error instanceof Error ? error.message : String(error) }
      }
      if (flushed === false) {
        return { status: 'retry', error: 'Session persistence did not acknowledge the notice' }
      }
    } else {
      warnOnce('no-sessions', 'sessions service is unavailable; notice durability could not be confirmed')
    }
    return { status: 'delivered' }
  }

  return { attempt, validateTarget }
}
