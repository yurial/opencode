export * as ConfigExperimental from "./experimental"

import { Schema } from "effect"
import { Catalog } from "../catalog"
import { NonNegativeInt } from "../schema"
import { Policy as PolicyV2 } from "../policy"

// Each core domain exports the policy actions it supports. Adding an action to
// this union makes it valid in authored config while keeping Policy generic.
export const PolicyAction = Schema.Union([Catalog.PolicyActions])

export class Policy extends Schema.Class<Policy>("ConfigV2.Experimental.Policy")({
  ...PolicyV2.Info.fields,
  action: PolicyAction,
}) {}

/**
 * Durable event log publication settings (specs/event-coalescing.md,
 * Configuration): the coalescing interval for the V1 snapshot lanes and the
 * V2 tool-progress cadence; `0` disables coalescing. Mirrored in the V1
 * experimental block as `experimental.event.part_coalesce_ms` with the
 * `OPENCODE_EVENT_PART_COALESCE_MS` environment override.
 */
export const EventCoalescing = Schema.Struct({
  part_coalesce_ms: NonNegativeInt.pipe(Schema.optional).annotate({
    description:
      "Coalescing interval in milliseconds for durable snapshot publication and the V2 tool-progress cadence; 0 disables coalescing. Environment override: OPENCODE_EVENT_PART_COALESCE_MS.",
  }),
})

export class Experimental extends Schema.Class<Experimental>("ConfigV2.Experimental")({
  policies: Policy.pipe(Schema.Array, Schema.optional),
  event: EventCoalescing.pipe(Schema.optional),
}) {}
