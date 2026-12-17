export * as AutomationEtaPlugin from "./automation-eta.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"

const ETA_MINUTE_MS = 60_000
const ETA_HOUR_MS = 3_600_000
const ETA_SECOND_MS = 1_000

/**
 * The automation ETA annotator: appends one `eta <id>: <eta> (<absolute>)` line per result line that
 * carries a `next <instant>` fragment and names an automation, so every automation.* tool result —
 * list, create, pause, resume alike — also reads as how far ahead each automation's next run is.
 *
 * Contract:
 * - The data source is exclusively the result's text content: no automation service or storage is
 *   queried, so an annotation can only restate what the tool already reported.
 * - The annotation lines append after the tool's own text, in the order the fragments appear; nothing
 *   else in the result changes.
 * - Never fails the tool call: an internal failure appends nothing and leaves the result exactly as
 *   the tool produced it.
 */

/**
 * Renders the eta of one due instant against `now`: a remainder at or below zero renders `now`, a
 * remainder below one minute the seconds production, a remainder of one minute or more the
 * hour-minute production with unpadded hours and two-digit minutes.
 */
export const eta = (due: number, now: number): string => {
  const remainder = due - now
  if (remainder <= 0) return "now"
  if (remainder < ETA_MINUTE_MS) return `in ${Math.floor(remainder / ETA_SECOND_MS)}s`
  const hours = Math.floor(remainder / ETA_HOUR_MS)
  const minutes = Math.floor((remainder % ETA_HOUR_MS) / ETA_MINUTE_MS)
  return `in ${hours}h ${String(minutes).padStart(2, "0")}m`
}

/** Length of `YYYY-MM-DDTHH:MM:SS`, the second-precision head of an ISO 8601 UTC string. */
const ISO_SECOND_LENGTH = 19

/** Renders the due instant as the annotation's absolute time: ISO 8601 UTC, sub-second truncated. */
const absolute = (due: number) => `${new Date(due).toISOString().slice(0, ISO_SECOND_LENGTH)}Z`

/** The `next` fragment the annotator scans every output line for; the instant follows it. */
const NEXT_FRAGMENT = "next "

/** An automation id token (`aut_` over an ascending identifier). */
const AUTOMATION_ID_PATTERN = /aut_[A-Za-z0-9]+/

/**
 * The instant of a `next <instant>` fragment, anchored to the text right after the fragment: the ISO
 * 8601 form the tool prints, with a `Z` or a numeric offset. Anchoring keeps the rest of the line —
 * including an automation whose prompt text continues the line — out of the instant.
 */
const INSTANT_PATTERN = /^\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/u

const annotateLine = (line: string, now: number): string | undefined => {
  const at = line.indexOf(NEXT_FRAGMENT)
  if (at === -1) return
  const id = AUTOMATION_ID_PATTERN.exec(line)?.[0]
  const dueText = INSTANT_PATTERN.exec(line.slice(at + NEXT_FRAGMENT.length))?.[1]
  if (id === undefined || dueText === undefined) return
  const due = Date.parse(dueText)
  if (Number.isNaN(due)) return
  return `eta ${id}: ${eta(due, now)} (${absolute(due)})`
}

/** Appends one annotation line per annotatable output line, in text order. */
export const annotate = (text: string, now: number): string => {
  const lines = text.split("\n").flatMap((line) => {
    const annotation = annotateLine(line, now)
    return annotation === undefined ? [] : [annotation]
  })
  if (lines.length === 0) return text
  return `${text}\n${lines.join("\n")}`
}

export const Plugin = define({
  id: "opencode.automation-eta",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.tool.hook("execute.after", onExecuteAfter)
  })
})

/** The registered `tool.execute.after` handler: annotate completed automation tool results only. */
export const onExecuteAfter = (event: {
  readonly tool: string
  readonly status: string
  result?: { content?: string | ReadonlyArray<unknown> }
}): Effect.Effect<void> => {
  if (!event.tool.startsWith("automation") || event.status !== "completed") return Effect.void
  const content = event.result?.content
  if (typeof content !== "string") return Effect.void
  try {
    event.result = { ...event.result, content: annotate(content, Date.now()) }
  } catch {
    // An annotator failure appends nothing and leaves the result as the tool produced it.
  }
  return Effect.void
}
