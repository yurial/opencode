import { describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { EventTable } from "@opencode-ai/core/event/sql"
import { PartTable } from "@opencode-ai/core/session/sql"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { asc, eq } from "drizzle-orm"
import { Deferred, Effect, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import * as TestConsole from "effect/testing/TestConsole"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { Session as SessionNs } from "@/session/session"
import { EventCoalescing } from "@opencode-ai/core/observability/event-coalescing"
import { testEffect } from "../lib/effect"
import { EventCoalescer } from "../../src/session/coalescer"
import { MessageID, PartID, SessionID } from "../../src/session/schema"

import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      SessionNs.node,
      EventV2Bridge.node,
      SessionProjector.node,
      Database.node,
      CrossSpawnSpawner.node,
      InstanceStore.node,
      Config.node,
    ]),
    [
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalWorkspaces: false })],
      [
        InstanceBootstrap.node,
        Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void })),
      ],
    ],
  ),
)

/**
 * Overrides `OPENCODE_EVENT_PART_COALESCE_MS` for the body and restores the
 * previous value afterwards. The effective coalescing interval is resolved
 * when an instance's coalescer is first created, so the env must be in place
 * before the first snapshot submission of the instance (specs/event-coalescing.md,
 * R3.2).
 */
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

const metricLines = Effect.map(TestConsole.logLines, (lines) =>
  lines.filter((line): line is string => typeof line === "string" && line.includes(EventCoalescing.METRICS_LOG_MARKER)),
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
    rows
      .filter((row) => row.type === "message.part.updated.1")
      .filter((row) => (row.data as Record<string, unknown>)["part"] !== undefined)
      .filter((row) => ((row.data as { part: { id: string } }).part as { id: string }).id === partID),
  )

const messageRows = (sessionID: SessionID, messageID: MessageID) =>
  Effect.map(durableRows(sessionID), (rows) =>
    rows
      .filter((row) => row.type === "message.updated.1")
      .filter((row) => ((row.data as { info: { id: string } }).info as { id: string }).id === messageID),
  )

const userMessage = Effect.fn("test.userMessage")(function* (sessionID: SessionID) {
  const session = yield* SessionNs.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  return msg
})

const tick = (sessionID: SessionID, messageID: MessageID, partID: PartID, text: string): SessionV1.TextPart => ({
  id: partID,
  messageID,
  sessionID,
  type: "text",
  text,
})

describe("durable snapshot coalescing", () => {
  it.instance(
    "commits a burst at most once per interval window plus the terminal row (T1/R1.1/R1.2/R1.3/R5.1)",
    () =>
      withEnv("40")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          for (let index = 0; index < 12; index++) {
            yield* session.updatePart(tick(chat.id, msg.id, partID, `chunk-${index}`))
            yield* Effect.sleep("12 millis")
          }
          yield* session.updatePart(tick(chat.id, msg.id, partID, "final"), { lane: "terminal" })
          yield* Effect.sleep("120 millis")

          const rows = yield* partRows(chat.id, partID)
          const burstMs = 12 * 12
          expect(rows.length).toBeLessThanOrEqual(Math.ceil(burstMs / 40) + 1)
          expect(rows.length).toBeLessThanOrEqual(13)
          const last = rows.at(-1)
          expect(last).toBeDefined()
          expect(((last?.data as { part: SessionV1.TextPart }).part as SessionV1.TextPart).text).toBe("final")
          for (const row of rows.slice(0, -1)) {
            expect(((row.data as { part: SessionV1.TextPart }).part as SessionV1.TextPart).text).not.toBe("final")
          }
        }),
      ),
  )

  it.instance(
    "commits exactly one last-wins row for same-window submissions (T2/R1.1)",
    () =>
      withEnv("300")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          yield* session.updatePart(tick(chat.id, msg.id, partID, "first"))
          yield* session.updatePart(tick(chat.id, msg.id, partID, "second"))
          yield* session.updatePart(tick(chat.id, msg.id, partID, "latest"))
          yield* Effect.sleep("350 millis")

          const rows = yield* partRows(chat.id, partID)
          expect(rows.length).toBe(1)
          expect(((rows[0]?.data as { part: SessionV1.TextPart }).part as SessionV1.TextPart).text).toBe("latest")
        }),
      ),
  )

  it.instance(
    "publishes removals immediately and discards pending snapshots (T3/R1.4)",
    () =>
      withEnv("300")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const { db } = yield* Database.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          yield* session.updatePart(tick(chat.id, msg.id, partID, "first"))
          yield* session.updatePart(tick(chat.id, msg.id, partID, "second"))
          yield* session.removePart({ sessionID: chat.id, messageID: msg.id, partID })

          const removalVisible = Effect.map(durableRows(chat.id), (rows) =>
            rows.find((row) => row.type === "message.part.removed.1"),
          )
          const stop = Date.now() + 100
          let removal: unknown = undefined
          while (removal === undefined && Date.now() < stop) {
            removal = yield* removalVisible
            if (removal === undefined) yield* Effect.sleep("5 millis")
          }
          expect(removal).toBeDefined()

          yield* Effect.sleep("350 millis")
          const updates = yield* partRows(chat.id, partID)
          expect(updates.length).toBe(0)
          const projected = yield* db
            .select()
            .from(PartTable)
            .where(eq(PartTable.id, partID))
            .all()
            .pipe(Effect.orDie)
          expect(projected.length).toBe(0)
        }),
      ),
  )

  it.instance(
    "delivers session and live delta events without delay while a snapshot is pending (T4/R1.5)",
    () =>
      withEnv("300")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const events = yield* EventV2Bridge.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          const updated = yield* Deferred.make<void>()
          const delta = yield* Deferred.make<void>()
          const unsub = yield* events.listen((event) => {
            if (event.type === SessionNs.Event.Updated.type) Deferred.doneUnsafe(updated, Effect.void)
            if (event.type === "message.part.delta") Deferred.doneUnsafe(delta, Effect.void)
            return Effect.void
          })
          yield* Effect.addFinalizer(() => unsub)

          yield* session.updatePart(tick(chat.id, msg.id, partID, "pending"))
          yield* session.touch(chat.id)
          yield* session.updatePartDelta({
            sessionID: chat.id,
            messageID: msg.id,
            partID,
            field: "text",
            delta: "x",
          })

          yield* Deferred.await(updated)
          yield* Deferred.await(delta)

          const updates = yield* partRows(chat.id, partID)
          expect(updates.length).toBe(0)

          yield* Effect.sleep("350 millis")
          const flushed = yield* partRows(chat.id, partID)
          expect(flushed.length).toBe(1)
        }),
      ),
  )

  it.instance(
    "read-modify-write sees the pending snapshot and retains its fields (T5/R1.6)",
    () =>
      withEnv("300")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          yield* session.updatePart(tick(chat.id, msg.id, partID, "chunk-1"))

          const overlay = yield* session.getPart({ sessionID: chat.id, messageID: msg.id, partID })
          expect(overlay?.type).toBe("text")
          expect(overlay?.type === "text" ? overlay.text : undefined).toBe("chunk-1")

          const other = yield* session.getPart({
            sessionID: chat.id,
            messageID: MessageID.ascending(),
            partID,
          })
          expect(other).toBeUndefined()

          const updates = yield* partRows(chat.id, partID)
          expect(updates.length).toBe(0)

          yield* session.updatePart({ ...tick(chat.id, msg.id, partID, "chunk-1"), text: "chunk-1!" })
          yield* Effect.sleep("350 millis")

          const rows = yield* partRows(chat.id, partID)
          expect(rows.length).toBe(1)
          expect(((rows[0]?.data as { part: SessionV1.TextPart }).part as SessionV1.TextPart).text).toBe("chunk-1!")
        }),
      ),
  )

  it.instance(
    "config key governs the lane window when the env is unset (T8/R3.1)",
    () =>
      withEnv(undefined)(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          for (let index = 0; index < 15; index++) {
            yield* session.updatePart(tick(chat.id, msg.id, partID, `chunk-${index}`))
            yield* Effect.sleep("10 millis")
          }
          yield* Effect.sleep("60 millis")

          const rows = yield* partRows(chat.id, partID)
          expect(rows.length).toBeGreaterThanOrEqual(3)
        }),
      ),
    { config: { experimental: { event: { part_coalesce_ms: 40 } } } as never },
  )

  it.instance(
    "env override takes precedence over the config key (T9/R3.2)",
    () =>
      withEnv("40")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          for (let index = 0; index < 15; index++) {
            yield* session.updatePart(tick(chat.id, msg.id, partID, `chunk-${index}`))
            yield* Effect.sleep("10 millis")
          }
          yield* Effect.sleep("60 millis")

          const rows = yield* partRows(chat.id, partID)
          expect(rows.length).toBeGreaterThanOrEqual(3)
        }),
      ),
    { config: { experimental: { event: { part_coalesce_ms: 300 } } } as never },
  )

  it.instance(
    "zero interval disables coalescing entirely (T10/R3.3)",
    () =>
      withEnv("0")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          yield* session.updatePart(tick(chat.id, msg.id, partID, "one"))
          yield* session.updatePart(tick(chat.id, msg.id, partID, "two"))
          yield* session.updatePart(tick(chat.id, msg.id, partID, "three"))

          const rows = yield* partRows(chat.id, partID)
          expect(rows.length).toBe(3)
          expect(rows.map((row) => ((row.data as { part: SessionV1.TextPart }).part as SessionV1.TextPart).text)).toEqual(
            ["one", "two", "three"],
          )
        }),
      ),
  )

  it.instance(
    "a zero config key also disables coalescing (T10/R3.3)",
    () =>
      withEnv(undefined)(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partID = PartID.ascending()

          yield* session.updatePart(tick(chat.id, msg.id, partID, "one"))
          yield* session.updatePart(tick(chat.id, msg.id, partID, "two"))

          const rows = yield* partRows(chat.id, partID)
          expect(rows.length).toBe(2)
        }),
      ),
    { config: { experimental: { event: { part_coalesce_ms: 0 } } } as never },
  )

  it.instance(
    "per-type counters match submitted, superseded, and flushed counts with one line per active interval (T11/R4.1)",
    () =>
      withEnv("40")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partA = PartID.ascending()
          const partB = PartID.ascending()
          // let the admission write settle so the delta window below counts
          // only this test's own submissions
          yield* Effect.sleep("60 millis")

          const before = EventCoalescing.snapshot()
          const linesBefore = yield* metricLines

          yield* session.updatePart(tick(chat.id, msg.id, partA, "a1"))
          yield* session.updatePart(tick(chat.id, msg.id, partA, "a2"))
          yield* session.updatePart(tick(chat.id, msg.id, partB, "b1"))
          yield* session.updateMessage({ ...msg, time: { ...msg.time, updated: Date.now() } })
          yield* session.updateMessage({ ...msg, time: { ...msg.time, updated: Date.now() + 1 } })
          yield* Effect.sleep("120 millis")

          const after = EventCoalescing.snapshot()
          const part = after[EventCoalescing.PART_UPDATED]
          const message = after[EventCoalescing.MESSAGE_UPDATED]
          expect(part.published - (before[EventCoalescing.PART_UPDATED]?.published ?? 0)).toBe(3)
          expect(part.coalesced - (before[EventCoalescing.PART_UPDATED]?.coalesced ?? 0)).toBe(1)
          expect(part.flushed - (before[EventCoalescing.PART_UPDATED]?.flushed ?? 0)).toBe(2)
          expect(message.published - (before[EventCoalescing.MESSAGE_UPDATED]?.published ?? 0)).toBe(2)
          expect(message.coalesced - (before[EventCoalescing.MESSAGE_UPDATED]?.coalesced ?? 0)).toBe(1)
          expect(message.flushed - (before[EventCoalescing.MESSAGE_UPDATED]?.flushed ?? 0)).toBe(1)

          yield* EventCoalescing.emit
          const linesActive = yield* metricLines
          expect(linesActive.length).toBe(linesBefore.length + 1)

          yield* EventCoalescing.emit
          const linesIdle = yield* metricLines
          expect(linesIdle.length).toBe(linesActive.length)
        }),
      ),
  )

  it.instance(
    "keeps the aggregate log dense across coalesced snapshots, removals, and session events (T12/R5.2)",
    () =>
      withEnv("40")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          const partA = PartID.ascending()
          const partB = PartID.ascending()

          yield* session.updatePart(tick(chat.id, msg.id, partA, "a1"))
          yield* session.updatePart(tick(chat.id, msg.id, partB, "b1"))
          yield* session.removePart({ sessionID: chat.id, messageID: msg.id, partID: partB })
          yield* session.touch(chat.id)
          yield* session.updatePart(tick(chat.id, msg.id, partA, "a2"), { lane: "terminal" })
          yield* Effect.sleep("120 millis")

          const rows = yield* durableRows(chat.id)
          expect(rows.length).toBeGreaterThan(0)
          for (const [index, row] of rows.entries()) {
            expect(row.seq).toBe(index)
          }
        }),
      ),
  )

  it.instance(
    "message snapshots coalesce per message id (R1.1)",
    () =>
      withEnv("300")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)

          yield* session.updateMessage({ ...msg, agent: "build-2" })
          yield* session.updateMessage({ ...msg, agent: "build-3" })
          yield* Effect.sleep("350 millis")

          const rows = yield* messageRows(chat.id, msg.id)
          expect(rows.length).toBe(1)
          expect(((rows[0]?.data as { info: { agent?: string } }).info as { agent?: string }).agent).toBe("build-3")
        }),
      ),
  )

  it.instance(
    "removing a message discards its own and its parts' pending snapshots (R1.4/E2)",
    () =>
      withEnv("300")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          // let the admission write settle so only the snapshots below are
          // pending when the removal lands
          yield* Effect.sleep("350 millis")
          const partID = PartID.ascending()

          yield* session.updatePart(tick(chat.id, msg.id, partID, "pending"))
          yield* session.updateMessage({ ...msg, agent: "build-2" })
          yield* session.removeMessage({ sessionID: chat.id, messageID: msg.id })
          yield* Effect.sleep("350 millis")

          const updates = yield* partRows(chat.id, partID)
          expect(updates.length).toBe(0)
          const messages = yield* messageRows(chat.id, msg.id)
          expect(messages.length).toBe(1)
        }),
      ),
  )

  it.instance(
    "removing a session discards its pending snapshots (R1.4)",
    () =>
      withEnv("300")(
        Effect.gen(function* () {
          const session = yield* SessionNs.Service
          const chat = yield* session.create({})
          const msg = yield* userMessage(chat.id)
          yield* Effect.sleep("350 millis")
          const partID = PartID.ascending()

          yield* session.updatePart(tick(chat.id, msg.id, partID, "pending"))
          yield* session.remove(chat.id)
          yield* Effect.sleep("350 millis")

          const updates = yield* partRows(chat.id, partID)
          expect(updates.length).toBe(0)
        }),
      ),
  )

  it.effect(
    "lane-timer failures are logged and dropped while flush stays best-effort (Error handling)",
    () =>
      Effect.gen(function* () {
        const coalescer = yield* EventCoalescer.make(
          {
            // the real publish path dies on durable-write errors (Effect.orDie),
            // so the commit failure surfaces as a defect
            publishPart: () => Effect.die(new Error("durable write failed")),
            publishMessage: () => Effect.void,
          },
          { intervalMs: 20, metricIntervalMs: 0 },
        )
        yield* Effect.gen(function* () {
          yield* coalescer.submitPart(
            { id: PartID.make("prt_test"), messageID: MessageID.make("msg_test"), sessionID: SessionID.make("ses_test"), type: "text", text: "x" },
            "intermediate",
          )
          // advance past the lane timer: the commit fails, is logged, and the
          // pending snapshot is dropped
          yield* TestClock.adjust("40 millis")
          // an empty boundary flush must not fail
          yield* coalescer.flush()

          // a fresh pending snapshot whose commit fails during the boundary
          // flush is dropped without surfacing
          yield* coalescer.submitPart(
            { id: PartID.make("prt_test2"), messageID: MessageID.make("msg_test"), sessionID: SessionID.make("ses_test"), type: "text", text: "y" },
            "terminal",
          )
          yield* coalescer.flush()
        }).pipe(Effect.scoped)
      }),
  )
})
