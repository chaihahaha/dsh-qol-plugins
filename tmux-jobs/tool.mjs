/**
 * Model-facing `tmux_jobs` tool over the durable tracker.
 * @module tmux-jobs/tool
 */

import { isAbsolute, resolve } from 'node:path'
import { renderOutputResult } from './notice.mjs'

/** Actions accepted by the tool. */
const ACTIONS = new Set(['start', 'list', 'output', 'kill', 'retarget'])

/** Fields the parameter schema advertises. */
const FIELDS = new Set(['action', 'command', 'description', 'name', 'cwd', 'job_id', 'max_bytes', 'target_session_id'])

/** Model-facing parameter schema. */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['start', 'list', 'output', 'kill', 'retarget'],
      description: 'Operation: "start" runs a command in a detached tmux session, "list" shows tracked jobs, "output" reads a job log, "kill" stops a running job, "retarget" changes which Session receives the completion notice.',
    },
    command: {
      type: 'string',
      description: 'Shell command to run in a new detached tmux session. Required for action "start".',
    },
    description: {
      type: 'string',
      description: 'Short human label for the job, shown in notices and listings. Optional for "start".',
    },
    name: {
      type: 'string',
      description: 'Optional tmux session name for "start"; letters, digits, ".", "_", and "-" only. Omit to generate one.',
    },
    cwd: {
      type: 'string',
      description: 'Working directory for "start"; a relative path resolves against the Session directory.',
    },
    job_id: {
      type: 'string',
      description: 'Job id returned by "start", "list", or a completion notice. Required for "output", "kill", and "retarget".',
    },
    target_session_id: {
      type: 'string',
      description: 'Session that should receive this job\'s completion notice instead of the launching Session. Optional for "start"; for "retarget" omit it to restore the default target. The target must exist, not be archived, and not be a subagent Session.',
    },
    max_bytes: {
      type: 'integer',
      description: 'Maximum output bytes returned by "output"; defaults to the configured notice bound.',
    },
  },
  required: ['action'],
}

/**
 * Validate model arguments into a request.
 * @param {unknown} raw - parsed model arguments.
 * @returns {object} the validated request.
 * @throws {Error} with a message the model can act on.
 */
export function readRequest(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('arguments must be an object')
  }
  const args = /** @type {Record<string, unknown>} */ (raw)
  for (const key of Object.keys(args)) {
    if (!FIELDS.has(key)) throw new Error(`unknown argument ${JSON.stringify(key)}`)
  }
  const action = args.action
  if (typeof action !== 'string' || !ACTIONS.has(action)) {
    throw new Error('action must be one of "start", "list", "output", "kill", "retarget"')
  }
  const request = { action }
  if (action === 'start') {
    if (typeof args.command !== 'string' || args.command.trim() === '') {
      throw new Error('command is required for action "start"')
    }
    request.command = args.command
    if (args.description !== undefined) {
      if (typeof args.description !== 'string') throw new Error('description must be a string')
      request.description = args.description
    }
    if (args.name !== undefined) {
      if (typeof args.name !== 'string') throw new Error('name must be a string')
      request.name = args.name
    }
    if (args.cwd !== undefined) {
      if (typeof args.cwd !== 'string' || args.cwd.trim() === '') throw new Error('cwd must be a non-empty string')
      request.cwd = args.cwd
    }
    if (args.target_session_id !== undefined) {
      if (typeof args.target_session_id !== 'string' || args.target_session_id.trim() === '') {
        throw new Error('target_session_id must be a non-empty Session id')
      }
      request.target_session_id = args.target_session_id.trim()
    }
    return request
  }
  if (action === 'list') return request
  if (typeof args.job_id !== 'string' || args.job_id.trim() === '') {
    throw new Error(`job_id is required for action ${JSON.stringify(action)}`)
  }
  request.job_id = args.job_id.trim()
  if (action === 'retarget' && args.target_session_id !== undefined) {
    if (typeof args.target_session_id !== 'string' || args.target_session_id.trim() === '') {
      throw new Error('target_session_id must be a non-empty Session id')
    }
    request.target_session_id = args.target_session_id.trim()
  }
  if (action === 'output' && args.max_bytes !== undefined) {
    if (!Number.isSafeInteger(args.max_bytes) || args.max_bytes < 1) {
      throw new Error('max_bytes must be a positive integer')
    }
    request.max_bytes = args.max_bytes
  }
  return request
}

/**
 * Read the current Session directory.
 * @param {any} ctx - plugin context.
 * @param {any} session - agent session.
 * @returns {string} absolute directory.
 */
function sessionDirectory(ctx, session) {
  try {
    const service = ctx.get('workingDirectory')
    const directory = service?.get?.(session)
    if (typeof directory === 'string' && directory !== '') return directory
  } catch {
    // Fall through to the Session header.
  }
  if (typeof session?.header?.cwd === 'string' && session.header.cwd !== '') return session.header.cwd
  return process.cwd()
}

/**
 * Read the durable Session identity and attribution fields of one execution.
 * @param {any} exec - tool execution.
 * @returns {{ sessionId: string, ownerOrigin?: string, fallbackSessionId?: string, seq?: number, cwd: string }} identity.
 * @throws {Error} when the call has no Agent Session.
 */
function sessionIdentity(exec) {
  const session = exec?.agent?.session
  const sessionId = session?.header?.id
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('tmux_jobs needs a Session; call it from an Agent turn')
  }
  return {
    sessionId,
    ownerOrigin: typeof session.header.origin === 'string' ? session.header.origin : undefined,
    fallbackSessionId: session.header.origin === 'subagent' && typeof session.header.parentSession === 'string'
      ? session.header.parentSession
      : undefined,
    seq: typeof session.seq === 'number' ? session.seq : undefined,
    session,
  }
}

/**
 * Render one job row for the listing action.
 * @param {object} record - job record.
 * @returns {string} one text line.
 */
function renderRow(record) {
  const id = record.id
  const name = record.tmux?.sessionName ?? 'tmux'
  let state
  if (record.state === 'starting') {
    state = 'starting'
  } else if (record.state !== 'finished') {
    state = 'running'
  } else if (record.finish?.kind === 'exited') {
    state = typeof record.finish.exitCode === 'number' ? `finished (exit ${record.finish.exitCode})` : 'finished (exit unknown)'
  } else if (record.finish?.kind === 'killed') {
    state = 'killed'
  } else if (record.finish?.kind === 'start-failed') {
    state = 'start failed'
  } else {
    state = `ended (${record.finish?.kind ?? 'unknown'})`
  }
  const notice = record.notification?.suppressed === true
    ? 'notice suppressed'
    : typeof record.notification?.deliveredAt === 'string'
      ? 'notice delivered'
      : record.notification?.undeliverableAt !== undefined
        ? 'notice undeliverable'
        : record.state === 'finished' && record.notification !== undefined
          ? 'notice pending'
          : 'no notice'
  const started = typeof record.createdAt === 'number' ? new Date(record.createdAt).toISOString() : 'unknown'
  const label = (typeof record.description === 'string' && record.description.trim() !== '')
    ? record.description.trim()
    : String(record.command ?? '').split('\n')[0].slice(0, 120)
  const owner = record.ownerSessionId
  const target = record.deliverySessionId ?? record.ownerSessionId
  return `${id}\t${state}\t${notice}\t${name}\t${owner}\t${target}\t${started}\t${label}`
}

/**
 * Build the `tmux_jobs` tool definition.
 * @param {{
 *   ctx: any,
 *   config: ReturnType<typeof import('./config.mjs').resolveConfig>,
 *   tracker: ReturnType<typeof import('./tracker.mjs').createTracker>,
 * }} options - plugin context, configuration, and tracker.
 * @returns {object} the tool definition.
 */
export function createTool({ ctx, config, tracker }) {
  return {
    name: 'tmux_jobs',
    description: 'Run and manage durable background commands in detached tmux sessions. A job started here survives a DeepSeek Harness restart, and the launching Session receives its result at its next step (or is woken if idle) when the pane process exits or the tmux session closes. A tmux session you start from the bash tool is tracked automatically too. Use action "start" for work that must outlive the Harness, "list" to see jobs, "output" to read a job log, "kill" to stop a running job, and "retarget" to send the completion notice to another Session. Prefer this over a process-local background bash job when the command must survive a restart.',
    parameters: PARAMETERS,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe(args) {
      const action = args !== null && typeof args === 'object' ? /** @type {any} */ (args).action : undefined
      return action === 'list' || action === 'output'
    },
    async execute(rawArgs, exec) {
      const request = readRequest(rawArgs)
      const identity = sessionIdentity(exec)
      await tracker.start()
      if (request.action === 'start') {
        const cwd = request.cwd === undefined
          ? sessionDirectory(ctx, identity.session)
          : isAbsolute(request.cwd) ? resolve(request.cwd) : resolve(sessionDirectory(ctx, identity.session), request.cwd)
        const record = await tracker.startJob({
          ownerSessionId: identity.sessionId,
          ownerOrigin: identity.ownerOrigin,
          fallbackSessionId: identity.fallbackSessionId,
          ownerSeq: identity.seq,
          command: request.command,
          description: request.description,
          name: request.name,
          cwd,
          targetSessionId: request.target_session_id,
        })
        const targetLine = record.deliverySessionId === undefined
          ? 'Completion notice target: this Session.'
          : `Completion notice target: Session ${record.deliverySessionId} (instead of this Session).`
        return [
          `Started tmux job ${record.id} in tmux session "${record.tmux.sessionName}" (pane ${record.tmux.paneId}).`,
          'It runs detached. The target Session receives the result at its next step (or starts a turn if idle) when the process exits or the tmux session closes, even after a Harness restart.',
          targetLine,
          `Output log: ${record.output.logPath}`,
          'Use tmux_jobs action "output" with this job_id to read output while it runs, or "kill" to stop it.',
        ].join('\n')
      }
      if (request.action === 'list') {
        const jobs = tracker.listJobs(identity.sessionId, config.listLimit)
        if (jobs.length === 0) return 'No tracked tmux jobs for this Session.'
        return [
          'Tracked tmux jobs (newest first; columns: job_id, state, notice, tmux session, owner, target, started, label):',
          ...jobs.map(renderRow),
        ].join('\n')
      }
      const record = tracker.findJob(identity.sessionId, request.job_id)
      if (record === undefined) {
        throw new Error(`no tmux job "${request.job_id}" is owned by this Session`)
      }
      if (request.action === 'output') {
        const budget = Math.min(request.max_bytes ?? config.inlineOutputBytes, config.toolOutputMaxBytes)
        const output = await tracker.readOutput(record, budget)
        return renderOutputResult(record, output.text, { truncated: output.truncated })
      }
      if (request.action === 'retarget') {
        const updated = await tracker.retargetJob(record, request.target_session_id, identity.sessionId)
        return updated.deliverySessionId === undefined
          ? `Completion notice for tmux job ${updated.id} uses the default target (the launching Session, or its parent when the launching Session is no longer live).`
          : `Completion notice for tmux job ${updated.id} will be delivered to Session ${updated.deliverySessionId}.`
      }
      if (record.state === 'starting') {
        throw new Error(`tmux job "${record.id}" is still starting; retry after it is adopted`)
      }
      if (record.state !== 'running') {
        const output = await tracker.readOutput(record, config.inlineOutputBytes)
        return `tmux job ${record.id} is already finished; nothing was killed.\n`
          + renderOutputResult(record, output.text, { truncated: output.truncated })
      }
      const killed = await tracker.killJob(record)
      if (!killed || record.state !== 'finished') {
        throw new Error(`could not stop tmux job "${record.id}"`)
      }
      const output = await tracker.readOutput(record, config.inlineOutputBytes)
      return `Killed tmux job ${record.id} (tmux session "${record.tmux.sessionName}"). Its completion notice was suppressed because this result delivers it.\n`
        + renderOutputResult(record, output.text, { truncated: output.truncated })
    },
  }
}
