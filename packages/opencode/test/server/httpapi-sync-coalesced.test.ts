import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { PartTable } from "@opencode-ai/core/session/sql"
import { Effect, Layer } from "effect"
import { eq } from "drizzle-orm"
import { MessageID, PartID } from "../../src/session/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Session } from "@/session/session"
import { SyncPaths } from "../../src/server/routes/instance/httpapi/groups/sync"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(Layer.mergeAll(LayerNode.compile(LayerNode.group([Session.node, Database.node])), httpApiLayer))

type HistoryRow = {
  id: string
  aggregate_id: string
  seq: number
  type: string
  data: Record<string, unknown>
}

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

const headers = (directory: string) => ({
  "x-opencode-directory": directory,
  "content-type": "application/json",
})

const postReplay = (directory: string, events: HistoryRow[]) =>
  requestInDirectory(SyncPaths.replay, directory, {
    method: "POST",
    headers: headers(directory),
    body: JSON.stringify({
      directory,
      events: events.map((row) => ({
        id: row.id,
        aggregateID: row.aggregate_id,
        seq: row.seq,
        type: row.type,
        data: row.data,
      })),
    }),
  })

const postHistory = (directory: string) =>
  requestInDirectory(SyncPaths.history, directory, {
    method: "POST",
    headers: headers(directory),
    body: JSON.stringify({}),
  })

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("coalesced history replay", () => {
  it.instance(
    "replaying a coalesced aggregate history succeeds idempotently (T13/R5.3)",
    () =>
      withEnv("40")(
        Effect.gen(function* () {
          const tmp = yield* TestInstance
          const session = yield* Session.use.create({ title: "coalesced-replay" })
          const { db } = yield* Database.Service

          const messageID = MessageID.ascending()
          yield* Session.use.updateMessage({
            id: MessageID.make(messageID),
            role: "user",
            sessionID: session.id,
            agent: "build",
            model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
            time: { created: Date.now() },
          })

          const partID = PartID.ascending()
          for (let index = 0; index < 6; index++) {
            yield* Session.use.updatePart({
              id: PartID.make(partID),
              messageID: MessageID.make(messageID),
              sessionID: session.id,
              type: "text",
              text: `chunk-${index}`,
            })
            yield* Effect.sleep("10 millis")
          }
          yield* Session.use.updatePart(
            {
              id: PartID.make(partID),
              messageID: MessageID.make(messageID),
              sessionID: session.id,
              type: "text",
              text: "final",
            },
            { lane: "terminal" },
          )
          yield* Effect.sleep("120 millis")

          const history = yield* postHistory(tmp.directory)
          expect(history.status).toBe(200)
          const rows = (yield* history.json) as HistoryRow[]
          const aggregate = rows.filter((row) => row.aggregate_id === session.id)
          expect(aggregate.length).toBeGreaterThan(0)
          expect(aggregate.some((row) => row.type.startsWith("message.part.updated"))).toBe(true)

          const partsBefore = yield* db
            .select()
            .from(PartTable)
            .where(eq(PartTable.id, PartID.make(partID)))
            .all()
            .pipe(Effect.orDie)
          expect(partsBefore.length).toBe(1)

          const first = yield* postReplay(tmp.directory, aggregate)
          expect(first.status).toBe(200)
          expect(yield* first.json).toEqual({ sessionID: session.id })

          const second = yield* postReplay(tmp.directory, aggregate)
          expect(second.status).toBe(200)

          const partsAfter = yield* db
            .select()
            .from(PartTable)
            .where(eq(PartTable.id, PartID.make(partID)))
            .all()
            .pipe(Effect.orDie)
          expect(partsAfter).toEqual(partsBefore)
        }),
      ),
  )
})
