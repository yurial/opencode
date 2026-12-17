export * as SessionRequestDump from "./request-dump.js"

import { AI, Message } from "@opencode/ai/effect"
import type { HttpMiddleware } from "@opencode/ai/effect"
import { and, desc, eq } from "drizzle-orm"
import { Context, Effect, Layer, Schema, Stream } from "effect"
import { HttpBody, HttpClientResponse } from "effect/http"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Agent } from "../agent.js"
import { aiClient } from "../effect/app-node-platform.js"
import { Database } from "../database/database.js"
import { Location } from "../location.js"
import { NotFoundError as SessionNotFound } from "./error.js"
import { Plugin } from "../plugin.js"
import { SessionContext } from "./context.js"
import { SessionCompaction } from "./compaction.js"
import { SessionHistory } from "./history.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionMessageTable } from "./sql.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { MAX_STEPS_PROMPT } from "./runner/llm.js"

/**
 * Raised when the provider request body of a session's last main LLM step cannot be rebuilt.
 * `detail` names the failing stage; `cause` carries the underlying error when one exists. The
 * rebuild is a dry run: no session state is written and the provider is never contacted, so a
 * failure leaves nothing behind.
 */
export class DumpError extends Schema.TaggedError<DumpError>()("SessionRequestDumpError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Failed to dump provider request: ${this.detail}`
  }
}

/**
 * The wire body a request carries, when it is plain JSON text the dump can write verbatim.
 * Compressed or structured bodies (`content-encoding`, multipart) return undefined, the same
 * refusal the dump gives a transport it cannot replay faithfully.
 */
export const wireBody = (body: HttpBody.HttpBody): string | undefined => {
  if (body._tag === "Raw") return typeof body.body === "string" ? body.body : undefined
  if (body._tag === "Uint8Array") return body.text
  return undefined
}

export interface Interface {
  /**
   * Rebuilds the provider request body of the session's last main LLM step (the step that produced
   * the newest assistant row) and returns it as the raw JSON string — byte-for-byte what the battle
   * path would send as the HTTP request body.
   *
   * Contract:
   * - The input is reconstructed from the session projection strictly before the newest assistant
   *   row (each step continues from reloaded history), with the model and agent taken from that
   *   assistant row, and goes through the same preparation the runner uses
   *   (`SessionModelRequest.baseTranscript` + `SessionContext.request.primary`).
   * - The body is captured at the HTTP boundary (`AI.withMiddleware`): the replay runs the exact
   *   `AI.Service.stream` pipeline, but its middleware answers without calling the transport, so no
   *   network request is sent and the serialized body is taken from the outgoing request.
   * - Nothing is written: no messages, events, or DB rows change. The provider is never contacted.
   * - Small calls (title, summary) create no assistant rows and are therefore never dumped.
   * - Accuracy caveats: the dump reflects the CURRENT session/config/plugin state, so it may differ
   *   from the body originally sent if that state changed in between. The tool-loop step number
   *   (only relevant for finite-steps agents at their allowance ceiling) is reconstructed from
   *   assistant rows after the last idle marker and is approximate after a mid-run auto-compaction.
   *
   * Errors: `Session.NotFoundError` — the session is unknown or not in this Location;
   * {@link DumpError} — no assistant row exists yet, the recorded agent/model is no longer
   * resolvable, the model routes over a WebSocket transport, or the body could not be captured.
   */
  readonly dump: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<string, DumpError | SessionNotFound>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRequestDump") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    const agents = yield* Agent.Service
    const db = (yield* Database.Service).db
    const llm = yield* AI.Service
    const plugins = yield* Plugin.Service
    // The instance is bound to one Location, so the directory the service captures at build time
    // is the one every dump in this instance resolves against.
    const location = yield* Location.Service

    const dump = Effect.fn("SessionRequestDump.dump")(function* (sessionID: SessionSchema.ID) {
      // The rebuild reads the agents, tools and hooks the plugins registered, so it sees the same
      // settled state a runner step would.
      yield* plugins.awaitActivation
      const session = yield* store.get(sessionID)
      if (!session) return yield* new SessionNotFound({ sessionID })
      // This service lives in one Location; a session from another one is not dumpable here.
      if (session.location.directory !== location.directory || session.location.workspaceID !== location.workspaceID)
        return yield* new SessionNotFound({ sessionID })

      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      if (!row) return yield* new DumpError({ detail: `session ${sessionID} has no model requests to dump` })
      const last = yield* SessionHistory.decodeMessageRow(row).pipe(
        Effect.catch((cause) => new DumpError({ detail: `assistant row ${row.id} is unreadable`, cause })),
      )
      // The query filters to assistant rows; the decode result narrows the same way.
      if (last.type !== "assistant") return yield* new DumpError({ detail: `row ${row.id} is not an assistant row` })

      const agent = yield* agents.get(last.agent)
      if (!agent) return yield* new DumpError({ detail: `agent not found: "${last.agent}"` })
      const model = yield* context
        .resolveModel({ ...session, model: last.model }, { kind: "primary", agent: last.agent })
        .pipe(
          Effect.mapError(
            (cause) =>
              new DumpError({
                detail: `model not available: ${last.model.providerID}/${last.model.id}`,
                cause,
              }),
          ),
        )
      // WebSocket-transport models dispatch over the session's socket pool instead of an HTTP
      // request, so the capture boundary can never see their body.
      if (model.transport === "websocket")
        return yield* new DumpError({
          detail: `${model.ref.providerID}/${model.ref.id} routes over the WebSocket transport and cannot be captured`,
        })

      const selection = yield* context.select(sessionID).pipe(
        Effect.mapError((cause) => new DumpError({ detail: "context selection failed", cause })),
      )
      // The read-only assembly the runner's step reload mirrors (`preview` never prepares or writes
      // instruction state), cut at the newest assistant row: everything the step continued from.
      const history = yield* SessionHistory.preview(db, sessionID, selection.instructions, model).pipe(
        Effect.catch((cause) => new DumpError({ detail: "history assembly failed", cause })),
      )
      const index = history.messages.findIndex((message) => message.id === last.id)
      const messages =
        index === -1 && last.time.completed === undefined
          ? // An unsettled newest assistant is still streaming or died mid-step; the preview already
            // ends right before it.
            history.messages
          : index === -1
            ? yield* new DumpError({
                detail: `the request context of ${last.id} is no longer part of the ${sessionID} projection`,
              })
            : history.messages.slice(0, index)
      if (messages.length === 0)
        return yield* new DumpError({
          detail: `the request context of ${last.id} is no longer part of the ${sessionID} projection`,
        })

      // Loop step reconstruction: every iteration that produces an assistant row consumes one step
      // since the last idle marker, so the dumped step is the prior count plus one. Approximate
      // after a mid-run auto-compaction, whose overflow iteration leaves no assistant row behind.
      const turnStart = messages.findLastIndex((message) => message.type === "idle")
      const step = messages.slice(turnStart + 1).filter((message) => message.type === "assistant").length + 1
      const stepLimitReached = agent.steps !== undefined && step >= agent.steps

      const attachmentPaths = yield* context.attachmentPaths(messages)
      const transcript = SessionModelRequest.baseTranscript({
        agent,
        model,
        tools: selection.tools,
        initial: history.initial,
        messages,
        attachmentPaths,
      })
      const estimate = SessionCompaction.estimatePrompt({
        session,
        agent: { ...selection.agent, info: agent },
        model,
        initial: history.initial,
        messages,
        tools: selection.tools,
        attachmentPaths,
      })
      const prepared = yield* context.request
        .primary({
          session,
          agent: last.agent,
          model,
          tools: selection.tools,
          system: transcript.system,
          messages: [...transcript.messages, ...(stepLimitReached ? [Message.assistant(MAX_STEPS_PROMPT)] : [])],
          inputTokens: estimate,
        })
        .pipe(Effect.mapError((cause) => new DumpError({ detail: "request preparation failed", cause })))

      // The capture middleware answers before the transport, so the stream always fails after the
      // request was serialized and no socket is ever opened.
      const captured: { body?: string } = {}
      const capture: HttpMiddleware = (request) =>
        Effect.sync(() => {
          const body = wireBody(request.body)
          if (body !== undefined) captured.body = body
          return HttpClientResponse.fromWeb(
            request,
            new Response("request body captured", { status: 400, headers: { "content-type": "text/plain" } }),
          )
        })
      yield* llm
        .stream(prepared.request, prepared.options)
        .pipe(
          Stream.provideContext(prepared.context ?? Context.empty()),
          AI.withMiddleware(capture),
          Stream.runDrain,
          Effect.ignore,
        )
      if (captured.body === undefined)
        return yield* new DumpError({ detail: "the provider never serialized a plain-text request body" })
      return captured.body
    })

    return Service.of({ dump })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [SessionContext.node, SessionStore.node, Agent.node, Database.node, Location.node, aiClient, Plugin.node],
})
