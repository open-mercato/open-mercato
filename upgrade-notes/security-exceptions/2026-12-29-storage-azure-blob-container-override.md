---
pr: 14731
surface: "POST/PUT /api/attachments/partitions configJson, storage-host resolveStorageProvider/resolvePreloadedStorageProviderSync, Azure Blob driver build-time container policy (STABLE §3, §7)"
classification: STABLE
waiver_by: "@kmrosiek"
spec: .ai/specs/2026-12-08-pluggable-storage-providers.md
---

## Azure Blob storage partition operator container isolation (2026-12-29)

Previously, an organization administrator with `attachments.manage` could save an `azure-blob` attachment partition with an arbitrary valid `container` override in `configJson`, causing the server to upload attachments using the operator's Azure credentials into another container of the operator's Azure Storage account. Likewise, `azureBlobStorageDriver.create` elevated `trustedCredentialsEnvPrefix: true` to `isSuperAdmin: true`. Retaining a deprecation bridge that continued accepting unallowlisted non-superadmin Azure Blob `container` overrides would leave cross-container writes using operator credentials exploitable throughout the deprecation window.

Partition saves (`POST`/`PUT /api/attachments/partitions`) and runtime driver resolution (`resolveStorageProvider`, `resolvePreloadedStorageProviderSync`, and `AzureBlobStorageDriver`) now restrict `container` overrides on `azure-blob` to superadmins, the configured default container (`OM_STORAGE_AZURE_CONTAINER` / `OM_STORAGE_AZURE_BLOB_CONTAINER`), or an explicit operator allowlist (`OM_STORAGE_AZURE_ALLOWED_CONTAINERS` / `OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS`), matching the S3/GCS/Cloudflare R2 bucket isolation policy from #14414. Any existing `azure-blob` partition targeting a non-default container (including one previously saved by a superadmin) stops working at runtime until the operator adds that container to `OM_STORAGE_AZURE_ALLOWED_CONTAINERS`.

Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-29 under the Emergency Security Exception ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14731#issuecomment-8183778834)). See the [upgrade note](../unreleased/2026-12-29-storage-azure-blob-container-override.md) and [pluggable storage providers spec](../../.ai/specs/2026-12-08-pluggable-storage-providers.md#migration--backward-compatibility).
