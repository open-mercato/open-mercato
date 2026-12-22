# RabbitMQ queue operations

## Provision

Use RabbitMQ 4.3 with the `stream_queue` feature flag. Create a dedicated virtual host with a named, distinct source and dead-letter queue per Open Mercato logical queue. The adapter declares both durable quorum queues and checks argument compatibility at first use. It uses the default exchange with the dead-letter queue name as the routing key. Grant both runtime identities access to declare their two queues. Give the producer write access to the source and the consumer read access to the source. Grant an independent operator credential permission to read the dead-letter queue, publish to the paired source, and redeclare the same topology. Use distinct credentials and queue names per deployment.

Set a delivery limit from 1 to 20, retention for the dead-letter queue from one minute to 30 days, and an encoded envelope size between 1 byte and 1 MiB. The default delivery limit is 5, dead-letter retention is 7 days, and payload limit is 1 MiB. The source uses reject-publish overflow so retained dead-letter messages continue to count toward source capacity until the transfer is confirmed. Configure storage capacity and alarms for message count, disk pressure, unavailable queue leaders, and dead-letter backlog. Keep broker policies consistent with the declared arguments, including retention and the overflow mode. Review RabbitMQ's documented resource and retention limits before routing workloads. [RabbitMQ quorum queue limits and dead lettering](https://www.rabbitmq.com/docs/4.3/quorum-queues)

## Cut over

1. Pause producers, including recovery producers, and drain or reconcile ready, unacknowledged, delayed, and dead-letter work in the old transport.
2. Set the same registration, `QUEUE_STRATEGY` and `QUEUE_ROUTES` in the web app, worker and deployment command environments. Regenerate and rebuild if the registration changed.
3. Start the new processes and compare redacted route fingerprints. Confirm consumers are ready and the event/scheduler baseline remains available. Resume the producers only after both checks pass.
4. On rollback, repeat this procedure in reverse. Jobs remain on their prior backend until consumed or reconciled.

## Respond to incidents

- A confirmed publish permits the producer to continue. A lost acknowledgement or timeout is an uncertain publication. Reconcile using the job ID and retry idempotently.
- A disconnection stops the consumer and leaves unfinished work eligible for redelivery. Use the existing worker supervisor with bounded retries.
- Use the queue status command to read available counts for ready messages, dead-letter ready messages, and consumers. RabbitMQ reports broker counts when each query runs.
- Pause or isolate the failing workload before redrive. Supply the operator URI using the configured secret reference. Redrive preserves the envelope and acknowledges the dead-letter delivery only after the source confirms acceptance. Malformed and out-of-route envelopes stay in the dead-letter queue for restricted inspection until the configured dead-letter retention expires. Manual redrive can create duplicates after connection loss.
- Use immediate enqueues. Put delayed jobs on a transport that covers the required timing.

## Re-run qualification

Use Docker and OpenSSL with a port mapper reachable at `127.0.0.1`. Run from the monorepo after `yarn install --immutable`.

```bash
export DOCKER_HOST=$(docker context inspect --format '{{ .Endpoints.docker.Host }}')
yarn workspace @open-mercato/enterprise-queue-rabbitmq typecheck
yarn workspace @open-mercato/enterprise-queue-rabbitmq build
yarn workspace @open-mercato/enterprise-queue-rabbitmq test:containers
```

Testcontainers runs RabbitMQ `4.3.8-management` with a disposable virtual host and generates short-lived TLS material. The suite covers mandatory returns, confirmed publication, consumer loss, poison handling, ready work, selective redrive and input limits. It closes clients and removes the container, volumes, and temporary certificate files.

For the mixed RabbitMQ and Local CLI test, build the workspace packages and run `node scripts/qa/queue-rabbitmq-mixed.mjs` from the repository root. See the [provider QA guide](../../scripts/qa/queue-providers.md#verify-mixed-rabbitmq-and-local-routing-through-the-cli).
