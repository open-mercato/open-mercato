# Google Cloud Pub/Sub queue provider

Restricted Enterprise workspace for v1 Pub/Sub pull subscriptions. The package is ready for emulator preflight. Hosted qualification requires an approved non-production project, resources, and workload identities. The tested emulator does not establish IAM, production lease renewal, forwarding reliability, or shutdown behavior under production stream failures.

## Deployment

Install this package and the compatible `@open-mercato/queue` host from the approved artifact registry. Append the registration to the existing `queueProviders` array in the app's `src/providers/queue.ts`.

```ts
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import metadata from '@open-mercato/enterprise-queue-gcp-pubsub/package.json' with { type: 'json' }

const pubSub = defineQueueProviderRegistration({
  packageMetadata: metadata,
  load: () => import('@open-mercato/enterprise-queue-gcp-pubsub').then(({ queueDriver }) => queueDriver),
})
```

Regenerate, rebuild, and start the app and workers with `OM_ENABLE_ENTERPRISE_MODULES=true` and configuration of this form.

```dotenv
QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-gcp-pubsub
QUEUE_ROUTES='{"baseline":"async","queues":{"example-todos-bulk-complete":{"projectId":"your-project-id","topic":"todo-work","subscription":"todo-work-worker","deadLetterTopic":"todo-dead","deadLetterSubscription":"todo-dead-inspection","leaseExtensionMs":600000}}}'
```

Configure a separate work topic and non-filtered pull subscription per logical queue. Configure its dead-letter policy to forward to that route's dedicated dead-letter topic after approximately 5–100 deliveries, with a separate non-filtered pull subscription for inspection. Set sufficient source and DLQ retention, enable appropriate encryption and locality controls, and exclude payloads and receipt handles from logs. The driver validates the worker's subscription, topic and dead-letter configuration at startup. It accepts only immediate enqueues with an encoded envelope no larger than 9 MiB. Exactly-once delivery, ordering, push subscriptions, and complete queue counts are outside this profile.

Use Application Default Credentials through a workload identity. The producer needs permission to publish to the source topic. Workers need permission to consume and read metadata on their source subscription. The restricted redrive identity needs source publish plus consume and metadata access on the dead-letter inspection subscription. The project Pub/Sub service agent also needs publish access on the dead-letter topic and permission to acknowledge the source subscription. Configure these permissions and project topology out of band. The provider reads the configured ADC chain and does not accept credentials in the route JSON. [Permissions](https://docs.cloud.google.com/pubsub/docs/access-control) · [Dead-letter topics](https://docs.cloud.google.com/pubsub/docs/dead-letter-topics)

## Delivery and recovery

The SDK renews leases up to `leaseExtensionMs` (default 600,000 ms, allowed range 10,000–3,600,000 ms) and bounds message flow with the worker concurrency. A stream error ends the consumer so supervision can restart it. A successful handler is acknowledged. Failure, an invalid envelope, or a stopped consumer permits redelivery. Forwarding is best effort, attempts may reset, and a message can expire before forwarding. Queues requiring a guaranteed dead-letter transfer cannot use this provider. Keep workers idempotent.

Redrive checks that the forwarded message identifies the configured source subscription and contains a valid envelope for the expected logical queue. The operator command waits for acceptance on the source topic before acknowledging the DLQ delivery. A crash between acceptance and acknowledgement can produce a duplicate with the original app job ID. Malformed messages and messages forwarded from a different source remain in the inspection subscription. If an unprocessable record occupies the inspection window, move it to a separately authorized quarantine under an operator procedure before retrying. No destructive clear is supported. Use Cloud Monitoring for the broker's available signals. [Subscription properties](https://docs.cloud.google.com/pubsub/docs/subscription-properties)

For cutover, pause producers and reconcile ready, leased and dead-letter work on the previous transport. Confirm the routing fingerprint matches across the web and worker processes and confirm worker readiness before resuming. Apply the same controls in reverse for rollback.

## Verification and evidence

Run the emulator suite with Docker available.

```bash
yarn workspace @open-mercato/enterprise-queue-gcp-pubsub test:containers
```

The suite uses the official Google Cloud CLI `592.0.0-emulators` image through Testcontainers. It provisions and removes its disposable emulator. It covers one-based dispatch, retry, native best-effort forwarding, redrive with the original message, and preserving malformed or foreign-source messages. `PUBSUB_EMULATOR_HOST` is rejected when `NODE_ENV=production`.

For hosted preflight, provision dedicated sandbox topics and subscriptions as above, grant narrowly scoped ADC, and pass the sandbox route settings via `OM_QUEUE_PUBSUB_LIVE_SETTINGS` in a protected runner. Keep `PUBSUB_EMULATOR_HOST` unset. The command below uses configured resources, publishes a synthetic message, and relies on the host's retention settings to expire any unmatched message after an interrupted run. Use resources dedicated to this test. It exercises authenticated consume and retry. Also record real forwarding and service-agent IAM behavior, over-lease rejection and redelivery, redrive and malformed-message retention, disconnect and graceful shutdown, cleanup, and a routed web-to-worker app flow before marking the hosted profile qualified.

```bash
OM_QUEUE_PUBSUB_LIVE_TESTS=1 OM_ENABLE_ENTERPRISE_MODULES=true \
  yarn workspace @open-mercato/enterprise-queue-gcp-pubsub test:live
```

**Hosted status**  Passed hosted GCP qualification (Stage 1, Stage 2 8-hour MIG soak, and clean-`main` `test:live` re-verification on 2026-12-10; see [EVIDENCE.md](EVIDENCE.md)).
