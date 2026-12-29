# tmux-jobs

A local DeepSeek Harness plugin that turns detached tmux sessions into durable
background jobs, so the notification that a background Bash job would deliver
in-process survives a Harness restart.

The plugin records which Session started a tmux pane, keeps that pane's exit
status and output available, and delivers a user message to the owning Session
when the pane process exits or the tmux session closes. The launching Session
can optionally redirect the notice to another Session. By default the notice
is **steered into the Session's next step**—the highest-priority inbox queue—so
it cuts ahead of ordinary queued follow-ups and wakes an idle Session. The
message includes the result and output tail and tells the agent to continue its
earlier work.

## Install

Add the row to `$DSH_HOME/cordis.patch.yml` so every profile loads it:

```yaml
- insert:
    - id: tmux-jobs
      name: ./plugins/tmux-jobs/index.mjs
```

Restart (or let the profile's HMR watcher reload) the application. The plugin
only injects `tools`; tmux is found on PATH or in the usual Homebrew/system
locations. Requires `tmux` on the machine.

## What the model gets

A `tmux_jobs` tool with five actions:

| Action | Purpose |
| --- | --- |
| `start` | Run a command in a new detached tmux session. Returns a job id, tmux session name, pane id, and log path. Optional `target_session_id` redirects the completion notice. |
| `list` | Show the Session's tracked jobs, their state, owner, notice target, and whether their notice was delivered. |
| `output` | Read the current output tail of a job, optionally bounded by `max_bytes`. |
| `kill` | Stop a running job, verify the pane and its process group actually stopped, and suppress the completion notice because the tool result delivers it. |
| `retarget` | Change which Session receives the job's completion notice; omit `target_session_id` to restore the launching Session. |

A job started with `start` runs through a wrapper that enables
`remain-on-exit`, tees the command's output to `logs/<job-id>.log`, and writes
its exit code to `runners/<job-id>.status`. When the `bash-history` plugin is
loaded, the wrapper also clears any inherited `DSH_TRACE_FILE` and exports the
per-job Python trace environment before running the command.

Completion notice example:

```text
Background tmux job tmx-... (dsh-tmx-...) finished with exit code 0.
Description: build the report
Command: ...
Started: ... Finished: ... (duration 1m 4s).
Output — full log: /Users/.../.dsh/tmux_jobs/logs/tmx-....log:
<last bytes of output>
The job is no longer running. Continue your earlier work; use tmux_jobs with action "output" and job_id "tmx-..." for more, or "kill" only if a live process remains.
```

The notice is a user message with source kind `tmux-jobs`, form `notice`, and a
short summary for collapsed rows.

### Redirecting a completion notice

The launching Session can send the notice elsewhere, for example when
`session-abcd` launches a build that `session-xyz` should supervise:

```text
tmux_jobs action="start" command="make -j8" target_session_id="session-xyz"
```

or later, while the job is still running:

```text
tmux_jobs action="retarget" job_id="tmx-..." target_session_id="session-xyz"
```

The target must exist, not be archived, and not be a subagent Session. Only the
launching Session (or its subagent parent fallback) may retarget it. The target
Session can `list`, `output`, and `kill` the job it receives, but cannot
retarget it again. A notice sent to a different Session includes a
`Launched by Session: <owner>` line. Retargeting is refused once the notice has
been delivered or a delivery has already been attempted, so set the target
before the job finishes.

### Priority

Delivery uses the same inbox boundary as the Client's **Steer queued message**
action:

| `deliveryMode` | Inbox target | Behavior |
| --- | --- | --- |
| `steer` (default) | `next-step` | A running Agent consumes the notice at its next step boundary, ahead of queued follow-ups. An idle Agent starts a turn immediately. |
| `followup` | `next-turn` | The notice joins the ordinary follow-up queue and runs after the current turn. |

When a notice is already waiting in the next-turn queue while its owner is
running, the plugin promotes it to next-step steering, exactly as the UI's
steer button does. An idle Agent holding a restored notice in either queue is
re-submitted so the notice wakes it. Set `deliveryMode: followup` to recover the
old lower-priority behavior.

## Automatic adoption

An agent does not have to use the tool. When a `bash` or `pwsh` tool call's
command contains the word `tmux`, the plugin snapshots the tmux panes before and
after the command and adopts panes the command created. A typical
`tmux new-session -d -s build 'make -j8'` gets the same completion message.

To avoid attributing a pane that the user or another Session created
concurrently, adoption by default requires the command to mention the new
pane's session name, session id, or window id as a standalone token. A newly
created session must also have a creation time inside the command's execution
window. A pane that matches neither is left untracked. Set
`autoAdoptRequireName: false` only to restore the broader old behavior; the
explicit `tmux_jobs start` action is the exact ownership path.

Adoption uses the pane's tmux id together with the tmux server's pid. The
plugin sets `remain-on-exit` on the adopted window, seeds its log with the
current scrollback, and starts `pipe-pane` to append future output. The pane
then stays dead after its process exits so its exit status and final output are
still readable—even if the Harness was down at that moment.

`pipe-pane -o` behaves as a toggle when a pipe already exists, so the plugin
first checks `#{pane_pipe}`. It never touches a pane that the user (or another
tool) already pipes; such a pane falls back to final pane scrollback capture.
A failed `pipe-pane` is retried on later watcher passes up to
`pipeRetryLimit`; if it still never attaches, the final pane capture becomes
the authoritative output and replaces the early seed in the durable log.

## File attribution with bash-history

`tmux-jobs` optionally uses the `bashHistory` service provided by a loaded
`bash-history` plugin. Nothing is required for ordinary job tracking: without
that service, jobs start, finish, and deliver notices exactly as described
above, and history errors are always contained so they cannot break tracking or
notice delivery.

When the service is present, file writes made by a job are attributed to the
model-facing history:

- **Explicit `tmux_jobs start`.** Before the runner is written, the plugin asks
  `bash-history` to precreate a trace file and return the runner environment
  (`DSH_TRACE_FILE` plus the Python hook's `PYTHONPATH`). The trace path is
  persisted as `historyTracePath` on the job record. The runner clears any stale
  inherited `DSH_TRACE_FILE`, exports that environment, and the history base
  record is written once the pane exists (`markTmuxJobStarted`). Python processes
  started in the pane report exact file API writes into the trace even long
  after the tool returned; the directory watcher covers shell redirects and C
  extensions. On finish the history plugin writes a coalesced `u: 1` update with
  the files and exit status (`null` when killed), then deletes the trace. If the
  runner write, record persist, or tmux session creation fails, the history
  track is aborted and the trace removed with no history record.
- **Automatically adopted panes.** An adopted pane cannot change the environment
  of its already-running process, so the plugin asks `bash-history` to watch its
  working directory only (`trace: false`). The adopted job persists the original
  shell call's id, tool name, and start time (`historyId`, `historyToolName`,
  `historyStartedAt`) and sends them to history. Its final update reuses the
  shell call's `id`, so `bash_history` coalesces the shell base record and the
  tmux final update into one command: the shell call's initial files and the
  later job files are unioned and the update wins even if its end time is
  earlier.
- **Restarts.** Running jobs reload from `jobs/<job-id>.json` and call history's
  `beginTmuxJob` again with the persisted `historyTracePath` and `resume: true`,
  preserving any content already written before the restart. A starting job
  recovered through its pane or status file resumes the same way. If the
  recorder returns a different trace path, it is written back to the job record
  before tracking continues. When `bash-history` unloads, it suspends tmux
  tracks without writing premature finish updates and keeps their trace files
  for the next load to resume.

## Surviving a Harness restart

State lives under `$DSH_HOME/tmux_jobs`:

```text
tmux_jobs/
  jobs/<job-id>.json       # owner, tmux identity, outcome, notice state, optional history trace path
  logs/<job-id>.log        # raw pane output
  commands/<job-id>.sh     # command of an explicit tmux_jobs start
  runners/<job-id>.sh      # wrapper script
  runners/<job-id>.started # marker written by the wrapper before the command
  runners/<job-id>.status  # wrapper-written exit code
```

On startup the plugin reloads those records and resumes watching running panes.
A job that finished while the Harness was down is detected from the surviving
dead pane or its missing session, its output is captured, and its notice is
delivered. If the owning Session is cold, the plugin resumes it through the API
Session controller (the same route used by scheduled reminders). A subagent
owner that is no longer live falls back to its parent Session.

An explicit `start` persists a `starting` record *before* creating the tmux
session. If the Harness crashes between creating the session and writing its
pane identity, the next process finds the pane by the unique runner path in
its `pane_start_command`, then resumes normal tracking. If the session is gone
but the wrapper marker, log, or status file exists, the outcome is recovered
from those files. If nothing survives beyond the configured
`startingGraceMs`, the job produces a `start-failed` notice instead of hanging
forever.

### Failure handling

- **Output capture retries.** A failed live pipe attach is retried up to
  `pipeRetryLimit` times. A failed final log read or pane capture is retried up
  to `outputRetryLimit` times. If the live pipe never attaches but final pane
  capture works, the captured text replaces the early seed in the log and the
  notice notes that output came from scrollback (which may be incomplete). If
  final capture also fails after its limit, the notice reports the capture
  failure and the pane is left in place for inspection.
- **Kill verification.** `kill` first asks tmux to kill the pane, then verifies
  that the pane is gone or dead and that the pane's process group is gone. If
  not, it sends SIGTERM and then SIGKILL to the process group. The tool reports
  success only after that verification succeeds.

The notice identity is persisted before the first send. On a retry or restart
the plugin looks for that identity in the Session inbox and durable log, so a
crash cannot produce two copies of the same completion message. A restored idle
Agent still holding the notice in its inbox is woken again.

## Configuration

Every field is optional and validated at load; an invalid value fails loudly.

| Field | Default | Meaning |
| --- | --- | --- |
| `root` | `$DSH_HOME/tmux_jobs` | State root; a relative path resolves against `$DSH_HOME`. |
| `tmuxPath` | detected | tmux command or absolute executable. |
| `enabled` | `true` | Set `false` to load the plugin without tracking. |
| `autoAdopt` | `true` | Adopt tmux panes created by a shell tool call whose command contains `tmux`. |
| `autoAdoptRequireName` | `true` | Require the command to mention the new pane's session name, session id, or window id. Set `false` for the broader diff behavior. |
| `toolNames` | `["bash","pwsh"]` | Shell tools observed for automatic adoption. |
| `pollIntervalMs` | `1000` | Pane poll interval while jobs or notices are pending. |
| `captureLines` | `2000` | Scrollback lines seeded from an adopted pane and used as capture fallback. |
| `inlineOutputBytes` | `8192` | Output tail stored in a completion notice and the default `output` bound. |
| `toolOutputMaxBytes` | `262144` | Upper bound for one `tmux_jobs` `output` result. |
| `pipeSettleMs` | `150` | Wait after pane exit for `pipe-pane` to flush before reading the log. |
| `pipeRetryLimit` | `5` | Retries after a failed live `pipe-pane` attach before falling back to final pane capture. |
| `outputRetryLimit` | `3` | Output-capture retries after the first failed attempt before settling with a capture-failed notice. |
| `killGraceMs` | `200` | Wait after each kill step before checking the pane and process group again. |
| `startingGraceMs` | `5000` | Time to wait for a crashed `start`'s session before settling it as `start-failed`. |
| `notificationRetryMaxMs` | `60000` | Longest delay between notice delivery retries. |
| `listLimit` | `50` | Rows returned by `tmux_jobs` action `list`. |
| `deliveryMode` | `"steer"` | `"steer"` delivers to the next-step queue ahead of follow-ups; `"followup"` uses the next-turn queue. |

## Limitations

- **Automatic adoption needs the word `tmux` and a mention of the created
  session/window.** A command that starts tmux from an unrelated script, or
  creates an unnamed session, is not discovered; use `tmux_jobs start` for
  guaranteed tracking.
- **Name-based attribution is a heuristic, not a security boundary.** Two
  concurrent Sessions that both mention the same session name can still race
  for one pane; the pane is adopted by at most one Session. Use explicit
  `tmux_jobs start` when exact ownership matters.
- **Fast panes can escape adoption.** A tmux session started and finished
  before the post-command snapshot (or before the plugin sets
  `remain-on-exit`) has no tracked record. Explicit `tmux_jobs start` wrappers
  set `remain-on-exit` before the command runs, so they do not have this race.
- **Auto-adopted panes are watched, not Python-hooked.** Their environment is
  fixed before the plugin sees them, so Python writes are only attributed when
  the `bash-history` directory watcher observes them. Explicit `tmux_jobs start`
  jobs receive both the Python hook environment and the watcher.
- **Capturing changes the user's tmux windows.** Adopted windows get
  `remain-on-exit on`, and the plugin closes the dead pane after capturing its
  final output. A pane that already had its own `pipe-pane` keeps that pipe;
  only its scrollback is captured.
- **Logs grow and are not pruned.** A long-running job's
  `logs/<job-id>.log` grows with its output. When live pipe capture never
  attached, the final pane capture replaces the early seed. Delete old files
  under `$DSH_HOME/tmux_jobs` to reclaim space; finished notifications are done
  and records are inert.
- **A pane is the unit of tracking.** Killing a session with several panes can
  produce one notice per tracked pane.
- **A pane with an existing user pipe is not disturbed.** The plugin uses final
  scrollback capture for it and notes that live pipe capture was not attached;
  output beyond tmux's history limit may be unavailable to the plugin.
- **Only the pane process is the process.** For a session created with
  `tmux new-session -d -s x 'command'`, that is the command. In an interactive
  shell session, the tracked pane process is the shell; a command sent into it
  with `send-keys` is not tracked separately.
- **The log is a terminal byte stream.** The plugin strips ANSI escapes and
  collapses carriage-return progress before showing output, so the model sees
  plain text. The raw log remains on disk.
- **A process that daemonizes out of the pane's process group can survive a
  kill.** The verification covers the pane and the process group tmux started;
  a child that calls `setsid` and detaches is outside that group.
- **Listing parsing is fail-closed.** Pane listings use a random printable
  per-call delimiter and a malformed listing is retried, then reported as a
  query failure. The plugin never treats an unreadable pane as a closed job.

## Development

```sh
node --test test/*.test.mjs
```

The tests use a private tmux socket; they do not attach to or modify the tmux
server running the Harness.
