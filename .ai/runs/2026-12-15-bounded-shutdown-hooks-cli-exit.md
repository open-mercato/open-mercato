# Execution Plan — Bounded Shutdown Hooks and CLI Natural-Exit Flushing

Issue: #12705
Branch: `feat/bounded-shutdown-hooks-cli-exit`
Engine: om-auto-create-pr (steps: 5, --loop: no)

## Goal

Add an optional per-hook `deadlineMs` timeout to `registerDeferredShutdownHook` so slow/hung shutdown hooks cannot block process exit indefinitely, and run registered deferred shutdown hooks during CLI natural exit via `flushBeforeExit()` before telemetry flushes.

## Scope

- **`packages/shared/src/lib/runtime/deferred-shutdown.ts`**:
  - Add exported `DeferredShutdownHookOptions` (`{ deadlineMs?: number }`) as an optional 3rd parameter to `registerDeferredShutdownHook(id, hook, options?)` (additive contract change).
  - In `drainHooks`, when a finite `deadlineMs` is configured, race the hook against a timeout timer (clamped to `>= 0`, `.unref()`-ed, always cleared in `finally`). On expiry, emit one warning via `logger.warn` and one `reportTelemetryError` with `module: 'runtime'`, `code: 'runtime.deferred_shutdown_timeout'`, `attributes: { hookId: id, deadlineMs }`, without blocking remaining hooks or emitting unhandled rejections if the abandoned hook later rejects.
  - Keep hooks registered without `deadlineMs` behaving identically to today.
- **`packages/cli/src/lib/flush-before-exit.ts` & `packages/cli/src/bin.ts`**:
  - Add `runShutdownHooks` (default `runDeferredShutdownHooks`) to `ExitFlushSteps` in `flushBeforeExit()`, running after `flushBroadcasts` and before `flushTelemetry` with best-effort error isolation so exit code is unchanged and telemetry captures hook errors/timeouts.
  - Verified `bin.ts` shutdown ordering against all 8 registered hooks today (`core:cache-singleton`, `core:rate-limiter-singleton`, `core:rate-limiter-admission-provider`, `events:bridge`, `events:producer-queues`, `events:routed-producer`, `search:singletons`, `search:vector-providers`): none depend on open scheduler/queue providers (`events:routed-producer` calls memoized `closeQueueProviders()`, `events:bridge` calls memoized `closeEventTransports()` after `flushBroadcasts` has already flushed). Keep `bin.ts` ordering and document it clearly.
- **Tests**:
  - `packages/shared/src/lib/runtime/__tests__/deferred-shutdown.test.ts`: deadline timeout (timer cleared + unref'd, one warning, one `runtime.deferred_shutdown_timeout` report with `hookId`, sibling hooks still run, late rejection handled cleanly), fast completion clears timer, no-deadline behavior unchanged.
  - `packages/cli/src/lib/__tests__/flush-before-exit.test.ts`: step order (`broadcasts` -> `shutdownHooks` -> `telemetry`), error isolation, default `runDeferredShutdownHooks` integration.
  - `packages/queue/src/worker/__tests__/runner.test.ts`: bounded worker shutdown when a deferred hook with `deadlineMs` never settles.
- **Upgrade note**:
  - `upgrade-notes/unreleased/2026-12-15-bounded-shutdown-hooks-cli-exit.md`: document the CLI natural-exit behavior change and additive `deadlineMs` option.

### Non-goals

- Call-home outbox or Enterprise APM flush hooks themselves.
- SPEC-072 `server` role, process role names, Next.js signal handling, or worker drain order changes from #12336.

## Risks

- Running deferred shutdown hooks on CLI natural exit now tears down singletons (cache, rate limiter, event bridge/producers, search) at the end of returning CLI commands. All existing hooks are idempotent and already tear down on signals; `flushBroadcasts` still runs before `events:bridge` closes event transports.
- Late rejections from abandoned timed-out hooks could trigger Node 24 unhandled-rejection exits if uncaught; mitigated by attaching a `.catch()` handler to the hook task that suppresses secondary error reporting after timeout.

## Implementation Plan

### Phase 1: Bounded per-hook deadlines in shared deferred-shutdown registry

- Step 1.1: Extend `registerDeferredShutdownHook` with optional `{ deadlineMs?: number }` and enforce per-hook deadlines in `drainHooks`.
- Step 1.2: Add unit tests in `packages/shared/src/lib/runtime/__tests__/deferred-shutdown.test.ts`.

### Phase 2: Run deferred shutdown hooks on CLI natural exit

- Step 2.1: Wire `runDeferredShutdownHooks` into `flushBeforeExit()` between broadcast flush and telemetry flush and clarify `bin.ts` comment.
- Step 2.2: Add unit tests in `packages/cli/src/lib/__tests__/flush-before-exit.test.ts` and bounded worker shutdown test in `packages/queue/src/worker/__tests__/runner.test.ts`.

### Phase 3: Upgrade note and validation

- Step 3.1: Add `upgrade-notes/unreleased/2026-12-15-bounded-shutdown-hooks-cli-exit.md`.

## Progress

PR: #12706

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Bounded per-hook deadlines in shared deferred-shutdown registry

- [x] 1.1 Extend `registerDeferredShutdownHook` with optional `{ deadlineMs?: number }` and enforce per-hook deadlines in `drainHooks` — 0865f85092c
- [x] 1.2 Add unit tests for bounded and unbounded deferred shutdown hooks — 0865f85092c

### Phase 2: Run deferred shutdown hooks on CLI natural exit

- [x] 2.1 Wire `runDeferredShutdownHooks` into `flushBeforeExit` and verify `bin.ts` shutdown ordering — a29cbf2ca73
- [x] 2.2 Add CLI exit-flush order tests and bounded worker shutdown test — a29cbf2ca73
- [x] Post-review prep: report `cli.deferred_shutdown_exit_failed` telemetry on exit-hook catch and add child-process `bin.ts` natural-exit integration test — 19acb3fe698

### Phase 3: Upgrade note and validation

- [x] 3.1 Add unreleased upgrade-notes fragment for CLI natural-exit behavior change — a8faf4732fa
