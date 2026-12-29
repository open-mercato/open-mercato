# Capability: Pluggable Storage Providers

- **Source:** `.ai/specs/2026-12-08-pluggable-storage-providers.md` (Spec PR #11994, Implementation PR #12513)
- **Status:** Implemented (OSS Foundation + Local extraction + S3 alignment + Provider-agnostic DI & HTTP API + Dynamic Partition UI + Enterprise R2 / GCS / Azure Blob drivers)

## Architecture Summary

1. **Primitive-Only Contract & Host (`@open-mercato/shared/lib/storage/*`)**:
   - `storage-driver.ts`: `StorageDriverDefinition`, `StorageDriverInstance`, `StorageCapabilities`, `StorageDriverError` (with automatic secret scrubbing), `defineStorageDriver`, `defineStorageProviderRegistration`, `validateStorageDriverPackageMetadata`, `findForbiddenStorageConfigSecretKeys`.
   - `storage-host.ts`: Static app manifest loader (`src/providers/storage.ts` → `.mercato/generated/storage-providers.generated.ts`), fail-closed Enterprise gate (`OM_ENABLE_ENTERPRISE_MODULES=true`), retired-key guard (`retiredStorageProviderKeys`), Integration Marketplace `StorageCredentialEnhancer` hooks, sanitized catalog (`getStorageProviderCatalogAsync`), `normalizeStorageProviderBinding`, and `validatePartitionProviderConfig`.
   - `storage-service.ts`: Cross-module `storageProviderService` (`forDefault`, `forProvider`, `forPartition`, `forObject`) returning a tenant+organization-scoped `ScopedStorageClient` with private/public visibility isolation (`public/` prefix), HMAC-SHA256 verified public links, optional CDN base URL, signed URLs, scoped listing, quota hooks, and probes.
   - `testing/`: Shared conformance suite (`describeStorageDriverContract`).
2. **CLI Generator & Bootstrap**:
   - `packages/cli/src/lib/generators/storage-providers.ts` discovers `src/providers/storage.ts`, generates `.mercato/generated/storage-providers.generated.ts`, and emits sanitized static `storageProviders` summaries into `module-facts`.
   - Wired across `bootstrap-common.ts` (monorepo + `create-app` template) and `dynamicLoader.ts` for web, workers, scheduler, and CLI.
3. **OSS First-Party Drivers**:
   - `@open-mercato/storage-provider-local` (MIT OSS, default enabled in `src/providers/storage.ts`): extracted local filesystem driver with path containment, exclusive `wx` conditional create, streaming, scoped listing, and probe. Core `localDriver.ts` remains as a `@deprecated` bridge (`earliest-removal=0.13.0`).
   - `@open-mercato/storage-s3` (MIT OSS, opt-in via `OM_ENABLE_STORAGE_S3=true`): aligned with `openMercato.storageDriver`, `./driver` export, Marketplace `CredentialEnhancer`, unified `object_not_found`/`object_already_exists` error mapping, and 100% BC for `/api/storage-providers/s3/*` and `storageService`.
4. **Provider-Agnostic HTTP API & Dynamic Partition Management**:
   - Core ACLs `storage_providers.view` and `storage_providers.manage` (granted to `admin` and `superadmin`).
   - 10 routes under `/api/storage-providers/*` (catalog, upload/list/delete/download, `public-url`, anonymous verified `/api/storage-providers/public/[token]/[slug]`, signed URL + server-fenced `PUT .../signed-upload/[token]`, probe).
   - Widened `/api/attachments/partitions` with `validatePartitionProviderConfig`, zero-secret guard, `credentialsEnvPrefix` allowlist/superadmin enforcement, atomic remote-binding conflict guard (`409 ATTACHMENT_STORAGE_BINDING_IN_USE`), optimistic locking (`409 optimistic_lock_conflict`), and `hasAttachments`.
   - Dynamic Partition Settings UI refactored with `PartitionStorageDriverSection.tsx` (<220 LOC) and 5-locale i18n (`en`, `de`, `es`, `ko`, `pl`).
   - Downstream consumers (`attachments`, `warranty_claims`, `staff`, `messages`, `ai-assistant`, `enterprise/data_exit`, `enterprise/agent_orchestrator`) hardened with `resolveForAttachmentRecord`, resolve-before-delete, `deletePendingUpload`, and unified error codes.
5. **Commercial Enterprise Cloud Drivers (`packages/enterprise-storage-*`)**:
   - `@open-mercato/enterprise-storage-kit`: shared Enterprise edition gate, tenant+org+namespace key-scope validator, SSRF endpoint guard + redirect blocker, `0600` non-symlink credential custody validator, `0700`/`0600` temp-file helper, zero-SDK SigV4 client, and `describeEnterpriseStorageDriverContract`.
   - `scripts/ci/enterprise-contribution-guard.ts` extended to guard all `packages/enterprise-*/` packages.
   - `@open-mercato/enterprise-storage-cloudflare-r2` (`cloudflare-r2`, zero AWS SDK deps, SigV4 `region: 'auto'`, default/EU/FedRAMP jurisdictions).
   - `@open-mercato/enterprise-storage-gcs` (`gcs`, `@google-cloud/storage`, `ifGenerationMatch: 0`, `0600` key file custody + ADC fallback, V4 signed URLs).
   - `@open-mercato/enterprise-storage-azure-blob` (`azure-blob`, `@azure/storage-blob`, `ifNoneMatch: '*'`, staged block uploads + `deletePendingUpload`, Managed Identity / account key / connection string, SAS signed URLs).
   - All three Enterprise drivers passed unit/local conformance preflight; live cloud-account qualification is pending.
