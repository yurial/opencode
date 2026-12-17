import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { PrimeTime } from "@opencode/core/prime-time"
import type { PrimeTimeDay } from "@opencode/schema/model"
import { ModelPrimeTimeError } from "@opencode/core/session/runner/model"
import { withEnv } from "./fixture/env"

const ALL_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const

const prime = (start: string, end: string, days: ReadonlyArray<PrimeTimeDay>, timezone?: string) => ({
  primeTimeStart: start,
  primeTimeEnd: end,
  primeTimeDay: days,
  ...(timezone === undefined ? {} : { timezone }),
})

const utc = (hours: number, minutes = 0, seconds = 0) => new Date(Date.UTC(2026, 7, 24, hours, minutes, seconds))

// 2026-08-24 is a Monday.
const monday = utc

const run = <A>(effect: Effect.Effect<A, unknown, never>): A => Effect.runSync(effect)

afterEach(() => {
  PrimeTime.setEnforced(true)
})

describe("PrimeTime.active", () => {
  describe("with local-time bounds", () => {
    // Europe/Moscow is UTC+3 year-round (no DST), so local wall time = UTC + 3h.
    const local = (hours: number, minutes = 0, seconds = 0) => utc(hours - 3, minutes, seconds)

    test("blocks inside a same-day window", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            expect(PrimeTime.active(prime("09:00:00", "18:00:00", ["mon"]), local(12))).toBe(true)
          }),
        ),
      ))

    test("passes outside a same-day window", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            expect(PrimeTime.active(prime("09:00:00", "18:00:00", ["mon"]), local(20))).toBe(false)
          }),
        ),
      ))

    test("treats window edges as inclusive", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            expect(PrimeTime.active(prime("09:00:00", "18:00:00", ["mon"]), local(9))).toBe(true)
            expect(PrimeTime.active(prime("09:00:00", "18:00:00", ["mon"]), local(18))).toBe(true)
          }),
        ),
      ))

    test("blocks both sides of a cross-midnight window when both days are listed", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            const window = prime("22:00:00", "06:00:00", ["mon", "tue"])
            expect(PrimeTime.active(window, local(23))).toBe(true)
            // Tuesday 05:00 local is still inside the Monday-listed evening span's window.
            expect(PrimeTime.active(window, new Date(Date.UTC(2026, 7, 25, 2)))).toBe(true)
          }),
        ),
      ))

    test("passes before a cross-midnight window starts", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            expect(PrimeTime.active(prime("22:00:00", "06:00:00", ["mon"]), local(21))).toBe(false)
          }),
        ),
      ))

    test("passes when the current weekday is not configured", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            expect(PrimeTime.active(prime("09:00:00", "18:00:00", ["tue"]), local(12))).toBe(false)
          }),
        ),
      ))

    test("supports bounds without seconds", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            expect(PrimeTime.active(prime("09:00", "18:00", ["mon"]), local(12))).toBe(true)
          }),
        ),
      ))
  })

  describe("with explicit UTC offsets", () => {
    test("blocks inside a same-day Z window", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            expect(PrimeTime.active(prime("09:00:00Z", "18:00:00Z", ["mon"]), utc(12))).toBe(true)
          }),
        ),
      ))

    test("blocks a cross-midnight Z window on both sides but not at midday", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            const window = prime("22:00:00Z", "06:00:00Z", ["mon", "tue"])
            expect(PrimeTime.active(window, utc(23))).toBe(true)
            expect(PrimeTime.active(window, new Date(Date.UTC(2026, 7, 25, 2)))).toBe(true)
            expect(PrimeTime.active(window, utc(12))).toBe(false)
          }),
        ),
      ))

    test("honors positive ±HH:MM offsets", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            // 12:00+05:30–20:00+05:30 is 06:30Z–14:30Z.
            const window = prime("12:00:00+05:30", "20:00:00+05:30", ["mon"])
            expect(PrimeTime.active(window, utc(10))).toBe(true)
            expect(PrimeTime.active(window, utc(16))).toBe(false)
          }),
        ),
      ))

    test("honors compact ±HHmm offsets on both signs", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            // 09:00-0500–17:00-0500 is 14:00Z–22:00Z; 10:30+0530–18:30+0530 is 05:00Z–13:00Z.
            expect(PrimeTime.active(prime("09:00-0500", "17:00-0500", ["mon"]), utc(15))).toBe(true)
            expect(PrimeTime.active(prime("09:00-0500", "17:00-0500", ["mon"]), utc(12))).toBe(false)
            expect(PrimeTime.active(prime("10:30+0530", "18:30+0530", ["mon"]), utc(9))).toBe(true)
            expect(PrimeTime.active(prime("10:30+0530", "18:30+0530", ["mon"]), utc(14))).toBe(false)
          }),
        ),
      ))

    test("honors short ±HH offsets", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            // 12:00+07–20:00+07 is 05:00Z–13:00Z; -07 mirrors it across midnight UTC.
            expect(PrimeTime.active(prime("12:00+07", "20:00+07", ["mon"]), utc(10))).toBe(true)
            expect(PrimeTime.active(prime("12:00+07", "20:00+07", ["mon"]), utc(15))).toBe(false)
            expect(PrimeTime.active(prime("12:00-07", "20:00-07", ["mon"]), utc(22))).toBe(true)
          }),
        ),
      ))

    test("wraps cross-midnight windows declared in an explicit zone", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            // 22:00+05:30–06:00+05:30 is 16:30Z–00:30Z, which wraps on the UTC circle.
            const window = prime("22:00:00+05:30", "06:00:00+05:30", ["mon", "tue"])
            expect(PrimeTime.active(window, utc(23))).toBe(true)
            expect(PrimeTime.active(window, utc(0, 15))).toBe(true)
            expect(PrimeTime.active(window, utc(12))).toBe(false)
          }),
        ),
      ))

    test("normalizes bounds that rotate back across UTC midnight", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            // 00:00+03:00–12:00+03:00 is 21:00Z–09:00Z: the start wraps to the previous UTC day.
            const window = prime("00:00:00+03:00", "12:00:00+03:00", ["mon", "tue"])
            expect(PrimeTime.active(window, utc(22))).toBe(true)
            expect(PrimeTime.active(window, utc(8))).toBe(true)
            expect(PrimeTime.active(window, utc(10))).toBe(false)
            expect(PrimeTime.active(window, utc(15))).toBe(false)
          }),
        ),
      ))

    test("evaluates offset windows in the window's timezone regardless of the process timezone", () =>
      void run(
        withEnv({ TZ: "America/New_York" }, () =>
          Effect.sync(() => {
            // 12:00Z is 08:00 Monday in New York (UTC-4 in August).
            expect(PrimeTime.active(prime("09:00:00Z", "18:00:00Z", ["mon"]), utc(12))).toBe(true)
            expect(PrimeTime.active(prime("13:00:00Z", "20:00:00Z", ["mon"]), utc(12))).toBe(false)
          }),
        ),
      ))
  })

  describe("weekday in the window's timezone", () => {
    test("blocks when only the window-zone weekday is listed", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            // 2026-08-24 01:00 UTC: Monday 04:00 in Moscow (UTC+3), but Sunday
            // 20:00 in the UTC-05 window zone — inside 19:00–21:00 local to that zone.
            const now = new Date(Date.UTC(2026, 7, 24, 1))
            expect(PrimeTime.active(prime("19:00:00-05:00", "21:00:00-05:00", ["sun"]), now)).toBe(true)
          }),
        ),
      ))

    test("passes when the process-local weekday is listed but the window-zone weekday is not", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            const now = new Date(Date.UTC(2026, 7, 24, 1))
            expect(PrimeTime.active(prime("19:00:00-05:00", "21:00:00-05:00", ["mon"]), now)).toBe(false)
          }),
        ),
      ))

    test("evaluates a Z window's weekday in UTC regardless of the process timezone", () =>
      void run(
        withEnv({ TZ: "America/New_York" }, () =>
          Effect.sync(() => {
            // 2026-08-25 02:00Z is Tuesday in UTC, still Monday evening in New York.
            const now = new Date(Date.UTC(2026, 7, 25, 2))
            expect(PrimeTime.active(prime("01:00:00Z", "05:00:00Z", ["tue"]), now)).toBe(true)
            expect(PrimeTime.active(prime("01:00:00Z", "05:00:00Z", ["mon"]), now)).toBe(false)
          }),
        ),
      ))

    test("keeps the process-local weekday for suffix-less windows", () =>
      void run(
        withEnv({ TZ: "Europe/Moscow" }, () =>
          Effect.sync(() => {
            // Monday 04:00 local; the same instant is Sunday in UTC-05, but a
            // suffix-less window must keep the process-local weekday.
            const now = new Date(Date.UTC(2026, 7, 24, 1))
            expect(PrimeTime.active(prime("00:00:00", "23:59:59", ["mon"]), now)).toBe(true)
            expect(PrimeTime.active(prime("00:00:00", "23:59:59", ["sun"]), now)).toBe(false)
          }),
        ),
      ))
  })

  describe("with a window timezone", () => {
    test("interprets suffix-less bounds in a fixed-offset timezone", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            const window = prime("22:00:00", "23:00:00", ["mon"], "+05:00")
            // 22:30 in +05:00 is 17:30Z on the listed Monday.
            const now = new Date(Date.UTC(2026, 7, 24, 17, 30))
            expect(PrimeTime.active(window, now)).toBe(true)
            expect(PrimeTime.windowEnd(window, now)).toBe(Date.UTC(2026, 7, 24, 18, 0, 1))
          }),
        ),
      ))

    test("interprets suffix-less bounds in an IANA timezone", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            const window = prime("22:00:00", "23:00:00", ["mon"], "Asia/Novosibirsk")
            // 22:30 in Asia/Novosibirsk (+07:00) is 15:30Z on the listed Monday.
            const now = new Date(Date.UTC(2026, 7, 24, 15, 30))
            expect(PrimeTime.active(window, now)).toBe(true)
            expect(PrimeTime.windowEnd(window, now)).toBe(Date.UTC(2026, 7, 24, 16, 0, 1))
          }),
        ),
      ))

    test("derives the window-timezone weekday from the window timezone", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            const window = prime("22:00:00", "23:00:00", ["mon"], "+05:00")
            // 23:50Z on Monday is 04:50+05:00 Tuesday, so the listed Monday misses.
            expect(PrimeTime.active(window, new Date(Date.UTC(2026, 7, 24, 23, 50)))).toBe(false)
          }),
        ),
      ))

    test("explicit bound suffixes keep precedence over the window timezone", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            const window = prime("22:00:00Z", "23:00:00Z", ["mon"], "+05:00")
            // 22:30Z is 03:30+05:00 Tuesday: the window timezone must be ignored.
            const now = new Date(Date.UTC(2026, 7, 24, 22, 30))
            expect(PrimeTime.active(window, now)).toBe(true)
            expect(PrimeTime.windowEnd(window, now)).toBe(Date.UTC(2026, 7, 24, 23, 0, 1))
          }),
        ),
      ))
  })

  describe("with zone-inconsistent bounds", () => {
    test("treats mixed suffixes and differing offsets as an inactive window", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            // The config schema cannot reject these pairs portably, so the
            // predicate disables the window instead of misreading it.
            expect(PrimeTime.active(prime("09:30", "12:00:00Z", ALL_DAYS), monday(11))).toBe(false)
            expect(PrimeTime.active(prime("09:00+03:00", "18:00+05:00", ALL_DAYS), monday(12))).toBe(false)
          }),
        ),
      ))
  })

  describe("with malformed bounds", () => {
    test("treats garbage, out-of-range components, and bad offsets as an inactive window", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            const now = utc(12)
            for (const start of [
              "9am",
              "",
              "25:00:00",
              "09:60:00",
              "09:00:60",
              "09:00:00+9:30",
              "09:00:00Z+01:00",
              "09:00:00+05:99",
            ]) {
              expect(PrimeTime.active(prime(start, "18:00:00", ALL_DAYS), now)).toBe(false)
            }
            expect(PrimeTime.active(prime("09:00:00", "garbage", ALL_DAYS), now)).toBe(false)
          }),
        ),
      ))
  })

  describe("unconfigured windows", () => {
    test("never block", () =>
      void run(
        withEnv({ TZ: "UTC" }, () =>
          Effect.sync(() => {
            expect(PrimeTime.active({}, utc(12))).toBe(false)
            expect(PrimeTime.active({ primeTimeStart: "09:00:00", primeTimeEnd: "18:00:00" }, utc(12))).toBe(false)
            expect(PrimeTime.active(prime("09:00:00", "18:00:00", []), utc(12))).toBe(false)
          }),
        ),
      ))
  })
})

describe("PrimeTime enforcement toggle", () => {
  const window = prime("00:00:00Z", "23:59:59Z", ["mon"])
  // The listed Monday span covers the whole UTC day, so the window ends at the next midnight.
  const windowEnd = Date.UTC(2026, 7, 25)

  test("reports no active window while enforcement is disabled", () =>
    void run(
      Effect.sync(() => {
        expect(PrimeTime.active(window, monday(12))).toBe(true)
        PrimeTime.setEnforced(false)
        expect(PrimeTime.isEnforced()).toBe(false)
        expect(PrimeTime.active(window, monday(12))).toBe(false)
      }),
    ))

  test("re-enabling restores enforcement", () =>
    void run(
      Effect.sync(() => {
        PrimeTime.setEnforced(false)
        expect(PrimeTime.active(window, monday(12))).toBe(false)
        PrimeTime.setEnforced(true)
        expect(PrimeTime.isEnforced()).toBe(true)
        expect(PrimeTime.active(window, monday(12))).toBe(true)
      }),
    ))

  test("windowEnd reports no end while enforcement is disabled", () =>
    void run(
      Effect.sync(() => {
        expect(PrimeTime.windowEnd(window, monday(12))).toBe(windowEnd)
        PrimeTime.setEnforced(false)
        expect(PrimeTime.windowEnd(window, monday(12))).toBeUndefined()
        expect(PrimeTime.active(window, monday(12))).toBe(false)
      }),
    ))
})

describe("PrimeTime.windowEnd", () => {
  // The first instant at which the predicate no longer matches, verified
  // against the predicate itself: active just before the boundary, inactive at
  // and after it.
  const endsAt = (window: ReturnType<typeof prime>, now: Date) => {
    const end = PrimeTime.windowEnd(window, now)
    if (end === undefined) return undefined
    expect(PrimeTime.active(window, now)).toBe(true)
    expect(PrimeTime.active(window, new Date(end))).toBe(false)
    expect(PrimeTime.active(window, new Date(end - 1))).toBe(true)
    return end
  }

  test("returns undefined for an unconfigured or inactive window", () =>
    void run(
      withEnv({ TZ: "UTC" }, () =>
        Effect.sync(() => {
          expect(PrimeTime.windowEnd({}, utc(12))).toBeUndefined()
          expect(PrimeTime.windowEnd(prime("09:00:00", "18:00:00", []), utc(12))).toBeUndefined()
          expect(endsAt(prime("09:00:00Z", "18:00:00Z", ["mon"]), utc(20))).toBeUndefined()
          expect(endsAt(prime("09:00:00Z", "18:00:00Z", ["mon"]), utc(8))).toBeUndefined()
          expect(endsAt(prime("22:00:00Z", "06:00:00Z", ["mon"]), utc(12))).toBeUndefined()
        }),
      ),
    ))

  test("treats malformed and zone-inconsistent bounds as an inactive window", () =>
    void run(
      withEnv({ TZ: "UTC" }, () =>
        Effect.sync(() => {
          expect(endsAt(prime("09:30", "12:00:00Z", ALL_DAYS), utc(11))).toBeUndefined()
          expect(endsAt(prime("09:00+03:00", "18:00+05:00", ALL_DAYS), utc(12))).toBeUndefined()
          expect(endsAt(prime("garbage", "18:00:00", ALL_DAYS), utc(12))).toBeUndefined()
        }),
      ),
    ))

  test("ends a same-day window one second past the end bound", () =>
    void run(
      withEnv({ TZ: "UTC" }, () =>
        Effect.sync(() => {
          const window = prime("09:00:00Z", "18:00:00Z", ["mon"])
          expect(endsAt(window, utc(12))).toBe(Date.UTC(2026, 7, 24, 18, 0, 1))
          // The end bound itself still matches (inclusive); the first
          // non-matching millisecond instant is the next whole second.
          expect(endsAt(window, utc(17, 59, 59))).toBe(Date.UTC(2026, 7, 24, 18, 0, 1))
          expect(endsAt(window, utc(18, 0, 0))).toBe(Date.UTC(2026, 7, 24, 18, 0, 1))
        }),
      ),
    ))

  test("ends a cross-midnight window at the end bound on the following day", () =>
    void run(
      withEnv({ TZ: "UTC" }, () =>
        Effect.sync(() => {
          const window = prime("22:00:00Z", "06:00:00Z", ["mon", "tue"])
          // Monday evening span continues through Tuesday's listed morning half.
          expect(endsAt(window, utc(23))).toBe(Date.UTC(2026, 7, 25, 6, 0, 1))
          // Tuesday morning half ends the same day.
          expect(endsAt(window, new Date(Date.UTC(2026, 7, 25, 2)))).toBe(Date.UTC(2026, 7, 25, 6, 0, 1))
        }),
      ),
    ))

  test("drops an overnight span at midnight when the following weekday is not listed", () =>
    void run(
      withEnv({ TZ: "UTC" }, () =>
        Effect.sync(() => {
          expect(endsAt(prime("22:00:00Z", "06:00:00Z", ["mon"]), utc(23))).toBe(Date.UTC(2026, 7, 25, 0, 0, 0))
        }),
      ),
    ))

  test("honors explicit offsets different from the process timezone", () =>
    void run(
      withEnv({ TZ: "America/New_York" }, () =>
        Effect.sync(() => {
          // 12:00+05:30–20:00+05:30 is 06:30Z–14:30Z.
          expect(endsAt(prime("12:00:00+05:30", "20:00:00+05:30", ["mon"]), utc(10))).toBe(
            Date.UTC(2026, 7, 24, 14, 30, 1),
          )
        }),
      ),
    ))

  test("keeps the process-local wall clock for suffix-less windows", () =>
    void run(
      withEnv({ TZ: "Europe/Moscow" }, () =>
        Effect.sync(() => {
          // Europe/Moscow is UTC+3 year-round, so local 18:00:01 is 15:00:01Z.
          expect(endsAt(prime("09:00:00", "18:00:00", ["mon"]), utc(9))).toBe(Date.UTC(2026, 7, 24, 15, 0, 1))
        }),
      ),
    ))

  test("lands on the exact window end across a DST spring-forward", () =>
    void run(
      withEnv({ TZ: "America/New_York" }, () =>
        Effect.sync(() => {
          // 2026-03-08 is the US spring-forward day: 02:00 EST jumps to 03:00 EDT
          // (07:00Z), so local 04:00:01 is 08:00:01Z, not the stale-offset
          // 09:00:01Z a conversion via the offset at `now` would produce.
          const window = prime("01:00:00", "04:00:00", ["sun"])
          expect(endsAt(window, new Date(Date.UTC(2026, 2, 8, 6, 1)))).toBe(Date.UTC(2026, 2, 8, 8, 0, 1))
        }),
      ),
    ))

  test("steps across a DST fall-back when the wall-clock end repeats", () =>
    void run(
      withEnv({ TZ: "America/New_York" }, () =>
        Effect.sync(() => {
          // 2026-11-01 is the US fall-back day: 02:00 EDT repeats as 01:00 EST
          // (06:00Z). Local 01:00–02:00 stays active through the repeated hour
          // and only ends at 02:00:01 EST = 07:00:01Z.
          const window = prime("01:00:00", "02:00:00", ["sun"])
          expect(endsAt(window, new Date(Date.UTC(2026, 10, 1, 5, 30)))).toBe(Date.UTC(2026, 10, 1, 7, 0, 1))
        }),
      ),
    ))

  test("returns undefined for a window that never ends", () =>
    void run(
      withEnv({ TZ: "UTC" }, () =>
        Effect.sync(() => {
          // Every second of every day is inside the window.
          expect(endsAt(prime("00:00:00", "23:59:59", ALL_DAYS), utc(12))).toBeUndefined()
        }),
      ),
    ))

  test("continues a near-full-day span across listed days to the first gap", () =>
    void run(
      withEnv({ TZ: "UTC" }, () =>
        Effect.sync(() => {
          // 06:00Z–05:59:59Z covers 06:00Z through next-day 05:59:59Z. With Monday
          // and Tuesday listed the span chains: Mon 12:00Z ends Wed 00:00:00Z,
          // where the unlisted Wednesday drops it.
          const chained = prime("06:00:00Z", "05:59:59Z", ["mon", "tue"])
          expect(endsAt(chained, utc(12))).toBe(Date.UTC(2026, 7, 26, 0, 0, 0))
          // With only Monday listed the span stops at Tuesday midnight.
          const single = prime("06:00:00Z", "05:59:59Z", ["mon"])
          expect(endsAt(single, utc(12))).toBe(Date.UTC(2026, 7, 25, 0, 0, 0))
        }),
      ),
    ))
})

describe("ModelPrimeTimeError", () => {
  test("reports the opening time and a retry delay when it asked to wait", () =>
    void run(
      Effect.sync(() => {
        const opensAt = Date.now() + 60_000
        const error = new ModelPrimeTimeError({ providerID: "test" as never, modelID: "m" as never, opensAt })
        expect(error.message).toContain("opens again at")
        expect(error.retryAfterMs).toBeGreaterThan(0)
        expect(error.retryAfterMs).toBeLessThanOrEqual(60_000)
      }),
    ))

  test("stays terminal without an opening time", () =>
    void run(
      Effect.sync(() => {
        const error = new ModelPrimeTimeError({ providerID: "test" as never, modelID: "m" as never })
        expect(error.message).not.toContain("opens again at")
        expect(error.retryAfterMs).toBeUndefined()
        // A past opening time clamps the wait at zero instead of going negative.
        const overdue = new ModelPrimeTimeError({
          providerID: "test" as never,
          modelID: "m" as never,
          opensAt: Date.now() - 5_000,
        })
        expect(overdue.retryAfterMs).toBe(0)
      }),
    ))
})
