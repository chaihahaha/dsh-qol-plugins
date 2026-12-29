/**
 * `tmux-jobs` — a local DeepSeek Harness plugin that turns detached tmux
 * sessions into durable background jobs.
 *
 * Unlike the Harness's process-local background Bash jobs, a tmux session and
 * its output live outside the Harness process. This plugin records which
 * Session started a pane, keeps the pane's exit status and output readable,
 * and replays that state after a Harness restart. When the pane process exits
 * or the tmux session closes, the owning Session receives a user message that
 * wakes it with the result and a prompt to continue.
 *
 * Two entry points are wired:
 *
 * 1. A `tmux_jobs` tool starts a command in a managed tmux session
 *    (`start`), lists jobs, reads their logs, and stops them.
 * 2. A `tools/execute` observer notices shell commands containing `tmux` and
 *    adopts every pane those commands create, so an agent that starts tmux
 *    sessions itself gets the same completion behavior without changing how
 *    it works.
 *
 * The plugin only injects `tools`; Agents, Sessions, and the API Session
 * controller are optional dependencies resolved when a notice is delivered.
 * @module tmux-jobs
 */

import { resolveConfig } from './config.mjs'
import { createDelivery } from './delivery.mjs'
import { createStore } from './store.mjs'
import { createTmux } from './tmux.mjs'
import { createTool } from './tool.mjs'
import { createTracker } from './tracker.mjs'

/** Cordis plugin name used in Loader diagnostics. */
export const name = 'tmux-jobs'

/** The tool registry is the only mandatory service. */
export const inject = ['tools']

/**
 * Mount the tracker and its model-facing tool.
 * @param {any} ctx - plugin context supplied by the Loader.
 * @param {object} [config] - plugin row configuration; see {@link resolveConfig}.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  if (!resolved.enabled) {
    ctx.logger.info?.('tmux-jobs: disabled by configuration')
    return
  }

  const store = createStore({ root: resolved.root })
  const tmux = createTmux({ bin: resolved.tmuxPath })
  const delivery = createDelivery({ ctx, config: resolved })
  const tracker = createTracker({ ctx, config: resolved, store, tmux, delivery })

  ctx.tools.register(createTool({ ctx, config: resolved, tracker }))
  ctx.effect(() => () => tracker.dispose())
  void tracker.start()
  ctx.logger.info?.(`tmux-jobs: tracking under ${resolved.root}`)

  if (!resolved.autoAdopt) return
  const toolNames = new Set(resolved.toolNames)
  ctx.on('tools/execute', async (exec, next) => {
    const session = exec?.agent?.session
    const sessionId = session?.header?.id
    const command = exec?.arguments?.command
    const looksLikeTmux = typeof command === 'string' && /\btmux\b/.test(command)
    if (!toolNames.has(exec?.name) || !looksLikeTmux || typeof sessionId !== 'string' || sessionId === '') {
      return next()
    }

    let before
    try {
      before = await tmux.listPanes()
    } catch (error) {
      tracker.report(error)
    }
    const startedAt = Date.now()
    let result
    let failure
    try {
      result = await next()
    } catch (error) {
      failure = error
    }
    const endedAt = Date.now()
    try {
      if (before !== undefined) {
        const after = await tmux.listPanes()
        const header = session.header
        const cwd = result?.value?.cwd ?? header.cwd
        await tracker.adoptShellCall({
          ownerSessionId: sessionId,
          callId: typeof exec.callId === 'string' && exec.callId !== '' ? exec.callId : undefined,
          toolName: typeof exec.name === 'string' ? exec.name : undefined,
          ownerOrigin: typeof header.origin === 'string' ? header.origin : undefined,
          fallbackSessionId: header.origin === 'subagent' && typeof header.parentSession === 'string'
            ? header.parentSession
            : undefined,
          ownerSeq: typeof session.seq === 'number' ? session.seq : undefined,
          command,
          description: typeof exec.arguments.description === 'string' ? exec.arguments.description : undefined,
          cwd: typeof cwd === 'string' ? cwd : undefined,
          startedAt,
          endedAt,
        }, before, after)
      }
    } catch (error) {
      tracker.report(error)
    }
    if (failure !== undefined) throw failure
    return result
  })
}
