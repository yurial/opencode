import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."

const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.primeTime.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    // The routes share the `server.experimental` group; tag them on their own.
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

/** Process-wide prime-time enforcement state. */
export const PrimeTimeState = Schema.Struct({ enabled: Schema.Boolean }).annotate({
  identifier: "Experimental.PrimeTimeState",
})

export const PrimeTimeSwitchPayload = Schema.Struct({ enabled: Schema.Boolean }).annotate({
  identifier: "Experimental.PrimeTimeSwitchPayload",
})

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const PrimeTimeEndpoints = [
  HttpApiEndpoint.get("primeTime.get", "/api/experimental/prime-time", {
    success: PrimeTimeState,
  }).annotateMerge(
    annotations(
      "get",
      "Get prime-time enforcement state",
      "Get whether prime-time enforcement is currently enabled for this OpenCode server process.",
    ),
  ),
  HttpApiEndpoint.post("primeTime.switch", "/api/experimental/prime-time/switch", {
    payload: PrimeTimeSwitchPayload,
    success: PrimeTimeState,
  }).annotateMerge(
    annotations(
      "switch",
      "Switch prime-time enforcement",
      "Enable or disable prime-time enforcement for this OpenCode server process and return the new state.",
    ),
  ),
]
