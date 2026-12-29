/**
 * Reading the Python write trace produced by `hook/sitecustomize.py`.
 *
 * The hook appends one JSON object per reported path, so a partially written
 * final line is possible when a process is killed; unparseable lines are
 * skipped rather than failing the read. The trace file is removed after every
 * read, because it exists only to carry one command's writes.
 * @module bash-history/trace
 */

import { open, rm, stat } from 'node:fs/promises'

/**
 * Remove a trace file, ignoring a file that is already gone.
 * @param {string} path - absolute trace file path.
 * @returns {Promise<void>} completion.
 */
async function discard(path) {
  try {
    await rm(path, { force: true })
  } catch {
    // A trace file that cannot be removed is harmless: the hook opens only an
    // existing path and every command uses a fresh trace name, so it can never
    // be recreated as an orphan or reused by a later command.
  }
}

/**
 * Read the paths one Python process reported, then delete the trace file.
 * @param {string} path - absolute trace file path.
 * @param {number} maxBytes - most of the file to read.
 * @param {{ keep?: boolean }} [options] - keep the file for a later final read
 *   when a background job is still running.
 * @returns {Promise<string[]>} absolute paths in report order, deduplicated.
 */
export async function readTrace(path, maxBytes, options = {}) {
  if (typeof path !== 'string' || path === '') return []
  let info
  try {
    info = await stat(path)
  } catch {
    return []
  }
  if (!info.isFile()) return []
  const size = Math.min(info.size, maxBytes)
  if (size <= 0) {
    if (options.keep !== true) await discard(path)
    return []
  }
  let text
  try {
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(size)
      const { bytesRead } = await handle.read(buffer, 0, size, 0)
      text = buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return []
  }
  if (options.keep !== true) await discard(path)
  const paths = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      // A killed process leaves a partial final line.
      continue
    }
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.p !== 'string' || entry.p === '') continue
    if (!paths.includes(entry.p)) paths.push(entry.p)
  }
  return paths
}
