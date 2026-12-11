# Enterprise Azure Queue Storage provider

An independently installable commercial driver for Azure Queue Storage. Register the package on an Enterprise-enabled deployment. Keep scheduler, events, and unlisted workloads on the configured Local or BullMQ baseline.

Install `@open-mercato/enterprise-queue-azure-storage`, append its lazy registration to `src/providers/queue.ts`, and run `yarn generate` before rebuilding. Set `OM_ENABLE_ENTERPRISE_MODULES=true` and `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-azure-storage`. Set `QUEUE_ROUTES.baseline` to `local` or `async` and add the settings below for each qualified queue in `QUEUE_ROUTES.queues`.

| Route setting | Expected value |
|---|---|
| `endpoint` | Azure storage queue service HTTPS URL |
| `source` | Work queue name |
| `deadLetter` | Dedicated poison queue name |
| `quarantine` | Dedicated malformed-message queue name |
| `visibilitySeconds` | Initial and renewed visibility, 5–300 seconds, default 30 |
| `maxAttempts` | Poison threshold, 1–100, default 5 |
| `ttlSeconds` | Message retention, one to seven days, default four days |

Provision all three queues. Assign queue data access using Entra workload identity and the Azure SDK's default credential chain. The driver uses the latest pop receipt returned by visibility updates. It sends a poison or malformed message to its destination before deleting the source. This transfer can produce duplicates if the send succeeds and the delete fails. It is subject to source retention, so routes requiring guaranteed dead-letter transfer are rejected.

Payloads are Base64-encoded for XML transport. The raw message envelope limit is 48 KiB to stay within the encoded 64 KiB limit. Delay rounds up to whole seconds and stays below message TTL. Queue depth is approximate. Redrive validates the envelope and confirms republication before removing the poison copy.

## Qualification

Run `yarn workspace @open-mercato/enterprise-queue-azure-storage test:containers` after building packages. This starts Azurite 3.35.0, creates isolated fixture queues and verifies delay, visibility and pop receipt renewal, poison handling, quarantine, redrive, and shutdown.

Hosted Azure qualification is pending. Use approved disposable queues and an authorized workload identity on a protected runner. Repeat send/renew/delete, an expired pop-receipt race, denied identity startup, poison-transfer failure with the source retained, and successful redrive. Record the exercised mode and sanitized timings, then remove the fixture queues.

For the shared hosted acceptance smoke, set `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_QUEUE_LIVE_APPROVED=1`, and `OM_QUEUE_AZURE_LIVE_ROUTE` to the route JSON through the protected runner. Use empty, disposable queues with names beginning `om-queue-qa-`. Then run `yarn workspace @open-mercato/enterprise-queue-azure-storage test:live`. The smoke records delivery, renewal, poison routing, selective redrive, and quarantine. The environment owner should remove the disposable queues after recording the result. The broader qualification checks above still apply.
