# Specification Deviations

- D1. Date: `2026-12-01`. Spec: config-parameters (experimental table and
  environment table), event-coalescing (Configuration). Spec edit: added the
  `experimental.event.part_coalesce_ms` key (default `250`; a zero value
  disables coalescing) and the `OPENCODE_EVENT_PART_COALESCE_MS` environment
  override as the configuration channel for durable snapshot coalescing.
  Was: no coalescing key exists in the V1 config schema's experimental block
  (`packages/core/src/v1/config/config.ts`) and no environment override exists
  in `packages/core/src/flag/flag.ts`; every part/message snapshot publication
  commits immediately. Now: the stable V1 parameter reference documents the
  key and override; the draft event-coalescing spec requires the resolved
  value for both latency lanes and the V2 tool-progress cadence. Code impact:
  add the key to the experimental block of
  `packages/core/src/v1/config/config.ts`, resolve the override in
  `packages/core/src/flag/flag.ts`, and implement the coalescer per
  event-coalescing. Tests: none yet; event-coalescing T1–T14 cover the
  behavior once implemented. Review focus: confirm the key name, default, and
  override precedence match the implementation, and that the zero value
  preserves the legacy immediate-publication behavior.
