# Pluggable Attachment Storage Providers

Extends: .ai/specs/implemented/SPEC-045i-storage-hub.md
Extends: .ai/specs/2026-10-01-attachment-storage-validation.md
Extends: .ai/specs/2026-11-05-attachment-file-read-error-semantics.md

## 📝 TLDR

Open Mercato deployments need to store tenant attachments across heterogeneous cloud object stores — **Local filesystem** (default MIT OSS), **Amazon S3 / S3-compatible** (MIT OSS), and commercial **Enterprise** cloud providers for **Cloudflare R2**, **Google Cloud Storage (GCS)**, and **Azure Blob Storage** — using the same app-owned `src/providers/*` registration architecture already established for Cache, Queue, KMS, Backup Storage, and Document OCR. Today, `LocalStorageDriver` is hardcoded inside `packages/core/src/modules/attachments/lib/drivers/localDriver.ts`, `AttachmentPartitionSettings` and `partitionFieldsSchema` hardcode a closed `'local' | 's3'` union, and adding a new storage backend requires patching core validation, UI, and module wiring. This specification proposes a primitive-only OSS **Attachment Storage Driver contract** (`@open-mercato/shared/lib/storage/attachment-storage-driver`), an app-owned `src/providers/attachment-storage.ts` registry + `yarn generate` manifest, extraction of the built-in local driver into an enabled-by-default MIT OSS package (`@open-mercato/storage-provider-local`), alignment of MIT OSS `@open-mercato/storage-s3`, dynamic per-partition provider discovery and UI configuration, and three private Enterprise cloud storage provider packages (`@open-mercato/enterprise-storage-cloudflare-r2`, `@open-mercato/enterprise-storage-gcs`, `@open-mercato/enterprise-storage-azure-blob`) gated fail-closed behind `OM_ENABLE_ENTERPRISE_MODULES=true`.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Rationale | Confirm? |
|---|---|---|---|---|
| Q1 | Keep the OSS contract/generator/local-extraction/S3-alignment/UI and the three Enterprise cloud providers (`cloudflare-r2`, `gcs`, `azure-blob`) in one phased spec or split into an OSS spec + a separate `.ai/specs/enterprise/` spec? | **One phased spec in `.ai/specs/2026-12-08-pluggable-attachment-storage-providers.md` mapped to 5 independently mergeable PRs** (Phases 1–3 OSS; Phases 4–5 private Enterprise driver packages). *(Fresh-context scope-cohesion reviewer noted Phases 4–5 are independently deployable commercial packages and recommended splitting into `.ai/specs/enterprise/` if desired; retained in one spec per explicit brief so the v1 contract is validated against all 5 backends ahead of implementation, with zero-cost split possible before Phase 4.)* | Explicitly requested together so the v1 contract is proven across 5 distinct backends (POSIX FS, AWS S3, Cloudflare R2, GCS, Azure Blob) while isolating OSS and commercial packages cleanly across separate PRs and directories. | reversible |
| Q2 | What should the app provider file, generated manifest, shared contract subpath, and extracted local package be named? | **`src/providers/attachment-storage.ts`** (`attachmentStorageProviders` → `.mercato/generated/attachment-storage-providers.generated.ts`), **`@open-mercato/shared/lib/storage/attachment-storage-driver`**, metadata key **`openMercato.attachmentStorageDriver`**, and MIT OSS **`@open-mercato/storage-provider-local`**. | Unambiguously distinguishes tenant attachment storage from instance-level `src/providers/backup-storage.ts`, matches `@open-mercato/queue-provider-local` / `@open-mercato/cache-provider-*` naming, and avoids colliding with any future generic `storage.ts`. | reversible |
| Q3 | How should persisted `AttachmentPartition.storageDriver` / `Attachment.storageDriver` values (`'local'`, `'s3'`, `'legacyPublic'`) map to namespaced provider IDs (`open-mercato/<name>`)? | **Dual-key compatibility (`driverKey` + namespaced `id`)**: each driver declares both `id: 'open-mercato/<name>'` and `driverKey` (`'local'`, `'s3'`, `'cloudflare-r2'`, `'gcs'`, `'azure-blob'`; third-party drivers may use their namespaced `id` or a declared unique `driverKey`). Existing `'local'`, `'s3'`, and read-only `'legacyPublic'` rows require zero backfill. | Preserves the stored keys and API shapes for existing local, S3, and read-only legacy-public records while adopting the platform's reserved `open-mercato/*` namespace rule. | reversible |
| Q4 | How should Enterprise cloud storage drivers receive credentials (deployment env/workload identity vs. Integration Marketplace) without introducing cross-tenant credential hijacking? | **Deployment environment & native cloud identity first** (Cloudflare R2 env keys, GCP ADC / Workload Identity / `0600` key file, Azure Managed Identity / Entra / SAS / connection string / account key via `settings(env)`), while **preserving 100% of `@open-mercato/storage-s3`'s Integration Marketplace + env-prefix + ambient credential enhancer** via an optional contract hook. Raw secrets are never stored in `attachment_partitions.config_json`. Per-partition `credentialsEnvPrefix` on Enterprise providers is **restricted to superadmins or an operator-declared `allowedCredentialPrefixes` allowlist** (default: disabled for tenant admins). | `config_json` is unencrypted JSONB returned by `GET /api/attachments/partitions`, and allowing arbitrary env prefixes from tenant-scoped admins would enable cross-tenant credential binding in shared deployments. | reversible |
| Q5 | Should Enterprise drivers fail closed on `OM_ENABLE_ENTERPRISE_MODULES !== true` even when `OM_ATTACHMENT_STORAGE_POLICY=legacy`? | **Yes — always fail closed with `edition_unavailable` (HTTP 503, redacted)** before evaluating `load()`, `settings()`, or `create()`, never silently falling back to `local`. | Enterprise gating is a licensing and data-sovereignty invariant; silently writing tenant files to local disk when Enterprise is disabled would violate customer storage expectations and hide configuration errors. A missing partition may still use the legacy local default. Retired manifest provider keys fail closed under either policy. The documented legacy fallback for other unresolved keys has a deprecation window. | reversible |
| Q6 | How should reads/deletes behave after an administrator switches a partition's `storageDriver`, and how should UI edits behave when a partition's configured provider is disabled or Enterprise-gated? | **Per-attachment driver resolution + guarded UI edit**: uploads always use the partition's current driver and stamp `attachment.storageDriver = driver.key`; reads/downloads/OCR/structure/staging/deletes use `resolveForAttachmentRecord(attachment, scope)` so historical `'local'` / `'legacyPublic'` attachments remain readable after switching a partition to cloud storage (failing closed with `driver_mismatch` if a historical remote driver's config is no longer present). In the partition dialog, an unavailable or Enterprise-gated driver displays a warning `Alert` and disables save until the operator activates the provider or explicitly selects an available driver. | Prevents stranding existing local files on partition cutover without adding DB columns, preserves existing `s3SelectedWhileUnavailable` UX semantics, and surfaces clear remediation guidance. | reversible |

## 📝 Overview

This specification defines a uniform, app-owned npm provider architecture for Open Mercato **Attachment Storage**. It enables operators to configure per-partition attachment storage across:

- **OSS (MIT, open-source)**:
  - `@open-mercato/storage-provider-local` (`open-mercato/local`, `driverKey: 'local'`) — extracted from core and registered **by default** in `apps/mercato/src/providers/attachment-storage.ts` and `packages/create-app/template/src/providers/attachment-storage.ts`.
  - `@open-mercato/storage-s3` (`open-mercato/s3`, `driverKey: 's3'`) — existing MIT OSS package aligned with the v1 contract while keeping `OM_ENABLE_STORAGE_S3`, Integration Marketplace credentials, env-prefix credentials, custom endpoints/MinIO, standalone `StorageService`, and strict validation 100% backward-compatible.
- **Enterprise (Commercial, `private: true`, gated by `OM_ENABLE_ENTERPRISE_MODULES=true`)**:
  - `@open-mercato/enterprise-storage-kit` — shared private Enterprise authoring kit, SigV4 streaming client, path/scope containment helpers, `0600` non-symlink custody validator, and reusable conformance suite.
  - `@open-mercato/enterprise-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`)
  - `@open-mercato/enterprise-storage-gcs` (`open-mercato/gcs`, `driverKey: 'gcs'`)
  - `@open-mercato/enterprise-storage-azure-blob` (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`)

> **Market Reference**: Benchmarked against **Rails Active Storage**, **League Flysystem**, **Apache OpenDAL / Rust `object_store`**, and **Django Storages**:
> - **Adopted**: Flysystem/OpenDAL's primitive-only driver contract with normalized error taxonomy and shared conformance suite; Active Storage's per-attachment persisted service/driver column (`Attachment.storageDriver`) so partition cutovers do not silently misroute historical files; Django Storages / OpenDAL's first-class Workload Identity (GCP ADC) and Managed Identity (`DefaultAzureCredential`) authentication alongside explicit credentials; create-only conditional writes (`IfNoneMatch: '*'` / `ifGenerationMatch: 0` / `flag: 'wx'`) matching Open Mercato's fenced quota reservations.
> - **Rejected**: Active Storage's unauthenticated redirect-to-bucket default (violates Open Mercato's owner-scoped access resolvers and private-attachment permission model); Flysystem's unrestricted arbitrary adapter options stored verbatim in DB (violates Open Mercato's zero-secret `configJson` invariant); automatic cross-cloud migration workers inside v1 (deferred — operators who need bucket-to-bucket backfill can run a dedicated migration tool later without complicating the driver contract).

## 📝 Problem Statement

Open Mercato already standardizes app-owned infrastructure providers under `src/providers/` for **Cache** (`cache.ts`), **Queue** (`queue.ts`), **KMS** (`kms.ts`), **Backup Storage** (`backup-storage.ts`, PR #11973), and **Document OCR** (`ocr.ts`, PR #11963). Attachment storage has five structural gaps relative to that standard:

1. **Core-coupled local driver**: `LocalStorageDriver` lives inside `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` and is eagerly coupled to `StorageDriverFactory` (`driverFactory.ts:3,40,69,109,119`), rather than participating in a uniform, app-registered npm provider manifest.
2. **Closed `'local' | 's3'` partition model**:
   - `packages/core/src/modules/attachments/data/validators.ts:22` hardcodes `storageDriver: z.enum(['local', 's3'])`.
   - `packages/core/src/modules/attachments/components/AttachmentPartitionSettings.tsx:80-83` hardcodes `ALL_STORAGE_DRIVER_OPTIONS` with only `local` and `s3` and an S3-only config fieldset.
   - `packages/core/src/modules/attachments/backend/config/attachments/page.tsx:10` passes only `s3Enabled: boolean` instead of a sanitized provider catalog.
3. **No Enterprise cloud storage drivers**: Multi-cloud and enterprise deployments on Cloudflare R2, Google Cloud Storage, or Azure Blob Storage cannot use native SDKs/identities (GCP Workload Identity / ADC, Azure Managed Identity / Entra ID, Cloudflare R2 jurisdiction endpoints) without either shoehorning S3-compatibility workarounds or forking `packages/core`.
4. **Inconsistent error & edition boundaries**: `api/file/[id]/route.ts:28` checks a hardcoded `MISSING_STORAGE_OBJECT_CODES` set (`ENOENT`, `NoSuchKey`, `NotFound`) that omits Azure `BlobNotFound` and a contract-level `object_not_found` code; `StorageDriverFactory` has no `edition: 'oss' | 'enterprise'` fail-closed gate (`edition_unavailable`) and does not route reads/deletes by `Attachment.storageDriver` when a partition switches drivers.
5. **Uneven downstream caller handling**: Several non-attachments callers (`warranty_claims/api/portal/attachments/route.ts:212-220`, `staff/api/portal/support-tickets/[id]/attachments/route.ts:78`, `enterprise/agent_orchestrator/lib/runtime/attachmentStager.ts:89-93`, `enterprise/data_exit/lib/runService.ts:75-91`) resolve `storageDriverFactory` directly; warranty portal deletion removes metadata before resolving storage, and some callers do not map `AttachmentStorageConfigurationError` to redacted 503 responses.

## 📝 Prior spec drift

Audited prior specifications against `origin/main` before drafting:

| Prior spec | Section | What the spec says | Current code state on `origin/main` |
|---|---|---|---|
| `.ai/specs/implemented/SPEC-045i-storage-hub.md` | §2.1, §4, §5.3, §15 | Describes a `storage_providers` hub, `S3StorageDriver` under `lib/drivers/s3Driver.ts`, `AttachmentBlob` in §15 compliance check, and `StorageDriver` with only `store`/`read`/`delete`/`toLocalPath`. | `S3StorageDriver` lives in `@open-mercato/storage-s3` (`packages/storage-s3/src/modules/storage_s3/lib/s3-driver.ts`) gated by `OM_ENABLE_STORAGE_S3`; no `AttachmentBlob` entity exists; `StorageDriver` (`packages/core/src/modules/attachments/lib/drivers/types.ts`) already includes `prepareStoragePath?`, `readStream?`, `storeStream?`, `deleteStrict?`; `driverFactory.ts` already uses `Symbol.for('@open-mercato/AttachmentStorageDrivers')` with `registerExternalStorageDriver` and `registerExternalCredentialEnhancer`. |
| `.ai/specs/2026-10-01-attachment-storage-validation.md` | Architecture & Caller Integration Boundary | Notes `warranty_claims`, `documents`, and `agent_orchestrator` `attachmentStager` as outside localized 503 / resolve-before-delete coverage (tracked in #7941). | Still true on `origin/main`: `warranty_claims/api/portal/attachments/route.ts:212-226` deletes the DB record before calling `resolveForPartition`, and `attachmentStager.ts:92` calls `resolveForPartition` without `Attachment.storageDriver` routing. |
| `.ai/specs/2026-11-05-attachment-file-read-error-semantics.md` | Error mapping | Maps `ENOENT`, `NoSuchKey`, `NotFound` to 404 `STORAGE_FILE_MISSING` and all other read errors to 500 `STORAGE_READ_FAILED`. | Matches `packages/core/src/modules/attachments/api/file/[id]/route.ts:28,117-130`. Needs additive support for `AttachmentStorageDriverError('object_not_found')` and Azure `BlobNotFound`. |

No prior spec is superseded in full; all three remain valid and are **extended** additively.

## 📝 Proposed Solution

Introduce a **versioned, primitive-only OSS Attachment Storage Provider architecture** mirroring `src/providers/{cache,queue,kms,backup-storage}.ts`:

1. **Primitive-Only OSS Contract (`@open-mercato/shared/lib/storage/attachment-storage-driver`)**:
   - Declares `ATTACHMENT_STORAGE_DRIVER_CONTRACT_VERSION = 1`, `AttachmentStorageDriverDefinition<Settings, PartitionConfig>`, `AttachmentStorageDriverInstance`, `AttachmentStorageProviderRegistration`, `AttachmentStorageDriverPackageMetadata`, `AttachmentStorageConfigFieldDescriptor` (declarative non-secret UI field metadata), `AttachmentStorageDriverError` (with secret scrubbing and bundle-safe `Symbol.for` discriminator), `defineAttachmentStorageDriver()`, `defineAttachmentStorageProviderRegistration()`, and global manifest loader hooks (`setAttachmentStorageProviderManifestLoader`, `registerAttachmentStorageProviderManifest`, `readAttachmentStorageProviderManifest`).
   - Zero imports from `@open-mercato/core` or `@open-mercato/enterprise` — safely imported by `@open-mercato/cli`, `@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/storage-*`, `@open-mercato/enterprise-storage-*`, `apps/mercato`, and `packages/create-app/template`.
2. **App-Owned Provider Registry (`src/providers/attachment-storage.ts`) + Generator**:
   - Exports `attachmentStorageProviders: readonly AttachmentStorageProviderRegistration[]`.
   - Ships with **`@open-mercato/storage-provider-local` registered and enabled by default** in both `apps/mercato/src/providers/attachment-storage.ts` and `packages/create-app/template/src/providers/attachment-storage.ts` (synced via `yarn template:sync:fix`), plus commented opt-in examples for `@open-mercato/storage-s3` and Enterprise providers (`cloudflare-r2`, `gcs`, `azure-blob`).
   - New CLI generator `packages/cli/src/lib/generators/attachment-storage-providers.ts` emits `.mercato/generated/attachment-storage-providers.generated.ts`, wired into `generators/index.ts`, `mercato.ts`, `generate-watch-{plan,runner,structure}.ts`, `apps/mercato/src/bootstrap-common.ts`, `packages/create-app/template/src/bootstrap-common.ts`, and `packages/shared/src/lib/bootstrap/dynamicLoader.ts`.
3. **Extracted MIT OSS Local Driver (`@open-mercato/storage-provider-local`)**:
   - Moves the implementation of `LocalStorageDriver` out of `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` into a dedicated MIT OSS workspace package `packages/storage-provider-local/`, added as a direct dependency of `apps/mercato/package.json` and `packages/create-app/template/package.json.template`.
   - Preserves 100% of existing local behavior (`ATTACHMENTS_STORAGE_ROOT`, `ATTACHMENTS_PARTITION_<CODE>_ROOT`, `org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>`, `flag: 'wx'`, `resolveContainedPath`, `storeStream`/`readStream`, `deleteStrict`, no-op `toLocalPath` cleanup).
   - `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` becomes a thin `@deprecated` compatibility re-export/bridge (preserving `LocalStorageDriver` import path and class signature per `BACKWARD_COMPATIBILITY.md` §3–§4, and ensuring direct `new StorageDriverFactory(em)` in unbootstrapped unit tests still resolves `'local'` cleanly).
4. **Aligned MIT OSS S3 Provider (`@open-mercato/storage-s3`)**:
   - Exports `openMercato.attachmentStorageDriver` metadata (`id: 'open-mercato/s3'`, `driverKey: 's3'`, `edition: 'oss'`, `mode: 'remote'`) and a `defineAttachmentStorageDriver(...)` registration entrypoint alongside its existing `storage_s3` module (`OM_ENABLE_STORAGE_S3=true`, Integration Marketplace credentials, `credentialsEnvPrefix`, ambient IAM, custom endpoints/MinIO, `forcePathStyle`, strict validation, standalone `StorageService`).
   - Both activation paths work seamlessly: existing `OM_ENABLE_STORAGE_S3=true` deployments continue registering `'s3'` automatically with zero changes, AND apps can also explicitly register `@open-mercato/storage-s3` in `src/providers/attachment-storage.ts`.
5. **Private Enterprise Cloud Storage Providers (`packages/enterprise-storage-*`)**:
   - Strictly commercial packages (`private: true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `edition: 'enterprise'`, per-package `LICENSE.md` matching `packages/enterprise-queue-*/LICENSE.md` and linking to `packages/enterprise/README.md`, documented in `packages/enterprise/README.md`).
   - Gated fail-closed at runtime behind `OM_ENABLE_ENTERPRISE_MODULES=true` (throwing `AttachmentStorageDriverError('edition_unavailable')` → HTTP 503 before calling `load()`, `settings()`, or `create()`, never falling back to `local`).
   - Packages:
     - `@open-mercato/enterprise-storage-kit` (private shared helper + conformance suite `describeAttachmentStorageDriverContract`, SigV4 streaming client, SSRF endpoint safety, tenant/partition key-scope helpers, `0600` non-symlink custody validator)
     - `@open-mercato/enterprise-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`)
     - `@open-mercato/enterprise-storage-gcs` (`open-mercato/gcs`, `driverKey: 'gcs'`)
     - `@open-mercato/enterprise-storage-azure-blob` (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`)
6. **Dynamic Partition Configuration & UI**:
   - Server-side `AttachmentStorageHost` exposes a sanitized provider catalog (`getAttachmentStorageProviderCatalog()`) — never returning secrets or client-bundling provider SDKs — consumed by `/backend/config/attachments` (`page.tsx`) and `GET /api/attachments/storage-providers`.
   - `AttachmentPartitionSettings` delegates driver selection and per-driver fields to a focused leaf component `PartitionStorageDriverSection.tsx`, dynamically rendering registered providers, edition badges (`Enterprise`), unavailability disclosures (`Alert status="warning"`), S3 Integration Marketplace vs. env selector, and declarative non-secret config fields for R2, GCS, Azure Blob, or custom providers.

### Design Decisions

| Decision | Rationale |
|---|---|
| Keep `@open-mercato/shared/lib/storage/attachment-storage-driver` primitive-only with zero `@open-mercato/core` or `@open-mercato/enterprise` imports | Prevents circular workspace dependencies (`cli` → `shared`, `core` → `shared`, `storage-provider-local` → `shared`, `enterprise-storage-*` → `shared`) and keeps published OSS packages independent of `private: true` Enterprise packages. |
| Retain `StorageDriverFactory` DI key and existing sync/async methods, while backing it with the provider host | Satisfies `BACKWARD_COMPATIBILITY.md` §3, §4, §9: every existing consumer (`attachmentService`, routes, workers, CLI, `data_exit`, `agent_orchestrator`) keeps working without signature breaks. |
| Add `resolveForAttachmentRecord(attachment, scope)` alongside `resolveForPartition` | Lets reads, image resizing, OCR, document structure, staging, and deletions honor `attachment.storageDriver` when a partition has been switched from `local` to a cloud driver, without mutating historical DB rows. |
| Enforce `OM_ENABLE_ENTERPRISE_MODULES=true` in BOTH the host resolver and inside every Enterprise driver package | Defense in depth: even if a caller constructs or imports an Enterprise driver directly, it fails closed with `edition_unavailable` when Enterprise is disabled. |
| Use zero-SDK SigV4 streaming client for Cloudflare R2 (reusing the proven `enterprise-backup-storage-kit` pattern) and official `@google-cloud/storage` + `@azure/storage-blob` + `@azure/identity` for GCS and Azure Blob | Minimizes R2 bundle/dependency surface while supporting R2-specific `region: 'auto'` and jurisdiction hosts (`eu`, `fedramp`); official GCP/Azure SDKs provide battle-tested Workload Identity, Managed Identity/Entra, and resumable/staged-block streaming already vetted in the monorepo. |
| Keep secrets strictly out of `attachment_partitions.config_json` | `config_json` is returned in `GET /api/attachments/partitions` and is not encrypted-at-rest; rejecting secret keys (`secretAccessKey`, `connectionString`, `sasToken`, `accountKey`, `privateKey`, `clientSecret`) in partition validators prevents accidental DB/API credential leaks. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Put all cloud drivers inside `packages/core/src/modules/attachments/` | Bloats core with cloud SDK dependencies, violates the `packages/<provider>` rule in root `AGENTS.md`, and mixes commercial Enterprise code into MIT OSS `packages/core`. |
| Route Cloudflare R2, GCS, and Azure Blob through `@open-mercato/storage-s3` interoperability shims | Azure Blob is not S3-compatible; GCS HMAC interop cannot use GCP Workload Identity / ADC; R2 needs jurisdiction endpoints, `region: 'auto'`, and Enterprise licensing separation. |
| Replace `AttachmentPartition.storageDriver` values (`'local'`, `'s3'`) with mandatory `'open-mercato/local'` migration | Breaking change to existing database rows, API contracts (`BACKWARD_COMPATIBILITY.md` §7–§8), and downstream clients expecting `'local'` / `'s3'`. |
| Store per-partition cloud secret keys directly inside `configJson` | Unencrypted JSONB returned by `GET /api/attachments/partitions` would leak secrets into logs, responses, and browser state. |

## 📝 Delta

### Capability: attachment-storage-providers

#### ADDED Requirement: Pluggable Attachment Storage Provider Contract, Generator, and Fail-Closed Enterprise Gate
The system SHALL allow applications to declare attachment storage providers in `src/providers/attachment-storage.ts`, compile a static manifest via `yarn generate` (`.mercato/generated/attachment-storage-providers.generated.ts`), validate static `openMercato.attachmentStorageDriver` package metadata (`contractVersion: 1`, namespaced `id`, `driverKey`, `mode`, `edition`), and enforce `OM_ENABLE_ENTERPRISE_MODULES=true` fail-closed before loading or instantiating any `edition: 'enterprise'` provider.

##### Scenario: Default local provider resolves without extra configuration
- WHEN a fresh monorepo or `create-app` deployment boots with default `src/providers/attachment-storage.ts`
- THEN `@open-mercato/storage-provider-local` (`open-mercato/local`, `driverKey: 'local'`) is registered as active, and uploads/reads/deletes on `'local'` partitions behave identically to the prior core-embedded local driver

##### Scenario: Enterprise storage provider fails closed when Enterprise is disabled
- WHEN a partition references an `edition: 'enterprise'` provider (`cloudflare-r2`, `gcs`, `azure-blob`, or a third-party Enterprise driver) and `OM_ENABLE_ENTERPRISE_MODULES` is not `true` (under either `OM_ATTACHMENT_STORAGE_POLICY=legacy` or `strict`)
- THEN storage resolution fails closed with `AttachmentStorageConfigurationError('edition_unavailable')` (HTTP 503, redacted) before calling `load()`, `settings()`, or `create()`, and NEVER falls back to local disk

##### Scenario: Secret scrubbing on driver configuration and transport errors
- WHEN a storage driver rejects malformed settings or fails with a transport/SDK error containing URL credentials, SAS `sig=` tokens, `AccountKey=`, `SharedAccessSignature=`, `X-Amz-Signature`, or service-account private keys
- THEN `AttachmentStorageDriverError` scrubs all secrets from `message` and `cause` before logging, telemetry reporting, or HTTP error mapping

##### Scenario: Partition configJson rejects raw cloud secrets
- WHEN a caller submits `POST /api/attachments/partitions` or `PUT /api/attachments/partitions` with secret-bearing keys (`accessKeyId`, `secretAccessKey`, `sessionToken`, `connectionString`, `sasToken`, `accountKey`, `privateKey`, `clientSecret`) inside `configJson`
- THEN the API rejects the request with HTTP `400` and a field error on `configJson` without persisting the payload

#### ADDED Requirement: Three First-Party Enterprise Cloud Storage Drivers
The system SHALL provide three independently installable commercial Enterprise driver packages (`private: true`, `edition: 'enterprise'`, `LICENSE.md`, gated by `OM_ENABLE_ENTERPRISE_MODULES=true`) implementing `AttachmentStorageDriverDefinition` and passing the shared conformance suite (`describeAttachmentStorageDriverContract`):
1. `@open-mercato/enterprise-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`)
2. `@open-mercato/enterprise-storage-gcs` (`open-mercato/gcs`, `driverKey: 'gcs'`)
3. `@open-mercato/enterprise-storage-azure-blob` (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`)

##### Scenario: Cloudflare R2 upload, stream, read, toLocalPath, and delete
- WHEN `open-mercato/cloudflare-r2` is registered, `OM_ENABLE_ENTERPRISE_MODULES=true`, and a partition uses `storageDriver: 'cloudflare-r2'` with valid account/bucket/jurisdiction settings and env credentials
- THEN `store`/`storeStream` upload with SigV4 (`region: 'auto'`, jurisdiction host, `IfNoneMatch: '*'`, multipart streaming with abort-on-failure), `read`/`readStream` enforce tenant+partition key scoping and map missing objects to `object_not_found` (HTTP 404 `STORAGE_FILE_MISSING`), `toLocalPath` streams to a `0700`/`0600` temp file with cleanup, and `deleteStrict`/`deletePendingUpload` remove the object and abort orphaned multipart uploads

##### Scenario: Google Cloud Storage upload, stream, read, toLocalPath, and delete
- WHEN `open-mercato/gcs` is registered, `OM_ENABLE_ENTERPRISE_MODULES=true`, and a partition uses `storageDriver: 'gcs'` with valid bucket settings and ADC/Workload Identity or a `0600` non-symlink key file
- THEN `store`/`storeStream` write with `ifGenerationMatch: 0` create-only precondition and resumable streaming, `read`/`readStream` enforce tenant+partition key scoping and map 404 to `object_not_found`, `toLocalPath` downloads to a `0700`/`0600` temp file with cleanup, and `deleteStrict` deletes the object idempotently

##### Scenario: Azure Blob Storage upload, stream, read, toLocalPath, and delete
- WHEN `open-mercato/azure-blob` is registered, `OM_ENABLE_ENTERPRISE_MODULES=true`, and a partition uses `storageDriver: 'azure-blob'` with valid container settings and Managed Identity/Entra, SAS, connection string, or account key auth
- THEN `store`/`storeStream` upload block blobs with `ifNoneMatch: '*'` create-only precondition and staged block streaming, `read`/`readStream` enforce tenant+partition key scoping and map `BlobNotFound`/404 to `object_not_found`, `toLocalPath` downloads to a `0700`/`0600` temp file with cleanup, and `deleteStrict` deletes the blob idempotently

##### Scenario: Unsafe custody file or SSRF endpoint fails closed
- WHEN a GCS service-account key file has permissions looser than `0600` or is a symlink, or a custom R2/GCS/Azure endpoint targets a private/loopback/link-local/metadata IP without the explicit operator internal-endpoint opt-in
- THEN the driver fails closed (`custody_permissions_unsafe` / `unsafe_endpoint`) before opening the key file or issuing any network request

#### ADDED Requirement: Storage Provider Catalog Discovery API
The system SHALL expose `GET /api/attachments/storage-providers` (requiring `attachments.manage`) returning the sanitized list of registered attachment storage providers with `id`, `driverKey`, `labelKey`, `defaultLabel`, `mode`, `edition`, `status` (`ready` | `enterprise_required` | `disabled` | `misconfigured`), `credentialModes`, `configFields`, and `missingEnv` (env-var names only, zero secret values).

##### Scenario: Catalog reports ready OSS providers and Enterprise-gated providers without leaking secrets
- WHEN an authorized administrator requests `GET /api/attachments/storage-providers` with `local` registered, `s3` disabled, and `cloudflare-r2` registered while `OM_ENABLE_ENTERPRISE_MODULES=false`
- THEN the response lists `local` as `status: 'ready'`, `s3` as `status: 'disabled'` (when registered or known), and `cloudflare-r2` as `status: 'enterprise_required'`, containing zero secret values or raw SDK errors

#### MODIFIED Requirement: Attachment Partition Storage Driver Validation, Resolution, and Historical Record Routing
The system SHALL widen `AttachmentPartition` storage driver validation from the closed `'local' | 's3'` enum to any registered and active provider `driverKey` (or canonical `id`, normalized to `driverKey`), preserve `'local'` as default and `'s3'` with identical `OM_ENABLE_STORAGE_S3` and Integration Marketplace semantics, resolve reads/deletes/OCR/structure/staging via the attachment record's persisted `storageDriver` (`resolveForAttachmentRecord`), and resolve/validate storage before metadata removal in all attachment deletion routes including warranty portal attachments.

##### Scenario: Legacy local and S3 partitions remain unchanged
- WHEN existing `'local'` and `'s3'` partitions (with `OM_ENABLE_STORAGE_S3=true` and either Integration Marketplace or `credentialsEnvPrefix` config) are listed, updated, uploaded to, read from, or deleted
- THEN behavior, object key paths, strict validation rules, and API response shapes remain backward-compatible

##### Scenario: Historical local attachment remains readable after switching partition to a cloud provider
- WHEN an attachment was uploaded while partition `documents` used `storageDriver: 'local'` and an administrator later updates partition `documents` to `storageDriver: 'gcs'`
- THEN new uploads to `documents` write to `gcs` and stamp `attachment.storageDriver = 'gcs'`, while reading or deleting the historical `'local'` attachment resolves via `attachment.storageDriver === 'local'` and succeeds

##### Scenario: Populated remote partition retains its storage binding
- WHEN a scoped partition holds a remote attachment or an unresolved upload reservation and an administrator submits a same-driver bucket, container, endpoint, path-prefix, or credential-source change
- THEN the partition API returns `409 ATTACHMENT_STORAGE_BINDING_IN_USE`, preserves the original binding, and existing objects remain readable and deletable. A metadata-only edit succeeds, and a binding edit on an empty partition can change the binding once no dependent rows or reservations remain.

##### Scenario: Removing a registered Enterprise provider fails closed
- WHEN an attachment and its partition use a third-party Enterprise provider, the operator replaces the registration with a retired-key entry and regenerates the manifest, and the app restarts under `OM_ATTACHMENT_STORAGE_POLICY=legacy`
- THEN upload, read and delete fail with `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` and reason `unknown_driver`, with zero local storage calls and no attachment metadata removed. The synchronous compatibility resolver throws `unknown_driver` for the same key before I/O.

##### Scenario: Legacy consumers retain fallback during the bridge release
- GIVEN a pre-upgrade partition and attachment with an unresolved legacy key, known local bytes, and no active or retired manifest entry for that key
- WHEN a pre-upgrade consumer calls the unchanged synchronous factory signature, or an attachment route resolves the historical data under `legacy`
- THEN the existing local fallback continues during the bridge release, with a redacted deprecation warning. Under `strict` these lookups return `unknown_driver`. Creating a partition or changing its driver to the same unresolved key is rejected under either policy.
- WHEN the consumer switches to explicit `local` and the operator reconciles the historical records to their verified local binding
- THEN the consumer and the reconciled records work under `strict`.

##### Scenario: Missing object error semantics hold across all cloud drivers
- WHEN `GET /api/attachments/file/{id}` reads an attachment whose backing object was deleted in Local, S3, Cloudflare R2, GCS, or Azure Blob
- THEN the route returns HTTP `404` with `{ error: "File not available", code: "STORAGE_FILE_MISSING" }`

Frozen by: `packages/core/src/modules/attachments/lib/drivers/__tests__/driverFactory.test.ts`, `packages/core/src/modules/attachments/lib/drivers/__tests__/localDriver.test.ts`, `packages/core/src/modules/attachments/lib/drivers/__tests__/storageValidation.test.ts`, `packages/core/src/modules/attachments/api/file/[id]/__tests__/route.test.ts`, `packages/core/src/modules/attachments/api/partitions/__tests__/route.test.ts`, `packages/storage-s3/src/modules/storage_s3/__tests__/s3-driver.test.ts`, `packages/storage-s3/src/modules/storage_s3/__tests__/storage-validation.test.ts`

#### MODIFIED Requirement: Dynamic Partition Storage Driver Selection UI
The `Settings → Storage → Attachment partitions` dialog (`AttachmentPartitionSettings`) SHALL dynamically list all registered storage providers from the server-supplied catalog, render provider-specific non-secret configuration fields and credential source choices, display `Enterprise` / unavailable warning disclosures when a partition references an inactive or Enterprise-gated provider, warn before changing the driver of an existing partition, and preserve optimistic locking (`updatedAt` / `surfaceRecordConflict`) and 5-locale i18n.

##### Scenario: Selecting an Enterprise cloud provider in the partition dialog
- WHEN `open-mercato/cloudflare-r2` is registered and `OM_ENABLE_ENTERPRISE_MODULES=true` and an administrator creates or edits a partition
- THEN the Storage Driver selector includes `Cloudflare R2` with an `Enterprise` badge, renders R2-specific non-secret fields (bucket, jurisdiction, path prefix, optional `credentialsEnvPrefix`), and saves `storageDriver: 'cloudflare-r2'` + validated `configJson`

##### Scenario: Editing a partition whose Enterprise provider is currently inactive
- WHEN an existing partition uses `storageDriver: 'gcs'` and `OM_ENABLE_ENTERPRISE_MODULES=false`
- THEN opening the Edit dialog displays a warning `Alert` explaining that Enterprise modules must be enabled (or another available driver selected), disables the Save button while the unavailable driver remains selected, and allows switching to an available driver without data loss

Frozen by: `packages/core/src/modules/attachments/components/__tests__/AttachmentPartitionSettings.test.tsx` (to be added in Phase 1 characterization step before UI refactor) and existing `packages/core/src/modules/attachments/__integration__/TC-ATT-030-partition-organization-scope.spec.ts`

## 📝 Architecture

```mermaid
flowchart TD
  subgraph AppRegistry["App Registry (same pattern as cache/queue/kms/backup-storage/ocr)"]
    ProvFile["NEW: apps/mercato/src/providers/attachment-storage.ts\n(+ create-app/template synced via yarn template:sync:fix)"]
    Gen["NEW: yarn generate ->\n.mercato/generated/attachment-storage-providers.generated.ts"]
    Bootstrap["MODIFIED: bootstrap-common.ts + dynamicLoader.ts"]
    ProvFile --> Gen --> Bootstrap
  end

  subgraph SharedContract["OSS Primitive-Only Contract (zero core/enterprise imports)"]
    Contract["NEW: @open-mercato/shared/lib/storage/attachment-storage-driver"]
  end

  subgraph CoreHost["Attachments Core Host (@open-mercato/core)"]
    Host["NEW: lib/drivers/storageHost.ts\n(catalog, edition gate, lazy loader, cache)"]
    Factory["MODIFIED: StorageDriverFactory\n(+ resolveForAttachmentRecord, validation)"]
    Legacy["EXISTING: LegacyPublicStorageDriver (read-only)"]
    Routes["EXISTING (updated): api/*, attachmentService, workers/*, cli"]
    UI["MODIFIED: config/attachments/page.tsx +\nAttachmentPartitionSettings + PartitionStorageDriverSection"]
    Host --> Factory
    Factory --> Legacy
    Routes --> Factory
    UI --> Host
  end

  subgraph OssDrivers["MIT OSS Provider Packages"]
    LocalPkg["NEW (MIT, default enabled): @open-mercato/storage-provider-local"]
    S3Pkg["EXISTING (MIT, aligned): @open-mercato/storage-s3"]
  end

  subgraph EnterpriseDrivers["Private Enterprise Packages (OM_ENABLE_ENTERPRISE_MODULES=true)"]
    Kit["NEW (private): @open-mercato/enterprise-storage-kit"]
    R2["NEW (private): @open-mercato/enterprise-storage-cloudflare-r2"]
    GCS["NEW (private): @open-mercato/enterprise-storage-gcs"]
    Azure["NEW (private): @open-mercato/enterprise-storage-azure-blob"]
    R2 --> Kit
    GCS --> Kit
    Azure --> Kit
  end

  subgraph Downstream["Downstream Consumers (existing, via DI storageDriverFactory)"]
    Portal["warranty_claims & staff portal attachments"]
    Workers["OCR, document-structure, quota-recovery"]
    EntModules["enterprise: data_exit & agent_orchestrator"]
  end

  ProvFile --> Contract
  Bootstrap --> Contract
  Host --> Contract
  LocalPkg --> Contract
  S3Pkg --> Contract
  Kit --> Contract
  Host -.default load.-> LocalPkg
  Host -.opt-in load.-> S3Pkg
  Host -.enterprise-gated lazy load.-> R2
  Host -.enterprise-gated lazy load.-> GCS
  Host -.enterprise-gated lazy load.-> Azure
  Downstream --> Factory
```

**Architecture takeaway:** `@open-mercato/shared/lib/storage/attachment-storage-driver` is strictly primitive-only (zero imports from `@open-mercato/core` or `@open-mercato/enterprise`), allowing the CLI generator, `core`, OSS drivers (`storage-provider-local`, `storage-s3`), and private Enterprise drivers (`enterprise-storage-*`) to share one STABLE v1 contract. `@open-mercato/storage-provider-local` is extracted from core and enabled by default in `src/providers/attachment-storage.ts`, while Enterprise providers remain strictly opt-in, `private: true`, and fail-closed on `OM_ENABLE_ENTERPRISE_MODULES !== true`.

### Module & Package Placement

| Package / Path | Role | License / Visibility |
|---|---|---|
| `packages/shared/src/lib/storage/attachment-storage-driver.ts` | Contract v1 types, `defineAttachmentStorageDriver`, `defineAttachmentStorageProviderRegistration`, `AttachmentStorageDriverError` (secret scrubbing + bundle-safe marker), `globalThis[Symbol.for(...)]` manifest loader/cache, SSRF/key-scope/config-field helper types | MIT OSS (`@open-mercato/shared/lib/storage/attachment-storage-driver`) |
| `packages/shared/src/lib/storage/testing/conformance.ts` | Reusable `describeAttachmentStorageDriverContract()` Jest conformance suite (also re-exported/extended by `enterprise-storage-kit`) | MIT OSS (`@open-mercato/shared/lib/storage/testing`) |
| `packages/storage-provider-local/` | Extracted local filesystem attachment storage driver (`open-mercato/local`, `driverKey: 'local'`), default-enabled in app & template | MIT OSS (`publishConfig.access = "public"`) |
| `packages/storage-s3/` | Existing S3 module & driver aligned to `openMercato.attachmentStorageDriver` (`open-mercato/s3`, `driverKey: 's3'`, `edition: 'oss'`) with 100% BC | MIT OSS (`publishConfig.access = "public"`) |
| `packages/enterprise-storage-kit/` | Shared SigV4 streaming client (R2/S3-compat), SSRF endpoint validator (DNS + IPv4/IPv6 + redirect block), canonical tenant+partition key-scope helpers, `0600` non-symlink custody validator, Enterprise activation guard, streaming temp-file helper | Commercial Enterprise (`private: true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `LICENSE.md`) |
| `packages/enterprise-storage-cloudflare-r2/` | Cloudflare R2 driver (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`, `edition: 'enterprise'`) | Commercial Enterprise (`private: true`, `LICENSE.md`) |
| `packages/enterprise-storage-gcs/` | Google Cloud Storage driver (`open-mercato/gcs`, `driverKey: 'gcs'`, `edition: 'enterprise'`) | Commercial Enterprise (`private: true`, `LICENSE.md`) |
| `packages/enterprise-storage-azure-blob/` | Azure Blob Storage driver (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`, `edition: 'enterprise'`) | Commercial Enterprise (`private: true`, `LICENSE.md`) |
| `packages/enterprise/README.md` | Documents the Enterprise Cloud Attachment Storage providers alongside existing Enterprise Infrastructure Drivers and links each package's `LICENSE.md` | Commercial Enterprise docs |
| `packages/core/src/modules/attachments/lib/drivers/{storageHost,driverFactory,storageValidation,localDriver,types,index}.ts` | Host runtime, catalog snapshot, Enterprise gate, `resolveForAttachmentRecord`, deprecated `LocalStorageDriver` re-export bridge | MIT OSS (`@open-mercato/core`) |
| `packages/core/src/modules/attachments/api/storage-providers/route.ts` | `GET /api/attachments/storage-providers` sanitized catalog endpoint (`attachments.manage`) | MIT OSS (`@open-mercato/core`) |
| `packages/core/src/modules/attachments/api/partitions/route.ts` + `data/validators.ts` + `api/openapi.ts` | Widened driver key validation, secret-key rejection on `configJson`, optimistic locking verification on `PUT`/`DELETE` | MIT OSS (`@open-mercato/core`) |
| `packages/core/src/modules/attachments/backend/config/attachments/page.tsx` + `components/{AttachmentPartitionSettings,PartitionStorageDriverSection}.tsx` | Dynamic storage provider selector, per-provider config fields, Enterprise/unavailable disclosures | MIT OSS (`@open-mercato/core`) |
| `packages/cli/src/lib/generators/attachment-storage-providers.ts` (+ `generators/index.ts`, `mercato.ts`, `generate-watch-{plan,runner,structure}.ts`) | `yarn generate` manifest emitter for `src/providers/attachment-storage.{ts,js}` → `.mercato/generated/attachment-storage-providers.generated.ts` | MIT OSS (`@open-mercato/cli`) |
| `packages/shared/src/lib/bootstrap/dynamicLoader.ts` | `loadAttachmentStorageProviderManifestFromAppRoot()` mirroring `loadBackupStorageProviderManifestFromAppRoot()` | MIT OSS (`@open-mercato/shared`) |
| `apps/mercato/src/providers/attachment-storage.ts` + `packages/create-app/template/src/providers/attachment-storage.ts` | App-owned static provider registrations with `@open-mercato/storage-provider-local` enabled by default; synced via `yarn template:sync:fix` (`SYNC_FOLDERS` already includes `'providers'`) | App & starter template |
| `apps/mercato/src/bootstrap-common.ts` + `packages/create-app/template/src/bootstrap-common.ts` | Wires `setAttachmentStorageProviderManifestLoader(...)` alongside cache/queue/KMS/backup-storage loaders (manually mirrored in both files) | App & starter template |
| `Dockerfile` + `docker/scripts/dev-entrypoint.sh` + `docker-compose.fullapp.dev.yml` + `starters/docker/compose.fullapp.dev.yml` + `scripts/__tests__/dockerfile-runtime-copy.test.mjs` | 3-stage `package.json` manifest copies for every new workspace package (`storage-provider-local`, `enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`) and dev dist-volume seeding for default-enabled `storage-provider-local` | Build & Docker infra |
| `scripts/ci/enterprise-contribution-guard.ts` + `scripts/__tests__/enterprise-contribution-guard.test.ts` + `CONTRIBUTING.md` | Extends the Enterprise contribution allowlist guard from `packages/enterprise/` to `packages/enterprise-*/` (covering `enterprise-storage-*`, `enterprise-backup-storage-*`, and `enterprise-queue-*`) | CI governance |

### Enterprise Packaging & Licensing Contract

Every added commercial Enterprise attachment storage package MUST use the `packages/enterprise-storage-<slug>/` directory and `@open-mercato/enterprise-storage-<slug>` npm package name (`kit`, `cloudflare-r2`, `gcs`, `azure-blob`), matching the repository's `packages/enterprise-*` naming convention (`enterprise-queue-*`, `enterprise-backup-storage-*`).

Every `packages/enterprise-storage-*` package (`kit`, `cloudflare-r2`, `gcs`, `azure-blob`) MUST declare:
1. `"name": "@open-mercato/enterprise-storage-<slug>"`
2. `"private": true`
3. `"license": "SEE LICENSE IN LICENSE.md"`
4. `"publishConfig": { "access": "restricted" }`
5. `"repository": { "type": "git", "url": "https://github.com/open-mercato/open-mercato", "directory": "packages/enterprise-storage-<slug>" }`
6. `"exports"` exposing `"."` (`{ "types": "./src/index.ts", "default": "./dist/index.js" }`) and `"./package.json": "./package.json"` (plus `"./conformance"` on `@open-mercato/enterprise-storage-kit`, mirroring `@open-mercato/enterprise-backup-storage-kit`)
7. `"openMercato": { "attachmentStorageDriver": { "contractVersion": 1, "id": "open-mercato/<name>", "driverKey": "<key>", "mode": "remote", "edition": "enterprise", ... } }` on every driver package (`cloudflare-r2`, `gcs`, `azure-blob`; omitted on `kit`, which is a helper library)
8. A package-root `LICENSE.md` matching `packages/enterprise-queue-sqs/LICENSE.md` / `packages/enterprise-queue-kit/LICENSE.md` (commercial software notice naming `@open-mercato/enterprise-storage-<slug>`, developer-only evaluation allowance, prohibition on production/commercial use/redistribution/modification without a commercial license, and a link to `packages/enterprise/README.md`)
9. An entry in `packages/enterprise/README.md` (under **Enterprise Scalability Toolkit**, documenting `@open-mercato/enterprise-storage-{cloudflare-r2,gcs,azure-blob}`, their activation flag `OM_ENABLE_ENTERPRISE_MODULES=true`, and setup/licensing links)
10. **Zero imports or dependencies from any `private: true` `packages/enterprise-*` package into OSS packages** (`@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/cli`, `@open-mercato/storage-provider-local`, `@open-mercato/storage-s3`, or `packages/create-app/template/package.json.template`)
11. **Runtime fail-closed gate**: Both `storageHost.ts` (before calling `registration.load()`, `registration.settings()`, or `driver.create()`) AND the driver package's own `create()` function check `parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false) === true`, throwing `AttachmentStorageDriverError('edition_unavailable')` whenever Enterprise is off.

### Monorepo Docker Wiring & Enterprise Contribution Guard

1. **Docker 3-stage manifest registration (`Dockerfile`)**: `scripts/__tests__/dockerfile-runtime-copy.test.mjs` requires every workspace package under `packages/*` to copy its `package.json` before `yarn install --immutable` (in `builder` and `dev-build`) and before `RUN yarn workspaces focus @open-mercato/app --production` (in `runner`). Accordingly:
   - Phase 2 adds `packages/storage-provider-local/package.json` to all three stages (`builder`, `dev-build`, `runner`), stages `COPY --from=dev-build /app/packages/storage-provider-local/dist /opt/prebuilt/dist/storage-provider-local` in `dev`, appends `storage-provider-local` to `seed_prebuilt()` in `docker/scripts/dev-entrypoint.sh`, and declares + mounts `pkg_storage_provider_local_dist:/app/packages/storage-provider-local/dist` on both `app` and `mcp` in `docker-compose.fullapp.dev.yml` and `starters/docker/compose.fullapp.dev.yml` (mirroring `queue-provider-local`).
   - Phases 4–5 add `packages/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}/package.json` to all three `Dockerfile` stages (`builder`, `dev-build`, and `runner` before `yarn workspaces focus`) and extend `scripts/__tests__/dockerfile-runtime-copy.test.mjs` to assert `enterprise-storage-*` production-focus coverage alongside `enterprise-queue-*`.
2. **Enterprise Contribution Guard (`scripts/ci/enterprise-contribution-guard.ts`)**: Today `ENTERPRISE_PREFIX` in `scripts/ci/enterprise-contribution-guard.ts` only guards `packages/enterprise/`. Before or alongside Phase 4 (when `packages/enterprise-storage-*` packages are added), extend `enterprise-contribution-guard.ts` (with unit tests in `scripts/__tests__/enterprise-contribution-guard.test.ts` and a matching policy note in `CONTRIBUTING.md`) to guard `packages/enterprise/` and `packages/enterprise-*/` (`enterprise-storage-*`, `enterprise-backup-storage-*`, `enterprise-queue-*`) under the same allowlisted-contributor policy.

### Downstream Consumer Integration Matrix

Every existing caller of `storageDriverFactory` or `LocalStorageDriver` across the monorepo was audited and mapped:

| Consumer | File(s) | Current behavior | Target behavior in this spec |
|---|---|---|---|
| Public upload / delete API | `packages/core/src/modules/attachments/api/route.ts` | Uses `resolveForPartition` for POST and DELETE; wraps with `withAttachmentStorageErrors`. | POST continues using `resolveForPartition` and stamps `attachment.storageDriver = driver.key`. DELETE uses `resolveForAttachmentRecord(record, scope)` inside the transaction before removal. |
| File download API | `packages/core/src/modules/attachments/api/file/[id]/route.ts` | Uses `resolveForPartition`; maps `ENOENT`/`NoSuchKey`/`NotFound` to 404 `STORAGE_FILE_MISSING`. | Uses `resolveForAttachmentRecord(attachment, scope)`; extends `MISSING_STORAGE_OBJECT_CODES` with `object_not_found` and `BlobNotFound` (and checks `isAttachmentStorageDriverError(err) && err.code === 'object_not_found'`). |
| Image resize / thumbnail API | `packages/core/src/modules/attachments/api/image/[id]/[[...slug]]/route.ts` | Uses `resolveForPartition` + `driver.read()`; caches thumbnails locally in `storage/.cache/thumbnails/`. | Uses `resolveForAttachmentRecord(attachment, scope)`; keeps local thumbnail cache unchanged; maps missing object to 404. |
| Library delete API | `packages/core/src/modules/attachments/api/library/[id]/route.ts` | Preflights `resolveForPartition`, then resolves inside reference-count lock transaction. | Preflights and resolves with `resolveForAttachmentRecord(record, scope)`; preserves no-reference-lock fast-fail guarantee. |
| Scoped upload & `attachmentService` | `packages/core/src/modules/attachments/lib/{scoped-upload-service,attachment-service}.ts` | Uses `resolveForPartition`, `prepareStoragePath`, `store`, `toLocalPath`, `deleteStrict`. | Uploads stamp `uploadDriver.key`; reads/deletes use `resolveForAttachmentRecord`; `quota_target_exists` recognizes `AttachmentStorageDriverError('object_already_exists')` in addition to `EEXIST`/`PreconditionFailed`. |
| Quota recovery worker | `packages/core/src/modules/attachments/workers/quota-recovery.ts` | Queries by `storage_driver` + `storage_path`, resolves via `resolveForPartition`, calls `deleteStrict`. | Uses `resolveForAttachmentRecord({ partitionCode: claimed.partitionCode, storageDriver: claimed.storageDriver }, scope)` and invokes `deletePendingUpload?.() ?? deleteStrict?.() ?? delete()` so aborted multipart uploads on S3/R2/GCS/Azure are cleaned up too! |
| OCR & Document Structure workers | `packages/core/src/modules/attachments/workers/{ocr,document-structure}.ts` | Calls `resolveForPartition` + `toLocalPath()` / `read()`. | Calls `resolveForAttachmentRecord(attachment, scope)` + `toLocalPath()` / `readStream()` with guaranteed `cleanup()` in `finally`. |
| Attachments CLI | `packages/core/src/modules/attachments/cli.ts` | Resolves `storageDriverFactory` from DI container and deletes via `resolveForPartition`. | Ensures provider manifest is loaded in CLI bootstrap (`bootstrap-common.ts` / `dynamicLoader.ts`) and uses `resolveForAttachmentRecord`. |
| Warranty portal attachments | `packages/core/src/modules/warranty_claims/api/portal/attachments/route.ts` | `deletePortalAttachment` deletes DB record BEFORE resolving storage; lacks `withAttachmentStorageErrors` (pre-existing defect tracked in #7941). | Routes storage lookup through `resolveForAttachmentRecord` and maps `AttachmentStorageConfigurationError` to localized 503; aligns deletion order (resolve/validate before `removeAttachmentRecord`) explicitly referencing #7941 so Enterprise/strict rejections never orphan bytes. |
| Staff portal ticket attachments | `packages/core/src/modules/staff/api/portal/support-tickets/[id]/attachments/route.ts` | Resolves `storageDriverFactory` from DI. | Routes reads/deletes through `resolveForAttachmentRecord` and wraps storage config errors cleanly. |
| Messages email sender & AI assistant parts | `packages/core/src/modules/messages/lib/email-sender.ts`, `packages/ai-assistant/src/modules/ai_assistant/lib/attachment-parts.ts` | Reads attachment bytes via `storageDriverFactory`. | Uses `resolveForAttachmentRecord` (transparently supports R2, GCS, Azure Blob). |
| Excel sync upload storage | `packages/core/src/modules/sync_excel/lib/upload-storage.ts` | Uses partition `storageDriver` and `storageDriverFactory`. | Works automatically through `StorageDriverFactory` + `resolveForAttachmentRecord`; preserves private-partition scoping. |
| Data Exit Kit (Enterprise) | `packages/enterprise/src/modules/data_exit/lib/{runService,runtime,partStorage}.ts` | Ensures `data_exit` partition (`storageDriver: 'local'` default), uses `resolveForPartition` + `storeStream` / `readStream` / `deletePendingUpload`. | Works transparently on any configured partition driver (Local, S3, R2, GCS, Azure Blob) because every driver implements `storeStream`, `readStream`, `deleteStrict`, and `deletePendingUpload`. Attachment export reader uses `resolveForAttachmentRecord`. |
| Agent Orchestrator stager (Enterprise) | `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/attachmentStager.ts` | Calls `factory.resolveForPartition(attachment.partitionCode, scope)` + `driver.read()`. | Updates to `resolveForAttachmentRecord` (falling back to `resolveForPartition` on minimal test mocks) so agents can stage attachments from Local, S3, R2, GCS, or Azure Blob seamlessly. |

## 📝 Data Model

**No database tables, columns, or schema migrations are required.** Both existing entities already carry the exact columns needed:

- `attachment_partitions` (`AttachmentPartition`):
  - `storage_driver` (`text`, default `'local'`) — stores the canonical `driverKey` (`'local'`, `'s3'`, `'cloudflare-r2'`, `'gcs'`, `'azure-blob'`, or a registered third-party driver key).
  - `config_json` (`jsonb`, nullable) — stores **non-secret** per-partition provider configuration only (e.g., `bucket`, `container`, `pathPrefix`, `region`, `jurisdiction`, `endpoint`, `forcePathStyle`, `credentialsEnvPrefix`).
  - `tenant_id`, `organization_id`, `updated_at`, `created_at` — unchanged; existing tenant/organization scoping and optimistic locking (`updated_at`) remain intact.
- `attachments` (`Attachment`):
  - `storage_driver` (`text`, default `'local'`) — stamped at upload time from the resolved `driver.key`, enabling per-record driver resolution (`resolveForAttachmentRecord`) even after a partition switches drivers.
  - `storage_path` (`text`) — canonical object key or relative path (for cloud drivers: `{pathPrefix}{partitionCode}/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>`; for local driver: `org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>`).
  - `tenant_id`, `organization_id` — unchanged; strict tenant/org isolation enforced at both DB query and storage-key validation layers.

**Zero-Secret `config_json` Invariant:**
Because `attachment_partitions.config_json` is unencrypted JSONB serialized in `GET /api/attachments/partitions`, partition create/update validators reject any payload containing forbidden secret key names (case-insensitive match on `accessKeyId`, `secretAccessKey`, `sessionToken`, `connectionString`, `sasToken`, `accountKey`, `privateKey`, `clientSecret`, `password`, `token`, `apiKey`, `credentialsJson`). Cloud credentials always live in either:
1. Deployment environment / workload identity / `0600` key file referenced by provider `settings(env)` or `credentialsEnvPrefix`, OR
2. Encrypted Integration Marketplace records (`integration_credentials`, encrypted via `defaultEncryptionMaps` / `tenantEncryptionService`) resolved server-side by an optional credential enhancer (as `@open-mercato/storage-s3` already does).

## 📝 API Contracts & Provider SDK Contract

### 1. Driver Package Metadata (`package.json`)

Every npm attachment storage provider package declares static metadata under `openMercato.attachmentStorageDriver` so `yarn generate`, `storageHost.ts`, and `GET /api/attachments/storage-providers` can validate compatibility and inspect required env vars **without** importing the driver entrypoint:

```json
{
  "name": "@open-mercato/enterprise-storage-cloudflare-r2",
  "version": "0.11.0",
  "private": true,
  "license": "SEE LICENSE IN LICENSE.md",
  "publishConfig": { "access": "restricted" },
  "repository": {
    "type": "git",
    "url": "https://github.com/open-mercato/open-mercato",
    "directory": "packages/enterprise-storage-cloudflare-r2"
  },
  "type": "module",
  "main": "./dist/index.js",
  "types": "./src/index.ts",
  "exports": {
    ".": { "types": "./src/index.ts", "default": "./dist/index.js" },
    "./package.json": "./package.json"
  },
  "openMercato": {
    "attachmentStorageDriver": {
      "contractVersion": 1,
      "id": "open-mercato/cloudflare-r2",
      "driverKey": "cloudflare-r2",
      "mode": "remote",
      "edition": "enterprise",
      "labelKey": "attachments.storageProviders.cloudflareR2.label",
      "defaultLabel": "Cloudflare R2",
      "credentialModes": ["env"],
      "configFields": [
        {
          "key": "bucket",
          "type": "text",
          "required": false,
          "labelKey": "attachments.partitions.form.bucketLabel",
          "defaultLabel": "Bucket override (optional)"
        },
        {
          "key": "jurisdiction",
          "type": "select",
          "required": false,
          "labelKey": "attachments.partitions.form.jurisdictionLabel",
          "defaultLabel": "Jurisdiction",
          "options": [
            { "value": "default", "labelKey": "attachments.storageProviders.cloudflareR2.jurisdiction.default", "defaultLabel": "Default (Global)" },
            { "value": "eu", "labelKey": "attachments.storageProviders.cloudflareR2.jurisdiction.eu", "defaultLabel": "EU" },
            { "value": "fedramp", "labelKey": "attachments.storageProviders.cloudflareR2.jurisdiction.fedramp", "defaultLabel": "FedRAMP" }
          ]
        },
        {
          "key": "pathPrefix",
          "type": "text",
          "required": false,
          "labelKey": "attachments.partitions.form.pathPrefixLabel",
          "defaultLabel": "Path prefix (optional)"
        },
        {
          "key": "credentialsEnvPrefix",
          "type": "text",
          "required": false,
          "superAdminOrAllowlistedOnly": true,
          "labelKey": "attachments.partitions.form.credentialsEnvPrefixLabel",
          "defaultLabel": "Credentials env prefix (optional)"
        }
      ],
      "requiredEnv": [
        {
          "envVar": "OM_STORAGE_R2_ACCOUNT_ID",
          "hintKey": "attachments.storageProviders.cloudflareR2.env.accountId",
          "defaultHint": "Cloudflare account ID for the R2 storage endpoint"
        },
        {
          "envVar": "OM_STORAGE_R2_ACCESS_KEY_ID",
          "hintKey": "attachments.storageProviders.cloudflareR2.env.accessKeyId",
          "defaultHint": "Cloudflare R2 S3-API access key ID"
        },
        {
          "envVar": "OM_STORAGE_R2_SECRET_ACCESS_KEY",
          "hintKey": "attachments.storageProviders.cloudflareR2.env.secretAccessKey",
          "defaultHint": "Cloudflare R2 S3-API secret access key"
        }
      ]
    }
  }
}
```

Rules enforced by `validateAttachmentStorageDriverPackageMetadata()`:
- `contractVersion === 1`.
- `id` matches `/^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/`.
- Reserved namespace `open-mercato/*` is permitted **only** for `@open-mercato/*` packages (`FIRST_PARTY_PACKAGE_SCOPE`).
- `driverKey` matches `/^[a-z0-9][a-z0-9._:/-]{0,127}$/` and MUST NOT be `'legacyPublic'` (reserved internal read-only driver).
- `mode` is `'local' | 'remote'`; `edition` is `'oss' | 'enterprise'`.
- `configFields` (optional static array of non-secret field descriptors) is validated statically from `package.json`, so `GET /api/attachments/storage-providers` and `/backend/config/attachments` render provider fields **without** ever calling `registration.load()`. For `status: 'enterprise_required'` or `'disabled'` providers, `GET /api/attachments/storage-providers` returns `configFields: []` (only labels, status, and `missingEnv` hints) so inactive Enterprise packages are never evaluated or exposed for configuration.

### 2. Core Driver Contract (`@open-mercato/shared/lib/storage/attachment-storage-driver` — STABLE v1, primitive-only)

```ts
import type { Readable } from 'node:stream'

export const ATTACHMENT_STORAGE_DRIVER_CONTRACT_VERSION = 1 as const
export const ATTACHMENT_STORAGE_RESERVED_NAMESPACE = 'open-mercato' as const
export const ATTACHMENT_STORAGE_FIRST_PARTY_SCOPE = '@open-mercato/' as const

export type AttachmentStorageMode = 'local' | 'remote'
export type AttachmentStorageEdition = 'oss' | 'enterprise'
export type AttachmentStorageCredentialMode = 'none' | 'env' | 'integration' | 'workload_identity'

/** ADDITIVE-ONLY error code union */
export type AttachmentStorageDriverErrorCode =
  | 'not_registered'
  | 'incompatible_driver'
  | 'invalid_settings'
  | 'invalid_partition_config'
  | 'edition_unavailable'
  | 'provider_disabled'
  | 'custody_permissions_unsafe'
  | 'unsafe_endpoint'
  | 'scope_violation'
  | 'path_traversal'
  | 'auth_failed'
  | 'permission_denied'
  | 'object_not_found'
  | 'object_already_exists'
  | 'upload_failed'
  | 'download_failed'
  | 'delete_failed'
  | 'probe_failed'
  | 'timeout'

export interface AttachmentStorageEnvHint {
  readonly envVar: string
  readonly hintKey?: string
  readonly defaultHint: string
}

export interface AttachmentStorageConfigFieldDescriptor {
  readonly key: string
  readonly type: 'text' | 'url' | 'boolean' | 'select'
  readonly required?: boolean
  readonly superAdminOrAllowlistedOnly?: boolean
  readonly labelKey: string
  readonly defaultLabel: string
  readonly placeholderKey?: string
  readonly defaultPlaceholder?: string
  readonly helpKey?: string
  readonly defaultHelp?: string
  readonly options?: ReadonlyArray<{ readonly value: string; readonly labelKey: string; readonly defaultLabel: string }>
  readonly credentialModes?: readonly AttachmentStorageCredentialMode[]
}

export interface AttachmentStorageDriverLogger {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

export interface AttachmentStorageDriverScope {
  readonly tenantId: string
  readonly organizationId: string
}

export interface AttachmentStorageCapabilities {
  readonly streamingUpload: boolean
  readonly streamingDownload: boolean
  readonly conditionalCreateOnly: boolean
  readonly signedUrls: boolean
  readonly listObjects: boolean
  readonly pendingUploadCleanup: boolean
}

export interface AttachmentStorageDriverHost {
  readonly logger: AttachmentStorageDriverLogger
  readonly env: Record<string, string | undefined>
  readonly scope?: AttachmentStorageDriverScope | null
  readonly partitionCode?: string
}

/** Compatible superset of core's existing StorageDriver interface */
export interface AttachmentStorageDriverInstance {
  readonly key: string
  readonly providerId: string
  readonly capabilities: AttachmentStorageCapabilities
  prepareStoragePath(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
  }): string
  store(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    buffer: Buffer
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }>
  storeStream?(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    stream: Readable
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }>
  read(partitionCode: string, storagePath: string): Promise<{ buffer: Buffer; contentType?: string }>
  readStream?(partitionCode: string, storagePath: string): Promise<Readable>
  delete(partitionCode: string, storagePath: string): Promise<void>
  deleteStrict(partitionCode: string, storagePath: string): Promise<void>
  deletePendingUpload?(partitionCode: string, storagePath: string): Promise<void>
  toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }>
  getSignedUrl?(input: {
    storagePath: string
    operation: 'upload' | 'download'
    expiresInSeconds?: number
    contentType?: string
    contentLength?: number
    createOnly?: boolean
  }): Promise<string>
  listObjects?(input: {
    prefix: string
    maxKeys?: number
    continuationToken?: string
  }): Promise<{
    files: Array<{ key: string; size: number; lastModified: Date }>
    truncated: boolean
    nextContinuationToken?: string
  }>
  probe?(signal?: AbortSignal): Promise<{ ok: boolean; code?: AttachmentStorageDriverErrorCode; detail?: string }>
  close?(): Promise<void>
}

export interface AttachmentStorageDriverDefinition<TSettings = unknown, TPartitionConfig = Record<string, unknown>> {
  readonly contractVersion: typeof ATTACHMENT_STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly driverKey: string
  readonly mode: AttachmentStorageMode
  readonly edition: AttachmentStorageEdition
  readonly capabilities: AttachmentStorageCapabilities
  readonly configFields?: readonly AttachmentStorageConfigFieldDescriptor[]
  readonly settingsSchema: {
    safeParse(input: unknown):
      | { success: true; data: TSettings }
      | { success: false; error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> } }
  }
  readonly partitionConfigSchema: {
    safeParse(input: unknown):
      | { success: true; data: TPartitionConfig }
      | { success: false; error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> } }
  }
  /** Synchronous purity-preserving validator used by OM_ATTACHMENT_STORAGE_POLICY=strict */
  validatePartitionConfig(context: {
    readonly config: Readonly<Record<string, unknown>>
    readonly settings: TSettings
    readonly partitionCode?: string
    readonly scope?: Readonly<AttachmentStorageDriverScope>
    readonly stage: 'configured' | 'resolved'
  }): boolean
  create(
    input: {
      readonly settings: TSettings
      readonly partitionConfig: TPartitionConfig
      readonly rawPartitionConfig: Readonly<Record<string, unknown>>
    },
    host: AttachmentStorageDriverHost,
  ): Promise<AttachmentStorageDriverInstance> | AttachmentStorageDriverInstance
}
```

- **Global state (`Symbol.for`)**: Manifest loader and cache live on `globalThis[Symbol.for('@open-mercato/shared/attachment-storage-provider-manifest')]`, surviving Next.js server-bundle chunk duplication identically to `backup-storage-driver.ts` and `driverFactory.ts`.
- **Error class & secret scrubbing**: `AttachmentStorageDriverError` carries a bundle-safe `Symbol.for('@open-mercato/AttachmentStorageDriverError')` marker, `code: AttachmentStorageDriverErrorCode`, `missing: readonly string[]`, and scrubs URL userinfo, SAS query parameters (`sig`, `signature`, `se`, `sp`, `sv`, `sr`, `st`, `token`, `access_token`, `X-Amz-Signature`, `X-Amz-Security-Token`, `X-Amz-Credential`), Azure semicolon secrets (`AccountKey`, `SharedAccessSignature`, `Password`, `Secret`, `AccessKey`, `SecretAccessKey`), and PEM private key blocks from both `message` and `cause`.

### 3. Host Resolution, Lazy Loading & Legacy `OM_ENABLE_STORAGE_S3` Compatibility Bridge

`packages/core/src/modules/attachments/lib/drivers/storageHost.ts` coordinates the app manifest, legacy external registrations, synchronous strict validation, and the Enterprise fail-closed gate:

1. **Edition gate before evaluation**: Before calling `registration.load()`, `registration.settings()`, or `definition.create()`, `storageHost` inspects the static `registration.edition`. If `edition === 'enterprise'` and `parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false) !== true`, it immediately throws `AttachmentStorageDriverError('edition_unavailable')` (mapped to `AttachmentStorageConfigurationError('edition_unavailable')`, HTTP `503`), under BOTH `OM_ATTACHMENT_STORAGE_POLICY=legacy` and `strict`.
2. **Async lazy load + sync validator registration**:
   - In `resolveForPartition()` and `resolveForAttachmentRecord()` (async), `storageHost` enforces the edition gate, lazily awaits `registration.load()` once (caching the resolved `AttachmentStorageDriverDefinition` in `globalThis[Symbol.for('@open-mercato/AttachmentStorageHost')]`), registers its synchronous `validatePartitionConfig` adapter in `storageValidation.ts`, runs `'configured'` validation, runs any registered `CredentialEnhancer` for `driverKey`, runs `'resolved'` validation, and calls `definition.create({ settings, partitionConfig, rawPartitionConfig }, host)`.
   - In synchronous `resolveForAttachment(driverKey, configJson)`: apply the same registration and static edition checks, then resolve from preloaded active definitions (bootstrap calls `preloadActiveAttachmentStorageDrivers()` for configured OSS drivers such as `'local'` and `'s3'`) or legacy `registerExternalStorageDriver` factories. A registered remote driver that requires preloading throws `AttachmentStorageConfigurationError('driver_not_loaded')` when it is unavailable synchronously.
   - **Resolution order:** Check the retired-key list before resolution. A retired manifest key always throws `AttachmentStorageConfigurationError('unknown_driver')` before local I/O or metadata removal, even if a legacy factory attempts to claim it. Otherwise resolve built-ins, active manifest registrations (including the unconditional edition gate), and existing legacy factories. Catalog-only descriptors do not resolve keys. Check a historical record's explicit key before considering a partition mismatch.
   - **Legacy bridge:** In the release that introduces the host and for at least one full minor release, preserve the existing `legacy` fallback for an unresolved key outside the active and retired manifest keys. This includes the unchanged synchronous `resolveForAttachment(driverKey, configJson)` entry point, existing `resolveForPartition` callers, and pre-upgrade persisted references when routed through `resolveForAttachmentRecord`. Keep the existing default-local semantics for null drivers and missing partitions. In `strict`, unresolved explicit keys still throw `unknown_driver`. Emit a redacted, rate-limited deprecation warning when the explicit unknown-key fallback runs. Partition creation and driver changes validate against an active provider before persistence, regardless of policy.
3. **Legacy `OM_ENABLE_STORAGE_S3=true` ↔ `storageHost` catalog bridge**:
   - `packages/storage-s3/src/modules/storage_s3/di.ts` calls a new additive `registerExternalStorageProviderMetadata('s3', staticDescriptor)` alongside its existing `registerExternalStorageDriver('s3', ...)`, `registerExternalCredentialEnhancer('s3', ...)`, and `registerStorageDriverValidator('s3', ...)`.
   - `storageHost.getCatalog()` merges: (a) registrations from `src/providers/attachment-storage.ts`, plus (b) runtime-registered external drivers via `registerExternalStorageProviderMetadata` / `registerExternalStorageDriver` (deduplicated by `driverKey`; an explicit `attachment-storage.ts` entry takes precedence while still invoking any registered `CredentialEnhancer` for `'s3'` so Integration Marketplace credentials keep working unchanged).
   - When `OM_ENABLE_STORAGE_S3` is `false` and `@open-mercato/storage-s3` is not registered in `attachment-storage.ts`, `storageHost.getCatalog()` still projects a static disabled S3 descriptor (`id: 'open-mercato/s3'`, `driverKey: 's3'`, `edition: 'oss'`, `status: 'disabled'`, `configFields: []`, `missingEnv: [{ envVar: 'OM_ENABLE_STORAGE_S3', ... }]`) so `/backend/config/attachments` preserves the exact existing disabled-S3 guidance without loading `@open-mercato/storage-s3`.

### 4. App Provider Manifest (`apps/mercato/src/providers/attachment-storage.ts`)

```ts
import localPackageMetadata from '@open-mercato/storage-provider-local/package.json'
import {
  defineAttachmentStorageProviderRegistration,
  type AttachmentStorageProviderRegistration,
} from '@open-mercato/shared/lib/storage/attachment-storage-driver'

/**
 * Attachment storage providers available to Attachment Partitions.
 *
 * Local filesystem storage is registered and enabled by default for full
 * backward compatibility. To enable additional cloud storage providers, install
 * the package, uncomment or add its registration below, run `yarn generate`,
 * and configure the provider's environment variables.
 *
 * OSS S3 (also activated automatically when OM_ENABLE_STORAGE_S3=true):
 *   import s3Pkg from '@open-mercato/storage-s3/package.json'
 *
 * Enterprise Cloud Providers (require OM_ENABLE_ENTERPRISE_MODULES=true):
 *   import r2Pkg from '@open-mercato/enterprise-storage-cloudflare-r2/package.json'
 *   import gcsPkg from '@open-mercato/enterprise-storage-gcs/package.json'
 *   import azurePkg from '@open-mercato/enterprise-storage-azure-blob/package.json'
 */
export const attachmentStorageProviders: readonly AttachmentStorageProviderRegistration[] = [
  defineAttachmentStorageProviderRegistration({
    packageMetadata: localPackageMetadata,
    load: () => import('@open-mercato/storage-provider-local').then((mod) => mod.default),
    settings: (env = process.env) => ({
      storageRoot: env.ATTACHMENTS_STORAGE_ROOT?.trim() || undefined,
    }),
  }),
]
```

The manifest also exports an optional `retiredAttachmentStorageProviderKeys: readonly string[]` list, defaulting to empty. To remove an OSS or Enterprise manifest provider during the bridge, move its persisted key and any accepted aliases to this list in the same deployment change as removing its registration. Retain the list in deployment source across process restarts and regeneration, even after the provider package is uninstalled. These are key-only reservations with no package import, settings, or edition metadata. Validate key syntax and reject collisions with built-ins and active manifest keys at startup. Refuse legacy factory registrations that claim retired keys and keep the retired-key check on the resolution path for factories registered before bootstrap. Restoring a provider removes its retired entry and restores its original binding in the same deployment change.

### 5. Generator & Bootstrap Wiring

- New generator: `packages/cli/src/lib/generators/attachment-storage-providers.ts` mirroring `backup-storage-providers.ts`:
  - Scans `<appDir>/src/providers/attachment-storage.{ts,js}` (rejects unsupported extensions `.tsx/.mts/.cts/.mjs/.cjs` and multiple manifests).
  - Emits `.mercato/generated/attachment-storage-providers.generated.ts` (and checksum file) without evaluating the manifest. Carry both the registration export and the optional retired-key export into bootstrap for every entry point.
  - Exported from `packages/cli/src/lib/generators/index.ts`, invoked in `packages/cli/src/mercato.ts`, and added to `GenerateWatchGroup` in `packages/cli/src/lib/generate-watch-{plan,runner,structure}.ts`.
- `packages/shared/src/lib/bootstrap/dynamicLoader.ts` adds `loadAttachmentStorageProviderManifestFromAppRoot()`.
- `apps/mercato/src/bootstrap-common.ts` and `packages/create-app/template/src/bootstrap-common.ts` both call:
  `setAttachmentStorageProviderManifestLoader(() => import('@/.mercato/generated/attachment-storage-providers.generated'))`.
- `yarn template:sync:fix` mirrors `apps/mercato/src/providers/attachment-storage.ts` into `packages/create-app/template/src/providers/attachment-storage.ts` automatically (`SYNC_FOLDERS` includes `'providers'`).

### 6. HTTP API Endpoints

#### `GET /api/attachments/storage-providers` (NEW)
- **Metadata**: `{ GET: { requireAuth: true, requireFeatures: ['attachments.manage'] } }`
- **OpenAPI**: Exported `openApi` under `attachmentsTag`.
- **Response `200`**:
  ```ts
  {
    items: Array<{
      id: string                           // e.g. 'open-mercato/cloudflare-r2'
      driverKey: string                    // e.g. 'cloudflare-r2'
      labelKey: string
      defaultLabel: string
      mode: 'local' | 'remote'
      edition: 'oss' | 'enterprise'
      status: 'ready' | 'enterprise_required' | 'disabled' | 'misconfigured'
      credentialModes: Array<'none' | 'env' | 'integration' | 'workload_identity'>
      configFields: AttachmentStorageConfigFieldDescriptor[]
      missingEnv: AttachmentStorageEnvHint[]
    }>
    enterpriseEnabled: boolean
    policy: 'legacy' | 'strict'
  }
  ```
- **Caching**: No persistent DB query; computed from process-level registered manifest + current `process.env` (zero secret values). Never cached across process restarts or env changes.

#### `GET / POST / PUT / DELETE /api/attachments/partitions` (MODIFIED, backward-compatible)
- **Metadata**: Unchanged (`requireAuth: true, requireFeatures: ['attachments.manage']`).
- **Validation (`partitionCreateSchema`, `partitionUpdateSchema`)**:
  - `storageDriver`: widened from `z.enum(['local', 's3'])` to `z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/)`, optional, default `'local'`.
  - On `POST` and `PUT`, the route validates:
    1. `storageDriver` resolves to a registered provider in the active catalog (rejects `'legacyPublic'`, unregistered drivers, disabled drivers with `400` field error `storageDriver`, and Enterprise-gated drivers when `OM_ENABLE_ENTERPRISE_MODULES !== true` with `403` / `{ code: 'EDITION_UNAVAILABLE', fieldErrors: { storageDriver: ... } }`).
    2. `configJson` contains zero forbidden secret keys (`400` field error `configJson`).
    3. For Enterprise providers (or any field marked `superAdminOrAllowlistedOnly: true`, notably `credentialsEnvPrefix`), non-superadmin callers are rejected with `403` unless the submitted prefix matches an entry in the operator's `allowedCredentialPrefixes` list (default: empty).
    4. Provider's `partitionConfigSchema` accepts `configJson` (`400` field errors mapped to `configJson.<field>`).
  - **Binding guard on `PUT`**: Compare the saved binding with the effective candidate after merging the patch and applying provider normalization. A binding includes the driver key, account/project, bucket/container, endpoint/region/jurisdiction, path prefix and credential source selector (including an Integration Marketplace binding or `credentialsEnvPrefix`). Treat any normalized config change as binding-changing unless the provider can establish it leaves the binding unchanged. If scoped attachment rows or upload/recovery reservations still depend on the partition's remote binding, reject changes with `409 ATTACHMENT_STORAGE_BINDING_IN_USE` and field errors on `storageDriver` or `configJson`. This also blocks switching away from a populated remote binding and later reusing its driver key with new settings. Metadata-only updates, equivalent inputs, and local-to-cloud upgrades with only historical local records remain valid.
  - Evaluate the guard within the same tenant/org-scoped partition lock used when resolving the upload binding and creating its quota reservation. An upload must reserve against the current binding before releasing that lock, so the edit either sees its reservation or wins before the upload resolves the binding. Keep reservations protective until the attachment row commits or recovery has removed the uploaded bytes. Use the same rule for partition binding changes through other host-controlled write paths. Operators must preserve deployment-provided locations and credential bindings while data depends on them, including in integration settings managed outside the partition API. Rotate credential material in place for the same binding, or create a new partition for a different binding.
  - `PUT` and `DELETE` enforce optimistic locking via `If-Unmodified-Since` / `X-Expected-Updated-At` header (already sent by `AttachmentPartitionSettings.tsx` via `buildOptimisticLockHeader`), returning `409` on stale concurrent edits.
  - `GET` response keeps exact existing fields on every `item` (`id`, `code`, `title`, `description`, `isPublic`, `requiresOcr`, `ocrModel`, `storageDriver`, `configJson`, `extractDocumentStructure`, `indexDocumentSections`, `createdAt`, `updatedAt`, `envKey`) plus an additive optional `attachmentCount?: number` or `hasAttachments?: boolean` flag so the edit dialog can warn before switching `storageDriver` on a populated partition.

### 7. Error Code Mapping

| Driver / Host Condition | `AttachmentStorageDriverError.code` | `AttachmentStorageConfigurationError.reason` | HTTP Status & Body |
|---|---|---|---|
| Enterprise driver when `OM_ENABLE_ENTERPRISE_MODULES !== true` | `edition_unavailable` | `edition_unavailable` (additive reason) | `503` `{ error, code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason: 'edition_unavailable' }` (and `403` on partition create/update) |
| Partition switched away from another remote driver whose config is absent | — | `driver_mismatch` (additive reason) | `503` `{ error, code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason: 'driver_mismatch' }` |
| Retired manifest key, or unresolved explicit key in strict mode | — | `unknown_driver` (existing reason) | `503` `{ error, code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason: 'unknown_driver' }` |
| Populated remote binding would change | — | — | `409` `{ error, code: 'ATTACHMENT_STORAGE_BINDING_IN_USE', fieldErrors }` |
| Missing object on read (`ENOENT`, `NoSuchKey`, `NotFound`, `BlobNotFound`, `object_not_found`) | `object_not_found` | — | `404` `{ error: 'File not available', code: 'STORAGE_FILE_MISSING' }` |
| Conditional create collision (`EEXIST`, `PreconditionFailed`, GCS 412, Azure `BlobAlreadyExists`) | `object_already_exists` | — | `409` (`quota_target_exists`) |
| Unsafe endpoint (SSRF) or `0600`/symlink custody failure | `unsafe_endpoint` / `custody_permissions_unsafe` | `validator_rejected` | `503` redacted configuration error (never echoing endpoint or key path) |
| Cross-tenant or cross-partition storage key attempt | `scope_violation` / `path_traversal` | — | `500` / rejected before I/O, telemetry `reportError` with redacted context |

## 📝 First-Party Driver Specifications

### 1. `@open-mercato/storage-provider-local` (MIT OSS — Default Enabled)
- **ID / Key**: `open-mercato/local` / `'local'`, `mode: 'local'`, `edition: 'oss'`, `credentialModes: ['none']`.
- **Settings**: `ATTACHMENTS_STORAGE_ROOT` (must be absolute when set; default `path.join(process.cwd(), 'storage', 'attachments')`); per-partition override `ATTACHMENTS_PARTITION_<UPPER_SNAKE_CODE>_ROOT` (preserved verbatim).
- **Behavior**: Exact extraction of current `packages/core/src/modules/attachments/lib/drivers/localDriver.ts`:
  - `prepareStoragePath`: `org_<orgId>/tenant_<tenantId>/<timestamp>_<12hex>_<sanitizedFileName>`.
  - `store` / `storeStream`: `resolveContainedPath` + `mkdir(..., { recursive: true })` + exclusive create (`flag: 'wx'`), mapping `EEXIST` to `AttachmentStorageDriverError('object_already_exists')` and cleaning up partial stream files on error.
  - `read` / `readStream`: `resolveContainedPath` + `fs.readFile` / `fs.open(..., 'r')`, mapping `ENOENT` to `AttachmentStorageDriverError('object_not_found')`.
  - `delete` / `deleteStrict`: `fs.rm(..., { force: true })`, ignoring `ENOENT`.
  - `toLocalPath`: returns contained absolute path with no-op `cleanup()`.
- **Core Compatibility Bridge**: `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` re-exports `LocalStorageDriver` (marked `@deprecated` with `earliest-removal=0.13.0`), and `StorageDriverFactory` lazily falls back to it if an unbootstrapped test or older standalone app has not wired `attachment-storage-providers.generated.ts` yet.

### 2. `@open-mercato/storage-s3` (MIT OSS — Existing, Aligned)
- **ID / Key**: `open-mercato/s3` / `'s3'`, `mode: 'remote'`, `edition: 'oss'`, `credentialModes: ['integration', 'env', 'workload_identity']`.
- **100% Backward Compatibility**:
  - `OM_ENABLE_STORAGE_S3=true` continues enabling `storage_s3` in `src/modules.ts`, registering Integration Marketplace credentials, standalone `StorageService` + `/api/storage-providers/s3/*` routes, `s3HealthCheck`, and `registerExternalStorageDriver('s3', ...)` / `registerExternalCredentialEnhancer('s3', ...)` / `registerStorageDriverValidator('s3', ...)`.
  - Adds `openMercato.attachmentStorageDriver` metadata to `packages/storage-s3/package.json` and exports a default `AttachmentStorageDriverDefinition` from `@open-mercato/storage-s3/driver` (and package root) so apps can also register it declaratively in `src/providers/attachment-storage.ts`.
  - Preserves `S3StorageDriver` class, `S3DriverConfig`, `assertSafeS3Endpoint`, `OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS`, `credentialsEnvPrefix`, `authMode: 'ambient' | 'access_keys'`, `forcePathStyle` (MinIO), `IfNoneMatch: '*'`, 16 MiB multipart `storeStream`, `deletePendingUpload`, and tenant+partition key scoping (`key-scope.ts`).
  - Maps `NoSuchKey`/`NotFound` to `AttachmentStorageDriverError('object_not_found')` (preserving `name`/`Code` for existing tests) and `PreconditionFailed` to `AttachmentStorageDriverError('object_already_exists')`.

### 3. `@open-mercato/enterprise-storage-kit` (Private Enterprise Helper & Conformance Kit)
- **Packaging**: `private: true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `LICENSE.md`.
- **Provides**:
  - `assertEnterpriseStorageEnabled(env, packageName)` — fail-closed `edition_unavailable` guard.
  - Shared canonical tenant+partition key builder & validator (`buildAttachmentObjectKey`, `assertAttachmentKeyScoped`, `assertAttachmentListPrefixScoped`, `filterScopedObjects`) — ensuring identical `{pathPrefix}{partitionCode}/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>` isolation across R2, GCS, and Azure Blob.
  - Hardened SSRF endpoint guard (`assertStaticallySafeStorageEndpoint`, `assertSafeStorageEndpoint` with DNS resolution checks blocking loopback, RFC1918, link-local, cloud metadata `169.254.169.254`/`fd00:ec2::254`, IPv4-mapped IPv6, and redirects; opt-in `OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true` for private emulators/testing).
  - `0600` non-symlink custody-file validator (`assertSafeCustodyFile`) for GCP key files.
  - Streaming `toLocalPathFromStream()` helper creating a `0700` temp dir (`mkdtemp`) and `0600` temp file with atomic `try/finally` cleanup on error.
  - Zero-SDK SigV4 streaming HTTP client (reusing the proven streaming SigV4 pattern from `@open-mercato/enterprise-backup-storage-kit`, supporting single `PutObject` with `IfNoneMatch: '*'`, 8 MiB multipart upload with `CompleteMultipartUpload` + `IfNoneMatch: '*'`, `AbortMultipartUpload`, `ListMultipartUploads`, `GetObject`, `DeleteObject`, `ListObjectsV2`, and SigV4 query-string presigning for `getSignedUrl`).
  - `describeAttachmentStorageDriverContract()` conformance test suite exercising every method, tenant-isolation rejection, conditional create collision, missing-object 404 mapping, `toLocalPath` temp cleanup, SSRF blocking, secret scrubbing, and `edition_unavailable` fail-closed behavior.

### 4. `@open-mercato/enterprise-storage-cloudflare-r2` (Private Enterprise)
- **ID / Key**: `open-mercato/cloudflare-r2` / `'cloudflare-r2'`, `mode: 'remote'`, `edition: 'enterprise'`, `credentialModes: ['env']`.
- **Dependencies**: `@open-mercato/enterprise-storage-kit`, `@open-mercato/shared`, `zod` (zero heavy AWS SDK dependency!).
- **Environment settings** (`settings(env)`):
  - `OM_STORAGE_R2_ACCOUNT_ID` (required unless custom `endpoint` is set; 32-hex Cloudflare account ID)
  - `OM_STORAGE_R2_BUCKET` (default bucket; overridable per partition)
  - `OM_STORAGE_R2_ACCESS_KEY_ID` / `OM_STORAGE_R2_SECRET_ACCESS_KEY` (required unless superadmin/allowlisted partition supplies `credentialsEnvPrefix`)
  - `OM_STORAGE_R2_JURISDICTION` (`'default' | 'eu' | 'fedramp'`, optional — resolves `https://<accountId>.r2.cloudflarestorage.com`, `https://<accountId>.eu.r2.cloudflarestorage.com`, or `https://<accountId>.fedramp.r2.cloudflarestorage.com`)
  - `OM_STORAGE_R2_PATH_PREFIX` (optional default prefix)
  - `OM_STORAGE_R2_ENDPOINT` (optional override, deployment-env only, validated via SSRF guard)
  - `OM_STORAGE_R2_ALLOWED_CREDENTIAL_PREFIXES` (optional comma-separated allowlist permitting non-superadmin partitions to reference specific env prefixes; default empty)
  - `OM_STORAGE_R2_TIMEOUT_MS` (optional, default `30000`)
- **Per-partition `configJson`** (non-secret): `{ bucket?, jurisdiction?, pathPrefix?, credentialsEnvPrefix? }` (no `publicBaseUrl` or `endpoint` in v1 `configJson` — avoids open-redirect / SSRF / public-visibility bypass).
- **Protocol specifics**: SigV4 signing with `region: 'auto'`, path-style addressing, `IfNoneMatch: '*'` on `PutObject` and `CompleteMultipartUpload`, 8 MiB multipart chunks in `storeStream` with `AbortMultipartUpload` on error, `deletePendingUpload` aborting in-progress uploads via `ListMultipartUploads` + `AbortMultipartUpload`, `GetObject` / `DeleteObject` mapping `NoSuchKey`/`404` to `object_not_found` and `PreconditionFailed`/`412` to `object_already_exists`, and SigV4 query-string presigned URLs via `getSignedUrl` against the validated R2 endpoint. Public and private attachment visibility continues to be enforced exclusively through Open Mercato's attachment routes (`/api/attachments/file/{id}`, `/api/attachments/image/{id}`).

### 5. `@open-mercato/enterprise-storage-gcs` (Private Enterprise)
- **ID / Key**: `open-mercato/gcs` / `'gcs'`, `mode: 'remote'`, `edition: 'enterprise'`, `credentialModes: ['workload_identity', 'env']`.
- **Dependencies**: `@google-cloud/storage` (already in workspace at `^7.19.0`), `@open-mercato/enterprise-storage-kit`, `@open-mercato/shared`, `zod`.
- **Environment settings** (`settings(env)`):
  - `OM_STORAGE_GCS_BUCKET` (default bucket; overridable per partition)
  - `OM_STORAGE_GCS_PROJECT_ID` (optional)
  - `OM_STORAGE_GCS_KEY_FILE` (optional path — validated with `0600` non-symlink custody check before passing to `Storage`; when omitted, uses native GCP **Application Default Credentials / Workload Identity / GKE metadata**)
  - `OM_STORAGE_GCS_PATH_PREFIX` (optional default prefix)
  - `OM_STORAGE_GCS_ENDPOINT` (optional `apiEndpoint` for `fake-gcs-server`/private VPC endpoints, deployment-env only, SSRF-validated)
  - `OM_STORAGE_GCS_ALLOWED_CREDENTIAL_PREFIXES` (optional comma-separated allowlist for per-partition `credentialsEnvPrefix`; default empty)
  - `OM_STORAGE_GCS_TIMEOUT_MS` (optional, default `30000`)
- **Per-partition `configJson`** (non-secret): `{ bucket?, pathPrefix?, credentialsEnvPrefix? }` (where `{PREFIX}_KEY_FILE` is custody-checked if superadmin/allowlisted `credentialsEnvPrefix` is specified).
- **Auth precedence**: (1) allowlisted/superadmin `{PREFIX}_KEY_FILE` (`0600` non-symlink), (2) `OM_STORAGE_GCS_KEY_FILE` (`0600` non-symlink), (3) native GCP Application Default Credentials (Workload Identity / GKE / Cloud Run / GCE metadata).
- **Protocol specifics**: `file.save(buffer, { preconditionOpts: { ifGenerationMatch: 0 }, resumable: false })` for `store()`, `file.createWriteStream({ resumable: true, preconditionOpts: { ifGenerationMatch: 0 }, contentType })` for `storeStream()` (destroying/aborting the resumable session on stream error), `file.download()` / `file.createReadStream()` mapping HTTP `404` to `AttachmentStorageDriverError('object_not_found')` and HTTP `412` to `object_already_exists`, `file.delete({ ignoreNotFound: true })` for `deleteStrict`, `toLocalPath` via `toLocalPathFromStream()`, V4 signed URLs via `file.getSignedUrl({ version: 'v4', action, expires })` (reporting `auth_failed` cleanly if Workload Identity lacks IAM `iam.serviceAccounts.signBlob`).

### 6. `@open-mercato/enterprise-storage-azure-blob` (Private Enterprise)
- **ID / Key**: `open-mercato/azure-blob` / `'azure-blob'`, `mode: 'remote'`, `edition: 'enterprise'`, `credentialModes: ['workload_identity', 'env']`.
- **Dependencies**: `@azure/storage-blob` (`^12.27.0`), `@azure/identity` (`^4.14.1`), `@open-mercato/enterprise-storage-kit`, `@open-mercato/shared`, `zod`.
- **Environment settings** (`settings(env)`):
  - `OM_STORAGE_AZURE_CONTAINER` (default container; overridable per partition)
  - `OM_STORAGE_AZURE_AUTH_MODE` (`'managed_identity' | 'connection_string' | 'sas' | 'account_key'`, default `'managed_identity'` when account name/endpoint is set without explicit secret)
  - `OM_STORAGE_AZURE_ACCOUNT_NAME` (required for `managed_identity`, `sas`, and `account_key`)
  - `OM_STORAGE_AZURE_ACCOUNT_KEY` / `OM_STORAGE_AZURE_SAS_TOKEN` / `OM_STORAGE_AZURE_CONNECTION_STRING` (mutually exclusive by auth mode; scrubbed in all error paths)
  - `OM_STORAGE_AZURE_ENDPOINT` (optional custom endpoint / Azurite URL, deployment-env only, SSRF-validated)
  - `OM_STORAGE_AZURE_PATH_PREFIX` (optional default prefix)
  - `OM_STORAGE_AZURE_ALLOWED_CREDENTIAL_PREFIXES` (optional comma-separated allowlist for per-partition `credentialsEnvPrefix`; default empty)
  - `OM_STORAGE_AZURE_TIMEOUT_MS` (optional, default `30000`)
- **Per-partition `configJson`** (non-secret): `{ container?, pathPrefix?, credentialsEnvPrefix? }` (where superadmin/allowlisted `{PREFIX}_CONNECTION_STRING` / `{PREFIX}_ACCOUNT_NAME` + `{PREFIX}_ACCOUNT_KEY` / `{PREFIX}_SAS_TOKEN` are resolved from env).
- **Auth precedence**: Explicit `OM_STORAGE_AZURE_AUTH_MODE` rejects conflicting credentials (`invalid_settings`); when omitted, resolves mutually exclusive `connection_string` → `sas` → `account_key` → `managed_identity` (`DefaultAzureCredential`).
- **Protocol specifics**: `BlockBlobClient.uploadData(buffer, { conditions: { ifNoneMatch: '*' }, blobHTTPHeaders })` for `store()`, `BlockBlobClient.uploadStream(stream, 8 * 1024 * 1024, 4, { conditions: { ifNoneMatch: '*' }, blobHTTPHeaders })` for `storeStream()`, `downloadToBuffer` / `download()` mapping `BlobNotFound` / HTTP `404` to `AttachmentStorageDriverError('object_not_found')` and `BlobAlreadyExists` / HTTP `412` to `object_already_exists`, `deleteIfExists()` for `deleteStrict`, `toLocalPath` via `toLocalPathFromStream()`, User Delegation SAS (for Managed Identity) or Account SAS (for `account_key`) for `getSignedUrl`.

## 📝 UI/UX

**Surface**: `Settings → Storage → Attachment partitions` (`/backend/config/attachments`).

1. **Partitions DataTable**:
   - The **Storage** column renders each partition's localized provider display label (resolved from the provider catalog, falling back to `storageDriver`), plus a compact `<StatusBadge>` when the partition's driver is Enterprise-gated (`Enterprise required`, warning status) or disabled/misconfigured (`Unavailable`, error/warning status).
2. **Create / Edit Partition Dialog**:
   - **Storage Driver** selector (`<Select>` from `@open-mercato/ui/primitives/select`, replacing the legacy raw `<select>` per Boy Scout rule) lists every registered provider in the catalog:
     - Ready OSS providers (`Local filesystem`, `Amazon S3 / S3-compatible`) and ready Enterprise providers (`Cloudflare R2`, `Google Cloud Storage`, `Azure Blob Storage`) are selectable.
     - Disabled or Enterprise-gated providers appear disabled with an inline badge (`Enterprise` / `Disabled`) and helper hint, unless the edited partition already references that driver (in which case it stays selected so the admin sees the exact current state alongside a warning `<Alert status="warning">`!).
   - **Per-provider configuration card (`PartitionStorageDriverSection`)**:
     - `local`: displays the existing `ATTACHMENTS_PARTITION_<CODE>_ROOT` environment override hint box (no extra form fields).
     - `s3`: preserves the exact existing Integration Marketplace vs. env-prefix toggle + bucket/region/endpoint/forcePathStyle override fields.
     - `cloudflare-r2`, `gcs`, `azure-blob`, and third-party providers: dynamically renders the provider's declarative `configFields` (bucket/container, jurisdiction, path prefix, optional `credentialsEnvPrefix`) with `FormField`/label/help copy, plus a read-only deployment auth status badge (e.g., `Deployment env`, `Workload Identity / ADC`, `Managed Identity`) and a missing-env checklist `<Alert status="warning">` when required env vars are unset — never exposing secret values or secret inputs.
   - **Driver-change caution**: When editing a partition whose `storageDriver` differs from its saved value and the partition has existing attachments (`hasAttachments === true`), display an informational `<Alert status="info">` explaining that new uploads will use the new provider while existing local files remain readable. If the API reports `ATTACHMENT_STORAGE_BINDING_IN_USE`, surface the conflict and explain how to use a new partition for the new binding.
   - **Keyboard & accessibility**: Dialog preserves `Cmd/Ctrl+Enter` submit, `Escape` cancel, scrollable body on small viewports (`max-h-[85vh] overflow-y-auto`), semantic DS tokens (`text-status-error-text`, `Alert status="warning"`, `StatusBadge`), `lucide-react` icons only (zero inline `<svg>`), and `aria-label` on any icon-only control.

Pending design proposals (illustrative static HTML mockups using synthetic partition data):
- [Proposed partition list & edit dialog — Enterprise Cloudflare R2 configured](assets/pluggable-attachment-storage-providers/mockup-01-partition-r2-config.html) ([rendered preview](assets/pluggable-attachment-storage-providers/mockup-01-partition-r2-config.png))
- [Proposed edit dialog — Enterprise GCS unavailable (`OM_ENABLE_ENTERPRISE_MODULES=false`)](assets/pluggable-attachment-storage-providers/mockup-02-enterprise-unavailable.html) ([rendered preview](assets/pluggable-attachment-storage-providers/mockup-02-enterprise-unavailable.png))

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/backend/config/attachments` | `packages/core/src/modules/attachments/backend/config/attachments/page.tsx` | `AttachmentPartitionSettings` (existing) → `PartitionStorageDriverSection` (new leaf) | Server root loads sanitized `storageProviders` catalog from `storageHost.ts` + passes to client island; partition CRUD loads via `apiCall('/api/attachments/partitions')` | Zero page-root `"use client"`; provider SDKs stay strictly server-only |

#### 2. `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `packages/core/src/modules/attachments/components/AttachmentPartitionSettings.tsx` (existing, touched) | Stateful `DataTable`, modal `Dialog`, form state, `useConfirmDialog`, optimistic-lock `apiCall` writes | `backend/config/attachments/page.tsx` | Existing `@tanstack/react-table` (via `DataTable`) | None added; receives JSON-serializable `storageProviders` prop from server root | Rewriting page into RSC-only forms would break existing inline modal workflow and `DataTable` search/refresh |
| `packages/core/src/modules/attachments/components/PartitionStorageDriverSection.tsx` (new leaf, <220 LOC) | Controlled `<Select>` / `<Input>` / `<SwitchField>` callbacks for per-provider `configJson` editing | `AttachmentPartitionSettings.tsx` | None (DS primitives + `useT` only) | Pure controlled component, no `useEffect` or timers | Inlining provider-specific fieldsets into `AttachmentPartitionSettings.tsx` would push that file past 900 LOC |

#### 3. Client Blob Guardrail
- `AttachmentPartitionSettings.tsx` is already 796 LOC on `main`. All new provider selection, badge rendering, dynamic `configFields` rendering, and Enterprise/unavailable disclosure logic MUST live in `PartitionStorageDriverSection.tsx` (<220 LOC), reducing the net size of `AttachmentPartitionSettings.tsx` rather than growing it.
- Provider driver modules (`@open-mercato/storage-provider-local`, `@open-mercato/storage-s3`, `@open-mercato/enterprise-storage-*`) and Node `fs`/cloud SDKs MUST NEVER be imported by any `"use client"` file.

#### 4. Budgets

| Budget | Default target | Spec value |
|---|---|---|
| Generated backend page-root `"use client"` | 0 new unallowlisted | 0 |
| Touched client page/root files over 300 LOC | 0 unless justified | 1 existing (`AttachmentPartitionSettings.tsx` — net LOC reduced by extracting `PartitionStorageDriverSection.tsx` <220 LOC) |
| Heavy browser libraries at page/provider root | 0 | 0 |
| Per-route hydration smoke test | required for changed interactive route | `TC-ATT-034` Playwright route load + dialog open/switch/save on `/backend/config/attachments` |
| Performance evidence | static check + one runtime/build/bundle signal | `yarn check:client-boundaries` + production build verification confirming zero cloud SDK chunks in client bundle |

#### 5. Provider / Bootstrap Scope

| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| `setAttachmentStorageProviderManifestLoader` in `bootstrap-common.ts` | Yes (server-only) | Server web, workers, CLI | Attachment storage is used across routes, background workers (OCR, document structure, quota recovery, data exit), and CLI (`attachments delete`) | Lazy dynamic `import()` inside each registration ensures unregistered or unused drivers are never evaluated at startup |

#### 6. Internationalization (5 Locales)
All new strings MUST be added to `packages/core/src/modules/attachments/i18n/{en,de,es,ko,pl}.json` and verified by `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, and `yarn i18n:check-usage`:
- `attachments.storageProviders.{local,s3,cloudflareR2,gcs,azureBlob}.{label,description}`
- `attachments.storageProviders.status.{ready,enterpriseRequired,disabled,misconfigured}`
- `attachments.storageProviders.edition.{oss,enterprise}`
- `attachments.storageProviders.auth.{none,env,integration,workloadIdentity}`
- `attachments.partitions.form.{driverSwitchWarning,enterpriseRequiredNotice,unavailableNotice,missingEnvTitle,credentialsEnvPrefixLabel,credentialsEnvPrefixHelp,bucketLabel,containerLabel,pathPrefixLabel,jurisdictionLabel}`
- `attachments.partitions.errors.{providerUnavailable,enterpriseRequired,secretFieldForbidden,invalidProviderConfig}`

## 📝 Edge Cases & Failure Scenarios

| Scenario | Expected behavior |
|---|---|
| `OM_ENABLE_ENTERPRISE_MODULES` toggled from `true` to `false` while partitions use `cloudflare-r2`, `gcs`, or `azure-blob` | Every upload, read, image resize, OCR/structure job, staging call, and deletion on those partitions fails closed with `AttachmentStorageConfigurationError('edition_unavailable')` (HTTP 503 redacted) before calling `load()`/`create()`. Local and S3 partitions keep working unaffected. UI shows warning disclosure on affected partitions. |
| Duplicate `id` or duplicate `driverKey` registered in `src/providers/attachment-storage.ts` | `validateAttachmentStorageProviderRegistrations()` throws `AttachmentStorageDriverError('incompatible_driver')` deterministically at manifest load time; never silently shadows `'local'` or `'s3'`. |
| Third-party package attempts to claim reserved `open-mercato/*` ID or `driverKey: 'legacyPublic'` | Rejected statically by `defineAttachmentStorageProviderRegistration()` with `incompatible_driver`. |
| Stream upload fails mid-flight (client disconnect, cloud 5xx, quota error) | Driver aborts in-progress multipart upload (R2/S3) or abandons uncommitted resumable/staged blocks (GCS/Azure), removes partial local file (Local), and quota recovery worker retries `deletePendingUpload`/`deleteStrict` before releasing reservation. |
| Conditional create collision (`storagePath` already exists) | Driver throws `AttachmentStorageDriverError('object_already_exists')`; `ScopedAttachmentUploadService` maps it to `quota_target_exists` (HTTP 409) without overwriting existing bytes. |
| Partition switched from `'local'` to `'gcs'` while existing attachments live on disk | New uploads write to `'gcs'` (`attachment.storageDriver = 'gcs'`). Historical rows (`attachment.storageDriver = 'local'`) still resolve via `resolveForAttachmentRecord` to `@open-mercato/storage-provider-local` and remain readable/deletable. |
| Partition switched from `'s3'` to `'cloudflare-r2'` while historical S3 attachments exist | New updates are rejected with `ATTACHMENT_STORAGE_BINDING_IN_USE`. If older data already has this mismatch, reads on historical `'s3'` rows with no retained S3 config fail closed with `AttachmentStorageConfigurationError('driver_mismatch')` (HTTP 503) rather than attempting to read an S3 key from an R2 bucket. |
| Concurrent edit to the same partition by two admins | Second `PUT /api/attachments/partitions` fails with HTTP `409` via optimistic lock header; `surfaceRecordConflict` informs the user without silently clobbering `configJson`. |
| Unbootstrapped unit test calls `new StorageDriverFactory(em)` directly | Built-in fallback bridge to `@open-mercato/storage-provider-local` keeps `'local'` working and existing `registerExternalStorageDriver` / `registerStorageDriverValidator` globals keep working unchanged. |
| Custom cloud endpoint points to `http://169.254.169.254` or DNS rebinds to `127.0.0.1` | SSRF validator rejects before network I/O (`unsafe_endpoint` → redacted 503) unless `OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true` (or legacy `OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true` for S3). |

## 📝 Migration & Backward Compatibility

Reviewed against every category in `BACKWARD_COMPATIBILITY.md`:

| Contract Surface | Classification | Impact & Compatibility Guarantee |
|---|---|---|
| §1 Auto-discovery files | FROZEN | Zero changes to existing module convention files. New optional `src/providers/attachment-storage.ts` follows the additive `src/providers/*` pattern. |
| §2 Type definitions | STABLE | `StorageDriver` in `@open-mercato/core/modules/attachments/lib/drivers/types.ts` keeps every existing required/optional member unchanged; `AttachmentStorageDriverInstance` is structurally assignable to `StorageDriver`. `AttachmentStorageConfigurationReason` widens additively with `'edition_unavailable'` and `'driver_mismatch'`. |
| §3 Function signatures | STABLE | `StorageDriverFactory.resolveForPartition`, `resolveForAttachment`, `registerDriver`, `registerCredentialEnhancer`, `registerExternalStorageDriver`, `registerExternalCredentialEnhancer`, `registerStorageDriverValidator`, and `LocalStorageDriver` keep their exact signatures. `resolveForAttachmentRecord` is additive. |
| §4 Import paths | STABLE | `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` and `lib/drivers/index.ts` keep exporting `LocalStorageDriver` as a `@deprecated` bridge (`earliest-removal=0.13.0`) pointing to `@open-mercato/storage-provider-local`. Deprecated helpers in `lib/storage.ts` remain intact. |
| §5 Event IDs | FROZEN | No existing event IDs renamed, removed, or narrowed. |
| §6 Widget injection spot IDs | FROZEN | No spot IDs modified. |
| §7 API route URLs | STABLE | No URLs renamed or removed. `GET/POST/PUT/DELETE /api/attachments/partitions` widen `storageDriver` additively; existing `'local'` and `'s3'` payload shapes remain valid. Remote binding edits return the documented conflict while records or reservations still depend on that binding. `GET /api/attachments/storage-providers` is a new additive route. |
| §8 Database schema | ADDITIVE-ONLY | Zero migrations, zero column renames/removals. Existing `storage_driver` and `config_json` columns hold all provider keys and non-secret configs. |
| §9 DI service names | STABLE | `storageDriverFactory`, `attachmentService`, `attachmentScopedUploadService`, `storageService` keep exact DI keys and interfaces. |
| §10 ACL feature IDs | FROZEN | No existing feature IDs changed; `GET /api/attachments/storage-providers` reuses existing `attachments.manage`. |
| §11–§13 Notifications / AI / CLI | FROZEN / STABLE | No notification IDs, AI IDs, or CLI command flags removed or renamed. `yarn generate` gains an additive generator step. |
| §14 Generated file contracts | STABLE | Adds `.mercato/generated/attachment-storage-providers.generated.ts` additively without altering any existing generated export or `BootstrapData` required field. |

**Upgrade & Rollback Path:**
- **Existing deployments**: Local, legacy-public, and configured S3 keep their existing keys and require no schema change or backfill. The implementation documents the new manifest and the separate `LocalStorageDriver` import bridge in `UPGRADE_NOTES.md`.
- **Unknown-key deprecation**: Phase 1 documents the behavior on the synchronous factory and partition factory entry points with `@deprecated` JSDoc scoped to the implicit unknown-key fallback. Use `earliest-removal=0.13.0` only if the bridge ships in 0.12.0. Otherwise set the marker to the minor after the actual bridge release. Keep both factory methods and their signatures after the fallback is removed. Publish the behavior change and migration steps in `UPGRADE_NOTES.md` in the bridge release, and record any eventual removal there in a separate release.
- **Migration during the bridge**: Application callers that intend local storage should pass `local` explicitly. Provider callers should register their provider in every process. Operators inventory unresolved keys in scoped partitions, attachments, and outstanding upload reservations. Restore providers for data written remotely. Reconcile a key to `local` only after verifying the bytes and storage binding, and finish or recover affected reservations before changing a binding. Validate the migrated deployment under `strict` before the bridge expires.
- **Provider rollback**: Retire the removed provider keys in the manifest, regenerate, and restart all consumers together. Affected records and reservations stay intact and unavailable until the original registration and binding are restored. Dropping both the registration and its retired keys during the bridge would make those keys indistinguishable from legacy unknown keys. Include the retired keys in the same deployment change and check this in the provider removal test and release instructions.

## 📝 Risks & Impact Review

### Data Integrity, Cascading Failures, Tenant Isolation, Migration & Operational Analysis

- **Data Integrity**: Conditional create-only writes (`flag: 'wx'`, `IfNoneMatch: '*'`, `ifGenerationMatch: 0`) plus `resolveForAttachmentRecord` prevent silent overwrites and prevent stranding local files after partition switches. Hardening `warranty_claims` portal deletion to resolve storage before DB removal eliminates orphaned-byte races on strict/Enterprise failures.
- **Cascading Failures**: Lazy `import()` per registration ensures a broken or unconfigured cloud provider cannot crash startup or affect partitions on other drivers. No new cross-module direct ORM relations or circular DI dependencies are introduced.
- **Tenant & Data Isolation**: Every cloud driver enforces `{pathPrefix}{partitionCode}/org_<orgId>/tenant_<tenantId>/...` key scoping before `store`, `storeStream`, `read`, `readStream`, `delete`, `deleteStrict`, `getSignedUrl`, and `listObjects` — blocking cross-tenant reads/writes even when multiple tenants share one cloud bucket/container.
- **Migration & Deployment**: Zero-downtime, zero-migration rollout. All consuming processes (web server, workers, scheduler, CLI) MUST share the same `src/providers/attachment-storage.ts`, `OM_ENABLE_ENTERPRISE_MODULES`, and provider env configuration.
- **Operational**: Every storage failure logs structured context (`attachmentId`, `partitionCode`, `storageDriver`, `errorCode` — never secrets) and calls `getTelemetryRuntime()?.reportError(...)` with enumerated `attachments.*` codes.

### Risk Register

#### Dropping a Retired Key During the Bridge
- **Scenario**: A deployment removes a manifest provider and omits its retired-key entries while running under `legacy`.
- **Severity**: High
- **Affected area**: Upload, read, and deletion for partitions and attachments bound to the removed provider.
- **Mitigation**: Keep each retired key and accepted alias in the deployment manifest when removing the registration. Use the same manifest across entry points and verify retired keys fail closed before allowing traffic. Switch to `strict` after reconciling historical fallback data.
- **Residual risk**: During the bridge, `legacy` cannot distinguish a key omitted from both lists from a pre-upgrade unknown key.

#### Enterprise Gate Bypass / Silent Fallback to Local Disk
- **Scenario**: A production deployment configures a partition for `cloudflare-r2`, `gcs`, or `azure-blob`, then accidentally boots a worker or web container with `OM_ENABLE_ENTERPRISE_MODULES=false` under `OM_ATTACHMENT_STORAGE_POLICY=legacy`.
- **Severity**: Critical
- **Affected area**: `StorageDriverFactory`, `storageHost.ts`, all attachment upload/read/delete/worker paths.
- **Mitigation**: Edition check runs before `load()`/`settings()`/`create()` in `storageHost.ts` AND inside every Enterprise driver package, throwing `edition_unavailable` unconditionally regardless of `legacy`/`strict` policy — never falling back to `local`.
- **Residual risk**: Operators must still keep `OM_ENABLE_ENTERPRISE_MODULES` consistent across web and worker containers; inconsistencies surface immediately as HTTP 503 / worker failure alerts instead of silent misrouting.

#### Cross-Tenant Key Escape in Shared Buckets/Containers
- **Scenario**: A buggy caller or crafted `storagePath` attempts to read, delete, or list another tenant's objects inside a shared R2/GCS/Azure bucket.
- **Severity**: Critical
- **Affected area**: `@open-mercato/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`, `@open-mercato/storage-s3`.
- **Mitigation**: Shared key-scope validator in `enterprise-storage-kit` (mirroring `storage-s3/lib/key-scope.ts`) rejects any non-matching `org_<orgId>/tenant_<tenantId>` or partition prefix before issuing any cloud SDK call, verified by the mandatory conformance suite.
- **Residual risk**: Low — unscoped system/background contexts (both `tenantId` and `organizationId` omitted) remain supported only for global partitions; partial scope is rejected.

#### Multi-Tenant Arbitrary `credentialsEnvPrefix` Binding
- **Scenario**: In a multi-tenant deployment, a tenant admin with `attachments.manage` submits an arbitrary `credentialsEnvPrefix` in `configJson` (e.g., pointing at another tenant's or deployment-wide R2/GCS/Azure env variables or key-file path).
- **Severity**: High
- **Affected area**: `POST/PUT /api/attachments/partitions`, Enterprise R2/GCS/Azure drivers.
- **Mitigation**: For Enterprise providers, `credentialsEnvPrefix` is rejected with `403` for non-superadmin callers unless explicitly listed in the operator's `OM_STORAGE_<PROVIDER>_ALLOWED_CREDENTIAL_PREFIXES` allowlist (default: empty). Even with shared deployment credentials, every object key is strictly isolated by `org_<orgId>/tenant_<tenantId>/...`.
- **Residual risk**: Low — existing S3 `credentialsEnvPrefix` remains backward-compatible for existing partitions and can opt into the same allowlist policy.

#### Credential Leakage via `configJson`, Logs, or Cloud SDK Errors
- **Scenario**: An admin pastes a secret key into `configJson`, or Azure/GCS/R2 SDK throws an exception embedding a SAS URL, `AccountKey=`, or `X-Amz-Signature`.
- **Severity**: High
- **Affected area**: `POST/PUT /api/attachments/partitions`, `AttachmentStorageDriverError`, logs, telemetry, API error responses.
- **Mitigation**: Partition validators reject forbidden secret keys on write; `AttachmentStorageDriverError` scrubs URL userinfo, SAS params, Azure connection-string tokens, SigV4 signatures, and PEM keys from `message` and `cause`; `GET /api/attachments/storage-providers` returns env-var names only; conformance tests assert zero sentinel secret leakage.
- **Residual risk**: Low — third-party custom drivers could log raw errors internally if they bypass `host.logger`; documented clearly in driver authoring rules.

#### SSRF via Custom Cloud Endpoints
- **Scenario**: A tenant admin or misconfigured env sets a custom R2/GCS/Azure endpoint targeting `169.254.169.254` or internal services.
- **Severity**: High
- **Affected area**: `enterprise-storage-kit`, R2/GCS/Azure/S3 drivers.
- **Mitigation**: Custom endpoints are deployment-env controlled for Enterprise drivers (not writable in `configJson`), statically validated and DNS-checked against private/loopback/link-local/metadata IP ranges with redirects disabled, unless explicit `OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true` is set by the operator.
- **Residual risk**: Low — DNS rebinding between pre-check and connect is mitigated via custom lookup/connect hooks matching `createSafeS3RequestHandler`.

#### Stranded Attachments After Switching Partition Storage Driver
- **Scenario**: An administrator changes an existing partition from `s3` to `cloudflare-r2`, overwriting S3 bucket/endpoint config in `configJson`.
- **Severity**: Medium
- **Affected area**: Existing attachments in that partition, `api/file/[id]`, `api/image/[id]`, `data_exit`, `agent_orchestrator`.
- **Mitigation**: `resolveForAttachmentRecord` keeps historical `'local'` / `'legacyPublic'` attachments readable across cutovers, warns admins in UI when changing drivers on populated partitions, and fails closed with `driver_mismatch` (503) rather than silently reading the wrong bucket for historical remote rows.
- **Residual risk**: Switching between two *different* remote cloud drivers on a single populated partition still requires migrating objects or keeping a separate partition for the new backend (documented in upgrade/operator docs).

#### Client Bundle Leakage of Server Storage SDKs
- **Scenario**: `AttachmentPartitionSettings` or `page.tsx` accidentally imports a storage driver package or `storageHost.ts` from a `"use client"` file, pulling `@aws-sdk/*`, `@google-cloud/storage`, or `@azure/storage-blob` into browser bundles.
- **Severity**: Medium
- **Affected area**: `/backend/config/attachments`, Next.js production build.
- **Mitigation**: Server Component `page.tsx` reads only a plain JSON-serializable `AttachmentStorageProviderSummary[]` snapshot and passes it as props; `yarn check:client-boundaries` and production build bundle inspection verify zero server SDK imports in client chunks.
- **Residual risk**: None once CI boundary checks pass.

## 📋 Phasing

Delivered across **5 independently mergeable, testable PRs**:

- **Phase 1 (OSS Foundation)**: Primitive-only driver contract (`@open-mercato/shared/lib/storage/attachment-storage-driver`), conformance test suite, CLI generator (`attachment-storage-providers`) + watch/bootstrap/dynamicLoader wiring, `storageHost.ts`, Enterprise fail-closed gate, and `StorageDriverFactory` characterization tests.
- **Phase 2 (OSS Local Extraction, S3 Alignment & Downstream Hardening)**: Extract MIT OSS `@open-mercato/storage-provider-local` enabled by default in `apps/mercato` + `create-app/template`, align MIT OSS `@open-mercato/storage-s3`, add `resolveForAttachmentRecord` + `object_not_found`/`object_already_exists` error semantics, and harden downstream callers (`warranty_claims`, `staff`, `quota-recovery`, `ocr`, `document-structure`, `data_exit`, `agent_orchestrator`).
- **Phase 3 (OSS Dynamic Partition API & UI)**: `GET /api/attachments/storage-providers`, widened partition validation with secret-key rejection & optimistic lock verification, dynamic `PartitionStorageDriverSection.tsx` + `AttachmentPartitionSettings.tsx` refactor, 5-locale i18n, and `TC-ATT-034` / `TC-ATT-035` integration tests.
- **Phase 4 (Enterprise Kit + Cloudflare R2 + GCS)**: Private Enterprise `@open-mercato/enterprise-storage-kit`, `@open-mercato/enterprise-storage-cloudflare-r2`, and `@open-mercato/enterprise-storage-gcs` with `LICENSE.md`, conformance suites, container/emulator tests, and `TC-ATT-036` / `TC-ATT-037` integration tests.
- **Phase 5 (Enterprise Azure Blob + Docs + Capability Archive)**: Private Enterprise `@open-mercato/enterprise-storage-azure-blob` (with Azurite container tests), `packages/enterprise/README.md` + `apps/docs/docs/architecture/infrastructure-providers.mdx` + `UPGRADE_NOTES.md` updates, `TC-ATT-038`, and archiving the Delta into `.ai/specs/capabilities/attachment-storage-providers.md`.

## 📋 Implementation Plan

### Phase 1 — OSS Contract, Generator & Host Foundation
1. **Characterize existing storage resolution, validation, and read/delete contracts.** Run and extend baseline characterization tests (`driverFactory.test.ts`, `localDriver.test.ts`, `storageValidation.test.ts`, `api/file/[id]/__tests__/route.test.ts`, `api/partitions/__tests__/route.test.ts`, `storage-s3/__tests__/s3-driver.test.ts`, `storage-s3/__tests__/storage-validation.test.ts`, plus a new baseline `AttachmentPartitionSettings.test.tsx`) on the unchanged branch and commit them before altering runtime behavior.
2. **Add primitive-only OSS contract & shared conformance suite.** Create `packages/shared/src/lib/storage/attachment-storage-driver.ts` and `packages/shared/src/lib/storage/testing/conformance.ts`; export both subpaths in `packages/shared/package.json`. Unit-test metadata validation, reserved `open-mercato/*` enforcement, duplicate detection, secret scrubbing, and `Symbol.for` manifest registry caching.
3. **Add CLI generator and bootstrap/watch wiring.** Implement `packages/cli/src/lib/generators/attachment-storage-providers.ts`, register in `generators/index.ts`, `mercato.ts`, `generate-watch-{plan,runner,structure}.ts`, `packages/shared/src/lib/bootstrap/dynamicLoader.ts`, `apps/mercato/src/bootstrap-common.ts`, and `packages/create-app/template/src/bootstrap-common.ts`. Add generator and watch-plan unit tests.
4. **Implement `storageHost.ts` and fail-closed provider resolution.** Preserve the characterized fallback during the bridge. Add retired-key manifest loading and tests for both policies across all three resolvers, with zero calls to the local driver for retired keys. Verify the unchanged two-argument synchronous call still falls back for an unreserved legacy key, warns, and can migrate to explicit local in strict mode. Ship the JSDoc deprecation and upgrade notes with this phase. Add `packages/core/src/modules/attachments/lib/drivers/storageHost.ts` with static catalog resolution, `edition_unavailable` fail-closed check before `load()`/`settings()`/`create()`, lazy driver caching, and `AttachmentStorageConfigurationReason` additive extension (`edition_unavailable`, `driver_mismatch`). Unit-test every gate path under both `legacy` and `strict` policies.

### Phase 2 — Extract OSS Local Package, Align OSS S3 & Harden Consumers
5. **Extract `@open-mercato/storage-provider-local` (MIT OSS).** Create `packages/storage-provider-local/` (`package.json`, `build.mjs`, `watch.mjs`, `tsconfig.json`, `jest.config.cjs`, `src/index.ts`, `src/__tests__/local-driver.test.ts`), pass `describeAttachmentStorageDriverContract()`, add to `apps/mercato/package.json` and `packages/create-app/template/package.json.template`, create `apps/mercato/src/providers/attachment-storage.ts` with local enabled by default, run `yarn template:sync:fix`, and wire Docker packaging (`Dockerfile` 3-stage manifest copies + `/opt/prebuilt/dist/storage-provider-local`, `docker/scripts/dev-entrypoint.sh` `seed_prebuilt()`, `pkg_storage_provider_local_dist` on `app` and `mcp` in `docker-compose.fullapp.dev.yml` and `starters/docker/compose.fullapp.dev.yml`, verified by `scripts/__tests__/dockerfile-runtime-copy.test.mjs`).
6. **Keep `@deprecated` core `LocalStorageDriver` bridge & wire `StorageDriverFactory`.** Convert `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` to re-export/bridge from `@open-mercato/storage-provider-local`, add `resolveForAttachmentRecord` to `StorageDriverFactory`, and verify all existing unit tests pass without modification.
7. **Align `@open-mercato/storage-s3` (MIT OSS).** Add `openMercato.attachmentStorageDriver` metadata to `packages/storage-s3/package.json`, export `AttachmentStorageDriverDefinition` adapter (`driver.ts`), map `NoSuchKey`/`PreconditionFailed` cleanly while keeping existing error properties and `OM_ENABLE_STORAGE_S3` + Integration Marketplace + standalone `StorageService` behavior 100% intact. Pass `describeAttachmentStorageDriverContract()`.
8. **Update attachment routes, workers, and downstream consumers.** Update `api/file/[id]/route.ts`, `api/image/[id]/[[...slug]]/route.ts`, `api/route.ts`, `api/library/[id]/route.ts`, `cli.ts`, `workers/{quota-recovery,ocr,document-structure}.ts`, `warranty_claims/api/portal/attachments/route.ts` (resolve storage before DB deletion + 503 mapping), `staff/api/portal/support-tickets/[id]/attachments/route.ts`, `messages/lib/email-sender.ts`, `ai_assistant/lib/attachment-parts.ts`, `enterprise/data_exit`, and `enterprise/agent_orchestrator/lib/runtime/attachmentStager.ts` to use `resolveForAttachmentRecord` and recognize `object_not_found` / `object_already_exists`. Verify unit tests across all touched modules.

### Phase 3 — Dynamic Partition Storage API, UI & OSS Integration Tests
9. **Add `GET /api/attachments/storage-providers` and widen `/api/attachments/partitions`.** Implement `packages/core/src/modules/attachments/api/storage-providers/route.ts` with `metadata` and `openApi`; update `data/validators.ts`, `api/partitions/route.ts`, and `api/openapi.ts` to validate against registered active providers, reject forbidden secret keys in `configJson`, enforce optimistic locking on `PUT`/`DELETE`, and include `hasAttachments` in `GET`. Implement the remote binding guard and reservation serialization, and map the conflict to a localized form message. Cover the edit/upload race and metadata-only updates in route and upload service tests.
10. **Refactor Partition Settings UI with `PartitionStorageDriverSection.tsx` and 5-locale i18n.** Update `backend/config/attachments/page.tsx` to pass sanitized `storageProviders` from `storageHost.ts`, extract `PartitionStorageDriverSection.tsx` (<220 LOC) using DS primitives (`Select`, `Alert`, `StatusBadge`, `Input`, `SwitchField`, `lucide-react`), keep `s3Enabled` prop optional/BC, and update all 5 locale files (`en`, `de`, `es`, `ko`, `pl`). Run `yarn check:client-boundaries`, `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, and `yarn i18n:check-usage`.
11. **Add self-contained OSS integration tests (`TC-ATT-034`, `TC-ATT-035`).**
    - `TC-ATT-034-storage-providers-catalog-and-ui.spec.ts`: Exercises `GET /api/attachments/storage-providers`, `/backend/config/attachments` hydration + dialog open/create/edit/delete for default local provider, secret-key rejection (`400`) on `POST /api/attachments/partitions`, optimistic-lock `409` handling, and API fixture cleanup in `finally`.
    - Add binding-guard integration coverage with a remote test provider that supports endpoint overrides. Exercise rejected same-driver endpoint, prefix and credential-selector changes, an allowed metadata edit, and successful read/delete through the original binding.
    - Add a pre-upgrade legacy partition and attachment fixture with local bytes and an unresolved key. Verify legacy read/delete preserve behavior during the bridge, strict read/delete reject and retain metadata, and new partition references to that key are rejected under both policies. Verify reconciled local records remain accessible in strict mode.
    - `TC-ATT-035-partition-driver-switch-and-read-semantics.spec.ts`: Exercises upload/read/resize/delete on default extracted local provider, missing-object `404 STORAGE_FILE_MISSING` semantics, and Enterprise-gated `edition_unavailable` (`503`) refusal when Enterprise is off (zero local fallback).

### Phase 4 — Private Enterprise Kit, Cloudflare R2 & Google Cloud Storage
12. **Create `@open-mercato/enterprise-storage-kit` (private Enterprise) & extend Enterprise guard.** Scaffold `packages/enterprise-storage-kit/` following the Enterprise Packaging & Licensing Contract (`private: true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `repository.directory`, `exports` including `./conformance` and `./package.json`, `LICENSE.md` matching `packages/enterprise-queue-kit/LICENSE.md`), implement SigV4 streaming client, SSRF endpoint guard, canonical tenant+partition key-scope helpers, `0600` custody validator, `toLocalPathFromStream`, Enterprise gate, and unit tests. Add 3-stage `Dockerfile` manifest copies, extend `scripts/__tests__/dockerfile-runtime-copy.test.mjs` to cover `enterprise-storage-*`, and extend `scripts/ci/enterprise-contribution-guard.ts` (+ `scripts/__tests__/enterprise-contribution-guard.test.ts` and `CONTRIBUTING.md`) to guard `packages/enterprise-*/` alongside `packages/enterprise/`.
13. **Create `@open-mercato/enterprise-storage-cloudflare-r2` (private Enterprise).** Scaffold `packages/enterprise-storage-cloudflare-r2/` with full Enterprise manifest fields (`private: true`, `SEE LICENSE IN LICENSE.md`, `access: restricted`, `repository.directory`, `LICENSE.md`) and 3-stage `Dockerfile` manifest copies; implement R2 driver (`region: 'auto'`, jurisdiction hosts, 8 MiB multipart streaming, `IfNoneMatch: '*'`, `deletePendingUpload`, presigned URLs), pass full `describeAttachmentStorageDriverContract()` suite + mocked HTTP/MinIO container tests, and add `TC-ATT-036-enterprise-storage-r2.spec.ts` (self-contained API + UI test with cleanup in `finally`, gated on container/emulator env).
14. **Create `@open-mercato/enterprise-storage-gcs` (private Enterprise).** Scaffold `packages/enterprise-storage-gcs/` with full Enterprise manifest fields (`private: true`, `SEE LICENSE IN LICENSE.md`, `access: restricted`, `repository.directory`, `LICENSE.md`) and 3-stage `Dockerfile` manifest copies; implement GCS driver (ADC / Workload Identity / `0600` key file, resumable `ifGenerationMatch: 0` streaming, signed URLs, 404/412 mapping), pass full conformance suite + `fake-gcs-server` container tests, and add `TC-ATT-037-enterprise-storage-gcs.spec.ts` with same-driver bucket-change rejection. Add a separate integration case using a third-party Enterprise fixture: upload, replace the registration with a key-only retired entry, uninstall the fixture package, regenerate and restart under each policy, then exercise upload, read, delete and the synchronous resolver, asserting zero local-driver calls and intact attachment metadata. Restore the original registration and binding and verify reads recover.

### Phase 5 — Private Enterprise Azure Blob, Documentation & Delta Archive
15. **Create `@open-mercato/enterprise-storage-azure-blob` (private Enterprise).** Scaffold `packages/enterprise-storage-azure-blob/` with full Enterprise manifest fields (`private: true`, `SEE LICENSE IN LICENSE.md`, `access: restricted`, `repository.directory`, `LICENSE.md`) and 3-stage `Dockerfile` manifest copies; implement Azure Blob driver (`DefaultAzureCredential` / Managed Identity / SAS / connection string / account key, 8 MiB staged block streaming with `ifNoneMatch: '*'`, User Delegation / Account SAS signed URLs, `BlobNotFound`/412 mapping), pass full conformance suite + Azurite container tests, and add `TC-ATT-038-enterprise-storage-azure-blob.spec.ts` with same-driver container-change rejection.
16. **Update documentation, env templates, and upgrade notes.** Update `apps/mercato/.env.example` + `packages/create-app/template/.env.example`, `apps/docs/docs/architecture/infrastructure-providers.mdx`, `packages/enterprise/README.md` (adding `@open-mercato/enterprise-storage-{cloudflare-r2,gcs,azure-blob}` under **Enterprise Scalability Toolkit**), `BACKWARD_COMPATIBILITY.md` (additive change record for contract v1 + deprecated `LocalStorageDriver` bridge), and `UPGRADE_NOTES.md`. Run full configured validation gate (`yarn build:packages`, `yarn generate`, `yarn i18n:*`, `yarn typecheck`, `yarn test`, `yarn build:app`, plus `node --test scripts/__tests__/dockerfile-runtime-copy.test.mjs scripts/__tests__/enterprise-contribution-guard.test.ts`).
17. **Archive the Delta.** On the final implementation PR, write `.ai/specs/capabilities/attachment-storage-providers.md` from the `## 📝 Delta` section with `Source: .ai/specs/2026-12-08-pluggable-attachment-storage-providers.md`.

## Final Compliance Report — 2026-12-08

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`
- `.ai/ds-rules.md`
- `.ai/qa/AGENTS.md`
- `packages/core/AGENTS.md` / `packages/ui/AGENTS.md` / `packages/shared/AGENTS.md` / `packages/cli/AGENTS.md` / `packages/create-app/AGENTS.md` (via root Task Router and existing provider conventions)

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | Put external providers in dedicated workspace packages under `packages/<provider-package>/`; no provider logic in `packages/core` | Compliant | Local extracted to `packages/storage-provider-local`; S3 stays in `packages/storage-s3`; Enterprise cloud drivers live in `packages/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`. |
| root `AGENTS.md` | Filter tenant-scoped entities by `organization_id` / never expose cross-tenant data | Compliant | All partition queries preserve `tenantId` + `organizationId` scoping; every cloud driver enforces `org_<orgId>/tenant_<tenantId>` key scoping before I/O. |
| root `AGENTS.md` | Support optimistic locking on user-editable entities/forms | Compliant | `AttachmentPartitionSettings` keeps `buildOptimisticLockHeader` + `surfaceRecordConflict`; `PUT`/`DELETE /api/attachments/partitions` enforce lock verification. |
| root `AGENTS.md` | Mirror `apps/mercato/src/providers/**` and `.env.example` into `packages/create-app/template/` | Compliant | `src/providers/attachment-storage.ts` synced via `yarn template:sync:fix`; `bootstrap-common.ts`, `package.json.template`, and `.env.example` explicitly mirrored in Phases 1, 2, 5. |
| root `AGENTS.md` + `telemetry` | Structured logging (`createLogger`) and `reportError` on recorded error catches | Compliant | All driver/route error catches log redacted metadata via `createLogger` and call `getTelemetryRuntime()?.reportError(...)`. |
| `.ai/ds-rules.md` + `packages/ui/AGENTS.md` | Semantic status tokens, Tailwind text scale, DS primitives (`Select`, `Alert`, `StatusBadge`, `SwitchField`), `lucide-react` icons, `Cmd/Ctrl+Enter` + `Escape`, `aria-label` | Compliant | Specified in UI/UX and Frontend Architecture Contract; Boy Scout rule replaces legacy raw `<select>` in `AttachmentPartitionSettings`. |
| `packages/core/AGENTS.md` → API Routes | Routes export `metadata` and `openApi`; validate all inputs with Zod | Compliant | `GET /api/attachments/storage-providers` and updated `/api/attachments/partitions` declare `metadata`, `openApi`, and Zod schemas. |
| `packages/core/AGENTS.md` → Encryption | Credentials encrypted via Integration Marketplace (`defaultEncryptionMaps`) or kept in env/workload identity; zero plaintext secrets in DB | Compliant | `configJson` explicitly rejects secret keys; S3 Integration Marketplace credentials remain encrypted via `integrationCredentialsService`. |
| `BACKWARD_COMPATIBILITY.md` §1–§14 | Preserve frozen/stable surfaces; provide `@deprecated` bridge + `UPGRADE_NOTES.md` | Compliant | `LocalStorageDriver` core path bridged with `@deprecated` (`earliest-removal=0.13.0`); `'local'` and `'s3'` values, APIs, DI names, and schemas 100% preserved. |
| `.ai/specs/AGENTS.md` | Naming `{YYYY-MM-DD}-{slug}.md`, required sections, self-contained integration test plan | Compliant | `TC-ATT-034` through `TC-ATT-038` specified with API fixtures and teardown in `finally`. |
| Frontend Architecture Contract | Server/Client boundary map, `"use client"` ledger, <300 LOC leaf guardrail, budgets, verification plan | Compliant | `PartitionStorageDriverSection.tsx` (<220 LOC) keeps `AttachmentPartitionSettings.tsx` from growing; zero cloud SDKs in client bundle. |
| `Dockerfile` + `scripts/__tests__/dockerfile-runtime-copy.test.mjs` | Register all new workspace manifests in `builder`, `dev-build`, `runner` and seed default OSS provider dist volume in dev compose/entrypoint | Compliant | Phases 2, 4, and 5 register `storage-provider-local` and `enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}` in all 3 Docker stages and wire `pkg_storage_provider_local_dist` in dev compose + `dev-entrypoint.sh`. |
| `scripts/ci/enterprise-contribution-guard.ts` + `CONTRIBUTING.md` | Restrict commercial Enterprise package modifications to allowlisted contributors | Compliant | Phase 4 extends `enterprise-contribution-guard.ts` from `packages/enterprise/` to `packages/enterprise-*/` alongside `enterprise-storage-*` scaffolding. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | Existing `storage_driver` + `config_json` columns align with widened Zod schemas and zero-secret validation. |
| API contracts match UI/UX section | Pass | `GET /api/attachments/storage-providers` and `GET /api/attachments/partitions` (`hasAttachments`) supply every UI state and disclosure. |
| Risks cover all write operations and gates | Pass | Enterprise gate bypass, cross-tenant key escape, secret leakage, SSRF, driver switch stranding, and client bundle leakage all mitigated. |
| Delta `MODIFIED` requirements have `Frozen by:` tests | Pass | Every `MODIFIED` requirement cites concrete test files and starts its phase with a characterization step. |
| Enterprise packaging & gating rules consistent across all sections | Pass | `packages/enterprise-storage-*` naming, `private: true`, `SEE LICENSE IN LICENSE.md`, `access: restricted`, `repository.directory`, `LICENSE.md`, `packages/enterprise/README.md`, `Dockerfile` 3-stage manifest registration, `enterprise-contribution-guard.ts` `packages/enterprise-*/` coverage, and `OM_ENABLE_ENTERPRISE_MODULES=true` fail-closed `edition_unavailable`. |

### Non-Compliant Items
None.

### Verdict
The specification is ready for re-review. Phase 1 must ship the documented legacy bridge before any later removal of the fallback.

## Changelog

### 2026-12-08
- Initial specification drafted autonomously (`om-auto-write-spec` / `om-spec-writing --autonomous`) covering OSS Attachment Storage Provider contract v1, CLI generator & `src/providers/attachment-storage.ts`, extracted default-enabled MIT OSS `@open-mercato/storage-provider-local`, aligned MIT OSS `@open-mercato/storage-s3`, dynamic Partition Settings UI/API, and private Enterprise cloud storage providers (`@open-mercato/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`).

### Review follow-up — 2026-12-08

- Specified atomic protection for remote storage bindings and fail-closed resolution for removed providers, with acceptance and integration cases for both.
- Added the legacy unknown-key fallback deprecation window, operator migration steps, and retired manifest key handling for removed providers.

### 2026-12-09
- Confirmed and hardened `packages/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}` (`@open-mercato/enterprise-storage-*`) packaging & licensing checklist (`private: true`, `SEE LICENSE IN LICENSE.md`, `publishConfig.access = "restricted"`, `repository.directory`, `exports`, per-package `LICENSE.md`, `packages/enterprise/README.md` Scalability Toolkit entry) to match `enterprise-queue-*` and `enterprise-backup-storage-*`.
- Added mandatory `Dockerfile` 3-stage manifest copy requirements (`builder`, `dev-build`, `runner` before `yarn workspaces focus`) for `storage-provider-local` and `enterprise-storage-*`, plus dev dist-volume seeding (`docker/scripts/dev-entrypoint.sh`, `docker-compose.fullapp.dev.yml`, `starters/docker/compose.fullapp.dev.yml`, `scripts/__tests__/dockerfile-runtime-copy.test.mjs`) for default-enabled `storage-provider-local`.
- Added Phase 4 requirement to extend `scripts/ci/enterprise-contribution-guard.ts` (+ unit tests and `CONTRIBUTING.md`) from `packages/enterprise/` to `packages/enterprise-*/`.

### Review — 2026-12-08
- **Reviewer**: Agent (fresh-context scope-cohesion subagent + self-audit)
- **Security**: Passed after revision — added `superAdminOrAllowlistedOnly` / `allowedCredentialPrefixes` guard preventing multi-tenant arbitrary `credentialsEnvPrefix` binding, removed `publicBaseUrl` from R2 v1 `configJson`, kept secrets out of `configJson` and scrubbed in `AttachmentStorageDriverError`.
- **Performance**: Passed — lazy dynamic `import()` per provider, zero cloud SDKs in browser bundle, streaming multipart/resumable/block uploads.
- **Cache**: Passed — process-wide `Symbol.for` manifest & driver cache; catalog computed without DB queries.
- **Commands**: Passed — partition CRUD enforces optimistic locking (`409`) and Zod validation; `resolveForAttachmentRecord` preserves historical files on driver switch.
- **Risks**: Passed — promoted `configFields` to static `package.json` metadata (zero `import()` when Enterprise is off), specified legacy `OM_ENABLE_STORAGE_S3` ↔ `storageHost` catalog bridge, clarified async lazy load vs sync `resolveForAttachment`, and recorded reviewer's `SPLIT_RECOMMENDED` note on Q1 (retained single phased spec across 5 independent PRs per explicit brief).
- **Verdict**: Approved — ready for implementation across Phases 1–5.
