/**
 * Bounded filesystem watching for the duration of one shell command.
 *
 * `fs.watch` is the platform's own notification API — `FSEvents` on macOS,
 * `inotify` on Linux — and both are available to an unprivileged user. Watching
 * a directory reports the exact names that appeared inside it, which is
 * something no amount of command-line or script parsing can predict.
 *
 * The watched set is bounded twice over. Linux charges one `inotify` watch per
 * directory, so {@link startWatcher} walks the tree breadth first to a configured
 * depth and stops at a configured directory count, and it records a bounded
 * number of baseline entry times. A tree too wide or too deep therefore degrades
 * to watching less instead of exhausting `fs.inotify.max_user_watches`.
 *
 * Events arrive asynchronously and may still be in flight when the command
 * exits, so {@link startWatcher} waits a grace period before closing.
 * @module bash-history/watch
 */

import { readdirSync, statSync, watch } from 'node:fs'
import { join, resolve } from 'node:path'

/** Most changed paths one command may report. */
const MAX_CHANGED = 1024

/** Most directory entries recorded in a baseline, across every watched directory. */
const MAX_BASELINE_ENTRIES = 512

/**
 * Record the modification time of entries in the directories about to be watched.
 *
 * The baseline makes an event conclusive: a path it does not name is new, and one
 * it names was overwritten only if its time advanced. Comparing exact times avoids
 * the sub-millisecond ambiguity of comparing a file time to the clock reading at
 * watch start. Entries past the cap have no baseline, so an event naming one is
 * kept — over-reporting is recoverable, a missed write is not.
 * @param {string[]} directories - absolute directories that will be watched.
 * @returns {Map<string, number>} entry path to modification time.
 */
function baselineOf(directories) {
  const entries = new Map()
  for (const directory of directories) {
    if (entries.size >= MAX_BASELINE_ENTRIES) break
    let names
    try {
      names = readdirSync(directory)
    } catch {
      // An unreadable directory leaves its entries without a baseline.
      continue
    }
    for (const name of names) {
      if (entries.size >= MAX_BASELINE_ENTRIES) break
      const path = join(directory, name)
      try {
        entries.set(path, statSync(path).mtimeMs)
      } catch {
        // An entry removed between the listing and the stat has no baseline.
      }
    }
  }
  return entries
}

/**
 * Collect the directories to watch, breadth first so a wide tree still covers the
 * levels nearest the roots before spending its directory budget on depth.
 *
 * Symbolic links are not descended into, so a link cycle cannot make the walk
 * unbounded.
 * @param {string[]} roots - absolute directories to start from.
 * @param {number} depth - levels below a root to include; `0` watches roots only.
 * @param {number} maxDirs - most directories to watch.
 * @param {readonly string[]} skipDirs - entry names never descended into.
 * @returns {string[]} absolute directories, at most `maxDirs`.
 */
function collectDirectories(roots, depth, maxDirs, skipDirs) {
  const directories = []
  const pending = roots.map(root => ({ directory: root, level: 0 }))
  while (pending.length > 0 && directories.length < maxDirs) {
    const { directory, level } = pending.shift()
    if (directories.includes(directory)) continue
    directories.push(directory)
    if (level >= depth) continue
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      // An unreadable directory is watched but not descended into.
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || skipDirs.includes(entry.name)) continue
      pending.push({ directory: join(directory, entry.name), level: level + 1 })
    }
  }
  return directories
}

/**
 * Watch a bounded directory tree while one command runs.
 * @param {{
 *   roots: string[],
 *   depth: number,
 *   maxDirs: number,
 *   skipDirs: readonly string[],
 *   graceMs: number,
 *   onError: (error: unknown) => void,
 * }} options - directories to start from, how far below them to watch, how many
 *   directories to watch at most, entry names never descended into, the wait for
 *   in-flight events, and the failure reporter.
 * @returns {{ stop: () => Promise<string[]>, read: () => string[], baseline: Map<string, number> } | undefined}
 *   the watcher, a non-destructive snapshot, and the entry times recorded
 *   before it started, or `undefined` when no directory could be watched at all.
 */
export function startWatcher({ roots, depth, maxDirs, skipDirs, graceMs, onError }) {
  const changed = new Set()
  const handles = []
  const directories = collectDirectories(roots, depth, maxDirs, skipDirs)
  const baseline = baselineOf(directories)

  /**
   * Build the listener for one watched directory.
   * @param {string} root - absolute directory that was watched.
   * @returns {(event: string, filename: string | null) => void} the listener.
   */
  function collector(root) {
    return (_event, filename) => {
      if (changed.size >= MAX_CHANGED) return
      if (typeof filename !== 'string' || filename === '') return
      changed.add(resolve(root, filename))
    }
  }

  /**
   * Watch one directory, ignoring a platform that refuses it.
   * @param {string} directory - absolute directory path.
   * @returns {void}
   */
  function attach(directory) {
    try {
      const handle = watch(directory, collector(directory))
      handle.on('error', error => {
        onError(error)
        handle.close()
      })
      handles.push(handle)
    } catch (error) {
      // A missing directory or an exhausted inotify quota: the remaining
      // directories are still worth watching.
      onError(error)
    }
  }

  for (const directory of directories) attach(directory)

  if (handles.length === 0) return undefined
  let stopped = false
  return {
    baseline,
    /**
     * Report what changed so far without waiting or closing the watches.
     * @returns {string[]} absolute paths the kernel has reported so far.
     */
    read() {
      return [...changed]
    },
    /**
     * Wait for in-flight events, stop watching, and report what changed.
     * @returns {Promise<string[]>} absolute paths the kernel reported.
     */
    async stop() {
      if (!stopped) {
        stopped = true
        if (graceMs > 0) {
          await new Promise(resolveWait => {
            setTimeout(resolveWait, graceMs)
          })
        }
        for (const handle of handles) handle.close()
      }
      return [...changed]
    },
  }
}
