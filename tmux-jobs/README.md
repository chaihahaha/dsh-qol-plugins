# tmux-jobs

A local DeepSeek Harness plugin that turns detached tmux sessions into durable
background jobs, so the notification that a background Bash job would deliver
in-process survives a Harness restart.

The plugin records which Session started a tmux pane, keeps that pane's exit
status and output available, and delivers a user message to the owning Session
when the pane process exits or the tmux session closes. By default the notice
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

A `tmux_jobs` tool with four actions:

| Action | Purpose |
| --- | --- |
| `start` | Run a command in a new detached tmux session. Returns a job id, tmux session name, pane id, and log path. |
| `list` | Show the Session's tracked jobs, their state, and whether their notice was delivered. |
| `output` | Read the current output tail of a job, optionally bounded by `max_bytes`. |
| `kill` | Stop a running job. Its completion notice is suppressed because the tool result delivers it. |

A job started with `start` runs through a wrapper that enables
`remain-on-exit`, tees the command's output to `logs/<job-id>.log`, and writes
its exit code to `runners/<job-id>.status`.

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
after the command and adopts every pane the command created. A typical
`tmux new-session -d -s build 'make -j8'` gets the same completion message.

Adoption uses the pane's tmux id together with the tmux server's pid. The
plugin sets `remain-on-exit` on the adopted window, seeds its log with the
current scrollback, and starts `pipe-pane` to append future output. The pane
then stays dead after its process exits so its exit status and final output are
still readable—even if the Harness was down at that moment.

## Surviving a Harness restart

State lives under `$DSH_HOME/tmux_jobs`:

```text
tmux_jobs/
  jobs/<job-id>.json       # owner, tmux identity, outcome, notice state
  logs/<job-id>.log        # raw pane output
  commands/<job-id>.sh     # command of an explicit tmux_jobs start
  runners/<job-id>.sh      # wrapper script
  runners/<job-id>.status  # wrapper-written exit code
```

On startup the plugin reloads those records and resumes watching running panes.
A job that finished while the Harness was down is detected from the surviving
dead pane or its missing session, its output is captured, and its notice is
delivered. If the owning Session is cold, the plugin resumes it through the API
Session controller (the same route used by scheduled reminders). A subagent
owner that is no longer live falls back to its parent Session.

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
| `toolNames` | `["bash","pwsh"]` | Shell tools observed for automatic adoption. |
| `pollIntervalMs` | `1000` | Pane poll interval while jobs or notices are pending. |
| `captureLines` | `2000` | Scrollback lines seeded from an adopted pane and used as capture fallback. |
| `inlineOutputBytes` | `8192` | Output tail stored in a completion notice and the default `output` bound. |
| `toolOutputMaxBytes` | `262144` | Upper bound for one `tmux_jobs` `output` result. |
| `pipeSettleMs` | `150` | Wait after pane exit for `pipe-pane` to flush before reading the log. |
| `notificationRetryMaxMs` | `60000` | Longest delay between notice delivery retries. |
| `listLimit` | `50` | Rows returned by `tmux_jobs` action `list`. |
| `deliveryMode` | `"steer"` | `"steer"` delivers to the next-step queue ahead of follow-ups; `"followup"` uses the next-turn queue. |

## Limitations

- **Automatic adoption needs the word `tmux` in the shell command.** A command
  that starts tmux from an unrelated script is not discovered; use
  `tmux_jobs start` for guaranteed tracking.
- **Fast panes can escape adoption.** A tmux session started and finished
  before the post-command snapshot (or before the plugin sets
  `remain-on-exit`) has no tracked record. Explicit `tmux_jobs start` wrappers
  set `remain-on-exit` before the command runs, so they do not have this race.
- **Capturing changes the user's tmux windows.** Adopted windows get
  `remain-on-exit on`, and the plugin closes the dead pane after capturing its
  final output. A pane that already had its own `pipe-pane` keeps that pipe;
  only its scrollback is captured.
- **Logs are append-only and not pruned.** A long-running job's
  `logs/<job-id>.log` grows with its output. Delete old files under
  `$DSH_HOME/tmux_jobs` to reclaim space; finished notifications are done and
  records are inert.
- **A pane is the unit of tracking.** Killing a session with several panes can
  produce one notice per tracked pane.
- **Only the pane process is the process.** For a session created with
  `tmux new-session -d -s x 'command'`, that is the command. In an interactive
  shell session, the tracked pane process is the shell; a command sent into it
  with `send-keys` is not tracked separately.
- **The log is a terminal byte stream.** The plugin strips ANSI escapes and
  collapses carriage-return progress before showing output, so the model sees
  plain text. The raw log remains on disk.

## Development

```sh
node --test test/*.test.mjs
```

The tests use a private tmux socket; they do not attach to or modify the tmux
server running the Harness.
