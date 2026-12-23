# Context history tree

A Host plugin for DeepSeek Harness that keeps a hierarchical, token-budgeted memory of a session's earlier turns. After automatic or manual compaction, the agent gets a compact digest of that tree instead of losing the structure of everything that was replaced.

## What it does

- Every closed turn becomes a leaf node. The turn is compressed to the configured token ceiling (default 1024 tokens) with the same model target that automatic compaction uses.
- Leaves are grouped in fanout-sized batches (default 20) into parent nodes, and parents are grouped again. Every node is compressed to the same ceiling, so older ranges become progressively coarser.
- A node records its inclusive turn range, event sequence range, and event-time range. Leaf nodes point at exactly one turn; parent nodes cover a contiguous range of turns.
- When compaction succeeds, the plugin builds a digest aimed at a token budget (default 4096). It starts from the root frontier, so every leaf is covered by exactly one selected ancestor, then splits the most recent nodes into children while budget remains. Recent turns therefore appear closer to their leaves; older turns stay at coarser ancestors. Each digest line shows a shortened preview of the node summary; the preview is shorter for higher levels. `history_node` still returns the full stored summary.
- The digest is added before the new user message in the next admitted model step, as a user-role message with source `context-history-tree`. It is a normal logged session event, so replay and fork keep seeing exactly what the model saw.
- The `history_node` tool lets the model list roots, expand a node to preview its children, and finally read a leaf turn's original transcript. Original transcripts are returned in character slices, so a long turn can be paged instead of overflowing a single result.

The tree itself is stored in the `context_history_tree` storage domain as derived sidecar records. Turning the plugin off stops future compression and digest injection; the stored sidecar remains and can be reused when the plugin is enabled again.

## Compression order

When a turn closes, its leaf summary is awaited first. The plugin then grows the tree in a loop: if the newest `fanout` roots share a level, they are compressed into one parent; the loop repeats, so one turn can cascade leaf → parent → grandparent → … for the recent tail. The tree shape depends only on `fanout`, never on the digest budget. This keeps the 20-ary structure and the turn ranges canonical.

Each summary call is awaited before the next one starts. All of this happens on the session's own queue, and the plugin's calls share the `maxConcurrentSummaries` permit. Digest rendering uses previews instead of adding extra under-filled parents, so the tree stays intact and recent nodes can still be expanded in the digest.

## Handling older compactions

The tree never reads its leaves from the current compacted surface. It builds every leaf from the raw turn window in the session log, and compaction only shadows surface nodes, it does not delete those log events. Therefore an old turn that was compacted away many compactions ago is still a leaf, and every compaction's digest covers the whole tree. A leaf's `action: "original"` read goes back to the raw event log, not to the compact checkpoint.

The one-time cost is real: when the plugin first attaches to an old session, `backfillOnAttach` reads the complete log and creates any missing leaves, which can mean one model call per closed turn. Set `backfillOnAttach: false` to defer those calls, but the first digest that needs full coverage will still create them before it can inject.

## Requirements

- DeepSeek Harness with `ctx.llm`, `ctx.tools`, `ctx.agents`, `ctx.storageDomain`, and `ctx.sessionQuery` mounted. The shipped `dsh-base` composition provides all five, including the JSON storage backend and domain form.
- A routable model. The plugin resolves its target in the same order as `dsh-compaction-basic`: its own `summarizationProvider`/`summarizationModel`, then a matching `modelPolicies` summary override for the routed conversation model, then the global summary target configured for compaction, then the latest logged request target, then `AgentOptions`.
- A provider adapter that accepts the auxiliary `purpose: "compaction"` marker. Shipped adapters do; an adapter that maps purpose to transport metadata can handle it without rejecting.

## Usage

Install the bundle through **Plugins** > **Add plugin** with the local package directory, or link it into the profile. No UI panel is added. After the plugin activates:

1. Finish a turn. When `turn/end` lands, the plugin schedules one leaf compression in the background.
2. Continue the conversation. Parent compressions run as groups fill and when the root frontier would exceed the digest budget.
3. Compact, automatically or with `/compact`. The digest is prepared from the tree and added to the next admitted step.
4. If the model needs a detail from a summary, it can call `history_node` with no argument to see roots, then with a node id to see its children, and with `action: "original"` on a leaf.

The plugin also detects a compaction that happened before it was installed and adds a digest at the next step. Its backfill can compress earlier closed turns; set `backfillOnAttach: false` to wait until a compaction actually needs that history.

## Configuration

Set these fields on the `context-history-tree` row in the profile patch, for example:

```yaml
- id: context-history-tree
  config:
    leafTokens: 1024
    fanout: 20
    budgetTokens: 4096
    digestPreviewChars: 240
```

| Field | Default | Meaning |
|---|---|---|
| `leafTokens` | `1024` | Output-token ceiling for every node, leaf or parent. |
| `fanout` | `20` | Number of same-level children grouped into one parent. |
| `budgetTokens` | `4096` | Target ceiling for the injected digest message, including its header, footer, and message framing. Token counts are approximate, so the digest can be slightly over. |
| `maxInputChars` | `120000` | Maximum source characters sent to one summarization call. The middle is omitted when a turn or parent input is larger. |
| `summarizationProvider` | `''` | Explicit summary provider; set together with `summarizationModel`. An empty pair inherits `dsh-compaction-basic`'s target, including a matching `modelPolicies` override, then the routed target. |
| `summarizationModel` | `''` | Explicit summary model; set together with `summarizationProvider`. |
| `maxOriginalChars` | `24000` | Maximum characters returned by one `history_node` `action: "original"` call. Further pages use `offset`. |
| `previewChars` | `280` | Preview length for a child or root line in tool output. |
| `digestPreviewChars` | `240` | Maximum summary characters per leaf line in the injected digest. Higher levels use shorter previews (`digestPreviewChars / (level + 1)`, at least 80). The full summary remains available through `history_node`. |
| `backfillOnAttach` | `true` | Schedule summaries for already-closed turns when a live agent is attached. This can add model calls for old sessions. |
| `maxConcurrentSummaries` | `1` | Maximum plugin summary calls in flight across all sessions. The default serializes the tree's own leaf, parent, and digest work; raise it only when the compact model can serve parallel requests. |

The plugin fails activation when only one of `summarizationProvider` and `summarizationModel` is set, or when `budgetTokens` is not at least 384 tokens above `leafTokens`.

## What the model sees

After compaction the digest looks like this:

```text
<history-tree>
Earlier turns of this session, embedded as a hierarchy. Newer ranges are shown in finer detail; older ranges are compressed more. ... Coverage: turns 1-57.
- [n31] L1 turns 1-20 2026-12-20 09:10Z..2026-12-20 10:02Z: Older range summary preview...
- [n34] L0 turn 21 2026-12-20 10:04Z..2026-12-20 10:20Z: Recent turn summary preview...
- [n41] L0 turn 22 2026-12-20 10:21Z..2026-12-20 10:24Z: Recent turn summary preview...
</history-tree>
```

`history_node` output is intentionally bounded: a node read returns its full summary and short previews of its children, not every child summary at once. A leaf read with `action: "original"` returns the original transcript with event sequence numbers and paging information.

## Data and cost

- Each closed turn costs one summarization call. Parent creation costs roughly one call per `fanout` nodes. `backfillOnAttach` can add many calls the first time it sees an old session.
- This plugin's summary calls are serialized globally by default (`maxConcurrentSummaries: 1`). The plugin does not share a lock with the main agent loop or with `dsh-compaction-basic`, so a background tree summary can still overlap a conversation request or a compaction's own summary call. A compact model that rejects every concurrent request needs an external serialization or a model/server that queues requests.
- The digest budget counts the injected message, not tool definitions or the rest of the conversation.
- `context_history_tree.sessions` stores per-session roots, the next node id, and the turn-to-leaf index. `context_history_tree.nodes` stores one record per node. Keys are path-safe, and malformed records are backed up and skipped because the data is derived.
- The conversation source of truth is still the session log. The plugin writes no new session event type; the only model-visible additions are ordinary user messages and tool results.

## Known limitations

- The default compaction checkpoint remains in the conversation. The digest is additional memory, not a replacement for it, so compacted ranges and the retained recent tail can overlap with tree entries.
- A leaf is a compressed summary. The digest shows only a preview of each node summary; the tool returns the full summary and can read the original log range, but that requires more calls. The original transcript is not embedded in the tree.
- Summarization uses the token heuristic and a model output cap, not exact provider tokenization. The digest budget is also approximate. If a summary call fails, the plugin stores a truncated deterministic fallback so coverage is preserved; that node is less polished than a model summary.
- The tree covers closed turns. An open turn is left to normal conversation history until it closes.
- Leaf and parent summaries run in the background after `turn/end`. If a Host exits immediately after a turn (for example, a one-shot headless process), that work can be cut short; resuming or reopening the session triggers backfill and recreates missing leaves from the session log.
- This is a Host-only bundle with no settings panel; edit the profile patch to tune it.

## Verification status

The pure tree-growth, digest-selection, and transcript logic has unit tests in `test/`. The tests cover canonical 20-ary growth at 8,000 turns, preview-based digest selection, recent-first expansion, leaf coverage, and the storage domain name rule. On DeepSeek Harness 0.2.2-rc.5, the Host path was also exercised in a new session: leaf creation, `history_node` root/leaf/original reads, and a forced compaction that injected the `<history-tree>` digest.
