# App Infrastructure Providers

Keep process-wide infrastructure registrations together in `src/providers/`. The Open Mercato monorepo uses `apps/mercato/src/providers/`. Standalone apps use `src/providers/` relative to their own `package.json`.

| Family | App registration | Shipped source |
|---|---|---|
| Cache | `src/providers/cache.ts` exports `cacheProviders`. Select an npm provider with `CACHE_PROVIDER`. | [Cache registry](../../src/providers/cache.ts) |
| Queue | `src/providers/queue.ts` exports `queueProviders`. Select Local, BullMQ, or an installed queue driver with `QUEUE_STRATEGY`. | [Default queue provider settings](../../src/providers/queue.example.ts) |
| KMS | `src/providers/kms.ts` exports `kmsDrivers` with the default Vault registration. Select a driver with `OM_KMS_DRIVER`; unset keeps the legacy Vault/derived-key selection. | [KMS registry](../../src/providers/kms.ts) |
| Full-text search | `src/providers/fulltext.ts` exports `fulltextProviders` with the stock Meilisearch package (`open-mercato/meilisearch`, `@open-mercato/fulltext-meilisearch`). Select a provider with `FULLTEXT_DRIVER`; unset with `MEILISEARCH_HOST` activates stock Meilisearch. | [Full-text search registry](../../src/providers/fulltext.ts) |
| Search tokens | `src/providers/search-token.ts` exports `searchTokenProviders` with the stock PostgreSQL provider (`open-mercato/postgres`, `@open-mercato/search-token-provider-postgres`). No runtime selector env var is exposed in contract version 1. | [Search token registry](../../src/providers/search-token.ts) |
| Vector storage | `src/providers/vector.ts` exports `vectorProviders` with PostgreSQL pgvector (`open-mercato/pgvector`, `@open-mercato/vector-store-pgvector`) and Qdrant (`open-mercato/qdrant`, `@open-mercato/vector-store-qdrant`). Select a provider with `VECTOR_STORE_PROVIDER`; unset defaults to `open-mercato/pgvector`. | [Vector store registry](../../src/providers/vector.ts) |
| Scheduler triggers | `src/providers/scheduler.ts` exports `schedulerProviders` with the local (`@open-mercato/scheduler-provider-local`), BullMQ (`@open-mercato/scheduler-provider-bullmq`), and PostgreSQL (`@open-mercato/scheduler-provider-postgres`) packages. Select a provider with `OM_SCHEDULER_TRIGGER_PROVIDER`. | [Scheduler trigger registry](../../src/providers/scheduler.ts) |
| Storage | `src/providers/storage.ts` exports `storageProviders` (default `@open-mercato/storage-provider-local`; opt-in MIT OSS `@open-mercato/storage-s3`; Enterprise `@open-mercato/enterprise-storage-{cloudflare-r2,gcs,azure-blob}`) and optional `retiredStorageProviderKeys`. Select default provider with `OM_DEFAULT_STORAGE_PROVIDER` or per attachment partition. | [Storage registry](../../src/providers/storage.ts) |
| Browser event transport | `src/providers/event-transport.ts` exports `eventTransportProviders` with the default PostgreSQL package (`@open-mercato/event-transport-provider-postgres`, `open-mercato/postgres`) enabled by default. Optionally install and register `@open-mercato/event-transport-provider-nats` (`open-mercato/nats`) and select with `OM_BROWSER_EVENT_TRANSPORT` + `OM_EVENT_TRANSPORT_NAMESPACE`. Private coordination always stays on PostgreSQL. | [Event transport registry](../../src/providers/event-transport.ts) |

## Registration and bootstrap

1. Install the provider's npm package as an app dependency. Keep adapter code, SDKs, settings validation, health and lifecycle in that package.
2. Register the provider in its typed family registry using explicit lazy npm loaders with literal import specifiers. Keep each family file server-only and side-effect-free. Read deployment settings inside the registration callback, after the host selects the provider.
3. Run `yarn generate` after adding, moving, or removing a registration file. Treat `.mercato/generated/` as read-only output.
4. Resolve selected registrations through early infrastructure bootstrap shared by the web app, workers, scheduler, and CLI. CLI commands that need only infrastructure can invoke that step directly. Preserve default provider selection and reject an invalid explicit selection before connecting.

`src/modules.ts` activates business modules. Infrastructure registrations use their family file and the installed host contract. Do not scan installed packages or use an environment value as an import specifier.

## Queue drivers

- Local (`@open-mercato/queue-provider-local`) is the default when `QUEUE_STRATEGY` is unset or set to `local`. Set `QUEUE_STRATEGY=async` for BullMQ (`@open-mercato/queue-provider-bullmq`).
- To use an external driver, install its npm package and append a `defineQueueProviderRegistration` entry in `src/providers/queue.ts` with its package metadata and a literal lazy import of `queueDriver`. Set `QUEUE_STRATEGY=npm:<package>` and configure `QUEUE_ROUTES` for the queues you want the driver to handle. The configured `baseline` applies only to queues without an explicit route, including the reserved event, scheduler, and recovery queues. Declare custom workloads in `queueRouteQualifications` before routing them and use `createRoutedQueueProducer` to publish to an explicit route.
- To author a driver, export a `queueDriver` built with `defineQueueDriver` from `@open-mercato/queue/driver`. Declare the driver contract version and edition under `openMercato.queueDriver` in `package.json`. Run the conformance helper from `@open-mercato/queue/testing` before registering it in the app.

Run `yarn generate` after updating `src/providers/queue.ts`. Check the resolved routes with `yarn mercato queue routing`. [Add a queue driver](https://docs.openmercato.com/framework/events/queue-workers#add-a-queue-driver)

## Storage providers

- Local (`@open-mercato/storage-provider-local`, `driverKey: 'local'`) is registered by default in `src/providers/storage.ts`. Opt in to S3 (`@open-mercato/storage-s3`, `OM_ENABLE_STORAGE_S3=true`) or commercial Enterprise cloud drivers (`@open-mercato/enterprise-storage-{cloudflare-r2,gcs,azure-blob}`, `OM_ENABLE_ENTERPRISE_MODULES=true`) by adding a `defineStorageProviderRegistration` entry and running `yarn generate`.
- To author a storage driver, export a default `defineStorageDriver` from `@open-mercato/shared/lib/storage/storage-driver`, declare `openMercato.storageDriver` metadata in `package.json`, and verify it with `describeStorageDriverContract` from `@open-mercato/shared/lib/storage/testing`.
- When retiring a previously active storage provider, move its key(s) into `retiredStorageProviderKeys` in `src/providers/storage.ts` so historical records fail closed instead of falling back to local disk.

## Full-text search providers

- Stock Meilisearch (`@open-mercato/fulltext-meilisearch`, `open-mercato/meilisearch`, legacy alias `meilisearch`) is registered by default in `src/providers/fulltext.ts`. Leaving `FULLTEXT_DRIVER` unset while `MEILISEARCH_HOST` is set activates Meilisearch automatically; leaving both unset keeps full-text search unconfigured while token and vector search continue.
- To add another full-text backend (custom OSS package or a commercial Enterprise cloud adapter such as `@open-mercato/enterprise-search-{algolia,aws-opensearch,azure-ai-search,gcp-vertex-ai-search}`), install its npm package, append a registration in `src/providers/fulltext.ts` using `defineFulltextProviderRegistration` from `@open-mercato/search/fulltext/provider` (or the adapter's registration helper), run `yarn generate`, and set `FULLTEXT_DRIVER=<scope>/<name>`. Enterprise adapters additionally require `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`.
- To author a full-text driver package, export `fulltextProvider` built with `defineFulltextProvider` from `@open-mercato/shared/lib/search/fulltext-provider` and declare `openMercato.fulltextDriver` (`contractVersion: 1`, `id`, `edition`) in `package.json`. Verify diagnostics and capabilities with `yarn mercato search status`.
