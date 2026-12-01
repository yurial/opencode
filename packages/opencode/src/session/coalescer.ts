export * as EventCoalescer from "./coalescer"

import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { Config } from "@/config/config"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { eventPartCoalesceMs } from "@opencode-ai/core/flag/flag"
import { EventCoalescing } from "@opencode-ai/core/observability/event-coalescing"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Context, Effect, Layer, Option, Scope } from "effect"
import { MessageID, PartID, SessionID } from "./schema"

/**
 * Terminal-lane ceiling (specs/event-coalescing.md, Configuration): a terminal
 * snapshot waits at most the lesser of this constant and the coalescing
 * interval before it is committed to the durable log.
 */
export const TERMINAL_BOUNDARY_MAX_DELAY_MS = 50

/**
 * Period of the coalescing metrics log line (specs/event-coalescing.md,
 * Configuration): the line is emitted only when any counter advanced since
 * the previous line.
 */
export const METRIC_LOG_INTERVAL_MS = 60_000

/**
 * Publication latency lane of a part or message snapshot
 * (specs/event-coalescing.md, Requirements R1.1–R1.3).
 *
 * - `"intermediate"` — the snapshot was submitted while its part or message is
 *   still being mutated (typically a tool metadata tick); it may be superseded
 *   by a newer snapshot for the same id and never reach the durable log.
 * - `"terminal"` — the snapshot settles its part or message (tool completion
 *   or failure, text or reasoning finalization, step boundary, message
 *   finalization, cleanup); it must reach the durable log within the terminal
 *   boundary delay — the lesser of `TERMINAL_BOUNDARY_MAX_DELAY_MS` and the
 *   coalescing interval — and it replaces any pending snapshot of the same id.
 */
export type Lane = "intermediate" | "terminal"

/**
 * Lane option of `Session.updatePart` / `Session.updateMessage`
 * (specs/event-coalescing.md, Interface). `lane` defaults to
 * `"intermediate"` when omitted or undefined; terminal sources (settlement,
 * failure, finalization, cleanup) pass `{ lane: "terminal" }`.
 */
export interface UpdateOptions {
  readonly lane?: Lane
}

/**
 * Construction options of a coalescer instance
 * (specs/event-coalescing.md, Configuration).
 *
 * - `intervalMs` — the effective coalescing interval (`event-coalescing/
 *   coalescing-interval`): the maximum delay for intermediate snapshots, the
 *   minimum spacing between consecutive intermediate V2 Tool.Progress
 *   updates, and the upper bound for the terminal delay. Allowed values are
 *   non-negative integers; `0` disables coalescing entirely — every snapshot
 *   publication commits immediately (legacy behavior, R3.3).
 * - `terminalDelayMs` — the terminal-lane ceiling; defaults to
 *   `TERMINAL_BOUNDARY_MAX_DELAY_MS`. Exposed for tests only; production code
 *   must keep the spec default.
 * - `metricIntervalMs` — period of the metrics log line; defaults to
 *   `METRIC_LOG_INTERVAL_MS`. Exposed for tests only; production code must
 *   keep the spec default.
 */
export interface Options {
  readonly intervalMs: number
  readonly terminalDelayMs?: number
  readonly metricIntervalMs?: number
}

/**
 * Commit callbacks the coalescer flushes through (specs/event-coalescing.md,
 * I3): each flush commits every withheld snapshot through the existing
 * immediate durable transaction — the transaction itself is untouched and the
 * callbacks are the same publication calls an un-coalesced `Session.updatePart`
 * / `Session.updateMessage` would perform.
 *
 * - `publishPart` commits one `message.part.updated.1` row; `time` is the
 *   epoch-millisecond stamp captured when the snapshot was submitted (the
 *   snapshot's observation time, not the flush time).
 * - `publishMessage` commits one `message.updated.1` row.
 *
 * Both callbacks may fail exactly like an immediate publication fails today
 * (durable transaction rolled back atomically); the coalescer surfaces such
 * failures per its error contract (lane-timer failures are logged, boundary
 * flushes propagate).
 */
export interface Publish {
  readonly publishPart: (part: SessionV1.Part, time: number) => Effect.Effect<void>
  readonly publishMessage: (info: SessionV1.Info) => Effect.Effect<void>
}

/**
 * The instance-scoped publication buffer (specs/event-coalescing.md,
 * `event-coalescing/coalescer`, I1): withholds submitted part/message
 * snapshots for a bounded delay, keeps only the latest snapshot per part or
 * message id, and commits withheld snapshots on lane timers and flush
 * boundaries.
 *
 * Scope and pitfalls:
 * - One coalescer serves one instance directory; it is created lazily on
 *   first use, its lane timers run in the instance scope, and instance
 *   disposal flushes every pending snapshot best-effort (R1.7).
 * - Pending snapshots are process-local memory. They are visible ONLY
 *   in-process: `peekPart` observes them on the read-modify-write path (R1.6),
 *   while HTTP reads, message pages, and history queries observe the
 *   projected tables as before. A process crash inside the grace window may
 *   lose the newest pending snapshot — accepted per R6.1.
 * - Removals (`discardPart` / `discardMessage`) publish immediately upstream
 *   and must discard pending snapshots so no row can follow a removal row
 *   (R1.4); the coalescer itself never publishes removals.
 */
export interface Interface {
  /**
   * Registers one part snapshot for publication (specs/event-coalescing.md,
   * R1.1–R1.3). Last-wins per part id: a newer submission replaces the
   * pending snapshot of the same part id, counting the replaced one as
   * coalesced. With coalescing enabled the snapshot is committed by the lane
   * timer of its `lane` — at most one intermediate row per part id per
   * coalescing interval (R1.1), a pending intermediate within one interval of
   * its submission (R1.2), a terminal within the terminal boundary delay
   * (R1.3), replacing any pending snapshot of the same id. With
   * `intervalMs === 0` the snapshot commits immediately (legacy pass-through,
   * R3.3).
   *
   * - `part` must be a complete `SessionV1.Part` whose `id`, `messageID`, and
   *   `sessionID` are set; the coalescer clones it, so later mutation of the
   *   caller's object does not alter the pending snapshot.
   * - `lane` must be `"intermediate"` or `"terminal"`.
   * - Returns after enqueueing (or after the immediate commit in the
   *   pass-through case); it never fails on its own. Publication failures
   *   surface per the flush error contract: a pass-through commit propagates
   *   like an immediate publish today, a lane-timer commit is logged.
   */
  readonly submitPart: (part: SessionV1.Part, lane: Lane) => Effect.Effect<void>

  /**
   * Registers one message snapshot for publication. Same contract as
   * `submitPart`, keyed by message id instead of part id: at most one
   * intermediate `message.updated` row per message id per coalescing
   * interval (R1.1). The coalescer clones `info`, so later mutation of the
   * caller's object does not alter the pending snapshot.
   */
  readonly submitMessage: (info: SessionV1.Info, lane: Lane) => Effect.Effect<void>

  /**
   * Drops every pending snapshot of one part id (specs/event-coalescing.md,
   * R1.4). Called when the part is removed; the removal event itself is
   * published upstream immediately — never behind pending snapshots — and no
   * `message.part.updated` row for this part id may follow the removal row.
   * Discarding is synchronous bookkeeping and never fails; discarding an id
   * with nothing pending is a no-op.
   */
  readonly discardPart: (partID: PartID) => Effect.Effect<void>

  /**
   * Drops the pending snapshot of one message id AND every pending part
   * snapshot belonging to that message (specs/event-coalescing.md, R1.4, E2).
   * Called when the message is removed; the removal event is published
   * upstream immediately. `sessionID` scopes the lookup; a message id is
   * unique per process, but passing it keeps the discard O(pending) and
   * guards against id reuse. No-op when nothing is pending.
   */
  readonly discardMessage: (messageID: MessageID, sessionID: SessionID) => Effect.Effect<void>

  /**
   * Drops every pending snapshot of one session — message snapshots and part
   * snapshots alike. Called when a whole session is removed: its aggregate is
   * deleted, so a later flush of its snapshots must not resurrect rows
   * against a removed aggregate. No-op when nothing is pending.
   */
  readonly discardSession: (sessionID: SessionID) => Effect.Effect<void>

  /**
   * Commits every pending snapshot of every lane, in first-pending order
   * (specs/event-coalescing.md, R1.7, I3). The flush boundaries are the
   * prompt-completion cleanup, the interruption or abort finalization, and
   * the instance disposal boundary — none of them may return with a
   * submitted snapshot un-flushed. Safe to call when nothing is pending
   * (no-op). An empty flush must not allocate sequence numbers, so the
   * durable log stays dense (R5.2).
   *
   * Failures: a boundary flush that cannot commit a snapshot logs the failure
   * and proceeds — interruption and disposal must not block on retrying a
   * failed commit; the pending snapshot is dropped and the loss falls under
   * the accepted crash-window trade-off (Error handling).
   */
  readonly flush: () => Effect.Effect<void>

  /**
   * Pending read-back overlay (specs/event-coalescing.md, R1.6, I4):
   * produces the latest not-yet-flushed snapshot for a part id — the
   * read-modify-write cycle feeds on it, so an update built from such a read
   * retains every field changed by coalesced updates. Produces `undefined`
   * when the part has nothing pending, when the pending snapshot does not
   * match the requested `sessionID` / `messageID`, or when coalescing is
   * disabled — callers then fall through to the projected tables.
   *
   * The returned part is a detached clone: mutating it must not alter the
   * pending snapshot. Pending state is process-local; other consumers (HTTP
   * reads, message pages, history queries) never see it.
   */
  readonly peekPart: (input: {
    readonly sessionID: SessionID
    readonly messageID: MessageID
    readonly partID: PartID
  }) => Effect.Effect<SessionV1.Part | undefined>
}

/**
 * One withheld snapshot (specs/event-coalescing.md, Definitions,
 * intermediate-snapshot / terminal-snapshot). The snapshot payload is a
 * detached clone taken at submission time; `time` is the epoch-millisecond
 * submission stamp a part commit publishes.
 */
type Pending =
  | { readonly kind: "part"; readonly key: string; readonly lane: Lane; readonly part: SessionV1.Part; readonly time: number }
  | { readonly kind: "message"; readonly key: string; readonly lane: Lane; readonly info: SessionV1.Info; readonly time: number }

/**
 * Builds one coalescer instance (specs/event-coalescing.md, I1). Created once
 * per instance directory, lane timers and the metrics loop run in the
 * acquiring scope, so closing the scope is the instance disposal boundary: its
 * finalizer flushes every pending snapshot best-effort (R1.7) and stops the
 * timers.
 *
 * - `publish` — the durable commit callbacks (see {@link Publish}).
 * - `options` — see {@link Options}; `intervalMs === 0` builds a disabled
 *   coalescer whose submissions commit immediately (R3.3).
 *
 * Never fails acquisition; snapshot publication failures surface at flush
 * time per the error contract.
 */
export const make = (publish: Publish, options: Options): Effect.Effect<Interface, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const intervalMs = options.intervalMs
    const terminalDelayMs = Math.min(options.terminalDelayMs ?? TERMINAL_BOUNDARY_MAX_DELAY_MS, intervalMs)
    const metricIntervalMs = options.metricIntervalMs ?? EventCoalescing.METRIC_LOG_INTERVAL_MS

    /**
     * Pending snapshots keyed by `"part:<partID>"` / `"message:<messageID>"`.
     * Map insertion order is the first-pending order; re-settling an existing
     * key keeps its position, so a superseded snapshot never moves ahead of
     * older lanes (I3).
     */
    const pending = new Map<string, Pending>()

    // One armed timer per lane; cleared when the lane's loop exits, including
    // on failure or interruption, so a later submission can re-arm it.
    const armed: Record<Lane, boolean> = { intermediate: false, terminal: false }

    const commit = (entry: Pending) => {
      const type = entry.kind === "part" ? EventCoalescing.PART_UPDATED : EventCoalescing.MESSAGE_UPDATED
      const result =
        entry.kind === "part" ? publish.publishPart(entry.part, entry.time) : publish.publishMessage(entry.info)
      // Lane-timer and boundary flush failures are logged and the entry is
      // dropped (specs/event-coalescing.md, Error handling); interruption and
      // disposal must not block on retrying a failed commit.
      return result.pipe(
        Effect.tap(() => Effect.sync(() => EventCoalescing.record(type, "flushed"))),
        Effect.catchCause((cause) => Effect.logError("event coalescing flush failed", { key: entry.key, cause })),
        Effect.asVoid,
      )
    }

    const takeLane = (lane: Lane) => {
      const entries: Pending[] = []
      for (const [key, entry] of pending) {
        if (entry.lane !== lane) continue
        pending.delete(key)
        entries.push(entry)
      }
      return entries
    }

    const hasLane = (lane: Lane) => {
      for (const entry of pending.values()) {
        if (entry.lane === lane) return true
      }
      return false
    }

    const timerLoop = (lane: Lane) =>
      Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(lane === "intermediate" ? intervalMs : terminalDelayMs)
          yield* Effect.forEach(takeLane(lane), commit, { discard: true })
          // the empty check and the exit are one synchronous step, so a
          // submission racing the shutdown always lands either before the
          // check (the loop continues) or after the clear (it re-arms)
          if (!hasLane(lane)) break
        }
      }).pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            armed[lane] = false
          }),
        ),
      )

    const ensureTimer = (lane: Lane) =>
      Effect.suspend(() => {
        if (armed[lane]) return Effect.void
        armed[lane] = true
        return timerLoop(lane).pipe(Effect.forkIn(scope), Effect.asVoid)
      })

    const submitPart = (part: SessionV1.Part, lane: Lane) =>
      Effect.suspend(() => {
        EventCoalescing.record(EventCoalescing.PART_UPDATED, "published")
        if (intervalMs === 0) {
          // legacy pass-through (R3.3): commit like an immediate publication,
          // failures propagate to the caller exactly as they did before
          return publish.publishPart(structuredClone(part), Date.now()).pipe(
            Effect.andThen(() => Effect.sync(() => EventCoalescing.record(EventCoalescing.PART_UPDATED, "flushed"))),
            Effect.asVoid,
          )
        }
        const key = `part:${part.id}`
        const existing = pending.get(key)
        pending.set(key, {
          kind: "part",
          key,
          lane,
          part: structuredClone(part),
          time: Date.now(),
        })
        if (existing) EventCoalescing.record(EventCoalescing.PART_UPDATED, "coalesced")
        return ensureTimer(lane)
      })

    const submitMessage = (info: SessionV1.Info, lane: Lane) =>
      Effect.suspend(() => {
        EventCoalescing.record(EventCoalescing.MESSAGE_UPDATED, "published")
        if (intervalMs === 0) {
          return publish.publishMessage(structuredClone(info)).pipe(
            Effect.andThen(() => Effect.sync(() => EventCoalescing.record(EventCoalescing.MESSAGE_UPDATED, "flushed"))),
            Effect.asVoid,
          )
        }
        const key = `message:${info.id}`
        const existing = pending.get(key)
        pending.set(key, {
          kind: "message",
          key,
          lane,
          info: structuredClone(info),
          time: Date.now(),
        })
        if (existing) EventCoalescing.record(EventCoalescing.MESSAGE_UPDATED, "coalesced")
        return ensureTimer(lane)
      })

    const flush = Effect.gen(function* () {
      const entries = [...pending.values()]
      pending.clear()
      yield* Effect.forEach(entries, commit, { discard: true })
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("event coalescing boundary flush failed", { cause }).pipe(Effect.asVoid),
      ),
    )

    if (metricIntervalMs > 0) yield* EventCoalescing.loop(metricIntervalMs).pipe(Effect.forkIn(scope), Effect.asVoid)
    // Instance disposal boundary (R1.7): best-effort flush; failures are
    // logged and the disposal proceeds with the pending snapshots dropped.
    yield* Effect.addFinalizer(() => flush)

    return {
      submitPart,
      submitMessage,
      discardPart: (partID) =>
        Effect.sync(() => {
          pending.delete(`part:${partID}`)
        }),
      discardMessage: (messageID, sessionID) =>
        Effect.sync(() => {
          pending.delete(`message:${messageID}`)
          for (const [key, entry] of pending) {
            if (entry.kind !== "part") continue
            if (entry.part.messageID !== messageID) continue
            if (entry.part.sessionID !== sessionID) continue
            pending.delete(key)
          }
        }),
      discardSession: (sessionID) =>
        Effect.sync(() => {
          for (const [key, entry] of pending) {
            const owner = entry.kind === "part" ? entry.part.sessionID : entry.info.sessionID
            if (owner !== sessionID) continue
            pending.delete(key)
          }
        }),
      flush: () => flush,
      peekPart: (input) =>
        Effect.sync(() => {
          // the "part:" key prefix guarantees the entry is a part snapshot
          const entry = pending.get(`part:${input.partID}`)
          if (entry === undefined || entry.kind !== "part") return undefined
          if (entry.part.sessionID !== input.sessionID || entry.part.messageID !== input.messageID) return undefined
          return structuredClone(entry.part)
        }),
    }
  })

export class Service extends Context.Service<Service, Interface>()("@opencode/EventCoalescer") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const state = yield* InstanceState.make<Interface>(
      Effect.fn("EventCoalescer.state")(function* () {
        // The config service is optional so lightweight graphs (tests,
        // embedding) still work; the flag resolver then falls back to the
        // environment override and the spec default (R3.1/R3.2).
        const config = yield* Effect.serviceOption(Config.Service)
        const configValue = Option.isSome(config)
          ? (yield* config.value.get()).experimental?.event?.part_coalesce_ms
          : undefined
        return yield* make(
          {
            publishPart: (part, time) =>
              events
                .publish(SessionV1.Event.PartUpdated, { sessionID: part.sessionID, part, time })
                .pipe(Effect.asVoid),
            publishMessage: (info) =>
              events.publish(SessionV1.Event.MessageUpdated, { sessionID: info.sessionID, info }).pipe(Effect.asVoid),
          },
          { intervalMs: eventPartCoalesceMs(configValue) },
        )
      }),
    )
    return Service.of({
      submitPart: (part, lane) => InstanceState.useEffect(state, (coalescer) => coalescer.submitPart(part, lane)),
      submitMessage: (info, lane) => InstanceState.useEffect(state, (coalescer) => coalescer.submitMessage(info, lane)),
      discardPart: (partID) => InstanceState.useEffect(state, (coalescer) => coalescer.discardPart(partID)),
      discardMessage: (messageID, sessionID) =>
        InstanceState.useEffect(state, (coalescer) => coalescer.discardMessage(messageID, sessionID)),
      discardSession: (sessionID) => InstanceState.useEffect(state, (coalescer) => coalescer.discardSession(sessionID)),
      flush: () => InstanceState.useEffect(state, (coalescer) => coalescer.flush()),
      peekPart: (input) => InstanceState.useEffect(state, (coalescer) => coalescer.peekPart(input)),
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [EventV2Bridge.node],
})
