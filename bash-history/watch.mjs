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
 * number of baseline entry identities. A tree too wide or too deep therefore
 * degrades to watching less instead of exhausting `fs.inotify.max_user_watches`.
 * Directories created while the watch runs are attached as they appear (within
 * the same depth and directory budget), and their existing entries are seeded
 * into the report so a write that races the new watch is not lost.
 *
 * Events arrive asynchronously and may still be in flight when the command
 * exits, so {@link startWatcher} waits a grace period before closing.
 * @module bash-history/watch
 */

import { lstatSync, readdirSync, statSync, watch } from 'node:fs'
import { basename, join, resolve } from 'node:path'

/** Most changed paths one command may report. */
const MAX_CHANGED = 1024

/** Most directory entries recorded in a baseline, across every watched directory. */
const MAX_BASELINE_ENTRIES = 512

/**
 * Record the identity times of entries in the directories about to be watched.
 *
 * Both modification and change time are captured: a tool that preserves the
 * source mtime (`cp -p`, `tar -x`, `rsync -t`) still advances ctime on the
 * destination, so an event that overwrites an existing path is recognized even
 * when its mtime moves backwards. Comparing exact times avoids the sub-millisecond
 * ambiguity of comparing a file time to the clock reading at watch start.
 * Entries past the cap have no baseline, so an event naming one is kept —
 * over-reporting is recoverable, a missed write is not.
 * @param {string[]} directories - absolute directories that will be watched.
 * @returns {Map<string, { mtimeMs: number, ctimeMs: number }>} entry path to times.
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
        const info = statSync(path)
        entries.set(path, { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs })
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
 * @returns {Array<{ directory: string, level: number }>} directories and their
 *   level below a root, at most `maxDirs`.
 */
function collectDirectories(roots, depth, maxDirs, skipDirs) {
  const directories = []
  const seen = new Set()
  const pending = roots.map(root => ({ directory: resolve(root), level: 0 }))
  while (pending.length > 0 && directories.length < maxDirs) {
    const { directory, level } = pending.shift()
    if (seen.has(directory)) continue
    seen.add(directory)
    directories.push({ directory, level })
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
 * @returns {{
 *   stop: () => Promise<string[]>,
 *   read: () => string[],
 *   baseline: Map<string, { mtimeMs: number, ctimeMs: number }>,
 * } | undefined}
 *   the watcher, a non-destructive snapshot, and the entry times recorded
 *   before it started, or `undefined` when no directory could be watched at all.
 */
export function startWatcher({ roots, depth, maxDirs, skipDirs, graceMs, onError }) {
  const changed = new Set()
  const handles = []
  const watched = new Set()
  const directories = collectDirectories(roots, depth, maxDirs, skipDirs)
  const baseline = baselineOf(directories.map(entry => entry.directory))
  let stopped = false
  let stopPromise

  /**
   * Record one changed path under the report cap.
   * @param {string} path - absolute path the kernel or a seed scan named.
   * @returns {void}
   */
  function remember(path) {
    if (changed.size < MAX_CHANGED) changed.add(path)
  }

  /**
   * Build the listener for one watched directory.
   * @param {string} root - absolute directory that was watched.
   * @param {number} level - depth of `root` below the starting roots.
   * @returns {(event: string, filename: string | null) => void} the listener.
   */
  function collector(root, level) {
    return (_event, filename) => {
      if (stopped) return
      if (typeof filename !== 'string' || filename === '') return
      const path = resolve(root, filename)
      remember(path)
      if (level >= depth) return
      let info
      try {
        info = lstatSync(path)
      } catch {
        // A transient entry that already disappeared needs no watch.
        return
      }
      if (!info.isDirectory() || skipDirs.includes(basename(path))) return
      // A directory created while the command runs: watch it too so files
      // written below it are attributed to the file rather than only the folder.
      attach(path, level + 1, true)
    }
  }

  /**
   * Watch one directory, ignoring a platform that refuses it.
   * @param {string} directory - absolute directory path.
   * @param {number} level - depth below the starting roots.
   * @param {boolean} seed - whether to report and attach existing entries.
   * @returns {void}
   */
  function attach(directory, level, seed) {
    if (stopped || watched.has(directory)) return
    if (watched.size >= maxDirs) return
    let handle
    try {
      handle = watch(directory, collector(directory, level))
    } catch (error) {
      // A missing directory or an exhausted inotify quota: the remaining
      // directories are still worth watching.
      onError(error)
      return
    }
    watched.add(directory)
    handles.push(handle)
    handle.on('error', error => {
      onError(error)
      try {
        handle.close()
      } catch {
        // Closing an already closed watcher is harmless.
      }
      watched.delete(directory)
    })
    if (seed) seedDirectory(directory, level)
  }

  /**
   * Report and attach entries that appeared in a newly watched directory.
   *
   * This runs only for directories that did not exist at baseline, so every
   * entry below them was created by the running command. Seeding closes the
   * race between the directory's creation event and the new watch becoming
   * active; later writes are delivered by the watch itself.
   * @param {string} directory - newly created directory.
   * @param {number} level - depth below the starting roots.
   * @returns {void}
   */
  function seedDirectory(directory, level) {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (stopped) return
      const path = join(directory, entry.name)
      remember(path)
      if (!entry.isDirectory() || skipDirs.includes(entry.name)) continue
      if (level >= depth) continue
      attach(path, level + 1, true)
    }
  }

  for (const directory of directories) attach(directory.directory, directory.level, false)

  if (handles.length === 0) return undefined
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
      if (stopPromise === undefined) {
        stopPromise = (async () => {
          if (graceMs > 0) {
            await new Promise(resolveWait => {
              setTimeout(resolveWait, graceMs)
            })
          }
          stopped = true
          for (const handle of handles) {
            try {
              handle.close()
            } catch {
              // A watcher that failed earlier is already closed.
            }
          }
          watched.clear()
        })()
      }
      await stopPromise
      return [...changed]
    },
  }
}
