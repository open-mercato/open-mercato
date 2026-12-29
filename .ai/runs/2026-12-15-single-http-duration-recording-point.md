# Execution Plan: Single HTTP Duration Recording Point in API Dispatcher

- **Issue:** #12700
- **Owner:** kmrosiek
- **Branch:** `feat/single-http-duration-recording-point`
- **Engine:** `om-auto-create-pr (steps: 6, --loop: no)`

## Goal

Consolidate all 12 manual `getTelemetryRuntime()?.recordHttpDuration(...)` call sites in the catch-all API dispatcher (`apps/mercato/src/app/api/[...slug]/route.ts`) into a single `try/catch/finally` recording point in `dispatchRequest`, preserving per-path recording behavior while isolating telemetry errors so a throwing sink logs a warning instead of turning a response into a 500.

## Scope

### In scope
- `apps/mercato/src/app/api/[...slug]/route.ts`: extend `AdmittedRouteTelemetryContext` with `admissionRejected` and `skipDuration`, move duration recording into a single `try/catch/finally` in `dispatchRequest` (before `admission.release()`), isolate `recordHttpDuration` in `try/catch` logging a warning via `createLogger('api')` (without calling `reportError`), remove `recordHttpDuration` from `reportDispatcher5xx` and all other exit branches, keep the literal expression `getTelemetryRuntime()?.recordHttpDuration(method, <label>, <status>, startedAt)` so `mercato telemetry init` still recognizes it as wired.
- `packages/create-app/template/src/app/api/[...slug]/route.ts`: sync byte-identically via `yarn template:sync:fix`.
- `apps/mercato/src/__tests__/api-telemetry.test.ts`: preserve existing tests; add parametrized coverage for every path in the issue #12700 table (including `HEAD` recorded as `GET`), no-handler 404, and throwing `recordHttpDuration` isolation on both success and 5xx paths.
- `packages/cli/src/lib/__tests__/fixtures/pre-telemetry-dispatcher.ts.fixture` and `packages/cli/src/lib/__tests__/telemetry-init.test.ts`: switch the round-trip test from stripping the live template to reading a checked-in pre-telemetry scaffold dispatcher fixture while keeping its assertions intact.

### Non-goals
- APM observer, `recordTelemetryHttpDuration`, and `Server-Timing` (#12692).
- Moving or merging lifecycle events.
- Recording 404s or the cross-origin session mutation 403.
- Counting body-streaming time.
- Any change to the `mercato telemetry init` codemod (`packages/cli/src/lib/telemetry-init.ts`).

## Risks

- A missing `skipDuration` flag on the matched-route no-handler 404 branch would cause 404s to be recorded after `routePath` is set; explicitly set `skipDuration = true` on both 404 branches and test both.
- Removing or renaming the literal `getTelemetryRuntime()?.recordHttpDuration` expression would break `mercato telemetry init` idempotency detection (`packages/cli/src/lib/telemetry-init.ts:531-537`); keep the exact literal expression and verify `telemetry-init.test.ts`.
- Leaving a comment containing `recordHttpDuration` would break `grep -c "recordHttpDuration" ... == 1`; keep only the single call line matching that string.
- Calling `reportError` when `recordHttpDuration` throws could recurse into a failing telemetry sink; log via `logger.warn` only and assert `reportError` is not invoked for telemetry errors.

## Implementation Plan

### Phase 1: Consolidate duration recording in API dispatcher and sync template
- **1.1** Refactor `dispatchRequest`, `routeAdmittedRequest`, `reportDispatcher5xx`, and `AdmittedRouteTelemetryContext` in `apps/mercato/src/app/api/[...slug]/route.ts` to a single isolated `recordHttpDuration` call site.
- **1.2** Sync the API dispatcher to `packages/create-app/template/src/app/api/[...slug]/route.ts` via `yarn template:sync:fix`.

### Phase 2: Add dispatcher telemetry tests and CLI pre-telemetry fixture
- **2.1** Add parametrized per-path, no-handler 404, `HEAD`, and throwing-sink isolation tests to `apps/mercato/src/__tests__/api-telemetry.test.ts`.
- **2.2** Check in pre-telemetry scaffold dispatcher fixture and update the round-trip test in `packages/cli/src/lib/__tests__/telemetry-init.test.ts`.

### Phase 3: Validation and review readiness
- **3.1** Run targeted dispatcher, create-app template parity, CLI telemetry-init, and typecheck validations.
- **3.2** Run full configured validation gate (`validation.commands`) and fix any issues.

## Progress
PR: #12701

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Consolidate duration recording in API dispatcher and sync template

- [x] 1.1 Refactor API dispatcher to single isolated recordHttpDuration call site — 9788ef5a67
- [x] 1.2 Sync API dispatcher to create-app template via yarn template:sync:fix — 9788ef5a67

### Phase 2: Add dispatcher telemetry tests and CLI pre-telemetry fixture

- [x] 2.1 Add per-path, no-handler 404, HEAD, and throwing-sink tests to api-telemetry.test.ts — e51c3890128
- [x] 2.2 Check in pre-telemetry fixture and update telemetry-init.test.ts round-trip test — 912c86b4979

### Phase 3: Validation and review readiness

- [x] 3.1 Run targeted dispatcher, template parity, CLI telemetry-init, and typecheck checks — 4467b5a862
- [x] 3.2 Run configured validation checks (scoped to touched packages under lean mode; full-repo test/build deferred to CI) — 4467b5a862
