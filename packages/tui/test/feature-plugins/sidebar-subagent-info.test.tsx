/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { SidebarSubagentInfo } from "../../src/feature-plugins/sidebar/subagent-info"
import { builtins } from "../../src/plugin/builtins"

function context(options?: { session?: Partial<SessionInfo>; running?: boolean }) {
  const color = RGBA.fromInts(200, 200, 200)
  const session: SessionInfo = {
    id: "ses_child",
    parentID: "ses_root",
    projectID: "proj",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    title: "Exploring the parser",
    agent: "general",
    model: { providerID: "anthropic", id: "claude-sonnet-4" },
    location: { directory: "/workspace" },
    ...options?.session,
  }
  return {
    theme: { text: { base: color, muted: color } },
    data: {
      session: {
        get: (sessionID: string) => (sessionID === session.id ? session : undefined),
        status: (sessionID: string) => (sessionID === session.id && options?.running ? "running" : "idle"),
      },
    },
  } as unknown as Context
}

async function renderBlock(options?: { session?: Partial<SessionInfo>; running?: boolean }) {
  const app = await testRender(() => <SidebarSubagentInfo context={context(options)} sessionID="ses_child" />, {
    width: 42,
    height: 10,
  })
  try {
    await app.renderOnce()
    return app.captureCharFrame()
  } finally {
    app.renderer.destroy()
  }
}

test("registers the subagent-info block among the builtin plugins", () => {
  expect(builtins.some((plugin) => plugin.id === "opencode.sidebar.subagent_info")).toBe(true)
})

test("renders title, agent, model and a running status for a subagent session", async () => {
  const frame = await renderBlock({ running: true })
  expect(frame).toContain("Subagent")
  expect(frame).toContain("Exploring the parser")
  expect(frame).toContain("Agent: general")
  expect(frame).toContain("Model: anthropic/claude-sonnet-4")
  expect(frame).toContain("Status: Running")
})

test("renders nothing for a root session (no parentID)", async () => {
  const frame = await renderBlock({ session: { parentID: undefined } })
  expect(frame.trim()).toBe("")
})

test("renders nothing when the session is missing from the store", async () => {
  const app = await testRender(
    () => <SidebarSubagentInfo context={context({ session: { id: "ses_other" } })} sessionID="ses_child" />,
    { width: 42, height: 10 },
  )
  try {
    await app.renderOnce()
    expect(app.captureCharFrame().trim()).toBe("")
  } finally {
    app.renderer.destroy()
  }
})

test("reads an idle status as Idle", async () => {
  const frame = await renderBlock()
  expect(frame).toContain("Status: Idle")
  expect(frame).not.toContain("Running")
})

test("omits the agent and model rows when the session lacks them", async () => {
  const frame = await renderBlock({ session: { agent: undefined, model: undefined } })
  expect(frame).toContain("Subagent")
  expect(frame).toContain("Exploring the parser")
  expect(frame).not.toContain("Agent:")
  expect(frame).not.toContain("Model:")
  expect(frame).toContain("Status: Idle")
})
