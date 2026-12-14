# Apache Kafka queue operations

## Provision

1. Record the broker-reported Kafka Metadata `cluster_id` and pin it in each route's `expectedClusterId`. Initialization, worker startup, operator redrive, and reconnect metadata refreshes fail closed on any missing or mismatched `cluster_id`.
2. Pre-provision distinct topics per logical Open Mercato queue (do not rely on broker `auto.create.topics.enable`):
   - **Work topic (`topic`)**: replication factor `>= 3`, `min.insync.replicas >= 2`, retention exceeding maximum outage + worker drain window (recommended `>= 72h`).
   - **Optional retry topic (`retryTopic`)**: fixed-delay non-blocking retry topic with retention `>= 24h` (must exceed `retryDelayMs` + outage window).
   - **Dead-Letter Topic (`deadLetterTopic`)**: retention `>= deadLetterRetentionMs` (default 7 days, configurable 1 minute to 30 days).
3. Provision least-privilege Kafka ACL principals:
   - **Web Producer (`auth`)**: `DESCRIBE` + `WRITE` on `topic` (+ `IDEMPOTENT_WRITE` on Cluster when enforced).
   - **Worker Consumer (`consumerAuth ?? auth`)**: `DESCRIBE` + `READ` on `topic` & `retryTopic`; `WRITE` on `retryTopic` & `deadLetterTopic`, plus `WRITE` on `topic` when retry forwarding is enabled; `READ` + `DESCRIBE` on `consumerGroup` & `retryConsumerGroup`; add `DESCRIBE_CONFIGS` on `deadLetterTopic` when `verifyBrokerConfig: true` and `IDEMPOTENT_WRITE` on Cluster when enforced.
   - **Redrive Operator (`operatorAuth`, distinct principal)**: `READ` on `deadLetterTopic`, `WRITE` on `topic`, `READ` + `DESCRIBE` on `redriveConsumerGroup`; add `IDEMPOTENT_WRITE` on Cluster when enforced.

## Cut over

1. Audit maximum serialized envelope sizes across target workloads (especially persistent `events`) against Kafka's `900_000`-byte default `maxPayloadBytes` and broker `message.max.bytes`.
2. For `scheduler-execution`, enable `OM_SCHEDULER_TRIGGER_PROVIDER=open-mercato/postgres` and run the PostgreSQL scheduler controller (`mercato scheduler start` or `AUTO_SPAWN_SCHEDULER=true`); pairing external `scheduler-execution` with BullMQ repeatables fails closed at bootstrap.
3. Pause producers for the target queue, drain ready/delayed/active jobs on the previous baseline, and reconcile failed jobs.
4. Deploy matching `QUEUE_STRATEGY`, `QUEUE_ROUTES`, `OM_ENABLE_ENTERPRISE_MODULES=true`, and `src/providers/queue.ts` across web, worker, scheduler, and CLI processes. Verify `describeQueueRouting()` fingerprints match via `assertQueueCutoverReady()`.
5. Confirm workers report ready and monitor `ready`, `retryReady`, `deadLetterReady`, and `consumers` via `mercato queue status <name>`.
6. To roll back, pause producers, drain Kafka lag (`ready` + `retryReady`) to zero, reconcile DLT, switch `QUEUE_ROUTES` / `QUEUE_STRATEGY` back to the baseline, verify fingerprints, and resume producers.

## Respond to incidents

- **Uncertain publish (`publish_uncertain`)**: A produce timed out or disconnected before broker ack; reconcile with the Mercato `jobId` and rely on idempotent handlers.
- **Poison records**: Malformed envelopes and records exceeding `deliveryLimit` publish to `deadLetterTopic` (`acks: -1`) before source offset advancement.
- **Operator redrive**: Pause or fix the failing handler, inject distinct `operatorAuth` credentials, and run bounded `redrive()`. By default (`redriveSkipMalformed: false`), encountering a malformed DLT record logs redacted coordinates (`topic`, `partition`, `offset`) and halts that partition before publishing any subsequent record. Set `redriveSkipMalformed: true` only after inspecting and deciding to advance past the malformed offset.
- **Delayed jobs**: `maxDelayMs` is `0` in v1; enqueues with `delayMs > 0` fail closed with `unsupported_delay`.

## Re-run qualification

Requires Docker with a local port mapper reachable at `127.0.0.1`. Run from the repository root after `yarn install --immutable`:

```bash
yarn workspace @open-mercato/enterprise-kafka-kit build
yarn workspace @open-mercato/enterprise-kafka-kit typecheck
yarn workspace @open-mercato/enterprise-kafka-kit test
yarn workspace @open-mercato/enterprise-queue-kafka build
yarn workspace @open-mercato/enterprise-queue-kafka typecheck
yarn workspace @open-mercato/enterprise-queue-kafka test
yarn workspace @open-mercato/enterprise-queue-kafka test:containers
```
