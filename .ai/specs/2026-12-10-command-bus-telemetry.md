# CommandBus Span and Duration Histogram Telemetry

Extends: .ai/specs/2026-04-29-telemetry-and-otel.md

## 📝 TLDR

Operators and performance engineers currently cannot attribute server-side domain write latency to specific Open Mercato commands because `CommandBus.execute()` and `CommandBus.undo()` emit neither a trace span nor a duration metric — traces show only an HTTP span and flat `pg` queries. This spec proposes instrumenting `CommandBus` in `@open-mercato/shared` through the existing shared telemetry runtime bridge so every resolved `execute`, `redo`, and `undo` invocation emits an internal span (`command <commandId>`) and records a duration histogram (`om.command.duration`, unit `s`) labelled only with bounded low-cardinality dimensions.

## 📝 Overview

- **Scope:** Instrument `CommandBus.execute()` (both standard execution and redo via `options.redoLogEntry`) and `CommandBus.undo()` in `packages/shared/src/lib/commands/command-bus.ts`, add comprehensive unit test coverage, and synchronize telemetry documentation and agent rules.
- **Edition:** Open Source (`@open-mercato/shared`, `@open-mercato/telemetry` docs/rules).
- **Backward Compatibility:** Strictly additive — no changes to `CommandBus` method signatures, return types, thrown errors, events, DB schema, HTTP routes, or `TelemetryRuntime` interfaces.
- **Linked Work:** FR #12175 · Spec PR #12181 · Implementation PR #12182.

## 📝 Problem Statement

Domain writes in Open Mercato flow through `CommandBus.execute()` and `CommandBus.undo()` (`packages/shared/src/lib/commands/command-bus.ts`), covering roughly 550 `registerCommand` sites and ~314 distinct command IDs such as `customers.people.create`. Today `CommandBus` reports telemetry errors in three existing failure paths and creates no spans or latency metrics.

Under OpenTelemetry or load testing, this creates two blind spots:
1. **No trace structure for domain writes.** SQL spans (`pg`) sit directly under the HTTP span with no boundary showing which command executed, redid, or undid the work, or how nested commands relate to each other.
2. **No per-command latency ranking.** Without a duration histogram keyed by registered `command.id`, teams cannot compute per-command p50/p95/p99 latency or rank slow commands under load.

Instrumenting `CommandBus` at the single bus chokepoint provides uniform observability for all existing and future domain commands without per-module boilerplate. Preserve telemetry error reporting for ambient completion, undo-claim release, and redo-claim release failures.

## 📝 Proposed Solution

Instrument `CommandBus.execute()` and `CommandBus.undo()` in `packages/shared/src/lib/commands/command-bus.ts` using the existing `@open-mercato/shared/lib/telemetry/runtime` bridge (`withTelemetrySpan` and `getTelemetryRuntime()?.recordHistogram`), keeping `@open-mercato/shared` decoupled from `@open-mercato/telemetry`.

### Signals

| Signal | Name | Kind / Unit | Attributes / Labels |
| --- | --- | --- | --- |
| Span | `command <commandId>` | `kind: 'internal'` | `command.id` (registered ID), `command.mode` (`execute` \| `redo` \| `undo`), optional `command.post_commit` (`deferred` when post-commit is deferred), optional `error.type` (on thrown errors only) |
| Histogram | `om.command.duration` | unit `'s'` | `command.id`, `command.mode` (`execute` \| `redo` \| `undo`), `outcome` (`ok` \| `error`) |

> **Span naming exception:** `packages/telemetry/AGENTS.md` generally requires dot-separated `module.entity.action` span names. `CommandBus` spans intentionally depart from that rule and use space-separated `command <commandId>` (for example `command customers.people.create`, matching FR #12175 and OpenTelemetry verb-target convention); this exception is documented in `packages/telemetry/AGENTS.md`.

### Key design rules

1. **Mode classification.**
   - `execute()` with `options.redoLogEntry` set (bound to local `replayLogEntry = options.redoLogEntry ?? null` in `command-bus.ts:401`; caller: `audit_logs` redo route) → `command.mode = 'redo'`.
   - `execute()` without `options.redoLogEntry` (including ambient and non-redo executions) → `command.mode = 'execute'`.
   - `undo()` → `command.mode = 'undo'`.
2. **Cardinality protection (resolve before instrumenting).**
   - `commandId` can originate from stored data (for example notification or message actions). Instrumenting before `resolveHandler()` would expose metric labels and span names to unbounded arbitrary strings.
   - Start the span and timer **only after `resolveHandler()` succeeds** (in both `execute()` and `undo()`). When `resolveHandler()` throws for an unknown ID, or when `undo()` throws before handler resolution (expired/missing undo token), skip both the span and the histogram so raw unvalidated IDs never reach telemetry labels or span names.
3. **Fault-isolated telemetry recording.**
   - Measure elapsed duration with `performance.now()` and record `Math.max(0, finishedAt - startedAt) / 1000` in a `finally` block using unit `'s'`. In `OtlpProvider` (`packages/telemetry/src/provider/otlp-provider.ts`), `histogramOptions(unit)` automatically applies `SECONDS_HISTOGRAM_BUCKETS` strictly when `unit === 's'`, so no `OtlpProvider` code registration is required.
   - Wrap `getTelemetryRuntime()?.recordHistogram?.(...)` in `try/catch` with a per-command throttled `logger.warn` (30 s throttle window, mirroring `packages/shared/src/lib/crud/enricher-runner.ts`), so metric failures never fail a succeeding command or mask a failing command's error.
   - Guard all `span?.setAttributes?.(...)` calls in `try/catch` (`safeSetSpanAttributes`) so an older or faulty span implementation can never alter a return value or mask an error in `catch`.
   - Make the command promise authoritative and prevent unhandled rejections:
     - Memoize command execution inside `runOnce(span)` and attach `command.catch(() => {})` immediately upon creation so a faulty provider that throws synchronously, rejects with a different error, or delays settlement while `command` rejects never triggers a Node.js `UnhandledPromiseRejection`.
     - `await` the guarded `withTelemetrySpan(...)` wrapper before returning `command ?? runOnce(NOOP_COMMAND_SPAN)` so `runSpan`'s `.then()` continuation always finishes `span.end()` before `await bus.execute()` / `await bus.undo()` settles.
     - If the span wrapper throws before entering `runOnce` (`!command`), report the setup error via `reportTelemetryError(error, { module: 'commands', code: 'commands.span_setup_failed' })` and fall back to running the command once untraced (`runOnce(NOOP_COMMAND_SPAN)`). If the span wrapper completes without entering `runOnce`, run `runOnce(NOOP_COMMAND_SPAN)` once untraced.
     - Track whether `run` itself rejected (`commandRejected`, `commandRejection`). If `withTelemetrySpan` throws or rejects after `runOnce` started with an error distinct from the command's own rejection (or when the command succeeded), report it via `reportTelemetryError(error, { module: 'commands', code: 'commands.span_finalization_failed' })` and still return the memoized `command` promise so the original result or rejection reaches the caller. Normal propagation of the command's own rejection (`commandRejected && Object.is(error, commandRejection)`) is not reported as a span error.
     - The untraced fallback still runs inside `run()` and records `om.command.duration` when the runtime supports `recordHistogram`.
   - With no registered runtime (`!getTelemetryRuntime()`), return `fn(NOOP_COMMAND_SPAN)` directly at the top of `runObservedCommand` before allocating closures, span options, template strings, or reading `performance.now()`.
4. **Deferred post-commit scope.**
   - In `execute()` when running inside an ambient transaction or a joined ambient atomic replay (`ambient || ambientReplay?.joinsAmbient`), and in `undo()` when joining an ambient atomic replay (`ambientReplay?.joinsAmbient`), `runPostCommit()` (after-interceptors, cache invalidation, CRUD side effects) is deferred to `onTransactionLifetimeComplete`.
   - The span and histogram measure the **awaited command invocation** and do not extend into the deferred callback; deferred `runPostCommit()` work after `execute()`/`undo()` settles is excluded from both span lifetime and `om.command.duration`. When post-commit is deferred, set `command.post_commit = 'deferred'` on the span **after** any `ownsTransactionLifetime` ownership guard passes (right before returning), so a thrown ownership mismatch never tags the span as deferred.
5. **Re-entrant nesting.**
   - Commands can invoke `CommandBus` re-entrantly (for example `messages`, `warranty_claims`, `agent_orchestrator`). Provider-owned span delegation nests child spans automatically under the active parent span.
   - Each command records its own histogram sample; a parent command's measured duration includes its awaited child commands.
6. **Outcome and span-only `error.type`.**
   - Any thrown error (including `CrudHttpError` 409 conflicts and `CommandInterceptorError` rejections) sets histogram `outcome = 'error'` and is rethrown unchanged.
   - Attach a bounded `error.type` attribute on the **span only** (never on the histogram), wrapping the entire `classifyCommandErrorType(err)` body in `try/catch` returning `'unknown_error'` so throwing property getters still allow `safeSetSpanAttributes(span, { 'error.type': 'unknown_error' })` to execute:
     - `isCrudHttpError(err)` with an integer status from 400 through 599 → `` `http_${err.status}` ``. Other CRUD statuses → `'Error'`.
     - `isCommandInterceptorError(err)` → `` `http_${rejection.status}` `` when `getCommandInterceptorHttpRejection(err)` returns a rejection (integer status `400..599`), otherwise `'command_interceptor_error'`.
     - Any other `Error` → `EvalError`, `RangeError`, `ReferenceError`, `SyntaxError`, `TypeError`, `URIError`, or `AggregateError` when `err.name` matches. Use `'Error'` otherwise.
     - Non-`Error` thrown value or an error whose properties throw on inspection → `'unknown_error'`.
7. **Non-goals.**
   - No tenant, organization, user, or record IDs in metric labels (strictly prohibited by the telemetry cardinality policy).
   - No per-interceptor or per-phase sub-spans.
   - No changes to command behavior, error types, return values, transaction boundaries, existing error-reporting paths (`reportTelemetryError` in ambient completion and `getTelemetryRuntime()?.reportError` in undo/redo claim-release failures), or deferred post-commit scheduling.

### Alternatives considered

- **Record unknown command IDs under `command.id = "unknown"`** vs **skipping telemetry before `resolveHandler()`**: Skipping before `resolveHandler()` avoids polluting `om.command.duration` with unactionable zero-work resolution failures and guarantees no span is ever opened with an untrusted name. Both keep cardinality bounded; skipping is simpler and cleaner.
- **Wrap `CommandBus` via a DI proxy**: A DI proxy would miss direct `new CommandBus()` instances and internal re-entrant calls. Instrumenting directly inside `CommandBus.execute()` and `CommandBus.undo()` guarantees 100% coverage.

## 📝 Delta

### Capability: command-bus-telemetry

#### ADDED Requirement: CommandBus span and duration histogram for execute, redo, and undo
When a telemetry runtime is active, the system SHALL emit an internal telemetry span named `command <commandId>` with attributes `command.id` and `command.mode` (`execute`, `redo`, or `undo`), record the `om.command.duration` histogram in seconds with labels `command.id`, `command.mode`, and `outcome` (`ok` or `error`), and attach a bounded `error.type` attribute (`http_<status>`, `command_interceptor_error`, an allowlisted standard error name, or `unknown_error`) on the span only when a resolved `CommandBus.execute()` or `CommandBus.undo()` throws. When telemetry is disabled (no active runtime), the system SHALL execute commands with no span allocation and no metric emission.

##### Scenario: Successful command execution
- WHEN telemetry is active and `CommandBus.execute('customers.people.create', options)` runs without `options.redoLogEntry` and succeeds
- THEN an internal span named `command customers.people.create` runs with attributes `{ 'command.id': 'customers.people.create', 'command.mode': 'execute' }` and `om.command.duration` is recorded in unit `'s'` with labels `{ 'command.id': 'customers.people.create', 'command.mode': 'execute', outcome: 'ok' }`

##### Scenario: Redo execution
- WHEN telemetry is active and `CommandBus.execute(commandId, options)` runs with `options.redoLogEntry` set
- THEN the span and `om.command.duration` histogram use `command.mode = 'redo'`

##### Scenario: Undo execution
- WHEN telemetry is active and `CommandBus.undo(undoToken, ctx)` resolves the action log and command handler and executes undo
- THEN an internal span named `command <log.commandId>` runs with `command.mode = 'undo'` and `om.command.duration` is recorded in unit `'s'` with `command.mode = 'undo'`

##### Scenario: Registered non-undoable command in undo
- WHEN telemetry is active and `CommandBus.undo(undoToken, ctx)` resolves a registered command handler that has no undo support or `isUndoable === false`
- THEN an internal span named `command <log.commandId>` and an `om.command.duration` histogram point with `command.mode = 'undo'` and `outcome = 'error'` are emitted, and the `not undoable` error is rethrown unchanged

##### Scenario: Throwing command preserves error and records error outcome
- WHEN telemetry is active and a resolved command handler, interceptor, or write guard throws an error (including `CrudHttpError` or `CommandInterceptorError`)
- THEN `om.command.duration` is recorded with `outcome = 'error'` and no `error.type` label, the span receives the bounded `error.type` attribute (`http_<status>`, `command_interceptor_error`, an allowlisted standard error name, or `unknown_error`), and the original error is rethrown unchanged

##### Scenario: Telemetry disabled
- WHEN no telemetry runtime is registered
- THEN `CommandBus.execute()` and `CommandBus.undo()` run normally with no span created and no histogram recorded

#### ADDED Requirement: Cardinality guard for unresolved commands
The system SHALL NOT emit a `command <id>` span or an `om.command.duration` histogram sample carrying an unvalidated command ID when handler resolution or undo-token lookup fails.

##### Scenario: Unknown command ID passed to execute
- WHEN `CommandBus.execute('unregistered.arbitrary.id', options)` fails in `resolveHandler()`
- THEN no span and no `om.command.duration` histogram point is emitted with `'unregistered.arbitrary.id'`

##### Scenario: Expired or missing undo token in undo
- WHEN `CommandBus.undo(undoToken, ctx)` fails because `findByUndoToken()` returns `null` (or `resolveHandler(log.commandId)` throws)
- THEN no span and no `om.command.duration` histogram point is emitted

#### ADDED Requirement: Re-entrant nesting and deferred post-commit annotation
The system SHALL nest spans for re-entrant `CommandBus` calls under the active parent span while recording independent histogram points (with outer duration including awaited child commands), and SHALL mark spans with `command.post_commit = 'deferred'` while excluding deferred `runPostCommit()` work from span lifetime and `om.command.duration`.

##### Scenario: Nested command invocation
- WHEN an outer command invokes an inner command via `CommandBus.execute()`
- THEN the inner span runs inside the outer span's active scope, both commands emit their own `om.command.duration` histogram points, and the outer duration includes the inner awaited execution

##### Scenario: Ambient or joined atomic-replay deferred post-commit
- WHEN `execute()` or `undo()` defers `runPostCommit()` to `onTransactionLifetimeComplete`
- THEN the span receives attribute `command.post_commit = 'deferred'`, the span and `om.command.duration` finish when the `execute()`/`undo()` invocation settles, and subsequent deferred `runPostCommit()` execution is excluded from both

#### ADDED Requirement: Telemetry fault isolation
The system SHALL run each command exactly once and preserve its original result or rejection across telemetry failures. Log at most one warning per command ID per 30-second window for metric failures.

##### Scenario: Histogram recording throws on a succeeding command
- WHEN `recordHistogram` throws during a successful command execution
- THEN the command resolves with its normal result and logs a warning without throwing

##### Scenario: Histogram recording throws on a failing command
- WHEN a command handler throws an error and `recordHistogram` also throws in `finally`
- THEN the original command error is rethrown unchanged and the metric failure is logged without masking it

##### Scenario: Metric failure warning throttling
- WHEN `recordHistogram` fails repeatedly for the same `commandId` within 30 seconds
- THEN only the first failure logs a warning; a different `commandId` logs independently, and a failure after 30 seconds logs again

##### Scenario: Span attribute setter throws or is absent
- WHEN `span.setAttributes` throws (or is absent on an older/custom runtime span)
- THEN command return values and thrown command errors are unaffected

##### Scenario: Span provider fails
- WHEN the provider throws before callback entry, or throws or rejects after callback entry during exception recording or teardown
- THEN the command runs once and its original successful result or rejection reaches the caller

## 📝 Architecture

```
Caller (API route / worker / nested command)
  │
  ▼
CommandBus.execute() / CommandBus.undo()   [packages/shared/src/lib/commands/command-bus.ts]
  ├─ resolveHandler(commandId)             (throws on unknown ID → no telemetry emitted)
  ├─ no runtime → run command directly
  └─ withTelemetrySpan('command <id>', …, { kind: 'internal', attributes })
       ├─ memoize the command promise and preserve its outcome across provider failures
       ├─ startedAt = performance.now()
       ├─ try: run command lifecycle
       │    ├─ on deferred post-commit → safeSetSpanAttributes(span, { 'command.post_commit': 'deferred' })
       │    └─ on throw → outcome = 'error', safeSetSpanAttributes(span, { 'error.type': classify(err) }), rethrow
       └─ finally: try { getTelemetryRuntime()?.recordHistogram?.('om.command.duration', elapsedSec, labels, 's') }
                   catch { throttled logger.warn }
```

- **Package boundary preserved:** `packages/shared` depends only on its own `./telemetry/runtime` bridge (`withTelemetrySpan`, `getTelemetryRuntime`). When telemetry is off, the command body runs directly after one runtime lookup.
- **Bucket boundaries:** Passing `'s'` as the unit causes `OtlpProvider` (`packages/telemetry/src/provider/otlp-provider.ts:263-266`) to automatically apply `SECONDS_HISTOGRAM_BUCKETS` (1 ms … 10 s); no `OtlpProvider` code change is needed.
- **Testing scope:** No new or modified HTTP API routes or UI screens are introduced; Playwright API/UI integration tests are therefore N/A. Verification relies on unit tests against `registerTelemetryRuntime` plus the existing `commands/__tests__` suite and optional manual smoke with `TELEMETRY_BACKEND=console`.
- **Documentation alignment:**
  - `.ai/specs/2026-04-29-telemetry-and-otel.md` (built-in metrics table)
  - `packages/telemetry/README.md` (built-in metrics catalog and example list of second-scaled histograms)
  - `packages/telemetry/AGENTS.md` (`command <commandId>` span-naming exception)
  - `apps/docs/docs/framework/runtime/telemetry.mdx` (CommandBus span & metric notes, including deferred post-commit, nesting, and fault-isolation semantics)
  - `packages/shared/AGENTS.md` (`commands/` row, staying within the instruction-budget ratchet verified by `yarn agents:check-budget`)

## 📝 Data Models

N/A — no database entities, columns, migrations, or custom fields are added or modified.

## 📝 API Contracts

N/A — no HTTP API routes, request/response payloads, or public TypeScript API contracts are added or modified. `CommandBus.execute()` and `CommandBus.undo()` signatures, return shapes, and error semantics are preserved unchanged.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Expected behavior |
| --- | --- |
| Telemetry disabled (`getTelemetryRuntime() === undefined`) | The command body runs directly after the runtime lookup. Skip span allocation, timing, and histogram recording. |
| Older telemetry runtime without `withSpan`, `recordHistogram`, or `span.setAttributes` | Optional chaining and `safeSetSpanAttributes` degrade cleanly to untraced execution / no metric without error. |
| Unknown `commandId` in `execute()` | `resolveHandler()` throws before span/histogram starts; no telemetry emitted with raw ID. |
| Expired/missing `undoToken` in `undo()` | `findByUndoToken()` returns `null` and throws before span/histogram starts; no telemetry emitted. |
| Registered command that is not undoable | `resolveHandler()` succeeds with a bounded ID; `undo()` throws `Command <id> is not undoable` inside the span/timer, recording `outcome = 'error'`. |
| `recordHistogram()` throws repeatedly (on ok or error path) | Caught in `finally`; command result or original error is preserved; `logger.warn` throttled to once per 30 s per command ID; `@internal` test hook `resetCommandTelemetryWarningsForTests()` clears throttle state between tests. |
| `span.setAttributes()` throws | Caught by `safeSetSpanAttributes`; command result or original error is preserved. |
| `withTelemetrySpan` callback throws synchronously or rejects | Provider `runSpan` records exception and sets span status `'error'`; `catch` sets `outcome = 'error'` and span `error.type`; `finally` records histogram; original error is rethrown unchanged. |
| Ambient / joined atomic replay defers `runPostCommit` | Span carries `command.post_commit = 'deferred'`, ends when the `execute()`/`undo()` invocation settles; deferred hook is untouched and excluded from measured time. |
| Nested commands | Inner span nests under outer span via active trace context; both emit independent `om.command.duration` samples; outer duration includes inner awaited execution. |

## 📝 Risks & Impact Review

| Scenario | Severity | Affected area | Mitigation | Residual risk |
| --- | --- | --- | --- | --- |
| Behavioral drift on domain write path (altered return values, swallowed/masked errors, or disrupted transaction lifecycle) | Medium | `CommandBus.execute()`, `CommandBus.undo()`, all domain modules | Wrap purely post-resolution; never swallow command errors; memoize command promise with immediate `.catch(() => {})`; isolate histogram, span-attribute, and span-provider faults; keep all existing ambient, atomic-replay, redo-claim, write-pin, and undo suites passing unchanged | Low — single-file rollback if needed |
| Unhandled promise rejection when a faulty `withSpan` throws synchronously or settles asynchronously after command rejection | Medium | `runObservedCommand` in `packages/shared/src/lib/commands/command-bus.ts` | Attach `command.catch(() => {})` immediately upon creating the memoized promise and `await` the guarded `withTelemetrySpan` wrapper before returning `command`; verified by unit tests listening on `process.on('unhandledRejection')` | Very low |
| Metric cardinality explosion from untrusted/arbitrary `commandId` or unbounded `error.type` | Medium | `om.command.duration` histogram & span attributes | Resolve handler via `resolveHandler()` before emitting any span or metric (~314 registered IDs × 3 modes × 2 outcomes ≈ 1,900 max series); attach `error.type` only on spans with strict allowlist + `400..599` HTTP status bounds; unit-tested against unknown IDs and custom/invalid errors | Very low |
| Span-provider failure silently disappearing or causing duplicate command execution | Low | `runObservedCommand` + `reportTelemetryError` | Memoize execution in `runOnce` for exactly-once semantics; report setup failures (`commands.span_setup_failed`) and distinct finalization failures (`commands.span_finalization_failed`) via `reportTelemetryError`; untraced fallback still records histogram | Very low |
| Telemetry-disabled request-path overhead | Low | Every command write when `TELEMETRY_BACKEND` is off | Fast-path `if (!getTelemetryRuntime()) return fn(NOOP_COMMAND_SPAN)` exits after one `globalThis` lookup with zero closure/options allocation and zero `performance.now()` calls; unit-tested with `performance.now` spy | Negligible |
| `AGENTS.md` instruction-budget regression in `packages/shared/AGENTS.md` | Low | CI `yarn agents:check-budget` ratchet | Keep `packages/shared/AGENTS.md` edit net within baseline budget and verify with `node scripts/check-agents-md-budget.mjs` | None |

- **Backward compatibility:** Strictly additive. No changes to `CommandBus` method signatures, `CommandExecuteResult`, error classes, events, DB schema, or `TelemetryRuntime` contract. `resetCommandTelemetryWarningsForTests` is marked `@internal` for unit tests only. Easy single-file rollback if ever needed.

## 📋 Phasing

- **Phase 1 — CommandBus instrumentation:** Add span wrapping, `om.command.duration` recording, error classification, deferred post-commit annotation, and fault-isolated throttled metric-failure logging in `packages/shared/src/lib/commands/command-bus.ts`.
- **Phase 2 — Unit test coverage:** Add unit tests in `packages/shared/src/lib/commands/__tests__/command-bus.test.ts` covering all scenarios and verify all existing `commands/__tests__` suites pass unchanged.
- **Phase 3 — Documentation and capability archive:** Update telemetry metric tables and runtime docs (`.ai/specs/2026-04-29-telemetry-and-otel.md`, `packages/telemetry/README.md`, `apps/docs/docs/framework/runtime/telemetry.mdx`, `packages/shared/AGENTS.md`) and archive the Delta capability spec at `.ai/specs/capabilities/command-bus-telemetry.md`.

## 📋 Implementation Plan

### Phase 1: Instrument CommandBus execute, redo, and undo

1. Add private telemetry helpers in `packages/shared/src/lib/commands/command-bus.ts`:
   - `COMMAND_DURATION_METRIC = 'om.command.duration'` and per-command 30 s throttled warning map (`logCommandMetricFailure`, plus `@internal` `resetCommandTelemetryWarningsForTests()`).
   - `classifyCommandErrorType(err)` applying the bounded categories in design rule 6 with guarded property access.
   - `safeSetSpanAttributes(span, attributes)` guarding `span?.setAttributes?.(...)` in `try/catch`.
   - `recordCommandDuration(commandId, mode, outcome, elapsedMs, finishedAt)` calling `getTelemetryRuntime()?.recordHistogram?.(...)` inside `try/catch`.
   - `runObservedCommand(commandId, mode, fn)` wrapping `withTelemetrySpan(\`command ${commandId}\`, ..., { kind: 'internal', attributes: { 'command.id': commandId, 'command.mode': mode } })`, timing with `performance.now()`, tagging `error.type` on span on catch via `safeSetSpanAttributes`, and recording the histogram in `finally`. Preserve the memoized command promise across provider failures and take the direct path without a runtime as specified in design rule 3.
2. Wrap `CommandBus.execute()` after `resolveHandler(commandId)` succeeds, deriving `mode = options.redoLogEntry ? 'redo' : 'execute'` (so non-redo ambient/atomic executions use `'execute'`) and annotating `safeSetSpanAttributes(span, { 'command.post_commit': 'deferred' })` on the ambient and joined-atomic-replay return branches.
3. Wrap `CommandBus.undo()` after `resolveHandler(log.commandId)` succeeds (including the `isUndoable` check and `runWithContainerWritePin`) with `mode = 'undo'` and annotating `safeSetSpanAttributes(span, { 'command.post_commit': 'deferred' })` on the joined-atomic-replay return branch.

### Phase 2: Unit tests

4. Add unit tests in `packages/shared/src/lib/commands/__tests__/command-bus.test.ts` using `registerTelemetryRuntime` / `resetTelemetryRuntime` and `performance.now` mocking (mirroring `enricher-runner.test.ts`):
   - Successful `execute` → span `command <id>` (`internal`, `command.id`, `command.mode='execute'`) and histogram `om.command.duration` (`outcome='ok'`, `command.mode='execute'`, unit `'s'`).
   - Throwing handler (including `CrudHttpError` 409 and `CommandInterceptorError`) → `outcome='error'`, span `error.type` set, histogram lacks `error.type`, original error rethrown unchanged.
   - `redo` (`options.redoLogEntry` set) → `command.mode='redo'`.
   - `undo` → `command.mode='undo'`, including registered non-undoable command (`outcome='error'`).
   - Deferred post-commit (`command.post_commit='deferred'`) for both `execute()` (ambient and joined atomic replay) and `undo()` (joined atomic replay), verifying deferred `runPostCommit()` is excluded from the recorded duration.
   - Unknown `commandId` in `execute` and expired/missing token or unknown command in `undo` → no span and no histogram label carrying the raw ID.
   - Nested commands → inner span runs inside outer span scope, two histogram points emitted, outer duration includes inner awaited execution.
   - Fault isolation: provider failure before callback entry and after success or rejection, exactly-once execution, original error identity, bounded classification of invalid statuses and custom error names, throwing property access, throwing `recordHistogram` on both succeeding and failing commands, 30 s per-command warning throttling + expiry + cross-command independence, throwing/absent `span.setAttributes`, and older runtime missing `withSpan`/`recordHistogram`.
5. Run all existing `packages/shared/src/lib/commands/__tests__/` tests (`command-bus.ambient.test.ts`, `command-bus.atomic-replay.test.ts`, `command-bus.redo-claim.test.ts`, `undo*.test.ts`, etc.) and verify they pass unchanged.

### Phase 3: Documentation and Delta archive

6. Update documentation:
   - Add `om.command.duration` to the metric tables in `.ai/specs/2026-04-29-telemetry-and-otel.md` and `packages/telemetry/README.md` (including the example list of second-scaled histograms).
   - Document CommandBus spans, `om.command.duration`, deferred post-commit scope, and nested command duration semantics in `apps/docs/docs/framework/runtime/telemetry.mdx`.
   - Add a brief observability note to the `commands/` row in `packages/shared/AGENTS.md` (keeping the file within its `yarn agents:check-budget` ratchet ceiling) and document the `command <commandId>` span-naming exception in `packages/telemetry/AGENTS.md`.
7. Archive the Delta into `.ai/specs/capabilities/command-bus-telemetry.md` on the implementation PR.

## ✅ Final Compliance Report

### `AGENTS.md` Compliance Matrix

| Guide | Status | Notes |
| --- | --- | --- |
| Root `AGENTS.md` | Compliant | Minimal, focused change in `packages/shared/src/lib/commands/command-bus.ts`; no cross-module coupling; no generated files edited by hand; `yarn agents:check-budget` verified. |
| `packages/shared/AGENTS.md` | Compliant | Uses only internal `./telemetry/runtime` bridge (`withTelemetrySpan`, `getTelemetryRuntime`, `reportTelemetryError`); zero dependency on `@open-mercato/telemetry`; `commands/` table updated within byte-budget ratchet. |
| `packages/telemetry/AGENTS.md` | Compliant | Built-in metric `om.command.duration` approved via FR #12175 / PR #12181 and synced to `packages/telemetry/README.md`; low-cardinality labels only (no tenant/org/user/record IDs); `command <commandId>` span-naming exception documented at line 19; span setup/finalization failures reported with stable enumerated codes (`commands.span_setup_failed`, `commands.span_finalization_failed`). |
| `BACKWARD_COMPATIBILITY.md` | Compliant | All 14 contract-surface categories checked: strictly additive, zero breaking changes, existing Change Records (`Command Interceptor HTTP Status`, `Error Reporting Policy`, `Atomic Auth Command Replay`) preserved. |

## 📝 Changelog

- **2026-12-10:** Resolved all Pre-Implementation Spec Audit (`#12181#issuecomment-7592293133`) findings (M1–M4, L1–L3): documented the `command <commandId>` span-naming exception in `packages/telemetry/AGENTS.md` and this spec; pinned the `command.catch(() => {})` unhandled-rejection guard, awaited `span.end()` ordering, `commands.span_setup_failed` / `commands.span_finalization_failed` error-reporting codes, explicit `` `http_${rejection.status}` `` rule, `ownsTransactionLifetime` guard ordering, and `Math.max(0, finishedAt - startedAt)` clamping; fixed stale error-reporting wording; added `Overview`, `Data Models`, `API Contracts`, structured Risk Register, `Final Compliance Report`, and `Changelog` sections.
- **2026-12-10:** Revised spec on PR #12181 (`593d745f8c`, approved by `@pkarw`) with span-provider fault isolation, bounded allowlisted `error.type`, interceptor status validation, and telemetry-disabled fast-path.
- **2026-12-10:** Initial specification authored for FR #12175 (PR #12181).
