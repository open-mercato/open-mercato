---
pr: 14731
spec: .ai/specs/2026-12-08-pluggable-storage-providers.md
---

## Restrict operator Azure Blob container overrides on storage partitions (#14731)

No database migration.

- **Azure Blob partition save & runtime guard**: `container` overrides on `azure-blob` partitions (`POST`/`PUT /api/attachments/partitions`) now require superadmin privileges, a match against the deployment default container (`OM_STORAGE_AZURE_CONTAINER`), or an explicit deployment allowlist (`OM_STORAGE_AZURE_ALLOWED_CONTAINERS` / `OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS`), returning `403 FORBIDDEN_CONFIG_FIELD` on save and `StorageDriverError('permission_denied')` at driver build time.
- **Programmatic callers & client migration**: `azureBlobStorageDriver.create` no longer elevates `trustedCredentialsEnvPrefix` to `isSuperAdmin`. Persisted partitions saved earlier (including by a superadmin) are re-checked against deployment allowlists at runtime (`StorageDriverFactory.resolveForPartition`), because request-time attachment operations do not run as superadmin. Programmatic superadmin callers using `storageProviderService.forProvider` / `resolveStorageProvider` with non-allowlisted Azure Blob container overrides must pass `isSuperAdmin: true` explicitly.
- **Operator migration for existing partitions**:
  - For existing `azure-blob` partitions that override `OM_STORAGE_AZURE_CONTAINER` with another container in the operator's Azure Storage account, add the approved container names to `OM_STORAGE_AZURE_ALLOWED_CONTAINERS=<container1,container2>` (or `OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS`), or update the partition to omit `container` / match `OM_STORAGE_AZURE_CONTAINER`.
- **Security exception**: See [`upgrade-notes/security-exceptions/2026-12-29-storage-azure-blob-container-override.md`](../../upgrade-notes/security-exceptions/2026-12-29-storage-azure-blob-container-override.md).
