export * as PrimeTime from "./prime-time.js"

import { type PrimeTimeDay, parsePrimeTimeBound } from "@opencode/schema/model"

/** The window configuration a model carries; active only when all three parts are present. */
export interface Window {
  readonly primeTimeStart?: string | undefined
  readonly primeTimeEnd?: string | undefined
  readonly primeTimeDay?: ReadonlyArray<PrimeTimeDay> | undefined
  readonly timezone?: string | undefined
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const

const SECONDS_PER_DAY = 86_400

/**
 * Process-wide prime-time enforcement state. The experimental `prime-time/switch` endpoint and test setup flip it to
 * run sessions through windows without editing configuration: while enforcement is off, `active` reports no window and
 * `windowEnd` reports no end, regardless of the configured bounds.
 */
let enforced = true

/**
 * Enables or disables prime-time enforcement for the whole process. The last call wins and persists until the next
 * call; configured windows stay intact and take effect again after re-enabling.
 */
export const setEnforced = (value: boolean): void => {
  enforced = value
}

/** Reports whether prime-time enforcement is currently enabled process-wide. */
export const isEnforced = (): boolean => enforced

/**
 * Whether `now` falls inside the configured prime-time window, evaluated on the window's own clock. The window is
 * active only when `primeTimeStart`, `primeTimeEnd` and a non-empty `primeTimeDay` are all present; otherwise the model
 * is never blocked. Bounds are ISO 8601 times of day with an optional shared zone suffix; malformed values and
 * zone-inconsistent pairs read as "no window", matching what the config schema rejects at load time. The window's
 * weekday and wall-clock seconds of `now` use the bounds' explicit offset when they carry one, else the window's
 * `timezone`, else the process clock. Both ends are inclusive; a span crossing midnight needs both sides listed in
 * `primeTimeDay`.
 */
export const active = (window: Window, now: Date = new Date()): boolean => {
  if (!enforced) return false
  const start = window.primeTimeStart
  const end = window.primeTimeEnd
  const days = window.primeTimeDay
  if (start === undefined || end === undefined || days === undefined || days.length === 0) return false

  const from = parsePrimeTimeBound(start)
  const to = parsePrimeTimeBound(end)
  if (from === null || to === null || from.offsetMinutes !== to.offsetMinutes) return false

  const { weekday, secondsOfDay } = clock(resolvedZone(window, from), now)
  if (!days.includes(WEEKDAYS[weekday])) return false

  return from.secondsOfDay <= to.secondsOfDay
    ? secondsOfDay >= from.secondsOfDay && secondsOfDay <= to.secondsOfDay
    : secondsOfDay >= from.secondsOfDay || secondsOfDay <= to.secondsOfDay
}

/**
 * The epoch millisecond instant of the configured window's end: the first instant at which `active` no longer matches.
 * `undefined` when the window is inactive, unconfigured, malformed, never ends (a span covering every second of listed
 * days), or enforcement is off — the same "window not active" outcome as `active`. The timezone follows the same
 * precedence as `active`. This is when a `primeTimeRetry` model's wait lands.
 */
export const windowEnd = (window: Window, now: Date = new Date()): number | undefined => {
  if (!enforced) return undefined
  const start = window.primeTimeStart
  const end = window.primeTimeEnd
  const days = window.primeTimeDay
  if (start === undefined || end === undefined || days === undefined || days.length === 0) return undefined
  const from = parsePrimeTimeBound(start)
  const to = parsePrimeTimeBound(end)
  if (from === null || to === null || from.offsetMinutes !== to.offsetMinutes) return undefined
  if (!active(window, now)) return undefined
  const zone = resolvedZone(window, from)

  // Epoch second at which the active span containing `instant` ends, computed on the window's clock with the same
  // offset rules as `active`. The end bound still matches (inclusive), so the first non-matching second is one past it.
  const spanEndSeconds = (instant: Date): number => {
    const offsetSeconds = zoneOffsetSeconds(zone, instant)
    const localSeconds = Math.floor(instant.getTime() / 1000) + offsetSeconds
    const localDay = Math.floor(localSeconds / SECONDS_PER_DAY)
    const localSecondsOfDay = localSeconds - localDay * SECONDS_PER_DAY
    // A same-day span, or the morning half of an overnight span, ends one second past the end bound on the current
    // local day.
    if (from.secondsOfDay <= to.secondsOfDay || localSecondsOfDay <= to.secondsOfDay)
      return localDay * SECONDS_PER_DAY + to.secondsOfDay + 1 - offsetSeconds
    // Evening half of an overnight span: it runs through midnight and only continues when the next local weekday is
    // listed; otherwise it ends at that midnight.
    const nextDay = localDay + 1
    return days.includes(WEEKDAYS[(nextDay + 4) % 7])
      ? nextDay * SECONDS_PER_DAY + to.secondsOfDay + 1 - offsetSeconds
      : nextDay * SECONDS_PER_DAY - offsetSeconds
  }

  // Verify the computed boundary against the predicate itself and step forward while it is still active: a window
  // covering (almost) the whole day continues into the next listed weekday's span, and a process-local window crossing
  // a DST transition shifts the boundary. Each step advances at least a full day and the weekday cycle repeats weekly,
  // so a window still active after eight steps never ends.
  //
  // When the target is already inactive it may still overshoot the true boundary: on a spring-forward day the
  // wall-clock end converts back to epoch with the offset at `now` (pre-transition), landing past the first
  // non-matching instant. Bisect between the last known-active instant and the target to the exact second at which the
  // predicate flips; for every non-DST case the target is adjacent to the active anchor, so the search degenerates to
  // returning the target unchanged.
  let anchor = Math.floor(now.getTime() / 1000)
  let target = spanEndSeconds(now)
  for (let index = 0; index < 8; index++) {
    if (!active(window, new Date(target * 1000))) {
      while (target - anchor > 1) {
        const mid = Math.floor((anchor + target) / 2)
        if (active(window, new Date(mid * 1000))) anchor = mid
        else target = mid
      }
      return target * 1000
    }
    anchor = target
    target = spanEndSeconds(new Date(target * 1000))
  }
  return undefined
}

/**
 * Effective window zone, in precedence order: the bounds' shared explicit offset when both carry a suffix, else the
 * window's `timezone`, else the process clock.
 */
type Zone =
  | { readonly kind: "fixed"; readonly offsetSeconds: number }
  | { readonly kind: "named"; readonly zone: string }
  | { readonly kind: "local" }

function resolvedZone(window: Window, from: NonNullable<ReturnType<typeof parsePrimeTimeBound>>): Zone {
  if (from.offsetMinutes !== null) return { kind: "fixed", offsetSeconds: from.offsetMinutes * 60 }
  if (window.timezone !== undefined) return { kind: "named", zone: window.timezone }
  return { kind: "local" }
}

/** Weekday (0 = Sunday) and seconds-of-day of `instant` on the wall clock of the resolved zone. */
function clock(zone: Zone, instant: Date): { weekday: number; secondsOfDay: number } {
  if (zone.kind === "fixed") {
    const shifted = Math.floor(instant.getTime() / 1000) + zone.offsetSeconds
    return {
      weekday: new Date(shifted * 1000).getUTCDay(),
      secondsOfDay: ((shifted % SECONDS_PER_DAY) + SECONDS_PER_DAY) % SECONDS_PER_DAY,
    }
  }
  if (zone.kind === "named") return wallClock(instant.getTime(), zone.zone)
  return {
    weekday: instant.getDay(),
    secondsOfDay:
      (((Math.floor(instant.getTime() / 1000) - instant.getTimezoneOffset() * 60) % SECONDS_PER_DAY) + SECONDS_PER_DAY) %
      SECONDS_PER_DAY,
  }
}

/** Offset of the resolved zone in seconds east of UTC at `instant`. */
function zoneOffsetSeconds(zone: Zone, instant: Date): number {
  if (zone.kind === "fixed") return zone.offsetSeconds
  if (zone.kind === "named") return offsetMinutes(instant.getTime(), zone.zone) * 60
  return -instant.getTimezoneOffset() * 60
}

const OFFSET_PATTERN = /^[+-](\d{2})(?::?([0-5]\d))?$/u

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string): Intl.DateTimeFormat {
  let instance = formatters.get(timeZone)
  if (!instance) {
    instance = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
    formatters.set(timeZone, instance)
  }
  return instance
}

function fixedOffsetMinutes(value: string): number | undefined {
  const match = OFFSET_PATTERN.exec(value)
  if (match === null) return undefined
  const minutes = Number(match[1]) * 60 + Number(match[2] ?? "0")
  return value[0] === "-" ? -minutes : minutes
}

function wallClockParts(epochMs: number, timeZone: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const part of formatter(timeZone).formatToParts(new Date(epochMs))) result[part.type] = part.value
  return result
}

/** Offset of `timeZone` in minutes east of UTC at instant `epochMs`, resolving DST for IANA names. */
function offsetMinutes(epochMs: number, timeZone: string): number {
  const fixed = fixedOffsetMinutes(timeZone)
  if (fixed !== undefined) return fixed
  const parts = wallClockParts(epochMs, timeZone)
  const asUTC = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  )
  return Math.round((asUTC - epochMs) / 60000)
}

/** Wall-clock weekday (0 = Sunday) and seconds-of-day of instant `epochMs` in `timeZone`. */
function wallClock(epochMs: number, timeZone: string): { weekday: number; secondsOfDay: number } {
  const parts = wallClockParts(epochMs, timeZone)
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday)
  return {
    weekday: weekday === -1 ? 0 : weekday,
    secondsOfDay: Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second),
  }
}
