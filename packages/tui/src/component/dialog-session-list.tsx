import { createMemo, createResource, createSignal, onMount, Show, type JSX } from "solid-js"
import path from "path"
import type { SessionInfo } from "@opencode/client"
import { Project } from "@opencode/schema/project"
import { TextAttributes, type RGBA } from "@opentui/core"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useRoute } from "../context/route"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { Locale } from "../util/locale"
import { useTheme } from "../context/theme"
import { useClient } from "../context/client"
import { useLocal } from "../context/local"
import { createDebouncedSignal } from "../util/signal"
import { useToast } from "../ui/toast"
import { useExit } from "../context/exit"
import { DialogSessionRename } from "./dialog-session-rename"
import { Spinner } from "./spinner"
import { errorMessage } from "../util/error"
import { useSessionTabs } from "../context/session-tabs"
import { useStorage } from "../context/storage"
import { useConfig, useNewDesigns } from "../config"
import { parseSessionID } from "@opencode/util/session-mention"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { projectName } from "../util/project"
import { useLocation } from "../context/location"

// Option values for the action entries shown above the session list when the
// dialog is opened by "/delete"; they are not real session IDs.
export const SESSION_LIST_NEW = "new"
export const SESSION_LIST_EXIT = "exit"

/**
 * Decides what a session selection means for the "/delete" flow.
 *
 * Contract:
 * - `deleteCurrent` is true when the dialog was opened by "/delete" without an
 *   argument: the current session is deleted only after the user picks a
 *   different session to switch to.
 * - Picking the current session counts as cancelling the deletion ("none"): it
 *   closes the dialog without deleting anything, matching the expectation that
 *   only switching to another session confirms the delete.
 * - The `SESSION_LIST_NEW` and `SESSION_LIST_EXIT` sentinels stand for the
 *   action entries above the list in the "/delete" dialog. With a current
 *   session they delete it first ("delete-then-home" / "delete-then-exit");
 *   without one they still work by purpose but skip the delete ("home" /
 *   "exit"), since there is nothing left to delete. They are special only in
 *   the "/delete" dialog.
 * - Without `deleteCurrent` (plain "/sessions") the selection always means
 *   plain navigation, sentinels included.
 * - Returns `{ action: "delete-then-navigate", sessionID, navigateTo }` when the
 *   current session must be deleted before switching, `{ action: "navigate",
 *   navigateTo }` for a plain switch, `{ action: "none" }` for a cancel.
 */
export function resolveSessionSwitch(input: { deleteCurrent?: boolean; current?: string; selected: string }) {
  if (input.deleteCurrent && input.current) {
    if (input.selected === SESSION_LIST_NEW) return { action: "delete-then-home", sessionID: input.current } as const
    if (input.selected === SESSION_LIST_EXIT) return { action: "delete-then-exit", sessionID: input.current } as const
    if (input.selected !== input.current)
      return { action: "delete-then-navigate", sessionID: input.current, navigateTo: input.selected } as const
  }
  // The current session may disappear while the dialog is open (e.g. it was
  // deleted elsewhere); the action entries must not degrade into navigating
  // to their sentinel value as if it were a session ID.
  if (input.deleteCurrent && input.selected === SESSION_LIST_NEW) return { action: "home" } as const
  if (input.deleteCurrent && input.selected === SESSION_LIST_EXIT) return { action: "exit" } as const
  if (input.selected === input.current) return { action: "none" } as const
  return { action: "navigate", navigateTo: input.selected } as const
}

/**
 * Renders the session switcher dialog.
 *
 * Props contract:
 * - `deleteCurrentOnSwitch` (optional, default false): opened by "/delete"
 *   without an argument. The first selection of a DIFFERENT session deletes the
 *   current session first, then navigates to the picked one; a failed delete
 *   shows an error toast and keeps the dialog open so the user can pick another
 *   session or cancel. Closing the dialog without a selection never deletes.
 *   In this mode two action entries are shown above the session list: "New"
 *   deletes the current session and navigates home (like the "new" command),
 *   "Delete and exit" deletes it and exits the app (like the "exit" command);
 *   both also keep the dialog open on a failed delete, without navigating or
 *   exiting. When the current session is already gone, they skip the delete
 *   and go home / exit directly. Neither entry exists in plain "/sessions".
 * - See `resolveSessionSwitch` for the exact decision table.
 */
export function DialogSessionList(props: { deleteCurrentOnSwitch?: boolean } = {}) {
  const dialog = useDialog()
  const route = useRoute()
  const data = useData()
  const theme = useTheme().surface("dialog")
  const client = useClient()
  const local = useLocal()
  const sessionTabs = useSessionTabs()
  const config = useConfig().data
  const newDesigns = useNewDesigns()
  const toast = useToast()
  const activeLocation = useLocation()
  const [filter, setFilter] = createSignal("")
  const shortcuts = Keymap.useShortcuts()
  const [search, setSearch] = createDebouncedSignal("", 150)
  const [toDelete, setToDelete] = createSignal<string>()
  // In-flight guard for the "delete current session" request: a second submit
  // while the remove is running is ignored instead of hitting the server again.
  let deleting = false
  const exit = useExit()
  const [prefs, updatePrefs] = useStorage().store("session-list", {
    initial: { allProjects: config.tabs?.scope !== "cwd" },
  })
  const allProjects = () => prefs.allProjects
  const pickerLocation = () =>
    (route.data.type === "session" ? data.session.get(route.data.sessionID)?.location : undefined) ??
    activeLocation.ref ??
    data.location.default()

  const [searchResults, { mutate: setSearchResults }] = createResource(
    () => ({
      query: search().trim(),
      allProjects: allProjects(),
      location: pickerLocation(),
    }),
    async ({ query, allProjects, location }) => {
      try {
        if (!data.location.info(location)) await data.location.sync(location)
        const current = data.location.info(location)
        if (!current) throw new Error("Location unavailable")
        const exactID = parseSessionID(query)
        const [listed, exact] = await Promise.all([
          client.api.session.list({
            ...(allProjects
              ? {}
              : current.project.id === Project.ID.global
                ? { directory: current.directory }
                : {
                    project: current.project.id,
                    subpath: path.relative(current.project.directory, current.directory).replaceAll("\\", "/"),
                  }),
            ...(query ? { search: query } : {}),
            limit: 50,
            order: "desc",
            parentID: null,
            archived: false,
          }),
          exactID
            ? client.api.session
                .get({ sessionID: exactID })
                .then((session) => (session.id === exactID ? session : undefined))
                .catch(() => undefined)
            : Promise.resolve(undefined),
        ])
        const sessions = exact ? [exact, ...listed.data.filter((session) => session.id !== exact.id)] : listed.data
        return { query, allProjects, sessions, error: undefined }
      } catch (error) {
        // A transient transport failure must degrade search, not crash the TUI
        // through the root ErrorBoundary when the errored resource is read.
        return { query, allProjects, sessions: [] as SessionInfo[], error }
      }
    },
  )

  const currentSessionID = createMemo(() => (route.data.type === "session" ? route.data.sessionID : undefined))
  const localSessions = createMemo(() => {
    const raw = filter().trim()
    const query = raw.toLowerCase()
    const exactID = parseSessionID(raw)
    if (exactID) {
      const exact = data.session.get(exactID)
      if (exact) return [exact]
    }
    const current = data.location.info(pickerLocation())
    const sessions = data.session
      .list()
      .filter(
        (session) =>
          session.time.archived === undefined &&
          (allProjects() ||
            (session.projectID === current?.project.id && session.location.directory === current.directory)),
      )
    if (!query) return sessions
    return sessions.filter((session) => !session.parentID && matches(session, query))
  })
  const sessions = createMemo(() => {
    const query = filter().trim()
    const local = localSessions()
    if (query !== search().trim()) return searchResults.latest?.sessions ?? local
    if (searchResults.loading) return searchResults.latest?.sessions ?? []
    const result = searchResults()
    if (result?.query !== query || result.allProjects !== allProjects() || result.error) return local
    return result.sessions
  })
  const searchState = createMemo(() => {
    const query = filter().trim()
    if (query !== search().trim() || searchResults.loading)
      return { message: query ? "Searching sessions…" : "Loading sessions…", error: false }
    const result = searchResults()
    if (result?.query === query && result.error)
      return {
        message: query ? "Could not search sessions. Change the search to try again." : "Could not load sessions.",
        error: true,
      }
    return { message: query ? "No sessions found" : "No sessions available", error: false }
  })

  const quickSwitchHint = createMemo(() => {
    if (sessionTabs.enabled()) return
    const first = shortcuts.get("session.quick_switch.1")
    const last = shortcuts.get("session.quick_switch.9")
    if (!first || !last) return
    return quickSwitchRange(first, last)
  })
  const quickSwitchFooterHints = createMemo(() => {
    const hint = quickSwitchHint()
    return hint && local.session.slots().length > 0 ? [{ title: "switch", label: hint }] : []
  })
  const currentProjectName = createMemo(() => {
    const current = data.location.info(pickerLocation())
    if (!current) return ""
    const project = data.project.get(current.project.id)
    return projectName(project) ?? ""
  })

  const sessionMap = createMemo(() => {
    const query = filter().trim()
    const exactID = parseSessionID(query)
    const result = new Map(
      sessions()
        .filter((session) => !session.parentID || session.id === exactID)
        .map((session) => [session.id, session]),
    )
    if (sessionTabs.enabled()) return result

    // Pins are global, even when the current directory or page excludes them.
    const search = query.toLowerCase()
    for (const id of local.session.pinned()) {
      if (result.has(id)) continue
      const session = data.session.get(id)
      if (!session || session.parentID || session.time.archived !== undefined) continue
      if (search && !matches(session, search)) continue
      result.set(id, session)
    }
    return result
  })

  const options = createMemo(() => {
    const today = new Date().toDateString()
    const pinned = sessionTabs.enabled() ? [] : local.session.pinned().flatMap((id) => sessionMap().get(id) ?? [])
    const pinnedSet = new Set(pinned.map((session) => session.id))
    const slotByID = new Map(local.session.slots().map((sessionID, index) => [sessionID, index + 1]))

    const option = (session: SessionInfo, category: string) => {
      const directory = session.location.directory
      const project = data.project.get(session.projectID)
      const root = session.subpath ? path.resolve(directory, ...session.subpath.split("/").map(() => "..")) : directory
      const relative = path.relative(project?.canonical ?? root, root)
      const footer =
        relative.startsWith("..") || path.isAbsolute(relative)
          ? Locale.truncate(path.basename(relative), 25)
          : undefined
      const slot = sessionTabs.enabled() ? undefined : slotByID.get(session.id)
      const deleting = toDelete() === session.id
      const attention = sessionTabs.status(session.id).attention
      return {
        title: deleting
          ? `Press ${shortcuts.get("session.delete")} again to confirm`
          : withTimestampedFallback(session),
        value: session.id,
        category,
        footer,
        bg: deleting ? theme.background.action.destructive.focused : undefined,
        fg: deleting ? theme.text.action.destructive.focused : undefined,
        gutter: sessionStatusGutter(
          theme,
          attention,
          !attention &&
            (data.session.status(session.id) === "running" ||
              data.session.family(session.id).some((id) => data.session.status(id) === "running")),
          slot === undefined ? undefined : () => <text fg={theme.hue.accent[200]}>{slot}</text>,
        ),
      }
    }

    const remaining = Array.from(sessionMap().values())
      .filter((session) => !pinnedSet.has(session.id))
      .map((session) => {
        const date = new Date(session.time.updated).toDateString()
        return option(session, date === today ? "Today" : date)
      })

    // Only the "/delete" dialog offers these actions; plain "/sessions" lists
    // sessions only. The values are not real session IDs. On a session route
    // they appear only once the list has settled, so the initial selection can
    // land on the current session row (the "/delete" cancel position) instead
    // of locking onto "New" while the list is still loading; on home there is
    // no current session, so they show immediately and "New" is the safe
    // degraded default.
    const deleteActions =
      props.deleteCurrentOnSwitch && (currentSessionID() === undefined || !searchResults.loading)
        ? [
            { title: "New", value: SESSION_LIST_NEW, category: "Actions" },
            { title: "Delete and exit", value: SESSION_LIST_EXIT, category: "Actions" },
          ]
        : []

    return [...deleteActions, ...pinned.map((session) => option(session, "Pinned")), ...remaining]
  })

  onMount(() => dialog.setSize("large"))

  return (
    <DialogSelect
      title="Sessions"
      titleView={
        <box flexDirection="row">
          <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
            Sessions
          </text>
          <Show when={!allProjects() && currentProjectName()}>
            <text fg={theme.text.muted}> for {currentProjectName()}</text>
          </Show>
        </box>
      }
      searchInTitle
      titlePlaceholder={
        !allProjects() && currentProjectName() ? `Search sessions in ${currentProjectName()}` : "Search sessions"
      }
      options={options()}
      skipFilter={true}
      current={currentSessionID()}
      // In "/delete" mode the cursor opens on the current session row so an
      // immediate Enter is the documented cancel, not an accidental delete.
      focusCurrent={props.deleteCurrentOnSwitch ? true : false}
      preserveSelection
      onFilter={(query) => {
        setFilter(query)
        setSearch(query)
      }}
      bindings={[
        {
          bind: "ctrl+a",
          title: allProjects() ? "Show current directory sessions" : "Show all project sessions",
          group: "Dialog",
          run: () => {
            void updatePrefs((draft) => {
              draft.allProjects = !draft.allProjects
            }).catch(() => {})
          },
        },
      ]}
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={searchState().error ? theme.text.feedback.error.base : theme.text.muted}>
            {searchState().message}
          </text>
        </box>
      }
      noMatchView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={searchState().error ? theme.text.feedback.error.base : theme.text.muted}>
            {searchState().message}
          </text>
        </box>
      }
      onMove={() => setToDelete(undefined)}
      onSelect={async (option) => {
        // In "/delete" mode the current session is deleted only when the user
        // confirms by switching to a different session or by picking "New" /
        // "Delete and exit"; picking the current session is a cancel. Race with
        // the automatic navigation on "session.deleted" is safe in every
        // ordering: if the event lands first it navigates home (then we
        // navigate to the picked session or home again), if it lands after our
        // navigation the route no longer matches the deleted session and the
        // handler is a no-op; "delete-then-exit" tears the app down either way.
        const plan = resolveSessionSwitch({
          deleteCurrent: props.deleteCurrentOnSwitch,
          current: currentSessionID(),
          selected: option.value,
        })
        if (plan.action === "none") {
          dialog.clear()
          return
        }
        if (plan.action === "navigate") {
          const selected = sessionMap().get(option.value)
          if (selected) activeLocation.set(selected.location)
          route.navigate({ type: "session", sessionID: plan.navigateTo })
          dialog.clear()
          return
        }
        if (plan.action === "home") {
          // "New" with no current session left to delete.
          route.navigate({ type: "home" })
          dialog.clear()
          return
        }
        if (plan.action === "exit") {
          // "Delete and exit" with no current session left to delete.
          exit()
          return
        }
        // A double-pressed Enter must not fire a second remove while the first
        // is in flight; the flag resets on failure so a retry stays possible.
        if (deleting) return
        deleting = true
        try {
          await client.api.session.remove({ sessionID: plan.sessionID })
        } catch (error) {
          toast.show({
            title: "Failed to delete session",
            message: errorMessage(error),
            variant: "error",
          })
          // Keep the dialog open: the current session still exists, the user
          // can pick a different action or cancel.
          return
        } finally {
          deleting = false
        }
        if (plan.action === "delete-then-exit") {
          // Same exit path as the "exit" command.
          exit()
          return
        }
        if (plan.action === "delete-then-home") {
          // Same destination as the "new" command.
          route.navigate({ type: "home" })
          dialog.clear()
          return
        }
        const selected = sessionMap().get(plan.navigateTo)
        if (selected) activeLocation.set(selected.location)
        route.navigate({ type: "session", sessionID: plan.navigateTo })
        dialog.clear()
      }}
      actions={[
        {
          command: "session.pin.toggle",
          title: "pin/unpin",
          hidden: sessionTabs.enabled(),
          onTrigger: (option) => local.session.togglePin(option.value),
        },
        {
          command: "session.delete",
          title: "delete",
          onTrigger: (option: { value: string }) => {
            if (toDelete() !== option.value) {
              setToDelete(option.value)
              return
            }
            void client.api.session
              .remove({ sessionID: option.value })
              .then(() => {
                setSearchResults((result) =>
                  result
                    ? { ...result, sessions: result.sessions.filter((session) => session.id !== option.value) }
                    : result,
                )
              })
              .catch((error) => {
                setToDelete(undefined)
                toast.show({
                  message: `Failed to delete session: ${errorMessage(error)}`,
                  variant: "error",
                  duration: 5000,
                })
              })
          },
        },
        {
          command: "session.rename",
          title: "rename",
          onTrigger: (option: { value: string }) => {
            // The row title may be the delete confirmation prompt, so prefill from the session itself.
            const session = sessionMap().get(option.value)
            DialogSessionRename.show(dialog, option.value, session && withTimestampedFallback(session))
          },
        },
      ]}
      footerHints={[
        ...(newDesigns() ? [] : quickSwitchFooterHints()),
        { title: allProjects() ? "current directory" : "all projects", label: "ctrl+a", side: "right" },
      ]}
    />
  )
}

function matches(session: SessionInfo, query: string) {
  return withTimestampedFallback(session).toLowerCase().includes(query) || session.id.toLowerCase().includes(query)
}

function quickSwitchRange(first: string, last: string) {
  const prefix = first.slice(0, -1)
  if (first.endsWith("1") && last === `${prefix}9`) return `${prefix}1-9`
  return `${first} through ${last}`
}

export function sessionStatusGutter(
  theme: ReturnType<ReturnType<typeof useTheme>["surface"]>,
  attention: "permission" | "question" | false,
  running: boolean,
  fallback?: () => JSX.Element,
) {
  if (attention) {
    return (color: RGBA) => (
      <text
        fg={color === theme.text.action.primary.focused ? color : theme.text.feedback.warning.base}
        attributes={TextAttributes.BOLD}
      >
        {attention === "permission" ? "!" : "?"}
      </text>
    )
  }
  if (running) return (color: RGBA) => <Spinner color={color} />
  return fallback
}
