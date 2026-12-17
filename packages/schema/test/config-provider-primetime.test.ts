import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { ConfigProvider } from "../src/config/provider.js"

const decodeModel = Schema.decodeUnknownSync(ConfigProvider.Info)

const models = (model: Record<string, unknown>) => decodeModel({ models: { m1: model } }).models?.m1

describe("ConfigProvider prime-time model fields", () => {
  test("accepts valid bound formats with and without zone suffixes", () => {
    for (const start of [
      "09:00",
      "09:00:00",
      "23:59:59",
      "00:00",
      "09:00Z",
      "09:00:00Z",
      "09:00+05:30",
      "09:00+0530",
      "09:00+05",
      "23:59:59-09:30",
      "23:59-0930",
      "00:00+14",
    ]) {
      expect(models({ primeTimeStart: start })?.primeTimeStart).toBe(start)
    }
  })

  test("rejects malformed bounds as config load errors", () => {
    for (const start of [
      "9am",
      "",
      "25:00:00",
      "09:60:00",
      "09:00:60",
      "9:00",
      "09:0",
      "0900",
      "09:00:00+9:30",
      "09:00:00Z+01:00",
      "09:00:00+05:99",
      "09:00:00+059",
      "09:00:00+5",
    ]) {
      expect(() => models({ primeTimeStart: start })).toThrow()
    }
    expect(() => models({ primeTimeEnd: "garbage" })).toThrow()
  })

  test("accepts a boolean primeTimeRetry flag and defaults to absent", () => {
    expect(models({ primeTimeRetry: true })?.primeTimeRetry).toBe(true)
    expect(models({ primeTimeRetry: false })?.primeTimeRetry).toBe(false)
    expect(models({})?.primeTimeRetry).toBeUndefined()
    expect(() => models({ primeTimeRetry: "yes" })).toThrow()
  })

  test("accepts weekday lists and rejects unknown weekday names", () => {
    expect(models({ primeTimeDay: ["mon", "tue"] })?.primeTimeDay).toEqual(["mon", "tue"])
    expect(models({ primeTimeDay: [] })?.primeTimeDay).toEqual([])
    expect(() => models({ primeTimeDay: ["monday"] })).toThrow()
    expect(() => models({ primeTimeDay: "mon" })).toThrow()
  })

  test("enforces the bound format through the provider Info schema", () => {
    expect(() => decodeModel({ models: { m1: { primeTimeStart: "9am", primeTimeEnd: "18:00" } } })).toThrow()
    expect(decodeModel({ models: { m1: { primeTimeStart: "09:00Z", primeTimeEnd: "18:00Z" } } }).models?.m1)
      .toMatchObject({ primeTimeStart: "09:00Z", primeTimeEnd: "18:00Z" })
  })

  test("leaves zone-inconsistent pairs to the runtime window predicate", () => {
    // A struct-level cross-field check is not portable to the generated clients, so an inconsistent pair decodes and
    // the window predicate reads it as "no window" instead.
    expect(models({ primeTimeStart: "09:00", primeTimeEnd: "18:00:00Z" })).toMatchObject({
      primeTimeStart: "09:00",
      primeTimeEnd: "18:00:00Z",
    })
  })
})

describe("ConfigProvider timezone setting", () => {
  test("accepts IANA names and explicit offsets, including out-of-range but two-digit hour offsets", () => {
    const decodeSettings = Schema.decodeUnknownSync(ConfigProvider.Settings)
    for (const timezone of ["Asia/Novosibirsk", "Europe/Moscow", "UTC", "+05:00", "-08:00", "+0530", "+03", "+25:00"])
      expect(decodeSettings({ timezone }).timezone).toBe(timezone)
  })

  test("rejects malformed zones", () => {
    const decodeSettings = Schema.decodeUnknownSync(ConfigProvider.Settings)
    for (const timezone of ["Mars/Olympus", "05:00", "+05:99", "+5"])
      expect(() => decodeSettings({ timezone })).toThrow()
  })
})
