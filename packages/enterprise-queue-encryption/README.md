# Tenant queue protection

Commercial evaluation build for [#14382](https://github.com/open-mercato/open-mercato/issues/14382). See the [license](LICENSE.md) and [Enterprise terms](../enterprise/TERMS.md). Production rollout remains blocked on broker, key lifecycle, migration and fleet qualification.

## Installation and migration

Install the restricted Enterprise distribution including `@open-mercato/enterprise-queue-encryption` in the application and every CLI, worker and scheduler image. The Enterprise package depends on it. The OSS queue package has no commercial npm dependency. With `OM_ENABLE_ENTERPRISE_MODULES=true` and tenant encryption enabled, new processes select write mode by default. Production requires commercial rights attestation. Missing or incompatible protection fails admission. Verify package resolution from the runtime working directory.

1. Inventory all routes including baseline, delayed work, failed stores, DLQs and old consumers. Retain prior queue keys and tenant DEKs. Stop old workers before the first protected write.
2. Stage `OM_ENTERPRISE_QUEUE_ENCRYPTION_MODE=compatibility` on all processes. This temporarily uses previous writes and reads both formats. Keep OSS shared-key settings for old encrypted jobs. Drain legacy work and verify the upgraded readers with disposable scopes.
3. Switch every replica to `write` together. New tenant jobs require a pre-existing DEK. Unclassified jobs fail. Only explicit maintenance declarations may use the separate system key. The stored record exposes ownership, routing, length and operational metadata. Keep identifiers and labels free of business data.
4. An explicit `off` opts out of protected writes while retaining the installed reader. Never remove the reader, disable KMS access or retire historical keys while protected jobs, snapshots or backups may need them. Roll back via compatible readers and drain first.

The existing cache service still owns persistent cache sealing. Check `CACHE_PERSISTENCE_ENCRYPTION_MODE=write` explicitly across processes. The application bootstrap defaults this setting only when unset on an enabled Enterprise deployment. Process memory and metadata are outside this guarantee.

## Provider evidence

| Route | Tested boundary | Planned rotation |
| --- | --- | --- |
| Local | Disk, producer and worker, fenced inventory and scoped discard | Single authoritative Local root only |
| BullMQ | Synthetic Redis, producer and worker | Refused because retained and retry inventory is unqualified |
| RabbitMQ, SQS, Azure Queue Storage, Google Pub/Sub, Kafka | Local RabbitMQ 4.3 and Kafka 3.9.1, Moto SQS, Azurite and Pub/Sub emulators | Refused because scoped purge and replay coverage are unproven |
| Other npm drivers | Protected writer rejects unknown provider | Refused |

The host retains v1 routing and exposes an opaque protected payload to external drivers. Test real redelivery ceilings, dead-letter custody, delays, replay, throughput, key outage recovery and size overhead before enabling any external deployment. A broker acknowledgment cannot prove an empty replay store.

See the [rotation procedure](../../apps/docs/docs/user-guide/key-rotation-protection.mdx) and [QA evidence](../../.ai/qa/2026-12-26-tenant-queue-encryption/README.md).
