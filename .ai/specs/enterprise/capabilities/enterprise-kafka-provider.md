# Capability: enterprise-kafka-provider

Enables Enterprise Open Mercato deployments to run qualified background queues, durable persistent `events`, Redis-free `scheduler-execution` (paired with `@open-mercato/scheduler-trigger-postgres`), and optional live staff/portal SSE fan-out on Apache Kafka with fixed-delay retry topics, guaranteed Dead-Letter Topics, verified cluster identity, group-less browser broadcast consumption, and fail-closed operator redrive.

## Requirement: Enterprise Kafka queue driver package
Open Mercato Enterprise SHALL provide `@open-mercato/enterprise-queue-kafka` implementing `@open-mercato/queue/driver` v1 (`contractVersion: 1`, `edition: "enterprise"`), registerable in `src/providers/queue.ts` and selectable via `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka`, failing closed when `OM_ENABLE_ENTERPRISE_MODULES` is not `true`.

### Scenario: Qualified job queue processes through Kafka
- WHEN an Enterprise-activated deployment registers `@open-mercato/enterprise-queue-kafka` in `src/providers/queue.ts`, configures `example-todos-bulk-complete` in `QUEUE_ROUTES`, and starts the web app and `mercato queue worker example-todos-bulk-complete`
- THEN enqueued jobs are published with `acks: -1` to the configured Kafka work topic, delivered to the worker with a 1-based attempt number, acknowledged by committing the consumer offset after handler success, and emit `om.queue.*` execution metrics without tenant or job ID labels

### Scenario: Enterprise gate blocks unactivated selection
- WHEN `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka` is set while `OM_ENABLE_ENTERPRISE_MODULES` is unset or `false`
- THEN bootstrap fails closed with `QueueDriverError('enterprise_required')` before evaluating the driver module or opening broker sockets

### Scenario: Poison job moves to DLT without stalling healthy work
- WHEN a job on a Kafka-routed queue with `retryTopic` configured fails repeatedly until `deliveryLimit` is exhausted (or arrives with a malformed envelope / oversize payload)
- THEN transient retries route through `retryTopic` with a bounded wait at the partition head and forward back to `topic` preserving `x-om-attempt`, terminal poison records publish to `deadLetterTopic` (`acks: -1`) before advancing the source partition offset, and healthy records on the same partition continue processing

### Scenario: Operator redrives recoverable DLT jobs without infinite replay
- WHEN an authorized operator runs bounded `redrive()` using distinct `operatorAuth` credentials on a Kafka-routed queue
- THEN recoverable envelopes are republished to `topic` (`acks: -1`) preserving the original Mercato `jobId` with `x-om-attempt: "1"` and `x-om-redriven-from-dlt: "true"` and their `redriveConsumerGroup` offset commits immediately after produce; encountering a malformed record logs its coordinates and stops that partition before publishing any subsequent record unless `redriveSkipMalformed: true` is explicitly enabled

### Scenario: Unsupported delayed enqueue fails closed
- WHEN a producer attempts to enqueue a job with `delayMs > 0` on a Kafka route (or configures a queue whose qualification requires `delayMs > 0`)
- THEN startup rejects incompatible route requirements with `incompatible_route` and runtime enqueues reject `delayMs > 0` with `unsupported_delay` before publishing

## Requirement: Persistent events queue routing
The queue runtime and `@open-mercato/events` SHALL allow the logical queue `'events'` to be explicitly routed via `QUEUE_ROUTES` to any qualified npm queue driver providing `deadLetter: 'guaranteed'` when `opts.queueStrategy` is omitted, fail closed with `QueueDriverError('unsupported_operation')` on `EventBus.clearQueue()` while externally routed, flush and close the routed producer on graceful shutdown without swallowing CLI termination signals, and preserve stock `local` / `async` baseline behavior whenever `'events'` is omitted from `QUEUE_ROUTES` or `opts.queueStrategy` is explicitly supplied.

### Scenario: Persistent event routed to Kafka preserves single-delivery and trusted scope
- WHEN `'events'` is configured in `QUEUE_ROUTES` under `@open-mercato/enterprise-queue-kafka`, `createEventBus` omits `opts.queueStrategy`, and a module emits a declared event with `{ persistent: true, tenantId, organizationId }`
- THEN `EventBus` publishes the job through `createRoutedQueueProducer('events')` onto Kafka, skips inline persistent subscribers under `OM_EVENTS_SINGLE_DELIVERY=true`, rejects `bus.clearQueue()` with `QueueDriverError('unsupported_operation')`, and `events.worker.ts` dispatches all matching persistent subscribers (including wildcard `*`) with the trusted `tenantId`/`organizationId` scope

### Scenario: Unrouted events queue or explicit bus strategy preserves legacy baseline
- WHEN `QUEUE_ROUTES` omits `'events'`, `QUEUE_STRATEGY` is `local` or `async`, or `createEventBus` is called with an explicit `opts.queueStrategy`
- THEN `EventBus` uses the configured stock baseline (`local` or `async`) with existing shared-producer memoization, `clearQueue()`, and `events.worker.ts` behavior unchanged

## Requirement: Scheduler execution and target queue routing
The queue runtime and `@open-mercato/scheduler` SHALL allow `'scheduler-execution'` to be explicitly routed via `QUEUE_ROUTES` to a qualified npm queue driver providing `deadLetter: 'guaranteed'` when paired with an occurrence-fenced trigger provider (`@open-mercato/scheduler-trigger-postgres` declaring `executionTransport: 'routed-queue'`), persist manual trigger occurrences (`trigger_source = 'manual'`, `triggered_by_user_id`) in `scheduled_job_occurrences` from both `commands/trigger.ts` (`POST /api/scheduler/trigger`) and `cli.ts` (`mercato scheduler run`), dispatch external routes via `createRoutedQueueProducer` while preserving `createQueue` + `finally { close() }` for unrouted baseline queues in `execute-schedule.worker.ts`, skip BullMQ reads in `lib/nextRunSync.ts` when `'scheduler-execution'` is externally routed, and serve `GET /api/scheduler/jobs/[id]/executions` from `scheduled_job_occurrences` (and degrade `GET /api/scheduler/queue-jobs/[jobId]` cleanly with `400`, `available: false`) without importing `bullmq` when `'scheduler-execution'` is externally routed.

### Scenario: Redis-free scheduled and manual runs execute over Kafka with duplicate fencing
- WHEN a deployment pairs `@open-mercato/scheduler-trigger-postgres` with `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka` routing `'scheduler-execution'` (and an opted-in target queue) to Kafka
- THEN recurring occurrences reserved in PostgreSQL and manual triggers from `POST /api/scheduler/trigger` or `mercato scheduler run` enqueue onto Kafka through the leased publication loop, `execute-schedule.worker.ts` atomically claims the occurrence to fence rebalance duplicates, revalidates scope/RBAC/revision, skips BullMQ `nextRunSync`, and dispatches commands or routed target queues with zero Redis dependency

### Scenario: Scheduler inspection routes preserve access control and OpenAPI DTO without Redis
- WHEN `GET /api/scheduler/jobs/[id]/executions` or `GET /api/scheduler/queue-jobs/[jobId]` is called while `'scheduler-execution'` is routed to Kafka
- THEN both endpoints enforce existing `resolveScheduleAccess` isolation, never connect to Redis/BullMQ, `executions` projects `scheduled_job_occurrences` into the existing OpenAPI item shape, and `queue-jobs/[jobId]` returns `{ error, available: false }` (`400`)

## Requirement: Kafka browser event-transport adapter
Open Mercato Enterprise SHALL provide `@open-mercato/enterprise-event-transport-kafka` implementing `@open-mercato/events/transport` v1 (`contractVersion: 1`, `edition: "enterprise"`) for `OM_BROWSER_EVENT_TRANSPORT` using a deployment-scoped broadcast topic and group-less manual partition assignment (`metadata()` + `listOffsets(LATEST)` + direct `fetch()`, zero consumer groups created, zero offset commits), while keeping private coordination (`crossProcessBroadcast`) on PostgreSQL.

### Scenario: Two web replicas receive live staff and portal broadcasts via Kafka
- WHEN a worker emits a declared `clientBroadcast: true` or `portalBroadcast: true` event in a deployment with `OM_BROWSER_EVENT_TRANSPORT` selecting `@open-mercato/enterprise-event-transport-kafka`
- THEN each running web replica consumes one copy from its manual partition assignment, suppresses its own echo via `originInstanceId`, isolates namespaces strictly, and delivers the event only to authorized SSE connections matching tenant/organization/recipient audience rules

### Scenario: Kafka outage closes browser SSE streams without disrupting private coordination
- WHEN the Kafka broadcast consumer loses cluster connectivity while a private document coordination event (`crossProcessBroadcast: true`) is emitted
- THEN affected staff and portal SSE streams close and return `503` until Kafka subscription readiness returns, while the private event continues to reach the Documents sidecar over PostgreSQL

Source: .ai/specs/enterprise/2026-12-11-enterprise-kafka-provider.md
