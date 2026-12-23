---
kind: compatibility-record
---

## Pluggable Storage Providers (2026-12-14)

Spec `.ai/specs/2026-12-08-pluggable-storage-providers.md` (PR #11994), implemented in PR #12513.

| Surface | Change | Classification |
| --- | --- | --- |
| App provider registry (`src/providers/storage.ts`, `.mercato/generated/storage-providers.generated.ts`) (§1, §14) | Additive optional storage provider manifest and generator output (`storageProviders`, `retiredStorageProviderKeys`). Existing generated files and bootstrap required fields remain unchanged. | Additive |
| `StorageDriver` & `AttachmentStorageConfigurationReason` (§2) | Preserves every existing `StorageDriver` member; adds structurally compatible `StorageDriverInstance` contract in `@open-mercato/shared/lib/storage/storage-driver`. Widens `AttachmentStorageConfigurationReason` additively with `'edition_unavailable'` and `'driver_mismatch'`. | Preserved / Additive |
| `StorageDriverFactory` & `LocalStorageDriver` (§3, §4) | Preserves all existing factory methods and signatures; adds `resolveForAttachmentRecord`. Keeps `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` exporting `LocalStorageDriver` as a `@deprecated` bridge (`earliest-removal=0.13.0`) and keeps legacy unknown-key fallback as a `@deprecated` bridge (`earliest-removal=0.13.0`) for non-retired keys under `legacy` policy. | Preserved with deprecation bridge |
| `storageProviderService` DI service (§9) | Registers additive `storageProviderService` in core `attachments/di.ts`. Existing `storageDriverFactory`, `attachmentService`, `attachmentScopedUploadService`, and `storageService` (`storage_s3`) remain unchanged. | Additive |
| Storage Providers & Attachment Partitions HTTP APIs (§7) | Adds `/api/storage-providers`, `/api/storage-providers/[provider]/*`, and `/api/storage-providers/public/[token]/[slug]` without colliding with existing `/api/storage-providers/s3/*`. Widens `/api/attachments/partitions` `storageDriver` validation, adds `hasAttachments`, enforces optimistic locking and `409 ATTACHMENT_STORAGE_BINDING_IN_USE` on populated remote binding mutations. | Additive / Compatible |
| ACL feature IDs (§10) | Promotes `storage_providers.manage` into core `attachments/acl.ts` (deduplicated with `storage_s3`) and adds `storage_providers.view`. No existing ACL IDs renamed or removed. | Preserved / Additive |
| Database schema (§8) | Zero migrations; existing `storage_driver` and `config_json` columns store all provider keys and non-secret configs. | Preserved |
