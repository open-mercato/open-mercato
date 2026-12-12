# Apache Kafka queue provider

This Open Mercato Enterprise package implements `@open-mercato/queue/driver` v1 (`contractVersion: 1`, `edition: "enterprise"`) on Apache Kafka (self-hosted KRaft 3.x/4.x, Confluent Cloud, Amazon MSK, Redpanda, and Azure Event Hubs clusters that expose Kafka Metadata `cluster_id` and satisfy the qualification suite).

It provides idempotent `acks: -1` publishing with pure-JS `none`/`gzip` compression, verified broker `expectedClusterId` pinning, per-partition contiguous offset watermarks, partition-assignment epoch revocation fencing, optional fixed-delay forward-only retry topics, guaranteed Dead-Letter Topics (DLTs), consumer lag telemetry, and broker-coordinated fail-closed operator redrive.

Install the provider from the commercial distribution for your Open Mercato release, set `OM_ENABLE_ENTERPRISE_MODULES=true`, and add the lazy registration to `src/providers/queue.ts` alongside the default providers:

```typescript
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import kafkaMetadata from '@open-mercato/enterprise-queue-kafka/package.json' with { type: 'json' }

const kafka = defineQueueProviderRegistration({
  packageMetadata: kafkaMetadata,
  load: () => import('@open-mercato/enterprise-queue-kafka').then(({ queueDriver }) => queueDriver),
})
```

Select the provider with `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka` and configure qualified routes in `QUEUE_ROUTES`:

```json
{
  "baseline": "async",
  "queues": {
    "example-todos-bulk-complete": {
      "brokers": ["kafka-1.internal:9093"],
      "expectedClusterId": "REPLACE_WITH_BROKER_CLUSTER_ID",
      "tls": true,
      "auth": {
        "sasl": {
          "mechanism": "scram-sha-512",
          "usernameEnv": "KAFKA_PRODUCER_USER",
          "passwordEnv": "KAFKA_PRODUCER_PASS"
        }
      },
      "consumerAuth": {
        "sasl": {
          "mechanism": "scram-sha-512",
          "usernameEnv": "KAFKA_WORKER_USER",
          "passwordEnv": "KAFKA_WORKER_PASS"
        }
      },
      "operatorAuth": {
        "sasl": {
          "mechanism": "scram-sha-512",
          "usernameEnv": "KAFKA_OPERATOR_USER",
          "passwordEnv": "KAFKA_OPERATOR_PASS"
        }
      },
      "topic": "om.prod.todos.work",
      "retryTopic": "om.prod.todos.retry",
      "deadLetterTopic": "om.prod.todos.dlt",
      "consumerGroup": "om.prod.todos.workers",
      "retryDelayMs": 5000
    }
  }
}
```

TLS defaults to `true`; `tls: false` is accepted only when every broker in `brokers` is strict loopback (`localhost`, `127.0.0.1`, or `[::1]`). Supply distinct credential environment variable references for `operatorAuth` before running DLT redrive.

### Supported Built-in Queues (Phases 2–3)

- **Persistent events (`events`)**: Opt `'events'` into `QUEUE_ROUTES.queues` to route persistent module events (`persistent: true`) onto Kafka while preserving `OM_EVENTS_SINGLE_DELIVERY`, wildcard subscribers, trusted scope forwarding, and graceful shutdown producer flushing (`bus.clearQueue()` fails closed with `unsupported_operation` while externally routed).
- **Redis-free scheduler execution (`scheduler-execution`)**: Pair `OM_SCHEDULER_TRIGGER_PROVIDER=open-mercato/postgres` (`@open-mercato/scheduler-provider-postgres`) with `'scheduler-execution'` (and any opted-in target queues) in `QUEUE_ROUTES.queues` so both recurring and manual HTTP/CLI triggers reserve occurrences in PostgreSQL, publish onto Kafka, fence duplicates atomically, and serve `GET /api/scheduler/jobs/[id]/executions` without Redis or BullMQ.
- **Live browser SSE fan-out**: Pair with [`@open-mercato/enterprise-event-transport-kafka`](../enterprise-event-transport-kafka/README.md) (`OM_BROWSER_EVENT_TRANSPORT`) to fan out `clientBroadcast` and `portalBroadcast` events across web replicas without consumer groups while keeping private coordination on PostgreSQL.

See the [runbook](RUNBOOK.md) for provisioning, ACL matrix, cutover, incident response, and qualification commands.
