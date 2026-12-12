# Execution Plan: Per-queue `om.queue.job.exhausted` counter (BullMQ + local)

- **Issue:** #12335
- **Branch:** `feat/queue-job-exhausted-metric`
- **Base:** `main`
- **Engine:** `om-auto-create-pr (steps: 4, --loop: no)`

## Goal

Emit an additive per-queue telemetry counter `om.queue.job.exhausted` (unit `{job}`, label `queue.name`) when a job exhausts all retry attempts in the BullMQ (`async`) and Local queue strategies, keeping existing `om.errors` (`queue.job_exhausted`) error reporting unchanged.

## Scope

- **`packages/queue-provider-kit/src/metrics.ts`**: add exported helper `recordJobExhausted(queueName: string)` next to `recordJobExecution`, calling `recordTelemetryMetric` with `kind: 'counter'`, `name: 'om.queue.job.exhausted'`, `value: 1`, `labels: { 'queue.name': queueName }`, `unit: '{job}'`, and catching sink errors with `logger.warn` (never calling `reportError`).
- **`packages/queue-provider-bullmq/src/strategy.ts`**: call `recordJobExhausted(name)` inside the `failed` listener when `exhausted` is `true`, alongside existing `reportQueueError(..., 'queue.job_exhausted', ...)`.
- **`packages/queue-provider-local/src/strategy.ts`**: call `recordJobExhausted(name)` inside the failed-job `catch` block when `exhausted` is `true`, alongside existing `reportQueueError(..., 'queue.job_exhausted', ...)`.
- **Docs**: document `om.queue.job.exhausted` next to `om.queue.job.stalled` in `packages/telemetry/README.md` and `apps/docs/docs/framework/runtime/telemetry.mdx`, noting that external queue drivers rely on broker DLQ metrics.
- **Tests**: add unit tests in `packages/queue/src/__tests__/job-execution-metrics.test.ts` and `packages/queue/src/__tests__/job-failure-reporting.test.ts` covering `recordJobExhausted` (including warning on sink failure and telemetry-off no-op) and both strategies (final attempt records 1, non-exhausted attempt records 0, per-job attempts override in BullMQ, telemetry-off no-op, and sink-error isolation).

### Non-goals

- External queue drivers (`SQS`, `RabbitMQ`, `GCP Pub/Sub`, `Azure Storage`) — `driver-runtime.ts` always returns `retry` and the broker dead-letters, so external drivers rely on broker DLQ metrics.
- Changing or removing `reportQueueError(..., 'queue.job_exhausted', ...)` (`om.errors`).
- Adding high-cardinality labels (tenant, organization, or job IDs) to metrics.

## Implementation Plan

### Phase 1: Helper and Strategy Wiring

- **1.1**: Add `recordJobExhausted` in `packages/queue-provider-kit/src/metrics.ts`.
- **1.2**: Wire `recordJobExhausted(name)` into `packages/queue-provider-bullmq/src/strategy.ts` and `packages/queue-provider-local/src/strategy.ts` when `exhausted` is true.

### Phase 2: Documentation and Tests

- **2.1**: Add `om.queue.job.exhausted` to the metric tables in `packages/telemetry/README.md` and `apps/docs/docs/framework/runtime/telemetry.mdx` (noting external drivers rely on broker DLQ metrics).
- **2.2**: Add unit tests for `recordJobExhausted` and both strategies covering exhausted vs non-exhausted attempts, per-job attempts override, telemetry-off no-op, and sink failure isolation.

## Risks

- Low risk: purely additive counter using the existing shared telemetry bridge (`recordTelemetryMetric`), with try/warn fault isolation so metric sink errors cannot disrupt failure handling, `deadJobIds` bookkeeping, or `onJobAbandoned` callbacks.

## Progress

PR: #12337

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Helper and Strategy Wiring

- [x] 1.1 Add recordJobExhausted helper to queue-provider-kit metrics — 8338046060
- [x] 1.2 Wire recordJobExhausted into BullMQ and Local strategies on final attempt exhaustion — 450dbad0c0

### Phase 2: Documentation and Tests

- [x] 2.1 Document om.queue.job.exhausted in telemetry README and runtime docs — 34ae45ecdf
- [x] 2.2 Add unit tests for recordJobExhausted and both strategies — 50140ecd33
