/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { AutomationInfo } from "@opencode/client"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"
import { builtins } from "../../src/plugin/builtins"
import { SidebarAutomation } from "../../src/feature-plugins/sidebar/automation"
import plugin from "../../src/feature-plugins/sidebar/automation"

// Eta-clock instant: 2026-10-25T12:00:00Z, advanced by the tests instead of waiting for wall time.
const T0 = Date.parse("2026-10-25T12:00:00Z")

function clockFixture(start: number) {
  let now = start
  return {
    etaClock: () => now,
    advance: (to: number) => {
      now = to
    },
  }
}

function info(overrides: Partial<AutomationInfo> & Pick<AutomationInfo, "id">): AutomationInfo {
  return {
    name: "schedule",
    projectID: "prj_one",
    sessionID: "ses_one",
    directory: "/project",
    trigger: { type: "cron", cron: "0 0 * * *", tz: "UTC" },
    tz: "UTC",
    action: { type: "prompt", prompt: "check", to: { session: "ses_one" } },
    status: "active",
    nextDueAt: T0 + 3_600_000,
    runCount: 0,
    time: { created: T0, updated: T0 },
    ...overrides,
  }
}

function context(
  infos: AutomationInfo[] | "fail",
  calls: string[] = [],
  options?: { messages?: () => unknown[] },
): Context {
  const color = RGBA.fromInts(200, 200, 200)
  return {
    theme: { text: { base: color, muted: color } },
    client: {
      experimental: {
        automation: {
          list: (input?: { sessionID?: string }) => {
            calls.push(input?.sessionID ?? "")
            if (infos === "fail") return Promise.reject(new Error("transport failure"))
            return Promise.resolve(JSON.parse(JSON.stringify(infos)) as AutomationInfo[])
          },
        },
      },
    },
    data: {
      session: {
        message: {
          list: () => options?.messages?.() ?? [],
        },
      },
    },
  } as unknown as Context
}

async function mount(ctx: Context, sessionID = "ses_one", injection: Record<string, unknown> = {}) {
  const app = await testRender(
    () => (
      <SidebarAutomation
        context={ctx}
        sessionID={sessionID}
        etaClock={injection.etaClock as (() => number) | undefined}
        refreshIntervalMs={injection.refreshIntervalMs as number | undefined}
        tickIntervalMs={injection.tickIntervalMs as number | undefined}
      />
    ),
    { width: 120, height: 10 },
  )
  return app
}

describe("sidebar schedules registration", () => {
  test("is a builtin that appends to the sidebar.content slot", () => {
    expect(builtins).toContain(plugin)
    expect(plugin.id).toBe("opencode.sidebar.automation")
    const claims: unknown[] = []
    const contextStub = {
      ui: {
        slot: (claim: unknown) => {
          claims.push(claim)
          return () => {}
        },
      },
    }
    void plugin.setup(contextStub as never)
    expect(claims).toEqual([{ append: "sidebar.content", render: expect.any(Function) }])
  })
})

describe("sidebar schedules block", () => {
  test("renders the header and one line per automation, in the delivered order", async () => {
    const clock = clockFixture(T0)
    const infos = [
      info({
        id: "aut_once",
        name: "deploy gate",
        trigger: { type: "at", at: "2026-10-25T14:05:00Z", tz: "UTC" },
        nextDueAt: T0 + 2 * 3_600_000 + 5 * 60_000,
      }),
      info({ id: "aut_rel", name: "daily digest", trigger: { type: "cron", cron: "0 0 * * *", tz: "UTC" }, nextDueAt: T0 + 12 * 3_600_000 }),
      // A gated automation marks its id, and the marker never consumes the display-text budget.
      info({ id: "aut_gate", name: "standup prep", gate: "test -f ready", nextDueAt: T0 + 12 * 3_600_000 }),
    ]
    const app = await mount(context(infos), "ses_one", { etaClock: clock.etaClock })
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("Schedules")
      expect(frame).toContain("in 2h 05m (2026-10-25T14:05:00Z) aut_once (2026-10-25T14:05:00Z): deploy gate")
      expect(frame).toContain("in 12h 00m (2026-10-26T00:00:00Z) aut_rel (0 0 * * *): daily digest")
      expect(frame).toContain("in 12h 00m (2026-10-26T00:00:00Z) aut_gate* (0 0 * * *): standup prep")
      expect(frame).not.toContain("aut_rel*")
      expect(frame.indexOf("aut_once")).toBeLessThan(frame.indexOf("aut_rel"))
    } finally {
      app.renderer.destroy()
    }
  })

  test("renders the eta grammar extremes from the clock at render time", async () => {
    const clock = clockFixture(T0)
    const infos = [
      info({ id: "aut_due_now", name: "due now", nextDueAt: T0 }),
      info({ id: "aut_overdue", name: "overdue", nextDueAt: T0 - 60_000 }),
      info({ id: "aut_seconds", name: "seconds", nextDueAt: T0 + 45_000 }),
      info({ id: "aut_days", name: "days", nextDueAt: T0 + 50 * 3_600_000 }),
    ]
    const app = await mount(context(infos), "ses_one", { etaClock: clock.etaClock })
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("now (2026-10-25T12:00:00Z) aut_due_now")
      expect(frame).toContain("now (2026-10-25T11:59:00Z) aut_overdue")
      expect(frame).toContain("in 45s (2026-10-25T12:00:45Z) aut_seconds")
      expect(frame).toContain("in 50h 00m (2026-10-27T14:00:00Z) aut_days")
    } finally {
      app.renderer.destroy()
    }
  })

  test("shortens the display text: whitespace runs collapse, bound is 60 with an ellipsis", async () => {
    const clock = clockFixture(T0)
    const infos = [
      info({ id: "aut_long", name: "n".repeat(100), nextDueAt: T0 + 3_600_000 }),
      info({ id: "aut_exact", name: "e".repeat(60), nextDueAt: T0 + 3_600_000 }),
      info({ id: "aut_spaces", name: "deploy\nthe\treport  now", nextDueAt: T0 + 3_600_000 }),
    ]
    const app = await mount(context(infos), "ses_one", { etaClock: clock.etaClock })
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain(`${"n".repeat(60)}…`)
      expect(frame).not.toContain("n".repeat(61))
      expect(frame).toContain(`aut_exact (0 0 * * *): ${"e".repeat(60)}`)
      expect(frame).not.toContain(`${"e".repeat(60)}…`)
      expect(frame).toContain("aut_spaces (0 0 * * *): deploy the report now")
    } finally {
      app.renderer.destroy()
    }
  })

  test("skips finished automations and renders an event watch without an eta", async () => {
    const clock = clockFixture(T0)
    const infos = [
      info({ id: "aut_done", name: "finished", status: "done" as const, nextDueAt: undefined }),
      info({
        id: "aut_watch",
        name: "build watcher",
        trigger: { type: "event", server: "ci", event: "build.changed" },
        nextDueAt: undefined,
      }),
    ]
    const app = await mount(context(infos), "ses_one", { etaClock: clock.etaClock })
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("aut_done")
      expect(frame).toContain("aut_watch (on ci build.changed): build watcher")
    } finally {
      app.renderer.destroy()
    }
  })

  test("renders nothing before the first success and keeps the last entries when a refetch fails", async () => {
    const clock = clockFixture(T0)
    const calls: string[] = []
    const failing = await mount(context("fail", calls), "ses_one", { etaClock: clock.etaClock })
    try {
      await failing.renderOnce()
      expect(failing.captureCharFrame().trim()).toBe("")
    } finally {
      failing.renderer.destroy()
    }

    let fail = false
    const calls2: string[] = []
    const ctx = context(
      [
        info({ id: "aut_keep", name: "kept", nextDueAt: T0 + 3_600_000 }),
      ],
      calls2,
    )
    // Wrap the client to fail on demand after the first success.
    const original = (ctx.client as { experimental: { automation: { list: (i?: unknown) => Promise<AutomationInfo[]> } } })
      .experimental.automation.list
    ;(ctx.client as { experimental: { automation: { list: (i?: unknown) => Promise<AutomationInfo[]> } } })
      .experimental.automation.list = (input?: unknown) => {
      calls2.push(String((input as { sessionID?: string } | undefined)?.sessionID))
      return fail ? Promise.reject(new Error("transport failure")) : original(input)
    }
    const app = await mount(ctx, "ses_one", {
      etaClock: clock.etaClock,
      refreshIntervalMs: 15,
    })
    try {
      await app.renderOnce()
      expect(app.captureCharFrame()).toContain("aut_keep")
      fail = true
      await new Promise((resolve) => setTimeout(resolve, 60))
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("Schedules")
      expect(frame).toContain("aut_keep")
    } finally {
      app.renderer.destroy()
    }
  })

  test("refetches when the current session changes", async () => {
    const clock = clockFixture(T0)
    const [sessionID, setSessionID] = createSignal("ses_a")
    const calls: string[] = []
    const bySession: Record<string, AutomationInfo[]> = {
      ses_a: [info({ id: "aut_in_a", name: "session a", nextDueAt: T0 + 3_600_000 })],
      ses_b: [info({ id: "aut_in_b", name: "session b", nextDueAt: T0 + 3_600_000 })],
    }
    const app = await testRender(
      () => (
        <SidebarAutomation
          context={context(bySession[sessionID()] ?? [], calls)}
          sessionID={sessionID()}
          etaClock={clock.etaClock}
        />
      ),
      { width: 120, height: 10 },
    )
    try {
      await app.renderOnce()
      expect(calls).toEqual(["ses_a"])
      expect(app.captureCharFrame()).toContain("aut_in_a")

      setSessionID("ses_b")
      await new Promise((resolve) => setTimeout(resolve, 20))
      await app.renderOnce()
      expect(calls).toEqual(["ses_a", "ses_b"])
      const frame = app.captureCharFrame()
      expect(frame).toContain("aut_in_b")
      expect(frame).not.toContain("aut_in_a")
    } finally {
      app.renderer.destroy()
    }
  })

  test("updates every line's eta on tick expiry without refetching", async () => {
    const clock = clockFixture(T0)
    const calls: string[] = []
    const infos = [
      info({ id: "aut_tick_a", name: "tick a", nextDueAt: T0 + 45_000 }),
      info({ id: "aut_tick_b", name: "tick b", nextDueAt: T0 + 2 * 60_000 }),
    ]
    const app = await mount(context(infos, calls), "ses_one", {
      etaClock: clock.etaClock,
      tickIntervalMs: 15,
    })
    try {
      await app.renderOnce()
      const before = app.captureCharFrame()
      expect(before).toContain("in 45s (2026-10-25T12:00:45Z) aut_tick_a (0 0 * * *): tick a")
      expect(before).toContain("in 0h 02m (2026-10-25T12:02:00Z) aut_tick_b (0 0 * * *): tick b")
      expect(calls).toEqual(["ses_one"])

      // The clock moves past the due instants with no refetch trigger in between: the next tick
      // expiry re-renders the eta of every rendered line from the clock alone.
      clock.advance(T0 + 90_000)
      await new Promise((resolve) => setTimeout(resolve, 60))
      await app.renderOnce()
      const after = app.captureCharFrame()
      expect(after).toContain("now (2026-10-25T12:00:45Z) aut_tick_a (0 0 * * *): tick a")
      expect(after).toContain("in 30s (2026-10-25T12:02:00Z) aut_tick_b (0 0 * * *): tick b")
      expect(calls).toEqual(["ses_one"])
    } finally {
      app.renderer.destroy()
    }
  })
})
