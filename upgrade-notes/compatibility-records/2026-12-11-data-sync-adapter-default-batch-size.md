---
kind: compatibility-record
---

## Data Sync adapter default batch size (2026-12-11)

The optional `defaultBatchSize(entityType)` adapter method extends the existing
adapter contract. An explicit batch size takes precedence over an adapter
default. When neither supplies a size, the platform uses 100.

The new `runSyncRequestSchema` and `RunSyncRequestInput` preserve an omitted
batch size when starting a run. Existing exports `runSyncSchema` and
`RunSyncInput` retain the default of 100 and are deprecated with earliest
removal in 0.12.0. No database migration is required.

See the [Data Sync adapter specification](../../.ai/specs/2026-09-16-data-sync-adapter-default-batch-size.md).
