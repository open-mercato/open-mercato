# Enterprise Amazon SQS Standard queue provider

An independently installable commercial driver for Amazon SQS Standard. Register the package on an Enterprise-enabled deployment and retain the configured Local or BullMQ baseline for scheduler, events, and unlisted queues.

Install `@open-mercato/enterprise-queue-sqs`, append its lazy registration to `src/providers/queue.ts`, and run `yarn generate` before rebuilding. Set `OM_ENABLE_ENTERPRISE_MODULES=true` and `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-sqs`. Set `QUEUE_ROUTES.baseline` to `local` or `async` and add the settings below for each qualified queue in `QUEUE_ROUTES.queues`.

| Route setting | Expected value |
|---|---|
| `region` | AWS region for all three queues |
| `source` | Full canonical URL for the Standard work queue |
| `deadLetter` | Full canonical URL for the native SQS dead-letter queue |
| `quarantine` | Full canonical URL for a separate malformed-message queue |
| `visibilitySeconds` | Initial and renewed visibility, 5–300 seconds, default 30 |
| `waitSeconds` | Long-poll wait, 1–20 seconds, default 10 |

Configure the source's redrive policy to target the matching dead-letter ARN. Source retention must exceed 15 minutes. Dead-letter retention must exceed source retention by at least one day because Standard SQS preserves the original enqueue timestamp. All resources must be distinct. Use AWS's default SDK credential chain with an authorized workload identity. Grant read attributes on all three queues, publish to source and quarantine, receive and delete on source and dead letter, and extend visibility on source. Provision and enable encryption, network controls and retention outside the application.

The driver accepts a 256 KiB encoded envelope and timers up to 15 minutes, rounded up to whole seconds. It renews visibility while a handler runs, deletes successful deliveries, and uses the native receive threshold for poison jobs. Malformed payloads move to quarantine before deletion. Manual redrive publishes recoverable messages before deleting their DLQ copies. Keep handlers idempotent because publication or settlement can succeed while the caller loses its response. A native queue-wide redrive requires a separately verified clean DLQ and a maintenance window.

## Qualification

Run `yarn workspace @open-mercato/enterprise-queue-sqs test:containers` after building packages. The suite starts LocalStack 4.8.1, provisions disposable queues and verifies delay, lease renewal, poison handling, quarantine, selective redrive, and shutdown.

Hosted AWS qualification passed on 2026-12-04 ([EVIDENCE.md](EVIDENCE.md)). To repeat it, use approved disposable Standard queues and a least-privilege test identity on a protected runner. Repeat receive visibility renewal, denied-access startup, dead-letter movement, native redrive of an isolated recoverable-only DLQ, quarantine isolation, and reprocessing of a healthy message. Record the region, timings and cleanup by fixture ID without logging URLs or credentials.

For the shared hosted acceptance smoke, set `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_QUEUE_LIVE_APPROVED=1`, and `OM_QUEUE_SQS_LIVE_ROUTE` to the route JSON through the protected runner. Use empty, disposable queues with names beginning `om-queue-qa-`. Then run `yarn workspace @open-mercato/enterprise-queue-sqs test:live`. The smoke records delivery, renewal, poison routing, selective redrive, and quarantine. A passing run leaves one message each in the dead-letter and quarantine queues, and the next run refuses non-empty queues, so purge both queues before running it again. On failure the smoke reports the failed stage and, when recognized, the broker error name. The environment owner should remove the disposable queues after recording the result. The broader qualification checks above still apply.
