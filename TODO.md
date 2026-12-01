# TODO

## issue-perf-sessions (durable snapshot coalescing) — follow-ups

- **Maintenance/compaction существующего 4.5 ГБ event-лога**: коалесинг замедляет только
  рост новых строк; существующие базы не уменьшаются (non-goal спеки
  `specs/event-coalescing.md`). Нужна отдельная задача на prune/VACUUM вне sync-режима —
  требует дизайна (см. event-retention R1/R4/R9: pruning остаётся единственным
  источником дыр в последовательностях).
- **Интервал читается при создании коалесера инстанса** (разрешение
  `experimental.event.part_coalesce_ms` / `OPENCODE_EVENT_PART_COALESCE_MS` в
  `EventCoalescer.state`): смена ключа конфига на живом инстансе подействует только
  после reload инстанса. V2-сторона (interactive store) перечитывает значение на каждый
  `settleWait` — асимметрия осознанная; для V1 ленивое перечитывание на каждый
  `updatePart` требует пересмотра armed-таймеров.
- **Метрики-цикл инстанс-локальный**: цикл логирования (`EventCoalescing.loop`,
  60с при активности) форкается в scope каждого инстанса коалесера; счётчики
  process-global, поэтому в multi-instance процессе строка метрик дублируется на
  инстанс. Приемлемо до появления наблюдаемости-стека (I5 запрещает новую).
- **Doom-loop детекция читает проекции** (`processor.ts` tool-call, `MessageV2.parts`):
  pending-снимки текущего шага невидимы в проекции до флаша, поэтому эвристика
  детекции цикла одинаковых вызовов ослабевает внутри окна коалесинга (~250мс).
  Спекой не покрывается; при необходимости — читать через pending-оверлей.
- **Тестовый baseline**: `packages/opencode/test/preload.ts` ставит
  `OPENCODE_EVENT_PART_COALESCE_MS=0` (legacy immediate-режим, R3.3) для всего набора;
  коалесинг покрывается специализированными тестами (`test/session/coalescer*.test.ts`,
  `test/server/httpapi-sync-coalesced.test.ts`, `packages/core/test/tool-interactive-cadence.test.ts`),
  которые переопределяют переменную локально.
- **Предсуществующие флейки полного прогона opencode** (воспроизводятся и на базовом
  коммите ветки, изолированно проходят): `tool.write > sets file permissions`
  (umask-зависимый chmod) и `HttpApi CORS > uses custom CORS origins` (под нагрузкой
  `test/server/`). К коалесингу отношения не имеют.
- **Дрейф интервала коалесера на длительность коммита батча** (`packages/opencode/src/session/coalescer.ts`,
  `timerLoop`): луп таймера лейна засыпает полный `interval` от конца предыдущего флаша,
  а не от момента подачи, поэтому сабмишн, пришедший во время коммита батча, коммитится
  на следующем тике — фактическая задержка ≤ interval + длительность батча (as-built
  формулировка R1.2 спеки `specs/event-coalescing.md`). Гарантию R1.1 «≤1 коммит на id
  за окно» дрейф не ослабляет; устранение требует re-arm таймера от момента подачи или
  отдельного таймера на окно.
- **Терминальные записи в финализаторах прерывания без последующего `coalescer.flush()`**
  (`packages/opencode/src/session/prompt.ts`, `finalizeInterruptedAssistant` и
  `onInterrupt`-хендлер `handleSubtask`): оба финализатора сабмитят терминальные снимки
  (`updateMessage`/`updatePart` с `lane: "terminal"`) после граничного флаша — без
  последующего `coalescer.flush()` они доезжают лейн-таймером терминального лейна,
  оставляя un-flushed снимок до 50мс на границе прерывания. Не блокер: окно накрыто
  crash-трейд-оффом R6.1; фикс — вызвать `flush()` после терминальных записей в обоих
  финализаторах.
- **LIFO-порядок финализеров на dispose инстанса прерывает лейн-таймеры до флаша**
  (`packages/opencode/src/session/coalescer.ts`): лейн-таймеры форкаются в scope
  инстанса позже регистрации флаш-финализатора коалесера, поэтому при закрытии scope
  Effect выполняет их прерывание первым (LIFO) — сабмишн, гонящийся с dispose в этом
  узком окне, может потеряться, не попав ни во флаш, ни в новый таймер. Узкое окно
  потери в рамках принятого crash-трейд-оффа R6.1; отдельно не чинится до пересмотра
  границ dispose.

## attach-directory (attach-directory)

- **Локализованные копии документации не обновлялись**: правки о directory по умолчанию
  (cwd клиента при attach/run) внесены только в en-версии
  `packages/web/src/content/docs/cli.mdx` и `packages/web/src/content/docs/web.mdx`;
  переводы в остальных локалях требуют отдельного translation-пасса.
- **`x-opencode-workspace` на POST /api/session не читается**: цепочка резолва directory
  v2 session.create — `payload.location` → `x-opencode-directory` → `location[directory]`
  (query) → `process.cwd()`; workspace передаётся только через `payload.location.workspaceID`.
  Заголовок workspace при создании сессии вне скоупа этой задачи.
- **Пустые значения header/query трактуются как отсутствующие**: пустой
  `x-opencode-directory: ""` или `?location[directory]=` при создании v2-сессии дают
  fallback на cwd сервера (как в LocationMiddleware), а не ошибку и не directory "".
- **Валидация существования directory — только на v2 `session.create`**: явная
  (payload/header/query) несуществующая directory даёт 400 InvalidRequestError вместо
  молчаливого проекта "/". v1-роуты (workspace-routing → instance-context →
  `Project.fromDirectory`) и остальные v2-эндпоинты (LocationMiddleware →
  `Location.node` → `ProjectV2.resolve`) по-прежнему молча сводят несуществующую
  directory к worktree "/" — мягкий fallback сохранён намеренно; перенос проверки в
  `ProjectV2.resolve`/instance-loading потребовал бы расширять error-канал
  `resolve()` во всех вызывающих (широкий рефакторинг, отложен).
- **Перезапись default location клиента ответом сервера оставлена как есть**:
  `packages/tui/src/context/data.tsx` (`location.refresh` → `setDefaultLocation`) и
  `run.ts current()` — при переданном directory это безвредно (сервер отвечает тем же
  directory), меняется только при пустом directory, чего после этой задачи у attach/run
  не бывает.
- **`opencode attach` subprocess-тесты падают в этом окружении на чистом main**:
  спавн CLI с cwd вне workspace (`test/lib/cli-process.ts` использует cwd=home) не может
  разрешить hoisted peer-зависимости TUI-цепочки импортов ("Cannot find package 'react'"
  из `packages/tui/src/config/index.tsx`); падение воспроизведено на базовом коммите
  (тест "routes attached sessions to mini mode" в `test/cli/tui/thread.test.ts`).
  Новый тест attach в `test/cli/tui/attach.test.ts` обходится опцией `cwd` у `spawn`
  (спавн из `packages/opencode`); fixture-дефолт не менялся.
- **`httpapi-cors` / `httpapi-listen` флакают под полной нагрузкой `test/server/`**
  (таймауты 4.5s/30s), изолированно проходят; не связаны с изменениями ветки.

## discard-context UI (issue-discard-context)

- **session-ui (web)**: маркер-дивидер показывает «Discarded N context parts» сразу, включая
  статусы pending/running (count берётся из input). Отдельного pending-состояния нет —
  так же ведёт себя и маркер compaction.
- **session-ui**: маркер не покрыт unit-тестами напрямую — bun test не может импортировать
  `message-part.tsx` (транзитивный Vite-импорт `markdown.worker.ts?worker&url`);
  в пакете тестируются только чистые `.ts` модули. Чистая логика подсчёта вынесена в
  `discard-context-summary.ts` и покрыта тестами.
- **Токены в маркере**: точная сумма output+reasoning показывается только когда ВСЕ
  assistant-части (text/reasoning/tool, кроме самих discard-маркеров) сообщения помечены;
  частичные исключения не оцениваются (решение пользователя). Приписка сессионная — все
  discard-маркеры сессии (и в web, и в TUI, и в transcript) показывают одну и ту же сумму.
- **Дублирование чистой логики**: модуль подсчёта существует в двух копиях —
  `packages/session-ui/src/components/discard-context-summary.ts` (web) и
  `packages/tui/src/util/discard-context.ts` (TUI/transcript): tui не зависит от session-ui
  (web-only пакет), packages/core по условию задачи не трогался. При изменении семантики
  править оба; кандидат на hoisting в общий пакет при следующем рефакторинге.
- **Компактный формат чисел** («4.2k», «1.3M») всегда с точкой в качестве десятичного
  разделителя, независимо от локали; сегмент «{{count}} tokens» переведён во всех локалях,
  но для языков с согласованием числительных корректен только для некратных 1 сумм
  (тот же компромисс, что у исходного ключа «Discarded {{count}} context parts»).
- **i18n**: parity-тест `packages/app/src/i18n/parity.test.ts` требует наличия каждого ключа
  `packages/ui/src/i18n/en.ts` во всех 61 локалях, поэтому ключи
  `ui.messagePart.context.discarded`, `ui.messagePart.context.discardedTokens` и
  `ui.tool.discardContext` добавлены во все локали.
  Для 28 локалей без перевода (am, az, bn, br, dv, dz, et, fo, hy, is, ka, km, lo, lt, lv,
  mk, mn, ms, my, ne, pa, si, sl, sq, tg, tk, ur, uz) вставлена английская копия — нужен
  перевод отдельным translation-пассом.
- **TUI**: маркер `discard_context` остаётся видимым при выключенных деталях
  (`showDetails = false`) — намеренно: это маркер уровня контекста, как compaction,
  а не деталь тула.
- **TUI transcript**: экспорт содержит одну строку `**Discarded N context parts**`
  (N = ids.length) с припиской `· Xk tokens`, когда сессионная сумма > 0; сами ids
  в экспорт не попадают.
- packages/core (сам tool `discard_context`) реализуется параллельной задачей и здесь
  не трогался; UI-часть опирается только на имя тула и форму входа `{ ids: string[] }`.

## PrimeTime (packages/core/src/v1/config/provider.ts — `primeTimeActive`)

- **SQL-миграция для console ModelTable не сгенерирована.** Колонки prime_time_* добавлены в
  TS-схему (`packages/console/core/src/schema/model.sql.ts`), миграция генерируется отдельным
  процессом (`chore: generate`).

## Не связано с PrimeTime (предсуществующее на main)

- `packages/schema/test/event-manifest.test.ts`: 2 падения на чистом main
  (порядок/идентификаторы манифеста событий). Воспроизведено без изменений PrimeTime.
- `packages/core/test/tool-webfetch.test.ts` ("WebFetchTool registration > returns an error
  result when HTML-to-Markdown conversion throws"): флакирует при полной нагрузке прогона
  (в т.ч. с --coverage), воспроизводится на чистом main; изолированный запуск проходит.
- `packages/opencode/test/provider/header-timeout.test.ts` ("chunkTimeout raises a response
  stream error when SSE body stalls"): падает и на чистом main, и с изменениями PrimeTime
  (SSE read timed out); не зависит от ветки.

## issue-app-build-resolve findings

- **Legacy SDK gen drift (content, not churn).** Committed
  `packages/sdk/js/src/v2/gen/types.gen.ts` is stale vs the current Protocol: a full
  `bun run build` in `packages/sdk/js` yields a deterministic +20/−1 diff adding the
  prime-time model fields (`primeTimeStart`/`primeTimeEnd`/`primeTimeDay` on
  `ProviderConfig.options`, `Model`, `ModelV2Info`) and `retries?: number` on
  `ProviderConfig.options`. Everything else in the ~16k/−19k "churn" observed mid-run is
  hey-api native formatting that the script's final prettier step normalizes away. Needs a
  separate `chore(sdk): regenerate legacy JS SDK` commit (deliberately not included in the
  build fix).

- ретраить ошибку "Rate limit reached for requests" и "The service may be temporarily overloaded, please try again later" в том числе в субагенте
- при смене модели нужно перечитывать ее лимит контекста и менять триггер, когда должен вызываться compaction.

## Config-parameters spec (issue-config-params) findings

Code/spec gaps discovered while documenting the configuration surface. No code
was changed (docs-only task).

1. **V2 `default_agent` diverges from review decision.**
   specs/v2/config.md (Group 8) marks `default_agent` as `remove`, but the
   implemented V2 schema (`packages/core/src/config.ts:39`) and the migrator
   (`packages/core/src/v1/config/migrate.ts:40`) keep it, and the config-agent
   plugin consumes it (`packages/core/src/config/plugin/agent.ts`). Either the
   ledger or the schema must change.

2. **V2 `commands` diverges from review decision.**
   specs/v2/config.md (Group 3) marks `command` as `remove` ("named reusable
   user workflows belong to skills"), but the implemented V2 schema defines
   `commands` (`packages/core/src/config.ts:93`), the migrator ports V1
   `command` into it (`packages/core/src/v1/config/migrate.ts:63`), and a
   config-command plugin loads both documents and Markdown commands
   (`packages/core/src/config/plugin/command.ts`).

3. **V1 `subagent_depth` is silently dropped by the V1→V2 migration.**
   The key exists in the V1 schema (`packages/core/src/v1/config/config.ts:84`)
   but appears neither in the review ledger groups nor in
   `ConfigMigrateV1.migrate`, so its value is lost without an explicit
   decision.

4. **V1 `compaction.tail_turns` is silently dropped by the V1→V2 migration.**
   Same situation as (3): present in V1
   (`packages/core/src/v1/config/config.ts:157`), absent from the ledger and
   from the migrator.

5. **V1 `logLevel` is a dead config key.**
   The schema accepts it (`packages/core/src/v1/config/config.ts:37`) but no
   code reads it; the effective level comes from the `OPENCODE_LOG_LEVEL` env
   var / `--log-level` CLI flag (see `packages/core/src/observability/logging.ts:57`).
   specs/v2/config.md already decides `remove` for V2.

6. **`enabled_providers`/`disabled_providers` are not migrated to policies.**
   specs/v2/provider-policy.md specifies equivalent `provider.use` policy
   statements, and `ConfigMigrateV1.isV1` treats the keys as V1 markers, but
   `migrate()` drops them — a migrated config silently loses provider
   allow/deny restrictions.

7. **Unvalidated ranges in the V1 schema.**
   `temperature`/`top_p` (agent), `provider.options.*` passthrough values,
   `oauth.redirectUri`, MCP/LSP/formatter URLs and commands are accepted
   without range or format validation and fail only at use time. Documented
   as "unvalidated" in specs/config-parameters.md; no code change requested.

8. **`OPENCODE_LOG_LEVEL` accepts only exact uppercase values.**
   `minimumLogLevel()` compares `value.toUpperCase()` against the level map —
   this is fine — but the CLI `--log-level` choices are uppercase while env
   values in other case variants also work; the config-v1 spec documents env
   values as uppercase-only per the map keys (minor inconsistency risk, no
   action taken).

9. **Subagents (task tool) intermittently return empty results.**
   Subagent runs periodically complete with no final message ("stall"):
   observed 2026-08-26 in this environment — 7 flash-agent launches returned
   empty; resuming the same session via task_id worked. Symptom: task
   state=completed with an empty task_result. Deferred by the user until the
   current task is finished; root cause not yet investigated.

## PrimeTime (packages/core/src/v1/config/provider.ts — `primeTimeActive`)

- **Таймзона не определена.** Проверка использует локальное время процесса. Нужно решение:
  UTC, локальная таймзона сервера или таймзона workspace.
- **Малформированные значения отключают prime-time.** `primeTimeStart`/`primeTimeEnd` — произвольные
  строки (`Schema.String`); формат без секунд или с мусором даёт NaN в seconds-of-day → сравнения
  false → ограничение молча не действует (fail-open, зафиксирован в контракте `primeTimeActive`).
  Решение: валидация формата в схеме или fail-closed.
- **SQL-миграция для console ModelTable не сгенерирована.** Колонки prime_time_* добавлены в
  TS-схему (`packages/console/core/src/schema/model.sql.ts`), миграция генерируется отдельным
  процессом (`chore: generate`).

## Не связано с PrimeTime (предсуществующее на main)

- `packages/schema/test/event-manifest.test.ts`: 2 падения на чистом main
  (порядок/идентификаторы манифеста событий). Воспроизведено без изменений PrimeTime.
- `packages/core/test/tool-webfetch.test.ts` ("WebFetchTool registration > returns an error
  result when HTML-to-Markdown conversion throws"): флакает при полной нагрузке прогона
  (в т.ч. с --coverage), воспроизводится на чистом main; изолированный запуск проходит.
- `packages/opencode/test/provider/header-timeout.test.ts` ("chunkTimeout raises a response
  stream error when SSE body stalls"): падает и на чистом main, и с изменениями PrimeTime
  (SSE read timed out); не зависит от ветки.

- ретраить ошибку "Rate limit reached for requests" и "The service may be temporarily overloaded, please try again later" в том числе в субагенте
- при смене модели нужно перечитывать ее лимит контекста и менять триггер, когда должен вызываться compaction.

## issue-event-prune follow-ups (event-retention, revue 2c0b9ed8e1)

- R6: нет теста на сбой prune (нужен fault injection) — проверить, что запрос sync не падает.
- R5: нет end-to-end теста на unlisted aggregate с частичным выжившим хвостом (пример из спеки: запрос {s1:7} получает s2 c seq>=5).
- Производительность: DELETE на каждый /sync/history по всему floor map — большинство после первой чистки нулевые; рассмотреть кэш "уже вычищено до seq".

## Темы v2 (issue-theme-elements) — известные остатки

- **Локали документации**: обновлены только `themes.mdx` en + ru; остальные 16 локальных копий
  (`ar, bs, da, de, es, fr, it, ja, ko, nb, pl, pt-br, th, tr, zh-cn, zh-tw`) всё ещё описывают
  формат v1. Нужен перевод отдельным пассом (каталог 267 элементов, формат v2, миграция).
- **Поверхности без элементов каталога** (байт-идентичны базе, оставлены на плоских чтениях;
  заводить, когда понадобится темизация): лидер-состояние текста редактора и часть
  status-line меток в `component/prompt/index.tsx`; muted-подписи diff-viewer
  (`feature-plugins/system/diff-viewer.tsx`); затухающий префикс file-tree
  (tint 0.75); текст подсказки в `tips-view.tsx`; span шортката в revert-баннере
  (`routes/session/index.tsx`). Спиннер и crash-экран исключены из темизации по спеке (R46).
- **Канал сообщения об отвергнутых темах (R47)**: причина отклонения показывается только через
  `console.warn` в `context/theme.tsx`; стоит завести видимый канал (toast/диалог списка тем).
- **`RUN_THEME_FALLBACK`** в `packages/opencode/src/cli/cmd/run/theme.ts`: собственная
  seed-палитра (в т.ч. отличающиеся фоны диффов) для случая, когда темы нет вовсе;
  идентичность-сравнение в `footer.ts` держит «последнюю хорошую» тему. Расхождение
  с пайплайном задокументировано (J11 спеки tui-theme).
- **`thinkingOpacity` вне 0–1** принимается как есть (мягкая обработка зафиксирована в
  Configuration спеки); при желании можно усилить валидацией — но список кодов отказа
  в Interface закрыт, потребовался бы новый код.

## Фоновая установка plugin SDK (no-plugin-install)

- **Гейт установки — только источники, слитые до/внутри цикла директорий.** Установка
  `@opencode-ai/plugin` в конфиг-директории форкается при `Config.get()` только если
  `result.plugin` непуст на момент решения (глобальный/проектный конфиг, opencode.json
  директории, авто-discovery `.opencode/plugin(s)`). Плагины, объявленные ТОЛЬКО в
  пост-цикловых источниках (OPENCODE_CONFIG_CONTENT, managed config, remote org config),
  форк установки не триггерят. Это безопасно для npm-плагинов (ставятся on-demand через
  `Npm.add` в глобальный кэш при загрузке плагина); единственный теоретический пробел —
  file-плагин, объявленный только таким пост-цикловым источником и лежащий там, где
  резолв `import "@opencode-ai/plugin"` раньше опирался на установку в конфиг-директорию
  (для файлов вне конфиг-директорий установка и раньше не помогала).
- **Dev/preview-версии не публикуются**: сборки `0.0.0-<channel>-...` теперь опускают
  версию (npm ставит latest). Проверка — префикс `0.0.0-`, тот же конвеншн, что в
  `packages/script/src/index.ts`; канал `latest`/beta/prod с обычными версиями не затронут.

## dump-request (TUI «Dump last request» → POST /experimental/request-dump)

- **Дамп — пересборка по текущему состоянию.** Тело заново собирается из текущего
  состояния сессии/конфига/плагинов в момент команды; если после реального запроса
  менялись системный промпт, инструкции, конфиг, плагины или пришли новые сообщения —
  дамп может отличаться от фактически отправленного тела. Зафиксировано в контракте
  `SessionPrompt.dumpRequest`.
- **Номер шага tool-loop (MAX_STEPS_PROMPT) — приближённый.** Реконструируется как
  count(assistant-строк с тем же parentID) + 1: точно для обычных ходок, subtask- и
  compaction-итераций; погрешность возможна после mid-run auto-compaction
  (overflow-итерация не оставляет assistant-строки). Влияет только на
  конечноступенчатых агентов у потолка шагов.
- **Workflow-модели не поддерживаются**: запросы через
  `GitLabWorkflowLanguageModel` (WebSocket-транспорт) дампом отклоняются с ошибкой
  (`LLM.CaptureError`) — у них нет HTTP-тела для capture.
