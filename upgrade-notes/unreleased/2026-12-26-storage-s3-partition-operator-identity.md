---
pr: 14414
spec: .ai/specs/2026-12-08-pluggable-storage-providers.md
---

## Restrict operator cloud credentials, endpoints, and bucket overrides on storage partitions (#14414)

No database migration.

- **S3 partition save & runtime guard**: `authMode` (including `ambient`), `credentialsEnvPrefix`, and internal `credentialSource` are now restricted to superadmins or explicit deployment allowlists on `POST`/`PUT /api/attachments/partitions` (`403 FORBIDDEN_CONFIG_FIELD`) and are re-verified when the S3 driver is built at runtime (`StorageDriverError('permission_denied')`).
- **Default AWS credential chain & partial keys refused for scoped partitions**: organization/tenant-scoped S3 partitions without explicit tenant Integration Marketplace access keys no longer fall back to the host AWS SDK default credential chain (`AWS_ACCESS_KEY_ID` / IAM role / instance profile), and partial/blank `accessKeyId`/`secretAccessKey` or missing `credentialsEnvPrefix` env vars fail closed (`invalid_config`) instead of falling back.
- **Operator bucket & endpoint restriction (S3 / GCS / Cloudflare R2)**: tenant-chosen `bucket` overrides used with operator credentials (including GCS, Cloudflare R2, and operator-backed S3) and caller-chosen S3 `endpoint` overrides used with operator credentials now require superadmin privileges, a match against the operator's configured default, or an explicit allowlist.
- **Programmatic callers & client migration**: `ResolveStorageProviderOptions.trustedPartitionConfig` is deprecated (`earliest-removal=0.13.0`) and no longer elevates `host.isSuperAdmin`; persisted partitions are re-checked against deployment allowlists at driver build time. Programmatic superadmin callers using `storageProviderService.forProvider` / `resolveStorageProvider` with operator credentials must pass `isSuperAdmin: true` explicitly.
- **Operator migration for existing partitions**:
  - For existing scoped S3 partitions that legitimately use `credentialsEnvPrefix`, set `OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES=<PREFIX1,PREFIX2>` and `OM_STORAGE_S3_ALLOWED_BUCKETS=<bucket1,bucket2>` (or `STORAGE_S3_BUCKET`), plus `STORAGE_S3_ENDPOINT` / `OM_STORAGE_S3_ENDPOINT` if using a custom endpoint — or migrate the tenant to explicit Integration Marketplace S3 access keys.
  - For existing scoped S3 partitions that legitimately rely on host ambient AWS identity, set `OM_STORAGE_S3_ALLOW_AMBIENT_AUTH=true` together with `OM_STORAGE_S3_ALLOWED_BUCKETS` (or `STORAGE_S3_BUCKET`).
  - For existing GCS or Cloudflare R2 partitions that override the deployment default bucket, add the approved buckets to `OM_STORAGE_GCS_ALLOWED_BUCKETS` or `OM_STORAGE_R2_ALLOWED_BUCKETS` (`OM_STORAGE_CLOUDFLARE_R2_ALLOWED_BUCKETS`).
- **Security exception**: See [`upgrade-notes/security-exceptions/2026-12-26-storage-s3-partition-operator-identity.md`](../../upgrade-notes/security-exceptions/2026-12-26-storage-s3-partition-operator-identity.md).
