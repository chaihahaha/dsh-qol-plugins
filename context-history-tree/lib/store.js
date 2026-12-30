/**
 * Durable sidecar storage for history-tree nodes.
 *
 * The session log remains the source of truth for the conversation itself.
 * These records are derived, regenerable compression nodes; the injected
 * digest and every tool result that expose them are logged as ordinary
 * session events.
 */

import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

const nodeId = z.string().regex(/^n\d+$/)

export const historyNodeSchema = z.object({
  id: nodeId,
  level: z.number().int().min(0),
  childIds: z.array(nodeId),
  turnStart: z.number().int().min(0),
  turnEnd: z.number().int().min(0),
  timeStart: z.number().int(),
  timeEnd: z.number().int(),
  seqStart: z.number().int().min(0),
  seqEnd: z.number().int().min(0),
  summary: z.string(),
  userSummary: z.string().optional(),
  agentSummary: z.string().optional(),
  tokens: z.number().int().min(0),
  createdAt: z.number().int(),
})

export const sessionTreeSchema = z.object({
  sessionId: z.string(),
  roots: z.array(nodeId),
  nextNodeId: z.number().int().min(1),
  leafByTurn: z.object({}).catchall(nodeId),
  updatedAt: z.number().int(),
})

/**
 * Per-record layout keeps each node a separate document. The data is derived,
 * so a malformed old record is backed up and skipped rather than blocking
 * startup; the missing node is simply regenerated from the session log.
 */
export const historyTreeDomain = defineDomain({
  // DSH storage domain names must match /^[a-z][a-z0-9_]*$/, so this uses
  // underscores even though the plugin package name uses hyphens.
  name: 'context_history_tree',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    sessions: domainTable(sessionTreeSchema),
    nodes: domainTable(historyNodeSchema),
  },
})

export function sessionRecordKey(sessionId) {
  return Buffer.from(sessionId, 'utf8').toString('base64url')
}

export function nodeRecordKey(sessionId, nodeIdValue) {
  return `${sessionRecordKey(sessionId)}_${nodeIdValue}`
}
