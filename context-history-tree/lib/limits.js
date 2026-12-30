/**
 * Pure request-limit math for auxiliary summary calls.
 *
 * These functions do not import Harness modules, so the output headroom and
 * context-window calculations can be unit tested without a running Host.
 */

export const MAX_SUMMARY_MAX_TOKENS = 65_536
const DEFAULT_MAX_INPUT_CHARS = 120_000
const INPUT_RESERVE_TOKENS = 1_024
const MIN_EFFECTIVE_INPUT_CHARS = 1_000
// The Harness token heuristic is four characters per token. Reasoning models
// and CJK text can be much denser, so context-window math uses a more
// conservative three characters per token.
const CONSERVATIVE_CHARS_PER_TOKEN = 3

/**
 * Default output-token headroom for an auxiliary summary call. The node
 * target is `leafTokens`, but reasoning models spend part of the output cap
 * before emitting the final summary text. Four times the target leaves room
 * for that reasoning without making every call a large generation.
 */

/**
 * Choose the reasoning effort for an auxiliary summary call.
 *
 * An explicit configured effort is used only when the target model advertises
 * it. With no explicit effort, an advertised `off` level is preferred so
 * summaries do not spend their output budget on reasoning; other models keep
 * their own default.
 */
export function selectSummaryReasoningEffort(config, modelInfo) {
  const requested = String(config.summaryReasoningEffort ?? '').trim()
  const advertised = Array.isArray(modelInfo?.reasoning?.efforts)
    ? modelInfo.reasoning.efforts.map(effort => effort.id).filter(id => typeof id === 'string')
    : []
  if (requested.length > 0) {
    if (advertised.includes(requested)) {
      return { requested, effort: requested, source: 'configured' }
    }
    return { requested, effort: undefined, source: 'ignored-unsupported' }
  }
  if (advertised.includes('off')) {
    return { requested: '', effort: 'off', source: 'auto-off' }
  }
  return { requested: '', effort: undefined, source: 'model-default' }
}

export function defaultSummaryMaxTokens(config, options = {}) {
  const leafTokens = Number.isFinite(options.targetTokens)
    ? options.targetTokens
    : Number.isFinite(config?.leafTokens)
      ? config.leafTokens
      : 1_024
  if (options.reasoningOff === true) return leafTokens
  return Math.min(
    MAX_SUMMARY_MAX_TOKENS,
    Math.max(leafTokens * 4, leafTokens + 2_048),
  )
}

/**
 * Resolve request caps for one summary call.
 *
 * @param config - plugin config with leafTokens, summaryMaxTokens, maxInputChars.
 * @param modelInfo - result of ctx.llm.resolveModelInfo, when available.
 * @returns requestedMaxTokens, the effective maxOutputTokens, the effective
 * maxInputChars, the model context window, whether the output cap was clamped,
 * and whether maxTokens should be omitted so the model uses its own output default.
 */
export function summaryRequestLimits(config, modelInfo, options = {}) {
  const targetTokens = Number.isFinite(options.targetTokens)
    ? options.targetTokens
    : Number.isFinite(config?.leafTokens)
      ? config.leafTokens
      : 1_024
  const contextWindow = Number.isFinite(modelInfo?.context?.contextWindow)
    && modelInfo.context.contextWindow > 0
    ? modelInfo.context.contextWindow
    : undefined
  const configuredMaxInputChars = Number.isFinite(config.maxInputChars)
    ? config.maxInputChars
    : DEFAULT_MAX_INPUT_CHARS

  if (config.summaryMaxTokens < 0) {
    // Negative means "model default": omit the maxTokens field entirely and
    // let the target adapter/model apply its own output capability. Keep half
    // of a known context window available for that output.
    let maxInputChars = configuredMaxInputChars
    if (contextWindow !== undefined) {
      const contextInputChars = Math.max(
        MIN_EFFECTIVE_INPUT_CHARS,
        Math.floor((contextWindow / 2) * CONSERVATIVE_CHARS_PER_TOKEN),
      )
      if (contextInputChars < maxInputChars) maxInputChars = contextInputChars
    }
    return {
      targetTokens,
      requestedMaxTokens: -1,
      maxOutputTokens: undefined,
      maxInputChars,
      contextWindow,
      outputClamped: false,
      unbounded: true,
    }
  }

  const requestedMaxTokens = config.summaryMaxTokens > 0
    ? config.summaryMaxTokens
    : defaultSummaryMaxTokens(config, { ...options, targetTokens })
  let maxOutputTokens = requestedMaxTokens
  let maxInputChars = configuredMaxInputChars
  let outputClamped = false
  if (contextWindow !== undefined) {
    // Keep at least half of the window for input and reserve a little for the
    // system prompt and request framing.
    const maxSafeOutput = Math.max(256, Math.floor(contextWindow / 2))
    if (maxOutputTokens > maxSafeOutput) {
      maxOutputTokens = maxSafeOutput
      outputClamped = true
    }
    const inputBudgetTokens = contextWindow - maxOutputTokens - INPUT_RESERVE_TOKENS
    const contextInputChars = Math.max(
      MIN_EFFECTIVE_INPUT_CHARS,
      Math.floor(Math.max(0, inputBudgetTokens) * CONSERVATIVE_CHARS_PER_TOKEN),
    )
    if (contextInputChars < maxInputChars) maxInputChars = contextInputChars
  }

  return {
    targetTokens,
    requestedMaxTokens,
    maxOutputTokens,
    maxInputChars,
    contextWindow,
    outputClamped,
    unbounded: false,
  }
}
