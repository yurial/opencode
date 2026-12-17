import { describe, expect } from "bun:test"
import path from "node:path"
import { existsSync, mkdirSync, statSync } from "node:fs"
import { Effect, Fiber, Layer } from "effect"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Location } from "@opencode/core/location"
import type { StreamEvent } from "@opencode/core/persistent-pty/daemon"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { InteractiveTool } from "@opencode/core/interactive/tool"
import { InteractiveJobs } from "@opencode/core/interactive/store"
import { Permission } from "@opencode/core/permission"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Pty } from "@opencode/schema/pty"
import { ConfigInteractive } from "@opencode/schema/config/interactive"
import { Document, Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { Environment } from "@opencode/core/environment/index"
import { hostEnvironmentLayer } from "../fixture/environment"
import { tmpdirScoped } from "../fixture/tmpdir"
import { location } from "../fixture/location"
import { permissionLayer } from "../lib/permission"
import { toolDefinitions, toolIdentity, executeTool, registerToolPlugin } from "../lib/tool"
import { testEffect } from "../lib/effect"

// A minimal scripted terminal set: start prints a banner, waits, and takes a kill.
class Fake {
  nextID = 1
  readonly processes = new Map<
    number,
    { ptyID: PersistentPty.Info["id"]; subscribers: Map<string, { onEvent: (event: StreamEvent) => void; active: boolean; pending: StreamEvent[] }> }
  >()
  readonly encoder = new TextEncoder()

  only() {
    if (this.processes.size !== 1) throw new Error(`expected one fake process, got ${this.processes.size}`)
    return [...this.processes.values()][0]!
  }

  emit(text: string) {
    const proc = this.only()
    const data = this.encoder.encode(text)
    this.fire(proc, { type: "output", start: 0, end: data.length, data })
  }

  exit(exitCode?: number) {
    this.fire(this.only(), { type: "exited", exitCode, finalOffset: 0 })
  }

  private fire(proc: { subscribers: Map<string, { onEvent: (event: StreamEvent) => void; active: boolean; pending: StreamEvent[] }> }, event: StreamEvent) {
    for (const subscriber of proc.subscribers.values()) {
      if (subscriber.active) subscriber.onEvent(event)
      else subscriber.pending.push(event)
    }
  }

  readonly layer: Layer.Layer<PersistentPty.Service> = Layer.mock(PersistentPty.Service, {
    handoffPrepared: () => false,
    create: (sessionID, input) =>
      Effect.suspend(() => {
        // Like the real service: a cwd that is not a directory fails the spawn.
        if (!existsSync(input.cwd ?? "") || !statSync(input.cwd ?? "").isDirectory())
          return Effect.fail(
            new PersistentPty.InvalidCwdError({ cwd: input.cwd ?? "", message: `cwd is not a directory: ${input.cwd}` }),
          )
        return Effect.sync(() => {
          const id = this.nextID++
          const info = {
            ...Pty.Info.make({
              id: Pty.ID.make(`pty_persistent_${id}`),
              title: input.title ?? "test",
              command: input.command ?? "sh",
              args: [...input.args],
              cwd: input.cwd ?? "/",
              status: "running",
              pid: 1000 + id,
            }),
            sessionID,
            userTitle: null,
            foregroundProcess: null,
            size: { cols: 80, rows: 24 },
            output: { head: 0, tail: 0 },
          } as PersistentPty.Info
          this.processes.set(id, { ptyID: info.id, subscribers: new Map() })
          return info
        })
      }),
    attach: (ptyID, input) =>
      Effect.suspend(() => {
        const proc = [...this.processes.values()].find((item) => item.ptyID === ptyID)
        if (!proc) return Effect.fail(new PersistentPty.NotFoundError({ ptyID }))
        const subscriber = { onEvent: input.onEvent, active: false, pending: [] as StreamEvent[] }
        proc.subscribers.set(input.attachmentID, subscriber)
        return Effect.succeed({
          info: { id: ptyID } as unknown as PersistentPty.Info,
          role: input.role,
          generation: 1,
          replay: {
            requestedOffset: input.cursor,
            availableOffset: 0,
            endOffset: 0,
            truncated: false,
            data: new Uint8Array(),
          },
          activate: () => {
            subscriber.active = true
            for (const event of subscriber.pending) subscriber.onEvent(event)
            subscriber.pending.length = 0
          },
          detach: () => {
            proc.subscribers.delete(input.attachmentID)
          },
        })
      }),
    input: () => Effect.void,
    remove: () => Effect.void,
  })
}

const sessionID = Session.ID.make("ses_interactive_tool_test")
const names = [InteractiveTool.START, InteractiveTool.WRITE, InteractiveTool.WAIT, InteractiveTool.CANCEL]

const pluginNode = makeLocationNode({
  name: "test/interactive-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(InteractiveTool.Plugin)),
  deps: [
    Tool.node,
    InteractiveJobs.node,
    FileAccess.node,
    Permission.node,
    FSUtil.node,
    Environment.node,
    Location.node,
    Config.node,
    Flag.node,
    Global.node,
  ],
})

const makeEnv = Effect.fn("interactive-tool-env")(function* () {
  const tmp = yield* tmpdirScoped()
  const directory = path.join(tmp.path, "loc")
  mkdirSync(directory, { recursive: true })
  const assertions: Permission.AssertInput[] = []
  const permission = permissionLayer({
    assert: (input) =>
      Effect.sync(() => {
        assertions.push(input)
      }),
  })
  const fake = new Fake()
  const layer = AppNodeBuilder.build(LayerNode.group([Tool.node, pluginNode]), [
    Permission.node.replace(permission),
    PersistentPty.node.replace(fake.layer),
    Environment.node.replace(hostEnvironmentLayer),
    Config.node.replace(
      Config.testLayer([
        new Document({
          type: "document",
          info: new Info({ interactive: new ConfigInteractive.Info({ quiet_window_ms: 20 }) }),
        }),
      ]),
    ),
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(
          location(Location.Ref.make({ directory: AbsolutePath.make(directory) }), {
            projectDirectory: AbsolutePath.make(directory),
          }),
        ),
      ),
    ),
    Global.node.replace(Global.layerWith({ data: path.join(tmp.path, "data"), state: path.join(tmp.path, "state") })),
  ])
  return { assertions, fake, layer, tmp, directory }
})

/** Runs `interactive_start`, lets the fake process print a banner, and joins the completed execution. */
const startBanner = Effect.fn("interactive-tool-start")(function* (
  registry: Tool.Interface,
  fake: Fake,
  input: { command: string; workdir?: string } = { command: "gdb ./a.out" },
) {
  const execution = yield* executeTool(registry, {
    sessionID,
    ...toolIdentity,
    call: { type: "tool-call", id: "call-start", name: InteractiveTool.START, input },
  }).pipe(Effect.forkScoped({ startImmediately: true }))
  // the tool path resolves the workdir and the shell before spawning; wait for the process to exist
  for (let attempt = 0; attempt < 200 && fake.processes.size === 0; attempt++) yield* Effect.sleep(10)
  fake.emit("gdb banner\n> ")
  return yield* Fiber.join(execution)
})

const it = testEffect(Layer.empty)

describe("InteractiveTool", () => {
  it.effect("registers four siblings sharing the interactive permission key", () =>
    Effect.gen(function* () {
      const { layer } = yield* makeEnv()
      yield* Effect.gen(function* () {
        const registry = yield* Tool.Service
        expect((yield* toolDefinitions(registry)).filter((tool) => names.includes(tool.name)).map((tool) => tool.name).sort()).toEqual(
          [...names].sort(),
        )
        // one blanket deny hides the whole family; a narrowed deny hides nothing
        expect(
          (yield* toolDefinitions(registry, [{ action: "interactive", resource: "*", effect: "deny" }])).filter((tool) =>
            names.includes(tool.name),
          ),
        ).toEqual([])
        expect(
          (yield* toolDefinitions(registry, [{ action: "interactive", resource: "gdb *", effect: "deny" }]))
            .filter((tool) => names.includes(tool.name))
            .map((tool) => tool.name)
            .sort(),
        ).toEqual([...names].sort())
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live("start asserts the interactive permission once, with the command as the resource", () =>
    Effect.gen(function* () {
      const { assertions, fake, layer } = yield* makeEnv()
      yield* Effect.gen(function* () {
        const registry = yield* Tool.Service
        const execution = yield* startBanner(registry, fake)
        expect(execution.status).toBe("completed")
        if (execution.status !== "completed") return
        expect(execution.output).toMatchObject({
          status: "waiting",
          output: "gdb banner\n> ",
          truncated: false,
          exchanges: 1,
          exchangesRemaining: 19,
        })
        expect(execution.metadata).toMatchObject({ status: "waiting", truncated: false })
        expect(execution.content).toEqual([
          { type: "text", text: "gdb banner\n> " },
          { type: "text", text: `[interactive ${execution.output!.jobID} status=waiting exchanges=1/20]` },
        ])
        expect(assertions).toHaveLength(1)
        expect(assertions[0]).toMatchObject({
          sessionID,
          agent: toolIdentity.agent,
          source: { type: "tool", messageID: toolIdentity.messageID, id: "call-start" },
          action: "interactive",
          resources: ["gdb ./a.out"],
          save: ["gdb ./a.out"],
        })
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live("write, wait, and cancel never assert permissions", () =>
    Effect.gen(function* () {
      const { assertions, fake, layer } = yield* makeEnv()
      yield* Effect.gen(function* () {
        const registry = yield* Tool.Service
        const started = yield* startBanner(registry, fake)
        if (started.status !== "completed") throw new Error("start did not complete")
        const jobID = started.output!.jobID
        assertions.length = 0

        const write = yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-write", name: InteractiveTool.WRITE, input: { jobID, input: "hi\n" } },
        })
        expect(write.status).toBe("completed")
        expect(assertions).toEqual([])

        const wait = yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-wait", name: InteractiveTool.WAIT, input: { jobID, timeout: 50 } },
        })
        expect(wait.status).toBe("completed")
        expect(wait.output).toMatchObject({ status: "timeout" })
        expect(assertions).toEqual([])

        const cancel = yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-cancel", name: InteractiveTool.CANCEL, input: { jobID } },
        })
        expect(cancel.status).toBe("completed")
        expect(cancel.output).toMatchObject({ status: "cancelled", reason: "model" })
        expect(cancel.content).toEqual([
          { type: "text", text: `[interactive ${jobID} status=cancelled exchanges=3/20]` },
          { type: "text", text: "Job cancelled (reason: model)." },
        ])
        expect(assertions).toEqual([])
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live("start asserts external_directory for a workdir outside the Location", () =>
    Effect.gen(function* () {
      const { assertions, fake, layer, tmp, directory } = yield* makeEnv()
      yield* Effect.gen(function* () {
        const registry = yield* Tool.Service
        expect(directory.startsWith(tmp.path)).toBe(true)
        const execution = yield* startBanner(registry, fake, { command: "gdb ./a.out", workdir: tmp.path })
        expect(execution.status).toBe("completed")
        expect(assertions.map((assertion) => assertion.action)).toEqual(["external_directory", "interactive"])
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live("start settles failed through the tool result when the workdir is missing", () =>
    Effect.gen(function* () {
      const { assertions, layer } = yield* makeEnv()
      yield* Effect.gen(function* () {
        const registry = yield* Tool.Service
        const execution = yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-start",
            name: InteractiveTool.START,
            input: { command: "echo hi", workdir: path.join(process.cwd(), "__missing_interactive_dir__") },
          },
        })
        expect(execution.status).toBe("completed")
        expect(execution.output).toMatchObject({ status: "failed", exchanges: 1 })
        expect(execution.content![0]).toMatchObject({ type: "text" })
        expect(String((execution.content![0] as { text: string }).text)).toContain("Failed to spawn interactive process")
        // the resolve is lexical, so the external boundary is asserted before the spawn fails on the missing cwd
        expect(assertions.map((assertion) => assertion.action)).toEqual(["external_directory", "interactive"])
      }).pipe(Effect.provide(layer))
    }),
  )

  it.effect("toModelOutput embeds the status line, exit, reason, and truncation marker", () =>
    Effect.sync(() => {
      const content = InteractiveTool.toModelOutput({
        jobID: "ijob_1",
        status: "done",
        output: "out\n",
        truncated: true,
        outputPath: "/tmp/spool",
        exit: 0,
        exchanges: 2,
        exchangesRemaining: 18,
      })
      expect(content).toEqual([
        { type: "text", text: "out\n" },
        { type: "text", text: "[interactive ijob_1 status=done exchanges=2/20]" },
        { type: "text", text: "Process exited with code 0." },
        { type: "text", text: "... output truncated; full output saved to /tmp/spool ..." },
      ])
      const cancelled = InteractiveTool.toModelOutput({
        jobID: "ijob_2",
        status: "cancelled",
        output: "",
        truncated: false,
        outputPath: "/tmp/spool",
        reason: "interrupt",
        exchanges: 1,
        exchangesRemaining: 19,
      })
      expect(cancelled).toEqual([
        { type: "text", text: "[interactive ijob_2 status=cancelled exchanges=1/20]" },
        { type: "text", text: "Job cancelled (reason: interrupt)." },
      ])
    }),
  )
})
