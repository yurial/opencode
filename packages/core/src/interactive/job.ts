export * as InteractiveJob from "./job.js"

import { Schema } from "effect"
import { ConfigInteractive } from "@opencode/schema/config/interactive"
import { Identifier } from "@opencode/schema/identifier"
import { NonNegativeInt, statics } from "../schema.js"

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

const IDSchema = Schema.String.check(Schema.isStartingWith("ijob_")).pipe(Schema.brand("InteractiveJobID"))

/**
 * Job identity: `ijob_<ascending>`. IDs are Session-scoped — the job store
 * indexes by `(sessionID, jobID)`, and a call from another Session observes
 * `unknown job`. Opaque strings to the model; they do NOT survive a runtime
 * restart (jobs are process-local records over daemon-owned processes).
 */
export const ID = IDSchema.pipe(
  statics((schema: typeof IDSchema) => {
    const create = () => schema.make("ijob_" + Identifier.ascending())
    return {
      create,
      ascending: (id?: string) => (id === undefined ? create() : schema.make(id)),
    }
  }),
)
export type ID = typeof ID.Type

// ---------------------------------------------------------------------------
// Status machine
// ---------------------------------------------------------------------------

/**
 * All job statuses. Alive statuses describe a live process:
 * - `waiting` — quiescent (no new output for the quiet window); it is the
 *   model's move (usually `interactive_write`).
 * - `running` — alive and still producing output; the result was cut at the
 *   chunk cap and elided bytes exist only in the job's output file.
 * - `timeout` — a bounded `interactive_wait` expired without exit.
 * Terminal statuses end the job: exactly one terminal record per job; terminal
 * jobs accept no stdin.
 */
export const Status = Schema.Literals(["waiting", "running", "timeout", "done", "failed", "cancelled"])
export type Status = typeof Status.Type

/** Alive statuses: the process lives and later calls may act on the job. */
export const AliveStatus = Schema.Literals(["waiting", "running", "timeout"])
export type AliveStatus = typeof AliveStatus.Type

/** Terminal statuses: `done` (exit 0), `failed` (non-zero exit, signal, spawn failure), `cancelled` (killed with a reason). */
export const TerminalStatus = Schema.Literals(["done", "failed", "cancelled"])
export type TerminalStatus = typeof TerminalStatus.Type

export const isTerminal = (status: Status): status is TerminalStatus =>
  status === "done" || status === "failed" || status === "cancelled"

/**
 * Why a job was cancelled. `model` — explicit `interactive_cancel`;
 * `exchanges` — exchange budget exhausted (auto-cancel); `lifetime` — lifetime
 * reaper; `interrupt` — the user interrupted the drain that had a call in
 * flight on the job; `session-close` — runtime shutdown.
 */
export const CancelReason = Schema.Literals(["model", "exchanges", "lifetime", "interrupt", "session-close"])
export type CancelReason = typeof CancelReason.Type

/**
 * Which settle boundary cut the in-flight result:
 * `exit`, `quiescence` (quiet window elapsed), `chunk-cap` (result reached
 * `tool_output` bounds), `deadline` (bounded wait expired), `killed`
 * (cancelled or lifetime-reaped). `interactive_cancel` settles after the kill
 * completes rather than at a boundary.
 */
export type SettleBoundary = "exit" | "quiescence" | "chunk-cap" | "deadline" | "killed"

// ---------------------------------------------------------------------------
// Delivery cursor
// ---------------------------------------------------------------------------

/**
 * Offset into a job's decoded combined (merged PTY) output. Monotonic: it
 * advances to the current end even when a chunk is cut, so elided bytes are
 * never re-embedded in later results — they exist only in the output file.
 */
export type Cursor = number

// ---------------------------------------------------------------------------
// Shared structured result
// ---------------------------------------------------------------------------

/**
 * The one output shape every method returns. `output` is the new output since
 * the previous result (may be ""); `outputPath` always names the managed file
 * with the full combined output so far; `exit` is present iff status is
 * `done` | `failed`; `reason` iff `cancelled`; `exchanges` /
 * `exchangesRemaining` report the per-job exchange budget state. Cancel does
 * not increment `exchanges`.
 */
export const Result = Schema.Struct({
  jobID: Schema.String,
  status: Status,
  output: Schema.String,
  truncated: Schema.Boolean,
  outputPath: Schema.String,
  exit: Schema.optionalKey(Schema.Number),
  reason: Schema.optionalKey(CancelReason),
  exchanges: NonNegativeInt,
  exchangesRemaining: NonNegativeInt,
}).annotate({ identifier: "InteractiveJobResult" })
export type Result = typeof Result.Type

// ---------------------------------------------------------------------------
// Budget defaults
// ---------------------------------------------------------------------------

/** Default `interactive.max_jobs`. */
export const DEFAULT_MAX_JOBS = 3
/** Default `interactive.max_exchanges`. */
export const DEFAULT_MAX_EXCHANGES = 20
/** Default `interactive.quiet_window_ms`. */
export const DEFAULT_QUIET_WINDOW_MS = 500
/** Default `interactive.wait_timeout_ms`. */
export const DEFAULT_WAIT_TIMEOUT_MS = 120_000
/** Default job lifetime. */
export const DEFAULT_JOB_LIFETIME_MS = 900_000
/** Default `interactive.max_spool_bytes`. */
export const DEFAULT_MAX_SPOOL_BYTES = 8_388_608
/** Hard caps re-exported from the config schema for convenience. */
export const MAX_WAIT_TIMEOUT_MS = ConfigInteractive.MAX_WAIT_TIMEOUT_MS
/** Hard cap on the job lifetime in ms. */
export const MAX_JOB_LIFETIME_MS = ConfigInteractive.MAX_JOB_LIFETIME_MS
