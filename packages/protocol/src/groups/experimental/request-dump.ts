import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { Session } from "@opencode/schema/session"
import {
  InvalidRequestError,
  LocationNotFoundError,
  SessionNotFoundError,
  UnknownError,
} from "../../errors.js"

/** Asks the server to rebuild the session's last main LLM request body and write it to `path`. */
export const RequestDumpPayload = Schema.Struct({
  sessionID: Session.ID,
  path: Schema.String,
}).annotate({ identifier: "Experimental.RequestDumpPayload" })

/** The written dump file path and its size in bytes. */
export const RequestDumpResult = Schema.Struct({
  path: Schema.String,
  bytes: Schema.Number,
}).annotate({ identifier: "Experimental.RequestDumpResult" })

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const RequestDumpEndpoint = HttpApiEndpoint.post(
  "requestDump.create",
  "/api/experimental/request-dump",
  {
    payload: RequestDumpPayload,
    success: RequestDumpResult,
    error: [InvalidRequestError, LocationNotFoundError, SessionNotFoundError, UnknownError],
  },
).annotateMerge(
  OpenApi.annotations({
    identifier: "experimental.requestDump.create",
    summary: "Dump the last provider request body",
    description:
      "Rebuild the body of the session's last main LLM request from current state without contacting the provider, and write it as raw JSON to a file. Paths follow open(2) semantics: relative paths resolve against the Location directory, absolute paths are used as-is anywhere the server process can write; any path containing ~ is rejected. Experimental: may change without compatibility guarantees.",
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  }),
)
