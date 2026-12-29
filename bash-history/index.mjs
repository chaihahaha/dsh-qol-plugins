/**
 * `bash-history` — a local DeepSeek Harness plugin that keeps every shell
 * command of each session under `$DSH_HOME/bash_his/<session>/`.
 *
 * The plugin records through `tools/result`, an observe-only event the tool
 * pipeline emits after the result is final, so nothing it does can delay a tool
 * result or a model reply: the listener only queues a record, and a background
 * loop performs every filesystem operation.
 *
 * The one thing on the command path is the observer: before the command starts,
 * `tools/execute` walks the session directory to `watchDepth` levels, snapshots
 * the entry times of every directory it will watch, and opens one non-recursive
 * watch per directory so the writes the command makes are reported exactly. The
 * walk is bounded by `watchDepth` and `watchMaxDirs`, and a failure falls back
 * to the Python hook alone.
 *
 * Load it by inserting the module path into the harness patch file; see
 * `README.md` beside this file.
 * @module bash-history
 */

import { resolveConfig } from './config.mjs'
import { createRecorder } from './recorder.mjs'
import { createStore } from './store.mjs'
import { createHistoryTool } from './tool.mjs'

/** Cordis plugin name used in Loader diagnostics. */
export const name = 'bash-history'

/** The plugin only needs the tool registry; every other service is optional. */
export const inject = ['tools']

/**
 * Mount the recorder and the `bash_history` tool.
 * @param {any} ctx - plugin context supplied by the Loader.
 * @param {object} [config] - plugin row configuration; see {@link resolveConfig}.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  if (!resolved.enabled) {
    ctx.logger.info?.('bash-history: disabled by configuration')
    return
  }

  const store = createStore({ root: resolved.root })
  const recorder = createRecorder({ ctx, config: resolved, store })

  ctx.on('tools/execute', recorder.onExecute)
  ctx.on('tools/result', recorder.onResult)
  ctx.tools.register(createHistoryTool({ ctx, config: resolved, store, recorder }))

  // Offer tracking to tmux-jobs (loaded after this plugin) without requiring
  // it: a composition without that plugin simply never calls the service.
  const warn = message => {
    try {
      ctx.logger.warn?.(`bash-history: ${message}`)
    } catch {
      // A logger failure must not stop the plugin.
    }
  }
  const historyService = {
    beginTmuxJob(info) {
      try {
        return recorder.beginTmuxJob(info)
      } catch (error) {
        warn(`could not begin tmux tracking: ${error instanceof Error ? error.message : String(error)}`)
        return {}
      }
    },
    markTmuxJobStarted(jobId) {
      try {
        recorder.markTmuxJobStarted(jobId)
      } catch (error) {
        warn(`could not record tmux job start: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    endTmuxJob(jobId, outcome) {
      try {
        recorder.endTmuxJob(jobId, outcome)
      } catch (error) {
        warn(`could not record tmux job finish: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    abortTmuxJob(jobId) {
      try {
        recorder.abortTmuxJob(jobId)
      } catch (error) {
        warn(`could not abort tmux tracking: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide('bashHistory', historyService)
    } catch (error) {
      warn(`could not provide bashHistory service: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  ctx.effect(() => () => recorder.shutdown(resolved.flushTimeoutMs))

  // Background shell jobs keep writing after the tool returns. Follow the
  // optional jobs registry so their file attribution stays open until the job
  // settles; a composition without it still records the base shell call.
  ctx.inject(['jobs'], (jobCtx) => {
    const detach = recorder.attachJobs(jobCtx.jobs)
    jobCtx.effect(() => () => detach())
  })

  ctx.logger.info?.(`bash-history: recording ${resolved.toolNames.join(', ')} under ${resolved.root}`)
}
