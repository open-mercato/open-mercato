# Execution Plan — OSS Telemetry, HTTP & Queue Job Observer Seams

Source doc: .ai/specs/2026-12-15-apm-ingestion-seams.md
Spec PR: #12692
Owner: kmrosiek
Branch: feat/apm-ingestion-seams
Engine: om-auto-create-pr (steps: 9, --loop: no)

## Goal

Add zero-dependency MIT OSS observer seams in `@open-mercato/shared`, `@open-mercato/telemetry`, `@open-mercato/core`, `@open-mercato/queue-provider-kit`, `@open-mercato/queue`, `@open-mercato/queue-provider-bullmq`, and `@open-mercato/queue-provider-local` so an in-process APM consumer receives built-in `om.*` metrics, HTTP completions, and queue job completions even when `TELEMETRY_BACKEND=off`, with zero double-counting in dual OTLP+APM mode and zero tenant IDs in OTel metric labels.

## Scope

- **Phase 1 — Runtime Observer Seams, Bridges & Emitter Gating Parity:**
  - Browser-safe single-slot metric, HTTP, and queue job observers, `hasTelemetryMetricConsumer()`, `recordTelemetryHttpDuration()`, `recordTelemetryJobExecution()`, per-`id` `registerWorkerTelemetryStarter()` / `startWorkerTelemetryObservers()`, `withTelemetryTracingSuppressed()`, optional `TelemetryRuntime.withTracingSuppressed`, and `resetTelemetryObserversForTests()` in `packages/shared/src/lib/telemetry/runtime.ts`.
  - Optional `withTracingSuppressed?<T>(fn: () => T): T` on `TelemetryProvider` (`packages/telemetry/src/types.ts`), forwarded in `createRuntime(provider)` (`packages/telemetry/src/init.ts`), and implemented on `OtlpProvider` (`packages/telemetry/src/provider/otlp-provider.ts`).
  - Gating parity across all 5 runtime-gated built-in `om.*` emitters (`command-bus.ts`, `enricher-runner.ts`, `encryption/metrics.ts`, `core/bootstrap.ts`, `queue-provider-kit/src/metrics.ts`).
  - Queue job tenant forwarding (`readJobTenant(...) ?? null`) in `queue-provider-bullmq`, `queue-provider-local`, and `queue/src/driver-runtime.ts`, plus unconditional `await startWorkerTelemetryObservers()` in `packages/queue/src/worker/runner.ts`.
  - Comprehensive unit tests across `shared`, `telemetry`, and `queue`.
- **Phase 2 — Core API Dispatcher Wiring, Existing Test Mocks & Documentation:**
  - Single-point `recordTelemetryHttpDuration(...)` wiring, `moduleId`/`tenantId`/`skipApm`, `MethodMetadata.skipApmTracking` extraction before `beforeAuth` in `packages/core/src/api/dispatcher.ts`.
  - Update the 5 existing dispatcher test mocks in `apps/mercato` and sync their 5 mirrors in `packages/create-app/template` (`yarn template:sync:fix`).
  - Extend `apps/mercato/src/__tests__/api-telemetry.test.ts`.
  - Document observer seams and APM-only collector-pull obligation in `packages/shared/AGENTS.md`.

## Non-goals

- No SQL pool query wrapping (`attachPoolQueryObserver`), no `sanitizeSqlStatement` relocation, no `ApmRequestTraceContext` / `Server-Timing`, no `pool.connect` wait-time intent in APM-only mode, no `crud/conflict-metrics.ts` edits.
- Zero `@open-mercato/enterprise` imports; zero `@opentelemetry/*` imports outside `packages/telemetry/src/provider/otlp-provider.ts`; zero new env vars; zero DB migrations; zero UI changes.
- Do not commit `.ai/specs/2026-12-15-apm-ingestion-seams.md` onto this branch (it merges via design-only spec PR #12692).

## Risks

- Collector-backed gauges could be missed or double-pulled if APM-only pull ownership is violated; mitigated by documented single-puller contract (`getTelemetryRuntime()` check) and unit tests.
- Tenant IDs must never leak into OTel metric labels; mitigated by strict separation in `recordTelemetryHttpDuration` and `recordJobExecution` and verified by unit tests.
- Throwing observers must never disrupt hot paths or recurse into `reportTelemetryError`; mitigated by isolated `try/catch` with 30 s-throttled warnings.

## Progress

PR: #13440

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Runtime Observer Seams, Bridges & Emitter Gating Parity

- [x] 1.1 Add runtime observer seams, worker starters, and tracing suppression bridge in `packages/shared/src/lib/telemetry/runtime.ts` — 503cb3b3827
- [x] 1.2 Add optional `withTracingSuppressed` on `TelemetryProvider`, `init.ts`, and `OtlpProvider` — ec46958b1b6
- [x] 1.3 Update the 5 runtime-gated `om.*` emitters for APM-only and dual-mode parity — 5b9f86b7487
- [x] 1.4 Wire queue job `tenantId` forwarding in 3 callers and `startWorkerTelemetryObservers()` in `worker/runner.ts` — 779ed9e2ca5
- [x] 1.5 Add unit tests for runtime seams, emitter parity, pull ownership, worker starters, job observer, and OTLP tracing suppression — 908d2d7e0a4

### Phase 2: Core API Dispatcher Wiring, Existing Test Mocks & Documentation

- [x] 2.1 Wire `recordTelemetryHttpDuration` and `skipApmTracking` in `packages/core/src/api/dispatcher.ts` — e1f83c3e9b1
- [x] 2.2 Update the 5 dispatcher test mocks in `apps/mercato` and sync mirrors in `packages/create-app/template` — c70f352d736
- [x] 2.3 Extend `apps/mercato/src/__tests__/api-telemetry.test.ts` with HTTP observer and `skipApmTracking` coverage — bab4cc1a47a
- [x] 2.4 Document observer seams and APM-only collector-pull obligation in `packages/shared/AGENTS.md` — f5736ab21f8
