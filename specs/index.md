# Specification Index

| Path | Reference | Status | Summary |
|---|---|---|---|
| specs/app-desktop-cli.md | app-desktop-cli | draft | Web/desktop app, Electron wrapper, shared ui package, and the new lildax CLI: entry points, v1/v2 server compatibility, sidecar/daemon hosting, packaging |
| specs/config-agents.md | config-agents | stable | V1 config/agent/skill/command runtime: discovery-and-merge pipeline, agent schema and resolution, skill and command discovery, hot-reload (instance disposal) semantics |
| specs/config-parameters.md | config-v1 | stable | V1 configurable parameters: keys, values, channels, merge precedence |
| specs/core-session.md | core-session | draft | As-built V2 session and prompt lifecycle: durable admission and delivery modes, serialized execution and the provider-turn runner, context epochs, compaction, revert, V1 boundary |
| specs/core-tools-permissions.md | core-tools-permissions | draft | V1 tool system and permission flow: tool contract, registry, invocation, ask/reply rules |
| specs/discard-context.md | core-discard-context | stable | discard_context flag and tool across the V2 and V1 runtimes: assistant and user marked-part history filtering before lowering and compaction, flag-gated projection-only part-id markers, non-empty settled-output line, session-ui/TUI/transcript markers and the TUI sidebar statistics block, TUI discarded-block transcript styling, token attribution exact for fully discarded messages and deterministic char-weighted for partially discarded ones |
| specs/event-coalescing.md | event-coalescing | stable | Durable snapshot coalescing: last-wins delay buffer for message.part.updated/message.updated on the V1 session write boundary with intermediate/terminal latency lanes, pending read-back overlay, flush boundaries, unified V2 Tool.Progress cadence, one config key, log-based metrics |
| specs/event-retention.md | event-retention | draft | Sync-mode retention: pruning durable event rows below the in-memory watermark floor |
| specs/integrations.md | integrations | draft | V1 integrations: LSP/MCP hosts, formatters, IDE detection, sharing, git/snapshot/worktree, plugin host, ACP adapter, experimental control-plane workspaces |
| specs/provider-models.md | provider-models | stable | Provider/LLM layer behavior: model catalog sources, variants, auth, streaming contract, retries, V2 catalog |
| specs/project.md | project-api | stable | Legacy per-project HTTP API sketch |
| specs/scheduler-view.md | scheduler-view | draft | Schedule visibility layer: tool-output ETA annotations, read-only session schedule-list endpoint, TUI sidebar schedules block |
| specs/scheduler.md | scheduler | stable | AI-facing scheduler tool: session-bound schedules (interval, cron, one-shot), fire delivery into V2 and V1 sessions, catch-up semantics, persistence, permission gating |
| specs/server-api-sdk.md | server-api-sdk | draft | Protocol/Server/Client/SDK stack as built: HttpApi groups and middleware, V2 handlers and transports (SSE/WebSocket), hosting entrypoints, client and legacy SDK generation |
| specs/session-llm-serialization.md | session-llm-serialization | draft | Provider-facing serialization of unsettled tool calls in session history: fixed pending-result-placeholder as the single successful result of a pending or running tool call, applied symmetrically in the V1 history replay and the V2 history lowering |
| specs/storage-events.md | storage-events | stable | SQLite storage and events: database and migration runtime, JSON file storage, EventV2 durable log (projectors, replay, ownership), bridge/SSE delivery, experimental workspace sync |
| specs/tool-interactive.md | tool-interactive | draft | V2 interactive process tool family (start/write/wait/cancel): auto-fed interactive jobs, exchange/job/lifetime budgets, output spool and chunk bounding, permission gating, crash recovery |
| specs/tool-task.md | tool-task | draft | V1 task tool launch, resume, and completion contract: always-asynchronous launch with no blocking mode, task_id status and continuation over the durable task-run registry, completion delivery as one synthetic user message, read-only task_status and task_list tools, the task_abort stop tool, and session.task.* HTTP surfaces |
| specs/tui-architecture.md | tui-architecture | stable | TUI architecture and runtime: launch hosts and worker model, provider tree, routes/keymap/commands, session sidebar for root and subagent sessions, legacy Sync and V2 Data stores, prompt/permission/question flows, client lifecycle logging |
| specs/tui-package.md | tui-package | draft | TUI extraction into @opencode-ai/tui package |
| specs/tui-session-display.md | tui-session-display | draft | Session screen: thinking mode, reasoning timer, persisted context-excluded meta parts |
| specs/tui-tab-rename.md | tui-tab-rename | stable | tmux tab rename: tab_rename tui parameter (default true), ESC k emission gated on TMUX, sanitizer, engine-agnostic sync-store trigger |
| specs/tui-theme.md | tui-theme | stable | TUI theme v2: per-element format, element catalog with defaults, v1 migration, resolution and errors, TUI/run-CLI/plugin consumption |
| specs/v2/config-parameters.md | config-v2 | draft | V2 configurable parameters: keys, values, implementation status |
| specs/v2/config.md | config-v2-review | draft | V2 config review ledger: keep/remove/redesign per legacy group |
| specs/v2/provider-model.md | config-v2-provider-model | draft | V2 provider/model catalog schemas and runner adaptation |
| specs/v2/provider-policy.md | config-v2-policy | draft | Policy statement shape, wildcard matching, ordering |
| specs/v2/catalog-config-plugin-lifecycle.md | config-v2-catalog-lifecycle | draft | Catalog/config/plugin reload lifecycle options |
| specs/v2/instructions.md | core-v2-instructions | draft | packages/core v2 porting directions: services, hooks, boundaries |
| specs/v2/session.md | config-v2-session | draft | V2 session API, context epochs, compaction, runtime parity table |
| specs/v2/tools.md | v2-tools | draft | V2 local tool type, registration, execution, output bounding |
| specs/v2/schema-changelog.md | v2-schema-changelog | draft | V2 database/event/HTTP/SDK schema change ledger |
| specs/v2/todo.md | v2-todo | draft | V2 follow-up worklist |
| specs/storage/effect-sqlite-package.md | storage-effect-sqlite | draft | Vendored Drizzle effect-sqlite package scope |
| specs/storage/remove-opencode-db.md | storage-remove-db | draft | Removal of legacy opencode storage/db.ts wrapper |
| packages/opencode/specs/tui-plugins.md | tui-plugins | stable | TUI plugin system: tui.json keys, loading, dedupe |
| packages/opencode/specs/openapi-translation-cleanup.md | openapi-cleanup | draft | Trimming OpenAPI translation layer |
| packages/opencode/specs/effect/guide.md | effect-guide | stable | Effect coding style guide for packages/opencode |
| packages/opencode/specs/effect/migration.md | effect-migration | stable | Effect migration patterns |
| packages/opencode/specs/effect/errors.md | effect-errors | draft | Typed error conventions |
| packages/opencode/specs/effect/facades.md | effect-facades | draft | Runtime facade boundaries |
| packages/opencode/specs/effect/instance-context.md | effect-instance-context | stable | Per-directory InstanceState conventions |
| packages/opencode/specs/effect/routes.md | effect-routes | draft | HttpApi route conventions |
| packages/opencode/specs/effect/schema.md | effect-schema | draft | Schema conventions |
| packages/opencode/specs/effect/server-package.md | effect-server-package | draft | Server package extraction |
| packages/opencode/specs/effect/tools.md | effect-tools | draft | Tool registration conventions |
| packages/opencode/specs/effect/todo.md | effect-todo | draft | Effect migration roadmap |
| packages/opencode/specs/effect/loose-ends.md | effect-loose-ends | draft | Effect migration leftovers |
| packages/opencode/specs/effect/error-boundaries-plan.md | effect-error-boundaries | draft | Error boundary rollout plan |
| packages/opencode/specs/v2/message-shape.md | opencode-v2-message-shape | draft | V2 message/part wire shape |
| packages/opencode/specs/v2/notifications.md | opencode-v2-notifications | draft | V2 notification notes |
| packages/opencode/specs/v2/tui-command-shim.md | opencode-v2-tui-shim | draft | TUI command shim for v2 |

Status legend: `stable` — implemented, binding; code/spec divergence is a
finding. `draft` — being designed; deviations are not yet bugs. `artifact` —
generated or example content that documents a concrete output, not a
normative spec; no reference ID is allocated and no other spec may cite it.

Notes:
- `specs/v2/api.html` is a committed render of the V2 API map (added in
  commit d43124abe0 "ignore: notes"). It is a generated artifact, not a
  normative spec: it carries no table row, no reference ID is allocated, and
  no other spec may cite it. Regeneration/removal can be decided separately.
- `packages/opencode/specs/v2/api.ts` is a usage example imported by docs,
  not a specification; it carries no table row and no reference ID.
