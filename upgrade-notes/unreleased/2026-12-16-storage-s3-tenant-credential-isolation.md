---
pr: 12788
spec: .ai/specs/2026-12-08-pluggable-storage-providers.md
---

## Tenant S3 integration credentials require explicit access keys (#9112)

Tenant-configured `storage_s3` Integration Marketplace credentials can no longer use `authMode: "ambient"`, the server's default AWS credential chain (STS / IRSA / instance profile), `credentialsEnvPrefix`, blank/partial keys, or undeclared credential fields (such as `pathPrefix`, `tenantId`, `organizationId`, or `credentialSource`).

`PUT /api/integrations/storage_s3/credentials` now validates the effective credential payload (after masked-secret merging) against a strict schema (`tenantS3CredentialsSchema`) via the `storage_s3.explicit-tenant-credentials` mutation guard and returns `422` for empty, ambient, env-prefix, incomplete, or extra-field payloads. At runtime, every tenant S3 boundary — `S3StorageDriver` when `credentialSource === 'tenant_integration'`, `mergeS3SettingsAndConfig`, `validateS3StorageConfiguration`, the DI credential enhancer (unconditionally, even under `OM_ATTACHMENT_STORAGE_POLICY=legacy`), `storageService._resolveService`, `s3HealthCheck`, all five `/api/storage-providers/s3/*` routes, `/api/storage-providers/s3/signed-upload/[token]`, and the `storage_s3:quota-recovery` worker — fails closed before instantiating `S3Client`.

**Operator-managed partitions remain fully supported.** Operator-configured S3 partitions and manifest driver settings (without `credentialSource: 'tenant_integration'`) continue to support IAM role / `workload_identity`, `authMode: 'ambient'`, and `credentialsEnvPrefix` even when `organizationId` and `tenantId` are attached for object-key isolation.

**Users / tenant administrators.** Any previously saved tenant `storage_s3` integration using ambient authentication, an environment prefix, blank/partial keys, or undeclared keys stops working immediately and will report unhealthy on health checks (`400` on standalone S3 routes, `invalid_config` on credential-enhanced storage calls). Re-enter dedicated, non-blank `accessKeyId`, `secretAccessKey` (plus optional `sessionToken`), `bucket`, and `region` under `authMode: "access_keys"` and save. Existing secret-preservation updates (`MASKED_SECRET_VALUE` / `unchangedSecretFields`) remain supported; changing `endpoint` still requires re-entering secrets. To disable S3 storage, use integration state controls rather than saving `{}`.

**Operators.** Provision least-privilege per-tenant IAM credentials for tenants that use the Integration Marketplace S3 integration — do not redistribute a broad platform IAM principal. Audit AWS CloudTrail, S3 access logs, bucket contents, and billing for any prior tenant `storage_s3` rows that lacked explicit keys or contained `credentialsEnvPrefix`. No database migration or new environment flag is required. Rolling back restores the cross-tenant / platform-identity escalation vulnerability.

See the [security exception](../security-exceptions/2026-12-16-storage-s3-tenant-credential-isolation.md).
