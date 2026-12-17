import type { AutomationInfo } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"

/**
 * The schedules sidebar block: renders the current Session's automations with a live eta per entry.
 * Data flows only through the SDK client against the experimental automation list endpoint of the
 * creating Session; there is no automation accessor in the plugin data store.
 *
 * - Refetched on mount, on a change of the current session, when a new automation tool part appears
 *   in the session, and every {@link REFRESH_INTERVAL_MS}. A failed fetch keeps the entries of the
 *   last successful response, and nothing renders before the first success.
 * - A per-second tick re-renders the eta text of the rendered lines from the clock in place —
 *   display-only, with no request and no remount.
 */

const REFRESH_INTERVAL_MS = 30_000
const ETA_TICK_MS = 1_000
/** Length bound of an entry line's display text. */
const NAME_MAX = 60
/** Marker after the id of an entry whose automation carries a gate command. */
const GATE_MARKER = "*"

const ELLIPSIS = "…"

const ETA_MINUTE_MS = 60_000
const ETA_HOUR_MS = 3_600_000
const ETA_SECOND_MS = 1_000
const ISO_SECOND_LENGTH = 19

/** Renders how far ahead a due instant is: `now`, seconds below a minute, else hours and minutes. */
function eta(due: number, now: number): string {
  const remainder = due - now
  if (remainder <= 0) return "now"
  if (remainder < ETA_MINUTE_MS) return `in ${Math.floor(remainder / ETA_SECOND_MS)}s`
  const hours = Math.floor(remainder / ETA_HOUR_MS)
  const minutes = Math.floor((remainder % ETA_HOUR_MS) / ETA_MINUTE_MS)
  return `in ${hours}h ${String(minutes).padStart(2, "0")}m`
}

/** Renders an instant as ISO 8601 UTC at second precision, the sub-second part truncated. */
function absolute(due: number): string {
  return `${new Date(due).toISOString().slice(0, ISO_SECOND_LENGTH)}Z`
}

/** Renders the trigger of an entry: the cron string, the absolute time, the interval, or the event. */
function specForm(trigger: AutomationInfo["trigger"]): string {
  switch (trigger.type) {
    case "at":
      return absolute(Date.parse(trigger.at))
    case "every":
      return `every ${trigger.every}`
    case "cron":
      return trigger.cron
    case "event":
      return `on ${trigger.server} ${trigger.event}`
  }
}

/** One rendered line: whitespace runs collapse, then the text truncates to the bound with an ellipsis. */
function shorten(text: string): string {
  const collapsed = text.replace(/\s+/g, " ")
  return collapsed.length <= NAME_MAX ? collapsed : collapsed.slice(0, NAME_MAX) + ELLIPSIS
}

type Entry = {
  readonly id: string
  readonly gated: boolean
  readonly name: string
  readonly spec: string
  readonly due?: number
}

/** Finished automations never fire again, and event watches have no due time to count down. */
const entry = (info: AutomationInfo): Entry => ({
  id: info.id,
  gated: info.gate !== undefined,
  name: info.name,
  spec: specForm(info.trigger),
  ...(info.status !== "done" && info.nextDueAt !== undefined ? { due: info.nextDueAt } : {}),
})

export function SidebarAutomation(props: {
  context: Plugin.Context
  sessionID: string
  /** Test injection points; the built-in registration passes none, so nothing here comes from config. */
  etaClock?: () => number
  refreshIntervalMs?: number
  tickIntervalMs?: number
}) {
  const etaClock = () => (props.etaClock === undefined ? Date.now() : props.etaClock())
  const refreshMs = props.refreshIntervalMs ?? REFRESH_INTERVAL_MS
  const tickMs = props.tickIntervalMs ?? ETA_TICK_MS
  const [entries, setEntries] = createSignal<Entry[]>()
  const [tick, setTick] = createSignal(0)

  // Every failure keeps the entries of the last successful response, and a response that resolves
  // after the current session changed answers the previous session and is dropped.
  const refetch = (sessionID: string) => {
    props.context.client.experimental.automation
      .list({ sessionID })
      .then((infos) => {
        if (props.sessionID !== sessionID) return
        setEntries(infos.filter((info) => info.status !== "done").map(entry))
      })
      .catch(() => {})
  }

  // Mount, a change of the current session, and a newly observed automation tool part in the session
  // refetch; a shrinking or unchanged tool-part count is no trigger.
  const parts = createMemo(
    () =>
      props.context.data.session
        .message.list(props.sessionID)
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .filter((part) => part.type === "tool" && part.name.startsWith("automation")).length,
  )
  let seen: { session: string; parts: number } | undefined
  createEffect(() => {
    const sessionID = props.sessionID
    const count = parts()
    const previous = seen
    seen = { session: sessionID, parts: count }
    if (previous !== undefined && previous.session === sessionID && count <= previous.parts) return
    refetch(sessionID)
  })

  const refresh = setInterval(() => refetch(props.sessionID), refreshMs)
  const etaTick = setInterval(() => setTick((value) => value + 1), tickMs)
  onCleanup(() => {
    clearInterval(refresh)
    clearInterval(etaTick)
  })

  const line = (item: Entry) => {
    const marker = item.gated ? GATE_MARKER : ""
    if (item.due === undefined) return `${item.id}${marker} (${item.spec}): ${shorten(item.name)}`
    // The tick signal is read so a tick expiry re-renders only this text in place.
    tick()
    const now = etaClock()
    return `${eta(item.due, now)} (${absolute(item.due)}) ${item.id}${marker} (${item.spec}): ${shorten(item.name)}`
  }

  return (
    <Show when={(entries()?.length ?? 0) > 0}>
      <box>
        <text fg={props.context.theme.text.base}>
          <b>Schedules</b>
        </text>
        <For each={entries()}>{(item) => <text fg={props.context.theme.text.base}>{line(item)}</text>}</For>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode.sidebar.automation",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarAutomation context={context} sessionID={props.sessionID} />,
    })
  },
})
