/**
 * Context history tree — a hierarchical, retrieval-friendly digest of a
 * session's earlier turns.
 *
 * The plugin:
 *  - compresses every closed turn into a leaf node with the same model route
 *    that automatic compaction uses;
 *  - groups leaves into fanout-sized parents recursively (1024-token nodes by
 *    default, fanout 20);
 *  - stores the derived tree in durable domain storage;
 *  - after compaction, adds a budgeted digest of the tree to the next admitted
 *    step, favouring recent leaves and older, coarser ancestors;
 *  - exposes `history_node` so the model can descend from a root to a leaf and
 *    ask for that leaf's original turn transcript.
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  attachLeaf,
  attachParent,
  cloneMeta,
  createSessionMeta,
  estimateTextTokens,
  fullSummaryText,
  makeLeafNode,
  makeParentNode,
  growCanonicalTree,
  renderDigest,
  renderNodeOverview,
  renderRoots,
  formatTimeRange,
} from './lib/tree.js'
import {
  closedTurnNumbers,
  extractTurn,
  sliceCodePoints,
  TREE_SOURCE_KIND,
} from './lib/transcript.js'
import {
  capLeafSections,
  capSummary,
  estimateSummaryTokens,
  fallbackAgentSummary,
  fallbackParentSummary,
  fallbackUserSummary,
  leafAgentPrompt,
  leafSectionTokenBudgets,
  leafUserPrompt,
  parentPrompt,
  resolveSummaryRequest,
  retargetSummaryRequest,
  summarize,
} from './lib/summarize.js'
import { createFileLogger } from './lib/log.js'
import {
  historyTreeDomain,
  nodeRecordKey,
  sessionRecordKey,
} from './lib/store.js'

export const name = 'context-history-tree'
export const inject = ['tools', 'llm', 'agents', 'storageDomain', 'sessionQuery']

export const Config = z.object({
  leafTokens: z.number().step(1).min(128).max(8192).default(1024),
  leafUserTokens: z.number().step(1).min(0).max(8192).default(0),
  leafAgentTokens: z.number().step(1).min(0).max(8192).default(0),
  summaryMaxTokens: z.number().step(1).min(-1).max(65536).default(0),
  summaryReasoningEffort: z.string().default(''),
  fanout: z.number().step(1).min(2).max(64).default(20),
  budgetTokens: z.number().step(1).min(512).max(65536).default(4096),
  maxInputChars: z.number().step(1).min(4000).max(2_000_000).default(120_000),
  summarizationProvider: z.string().default(''),
  summarizationModel: z.string().default(''),
  maxOriginalChars: z.number().step(1).min(1000).max(1_000_000).default(24_000),
  previewChars: z.number().step(1).min(80).max(4000).default(280),
  digestPreviewChars: z.number().step(1).min(80).max(4000).default(240),
  backfillOnAttach: z.boolean().default(true),
  maxConcurrentSummaries: z.number().step(1).min(1).max(16).default(1),
})

const EMPTY_TURN_SUMMARY = '[No model-visible messages in this turn.]'
const BUFFERED_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/result',
  'developer/message',
  'tool/call',
])

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function resolveConfig(raw) {
  const config = {
    leafTokens: raw.leafTokens ?? 1024,
    leafUserTokens: raw.leafUserTokens ?? 0,
    leafAgentTokens: raw.leafAgentTokens ?? 0,
    summaryMaxTokens: raw.summaryMaxTokens ?? 0,
    summaryReasoningEffort: String(raw.summaryReasoningEffort ?? '').trim(),
    fanout: raw.fanout ?? 20,
    budgetTokens: raw.budgetTokens ?? 4096,
    maxInputChars: raw.maxInputChars ?? 120_000,
    summarizationProvider: String(raw.summarizationProvider ?? '').trim(),
    summarizationModel: String(raw.summarizationModel ?? '').trim(),
    maxOriginalChars: raw.maxOriginalChars ?? 24_000,
    previewChars: raw.previewChars ?? 280,
    digestPreviewChars: raw.digestPreviewChars ?? 240,
    backfillOnAttach: raw.backfillOnAttach ?? true,
    maxConcurrentSummaries: Math.max(1, raw.maxConcurrentSummaries ?? 1),
  }
  if ((config.summarizationProvider.length === 0) !== (config.summarizationModel.length === 0)) {
    throw new Error('context-history-tree: set both summarizationProvider and summarizationModel, or leave both empty')
  }
  const hasUserTokens = config.leafUserTokens > 0
  const hasAgentTokens = config.leafAgentTokens > 0
  if (hasUserTokens !== hasAgentTokens) {
    throw new Error('context-history-tree: set both leafUserTokens and leafAgentTokens, or leave both 0 for the automatic 1:3 split')
  }
  if (hasUserTokens && config.leafUserTokens + config.leafAgentTokens > config.leafTokens) {
    throw new Error('context-history-tree: leafUserTokens + leafAgentTokens must not exceed leafTokens')
  }
  if (config.summaryMaxTokens > 0 && config.summaryMaxTokens < config.leafTokens) {
    throw new Error('context-history-tree: summaryMaxTokens must be 0 (auto), -1 (model default), or at least leafTokens')
  }
  if (config.budgetTokens < config.leafTokens + 384) {
    throw new Error('context-history-tree: budgetTokens must exceed leafTokens by at least 384 tokens')
  }
  return config
}

function nodeIdText(value) {
  const text = String(value ?? '').trim()
  if (/^n\d+$/.test(text)) return text
  if (/^\d+$/.test(text)) return `n${text}`
  return text
}

export async function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig ?? {})
  const fileLog = createFileLogger()
  fileLog.info('plugin activated', {
    logFile: fileLog.file,
    config,
  })
  const domain = await ctx.storageDomain.open(historyTreeDomain)
  /** @type {Map<string, any>} */
  const states = new Map()
  let unloading = false

  const sessions = domain.table('sessions')
  const nodes = domain.table('nodes')
  const getNode = (sessionId, id) => nodes.get(nodeRecordKey(sessionId, id))

  // The tree is built in the background. Keep this plugin's own model calls
  // bounded so a local compact model that cannot serve concurrent requests is
  // not hit by several leaf/parent compressions at once.
  let summaryActive = 0
  const summaryWaiters = []
  function pumpSummaries() {
    while (summaryActive < config.maxConcurrentSummaries && summaryWaiters.length > 0) {
      const entry = summaryWaiters.shift()
      summaryActive += 1
      Promise.resolve().then(entry.task).then(entry.resolve, entry.reject).finally(() => {
        summaryActive -= 1
        pumpSummaries()
      })
    }
  }
  function withSummaryPermit(task) {
    return new Promise((resolve, reject) => {
      summaryWaiters.push({ task, resolve, reject })
      pumpSummaries()
    })
  }

  const logWarn = (message, data) => {
    try {
      ctx.logger.warn(message)
    } catch {
      // Logging must never break the agent loop.
    }
    fileLog.warn(message, data)
  }

  function getState(sessionId) {
    let state = states.get(sessionId)
    if (state !== undefined) {
      state.disposed = false
      return state
    }
    const stored = sessions.get(sessionRecordKey(sessionId))
    state = {
      sessionId,
      meta: stored === undefined ? createSessionMeta(sessionId) : cloneMeta(stored),
      queue: Promise.resolve(),
      pendingTurns: new Set(),
      needsDigest: false,
      disposed: false,
      abort: new AbortController(),
      turnBuffer: undefined,
      closedTurns: new Set(),
      closedTurnsSynced: false,
      backfillQueued: false,
    }
    states.set(sessionId, state)
    return state
  }

  async function persistMeta(state) {
    state.meta.updatedAt = Date.now()
    await sessions.put(sessionRecordKey(state.sessionId), cloneMeta(state.meta))
  }

  async function putNode(state, node) {
    await nodes.put(nodeRecordKey(state.sessionId, node.id), node)
  }

  function enqueue(state, task, label) {
    const run = state.queue.then(task)
    state.queue = run.catch((error) => {
      if (!state.abort.signal.aborted && !unloading) {
        logWarn(`context-history-tree: ${label} failed: ${errorMessage(error)}`)
      }
    })
    return run
  }

  function currentMetaNode(state, id) {
    return getNode(state.sessionId, id)
  }

  function hasLeafNode(state, turn) {
    const id = state.meta.leafByTurn[String(turn)]
    return id !== undefined && currentMetaNode(state, id) !== undefined
  }

  async function readEvents(sessionId) {
    const snapshot = await ctx.sessionQuery.readSession(sessionId)
    return snapshot.events
  }

  function rememberClosedTurns(state, events) {
    for (const turn of closedTurnNumbers(events)) state.closedTurns.add(turn)
    state.closedTurnsSynced = true
  }

  function summaryRequestFields(request) {
    if (request === undefined) return {}
    return {
      target: request.target,
      contextWindow: request.contextWindow,
      maxInputChars: request.maxInputChars,
      targetTokens: request.targetTokens,
      requestedMaxTokens: request.requestedMaxTokens,
      requestMaxTokens: request.maxOutputTokens,
      outputClamped: request.outputClamped || undefined,
      modelInfoError: request.modelInfoError,
    }
  }

  async function createParent(agent, state, childIds, signal = state.abort.signal) {
    const children = childIds.map(id => currentMetaNode(state, id))
    if (children.some(child => child === undefined)) {
      throw new Error('cannot group history nodes: a child record is missing')
    }
    const childRange = `${childIds[0]}-${childIds[childIds.length - 1]}`
    let request
    try {
      request = await resolveSummaryRequest(ctx, config, agent, signal)
    } catch (error) {
      logWarn(`context-history-tree: summary request resolution failed for parent ${childRange}: ${errorMessage(error)}`, {
        sessionId: state.sessionId,
        phase: 'parent',
        childRange,
      })
    }
    if (signal.aborted || state.abort.signal.aborted || unloading) return false
    const prompt = parentPrompt(children, config, request?.maxInputChars)
    let summary
    try {
      const result = await withSummaryPermit(() => summarize(ctx, config, agent, prompt, signal, request))
      summary = result.text
      fileLog.info('parent summary ok', {
        sessionId: state.sessionId,
        phase: 'parent',
        childRange,
        childCount: children.length,
        promptChars: prompt.length,
        ...result.diagnostics,
        summaryChars: summary.length,
      })
      if (result.diagnostics.finish === 'max-tokens') {
        logWarn(`context-history-tree: parent summary ${childRange} hit the output cap; the summary may be truncated`, {
          sessionId: state.sessionId,
          phase: 'parent',
          childRange,
          ...result.diagnostics,
        })
      }
    } catch (error) {
      if (signal.aborted || state.abort.signal.aborted || unloading) return false
      const diagnostics = error?.diagnostics ?? {}
      logWarn(`context-history-tree: parent summary failed for ${childRange}: ${errorMessage(error)}`, {
        sessionId: state.sessionId,
        phase: 'parent',
        childRange,
        childCount: children.length,
        promptChars: prompt.length,
        ...summaryRequestFields(request),
        ...diagnostics,
        fallback: true,
        error: errorMessage(error),
      })
      summary = fallbackParentSummary(children, config)
    }
    if (signal.aborted || state.abort.signal.aborted || unloading) return false
    summary = capSummary(summary, config)
    const node = makeParentNode(state.meta, children, {
      summary,
      tokens: estimateSummaryTokens(summary),
    })
    await putNode(state, node)
    attachParent(state.meta, node)
    await persistMeta(state)
    return true
  }

  async function normalizeTree(agent, state, signal = state.abort.signal) {
    await growCanonicalTree(
      state.meta,
      id => currentMetaNode(state, id),
      config.fanout,
      childIds => createParent(agent, state, childIds, signal),
    )
  }

  async function ensureLeaf(agent, state, turn, events, signal = state.abort.signal) {
    if (signal.aborted || state.abort.signal.aborted || unloading) return
    const existing = state.meta.leafByTurn[String(turn)]
    if (existing !== undefined) {
      if (currentMetaNode(state, existing) !== undefined) return
      // A malformed/missing leaf record must not make the turn look covered.
      // Drop the stale index entry (and its root pointer if it was a root) so
      // the leaf can be regenerated from the session log.
      delete state.meta.leafByTurn[String(turn)]
      const rootIndex = state.meta.roots.indexOf(existing)
      if (rootIndex !== -1) state.meta.roots.splice(rootIndex, 1)
      await persistMeta(state)
    }
    let baseRequest
    try {
      baseRequest = await resolveSummaryRequest(ctx, config, agent, signal)
    } catch (error) {
      logWarn(`context-history-tree: summary request resolution failed for turn ${turn}: ${errorMessage(error)}`, {
        sessionId: state.sessionId,
        phase: 'leaf',
        turn,
      })
    }
    if (signal.aborted || state.abort.signal.aborted || unloading) return
    const budgets = leafSectionTokenBudgets(config)
    const userRequest = retargetSummaryRequest(config, baseRequest, budgets.userTokens)
    const agentRequest = retargetSummaryRequest(config, baseRequest, budgets.agentTokens)
    const maxInputChars = Math.max(
      baseRequest?.maxInputChars ?? config.maxInputChars,
      userRequest?.maxInputChars ?? config.maxInputChars,
      agentRequest?.maxInputChars ?? config.maxInputChars,
    )
    const eventLog = events ?? await readEvents(state.sessionId)
    if (signal.aborted || state.abort.signal.aborted || unloading) return
    const turnData = extractTurn(eventLog, turn, {
      maxTotalChars: maxInputChars,
    })
    if (turnData === undefined) return
    let nodeInput
    if (turnData.text.trim().length === 0) {
      fileLog.info('leaf empty', {
        sessionId: state.sessionId,
        phase: 'leaf',
        turn,
        messageCount: turnData.messageCount,
        ...summaryRequestFields(baseRequest),
      })
      const summary = capSummary(EMPTY_TURN_SUMMARY, config)
      nodeInput = { summary, tokens: estimateSummaryTokens(summary) }
    } else {
      const sectionSpecs = [
        {
          key: 'user',
          sourceText: String(turnData.userText ?? '').trim(),
          emptyText: '[No user message in this turn.]',
          request: userRequest,
          buildPrompt: () => leafUserPrompt(turnData, config, userRequest?.maxInputChars ?? maxInputChars),
          fallback: () => fallbackUserSummary(turnData),
        },
        {
          key: 'agent',
          sourceText: String(turnData.agentText ?? '').trim(),
          emptyText: '[No agent work in this turn.]',
          request: agentRequest,
          buildPrompt: () => leafAgentPrompt(turnData, config, agentRequest?.maxInputChars ?? maxInputChars),
          fallback: () => fallbackAgentSummary(turnData),
        },
      ]
      const rawSections = {}
      for (const section of sectionSpecs) {
        if (signal.aborted || state.abort.signal.aborted || unloading) return
        if (section.sourceText.length === 0) {
          rawSections[section.key] = section.emptyText
          fileLog.info('leaf section empty', {
            sessionId: state.sessionId,
            phase: 'leaf',
            section: section.key,
            turn,
            messageCount: turnData.messageCount,
            targetTokens: section.request?.targetTokens,
          })
          continue
        }
        const prompt = section.buildPrompt()
        const inputTruncated = section.sourceText.includes('characters omitted from the middle')
          || prompt.includes('characters omitted')
        try {
          const result = await withSummaryPermit(() => summarize(ctx, config, agent, prompt, signal, section.request))
          rawSections[section.key] = result.text
          fileLog.info('leaf summary ok', {
            sessionId: state.sessionId,
            phase: 'leaf',
            section: section.key,
            turn,
            seqStart: turnData.seqStart,
            seqEnd: turnData.seqEnd,
            messageCount: turnData.messageCount,
            turnDataChars: section.sourceText.length,
            promptChars: prompt.length,
            inputTruncated,
            ...result.diagnostics,
            summaryChars: result.text.length,
          })
          if (result.diagnostics.finish === 'max-tokens') {
            logWarn(`context-history-tree: leaf ${section.key} summary for turn ${turn} hit the output cap; the summary may be truncated`, {
              sessionId: state.sessionId,
              phase: 'leaf',
              section: section.key,
              turn,
              ...result.diagnostics,
            })
          }
        } catch (error) {
          if (signal.aborted || state.abort.signal.aborted || unloading) return
          const diagnostics = error?.diagnostics ?? {}
          logWarn(`context-history-tree: leaf ${section.key} summary failed for turn ${turn}: ${errorMessage(error)}`, {
            sessionId: state.sessionId,
            phase: 'leaf',
            section: section.key,
            turn,
            seqStart: turnData.seqStart,
            seqEnd: turnData.seqEnd,
            messageCount: turnData.messageCount,
            turnDataChars: section.sourceText.length,
            promptChars: prompt.length,
            inputTruncated,
            ...summaryRequestFields(section.request),
            ...diagnostics,
            fallback: true,
            error: errorMessage(error),
          })
          rawSections[section.key] = section.fallback()
        }
      }
      if (signal.aborted || state.abort.signal.aborted || unloading) return
      const sections = capLeafSections(rawSections.user, rawSections.agent, config)
      const summary = fullSummaryText(sections)
      nodeInput = {
        summary,
        userSummary: sections.userSummary,
        agentSummary: sections.agentSummary,
        tokens: estimateSummaryTokens(summary),
      }
      fileLog.info('leaf sections built', {
        sessionId: state.sessionId,
        phase: 'leaf',
        turn,
        userTokens: budgets.userTokens,
        agentTokens: budgets.agentTokens,
        userSummaryChars: sections.userSummary.length,
        agentSummaryChars: sections.agentSummary.length,
        summaryChars: summary.length,
      })
    }
    if (signal.aborted || state.abort.signal.aborted || unloading) return
    const node = makeLeafNode(state.meta, {
      turn,
      ...nodeInput,
      timeStart: turnData.timeStart,
      timeEnd: turnData.timeEnd,
      seqStart: turnData.seqStart,
      seqEnd: turnData.seqEnd,
    })
    await putNode(state, node)
    attachLeaf(state.meta, node)
    await persistMeta(state)
    await normalizeTree(agent, state, signal)
  }

  function scheduleLeaf(state, agent, turn, events) {
    if (hasLeafNode(state, turn)) return
    if (state.pendingTurns.has(turn)) return
    state.pendingTurns.add(turn)
    enqueue(state, async () => {
      try {
        if (hasLeafNode(state, turn)) return
        await ensureLeaf(agent, state, turn, events)
      } finally {
        state.pendingTurns.delete(turn)
      }
    }, `turn ${turn}`)
  }

  async function ensureClosedLeaves(agent, state, signal = state.abort.signal) {
    if (!state.closedTurnsSynced) {
      const events = await readEvents(state.sessionId)
      if (signal.aborted || state.abort.signal.aborted || unloading) return
      rememberClosedTurns(state, events)
    }
    const missingTurns = [...state.closedTurns].filter(turn => !hasLeafNode(state, turn))
    if (missingTurns.length === 0) return
    fileLog.info('digest ensure leaves', {
      sessionId: state.sessionId,
      missing: missingTurns.length,
      closedTurns: state.closedTurns.size,
    })
    const events = await readEvents(state.sessionId)
    if (signal.aborted || state.abort.signal.aborted || unloading) return
    rememberClosedTurns(state, events)
    for (const turn of closedTurnNumbers(events)) {
      if (hasLeafNode(state, turn)) continue
      if (signal.aborted || state.abort.signal.aborted || unloading) return
      await ensureLeaf(agent, state, turn, events, signal)
    }
  }

  function coverageLabel(state) {
    if (!state.closedTurnsSynced || state.closedTurns.size === 0) return ''
    for (const turn of state.closedTurns) {
      if (!hasLeafNode(state, turn)) return ''
    }
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (const turn of state.closedTurns) {
      if (turn < min) min = turn
      if (turn > max) max = turn
    }
    return ` Coverage: turns ${min}-${max}.`
  }

  function buildDigest(state) {
    if (state.meta.roots.length === 0) return null
    const headerLine = [
      'Earlier turns of this session, embedded as a hierarchy. Newer ranges are shown in finer detail; older ranges are compressed more. Each entry covers a contiguous turn range; digest summaries may be shortened, so call history_node for a node\'s full summary or original transcript. Call history_node without node_id to list roots, with a node_id to expand it, and with action="original" on a leaf to read that turn\'s original transcript.',
      coverageLabel(state),
    ].join('')
    const digest = renderDigest({
      meta: state.meta,
      getNode: id => currentMetaNode(state, id),
      budget: config.budgetTokens,
      measure: estimateTextTokens,
      headerLine,
      previewChars: config.digestPreviewChars,
    })
    if (digest === null) {
      fileLog.info('digest not built', {
        sessionId: state.sessionId,
        roots: state.meta.roots.length,
        budget: config.budgetTokens,
      })
      return null
    }
    fileLog.info('digest built', {
      sessionId: state.sessionId,
      roots: state.meta.roots.length,
      selectedNodes: digest.ids.length,
      messageTokens: digest.messageTokens,
      budget: config.budgetTokens,
      previewChars: config.digestPreviewChars,
      coverage: coverageLabel(state).trim(),
      overBudget: digest.overBudget,
    })
    if (digest.overBudget) {
      logWarn(`context-history-tree: digest is slightly over its approximate token budget (${digest.messageTokens} > ${config.budgetTokens})`, {
        sessionId: state.sessionId,
        selectedNodes: digest.ids.length,
        messageTokens: digest.messageTokens,
        budget: config.budgetTokens,
      })
    }
    return digest
  }

  function needsDigestAfterHistory(events) {
    let lastCompactionEnd = -1
    let lastDigest = -1
    for (const event of events) {
      if (event.type === 'compaction/end' && event.data.error === undefined) lastCompactionEnd = event.seq
      if (event.type === 'user/message' && event.data.source?.kind === TREE_SOURCE_KIND) lastDigest = event.seq
    }
    return lastCompactionEnd >= 0 && lastDigest < lastCompactionEnd
  }

  function backfill(agent) {
    if (unloading) return
    const state = getState(agent.session.id)
    state.disposed = false
    if (state.backfillQueued) return
    state.backfillQueued = true
    enqueue(state, async () => {
      const startedAt = Date.now()
      try {
        const events = await readEvents(state.sessionId)
        if (state.abort.signal.aborted || unloading) return
        rememberClosedTurns(state, events)
        if (needsDigestAfterHistory(events)) state.needsDigest = true
        const closedTurns = closedTurnNumbers(events)
        const missing = closedTurns.filter(turn => !hasLeafNode(state, turn))
        if (missing.length > 0) {
          fileLog.info('backfill start', {
            sessionId: state.sessionId,
            closedTurns: closedTurns.length,
            missing: missing.length,
            backfillOnAttach: config.backfillOnAttach,
          })
        }
        if (!config.backfillOnAttach) {
          if (missing.length > 0) {
            fileLog.info('backfill deferred', {
              sessionId: state.sessionId,
              closedTurns: closedTurns.length,
              missing: missing.length,
              durationMs: Date.now() - startedAt,
            })
          }
          return
        }
        for (const turn of closedTurns) {
          if (hasLeafNode(state, turn)) continue
          await ensureLeaf(agent, state, turn, events)
        }
        if (missing.length > 0) {
          const remaining = missing.filter(turn => !hasLeafNode(state, turn)).length
          fileLog.info('backfill done', {
            sessionId: state.sessionId,
            closedTurns: closedTurns.length,
            missing: missing.length,
            created: missing.length - remaining,
            remaining,
            durationMs: Date.now() - startedAt,
          })
        }
      } finally {
        state.backfillQueued = false
      }
    }, 'backfill')
  }

  function handleSessionEvent(session, event) {
    if (unloading) return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    const state = getState(session.id)

    if (event.type === 'user/message' && event.data.source?.kind === TREE_SOURCE_KIND) {
      state.needsDigest = false
    }

    let completed
    if (event.type === 'turn/start') {
      state.turnBuffer = { turn: event.data.turn, events: [event] }
    } else if (state.turnBuffer !== undefined) {
      if (event.type === 'turn/end') {
        state.turnBuffer.events.push(event)
        if (state.turnBuffer.turn === event.data.turn) {
          completed = state.turnBuffer
        } else {
          state.closedTurns.add(event.data.turn)
          completed = { turn: event.data.turn, events: undefined }
        }
        state.turnBuffer = undefined
      } else if (BUFFERED_EVENT_TYPES.has(event.type)) {
        state.turnBuffer.events.push(event)
      }
    } else if (event.type === 'turn/end') {
      // The plugin attached after this turn started and missed its prefix;
      // the leaf task will read the log instead of using a live buffer.
      state.closedTurns.add(event.data.turn)
      completed = { turn: event.data.turn, events: undefined }
    }

    if (event.type === 'compaction/end' && event.data.error === undefined) state.needsDigest = true

    if (completed !== undefined) {
      state.closedTurns.add(completed.turn)
      scheduleLeaf(state, agent, completed.turn, completed.events)
    }
  }

  ctx.on('session/event', handleSessionEvent)

  ctx.on('agent/created', ({ agent }) => {
    backfill(agent)
  })

  // A plugin installed or reloaded while agents are already live must catch up
  // with those sessions too; agent/created only covers later ones.
  for (const agent of ctx.agents.list()) backfill(agent)

  ctx.on('agent/disposed', ({ agent }) => {
    const state = states.get(agent.session.id)
    if (state === undefined) return
    state.disposed = true
    state.queue.then(() => {
      if (state.disposed && ctx.agents.get(agent.session.id) === undefined) {
        states.delete(agent.session.id)
      }
    })
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const agent = payload.agent
    const state = states.get(agent.session.id)
    if (state === undefined || !state.needsDigest) return decision

    const digestSignal = AbortSignal.any([state.abort.signal, payload.signal])
    let digest
    try {
      digest = await enqueue(state, async () => {
        if (digestSignal.aborted || unloading) return null
        await ensureClosedLeaves(agent, state, digestSignal)
        if (digestSignal.aborted || unloading) return null
        return buildDigest(state)
      }, 'digest')
    } catch (error) {
      logWarn(`context-history-tree: digest failed: ${errorMessage(error)}`, {
        sessionId: agent.session.id,
        error: errorMessage(error),
      })
      digest = null
    }
    if (!digestSignal.aborted && digest === null) state.needsDigest = false
    if (digest === null || unloading || digestSignal.aborted) return decision

    const message = createUserMessage({
      content: [{ type: 'text', text: digest.text }],
      source: { kind: TREE_SOURCE_KIND },
    })
    fileLog.info('digest injected', {
      sessionId: agent.session.id,
      selectedNodes: digest.ids.length,
      messageTokens: digest.messageTokens,
      budget: config.budgetTokens,
      coverage: coverageLabel(state).trim(),
    })
    // The digest is background for the new user message, not a new request;
    // put it before the claimed messages for this step.
    return { ...decision, messages: [message, ...decision.messages] }
  })

  ctx.effect(() => async () => {
    unloading = true
    fileLog.info('plugin unloading', { activeSessions: states.size })
    const entries = [...states.values()]
    for (const state of entries) state.abort.abort()
    await Promise.allSettled(entries.map(state => state.queue))
    states.clear()
    await domain.close()
  })

  ctx.tools.register(defineTool({
    name: 'history_node',
    description: 'Inspect this session\'s hierarchical history tree. Omit node_id to list root nodes. With node_id, return that node\'s full summary and previews of its children. Use repeated calls to descend to a leaf; for a leaf, action="original" returns the original turn transcript in character slices.',
    parameters: {
      node_id: {
        type: 'string',
        description: 'Node id from the history digest or a previous call, such as n42. Omit to list roots.',
      },
      action: {
        type: 'string',
        enum: ['node', 'original'],
        description: '"node" (default) reads a node and its children; "original" returns a leaf turn\'s transcript.',
      },
      offset: {
        type: 'integer',
        description: 'Character offset for action="original" (default 0).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.signal.aborted) throw exec.signal.reason ?? new Error('aborted')
      const agent = exec.agent
      if (agent === undefined) throw new Error('history_node requires a live agent session')
      const state = getState(agent.session.id)
      const action = args.action ?? 'node'
      const getMetaNode = id => currentMetaNode(state, id)

      if (action === 'original') {
        if (args.node_id === undefined) throw new Error('action="original" requires a node_id')
        const id = nodeIdText(args.node_id)
        const node = getMetaNode(id)
        if (node === undefined) throw new Error(`unknown history node "${id}"`)
        if (node.childIds.length > 0) throw new Error(`node ${id} is not a leaf; expand it first`)
        const events = await readEvents(state.sessionId)
        if (exec.signal.aborted) throw exec.signal.reason ?? new Error('aborted')
        const turnData = extractTurn(events, node.turnStart, {
          full: true,
          includeSeqs: true,
        })
        if (turnData === undefined) throw new Error(`turn ${node.turnStart} is not present in this session log`)
        const offset = Number.isInteger(args.offset) ? Math.max(0, args.offset) : 0
        const slice = sliceCodePoints(turnData.text, offset, config.maxOriginalChars)
        const lines = [
          `Leaf ${node.id}, turn ${node.turnStart} (events ${turnData.seqStart}-${turnData.seqEnd}, ${formatTimeRange(node)}).`,
          '',
          'Leaf summary:',
          fullSummaryText(node),
          '',
          `Original transcript, characters ${slice.start}-${slice.end} of ${slice.total}:`,
          slice.text.length === 0 ? '(empty)' : slice.text,
        ]
        if (slice.end < slice.total) {
          lines.push('', `Call history_node with node_id="${node.id}", action="original", offset=${slice.end} to continue.`)
        }
        return lines.join('\n')
      }

      if (args.node_id === undefined) {
        return renderRoots(state.meta, getMetaNode, { previewChars: config.previewChars })
      }
      const id = nodeIdText(args.node_id)
      const node = getMetaNode(id)
      if (node === undefined) throw new Error(`unknown history node "${id}"`)
      return renderNodeOverview(node, getMetaNode, { previewChars: config.previewChars })
    },
  }))
}
