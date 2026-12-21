/**
 * Model-facing wording for a finished tmux job.
 * @module tmux-jobs/notice
 */

import { boundSummary, tailBytes } from './shell.mjs'

/**
 * Render a compact human duration.
 * @param {number} milliseconds - elapsed time.
 * @returns {string} a short duration such as `42s` or `2m 5s`.
 */
export function formatDuration(milliseconds) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

/**
 * Keep a command's first line and bound it for a notice.
 * @param {string} command - original command text.
 * @param {number} [maxChars] - character budget.
 * @returns {string} a readable excerpt.
 */
export function commandExcerpt(command, maxChars = 240) {
  const first = String(command).split('\n').find(line => line.trim() !== '') ?? String(command)
  const text = first.trim()
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

/**
 * The headline of one finished job.
 * @param {object} record - job record.
 * @returns {string} one sentence.
 */
function headline(record) {
  const name = record.tmux?.sessionName ?? 'tmux'
  const finish = record.finish ?? {}
  if (finish.kind === 'exited') {
    return typeof finish.exitCode === 'number'
      ? `Background tmux job ${record.id} (${name}) finished with exit code ${finish.exitCode}.`
      : `Background tmux job ${record.id} (${name}) finished; its exit status is unavailable.`
  }
  if (finish.kind === 'killed') {
    return `Background tmux job ${record.id} (${name}) was killed.`
  }
  if (finish.kind === 'start-failed') {
    const why = typeof finish.reason === 'string' && finish.reason !== '' ? ` (${finish.reason})` : ''
    return `Background tmux job ${record.id} could not be confirmed as started${why}.`
  }
  const why = typeof finish.reason === 'string' && finish.reason !== '' ? ` (${finish.reason})` : ''
  return `Background tmux job ${record.id} (${name}) ended because its tmux pane or session closed${why}; exit status is unavailable.`
}

/**
 * Build the durable notice text and its collapsed summary.
 * @param {object} record - finished job record.
 * @param {{ outputTail?: string, truncated?: boolean }} [result] - captured result override.
 * @returns {{ text: string, summary: string }} notice fields.
 */
export function renderNotification(record, result = record.result ?? {}) {
  const lines = [headline(record)]
  if (typeof record.deliverySessionId === 'string' && record.deliverySessionId !== record.ownerSessionId) {
    lines.push(`Launched by Session: ${record.ownerSessionId}.`)
  }
  const description = typeof record.description === 'string' ? record.description.trim() : ''
  if (description !== '' && description !== commandExcerpt(record.command ?? '')) {
    lines.push(`Description: ${description.length <= 240 ? description : `${description.slice(0, 239)}…`}`)
  }
  if (typeof record.command === 'string' && record.command.trim() !== '') {
    lines.push(`Command: ${commandExcerpt(record.command)}`)
  }
  const startedAt = typeof record.createdAt === 'number' ? record.createdAt : undefined
  const finishedAt = typeof record.finishedAt === 'number' ? record.finishedAt : undefined
  if (startedAt !== undefined && finishedAt !== undefined) {
    lines.push(
      `Started: ${new Date(startedAt).toISOString()}. Finished: ${new Date(finishedAt).toISOString()}` +
      ` (duration ${formatDuration(finishedAt - startedAt)}).`,
    )
  }
  const logPath = record.result?.logPath ?? record.output?.logPath
  const output = typeof result.outputTail === 'string' && result.outputTail !== '' ? result.outputTail : ''
  const captureFailed = record.result?.captureFailed === true
  if (output === '') {
    if (!captureFailed) lines.push('Output: (no output was captured).')
  } else {
    const truncated = result.truncated === true
    const label = logPath === undefined
      ? `Output${truncated ? ' (truncated)' : ''}:`
      : `Output${truncated ? ' (tail; truncated)' : ''} — full log: ${logPath}:`
    lines.push(label)
    lines.push(output.replace(/\n+$/, ''))
  }
  if (captureFailed) {
    const attempts = typeof record.result.captureAttempts === 'number' ? record.result.captureAttempts : undefined
    const why = typeof record.result.captureError === 'string' && record.result.captureError !== ''
      ? `: ${record.result.captureError}`
      : ''
    lines.push(
      `Output capture failed${attempts === undefined ? '' : ` after ${attempts} attempt(s)`}${why}. ` +
      'The tmux pane was left in place for inspection.',
    )
  } else if (record.result?.livePipeUnavailable === true) {
    lines.push(
      'Live output pipe was not attached (the pane already had one, or pipe-pane kept failing); ' +
      'output is the final pane scrollback and may be incomplete.',
    )
  }
  lines.push(
    `The job is no longer running. Continue your earlier work; use tmux_jobs with action "output" and job_id "${record.id}" for more, or "kill" only if a live process remains.`,
  )
  const text = lines.join('\n')
  return {
    text,
    summary: boundSummary(`tmux job ${record.id} ${headline(record)}`),
  }
}

/**
 * Render a tool result for one job's output.
 * @param {object} record - job record.
 * @param {string} text - normalized output text.
 * @param {{ truncated?: boolean, maxBytes?: number, running?: boolean }} [options] - rendering options.
 * @returns {string} model-facing text.
 */
export function renderOutputResult(record, text, options = {}) {
  const name = record.tmux?.sessionName ?? 'tmux'
  const state = record.state === 'finished'
    ? record.finish?.kind === 'exited' && typeof record.finish?.exitCode === 'number'
      ? `finished (exit code ${record.finish.exitCode})`
      : `finished (${record.finish?.kind ?? 'ended'})`
    : 'running'
  const header = `tmux job ${record.id} (${name}) — ${state}`
  const logPath = record.result?.logPath ?? record.output?.logPath
  const body = text === '' ? '(no output captured yet)' : text.replace(/\n+$/, '')
  const captureFailed = record.result?.captureFailed === true
  const livePipeUnavailable = record.result?.livePipeUnavailable === true && !captureFailed
  const suffix = (options.truncated === true
    ? `\n[output truncated${logPath === undefined ? '' : `; full log: ${logPath}`}]`
    : '') + (captureFailed ? '\n[output capture failed; output may be incomplete]' : '')
    + (livePipeUnavailable ? '\n[live output pipe was not attached; output is pane scrollback and may be incomplete]' : '')
  return `${header}\n${body}${suffix}`
}

/**
 * Bound an output string for one tool response.
 * @param {string} text - normalized output.
 * @param {number} maxBytes - byte budget.
 * @returns {{ text: string, truncated: boolean }} the bounded tail.
 */
export function boundOutput(text, maxBytes) {
  return tailBytes(text, maxBytes)
}
