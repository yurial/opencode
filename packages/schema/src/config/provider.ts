export * as ConfigProvider from "./provider.js"

import { Schema, Struct } from "effect"
import { Money } from "../money.js"
import {
  Capabilities,
  Compatibility,
  Family,
  ID,
  ISO_TIME_OF_DAY,
  Model,
  PrimeTimeDay,
  Realtime,
  Type,
  VariantID,
} from "../model.js"
import { ProviderCompatibility } from "../model-compatibility.js"
import { Provider } from "../provider.js"
import { optional } from "../schema.js"

export const Settings = Schema.StructWithRest(Schema.Struct(Provider.Settings.schema.fields), [
  Schema.Record(Schema.String, Schema.UndefinedOr(Schema.Json)),
]).annotate({ identifier: "Config.Provider.Settings" })
export type Settings = typeof Settings.Type

export const ModelSettings = Schema.StructWithRest(Schema.Struct(Model.Settings.schema.fields), [
  Schema.Record(Schema.String, Schema.UndefinedOr(Schema.Json)),
]).annotate({ identifier: "Config.Model.Settings" })
export type ModelSettings = typeof ModelSettings.Type

const JsonRecord = Schema.Record(Schema.String, Schema.Json)

export const Overlays = {
  settings: Settings.pipe(optional),
  headers: Schema.Record(Schema.String, Schema.String).pipe(optional),
  body: JsonRecord.pipe(optional),
}

const ModelOverlays = {
  settings: ModelSettings.pipe(optional),
  headers: Schema.Record(Schema.String, Schema.String).pipe(optional),
  body: JsonRecord.pipe(optional),
}

export class Request extends Schema.Class<Request>("Config.Provider.Request")({
  headers: Overlays.headers,
  body: Overlays.body,
}) {}

class Cache extends Schema.Class<Cache>("Config.Model.Cost.Cache")({
  read: Money.USDPerMillionTokens.pipe(optional),
  write: Money.USDPerMillionTokens.pipe(optional),
}) {}

class Cost extends Schema.Class<Cost>("Config.Model.Cost")({
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Int,
  }).pipe(optional),
  input: Money.USDPerMillionTokens,
  output: Money.USDPerMillionTokens,
  cache: Cache.pipe(optional),
}) {}

class Limit extends Schema.Class<Limit>("Config.Model.Limit")({
  context: Schema.Int.pipe(optional),
  input: Schema.Int.pipe(optional),
  output: Schema.Int.pipe(optional),
}) {}

// models.dev v2's `capabilities.reasoning`. OpenCode builds the model's variants from it; no control means none.
export const Reasoning = Schema.Union([
  Schema.Struct({ supported: Schema.Literal(false) }),
  Schema.Struct({
    supported: Schema.Literal(true),
    toggle: Schema.Boolean.pipe(optional),
    effort: Schema.String.pipe(Schema.Array, optional),
    budget: Schema.Struct({
      min: Schema.Int.pipe(optional),
      max: Schema.Int.pipe(optional),
    }).pipe(optional),
  }),
]).annotate({ identifier: "Config.Model.Reasoning" })
export type Reasoning = typeof Reasoning.Type

export const DiscoveryFormat = Schema.Literals(["openai", "openrouter", "litellm"]).annotate({
  identifier: "Config.Provider.DiscoveryFormat",
  description:
    "How to read the gateway's model list: `openai` reads model IDs, `openrouter` also limits, modalities, tool and reasoning support and prices, `litellm` reads LiteLLM's `/v1/model/info`.",
})

export class Discovery extends Schema.Class<Discovery>("Config.Provider.Discovery")({
  format: DiscoveryFormat,
  path: Schema.String.check(Schema.isPattern(/^\/(?![/\\])[^\\\s]*$/u))
    .annotate({
      description:
        "The model list's URL path on the host of `settings.baseURL`, such as `/v1/models`. It isn't appended to the base URL's path. Defaults to the base URL's path plus `/models`, or for `litellm` that path without a trailing `/v1` plus `/v1/model/info`.",
    })
    .pipe(optional),
}) {}

/**
 * A prime-time window bound: `HH:MM[:SS]` with an optional `Z`, `±HH:MM`,
 * `±HHmm` or `±HH` suffix. Malformed values fail config load instead of
 * silently disabling the window.
 */
const PrimeTimeBound = Schema.String.check(Schema.isPattern(ISO_TIME_OF_DAY)).annotate({
  description:
    "ISO 8601 time-of-day (HH:MM[:SS], optionally suffixed with Z or a ±HH:MM/±HHmm/±HH offset); start and end must both carry the same offset suffix or both omit it",
})

class ModelConfig extends Schema.Class<ModelConfig>("Config.Model")({
  modelID: ID.pipe(optional),
  type: Type.pipe(optional),
  family: Family.pipe(optional),
  name: Schema.String.pipe(optional),
  releaseDate: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}(-\d{2})?$/u))
    .annotate({ description: "Release date as YYYY-MM-DD or YYYY-MM" })
    .pipe(optional),
  compatibility: Compatibility.pipe(optional),
  package: Schema.String.pipe(optional),
  realtime: Realtime.pipe(optional),
  ...ModelOverlays,
  primeTimeStart: PrimeTimeBound.pipe(optional).annotate({
    description:
      "Experimental: may change without compatibility guarantees. Start of the daily window during which the model must not be used; pairs with `primeTimeEnd` and a non-empty `primeTimeDay`",
  }),
  primeTimeEnd: PrimeTimeBound.pipe(optional).annotate({
    description: "End of the model's prime-time window; both ends inclusive",
  }),
  primeTimeDay: Schema.Array(PrimeTimeDay)
    .pipe(optional)
    .annotate({
      description:
        "Weekdays the prime-time window applies to (weekday of the current moment on the window's clock), such as [\"mon\", \"tue\"]",
    }),
  primeTimeRetry: Schema.Boolean.pipe(optional).annotate({
    description:
      "When true, an active prime-time window fails retryably with the retry waiting for the window to open; absent or false keeps the error terminal",
  }),
  // Partial: unset fields fall back to the base model's capabilities, then the defaults.
  capabilities: Capabilities.mapFields((fields) => ({
    tools: optional(fields.tools),
    freeform: fields.freeform,
    input: optional(fields.input),
    output: optional(fields.output),
    temperature: fields.temperature,
    reasoning: Reasoning.pipe(optional),
  }))
    .annotate({ identifier: "Config.Model.Capabilities" })
    .pipe(optional),
  variants: Schema.Struct({
    id: VariantID,
    ...ModelOverlays,
    // The prompt cache belongs to the model, so a variant can't change it.
    settings: Schema.StructWithRest(
      Schema.Struct(Struct.omit(ModelSettings.schema.fields, ["cache"])),
      ModelSettings.records,
    )
      .annotate({ identifier: "Config.Model.VariantSettings" })
      .pipe(optional),
  }).pipe(Schema.Array, optional),
  cost: Schema.Union([Cost, Cost.pipe(Schema.Array)]).pipe(optional),
  disabled: Schema.Boolean.pipe(optional),
  limit: Limit.pipe(optional),
}) {}

// Cross-field prime-time zone consistency (`primeTimeStart`/`primeTimeEnd` carry the same zone suffix or both omit it)
// is enforced where the window is evaluated: a struct-level schema check is not portable to the generated clients, and
// the runtime predicate reads a zone-inconsistent pair as "no window".

export class Info extends Schema.Class<Info>("Config.Provider")({
  canonical: Provider.ID.pipe(optional),
  name: Schema.String.pipe(optional),
  env: Schema.String.pipe(Schema.Array, optional),
  package: Schema.String.pipe(optional),
  // Defaults for every model of this provider; model compatibility overrides individual fields.
  compatibility: ProviderCompatibility.pipe(optional),
  ...Overlays,
  identity: Schema.String.pipe(optional).annotate({
    description: "ID of an entry in `identities` whose token is sent as `Authorization: Bearer <token>`.",
  }),
  discovery: Discovery.pipe(optional).annotate({
    description: "Discover the provider's models from its gateway's model list.",
  }),
  models: Schema.Record(Schema.String, ModelConfig).pipe(optional),
}) {}
