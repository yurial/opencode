import { expect } from "bun:test"
import { AIHttpClient, aiHttpClient } from "@opencode/core/effect/app-node-platform"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import os from "os"
import path from "node:path"
import { Session } from "@opencode/schema/session"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const modelRef = { providerID: "test", id: "test-model" }

// The provider requests an honest dump must never send: every one of them fails loudly here, and
// the counter stays at zero because the capture boundary answers before the transport.
const countedProviderHttp = (counter: { requests: number }) =>
  aiHttpClient.replace(
    makeGlobalNode({
      service: AIHttpClient,
      layer: Layer.effect(
        AIHttpClient,
        Effect.gen(function* () {
          const base = yield* HttpClient.HttpClient
          // Count and let the request fly: the provider baseURL is a dead port, so a leaked send
          // fails on its own while the counter records it.
          return HttpClient.mapRequest(base, (request) => {
            counter.requests++
            return request
          })
        }),
      ).pipe(Layer.provide(FetchHttpClient.layer)),
      deps: [],
    }),
  )

const fixture = (counter: { requests: number }) =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-request-dump-")).path
    const handler = yield* ServerFetch.make(
      {
        app: { version: "test" },
        database: { path: `${dir}/opencode.db` },
        config: {
          directory: dir,
          content: JSON.stringify({
            providers: {
              test: {
                name: "Test",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "http://127.0.0.1:1/v1", apiKey: "test-key" },
                models: {
                  [modelRef.id]: {
                    name: "Test model",
                    limit: { context: 200_000, output: 32_000 },
                    cost: { input: 1, output: 2 },
                  },
                },
              },
            },
          }),
        },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      { overrides: [countedProviderHttp(counter)] },
    )
    const post = (pathname: string, body?: unknown) => {
      // Every request runs in the fixture's own instance, so imported sessions and dumps resolve
      // against this directory, never the test process's cwd.
      const url = new URL(`http://opencode.local${pathname}`)
      url.searchParams.set("location[directory]", dir)
      return Effect.promise(async () => {
        const response = await handler(
          new Request(url, {
            method: body === undefined ? "GET" : "POST",
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return { status: response.status, json: (await response.json()) as Record<string, any> }
      })
    }
    const created = yield* post("/api/session", { title: "dump", location: { directory: dir } })
    expect(created.status).toBe(200)
    // The import seeds a fresh session shaped like the created one, so its messages carry the
    // template's Location (where relative dump targets resolve).
    const sessionID = Session.ID.create()
    const seed = (messages: ReadonlyArray<Record<string, unknown>>) =>
      post("/api/experimental/session/import", {
        info: { ...created.json.data, id: sessionID },
        messages,
        location: { directory: dir },
      }).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            if (response.status !== 200) throw new Error(`seed failed: ${JSON.stringify(response.json)}`)
          }),
        ),
      )

    return { dir, handler, post, sessionID, seed }
  })

const user = (id: string, text: string) => ({ id, type: "user", text, time: { created: 1 } })
const assistant = (id: string, text: string, time: number) => ({
  id,
  type: "assistant",
  agent: "build",
  model: modelRef,
  content: [{ type: "text", text }],
  finish: "stop",
  time: { created: time, completed: time + 1 },
})

const transcript = (messages: ReadonlyArray<{ role: string; content: unknown }>) =>
  messages.flatMap((message) =>
    message.role !== "system" && typeof message.content === "string"
      ? [{ role: message.role, content: message.content }]
      : [],
  )

it.live("dumps the last provider request body without contacting the provider", () =>
  Effect.gen(function* () {
    const counter = { requests: 0 }
    const fx = yield* fixture(counter)
    // Two completed turns: the dump replays the request that produced the SECOND assistant — the
    // projection strictly before it, which still holds the first exchange but not the second reply.
    yield* fx.seed([
      user("msg_user1", "hello"),
      assistant("msg_assistant1", "first reply", 2),
      user("msg_user2", "second question"),
      assistant("msg_assistant2", "second reply", 4),
    ])

    const before = yield* fx.post(`/api/session/${fx.sessionID}/message?order=asc`)
    const response = yield* fx.post("/api/experimental/request-dump", {
      sessionID: fx.sessionID,
      path: "dump/request.json",
    })
    expect(response.status).toBe(200)
    expect(response.json).toEqual({ path: "dump/request.json", bytes: expect.any(Number) })

    const body = yield* Effect.promise(() => fs.readFile(path.join(fx.dir, "dump/request.json"), "utf8"))
    const parsed = JSON.parse(body)
    expect(parsed.model).toBe(modelRef.id)
    expect(parsed.stream).toBe(true)
    expect(Array.isArray(parsed.messages)).toBe(true)
    const messages = transcript(parsed.messages)
    // System first, then the history strictly before the newest assistant row.
    expect(parsed.messages[0].role).toBe("system")
    expect(parsed.messages[0].content).toContain("OpenCode")
    expect(messages).toHaveLength(3)
    expect(messages[0]).toEqual({ role: "user", content: "hello" })
    expect(messages[1]).toEqual({ role: "assistant", content: "first reply" })
    expect(messages[2]).toEqual({ role: "user", content: "second question" })
    expect(response.json.bytes).toBe(Buffer.byteLength(body))

    // The dump is a dry run: no message rows and no provider traffic.
    const after = yield* fx.post(`/api/session/${fx.sessionID}/message?order=asc`)
    expect(after.json).toEqual(before.json)
    expect(counter.requests).toBe(0)
  }).pipe(Effect.scoped),
)

it.live("writes to an absolute path outside the workspace", () =>
  Effect.gen(function* () {
    const counter = { requests: 0 }
    const fx = yield* fixture(counter)
    yield* fx.seed([user("msg_user1", "hello"), assistant("msg_assistant1", "hi there", 2)])
    const outside = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "opencode-test-dump-outside-"))),
      (dir) => Effect.promise(() => fs.rm(dir, { recursive: true, force: true })),
    )
    const target = path.join(outside, "dump.json")
    const response = yield* fx.post("/api/experimental/request-dump", { sessionID: fx.sessionID, path: target })
    expect(response.status).toBe(200)
    expect(response.json.path).toBe(target)
    const body = yield* Effect.promise(() => fs.readFile(target, "utf8"))
    expect(JSON.parse(body).model).toBe(modelRef.id)
    expect(response.json.bytes).toBe(Buffer.byteLength(body))
    expect(counter.requests).toBe(0)
  }).pipe(Effect.scoped),
)

it.live("overwrites an existing dump file", () =>
  Effect.gen(function* () {
    const counter = { requests: 0 }
    const fx = yield* fixture(counter)
    yield* fx.seed([user("msg_user1", "hello"), assistant("msg_assistant1", "hi there", 2)])
    yield* Effect.promise(() => fs.mkdir(path.join(fx.dir, "dump"), { recursive: true }))
    yield* Effect.promise(() => fs.writeFile(path.join(fx.dir, "dump/request.json"), "sentinel"))
    const response = yield* fx.post("/api/experimental/request-dump", {
      sessionID: fx.sessionID,
      path: "dump/request.json",
    })
    expect(response.status).toBe(200)
    const body = yield* Effect.promise(() => fs.readFile(path.join(fx.dir, "dump/request.json"), "utf8"))
    expect(body).not.toBe("sentinel")
    expect(JSON.parse(body).model).toBe(modelRef.id)
    expect(counter.requests).toBe(0)
  }).pipe(Effect.scoped),
)

it.live("answers 404 for an unknown session and 400 for a session without assistant rows", () =>
  Effect.gen(function* () {
    const counter = { requests: 0 }
    const fx = yield* fixture(counter)
    const unknown = yield* fx.post("/api/experimental/request-dump", {
      sessionID: "ses_dc99b02a4ffewLjRLvd2CpSsmr",
      path: "dump/x.json",
    })
    expect(unknown.status).toBe(404)
    expect(unknown.json._tag).toBe("SessionNotFoundError")

    yield* fx.seed([user("msg_user1", "hello")])
    const noAssistant = yield* fx.post("/api/experimental/request-dump", {
      sessionID: fx.sessionID,
      path: "dump/x.json",
    })
    expect(noAssistant.status).toBe(400)
    expect(noAssistant.json._tag).toBe("InvalidRequestError")
    expect(counter.requests).toBe(0)
  }).pipe(Effect.scoped),
)

it.live("rejects tilde paths without writing anything", () =>
  Effect.gen(function* () {
    const counter = { requests: 0 }
    const fx = yield* fixture(counter)
    yield* fx.seed([user("msg_user1", "hello"), assistant("msg_assistant1", "hi there", 2)])
    for (const target of ["~/x.json", "dump/file~x.json", "~"]) {
      const response = yield* fx.post("/api/experimental/request-dump", { sessionID: fx.sessionID, path: target })
      expect(response.status).toBe(400)
      expect(response.json._tag).toBe("InvalidRequestError")
    }
    // Rejected before any open(2) resolution: the workspace holds no tilde paths.
    const entries = yield* Effect.promise(() => fs.readdir(fx.dir, { recursive: true }))
    expect(entries.filter((entry) => entry.includes("~"))).toEqual([])
    expect(counter.requests).toBe(0)
  }).pipe(Effect.scoped),
)
