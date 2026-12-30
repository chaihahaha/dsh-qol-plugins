import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attachLeaf,
  attachParent,
  createSessionMeta,
  digestPreviewChars,
  estimateTextTokens,
  growCanonicalTree,
  makeLeafNode,
  makeParentNode,
  renderDigest,
  renderNodeOverview,
  renderRoots,
  selectDigestNodes,
} from '../lib/tree.js'

function createFixture() {
  const meta = createSessionMeta('session-test')
  const nodes = new Map()
  return { meta, nodes, getNode: id => nodes.get(id) }
}

function addLeaf(fixture, turn, summary, timeStart = 1_000 + turn * 100, timeEnd = timeStart + 50) {
  const node = makeLeafNode(fixture.meta, {
    turn,
    summary,
    tokens: Math.ceil(summary.length / 4),
    timeStart,
    timeEnd,
    seqStart: turn * 10,
    seqEnd: turn * 10 + 9,
    now: 2_000 + turn,
  })
  fixture.nodes.set(node.id, node)
  attachLeaf(fixture.meta, node)
  return node
}

function addParent(fixture, childIds, summary) {
  const children = childIds.map(id => fixture.getNode(id))
  const node = makeParentNode(fixture.meta, children, {
    summary,
    tokens: Math.ceil(summary.length / 4),
    now: 9_000,
  })
  fixture.nodes.set(node.id, node)
  attachParent(fixture.meta, node)
  return node
}

async function grow(fixture, fanout = 20) {
  await growCanonicalTree(
    fixture.meta,
    fixture.getNode,
    fanout,
    async (childIds) => {
      addParent(fixture, childIds, 'parent summary')
      return true
    },
  )
}

function leafIdsUnder(fixture, id) {
  const node = fixture.getNode(id)
  if (node.childIds.length === 0) return [node.id]
  return node.childIds.flatMap(child => leafIdsUnder(fixture, child))
}

test('twenty leaves become one level-1 parent with a contiguous range', async () => {
  const fixture = createFixture()
  for (let turn = 1; turn <= 20; turn += 1) addLeaf(fixture, turn, `leaf ${turn}`)
  await grow(fixture, 20)

  assert.equal(fixture.meta.roots.length, 1)
  const root = fixture.getNode(fixture.meta.roots[0])
  assert.equal(root.level, 1)
  assert.equal(root.turnStart, 1)
  assert.equal(root.turnEnd, 20)
  assert.equal(root.childIds.length, 20)
  assert.equal(fixture.meta.leafByTurn['20'], 'n20')

  const leaves = leafIdsUnder(fixture, root.id)
  assert.equal(leaves.length, 20)
  assert.equal(new Set(leaves).size, 20)
})

test('the root frontier covers every leaf and stays chronological', async () => {
  const fixture = createFixture()
  for (let turn = 1; turn <= 57; turn += 1) {
    addLeaf(fixture, turn, `leaf ${turn} summary with some detail`)
    await grow(fixture, 20)
  }

  const covered = fixture.meta.roots.flatMap(id => leafIdsUnder(fixture, id))
  assert.equal(covered.length, 57)
  assert.deepEqual([...covered].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))), covered)

  let previousTurn = 0
  for (const id of fixture.meta.roots) {
    const node = fixture.getNode(id)
    assert.ok(node.turnStart > previousTurn, 'roots must be in increasing turn order')
    previousTurn = node.turnEnd
  }
})

test('canonical growth is 20-ary regardless of summary length', async () => {
  const fixture = createFixture()
  for (let turn = 1; turn <= 8_000; turn += 1) {
    addLeaf(fixture, turn, `leaf ${turn} summary ${'detail '.repeat(30)}`)
    await grow(fixture, 20)
  }

  assert.equal(fixture.meta.roots.length, 1)
  const root = fixture.getNode(fixture.meta.roots[0])
  assert.equal(root.level, 3)
  assert.equal(root.turnStart, 1)
  assert.equal(root.turnEnd, 8_000)

  let parents = 0
  for (const node of fixture.nodes.values()) {
    if (node.childIds.length === 0) continue
    parents += 1
    assert.equal(node.childIds.length, 20, `node ${node.id} must have exactly 20 children`)
    assert.equal(
      node.level,
      Math.max(...node.childIds.map(id => fixture.getNode(id).level)) + 1,
    )
  }
  assert.equal(parents, 400 + 20 + 1)
})

test('digest previews shrink with depth and expand the newest ranges first', () => {
  const fixture = createFixture()
  const olderLeaves = []
  for (let turn = 1; turn <= 20; turn += 1) {
    olderLeaves.push(addLeaf(fixture, turn, `older ${'detail '.repeat(200)}`))
  }
  const older = addParent(fixture, olderLeaves.map(node => node.id), 'older parent '.repeat(40))

  const recentLeaves = []
  for (let turn = 21; turn <= 40; turn += 1) {
    recentLeaves.push(addLeaf(fixture, turn, `recent ${'detail '.repeat(200)}`))
  }
  const recent = addParent(fixture, recentLeaves.map(node => node.id), 'recent parent '.repeat(40))

  assert.deepEqual(fixture.meta.roots, [older.id, recent.id])
  const digest = renderDigest({
    meta: fixture.meta,
    getNode: fixture.getNode,
    budget: 2_400,
    measure: estimateTextTokens,
    headerLine: 'Header.',
    previewChars: 240,
  })
  assert.ok(digest !== null)
  assert.equal(digest.overBudget, false)
  assert.ok(digest.ids.includes(older.id), 'the older parent should stay whole')
  assert.equal(digest.ids.includes(recent.id), false, 'the recent parent should be split')
  for (const leaf of recentLeaves) assert.ok(digest.ids.includes(leaf.id))

  const covered = digest.ids.flatMap(id => leafIdsUnder(fixture, id))
  assert.equal(covered.length, 40)
  assert.equal(new Set(covered).size, 40)
})

test('selection preserves complete leaf coverage', async () => {
  const fixture = createFixture()
  for (let turn = 1; turn <= 47; turn += 1) {
    addLeaf(fixture, turn, `leaf ${turn} has enough words to make a non-trivial cost`)
    await grow(fixture, 20)
  }
  const allLeaves = Object.values(fixture.meta.leafByTurn).sort()
  const selected = selectDigestNodes(fixture.meta, fixture.getNode, 2_000, estimateTextTokens, 240)
  const covered = selected.ids.flatMap(id => leafIdsUnder(fixture, id)).sort()
  assert.deepEqual(covered, allLeaves)
})

test('preview length is based on node level', () => {
  assert.equal(digestPreviewChars(0, 240), 240)
  assert.equal(digestPreviewChars(1, 240), 120)
  assert.equal(digestPreviewChars(2, 240), 80)
  assert.equal(digestPreviewChars(5, 240), 80)
  assert.equal(digestPreviewChars(0, Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY)
})

test('node and root views carry turn, event, and time metadata', () => {
  const fixture = createFixture()
  const leaf = addLeaf(fixture, 1, 'the only leaf')
  const overview = renderNodeOverview(leaf, fixture.getNode, { previewChars: 160 })
  assert.match(overview, /level 0, turn 1, events 10-19/)
  assert.match(overview, /This is a leaf/)
  const roots = renderRoots(fixture.meta, fixture.getNode, { previewChars: 160 })
  assert.match(roots, /\[n1\] L0 turn 1/)
})

test('split leaf digest previews user and agent fields separately', () => {
  const fixture = createFixture()
  const userSummary = `user ${'u'.repeat(600)}`
  const agentSummary = `agent ${'a'.repeat(600)}`
  const node = makeLeafNode(fixture.meta, {
    turn: 1,
    summary: `User request:\n${userSummary}\n\nAgent work:\n${agentSummary}`,
    userSummary,
    agentSummary,
    tokens: 300,
    timeStart: 1_000,
    timeEnd: 1_050,
    seqStart: 10,
    seqEnd: 19,
  })
  fixture.nodes.set(node.id, node)
  attachLeaf(fixture.meta, node)

  const digest = renderDigest({
    meta: fixture.meta,
    getNode: fixture.getNode,
    budget: 10_000,
    measure: estimateTextTokens,
    headerLine: 'Header.',
    previewChars: 60,
  })
  assert.ok(digest !== null)
  assert.match(digest.text, /User: user u+…/)
  assert.match(digest.text, /Agent: agent a+…/)

  const overview = renderNodeOverview(node, fixture.getNode, { previewChars: 160 })
  assert.match(overview, /User request:\nuser u+/)
  assert.match(overview, /Agent work:\nagent a+/)
  assert.match(overview, /This is a leaf/)
})

test('digest rendering stays under the supplied message budget', async () => {
  const fixture = createFixture()
  for (let turn = 1; turn <= 47; turn += 1) {
    addLeaf(fixture, turn, `leaf ${turn} summary ${'detail '.repeat(30)}`)
    await grow(fixture, 20)
  }
  const digest = renderDigest({
    meta: fixture.meta,
    getNode: fixture.getNode,
    budget: 1_600,
    measure: estimateTextTokens,
    headerLine: 'Earlier turns, newest in finer detail.',
    previewChars: 240,
  })
  assert.ok(digest !== null)
  assert.equal(digest.overBudget, false)
  assert.ok(digest.messageTokens <= 1_600)
  assert.match(digest.text, /^<history-tree>\n/)
  assert.match(digest.text, /<\/history-tree>$/)
})
