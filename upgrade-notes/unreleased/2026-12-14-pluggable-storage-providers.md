---
pr: 12513
spec: .ai/specs/2026-12-08-pluggable-storage-providers.md
---

## Pluggable Storage Providers, Cross-Module Storage API & Legacy Fallback Deprecation (#12513)

No database migration.

- **New app-owned provider manifest (`src/providers/storage.ts`)**: Applications now register platform-wide storage providers in `src/providers/storage.ts` (`storageProviders` + optional `retiredStorageProviderKeys`), compiled via `yarn generate` into `.mercato/generated/storage-providers.generated.ts`. `@open-mercato/storage-provider-local` is registered and enabled by default.
- **Cross-module Storage APIs**: Any module can resolve `storageProviderService` from Awilix DI (`@open-mercato/shared/lib/storage/storage-service`) or call `/api/storage-providers/*` (including verified public links at `/api/storage-providers/public/[token]/[slug]`) across Local, S3, Cloudflare R2, GCS, and Azure Blob without importing `attachments` internals or cloud SDKs.
- **Deprecated `LocalStorageDriver` core import path (`earliest-removal=0.13.0`)**: `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` remains as a compatibility re-export bridge to `@open-mercato/storage-provider-local`. Migrate direct imports to `@open-mercato/storage-provider-local` or `storageProviderService`.
- **Deprecated implicit unknown-key fallback (`earliest-removal=0.13.0`)**: Under `OM_ATTACHMENT_STORAGE_POLICY=legacy`, unresolved explicit `storageDriver` keys outside active and retired manifest entries continue falling back to `local` with a redacted deprecation warning during this bridge release. Both `StorageDriverFactory.resolveForAttachment` and `resolveForPartition` method signatures remain supported after fallback removal. Before switching to `OM_ATTACHMENT_STORAGE_POLICY=strict`, pass explicit `'local'` (or use `storageProviderService.forDefault()`) and reconcile historical records to their verified storage binding.
- **Removing a manifest provider**: When uninstalling a manifest-registered OSS or Enterprise storage provider during the bridge release, move its `driverKey` and any accepted aliases into `retiredStorageProviderKeys` in `src/providers/storage.ts`, re-run `yarn generate`, and restart all processes together so historical rows fail closed (`unknown_driver`) rather than falling back to local disk.
