---
pr: 9660
spec: .ai/specs/2026-09-16-data-sync-adapter-default-batch-size.md
---

## Data Sync adapters can supply a default batch size (#9660)

Custom run routes can import `runSyncRequestSchema` and `RunSyncRequestInput`
from `@open-mercato/core/modules/data_sync/data/validators`. Pass the parsed
`batchSize` through to `startDataSyncRun`, including when it is undefined.
An explicit size from 1 to 1000 overrides the adapter's default. When the
adapter supplies no default, the platform uses 100.

Existing routes that use `runSyncSchema` and `RunSyncInput` continue to assign
100 during parsing when the caller omits a size. Both exports are deprecated
and eligible for removal in 0.12.0 at the earliest. No database migration is required.

See the [Data Sync adapter guide](../../packages/core/src/modules/data_sync/AGENTS.md#default-batch-size).
