export * as FreezeDetector from "./freeze-detector.js"

import { Effect } from "effect"

/**
 * In-process event loop freeze detector.
 *
 * A watchdog fiber ticks once per `FREEZE_TICK_INTERVAL_MS` on the same event
 * loop as the server. When the loop is frozen (long synchronous work, blocked
 * native calls, GC pauses lasting tens of seconds), the tick cannot run and a
 * timer fires late: `lag = now - (lastAt + intervalMs)` measures how much
 * later than scheduled the tick actually executed. A lag beyond
 * `FREEZE_LAG_THRESHOLD_MS` opens a freeze episode; a tick within the
 * threshold closes it. Episodes are written through Effect's logger — WARN on
 * onset with `lagMs`, `thresholdMs`, `intervalMs`, `freezeStartMs`; INFO on
 * end with `durationMs`, `maxLagMs`. Both lines embed their marker constants
 * so tests and log tooling can find them.
 *
 * The state machine is module-global (process-global); there is one detector
 * per process, so the watchdog is forked once, at server process start.
 * Detection is inherently post-hoc: a frozen loop cannot log during the
 * freeze, the onset line appears at the first tick that gets scheduled after
 * it.
 */

/** How often the watchdog tick is scheduled (ms). */
export const FREEZE_TICK_INTERVAL_MS = 1_000

/** Minimum lag (ms) beyond which a late tick opens a freeze episode. */
export const FREEZE_LAG_THRESHOLD_MS = 2_000

/**
 * Marker embedded in the freeze-onset WARN line so tests and log tooling can
 * find it. Must not be a prefix of `FREEZE_END_LOG_MARKER`: otherwise a grep
 * by the onset marker also matches end lines.
 */
export const FREEZE_LOG_MARKER = "event loop freeze started"

/** Marker embedded in the freeze-end INFO line so tests and log tooling can find it. */
export const FREEZE_END_LOG_MARKER = "event loop freeze ended"

/** Open freeze episode: when the lag first crossed the threshold and the worst lag seen since. */
interface Episode {
  freezeStartMs: number
  maxLagMs: number
}

let lastAt: number | undefined
let episode: Episode | undefined

/**
 * One watchdog step against synthetic or real wall-clock time.
 *
 * - `now` — current wall-clock milliseconds (`Date.now()`), supplied by the
 *   caller so tests drive the machine with synthetic values and never sleep.
 * - `intervalMs` — expected spacing between consecutive ticks; must be a
 *   positive integer. Defaults to `FREEZE_TICK_INTERVAL_MS`.
 * - `thresholdMs` — lag beyond which a tick opens (or continues) a freeze;
 *   must be a positive integer, typically larger than `intervalMs`. Defaults
 *   to `FREEZE_LAG_THRESHOLD_MS`.
 *
 * Returns whether this tick changed the episode state (true for onset and
 * end, false otherwise). The first call ever (or after {@link reset}) only
 * initializes the baseline — no log and false, so a fresh process never
 * reports a phantom freeze. During a sustained freeze every tick lags beyond
 * the threshold and only the first one logs; later ticks silently advance
 * `maxLagMs`. Returns false on that silent path. `lastAt` advances to `now`
 * on every call.
 */
export const tick = (
  now: number,
  intervalMs = FREEZE_TICK_INTERVAL_MS,
  thresholdMs = FREEZE_LAG_THRESHOLD_MS,
): Effect.Effect<boolean> =>
  Effect.suspend(() => {
    if (lastAt === undefined) {
      lastAt = now
      return Effect.succeed(false)
    }
    const lag = now - (lastAt + intervalMs)
    lastAt = now
    if (lag > thresholdMs) {
      if (episode === undefined) {
        const started: Episode = { freezeStartMs: now - lag, maxLagMs: lag }
        episode = started
        return Effect.as(
          Effect.logWarning(FREEZE_LOG_MARKER, {
            lagMs: lag,
            thresholdMs,
            intervalMs,
            freezeStartMs: started.freezeStartMs,
          }),
          true,
        )
      }
      episode.maxLagMs = Math.max(episode.maxLagMs, lag)
      return Effect.succeed(false)
    }
    if (episode === undefined) return Effect.succeed(false)
    const finished = episode
    episode = undefined
    return Effect.as(
      Effect.logInfo(FREEZE_END_LOG_MARKER, { durationMs: now - finished.freezeStartMs, maxLagMs: finished.maxLagMs }),
      true,
    )
  })

/**
 * Clears the process-global detector state (baseline and open episode). For
 * tests: each test starts from a fresh machine; a production process never
 * calls this.
 */
export const reset = (): void => {
  lastAt = undefined
  episode = undefined
}

/**
 * Watchdog loop: sleeps `intervalMs` (real clock), ticks with the real wall
 * clock, repeats forever. Forked at server process start, after the server
 * starts listening; the fiber lives for the process lifetime. `intervalMs`
 * and `thresholdMs` default to the module constants in production.
 */
export const loop = (intervalMs = FREEZE_TICK_INTERVAL_MS, thresholdMs = FREEZE_LAG_THRESHOLD_MS): Effect.Effect<never> =>
  Effect.forever(Effect.flatMap(Effect.sleep(intervalMs), () => tick(Date.now(), intervalMs, thresholdMs)))
