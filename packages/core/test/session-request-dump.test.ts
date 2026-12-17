import { describe, expect, test } from "bun:test"
import { AI, ai, type HttpMiddleware } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { Effect, Layer, Stream } from "effect"
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { languageModel } from "../../ai/test/lib/model"
import { it } from "./lib/effect"
import { wireBody } from "../src/session/request-dump"

const model = languageModel({
  id: "capture-model",
  provider: "fake",
  api: ChatCompletions.with({ baseURL: "https://capture.test/v1", metadataKey: "openai" }),
})

describe("session request dump capture", () => {
  it.effect("captures the serialized provider request body without sending it", () =>
    Effect.gen(function* () {
      const sent: Array<string> = []
      const captured: { body?: string } = {}
      const capture: HttpMiddleware = (request) =>
        Effect.sync(() => {
          const body = wireBody(request.body)
          if (body !== undefined) captured.body = body
          return HttpClientResponse.fromWeb(request, new Response("captured", { status: 400 }))
        })
      // The capture middleware answers before the transport, so the HTTP client under the executor
      // must never see a request. This is the boundary `SessionRequestDump.dump` replays through.
      const llm = yield* AI.Service.pipe(
        Effect.provide(
          AI.layer.pipe(
            Layer.provide(
              Layer.effect(
                HttpClient.HttpClient,
                Effect.gen(function* () {
                  const base = yield* HttpClient.HttpClient
                  return HttpClient.mapRequest(base, (request) => {
                    sent.push(request.url)
                    return request
                  })
                }),
              ).pipe(Layer.provide(FetchHttpClient.layer)),
            ),
          ),
        ),
      )
      yield* llm.stream(ai.request({ model, prompt: "Hello capture" })).pipe(
        AI.withMiddleware(capture),
        Stream.runDrain,
        Effect.ignore,
      )

      expect(sent).toEqual([])
      expect(captured.body).toBeDefined()
      const parsed = JSON.parse(captured.body!)
      expect(parsed.model).toBe("capture-model")
      expect(parsed.stream).toBe(true)
      expect(parsed.messages.at(-1)).toMatchObject({ role: "user", content: "Hello capture" })
    }),
  )
})

describe("wireBody", () => {
  test("reads the retained text of a byte body verbatim", () => {
    const request = HttpClientRequest.post("https://capture.test").pipe(HttpClientRequest.bodyText('{"b":2}'))
    expect(request.body._tag).toBe("Uint8Array")
    expect(wireBody(request.body)).toBe('{"b":2}')
  })

  test("reads a raw string body verbatim", () => {
    expect(wireBody(HttpBody.raw('{"a":1}', { contentType: "application/json" }))).toBe('{"a":1}')
  })

  test("refuses bodies it cannot replay faithfully", () => {
    expect(wireBody(HttpBody.empty)).toBeUndefined()
    expect(wireBody(HttpBody.raw({ not: "a string" }, { contentType: "application/json" }))).toBeUndefined()
  })
})
