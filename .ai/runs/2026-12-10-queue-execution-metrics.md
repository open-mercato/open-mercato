# Execution Plan: Queue wait-time, job-duration and retry metrics (#12174)

Source doc: .ai/specs/2026-04-29-telemetry-and-otel.md
Issue: #12174
Branch: `feat/issue-12174-queue-execution-metrics`
Claim-Run: `177c54ca-4ec0-44c9-8356-3e393486a347`
Claim-Lock-SHA: `662de2c9db18f73afa4a03d3f41ac3eda9e98e16`
Claim-Comment-ID: `7590229809`

## Goal

Emit consistent queue execution metrics (`om.queue.wait_time`, `om.queue.job.duration`, `om.queue.job.retries`) labeled by `queue.name` (and `outcome` on duration) across all queue drivers (local, BullMQ both telemetry and non-telemetry branches, and external driver-runtime), extend seconds histogram buckets for long-running background jobs, and ship per-driver unit tests and updated documentation.

## Scope

- **Shared metrics helper (`@open-mercato/queue-provider-kit`)**:
  - New `packages/queue-provider-kit/src/metrics.ts` exported via additive subpath `./metrics` in `packages/queue-provider-kit/package.json`.
  - Exports `recordJobExecution({ queueName, attemptNumber, availableAtMs, startedAtMs, durationMs, outcome })` (plus helper `parseTimestampMs`).
  - Uses `recordTelemetryMetric` from `@open-mercato/shared/lib/telemetry/runtime`; no-ops when telemetry is disabled; clamps negative waits/durations to `0`; catches and warns on telemetry errors so handler execution is never disrupted.
- **Seconds histogram buckets (`@open-mercato/telemetry`)**:
  - Extend `SECONDS_HISTOGRAM_BUCKETS` in `packages/telemetry/src/provider/otlp-provider.ts` with `30, 60, 300` seconds so multi-minute queue waits and background jobs remain bucketed.
- **Local driver (`@open-mercato/queue-provider-local`)**:
  - Call `recordJobExecution` in `processBatch` for completed (`outcome: 'ok'`) and failed (`outcome: 'failed'`) handler executions; skip recording on `QueuePayloadOpenError` deferrals where the handler never ran.
  - Measure wait from `job.availableAt ?? job.createdAt` to dispatch start, and duration with monotonic `performance.now()`.
- **BullMQ driver (`@open-mercato/queue-provider-bullmq`)**:
  - Call `recordJobExecution` in the worker callback around both the `bullmq-otel` (`if (telemetry)`) and fallback (`runJobInTrace`) branches, after `payloadCodec.open(job.data)` succeeds.
  - Measure wait from `job.timestamp + (job.delay ?? 0)` (falling back to `jobData.createdAt` if `job.timestamp` is absent) to `job.processedOn ?? Date.now()`, and duration with monotonic `performance.now()`.
- **External driver runtime (`@open-mercato/queue`)**:
  - Add optional additive `availableAt?: string` field to `QueueDriverEnvelope` (`packages/queue/src/driver.ts`) and `envelopeSchema` (`packages/queue/src/driver-runtime.ts`), populated only when `delayMs > 0` (old envelopes without `availableAt` fall back to `createdAt`).
  - Call `recordJobExecution` in `deliver()` for `ack` (`outcome: 'ok'`) and handler-throw `retry` (`outcome: 'failed'`), skipping `quarantine` and concurrency/shutdown refusals where the handler never ran.
- **Tests & Docs**:
  - Unit tests covering `recordJobExecution`, `SECONDS_HISTOGRAM_BUCKETS`, local strategy, BullMQ (both `telemetry` and non-`telemetry` branches), and external `driver-runtime`.
  - Update `.ai/specs/2026-04-29-telemetry-and-otel.md`, `apps/docs/docs/framework/runtime/telemetry.mdx`, and `packages/queue/AGENTS.md`.

### Non-goals

- No `tenantId`, `organizationId`, or `jobId` in metric labels (avoid unbounded cardinality).
- No new spans or tracing changes.
- No changes to queue retry, coalescing, or failure-reporting semantics.

## Risks

- Extending `SECONDS_HISTOGRAM_BUCKETS` affects all seconds-unit OTLP histograms (additive 3 buckets: 30, 60, 300 s); noted clearly in the PR body and spec.
- BullMQ's `Job` does not expose a dedicated retry-backoff ready timestamp, so retries on BullMQ compute wait against `job.timestamp + (job.delay ?? 0)` clamped at 0; documented as a driver limitation.
- Adding `availableAt` to `QueueDriverEnvelope` is omitted when `delayMs === 0` so zero-delay payload sizes are untouched and existing envelopes decode identically.

## Implementation Plan

### Phase 1: Shared metrics helper and seconds histogram buckets

- 1.1 Add `packages/queue-provider-kit/src/metrics.ts` (`recordJobExecution`, `parseTimestampMs`) and export `./metrics` in `packages/queue-provider-kit/package.json`.
- 1.2 Extend `SECONDS_HISTOGRAM_BUCKETS` in `packages/telemetry/src/provider/otlp-provider.ts` with `30, 60, 300` and update/add tests in `packages/telemetry/src/__tests__/otlp-integration.test.ts`.

### Phase 2: Instrument queue drivers and add per-driver unit tests

- 2.1 Instrument `packages/queue-provider-local/src/strategy.ts` (`processBatch`).
- 2.2 Instrument `packages/queue-provider-bullmq/src/strategy.ts` (worker callback, both telemetry and non-telemetry branches).
- 2.3 Add optional `availableAt` to `QueueDriverEnvelope` / `envelopeSchema` and instrument `packages/queue/src/driver-runtime.ts` (`deliver`).
- 2.4 Add comprehensive unit tests for `recordJobExecution`, local, BullMQ (both branches), and external `driver-runtime` in `packages/queue/src/__tests__/`.

### Phase 3: Documentation and verification

- 3.1 Update `.ai/specs/2026-04-29-telemetry-and-otel.md`, `apps/docs/docs/framework/runtime/telemetry.mdx`, and `packages/queue/AGENTS.md`; run full validation gate and review.

## Progress

PR: #12180

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared metrics helper and seconds histogram buckets

- [x] 1.1 Add `recordJobExecution` helper and `./metrics` export in `@open-mercato/queue-provider-kit` — 075ef2f57e
- [x] 1.2 Extend `SECONDS_HISTOGRAM_BUCKETS` in `@open-mercato/telemetry` and add bucket coverage — eed3720f5e

### Phase 2: Instrument queue drivers and add per-driver unit tests

- [x] 2.1 Instrument local queue strategy (`packages/queue-provider-local/src/strategy.ts`) — 5286216e15
- [x] 2.2 Instrument BullMQ queue strategy (`packages/queue-provider-bullmq/src/strategy.ts`) — 816003c372
- [x] 2.3 Add optional `availableAt` to external queue envelope and instrument `packages/queue/src/driver-runtime.ts` — 527783c88d
- [x] 2.4 Add per-driver unit tests covering success, failure, retry, delay, quarantine/refusal, and telemetry-off — bdbe850399

### Phase 3: Documentation and verification

- [x] 3.1 Update telemetry spec, runtime docs, and `packages/queue/AGENTS.md` and pass full validation gate — 89d2ab2bff, 1b52162f20
