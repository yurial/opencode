export * as SessionRunnerModel from "./model.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { LanguageModel } from "@opencode/ai/effect"
import { Model } from "@opencode/schema/model"
import { Clock, Context, Effect, Layer, Schema } from "effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Agent } from "../../agent.js"
import { Identity } from "../../identity.js"
import { Integration } from "../../integration.js"
import { ModelResolver } from "../../model-resolver.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { PrimeTime } from "../../prime-time.js"
import { Provider } from "../../provider.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"

export class ModelNotSelectedError extends Schema.TaggedError<ModelNotSelectedError>()(
  "SessionRunnerModel.ModelNotSelectedError",
  { sessionID: SessionSchema.ID },
) {
  override get message() {
    return `No model is available for session ${this.sessionID}`
  }
}

export class ModelUnavailableError extends Schema.TaggedError<ModelUnavailableError>()(
  "SessionRunnerModel.ModelUnavailableError",
  { providerID: Provider.ID, modelID: Model.ID },
) {
  override get message() {
    if (this.providerID === "azure-cognitive-services")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use azure/${this.modelID} instead.`
    if (this.providerID === "google-vertex-anthropic")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use google-vertex/${this.modelID} instead.`
    return `Model unavailable: ${this.providerID}/${this.modelID}`
  }
}

/**
 * The model's prime-time window blocks this request. `opensAt` names when the window opens; it is set only when the
 * model asked to wait for it (`primeTimeRetry`) and the window ends, so a runner may sleep until then instead of
 * failing. Without it the error is terminal.
 */
export class ModelPrimeTimeError extends Schema.TaggedError<ModelPrimeTimeError>()(
  "SessionRunnerModel.ModelPrimeTimeError",
  { providerID: Provider.ID, modelID: Model.ID, opensAt: Schema.Finite.pipe(Schema.optional) },
) {
  /** Milliseconds from now until the window opens; `undefined` when no wait was requested. */
  get retryAfterMs(): number | undefined {
    return this.opensAt === undefined ? undefined : Math.max(0, this.opensAt - Date.now())
  }
  override get message() {
    const opens =
      this.opensAt === undefined ? "" : ` It opens again at ${new Date(this.opensAt).toISOString()}.`
    return `Model ${this.providerID}/${this.modelID} is in its prime-time window and cannot be used.${opens}`
  }
}
export type Error =
  | ModelNotSelectedError
  | ModelUnavailableError
  | ModelPrimeTimeError
  | ModelResolver.Error
export type Resolved = ModelResolver.Resolved

export interface Interface {
  readonly select: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
  ) => Effect.Effect<
    { readonly info: Model.Info; readonly variant: Model.VariantID | undefined },
    ModelNotSelectedError | ModelUnavailableError | Integration.AuthorizationError
  >
  /** Availability is sampled lazily for each explicitly selected model resolution. */
  readonly resolve: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
  ) => Effect.Effect<Resolved, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunnerModel") {}

/** Builds a Resolved whose catalog identity mirrors the route model. Test or embedding seam. */
export const resolved = (
  model: LanguageModel,
  options: {
    readonly capabilities: Model.Capabilities
    readonly variant?: Model.VariantID
    readonly credentialID?: Resolved["credentialID"]
    readonly cost: Model.Info["cost"]
    readonly limit: Model.Info["limit"]
    readonly compaction?: Provider.Compaction
    readonly transport?: Provider.Transport
    readonly retries?: Resolved["retries"]
    readonly maxRetryDelaySec?: Resolved["maxRetryDelaySec"]
  },
): Resolved => ({
  model,
  ref: Model.Ref.make({
    id: Model.ID.make(model.id),
    providerID: Provider.ID.make(model.provider),
    ...(options.variant === undefined ? {} : { variant: options.variant }),
  }),
  credentialID: options.credentialID,
  capabilities: options.capabilities,
  cost: options.cost,
  limit: options.limit,
  compaction: options.compaction,
  transport: options.transport,
  retries: options.retries,
  maxRetryDelaySec: options.maxRetryDelaySec,
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const resolver = yield* ModelResolver.Service
    const agents = yield* Agent.Service
    const hooks = yield* PluginHooks.Service
    const store = yield* SessionStore.Service
    const providers = yield* Provider.Service
    const identities = yield* Identity.Service
    // Location plugins populate and filter the catalog asynchronously during layer startup.
    const select = Effect.fn("SessionRunnerModel.select")(function* (
      session: SessionSchema.Info,
      available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    ) {
      const find = (ref: Model.Ref) =>
        available().pipe(
          Effect.map((models) => models.find((model) => model.providerID === ref.providerID && model.id === ref.id)),
        )
      if (session.model) {
        const info = yield* find(session.model)
        if (info) return { info, variant: session.model.variant }
        // A provider that uses an identity has no models while it is signed out, so it asks for the sign-in, as chat does.
        const named = (yield* providers.get(session.model.providerID))?.experimental?.identity
        if (named !== undefined)
          yield* identities.token(named).pipe(Effect.mapError((cause) => new Integration.AuthorizationError({ cause })))
        return yield* new ModelUnavailableError({ providerID: session.model.providerID, modelID: session.model.id })
      }
      const agent = (yield* agents.select(session.agent)).info?.model
      const preferred = agent && (yield* find(agent))
      if (preferred) return { info: preferred, variant: agent.variant }
      // The server default follows the latest Session used anywhere, so a Session without a model stays on the model
      // its last step ran on instead of moving to a newer default mid-conversation.
      const ran = yield* store.lastModel(session.id)
      const previous = ran && (yield* find(ran))
      if (previous) return { info: previous, variant: ran.variant }
      const info = yield* resolver.fallback()
      if (info) return { info, variant: undefined }
      return yield* new ModelNotSelectedError({ sessionID: session.id })
    })
    // A configured prime-time window is a hard config restriction: it fails before any hook, credential or provider
    // work. A primary request on a model that asked to wait (`primeTimeRetry`) fails with `opensAt` when the window
    // ends, so the runner can sleep until it opens; other request kinds, a never-ending window and a model without the
    // flag fail terminally.
    const primeTime = Effect.fn("SessionRunnerModel.primeTime")(function* (info: Model.Info, kind: SessionRequestKind) {
      if (!PrimeTime.isEnforced()) return
      const { primeTimeStart, primeTimeEnd, primeTimeDay, primeTimeRetry } = info
      if (primeTimeStart === undefined || primeTimeEnd === undefined || primeTimeDay === undefined || primeTimeDay.length === 0)
        return
      // Suffix-less bounds follow the provider's wall clock, so its timezone joins the window before the check. The
      // clock comes from the Effect context, so a test clock decides "now" with everything else.
      const now = new Date(yield* Clock.currentTimeMillis)
      const provider = yield* providers.get(info.providerID)
      const window = {
        primeTimeStart,
        primeTimeEnd,
        primeTimeDay,
        ...(provider?.settings?.timezone === undefined ? {} : { timezone: provider.settings.timezone }),
      }
      if (!PrimeTime.active(window, now)) return
      const opensAt = kind === "primary" && primeTimeRetry === true ? PrimeTime.windowEnd(window, now) : undefined
      return yield* new ModelPrimeTimeError({
        providerID: info.providerID,
        modelID: info.id,
        ...(opensAt === undefined ? {} : { opensAt }),
      })
    })
    return Service.of({
      select,
      resolve: Effect.fn("SessionRunnerModel.resolve")(function* (session, available, request) {
        const selected = yield* select(session, available)
        yield* primeTime(selected.info, request.kind)
        const ref = Model.Ref.make({
          providerID: selected.info.providerID,
          id: selected.info.id,
          ...(selected.variant === undefined ? {} : { variant: selected.variant }),
        })
        const model = (yield* hooks.trigger("session", "experimental.model.resolve", {
          sessionID: session.id,
          agent: request.agent,
          kind: request.kind,
          model: ref,
        })).model
        if (model.providerID === ref.providerID && model.id === ref.id && model.variant === ref.variant)
          return yield* resolver.resolveModel(selected.info, selected.variant)
        // Same provider only: the model may be hidden from the picker, and its credentials and hooks stay the selection's.
        const resolved = model.providerID === ref.providerID ? yield* resolver.resolve(model) : undefined
        if (resolved) return resolved
        return yield* new ModelUnavailableError({ providerID: model.providerID, modelID: model.id })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [ModelResolver.node, Agent.node, PluginHooks.node, SessionStore.node, Provider.node, Identity.node],
})
