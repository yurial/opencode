import { PrimeTime } from "@opencode/core/prime-time"
import { Effect } from "effect"

/** `primeTime.*` in the `server.experimental` group. Process-wide: the toggle spans every Location of this process. */
export const makePrimeTime = Effect.gen(function* () {
  return {
    get: () => Effect.succeed({ enabled: PrimeTime.isEnforced() }),
    switch: (payload: { readonly enabled: boolean }) =>
      Effect.sync(() => {
        PrimeTime.setEnforced(payload.enabled)
        return { enabled: PrimeTime.isEnforced() }
      }),
  }
})
