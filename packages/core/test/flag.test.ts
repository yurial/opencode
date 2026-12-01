import { describe, expect, test } from "bun:test"
import { EVENT_PART_COALESCE_MS_DEFAULT, eventPartCoalesceMs } from "@opencode-ai/core/flag/flag"

const withEnv = (value: string | undefined, body: () => void) => {
  const prev = process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
  if (value === undefined) delete process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
  else process.env["OPENCODE_EVENT_PART_COALESCE_MS"] = value
  try {
    body()
  } finally {
    if (prev === undefined) delete process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
    else process.env["OPENCODE_EVENT_PART_COALESCE_MS"] = prev
  }
}

describe("eventPartCoalesceMs", () => {
  test("environment override wins over the config value (R3.2)", () => {
    withEnv("40", () => expect(eventPartCoalesceMs(300)).toBe(40))
  })

  test("config value applies when the environment is unset (R3.1)", () => {
    withEnv(undefined, () => expect(eventPartCoalesceMs(300)).toBe(300))
  })

  test("the spec default applies when both channels are unset", () => {
    withEnv(undefined, () => expect(eventPartCoalesceMs(undefined)).toBe(EVENT_PART_COALESCE_MS_DEFAULT))
  })

  test("zero disables coalescing through either channel (R3.3)", () => {
    withEnv("0", () => expect(eventPartCoalesceMs(300)).toBe(0))
    withEnv(undefined, () => expect(eventPartCoalesceMs(0)).toBe(0))
  })

  test("invalid values fall through to the next channel", () => {
    withEnv("-5", () => expect(eventPartCoalesceMs(300)).toBe(300))
    withEnv("abc", () => expect(eventPartCoalesceMs(300)).toBe(300))
    withEnv("1.5", () => expect(eventPartCoalesceMs(undefined)).toBe(EVENT_PART_COALESCE_MS_DEFAULT))
    withEnv(undefined, () => expect(eventPartCoalesceMs(-1)).toBe(EVENT_PART_COALESCE_MS_DEFAULT))
  })
})
