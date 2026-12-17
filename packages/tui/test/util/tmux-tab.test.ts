import { describe, expect, test } from "bun:test"
import { tmuxTabSequence } from "../../src/util/tmux-tab"

describe("tmuxTabSequence", () => {
  test("wraps the name in the screen-legacy rename sequence", () => {
    expect(tmuxTabSequence("Fix parser")).toBe("\x1bkFix parser\x1b\\")
  })

  test("strips ANSI sequences from the title", () => {
    expect(tmuxTabSequence("\x1b[31mFix parser\x1b[0m")).toBe("\x1bkFix parser\x1b\\")
  })

  test("collapses line breaks and trims the name", () => {
    expect(tmuxTabSequence("  Fix\nparser  ")).toBe("\x1bkFix parser\x1b\\")
    expect(tmuxTabSequence("Fix\r\nparser")).toBe("\x1bkFix parser\x1b\\")
  })

  test("drops control characters that could terminate or forge the sequence", () => {
    // A forged ESC k ... ESC \ loses its ESC bytes (strip-ansi treats ESC k as
    // a sequence opener, the sanitizer drops the rest); the leftover "k" and
    // "\" are inert text inside the wrapper.
    expect(tmuxTabSequence("Fix\x1bkEvil\x1b\\parser")).toBe("\x1bkFixEvil\\parser\x1b\\")
    expect(tmuxTabSequence("Fix\u0000parser")).toBe("\x1bkFixparser\x1b\\")
    expect(tmuxTabSequence("Fix\u007Fparser")).toBe("\x1bkFixparser\x1b\\")
  })

  test("limits the name to 60 characters", () => {
    const long = "a".repeat(100)
    const sequence = tmuxTabSequence(long)
    expect(sequence).toBe(`\x1bk${"a".repeat(60)}\x1b\\`)
  })

  test("returns undefined for blank or missing titles", () => {
    expect(tmuxTabSequence(undefined)).toBeUndefined()
    expect(tmuxTabSequence("")).toBeUndefined()
    expect(tmuxTabSequence("   ")).toBeUndefined()
    expect(tmuxTabSequence("\x1b[31m\x1b[0m")).toBeUndefined()
  })
})
