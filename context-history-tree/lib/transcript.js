/**
 * Turn-window extraction and model-facing transcript formatting.
 *
 * A turn is the log range from `turn/start` through its matching `turn/end`.
 * User messages carry no turn field, so the window is the only reliable way to
 * attribute them. Compaction checkpoints and this plugin's own digest are
 * deliberately omitted: summarizing them would feed the tree back into itself.
 */

export const TREE_SOURCE_KIND = 'context-history-tree'
const SKIPPED_USER_SOURCES = new Set(['compact-checkpoint', TREE_SOURCE_KIND])
const SKIPPED_TOOL_NAMES = new Set(['history_node'])

const MESSAGE_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/result',
  'developer/message',
  'system/message',
])

function messageOf(event) {
  switch (event.type) {
    case 'user/message':
      return event.data
    case 'assistant/message':
    case 'tool/result':
    case 'developer/message':
    case 'system/message':
      return event.data.message
    default:
      return undefined
  }
}

/** Closed turn windows in log order. */
export function closedTurnWindows(events) {
  const starts = new Map()
  const windows = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event.type === 'turn/start') {
      if (!starts.has(event.data.turn)) starts.set(event.data.turn, index)
    } else if (event.type === 'turn/end') {
      const startIndex = starts.get(event.data.turn)
      if (startIndex !== undefined) {
        windows.push({ turn: event.data.turn, startIndex, endIndex: index })
        starts.delete(event.data.turn)
      }
    }
  }
  return windows
}

export function closedTurnNumbers(events) {
  return closedTurnWindows(events).map(window => window.turn)
}

function findWindow(events, turn) {
  let startIndex
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event.type === 'turn/start' && event.data.turn === turn && startIndex === undefined) {
      startIndex = index
    }
    if (event.type === 'turn/end' && event.data.turn === turn && startIndex !== undefined) {
      return { turn, startIndex, endIndex: index }
    }
  }
  return undefined
}

function truncateMiddle(text, limit) {
  if (!Number.isFinite(limit) || text.length <= limit) return text
  const marker = `\n[... ${text.length - limit} characters omitted ...]\n`
  const remaining = Math.max(0, limit - marker.length)
  const head = Math.ceil(remaining * 0.6)
  const tail = Math.max(0, remaining - head)
  return `${text.slice(0, head)}${marker}${tail === 0 ? '' : text.slice(-tail)}`
}

function formatBlocks(blocks, { limit, includeReasoning = false }) {
  const parts = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    switch (block?.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'reasoning':
        if (includeReasoning && typeof block.text === 'string' && block.text.length > 0) {
          parts.push(`[reasoning]\n${block.text}\n[/reasoning]`)
        }
        break
      case 'tool-call': {
        const argumentLimit = Number.isFinite(limit) ? Math.min(limit, 2000) : Number.POSITIVE_INFINITY
        parts.push(`[tool call: ${block.name}(${truncateMiddle(block.arguments ?? '', argumentLimit)})]`)
        break
      }
      case 'image':
        parts.push('[image]')
        break
      case 'file':
        parts.push('[file]')
        break
      case 'tool-addition':
        parts.push(`[tool added: ${block.toolName}]`)
        break
      case 'tool-removal':
        parts.push(`[tool removed: ${block.toolName}]`)
        break
      default:
        if (block?.type) parts.push(`[${block.type}]`)
    }
  }
  return truncateMiddle(parts.join('\n'), limit)
}

function sourceLabel(message) {
  const kind = message?.source?.kind
  if (kind === undefined || kind === 'user') return 'USER'
  return `USER(${kind})`
}

function formatMessage(message, { callNames, event, limit, includeSeq, includeReasoning }) {
  const prefix = includeSeq ? `[seq ${event.seq}] ` : ''
  const content = formatBlocks(message.content, { limit, includeReasoning })
  const role = message.role
  if (role === 'user') {
    return `${prefix}${sourceLabel(message)}: ${content}`
  }
  if (role === 'assistant') {
    return `${prefix}ASSISTANT: ${content}`
  }
  if (role === 'tool') {
    const name = callNames.get(message.toolCallId ?? message.source?.callId)
    const label = name === undefined ? 'TOOL RESULT' : `TOOL RESULT (${name})`
    return `${prefix}${message.isError === true ? `${label} ERROR` : label}: ${content}`
  }
  if (role === 'developer') {
    return `${prefix}DEVELOPER: ${content}`
  }
  return `${prefix}${String(role).toUpperCase()}: ${content}`
}

function capTotal(text, maxTotalChars) {
  if (!Number.isFinite(maxTotalChars) || maxTotalChars <= 0 || text.length <= maxTotalChars) return text
  const marker = `\n[... ${text.length - maxTotalChars} characters omitted from the middle ...]\n`
  const remaining = Math.max(0, maxTotalChars - marker.length)
  const head = Math.ceil(remaining * 0.6)
  const tail = Math.max(0, remaining - head)
  return `${text.slice(0, head)}${marker}${tail === 0 ? '' : text.slice(-tail)}`
}

/**
 * Format one turn, or return undefined when the session has no closed window
 * for that turn.
 *
 * @param events - session event log, oldest first.
 * @param turn - turn number from `turn/start`/`turn/end`.
 * @param options.full - keep every message and every block untruncated.
 * @param options.includeSeqs - prefix each message with its log sequence.
 * @param options.maxCharsPerMessage - per-message budget when not full.
 * @param options.maxToolResultChars - per-tool-result budget when not full.
 * @param options.maxTotalChars - total budget when not full.
 * @param options.includeReasoning - include reasoning blocks; defaults to
 *   true in full/original mode and false for summary input.
 */
export function extractTurn(events, turn, options = {}) {
  const {
    full = false,
    includeSeqs = false,
    maxCharsPerMessage = 8000,
    maxToolResultChars = 2000,
    maxTotalChars = 120000,
  } = options
  const includeReasoning = options.includeReasoning ?? full
  const window = findWindow(events, turn)
  if (window === undefined) return undefined

  const slice = events.slice(window.startIndex, window.endIndex + 1)
  const callNames = new Map()
  for (const event of slice) {
    if (event.type === 'tool/call') callNames.set(event.data.callId, event.data.name)
    if (event.type === 'assistant/message') {
      for (const block of event.data.message.content ?? []) {
        if (block?.type === 'tool-call') callNames.set(block.id, block.name)
      }
    }
  }

  const candidates = slice.filter(event => MESSAGE_EVENT_TYPES.has(event.type))
  const hasRealUser = candidates.some((event) => {
    if (event.type !== 'user/message') return false
    return event.data?.source?.kind === 'user'
  })

  const parts = []
  const userParts = []
  const agentParts = []
  let messageCount = 0
  for (const event of candidates) {
    const message = messageOf(event)
    if (message === undefined) continue
    if (event.type === 'system/message') continue
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (SKIPPED_USER_SOURCES.has(kind)) continue
      // Summary input prefers real user messages and drops auxiliary injected
      // user messages when a real one exists. The original transcript keeps
      // every model-visible user message except the skipped sources above.
      if (!full && hasRealUser && kind !== 'user') continue
    }
    if (event.type === 'tool/result') {
      const name = callNames.get(event.data.message.toolCallId ?? event.data.message.source?.callId)
      if (name !== undefined && SKIPPED_TOOL_NAMES.has(name)) continue
    }
    const limit = full
      ? Number.POSITIVE_INFINITY
      : event.type === 'tool/result'
        ? maxToolResultChars
        : maxCharsPerMessage
    const formatted = formatMessage(message, { callNames, event, limit, includeSeq: includeSeqs, includeReasoning })
    if (formatted.trim().length === 0) continue
    parts.push(formatted)
    if (event.type === 'user/message') {
      userParts.push(formatted)
    } else {
      agentParts.push(formatted)
    }
    messageCount += 1
  }

  const startEvent = events[window.startIndex]
  const endEvent = events[window.endIndex]
  const join = list => (full ? list.join('\n\n') : capTotal(list.join('\n\n'), maxTotalChars))
  const text = join(parts)
  return {
    turn,
    text,
    userText: join(userParts),
    agentText: join(agentParts),
    messageCount,
    timeStart: startEvent.time,
    timeEnd: endEvent.time,
    seqStart: startEvent.seq,
    seqEnd: endEvent.seq,
  }
}

export function sliceCodePoints(text, offset = 0, limit = Number.POSITIVE_INFINITY) {
  const points = Array.from(String(text))
  const start = Math.max(0, Math.min(points.length, Math.trunc(offset)))
  const end = Math.max(start, Math.min(points.length, start + Math.max(0, Math.trunc(limit))))
  return { text: points.slice(start, end).join(''), start, end, total: points.length }
}
