/**
 * Model calls and prompt construction for tree nodes.
 *
 * The target follows the same fallback order as compaction-basic: explicit
 * plugin configuration, then the latest routed request, then AgentOptions.
 * Every successful summary is plain text; callers turn failures into a
 * deterministic, truncated fallback so the tree still covers every turn.
 */

import { BlockAssembler } from '@deepseek-ai/dsh-llm'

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
    return { provider: latest.provider, model: latest.model }
  }
  const options = agent.options
  if (
    options.provider !== undefined
    && options.provider.length > 0
    && options.model !== undefined
    && options.model.length > 0
  ) {
    return { provider: options.provider, model: options.model }
  }
  return undefined
}

export function resolveSummaryTarget(config, agent, ctx) {
  const configuredProvider = config.summarizationProvider?.trim() ?? ''
  const configuredModel = config.summarizationModel?.trim() ?? ''
  if (configuredProvider.length > 0 && configuredModel.length > 0) {
    return { provider: configuredProvider, model: configuredModel }
  }

  // compaction-basic resolves its summary route per conversation target:
  // an exact model policy override wins, then the global summary target, then
  // the routed model itself. Mirror that order here.
  const target = conversationTarget(agent)
  const compactionConfig = ctx?.get?.('compaction')?.config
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
  if (provider.length > 0 && model.length > 0) return { provider, model }

  return target
}

export function estimateSummaryTokens(text) {
  return Math.ceil(String(text).length / 4)
}

/** Enforce the node ceiling even if an adapter ignores the output cap. */
export function capSummary(text, config) {
  return capChars(String(text), Math.max(256, config.leafTokens * 4))
}

export function leafPrompt(turnData, config) {
  const text = capChars(turnData.text, config.maxInputChars)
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

export function parentPrompt(children, config) {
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
  return capChars(lines.join('\n'), config.maxInputChars)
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

/**
 * Run one auxiliary stream through the configured compaction target.
 *
 * @returns the concatenated text blocks.
 * @throws for an absent target, stream failure, abort, or empty text.
 */
export async function summarize(ctx, config, agent, prompt, signal) {
  const target = resolveSummaryTarget(config, agent, ctx)
  if (target === undefined) {
    throw new Error('no provider/model available for the history tree: configure summarizationProvider/summarizationModel, route a request, or set both AgentOptions fields')
  }
  signal?.throwIfAborted()
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({
    provider: target.provider,
    model: target.model,
    system: SYSTEM_PROMPT,
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    }],
    maxTokens: config.leafTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...(signal === undefined ? {} : { signal }),
  })) {
    assembler.push(chunk)
  }
  signal?.throwIfAborted()
  const finish = assembler.finish
  if (finish.kind === 'aborted') throw signal?.reason ?? new Error('history tree summarization aborted')
  if (finish.kind === 'error') {
    const failure = finish.failure
    throw new Error(`history tree summarization failed${failure?.code === undefined ? '' : ` (${failure.code})`}: ${failure?.message ?? 'unknown error'}`)
  }
  const text = assembler.blocks()
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim()
  if (text.length === 0) throw new Error('history tree summarization produced no text')
  return text
}
