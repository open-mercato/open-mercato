# Kafka browser event transport qualification

Verified on December 12, 2026 with Apache Kafka KRaft `apache/kafka:3.9.1`, PostgreSQL `postgres:17-alpine` under Testcontainers, and `@platformatic/kafka 2.20.0`.

## Summary

| Check | Result |
| --- | --- |
| `@open-mercato/events` browser event transport host & SSE 503 unit tests | Passed |
| `@open-mercato/core` portal SSE 503 & disconnect recovery tests | Passed |
| `@open-mercato/ui` staff & portal EventSource initial-503 retry and reconnect tests | Passed |
| `@open-mercato/cli` `src/providers/event-transport.ts` generator & watch tests | Passed |
| `@open-mercato/enterprise-event-transport-kafka` unit tests (enterprise gate, strict TLS/loopback, namespace, close) | 4 passed |
| Real Apache Kafka KRaft + PostgreSQL two-replica integration suite (`test:containers`) | Passed |

## Real Broker Acceptance Scope (`scripts/kafka.event-transport.container.test.mjs`)

1. Two web replicas + separate worker sharing a 3-partition Kafka broadcast topic under namespace `prod`, plus a third replica on namespace `staging`, verifying one-copy fan-out per `prod` replica, zero cross-namespace leakage, and self-echo suppression via `originInstanceId`.
2. Verified **zero consumer groups created** (`admin.listGroups().size === 0`) both during steady-state fan-out and after reconnect recovery.
3. Live dynamic partition expansion (`3 -> 4` partitions) discovered via `metadataRefreshMs` without restart.
4. Broker outage (`docker pause`) transitions the host browser lane to `unavailable` (closing active staff/portal SSE streams and returning `503`) while private `crossProcessBroadcast` revocations continue delivering over real PostgreSQL `LISTEN/NOTIFY` and never reach browser listeners.
5. Broker recovery (`docker unpause`) automatically reconnects, re-seeks all partitions to `LATEST`, transitions back to `ready`, and resumes live fan-out.
6. Mismatched `expectedClusterId` fails closed on `healthcheck()` and `publish()`.
