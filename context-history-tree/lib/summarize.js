/**
 * Model calls and prompt construction for tree nodes.
 *
 * The target follows the same fallback order as compaction-basic: explicit
 * plugin configuration, then the latest routed request, then AgentOptions.
 * Every successful summary is plain text; callers turn failures into a
 * deterministic, truncated fallback so the tree still covers every turn.
 */

import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { selectSummaryReasoningEffort, summaryRequestLimits } from './limits.js'

const SYSTEM_PROMPT = [
  'You compress conversation history for an AI coding assistant.',
  'Produce a dense, faithful summary that another model can use to recover what happened and where to look for details.',
  'Preserve user intent, corrections, decisions and their reasons, exact file paths, commands, identifiers, error strings, numbers, and unfinished work.',
  'Do not invent facts. Do not mention summarization, checkpoints, tree nodes, or internal context management.',
  'Write in the conversation\'s dominant language. Output only the summary text.',
].join(' ')

function capChars(text, limit) {
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return text
  const marker = `\n[... ${text.length - limit} characters omitted ...]\n`
  const remaining = Math.max(0, limit - marker.length)
  const head = Math.ceil(remaining * 0.6)
  const tail = Math.max(0, remaining - head)
  return `${text.slice(0, head)}${marker}${tail === 0 ? '' : text.slice(-tail)}`
}

function conversationTarget(agent) {
  const latest = agent.session.requestHeader()?.config
  if (latest !== undefined && latest.provider.length > 0 && latest.model.length > 0) {
    return { provider: latest.provider, model: latest.model, source: 'routed' }
  }
  const options = agent.options
  if (
    options.provider !== undefined
    && options.provider.length > 0
    && options.model !== undefined
    && options.model.length > 0
  ) {
    return { provider: options.provider, model: options.model, source: 'agent-options' }
  }
  return undefined
}

export function resolveSummaryTarget(config, agent, ctx) {
  const configuredProvider = config.summarizationProvider?.trim() ?? ''
  const configuredModel = config.summarizationModel?.trim() ?? ''
  const agentCompaction = agent?.ctx?.get?.('compaction')
  const rootCompaction = ctx?.get?.('compaction')
  const compaction = agentCompaction ?? rootCompaction
  const compactionScope = agentCompaction !== undefined
    ? 'agent'
    : rootCompaction !== undefined
      ? 'root'
      : 'none'
  if (configuredProvider.length > 0 && configuredModel.length > 0) {
    return {
      provider: configuredProvider,
      model: configuredModel,
      source: 'plugin',
      compactionScope,
    }
  }

  // compaction-basic resolves its summary route per conversation target:
  // an exact model policy override wins, then the global summary target, then
  // the routed model itself. Mirror that order here. The compaction service is
  // usually mounted in the agent/preset scope, not at the profile root, so
  // prefer the agent's context.
  const target = conversationTarget(agent)
  const compactionConfig = compaction?.config
  const policy = target === undefined
    ? undefined
    : compactionConfig?.modelPolicies?.find((entry) =>
      entry?.provider === target.provider && entry?.model === target.model)

  const providerValue = policy?.summarizationProvider !== undefined
    ? policy.summarizationProvider
    : compactionConfig?.summarizationProvider
  const modelValue = policy?.summarizationModel !== undefined
    ? policy.summarizationModel
    : compactionConfig?.summarizationModel
  const provider = typeof providerValue === 'string' ? providerValue.trim() : ''
  const model = typeof modelValue === 'string' ? modelValue.trim() : ''
  if (provider.length > 0 && model.length > 0) {
    const fromPolicy = policy !== undefined
      && (policy.summarizationProvider !== undefined || policy.summarizationModel !== undefined)
    return { provider, model, source: fromPolicy ? 'compaction-policy' : 'compaction', compactionScope }
  }

  return target === undefined ? undefined : { ...target, compactionScope }
}

/**
 * Resolve the target and the request limits for one summary call.
 * The output cap is separate from the node target. The input character limit
 * is also reduced when the target model's context window is known and smaller
 * than the configured `maxInputChars`.
 */
export async function resolveSummaryRequest(ctx, config, agent, signal) {
  const target = resolveSummaryTarget(config, agent, ctx)
  if (target === undefined) return undefined

  let modelInfo
  let modelInfoError
  try {
    modelInfo = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
  } catch (error) {
    modelInfoError = error instanceof Error ? error.message : String(error)
  }

  const reasoning = selectSummaryReasoningEffort(config, modelInfo)
  return {
    target,
    modelInfo,
    modelInfoError,
    requestedReasoningEffort: reasoning.requested,
    reasoningEffort: reasoning.effort,
    reasoningEffortSource: reasoning.source,
    ...summaryRequestLimits(config, modelInfo, { reasoningOff: reasoning.effort === 'off' }),
  }
}

export function estimateSummaryTokens(text) {
  return Math.ceil(String(text).length / 4)
}

/** Enforce the node ceiling even if an adapter ignores the output cap. */
export function capSummary(text, config) {
  return capChars(String(text), Math.max(256, config.leafTokens * 4))
}

export function leafPrompt(turnData, config, maxInputChars = config.maxInputChars) {
  const text = capChars(turnData.text, maxInputChars)
  return [
    `Compress this single conversation turn into a compact retrieval summary of at most ${config.leafTokens} tokens.`,
    'Focus on the user request, the actions taken, the outcome, and any facts that would let a later reader decide whether to retrieve this turn in full.',
    '',
    `Turn ${turnData.turn}, spanning events ${turnData.seqStart}-${turnData.seqEnd}.`,
    '',
    '<turn>',
    text,
    '</turn>',
  ].join('\n')
}

export function parentPrompt(children, config, maxInputChars = config.maxInputChars) {
  const lines = [
    `Compress these ${children.length} child summaries into one retrieval node covering turns ${Math.min(...children.map(child => child.turnStart))}-${Math.max(...children.map(child => child.turnEnd))}.`,
    `Keep distinct user goals, decisions, files, commands, errors, and unresolved work so a later reader can tell which older range holds a detail. Output at most ${config.leafTokens} tokens.`,
    '',
    '<children>',
  ]
  for (const child of children) {
    lines.push(`[${child.id}] turns ${child.turnStart}-${child.turnEnd}: ${child.summary}`)
  }
  lines.push('</children>')
  return capChars(lines.join('\n'), maxInputChars)
}

export function fallbackLeafSummary(turnData, config) {
  if (turnData.text.trim().length === 0) return '[No model-visible messages in this turn.]'
  return `[Automatic summary unavailable; truncated transcript follows]\n${capChars(turnData.text, Math.max(512, config.leafTokens * 4 - 64))}`
}

export function fallbackParentSummary(children, config) {
  const body = children
    .map(child => `[${child.id}] turns ${child.turnStart}-${child.turnEnd}: ${child.summary}`)
    .join('\n')
  return `[Automatic summary unavailable; child summaries follow]\n${capChars(body, Math.max(512, config.leafTokens * 4 - 64))}`
}

function withDiagnostics(error, diagnostics) {
  if (error instanceof Error) {
    try {
      error.diagnostics = { ...(error.diagnostics ?? {}), ...diagnostics }
      return error
    } catch {
      // Fall through and wrap a non-extensible error.
    }
  }
  const wrapped = new Error(error instanceof Error ? error.message : String(error))
  wrapped.diagnostics = { ...(error instanceof Error ? error.diagnostics : {}), ...diagnostics }
  return wrapped
}

function describeFailure(diagnostics, maxTokens) {
  const parts = [
    `finish=${diagnostics.finish ?? 'unknown'}`,
    `maxTokens=${maxTokens ?? 'model-default'}`,
    diagnostics.reasoningChars > 0 ? `reasoningChars=${diagnostics.reasoningChars}` : undefined,
    diagnostics.usage?.outputTokens !== undefined ? `outputTokens=${diagnostics.usage.outputTokens}` : undefined,
    diagnostics.usage?.reasoningTokens !== undefined ? `reasoningTokens=${diagnostics.usage.reasoningTokens}` : undefined,
  ]
  return parts.filter(part => part !== undefined).join(', ')
}

/**
 * Run one auxiliary stream through the configured compaction target.
 *
 * @returns `{ text, diagnostics }`; diagnostics records target, request cap,
 * model context, finish reason, usage, and reasoning/text lengths.
 * @throws for an absent target, stream failure, abort, or empty text.
 */
export async function summarize(ctx, config, agent, prompt, signal, request) {
  const startedAt = Date.now()
  const resolved = request ?? await resolveSummaryRequest(ctx, config, agent, signal)
  const target = resolved?.target
  const diagnostics = {
    provider: target?.provider,
    model: target?.model,
    source: target?.source,
    compactionScope: target?.compactionScope,
    leafTokens: config.leafTokens,
    requestedMaxTokens: resolved?.requestedMaxTokens,
    requestMaxTokens: resolved?.maxOutputTokens ?? null,
    outputMode: resolved?.unbounded ? 'model-default' : 'capped',
    maxInputChars: resolved?.maxInputChars,
    contextWindow: resolved?.contextWindow,
    modelDefaultMaxTokens: resolved?.modelInfo?.defaultMaxTokens,
    modelReasoningDefault: resolved?.modelInfo?.reasoning?.defaultEffort,
    modelReasoningEfforts: resolved?.modelInfo?.reasoning?.efforts?.map(effort => effort.id),
    summaryReasoningEffort: resolved?.reasoningEffort ?? null,
    summaryReasoningEffortRequested: resolved?.requestedReasoningEffort || undefined,
    summaryReasoningEffortSource: resolved?.reasoningEffortSource,
    outputClamped: resolved?.outputClamped || undefined,
    modelInfoError: resolved?.modelInfoError,
    promptChars: prompt.length,
    startedAt,
  }
  if (target === undefined) {
    throw withDiagnostics(
      new Error('no provider/model available for the history tree: configure summarizationProvider/summarizationModel, route a request, or set both AgentOptions fields'),
      diagnostics,
    )
  }
  signal?.throwIfAborted()
  const assembler = new BlockAssembler()
  try {
    const options = {
      provider: target.provider,
      model: target.model,
      system: SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      }],
      sessionId: agent.session.id,
      purpose: 'compaction',
      ...(resolved.maxOutputTokens === undefined ? {} : { maxTokens: resolved.maxOutputTokens }),
      ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {}),
      ...(signal === undefined ? {} : { signal }),
    }
    for await (const chunk of ctx.llm.stream(options)) {
      assembler.push(chunk)
    }
  } catch (error) {
    diagnostics.durationMs = Date.now() - startedAt
    diagnostics.error = error instanceof Error ? error.message : String(error)
    throw withDiagnostics(error, diagnostics)
  }
  diagnostics.durationMs = Date.now() - startedAt
  signal?.throwIfAborted()
  const finish = assembler.finish
  diagnostics.finish = finish.kind
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    diagnostics.failureCode = finish.failure?.code
    diagnostics.failureMessage = finish.failure?.message
  }
  diagnostics.usage = assembler.usage

  let blocks
  try {
    blocks = assembler.blocks()
  } catch (error) {
    diagnostics.blockError = error instanceof Error ? error.message : String(error)
    throw withDiagnostics(error, diagnostics)
  }
  diagnostics.blockTypes = blocks.map(block => block.type)
  diagnostics.reasoningChars = blocks.reduce(
    (sum, block) => sum + (block.type === 'reasoning' ? block.text.length : 0),
    0,
  )
  diagnostics.textChars = blocks.reduce(
    (sum, block) => sum + (block.type === 'text' ? block.text.length : 0),
    0,
  )

  if (finish.kind === 'aborted') {
    throw withDiagnostics(signal?.reason ?? new Error('history tree summarization aborted'), diagnostics)
  }
  if (finish.kind === 'error') {
    const failure = finish.failure
    throw withDiagnostics(
      new Error(`history tree summarization failed${failure?.code === undefined ? '' : ` (${failure.code})`}: ${failure?.message ?? 'unknown error'}`),
      diagnostics,
    )
  }

  const text = blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim()
  if (text.length === 0) {
    throw withDiagnostics(
      new Error(`history tree summarization produced no text (${describeFailure(diagnostics, resolved.maxOutputTokens)})`),
      diagnostics,
    )
  }
  return { text, diagnostics }
}
