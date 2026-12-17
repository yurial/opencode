export * as ConfigInteractive from "./interactive.js"

import { Schema } from "effect"
import { optional, PositiveInt } from "../schema.js"

/** `interactive_wait` deadline hard cap in ms. */
export const MAX_WAIT_TIMEOUT_MS = 600_000
/** Job lifetime hard cap in ms. */
export const MAX_JOB_LIFETIME_MS = 3_600_000

/**
 * `interactive.*` config keys for the interactive tool family
 * (`interactive_start`/`write`/`wait`/`cancel`). All keys are optional; defaults
 * are applied by the governor, not here — matching `ConfigToolOutput`. Per-result
 * chunk bounds intentionally reuse `tool_output.{max_lines,max_bytes}`.
 */
export class Info extends Schema.Class<Info>("Config.Interactive")({
  max_jobs: PositiveInt.pipe(optional).annotate({
    description: "Maximum live interactive jobs per session (default 3)",
  }),
  max_exchanges: PositiveInt.pipe(optional).annotate({
    description: "Settled interactive results per job before auto-cancel (default 20)",
  }),
  quiet_window_ms: PositiveInt.pipe(optional).annotate({
    description: "Milliseconds of zero new output before an alive job counts as waiting (default 500)",
  }),
  wait_timeout_ms: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_WAIT_TIMEOUT_MS))
    .pipe(optional)
    .annotate({
      description: `Default interactive_wait deadline in ms (default 120000, max ${MAX_WAIT_TIMEOUT_MS})`,
    }),
  default_timeout_ms: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_JOB_LIFETIME_MS))
    .pipe(optional)
    .annotate({
      description: `Default job lifetime in ms (default 900000, max ${MAX_JOB_LIFETIME_MS})`,
    }),
  max_spool_bytes: PositiveInt.pipe(optional).annotate({
    description: "Job output file cap in bytes; past the cap the file stops growing (default 8388608)",
  }),
}) {}
