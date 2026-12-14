# Capability: enterprise-kafka-provider

Enables Enterprise Open Mercato deployments to run qualified background queues on Apache Kafka with fixed-delay retry topics, guaranteed Dead-Letter Topics, verified cluster identity, and fail-closed operator redrive.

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

Source: .ai/specs/enterprise/2026-12-11-enterprise-kafka-provider.md
