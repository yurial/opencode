/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { DialogSessionList, resolveSessionSwitch, SESSION_LIST_EXIT, SESSION_LIST_NEW } from "../../../src/component/dialog-session-list"
import { ConfigProvider } from "../../../src/config"
import { ArgsProvider } from "../../../src/context/args"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider } from "../../../src/context/data"
import { ExitProvider } from "../../../src/context/exit"
import { Keymap } from "../../../src/context/keymap"
import { LocalProvider } from "../../../src/context/local"
import { LocationProvider } from "../../../src/context/location"
import { PermissionProvider } from "../../../src/context/permission"
import { RouteProvider, useRoute } from "../../../src/context/route"
import { TuiAppProvider } from "../../../src/context/runtime"
import { SessionTabsProvider } from "../../../src/context/session-tabs"
import { StorageProvider, useStorage } from "../../../src/context/storage"
import { ThemeProvider } from "../../../src/context/theme"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider, useToast } from "../../../src/ui/toast"
import { createApi, createEventStream, createFetch, directory, json } from "../../fixture/tui-client"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

describe("resolveSessionSwitch", () => {
  test("deletes the current session before switching when opened by /delete", () => {
    expect(resolveSessionSwitch({ deleteCurrent: true, current: "ses_a", selected: "ses_b" })).toEqual({
      action: "delete-then-navigate",
      sessionID: "ses_a",
      navigateTo: "ses_b",
    })
  })

  test("treats picking the current session as cancelling the deletion", () => {
    expect(resolveSessionSwitch({ deleteCurrent: true, current: "ses_a", selected: "ses_a" })).toEqual({
      action: "none",
    })
  })

  test("deletes the current session then navigates home for the New entry", () => {
    expect(resolveSessionSwitch({ deleteCurrent: true, current: "ses_a", selected: SESSION_LIST_NEW })).toEqual({
      action: "delete-then-home",
      sessionID: "ses_a",
    })
  })

  test("deletes the current session then exits for the Delete-and-exit entry", () => {
    expect(resolveSessionSwitch({ deleteCurrent: true, current: "ses_a", selected: SESSION_LIST_EXIT })).toEqual({
      action: "delete-then-exit",
      sessionID: "ses_a",
    })
  })

  test("keeps the action entries purposeful when the current session is gone", () => {
    expect(resolveSessionSwitch({ deleteCurrent: true, selected: SESSION_LIST_NEW })).toEqual({ action: "home" })
    expect(resolveSessionSwitch({ deleteCurrent: true, selected: SESSION_LIST_EXIT })).toEqual({ action: "exit" })
  })

  test("navigates without deleting when the dialog is opened by /sessions", () => {
    expect(resolveSessionSwitch({ current: "ses_a", selected: "ses_b" })).toEqual({
      action: "navigate",
      navigateTo: "ses_b",
    })
    expect(resolveSessionSwitch({ deleteCurrent: false, current: "ses_a", selected: "ses_b" })).toEqual({
      action: "navigate",
      navigateTo: "ses_b",
    })
    // Outside the /delete dialog the action entries are plain values.
    expect(resolveSessionSwitch({ current: "ses_a", selected: SESSION_LIST_NEW })).toEqual({
      action: "navigate",
      navigateTo: SESSION_LIST_NEW,
    })
  })
})

function session(id: string, title: string, updated: number) {
  return {
    id,
    projectID: "proj_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: updated, updated },
    title,
    location: { directory },
  }
}

async function renderDeleteDialog(
  sessions: ReturnType<typeof session>[],
  options: { current?: string; deleteResponse?: Response } = {},
) {
  const current = options.current ?? sessions[0]?.id
  const events = createEventStream()
  const removed: string[] = []
  const exits: string[] = []
  const calls = createFetch(async (url, request) => {
    if (request.method === "DELETE" && url.pathname.startsWith("/api/session/")) {
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!)
      removed.push(id)
      return options.deleteResponse ?? new Response(null, { status: 204 })
    }
    if (url.pathname === "/api/session/active")
      return json({ data: Object.fromEntries([[current, {}]]) })
    const routed = sessions.find((session) => url.pathname === `/api/session/${session.id}`)
    if (routed && request.method === "GET") return json({ data: routed })
    if (url.pathname !== "/api/session") return undefined
    const parentID = url.searchParams.get("parentID")
    if (parentID && parentID !== "null") return json({ data: [], cursor: {} })
    return json({ data: sessions, cursor: {} })
  }, events)
  const temporary = await tmpdir()
  let storage!: ReturnType<typeof useStorage>
  let route!: ReturnType<typeof useRoute>
  let toast!: ReturnType<typeof useToast>

  function Probe() {
    const dialog = useDialog()
    route = useRoute()
    storage = useStorage()
    toast = useToast()
    onMount(() => dialog.replace(() => <DialogSessionList deleteCurrentOnSwitch={true} />))
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state: temporary.path, home: temporary.path }}>
        <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
          <StorageProvider>
            <ArgsProvider>
              <ConfigProvider
                config={createTuiResolvedConfig({
                  tabs: { mode: "off" },
                  animations: false,
                  experimental: { "new-designs": true },
                })}
              >
                <Keymap.Provider>
                  <ToastProvider>
                    <RouteProvider
                      initialRoute={current ? { type: "session", sessionID: current } : { type: "home" }}
                    >
                      <ClientProvider api={createApi(calls.fetch)}>
                        <PermissionProvider>
                          <DataProvider directory={directory}>
                            <LocationProvider>
                              <SessionTabsProvider>
                                <ThemeProvider mode="dark" source={emptyThemeSource}>
                                  <LocalProvider>
                                    <ExitProvider exit={(reason) => exits.push(String(reason))}>
                                      <DialogProvider>
                                        <Probe />
                                      </DialogProvider>
                                    </ExitProvider>
                                  </LocalProvider>
                                </ThemeProvider>
                              </SessionTabsProvider>
                            </LocationProvider>
                          </DataProvider>
                        </PermissionProvider>
                      </ClientProvider>
                    </RouteProvider>
                  </ToastProvider>
                </Keymap.Provider>
              </ConfigProvider>
            </ArgsProvider>
          </StorageProvider>
        </TuiAppProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()

  return {
    app,
    removed,
    exits,
    route: () => route,
    // The harness does not render the visual Toast overlay, so tests read the
    // toast state directly.
    toastTitle: () => toast.currentToast?.title,
    async [Symbol.asyncDispose]() {
      app.renderer.destroy()
      await storage.flush()
      await temporary[Symbol.asyncDispose]()
    },
  }
}

const now = Date.now()

async function waitUntil(fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

const onSession = (setup: Awaited<ReturnType<typeof renderDeleteDialog>>, id: string) => {
  const data = setup.route().data
  return data.type === "session" && data.sessionID === id
}

test("selecting another session deletes the current session then switches", async () => {
  await using setup = await renderDeleteDialog(
    [session("ses_current", "Current session", now - 1000), session("ses_other", "Other session", now)],
    { current: "ses_current" },
  )
  // The cursor opens on the current session row (focusCurrent in /delete mode);
  // wait for its marker, then one step down lands on the other session.
  await setup.app.waitForFrame((frame) =>
    frame.split("\n").some((line) => line.includes("┃") && line.includes("Current session")),
  )
  setup.app.mockInput.pressArrow("down")
  setup.app.mockInput.pressEnter()
  await setup.app.waitForFrame(() => setup.removed.length > 0)
  expect(setup.removed).toEqual(["ses_current"])
  await waitUntil(() => onSession(setup, "ses_other"))
})

test("a failed delete keeps the dialog open without switching", async () => {
  await using setup = await renderDeleteDialog(
    [session("ses_current", "Current session", now - 1000), session("ses_other", "Other session", now)],
    { current: "ses_current", deleteResponse: json({ message: "workspace busy" }, { status: 400 }) },
  )
  await setup.app.waitForFrame((frame) =>
    frame.split("\n").some((line) => line.includes("┃") && line.includes("Current session")),
  )
  setup.app.mockInput.pressArrow("down")
  setup.app.mockInput.pressEnter()
  await waitUntil(() => setup.toastTitle() === "Failed to delete session")
  expect(setup.removed).toEqual(["ses_current"])
  // Still on the current session, dialog stays open for another pick or cancel.
  expect(onSession(setup, "ses_current")).toBe(true)
  // The guard resets on failure: a retry reaches the server again.
  setup.app.mockInput.pressEnter()
  await setup.app.waitForFrame(() => setup.removed.length > 1)
  expect(setup.removed).toEqual(["ses_current", "ses_current"])
})

test("confirming the preselected current session cancels the deletion", async () => {
  await using setup = await renderDeleteDialog(
    [session("ses_current", "Current session", now), session("ses_other", "Other session", now - 1000)],
    { current: "ses_current" },
  )
  await setup.app.waitForFrame((frame) =>
    frame.split("\n").some((line) => line.includes("┃") && line.includes("Current session")),
  )
  setup.app.mockInput.pressEnter()
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(setup.removed).toEqual([])
})

test("the /delete dialog offers New and Delete and exit above the session list", async () => {
  await using setup = await renderDeleteDialog(
    [session("ses_current", "Current session", now)],
    { current: "ses_current" },
  )
  const frame = await setup.app.waitForFrame(
    (frame) => frame.includes("Delete and exit") && frame.includes("Current session"),
  )
  expect(frame).toContain("New")
  expect(frame).toContain("Delete and exit")
})

test("New deletes the current session and navigates home", async () => {
  await using setup = await renderDeleteDialog(
    [session("ses_current", "Current session", now - 1000), session("ses_other", "Other session", now)],
    { current: "ses_current" },
  )
  await setup.app.waitForFrame((frame) =>
    frame.split("\n").some((line) => line.includes("┃") && line.includes("Current session")),
  )
  // From the preselected current row, two steps up land on "New".
  setup.app.mockInput.pressArrow("up")
  setup.app.mockInput.pressArrow("up")
  setup.app.mockInput.pressEnter()
  await setup.app.waitForFrame(() => setup.removed.length > 0)
  expect(setup.removed).toEqual(["ses_current"])
  await waitUntil(() => setup.route().data.type === "home")
  expect(setup.exits).toEqual([])
})

test("Delete and exit deletes the current session and exits the app", async () => {
  await using setup = await renderDeleteDialog(
    [session("ses_current", "Current session", now - 1000), session("ses_other", "Other session", now)],
    { current: "ses_current" },
  )
  await setup.app.waitForFrame((frame) =>
    frame.split("\n").some((line) => line.includes("┃") && line.includes("Current session")),
  )
  // One step up from the preselected current row lands on "Delete and exit".
  setup.app.mockInput.pressArrow("up")
  setup.app.mockInput.pressEnter()
  await setup.app.waitForFrame(() => setup.removed.length > 0)
  expect(setup.removed).toEqual(["ses_current"])
  await setup.app.waitForFrame(() => setup.exits.length > 0)
})

test("a failed New delete keeps the dialog open without navigating or exiting", async () => {
  await using setup = await renderDeleteDialog(
    [session("ses_current", "Current session", now - 1000), session("ses_other", "Other session", now)],
    { current: "ses_current", deleteResponse: json({ message: "workspace busy" }, { status: 400 }) },
  )
  await setup.app.waitForFrame((frame) =>
    frame.split("\n").some((line) => line.includes("┃") && line.includes("Current session")),
  )
  setup.app.mockInput.pressArrow("up")
  setup.app.mockInput.pressArrow("up")
  setup.app.mockInput.pressEnter()
  await waitUntil(() => setup.toastTitle() === "Failed to delete session")
  expect(setup.removed).toEqual(["ses_current"])
  expect(onSession(setup, "ses_current")).toBe(true)
  expect(setup.exits).toEqual([])
})
