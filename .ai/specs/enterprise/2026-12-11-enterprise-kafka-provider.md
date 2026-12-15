# Enterprise Kafka Integration Provider (Queues, Events, Scheduler)

Extends: .ai/specs/enterprise/2026-11-24-enterprise-queue-providers.md
Extends: .ai/specs/2026-12-07-cross-process-event-transport-providers.md
Extends: .ai/specs/2026-12-07-scheduler-trigger-providers.md

## 📝 TLDR

Open Mercato currently ships Enterprise queue drivers for RabbitMQ, Amazon SQS, Azure Queue Storage, and Google Cloud Pub/Sub, while reserving the `events` and `scheduler-execution` queues to stock Local/BullMQ transports and running cross-process SSE fan-out over PostgreSQL `LISTEN/NOTIFY`. This proposal introduces a commercial Enterprise Kafka provider family (`@open-mercato/enterprise-queue-kafka`, optional `@open-mercato/enterprise-event-transport-kafka`, and a shared internal `@open-mercato/enterprise-kafka-kit`) so Kafka-standard enterprises can route qualified background queues, durable persistent events, scheduler execution jobs, and (optionally) live browser/portal fan-out over Apache Kafka (KRaft 3.x/4.x, Confluent Cloud, Amazon MSK, Redpanda, Azure Event Hubs). Recurring scheduler timing stays in PostgreSQL via the planned trigger-provider contract rather than inventing a Kafka-native cron store, and private coordination events remain on PostgreSQL.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
| --- | --- | --- | --- | --- |
| Q1 | Should this remain one phased spec covering queues, events, and scheduler, or split into separate OSS/Enterprise specs? | Keep one phased Enterprise architecture spec with four independently shippable, gated phases implemented across separate PRs (Phase 1: Enterprise Kafka queue driver; Phase 2: vendor-neutral OSS qualification of persistent `events`; Phase 3: vendor-neutral OSS qualification of `scheduler-execution` + target queues paired with PostgreSQL trigger timing; Phase 4: optional Enterprise Kafka browser event-transport adapter). | Follows the repository precedent in `.ai/specs/enterprise/2026-11-24-enterprise-queue-providers.md` (Q1) to document shared Kafka auth/topology once while shipping Phases 1–4 as separate, independently scoped PRs (OSS Phases 2–3 take zero commercial dependencies; Phases 3–4 remain gated on the two `2026-12-07` OSS specs). | confirmed |
| Q2 | Package topology: one monolithic `@open-mercato/enterprise-kafka` package vs per-family provider packages? | Per-family provider packages (`@open-mercato/enterprise-queue-kafka` for queues, persistent `events`, and `scheduler-execution`; optional `@open-mercato/enterprise-event-transport-kafka` for live SSE browser fan-out) sharing an internal workspace kit (`@open-mercato/enterprise-kafka-kit`). | Matches Open Mercato's app-owned per-family registries (`src/providers/queue.ts`, `src/providers/event-transport.ts`) and `@open-mercato/queue/driver` v1 manifest validation (`openMercato.queueDriver`), and avoids bundling SSE transport code into queue-only deployments. | reversible |
| Q3 | Which Node.js Kafka client SDK should back the Enterprise packages? | `@platformatic/kafka` (pure JS/TS, no native C++ addons) as the v1 client, isolated behind `@open-mercato/enterprise-kafka-kit` and gated on the Phase 1 Step 2 capability spike; reject unmaintained `kafkajs` (last release v2.2.4, Feb 2023) and defer `@confluentinc/kafka-javascript` (`librdkafka`) unless native Kerberos/GSSAPI or C-level Share Groups are required (or the spike surfaces a blocking gap). | Pure JS traces cleanly in Next.js `output: 'standalone'` and Alpine `musl` / Debian `glibc` containers without native `.node` binary packaging hazards, while kit isolation keeps any spike-driven fallback localized. | confirmed |
| Q4 | How should Kafka integrate with the Scheduler: build a Kafka-native cron/timer engine or pair Kafka execution transport with PostgreSQL trigger timing? | Pair Kafka as the `scheduler-execution` (and scheduled target queue) transport with the planned PostgreSQL trigger provider (`@open-mercato/scheduler-trigger-postgres` from `2026-12-07-scheduler-trigger-providers.md`, or BullMQ baseline during migration). Do not invent a Kafka-native cron/timer store. | Kafka is an append-only commit log with no native cron or arbitrary delay timer; PostgreSQL already owns `scheduled_jobs` and planned `scheduled_job_occurrences` (`SKIP LOCKED`), yielding a Redis-free scheduler with exact occurrence fencing and zero duplicate schedule state. | reversible |
| Q5 | How should Kafka queue delivery handle retries, head-of-line blocking, dead-lettering, and delayed jobs? | Standard Kafka Consumer Groups + optional fixed-delay non-blocking Retry Topic (bounded head wait using `x-om-retry-at`, forward-only retry consumer) + guaranteed Dead-Letter Topic (DLT) with confirmed produce (`acks: -1`) before offset commit; when `retryTopic` is omitted, bounded in-process retries strictly capped under `maxPollIntervalMs / 4`; `maxDelayMs = 0` in v1 (reject delayed enqueues fail-closed). Defer Apache Kafka 4.2+ KIP-932 Share Groups to a future v2 mode. | Targets Apache Kafka 3.x/4.x and managed brokers that pass the Phase 1 capability gate without requiring Kafka 4.2 broker upgrades, bounds intentional waits at the retry partition head, and matches RabbitMQ/Pub/Sub (`maxDelayMs: 0`) in `2026-11-24-enterprise-queue-providers.md`. | reversible |
| Q6 | What does "Kafka for events" include: persistent `events` queue, live SSE browser fan-out, and/or external domain-event streaming? | Include (a) qualifying the durable `events` queue on Kafka (Phase 2) and (b) optional live browser/portal SSE fan-out via the planned `OM_BROWSER_EVENT_TRANSPORT` contract using group-less manual partition assignment while keeping private coordination (`crossProcessBroadcast`, e.g. Documents sidecar) on PostgreSQL (Phase 4). Defer external domain-event streaming / Schema Registry / CDC outbox to a separate integration spec. | Covers both internal `@open-mercato/events` runtime transports without weakening Documents sidecar revocation safety, hitting Azure Event Hubs' 20-consumer-group cap, or expanding scope into an external streaming product. | reversible |
| Q7 | How should manual scheduler triggers and `GET /api/scheduler/jobs/[id]/executions` / `GET /api/scheduler/queue-jobs/[jobId]` behave when `scheduler-execution` routes to Kafka? | When `scheduler-execution` routes to an external npm driver under `@open-mercato/scheduler-trigger-postgres`, both `commands/trigger.ts` (`POST /api/scheduler/trigger`) and `cli.ts` (`mercato scheduler run`) reserve a pending `triggerSource: 'manual'` occurrence for the PostgreSQL provider’s leased publication loop, `GET /api/scheduler/jobs/[id]/executions` projects `scheduled_job_occurrences` into the existing OpenAPI response DTO without touching Redis, and `GET /api/scheduler/queue-jobs/[jobId]` stays BullMQ-only (`400`, `available: false`) because Kafka has no random-access per-job log store. | Prevents unfenced duplicate manual triggers on Kafka rebalance across both HTTP and CLI triggers and preserves the existing executions OpenAPI contract by adding nullable/defaulted `trigger_source` and `triggered_by_user_id` columns to planned `scheduled_job_occurrences`. | confirmed |

## 📝 Overview

Enterprise organizations that standardize on Apache Kafka (self-hosted KRaft clusters, Confluent Cloud, Amazon MSK, Redpanda, or Azure Event Hubs) want to run Open Mercato's asynchronous backbone on Kafka rather than provisioning Redis/BullMQ or a second message broker. Open Mercato's infrastructure has three distinct asynchronous surfaces that operators expect to consolidate onto Kafka:

1. **Background job queues (`@open-mercato/queue`)** — qualified module worker queues (such as `example-todos-bulk-complete` and opted-in custom module queues).
2. **Events (`@open-mercato/events`)** — (a) durable persistent subscriber delivery on the `events` queue (`persistent: true`), and (b) optional live cross-process fan-out for staff and portal SSE bridges (`clientBroadcast` / `portalBroadcast`).
3. **Scheduler (`@open-mercato/scheduler`)** — dispatching due recurring and manual runs through `scheduler-execution` and enqueueing scheduled target queues, paired with a Redis-free PostgreSQL trigger clock.

This specification defines commercial Enterprise Kafka packages under `packages/enterprise-*` plus the minimal vendor-neutral OSS host qualification seams needed to un-reserve `events` and `scheduler-execution` safely for any compliant npm queue driver.

> **Market Reference**: Studied **Uber's Kafka non-blocking retry/DLQ architecture**, **Spring Kafka `@RetryableTopic`** (fixed-delay retry topics + DLT + partition-safe offset advancement), **Confluent's production retry/DLT guidance**, and **Apache Kafka KIP-932 Share Groups** (GA in Kafka 4.2, adding `ACCEPT`/`RELEASE`/`REJECT`/`RENEW` per-record locks). **Adopted**: fixed-delay non-blocking retry topic (bounding the intentional wait for each head record) + guaranteed DLT with confirmed produce before offset commit, forward-only retry consumers (preserving worker concurrency/DB-pool budgets), and explicit consumer-lag telemetry — targeting Kafka 3.x/4.x and managed brokers that pass capability validation. **Rejected for v1**: variable-delay records in a single retry topic (causes delay inversion / HoL blocking), requiring Kafka 4.2+ KIP-932 Share Groups (not universally available on managed MSK/Event Hubs/3.x fleets yet; deferred to v2), building a Kafka-native cron/delay engine (Kafka is a commit log, not a timer wheel), and using unmaintained `kafkajs`.

## 📝 Problem Statement

| Area | Current code on `main` | Consequence for Kafka adoption |
| --- | --- | --- |
| Queue driver family | `packages/queue/src/driver.ts`, `packages/queue/src/driver-runtime.ts`, `packages/enterprise-queue-{rabbitmq,sqs,azure-storage,gcp-pubsub}` | Pluggable npm queue driver contract v1 is live, but no Kafka driver exists. Operators on Kafka must deploy Redis/BullMQ or a second broker. |
| Reserved `events` queue | `packages/queue/src/driver-runtime.ts` (`builtInQueueNames` line 95), `packages/events/src/bus.ts` (lines 417–450) | `driver-runtime.ts` explicitly rejects `'events'` in `QUEUE_ROUTES`, and `EventBus.getQueue()` hard-wires `'events'` to `createQueue('events', 'async' \| 'local')` via `resolveQueueStrategySetting()` (which unwraps `npm:*` to `baseline`). |
| Cross-process SSE fan-out | `packages/events/src/bridge.ts` | Live staff/portal broadcasts still use PostgreSQL `LISTEN/NOTIFY` (`om_event_bridge`, 7 KB cap). Pluggable browser transport (`2026-12-07-cross-process-event-transport-providers.md`) is specified but not yet implemented. |
| Reserved `scheduler-execution` & target queues | `packages/queue/src/driver-runtime.ts` (lines 95, 206), `packages/scheduler/src/modules/scheduler/commands/trigger.ts` (lines 116–198), `packages/scheduler/src/modules/scheduler/cli.ts` (`runCommand`, lines 168–202), `packages/scheduler/src/modules/scheduler/workers/execute-schedule.worker.ts` (lines 92, 289–315), `packages/scheduler/src/modules/scheduler/lib/nextRunSync.ts` (line 86) | `driver-runtime.ts` rejects `'scheduler-execution'` and all `'scheduler-*'` names. Both `commands/trigger.ts` and `cli.ts` (`mercato scheduler run`) reject non-`async` strategies and call `createQueue('scheduler-execution', ...)` directly. `execute-schedule.worker.ts` calls `createQueue(schedule.targetQueue, ...)` (closing the baseline connection in `finally`) instead of checking external routing, and its `finally` block calls `syncScheduleNextRunAt` which reads BullMQ/Redis whenever `resolveQueueStrategySetting() === 'async'`. |
| Scheduler timing & inspection | `packages/scheduler/src/modules/scheduler/di.ts`, `services/bullmqSchedulerService.ts`, `api/jobs/[id]/executions/route.ts`, `api/queue-jobs/[jobId]/route.ts` | Recurring timing in production is hard-wired to BullMQ Job Schedulers in Redis, and execution history endpoints directly `import('bullmq')`. Pluggable trigger providers (`2026-12-07-scheduler-trigger-providers.md`) are specified but not yet implemented. |

## 📝 Prior spec drift

Checking related prior specs against `origin/main` (`acae0726a4`):

- **`.ai/specs/enterprise/2026-11-24-enterprise-queue-providers.md`** — **In sync (implemented)**: `@open-mercato/queue/driver` v1 (`packages/queue/src/driver.ts`), `driver-runtime.ts`, `apps/mercato/src/providers/queue.ts`, `@open-mercato/enterprise-queue-kit`, and the four commercial drivers (`rabbitmq`, `sqs`, `azure-storage`, `gcp-pubsub`) are implemented. `packages/queue/src/driver-runtime.ts` enforces `builtInQueueNames = ['events', 'scheduler-execution', 'scheduler-test', 'example-todos-bulk-dispatch']` and `name.startsWith('scheduler-')`, and `startExternalQueueWorker` emits `recordJobExecution` metrics (`om.queue.wait_time`, `om.queue.job.duration`, `om.queue.job.retries`) in the host.
- **`.ai/specs/2026-12-07-cross-process-event-transport-providers.md`** — **Not implemented yet**: `packages/events/src/bridge.ts` remains PostgreSQL-only (`pg` `Pool`/`Client` on `om_event_bridge`), and `src/providers/event-transport.ts` / `OM_BROWSER_EVENT_TRANSPORT` do not exist yet. Phase 4 of this spec builds on that contract once merged.
- **`.ai/specs/2026-12-07-scheduler-trigger-providers.md`** — **Not implemented yet**: `packages/scheduler/src/modules/scheduler/di.ts` still directly selects `BullMQSchedulerService` or `LocalSchedulerService`, `src/providers/scheduler.ts` / `OM_SCHEDULER_TRIGGER_PROVIDER` do not exist yet, and `scheduled_job_occurrences` / `scheduler_trigger_heartbeats` do not exist yet. Phase 3 of this spec depends on that spec's trigger-provider and PostgreSQL occurrence foundation for Redis-free recurring schedules.

## 📝 Proposed Solution

Deliver Kafka support through Open Mercato's existing app-owned infrastructure provider model, keeping commercial Kafka code strictly inside `packages/enterprise-*` workspaces and keeping OSS host seams vendor-neutral:

1. **Shared internal Kafka helper kit (`@open-mercato/enterprise-kafka-kit`)** — centralizes Enterprise activation (`OM_ENABLE_ENTERPRISE_MODULES=true`), strict broker list & TLS/mTLS validation, SASL (`plain`, `scram-sha-256`, `scram-sha-512`, `oauthbearer` with OIDC HTTPS-only and AWS MSK IAM SigV4 modes), redacted diagnostics, sanitized resource identity hashing, and bounded shutdown.
2. **Enterprise Kafka Queue Driver (`@open-mercato/enterprise-queue-kafka`)** — implements `@open-mercato/queue/driver` v1 (`contractVersion: 1`, `edition: 'enterprise'`). Uses standard Kafka Consumer Groups with manual offset commits, bounded concurrency per worker (capped at 20 per `packages/queue/AGENTS.md`), optional fixed-delay non-blocking retry topic (forward-only retry consumer), guaranteed Dead-Letter Topic (DLT), confirmed produce (`acks: -1`) before offset advancement, partition-epoch revocation fencing, consumer-group lag reporting in `status()`, and fail-closed operator `redrive()` from DLT back to the paired work topic.
3. **OSS qualification of `events` persistent queue (Phase 2)** — migrate `packages/events/src/bus.ts` to publish persistent events via `createRoutedQueueProducer('events')` when `opts.queueStrategy === undefined && isExternalQueueSelected('events')`, make `EventBus.clearQueue()` fail closed with `QueueDriverError('unsupported_operation')` when externally routed, wire bounded signal-safe shutdown flushing for routed producers, remove `'events'` from the hard-coded exclusion list in `driver-runtime.ts` while registering its route requirements (`{ deadLetter: 'guaranteed' }`), and preserve `events.worker.ts`, single-delivery (`OM_EVENTS_SINGLE_DELIVERY`), `persistentDeliveredInline`, and trusted `tenantId`/`organizationId` scope forwarding unchanged.
4. **OSS qualification of `scheduler-execution` & target queue routing (Phase 3)** — once `2026-12-07-scheduler-trigger-providers.md` lands, allow `'scheduler-execution'` to opt into an external npm queue route (requiring `{ deadLetter: 'guaranteed' }`) when paired with an occurrence-fenced trigger provider (`@open-mercato/scheduler-trigger-postgres`), reserve manual occurrences from both `commands/trigger.ts` and `cli.ts` (`mercato scheduler run`) for the same leased publication loop, and branch on `isExternalQueueSelected(...)` in the occurrence publisher and `execute-schedule.worker.ts` (using `createRoutedQueueProducer` for external routes and preserving `createQueue` + `finally { close() }` on stock baseline), guard `lib/nextRunSync.ts` against BullMQ reads on external/non-BullMQ schedules, and project `GET /api/scheduler/jobs/[id]/executions` from `scheduled_job_occurrences` for routed execution without loading `bullmq`. The async execution baseline keeps BullMQ history even with PostgreSQL timing.
5. **Enterprise Kafka Browser Event Transport (`@open-mercato/enterprise-event-transport-kafka`, Phase 4)** — once `2026-12-07-cross-process-event-transport-providers.md` lands, implement its v1 browser-lane transport contract for `OM_BROWSER_EVENT_TRANSPORT` using a deployment-scoped short-retention broadcast topic with **group-less manual partition assignment** (seeking all partitions to `end`, never creating coordinator groups or committing offsets) so every web replica receives live `clientBroadcast`/`portalBroadcast` hints without leaking consumer groups or hitting Azure Event Hubs' 20-group cap, while private coordination (`crossProcessBroadcast`, e.g. Documents sidecar) stays on PostgreSQL.

### Design Decisions

| Decision | Rationale |
| --- | --- |
| Fixed-delay optional `retryTopic` + forward-only retry consumer + guaranteed DLT | A per-record timer caps intentional head-of-line waiting at `retryDelayMs` per uninterrupted ownership period, and forwarding back to `topic` keeps handler execution strictly inside the work consumer's `options.concurrency` and `OM_WORKERS_DB_CONNECTION_BUDGET`. |
| Confirm produce (`acks: -1` / `all`) before committing source offset | Ensures at-least-once handoff on retry/DLT/redrive: a crash after produce and before commit causes a duplicate (handled by idempotent workers), never silent job loss. |
| Partition-assignment epoch fencing on rebalance | Revoked partitions increment their epoch and abort their `AbortSignal` immediately, suppressing stale offset commits AND stale retry/DLT produces so in-flight handlers cannot race with the new partition owner. |
| Pure-JS compression (`none` \| `gzip` via `node:zlib`) on `@platformatic/kafka` | Avoids native C++ bindings (`snappy`/`lz4`/`librdkafka`) that break Next.js `output: 'standalone'` tracing and Alpine `musl` containers. |
| Least-privilege ACL split across Producer, Worker, CLI Status, and Redrive principals | Web producers only need `Metadata`/`WRITE` on `topic` (never `DESCRIBE_CONFIGS` on DLT or group admin ACLs); DLT retention verification runs via CLI preflight or opt-in worker check (`verifyBrokerConfig`). |
| Group-less manual partition assignment for Phase 4 browser SSE fan-out | Avoids `__consumer_offsets` metadata leaks on rolling deploys/autoscaling, avoids rebalance stalls, and preserves Azure Event Hubs compatibility (20 consumer-group limit). |
| No Kafka-native cron/timer engine for Scheduler | Reuses PostgreSQL `scheduled_jobs` + planned `scheduled_job_occurrences` (`SKIP LOCKED`), eliminating duplicate schedule state and DST/rebalance races while achieving a 100% Redis-free stack. |

### Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| `kafkajs` | Effectively unmaintained since Feb 2023 (v2.2.4); lacks modern Kafka 4.x protocol maintenance and surfaces Node 22/23+ timer issues. |
| `@confluentinc/kafka-javascript` (`librdkafka`) for v1 | Prebuilt native `.node` binaries complicate Next.js `output: 'standalone'` tracing and Alpine `musl` vs `glibc` Docker multi-stage builds. Revisit only if Kerberos/GSSAPI or native C Share Groups become a hard requirement (or if the Phase 1 Step 2 spike finds a blocking gap in `@platformatic/kafka`). |
| Single `retryTopic` with variable exponential backoff per attempt | Causes delay inversion / head-of-line blocking when a 60 s retry sits ahead of a 2 s retry on the same FIFO partition. A fixed per-route `retryDelayMs` bounds intentional waiting for each head record; tiered multi-topic backoff can be added additively in v2. |
| Ephemeral per-replica consumer groups for Phase 4 SSE fan-out | Leaks coordinator group state across deploys/autoscaling and breaks Azure Event Hubs' hard 20-consumer-group cap. |
| Require Apache Kafka 4.2+ KIP-932 Share Groups for v1 | Although GA in Kafka 4.2, many enterprise fleets run Kafka 3.x, Amazon MSK, Redpanda, or Azure Event Hubs without Share Groups enabled. Standard Consumer Groups + Retry/DLT run everywhere today; KIP-932 can be added as an opt-in v2 mode. |
| Single monolithic `@open-mercato/enterprise-kafka` package | Conflicts with Open Mercato's per-family `src/providers/{queue,event-transport,scheduler}.ts` contract and forces queue-only deployments to carry browser-bridge code. |
| Put private coordination (`crossProcessBroadcast`) on Kafka | Violates `2026-12-07-cross-process-event-transport-providers.md`; Documents sidecar forced-close revocations require PostgreSQL independence and separate recovery semantics. |

## 📝 Delta

### Capability: enterprise-kafka-provider

#### ADDED Requirement: Enterprise Kafka queue driver package
Open Mercato Enterprise SHALL provide `@open-mercato/enterprise-queue-kafka` implementing `@open-mercato/queue/driver` v1 (`contractVersion: 1`, `edition: "enterprise"`), registerable in `src/providers/queue.ts` and selectable via `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka`, failing closed when `OM_ENABLE_ENTERPRISE_MODULES` is not `true`.

##### Scenario: Qualified job queue processes through Kafka
- WHEN an Enterprise-activated deployment registers `@open-mercato/enterprise-queue-kafka` in `src/providers/queue.ts`, configures `example-todos-bulk-complete` in `QUEUE_ROUTES`, and starts the web app and `mercato queue worker example-todos-bulk-complete`
- THEN enqueued jobs are published with `acks: -1` to the configured Kafka work topic, delivered to the worker with a 1-based attempt number, acknowledged by committing the consumer offset after handler success, and emit `om.queue.*` execution metrics without tenant or job ID labels

##### Scenario: Enterprise gate blocks unactivated selection
- WHEN `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka` is set while `OM_ENABLE_ENTERPRISE_MODULES` is unset or `false`
- THEN bootstrap fails closed with `QueueDriverError('enterprise_required')` before evaluating the driver module or opening broker sockets

##### Scenario: Poison job moves to DLT without stalling healthy work
- WHEN a job on a Kafka-routed queue with `retryTopic` configured fails repeatedly until `deliveryLimit` is exhausted (or arrives with a malformed envelope / oversize payload)
- THEN transient retries route through `retryTopic` with a bounded wait at the partition head and forward back to `topic` preserving `x-om-attempt`, terminal poison records publish to `deadLetterTopic` (`acks: -1`) before advancing the source partition offset, and healthy records on the same partition continue processing

##### Scenario: Operator redrives recoverable DLT jobs without infinite replay
- WHEN an authorized operator runs bounded `redrive()` using distinct `operatorAuth` credentials on a Kafka-routed queue
- THEN recoverable envelopes are republished to `topic` (`acks: -1`) preserving the original Mercato `jobId` with `x-om-attempt: "1"` and `x-om-redriven-from-dlt: "true"` and their `redriveConsumerGroup` offset commits immediately after produce; encountering a malformed record logs its coordinates and stops that partition before publishing any subsequent record unless `redriveSkipMalformed: true` is explicitly enabled

##### Scenario: Unsupported delayed enqueue fails closed
- WHEN a producer attempts to enqueue a job with `delayMs > 0` on a Kafka route (or configures a queue whose qualification requires `delayMs > 0`)
- THEN startup rejects incompatible route requirements with `incompatible_route` and runtime enqueues reject `delayMs > 0` with `unsupported_delay` before publishing

#### ADDED Requirement: Kafka browser event-transport adapter (Phase 4)
Once the cross-process event transport provider contract (`2026-12-07-cross-process-event-transport-providers.md`) is live, Open Mercato Enterprise SHALL provide `@open-mercato/enterprise-event-transport-kafka` implementing the v1 browser-lane transport using a deployment-scoped broadcast topic and group-less manual partition assignment (`seekToEnd`, no offset commits), while keeping private coordination (`crossProcessBroadcast`) on PostgreSQL.

##### Scenario: Two web replicas receive live staff and portal broadcasts via Kafka
- WHEN a worker emits a declared `clientBroadcast: true` or `portalBroadcast: true` event in a deployment with `OM_BROWSER_EVENT_TRANSPORT` selecting `@open-mercato/enterprise-event-transport-kafka`
- THEN each running web replica consumes one copy from its manual partition assignment, suppresses its own echo via `originInstanceId`, and delivers the event only to authorized SSE connections matching tenant/organization/recipient audience rules

##### Scenario: Kafka outage closes browser SSE streams without disrupting private coordination
- WHEN the Kafka broadcast consumer loses cluster connectivity while a private document coordination event (`crossProcessBroadcast: true`) is emitted
- THEN affected staff and portal SSE streams close and return `503` until Kafka subscription readiness returns, while the private event continues to reach the Documents sidecar over PostgreSQL

#### MODIFIED Requirement: Persistent events queue routing (Phase 2)
The queue runtime and `@open-mercato/events` SHALL allow the logical queue `'events'` to be explicitly routed via `QUEUE_ROUTES` to any qualified npm queue driver providing `deadLetter: 'guaranteed'` when `opts.queueStrategy` is omitted, fail closed with `QueueDriverError('unsupported_operation')` on `EventBus.clearQueue()` while externally routed, flush and close the routed producer on graceful shutdown without swallowing CLI termination signals, and preserve stock `local` / `async` baseline behavior whenever `'events'` is omitted from `QUEUE_ROUTES` or `opts.queueStrategy` is explicitly supplied.

##### Scenario: Persistent event routed to Kafka preserves single-delivery and trusted scope
- WHEN `'events'` is configured in `QUEUE_ROUTES` under `@open-mercato/enterprise-queue-kafka`, `createEventBus` omits `opts.queueStrategy`, and a module emits a declared event with `{ persistent: true, tenantId, organizationId }`
- THEN `EventBus` publishes the job through `createRoutedQueueProducer('events')` onto Kafka, skips inline persistent subscribers under `OM_EVENTS_SINGLE_DELIVERY=true`, rejects `bus.clearQueue()` with `QueueDriverError('unsupported_operation')`, and `events.worker.ts` dispatches all matching persistent subscribers (including wildcard `*`) with the trusted `tenantId`/`organizationId` scope

##### Scenario: Unrouted events queue or explicit bus strategy preserves legacy baseline
- WHEN `QUEUE_ROUTES` omits `'events'`, `QUEUE_STRATEGY` is `local` or `async`, or `createEventBus` is called with an explicit `opts.queueStrategy`
- THEN `EventBus` uses the configured stock baseline (`local` or `async`) with existing shared-producer memoization, `clearQueue()`, and `events.worker.ts` behavior unchanged

Frozen by: `packages/events/src/__tests__/shared-producer.test.ts`, `packages/events/src/__tests__/single-delivery.test.ts`, `packages/events/src/__tests__/dispatch-queued.test.ts`, `packages/events/src/__tests__/local.strategy.test.ts`, and `packages/queue/src/__tests__/driver-runtime.test.ts`

#### MODIFIED Requirement: Scheduler execution and target queue routing (Phase 3)
Once `2026-12-07-scheduler-trigger-providers.md` is live, the queue runtime and `@open-mercato/scheduler` SHALL allow `'scheduler-execution'` to be explicitly routed via `QUEUE_ROUTES` to a qualified npm queue driver providing `deadLetter: 'guaranteed'` when paired with an occurrence-fenced trigger provider (`@open-mercato/scheduler-trigger-postgres`), persist manual trigger occurrences in `scheduled_job_occurrences` from both `commands/trigger.ts` (`POST /api/scheduler/trigger`) and `cli.ts` (`mercato scheduler run`), dispatch external routes via `createRoutedQueueProducer` while preserving `createQueue` + `finally { close() }` for unrouted baseline queues in `commands/trigger.ts`, `cli.ts`, and `execute-schedule.worker.ts`, skip BullMQ reads in `lib/nextRunSync.ts` when `'scheduler-execution'` is externally routed, and serve `GET /api/scheduler/jobs/[id]/executions` from `scheduled_job_occurrences` (and degrade `GET /api/scheduler/queue-jobs/[jobId]` cleanly) without importing `bullmq` when `'scheduler-execution'` is externally routed.

##### Scenario: Redis-free scheduled and manual runs execute over Kafka with duplicate fencing
- WHEN a deployment pairs `@open-mercato/scheduler-trigger-postgres` with `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka` routing `'scheduler-execution'` (and an opted-in target queue) to Kafka
- THEN recurring occurrences reserved in PostgreSQL and manual triggers from `POST /api/scheduler/trigger` or `mercato scheduler run` (recorded in `scheduled_job_occurrences` with `triggerSource: 'manual'`) enqueue onto Kafka, `execute-schedule.worker.ts` atomically claims the occurrence to fence rebalance duplicates, revalidates scope/RBAC/revision, skips BullMQ `nextRunSync`, and dispatches commands or routed target queues with zero Redis dependency

##### Scenario: Scheduler inspection routes preserve access control and OpenAPI DTO without Redis
- WHEN `GET /api/scheduler/jobs/[id]/executions` or `GET /api/scheduler/queue-jobs/[jobId]` is called while `'scheduler-execution'` is routed to Kafka
- THEN both endpoints enforce existing `resolveScheduleAccess` isolation, never connect to Redis/BullMQ, `executions` projects `scheduled_job_occurrences` into the existing OpenAPI item shape, and `queue-jobs/[jobId]` returns `{ error, available: false }` (`400`)

Frozen by: `packages/scheduler/src/modules/scheduler/commands/__tests__/trigger.test.ts`, `packages/scheduler/src/modules/scheduler/__tests__/cli.run.test.ts`, `packages/scheduler/src/modules/scheduler/workers/__tests__/execute-schedule.worker.test.ts`, `packages/scheduler/src/modules/scheduler/api/jobs/__tests__/executions-route.test.ts`, and `packages/scheduler/src/modules/scheduler/api/queue-jobs/__tests__/route.test.ts`

## 📝 Architecture

```mermaid
flowchart LR
  subgraph Existing["Existing OSS Host"]
    AppReg["src/providers/queue.ts<br/>(existing)"]
    QHost["@open-mercato/queue<br/>driver-runtime (modified Ph2-3)"]
    EvBus["@open-mercato/events<br/>bus + events.worker (modified Ph2)"]
    SchHost["@open-mercato/scheduler<br/>trigger + worker (modified Ph3)"]
  end

  subgraph Planned["Planned OSS Provider Seams"]
    EvBridge["event-transport contract<br/>(2026-12-07 spec, planned)"]
    PgTrig["scheduler-trigger-postgres<br/>(2026-12-07 spec, planned)"]
  end

  subgraph NewEnt["New Enterprise Kafka Packages"]
    KKit["@open-mercato/enterprise-kafka-kit<br/>(new, internal)"]
    KQ["@open-mercato/enterprise-queue-kafka<br/>(new, Phase 1)"]
    KEv["@open-mercato/enterprise-event-transport-kafka<br/>(new, Phase 4)"]
  end

  subgraph Infra["External Infrastructure"]
    Kafka["Apache Kafka / MSK / Confluent / Redpanda / Event Hubs<br/>Work + Fixed-Delay Retry + DLT + Broadcast Topics"]
    PG["PostgreSQL<br/>scheduled_jobs + occurrences + private bridge"]
  end

  AppReg --> QHost
  QHost --> KQ
  EvBus --> QHost
  SchHost --> QHost
  PgTrig --> SchHost
  PgTrig --> PG
  EvBridge --> KEv
  KQ --> KKit --> Kafka
  KEv --> KKit
  EvBus -.->|private crossProcessBroadcast| PG
```

**Takeaway:** `@open-mercato/enterprise-queue-kafka` plugs directly into the existing `@open-mercato/queue/driver` v1 host today (Phase 1) and carries qualified queues, persistent `events` (Phase 2), and `scheduler-execution` (Phase 3) over Kafka, while PostgreSQL remains the authoritative clock/occurrence fence for recurring and manual schedules and the private coordination channel for Documents sidecar revocations.

### Package Boundary & Commercial Licensing

| Workspace | npm package | Edition / Visibility | Purpose | Primary dependencies |
| --- | --- | --- | --- | --- |
| `packages/enterprise-kafka-kit` | `@open-mercato/enterprise-kafka-kit` | Commercial Enterprise (`private: true`, restricted) | Shared client factory, strict broker/TLS/mTLS/SASL/OAuthBearer/MSK-IAM auth, topic/header validation, `requireEnterpriseKafka()`, redacted error mapping, resource identity hashing | `@platformatic/kafka`, `@open-mercato/shared`, `zod` |
| `packages/enterprise-queue-kafka` | `@open-mercato/enterprise-queue-kafka` | Commercial Enterprise (`private: true`, restricted) | `@open-mercato/queue/driver` v1 implementation: idempotent producer, consumer group runner, fixed-delay forward-only retry topic + DLT, lag status, operator redrive | `@open-mercato/enterprise-kafka-kit`, `@open-mercato/enterprise-queue-kit`, `@open-mercato/shared`, `zod`; peer `@open-mercato/queue` |
| `packages/enterprise-event-transport-kafka` | `@open-mercato/enterprise-event-transport-kafka` | Commercial Enterprise (`private: true`, restricted, Phase 4) | Browser-lane event transport adapter implementing `2026-12-07-cross-process-event-transport-providers.md` v1 contract via group-less manual partition assignment | `@open-mercato/enterprise-kafka-kit`, `@open-mercato/shared`, `zod`; peer `@open-mercato/events` |

Per `packages/enterprise/AGENTS.md`:
- Every `packages/enterprise-*` package MUST declare `"private": true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `edition: "enterprise"` in its `openMercato` manifest, a package `LICENSE.md` linking to `../enterprise/README.md` and `../enterprise/TERMS.md`, and runtime enforcement of `OM_ENABLE_ENTERPRISE_MODULES=true`.
- Link every new package from `packages/enterprise/LICENSE.md`, `packages/enterprise/README.md`, and `apps/docs/docs/enterprise/overview.mdx`.
- OSS packages (`@open-mercato/queue`, `@open-mercato/events`, `@open-mercato/scheduler`, `@open-mercato/cli`, `@open-mercato/create-app`) MUST take **zero** runtime or peer dependencies on any Enterprise Kafka package or `@platformatic/kafka`.
- Any `@types/*` required by exported TypeScript definitions MUST live in `dependencies` (not `devDependencies`) for standalone consumer typechecking.

### Kafka Queue Semantics (`@open-mercato/enterprise-queue-kafka`)

#### 1. Topic Topology & Resource Identity
Each logical queue configured in `QUEUE_ROUTES` maps to explicit pre-provisioned topics (no runtime `auto.create.topics` assumed in production):
- **Work topic (`topic`, required)**: primary job intake, consumed by explicit `consumerGroup` (required string in `QUEUE_ROUTES`, e.g. `om-prod-todos-workers`).
- **Optional fixed-delay retry topic (`retryTopic`)**: Publish failed jobs with `attempt < deliveryLimit` using `acks: -1`, increment `x-om-attempt`, and set the target time `x-om-retry-at = Date.now() + retryDelayMs`. The forward-only retry consumer reads in Kafka offset order. When a record reaches the head, compute `waitMs = clamp(retryAt - Date.now(), 0, retryDelayMs)` once and use a monotonic timer while continuing to poll. This bounds intentional blocking by one earlier offset to `retryDelayMs` per uninterrupted ownership period. With clock skew or a timestamp far in the future, forwarding may occur before the producer's target time. Later records can wait behind multiple earlier records, and lag, outages, or repeated ownership changes can extend total lateness. Missing or invalid timestamps are quarantined to the DLT before advancing the retry offset. After the wait, forward with `acks: -1`, preserve `x-om-attempt`, and commit only after confirmation. The forwarder never executes handlers or consumes the worker DB budget.
- **When `retryTopic` is omitted**: the work consumer executes bounded in-process retries up to `deliveryLimit` (capped at `deliveryLimit <= 5` when `retryTopic` is absent) with `inProcessBackoffMs`, subject to strict cross-field validation `(deliveryLimit - 1) * inProcessBackoffMs <= Math.floor(maxPollIntervalMs / 4)` so a single failing record can never trigger a `max.poll.interval.ms` eviction.
- **Dead-Letter Topic (`deadLetterTopic`, required)**: guarantees `capabilities.deadLetter = 'guaranteed'` with configured `deadLetterRetentionMs`.
- **Canonical identities**: Require a deployment-pinned `expectedClusterId` copied from Kafka Metadata's broker-reported `cluster_id`. The synchronous `prepareRoute` uses that pinned value as `clusterIdentity` for resource hashes. Bootstrap addresses and TLS mode are connection settings and do not enter the identity:
  - Verify the exact pinned ID on reachable bootstrap endpoints in async `createDriver` before the host resolves initialization or returns a cutover fingerprint. Validate worker and operator connections before their operations, and revalidate any client on reconnect or metadata refresh before allowing further route I/O. Missing, mismatched, or unverifiable IDs fail closed within the applicable host deadline. A mismatch after initialization makes the affected operation unavailable.
  - The Phase 1 spike must prove that the SDK exposes Metadata `cluster_id` and that the host can gate readiness and routing diagnostics without changing the public driver v1 contract. Broker variants that cannot satisfy this check are unsupported for v1 Kafka queue routing. See the [Kafka protocol](https://kafka.apache.org/protocol/).
  - `sourceIdentity = sha256([clusterIdentity, 'topic', topic])`
  - `deadLetterIdentity = sha256([clusterIdentity, 'topic', deadLetterTopic])`
  - `exclusiveIdentities = [sha256([clusterIdentity, 'group', consumerGroup]), sha256([clusterIdentity, 'group', redriveConsumerGroup]), ...(retryTopic ? [sha256([clusterIdentity, 'topic', retryTopic]), sha256([clusterIdentity, 'group', retryConsumerGroup])] : [])]`
  `driver-runtime.ts` automatically rejects any duplicate topic or consumer-group aliasing across logical queues.

#### 2. Publishing & Partition Keying
- Producer uses `acks: -1` (`all`), `idempotent: true` (Kafka idempotent producer), pure-JS compression (`compression: 'none' | 'gzip'`, default `'gzip'` via `node:zlib`), bounded `requestTimeout` / `deliveryTimeout` derived from `context.timeoutMs`.
- Encoded payload size is checked against `route.capabilities.maxPayloadBytes` (default `900_000` bytes — safely below Kafka's default `1_048_576`-byte `message.max.bytes` after headers/batch framing).
- **Partition key selection**: `partitionKey: 'job-id' | 'tenant-id'` (default `'job-id'` for maximum even partition spread across workers). When `'tenant-id'` is selected, extract a valid UUID from `envelope.payload.tenantId ?? envelope.payload.options?.tenantId ?? envelope.payload.scope?.tenantId` (covering `scheduler-execution`, `events`, and `example-todos-bulk-complete`) and fall back to `envelope.id`; `'tenant-id'` provides shard locality only (strict per-tenant FIFO is never promised across retries or when `maxInFlightPerPartition > 1`). Never put PII or free-text fields in Kafka record keys.
- **Headers**: fresh `publish()` stamps `x-om-queue`, `x-om-job-id`, `x-om-attempt: "1"`, `x-om-envelope-version: "1"`, plus optional `traceparent` if present in `envelope.metadata`. Retry forwarding preserves the incremented `x-om-attempt`. Redrive resets `x-om-attempt: "1"` and adds `x-om-redriven-from-dlt: "true"`.
- **Uncertain publish**: if produce times out or disconnects before broker acknowledgement, map to `QueueDriverError('publish_uncertain')` with no hidden retry across timeout boundaries.

#### 3. Consumption, Concurrency, Poll Liveness & Partition-Epoch Fencing
- Each `startConsumer(route, options)` creates a dedicated consumer in `consumerGroup` with `enableAutoCommit: false` and `autoOffsetReset: 'earliest'`.
- **Concurrency & Contiguous Offset Watermark**:
  - Total in-flight handler calls are bounded to `options.concurrency` (`1..20`, enforced by host and `OM_WORKERS_DB_CONNECTION_BUDGET`).
  - Per-partition concurrency is bounded to `maxInFlightPerPartition` (default `1` — clean sequential offset commit per partition with throughput scaling across partitions; operators may opt into `2..concurrency` when partition count is lower than desired concurrency).
  - When `maxInFlightPerPartition > 1`, an ordered per-partition watermark tracker commits **only `highestContiguousSettledOffset + 1`** and pauses the partition once in-flight records hit `maxInFlightPerPartition`.
  - **Poll-loop liveness**: In Kafka, `max.poll.interval.ms` is refreshed only by active `poll()` ticks (not by `pause()` or background heartbeats alone). The consumer keeps its poll loop actively ticking at bounded intervals while partitions are paused under backpressure or retry-delay waits (verified in the Phase 1 Step 2 SDK spike).
  - **Partition-assignment epoch fencing**: Every `(topic, partition)` assignment receives a monotonic `assignmentEpoch` and an `AbortController`. On `onPartitionsRevoked`:
    1. Flush and commit any already-settled contiguous offsets for the revoked partitions synchronously before revocation completes.
    2. Increment `assignmentEpoch` and abort the assignment's `AbortController` immediately.
    3. Any still-running in-flight handler whose `assignmentEpoch` is stale MUST **suppress both offset commits AND any `retryTopic` / `deadLetterTopic` produce**, preventing duplicate retry chains or spurious DLTs while the new partition owner re-processes the uncommitted offset.
- **Disposition handling (`ack` / `retry` / `quarantine`)** (only when `assignmentEpoch` is still current):
  - `ack`: mark offset settled in partition watermark; commit contiguous watermark periodically (≤500ms) and synchronously on shutdown/rebalance.
  - `quarantine`: produce original bytes + sanitized headers (`x-om-dlq-reason: "quarantine"`, `x-om-original-topic/partition/offset`, `x-om-failed-at`) to `deadLetterTopic` (`acks: -1`). Only after confirmed produce, mark source offset settled. On DLT produce failure, never commit offset — back off and fail `stopped` with `QueueDriverError('unavailable')` after bounded retries so the supervisor restarts/alerts.
  - `retry`: read `attempt` from `x-om-attempt` header (default `1`).
    - If `attempt < deliveryLimit` and `retryTopic` is configured: produce to `retryTopic` (`acks: -1`) with `x-om-attempt: String(attempt + 1)` and `x-om-retry-at: String(Date.now() + retryDelayMs)`, then mark source offset settled (non-blocking!).
    - If `attempt < deliveryLimit` and `retryTopic` is omitted: run bounded in-process retry with `inProcessBackoffMs` (aborting immediately if `assignmentEpoch` is revoked).
    - If `attempt >= deliveryLimit`: produce to `deadLetterTopic` (`acks: -1`) with `x-om-dlq-reason: "delivery_limit_exceeded"` and `x-om-attempt`, then mark source offset settled.
- **Graceful shutdown (`close`)**: pause fetching, drain in-flight jobs up to the close `AbortSignal` deadline, commit all contiguous settled offsets, close consumer and retry forwarder cleanly, and release sockets.

#### 4. Status Metrics & Operator Redrive
- `status(route, { signal })`: uses Kafka Admin API (`fetchTopicOffsets`, `fetchOffsets`, `describeGroups`) and declares `capabilities.statusMetrics = ['ready', 'retryReady', 'deadLetterReady', 'consumers']`:
  - `ready`: sum across `topic` partitions of `max(0, highWatermark - max(lowWatermark, committedOffset))` when `consumerGroup` has a committed offset, or `max(0, highWatermark - lowWatermark)` when the group has never committed (matching `autoOffsetReset: 'earliest'`). Returns `null` on metadata read failure (never fabricates `0`).
  - `retryReady`: same lag calculation for `retryTopic` / `retryConsumerGroup` when `retryTopic` is configured; `null` when `retryTopic` is absent.
  - `deadLetterReady`: sum across `deadLetterTopic` partitions of `max(0, highWatermark - max(lowWatermark, redriveCommittedOffset))` when `redriveConsumerGroup` has a committed offset, or `max(0, highWatermark - lowWatermark)` when it has never committed (correctly handling log-retention compaction where `lowWatermark > 0`).
  - `consumers`: active member count of `consumerGroup` from `describeGroups`.
- `redrive(route, { signal, limit, isRecoverable })`:
  - Requires explicit `operatorAuth` configured with **distinct** credential env var names from worker `auth` / `consumerAuth` (fails closed with `unsupported_operation` if absent).
  - **Exclusive DLT partition ownership**: join the configured `redriveConsumerGroup` (default `${consumerGroup}.redrive`) using broker-coordinated assignment with auto-commit disabled. Only the current owner may start a publish for its assigned partition. Revoke local ownership before admitting further work and commit only through the current group generation or member epoch. A publish already in flight at revocation can be replayed, so retain the original job ID and require idempotent handlers. Never commit from a stale owner or advance past an unconfirmed publish. When assignment or processing cannot fit the host deadline, stop with unsettled offsets intact. Enable redrive only after the SDK spike proves bounded join, processing, and close within the configured default 10 s host deadline. If the broker/client pair cannot meet that gate, return `unsupported_operation` for redrive. Manual group-less redrive is excluded.
  - Consumes `deadLetterTopic` sequentially per partition up to `limit` (bounded by `signal`).
  - For each recoverable record (`isRecoverable(encoded) === true`): republishes to `topic` (`acks: -1`) preserving the original Mercato `jobId` with `x-om-attempt: "1"` and `x-om-redriven-from-dlt: "true"`, then immediately commits `offset + 1` on `redriveConsumerGroup` and increments `moved`.
  - For a non-recoverable / malformed record (`isRecoverable(encoded) === false`): never republishes; emits a structured redacted audit log + `reportError` containing `{ queueName, topic: deadLetterTopic, partition, offset, reason: 'malformed_dlt_record' }`.
    - When `redriveSkipMalformed: false` (default — fail-closed): stops scanning that partition **immediately before reading or publishing any subsequent record on that partition** so no later record is ever published without a committed offset (zero infinite replay!).
    - When `redriveSkipMalformed: true`: commits `offset + 1` past the logged malformed record and continues scanning up to `limit`.

#### 5. Authentication, Least-Privilege ACL Matrix & Security (`@open-mercato/enterprise-kafka-kit`)
- **Strict TLS enforcement**: `tls` defaults to `true`. `tls: false` is accepted **only** when **every** entry in `brokers` parses to a strict loopback host (`localhost`, `127.0.0.1`, or bracketed IPv6 `[::1]`, rejecting `0.0.0.0`, trailing dots, and mixed loopback+remote arrays).
- **Authentication (`auth`, `consumerAuth?`, `operatorAuth?`)**:
  - Supports TLS CA (`caFileEnv`), mTLS (`certFileEnv`, `keyFileEnv` — require `tls: true`), and SASL mechanisms: `none` (loopback/mTLS), `plain`, `scram-sha-256`, `scram-sha-512` (via `usernameEnv` + `passwordEnv`), and `oauthbearer`:
    - `mode: 'oidc'`: `tokenUrlEnv` (MUST resolve to `https://` for any non-loopback URL), `clientIdEnv`, `clientSecretEnv`, optional `scope`.
    - `mode: 'aws-msk-iam'`: `regionEnv` (optional, falls back to `AWS_REGION`), optional `roleArnEnv`; signs SigV4 tokens via AWS SDK credential chain (no static keys).
  - `prepareKafkaRoute` rejects `operatorAuth` if it shares any credential env var name (`passwordEnv`, `clientSecretEnv`, `keyFileEnv`) with `auth` or `consumerAuth`.
- **Least-Privilege Kafka ACL Matrix**:

| Principal / Process | Required Kafka ACLs | Startup Validation Performed |
| --- | --- | --- |
| **Web Producer** (`auth`) | `DESCRIBE` + `WRITE` on `topic` (+ `IDEMPOTENT_WRITE` on Cluster if enforced) | Verifies `topic` metadata reachability only — never requires DLT `DESCRIBE_CONFIGS` or consumer group ACLs |
| **Worker Consumer** (`consumerAuth ?? auth`) | `DESCRIBE` + `READ` on `topic` & `retryTopic`; `WRITE` on `retryTopic` & `deadLetterTopic`; `READ` + `DESCRIBE` on `consumerGroup` & `retryConsumerGroup` | Verifies `topic`, optional `retryTopic`, and `deadLetterTopic` metadata existence; verifies DLT `retention.ms >= deadLetterRetentionMs` only when `verifyBrokerConfig: true` |
| **Status / Preflight CLI** (`auth` or `operatorAuth`) | `DESCRIBE` on `topic`, `retryTopic`, `deadLetterTopic`, groups; `DESCRIBE_CONFIGS` on `deadLetterTopic` (for preflight retention check) | Runs full topic existence + DLT retention check before cutover |
| **Redrive Operator** (`operatorAuth`, distinct principal) | `READ` on `deadLetterTopic`; `WRITE` on `topic`; `READ` + `DESCRIBE` on `redriveConsumerGroup` | Verifies DLT & work topic metadata before redrive |

- **Redaction**: Never log broker credentials, SASL passwords, PEM private keys, OAuth bearer tokens, or job payloads in `QueueDriverError`, structured logs, or telemetry attributes.

### Persistent Events Qualification (Phase 2)

1. In `packages/queue/src/driver-runtime.ts`:
   - Remove `'events'` from `builtInQueueNames` hard-rejection while keeping `'events'` in `describeQueueRouting`'s default route inventory so cutover fingerprints always cover it.
   - Register `'events'` in `shippedQualifications` with `{ deadLetter: 'guaranteed' }`.
2. In `packages/events/src/bus.ts`:
   - Activate external routing **only when `opts.queueStrategy === undefined && isExternalQueueSelected(EVENTS_QUEUE_NAME)`** (matching `packages/queue/src/worker/runner.ts:180`), publishing persistent events through `createRoutedQueueProducer<EventJobData>(EVENTS_QUEUE_NAME)` while preserving explicit `createEventBus({ queueStrategy: 'local' | 'async' })` callers and tests.
   - Update `EventBus.clearQueue()` (called by `mercato events clear` in `packages/cli/src/mercato.ts:2346`): when `'events'` is externally routed (and `opts.queueStrategy === undefined`), throw `QueueDriverError('unsupported_operation', { queueName: EVENTS_QUEUE_NAME })` (matching `mercato queue clear`), because `createRoutedQueueProducer` exposes only `{ name, enqueue }` and external brokers do not support in-place purge.
   - Wire bounded graceful shutdown flushing for routed producers using the `registerBroadcastCoalescerShutdownHook()` pattern (`packages/events/src/bus.ts:298–336`: `beforeExit` + bounded deadline + conditional signal re-raise when `process.listenerCount(signal) === 0`) so one-shot CLI commands never swallow `SIGINT`/`SIGTERM`, coordinating cleanly with the idempotent `closeQueueProviders()` calls already present in `packages/cli/src/bin.ts:158` and `packages/queue/src/worker/runner.ts:192`.
   - Preserve `OM_EVENTS_SINGLE_DELIVERY`, `persistentDeliveredInline`, trusted `options.tenantId`/`options.organizationId` forwarding, and `events.worker.ts` (`bus.dispatchQueued`) unchanged.

### Scheduler Execution Qualification (Phase 3)

1. **Prerequisite**: `.ai/specs/2026-12-07-scheduler-trigger-providers.md` (Phase 1 registry + Phase 2 `@open-mercato/scheduler-trigger-postgres` with `scheduled_job_occurrences` and `trigger_revision` fencing).
2. **Un-reserve `'scheduler-execution'` selectively**:
   - In `packages/queue/src/driver-runtime.ts`, add `'scheduler-execution'` to `shippedQualifications` with `{ deadLetter: 'guaranteed' }`, explicitly exempting only `'scheduler-execution'` from the `qualifiedRoute` reserved-name and `scheduler-*` prefix checks while retaining it in the routing inventory. Keep every other reserved name blocked.
   - Guard in scheduler bootstrap: routing `'scheduler-execution'` to an external npm driver is **permitted ONLY when `OM_SCHEDULER_TRIGGER_PROVIDER` selects a trigger provider declaring `executionTransport: 'routed-queue'` compatibility** (`@open-mercato/scheduler-trigger-postgres`). Pairing external `'scheduler-execution'` with legacy BullMQ repeatables fails closed at startup.
3. **Migrate scheduler producers, CLI manual run, `nextRunSync`, and baseline connection cleanup**:
   - In `commands/trigger.ts` and `cli.ts` (`runCommand`), authorize the manual trigger and durably reserve a scoped pending occurrence in PostgreSQL before returning acceptance. Reuse the prerequisite's [leased publication loop](../2026-12-07-scheduler-trigger-providers.md#-architecture) as the sole Kafka publisher for recurring and manual occurrences. Preserve HTTP `ActionLog`, existing command replay semantics and actor context, and the CLI authorization contract (`triggeredByUserId: null` for CLI). Pin the schedule revision and scope, and use the persisted occurrence ID to derive the same queue job ID for every publication attempt. Return that ID in the existing response shape after the reservation commits. Manual runs do not advance recurring cadence.
   - Before publication, revalidate scope and revision. A crash before publish leaves the occurrence recoverable after lease expiration. A timeout or crash after broker acceptance leaves publication uncertain, so the loop republishes with the same occurrence and job ID. Only the current lease owner records acceptance. The worker atomically claims that occurrence before any effect and duplicate deliveries do not execute it again. Keep publication and execution state separate. An uncertain effect after the worker claim follows the prerequisite's `attention_required` reconciliation.
   - The publication loop uses `createRoutedQueueProducer<ExecuteSchedulePayload>('scheduler-execution')` for the external route. Existing stock baseline producers retain `createQueue(...)` and `finally { await queue.close() }`.
   - `packages/scheduler/src/modules/scheduler/workers/execute-schedule.worker.ts`: for `schedule.targetType === 'queue'`, branch on `isExternalQueueSelected(schedule.targetQueue)` — calling `createRoutedQueueProducer(schedule.targetQueue)` when external and keeping `createQueue(schedule.targetQueue, ...)` + `finally { await targetQueue.close() }` when on the stock baseline (avoiding both the `Pick<Queue<T>, 'name' | 'enqueue'>` `.close()` type error and per-job Redis connection leaks).
   - `packages/scheduler/src/modules/scheduler/lib/nextRunSync.ts` (`syncScheduleNextRunAt`, invoked in `execute-schedule.worker.ts:92` `finally`): explicitly skip BullMQ/Redis reads whenever `'scheduler-execution'` is externally routed or a non-BullMQ trigger provider is active (even if `QUEUE_ROUTES.baseline === 'async'`, where `resolveQueueStrategySetting()` returns `'async'`).
4. **Execution inspection routes (OpenAPI parity without Redis)**:
   - `GET /api/scheduler/jobs/[id]/executions`: when `'scheduler-execution'` is externally routed, never `import('bullmq')`. Query scoped `scheduled_job_occurrences` ordered by `scheduled_at DESC` (respecting `resolveScheduleAccess` and `pageSize <= 100`) and map directly to the existing OpenAPI item schema:
     - `id`: `occurrence.id`
     - `scheduleId`: `occurrence.scheduledJobId`
     - `startedAt`: `(occurrence.startedAt ?? occurrence.scheduledAt).toISOString()`
     - `finishedAt`: `occurrence.finishedAt?.toISOString() ?? null`
     - `status`: map `completed → 'completed'`, `failed | attention_required → 'failed'`, `claimed | running → 'running'`, `pending | published → 'waiting'`
     - `triggerType`: `occurrence.triggerSource` (`'scheduled' | 'manual'`)
     - `triggeredByUserId`: `occurrence.triggeredByUserId ?? null`
     - `errorMessage`: sanitized `occurrence.lastErrorCode ?? null`, `errorStack`: `null`
     - `durationMs`: `finishedAt && startedAt ? finishedAt - startedAt : null`
     - `queueJobId`: `occurrence.queueJobId ?? occurrence.id`, `queueName`: `'scheduler-execution'`
     - `attemptsMade`: `occurrence.attemptCount`, `result`: `null`
   - `GET /api/scheduler/queue-jobs/[jobId]`: enforce `isSchedulerOwnedQueue` and `resolveScheduleAccess`, never import `bullmq` when `'scheduler-execution'` is externally routed, and return `{ error, available: false }` (`400`).

### Kafka Live Browser Event Transport (Phase 4)

1. **Prerequisite**: `.ai/specs/2026-12-07-cross-process-event-transport-providers.md` (`src/providers/event-transport.ts`, `OM_BROWSER_EVENT_TRANSPORT`, browser vs private lane split, SSE 503 + EventSource reconnect/refetch).
2. **Adapter (`@open-mercato/enterprise-event-transport-kafka`)**:
   - Maps one validated deployment namespace to one pre-provisioned broadcast topic (e.g. `om.<namespace>.browser-events`, recommended retention `5–15 minutes`, `cleanup.policy=delete`).
   - **Publish**: sends the host-owned bounded serialized envelope (≤7,000 bytes, already filtered to `clientBroadcast`/`portalBroadcast` only by host) with `acks: 1` (low-latency best-effort browser hint; bounded timeout, sanitized error on failure, never blocks domain mutation).
   - **Subscribe (group-less manual partition assignment)**: instead of joining a consumer group (which leaks `__consumer_offsets` metadata across deploys/autoscaling and hits Azure Event Hubs' 20-consumer-group cap), each web replica fetches all topic partitions via Metadata, calls manual `assign(allPartitions)` with `seekToEnd` (starting at live `latest` without committing any offsets), and refreshes partition metadata periodically (default every 60 s) to attach newly added partitions. Signals `ready` only after initial assignment + seek completes. *(Note: if the Phase 1/4 SDK spike reveals `@platformatic/kafka` lacks group-less `assign()`, explicitly fall back only with documented Azure Event Hubs exclusion and broker `offsets.retention.minutes` tuning.)*
   - **Disconnect recovery**: on broker disconnect or consumer error, emits the host's transport-unavailable signal so `/api/events/stream` and `/api/customer_accounts/portal/events/stream` close active streams and return `503`; on reconnect + fresh assignment at `end`, signals readiness so reconnecting clients trigger their scoped refetch.
   - **Private lane isolation**: never subscribes to or publishes `crossProcessBroadcast` (e.g. Documents sidecar); PostgreSQL remains the sole private coordination channel.

## 📝 Data Model

**Phases 1, 2, and 4 introduce zero new database entities, tables, or SQL migrations.** Phase 3 adds two nullable/defaulted operational columns (`trigger_source` defaulting `'scheduled'`, `triggered_by_user_id` nullable UUID) to the planned `scheduled_job_occurrences` table from `.ai/specs/2026-12-07-scheduler-trigger-providers.md` (confirmed in Q7).

The durable Kafka artifacts are:

| Kafka Artifact | Value / Key / Header Contract | Retention & Privacy Posture |
| --- | --- | --- |
| Work Topic (`<topic>`) | **Value**: UTF-8 JSON `QueueDriverEnvelope` (`version: 1`, `queueName`, `id`, `createdAt`, `payload`, `metadata`). **Key**: `jobId` (default) or `tenantId` UUID. **Headers**: `x-om-queue`, `x-om-job-id`, `x-om-attempt` (`"1"` on fresh publish/redrive, incremented on retry forward), `x-om-envelope-version` (`"1"`), optional `x-om-redriven-from-dlt` (`"true"`), optional `traceparent`. | Deployment-scoped topic. Retention MUST exceed max outage + worker drain window (recommended ≥72h). TLS in transit + broker encryption at rest + least-privilege topic ACLs. |
| Optional Retry Topic (`<retryTopic>`) | Same `QueueDriverEnvelope` value + incremented `x-om-attempt` and `x-om-retry-at` (UTC epoch milliseconds as a decimal integer string, e.g. `"1797000005000"`). | Retention ≥24h (must exceed `retryDelayMs` + outage window). |
| Dead-Letter Topic (`<deadLetterTopic>`) | Original raw record bytes + headers `x-om-dlq-reason` (`delivery_limit_exceeded` \| `quarantine`), `x-om-attempt`, `x-om-original-topic`, `x-om-original-partition`, `x-om-original-offset`, `x-om-failed-at` (UTC ISO-8601). | Retention ≥ `deadLetterRetentionMs` (default 7 days, configurable 1 min – 30 days). Restricted to distinct operator ACL principal. |
| Browser Broadcast Topic (Phase 4) | Host-owned bounded `BridgeEnvelope` JSON (≤7,000 bytes, browser/portal classes only, `originInstanceId` for self-echo suppression). | Short retention (`5–15 min`, `cleanup.policy=delete`). No private coordination payloads; no consumer group offsets committed. |

## 📝 API Contracts

### 1. Package Manifests

**`@open-mercato/enterprise-queue-kafka/package.json` (Phase 1):**
```json
{
  "name": "@open-mercato/enterprise-queue-kafka",
  "license": "SEE LICENSE IN LICENSE.md",
  "private": true,
  "publishConfig": { "access": "restricted" },
  "exports": {
    ".": { "types": "./src/index.ts", "default": "./dist/index.js" },
    "./package.json": "./package.json"
  },
  "openMercato": {
    "queueDriver": {
      "contractVersion": 1,
      "edition": "enterprise"
    }
  },
  "peerDependencies": {
    "@open-mercato/queue": "^0.11.0"
  }
}
```

**`@open-mercato/enterprise-event-transport-kafka/package.json` (Phase 4, aligned with `2026-12-07-cross-process-event-transport-providers.md`):**
```json
{
  "name": "@open-mercato/enterprise-event-transport-kafka",
  "license": "SEE LICENSE IN LICENSE.md",
  "private": true,
  "publishConfig": { "access": "restricted" },
  "exports": {
    ".": { "types": "./src/index.ts", "default": "./dist/index.js" },
    "./package.json": "./package.json"
  },
  "openMercato": {
    "eventTransport": {
      "contractVersion": 1,
      "edition": "enterprise"
    }
  },
  "peerDependencies": {
    "@open-mercato/events": "^0.11.0"
  }
}
```

### 2. App Registration (`src/providers/queue.ts`)

```typescript
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import kafkaMetadata from '@open-mercato/enterprise-queue-kafka/package.json' with { type: 'json' }

export const queueProviders = [
  // ...stock local & bullmq registrations...
  defineQueueProviderRegistration({
    packageMetadata: kafkaMetadata,
    load: () => import('@open-mercato/enterprise-queue-kafka').then(({ queueDriver }) => queueDriver),
  }),
]
```

### 3. Canonical `QUEUE_ROUTES` Kafka Route Schema (`z.strictObject`)

Every field accepted by `prepareKafkaRoute` is listed below; unknown keys are rejected fail-closed.

**Shared Auth Sub-Schema (`kafkaAuthSchema`, `z.strictObject`):**
- `caFileEnv?: ENV_KEY` (`^[A-Z][A-Z0-9_]{0,127}$`, requires `tls: true`)
- `certFileEnv?: ENV_KEY` & `keyFileEnv?: ENV_KEY` (must appear together; require `tls: true`)
- `sasl?:` discriminated union on `mechanism`:
  - `{ mechanism: 'none' }`
  - `{ mechanism: 'plain' | 'scram-sha-256' | 'scram-sha-512', usernameEnv: ENV_KEY, passwordEnv: ENV_KEY }`
  - `{ mechanism: 'oauthbearer', mode: 'oidc', tokenUrlEnv: ENV_KEY, clientIdEnv: ENV_KEY, clientSecretEnv: ENV_KEY, scope?: string }` *(non-loopback `tokenUrlEnv` MUST use `https://`)*
  - `{ mechanism: 'oauthbearer', mode: 'aws-msk-iam', regionEnv?: ENV_KEY, roleArnEnv?: ENV_KEY }`

**Route Schema (`kafkaRouteSchema`, `z.strictObject`):**

| Field | Type | Required | Description / Cross-Field Constraints |
| --- | --- | --- | --- |
| `brokers` | `string[]` (1..32 `host:port` or `[ipv6]:port`) | Yes | Non-empty Kafka bootstrap endpoints (no inline credentials, query, or path). |
| `expectedClusterId` | nonempty string | Yes | Exact broker-reported Kafka Metadata cluster ID, verified before readiness. |
| `tls` | `boolean` | No (default `true`) | MUST be `true` unless **every** broker in `brokers` is strict loopback (`localhost`, `127.0.0.1`, `[::1]`). |
| `auth` | `kafkaAuthSchema` | No | Default producer/client TLS+SASL configuration (env var refs only). |
| `consumerAuth` | `kafkaAuthSchema` | No | Optional separate worker principal (defaults to `auth`). |
| `operatorAuth` | `kafkaAuthSchema` | No | Distinct operator principal required for `redrive()`; MUST NOT reuse credential env var names from `auth` or `consumerAuth`. |
| `topic` | `string` (`^[a-zA-Z0-9._-]{1,249}$`) | Yes | Pre-provisioned work topic name. |
| `deadLetterTopic` | `string` (`^[a-zA-Z0-9._-]{1,249}$`) | Yes | Pre-provisioned DLT name (MUST differ from `topic` and `retryTopic`). |
| `retryTopic` | `string` (`^[a-zA-Z0-9._-]{1,249}$`) | No | Optional fixed-delay non-blocking retry topic (MUST differ from `topic` and `deadLetterTopic`). |
| `consumerGroup` | `string` (`^[a-zA-Z0-9._-]{1,200}$`) | Yes | Explicit deployment-scoped worker consumer group ID. |
| `retryConsumerGroup` | `string` (`^[a-zA-Z0-9._-]{1,200}$`) | No | Retry forwarder group ID (default `${consumerGroup}.retry`; valid only when `retryTopic` is set; MUST differ from `consumerGroup` and `redriveConsumerGroup`). |
| `redriveConsumerGroup` | `string` (`^[a-zA-Z0-9._-]{1,200}$`) | No | Operator redrive group ID (default `${consumerGroup}.redrive`; MUST differ from `consumerGroup` and `retryConsumerGroup`). |
| `deliveryLimit` | `int` (`1..20`, default `5`) | No | Total attempts before DLT transfer. Capped at `1..5` when `retryTopic` is omitted. |
| `retryDelayMs` | `int` (`1_000..60_000`, default `5_000`) | No | Retry delay and maximum intentional wait at the partition head for `retryTopic` forwarding (valid only when `retryTopic` is set). |
| `inProcessBackoffMs` | `int` (`100..5_000`, default `500`) | No | Delay between in-process retries when `retryTopic` is omitted; MUST satisfy `(deliveryLimit - 1) * inProcessBackoffMs <= Math.floor(maxPollIntervalMs / 4)`. |
| `deadLetterRetentionMs` | `int` (`60_000..2_592_000_000`, default `604_800_000`) | No | Declared minimum DLT retention (default 7 days). |
| `maxPayloadBytes` | `int` (`1..900_000`, default `900_000`) | No | Maximum UTF-8 encoded envelope size in bytes. |
| `compression` | `'none' \| 'gzip'` (default `'gzip'`) | No | Pure-JS producer compression codec (`node:zlib`). |
| `partitionKey` | `'job-id' \| 'tenant-id'` (default `'job-id'`) | No | Partitioning strategy (`'tenant-id'` provides shard locality only, not strict FIFO). |
| `maxInFlightPerPartition` | `int` (`1..20`, default `1`) | No | Per-partition concurrent handler window (capped at runtime `options.concurrency`). |
| `maxPollIntervalMs` | `int` (`10_000..1_800_000`, default `300_000`) | No | Consumer group poll deadline. |
| `sessionTimeoutMs` | `int` (`6_000..120_000`, default `30_000`) | No | Consumer group session timeout (MUST be `< maxPollIntervalMs`). |
| `heartbeatIntervalMs` | `int` (`1_000..40_000`, default `3_000`) | No | Consumer heartbeat interval (MUST be `<= Math.floor(sessionTimeoutMs / 3)`). |
| `verifyBrokerConfig` | `boolean` (default `false`) | No | When `true`, worker startup calls Admin `DescribeConfigs` to assert DLT `retention.ms >= deadLetterRetentionMs`. |
| `redriveSkipMalformed` | `boolean` (default `false`) | No | When `false`, `redrive()` stops on the first malformed DLT record per partition without publishing later records; when `true`, logs coordinates and advances past it. |

**Phase 4 Browser Event Transport Settings Schema (`kafkaEventTransportSchema`, `z.strictObject`):**
`{ brokers, tls, auth?, topic, namespace, metadataRefreshMs? (default 60_000), publishTimeoutMs? (default 3_000) }` — passed via the settings thunk in `src/providers/event-transport.ts` when selected by `OM_BROWSER_EVENT_TRANSPORT`.

Example `.env` (Phase 1):
```dotenv
OM_ENABLE_ENTERPRISE_MODULES=true
QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka
QUEUE_ROUTES='{"baseline":"async","queues":{"example-todos-bulk-complete":{"brokers":["kafka-1.internal:9093"],"expectedClusterId":"REPLACE_WITH_BROKER_CLUSTER_ID","tls":true,"auth":{"sasl":{"mechanism":"scram-sha-512","usernameEnv":"KAFKA_PRODUCER_USER","passwordEnv":"KAFKA_PRODUCER_PASS"}},"consumerAuth":{"sasl":{"mechanism":"scram-sha-512","usernameEnv":"KAFKA_WORKER_USER","passwordEnv":"KAFKA_WORKER_PASS"}},"topic":"om.prod.todos.work","retryTopic":"om.prod.todos.retry","deadLetterTopic":"om.prod.todos.dlt","consumerGroup":"om.prod.todos.workers","retryDelayMs":5000}}}'
```

### 4. HTTP & CLI Contracts
- **No new HTTP endpoints** are added.
- **CLI**:
  - `mercato queue worker <name>` / `mercato queue worker --all`: starts Kafka consumers eagerly via `startExternalQueueWorker`, enforcing `1..20` concurrency and `OM_WORKERS_DB_CONNECTION_BUDGET`.
  - `mercato queue status <name>`: reports `{ ready, retryReady, deadLetterReady, consumers }`; marks unavailable fields `null` (never `0`).
  - `mercato queue clear <name>` / `mercato events clear` (when `'events'` is externally routed): rejected explicitly with `QueueDriverError('unsupported_operation')` (non-zero exit; database reset fence remains active).
  - `mercato scheduler run <schedule-id>` (Phase 3): mirrors `POST /api/scheduler/trigger`, accepting external Kafka-routed `'scheduler-execution'` under `@open-mercato/scheduler-trigger-postgres` and recording a `manual` occurrence in `scheduled_job_occurrences`.
- **Scheduler HTTP endpoints (Phase 3)**:
  - `POST /api/scheduler/trigger`: preserves request/response/OpenAPI/audit contract; accepts external Kafka-routed `'scheduler-execution'` and records a manual occurrence in `scheduled_job_occurrences`.
  - `GET /api/scheduler/jobs/[id]/executions` & `GET /api/scheduler/queue-jobs/[jobId]`: preserve auth, `resolveScheduleAccess`, and OpenAPI schemas; never call BullMQ/Redis when `'scheduler-execution'` is routed externally (see Q7).
- **SSE endpoints (Phase 4)**:
  - `GET /api/events/stream` & `GET /api/customer_accounts/portal/events/stream`: unchanged paths, auth, revalidation bounds, and `503` recovery contract from `2026-12-07-cross-process-event-transport-providers.md`.

## 📝 UI/UX

No new user-facing UI screens, dialogs, forms, or client components are introduced by this specification.
- Phases 1, 2, and 4 are purely server/deployment infrastructure providers.
- Phase 3 reuses the existing Settings → Scheduled Jobs page (`/backend/config/scheduled-jobs`) and the superadmin read-only `TriggerStatusPanel` specified in `.ai/specs/2026-12-07-scheduler-trigger-providers.md`.
- Because no new UI surfaces are added, a separate Frontend Architecture Contract and UI mockups are not applicable; implementation MUST still verify via `yarn check:client-boundaries` and production build chunk analysis that `@open-mercato/enterprise-kafka-kit`, `@open-mercato/enterprise-queue-kafka`, `@open-mercato/enterprise-event-transport-kafka`, and `@platformatic/kafka` never enter any client bundle.

## 📝 Edge Cases & Failure Scenarios

| Failure Scenario | Expected Host & Driver Behavior |
| --- | --- |
| Consumer-group rebalance while jobs are in flight | `onPartitionsRevoked` synchronously flushes settled contiguous offsets, increments `assignmentEpoch`, and aborts the assignment signal. Stale in-flight handlers suppress offset commits AND suppress `retryTopic`/`deadLetterTopic` produces; the new partition owner re-processes uncommitted records (workers are idempotent). |
| Single poison job or malformed JSON on a busy partition | Malformed envelope returns `'quarantine'` → driver produces to `deadLetterTopic` (`acks: -1`) and commits offset immediately; transient failures route through fixed-delay `retryTopic` (head wait capped at `retryDelayMs` per uninterrupted ownership period) and move to DLT at `deliveryLimit`; healthy work can resume after a confirmed handoff and contiguous offset advancement. |
| Malformed record sitting ahead of recoverable records in DLT during `redrive()` | Default (`redriveSkipMalformed: false`) logs redacted offset coordinates and stops scanning that partition **before** publishing any subsequent record, eliminating infinite replay; setting `redriveSkipMalformed: true` explicitly logs and advances past the malformed offset. |
| Dead-Letter Topic is unreachable or ACL-denied when settling a poison job | Source offset is **never** committed. Driver reports sanitized error via `reportError`, pauses with bounded jittered backoff, and fails `stopped` with `QueueDriverError('unavailable')` after max consecutive failures so the supervisor restarts or alerts on-call. |
| Backpressure / paused partition during slow job | Consumer keeps its poll loop actively ticking at bounded intervals while partitions are paused (preventing `max.poll.interval.ms` eviction); if a handler still exceeds `maxPollIntervalMs`, broker evicts the member, offset stays uncommitted, and another worker redelivers. |
| Producer publish times out after TCP send | `withDeadline` aborts and throws `QueueDriverError('publish_uncertain')`; caller does not silently retry with a fresh job ID. |
| Producer and worker disagree on `QUEUE_ROUTES` or topic names | `describeQueueRouting()` computes a deterministic redacted SHA-256 fingerprint across `sourceIdentity`, `deadLetterIdentity`, `exclusiveIdentities`, and baseline routes; `assertQueueCutoverReady()` blocks cutover on any mismatch. |
| Persistent event > 900 KB after migrating `'events'` from BullMQ to Kafka | Rejected fail-closed at publish with `payload_too_large`; cutover runbook requires a pre-migration persistent-event payload-size audit and broker `message.max.bytes` / `maxPayloadBytes` verification. |
| Kafka cluster unreachable during Phase 4 browser SSE fan-out | Web replica closes active browser SSE streams and returns `503` on `/api/events/stream` and `/api/customer_accounts/portal/events/stream`; private PostgreSQL `crossProcessBroadcast` (Documents sidecar) remains unaffected. |
| Pairing Kafka `scheduler-execution` with BullMQ trigger provider | Scheduler bootstrap fails closed at startup; external `scheduler-execution` requires an occurrence-fenced trigger provider (`@open-mercato/scheduler-trigger-postgres`). |

## 📝 Migration & Backward Compatibility

- **Zero impact on existing deployments**: Deployments that do not install or select `@open-mercato/enterprise-queue-kafka` (or leave `QUEUE_STRATEGY=local|async` and `OM_BROWSER_EVENT_TRANSPORT` unset) experience zero behavior, schema, dependency, or bundle changes.
- **Protected contract surfaces (`BACKWARD_COMPATIBILITY.md`)**:
  - Preserves `@open-mercato/queue/driver` v1 (`QueueDriverDefinition`, `QueueDriverRuntime`, `QueuePreparedRoute`, `QueueDriverCapabilities`), `Queue<T>`, `QueueStrategyType`, `createModuleQueue`, `createRoutedQueueProducer`, `WorkerMeta`, all frozen Event IDs, `EventPayload`, `SubscriberDescriptor`, `EventBus` (including `clearQueue()`, which retains baseline behavior when `'events'` is unrouted and fails closed with `QueueDriverError('unsupported_operation')` only when explicitly routed externally), and scheduler API routes/DI keys (`schedulerService`, `bullmqSchedulerService`, `localSchedulerService`).
  - Phase 2–3 changes are strictly additive: un-reserving `'events'` and `'scheduler-execution'` only activates when an operator explicitly lists them in `QUEUE_ROUTES`.
  - When updating `apps/mercato/src/providers/queue.example.ts` or `apps/mercato/.env.example`, mirror into `packages/create-app/template/` via `yarn template:sync:fix`.
- **Cutover runbook (BullMQ → Kafka per queue)**:
  1. **Pre-cutover audit (especially for `'events'`)**: Measure maximum serialized payload sizes across existing persistent events/jobs against Kafka's `900_000`-byte default (`maxPayloadBytes`) and cluster `message.max.bytes`; refactor oversize payloads to pass record IDs before cutover.
  2. Record the broker-reported cluster ID in each route. Pre-provision Kafka work, optional fixed-delay retry, and DLT topics with required partition count, replication factor (`>= 3` in prod), `min.insync.replicas >= 2`, and retention (`DLT >= deadLetterRetentionMs`). Provision least-privilege ACL principals per the ACL matrix.
  3. Install `@open-mercato/enterprise-queue-kafka`, register in `src/providers/queue.ts`, run `yarn generate`, build, and verify standalone output. Run CLI preflight with `verifyBrokerConfig: true` to confirm topic existence and DLT retention.
  4. Pause producers for the target queue (or schedule a quiesced maintenance window), drain ready/delayed/active BullMQ jobs for that queue, and reconcile failed jobs.
  5. Deploy web and worker processes with matching `QUEUE_STRATEGY`, `QUEUE_ROUTES`, and `OM_ENABLE_ENTERPRISE_MODULES=true`. Verify `describeQueueRouting()` fingerprints match across every producer and worker via `assertQueueCutoverReady()` and confirm workers report ready.
  6. Resume producers and verify consumer lag (`ready`, `retryReady`, `deadLetterReady`) stays healthy.
- **Rollback (Kafka → BullMQ)**: Pause producers, drain Kafka consumer group lag (`ready` + `retryReady`) to zero (and reconcile DLT), switch `QUEUE_ROUTES` / `QUEUE_STRATEGY` back to `async`, verify matching fingerprints, and resume producers.

## 📝 Risks & Impact Review

### Risk Register

#### Duplicate execution during rebalance or crash after side effect
- **Scenario**: A worker completes a database mutation or external API call, then crashes or loses its partition during a Kafka consumer-group rebalance before its settled offset is committed; the new partition owner re-processes the record.
- **Severity**: High
- **Affected area**: All Kafka-routed queues, persistent `events` subscribers (Phase 2), and `scheduler-execution` targets (Phase 3).
- **Mitigation**: Qualify only idempotent workers; preserve stable Mercato `jobId` across retries/redrive; enforce partition-assignment epoch fencing so revoked handlers suppress retry/DLT produces; in Phase 3 fence both recurring AND manual runs via `scheduled_job_occurrences` atomic claim.
- **Residual risk**: External non-idempotent side effects inside custom module workers can still duplicate on crash-before-commit; operators must follow the worker idempotency contract in `packages/queue/AGENTS.md`.

#### Partition stall or rebalance storm on slow jobs / paused partitions
- **Scenario**: A slow handler or backpressured pause stops consumer polling longer than `maxPollIntervalMs`, causing the broker to evict the consumer and triggering cascading rebalances.
- **Severity**: High
- **Affected area**: `@open-mercato/enterprise-queue-kafka` consumer runtime and DB connection pool.
- **Mitigation**: Fixed-delay non-blocking `retryTopic` + forward-only retry consumer + guaranteed DLT; cross-field validation capping in-process retry dwell `< maxPollIntervalMs / 4`; verified poll-loop ticking while paused (Phase 1 Step 2 spike); `maxInFlightPerPartition` default `1`; concurrency `<= 20` within `OM_WORKERS_DB_CONNECTION_BUDGET`; bounded timeouts on external calls inside handlers.
- **Residual risk**: A misconfigured handler with an unbounded hang can still exceed `maxPollIntervalMs` and cause a rebalance until fixed.

#### Cross-tenant noisy neighbor or scope confusion on shared deployment topics
- **Scenario**: One high-volume tenant floods a shared work topic, delaying smaller tenants' jobs, or a subscriber trusts unvalidated payload scope instead of trusted `options.tenantId`.
- **Severity**: High
- **Affected area**: Multi-tenant isolation across queues, persistent events, and scheduler execution.
- **Mitigation**: Preserve trusted `tenantId`/`organizationId` scope propagation in `events.worker.ts` and DB-backed `ScheduledJob` scope checks in `execute-schedule.worker.ts`; default `partitionKey: 'job-id'` for even cross-partition load balancing; enforce strict per-job DI container isolation.
- **Residual risk**: Topics are deployment-scoped (matching RabbitMQ/SQS/Pub/Sub in `2026-11-24-enterprise-queue-providers.md`), so extreme single-tenant burst volume shares cluster/worker capacity unless rate-limited upstream.

#### Split-brain routing or silent drop during cutover / graceful shutdown
- **Scenario**: Web producers publish `events` or `scheduler-execution` to Kafka while workers consume BullMQ, an operator pairs Kafka `scheduler-execution` with BullMQ repeatables, or a web/CLI process exits before flushing buffered Kafka `events` produces.
- **Severity**: High
- **Affected area**: Deployment cutover, persistent event delivery, scheduled job execution.
- **Mitigation**: Share `resolveQueueSelection` and `describeQueueRouting()` fingerprints across web, worker, scheduler, and CLI processes; enforce `assertQueueCutoverReady()`; fail closed at scheduler bootstrap on incompatible trigger/execution pairs; wire `closeQueueProviders()` flush into `EventBus` shutdown hooks.
- **Residual risk**: Operator bypass of the cutover fingerprint gate or `SIGKILL` before flush can still strand or lose in-flight events.

#### SDK capability gap or managed Kafka auth incompatibility
- **Scenario**: `@platformatic/kafka` lacks an expected hook (e.g. synchronous `onPartitionsRevoked`, poll-loop ticking under `pause()`, custom MSK IAM `OAUTHBEARER`, or group-less `assign()` for Phase 4), or fails TLS/SNI negotiation against a managed cloud broker.
- **Severity**: Medium
- **Affected area**: Enterprise packaging and managed cloud deployments (Confluent Cloud, Amazon MSK, Azure Event Hubs).
- **Mitigation**: Gate Phase 1 implementation on a dedicated Step 2 SDK capability spike before writing production code; isolate SDK behind `@open-mercato/enterprise-kafka-kit`; keep pure-JS compression (`none`/`gzip`) only; require explicit hosted sandbox acceptance before certifying cloud-specific auth modes.
- **Residual risk**: If the spike finds a blocking gap in `@platformatic/kafka`, implementation must escalate to maintainer to switch Q3 to `@confluentinc/kafka-javascript` with explicit standalone Dockerfile packaging.

#### Data residency / sensitive payload exposure in Kafka log retention
- **Scenario**: Persistent events or job payloads containing PII remain readable in Kafka work or DLT logs for the configured retention period.
- **Severity**: Medium
- **Affected area**: GDPR / compliance posture for Enterprise Kafka clusters.
- **Mitigation**: Enforce TLS for all non-loopback brokers, separate least-privilege producer/consumer/operator ACLs, enforce HTTPS for non-loopback OIDC token endpoints, document broker at-rest encryption and retention bounds, and preserve payload-minimization guidance.
- **Residual risk**: Plaintext JSON envelopes reside in the operator's trusted Kafka cluster under broker-managed at-rest encryption until retention expires.

## 📝 Integration coverage

All integration tests MUST be self-contained (create fixtures via API/programmatic setup, clean up topics/consumer groups/records in `finally`, no seeded/demo assumptions) and run against a real pinned Apache Kafka KRaft container (`apache/kafka` via `testcontainers`, no ZooKeeper):

| Surface | Required Integration Coverage |
| --- | --- |
| Phase 1 — Kafka Queue Driver | Run `verifyQueueDriverConformance` (`@open-mercato/queue/testing`) + full broker acceptance suite against containerized Kafka KRaft: `acks: -1` publish → worker → offset commit, `partitionKey: 'tenant-id'` extracting `payload.scope.tenantId` (`example-todos-bulk-complete`) / `payload.options.tenantId` / `payload.tenantId`, cross-queue aliasing rejection (`queueA.topic === queueB.topic` across distinct groups, `queueA.topic === queueB.deadLetterTopic`, shared consumer groups) + fingerprint parity across bootstrap aliases and listener modes, and rejection of missing or mismatched cluster IDs, `maxInFlightPerPartition` watermark & backpressure poll-liveness, forced worker kill before commit → redelivery, consumer-group rebalance verifying revoked-partition epoch suppresses stale commits & retry/DLT produces, fixed-delay `retryTopic` forward-only bounded wait under skew and out-of-order timestamps, poison/malformed envelope → DLT while healthy jobs continue, operator `redrive()` completing within the 10 s host deadline (recoverable, malformed stop-before-publish default, `redriveSkipMalformed: true`, distinct `operatorAuth` enforcement), `status()` lag/retry/DLT/consumer metrics (including `lowWatermark > 0` after retention), `clear()` rejection, oversize payload & `delayMs > 0` rejection, Enterprise activation fail-closed, packed standalone Next.js consumer app test, and zero Kafka imports in client bundle (`yarn check:client-boundaries`). |
| Phase 2 — Persistent `events` Queue | End-to-end test routing `'events'` to Kafka KRaft: emit declared persistent event with trusted `tenantId`/`organizationId` → verify single-delivery (`OM_EVENTS_SINGLE_DELIVERY=true`), wildcard `*` persistent subscriber execution in `events.worker.ts`, failed subscriber retry → DLT, `bus.clearQueue()` failing closed with `unsupported_operation` when externally routed, explicit `createEventBus({ queueStrategy: 'local' })` bypassing external routing, graceful shutdown producer flush without swallowing CLI signals, oversize payload error handling, and regression test confirming unrouted `'events'` stays on local/BullMQ baseline. |
| Phase 3 — Scheduler Execution on Kafka | End-to-end Redis-free test pairing `@open-mercato/scheduler-trigger-postgres` + Kafka KRaft for `'scheduler-execution'` and a qualified target queue: recurring occurrence reservation → Kafka dispatch → `execute-schedule.worker.ts` command & routed target queue execution (with `nextRunSync` making zero Redis/BullMQ calls and baseline target queues closing cleanly in `finally`), audited manual `POST /api/scheduler/trigger` and CLI `mercato scheduler run` both recording `manual` occurrences and fencing rebalance duplicates, stale revision/scope rejection, and `GET /api/scheduler/jobs/[id]/executions` (DTO parity) + `GET /api/scheduler/queue-jobs/[jobId]` (`available: false`) non-Redis behavior with `resolveScheduleAccess` isolation. |
| Phase 4 — Kafka Browser Event Transport | Two-replica web + separate worker + Documents sidecar integration test against Kafka KRaft + PostgreSQL: staff `/api/events/stream` and portal `/api/customer_accounts/portal/events/stream` fan-out via group-less manual partition assignment (one copy per replica, zero consumer groups created, audience filtering, self-echo suppression), Kafka broker stop → SSE close + `503` → broker restart → reconnect/refetch, and Documents sidecar private revocation continuing over PostgreSQL while Kafka is down. |
| Managed Cloud Sandboxes (Release Gate) | With explicit human authorization for hosted resources, verify TLS + SASL/SCRAM + OAuthBearer/AWS MSK IAM against at least one hosted cluster (Confluent Cloud, Amazon MSK, or Azure Event Hubs) before GA certification of cloud-specific auth modes. |

### Review acceptance criteria

- **Cluster identity** — Two bootstrap aliases or disjoint broker subsets of the same cluster produce the same routing fingerprint. Two routes on that cluster sharing a topic or group are rejected. An absent, unverifiable, or mismatched reported identity during initialization blocks readiness, cutover diagnostics, and route I/O. A mismatch on reconnect blocks further I/O on the affected client.
- **Manual publication** — Exercise both HTTP and CLI. Crash after reservation and before publication, then recover the pending occurrence. Crash after broker acceptance and before recording it, then recover using the same occurrence and job ID. Assert one execution claim, one effect, preserved audit and actor context, unchanged recurring cadence, and rejection of stale revisions.
- **Retry timing** — Append two records to one partition with inverted target times and skewed producer clocks. Verify that the consumer reads in offset order, the observed head's monotonic timer schedules at most `retryDelayMs` of intentional waiting, polling stays live, and each offset advances only after confirmed forwarding. Include a far-future timestamp and a wall-clock adjustment during the wait.
- **Redrive ownership** — Run concurrent redrive commands against a shared DLT and force a rebalance between publish and commit. Assert exclusive current ownership per partition, rejection of stale commits, no offset regression or loss, and stable job IDs for replay. Verify timeout cleanup and the unsupported-operation result when the broker/client pair cannot meet the deadline.

## 📋 Phasing

1. **Phase 1 — Enterprise Kafka Queue Driver (`@open-mercato/enterprise-kafka-kit` + `@open-mercato/enterprise-queue-kafka`)**: Independently shippable today against existing `main`. Delivers `@open-mercato/queue/driver` v1 on Apache Kafka with fixed-delay forward-only retry topic, guaranteed DLT, lag status, fail-closed operator redrive, and containerized KRaft CI acceptance.
2. **Phase 2 — Persistent `events` Queue Qualification** *(ships as a vendor-neutral OSS PR)*: Un-reserves `'events'` in `driver-runtime.ts` (`deadLetter: 'guaranteed'`), migrates `packages/events/src/bus.ts` to `createRoutedQueueProducer('events')` when `opts.queueStrategy` is omitted, adds fail-closed `clearQueue()` + signal-safe shutdown flush, and qualifies persistent module events on Kafka (and any compliant npm driver).
3. **Phase 3 — Scheduler Execution & Target Queue Qualification** *(ships as a vendor-neutral OSS PR; gated on `2026-12-07-scheduler-trigger-providers.md`)*: Un-reserves `'scheduler-execution'` for occurrence-fenced trigger providers, adds manual occurrence fencing in `commands/trigger.ts` and `cli.ts` (`mercato scheduler run`), migrates scheduled queue targets to external-or-baseline producer routing without leaking baseline connections, guards `lib/nextRunSync.ts`, and projects execution history from `scheduled_job_occurrences` without BullMQ.
4. **Phase 4 — Enterprise Kafka Browser Event Transport (`@open-mercato/enterprise-event-transport-kafka`)** *(ships as a separate Enterprise PR; gated on `2026-12-07-cross-process-event-transport-providers.md`)*: Adds live staff/portal SSE fan-out over Kafka group-less manual partition assignment while keeping private coordination on PostgreSQL.

## 📋 Implementation Plan

### Phase 1: Enterprise Kafka Kit & Queue Driver
1. **Scaffold Enterprise packages & legal metadata**: Create `packages/enterprise-kafka-kit` and `packages/enterprise-queue-kafka` with `private: true`, `license: "SEE LICENSE IN LICENSE.md"`, `publishConfig.access: "restricted"`, `LICENSE.md`, `openMercato.queueDriver` (`contractVersion: 1`, `edition: "enterprise"`), and links in `packages/enterprise/LICENSE.md`, `packages/enterprise/README.md`, and `apps/docs/docs/enterprise/overview.mdx`.
2. **SDK Capability Spike (`@platformatic/kafka`)**: Against a local Kafka KRaft Testcontainer, verify Metadata cluster identity and readiness gating, idempotent `acks: -1` produce, pure-JS `gzip` compression, `pause`/`resume` poll-loop liveness under slow handlers, synchronous `onPartitionsRevoked` offset flush, custom `OAUTHBEARER` token callback (OIDC + AWS MSK IAM SigV4), Admin `fetchTopicOffsets`/`fetchOffsets`/`describeGroups`/`describeConfigs`, broker-coordinated DLT partition ownership and generation-fenced offset commit inside the 10 s `redriveExternalQueue` deadline, and group-less manual partition `assign`/`seekToEnd` (for Phase 4). Record evidence before writing production code; escalate to maintainer if any required capability is missing.
3. **Implement `@open-mercato/enterprise-kafka-kit`**: Build `zod`-validated broker/TLS/mTLS/SASL/OIDC(HTTPS)/MSK-IAM parsing (strict all-loopback check for `tls: false`, distinct `operatorAuth` env-ref enforcement, cross-field timeout/retry validation), `requireEnterpriseKafka()` (`OM_ENABLE_ENTERPRISE_MODULES=true`), client factory with bounded deadlines, broker-verified `expectedClusterId` + resource-kind-namespaced identity hashing, and redacted error mapping. Add unit tests covering every validation, aliasing, and redaction path.
4. **Implement `@open-mercato/enterprise-queue-kafka`**: Build `prepareKafkaRoute` (topic/group-separated `sourceIdentity`, `deadLetterIdentity`, `exclusiveIdentities`) and `createDriver` with idempotent producer (`tenant-id` extraction covering `payload.tenantId`, `payload.options?.tenantId`, `payload.scope?.tenantId`), per-partition contiguous offset watermark tracker (`maxInFlightPerPartition` default `1`), partition-assignment epoch revocation fencing, optional fixed-delay forward-only retry topic consumer, guaranteed DLT, Admin lag `status()` (handling `lowWatermark > 0` and uncommitted groups), and deadline-safe fail-closed operator `redrive()`.
5. **Verify Phase 1 with conformance, KRaft containers, and standalone pack**: Run `verifyQueueDriverConformance`, full Testcontainers Kafka KRaft acceptance suite, `yarn build:packages`, `yarn typecheck`, `yarn check:client-boundaries`, and a packed standalone Next.js consumer app smoke test (`example-todos-bulk-complete` end-to-end). Update `apps/mercato/src/providers/queue.example.ts`, docs, and run `yarn template:sync:fix` if template files changed.

### Phase 2: Persistent `events` Queue Qualification
6. **Characterize baseline `events` queue behavior**: Add/verify characterization tests in `packages/events/src/__tests__/shared-producer.test.ts`, `packages/events/src/__tests__/single-delivery.test.ts`, `packages/events/src/__tests__/dispatch-queued.test.ts`, `packages/events/src/__tests__/local.strategy.test.ts`, and `packages/queue/src/__tests__/driver-runtime.test.ts` pinning stock `local`/`async` `events` dispatch, `clearQueue()`, `OM_EVENTS_SINGLE_DELIVERY`, `persistentDeliveredInline`, and trusted scope forwarding; commit green on unchanged code.
7. **Qualify `'events'` route in host and `EventBus`**: Update `packages/queue/src/driver-runtime.ts` to move `'events'` from hard-rejection to `shippedQualifications` (`{ deadLetter: 'guaranteed' }`, retaining it in `describeQueueRouting`), migrate `packages/events/src/bus.ts` to use `createRoutedQueueProducer('events')` when `opts.queueStrategy === undefined && isExternalQueueSelected('events')`, make `clearQueue()` throw `QueueDriverError('unsupported_operation')` when externally routed, and wire signal-safe bounded `closeQueueProviders()` flushing. Update characterization tests and add Kafka KRaft persistent-events integration tests (including wildcard subscribers, `clearQueue()`, explicit `queueStrategy` override, shutdown flush, and retry→DLT).

### Phase 3: Scheduler Execution & Target Queue Qualification *(gated on `2026-12-07-scheduler-trigger-providers.md`)*
8. **Characterize baseline scheduler trigger, CLI run, worker, and inspection routes**: Pin existing behavior in `commands/__tests__/trigger.test.ts`, `__tests__/cli.run.test.ts`, `workers/__tests__/execute-schedule.worker.test.ts`, `api/jobs/__tests__/executions-route.test.ts`, and `api/queue-jobs/__tests__/route.test.ts`; commit green on unchanged code.
9. **Qualify `'scheduler-execution'`, manual occurrence fencing, and routed target dispatch**: Un-reserve `'scheduler-execution'` (`{ deadLetter: 'guaranteed' }`) with bootstrap guard requiring an occurrence-fenced trigger provider; add `trigger_source`/`triggered_by_user_id` manual occurrence reservation and leased publication to `commands/trigger.ts` and `cli.ts` (`runCommand`); route external queues via `createRoutedQueueProducer` while preserving `createQueue` + `finally { close() }` on stock baseline in the occurrence publisher and `execute-schedule.worker.ts` (for `targetType === 'queue'`); guard `lib/nextRunSync.ts` against BullMQ reads on externally routed schedules; project `GET /api/scheduler/jobs/[id]/executions` from `scheduled_job_occurrences` for routed execution and degrade `GET /api/scheduler/queue-jobs/[jobId]` cleanly without `bullmq`. With PostgreSQL timing and an async execution baseline, verify the same history API returns BullMQ manual runs, including their results and failure details. Run the Redis-backed route regression and Redis-free PostgreSQL + Kafka KRaft scheduler integration tests.

### Phase 4: Enterprise Kafka Browser Event Transport *(gated on `2026-12-07-cross-process-event-transport-providers.md`)*
10. **Implement `@open-mercato/enterprise-event-transport-kafka`**: Build the v1 browser-lane adapter on `@open-mercato/enterprise-kafka-kit` with group-less manual partition assignment (`seekToEnd`, periodic metadata refresh, zero offset commits), readiness signaling, disconnect/503 signaling, and Enterprise metadata/docs links.
11. **Verify two-replica SSE fan-out & private lane isolation**: Run containerized Kafka KRaft + PostgreSQL integration tests with two web replicas, staff + portal SSE streams, zero consumer-group creation check, disconnect/reconnect refetch, and Documents sidecar private revocation during Kafka outage.

### Archive
12. **Archive the Delta**: On the implementing PR(s), archive the implemented requirements from `## 📝 Delta` into `.ai/specs/enterprise/capabilities/enterprise-kafka-provider.md` (and `.ai/specs/capabilities/` for any OSS capability updates if Phases 2–3 land in OSS specs).

## Final Compliance Report — 2026-12-11

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/queue/AGENTS.md`
- `packages/events/AGENTS.md`
- `packages/enterprise/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
| --- | --- | --- | --- |
| root `AGENTS.md` | Put external integration/infrastructure providers in dedicated workspace packages under `packages/`; never put commercial scope in OSS packages | Compliant | Commercial Kafka packages live under `packages/enterprise-{kafka-kit,queue-kafka,event-transport-kafka}`; OSS changes are vendor-neutral host route qualifications only |
| root `AGENTS.md` | Never expose cross-tenant data or skip tenant/organization scoping | Compliant | Preserves trusted `tenantId`/`organizationId` in `events.worker.ts` and DB-backed `resolveScheduleAccess` / `ScheduledJob` scope checks in `execute-schedule.worker.ts` and execution inspection routes |
| root `AGENTS.md` | Never commit credentials, raw tokens, or private keys | Compliant | Route settings accept env var names only (`usernameEnv`, `passwordEnv`, `caFileEnv`, etc.), enforce distinct `operatorAuth`, enforce HTTPS on non-loopback OIDC endpoints, and redact all diagnostics/fingerprints |
| `packages/enterprise/AGENTS.md` | `packages/enterprise-*` packages have `private: true`, commercial `LICENSE.md`, restricted `publishConfig`, `edition: "enterprise"`, `OM_ENABLE_ENTERPRISE_MODULES=true` fail-closed gate, and links from enterprise docs | Compliant | Explicit in Architecture § Package Boundary, API Contracts §1, and Implementation Plan Steps 1 & 10 |
| `packages/queue/AGENTS.md` | Workers idempotent; concurrency ≤ 20; DB connection budget respected; emit `recordJobExecution` metrics without tenant/job ID labels | Compliant | Host `startExternalQueueWorker` enforces `1..20`, DB connection budget, and `recordJobExecution`; forward-only retry consumer never runs handlers outside the budget |
| `packages/events/AGENTS.md` | Preserve `createModuleEvents`, single-delivery (`OM_EVENTS_SINGLE_DELIVERY`), trusted scope forwarding, and private `crossProcessBroadcast` isolation | Compliant | Phase 2 preserves single-delivery, trusted scope, and adds graceful shutdown flush; Phase 4 keeps private `crossProcessBroadcast` on PostgreSQL |
| `packages/create-app/AGENTS.md` | Mirror `apps/mercato/src/providers/` and `.env.example` via `yarn template:sync:fix` | Compliant | Included in Migration & Backward Compatibility and Phase 1 Step 5 |
| `.ai/specs/AGENTS.md` | Enterprise-only specs live in `.ai/specs/enterprise/{YYYY-MM-DD}-{slug}.md` with no `SPEC-ENT-*` prefix; never put enterprise-only scope in `.ai/specs/` | Compliant | File path and naming comply; follows `2026-11-24-enterprise-queue-providers.md` (Q1) by documenting the phased Enterprise architecture and its vendor-neutral OSS host qualification seams in one spec while delivering Phases 1–4 in separate PRs (zero commercial scope in OSS packages) |
| `BACKWARD_COMPATIBILITY.md` | Preserve FROZEN/STABLE surfaces (`@open-mercato/queue/driver` v1, Event IDs, `Queue<T>`, `EventBus`, scheduler APIs) | Compliant | All changes are additive and opt-in via explicit `QUEUE_ROUTES` / `OM_BROWSER_EVENT_TRANSPORT`; `EventBus.clearQueue()` preserves baseline behavior when unrouted and fails closed (`unsupported_operation`) only when externally routed; Phase 3 preserves `GET /api/scheduler/jobs/[id]/executions` OpenAPI DTO |
| UI / DS / Money / Encryption maps | N/A — no new UI components, monetary fields, or PII columns | N/A | Infrastructure transport spec with zero new UI surfaces or PII tables |

### Internal Consistency Check

| Check | Status | Notes |
| --- | --- | --- |
| Data models match API contracts | Pass | All Kafka headers (`x-om-attempt`, `x-om-retry-at` UTC epoch ms, `x-om-redriven-from-dlt`), topics, resource-kind-namespaced identities, and `z.strictObject` route fields are reconciled across Architecture, Data Model, and API Contracts |
| API contracts match UI/UX section | Pass | No new HTTP endpoints or UI screens; Phase 3 executions DTO preserves existing Scheduled Jobs table/history contract |
| Risks cover all write/delivery operations | Pass | Covers publish uncertainty, rebalance duplicates + epoch fencing, partition stalls/poll liveness, cross-queue topic/group aliasing, DLT/redrive deadline & malformed records, cutover split-brain, signal-safe shutdown flush, payload size cap, and SDK capability spike |
| Characterization tests defined for MODIFIED requirements | Pass | Phase 2 (Step 6) and Phase 3 (Step 8) start with explicit characterization test steps pinned to existing test files verified on `main` |
| External dependencies and phase gates explicit | Pass | Phase 1 is standalone on `main`; Phase 3 and Phase 4 explicitly gate on the two pending `2026-12-07` OSS specs |

### Non-Compliant Items
- None.

### Verdict
- **Compliant** — all `Q1`–`Q7` decisions are resolved and all codebase-grounding/design findings are addressed; ready for Phase 1 implementation.

## Changelog

### 2026-12-11
- Initial Enterprise specification covering `@open-mercato/enterprise-kafka-kit`, `@open-mercato/enterprise-queue-kafka`, persistent `events` queue qualification, `scheduler-execution` Kafka qualification paired with PostgreSQL trigger timing, and optional `@open-mercato/enterprise-event-transport-kafka` browser SSE fan-out.

### Review — 2026-12-11
- **Reviewer**: Agent (fresh-context independent subagent for scope cohesion + adversarial spec audit)
- **Scope Cohesion**: `SPLIT` — surfaced in `Q1` (`⚠ NEEDS HUMAN CONFIRMATION`) and Compliance Matrix; PR held as draft pending maintainer split decision.
- **Security**: Passed after revision — tightened strict all-loopback TLS parsing (including IPv6 `[::1]`), added HTTPS-only OIDC requirement, generalized distinct `operatorAuth` (SASL + mTLS), and defined least-privilege ACL matrix per principal.
- **Performance**: Passed after revision — replaced variable-delay retry topic with fixed-delay `retryTopic` + forward-only retry consumer, added poll-loop liveness check + cross-field retry/poll validation, restricted compression to pure-JS `none`/`gzip`, and moved Phase 4 SSE fan-out to group-less manual partition assignment (preventing coordinator leaks and Azure Event Hubs 20-group cap failures).
- **Cache**: N/A (no cache surfaces modified).
- **Commands**: Passed after revision — added manual occurrence insertion to `scheduler.jobs.trigger` for rebalance duplicate fencing and OpenAPI DTO parity on `GET /api/scheduler/jobs/[id]/executions`.
- **Risks**: Passed after revision — fixed `redrive()` malformed-record infinite-replay livelock and `deadLetterReady` `lowWatermark > 0` formula, added partition-assignment epoch revocation fencing, added `EventBus` shutdown flush + 900 KB pre-cutover audit, and reconciled every `z.strictObject` route field.
- **Verdict**: Approved for Draft PR (merge gated on `Q1`, `Q3`, `Q7`).

### Review — 2026-12-11 (spec review autofix)
- **Reviewer**: `om-auto-review-pr` (codebase-grounded specification review + autofix re-review)
- **Resolved findings**:
  - Separated topic vs consumer-group resource identities (`sourceIdentity`, `deadLetterIdentity`, `exclusiveIdentities`) and normalized broker ordering at that revision so cross-queue topic/group aliasing is caught deterministically by `driver-runtime.ts`.
  - Added Phase 2 `EventBus.clearQueue()` fail-closed `unsupported_operation` contract, `opts.queueStrategy === undefined` guard, and signal-safe bounded shutdown flushing matching `registerBroadcastCoalescerShutdownHook()`.
  - Added Phase 3 `mercato scheduler run` (`cli.ts`) manual occurrence fencing, `lib/nextRunSync.ts` BullMQ bypass guard, and `isExternalQueueSelected(...)` producer branching to preserve baseline `close()` cleanup without Redis connection leaks.
  - Replaced non-existent `packages/events/src/__tests__/bus.test.ts` with the real existing EventBus characterization test files and added `packages/scheduler/src/modules/scheduler/__tests__/cli.run.test.ts`.
  - Updated `redrive()` to prefer manual DLT partition assignment at that revision to reduce overhead inside `redriveExternalQueue`'s 10 s host deadline, and extended `partitionKey: 'tenant-id'` to inspect `payload.scope?.tenantId` (`example-todos-bulk-complete`).
  - Confirmed `Q1` (phased Enterprise spec matching `2026-11-24-enterprise-queue-providers.md`, implemented across separate PRs), `Q3` (spike-gated `@platformatic/kafka` isolated in `@open-mercato/enterprise-kafka-kit`), and `Q7` (manual `scheduled_job_occurrences` columns).
- **Verdict**: Compliant and ready for independent reviewer approval and Phase 1 implementation.

### Follow-up specification review — 2026-12-11

- Defined verified cluster identity, durable manual publication, bounded retry-head waiting, and group-coordinated redrive ownership. Added failure-injection acceptance criteria for each.

### 2026-12-12

- Preserved BullMQ execution history with PostgreSQL timing, enforced browser transport namespace and lane headers, and covered producer cleanup during failed verification and shutdown.
