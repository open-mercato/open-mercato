# RabbitMQ queue provider

RabbitMQ is an open-source broker. This Open Mercato Enterprise package implements immediate queue delivery on RabbitMQ 4.3 quorum queues. It uses confirmed persistent publishes, per-delivery acknowledgements, a bounded consumer prefetch, and at-least-once source-to-dead-letter transfer. Every retry uses `basic.reject` so the broker applies the configured delivery limit. Reconcile publish timeouts using the same job ID and keep workers idempotent. [RabbitMQ 4.3 quorum queues](https://www.rabbitmq.com/docs/4.3/quorum-queues) · [Publisher confirms](https://www.rabbitmq.com/docs/confirms)

Install the provider from the commercial distribution for your Open Mercato release. Activate Enterprise and add the lazy registration to `src/providers/queue.ts` alongside the default providers.

```typescript
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import rabbitmqMetadata from '@open-mercato/enterprise-queue-rabbitmq/package.json'

const rabbitmq = defineQueueProviderRegistration({
  packageMetadata: rabbitmqMetadata,
  load: () => import('@open-mercato/enterprise-queue-rabbitmq').then(({ queueDriver }) => queueDriver),
})
```

Set `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-rabbitmq` and select an existing qualified queue, for example `example-todos-bulk-complete`. Unlisted queues use the selected Local or BullMQ baseline. This example expects an existing TLS RabbitMQ endpoint.

```json
{
  "baseline": "local",
  "queues": {
    "example-todos-bulk-complete": {
      "broker": "amqps://rabbitmq.example.test/%2F",
      "source": "mercato-todo-work",
      "deadLetter": "mercato-todo-dead",
      "urlEnv": "QUEUE_RABBITMQ_URL",
      "consumerUrlEnv": "QUEUE_RABBITMQ_CONSUMER_URL",
      "operatorUrlEnv": "QUEUE_RABBITMQ_OPERATOR_URL",
      "caFileEnv": "QUEUE_RABBITMQ_CA_FILE",
      "deliveryLimit": 5,
      "deadLetterRetentionMs": 604800000
    }
  }
}
```

Inject the full username/password AMQP URI at the environment key referenced by `urlEnv`. The URI must match the configured broker protocol, host, effective port and virtual host. Use a separate `consumerUrlEnv` secret with read access to the source queue for workers, and inject the operator URI only in redrive commands. Use a secret store for each URI and a mounted PEM trust file for private certificate authorities. Omit `caFileEnv` to use the system trust store. Plaintext `amqp:` is accepted only on loopback for test harnesses.

See the [runbook](RUNBOOK.md) for topology, acceptance tests, and cutover.
