import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { ConfigProvider } from "../src/config/provider.js"
import { Provider } from "../src/provider.js"

const decodeSettings = Schema.decodeUnknownSync(ConfigProvider.Settings)

describe("ConfigProvider retry settings", () => {
  test("accepts a retry budget from 0 up to the fork's ceiling", () => {
    for (const retries of [0, 1, 5, 1_000_000]) expect(decodeSettings({ retries }).retries).toBe(retries)
  })

  test("rejects an invalid retry budget at config load", () => {
    for (const retries of [-1, 1_000_001, 2.5, "5", true]) expect(() => decodeSettings({ retries })).toThrow()
  })

  test("leaves the retry budget unset when not configured", () => {
    expect(decodeSettings({}).retries).toBeUndefined()
    expect(decodeSettings({ apiKey: "secret" }).retries).toBeUndefined()
  })

  test("accepts a delay cap of 0 and above", () => {
    for (const maxRetryDelaySec of [0, 1, 300, 3_600]) expect(decodeSettings({ maxRetryDelaySec }).maxRetryDelaySec)
      .toBe(maxRetryDelaySec)
  })

  test("rejects an invalid delay cap at config load", () => {
    for (const maxRetryDelaySec of [-5, 0.5, "300", null]) expect(() => decodeSettings({ maxRetryDelaySec })).toThrow()
  })

  test("leaves the delay cap unset when not configured", () => {
    expect(decodeSettings({}).maxRetryDelaySec).toBeUndefined()
  })

  test("keeps both fields out of the provider options sent to provider packages", () => {
    // Named settings fields are OpenCode's own; the rest record is what the provider package reads.
    expect(Object.hasOwn(Provider.Settings.schema.fields, "retries")).toBe(true)
    expect(Object.hasOwn(Provider.Settings.schema.fields, "maxRetryDelaySec")).toBe(true)
  })
})
