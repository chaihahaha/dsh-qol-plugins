/**
 * Query and rendering for the `bash_history` tool.
 *
 * Every read streams the stored log and stops on a byte, time, or match budget,
 * so a session with a million commands still answers in bounded memory. A
 * `file` lookup reads newest first: when a command was re-run after an edit, the
 * latest entry explains the file's current content, and earlier entries stay in
 * the answer as the record of what each run overwrote.
 * @module bash-history/query
 */

import { basename, dirname, sep } from 'node:path'

/** Longest command text rendered for one record. */
const MAX_COMMAND_CHARS = 400

/** Most declared files rendered for one record. */
const MAX_FILES_PER_RECORD = 8

/** Most sessions listed by one `stats` call. */
const MAX_STATS_SESSIONS = 20

/** Longest rendered response. */
const MAX_OUTPUT_CHARS = 6000

/**
 * Format an epoch timestamp in local time with its UTC offset.
 * @param {number} ms - epoch milliseconds.
 * @returns {string} `YYYY-MM-DD HH:mm:ss +HHMM`.
 */
export function formatTimestamp(ms) {
  const date = new Date(ms)
  const pad = value => String(value).padStart(2, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const absolute = Math.abs(offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} `
    + `${sign}${pad(Math.floor(absolute / 60))}${pad(absolute % 60)}`
}

/**
 * Format a duration compactly.
 * @param {number} ms - duration in milliseconds.
 * @returns {string} the rendered duration.
 */
export function formatDuration(ms) {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (safe < 1000) return `${Math.round(safe)}ms`
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`
  const seconds = Math.round(safe / 1000)
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
}

/**
 * Format a byte count compactly.
 * @param {number} bytes - byte count.
 * @returns {string} the rendered size.
 */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * Shorten a path relative to the session directory.
 * @param {string} path - absolute path, possibly ending in `/`.
 * @param {string} cwd - session working directory.
 * @returns {string} the display path.
 */
function displayPath(path, cwd) {
  if (typeof cwd !== 'string' || cwd === '') return path
  const root = cwd.length > 1 && cwd.endsWith(sep) ? cwd.slice(0, -1) : cwd
  if (path === root) return '.'
  const prefix = root === sep ? sep : `${root}${sep}`
  if (!path.startsWith(prefix)) return path
  const relative = path.slice(prefix.length)
  return relative === '' ? '.' : relative
}

/**
 * Whether one representation of a record is newer than another.
 *
 * A background call starts with a base record and appends a final update when
 * its job settles. The update has the same id and carries the final outcome,
 * while a base record's end time is only when the tool returned; for an
 * auto-adopted tmux pane the pane can even exit before that base is captured,
 * so `u: 1` wins regardless of end time. Among updates or bases, the later end
 * time wins.
 * @param {any} left - candidate record.
 * @param {any} right - record to compare against.
 * @returns {boolean} whether `left` should replace `right`.
 */
function isLaterRecord(left, right) {
  const leftUpdate = left.u === 1
  const rightUpdate = right.u === 1
  if (leftUpdate !== rightUpdate) return leftUpdate
  const leftEnd = typeof left.e === 'number' ? left.e : 0
  const rightEnd = typeof right.e === 'number' ? right.e : 0
  return leftEnd > rightEnd
}

/**
 * Union the file attributions of every representation of one logical command.
 *
 * A tmux pane adopted from a shell call writes a base record for the shell call
 * and a later update when the pane exits; the base carries what the shell call
 * itself wrote and the update carries what appeared while the pane ran. The
 * newest representation supplies metadata and its files come first; a directory
 * entry is dropped when any file inside it is present.
 * @param {any} latest - newest representation.
 * @param {any[]} representations - every representation, including `latest`.
 * @returns {string[] | undefined} the merged files, or undefined when none.
 */
function mergeFiles(latest, representations) {
  const files = []
  const add = list => {
    if (!Array.isArray(list)) return
    for (const file of list) {
      if (typeof file === 'string' && !files.includes(file)) files.push(file)
    }
  }
  add(latest.files)
  for (const record of representations) {
    if (record !== latest) add(record.files)
  }
  if (files.length === 0) return undefined
  return files.filter((file, index) => !file.endsWith('/')
    || !files.some((other, otherIndex) => otherIndex !== index && other.startsWith(file)))
}

/**
 * Collapse a background call's base and final update into one record.
 *
 * The base record is written when the tool returns and the update when the job
 * settles, both under `<session>/<day>/commands.jsonl`. Queries should show one
 * command with the final file attribution, not two. Records without an `id`
 * predate background updates and pass through unchanged.
 * @param {any[]} records - scanned records in display order.
 * @param {string} [fallbackSessionId] - caller session when records do not
 *   already carry `sessionId` (the cross-session scan adds it).
 * @returns {any[]} one record per id, at the position of its first occurrence.
 */
function coalesceRecords(records, fallbackSessionId) {
  const latest = new Map()
  const grouped = new Map()
  const keyOf = record => `${record.sessionId ?? fallbackSessionId ?? ''}\u0000${record.id}`
  for (const record of records) {
    if (typeof record.id !== 'string') continue
    const key = keyOf(record)
    let group = grouped.get(key)
    if (group === undefined) {
      group = []
      grouped.set(key, group)
    }
    group.push(record)
    const prior = latest.get(key)
    if (prior === undefined || isLaterRecord(record, prior)) latest.set(key, record)
  }
  const seen = new Set()
  const result = []
  for (const record of records) {
    if (typeof record.id !== 'string') {
      result.push(record)
      continue
    }
    const key = keyOf(record)
    if (seen.has(key)) continue
    seen.add(key)
    const chosen = latest.get(key)
    const group = grouped.get(key)
    if (group.length <= 1) {
      result.push(chosen)
      continue
    }
    const merged = mergeFiles(chosen, group)
    if (merged === undefined) {
      result.push(chosen)
      continue
    }
    const unchanged = Array.isArray(chosen.files)
      && chosen.files.length === merged.length
      && chosen.files.every((file, index) => file === merged[index])
    result.push(unchanged ? chosen : { ...chosen, files: merged })
  }
  return result
}

/**
 * Truncate one line of text.
 * @param {string} text - source text.
 * @param {number} max - maximum characters.
 * @returns {string} the truncated text.
 */
function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Render the outcome fields of one record.
 * @param {any} record - stored record.
 * @returns {string} the outcome summary.
 */
function describeOutcome(record) {
  const parts = []
  if (record.err !== undefined) parts.push(`failed (${record.err})`)
  else if (record.x === null) parts.push('exit signal')
  else if (typeof record.x === 'number') parts.push(`exit ${record.x}`)
  if (record.to === 1) parts.push('timeout')
  if (record.ab === 1) parts.push('aborted')
  if (record.bg === 1) parts.push(`background${typeof record.job === 'string' ? ` ${record.job}` : ''}`)
  if (record.deny === 1) parts.push('sandbox denied')
  return parts.join(' · ')
}

/**
 * Render one record as a compact block.
 * @param {any} record - stored record.
 * @param {{ cwd: string, sessionTag?: string }} options - display context.
 * @returns {string} the rendered block.
 */
function renderRecord(record, options) {
  const lines = []
  const head = []
  if (options.sessionTag !== undefined) head.push(`[${options.sessionTag}]`)
  head.push(formatTimestamp(record.s))
  const outcome = describeOutcome(record)
  if (outcome !== '') head.push(outcome)
  head.push(formatDuration(record.e - record.s))
  if (typeof record.q === 'number') head.push(`seq ${record.q}`)
  lines.push(head.join(' · '))
  lines.push(`  cwd ${displayPath(record.cwd, options.cwd)}`)
  lines.push(`  $ ${truncate(record.cmd.replace(/\r?\n/g, ' ⏎ '), MAX_COMMAND_CHARS)}`)
  if (Array.isArray(record.files) && record.files.length > 0) {
    const shown = record.files.slice(0, MAX_FILES_PER_RECORD).map(path => displayPath(path, options.cwd))
    const rest = record.files.length - shown.length
    lines.push(`  → ${shown.join(', ')}${rest > 0 ? ` (+${rest} more)` : ''}`)
  }
  return lines.join('\n')
}

/**
 * Render the instruction that turns a record into its conversation turns.
 *
 * The session log is not part of this plugin's storage: `session_event_read`
 * and `session_event_search` read the durable log through the session-query
 * index, which is why an unbounded conversation costs nothing here.
 * @param {any} record - stored record.
 * @param {string} sessionId - unsanitized session id.
 * @param {{ read: boolean, search: boolean }} [readers] - whether the optional
 *   session-search tools are mounted in this composition.
 * @returns {string | undefined} the pointer line, or undefined when no reader
 *   tool exists to follow it.
 */
function pointerLine(record, sessionId, readers) {
  const id = JSON.stringify(record.sessionId ?? sessionId)
  if (typeof record.q === 'number' && readers?.read !== false) {
    return `conversation: session_event_read {"session_id":${id},"seq":${record.q},"before":20,"after":20}`
  }
  if (readers?.search === false) return undefined
  return `conversation: session_event_search {"session_id":${id},"time_from":"${new Date(record.s).toISOString()}",`
    + `"time_to":"${new Date(record.e).toISOString()}"}`
}

/**
 * Join blocks within the response budget.
 * @param {string[]} header - leading lines.
 * @param {string[]} blocks - record blocks.
 * @param {string[]} footer - trailing lines.
 * @param {boolean} truncated - whether the scan left records out.
 * @param {boolean} [partial] - whether the scan stopped inside the newest file.
 * @returns {string} the bounded response.
 */
function assemble(header, blocks, footer, truncated, partial = false) {
  const parts = [...header]
  let length = header.join('\n').length
  let included = 0
  for (const block of blocks) {
    if (length + block.length > MAX_OUTPUT_CHARS) {
      truncated = true
      break
    }
    parts.push(block)
    length += block.length + 1
    included++
  }
  if (included < blocks.length) truncated = true
  parts.push(...footer)
  if (partial) {
    parts.push('(the scan stopped inside the newest file, so newer commands may be missing; raise scanMaxBytes or narrow with since)')
  } else if (truncated) {
    parts.push('(more history exists than shown; raise the limit or narrow the window)')
  }
  return parts.join('\n')
}

/**
 * Run one query against the caller's session or every recorded session.
 * @param {{
 *   config: ReturnType<typeof import('./config.mjs').resolveConfig>,
 *   store: ReturnType<typeof import('./store.mjs').createStore>,
 *   sessionId: string,
 *   cwd: string,
 *   metrics: { queued: number, dropped: number, failures: number },
 * }} runtime - query dependencies and caller identity.
 * @param {{
 *   action: 'list' | 'search' | 'file' | 'stats',
 *   query?: string,
 *   path?: string,
 *   scope: 'session' | 'all',
 *   limit: number,
 *   since?: number,
 *   until?: number,
 * }} request - validated request.
 * @returns {Promise<string>} the model-facing answer.
 */
export async function runHistoryQuery(runtime, request) {
  if (request.action === 'stats') return await stats(runtime, request)
  const bounds = {
    since: request.since,
    until: request.until,
    maxBytes: runtime.config.scanMaxBytes,
    maxMs: runtime.config.scanMaxMs,
  }
  if (request.action === 'list') {
    const found = await scanCoalesced(runtime, request, { ...bounds, order: 'newest' }, request.limit)
    return renderList(runtime, request, found)
  }
  if (request.action === 'search') return await search(runtime, request, bounds)
  return await fileLookup(runtime, request, bounds)
}

/**
 * Scan the caller's session, or every session, with one set of bounds.
 * @param {any} runtime - query dependencies.
 * @param {{ scope: 'session' | 'all' }} request - validated request.
 * @param {object} options - scan bounds and filters.
 * @returns {Promise<{records: any[], complete: boolean, bytes: number, sessionId: string}>} the page.
 */
function scan(runtime, request, options) {
  return request.scope === 'all'
    ? runtime.store.scanAllSessions({ ...options, maxSessions: runtime.config.queryMaxSessions })
    : runtime.store.scanSession(runtime.sessionId, options)
}

/**
 * Scan until a requested number of coalesced records is reached.
 *
 * A background command leaves a base line and a final update line with one id.
 * Asking storage for raw `limit` matches can therefore return fewer commands
 * than requested, and an exact boundary cannot tell whether an omitted line
 * belongs to the same command. The raw match budget is doubled until enough
 * distinct commands are visible or the scan is genuinely exhausted or bounded
 * by its byte/time budget.
 * @param {any} runtime - query dependencies.
 * @param {{ scope: 'session' | 'all', limit: number }} request - validated request.
 * @param {object} options - scan bounds and filters (without `maxMatches`).
 * @param {number} limit - most coalesced records to return.
 * @returns {Promise<{page: any, records: any[], more: boolean, coalescedCount: number}>}
 *   the final page, the coalesced records to show, and whether more exist.
 */
async function scanCoalesced(runtime, request, options, limit) {
  const cap = Math.max(limit, runtime.config.queryMaxRecords ?? limit)
  let maxMatches = Math.max(1, limit)
  let page
  let records = []
  while (true) {
    page = await scan(runtime, request, { ...options, maxMatches })
    records = coalesceRecords(page.records, runtime.sessionId)
    const canGrow = !page.complete
      && page.records.length >= maxMatches
      && maxMatches < cap
    if (canGrow && records.length <= limit) {
      maxMatches = Math.min(cap, maxMatches * 2)
      continue
    }
    break
  }
  return {
    page,
    records: records.slice(0, limit),
    more: records.length > limit || !page.complete,
    coalescedCount: records.length,
  }
}

/**
 * Render the recent-command listing.
 * @param {any} runtime - query dependencies.
 * @param {any} request - validated request.
 * @param {{page: any, records: any[], more: boolean}} found - coalesced scan result.
 * @returns {string} the model-facing answer.
 */
function renderList(runtime, request, found) {
  const { config, sessionId, cwd } = runtime
  const all = request.scope === 'all'
  const { page, records, more } = found
  if (records.length === 0) {
    return [
      all ? 'No recorded shell commands in any session.' : 'No recorded shell commands for this session yet.',
      `History is written under ${config.root} and nothing deletes it automatically.`,
      'Only calls made through the bash or pwsh tool are recorded.',
    ].join('\n')
  }
  const blocks = records.map(record => renderRecord(record, {
    cwd,
    ...all ? { sessionTag: String(record.sessionId ?? sessionId).slice(0, 8) } : {},
  }))
  const header = [
    all
      ? `${records.length} most recent command(s) across sessions (newest first)`
      : `${records.length} most recent command(s) in this session (newest first)`,
  ]
  const footer = []
  if (records.some(record => Array.isArray(record.files) && record.files.length > 0)) {
    footer.push('→ lists the paths the command was observed to write: what a Python program reported through its own file API, plus what appeared in the session directory while the command ran.')
  }
  const pointer = pointerLine(records[0], sessionId, runtime.sessionReaders)
  if (pointer !== undefined) footer.push(pointer)
  return assemble(header, blocks, footer, more, page.partial)
}

/**
 * Answer a full-text search over command text.
 * @param {any} runtime - query dependencies.
 * @param {any} request - validated request.
 * @param {object} bounds - scan bounds.
 * @returns {Promise<string>} the model-facing answer.
 */
async function search(runtime, request, bounds) {
  const { sessionId, cwd } = runtime
  const all = request.scope === 'all'
  const needle = (request.query ?? '').toLowerCase()
  const found = await scanCoalesced(runtime, request, {
    ...bounds,
    order: 'newest',
    prefilter: /["\\\u0000-\u001f]/.test(needle) ? undefined : line => line.toLowerCase().includes(needle),
    accept: record => record.cmd.toLowerCase().includes(needle),
  }, request.limit)
  const { page, records, more } = found
  if (records.length === 0) {
    return [
      `No recorded command ${all ? 'in any session' : 'in this session'} contains ${JSON.stringify(request.query)}.`,
      page.complete
        ? 'The search covered the whole stored history.'
        : 'The search stopped at the scan budget, so older commands were not examined; add "since"/"until" or narrow the fragment.',
      'The search matches command text only; try a shorter fragment or scope "all".',
    ].join('\n')
  }
  const blocks = records.map(record => renderRecord(record, {
    cwd,
    ...all ? { sessionTag: String(record.sessionId ?? sessionId).slice(0, 8) } : {},
  }))
  const header = [`${records.length} command(s) matching ${JSON.stringify(request.query)} (newest first)`]
  const pointer = pointerLine(records[0], sessionId, runtime.sessionReaders)
  return assemble(header, blocks, pointer === undefined ? [] : [pointer], more, page.partial)
}

/**
 * The encoded directory entries that can cover one query path.
 *
 * A recorded path may be a directory, in which case it covers every file below
 * it — the entry a computed name degrades to. The scan prefilter is a raw line
 * substring test, so those covering directories have to be listed explicitly or
 * the line is discarded before its record is ever parsed. The session directory
 * itself is left out: a record covering the whole working directory is not a
 * usable attribution, and its key would match almost every line.
 * @param {string} target - absolute query path.
 * @param {string} cwd - session directory.
 * @returns {string[]} JSON-encoded absolute directory paths, each ending in `/`.
 */
function coverKeys(target, cwd) {
  const keys = []
  const root = cwd.length > 1 && cwd.endsWith('/') ? cwd.slice(0, -1) : cwd
  let current = dirname(target)
  while (current !== root && current !== dirname(current)) {
    keys.push(JSON.stringify(`${current}/`))
    current = dirname(current)
  }
  return keys
}

/**
 * Classify how one recorded path answers a query path.
 *
 * An exact file or directory match is strong evidence the command wrote the
 * queried path. A recorded directory above the queried path is weak: it only
 * says the command wrote something inside that directory, so it is shown only
 * when no stronger match exists.
 * @param {string} file - recorded file or directory (directories end in `/`).
 * @param {string} target - absolute query path.
 * @returns {'strong' | 'weak' | undefined} the match strength.
 */
function classifyPathMatch(file, target) {
  if (typeof file !== 'string') return undefined
  const exactDirectory = target.endsWith('/') ? target : `${target}/`
  if (file === target || file === exactDirectory) return 'strong'
  if (target.endsWith('/') && `${file}/` === target) return 'strong'
  if (file.endsWith('/') && exactDirectory.startsWith(file)) return 'weak'
  return undefined
}

/**
 * Answer which recorded commands wrote one file.
 *
 * Every write is kept, so a file produced once and rewritten after a code
 * change reports both the command that created it and the one that overwrote
 * it. The newest write comes first because it explains the file's current
 * content. A strong exact match is preferred over a record that only names a
 * covering directory; a name-only pass runs only when the exact pass covered
 * the whole history and found nothing.
 * @param {any} runtime - query dependencies.
 * @param {any} request - validated request.
 * @param {object} bounds - scan bounds.
 * @returns {Promise<string>} the model-facing answer.
 */
async function fileLookup(runtime, request, bounds) {
  const { sessionId, cwd } = runtime
  const all = request.scope === 'all'
  const target = request.path
  const name = basename(target)
  const keys = [
    JSON.stringify(target),
    JSON.stringify(target.endsWith('/') ? target : `${target}/`),
    ...coverKeys(target, cwd),
  ]
  const prefilterExact = line => keys.some(key => line.includes(key))
  const strong = await scanCoalesced(runtime, request, {
    ...bounds,
    order: 'newest',
    prefilter: prefilterExact,
    accept: record => Array.isArray(record.files)
      && record.files.some(file => classifyPathMatch(file, target) === 'strong'),
  }, request.limit)
  let result = strong
  let basis = 'exact path'
  if (strong.records.length === 0 && strong.page.complete) {
    const weak = await scanCoalesced(runtime, request, {
      ...bounds,
      order: 'newest',
      prefilter: prefilterExact,
      accept: record => Array.isArray(record.files)
        && record.files.some(file => classifyPathMatch(file, target) === 'weak'),
    }, request.limit)
    if (weak.records.length > 0) {
      result = weak
    } else if (weak.page.complete) {
      const encodedName = JSON.stringify(name).slice(1, -1)
      result = await scanCoalesced(runtime, request, {
        ...bounds,
        order: 'newest',
        prefilter: line => line.includes(encodedName),
        accept: record => Array.isArray(record.files)
          && record.files.some(file => basename(file) === name),
      }, request.limit)
      basis = 'file name only'
    } else {
      result = weak
    }
  }
  const { page, records, more } = result
  if (records.length === 0) {
    return [
      `No recorded command ${all ? 'in any session' : 'in this session'} wrote ${JSON.stringify(displayPath(target, cwd))}.`,
      page.complete
        ? 'The whole stored history was scanned.'
        : `The scan stopped after ${formatBytes(page.bytes)}; older commands were not examined.`,
      'A path is recorded only when it was observed being written: a Python program reported it, or it appeared in the session directory while the command ran.',
      'A write made by a C extension, a language other than Python, or a subdirectory the watcher does not cover is not observed here.',
      'For those, search the conversation itself: session_event_search with time_from/time_to around when the file appeared.',
    ].join('\n')
  }
  const blocks = records.map(record => renderRecord(record, {
    cwd,
    ...all ? { sessionTag: String(record.sessionId ?? sessionId).slice(0, 8) } : {},
  }))
  const count = `${records.length}${more ? '+' : ''}`
  const header = [
    `${displayPath(target, cwd)} — written by ${count} ${records.length === 1 && !more ? 'command' : 'commands'} (newest first)`
      + `${basis === 'exact path' ? '' : ' (matched by file name)'}`,
  ]
  const pointer = pointerLine(records[0], sessionId, runtime.sessionReaders)
  return assemble(header, blocks, pointer === undefined ? [] : [pointer], more, page.partial)
}

/**
 * Summarize stored history.
 * @param {any} runtime - query dependencies.
 * @param {{ scope: 'session' | 'all' }} request - validated request.
 * @returns {Promise<string>} the model-facing answer.
 */
async function stats(runtime, request) {
  const { config, store, sessionId, metrics } = runtime
  const lines = [
    `root ${config.root}`,
    'nothing is deleted automatically; remove a day directory to reclaim space',
  ]
  if (request.scope === 'all') {
    let names
    let complete
    if (typeof store.listSessions === 'function') {
      const listing = await store.listSessions({ limit: config.queryMaxSessions })
      names = listing.names
      complete = listing.complete
    } else {
      names = await store.listSessionIds({ limit: config.queryMaxSessions })
      complete = names.length < config.queryMaxSessions
    }
    let totalBytes = 0
    lines.push(`sessions ${names.length}${complete ? '' : '+'}`)
    for (const [index, name] of names.entries()) {
      const summary = await store.sessionStats(name)
      totalBytes += summary.bytes
      if (index < MAX_STATS_SESSIONS) {
        lines.push(`  [${name.slice(0, 8)}] ${formatBytes(summary.bytes)} · newest ${formatTimestamp(summary.newest)}`)
      }
    }
    if (names.length > MAX_STATS_SESSIONS) lines.push(`  … ${names.length - MAX_STATS_SESSIONS} more session(s)`)
    lines.push(`total ${formatBytes(totalBytes)}`)
  } else {
    const summary = await store.sessionStats(sessionId)
    const found = await scanCoalesced(runtime, { scope: 'session' }, {
      order: 'newest',
      maxBytes: config.queryMaxBytes,
      maxMs: config.scanMaxMs,
    }, config.queryMaxRecords)
    const { page, records } = found
    const newest = records[0]
    const oldest = records[records.length - 1]
    lines.push(`this session: ${records.length}${page.complete ? '' : '+'} command(s) · ${formatBytes(summary.bytes)}`
      + ` over ${summary.files} day(s)`)
    if (newest !== undefined && oldest !== undefined) {
      lines.push(`  from ${formatTimestamp(oldest.s)} to ${formatTimestamp(newest.s)}`)
    }
  }
  lines.push(`recorder queue ${metrics.queued} · dropped ${metrics.dropped} · write failures ${metrics.failures}`)
  return lines.join('\n')
}
