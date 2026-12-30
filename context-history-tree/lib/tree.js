/**
 * Pure tree bookkeeping for the context history tree.
 *
 * Nothing in this module imports DeepSeek Harness packages. The host supplies
 * node lookup, summarization, and persistence. Keeping the shape decisions
 * here makes the coverage and time/detail tradeoff testable without a running
 * Harness.
 *
 * Node ids are `n<number>` and are allocated by mutating `meta.nextNodeId`.
 * `leafByTurn` maps a stringified turn number to its leaf node id.
 */

export const NODE_ID_PATTERN = /^n\d+$/

/** Deep-ish copy of the plain-JSON meta record. */
export function cloneMeta(meta) {
  return {
    sessionId: meta.sessionId,
    roots: [...meta.roots],
    nextNodeId: meta.nextNodeId,
    leafByTurn: { ...meta.leafByTurn },
    updatedAt: meta.updatedAt,
  }
}

export function createSessionMeta(sessionId, now = Date.now()) {
  return {
    sessionId,
    roots: [],
    nextNodeId: 1,
    leafByTurn: {},
    updatedAt: now,
  }
}

export function allocateNodeId(meta) {
  const id = `n${meta.nextNodeId}`
  meta.nextNodeId += 1
  return id
}

export function hasLeaf(meta, turn) {
  return meta.leafByTurn[String(turn)] !== undefined
}

export function makeLeafNode(meta, { turn, summary, userSummary, agentSummary, tokens, timeStart, timeEnd, seqStart, seqEnd, now = Date.now() }) {
  return {
    id: allocateNodeId(meta),
    level: 0,
    childIds: [],
    turnStart: turn,
    turnEnd: turn,
    timeStart,
    timeEnd,
    seqStart,
    seqEnd,
    summary,
    ...(typeof userSummary === 'string' ? { userSummary } : {}),
    ...(typeof agentSummary === 'string' ? { agentSummary } : {}),
    tokens,
    createdAt: now,
  }
}

export function makeParentNode(meta, children, { summary, tokens, now = Date.now() }) {
  if (children.length === 0) throw new Error('a parent node requires at least one child')
  const timeStarts = children.map(child => child.timeStart)
  const timeEnds = children.map(child => child.timeEnd)
  return {
    id: allocateNodeId(meta),
    level: Math.max(...children.map(child => child.level)) + 1,
    childIds: children.map(child => child.id),
    turnStart: Math.min(...children.map(child => child.turnStart)),
    turnEnd: Math.max(...children.map(child => child.turnEnd)),
    timeStart: Math.min(...timeStarts),
    timeEnd: Math.max(...timeEnds),
    seqStart: Math.min(...children.map(child => child.seqStart)),
    seqEnd: Math.max(...children.map(child => child.seqEnd)),
    summary,
    tokens,
    createdAt: now,
  }
}

/** Add a leaf as a new root. The node must already have been durably written. */
export function attachLeaf(meta, node) {
  meta.roots.push(node.id)
  meta.leafByTurn[String(node.turnStart)] = node.id
}

/**
 * Replace a contiguous run of roots (a parent's children) with the parent.
 * Child order is checked so a stale or corrupted plan cannot splice the wrong
 * range out of the root frontier.
 */
export function attachParent(meta, node) {
  const { childIds } = node
  if (childIds.length === 0) throw new Error('a parent node requires children')
  const start = meta.roots.indexOf(childIds[0])
  if (start === -1) throw new Error(`parent child ${childIds[0]} is not a root`)
  for (let index = 0; index < childIds.length; index += 1) {
    if (meta.roots[start + index] !== childIds[index]) {
      throw new Error(`parent children are not contiguous at root position ${start + index}`)
    }
  }
  meta.roots.splice(start, childIds.length, node.id)
}

/**
 * Return the last `fanout` roots when they all share a level, else null.
 * This builds the canonical 20-leaves -> one parent structure while allowing
 * a partially filled older range to remain at the root frontier.
 */
export function tailSameLevelGroup(meta, getNode, fanout) {
  if (meta.roots.length < fanout) return null
  const ids = meta.roots.slice(-fanout)
  const nodes = ids.map(getNode)
  if (nodes.some(node => node === undefined)) return null
  const level = nodes[0].level
  return nodes.every(node => node.level === level) ? ids : null
}

/**
 * Grow the canonical tree: keep grouping the newest `fanout` same-level roots
 * until no full group remains. The digest budget does not change this shape;
 * it only changes how the digest renders the tree.
 *
 * `createParent(childIds)` performs the model call and persists the parent,
 * returning false when work was aborted or failed. The function returns false
 * in that case and true when the tree has no complete group left.
 */
export async function growCanonicalTree(meta, getNode, fanout, createParent) {
  const guard = 100_000
  for (let pass = 0; pass < guard; pass += 1) {
    const group = tailSameLevelGroup(meta, getNode, fanout)
    if (group === null) return true
    if (!await createParent(group)) return false
  }
  throw new Error('history tree grouping exceeded its safety bound')
}

function collapseWhitespace(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

function formatClock(time) {
  if (!Number.isFinite(time)) return 'unknown time'
  return `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')}Z`
}

export function formatTimeRange(node) {
  const start = formatClock(node.timeStart)
  const end = formatClock(node.timeEnd)
  return start === end ? start : `${start}..${end}`
}

export function formatTurnRange(node) {
  return node.turnStart === node.turnEnd
    ? `turn ${node.turnStart}`
    : `turns ${node.turnStart}-${node.turnEnd}`
}

/**
 * Preview length for a digest line. Leaves get the configured maximum;
 * each older level gets a shorter preview. The full summary stays in storage
 * and remains available through `history_node`.
 */
export function digestPreviewChars(level, maxChars) {
  if (!Number.isFinite(maxChars)) return Number.POSITIVE_INFINITY
  if (maxChars <= 0) return 0
  return Math.max(80, Math.round(maxChars / (level + 1)))
}

export function hasLeafSections(node) {
  return typeof node?.userSummary === 'string' || typeof node?.agentSummary === 'string'
}

/**
 * Full stored summary text for a node. Split leaves use their two sections
 * (user request and agent work) without digest preview truncation; legacy
 * leaves and parent nodes use the single summary string.
 */
export function fullSummaryText(node) {
  if (hasLeafSections(node)) {
    const sections = []
    if (typeof node.userSummary === 'string') {
      sections.push(`User request:\n${node.userSummary}`)
    }
    if (typeof node.agentSummary === 'string') {
      sections.push(`Agent work:\n${node.agentSummary}`)
    }
    const text = sections.join('\n\n')
    if (text.length > 0) return text
  }
  return String(node?.summary ?? '')
}

export function previewText(text, limit) {
  const flat = collapseWhitespace(text)
  if (!Number.isFinite(limit)) return flat
  if (limit <= 0) return ''
  const points = codePoints(flat)
  if (points.length <= limit) return flat
  return `${points.slice(0, Math.max(0, limit - 1)).join('')}…`
}

function summaryPreview(node, limit) {
  if (hasLeafSections(node)) {
    const parts = []
    if (typeof node.userSummary === 'string') {
      parts.push(`User: ${previewText(node.userSummary, limit)}`)
    }
    if (typeof node.agentSummary === 'string') {
      parts.push(`Agent: ${previewText(node.agentSummary, limit)}`)
    }
    if (parts.length > 0) return parts.join(' | ')
  }
  return previewText(node.summary, limit)
}

export function renderNodeLine(node, previewChars = Number.POSITIVE_INFINITY) {
  const summary = Number.isFinite(previewChars)
    ? summaryPreview(node, previewChars)
    : collapseWhitespace(fullSummaryText(node))
  return `- [${node.id}] L${node.level} ${formatTurnRange(node)} ${formatTimeRange(node)}: ${summary}`
}

/** Heuristic text cost matching the Harness token meter's 4-chars-per-token estimate. */
export function estimateTextTokens(text) {
  return Math.ceil(String(text).length / 4)
}

export function estimateMessageTokens(text) {
  return estimateTextTokens(text) + 8
}

export function nodeCost(node, measure = estimateTextTokens, previewChars = Number.POSITIVE_INFINITY) {
  return measure(`${renderNodeLine(node, previewChars)}\n`)
}

export function rootsCost(meta, getNode, measure = estimateTextTokens) {
  let total = 0
  for (const id of meta.roots) {
    const node = getNode(id)
    if (node !== undefined) total += nodeCost(node, measure)
  }
  return total
}

/**
 * Select an antichain covering every leaf under the node budget.
 *
 * The initial cut is the root frontier. Splitting a node replaces it with all
 * of its children, preserving coverage, and uses the spare budget to move the
 * most recent ranges closer to their leaves. Cost-neutral or cost-reducing
 * splits are always accepted.
 *
 * `previewChars` is the leaf-level summary cap for digest lines. Higher levels
 * use shorter previews, so an old root costs far less than a recent leaf and
 * more recent nodes can be shown.
 */
export function selectDigestNodes(meta, getNode, budget, measure = estimateTextTokens, previewChars = Number.POSITIVE_INFINITY) {
  const previewOf = node => digestPreviewChars(node.level, previewChars)
  const costOf = node => nodeCost(node, measure, previewOf(node))
  const livingRoots = meta.roots.filter(id => getNode(id) !== undefined)
  const cut = [...livingRoots]
  let total = 0
  for (const id of cut) total += costOf(getNode(id))

  // A split always replaces one node with strictly lower-level children, so a
  // valid tree terminates. The generous guard only contains a corrupted cycle.
  const guard = 1_000_000
  for (let pass = 0; pass < guard; pass += 1) {
    let changed = false
    for (let index = cut.length - 1; index >= 0; index -= 1) {
      const node = getNode(cut[index])
      if (node === undefined || node.childIds.length === 0) continue
      const children = node.childIds.map(getNode)
      if (children.some(child => child === undefined)) continue
      const childCost = children.reduce((sum, child) => sum + costOf(child), 0)
      const delta = childCost - costOf(node)
      if (delta <= 0 || total + delta <= budget) {
        cut.splice(index, 1, ...node.childIds)
        total += delta
        changed = true
        break
      }
    }
    if (!changed) break
  }
  return { ids: cut, total, fits: total <= budget }
}

/**
 * Render the injected digest cut. The header and closing tag are included in
 * the budget; `reserveTokens` leaves room for the message framing and rounding.
 */
export function renderDigest({
  meta,
  getNode,
  budget,
  measure = estimateTextTokens,
  headerLine,
  previewChars = Number.POSITIVE_INFINITY,
  reserveTokens = 64,
}) {
  if (meta.roots.length === 0) return null
  const header = `<history-tree>\n${headerLine}`
  const closing = '</history-tree>'
  const fixedCost = measure(`${header}\n`) + measure(closing)
  const nodeBudget = budget - fixedCost - reserveTokens
  if (nodeBudget <= 0) return null
  const selection = selectDigestNodes(meta, getNode, nodeBudget, measure, previewChars)
  const lines = selection.ids
    .map(id => {
      const node = getNode(id)
      return renderNodeLine(node, digestPreviewChars(node.level, previewChars))
    })
    .join('\n')
  const text = `${header}\n${lines}\n${closing}`
  const messageTokens = estimateMessageTokens(text)
  return {
    text,
    ids: selection.ids,
    nodeBudget,
    selectedCost: selection.total,
    messageTokens,
    overBudget: messageTokens > budget,
  }
}

function codePoints(text) {
  return Array.from(String(text))
}

export function renderPreviewLine(node, previewChars) {
  return `- [${node.id}] L${node.level} ${formatTurnRange(node)} ${formatTimeRange(node)}: ${summaryPreview(node, previewChars)}`
}

function rootList(meta, getNode, previewChars) {
  const ids = meta.roots.filter(id => getNode(id) !== undefined)
  if (ids.length === 0) return []
  const limit = 60
  if (ids.length <= limit) return ids.map(id => renderPreviewLine(getNode(id), previewChars))
  const half = Math.floor(limit / 2)
  return [
    ...ids.slice(0, half).map(id => renderPreviewLine(getNode(id), previewChars)),
    `... ${ids.length - limit} root nodes omitted; use a node id above or inspect the digest ...`,
    ...ids.slice(-half).map(id => renderPreviewLine(getNode(id), previewChars)),
  ]
}

export function renderRoots(meta, getNode, { previewChars }) {
  const lines = rootList(meta, getNode, previewChars)
  if (lines.length === 0) return 'No history tree nodes exist for this session yet.'
  return [
    `Root nodes for session ${meta.sessionId} (${meta.roots.length} roots, oldest first):`,
    ...lines,
    '',
    'Call history_node with a node_id to read that node and its children.',
  ].join('\n')
}

export function renderNodeOverview(node, getNode, { previewChars }) {
  const head = `Node ${node.id} — level ${node.level}, ${formatTurnRange(node)}, events ${node.seqStart}-${node.seqEnd}, ${formatTimeRange(node)}.`
  if (node.childIds.length === 0) {
    const summaryLines = []
    if (hasLeafSections(node)) {
      if (typeof node.userSummary === 'string') {
        summaryLines.push('User request:', node.userSummary)
      }
      if (typeof node.agentSummary === 'string') {
        if (summaryLines.length > 0) summaryLines.push('')
        summaryLines.push('Agent work:', node.agentSummary)
      }
    } else {
      summaryLines.push('Leaf summary:', node.summary)
    }
    return [
      head,
      '',
      ...summaryLines,
      '',
      'This is a leaf. Call history_node with action="original" to read the turn transcript.',
    ].join('\n')
  }
  const childLines = node.childIds.map((id) => {
    const child = getNode(id)
    return child === undefined
      ? `- [${id}] (node record missing)`
      : renderPreviewLine(child, previewChars)
  })
  return [
    head,
    '',
    'Summary:',
    node.summary,
    '',
    `Children (${node.childIds.length}, oldest first):`,
    ...childLines,
    '',
    'Call history_node with a child id to expand it.',
  ].join('\n')
}
