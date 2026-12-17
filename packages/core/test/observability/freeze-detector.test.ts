import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { TestConsole } from "effect/testing"
import { FreezeDetector } from "@opencode/core/observability/freeze-detector"
import { it } from "../lib/effect"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const reset = Effect.sync(() => FreezeDetector.reset())

/** String log entries mentioning the marker (one per freeze-detector log call). */
const linesWith = (marker: string) =>
  Effect.map(TestConsole.logLines, (lines) =>
    lines.filter((line): line is string => typeof line === "string" && line.includes(marker)),
  )

/** The attributes object logged together with the marker, or undefined when absent. */
const attrsOf = (marker: string) =>
  Effect.map(TestConsole.logLines, (lines) => {
    const index = lines.findIndex((line) => typeof line === "string" && line.includes(marker))
    const next = index >= 0 ? lines[index + 1] : undefined
    return isRecord(next) ? next : undefined
  })

/** The formatted log header (`... WARN (#n):`) directly preceding the marker entry. */
const levelHeaderOf = (marker: string) =>
  Effect.map(TestConsole.logLines, (lines) => {
    const index = lines.findIndex((line) => typeof line === "string" && line.includes(marker))
    const previous = index > 0 ? lines[index - 1] : undefined
    return typeof previous === "string" ? previous : ""
  })

describe("freeze-detector", () => {
  it.effect("the first tick initializes the baseline and does not log", () =>
    Effect.gen(function* () {
      yield* reset
      const changed = yield* FreezeDetector.tick(100_000)
      expect(changed).toBe(false)
      expect((yield* linesWith(FreezeDetector.FREEZE_LOG_MARKER)).length).toBe(0)
      expect((yield* linesWith(FreezeDetector.FREEZE_END_LOG_MARKER)).length).toBe(0)
    }))

  it.effect("healthy ticks do not log", () =>
    Effect.gen(function* () {
      yield* reset
      expect(yield* FreezeDetector.tick(1000)).toBe(false)
      expect(yield* FreezeDetector.tick(2000)).toBe(false)
      expect(yield* FreezeDetector.tick(3000)).toBe(false)
      expect((yield* linesWith(FreezeDetector.FREEZE_LOG_MARKER)).length).toBe(0)
      expect((yield* linesWith(FreezeDetector.FREEZE_END_LOG_MARKER)).length).toBe(0)
    }))

  it.effect("a lag beyond the threshold opens an episode with a WARN line and attributes", () =>
    Effect.gen(function* () {
      yield* reset
      expect(yield* FreezeDetector.tick(0)).toBe(false)
      expect(yield* FreezeDetector.tick(1000)).toBe(false)
      // scheduled at 1000 + 1000, ran at 5000 -> lag 3000 > 2000
      expect(yield* FreezeDetector.tick(5000)).toBe(true)

      const lines = yield* linesWith(FreezeDetector.FREEZE_LOG_MARKER)
      expect(lines.length).toBe(1)
      expect(yield* levelHeaderOf(FreezeDetector.FREEZE_LOG_MARKER)).toContain("WARN")
      const attrs = yield* attrsOf(FreezeDetector.FREEZE_LOG_MARKER)
      expect(attrs).toEqual({ lagMs: 3000, thresholdMs: 2000, intervalMs: 1000, freezeStartMs: 2000 })
      expect((yield* linesWith(FreezeDetector.FREEZE_END_LOG_MARKER)).length).toBe(0)
    }))

  it.effect("a continued freeze advances maxLag silently", () =>
    Effect.gen(function* () {
      yield* reset
      yield* FreezeDetector.tick(0)
      yield* FreezeDetector.tick(1000)
      expect(yield* FreezeDetector.tick(5000)).toBe(true)
      // scheduled at 5000 + 1000, ran at 10000 -> lag 4000, episode continues
      expect(yield* FreezeDetector.tick(10_000)).toBe(false)

      expect((yield* linesWith(FreezeDetector.FREEZE_LOG_MARKER)).length).toBe(1)
      expect((yield* linesWith(FreezeDetector.FREEZE_END_LOG_MARKER)).length).toBe(0)
    }))

  it.effect("a tick within the threshold ends the episode with an INFO line", () =>
    Effect.gen(function* () {
      yield* reset
      yield* FreezeDetector.tick(0)
      yield* FreezeDetector.tick(1000)
      yield* FreezeDetector.tick(5000)
      yield* FreezeDetector.tick(10_000)
      // scheduled at 10000 + 1000, ran at 11000 -> lag 0, episode ends
      expect(yield* FreezeDetector.tick(11_000)).toBe(true)

      expect((yield* linesWith(FreezeDetector.FREEZE_END_LOG_MARKER)).length).toBe(1)
      expect(yield* levelHeaderOf(FreezeDetector.FREEZE_END_LOG_MARKER)).toContain("INFO")
      const attrs = yield* attrsOf(FreezeDetector.FREEZE_END_LOG_MARKER)
      expect(attrs).toEqual({ durationMs: 9000, maxLagMs: 4000 })
    }))

  it.effect("reset returns the machine to its initial state", () =>
    Effect.gen(function* () {
      yield* reset
      yield* FreezeDetector.tick(0)
      yield* FreezeDetector.tick(1000)
      yield* FreezeDetector.tick(5000)
      yield* reset
      // logLines accumulates for the whole test, so compare against the
      // post-reset baseline instead of absolute counts
      const warnBefore = yield* linesWith(FreezeDetector.FREEZE_LOG_MARKER)
      const endBefore = yield* linesWith(FreezeDetector.FREEZE_END_LOG_MARKER)
      // after reset the next tick is a first tick again: baseline, no log
      expect(yield* FreezeDetector.tick(999_999)).toBe(false)
      expect(yield* FreezeDetector.tick(1_000_999)).toBe(false)
      expect((yield* linesWith(FreezeDetector.FREEZE_LOG_MARKER)).length).toBe(warnBefore.length)
      expect((yield* linesWith(FreezeDetector.FREEZE_END_LOG_MARKER)).length).toBe(endBefore.length)
    }))
})
