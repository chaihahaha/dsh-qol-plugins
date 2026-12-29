# bash-history

A local DeepSeek Harness plugin that records every shell command a session runs
and exposes it as the `bash_history` tool.

Context compaction removes tool results from the model's context. It does not
remove this history, so after any number of compactions the agent can still
answer "what did I run?", "where did I run it?", and "which command created
this file?" — and can jump from a command straight into the conversation that
produced it.

## What it stores

One directory per session, one directory per local day inside it:

```
bash_his/
  <session-id>/
    session.json                 # the unsanitized session id
    2026-12-03/commands.jsonl
    2026-12-04/commands.jsonl
```

One record per completed `bash`/`pwsh` call, about 200 bytes; a background call
adds a final update when its job settles:

```json
{"v":1,"t":"bash","s":1764749521000,"e":1764749521500,"cwd":"/work/project",
 "cmd":"pnpm run build","q":41234,"x":0,"files":["/work/project/dist/bundle.js"]}
```

- `s` / `e` — start and end time in epoch milliseconds.
- `q` — the session event `seq` of the call, the handle back into the session log.
- `x` — exit code (`null` for a signal), plus `to`/`ab`/`bg`/`deny` flags.
- `files` — paths **observed** being written while the command ran, by a Python
  hook inside the process and a bounded directory watch outside it. A re-run that
  overwrites an output is recorded as its own entry, so a file's full write
  history survives.
- `id` / `u` — a background call has an `id` shared by its base record and final
  update; `u: 1` marks the final update. Queries collapse the pair, so one call
  is still one answer.

Nothing here is written on the reply path: the `tools/result` listener only
queues a record, and a background drain performs the I/O.

## Deleting history

Nothing is deleted automatically. The day directory is the unit:

```sh
rm -rf ~/.dsh/bash_his/*/2026-11-01   # one day, every session
rm -rf ~/.dsh/bash_his/<session-id>   # one session, all days
```

`bash_history { "action": "stats", "scope": "all" }` reports the size of each
session so you can see what a directory is costing before you remove it.

## Scale

Command history is small compared to conversation history. A million commands
is about 166 MiB of JSONL, and every query streams it with constant memory. A
day directory also bounds the work: `list` reads only the newest day.

| Operation | 1M commands across 12 days |
| --- | --- |
| `list` newest 20 | 0.04 s |
| `file` attribution (producer at the very start) | 0.3 s |
| `search` full text | 0.2 s |
| `list` bounded to one day | 0.05 s |

The conversation log is never read by this plugin. A record's `seq` is resolved
by the harness's own session-query tools, which are indexed and time-bounded, so
a session with billions of tokens of history costs this plugin nothing extra.

## Install

Add the row to `$DSH_HOME/cordis.patch.yml` so every profile loads it:

```yaml
- insert:
    - id: bash-history
      name: ./plugins/bash-history/index.mjs
```

Restart the application. The plugin only injects `tools`; everything else is
optional.

## Configuration

Every field is optional and validated at load; an invalid value fails loudly
instead of silently recording nothing.

| Field | Default | Meaning |
| --- | --- | --- |
| `root` | `$DSH_HOME/bash_his` | History root; a relative path resolves against `$DSH_HOME`. |
| `maxQueuedRecords` | `512` | Queue depth before the oldest record is dropped. |
| `traceDir` | `$TMPDIR/dsh-bash-history/<pid>` | Where Python write traces land; read once, then deleted. |
| `maxTrackedFiles` | `24` | Paths recorded per command. |
| `pythonHook` | `true` | Put the Python hook on `PYTHONPATH`. |
| `maxTraceBytes` | `256 KiB` | Most of one trace file to read. |
| `watch` | `true` | Watch the session directory while a command runs. |
| `watchGraceMs` | `150` | Wait for in-flight watch events before closing. |
| `watchDepth` | `3` | Levels below the session directory to watch; `0` watches only it. |
| `watchMaxDirs` | `128` | Most directories watched at once. |
| `watchSkipDirs` | `[".git"]` | Directory names never descended into. |
| `flushTimeoutMs` | `2000` | Longest shutdown wait for queued writes. |
| `queryMaxBytes` | `8 MiB` | Budget for one `stats` read. |
| `queryMaxRecords` | `20000` | Record cap for one `stats` read. |
| `scanMaxBytes` | `256 MiB` | Budget for one `list`/`search`/`file` scan. |
| `scanMaxMs` | `5000` | Time budget for one scan. |
| `queryMaxSessions` | `200` | Sessions considered by `scope: "all"`. |
| `toolNames` | `["bash","pwsh"]` | Tools whose calls are recorded. |
| `enabled` | `true` | Set `false` to load the plugin without recording. |

## Reading the conversation around a command

`bash_history` reports the `seq` of each call. When the
`@deepseek-ai/dsh-experimental-session-search` bundle is enabled, its
`session_event_read` and `session_event_search` tools read the durable session
log by `seq` or by `time_from`/`time_to`, so the agent can recover the turns of
that hour without loading the log. When those tools are not mounted, the
pointer line is omitted and the record's `seq` remains available for a later
reader.

## How a file is attributed

The plugin observes writes; it does not parse the command. Two observers cover
the cases that matter.

**A Python hook.** `hook/sitecustomize.py` is placed on `PYTHONPATH`, so CPython
imports it at startup in every `python` the harness runs. It wraps `open`,
`io.open`, `os.open`, `os.mkdir`, `os.makedirs`, `os.rename`, `os.replace`,
`os.link`, `os.symlink`, and `shutil.copy*`/`move`, and appends the exact path of
each write to a per-call trace file. A name assembled at run time
(`f"runs/exp{i}/step_{s}.pt"`, `os.path.join(OUT, name)`) is reported exactly,
because the name is known when the write happens. `numpy.save`, `json.dump`,
and `pathlib.write_text` reach `open` and are covered. `torch.save`'s default
zip format writes through the C++ `PyTorchFileWriter`, not Python's `open`, so
the hook does not see that path; the watcher catches it only within its depth.
Saving with `_use_new_zipfile_serialization=False` uses Python I/O and is
covered by the hook.

This needs no script edit, no binary patch, and no root: `site` imports
`sitecustomize` from `sys.path`, and `PYTHONPATH` is inherited by every child.
Each model shell call gets its own trace path through the harness's `shellEnv`
registry, so a Python process started outside one gets no trace file and installs
no write wrappers. The module still chains to any existing `sitecustomize`, so a
system or user copy runs as it normally would.

**A bounded `fs.watch`.** A set of non-recursive watches over the session
directory for the duration of the command catches what never reaches Python's
file API: shell redirects, `curl -o`, `git clone`, `tar x`, and C extensions.

The watched set is walked breadth first before the command: down `watchDepth`
levels, at most `watchMaxDirs` directories, skipping `.git` by default.
Breadth-first spends the budget on the levels nearest the session directory, and
symbolic links are not descended into, so a link cycle cannot make the walk
unbounded. Both caps matter because Linux charges one `inotify` watch per
directory: a tree too wide or too deep degrades to watching less instead of
exhausting `fs.inotify.max_user_watches`.

`FSEvents` replays events buffered before a watch begins, so the watcher
snapshots every watched directory's entry times first and keeps an event only
when the path is new or its time advanced. Every stored path is resolved with
`realpath`, so a file reached through a symlinked directory is one entry. A
directory is kept only when no known file inside it is, and the session
directory itself is never reported.

A subdirectory created while the command runs is reported as one entry but is
not watched, so files written inside it during the same command are missed.

A background or promoted call keeps its trace file and watcher open after the
tool returns. The base record is written immediately; when the job settles, the
plugin appends a final update with the settlement time, its exit status when the
job reports one, and the cumulative file list. Queries collapse the base and
update by `id`.

A re-run that overwrites an output is a new record: the same path maps to
different commands at different times, and `action: "file"` lists them newest
first, so the oldest is the creator and the newest explains the current content.

## Known limitations

- A file written outside Python's file API — a C extension (`h5py`, `cv2.imwrite`,
  `pyarrow`) or `torch.save`'s default zip writer — never reaches the hook. The
  watcher catches it within `watchDepth` levels of the session directory, not
  deeper.
- A write beyond `watchDepth` levels or past the `watchMaxDirs` budget is outside
  the watcher. Raising either costs `inotify` quota and walk time.
- A process started with `python -S` skips `site`, and `python -I` ignores
  `PYTHONPATH`; either installs no hook.
- A file deleted before the record is written is not recorded.
- Parallel tool results in one batch share a `seq`; read the surrounding window.
- `scope: "all"` covers at most `queryMaxSessions` sessions, most recently
  active first.
- A record is filed under the local day of its start time, so a command running
  across midnight lands in the day it started.

## Development

```sh
node --test test/*.test.mjs
```
