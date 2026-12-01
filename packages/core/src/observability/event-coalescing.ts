export * as EventCoalescing from "./event-coalescing"

import { Effect } from "effect"

/**
 * Process-global counters for durable snapshot coalescing
 * (specs/event-coalescing.md, R4.1, I5). Plain module-level numbers — no new
 * observability stack; the periodic metrics line is written through the
 * existing structured logger.
 *
 * Counter semantics per event type:
 * - `published` — snapshots submitted to the coalescer (V1) or gate-checked
 *   progress updates that pass the cadence gate (V2 Tool.Progress).
 * - `coalesced` — submitted snapshots superseded by a newer snapshot of the
 *   same id (V1 last-wins) or progress updates suppressed by the cadence gate
 *   (V2).
 * - `flushed` — snapshots actually committed to the durable log (V1 flush or
 *   V2 immediate publish).
 */

export const PART_UPDATED = "message.part.updated"
export const MESSAGE_UPDATED = "message.updated"
export const TOOL_PROGRESS = "session.next.tool.progress"

/** Event types the metrics cover (specs/event-coalescing.md, R4.1). */
export type MetricType = typeof PART_UPDATED | typeof MESSAGE_UPDATED | typeof TOOL_PROGRESS

/** Counter names; see the module doc for per-type semantics. */
export type Counter = "published" | "coalesced" | "flushed"

export interface TypeCounters {
  published: number
  coalesced: number
  flushed: number
}

/** Fixed period of the metrics log line (specs/event-coalescing.md, Configuration). */
export const METRIC_LOG_INTERVAL_MS = 60_000

/** Marker embedded in the metrics log line so tests and log tooling can find it. */
export const METRICS_LOG_MARKER = "event coalescing metrics"

const counters = new Map<string, TypeCounters>()

const bucket = (type: MetricType): TypeCounters => {
  const existing = counters.get(type)
  if (existing) return existing
  const created: TypeCounters = { published: 0, coalesced: 0, flushed: 0 }
  counters.set(type, created)
  return created
}

/**
 * Increments one counter for one event type. Allowed `type` values are the
 * module's three constants; unknown values create their own bucket (kept
 * permissive so future covered types do not need a registry). Never fails.
 */
export const record = (type: MetricType, counter: Counter): void => {
  bucket(type)[counter] += 1
}

/**
 * Deep copy of every counter bucket. Tests use it to assert deltas; nothing
 * in production reads the snapshot except {@link emit}.
 */
export const snapshot = (): Record<string, TypeCounters> => {
  const result: Record<string, TypeCounters> = {}
  for (const [type, value] of counters) {
    result[type] = { ...value }
  }
  return result
}

let lastLogged: Record<string, TypeCounters> = {}

const advanced = (current: Record<string, TypeCounters>): boolean => {
  for (const [type, value] of Object.entries(current)) {
    const previous = lastLogged[type]
    if (
      previous === undefined ||
      previous.published !== value.published ||
      previous.coalesced !== value.coalesced ||
      previous.flushed !== value.flushed
    ) {
      return true
    }
  }
  return false
}

/**
 * Writes one metrics log line through the existing structured logger — but
 * only when any counter advanced since the previous line (R4.1). Returns
 * whether a line was written. Tests call this directly to "advance the metric
 * interval timer"; the periodic loop below is the production caller.
 */
export const emit: Effect.Effect<boolean> = Effect.suspend(() => {
  const current = snapshot()
  if (!advanced(current)) return Effect.succeed(false)
  lastLogged = current
  return Effect.as(Effect.logInfo(METRICS_LOG_MARKER, { counters: current }), true)
})

/**
 * Periodic metrics loop: sleeps `intervalMs`, emits one line if counters
 * advanced, repeats. Forked in the instance scope by the V1 coalescer;
 * `intervalMs` comes from the coalescing options (`METRIC_LOG_INTERVAL_MS`
 * in production). Trivial composition over {@link emit}.
 */
export const loop = (intervalMs: number): Effect.Effect<never> =>
  Effect.forever(Effect.sleep(intervalMs).pipe(Effect.andThen(emit)))
