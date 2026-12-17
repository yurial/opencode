import { FSUtil } from "@opencode/util/fs-util"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SessionRequestDump } from "@opencode/core/session/request-dump"
import { Session } from "@opencode/core/session"
import { InvalidRequestError, UnknownError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import path from "path"
import { locationErrors } from "../../location"
import { missingSession } from "../session-error"

/** `requestDump.create` in the `server.experimental` group. */
export const makeRequestDump = Effect.gen(function* () {
  const fsx = yield* FSUtil.Service
  const locations = yield* LocationServiceMap.Service
  const sessions = yield* Session.Service

  // The dump rebuilds in the Session's own instance, so a relative target resolves against the
  // Session's Location directory.
  const rebuild = (location: Location.Ref, sessionID: Session.ID) =>
    Effect.gen(function* () {
      const dump = yield* SessionRequestDump.Service
      return yield* dump.dump(sessionID)
    }).pipe(Effect.provide(locations.get(location)))

  return {
    create: (payload: { readonly sessionID: Session.ID; readonly path: string }) =>
      Effect.gen(function* () {
        // open(2) semantics: a relative path resolves against the Session's Location directory and
        // an absolute path is used as-is anywhere the server process can write. A path containing
        // `~` in any position is rejected — a deliberate choice against ambiguous literal tilde
        // paths; no tilde expansion is performed.
        if (payload.path.includes("~"))
          return yield* new InvalidRequestError({
            message: "A dump path must not contain ~",
            field: "path",
          })
        const session = yield* sessions
          .get(payload.sessionID)
          .pipe(Effect.catchTag("Session.NotFoundError", (error) => Effect.fail(missingSession(error))))
        const file = path.resolve(session.location.directory, payload.path)
        const body = yield* rebuild(session.location, payload.sessionID).pipe(
          locationErrors,
          Effect.catchTags({
            "Session.NotFoundError": (error) => Effect.fail(missingSession(error)),
            "SessionRequestDumpError": (error) =>
              new InvalidRequestError({ message: error.message, kind: "request-dump" }),
          }),
        )
        yield* fsx.writeWithDirs(file, body).pipe(
          Effect.mapError(
            (cause) =>
              new UnknownError({
                message: `Failed to write the request dump: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          ),
        )
        return { path: payload.path, bytes: Buffer.byteLength(body) }
      }),
  }
})
