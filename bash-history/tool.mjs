/**
 * The model-facing `bash_history` tool.
 *
 * The definition is a plain object rather than a `defineTool()` result because
 * this plugin lives outside the harness workspace and cannot import
 * `@deepseek-ai/dsh-tools`. The registry accepts any definition that declares
 * `output`; arguments are therefore validated here, and the returned string is
 * checked by the pipeline against the declared output schema.
 * @module bash-history/tool
 */

import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { runHistoryQuery } from './query.mjs'

/** Actions the tool accepts. */
const ACTIONS = new Set(['list', 'search', 'file', 'stats'])

/** Scopes the tool accepts. */
const SCOPES = new Set(['session', 'all'])

/** Fields the parameter schema advertises. */
const FIELDS = new Set(['action', 'query', 'path', 'scope', 'limit', 'since', 'until'])

/** Default and maximum number of records returned. */
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 200

/** Model-facing parameter schema. */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'search', 'file', 'stats'],
      description: 'Lookup to run: "list" recent commands, "search" command text, "file" which command declared a path, "stats" storage summary.',
    },
    query: {
      type: 'string',
      description: 'Case-insensitive substring matched against command text. Required for action "search".',
    },
    path: {
      type: 'string',
      description: 'File or directory to trace; every recorded command that wrote it is listed, newest first, so a re-run that overwrote it is visible. A relative path resolves against the session directory. Required for action "file".',
    },
    scope: {
      type: 'string',
      enum: ['session', 'all'],
      description: 'Search this session only (default) or every recorded session.',
    },
    limit: {
      type: 'integer',
      description: `Maximum records to return, 1-${MAX_LIMIT}. Default ${DEFAULT_LIMIT}.`,
    },
    since: {
      type: 'string',
      description: 'Only commands started at or after this ISO 8601 timestamp.',
    },
    until: {
      type: 'string',
      description: 'Only commands started at or before this ISO 8601 timestamp.',
    },
  },
  required: ['action'],
}

/**
 * Parse one optional instant field.
 * @param {unknown} value - raw field value.
 * @param {string} name - field name used in the error message.
 * @returns {number | undefined} epoch milliseconds.
 * @throws {Error} when the value is not a usable instant.
 */
function instant(value, name) {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  throw new Error(`${name} must be an ISO 8601 timestamp`)
}

/**
 * Validate model arguments into a request.
 * @param {unknown} raw - parsed model arguments.
 * @returns {{action: string, query?: string, path?: string, scope: string, limit: number, since?: number, until?: number}}
 *   the validated request.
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
    throw new Error('action must be one of "list", "search", "file", "stats"')
  }
  const scope = args.scope ?? 'session'
  if (typeof scope !== 'string' || !SCOPES.has(scope)) {
    throw new Error('scope must be "session" or "all"')
  }
  const limit = args.limit ?? DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${MAX_LIMIT}`)
  }
  const request = {
    action,
    scope,
    limit,
    since: instant(args.since, 'since'),
    until: instant(args.until, 'until'),
  }
  if (action === 'search') {
    if (typeof args.query !== 'string' || args.query.trim() === '') {
      throw new Error('query is required for action "search"')
    }
    request.query = args.query
  }
  if (action === 'file') {
    if (typeof args.path !== 'string' || args.path.trim() === '') {
      throw new Error('path is required for action "file"')
    }
    request.path = args.path
  }
  return request
}

/**
 * Read the session's current working directory without filesystem work.
 * @param {any} ctx - plugin context.
 * @param {any} session - the caller's session.
 * @returns {string} the absolute directory.
 */
function currentDirectory(ctx, session) {
  const service = ctx.get('workingDirectory')
  if (service !== undefined) {
    try {
      const directory = service.get(session)
      if (typeof directory === 'string') return directory
    } catch {
      // The projection may not be initialized yet; the header still names the
      // directory the session was created in.
    }
  }
  return typeof session?.header?.cwd === 'string' ? session.header.cwd : process.cwd()
}

/**
 * Resolve a path through its longest existing prefix.
 *
 * Stored file and cwd paths are canonical (`realpath`). A symlinked session
 * directory or a file removed after the command would otherwise miss the exact
 * match and fall back to name-only attribution. Resolving the existing prefix
 * keeps a deleted target on its canonical spelling too.
 * @param {string} path - absolute path.
 * @returns {Promise<string>} the canonical path, or the best available prefix.
 */
async function canonicalPath(path) {
  try {
    return await realpath(path)
  } catch {
    // Fall through to the existing prefix; a removed file is still queryable.
  }
  let current = resolve(path)
  const suffix = []
  while (true) {
    const parent = dirname(current)
    if (parent === current) return current
    suffix.unshift(basename(current))
    current = parent
    try {
      return join(await realpath(current), ...suffix)
    } catch {
      // Keep walking toward an existing ancestor.
    }
  }
}

/**
 * Build the `bash_history` tool definition.
 * @param {{
 *   ctx: any,
 *   config: ReturnType<typeof import('./config.mjs').resolveConfig>,
 *   store: ReturnType<typeof import('./store.mjs').createStore>,
 *   recorder: { metrics: () => { queued: number, dropped: number, failures: number } },
 * }} options - plugin context, configuration, storage, and recorder metrics.
 * @returns {object} the tool definition to register on `ctx.tools`.
 */
export function createHistoryTool({ ctx, config, store, recorder }) {
  return {
    name: 'bash_history',
    description: 'Recall shell commands this session already ran: each command\'s time, working directory, exit status, '
      + 'session event seq, and the files it wrote, observed rather than guessed: a Python program reports the exact paths '
      + 'its own file API touched, including names it assembled at run time. History is stored outside the session log, so it survives context compaction. Use it to recover what '
      + 'you did before compaction, to find which command created or overwrote a file, or to get the seq for the '
      + 'optional session-search tools that reopen that part of the conversation.',
    parameters: PARAMETERS,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec) {
      const request = readRequest(rawArgs)
      const session = exec.agent?.session
      const sessionId = session?.header?.id
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('bash_history needs a session; call it from an agent turn')
      }
      const cwd = await canonicalPath(currentDirectory(ctx, session))
      if (request.action === 'file') {
        const resolved = isAbsolute(request.path) ? resolve(request.path) : resolve(cwd, request.path)
        request.path = await canonicalPath(resolved)
      }
      let sessionReaders = { read: true, search: true }
      if (typeof ctx.tools?.get === 'function') {
        try {
          sessionReaders = {
            read: ctx.tools.get('session_event_read') !== undefined,
            search: ctx.tools.get('session_event_search') !== undefined,
          }
        } catch {
          // An older inspector without get() keeps the previous behavior.
        }
      }
      return await runHistoryQuery(
        { config, store, sessionId, cwd, metrics: recorder.metrics(), sessionReaders },
        request,
      )
    },
  }
}
