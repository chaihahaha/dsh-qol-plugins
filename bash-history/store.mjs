/**
 * Durable per-session storage for `bash-history`.
 *
 * One directory per session, one directory per local day inside it:
 *
 * ```
 * <root>/<session-dir>/session.json
 * <root>/<session-dir>/<YYYY-MM-DD>/commands.jsonl
 * ```
 *
 * A day directory is the deletion unit. Nothing is pruned automatically: to
 * reclaim space, remove a day directory (`rm -rf <root>/*​/2026-11-01`), and to
 * drop a session, remove its directory. Because the day name is sortable, a
 * `since`/`until` query skips whole directories instead of reading them.
 *
 * Reads stream one line at a time under a byte and time budget, so a session
 * that ran a million commands costs constant memory.
 * @module bash-history/store
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** Name of the append-only log inside one day directory. */
const DAY_FILE = 'commands.jsonl'

/** Name of the file that records the unsanitized session id. */
const HEADER_FILE = 'session.json'

/** A day directory name, which sorts chronologically as a string. */
const DAY_NAME = /^\d{4}-\d{2}-\d{2}$/

/** Characters a session id may not carry into a directory name. */
const UNSAFE_ID = /[^A-Za-z0-9._-]/g

/** Lines between clock checks inside one file, so one huge file stays bounded. */
const CLOCK_STRIDE = 4096

/**
 * Derive the directory name for one session id.
 *
 * Session ids are opaque strings. Anything outside a conservative file-name
 * alphabet is replaced, and a suffix derived from the original id keeps two
 * ids that sanitize alike from sharing one directory.
 * @param {string} sessionId - durable session id.
 * @returns {string} a safe directory name.
 */
export function sessionDirectoryName(sessionId) {
  const safe = sessionId.replace(UNSAFE_ID, '_').slice(0, 96)
  if (safe === sessionId) return safe
  const digest = createHash('sha1').update(sessionId).digest('hex').slice(0, 8)
  return `${safe}-${digest}`
}

/**
 * Derive the day directory name for one instant, in the process's local time
 * zone so it matches the timestamps the tool renders.
 * @param {number} ms - epoch milliseconds.
 * @returns {string} `YYYY-MM-DD`.
 */
export function dayOf(ms) {
  const date = new Date(ms)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Validate one decoded record. Corrupt or foreign lines are skipped instead of
 * failing a query.
 * @param {unknown} value - parsed JSON value.
 * @returns {boolean} whether the value is a usable record.
 */
function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = /** @type {Record<string, unknown>} */ (value)
  return typeof record.s === 'number' && typeof record.e === 'number'
    && typeof record.cmd === 'string' && typeof record.cwd === 'string'
}

/**
 * Decode one JSONL line into a record.
 * @param {string} line - one line without its terminator.
 * @returns {any} the record, or `undefined` when the line is not one.
 */
function parseRecord(line) {
  try {
    const parsed = JSON.parse(line)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    // A torn final line from a crash is not a record.
    return undefined
  }
}

/**
 * Visit each line of one file without buffering the file.
 * @param {string} path - file path.
 * @param {(line: string) => boolean} visit - returns `false` to stop the scan.
 * @returns {Promise<boolean>} whether the file was read to its end.
 */
async function forEachLine(path, visit) {
  const source = createReadStream(path)
  const lines = createInterface({ input: source, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (line === '') continue
      if (visit(line) === false) return false
    }
    return true
  } finally {
    lines.close()
    source.destroy()
  }
}

/**
 * Create the storage layer for one history root.
 * @param {{ root: string }} options - resolved history root.
 * @returns {{
 *   root: string,
 *   appendSession: (sessionId: string, records: object[]) => Promise<void>,
 *   scanSession: (sessionId: string, options: object) => Promise<object>,
 *   scanAllSessions: (options: object) => Promise<object>,
 *   listSessions: (options: object) => Promise<{ names: string[], complete: boolean }>,
 *   listSessionIds: (options: object) => Promise<string[]>,
 *   sessionStats: (sessionId: string) => Promise<object>,
 * }} the store.
 */
export function createStore({ root }) {
  /** Directories whose header this process has already written. */
  const prepared = new Set()

  const directory = sessionId => join(root, sessionDirectoryName(sessionId))

  /**
   * Create the session directory and its header once per process.
   *
   * The directory name sanitizes the session id, so the unsanitized id — the
   * one `session_event_read` needs — lives in `session.json` beside the logs.
   * @param {string} dir - absolute session directory.
   * @param {string} sessionId - durable session id.
   * @returns {Promise<void>} completion.
   */
  async function ensureDirectory(dir, sessionId) {
    if (prepared.has(dir)) return
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, HEADER_FILE), `${JSON.stringify({ v: 1, id: sessionId })}\n`, 'utf8')
    prepared.add(dir)
  }

  /**
   * Read the unsanitized session id recorded beside one log.
   * @param {string} dir - absolute session directory.
   * @returns {Promise<string | undefined>} the id, absent for a directory
   *   written before the header existed.
   */
  async function readHeaderId(dir) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, HEADER_FILE), 'utf8'))
      return typeof parsed?.id === 'string' && parsed.id !== '' ? parsed.id : undefined
    } catch {
      return undefined
    }
  }

  /**
   * List the day directories of one session, newest first.
   * @param {string} dir - absolute session directory.
   * @returns {Promise<Array<{path: string, day: string, size: number}>>} the
   *   days that hold a log; an absent directory yields none.
   */
  async function listDays(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return []
      throw error
    }
    const days = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !DAY_NAME.test(entry.name)) continue
      const path = join(dir, entry.name, DAY_FILE)
      try {
        const info = await stat(path)
        days.push({ path, day: entry.name, size: info.size })
      } catch {
        // A day directory without a log holds nothing to read.
      }
    }
    days.sort((left, right) => left.day < right.day ? 1 : left.day > right.day ? -1 : 0)
    return days
  }

  /**
   * Read records from one session directory, newest or oldest first.
   *
   * Lines ascend inside a day while day directories descend in time, so the
   * newest records of one day are its last lines: a newest-first scan keeps a
   * ring of that day's last `maxMatches` matches and stops once an older day
   * cannot contribute anything newer. An oldest-first scan stops at its first
   * match, which is why a `file` lookup reaches a command from the start of the
   * session without reading the rest.
   * @param {string} sessionId - durable session id.
   * @param {{
   *   since?: number,
   *   until?: number,
   *   order?: 'newest' | 'oldest',
   *   maxMatches: number,
   *   maxBytes: number,
   *   maxMs: number,
   *   prefilter?: (line: string) => boolean,
   *   accept?: (record: any) => boolean,
   * }} options - query bounds; `prefilter` rejects a raw line before it is parsed.
   * @returns {Promise<{
   *   records: object[],
   *   complete: boolean,
   *   partial: boolean,
   *   bytes: number,
   *   filesRead: number,
   *   sessionId: string,
   * }>} the matching records, whether the scan covered every relevant record,
   *   whether it stopped inside the newest day, and the unsanitized session id.
   */
  async function scanSession(sessionId, options) {
    const dir = directory(sessionId)
    const order = options.order ?? 'newest'
    const sinceDay = options.since === undefined ? undefined : dayOf(options.since)
    const untilDay = options.until === undefined ? undefined : dayOf(options.until)
    const days = (await listDays(dir)).filter(entry =>
      (sinceDay === undefined || entry.day >= sinceDay)
      && (untilDay === undefined || entry.day <= untilDay))
    const ordered = order === 'oldest' ? [...days].reverse() : days
    const records = []
    const startedAt = Date.now()
    let bytes = 0
    let filesRead = 0
    let complete = true
    let partial = false
    let lines = 0
    const accepted = line => {
      if (options.prefilter !== undefined && !options.prefilter(line)) return null
      const record = parseRecord(line)
      if (record === undefined) return null
      if (options.since !== undefined && record.s < options.since) return null
      if (options.until !== undefined && record.s > options.until) return null
      if (options.accept !== undefined && !options.accept(record)) return null
      return record
    }
    for (const day of ordered) {
      if (bytes > 0 && bytes + day.size > options.maxBytes) {
        complete = false
        break
      }
      if (Date.now() - startedAt > options.maxMs) {
        complete = false
        break
      }
      const remaining = options.maxMatches - records.length
      filesRead++
      let budgetStop = false
      try {
        if (remaining <= 0) {
          // The window is full. Inspect older days only long enough to learn
          // whether another match exists, so an exact cap is still complete.
          let found = false
          await forEachLine(day.path, line => {
            bytes += Buffer.byteLength(line) + 1
            if (bytes > options.maxBytes) {
              budgetStop = true
              return false
            }
            if (++lines % CLOCK_STRIDE === 0 && Date.now() - startedAt > options.maxMs) {
              budgetStop = true
              return false
            }
            if (accepted(line) === null) return true
            found = true
            return false
          })
          if (budgetStop || found) {
            complete = false
            break
          }
          continue
        }
        if (order === 'oldest') {
          let overflow = false
          const exhausted = await forEachLine(day.path, line => {
            bytes += Buffer.byteLength(line) + 1
            if (bytes > options.maxBytes) {
              budgetStop = true
              return false
            }
            if (++lines % CLOCK_STRIDE === 0 && Date.now() - startedAt > options.maxMs) {
              budgetStop = true
              return false
            }
            const record = accepted(line)
            if (record === null) return true
            if (records.length < options.maxMatches) {
              records.push(record)
              return true
            }
            overflow = true
            return false
          })
          if (budgetStop || overflow || !exhausted) {
            complete = false
            break
          }
          continue
        }
        const ring = []
        let overflow = false
        const exhausted = await forEachLine(day.path, line => {
          bytes += Buffer.byteLength(line) + 1
          if (bytes > options.maxBytes) {
            budgetStop = true
            return false
          }
          if (++lines % CLOCK_STRIDE === 0 && Date.now() - startedAt > options.maxMs) {
            budgetStop = true
            return false
          }
          const record = accepted(line)
          if (record === null) return true
          if (ring.length >= remaining) overflow = true
          ring.push(record)
          if (ring.length > remaining) ring.shift()
          return true
        })
        for (let index = ring.length - 1; index >= 0; index--) records.push(ring[index])
        if (budgetStop) {
          complete = false
          partial = true
          break
        }
        if (overflow || !exhausted) {
          complete = false
          break
        }
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') continue
        throw error
      }
    }
    records.sort((left, right) => order === 'oldest' ? left.s - right.s : right.s - left.s)
    return {
      records,
      complete,
      partial,
      bytes,
      filesRead,
      sessionId: (await readHeaderId(dir)) ?? sessionId,
    }
  }

  /**
   * Newest activity timestamp for one session directory.
   *
   * A session directory's own mtime changes when a day directory is created,
   * not when a record is appended to an existing log. The day command files are
   * therefore the reliable activity signal; the header is the fallback for a
   * session that has no day log yet. All day files are checked because a
   * background update is filed under the day the command started, which may not
   * be the newest day.
   * @param {string} dir - absolute session directory.
   * @returns {Promise<number>} epoch milliseconds, or 0 when nothing is readable.
   */
  async function sessionActivity(dir) {
    let latest = 0
    try {
      latest = (await stat(join(dir, HEADER_FILE))).mtimeMs
    } catch {
      // A directory without a readable header still has its day logs.
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return latest
    }
    const days = entries
      .filter(entry => entry.isDirectory() && DAY_NAME.test(entry.name))
      .map(entry => entry.name)
    for (const day of days) {
      try {
        const info = await stat(join(dir, day, DAY_FILE))
        if (info.mtimeMs > latest) latest = info.mtimeMs
      } catch {
        // A day directory without a log holds nothing to read.
      }
    }
    return latest
  }

  /**
   * List session directories, most recently active first.
   * @param {{ limit: number }} options - maximum directories to return.
   * @returns {Promise<string[]>} session directory names.
   */
  async function listSessions(options) {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        return { names: [], complete: true }
      }
      throw error
    }
    const directories = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(root, entry.name)
      try {
        await stat(dir)
        directories.push({ name: entry.name, activityMs: await sessionActivity(dir) })
      } catch {
        // A directory removed during the scan is simply absent.
      }
    }
    directories.sort((left, right) => right.activityMs - left.activityMs
      || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    return {
      names: directories.slice(0, options.limit).map(entry => entry.name),
      complete: directories.length <= options.limit,
    }
  }

  async function listSessionIds(options) {
    return (await listSessions(options)).names
  }

  /**
   * Read records across sessions, newest session directory first.
   * @param {{
   *   since?: number,
   *   until?: number,
   *   maxMatches: number,
   *   maxBytes: number,
   *   maxMs: number,
   *   maxSessions: number,
   *   prefilter?: (line: string) => boolean,
   *   accept?: (record: any) => boolean,
   * }} options - query bounds, shared across sessions.
   * @returns {Promise<{records: Array<{sessionId: string} & object>, complete: boolean, partial: boolean, bytes: number}>}
   *   the matching records, each tagged with its unsanitized session id.
   */
  async function scanAllSessions(options) {
    const listing = await listSessions({ limit: options.maxSessions })
    const names = listing.names
    const records = []
    const startedAt = Date.now()
    let bytes = 0
    let complete = listing.complete
    let partial = false
    for (const name of names) {
      if (records.length >= options.maxMatches && !complete) break
      const elapsed = Date.now() - startedAt
      if (bytes >= options.maxBytes || elapsed > options.maxMs) {
        complete = false
        break
      }
      const page = await scanSession(name, {
        ...options,
        maxMatches: Math.max(0, options.maxMatches - records.length),
        maxBytes: options.maxBytes - bytes,
        maxMs: options.maxMs - elapsed,
      })
      bytes += page.bytes
      if (!page.complete) complete = false
      partial = partial || page.partial
      for (const record of page.records) records.push({ ...record, sessionId: page.sessionId })
    }
    records.sort((left, right) => right.s - left.s)
    return { records, complete, partial, bytes }
  }

  /**
   * Append records to the day directory each one belongs to.
   *
   * No file is ever replaced or rewritten, so concurrent appends only ever
   * extend a log. A batch that crosses midnight splits across two days.
   * @param {string} sessionId - durable session id.
   * @param {object[]} records - records to serialize as JSON lines.
   * @returns {Promise<void>} completion.
   */
  async function appendSession(sessionId, records) {
    if (records.length === 0) return
    const dir = directory(sessionId)
    const groups = new Map()
    for (const record of records) {
      const day = dayOf(record.s)
      const line = `${JSON.stringify(record)}\n`
      const lines = groups.get(day)
      if (lines === undefined) groups.set(day, line)
      else groups.set(day, lines + line)
    }
    try {
      await ensureDirectory(dir, sessionId)
      for (const [day, lines] of groups) {
        await mkdir(join(dir, day), { recursive: true })
        await appendFile(join(dir, day, DAY_FILE), lines, 'utf8')
      }
    } catch (error) {
      prepared.delete(dir)
      throw error
    }
  }

  /**
   * Summarize one session's storage.
   * @param {string} sessionId - durable session id.
   * @returns {Promise<{files: number, bytes: number, oldest: number, newest: number}>}
   *   the summary, where `files` counts day directories.
   */
  async function sessionStats(sessionId) {
    const days = await listDays(directory(sessionId))
    let bytes = 0
    let oldest = 0
    let newest = 0
    for (const day of days) {
      bytes += day.size
      const at = Date.parse(`${day.day}T00:00:00`)
      if (oldest === 0 || at < oldest) oldest = at
      if (at > newest) newest = at
    }
    return { files: days.length, bytes, oldest, newest }
  }

  return {
    root,
    appendSession,
    scanSession,
    scanAllSessions,
    listSessions,
    listSessionIds,
    sessionStats,
  }
}
