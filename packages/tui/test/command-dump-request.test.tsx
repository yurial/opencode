/** @jsxImportSource @opentui/solid */
// The session "Dump last request" command. Registration runs through the real
// app command palette against the tui-client fetch fixture; the run flow drives
// the production `openDumpRequest` through the real DialogPrompt, DialogProvider
// and ToastProvider stack, with the SDK call answered by a stub client.
import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { createAppFixture } from "./fixture/app"
import { emptyThemeSource, tmpdir } from "./fixture/fixture"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { TestTuiContexts } from "./fixture/tui-environment"
import { directory, json } from "./fixture/tui-client"
import { openDumpRequest, type DumpRequestClient } from "../src/component/command-dump-request"

test("the session palette lists the Dump last request command", async () => {
  const id = "ses_dump_request"
  await using app = await createAppFixture({
    width: 80,
    height: 30,
    args: { sessionID: id },
    config: { animations: false },
    fetch: (url) => {
      const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
      const time = { created: 1, updated: 1 }
      const session = { id, projectID: "project", title: "Dumps", location: { directory }, cost: 0, tokens, time }
      if (url.pathname === `/api/session/${id}`) return json({ data: session })
      if (url.pathname === `/api/session/${id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${id}/inbox`) return json({ data: [] })
      return undefined
    },
  })
  await app.waitForFrame((frame) => frame.includes("Dumps"))
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitFor(() => app.renderer.currentFocusedEditor instanceof InputRenderable)
  await app.mockInput.typeText("Dump last request")
  // The command row carries its "Session" category footer once the option list settles.
  await app.waitForFrame((frame) => /Dump last request\s+Session/.test(frame))
})

async function mountRunner(input: { api: DumpRequestClient; sessionID: string }) {
  const root = (await tmpdir()).path
  let toast!: import("../src/ui/toast").ToastContext

  const [{ DialogProvider, useDialog }, { ToastProvider, useToast }, { ThemeProvider }, { ConfigProvider }, { Keymap }] =
    await Promise.all([
      import("../src/ui/dialog"),
      import("../src/ui/toast"),
      import("../src/context/theme"),
      import("../src/config"),
      import("../src/context/keymap"),
    ])

  function Stack() {
    const dialog = useDialog()
    const toastContext = useToast()
    onMount(() => {
      toast = toastContext
      openDumpRequest({ dialog, toast: toastContext, api: input.api, sessionID: input.sessionID })
    })
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state: root, worktree: root }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <Stack />
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24, kittyKeyboard: true },
  )
  app.renderer.start()
  return {
    app,
    get toast() {
      if (!toast) throw new Error("expected toast context")
      return toast
    },
    async cleanup() {
      app.renderer.destroy()
    },
  }
}

test("dumping writes through the SDK and reports the written file", async () => {
  const calls: Array<{ sessionID: string; path: string }> = []
  const api: DumpRequestClient = {
    experimental: {
      requestDump: {
        create: async (input) => {
          calls.push(input)
          return { path: "request.json", bytes: 1234 }
        },
      },
    },
  }
  const runner = await mountRunner({ api, sessionID: "ses_runner" })
  try {
    await runner.app.waitFor(() => runner.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await runner.app.mockInput.typeText("request.json")
    runner.app.mockInput.pressEnter()
    await runner.app.waitFor(() => calls.length > 0)
    expect(calls).toEqual([{ sessionID: "ses_runner", path: "request.json" }])
    await runner.app.waitFor(() => runner.toast.currentToast?.title === "Request dumped")
    expect(runner.toast.currentToast?.message).toBe("request.json (1234 bytes)")
  } finally {
    await runner.cleanup()
  }
})

test("a failed dump surfaces the error toast", async () => {
  const api: DumpRequestClient = {
    experimental: {
      requestDump: {
        create: async () => {
          throw new Error("Failed to dump provider request: no model requests")
        },
      },
    },
  }
  const runner = await mountRunner({ api, sessionID: "ses_runner" })
  try {
    await runner.app.waitFor(() => runner.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await runner.app.mockInput.typeText("request.json")
    runner.app.mockInput.pressEnter()
    await runner.app.waitFor(() => runner.toast.currentToast?.title === "Failed to dump request")
    expect(runner.toast.currentToast?.message).toContain("no model requests")
  } finally {
    await runner.cleanup()
  }
})
