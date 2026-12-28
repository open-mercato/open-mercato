# Execution Plan: Enterprise Kafka Provider (Phases 1–4)

Source doc: .ai/specs/enterprise/2026-12-11-enterprise-kafka-provider.md
Refs: #12285
Date: 2026-12-11
Slug: enterprise-kafka-queue-driver
Branch: feat/enterprise-kafka-queue-driver
Engine: om-auto-continue-pr (Phases 1–4)

## Goal

Implement all phases (Phases 1–4) of `.ai/specs/enterprise/2026-12-11-enterprise-kafka-provider.md` (along with the OSS browser event-transport host seam from `.ai/specs/2026-12-07-cross-process-event-transport-providers.md`): ship `@open-mercato/enterprise-kafka-kit`, `@open-mercato/enterprise-queue-kafka`, vendor-neutral OSS persistent `events` and Redis-free `scheduler-execution` Kafka qualification, and `@open-mercato/enterprise-event-transport-kafka`, verified against real Apache Kafka KRaft and PostgreSQL 17 containers, unit/integration tests, and `om-auto-qa-pr`.

## Scope

- New commercial Enterprise workspace package `packages/enterprise-kafka-kit` (`@open-mercato/enterprise-kafka-kit`):
  - `zod`-validated broker/TLS/mTLS/SASL (`none`, `plain`, `scram-sha-256`, `scram-sha-512`, `oauthbearer` OIDC HTTPS-only & AWS MSK IAM SigV4), strict all-loopback check for `tls: false`, distinct `operatorAuth` credential env-var enforcement, cross-field retry/poll/session/heartbeat validation
  - `requireEnterpriseKafka()` (`OM_ENABLE_ENTERPRISE_MODULES=true`) fail-closed gate
  - `@platformatic/kafka` client/admin/producer/consumer factory with bounded deadlines, verified `expectedClusterId` metadata check (on initialization, worker/operator connect, and reconnect/metadata refresh), resource-kind-namespaced SHA-256 identity hashing, and redacted error mapping
- New commercial Enterprise workspace package `packages/enterprise-queue-kafka` (`@open-mercato/enterprise-queue-kafka`):
  - `@open-mercato/queue/driver` v1 (`contractVersion: 1`, `edition: "enterprise"`)
  - `prepareKafkaRoute` with topic/group-separated `sourceIdentity`, `deadLetterIdentity`, `exclusiveIdentities`
  - `createDriver` with idempotent `acks: -1` producer (`compression: 'none' | 'gzip'`, `partitionKey: 'job-id' | 'tenant-id'`, `maxPayloadBytes`, `delayMs === 0`)
  - Consumer-group runner with manual offset commit, contiguous per-partition watermark (`maxInFlightPerPartition` default `1`), poll-loop liveness under pause/backpressure, partition-assignment epoch revocation fencing
  - Optional fixed-delay forward-only retry topic consumer (`x-om-retry-at`, bounded monotonic head wait ≤ `retryDelayMs`, quarantine invalid/missing timestamps) and bounded in-process retry when `retryTopic` is omitted
  - Guaranteed Dead-Letter Topic (`deadLetterTopic`, `acks: -1` before offset advance)
  - Admin lag `status()` (`ready`, `retryReady`, `deadLetterReady`, `consumers`, handling `lowWatermark > 0` and uncommitted groups)
  - Broker-coordinated exclusive DLT partition ownership `redrive()` within the 10 s host deadline, distinct `operatorAuth`, fail-closed malformed stop-before-publish default (`redriveSkipMalformed: false`) and opt-in skip mode (`redriveSkipMalformed: true`)
- Enterprise legal metadata & documentation links (`packages/enterprise/LICENSE.md`, `packages/enterprise/README.md`, `apps/docs/docs/enterprise/overview.mdx`), `Dockerfile` workspace manifest copies, `apps/mercato/src/providers/queue.example.ts` (+ template sync), and Delta archive for Phase 1 requirement in `.ai/specs/enterprise/capabilities/enterprise-kafka-provider.md`.
- Unit tests + real Apache Kafka KRaft Testcontainer acceptance & conformance suite (`verifyQueueDriverConformance`, cluster identity, retry timing under skew/inversion, rebalance epoch fencing, concurrent redrive ownership, poll liveness) + packed standalone smoke test + client boundary verification.

## Non-goals

- Phase 2 (vendor-neutral OSS qualification of `'events'` queue) — ships in its own separate OSS PR per Q1.
- Phase 3 (OSS `'scheduler-execution'` qualification) — gated on unmerged `.ai/specs/2026-12-07-scheduler-trigger-providers.md`.
- Phase 4 (`@open-mercato/enterprise-event-transport-kafka`) — gated on unmerged `.ai/specs/2026-12-07-cross-process-event-transport-providers.md`.
- Modifying any OSS package runtime or adding `@platformatic/kafka` to any OSS package.

## Implementation Plan

### Phase 1: Enterprise Kafka Kit & Queue Driver

1.1 Scaffold Enterprise packages, legal metadata, and Dockerfile manifest entries.
1.2 Run `@platformatic/kafka` SDK capability spike against a local Kafka KRaft Testcontainer and record verified findings before writing production code.
1.3 Implement `@open-mercato/enterprise-kafka-kit` and comprehensive unit tests.
1.4 Implement `@open-mercato/enterprise-queue-kafka` and comprehensive unit tests.
1.5 Verify Phase 1 with `verifyQueueDriverConformance`, full Testcontainers Kafka KRaft acceptance suite, standalone pack smoke test, `yarn check:client-boundaries`, `apps/mercato/src/providers/queue.example.ts` + docs + `yarn template:sync:fix`.
1.6 Archive Phase 1 Delta requirement into `.ai/specs/enterprise/capabilities/enterprise-kafka-provider.md`.

## Risks

- `@platformatic/kafka` SDK capability gaps (e.g., synchronous `onPartitionsRevoked`, poll-loop ticking while paused, Metadata `clusterId`, custom `OAUTHBEARER`, or generation-fenced redrive within 10 s): mitigated by gating production code on Step 1.2 spike against real Kafka KRaft container.
- Rebalance duplicate or stale commit races: mitigated by monotonic per-partition assignment epochs and contiguous watermark tracking.
- Lockfile / workspace version / Dockerfile manifest drift: mitigated by checking `scripts/check-dep-versions.ts`, `scripts/__tests__/dockerfile-runtime-copy.test.mjs`, and full `validation.commands`.

## Progress

PR: #12297

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Enterprise Kafka Kit & Queue Driver

- [x] 1.1 Scaffold Enterprise packages, legal metadata, and Dockerfile manifest entries — 366cb93a63
- [x] 1.2 Run @platformatic/kafka SDK capability spike against Kafka KRaft Testcontainer — 379c2f04d9
- [x] 1.3 Implement @open-mercato/enterprise-kafka-kit with unit tests — 416f72c620
- [x] 1.4 Implement @open-mercato/enterprise-queue-kafka with unit tests — d29fa43c77
- [x] 1.5 Verify conformance, KRaft container acceptance suite, standalone pack, and docs/template sync — a301a6de01
- [x] 1.6 Archive Phase 1 Delta requirement into capability spec — f3cb4e687a

### Phase 2: Persistent `events` Queue Qualification

- [x] 2.1 Un-reserve `'events'` in queue driver runtime (`deadLetter: 'guaranteed'`), route persistent EventBus publishes via `createRoutedQueueProducer('events')`, fail-closed `clearQueue()`, signal-safe shutdown flush, and Kafka KRaft integration test — a2799170a9

### Phase 3: Scheduler Execution & Target Queue Qualification

- [x] 3.1 Un-reserve `'scheduler-execution'` for `routed-queue` trigger providers, add `trigger_source` / `triggered_by_user_id` migration & manual occurrence reservation (HTTP + CLI), update worker/nextRunSync/executions/queue-jobs routes without BullMQ, and verify Redis-free PostgreSQL 17 + Kafka KRaft integration test — 4b249cc8e2

### Phase 4: Browser Event Transport Host Seam & Kafka Adapter

- [x] 4.1 Implement vendor-neutral OSS `@open-mercato/events/transport` seam, `src/providers/event-transport.ts` generator/bootstrap, browser vs private lane isolation in `bridge.ts`, SSE `503` disconnect recovery, UI EventSource retry tests, and `@open-mercato/enterprise-event-transport-kafka` (group-less manual partition assignment, zero consumer groups) verified against real Kafka KRaft + PostgreSQL 17 — aba5d7b689
- [x] 4.2 Update docs, capability archives, integration tests, full validation gates, and auto-QA verification
