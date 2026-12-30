/**
 * Pure prompt construction and leaf-section parsing helpers.
 *
 * Kept free of Harness imports so they can be unit tested without a running
 * Host, matching limits.js and tree.js.
 */

import { fullSummaryText } from './tree.js'

export function capChars(text, limit) {
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return text
  const marker = `\n[... ${text.length - limit} characters omitted ...]\n`
  const remaining = Math.max(0, limit - marker.length)
  const head = Math.ceil(remaining * 0.6)
  const tail = Math.max(0, remaining - head)
  return `${text.slice(0, head)}${marker}${tail === 0 ? '' : text.slice(-tail)}`
}

/** Enforce the node ceiling even if an adapter ignores the output cap. */
export function capSummary(text, config) {
  return capChars(String(text), Math.max(256, config.leafTokens * 4))
}

/**
 * Split the node's token budget 1:3 between the leaf sections: one quarter
 * for the user request, three quarters for the agent's work and outcome.
 * With the default leafTokens of 1024 this is 256 + 768 tokens. Explicit
 * leafUserTokens/leafAgentTokens override the split.
 */
export function leafSectionTokenBudgets(config) {
  const total = Number.isFinite(config?.leafTokens)
    ? Math.max(1, Math.trunc(config.leafTokens))
    : 1024
  if (
    Number.isFinite(config?.leafUserTokens)
    && config.leafUserTokens > 0
    && Number.isFinite(config?.leafAgentTokens)
    && config.leafAgentTokens > 0
  ) {
    return {
      userTokens: Math.max(1, Math.trunc(config.leafUserTokens)),
      agentTokens: Math.max(1, Math.trunc(config.leafAgentTokens)),
    }
  }
  const userTokens = Math.max(1, Math.round(total / 4))
  const agentTokens = Math.max(1, total - userTokens)
  return { userTokens, agentTokens }
}

/**
 * Split the leaf summary into a user-request section and an agent-work
 * section, each with its own share of the node's character budget. The
 * Harness token heuristic is four characters per token, so the 1:3 token
 * split maps to the same 1:3 split in characters.
 */
export function capLeafSections(userSummary, agentSummary, config) {
  const { userTokens, agentTokens } = leafSectionTokenBudgets(config)
  return {
    userSummary: capChars(String(userSummary ?? ''), userTokens * 4).trim(),
    agentSummary: capChars(String(agentSummary ?? ''), agentTokens * 4).trim(),
  }
}

/**
 * Prompt for the user-only leaf section. The user text is sent on its own,
 * and the caller caps this model call at the user section's token budget.
 */
export function leafUserPrompt(turnData, config, maxInputChars = config.maxInputChars) {
  const { userTokens } = leafSectionTokenBudgets(config)
  const text = capChars(String(turnData.userText ?? ''), maxInputChars)
  return [
    `Compress only the user messages of this single conversation turn into a retrieval note of at most ${userTokens} tokens.`,
    'Preserve the user\'s requests, constraints, corrections, decisions, and exact wording of key instructions.',
    'Return plain text only, with no section tags or other wrapper.',
    '',
    `Turn ${turnData.turn}, spanning events ${turnData.seqStart}-${turnData.seqEnd}.`,
    '',
    '<user_messages>',
    text,
    '</user_messages>',
  ].join('\n')
}

/**
 * Prompt for the agent-only leaf section. It receives only the assistant and
 * tool text from the turn, so the user request is compressed separately and
 * cannot crowd out the agent's work under the same output cap.
 */
export function leafAgentPrompt(turnData, config, maxInputChars = config.maxInputChars) {
  const { agentTokens } = leafSectionTokenBudgets(config)
  const text = capChars(String(turnData.agentText ?? ''), maxInputChars)
  return [
    `Compress only the assistant actions and tool results of this single conversation turn into a retrieval note of at most ${agentTokens} tokens.`,
    'The user request is stored separately; focus on what the agent did: actions taken, tool calls and results, outcome, errors, exact file paths, commands, identifiers, numbers, and unfinished work.',
    'Return plain text only, with no section tags or other wrapper.',
    '',
    `Turn ${turnData.turn}, spanning events ${turnData.seqStart}-${turnData.seqEnd}.`,
    '',
    '<agent_messages>',
    text,
    '</agent_messages>',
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
    lines.push(`[${child.id}] turns ${child.turnStart}-${child.turnEnd}: ${fullSummaryText(child)}`)
  }
  lines.push('</children>')
  return capChars(lines.join('\n'), maxInputChars)
}

export function fallbackLeafSummary(turnData, config) {
  if (turnData.text.trim().length === 0) return '[No model-visible messages in this turn.]'
  return `[Automatic summary unavailable; truncated transcript follows]\n${capChars(turnData.text, Math.max(512, config.leafTokens * 4 - 64))}`
}

export function fallbackUserSummary(turnData) {
  const raw = String(turnData?.userText ?? '').trim()
  if (raw.length === 0) return '[No user message in this turn.]'
  return raw
}

export function fallbackAgentSummary(turnData) {
  const raw = String(turnData?.agentText ?? '').trim()
  if (raw.length === 0) return '[No agent work in this turn.]'
  return `[Automatic summary unavailable; truncated transcript follows]\n${raw}`
}

export function fallbackParentSummary(children, config) {
  const body = children
    .map(child => `[${child.id}] turns ${child.turnStart}-${child.turnEnd}: ${fullSummaryText(child)}`)
    .join('\n')
  return `[Automatic summary unavailable; child summaries follow]\n${capChars(body, Math.max(512, config.leafTokens * 4 - 64))}`
}
