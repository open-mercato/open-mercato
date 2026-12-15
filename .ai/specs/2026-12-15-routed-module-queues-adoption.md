# Routed Module Queues Adoption & Scalability Plan (OSS)

Extends: .ai/specs/capabilities/npm-queue-drivers.md

## 📝 TLDR

Operators adopting external npm queue drivers (AWS SQS, GCP Pub/Sub, Azure Storage Queue, RabbitMQ, Kafka, or partner OSS drivers) can currently route only **3 of 81 OSS queues** (`events`, `scheduler-execution`, `example-todos-bulk-complete`), leaving the rest pinned to Local files or a single BullMQ/Redis instance. This specification introduces auto-discovered module route qualifications on `WorkerMeta` (emitted directly inside `queue-providers.generated.ts` with monotonic conservative merging), migrates **52 zero-delay and bounded-delay OSS queues** to `createRoutedQueueProducer`, and fences local-baseline shortcuts — lifting OSS external-routing coverage from **3 to 55 queues (67.9%)** with **zero database migrations, zero queue-transport DB coupling, and zero breaking changes**, while mapping the exact follow-up specs for the remaining 23 deferred OSS queues (and 17 Enterprise queues in `.ai/specs/enterprise/`).

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|----------|-----------------|-----|----------|
| Q1 | Should this spec bundle Tier 3 architectural refactors (Search cancel API, `data_sync` DB heartbeat reaper, coalesced outbox decoupling), Tier 2B (long delays and arbitrary waits), and Enterprise modules into one spec, or split them? | Scope this OSS spec strictly to the zero-migration qualification discovery seam + local-shortcut fencing + OSS Tiers 1A, 1B, and 2A (55 routable OSS queues). Defer Tier 1C (credential/PII/raw-body queues), Tier 2B (long delays and waits), Tier 3A/3B/3C (schema/API refactors), and the 17 Enterprise module queues to dedicated follow-up specs (Enterprise under `.ai/specs/enterprise/`). | Enforces `.ai/specs/AGENTS.md` OSS/Enterprise separation and single-capability cohesion: every phase in this spec ships independently with zero DB migrations and zero transport-crypto changes. | reversible |
| Q2 | Where should module route qualifications live and how should they load before `initializeQueueProviders()`? | Add optional `routeQualification?: ModuleQueueRouteQualification` to `WorkerMeta` (`@open-mercato/queue-provider-kit/types`), collected by `yarn generate` directly into `queue-providers.generated.ts` as an additive `moduleQueueRouteQualifications` field on `QueueProviderManifest` (consumed by `instrumentation.ts` and `packages/cli/src/lib/queue-provider-manifest.ts`). | Avoids circular `@open-mercato/shared` ↔ `@open-mercato/queue` dependencies and guarantees qualifications are available before `initializeQueueProviders()` runs in both Next.js and CLI processes. | reversible |
| Q3 | Should queues whose payloads currently carry credentials, raw PII or third-party bodies (11 OSS queues including `channel_discord_interactions`, `customer-accounts-{magic-link,password-reset}-delivery`, `messages-email`, `checkout-email`, `webhook-inbound-dispatch`, `communication-channels-{inbound,draft-outbound}`, `payment-gateways-webhook`, `shipping-carriers-webhook`, `stripe-webhook`) be qualified in this spec under broker-managed encryption, or held back in Tier 1C? | Hold all 11 sensitive queues in deferred **Tier 1C** until a dedicated follow-up either refactors them to ID-only references or adds opt-in `QUEUE_PAYLOAD_ENCRYPTION_KEY` sealing to `driver-runtime.ts`. | Preserves Open Mercato's data-protection posture (no unsealed PII routed to third-party cloud brokers by default) without blocking the 52 ID-ref/trigger queues in Tiers 1A/1B/2A. | reversible |
| Q4 | Should `createModuleQueue` silently route external queues, or keep its fail-closed `QueueProducerRouteError` guard while producers migrate explicitly to `createRoutedQueueProducer`? | Retain `createModuleQueue`'s `QueueProducerRouteError` guard and migrate qualified producers explicitly to `createRoutedQueueProducer`. | Preserves `BACKWARD_COMPATIBILITY.md` and `npm-queue-drivers` fail-closed semantics: handles still calling `clear()`, `getJobCounts()`, or `removeQueuedJobsByScope()` never silently route onto external drivers. | reversible |
| Q5 | Should app-level `queueRouteQualifications` replace or monotonically tighten module-declared qualifications? | **Monotonic conservative merge:** `reserved: true` and the `scheduler-*` prefix ban are un-overridable; app-level entries can only *tighten* a module/shipped floor (`max(delayMs)`, `max(minPayloadBytes)`, `'guaranteed' > 'required'`, logical OR of boolean flags), never weaken it. | Preserves existing `driver-runtime.ts` fail-closed protection on `events` and `scheduler-execution` while allowing operators to enforce stricter retention or dead-letter guarantees per deployment. | reversible |

## 📝 Overview & Problem Statement

Open Mercato ships a vendor-neutral npm queue driver contract (`@open-mercato/queue/driver` v1) enabling deployments to route workloads onto horizontally scalable external brokers (AWS SQS, GCP Pub/Sub, Azure Storage Queue, RabbitMQ, Kafka, or partner OSS drivers) without coupling queue throughput to PostgreSQL or a single Redis server.

An exhaustive audit of `main` (`1f054fe36e`) across all **98** non-template, non-compat workers (**81 OSS** + **17 Enterprise**) reveals that only **3 OSS queues (~3.7%)** are routable today:

1. `events` (`packages/events/src/bus.ts:838`)
2. `scheduler-execution` (`packages/scheduler/src/modules/scheduler/lib/postgresTriggerStore.ts:402`)
3. `example-todos-bulk-complete` (`apps/mercato/src/modules/example/lib/todoBulkComplete.ts:661`)

Five concrete obstacles block the remaining OSS queues from scaling on external brokers:

1. **Centralized qualification bottleneck:** `shippedQualifications` in `packages/queue/src/driver-runtime.ts:109-113` hard-codes only 3 queue names. Every other built-in queue fails `qualifiedRoute()` with `QueueDriverError('invalid_route')` unless operators manually duplicate requirements in `src/providers/queue.ts`.
2. **Baseline-only producer calls:** Module helpers call `createModuleQueue()` (which intentionally throws `QueueProducerRouteError` when externally routed), and several OSS sites (`forms/subscribers/forms-pdf-snapshot.ts:72`, `notifications/cli.ts:8`, `checkout/lib/emailQueue.ts:18`, `messages/subscribers/message-notification.ts:197`, `search/src/queue/{fulltext,vector}-indexing.ts`) call raw `createQueue(...)` directly, bypassing the `QueueProducerRouteError` guard entirely.
3. **Local-baseline shortcut bypasses:** `packages/scheduler/src/modules/scheduler/di.ts:98,152` and `packages/scheduler/src/modules/scheduler/cli.ts:273,349` inject `(name) => createQueue(name, 'local')` into `LocalSchedulerService`, ignoring external routing of `schedule.targetQueue`. Likewise, `packages/webhooks/src/modules/webhooks/lib/queue.ts:30,88` (`ensureLocalWebhookQueueWorkerStarted`, `ensureLocalInboundQueueWorkerStarted`) checks `resolveQueueStrategySetting() === 'async'` without checking `isExternalQueueSelected(queueName)`, spawning a rogue in-process local worker when `QUEUE_STRATEGY=npm:...` uses `baseline: 'local'`.
4. **Unchecked payload-size expectations:** `QueueRouteRequirements` (`packages/queue/src/driver.ts:92-98`) validates `delayMs`, `leaseRenewal`, `abandonment`, `deadLetter`, and `minimumDeadLetterRetentionMs`, but has no `minPayloadBytes` check — so a bulk queue expecting > 48 KiB payloads can pass startup validation on Azure Storage Queue (48 KiB cap) only to fail at runtime with `payload_too_large`.
5. **Broker capability & domain feature gaps (cleanly separated for follow-ups):** 11 OSS queues carry credentials, raw PII or external bodies (Tier 1C), 6 rely on BullMQ/Local-only features (`removeQueuedJobsByScope`, `onJobAbandoned`, `coalesceBy`), and 6 can exceed the 900-second native delay limit.

## 📝 Prior spec drift

Auditing `.ai/specs/capabilities/npm-queue-drivers.md` against `main` (`1f054fe36e`):

- **`.ai/specs/capabilities/npm-queue-drivers.md` — `Explicit queue routing` (Scenario `External route in a mixed deployment`):** States `"the recovery dispatcher, scheduler and events keep using the declared baseline"`. In current code (`packages/queue/src/driver-runtime.ts:109-113`, `packages/events/src/bus.ts:838`, `packages/scheduler/src/modules/scheduler/lib/postgresTriggerStore.ts:402`), both `events` and `scheduler-execution` are already shipped in `shippedQualifications` and routed via `createRoutedQueueProducer`. This spec treats current code as truth.
- **`packages/queue/AGENTS.md` — Strategy Selection:** Documents only `local` and `async`; Phase 2 updates it to document `createRoutedQueueProducer` and `WorkerMeta.routeQualification`.

## 📝 Complete OSS Queue Audit (81 OSS Workers)

*(17 additional commercial workers under `packages/enterprise/` are tracked separately in a companion Enterprise spec under `.ai/specs/enterprise/` per `.ai/specs/AGENTS.md`.)*

### Exact OSS Reconciliation Table (`81 / 81 = 100%`)

| Tier | Scope | Workers | Share | Target External Brokers | Disposition |
|---|---:|---:|---:|---|---|
| **Tier 0** | Already routed & qualified | 3 | 3.7% | All 5 drivers | Shipped (`events`, `scheduler-execution`, `example-todos-bulk-complete`). |
| **Tier 1A** | Scheduler-only zero-delay targets | 27 | 33.3% | **All 5 drivers** | **Phase 1 (this spec):** declare `routeQualification`; route `LocalSchedulerService` queue factory. |
| **Tier 1B** | Direct-enqueue zero-delay (ID-ref / non-PII) | 19 | 23.5% | **All 5 drivers** | **Phase 2 (this spec):** migrate producer to `createRoutedQueueProducer`; declare `routeQualification`. |
| **Tier 2A** | Bounded native-delay (`delayMs` ≤ 900s) | 6 | 7.4% | **SQS & Azure** *(Pub/Sub/RabbitMQ/Kafka fail closed)* | **Phase 3 (this spec):** migrate producer + guard `webhooks` local worker + declare `delayMs`. |
| **Tier 1C** | Credentials, raw PII or external bodies | 11 | 13.6% | All 5 drivers *(after Q3)* | **Follow-up A:** ID-only payload hygiene or additive `driver-runtime` envelope sealing. |
| **Tier 2B** | Long retries, expiry and workflow waits | 6 | 7.4% | Dedicated timer store | **Follow-up D:** Preserve absolute due times with durable scheduling. |
| **Tier 3A** | Scoped cancellation (`removeQueuedJobsByScope`) | 2 | 2.5% | All 5 drivers *(after follow-up)* | **Follow-up B:** generation-fenced cancel on `entity_index_jobs.status` (`fulltext-indexing`, `vector-indexing`) + `BACKWARD_COMPATIBILITY.md` §9 DI wrapper. |
| **Tier 3B** | Abandonment (`onJobAbandoned` + `lockDuration`) | 2 | 2.5% | All 5 drivers *(after follow-up)* | **Follow-up C:** `data_sync_runs` heartbeat column + stale-run reaper (`data-sync-import`, `data-sync-export`). |
| **Tier 3C** | Coalescing (`coalesceBy` + outbox `delayMs`) | 2 | 2.5% | All 5 drivers *(with outbox sweep)* | **Follow-up C:** worker state-version idempotency (`attachments-ocr`) + sweep fallback when `maxDelayMs === 0` (`crud-form-section-outbox`). |
| **Tier 4** | Reserved / singleton gateway | 3 | 3.7% | Baseline only (permanent) | Marked `reserved: true` in Phase 1 (`scheduler-test`, `example-todos-bulk-dispatch`, `channel_discord_gateway`). |
| **Total OSS** | **All OSS workers** | **81** | **100.0%** | **55 routable in this spec (67.9%)** | **78 of 81 (96.3%) across this spec + follow-ups A–D.** |

### Detailed OSS Queue Classification Matrix

| Tier | Count | Logical Queue(s) | Module / Package | Current Producer Site(s) | Required Work / Blocker |
|---|---:|---|---|---|---|
| **0** | 3 | `events`, `scheduler-execution`, `example-todos-bulk-complete` | `events`, `scheduler`, `example` | `createRoutedQueueProducer` | Shipped reference pattern. |
| **1A** | 3 | `ai-agent-run-prune`, `ai-pending-action-cleanup`, `ai-token-usage-prune` | `ai_assistant` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 4 | `cart-expire`, `cart-mark-abandoned`, `cart-purge-expired`, `cart-release-stale-locks` | `cart` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 1 | `checkout-transaction-expiry` | `checkout` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 2 | `communication-channels-poll-tick`, `communication-channels-gmail-renew-watch` | `communication_channels` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 4 | `customer-accounts-cleanup-sessions`, `customer-accounts-cleanup-tokens`, `domain-verification`, `domain-tls-retry` | `customer_accounts` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 1 | `data-sync-scheduled` | `data_sync` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 1 | `forms-retention-purge` | `forms` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 3 | `integration-health-probe`, `integration-log-pruner`, `crud-form-section-outbox-sweep` | `integrations` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 4 | `payment-gateways-status-poller`, `shipping-carriers-status-poller`, `autopay-status-poller`, `gateway-tpay-status-poller` | `payment_gateways`, `shipping_carriers`, `gateway_autopay`, `gateway_tpay` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1A** | 4 | `promotions-code-reservation-sweep`, `push-stuck-reclaim`, `warranty_claims.sla_sweep`, `workflow-definition-metric-rollup` | `promotions`, `push_notifications`, `warranty_claims`, `workflows` | Scheduler target only | Add `routeQualification`; fix `LocalSchedulerService` DI/CLI factory. |
| **1B** | 4 | `catalog-product-bulk-create`, `catalog-product-bulk-delete`, `catalog-category-bulk-create`, `catalog-product-ai-categorize` | `catalog` | `catalog/lib/catalogQueue.ts` (`createModuleQueue`) | Migrate producer; declare `minPayloadBytes` (or bound batch sizes) + `routeQualification`. |
| **1B** | 2 | `customers-deals-bulk-update-owner`, `customers-deals-bulk-update-stage` | `customers` | `customers/lib/bulkDeals.ts` (`createModuleQueue`) | Migrate producer + `routeQualification`. |
| **1B** | 1 | `attachments-document-structure` | `attachments` | `attachments/lib/documentStructure/queue.ts` (`createModuleQueue`) | Migrate producer + `routeQualification` (ID-ref: `attachmentId`). |
| **1B** | 1 | `communication-channels-import-history` | `communication_channels` | `communication_channels/lib/queue.ts` (`createModuleQueue`) | Migrate producer + `routeQualification` (ID-ref: `channelId`). |
| **1B** | 1 | `forms-pdf-snapshot` | `forms` | `forms/subscribers/forms-pdf-snapshot.ts:72` (raw `createQueue`) | Replace raw `createQueue` with `createRoutedQueueProducer` + `routeQualification`. |
| **1B** | 1 | `notifications` | `notifications` | `notifications/cli.ts:8` (raw `createQueue(..., 'async')`) | Replace raw `createQueue` with `createRoutedQueueProducer` + `routeQualification` *(note: respects `QUEUE_STRATEGY=local` instead of hard-coding `'async'`)*. |
| **1B** | 1 | `promotions-code-generate` | `promotions` | `promotions/lib/queues.ts` (`createModuleQueue`) | Migrate producer + `routeQualification` (ID-ref: `codeId`). |
| **1B** | 1 | `staff-timesheets-reapply-rounding` | `staff` | `staff/lib/time-tracking/reapplyRounding.ts` (`createModuleQueue`) | Migrate producer + `routeQualification`. |
| **1B** | 2 | `akeneo-first-import`, `akeneo-delete-imported-products` | `sync_akeneo` | `sync_akeneo/api/{first-import,delete-products}/route.ts` | Migrate producer + `routeQualification`. |
| **1B** | 1 | `tillio-pull` | `tillio` | `tillio/lib/queue.ts` (`createModuleQueue`) | Migrate producer + `routeQualification`. |
| **1B** | 1 | `workflow-instance-bulk-replay` | `workflows` | `workflows/lib/bulk-replay.ts` (`createModuleQueue`) | Migrate producer + `routeQualification`. |
| **1B** | 3 | `example-customers-sync-inbound`, `example-customers-sync-outbound`, `example-customers-sync-reconcile` | `example_customers_sync` | `example_customers_sync/lib/queue.ts` (`createModuleQueue`) | Migrate producer + `routeQualification`. |
| **2A** | 1 | `push-deliveries` | `push_notifications` | `push_notifications/lib/queue.ts` (`createModuleQueue` + `{ delayMs }`) | Migrate producer + `delayMs` (ID-ref: `deliveryId`). |
| **2A** | 3 | `communication-channels-poll`, `communication-channels-gmail-history-sync`, `communication-channels-reactions` | `communication_channels` | `communication_channels/lib/queue.ts` + workers (`{ delayMs }`) | Migrate producer + bounded `delayMs` (ID-refs: `deliveryId`/`channelId`). |
| **2A** | 1 | `payment-session-initialization-prune` | `payment_gateways` | `payment_gateways/workers/session-initialization-prune.ts` (`{ delayMs: 1_000 }`) | Migrate producer + `delayMs: 1_000`. |
| **2A** | 1 | `workflow-invoke-agent` | `workflows` | `workflows/lib/{activity,workflow}-executor.ts` (`{ delayMs }`) | Migrate producer + `delayMs`. |
| **1C** *(deferred)* | 10 | `customer-accounts-magic-link-delivery`, `customer-accounts-password-reset-delivery`, `messages-email`, `checkout-email`, `webhook-inbound-dispatch`, `communication-channels-inbound`, `communication-channels-draft-outbound`, `payment-gateways-webhook`, `shipping-carriers-webhook`, `stripe-webhook` | `customer_accounts`, `messages`, `checkout`, `webhooks`, `communication_channels`, `payment_gateways`, `shipping_carriers`, `gateway_stripe` | `createModuleQueue` / raw `createQueue` (+ inline bypass in `checkout/lib/emailQueue.ts` and local worker in `webhooks/lib/queue.ts`) | **Follow-up A:** carry raw user email or raw third-party webhook/message bodies; require ID-only refactor or `driver-runtime` envelope sealing per Q3. |
| **1C** *(deferred)* | 1 | `channel_discord_interactions` | `channel_discord` | `lib/interactions-queue.ts` | **Follow-up A:** `InteractionDispatchJobPayload.interaction` includes message content and a 15-minute application credential (`interaction.token`). Resolving the bot token separately does not protect it. |
| **2B** *(deferred)* | 1 | `webhook-deliveries` | `webhooks` | `lib/delivery.ts` + `data/validators.ts` | **Follow-up D:** up to 30 retries. Attempt 11 schedules 1,024 seconds plus 0–999 ms jitter. |
| **2B** *(deferred)* | 2 | `attachments-quota-recovery`, `storage-s3-quota-recovery` | `attachments`, `storage_s3` | `objects/signed-url.ts` and `lib/storage-service.ts` | **Follow-up D:** both schedule recovery at reservation expiry. Signed uploads default to 3,600 seconds. |
| **2B** *(deferred)* | 2 | `communication-channels-system-email`, `communication-channels-outbound` | `communication_channels` | `lib/system-email-queue.ts` and `workers/outbound-delivery.ts` | **Follow-up D:** system email backs off to 1,800 seconds plus jitter. Outbound key outages can honor `Retry-After` within a one-hour window. |
| **2B** *(deferred)* | 1 | `workflow-activities` | `workflows` | `workflows/lib/activity-executor.ts` (arbitrary `WAIT` `delayMs`) | **Follow-up D:** arbitrary multi-day `WAIT` exceeds SQS (900s) and Azure TTL. |
| **3A** *(deferred)* | 2 | `fulltext-indexing`, `vector-indexing` | `search` | `search/src/modules/search/di.ts:207-208,300-305` (raw `createQueue` + `removeQueuedJobsByScope`) | **Follow-up B:** generation-fenced cancel on `entity_index_jobs.status` + §9 `Queue<T>` DI compatibility. |
| **3B** *(deferred)* | 2 | `data-sync-import`, `data-sync-export` | `data_sync` | `data_sync/lib/queue.ts` (`onJobAbandoned` + `lockDuration`) | **Follow-up C:** `data_sync_runs.heartbeat_at` + stale-run reaper worker. |
| **3C** *(deferred)* | 2 | `attachments-ocr`, `crud-form-section-outbox` | `attachments`, `integrations` | `coalesceBy` (+ `delayMs` in `crud-form-outbox.ts:48`) | **Follow-up C:** state-version idempotency + outbox sweep fallback when `maxDelayMs === 0`. |
| **4** *(pinned)* | 3 | `scheduler-test`, `example-todos-bulk-dispatch`, `channel_discord_gateway` | `scheduler`, `example`, `channel_discord` | Reserved / singleton WebSocket gateway | Permanently baseline-only (`reserved: true`). |

## 📝 Proposed Solution

### Research Against Open-Source Market Leaders

Comparing Open Mercato's queue routing against **Celery/Kombu** (broker-agnostic routing tables), **Laravel Queue** (per-queue driver connections), **Temporal** (stateless task queues decoupled from durable DB state), and **MassTransit** (consumer-owned idempotency):

- **Adopted:** Producers depend only on a thin logical-queue publish interface (`createRoutedQueueProducer`), while worker declarations carry their own broker-capability floor (`routeQualification`) so adding a new module never creates a central bottleneck in `@open-mercato/queue`. The queue transport stays 100% DB-free so AWS SQS / GCP Pub/Sub / Kafka throughput never contends on PostgreSQL.
- **Intentionally skipped:** We do not emulate Redis coalescing, BullMQ `onJobAbandoned`, or broker-side queue scanning inside `@open-mercato/queue` using Postgres tables — those belong to domain-specific follow-up specs where durable domain records already exist.

### Core Mechanisms

1. **Manifest-Carried Module Route Qualifications (No Boot-Order Race, No Circular Deps):**
   - Define `ModuleQueueRouteQualification` in `@open-mercato/queue-provider-kit/types` (re-exported from `@open-mercato/queue/driver`) and add optional `routeQualification?: ModuleQueueRouteQualification` to `WorkerMeta` (`packages/queue-provider-kit/src/types.ts:509`) and `SerializableWorkerMetadata` (`packages/cli/src/lib/generators/module-registry.ts:283`).
   - Add optional `minPayloadBytes?: number` to `QueueRouteRequirements` (`packages/queue/src/driver.ts:92-98`), `requirementsSchema`, and `supportsRoute()` (`capabilities.maxPayloadBytes >= requirements.minPayloadBytes`) so large bulk workloads fail closed at startup on brokers with tight size limits (e.g. Azure's 48 KiB).
   - Extend `packages/cli/src/lib/generators/queue-providers.ts` so `yarn generate` collects `routeQualification` from all enabled module workers and emits `moduleQueueRouteQualifications` **directly inside `queue-providers.generated.ts`** on `QueueProviderManifest`.
   - Pass `moduleQualifications: manifest.moduleQueueRouteQualifications` into `initializeQueueProviders(...)` from both `apps/mercato/src/instrumentation.ts` (+ `packages/create-app/template/src/instrumentation.ts` via `yarn template:sync:fix`) and `packages/cli/src/lib/queue-provider-manifest.ts`. Because `queue-providers.generated.ts` is already the single early-bootstrap manifest loaded before any route runs, both Next.js and CLI processes receive module qualifications before `initializeQueueProviders` executes.

2. **Monotonic Conservative Precedence in `driver-runtime.ts`:**
   - Before validating against `requirementsSchema` (`z.strictObject`), strip advisory/control keys (`payloadClass`, `reserved`).
   - Keep `reservedQueueNames`, `name.startsWith('scheduler-') && name !== 'scheduler-execution'`, and any `moduleQueueRouteQualifications[name]?.reserved === true` **un-overridably rejected** (`QueueDriverError('invalid_route')`).
   - When both a module/shipped default and an app-level `queueRouteQualifications[name]` entry exist, merge them **monotonically** so app configuration can only *tighten* requirements (`max(delayMs)`, `max(minPayloadBytes)`, `max(minimumDeadLetterRetentionMs)`, `'guaranteed' > 'required'`, logical OR of `leaseRenewal`/`abandonment`), never weaken a module's or shipped queue's safety floor.

3. **Producer Migration, Local-Shortcut Fencing, and Static Guard:**
   - Migrate `LocalSchedulerService` injection points (`packages/scheduler/src/modules/scheduler/di.ts:98,152` and `packages/scheduler/src/modules/scheduler/cli.ts:273,349`) to route externally selected target queues via `createRoutedQueueProducer`.
   - Guard `ensureLocalWebhookQueueWorkerStarted` in `packages/webhooks/src/modules/webhooks/lib/queue.ts:30` with `if (isExternalQueueSelected(WEBHOOK_DELIVERIES_QUEUE)) return` (and mirror the guard on `ensureLocalInboundQueueWorkerStarted` defensively).
   - Migrate all Tier 1B (19 queues) and Tier 2A (6 queues) producers from `createModuleQueue` / raw `createQueue` to `createRoutedQueueProducer`.
   - Add a repository-wide static gate test (`packages/queue/src/__tests__/routed-qualification-audit.test.ts`) verifying that every non-reserved qualified queue has no unguarded `createModuleQueue`/`createQueue` producer call site (explicitly allowlisting baseline-only admin/introspection surfaces such as `queue-status-registry.ts`, `removeQueuedJobsByScope` behind `!isExternalQueueSelected`, and test fixtures).

### Alternatives Considered

- **Out-of-band `setGeneratedQueueRouteQualifications()` called from `bootstrap-common.ts`:** Rejected — `instrumentation.ts` and CLI commands run `initializeQueueProviders()` before `bootstrap-common.ts` (and CLI never imports `bootstrap-common.ts`), which would cause immediate `invalid_route` startup failures.
- **Making `createModuleQueue` auto-route external queues:** Rejected — `createModuleQueue` returns a full `Queue<T>` surface (`clear`, `getJobCounts`, `removeQueuedJobsByScope`, `process`); keeping it fail-closed catches accidental baseline-only assumptions at test/startup time.
- **Emulating broker-missing features in Postgres inside `@open-mercato/queue`:** Rejected — would couple external broker throughput (SQS/Kafka/Pub/Sub) to PostgreSQL write IOPS.

## 📝 Delta

### Capability: npm-queue-drivers

#### ADDED Requirement: Module-declared route qualifications
The system SHALL allow modules to declare static `routeQualification` requirements on `WorkerMeta`, collect them during `yarn generate` into `queue-providers.generated.ts` as `moduleQueueRouteQualifications` on `QueueProviderManifest`, and validate `minPayloadBytes` alongside existing capability checks before opening broker connections.

##### Scenario: Routing a module-qualified queue without manual app qualification
- WHEN a module worker exports `metadata.routeQualification` (e.g. `{ deadLetter: 'required', minPayloadBytes: 65536 }`), `yarn generate` has run, and an operator adds that queue to `QUEUE_ROUTES` under `QUEUE_STRATEGY=npm:<driver>`
- THEN both Next.js (`instrumentation.ts`) and CLI (`mercato queue worker` / `routing` / `status`) load `moduleQueueRouteQualifications` before `initializeQueueProviders()` and activate the route when the driver satisfies all capabilities, or fail closed with `incompatible_route` when `capabilities.maxPayloadBytes < minPayloadBytes`

##### Scenario: Monotonic app-level qualification tightening
- WHEN `src/providers/queue.ts` declares `queueRouteQualifications[queueName]` for a shipped or module-qualified queue
- THEN the host merges the app entry conservatively on top of the module/shipped floor (tightening `delayMs`, `minPayloadBytes`, `minimumDeadLetterRetentionMs`, `deadLetter`, `leaseRenewal`, `abandonment` without allowing any floor to be weakened), and rejects any attempt to route a `reserved: true` or reserved `scheduler-*` queue

#### ADDED Requirement: Local-shortcut fencing on externally routed queues
The system SHALL NOT execute jobs inline or start in-process Local queue workers for a queue selected in `QUEUE_ROUTES`, even when `QUEUE_ROUTES.baseline` is `'local'`.

##### Scenario: Externally routed queue under local baseline
- WHEN `QUEUE_STRATEGY=npm:<driver>` with `QUEUE_ROUTES.baseline = "local"` routes a Tier 1A scheduler target queue externally
- THEN producers and `LocalSchedulerService` publish exclusively through the external driver and no in-process Local consumer is started for that queue

#### ADDED Requirement: Deferred workloads stay on the baseline
The generated manifest SHALL omit Tier 1C and 2B qualifications. Test explicit routes without custom app qualifications and expect `invalid_route` before broker publication. Keep the existing baseline producers and scheduling behavior.

##### Scenario: Discord interaction confidentiality
- WHEN a fixture contains distinct sentinel values for the interaction token and message content
- THEN assert zero external publishes today. Before Follow-up A enables routing, capture the actual encoded envelope at the driver boundary, including metadata. Decode transport encodings and assert neither sentinel appears in plaintext. Verify authorized processing through a scoped ID lookup or authenticated decryption.

##### Scenario: Supported delays exceed native scheduling
- WHEN a fake clock exercises webhook attempts 10 and 11 with fixed jitter, both default one-hour signed uploads, system email retry 6 and an outbound key outage with a 1,200-second retry hint
- THEN verify baseline schedules at 512 and 1,024 seconds plus jitter, the two reservation expiries, 960 seconds plus jitter and 1,200 seconds respectively. Assert no external publish. Repeat in Follow-up D with a 900-second driver and a restart between rechecks. Assert no early execution and one logical effect per due job.

#### MODIFIED Requirement: Explicit queue routing
An explicit npm selection SHALL serve any qualified logical queue listed in `QUEUE_ROUTES` (resolved from `shippedQualifications`, generated `moduleQueueRouteQualifications`, and `queueRouteQualifications` via monotonic merge), and the configured baseline SHALL serve unlisted and reserved queues (`scheduler-test`, `example-todos-bulk-dispatch`, any `scheduler-*` queue other than `scheduler-execution`, and any worker marked `reserved: true`). Missing or incompatible registrations and routes SHALL fail closed. Operators SHALL compare redacted routing fingerprints and worker readiness before resuming producers at cutover.

##### Scenario: External route for a module-qualified workload in a mixed deployment
- WHEN the configured npm driver serves a module-qualified queue (e.g. `cart-expire`, `catalog-product-bulk-delete`, or `push-deliveries`)
- THEN its producer(s) and worker use that driver, `mercato queue routing` includes its external resource fingerprint, and unlisted/reserved queues keep using the declared baseline

Frozen by: `packages/queue/src/__tests__/driver-runtime.test.ts`

## 📝 Architecture

```mermaid
flowchart LR
  subgraph BuildTime["Generate Time (New)"]
    WM["WorkerMeta.routeQualification<br/>(OSS modules)"] --> GEN["yarn generate<br/>queue-providers.generated.ts<br/>(+ moduleQueueRouteQualifications)"]
  end

  subgraph Boot["Early Process Bootstrap (Existing + Extended)"]
    GEN --> INST["Next.js instrumentation.ts<br/>& CLI queue-provider-manifest.ts"]
    APP["src/providers/queue.ts<br/>queueRouteQualifications (Existing)"] --> INST
    INST --> DR["driver-runtime.ts<br/>initializeQueueProviders()<br/>Monotonic merge + minPayloadBytes check"]
  end

  subgraph Producers["Module Producers (Migrated)"]
    P1["Tier 1A / 1B / 2A Producers<br/>createRoutedQueueProducer(name, opts)"] -->|"isExternalQueueSelected = true"| EXT["External Driver v1<br/>SQS / Azure / PubSub / RabbitMQ / Kafka"]
    P1 -->|"isExternalQueueSelected = false"| BASE["Baseline Queue<br/>Local / BullMQ (Existing)"]
    LS["LocalSchedulerService<br/>(di.ts & cli.ts factories fixed)"] --> P1
  end

  subgraph Consumers["Workers (Existing Runner)"]
    EXT --> WR["runWorker / worker --all<br/>startExternalQueueWorker (Existing)"]
    BASE --> WR
  end
```

*Architecture takeaway:* Generated module qualifications ride inside `queue-providers.generated.ts` alongside `queueProviders`, eliminating boot-order drift between Next.js and CLI. Zero database queries are added to `driver-runtime.ts` or external drivers; external broker throughput remains decoupled from PostgreSQL.

### Cross-System Constraints

- **DB connection budget (`packages/queue/AGENTS.md`):** Routing workloads externally lets operators split `worker --all` into dedicated per-queue worker pods (`mercato queue worker push-deliveries --concurrency=10`). Total connections across pods must still respect `Σ(pod DB_POOL_MAX) + web_pools ≤ Postgres max_connections` (or PgBouncer).
- **Queue Status Dashboard (`packages/core/src/modules/configs/lib/queue-status-registry.ts`):** `resolveStatusQueue()` already throws `QueueIntrospectionUnavailableError` for any externally routed queue (`isExternalQueueSelected(queueName)`).
- **Tenant attribution (`@open-mercato/queue-provider-kit/attribution`):** `driver-runtime.ts:532` attaches observability-only `_tenant` metadata when payloads carry top-level `tenantId`; trigger-only Tier 1A payloads without `tenantId` omit `_tenant` cleanly (existing behavior).
- **Template Sync:** Changes to `apps/mercato/src/instrumentation.ts` or `apps/mercato/src/modules/example/**` must mirror to `packages/create-app/template/` via `yarn template:sync:fix`.

## 📝 Data Model

No database entities, columns, or migrations are added or modified by this specification. All qualification metadata is static TypeScript emitted at generate time.

## 📝 API Contracts

### 1. Additive Qualification Types (`packages/queue-provider-kit/src/types.ts` & `packages/queue/src/driver.ts`)

```ts
// packages/queue/src/driver.ts (additive optional field on QueueRouteRequirements)
export type QueueRouteRequirements = {
  delayMs?: number
  minPayloadBytes?: number
  leaseRenewal?: boolean
  abandonment?: boolean
  deadLetter?: 'required' | 'guaranteed'
  minimumDeadLetterRetentionMs?: number
}

// packages/queue-provider-kit/src/types.ts (no circular dependency on @open-mercato/shared)
export type QueueRoutePayloadClass = 'trigger' | 'id-ref' | 'contains-pii'

export type ModuleQueueRouteQualification = {
  delayMs?: number
  minPayloadBytes?: number
  leaseRenewal?: boolean
  abandonment?: boolean
  deadLetter?: 'required' | 'guaranteed'
  minimumDeadLetterRetentionMs?: number
  payloadClass?: QueueRoutePayloadClass
  reserved?: boolean
}

// Additive optional field on existing WorkerMeta (packages/queue-provider-kit/src/types.ts:509)
export interface WorkerMeta {
  // ...existing fields unchanged...
  routeQualification?: ModuleQueueRouteQualification
}
```

### 2. Additive Manifest Field (`packages/queue/src/driver.ts` & `queue-providers.generated.ts`)

```ts
export type QueueProviderManifest = {
  queueProviders: readonly QueueProviderRegistration[]
  queueRouteQualifications?: Readonly<Record<string, QueueRouteRequirements>>
  /** Auto-discovered module worker qualifications emitted by `yarn generate`. */
  moduleQueueRouteQualifications?: Readonly<Record<string, ModuleQueueRouteQualification>>
}
```

- `packages/cli/src/lib/generators/queue-providers.ts` scans enabled modules' worker metadata (reusing the same static AST/module metadata extraction as `module-registry.ts`), merges multiple workers sharing one logical queue conservatively (`max(delayMs)`, `max(minPayloadBytes)`, `max(minimumDeadLetterRetentionMs)`, `'guaranteed' > 'required'`, logical OR of booleans, `reserved: true` wins; conflicting `reserved: true` vs routable emits a build-time error), and writes sorted `moduleQueueRouteQualifications` into `queue-providers.generated.ts`.

### 3. Producer Contract

Keep existing full `Queue<T>` getters for baseline administration and introspection. Guard these operations with `!isExternalQueueSelected(name)`. Only Tier 1B and Tier 2A enqueue sites switch from `createModuleQueue(name, opts)` / `createQueue(name, ...)` to `createRoutedQueueProducer(name, opts)` (`Pick<Queue<T>, 'name' | 'enqueue'>`). Unrouted deployments continue to receive `createModuleQueue(name, opts)` underneath.

## 📝 Migration & Backward Compatibility

Verified against `BACKWARD_COMPATIBILITY.md`:
- **Zero breaking changes** to any FROZEN or STABLE contract surface (`Queue<T>`, `createQueue`, `createModuleQueue`, `createRoutedQueueProducer`, `QueueDriverDefinition` v1, `WorkerMeta`, `QUEUE_STRATEGY`, `QUEUE_ROUTES`, CLI flags).
- **Unrouted deployments:** 100% unchanged; no migrations, no env var edits, no behavior shifts. *(One intentional CLI fix in Phase 2: `packages/core/src/modules/notifications/cli.ts:8` stops hard-coding `'async'` and respects `QUEUE_STRATEGY`, matching every other module CLI.)*
- **Rolling deploy & cutover ordering:** Always deploy code + regenerated `queue-providers.generated.ts` to **all** web and worker processes **first**, verify `yarn mercato queue routing` matches across pods, and add the queue to `QUEUE_ROUTES` **second** (after draining baseline jobs). Reversing the order causes older pods lacking the new generated manifest to reject the route with `invalid_route` or `QueueProducerRouteError`.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Failure Mode | Expected Behavior / Mitigation |
|---|---|---|
| Multiple workers share one logical queue with differing `routeQualification` | Under-qualified broker accepted | Generator merges conservatively (`max` bounds, strongest `deadLetter`, OR booleans) and fails `yarn generate` if one worker marks `reserved: true` while another declares a routable qualification. |
| Operator adds `queueRouteQualifications` entry trying to weaken `events` or a module's `delayMs` | Safety floor bypassed | Monotonic merge keeps the stricter value from module/shipped defaults; `reserved` and non-`scheduler-execution` `scheduler-*` queues stay rejected. |
| Operator routes Tier 2A delayed queue (e.g. `payment-session-initialization-prune`, `delayMs: 1_000`) to GCP Pub/Sub, RabbitMQ, or Kafka (`maxDelayMs: 0`) | Runtime `unsupported_delay` errors | Startup fails closed with `QueueDriverError('incompatible_route')` before traffic is served. |
| Operator routes bulk queue with `minPayloadBytes: 65_536` to Azure Storage Queue (`maxPayloadBytes: 49_152`) | Runtime `payload_too_large` | Startup fails closed with `QueueDriverError('incompatible_route')`. |
| At-least-once redelivery on external brokers (SQS visibility expiry / Pub/Sub crash before `ack`) | Duplicate side effects (notifications, push sends, bulk updates) | Every migrated Tier 1B/2A worker must pass a duplicate-delivery idempotency test (DB unique/status check or idempotency key) before adding `routeQualification`. |
| `QUEUE_ROUTES.baseline = "local"` with externally routed Tier 1A target | In-process local worker or local queue file created | `!isExternalQueueSelected(queueName)` guards prevent local worker startup and route `LocalSchedulerService` through `createRoutedQueueProducer`. |
| Rolling deploy adds a newly qualified queue to `QUEUE_ROUTES` before all pods receive updated `queue-providers.generated.ts` | Older pods fail startup or throw `QueueProducerRouteError` | Documented two-step cutover: deploy code + manifest first, activate `QUEUE_ROUTES` second. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected Area | Mitigation | Residual Risk |
|---|---|---|---|---|
| **Boot-order mismatch** between Next.js and CLI manifest loading | High | `instrumentation.ts`, `queue-provider-manifest.ts` | Emit `moduleQueueRouteQualifications` inside `queue-providers.generated.ts` (loaded by both entry points before `initializeQueueProviders`); cover both entry points with unit tests. | Very low. |
| **Non-idempotent worker side effects** under external broker at-least-once redelivery | High | `notifications`, `push_notifications`, `communication_channels`, `catalog`, `promotions` | Require explicit idempotency verification test per migrated module before declaring `routeQualification`. | Low–Medium for third-party APIs without native idempotency keys (documented per module). |
| **DB connection exhaustion** when scaling external workers horizontally | Medium | PostgreSQL connection pool | Preserve `worker --all` budget clamp and document per-pod `DB_POOL_MAX` sizing + PgBouncer requirement. | Operational sizing responsibility. |
| **Split-brain regression** if a future PR adds a raw `createQueue`/`createModuleQueue` producer for a qualified queue | Medium | All OSS modules | Static gate test (`routed-qualification-audit.test.ts`) runs in CI with an explicit allowlist for admin/introspection surfaces. | Very low. |

## 📋 Phasing

- **Baseline (today):** `3` of 81 OSS queues routable (`3.7%`).
- **Phase 1 — Qualification Seam, Local-Shortcut Fencing & Tier 1A Scheduler-Only Queues (`+27` → `30 / 81`, `37.0%`, all 5 drivers):**
  - `WorkerMeta.routeQualification`, `minPayloadBytes`, `queue-providers.generated.ts` emission, monotonic merge in `driver-runtime.ts`, `LocalSchedulerService` DI/CLI factory routing, static producer-seam gate, and qualification of all 27 Tier 1A + 3 Tier 4 (`reserved: true`) workers.
- **Phase 2 — Tier 1B Zero-Delay ID-Ref Module Producers (`+19` → `49 / 81`, `60.5%`, all 5 drivers):**
  - Migrate all 19 Tier 1B OSS producers (`catalog`, `customers`, `attachments-document-structure`, `communication-channels-import-history`, `forms-pdf-snapshot`, `notifications`, `promotions`, `staff`, `sync_akeneo`, `tillio`, `workflows` bulk replay, `example_customers_sync`) to `createRoutedQueueProducer`, verify idempotency, and declare `routeQualification`.
- **Phase 3 — Tier 2A Bounded Native-Delay Producers (`+6` → `55 / 81`, `67.9%`, SQS & Azure):**
  - Guard `webhooks` local worker shortcut and migrate all 6 Tier 2A bounded-delay OSS producers (`push-deliveries`, 3 `communication_channels` delayed queues, `payment-session-initialization-prune`, `workflow-invoke-agent`) with explicit `delayMs` requirements.

### Planned Follow-Up Specifications (Out of Scope Here)

1. **Follow-up A (OSS — Tier 1C, 11 queues):** Envelope payload sealing in `driver-runtime.ts` vs ID-only payload refactor for credential/PII/raw-body queues (`channel_discord_interactions`, `customer-accounts-*`, `messages-email`, `checkout-email`, `webhook-inbound-dispatch`, `communication-channels-{inbound,draft-outbound}`, `payment-gateways-webhook`, `shipping-carriers-webhook`, `stripe-webhook`).
2. **Follow-up B (OSS — Tier 3A, 2 queues):** Generation-fenced search cancellation on `entity_index_jobs.status` + `BACKWARD_COMPATIBILITY.md` §9 `Queue<T>` DI wrapper for `fulltext-indexing` and `vector-indexing`.
3. **Follow-up C (OSS — Tier 3B/3C, 4 queues):** `data_sync_runs.heartbeat_at` + stale-run reaper (`data-sync-import`, `data-sync-export`), `attachments-ocr` uncoalesced idempotency, and `crud-form-section-outbox` sweep fallback when `maxDelayMs === 0`.
4. **Follow-up D (OSS — Tier 2B, 6 queues):** Cover workflow waits, webhook retries, both quota recovery queues and both long-delay communication queues. Persist the original due time in the domain layer. Bounded rechecks must survive restarts, recheck the deadline before acting and tolerate duplicates. Never clamp a retry or expiry to the broker limit.
5. **Follow-up E (Enterprise — `.ai/specs/enterprise/`, 17 queues):** Commercial adoption of this OSS seam across `agent_orchestrator`, `backups`, `data_exit`, `privacy`, and `security`.

## 📋 Implementation Plan

### Phase 1: Qualification Seam, Local-Shortcut Fencing & Tier 1A Scheduler-Only Queues

1. **Characterize existing qualification & reservation behavior (`MODIFIED` freeze step):**
   - Extend `packages/queue/src/__tests__/driver-runtime.test.ts` to pin `shippedQualifications`, `reservedQueueNames`, the `scheduler-*` prefix ban, and `queueRouteQualifications` behavior on unchanged code. Commit alone.
2. **Add `ModuleQueueRouteQualification`, `minPayloadBytes`, and manifest generation:**
   - Add `minPayloadBytes?: number` to `QueueRouteRequirements` in `packages/queue/src/driver.ts`, `requirementsSchema`, and `supportsRoute()` in `packages/queue/src/driver-runtime.ts`.
   - Add `ModuleQueueRouteQualification` and `routeQualification?` to `WorkerMeta` in `packages/queue-provider-kit/src/types.ts` and `SerializableWorkerMetadata` in `packages/cli/src/lib/generators/module-registry.ts`.
   - Extend `packages/cli/src/lib/generators/queue-providers.ts` to emit `moduleQueueRouteQualifications` inside `queue-providers.generated.ts` with conservative multi-worker merging and conflict detection.
   - Pass `moduleQueueRouteQualifications` through `apps/mercato/src/instrumentation.ts`, `packages/create-app/template/src/instrumentation.ts` (`yarn template:sync:fix`), and `packages/cli/src/lib/queue-provider-manifest.ts` into `initializeQueueProviders()`, implementing monotonic merge + stripping of `payloadClass`/`reserved` in `qualifiedRoute()`.
   - *Verification:* Unit tests in `packages/queue` and `packages/cli` covering Next.js + CLI manifest loading, monotonic tightening, `reserved: true` rejection, `scheduler-*` prefix ban, and `minPayloadBytes` failure on small-payload drivers.
3. **Fix `LocalSchedulerService` external target dispatch:**
   - Update the queue factories in `packages/scheduler/src/modules/scheduler/di.ts:98,152` and `packages/scheduler/src/modules/scheduler/cli.ts:273,349` to return `createRoutedQueueProducer(name)` when `isExternalQueueSelected(name)` is true.
   - *Verification:* Unit test proving a local-baseline scheduler dispatches an externally routed target queue to the external driver without writing a local queue file.
4. **Annotate all 27 Tier 1A workers & 3 Tier 4 reserved workers + add static producer-seam gate:**
   - Add `routeQualification: { deadLetter: 'required', payloadClass: 'trigger' }` to all 27 Tier 1A workers and `routeQualification: { reserved: true }` to `scheduler-test`, `example-todos-bulk-dispatch`, and `channel_discord_gateway`.
   - Add `packages/queue/src/__tests__/routed-qualification-audit.test.ts` checking that every non-reserved qualified queue has no unguarded `createModuleQueue`/`createQueue` producer call site (explicitly allowlisting `queue-status-registry.ts`, `!isExternalQueueSelected`-guarded baseline admin paths, and test fixtures).
   - Run `yarn generate`, `yarn build:packages`, `yarn typecheck`, `yarn test`, plus an integration test routing a Tier 1A queue end-to-end via the OSS partner driver fixture (`packages/queue/fixtures/partner-driver`).

### Phase 2: Tier 1B Zero-Delay ID-Ref Module Producers (19 Queues)

5. **Migrate raw `createQueue()` Tier 1B producers (`forms-pdf-snapshot`, `notifications`):**
   - Switch `packages/core/src/modules/forms/subscribers/forms-pdf-snapshot.ts:72` and `packages/core/src/modules/notifications/cli.ts:8` to `createRoutedQueueProducer`, declare `routeQualification`, and verify idempotency + both baseline/external delivery in unit tests.
6. **Migrate Core & Extension Tier 1B `createModuleQueue` helpers (17 queues):**
   - Migrate `catalog` (4 queues — audit batch payload sizes and declare `minPayloadBytes` or bound batch size), `customers` (2), `attachments-document-structure` (1), `communication-channels-import-history` (1), `promotions-code-generate` (1), `staff-timesheets-reapply-rounding` (1), `sync_akeneo` (2), `tillio-pull` (1), `workflow-instance-bulk-replay` (1), and `example_customers_sync` (3) to `createRoutedQueueProducer` + `routeQualification`.
   - *Verification:* Duplicate-delivery idempotency unit tests per module, static audit gate green, plus partner-driver integration round-trip test for a Tier 1B queue (e.g., `catalog-product-bulk-delete`).
7. **Update documentation:**
   - Update `packages/queue/AGENTS.md` and `apps/docs/docs/framework/events/queue-workers.mdx` with `WorkerMeta.routeQualification`, `createRoutedQueueProducer` guidance, two-step rolling cutover order, and external worker `DB_POOL_MAX` sizing.

### Phase 3: Tier 2A Bounded Native-Delay Producers (6 Queues)

8. **Guard local-worker shortcut & migrate Tier 2A bounded-delay producers:**
   - Prove the maximum enqueue delay across supported settings, retries and jitter for each candidate before qualification. Include the deferred workload scenarios above in the static audit and producer tests.
   - Guard `ensureLocalWebhookQueueWorkerStarted` (and defensively `ensureLocalInboundQueueWorkerStarted`) in `packages/webhooks/src/modules/webhooks/lib/queue.ts` on `!isExternalQueueSelected(queueName)`.
   - Migrate `push-deliveries`, `communication-channels-{poll,gmail-history-sync,reactions}`, `payment-session-initialization-prune`, and `workflow-invoke-agent` to `createRoutedQueueProducer`, declaring exact `delayMs` requirements (≤ 900,000 ms for SQS/Azure compatibility).
   - *Verification:* Unit tests confirming SQS/Azure-capable drivers accept routes, `maxDelayMs: 0` drivers (Pub/Sub/RabbitMQ/Kafka) fail closed with `incompatible_route`, a mocked external selection suppresses local webhook workers while baseline delivery still runs, and delayed redelivery is idempotent.
9. **Archive the Delta:**
   - On the final implementation PR, apply `## 📝 Delta` into `.ai/specs/capabilities/npm-queue-drivers.md` (preserving the existing cutover requirement and `scheduler-*` prefix rule).

## 📋 Final Compliance Report

| Check | Status | Notes |
|---|---|---|
| Scope & OSS/Enterprise separation (`.ai/specs/AGENTS.md`) | PASS | Strictly OSS (81 OSS workers); 17 Enterprise module workers cleanly deferred to a separate `.ai/specs/enterprise/` follow-up spec. |
| Scope cohesion & fresh-context adversarial review | PASS | Reviewed by independent subagent; resolved C1 (manifest boot order), C2 (81-worker arithmetic), C3 (`WorkerMeta` + `minPayloadBytes` + strict schema), H1–H5 (monotonic precedence, OSS/Enterprise split, PII classification, split-brain call sites), and M1–M3/L1. |
| Backward compatibility (`BACKWARD_COMPATIBILITY.md`) | PASS | Strictly additive across `WorkerMeta`, `QueueRouteRequirements`, `QueueProviderManifest`, and `driver-runtime.ts`. Zero breaking changes. |
| No DB coupling in queue transport | PASS | Zero Postgres queries or schema changes in this spec; external broker throughput remains decoupled from PostgreSQL. |
| Sensitive data / PII posture | PASS | All 11 credential, raw-PII or external-body queues isolated in deferred Tier 1C (Follow-up A) pending ID-only payload hygiene or `driver-runtime` sealing. |
| Delay compatibility | PASS | Six Tier 2B workloads retain baseline timing until Follow-up D. Tier 2A requires a proven maximum of 900 seconds or less. |
| Testability & integration coverage | PASS | Characterization freeze test, monotonic precedence tests, static producer-seam audit gate, per-module idempotency tests, and partner-driver integration round-trips. |
| UI/UX & Design System | N/A | Infrastructure/queue routing specification; no UI surfaces added or changed. |

## Changelog

- 2026-12-15 — Initial autonomous OSS specification drafted from full 98-worker monorepo audit (`1f054fe36e`) and revised after independent adversarial review (fixed manifest boot-order loading, exact 81-worker OSS reconciliation, `WorkerMeta` placement, monotonic qualification merge, OSS/Enterprise separation, and PII Tier 1C isolation).
- 2026-12-15 — Deferred Discord interactions and five long-delay producers. Revised coverage to 55 of 81 and added envelope confidentiality and due-time tests.
