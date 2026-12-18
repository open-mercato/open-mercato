---
pr: 12788
surface: "storage_s3 tenant integration credentials API & runtime resolution (STABLE §7, §3)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-12-08-pluggable-storage-providers.md
---

## Storage S3 tenant credential isolation (2026-12-16)

Previously, `PUT /api/integrations/storage_s3/credentials` accepted arbitrary fields (including `credentialsEnvPrefix` and `pathPrefix`) as well as `authMode: "ambient"` or omitted/blank keys, and tenant runtime S3 consumers spread resolved credentials into `S3StorageDriver` / `S3Client`. A tenant administrator could therefore bind the host's ambient AWS credential chain (IRSA / instance profile / STS) or server-side environment-prefix credentials to their own bucket or probe operator-accessible buckets. Providing a deprecation bridge that continues accepting ambient auth, env prefixes, or undeclared fields on tenant `storage_s3` credentials would keep platform-identity escalation exploitable for the entire deprecation window.

Tenant `storage_s3` credential writes and all tenant runtime consumers now strictly require explicit non-blank `accessKeyId` and `secretAccessKey` (plus `bucket`, `region`, and optional declared fields) stamped with `credentialSource: 'tenant_integration'` and fail closed before `S3Client` construction — including unconditionally outside the `OM_ATTACHMENT_STORAGE_POLICY=legacy` fallback catch in the credential enhancer. Operator-managed S3 partitions (`credentialSource !== 'tenant_integration'`) retain full support for IAM role / `workload_identity`, `authMode: 'ambient'`, and `credentialsEnvPrefix`.

Piotr Karwatka (`@pkarw`) acknowledged the Emergency Security Exception waiver of steps 1–3 on 2026-12-16. See the [upgrade note](../unreleased/2026-12-16-storage-s3-tenant-credential-isolation.md).
