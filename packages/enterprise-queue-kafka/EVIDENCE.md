# Kafka provider qualification

Verified on December 11, 2026 with Apache Kafka KRaft `apache/kafka:3.9.1` under Testcontainers and `@platformatic/kafka 2.20.0`.

## Summary

| Check | Result |
| --- | --- |
| `@open-mercato/enterprise-kafka-kit` unit tests (auth, TLS, loopback, least-privilege selection, OIDC/MSK-IAM, cluster guard, redaction) | 17 passed |
| `@open-mercato/enterprise-queue-kafka` unit tests (route schema, aliasing, keying, headers, monotonic watermark) | 9 passed |
| Real Apache Kafka KRaft Testcontainer suite (`test:containers`, including `verifyQueueDriverConformance`, ACL matrix, Phase 2 persistent `events`, and Phase 3 Redis-free PostgreSQL + Kafka scheduler) | All 4 suites passed |
| Type check and compiled package build | Passed |
| Client-bundle boundary check (`yarn check:client-boundaries`) | Passed |
| Packed standalone tarball import & manifest verification | Passed |

## Step 2 SDK Capability Spike (`@platformatic/kafka 2.20.0`)

| Capability | Result | Details |
| --- | --- | --- |
| Metadata `cluster_id` & bootstrap alias parity | Passed | `admin.metadata({ topics: [], forceUpdate: true }).id` returned identical broker `cluster_id` across `127.0.0.1` and `localhost` bootstrap aliases |
| Idempotent `acks: -1` + pure-JS `gzip` produce | Passed | `Producer({ idempotent: true, acks: ProduceAcks.ALL, compression: CompressionAlgorithms.GZIP })` confirmed offsets with `producerId: 0n` |
| Pause/resume heartbeat liveness | Passed | Heartbeats continued firing (`consumer:heartbeat:end`: `0 -> 2`) while `MessagesStream` was paused |
| Rebalance & generation fencing | Passed | Second consumer join triggered `consumer:group:rebalance`, incremented `generationId` (`1 -> 2`), and transferred partition ownership cleanly |
| Custom `OAUTHBEARER` token callback | Passed | `protocol/sasl/oauth-bearer.js` supports async `token: () => Promise<string>`, `oauthBearerExtensions`, and re-authentication timers |
| Admin lag & config inspection APIs | Passed | `listOffsets` (earliest/latest), `listConsumerGroupOffsets`, `describeGroups`, and `describeConfigs` (`retention.ms`) all succeeded |
| Broker-coordinated DLT redrive within 10 s deadline | Passed | Completed group join, consume, `acks: -1` republish, commit, and close in `24 ms` (well below `10_000 ms` host deadline) |
| Group-less manual partition fetch (Phase 4 check) | Passed | Direct `metadata()` + `listOffsets(LATEST)` + `fetch()` delivered records with zero consumer groups created |

## Real Broker Acceptance Scope (`scripts/kafka.container.test.mjs`)

1. `verifyQueueDriverConformance` (`@open-mercato/queue/testing`) both with `retryTopic` and with bounded in-process retry.
2. Mismatched `expectedClusterId` fail-closed rejection on `createDriver` and deterministic identity parity across bootstrap aliases.
3. `partitionKey: 'tenant-id'` extraction (`payload.scope.tenantId`), `verifyBrokerConfig` DLT `retention.ms` enforcement, `delayMs > 0` / oversize payload rejection, and `status()` `deadLetterReady` calculation when `lowWatermark > 0` after log truncation.
4. Fixed-delay `retryTopic` forward-only bounded wait (`<= retryDelayMs`) under skewed/inverted/far-future timestamps plus quarantine of invalid `x-om-retry-at` records.
5. Poison and malformed work transferred to DLT without stalling healthy jobs; fail-closed missing `operatorAuth` rejection; default `redriveSkipMalformed: false` stop-before-publish vs explicit `redriveSkipMalformed: true` selective redrive within the 10 s host deadline.
6. Concurrent `redrive()` calls against a multi-partition DLT verifying exclusive partition ownership and zero message loss.
7. Contiguous per-partition watermark under `maxInFlightPerPartition > 1` with uncommitted head redelivery after drain close timeout.
8. Consumer-group rebalance partition-epoch fencing suppressing stale retry/DLT produces and stale offset commits.
9. End-to-end `@open-mercato/queue/driver-runtime` integration (`initializeQueueProviders`, `describeQueueRouting`, `createExternalQueueProducer`, `startExternalQueueWorker`, `getExternalQueueStatus`, `redriveExternalQueue`) for `example-todos-bulk-complete`.
10. Phase 2 persistent `events` qualification (`scripts/kafka.events.container.test.mjs`): single-delivery (`OM_EVENTS_SINGLE_DELIVERY=true`), wildcard `*` subscriber execution with trusted tenant/organization scope, retry-topic → DLT handoff for failing subscribers, fail-closed `clearQueue()` (`unsupported_operation`), explicit `queueStrategy: 'local'` bypass, and graceful shutdown producer flush.
11. Phase 3 Redis-free scheduler qualification (`scripts/kafka.scheduler.container.test.mjs`): real PostgreSQL 17 + Kafka 3.9.1 KRaft migration `up`/`down`/`up`, recurring occurrence reservation + manual occurrence reservation (`trigger_source = 'manual'`, `triggered_by_user_id`), Kafka publication + atomic duplicate fencing across rebalance replays, routed target queue execution without Redis/BullMQ, and `GET /api/scheduler/jobs/[id]/executions` DTO parity.

Re-run the [qualification commands](RUNBOOK.md#re-run-qualification). Hosted cloud clusters (Confluent Cloud, Amazon MSK, Azure Event Hubs) require separate live acceptance before certifying cloud-specific auth modes.
