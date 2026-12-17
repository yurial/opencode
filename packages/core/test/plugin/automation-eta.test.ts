import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { annotate, eta, onExecuteAfter } from "@opencode/core/plugin/automation-eta"

// Eta-clock instant: 2026-10-25T12:00:00Z.
const CLOCK = Date.parse("2026-10-25T12:00:00Z")

describe("automation ETA annotator", () => {
  test("annotates a list result with one line per automation in text order", () => {
    const text =
      `Now: 2026-10-25T12:00:00Z\n` +
      `aut_fix "fix": cron "*/30 * * * *" (UTC), active, next 2026-10-25T14:05:00Z, prompt ses_1: "check CI status"\n` +
      `aut_rel "digest": cron "0 0 * * *" (UTC), active, next 2026-10-26T00:00:00Z, prompt ses_1: "daily digest"`
    expect(annotate(text, CLOCK)).toBe(
      `${text}\n` +
        `eta aut_fix: in 2h 05m (2026-10-25T14:05:00Z)\n` +
        `eta aut_rel: in 12h 00m (2026-10-26T00:00:00Z)`,
    )
  })

  test("annotates create and pause results like list results", () => {
    const created = annotate(
      `Created: aut_fix "fix": at 2026-10-25T14:05:00Z (UTC), active, next 2026-10-25T14:05:00Z, prompt ses_1: "check CI", created by ses_1`,
      CLOCK,
    )
    expect(created).toEndWith("eta aut_fix: in 2h 05m (2026-10-25T14:05:00Z)")

    const paused = annotate(
      `Paused: aut_fix "fix": cron "*/30 * * * *" (UTC), paused, next 2026-10-25T14:05:00.000-04:00, prompt ses_1: "check CI", created by ses_1`,
      CLOCK,
    )
    // An instant with an offset annotates at the same UTC instant.
    expect(paused).toEndWith("eta aut_fix: in 6h 05m (2026-10-25T18:05:00Z)")
  })

  test("annotates a line from its first next fragment only", () => {
    // The prompt text carries a literal `next <instant>`: exactly one annotation, from the real fragment.
    const annotated = annotate(
      `aut_fix "fix": at 2026-10-25T14:05:00Z (UTC), active, next 2026-10-25T14:05:00Z, prompt ses_1: "ping next 2026-10-25T20:05:00Z folks"`,
      CLOCK,
    )
    expect(annotated.split("\n").filter((line) => line.startsWith("eta "))).toEqual([
      "eta aut_fix: in 2h 05m (2026-10-25T14:05:00Z)",
    ])
  })

  test("reads the id from the line's first automation id only", () => {
    const annotated = annotate(
      `aut_alpha "alpha": at 2026-10-26T00:00:00Z (UTC), active, next 2026-10-26T00:00:00Z, prompt ses_1: "see aut_beta"`,
      CLOCK,
    )
    expect(annotated).toContain("eta aut_alpha: in 12h 00m (2026-10-26T00:00:00Z)")
    expect(annotated).not.toContain("eta aut_beta")
  })

  test("leaves lines without an id, a fragment or a parseable instant alone", () => {
    const noId = "next 2026-10-26T00:00:00Z"
    expect(annotate(noId, CLOCK)).toBe(noId)

    const noFragment = `aut_fix "fix": every 1 hour (UTC), active, prompt ses_1: "ping"`
    expect(annotate(noFragment, CLOCK)).toBe(noFragment)

    const notInstant = `aut_fix "fix": at someday (UTC), active, next someday: hi`
    expect(annotate(notInstant, CLOCK)).toBe(notInstant)

    const invalidCalendar = `aut_bad "bad": at 2026-00-15T12:00:00Z (UTC), active, next 2026-00-15T12:00:00Z: hi`
    expect(annotate(invalidCalendar, CLOCK)).toBe(invalidCalendar)
  })
})

describe("automation ETA grammar", () => {
  const cases: Array<[number, string]> = [
    // Hour-minute production.
    [2 * 3_600_000 + 5 * 60_000, "in 2h 05m"],
    // Zero-hours form.
    [5 * 60_000 + 30_000, "in 0h 05m"],
    // Seconds production below one minute.
    [45_900, "in 45s"],
    // A remainder of exactly zero, and an overdue one.
    [0, "now"],
    [-10 * 60_000, "now"],
    // Hours without an upper bound across the day boundary.
    [50 * 3_600_000, "in 50h 00m"],
  ]

  for (const [remainder, rendering] of cases)
    test(`a remainder of ${remainder}ms renders ${rendering}`, () => {
      expect(eta(CLOCK + remainder, CLOCK)).toBe(rendering)
    })
})

describe("automation ETA plugin hook", () => {
  const event = (tool: string, content: string) => ({
    tool,
    codemode: true,
    sessionID: "ses_view_test",
    agent: "agent",
    messageID: "msg_view_test",
    id: "call_view_test",
    input: {},
    status: "completed",
    result: { content },
  })

  test("annotates completed automation tool results, anchored mid-bucket against the host clock", () => {
    // The due instant sits mid-bucket so host-clock jitter cannot flip the eta.
    const due = new Date(Date.now() + (2 * 3600 + 2 * 60 + 30) * 1000).toISOString()
    const annotated = event("automation_list", `aut_fix "fix": next ${due}`)
    Effect.runSync(onExecuteAfter(annotated))
    expect(annotated.result.content).toContain("eta aut_fix: in 2h 02m (")

    // Non-automation tools pass through unchanged.
    const untouched = event("bash", `aut_fix "fix": next ${due}`)
    Effect.runSync(onExecuteAfter(untouched))
    expect(untouched.result.content).toBe(`aut_fix "fix": next ${due}`)

    // A failed call is not annotated.
    const errored = { ...event("automation_list", `aut_fix "fix": next ${due}`), status: "error" }
    Effect.runSync(onExecuteAfter(errored))
    expect(errored.result.content).toBe(`aut_fix "fix": next ${due}`)
  })

  test("leaves array content alone", () => {
    const arrayed = {
      ...event("automation_list", "unused"),
      result: { content: [{ type: "text", text: "aut_fix next 2026-10-25T14:05:00Z" }] },
    }
    Effect.runSync(onExecuteAfter(arrayed))
    expect(arrayed.result.content).toEqual([{ type: "text", text: "aut_fix next 2026-10-25T14:05:00Z" }])
  })
})
