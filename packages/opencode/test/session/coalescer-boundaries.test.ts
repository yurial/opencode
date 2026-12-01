import { describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { EventTable } from "@opencode-ai/core/event/sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { asc, eq } from "drizzle-orm"
import { Effect, Fiber, Layer } from "effect"
import * as Stream from "effect/Stream"
import { TestConfig } from "../fixture/config"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { Session as SessionNs } from "@/session/session"
import { SessionProcessor } from "../../src/session/processor"
import { LLM } from "../../src/session/llm"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { SessionSummary } from "../../src/session/summary"
import { SessionStatus } from "../../src/session/status"
import { LLMEvent, Usage } from "@opencode-ai/llm"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { testEffect } from "../lib/effect"
import type { Provider } from "@/provider/provider"

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

// Scripted LLM port: every test writes `script` / `hang` before driving the
// processor, so the stream content is chosen per test while the layer stays
// fixed for the file.
const state: { script: ReadonlyArray<LLMEvent>; hang: boolean } = { script: [], hang: false }

const llmLayer = Layer.succeed(
  LLM.Service,
  LLM.Service.of({
    stream: () =>
      state.hang ? Stream.concat(Stream.fromIterable(state.script), Stream.never) : Stream.fromIterable(state.script),
    captureBody: () => Effect.die(new Error("LLM.captureBody not configured in coalescer boundary tests")),
  }),
)

const model = (): Provider.Model =>
  ({
    id: "test-model",
    providerID: "test",
    name: "Test",
    limit: { context: 100_000, input: 100_000, output: 10_000 },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    capabilities: {
      toolcall: true,
      attachment: false,
      reasoning: false,
      temperature: true,
      input: { text: true, image: false, audio: false, video: false },
      output: { text: true, image: false, audio: false, video: false },
    },
    api: { npm: "@ai-sdk/anthropic" },
    options: {},
  }) as Provider.Model

const streamInput = (sessionID: SessionID, parentID: MessageID): LLM.StreamInput =>
  ({
    user: {
      id: parentID,
      sessionID,
      role: "user",
      time: { created: Date.now() },
      agent: "build",
      model: { providerID: ref.providerID, modelID: ref.modelID },
    },
    sessionID,
    model: model(),
    agent: { name: "build", mode: "primary", options: {}, permission: [] },
    system: [],
    messages: [{ role: "user", content: "hi" }],
    tools: {},
  }) as LLM.StreamInput

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      SessionProcessor.node,
      SessionNs.node,
      SessionProjector.node,
      Database.node,
      EventV2Bridge.node,
      SessionStatus.node,
      CrossSpawnSpawner.node,
      InstanceStore.node,
    ]),
    [
      [SessionSummary.node, summary],
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
      [LLM.node, llmLayer],
      [Config.node, TestConfig.layer()],
      [
        InstanceBootstrap.node,
        Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void })),
      ],
    ],
  ),
)

const withEnv = (value: string | undefined) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const prev = process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
        if (value === undefined) delete process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
        else process.env["OPENCODE_EVENT_PART_COALESCE_MS"] = value
        return prev
      }),
      () => self,
      (prev) =>
        Effect.sync(() => {
          if (prev === undefined) delete process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
          else process.env["OPENCODE_EVENT_PART_COALESCE_MS"] = prev
        }),
    )

const durableRows = Effect.fn("test.durableRows")(function* (sessionID: SessionID) {
  const { db } = yield* Database.Service
  return yield* db
    .select()
    .from(EventTable)
    .where(eq(EventTable.aggregate_id, sessionID))
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)
})

const partRows = (sessionID: SessionID, partID: PartID) =>
  Effect.map(durableRows(sessionID), (rows) =>
    rows.filter(
      (row) =>
        row.type === "message.part.updated.1" &&
        ((row.data as { part: { id: string } }).part as { id: string } | undefined)?.id === partID,
    ),
  )

const userMessage = Effect.fn("test.userMessage")(function* (sessionID: SessionID, text: string) {
  const session = yield* SessionNs.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const assistantMessage = Effect.fn("test.assistantMessage")(function* (sessionID: SessionID, parentID: MessageID) {
  const session = yield* SessionNs.Service
  const msg: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    sessionID,
    mode: "build",
    agent: "build",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0,
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    parentID,
    time: { created: Date.now() },
  }
  yield* session.updateMessage(msg)
  return msg
})

describe("coalescing flush boundaries", () => {
  it.instance(
    "prompt-completion cleanup commits pending snapshots before it returns (T6a/R1.7)",
    () =>
      withEnv("40")(
        Effect.gen(function* () {
          state.script = [
            LLMEvent.stepStart({ index: 0 }),
            LLMEvent.textStart({ id: "text-1" }),
            LLMEvent.textDelta({ id: "text-1", text: "hello" }),
            LLMEvent.finish({ reason: "stop" }),
          ]
          state.hang = false

          const chat = yield* SessionNs.use.create({})
          const user = yield* userMessage(chat.id, "hi")
          const assistant = yield* assistantMessage(chat.id, user.id)
          const processors = yield* SessionProcessor.Service
          const handle = yield* processors.create({
            assistantMessage: assistant,
            sessionID: chat.id,
            model: model(),
          })
          yield* handle.process(streamInput(chat.id, user.id))

          const messages = yield* SessionNs.use.messages({ sessionID: chat.id })
          const textPart = messages.flatMap((entry) => entry.parts).find((part) => part.type === "text")
          expect(textPart).toBeDefined()
          const rows = yield* partRows(chat.id, textPart?.id ?? PartID.make(""))
          expect(rows.length).toBeGreaterThan(0)
        }),
      ),
  )

  it.instance(
    "interrupting an active prompt commits pending snapshots before interruption returns (T6b/R1.7/E3)",
    () =>
      withEnv("40")(
        Effect.gen(function* () {
          state.script = [LLMEvent.stepStart({ index: 0 })]
          state.hang = true

          const chat = yield* SessionNs.use.create({})
          const user = yield* userMessage(chat.id, "hi")
          const assistant = yield* assistantMessage(chat.id, user.id)
          const session = yield* SessionNs.Service
          const pendingID = PartID.ascending()
          yield* session.updatePart({
            id: pendingID,
            messageID: assistant.id,
            sessionID: chat.id,
            type: "text",
            text: "streaming",
          })

          const processors = yield* SessionProcessor.Service
          const handle = yield* processors.create({
            assistantMessage: assistant,
            sessionID: chat.id,
            model: model(),
          })
          const fiber = yield* Effect.forkChild(handle.process(streamInput(chat.id, user.id)))
          yield* Effect.sleep("60 millis")
          yield* Fiber.interrupt(fiber)

          const rows = yield* partRows(chat.id, pendingID)
          expect(rows.length).toBeGreaterThan(0)
        }),
      ),
  )

  it.instance(
    "instance disposal commits pending snapshots before it returns (T6c/R1.7)",
    () =>
      withEnv("300")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: chat.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          const partID = PartID.ascending()
          yield* session.updatePart({
            id: partID,
            messageID: msg.id,
            sessionID: chat.id,
            type: "text",
            text: "pending at disposal",
          })

          const store = yield* InstanceStore.Service
          yield* store.disposeAll()

          const rows = yield* partRows(chat.id, partID)
          expect(rows.length).toBe(1)
          expect(((rows[0]?.data as { part: { text: string } }).part as { text: string }).text).toBe(
            "pending at disposal",
          )
        }),
      ),
  )

  it.instance(
    "usage counters survive coalescing: disabled and enabled runs produce equal session cost and tokens (T14/R5.4)",
    () =>
      Effect.gen(function* () {
        const usage = new Usage({ inputTokens: 100, outputTokens: 50, totalTokens: 150 })
        const run = (interval: string) =>
          withEnv(interval)(
            Effect.gen(function* () {
              state.script = [
                LLMEvent.stepStart({ index: 0 }),
                LLMEvent.stepFinish({ index: 0, reason: "stop", usage }),
                LLMEvent.finish({ reason: "stop", usage }),
              ]
              state.hang = false
              const chat = yield* SessionNs.use.create({})
              const user = yield* userMessage(chat.id, "hi")
              const assistant = yield* assistantMessage(chat.id, user.id)
              const processors = yield* SessionProcessor.Service
              const handle = yield* processors.create({
                assistantMessage: assistant,
                sessionID: chat.id,
                model: model(),
              })
              yield* handle.process(streamInput(chat.id, user.id))
              yield* Effect.sleep(interval === "0" ? "10 millis" : "120 millis")

              const { db } = yield* Database.Service
              const row = yield* db.select().from(SessionTable).where(eq(SessionTable.id, chat.id)).get().pipe(
                Effect.orDie,
              )
              expect(row).toBeDefined()
              return { cost: row?.cost, tokens: row?.tokens_input }
            }),
          )
        const disabled = yield* run("0")
        const enabled = yield* run("40")
        expect(enabled.cost).toBe(disabled.cost)
        expect(enabled.tokens).toBe(disabled.tokens)
      }),
  )
})
