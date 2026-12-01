# Durable Snapshot Coalescing Specification

Status: stable
Spec source of truth for: coalescing of durable part/message snapshot publications
(`message.part.updated.1`, `message.updated.1`) at the V1 session write boundary and
the bounded publication cadence of V2 `session.next.tool.progress` — lane
classification, last-wins semantics, the pending read-back overlay, flush
boundaries, configuration, and observability.

## Overview

Operator measurements on a long-lived single-instance deployment show where the
durable event log's growth comes from: the `event` table held `2.66` GiB (`59`% of
the database file); `680k` of `1.03` million rows were `message.part.updated`; a
session streaming tool output over SSE sustained roughly `12k` durable write
transactions per second; and the server's CPU peaked at `200`%. The direct cause
is per-chunk snapshot publication: every stdout/stderr chunk a running tool
observes becomes a `ctx.metadata` tick (`packages/opencode/src/tool/shell.ts:486-530`),
each tick rewrites the whole tool part through `Session.updatePart`, and every
publication opens one immediate transaction that allocates a sequence number,
re-encodes the full part, rewrites the projected `part` row, and re-runs the usage
diff (`packages/core/src/event.ts:225-404`,
`packages/core/src/session/projector.ts:310-328`).

This specification introduces a coalescer on the V1 session write boundary and a
matching cadence for V2 Tool.Progress: intermediate snapshots are published at a
bounded interval with last-wins semantics per part or message id, terminal
snapshots ride a bounded fast lane, in-process readers observe pending snapshots
before they are flushed, and fixed flush boundaries preserve the final state of
every part. The durable event format, its versions, projectors, replay, and
retention are unchanged: the log grows slower because fewer complete snapshots are
committed, not because the schema changed.

## Scope

In: the V1 snapshot publication choke points (`Session.updatePart`,
`Session.updateMessage`); lane classification of snapshot sources; last-wins
coalescing with two latency lanes; the pending read-back overlay; flush
boundaries; the V2 Tool.Progress publication cadence for interactive tools; the
coalescing configuration key and its environment override; coalescing metrics.

Out (non-goals): changing any event definition, version, aggregate, SDK, or HTTP
surface; introducing delta or partial-part events for the V1 path
(`message.part.delta` remains live-only and untouched); de-duplicating
`message.updated` rows for idle messages; compacting, VACUUMing, or otherwise
reclaiming the `4.5` GiB already occupied by existing databases; retention or
pruning changes (event-retention owns them); any new observability or metrics
stack.

## Definitions

- **event-coalescing/coalescer**: the instance-scoped publication buffer that
  withholds submitted part/message snapshots for a bounded delay, keeps only the
  latest snapshot per part or message id, and commits withheld snapshots on lane
  timers and flush boundaries.
- **event-coalescing/coalescing-interval**: the effective value of the
  `experimental.event.part_coalesce_ms` parameter, environment override included:
  the maximum delay for intermediate snapshots and the minimum spacing between
  consecutive intermediate V2 Tool.Progress updates; a zero value disables the
  coalescer entirely.
- **event-coalescing/intermediate-snapshot**: a snapshot submitted while its part
  or message is still being mutated (typically a tool metadata tick); it may be
  superseded and never committed.
- **event-coalescing/terminal-snapshot**: a snapshot that settles its part or
  message (tool completion or failure, text or reasoning finalization, step
  boundary, message finalization); it must reach the durable log within the
  terminal boundary delay.
- **event-coalescing/pending-overlay**: the in-process read layer that returns the
  latest not-yet-flushed snapshot for a part id on the read-modify-write path,
  ahead of the projected tables.
- **event-coalescing/grace-window**: the maximum delay a terminal snapshot may
  spend pending (the terminal boundary delay); a process crash inside this window
  may lose that snapshot, which the accepted trade-off covers.

## Interface

The V1 session write boundary gains an explicit lane option; the public surface
otherwise stays as it is.

```ts
Session.updatePart<T>(part: T, options?: { lane?: "intermediate" | "terminal" }): Effect<T>
Session.updateMessage<T>(msg: T, options?: { lane?: "intermediate" | "terminal" }): Effect<T>
Session.getPart(input: { sessionID; messageID; partID }): Effect<Part | undefined>
```

- `lane` defaults to `"intermediate"`; terminal sources (settlement, failure,
  finalization, cleanup) pass `"terminal"`.
- `Session.getPart` and the in-process part reads feeding the tool
  read-modify-write cycle observe the pending overlay; all other consumers (HTTP
  reads, message pages, history queries) observe the projected tables as before.
- Event definitions, versioned types, aggregates, error codes, SDK artifacts, and
  HTTP routes are unchanged: a coalesced `message.part.updated` row is
  indistinguishable from an immediately published one.
- The V2 publisher contract for interactive tools (`onProgress` in the interactive
  job store) keeps its signature; its cadence is bounded by the coalescing
  interval for intermediate updates and by the terminal boundary delay for state
  transitions.

## Configuration

| Name | Allowed values | Default | Effect |
|---|---|---|---|
| `experimental.event.part_coalesce_ms` | non-negative integer (ms) | 250 | The coalescing interval for both latency lanes and the V2 Tool.Progress cadence (R1.2, R1.3, R2.1, R2.2, R3.1); a zero value disables coalescing entirely — immediate pass-through publication (R3.3); declared in the V1 experimental config block (`packages/core/src/v1/config/config.ts:172-192`) |
| `OPENCODE_EVENT_PART_COALESCE_MS` | non-negative integer (ms) | unset | Environment override resolved through the flag module (`packages/core/src/flag/flag.ts`); takes precedence over the config key (R3.2) |
| `TERMINAL_BOUNDARY_MAX_DELAY_MS` | `fixed` 50 ms | — | The terminal-lane ceiling: a terminal snapshot waits at most the lesser of this constant and the coalescing interval (R1.3, R2.2) |
| `METRIC_LOG_INTERVAL_MS` | `fixed` 60 s | — | Period of the coalescing metrics log line, emitted only when counters advanced since the previous line (R4.1) |

## Requirements

- R1. V1 snapshot publication lanes:
- R1.1. verification=unit With coalescing enabled, at most one intermediate `message.part.updated` row per part id appears per coalescing-interval window and at most one intermediate `message.updated` row per message id per window, and each committed intermediate row's payload equals the most recent snapshot submitted for that id.
- R1.2. verification=unit A pending intermediate snapshot is committed within one coalescing interval of its submission plus the duration of any batch commit in flight when the snapshot was submitted, unless a newer snapshot for the same id supersedes it or a flush boundary commits it earlier.
- R1.3. verification=unit A terminal snapshot is committed within the terminal boundary delay — the lesser of `TERMINAL_BOUNDARY_MAX_DELAY_MS` and the coalescing interval — and replaces any pending snapshot of the same id.
- R1.4. verification=unit `message.part.removed` and `message.removed` publish immediately, never wait behind pending snapshots, and discard any pending snapshot of the removed part or message.
- R1.5. verification=unit Publications that are neither part nor message snapshots — `session.*` events and live-only `message.part.delta` — are never delayed or buffered by the coalescer.
- R1.6. verification=unit In-process part reads on the read-modify-write path return the pending snapshot for a part id before its flush, so an update built from such a read retains every field changed by coalesced updates.
- R1.7. verification=unit The coalescer commits every pending snapshot before the prompt-completion cleanup, the interruption or abort finalization, and the instance disposal boundary returns.
- R2. V2 tool-progress cadence:
- R2.1. verification=unit The V2 `session.next.tool.progress` publisher for one interactive tool call emits intermediate updates at most once per coalescing interval.
- R2.2. verification=unit A `session.next.tool.progress` publication reporting a tool state transition waits no longer than the terminal boundary delay.
- R3. Configuration resolution:
- R3.1. verification=unit One coalescing interval value governs both V1 lane windows and the V2 Tool.Progress cadence.
- R3.2. verification=unit The `OPENCODE_EVENT_PART_COALESCE_MS` environment override takes precedence over the `experimental.event.part_coalesce_ms` config value.
- R3.3. verification=unit A coalescing interval of zero disables coalescing in both runtimes: every snapshot publication commits immediately and nothing is withheld.
- R4. Observability:
- R4.1. verification=unit The coaleser keeps per-type counters — published, coalesced, and flushed — for `message.part.updated`, `message.updated`, and `session.next.tool.progress`, and writes one metrics log line per `METRIC_LOG_INTERVAL_MS` whenever any counter advanced since the previous line.
- R5. Durable-log invariants:
- R5.1. verification=unit After a part's terminal snapshot is submitted and the terminal boundary delay elapses without process failure, the last durable `message.part.updated` row for that part id carries the terminal snapshot.
- R5.2. verification=unit A coalesced publication allocates its aggregate sequence number at flush time, and the durable log stays monotonically ordered and dense apart from pruned sequences (event-retention R4).
- R5.3. verification=unit Durable rows produced through the coalescer match what an immediate publish of the same snapshot would produce in schema, versioned type, and aggregate, and replaying a coalesced aggregate history through `POST /sync/replay` succeeds idempotently.
- R5.4. verification=unit Session usage counters (cost and token columns) after a coalesced run equal the counters of the same run with coalescing disabled, because the per-snapshot usage diff on `step-finish` parts is preserved.
- R6. Accepted crash window:
- R6.1. verification=analysis A process crash inside the grace window may lose the most recent pending snapshot of a part or message; a lost `step-finish` part snapshot also under-counts that session's cost and tokens; the loss is accepted and bounded by the terminal boundary delay.

## Implementation

- I1. The coalescer is instance-scoped state beside the V1 session facade, created per instance directory and disposed with it; the publication choke points are `Session.updatePart` and `Session.updateMessage` (`packages/opencode/src/session/session.ts:629-643`).
- I2. Lane classification is call-site driven: the session processor marks terminal sources — tool completion and failure (`packages/opencode/src/session/processor.ts:160-205`), reasoning and text finalization (`:207-214`, `:542-562`), step boundaries and patches (`:440-513`), and cleanup (`:569-627`) — while tool metadata ticks from `ctx.metadata` (`packages/opencode/src/tool/shell.ts:486-530`, `packages/opencode/src/tool/task.ts:274`, `packages/opencode/src/tool/edit.ts:188`, `packages/opencode/src/tool/code-mode.ts:217`, `packages/opencode/src/tool/websearch.ts:117`, `packages/opencode/src/session/prompt.ts:377-384`) stay intermediate; callers that pass no lane default to the intermediate lane.
- I3. Pending state is a last-wins keyed map flushed on lane timers, following the coalescing precedent of the share queue (`packages/opencode/src/share/share-next.ts:124-147`); a flush publishes entries in first-pending order and commits each through the existing immediate durable transaction (`packages/core/src/event.ts:225-404`) — the transaction itself is untouched.
- I4. The pending overlay wraps `Session.getPart` (`packages/opencode/src/session/session.ts:645-665`) and the in-process part reads feeding the read-modify-write tool-update cycle (`packages/opencode/src/session/processor.ts:129-158`); reads for other consumers observe the projected tables unchanged.
- I5. Metrics counters are plain process-global numbers; the periodic metrics line is logged through the existing structured logger (`packages/core/src/observability/logging.ts`); no new observability stack is introduced.
- I6. The V2 cadence gate lives in the interactive job store's wait loop (`packages/core/src/tool/interactive/store.ts:535-576`) and the progress publisher (`packages/core/src/tool/interactive.ts:185-201`), resolving the parameter through the flag module (`packages/core/src/flag/flag.ts`) so the V2 runtime shares one value with the V1 lanes; the schema's bounded-cadence contract for `Tool.Progress` is stated at `packages/schema/src/session-event.ts:327-330`.
- I7. Each durable flush still runs the part projector and its usage diff (`packages/core/src/session/projector.ts:310-328`, applyUsage at `:89-109`), so coalescing reduces the transaction count without changing projection semantics.

## Examples

- E1. A shell tool streaming one burst of stdout chunks publishes one intermediate snapshot per interval window and one terminal snapshot on completion; the log gains roughly one row per window plus the terminal row, and the last row matches the completed state (R1.1, R1.2, R1.3).
- E2. Removing a message during coalesced streaming deletes immediately while a snapshot of one of its parts is still pending; the removal is not delayed behind it and the pending snapshot is discarded (R1.4).
- E3. Interrupting a session mid-burst flushes the interrupted tool's terminal error state before the interruption returns; the transcript shows the failed tool, not a stale running one (R1.7).
- E4. Setting `experimental.event.part_coalesce_ms` to zero restores per-tick publication for operators who prefer the legacy write pattern (R3.3).

## Tests

- T1. R-ID=R1.1,R1.2,R1.3,R5.1; procedure=run a session with coalescing enabled at the default interval; stream a fixed burst of intermediate tool-metadata updates for one part followed by one terminal completion snapshot; await two intervals; read the aggregate's durable rows for that part id; conditions=an in-process instance with a real SQLite database and coalescing enabled; expected=the count of `message.part.updated` rows for the part id is at most the burst length divided by the interval rounded up, plus one; the final row carries the terminal snapshot; no intermediate row follows the terminal row.
- T2. R-ID=R1.1; procedure=submit several differing intermediate snapshots for one part id inside a single interval window; await one interval; read the flushed rows; conditions=coalescing enabled; expected=exactly one intermediate row for the part id whose payload equals the latest submitted snapshot.
- T3. R-ID=R1.4; procedure=publish intermediate snapshots for a part; remove the part while its latest snapshot is still pending; await one interval; inspect the durable rows and the part projection; conditions=coalescing enabled; expected=the `message.part.removed` row is committed without waiting for the interval; no `message.part.updated` row for that part id follows the removal row; the part row is absent from the projection.
- T4. R-ID=R1.5; procedure=with coalescing enabled and a snapshot pending, publish a session lifecycle event and a live `message.part.delta`; observe delivery timing on the in-process bus; conditions=coalescing enabled, one pending part snapshot; expected=both events reach their subscribers without delay while the part snapshot is still un-flushed.
- T5. R-ID=R1.6; procedure=stream a metadata tick that updates a running tool part's metadata field; invoke the read-modify-write update path for that part before the interval elapses; await one interval; read the flushed snapshot; conditions=coalescing enabled; expected=the update's input snapshot already contains the tick's metadata, and the flushed snapshot retains the tick-updated field alongside the update's own changes.
- T6. R-ID=R1.7; procedure=run three scenarios on sessions with pending snapshots — finish a prompt so the processor cleanup runs, interrupt an active prompt, and dispose the instance; after each boundary returns, read the durable rows; conditions=coalescing enabled, snapshots pending at each boundary; expected=no submitted snapshot remains un-flushed after any of the three boundaries.
- T7. R-ID=R2.1,R2.2; procedure=run one interactive tool call producing a long wait with continuous output and a status transition; collect the published `session.next.tool.progress` rows with their timestamps; conditions=V2 runtime with coalescing enabled; expected=the spacing between intermediate updates is at least one coalescing interval; the publication reporting the state transition is committed within the terminal boundary delay.
- T8. R-ID=R3.1; procedure=set the config key to a distinct small interval; run one V1 burst and one V2 interactive wait; measure both publication spacings; conditions=config key set, environment override unset; expected=both the V1 lane window and the V2 cadence follow the configured value.
- T9. R-ID=R3.2; procedure=set the config key and the environment override to different values; resolve the effective interval and run a V1 burst; conditions=both channels set; expected=publications follow the environment override's value, not the config key's.
- T10. R-ID=R3.3; procedure=set the parameter to zero; publish a burst of intermediate snapshots; read the durable rows immediately after each call; conditions=parameter set to zero; expected=every call commits its own `message.part.updated` row immediately, with per-call payloads and no withholding.
- T11. R-ID=R4.1; procedure=publish a known mix of superseded and flushed snapshots of each covered type; advance the metric interval timer twice — once with activity and once without; capture the structured log output and the counters; conditions=coalescing enabled; expected=the per-type counters match the submitted, superseded, and flushed counts; exactly one metrics line appears for the interval with activity and none for the idle one.
- T12. R-ID=R5.2; procedure=run a coalesced session interleaving snapshots of several parts with removals and session events; read the aggregate's event rows ordered by sequence; conditions=coalescing enabled, no pruning; expected=the sequence numbers are strictly increasing and contiguous across the aggregate.
- T13. R-ID=R5.3; procedure=serialize a coalesced aggregate's complete durable history; post it to the replay endpoint; re-run the same post a second time; compare the projection and the log; conditions=coalescing enabled during capture, replay through `POST /sync/replay`; expected=the first replay succeeds and reproduces the projection; the second replay is an idempotent no-op; no replay failure or divergence is reported.
- T14. R-ID=R5.4; procedure=run the same scripted session twice — once with coalescing disabled and once enabled, including tool runs and step finishes; compare the session row's cost and token columns; conditions=identical scripted input, both coalescing modes; expected=the cost and token counters are equal.

## Usage constraints

- Durability of a part's final state lags memory by at most the terminal boundary
  delay; a crash inside the grace window may lose the newest pending snapshot,
  including a `step-finish` part's usage — accepted per R6.1. A call site that
  needs immediate durability for a specific write should mark its snapshot
  terminal.
- Coalescing applies to the process that owns the aggregate, inside the
  single-writer constraint of storage-events; no cross-process buffering or
  ordering guarantee is added.
- Enabling coalescing slows the growth of new event rows only; it never shrinks
  an existing database file — reclamation of already occupied space is a separate
  task.
- Durable-stream and SSE consumers see fewer intermediate rows; cursor semantics
  (`after` on the aggregate sequence) are unchanged, and live delta streams keep
  their per-chunk contract.
- Collision resolution against existing rules: storage-events R18 is untouched —
  the delay happens before the transaction and each flush remains one
  uninterruptible immediate transaction; storage-events R16 and R23 are untouched
  (manifest composition and post-commit wakes); storage-events R28 replay
  contiguity holds because sequences are allocated at flush time (R5.2); event
  retention R1/R4/R9 behavior is unchanged and pruning remains the only source of
  sequence gaps; core-session's as-built statement on per-chunk publication is
  updated by this change; tool-interactive R17's per-quiet-window progress cap is
  unified with this spec's cadence.

## Justification

- J1. One key governs both lanes because the lanes are coupled by construction: the terminal lane is always at least as fast as the intermediate lane, so a separate terminal key could only create meaningless configurations where terminal snapshots wait longer than intermediate ones (R1.3, R2.2, `experimental.event.part_coalesce_ms`).
- J2. The interval default balances log growth against transcript liveness: one durable row per interval window per active part is enough for a replayed transcript, and the same value aligns the V2 cadence so both runtimes behave alike (R1.1, R1.2, R2.1, `experimental.event.part_coalesce_ms`).
- J3. The terminal boundary delay keeps boundary transitions perceptibly prompt — tool completion and step boundaries reach the durable log within a fraction of the intermediate interval — while preserving nearly all of the write reduction (R1.3, `TERMINAL_BOUNDARY_MAX_DELAY_MS`).
- J4. The crash trade-off is accepted because the grace window is small relative to the tick rate it replaces: the coalescer removes thousands of transactions per second at the cost of a bounded, rarely-hit loss window, and step-finish under-counting affects only a session that crashed inside that window (R6.1).
- J5. Leaving the event format, versions, and projectors unchanged keeps the SDK, HTTP surface, and replay stable while addressing the growth cause directly — publication frequency rather than payload shape (R5.3, R5.4).
- J6. A periodic structured log line reuses the existing logger for diagnosis without introducing a metrics pipeline (R4.1, `METRIC_LOG_INTERVAL_MS`).

## Error handling

No new error codes, failure types, or client-visible failures are introduced. A
lane-timer flush failure propagates exactly as an immediate publication failure
does today: the durable transaction rolls back atomically and the defect surfaces
through the existing event path. A boundary flush failure (interruption, abort,
instance disposal) is logged and the boundary proceeds — interruption and
disposal must not block on retrying a failed commit; the pending snapshot is
dropped and the loss falls under the accepted crash-window trade-off. Removals
never fail because of pending snapshots.

## Dependencies

- storage-events — the coalescer commits through its durable publish transaction
  (its R18), rides its manifest split (R16), single-connection serialization
  (R3), and post-commit durable-stream wakes (R23) unchanged, and cites its
  replay contiguity rule (R28).
- core-session — the V1 boundary (its `§10`) and the V2 event vocabulary with the
  Tool.Progress bounded-cadence contract (its `§6.1`) are the surfaces this spec
  coalesces; its `§13` as-built statement is updated in this change.
- config-v1 — the experimental key and environment channel documented in its
  tables.
- config-v2 — the V2-side parameter row documented in its tables.
- event-retention — R5.2 cites its sequence-gap rule (R4) to delimit log
  denseness; no retention behavior changes.

## Used by

- tool-interactive — its progress publisher cadence (its R17) is unified with
  this spec's lanes; its Dependencies entry is updated in this change.

## Verification

- V1. R6.1 is checked analytically: a pending snapshot exists only between its submission and its flush deadline, the deadline is bounded by the terminal boundary delay, and no durable record exists to recover from after a process crash, so the loss window and its usage-accounting consequence are inherent to the design decision; no crash-injection harness was run in this change — not checked.
- V2. T1–T14 cover every leaf requirement marked verification=unit; the test bodies were generated from the requirement texts above, implemented in the coalescer commit, and pass there: `packages/opencode/test/session/coalescer.test.ts` (T1–T5, T8–T12), `packages/opencode/test/session/coalescer-boundaries.test.ts` (T6a–T6c, T14), `packages/opencode/test/server/httpapi-sync-coalesced.test.ts` (T13), and `packages/core/test/tool-interactive-cadence.test.ts` (T7, T8, T11) — all `23` tests pass with no failures.
