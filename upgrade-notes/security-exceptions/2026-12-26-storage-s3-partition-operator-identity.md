---
pr: 14414
surface: "POST/PUT /api/attachments/partitions configJson, storage-host resolveStorageProvider/resolvePreloadedStorageProviderSync, S3/GCS/R2 driver build-time policy (STABLE §3, §7)"
classification: STABLE
waiver_by: "@kmrosiek"
spec: .ai/specs/2026-12-08-pluggable-storage-providers.md
---

## Storage partition operator cloud identity and bucket isolation (2026-12-26)

Previously, an organization administrator with `attachments.manage` could save an S3 attachment partition with `authMode: "ambient"` or an arbitrary `credentialsEnvPrefix` (or omit credentials when the tenant had no Integration Marketplace S3 integration) and target arbitrary buckets or endpoints, causing the server to sign uploads with the operator's AWS identity or environment keys. Likewise, `trustedPartitionConfig: true` elevated persisted partitions to superadmin privilege at driver build time, and GCS / Cloudflare R2 allowed non-superadmin callers to override `bucket` while signing with operator credentials. Retaining a deprecation bridge that continued honoring unallowlisted `authMode: "ambient"`, `credentialsEnvPrefix`, default AWS credential chain fallback, or arbitrary operator-credential bucket/endpoint overrides would leave operator-identity escalation exploitable for the entire deprecation window.

Partition saves and runtime driver resolution now restrict `authMode`, `credentialsEnvPrefix`, internal `credentialSource`, operator-backed `bucket` overrides (S3, GCS, Cloudflare R2), and operator-backed S3 `endpoint` overrides to superadmins or explicit deployment allowlists (`OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES`, `OM_STORAGE_S3_ALLOW_AMBIENT_AUTH`, `OM_STORAGE_S3_ALLOWED_BUCKETS`, `OM_STORAGE_GCS_ALLOWED_BUCKETS`, `OM_STORAGE_R2_ALLOWED_BUCKETS`, or matching operator defaults). Scoped S3 drivers refuse fallback to the AWS SDK default credential chain and reject partial/blank access keys before constructing `S3Client`. Tenant Integration Marketplace explicit access keys remain fully supported.

Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-26 under the Emergency Security Exception ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14414#issuecomment-8101862938)). See the [upgrade note](../unreleased/2026-12-26-storage-s3-partition-operator-identity.md) and [pluggable storage providers spec](../../.ai/specs/2026-12-08-pluggable-storage-providers.md#migration--backward-compatibility).
