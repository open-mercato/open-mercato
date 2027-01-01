# Pluggable Storage Providers

Extends: .ai/specs/implemented/SPEC-045i-storage-hub.md
Extends: .ai/specs/2026-10-01-attachment-storage-validation.md
Extends: .ai/specs/2026-11-05-attachment-file-read-error-semantics.md

## 📝 TLDR

Open Mercato deployments need a **platform-wide, pluggable Storage Provider layer** usable by **every module** (Attachments, Documents, Sales/Invoices, Catalog imports/exports, Excel Sync, Data Exit Kit, Agent Orchestrator, Marketing Automation, and custom app modules) across heterogeneous backends — **Local filesystem** (default MIT OSS), **Amazon S3 / S3-compatible** (MIT OSS), and commercial **Enterprise** cloud providers for **Cloudflare R2**, **Google Cloud Storage (GCS)**, and **Azure Blob Storage** — using the same app-owned `src/providers/*` registration architecture established for Cache (`cache.ts`), Queue (`queue.ts`), KMS (`kms.ts`), Backup Storage (`backup-storage.ts`), and Document OCR (`ocr.ts`).

Today, `LocalStorageDriver` is hardcoded inside `packages/core/src/modules/attachments/lib/drivers/localDriver.ts`, `AttachmentPartitionSettings` and `partitionFieldsSchema` hardcode a closed `'local' | 's3'` union, `storageService` and `/api/storage-providers/s3/*` exist only inside `@open-mercato/storage-s3`, and other modules have no provider-agnostic DI or HTTP API to store, stream, list, sign, or delete tenant-scoped files across registered storage providers or Integration Marketplace storage integrations. This specification introduces:
1. A primitive-only OSS **Storage Driver contract & shared provider host** (`@open-mercato/shared/lib/storage/{storage-driver,storage-host,storage-service,testing}`),
2. An app-owned `src/providers/storage.ts` registry + `yarn generate` manifest (`.mercato/generated/storage-providers.generated.ts`),
3. Extraction of the built-in local driver into an enabled-by-default MIT OSS package (`@open-mercato/storage-provider-local`) and alignment of MIT OSS `@open-mercato/storage-s3` (preserving 100% of `OM_ENABLE_STORAGE_S3`, Integration Marketplace credentials, `storageService`, and `/api/storage-providers/s3/*`),
4. A **cross-module Storage API** — both programmatic DI (`storageProviderService` / `ScopedStorageClient`) and provider-agnostic HTTP (`/api/storage-providers/*` + unauthenticated verified public serving `/api/storage-providers/public/[token]/[slug]`) — so any module can upload files, get shareable **public links** (`visibility: 'public'` → `publicUrl`), private download/signed URLs, or streams across any registered storage provider or Integration Marketplace storage integration without coupling to `attachments` internals or cloud SDKs,
5. Dynamic per-partition provider discovery and UI configuration for Attachments as a first-class consumer,
6. Private commercial Enterprise cloud storage packages (`@open-mercato/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`) gated fail-closed behind `OM_ENABLE_ENTERPRISE_MODULES=true`, and
7. **Module Facts & Agent Harness updates** (`module-facts.ts`, `AGENTS.md`, `packages/create-app/agentic/guides/*`, `AGENTS.md.template`, and standalone eval harness coverage via `om-refresh-standalone-harness`) so coding agents automatically discover and use `storageProviderService`, public/private links, and `src/providers/storage.ts`.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Rationale | Confirm? |
|---|---|---|---|---|
| Q1 | Keep the OSS contract/generator/local-extraction/S3-alignment/cross-module-API/UI and the three Enterprise cloud providers (`cloudflare-r2`, `gcs`, `azure-blob`) in one phased spec or split into an OSS spec + a separate `.ai/specs/enterprise/` spec? | **One phased spec in `.ai/specs/2026-12-08-pluggable-storage-providers.md` mapped to 5 independently mergeable PRs** (Phases 1–3 OSS; Phases 4–5 private Enterprise driver packages). | Confirmed explicitly so the v1 contract and cross-module Storage API are proven across 5 distinct backends (POSIX FS, AWS S3, Cloudflare R2, GCS, Azure Blob) while isolating OSS and commercial packages cleanly across separate PRs and directories. | confirmed |
| Q2 | What should the app provider file, generated manifest, shared contract subpaths, metadata key, and package names be? | **`src/providers/storage.ts`** (`storageProviders` + optional `retiredStorageProviderKeys` → `.mercato/generated/storage-providers.generated.ts`), **`@open-mercato/shared/lib/storage/{storage-driver,storage-host,storage-service,testing}`**, metadata key **`openMercato.storageDriver`**, MIT OSS **`@open-mercato/storage-provider-local`** + **`@open-mercato/storage-s3`**, and private Enterprise **`@open-mercato/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`**. | Mirrors `src/providers/{cache,queue,kms}.ts` for general tenant/application storage used by any module, while `src/providers/backup-storage.ts` (`@open-mercato/enterprise-backup-storage-*`) stays intentionally separate for DB-independent instance disaster-recovery backups. | confirmed |
| Q3 | How should persisted `AttachmentPartition.storageDriver` / `Attachment.storageDriver` values (`'local'`, `'s3'`, `'legacyPublic'`) and cross-module provider selectors map to namespaced provider IDs (`open-mercato/<name>`)? | **Dual-key compatibility (`driverKey` + namespaced `id`)**: each driver declares both `id: 'open-mercato/<name>'` and `driverKey` (`'local'`, `'s3'`, `'cloudflare-r2'`, `'gcs'`, `'azure-blob'`; third-party drivers may use their namespaced `id` or a declared unique `driverKey`). Existing `'local'`, `'s3'`, and read-only `'legacyPublic'` rows require zero backfill. | Preserves stored keys and API shapes for existing local, S3, and read-only legacy-public records while adopting the platform's reserved `open-mercato/*` namespace rule across all modules. | reversible |
| Q4 | How should storage providers receive credentials (deployment env/workload identity vs. Integration Marketplace) without introducing cross-tenant credential hijacking? | **Deployment environment & native cloud identity first** (Cloudflare R2 env keys, GCP ADC / Workload Identity / `0600` key file, Azure Managed Identity / Entra / SAS / connection string / account key via `settings(env)`), PLUS a generic **Integration Marketplace `CredentialEnhancer` hook** (`registerStorageCredentialEnhancer(driverKey, enhancer)` on `storage-host`) that preserves 100% of `@open-mercato/storage-s3`'s encrypted Integration Marketplace credentials AND lets future storage integrations plug in identically for both `storageProviderService` and `StorageDriverFactory`. Raw secrets are never stored in `attachment_partitions.config_json` or accepted in caller `config` overrides. Per-partition / caller `credentialsEnvPrefix` on Enterprise providers is **restricted to superadmins or an operator-declared `allowedCredentialPrefixes` allowlist** (default: disabled for tenant admins). | `config_json` is unencrypted JSONB returned by `GET /api/attachments/partitions`, and allowing arbitrary env prefixes from tenant-scoped admins would enable cross-tenant credential binding in shared deployments. | reversible |
| Q5 | Should Enterprise drivers fail closed on `OM_ENABLE_ENTERPRISE_MODULES !== true` even when `OM_ATTACHMENT_STORAGE_POLICY=legacy`? | **Yes — always fail closed with `edition_unavailable` (HTTP 503, redacted)** before evaluating `load()`, `settings()`, or `create()`, across both `storageProviderService` and `StorageDriverFactory`, never silently falling back to `local`. | Enterprise gating is a licensing and data-sovereignty invariant; silently writing tenant files to local disk when Enterprise is disabled would violate customer storage expectations and hide configuration errors. Retired manifest keys also fail closed under either policy; the documented legacy unknown-key fallback applies only to pre-upgrade Attachment partition/record resolution during its deprecation window. | reversible |
| Q6 | How should reads/deletes behave after an administrator switches an Attachment partition's `storageDriver`, and how should UI edits behave when a partition's configured provider is disabled or Enterprise-gated? | **Per-attachment driver resolution + guarded UI edit**: uploads always use the partition's current driver and stamp `attachment.storageDriver = driver.key`; reads/downloads/OCR/structure/staging/deletes use `resolveForAttachmentRecord(attachment, scope)` so historical `'local'` / `'legacyPublic'` attachments remain readable after switching a partition to cloud storage (failing closed with `driver_mismatch` if a historical remote driver's config is no longer present). In the partition dialog, an unavailable or Enterprise-gated driver displays a warning `Alert` and disables save until the operator activates the provider or explicitly selects an available driver. | Prevents stranding existing local files on partition cutover without adding DB columns, preserves existing `s3SelectedWhileUnavailable` UX semantics, and surfaces clear remediation guidance. | reversible |
| Q7 | How should non-attachment modules upload files, get public links, and consume registered storage providers / Integration Marketplace storage integrations without coupling to `attachments`? | **Two complementary provider-agnostic APIs with explicit `visibility: 'private' \| 'public'`**: (1) **DI service `storageProviderService`** (`@open-mercato/shared/lib/storage/storage-service`) returning a tenant-scoped `ScopedStorageClient` whose `putObject`/`putStream` return `{ key, downloadUrl, publicUrl? }` and expose `getPublicUrl()` / `getSignedUrl()`, and (2) **HTTP REST API `/api/storage-providers/*`** including verified public serving `GET /api/storage-providers/public/[token]/[slug]` (stateless HMAC-SHA256 capability URL restricted to the `public/` prefix, working identically across Local, S3, R2, GCS, and Azure Blob, with optional deployment-env CDN override `OM_STORAGE_<PROVIDER>_PUBLIC_BASE_URL`). Modules that additionally need Attachment Library UI, dynamic image resizing (`/api/attachments/image/[id]`), or OCR continue using `attachmentService.createScoped`. | Lets any built-in or custom module upload files and immediately get safe public or private links on any configured provider with zero DB migration, zero `attachments` coupling, and zero cloud SDK imports, while preserving `/api/storage-providers/s3/*` and `storageService` 100% backward-compatibly. | confirmed |
| Q8 | How should coding agents in both the monorepo and generated standalone apps discover and correctly use these new Storage Provider capabilities? | **Update generated Module Facts + monorepo `AGENTS.md` + Standalone Agent Harness (`om-refresh-standalone-harness`)**: emit `storageProviderService`, `storage_providers.{view,manage}`, `/api/storage-providers/*`, and static registered storage provider summaries in `module-facts.ts`, add Storage Providers routing to root/package `AGENTS.md`, update `packages/create-app/agentic/guides/{infrastructure-providers,integrations}.md` + `AGENTS.md.template`, and add failure-first eval harness cases validated with `yarn harness:validate --all` and `harness:validate-knowledge-change`. | Without module-facts and standalone harness coverage, agents fall back to raw `fs`, hardcode cloud SDKs, or couple custom modules to `attachments` internals. | confirmed |

## 📝 Overview

This specification defines a **platform-wide, app-owned npm Storage Provider architecture** for Open Mercato (`src/providers/storage.ts`). Any module in the monorepo or a standalone app — including **Attachments**, **Documents**, **Sales**, **Catalog**, **Excel Sync**, **Data Exit Kit**, **Agent Orchestrator**, **Marketing Automation**, and custom modules — can use registered storage providers through one unified contract and API across:

- **OSS (MIT, open-source)**:
  - `@open-mercato/storage-provider-local` (`open-mercato/local`, `driverKey: 'local'`) — extracted from core and registered **by default** in `apps/mercato/src/providers/storage.ts` and `packages/create-app/template/src/providers/storage.ts`.
  - `@open-mercato/storage-s3` (`open-mercato/s3`, `driverKey: 's3'`) — existing MIT OSS package aligned with the v1 contract while keeping `OM_ENABLE_STORAGE_S3`, Integration Marketplace credentials (`storage_s3` under `storage_hubs`), env-prefix credentials, custom endpoints/MinIO, standalone `storageService`, `/api/storage-providers/s3/*` routes, and strict validation 100% backward-compatible.
- **Enterprise (Commercial, `private: true`, gated by `OM_ENABLE_ENTERPRISE_MODULES=true`)**:
  - `@open-mercato/enterprise-storage-kit` — shared private Enterprise authoring kit, SigV4 streaming client, path/scope containment helpers, `0600` non-symlink custody validator, and reusable conformance suite.
  - `@open-mercato/enterprise-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`)
  - `@open-mercato/enterprise-storage-gcs` (`open-mercato/gcs`, `driverKey: 'gcs'`)
  - `@open-mercato/enterprise-storage-azure-blob` (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`)

> **Relationship to Backup Storage (`src/providers/backup-storage.ts`)**: Instance-level disaster-recovery database backups (`@open-mercato/enterprise-backup-storage-*`) intentionally stay on their own separate provider family because DR backups must operate independently of the database and tenant scoping on isolated recovery hosts (`mercato-backup` CLI). Tenant/application file and object storage across all modules belongs on **`src/providers/storage.ts`**.

> **Market Reference**: Benchmarked against **Rails Active Storage**, **League Flysystem**, **Apache OpenDAL / Rust `object_store`**, and **Django Storages**:
> - **Adopted**: Flysystem/OpenDAL's primitive-only driver contract with normalized error taxonomy, capability flags, and shared conformance suite; Active Storage's per-record persisted service/driver column (`Attachment.storageDriver`) so partition cutovers do not silently misroute historical files; Django Storages / OpenDAL's first-class Workload Identity (GCP ADC) and Managed Identity (`DefaultAzureCredential`) authentication alongside explicit/Marketplace credentials; create-only conditional writes (`IfNoneMatch: '*'` / `ifGenerationMatch: 0` / `flag: 'wx'`) matching Open Mercato's fenced quota reservations.
> - **Rejected**: Active Storage's unauthenticated redirect-to-bucket default (violates Open Mercato's owner-scoped access resolvers and private-file permission model); Flysystem's unrestricted arbitrary adapter options stored verbatim in DB (violates Open Mercato's zero-secret `configJson` invariant); automatic cross-cloud migration workers inside v1 (deferred — operators who need bucket-to-bucket backfill can run a dedicated migration tool later without complicating the driver contract).

## 📝 Problem Statement

Open Mercato already standardizes app-owned infrastructure providers under `src/providers/` for **Cache** (`cache.ts`), **Queue** (`queue.ts`), **KMS** (`kms.ts`), **Backup Storage** (`backup-storage.ts`, PR #11973), and **Document OCR** (`ocr.ts`, PR #11963). Application/tenant file storage has six structural gaps relative to that standard:

1. **Attachments-coupled local driver & registry**: `LocalStorageDriver` lives inside `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` and is eagerly coupled to `StorageDriverFactory` (`driverFactory.ts:3,40,69,109,119`), rather than participating in a platform-wide, app-registered npm provider manifest (`src/providers/storage.ts`).
2. **No provider-agnostic cross-module Storage API**: Other modules (e.g., `documents`, `catalog`, `sales`, `data_exit`, `sync_excel`, `agent_orchestrator`, custom modules) cannot resolve or consume registered storage providers or Integration Marketplace storage credentials without either coupling directly to `packages/core/src/modules/attachments/` internals or depending on `@open-mercato/storage-s3`'s S3-specific `storageService` / `/api/storage-providers/s3/*` endpoints.
3. **Closed `'local' | 's3'` Attachment Partition model**:
   - `packages/core/src/modules/attachments/data/validators.ts:22` hardcodes `storageDriver: z.enum(['local', 's3'])`.
   - `packages/core/src/modules/attachments/components/AttachmentPartitionSettings.tsx:80-83` hardcodes `ALL_STORAGE_DRIVER_OPTIONS` with only `local` and `s3` and an S3-only config fieldset.
   - `packages/core/src/modules/attachments/backend/config/attachments/page.tsx:10` passes only `s3Enabled: boolean` instead of a sanitized provider catalog.
4. **No Enterprise cloud storage drivers**: Multi-cloud and enterprise deployments on Cloudflare R2, Google Cloud Storage, or Azure Blob Storage cannot use native SDKs/identities (GCP Workload Identity / ADC, Azure Managed Identity / Entra ID, Cloudflare R2 jurisdiction endpoints) without either shoehorning S3-compatibility workarounds or forking `packages/core`.
5. **Inconsistent error & edition boundaries**: `api/file/[id]/route.ts:28` checks a hardcoded `MISSING_STORAGE_OBJECT_CODES` set (`ENOENT`, `NoSuchKey`, `NotFound`) that omits Azure `BlobNotFound` and a contract-level `object_not_found` code; `StorageDriverFactory` has no `edition: 'oss' | 'enterprise'` fail-closed gate (`edition_unavailable`) and does not route reads/deletes by `Attachment.storageDriver` when a partition switches drivers.
6. **Uneven downstream caller handling**: Several non-attachments callers (`warranty_claims/api/portal/attachments/route.ts:212-220`, `staff/api/portal/support-tickets/[id]/attachments/route.ts:78`, `enterprise/agent_orchestrator/lib/runtime/attachmentStager.ts:89-93`, `enterprise/data_exit/lib/runService.ts:75-91`) resolve `storageDriverFactory` directly; warranty portal deletion removes metadata before resolving storage, and some callers do not map `AttachmentStorageConfigurationError` to redacted 503 responses.

## 📝 Prior spec drift

Audited prior specifications against `origin/main` before drafting:

| Prior spec | Section | What the spec says | Current code state on `origin/main` |
|---|---|---|---|
| `.ai/specs/implemented/SPEC-045i-storage-hub.md` | §2.1, §4, §5.3, §15 | Describes a `storage_providers` hub, `S3StorageDriver` under `lib/drivers/s3Driver.ts`, `AttachmentBlob` in §15 compliance check, and `StorageDriver` with only `store`/`read`/`delete`/`toLocalPath`. | `S3StorageDriver` lives in `@open-mercato/storage-s3` (`packages/storage-s3/src/modules/storage_s3/lib/s3-driver.ts`) gated by `OM_ENABLE_STORAGE_S3`; standalone `StorageService` + `/api/storage-providers/s3/*` + `storage_providers.manage` ACL live only inside `storage_s3`; no `AttachmentBlob` entity exists; `StorageDriver` (`packages/core/src/modules/attachments/lib/drivers/types.ts`) already includes `prepareStoragePath?`, `readStream?`, `storeStream?`, `deleteStrict?`; `driverFactory.ts` uses `Symbol.for('@open-mercato/AttachmentStorageDrivers')`. |
| `.ai/specs/2026-10-01-attachment-storage-validation.md` | Architecture & Caller Integration Boundary | Notes `warranty_claims`, `documents`, and `agent_orchestrator` `attachmentStager` as outside localized 503 / resolve-before-delete coverage (tracked in #7941). | Still true on `origin/main`: `warranty_claims/api/portal/attachments/route.ts:212-226` deletes the DB record before calling `resolveForPartition`, and `attachmentStager.ts:92` calls `resolveForPartition` without `Attachment.storageDriver` routing. |
| `.ai/specs/2026-11-05-attachment-file-read-error-semantics.md` | Error mapping | Maps `ENOENT`, `NoSuchKey`, `NotFound` to 404 `STORAGE_FILE_MISSING` and all other read errors to 500 `STORAGE_READ_FAILED`. | Matches `packages/core/src/modules/attachments/api/file/[id]/route.ts:28,117-130`. Needs additive support for `StorageDriverError('object_not_found')` and Azure `BlobNotFound`. |

No prior spec is superseded in full; all three remain valid and are **extended** additively.

## 📝 Proposed Solution

Introduce a **platform-wide, versioned, primitive-only OSS Storage Provider architecture** mirroring `src/providers/{cache,queue,kms,backup-storage}.ts`, shared by **every module** and consumed by Attachments as its partition-aware client:

1. **Primitive-Only OSS Contract, Shared Host & Service Types (`@open-mercato/shared/lib/storage/*`)**:
   - `@open-mercato/shared/lib/storage/storage-driver`: Declares `STORAGE_DRIVER_CONTRACT_VERSION = 1`, `StorageDriverDefinition<TSettings, TConfig>`, `StorageDriverInstance`, `StorageProviderRegistration`, `StorageDriverPackageMetadata`, `StorageConfigFieldDescriptor`, `StorageDriverError` (with secret scrubbing and bundle-safe `Symbol.for` discriminator), `defineStorageDriver()`, `defineStorageProviderRegistration()`, and global manifest loader hooks (`setStorageProviderManifestLoader`, `registerStorageProviderManifest`, `readStorageProviderManifest`).
   - `@open-mercato/shared/lib/storage/storage-host`: Owns the shared provider catalog (`getStorageProviderCatalog()`), lazy dynamic driver loader & cache (`globalThis[Symbol.for('@open-mercato/StorageProviderHost')]`), fail-closed Enterprise gate (`edition_unavailable`), retired-key registry, default provider selection (`OM_DEFAULT_STORAGE_PROVIDER`), and generic Integration Marketplace credential-enhancer registry (`registerStorageCredentialEnhancer`, `registerStorageProviderMetadata`, `registerLegacyStorageDriver`).
   - `@open-mercato/shared/lib/storage/storage-service`: Declares the cross-module `StorageProviderService` & `ScopedStorageClient` interfaces, `STORAGE_PROVIDER_SERVICE_DI_KEY = 'storageProviderService'`, and a framework-agnostic `createStorageProviderService(...)` factory so any module (or CLI/worker) can store, stream, read, list, delete, sign, and probe tenant-scoped objects across any registered provider.
   - `@open-mercato/shared/lib/storage/testing`: Exports `describeStorageDriverContract()` conformance suite.
   - Zero imports from `@open-mercato/core` or `@open-mercato/enterprise` — safely imported by `@open-mercato/cli`, `@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/documents`, `@open-mercato/enterprise`, `@open-mercato/storage-*`, `@open-mercato/enterprise-storage-*`, `apps/mercato`, `packages/create-app/template`, and custom app modules.
2. **App-Owned Provider Registry (`src/providers/storage.ts`) + Generator**:
   - Exports `storageProviders: readonly StorageProviderRegistration[]` and optional `retiredStorageProviderKeys?: readonly string[]`.
   - Ships with **`@open-mercato/storage-provider-local` registered and enabled by default** in both `apps/mercato/src/providers/storage.ts` and `packages/create-app/template/src/providers/storage.ts` (synced via `yarn template:sync:fix`), plus commented opt-in examples for `@open-mercato/storage-s3` and Enterprise providers (`cloudflare-r2`, `gcs`, `azure-blob`).
   - New CLI generator `packages/cli/src/lib/generators/storage-providers.ts` emits `.mercato/generated/storage-providers.generated.ts`, wired into `generators/index.ts`, `mercato.ts`, `generate-watch-{plan,runner,structure}.ts`, `apps/mercato/src/bootstrap-common.ts`, `packages/create-app/template/src/bootstrap-common.ts`, and `packages/shared/src/lib/bootstrap/dynamicLoader.ts`.
3. **Cross-Module DI & HTTP Storage APIs (Usable by Any Module)**:
   - **DI (`storageProviderService`)**: Registered automatically in the app DI container (`packages/core/src/modules/attachments/di.ts` so zero `src/modules.ts` migration is needed for existing standalone apps) and typed via `@open-mercato/shared/lib/storage/storage-service`. Any module injects `storageProviderService` and calls `forDefault({ scope })`, `forProvider('cloudflare-r2', { scope })`, `forPartition('exports', scope)`, or `forObject(ref, scope)` to obtain a tenant-scoped `ScopedStorageClient` with automatic Integration Marketplace credential enhancement, tenant+org+namespace key isolation, secret scrubbing, and opt-in quota accounting.
   - **Provider-agnostic HTTP API (`/api/storage-providers/*`)**:
     - `GET /api/storage-providers` — sanitized provider catalog (zero secrets; used by Attachment Partition Settings UI, admin tools, and any module UI).
     - `POST /api/storage-providers/[provider]/objects` — scoped upload (multipart/binary, enforcing upload size caps, MIME/executable safety, and tenant quota reservations).
     - `GET /api/storage-providers/[provider]/objects` — scoped listing by `namespace` + `prefix`.
     - `GET /api/storage-providers/[provider]/objects/download` — scoped download/stream with safe `Content-Disposition` and `404 STORAGE_FILE_MISSING`.
     - `DELETE /api/storage-providers/[provider]/objects` — scoped idempotent delete.
     - `POST /api/storage-providers/[provider]/objects/signed-url` + `PUT /api/storage-providers/[provider]/objects/signed-upload/[token]` — presigned download URLs and server-fenced quota-enforced signed upload relay (`501 STORAGE_CAPABILITY_UNSUPPORTED` when a provider lacks signed URLs).
     - `POST /api/storage-providers/[provider]/probe` — non-destructive connectivity/credential health check.
   - **ACL**: Promotes `storage_providers.manage` (already translated in `auth/i18n/{en,de,es,ko,pl}.json` and granted to `superadmin`/`admin` when S3 is enabled) and additive `storage_providers.view` into always-enabled core (`packages/core/src/modules/attachments/acl.ts` + `setup.ts`, deduplicating cleanly with `storage_s3`).
4. **Extracted MIT OSS Local Driver (`@open-mercato/storage-provider-local`)**:
   - Moves the implementation of `LocalStorageDriver` out of `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` into a dedicated MIT OSS workspace package `packages/storage-provider-local/`, added as a direct dependency of `apps/mercato/package.json` and `packages/create-app/template/package.json.template`.
   - Preserves 100% of existing local behavior (`STORAGE_LOCAL_ROOT` / legacy `ATTACHMENTS_STORAGE_ROOT`, `ATTACHMENTS_PARTITION_<CODE>_ROOT`, `org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>`, `flag: 'wx'`, `resolveContainedPath`, `storeStream`/`readStream`, `deleteStrict`, no-op `toLocalPath` cleanup).
   - `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` becomes a thin `@deprecated` compatibility re-export/bridge (preserving `LocalStorageDriver` import path and class signature per `BACKWARD_COMPATIBILITY.md` §3–§4).
5. **Aligned MIT OSS S3 Provider (`@open-mercato/storage-s3`)**:
   - Exports `openMercato.storageDriver` metadata (`id: 'open-mercato/s3'`, `driverKey: 's3'`, `edition: 'oss'`, `mode: 'remote'`) and a `defineStorageDriver(...)` registration entrypoint alongside its existing `storage_s3` module (`OM_ENABLE_STORAGE_S3=true`, Integration Marketplace credentials, `credentialsEnvPrefix`, ambient IAM, custom endpoints/MinIO, `forcePathStyle`, strict validation, standalone `storageService`, and `/api/storage-providers/s3/*`).
   - Registers its Integration Marketplace `CredentialEnhancer` on `storage-host` so **both** `storageProviderService.forProvider('s3', { scope })` (for any module!) and `StorageDriverFactory` (for Attachments) automatically resolve the tenant's encrypted Marketplace S3 credentials!
6. **Private Enterprise Cloud Storage Providers (`packages/enterprise-storage-*`)**:
   - Strictly commercial packages (`private: true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `edition: 'enterprise'`, per-package `LICENSE.md`, documented in `packages/enterprise/README.md`).
   - Gated fail-closed at runtime behind `OM_ENABLE_ENTERPRISE_MODULES=true` (throwing `StorageDriverError('edition_unavailable')` → HTTP 503 before calling `load()`, `settings()`, or `create()`, never falling back to `local`).
   - Packages:
     - `@open-mercato/enterprise-storage-kit` (private shared helper + conformance suite `describeStorageDriverContract`, SigV4 streaming client, SSRF endpoint safety, tenant/namespace key-scope helpers, `0600` non-symlink custody validator)
     - `@open-mercato/enterprise-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`)
     - `@open-mercato/enterprise-storage-gcs` (`open-mercato/gcs`, `driverKey: 'gcs'`)
     - `@open-mercato/enterprise-storage-azure-blob` (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`)
7. **Attachments Dynamic Partition Configuration & UI (First-Class Consumer)**:
   - `StorageDriverFactory` delegates provider discovery, lazy loading, Enterprise gating, and credential enhancement to `@open-mercato/shared/lib/storage/storage-host`, preserving its partition lookup, `resolveForAttachmentRecord`, binding guard, and legacy fallback bridge.
   - `/backend/config/attachments` (`page.tsx`) reads the sanitized catalog from `storage-host` (and client interactions can query `GET /api/storage-providers`), and `AttachmentPartitionSettings` delegates driver selection and per-driver fields to `PartitionStorageDriverSection.tsx`.

### Design Decisions

| Decision | Rationale |
|---|---|
| Host the primitive contract, shared provider host, and `StorageProviderService` interface in `@open-mercato/shared/lib/storage/*` with zero `@open-mercato/core` or `@open-mercato/enterprise` imports | Allows any package or custom module (`core`, `documents`, `enterprise`, `ai-assistant`, `marketing-automation`, `apps/*/src/modules/*`) to consume registered storage providers without importing `attachments` internals, creating circular dependencies, or coupling published OSS packages to `private: true` Enterprise packages. |
| Register `storageProviderService` in DI and mount `/api/storage-providers/*` inside always-enabled core (`attachments` module wiring) rather than requiring a new entry in every standalone app's `src/modules.ts` | Zero breaking upgrade step for existing standalone apps while exposing a clean, module-agnostic DI token (`storageProviderService`) and canonical URL namespace (`/api/storage-providers/*`) that matches existing `/api/storage-providers/s3/*` and `storage_providers.manage`. |
| Provide BOTH `storageProviderService` (DI) and `/api/storage-providers/*` (HTTP), while keeping `StorageDriverFactory` and `storageService` intact | Modules running in-process use strongly-typed, zero-HTTP-overhead `ScopedStorageClient` (with streaming and `toLocalPath`); external integrations/UIs use `/api/storage-providers/*`; existing `attachments` and `storage-s3` consumers keep 100% BC (`BACKWARD_COMPATIBILITY.md` §3, §4, §7, §9). |
| Route HTTP signed uploads (`POST /api/storage-providers/[provider]/objects/signed-url` with `operation: 'upload'`) through a server-fenced relay (`PUT .../signed-upload/[token]`) | Preserves MIME/executable validation, max upload byte caps, and atomic tenant quota reservations across all providers, matching `@open-mercato/storage-s3`'s hardened security model. |
| Retain `StorageDriverFactory` DI key and existing sync/async methods, while adding `resolveForAttachmentRecord(attachment, scope)` | Satisfies `BACKWARD_COMPATIBILITY.md` §3, §4, §9 and lets attachment reads, image resizing, OCR, document structure, staging, and deletions honor `attachment.storageDriver` after partition driver switches without mutating historical DB rows. |
| Enforce `OM_ENABLE_ENTERPRISE_MODULES=true` in BOTH `storage-host` and inside every Enterprise driver package | Defense in depth: even if a caller constructs or imports an Enterprise driver directly, it fails closed with `edition_unavailable` when Enterprise is disabled. |
| Use zero-SDK SigV4 streaming client for Cloudflare R2 (reusing the proven `enterprise-backup-storage-kit` pattern) and official `@google-cloud/storage` + `@azure/storage-blob` + `@azure/identity` for GCS and Azure Blob | Minimizes R2 bundle/dependency surface while supporting R2-specific `region: 'auto'` and jurisdiction hosts (`eu`, `fedramp`); official GCP/Azure SDKs provide battle-tested Workload Identity, Managed Identity/Entra, and resumable/staged-block streaming already vetted in the monorepo. |
| Keep secrets strictly out of `attachment_partitions.config_json` and caller `config` overrides | `config_json` is returned in `GET /api/attachments/partitions` and is not encrypted-at-rest; rejecting secret keys (`secretAccessKey`, `connectionString`, `sasToken`, `accountKey`, `privateKey`, `clientSecret`) prevents accidental DB/API/log credential leaks. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Keep the provider registry attachment-only (`src/providers/attachment-storage.ts`, `GET /api/attachments/storage-providers`) | Forces other modules (`documents`, `catalog`, `sales`, `data_exit`, custom modules) to couple to `attachments` DB tables/partitions or build duplicate storage-provider stacks. |
| Merge `src/providers/backup-storage.ts` into `src/providers/storage.ts` | Instance-level disaster-recovery backups (`mercato-backup` CLI) must remain DB-independent, bootstrap-free, and isolated from tenant file storage and Integration Marketplace credentials. |
| Introduce a brand-new required core module `packages/core/src/modules/storage_providers/` in `src/modules.ts` | Would force every standalone Open Mercato app to edit `src/modules.ts` on upgrade; keeping the shared runtime in `@open-mercato/shared/lib/storage/*` and registering DI/routes through always-enabled core delivers the exact same clean cross-module API with zero migration friction. |
| Put all cloud drivers inside `packages/core/src/modules/attachments/` | Bloats core with cloud SDK dependencies, violates the `packages/<provider>` rule in root `AGENTS.md`, and mixes commercial Enterprise code into MIT OSS `packages/core`. |
| Route Cloudflare R2, GCS, and Azure Blob through `@open-mercato/storage-s3` interoperability shims | Azure Blob is not S3-compatible; GCS HMAC interop cannot use GCP Workload Identity / ADC; R2 needs jurisdiction endpoints, `region: 'auto'`, and Enterprise licensing separation. |
| Replace `AttachmentPartition.storageDriver` values (`'local'`, `'s3'`) with mandatory `'open-mercato/local'` migration | Breaking change to existing database rows, API contracts (`BACKWARD_COMPATIBILITY.md` §7–§8), and downstream clients expecting `'local'` / `'s3'`. |

## 📝 Delta

### Capability: storage-providers

#### ADDED Requirement: Pluggable Storage Provider Contract, Generator, and Fail-Closed Enterprise Gate
The system SHALL allow applications to declare storage providers in `src/providers/storage.ts`, compile a static manifest via `yarn generate` (`.mercato/generated/storage-providers.generated.ts`), validate static `openMercato.storageDriver` package metadata (`contractVersion: 1`, namespaced `id`, `driverKey`, `mode`, `edition`), and enforce `OM_ENABLE_ENTERPRISE_MODULES=true` fail-closed before loading or instantiating any `edition: 'enterprise'` provider.

##### Scenario: Default local provider resolves without extra configuration
- WHEN a fresh monorepo or `create-app` deployment boots with default `src/providers/storage.ts`
- THEN `@open-mercato/storage-provider-local` (`open-mercato/local`, `driverKey: 'local'`) is registered as active, `storageProviderService.getDefaultProviderKey()` resolves `'local'`, and uploads/reads/deletes behave identically to the prior core-embedded local driver

##### Scenario: Enterprise storage provider fails closed when Enterprise is disabled
- WHEN any module (`storageProviderService`) or Attachment partition references an `edition: 'enterprise'` provider (`cloudflare-r2`, `gcs`, `azure-blob`, or a third-party Enterprise driver) and `OM_ENABLE_ENTERPRISE_MODULES` is not `true` (under either `OM_ATTACHMENT_STORAGE_POLICY=legacy` or `strict`)
- THEN storage resolution fails closed with `StorageDriverError('edition_unavailable')` (mapped to `AttachmentStorageConfigurationError('edition_unavailable')` for attachment routes; HTTP 503, redacted) before calling `load()`, `settings()`, or `create()`, and NEVER falls back to local disk

##### Scenario: Explicit `OM_DEFAULT_STORAGE_PROVIDER` fails closed when unavailable
- WHEN a deployment sets `OM_DEFAULT_STORAGE_PROVIDER=cloudflare-r2` and `cloudflare-r2` is unregistered or Enterprise is disabled
- THEN `storageProviderService.forDefault({ scope })` fails closed (`not_registered` or `edition_unavailable`) and NEVER silently falls back to `local`

##### Scenario: Secret scrubbing on driver configuration and transport errors
- WHEN a storage driver rejects malformed settings or fails with a transport/SDK error containing URL credentials, SAS `sig=` tokens, `AccountKey=`, `SharedAccessSignature=`, `X-Amz-Signature`, or service-account private keys
- THEN `StorageDriverError` scrubs all secrets from `message` and `cause` before logging, telemetry reporting, or HTTP error mapping

##### Scenario: Partition configJson and caller config overrides reject raw cloud secrets
- WHEN a caller submits `POST /api/attachments/partitions`, `PUT /api/attachments/partitions`, or `storageProviderService.forProvider(..., { config })` with secret-bearing keys (`accessKeyId`, `secretAccessKey`, `sessionToken`, `connectionString`, `sasToken`, `accountKey`, `privateKey`, `clientSecret`)
- THEN the request/call is rejected (`400` field error on `configJson`, or `StorageDriverError('invalid_config')`) without persisting or logging the payload

#### ADDED Requirement: Cross-Module Storage Provider Service (`storageProviderService`) & Provider-Agnostic HTTP API (`/api/storage-providers/*`)
The system SHALL expose a provider-agnostic DI service `storageProviderService` (typed in `@open-mercato/shared/lib/storage/storage-service`) and HTTP REST API (`/api/storage-providers`, `/api/storage-providers/[provider]/objects`, `/objects/download`, `/objects/signed-url`, `/objects/signed-upload/[token]`, `/probe`) so any module or authorized API client can discover active providers, leverage registered Integration Marketplace credential enhancers (such as `storage_s3`), and execute tenant+organization+namespace-scoped object operations (`putObject`, `putStream`, `getObject`, `getStream`, `toLocalPath`, `deleteObject`, `deletePendingUpload`, `listObjects`, `getSignedUrl`, `probe`) across any registered storage provider without coupling to `attachments` internals.

##### Scenario: Non-attachment module uploads a public file and serves it via `publicUrl` across any provider
- WHEN another module (e.g., `catalog`, `marketing_automation`, `content`, or a custom app module) calls `storageProviderService.forDefault({ scope }).putObject({ namespace: 'banners', fileName: 'hero.webp', buffer, contentType: 'image/webp', visibility: 'public' })` (or `POST /api/storage-providers/[provider]/objects` with `visibility=public`)
- THEN the object is stored under `{pathPrefix}public/banners/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_hero.webp`, the call returns `publicUrl` (`/api/storage-providers/public/[token]/hero.webp`, or configured `OM_STORAGE_<PROVIDER>_PUBLIC_BASE_URL` when `mode: 'cdn'` is enabled) with zero raw `tenantId`/`orgId` in the URL, and an unauthenticated `GET` to `publicUrl` streams the file with `200`, `X-Content-Type-Options: nosniff`, safe `Cache-Control`, and safe `Content-Disposition` identically on Local, S3, Cloudflare R2, GCS, and Azure Blob

##### Scenario: Private objects and tampered tokens cannot be served via the public route
- WHEN an unauthenticated caller sends a forged/tampered token to `GET /api/storage-providers/public/[token]/[slug]`, or a module requests `getPublicUrl()` on an object uploaded with `visibility: 'private'` (outside the `public/` prefix)
- THEN `getPublicUrl()` rejects with `StorageDriverError('scope_violation')` and the public HTTP route fails closed with `403`/`404` before issuing any driver I/O

##### Scenario: Non-attachment module stores and reads private objects via `storageProviderService`
- WHEN another module (e.g., `documents`, `sales`, `catalog`, `data_exit`, or a custom app module) resolves `storageProviderService` from DI and calls `forDefault({ scope })` or `forProvider('cloudflare-r2', { scope })` with `namespace: 'invoices'` (default `visibility: 'private'`)
- THEN `putObject`/`putStream` write to `{pathPrefix}invoices/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>` with conditional create-only safety and omit `publicUrl`, `getObject`/`getStream`/`listObjects`/`deleteObject` enforce tenant+org scope before I/O, and the calling module requires zero imports from `attachments` or any cloud SDK

##### Scenario: Non-attachment module transparently uses Integration Marketplace S3 credentials
- WHEN `OM_ENABLE_STORAGE_S3=true` and a tenant has configured `storage_s3` credentials in Integration Marketplace
- THEN calling `storageProviderService.forProvider('s3', { scope })` automatically resolves the tenant's encrypted Marketplace credentials via `storage-host`'s `CredentialEnhancer` and executes object operations cleanly

##### Scenario: Cross-tenant object read or delete is rejected fail-closed
- WHEN a module or HTTP client authenticated for `(tenantA, orgA)` requests download, list, signed URL, or delete on a key belonging to `(tenantB, orgB)` via `storageProviderService` or `/api/storage-providers/[provider]/objects*`
- THEN the request fails closed (`scope_violation` / HTTP `403`) before issuing any storage driver I/O

##### Scenario: Provider-agnostic HTTP catalog reports active, disabled, and Enterprise-gated providers without leaking secrets
- WHEN an authorized caller (`storage_providers.view`, `storage_providers.manage`, or `attachments.manage`) requests `GET /api/storage-providers` with `local` registered, `s3` disabled, and `cloudflare-r2` registered while `OM_ENABLE_ENTERPRISE_MODULES=false`
- THEN the response lists `local` as `status: 'ready'`, `s3` as `status: 'disabled'`, and `cloudflare-r2` as `status: 'enterprise_required'` (with `configFields: []`), containing zero secret values or raw SDK errors

##### Scenario: Provider-agnostic HTTP upload and signed upload enforce MIME, size, and quota fencing
- WHEN an authorized caller (`storage_providers.manage`) uploads via `POST /api/storage-providers/[provider]/objects` or requests `POST /api/storage-providers/[provider]/objects/signed-url` (`operation: 'upload'`) followed by `PUT /api/storage-providers/[provider]/objects/signed-upload/[token]`
- THEN the server enforces executable-extension/active-content safety, max upload byte limits, and atomic tenant quota reservations before committing bytes to the target provider; requesting `signed-url` on a provider with `capabilities.signedUrls === false` (e.g., `local`) returns HTTP `501` (`STORAGE_CAPABILITY_UNSUPPORTED`)

##### Scenario: Existing standalone S3 HTTP endpoints and `storageService` remain backward-compatible
- WHEN an existing client calls `/api/storage-providers/s3/{upload,download,delete,list,signed-url,signed-upload/[token]}` or resolves `storageService` from DI with `OM_ENABLE_STORAGE_S3=true`
- THEN behavior, paths, payloads, and `storage_providers.manage` authorization remain unchanged

#### ADDED Requirement: Module Facts & Agent Harness Discoverability
The system SHALL expose `storageProviderService`, `storage_providers.{view,manage}`, `/api/storage-providers/*`, and static registered storage provider metadata (`id`, `driverKey`, `mode`, `edition`, `capabilities`, `credentialModes` — zero secrets) in `yarn generate` module facts (`packages/cli/src/lib/generators/module-facts.ts`), document the contract and provider registration workflow in monorepo `AGENTS.md` and standalone harness guides (`packages/create-app/agentic/guides/{infrastructure-providers,integrations}.md`, `AGENTS.md.template`), and validate agent usage through refreshed failure-first standalone harness evaluations (`om-refresh-standalone-harness`).

##### Scenario: Coding agent inspects generated module facts and harness guides to implement file uploads in a custom module
- WHEN a monorepo or standalone-app agent builds a custom module that needs file uploads and public/private links
- THEN generated module facts surface `storageProviderService` (`@open-mercato/shared/lib/storage/storage-service`), `/api/storage-providers/*`, `storage_providers.{view,manage}`, and active registered storage providers, and the standalone harness eval suite passes confirming the agent uses `storageProviderService` (and `src/providers/storage.ts` when adding a provider) instead of raw `fs` or `attachments` internals

#### ADDED Requirement: Three First-Party Enterprise Cloud Storage Drivers
The system SHALL provide three independently installable commercial Enterprise driver packages (`private: true`, `edition: 'enterprise'`, `LICENSE.md`, gated by `OM_ENABLE_ENTERPRISE_MODULES=true`) implementing `StorageDriverDefinition` and passing the shared conformance suite (`describeStorageDriverContract`):
1. `@open-mercato/enterprise-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`)
2. `@open-mercato/enterprise-storage-gcs` (`open-mercato/gcs`, `driverKey: 'gcs'`)
3. `@open-mercato/enterprise-storage-azure-blob` (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`)

##### Scenario: Cloudflare R2 upload, stream, read, toLocalPath, and delete
- WHEN `open-mercato/cloudflare-r2` is registered, `OM_ENABLE_ENTERPRISE_MODULES=true`, and either `storageProviderService.forProvider('cloudflare-r2', ...)` or a partition with `storageDriver: 'cloudflare-r2'` runs with valid account/bucket/jurisdiction settings and env credentials
- THEN `store`/`storeStream` upload with SigV4 (`region: 'auto'`, jurisdiction host, `IfNoneMatch: '*'`, multipart streaming with abort-on-failure), `read`/`readStream` enforce tenant+namespace key scoping and map missing objects to `object_not_found` (HTTP 404 `STORAGE_FILE_MISSING`), `toLocalPath` streams to a `0700`/`0600` temp file with cleanup, and `deleteStrict`/`deletePendingUpload` remove the object and abort orphaned multipart uploads

##### Scenario: Google Cloud Storage upload, stream, read, toLocalPath, and delete
- WHEN `open-mercato/gcs` is registered, `OM_ENABLE_ENTERPRISE_MODULES=true`, and either `storageProviderService.forProvider('gcs', ...)` or a partition with `storageDriver: 'gcs'` runs with valid bucket settings and ADC/Workload Identity or a `0600` non-symlink key file
- THEN `store`/`storeStream` write with `ifGenerationMatch: 0` create-only precondition and resumable streaming, `read`/`readStream` enforce tenant+namespace key scoping and map 404 to `object_not_found`, `toLocalPath` downloads to a `0700`/`0600` temp file with cleanup, and `deleteStrict` deletes the object idempotently

##### Scenario: Azure Blob Storage upload, stream, read, toLocalPath, and delete
- WHEN `open-mercato/azure-blob` is registered, `OM_ENABLE_ENTERPRISE_MODULES=true`, and either `storageProviderService.forProvider('azure-blob', ...)` or a partition with `storageDriver: 'azure-blob'` runs with valid container settings and Managed Identity/Entra, SAS, connection string, or account key auth
- THEN `store`/`storeStream` upload block blobs with `ifNoneMatch: '*'` create-only precondition and staged block streaming, `read`/`readStream` enforce tenant+namespace key scoping and map `BlobNotFound`/404 to `object_not_found`, `toLocalPath` downloads to a `0700`/`0600` temp file with cleanup, and `deleteStrict` deletes the blob idempotently

##### Scenario: Unsafe custody file or SSRF endpoint fails closed
- WHEN a GCS service-account key file has permissions looser than `0600` or is a symlink, or a custom R2/GCS/Azure endpoint targets a private/loopback/link-local/metadata IP without the explicit operator internal-endpoint opt-in
- THEN the driver fails closed (`custody_permissions_unsafe` / `unsafe_endpoint`) before opening the key file or issuing any network request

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
- WHEN an attachment and its partition use a third-party Enterprise provider, the operator replaces the registration with a retired-key entry (`retiredStorageProviderKeys`) and regenerates the manifest, and the app restarts under `OM_ATTACHMENT_STORAGE_POLICY=legacy`
- THEN upload, read, delete, and cross-module `storageProviderService.forProvider()` fail with `503 ATTACHMENT_STORAGE_CONFIGURATION_INVALID` / `StorageDriverError` and reason `unknown_driver`, with zero local storage calls and no attachment metadata removed. The synchronous compatibility resolver throws `unknown_driver` for the same key before I/O.

##### Scenario: Legacy consumers retain fallback during the bridge release
- GIVEN a pre-upgrade partition and attachment with an unresolved legacy key, known local bytes, and no active or retired manifest entry for that key
- WHEN a pre-upgrade consumer calls the unchanged synchronous factory signature, or an attachment route resolves the historical data under `legacy`
- THEN the existing local fallback continues during the bridge release, with a redacted deprecation warning. Under `strict` these lookups return `unknown_driver`. Creating a partition, changing its driver, or calling `storageProviderService.forProvider()` with the same unresolved key is rejected under either policy.
- WHEN the consumer switches to explicit `local` and the operator reconciles the historical records to their verified local binding
- THEN the consumer and the reconciled records work under `strict`.

##### Scenario: Missing object error semantics hold across all cloud drivers
- WHEN `GET /api/attachments/file/{id}` or `GET /api/storage-providers/{provider}/objects/download` reads an object whose backing blob was deleted in Local, S3, Cloudflare R2, GCS, or Azure Blob
- THEN the route returns HTTP `404` with `{ error: "File not available", code: "STORAGE_FILE_MISSING" }`

Frozen by: `packages/core/src/modules/attachments/lib/drivers/__tests__/driverFactory.test.ts`, `packages/core/src/modules/attachments/lib/drivers/__tests__/localDriver.test.ts`, `packages/core/src/modules/attachments/lib/drivers/__tests__/storageValidation.test.ts`, `packages/core/src/modules/attachments/api/file/[id]/__tests__/route.test.ts`, `packages/core/src/modules/attachments/api/partitions/__tests__/route.test.ts`, `packages/storage-s3/src/modules/storage_s3/__tests__/s3-driver.test.ts`, `packages/storage-s3/src/modules/storage_s3/__tests__/storage-validation.test.ts`

#### MODIFIED Requirement: Dynamic Partition Storage Driver Selection UI
The `Settings → Storage → Attachment partitions` dialog (`AttachmentPartitionSettings`) SHALL dynamically list all registered storage providers from the server-supplied `storage-host` catalog, render provider-specific non-secret configuration fields and credential source choices, display `Enterprise` / unavailable warning disclosures when a partition references an inactive or Enterprise-gated provider, warn before changing the driver of an existing partition, and preserve optimistic locking (`updatedAt` / `surfaceRecordConflict`) and 5-locale i18n.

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
    ProvFile["NEW: apps/mercato/src/providers/storage.ts\n(+ create-app/template synced via yarn template:sync:fix)"]
    Gen["NEW: yarn generate ->\n.mercato/generated/storage-providers.generated.ts"]
    Bootstrap["MODIFIED: bootstrap-common.ts + dynamicLoader.ts"]
    ProvFile --> Gen --> Bootstrap
  end

  subgraph SharedStorage["OSS Primitive-Only Storage Platform (@open-mercato/shared/lib/storage/*)"]
    Contract["NEW: storage-driver.ts\n(v1 contract, errors, metadata validation)"]
    Host["NEW: storage-host.ts\n(catalog, edition gate, lazy loader, credential enhancers, cache)"]
    SvcTypes["NEW: storage-service.ts\n(StorageProviderService, ScopedStorageClient)"]
    Host --> Contract
    SvcTypes --> Host
  end

  subgraph CoreSurface["Core Runtime & APIs (@open-mercato/core)"]
    DI["MODIFIED: di.ts\n(registers storageProviderService + storageDriverFactory)"]
    HttpApi["NEW: /api/storage-providers/*\n(catalog, objects CRUD, signed-url, probe)"]
    Factory["MODIFIED: StorageDriverFactory\n(+ resolveForAttachmentRecord, partition validation)"]
    Legacy["EXISTING: LegacyPublicStorageDriver (read-only)"]
    AttRoutes["EXISTING (updated): attachments api/*, workers/*, cli"]
    UI["MODIFIED: config/attachments/page.tsx +\nAttachmentPartitionSettings + PartitionStorageDriverSection"]
    DI --> SvcTypes
    DI --> Factory
    HttpApi --> DI
    Factory --> Host
    Factory --> Legacy
    AttRoutes --> Factory
    UI --> Host
  end

  subgraph OssDrivers["MIT OSS Provider Packages"]
    LocalPkg["NEW (MIT, default enabled): @open-mercato/storage-provider-local"]
    S3Pkg["EXISTING (MIT, aligned): @open-mercato/storage-s3\n(+ Marketplace CredentialEnhancer + /api/storage-providers/s3/* BC)"]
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

  subgraph Consumers["Platform Consumers (Any Module — DI or HTTP)"]
    OtherMods["documents, sales, catalog, sync_excel,\nmarketing_automation, custom app modules"]
    Portal["warranty_claims & staff portal attachments"]
    Workers["OCR, document-structure, quota-recovery"]
    EntModules["enterprise: data_exit & agent_orchestrator"]
  end

  ProvFile --> Contract
  Bootstrap --> Contract
  LocalPkg --> Contract
  S3Pkg --> Contract
  S3Pkg -.Marketplace enhancer.-> Host
  Kit --> Contract
  Host -.default load.-> LocalPkg
  Host -.opt-in load.-> S3Pkg
  Host -.enterprise-gated lazy load.-> R2
  Host -.enterprise-gated lazy load.-> GCS
  Host -.enterprise-gated lazy load.-> Azure
  OtherMods --> DI
  Portal --> Factory
  Workers --> Factory
  EntModules --> DI
  EntModules --> Factory
```

**Architecture takeaway:** `@open-mercato/shared/lib/storage/*` is strictly primitive-only (zero imports from `@open-mercato/core` or `@open-mercato/enterprise`), allowing the CLI generator, `core`, OSS drivers (`storage-provider-local`, `storage-s3`), private Enterprise drivers (`enterprise-storage-*`), and **every other module** (`documents`, `catalog`, `sales`, `data_exit`, `agent_orchestrator`, custom modules) to share one STABLE v1 contract, one fail-closed host, and one cross-module `storageProviderService` + `/api/storage-providers/*` API. Attachments sits cleanly on top as a partition-aware consumer rather than owning the storage provider layer.

### Module & Package Placement

| Package / Path | Role | License / Visibility |
|---|---|---|
| `packages/shared/src/lib/storage/storage-driver.ts` | Contract v1 types, `defineStorageDriver`, `defineStorageProviderRegistration`, `StorageDriverError` (secret scrubbing + bundle-safe marker), `globalThis[Symbol.for(...)]` manifest loader/cache, SSRF/key-scope/config-field helper types | MIT OSS (`@open-mercato/shared/lib/storage/storage-driver`) |
| `packages/shared/src/lib/storage/storage-host.ts` | Platform-wide storage host runtime: sanitized provider catalog, Enterprise fail-closed gate, retired-key registry, lazy dynamic loader/cache, `OM_DEFAULT_STORAGE_PROVIDER` resolution, generic `registerStorageCredentialEnhancer` / `registerStorageProviderMetadata` / `registerLegacyStorageDriver` | MIT OSS (`@open-mercato/shared/lib/storage/storage-host`) |
| `packages/shared/src/lib/storage/storage-service.ts` | Cross-module `StorageProviderService`, `ScopedStorageClient`, `StorageScope`, `STORAGE_PROVIDER_SERVICE_DI_KEY = 'storageProviderService'`, and `createStorageProviderService()` factory | MIT OSS (`@open-mercato/shared/lib/storage/storage-service`) |
| `packages/shared/src/lib/storage/testing/conformance.ts` | Reusable `describeStorageDriverContract()` Jest conformance suite (also re-exported/extended by `enterprise-storage-kit`) | MIT OSS (`@open-mercato/shared/lib/storage/testing`) |
| `packages/storage-provider-local/` | Extracted local filesystem storage driver (`open-mercato/local`, `driverKey: 'local'`), default-enabled in app & template | MIT OSS (`publishConfig.access = "public"`) |
| `packages/storage-s3/` | Existing S3 module & driver aligned to `openMercato.storageDriver` (`open-mercato/s3`, `driverKey: 's3'`, `edition: 'oss'`), registering its Integration Marketplace `CredentialEnhancer` on `storage-host` with 100% BC for `storageService` and `/api/storage-providers/s3/*` | MIT OSS (`publishConfig.access = "public"`) |
| `packages/enterprise-storage-kit/` | Shared SigV4 streaming client (R2/S3-compat), SSRF endpoint validator (DNS + IPv4/IPv6 + redirect block), canonical tenant+namespace key-scope helpers, `0600` non-symlink custody validator, Enterprise activation guard, streaming temp-file helper | Commercial Enterprise (`private: true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `LICENSE.md`) |
| `packages/enterprise-storage-cloudflare-r2/` | Cloudflare R2 driver (`open-mercato/cloudflare-r2`, `driverKey: 'cloudflare-r2'`, `edition: 'enterprise'`) | Commercial Enterprise (`private: true`, `LICENSE.md`) |
| `packages/enterprise-storage-gcs/` | Google Cloud Storage driver (`open-mercato/gcs`, `driverKey: 'gcs'`, `edition: 'enterprise'`) | Commercial Enterprise (`private: true`, `LICENSE.md`) |
| `packages/enterprise-storage-azure-blob/` | Azure Blob Storage driver (`open-mercato/azure-blob`, `driverKey: 'azure-blob'`, `edition: 'enterprise'`) | Commercial Enterprise (`private: true`, `LICENSE.md`) |
| `packages/enterprise/README.md` | Documents `@open-mercato/enterprise-storage-{cloudflare-r2,gcs,azure-blob}` under Enterprise Scalability Toolkit and links licensing/setup terms | Commercial Enterprise docs |
| `packages/core/src/modules/attachments/di.ts` + `acl.ts` + `setup.ts` | Registers `storageProviderService` in DI (wired with `storage-host`, `attachmentQuotaService`, `attachmentQuotaRecoveryScheduler`, and `storageDriverFactory.resolveForPartition`) and promotes `storage_providers.manage` + additive `storage_providers.view` into always-enabled core | MIT OSS (`@open-mercato/core`) |
| `packages/core/src/modules/attachments/api/{get,post,put,delete}/storage-providers/*` | Provider-agnostic HTTP Storage API (`GET /api/storage-providers`, `POST/GET/DELETE /api/storage-providers/[provider]/objects`, `GET .../objects/download`, `POST .../objects/public-url`, `POST .../objects/signed-url`, `PUT .../objects/signed-upload/[token]`, `POST .../probe`, and unauthenticated verified `GET /api/storage-providers/public/[token]/[slug]`) | MIT OSS (`@open-mercato/core`) |
| `packages/core/src/modules/attachments/lib/drivers/{driverFactory,storageValidation,localDriver,types,index}.ts` | Attachment partition adapter delegating to `@open-mercato/shared/lib/storage/storage-host`, `resolveForAttachmentRecord`, deprecated `LocalStorageDriver` re-export bridge | MIT OSS (`@open-mercato/core`) |
| `packages/core/src/modules/attachments/api/partitions/route.ts` + `data/validators.ts` + `api/openapi.ts` | Widened driver key validation, secret-key rejection on `configJson`, atomic remote binding guard, optimistic locking verification on `PUT`/`DELETE` | MIT OSS (`@open-mercato/core`) |
| `packages/core/src/modules/attachments/backend/config/attachments/page.tsx` + `components/{AttachmentPartitionSettings,PartitionStorageDriverSection}.tsx` | Dynamic storage provider selector, per-provider config fields, Enterprise/unavailable disclosures | MIT OSS (`@open-mercato/core`) |
| `packages/cli/src/lib/generators/storage-providers.ts` (+ `generators/index.ts`, `mercato.ts`, `generate-watch-{plan,runner,structure}.ts`) | `yarn generate` manifest emitter for `src/providers/storage.{ts,js}` → `.mercato/generated/storage-providers.generated.ts` | MIT OSS (`@open-mercato/cli`) |
| `packages/cli/src/lib/generators/module-facts.ts` (+ `module-facts*.test.ts`) | Emits `storageProviderService` DI fact, `storage_providers.{view,manage}` ACL facts, `/api/storage-providers/*` route facts, and sanitized static `storageProviders` manifest summary in generated facts for agent discovery | MIT OSS (`@open-mercato/cli`) |
| `AGENTS.md` + `packages/{shared,core,cli}/AGENTS.md` + `packages/create-app/agentic/{guides/{infrastructure-providers,integrations}.md,shared/AGENTS.md.template,shared/ai/harness/*}` | Monorepo & standalone agent routing, guides, surface inventory, and failure-first eval harness cases for `storageProviderService`, public/private links, and `src/providers/storage.ts` | Agent harness & docs |
| `packages/shared/src/lib/bootstrap/dynamicLoader.ts` | `loadStorageProviderManifestFromAppRoot()` mirroring `loadBackupStorageProviderManifestFromAppRoot()` | MIT OSS (`@open-mercato/shared`) |
| `apps/mercato/src/providers/storage.ts` + `packages/create-app/template/src/providers/storage.ts` | App-owned static provider registrations with `@open-mercato/storage-provider-local` enabled by default; synced via `yarn template:sync:fix` (`SYNC_FOLDERS` already includes `'providers'`) | App & starter template |
| `apps/mercato/src/bootstrap-common.ts` + `packages/create-app/template/src/bootstrap-common.ts` | Wires `setStorageProviderManifestLoader(...)` alongside cache/queue/KMS/backup-storage loaders (manually mirrored in both files) | App & starter template |
| `Dockerfile` + `docker/scripts/dev-entrypoint.sh` + `docker-compose.fullapp.dev.yml` + `starters/docker/compose.fullapp.dev.yml` + `scripts/__tests__/dockerfile-runtime-copy.test.mjs` | 3-stage `package.json` manifest copies for every new workspace package (`storage-provider-local`, `enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`) and dev dist-volume seeding for default-enabled `storage-provider-local` | Build & Docker infra |
| `scripts/ci/enterprise-contribution-guard.ts` + `scripts/__tests__/enterprise-contribution-guard.test.ts` + `CONTRIBUTING.md` | Extends the Enterprise contribution allowlist guard from `packages/enterprise/` to `packages/enterprise-*/` (covering `enterprise-storage-*`, `enterprise-backup-storage-*`, and `enterprise-queue-*`) | CI governance |

### Enterprise Packaging & Licensing Contract

Every added commercial Enterprise storage package MUST use the `packages/enterprise-storage-<slug>/` directory and `@open-mercato/enterprise-storage-<slug>` npm package name (`kit`, `cloudflare-r2`, `gcs`, `azure-blob`), matching the repository's `packages/enterprise-*` naming convention (`enterprise-queue-*`, `enterprise-backup-storage-*`).

Every `packages/enterprise-storage-*` package (`kit`, `cloudflare-r2`, `gcs`, `azure-blob`) MUST declare:
1. `"name": "@open-mercato/enterprise-storage-<slug>"`
2. `"private": true`
3. `"license": "SEE LICENSE IN LICENSE.md"`
4. `"publishConfig": { "access": "restricted" }`
5. `"repository": { "type": "git", "url": "https://github.com/open-mercato/open-mercato", "directory": "packages/enterprise-storage-<slug>" }`
6. `"exports"` exposing `"."` (`{ "types": "./src/index.ts", "default": "./dist/index.js" }`) and `"./package.json": "./package.json"` (plus `"./conformance"` on `@open-mercato/enterprise-storage-kit`, mirroring `@open-mercato/enterprise-backup-storage-kit`)
7. `"openMercato": { "storageDriver": { "contractVersion": 1, "id": "open-mercato/<name>", "driverKey": "<key>", "mode": "remote", "edition": "enterprise", ... } }` on every driver package (`cloudflare-r2`, `gcs`, `azure-blob`; omitted on `kit`, which is a helper library)
8. A package-root `LICENSE.md` matching `packages/enterprise-queue-sqs/LICENSE.md` / `packages/enterprise-queue-kit/LICENSE.md` (commercial software notice naming `@open-mercato/enterprise-storage-<slug>`, developer-only evaluation allowance, prohibition on production/commercial use/redistribution/modification without a commercial license, and a link to `packages/enterprise/README.md`)
9. An entry in `packages/enterprise/README.md` (under **Enterprise Scalability Toolkit**, documenting `@open-mercato/enterprise-storage-{cloudflare-r2,gcs,azure-blob}`, their activation flag `OM_ENABLE_ENTERPRISE_MODULES=true`, and setup/licensing links)
10. **Zero imports or dependencies from any `private: true` `packages/enterprise-*` package into OSS packages** (`@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/cli`, `@open-mercato/storage-provider-local`, `@open-mercato/storage-s3`, or `packages/create-app/template/package.json.template`)
11. **Runtime fail-closed gate**: Both `storage-host.ts` (before calling `registration.load()`, `registration.settings()`, or `driver.create()`) AND the driver package's own `create()` function check `parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false) === true`, throwing `StorageDriverError('edition_unavailable')` whenever Enterprise is off.

### Monorepo Docker Wiring & Enterprise Contribution Guard

1. **Docker 3-stage manifest registration (`Dockerfile`)**: `scripts/__tests__/dockerfile-runtime-copy.test.mjs` requires every workspace package under `packages/*` to copy its `package.json` before `yarn install --immutable` (in `builder` and `dev-build`) and before `RUN yarn workspaces focus @open-mercato/app --production` (in `runner`). Accordingly:
   - Phase 2 adds `packages/storage-provider-local/package.json` to all three stages (`builder`, `dev-build`, `runner`), stages `COPY --from=dev-build /app/packages/storage-provider-local/dist /opt/prebuilt/dist/storage-provider-local` in `dev`, appends `storage-provider-local` to `seed_prebuilt()` in `docker/scripts/dev-entrypoint.sh`, and declares + mounts `pkg_storage_provider_local_dist:/app/packages/storage-provider-local/dist` on both `app` and `mcp` in `docker-compose.fullapp.dev.yml` and `starters/docker/compose.fullapp.dev.yml` (mirroring `queue-provider-local`).
   - Phases 4–5 add `packages/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}/package.json` to all three `Dockerfile` stages (`builder`, `dev-build`, and `runner` before `yarn workspaces focus`) and extend `scripts/__tests__/dockerfile-runtime-copy.test.mjs` to assert `enterprise-storage-*` production-focus coverage alongside `enterprise-queue-*`.
2. **Enterprise Contribution Guard (`scripts/ci/enterprise-contribution-guard.ts`)**: Today `ENTERPRISE_PREFIX` in `scripts/ci/enterprise-contribution-guard.ts` only guards `packages/enterprise/`. Before or alongside Phase 4 (when `packages/enterprise-storage-*` packages are added), extend `enterprise-contribution-guard.ts` (with unit tests in `scripts/__tests__/enterprise-contribution-guard.test.ts` and a matching policy note in `CONTRIBUTING.md`) to guard `packages/enterprise/` and `packages/enterprise-*/` (`enterprise-storage-*`, `enterprise-backup-storage-*`, `enterprise-queue-*`) under the same allowlisted-contributor policy.

### Downstream Consumer Integration Matrix

Every existing caller of `storageDriverFactory`, `storageService`, or `LocalStorageDriver` across the monorepo — plus the new cross-module entry point for non-attachment modules — was audited and mapped:

| Consumer | File(s) | Current behavior | Target behavior in this spec |
|---|---|---|---|
| **Any module (documents, catalog, sales, marketing_automation, custom modules)** | Resolves `storageProviderService` via Awilix DI (`@open-mercato/shared/lib/storage/storage-service`) | No provider-agnostic API; modules had to couple to `attachments` or `storage-s3`'s S3-only `storageService`. | Resolves `storageProviderService` directly from DI (`forDefault`, `forProvider`, `forPartition`, `forObject`) with zero `attachments` or cloud SDK imports; automatically uses Marketplace credentials (S3) or deployment/workload identity (R2, GCS, Azure Blob) and enforces tenant+org+namespace isolation. |
| **External HTTP clients & cross-module admin tools** | `/api/storage-providers/*` (NEW) & `/api/storage-providers/s3/*` (EXISTING BC) | Only S3-specific `/api/storage-providers/s3/*` existed (and only when `OM_ENABLE_STORAGE_S3=true`). | Provider-agnostic `/api/storage-providers` catalog + `/api/storage-providers/[provider]/{objects,objects/download,objects/signed-url,objects/signed-upload/[token],probe}` work across Local, S3, R2, GCS, Azure Blob, and custom providers; `/api/storage-providers/s3/*` stays 100% BC. |
| Public upload / delete API (Attachments) | `packages/core/src/modules/attachments/api/route.ts` | Uses `resolveForPartition` for POST and DELETE; wraps with `withAttachmentStorageErrors`. | POST continues using `resolveForPartition` and stamps `attachment.storageDriver = driver.key`. DELETE uses `resolveForAttachmentRecord(record, scope)` inside the transaction before removal. |
| File download API (Attachments) | `packages/core/src/modules/attachments/api/file/[id]/route.ts` | Uses `resolveForPartition`; maps `ENOENT`/`NoSuchKey`/`NotFound` to 404 `STORAGE_FILE_MISSING`. | Uses `resolveForAttachmentRecord(attachment, scope)`; extends `MISSING_STORAGE_OBJECT_CODES` with `object_not_found` and `BlobNotFound` (and checks `isStorageDriverError(err) && err.code === 'object_not_found'`). |
| Image resize / thumbnail API | `packages/core/src/modules/attachments/api/image/[id]/[[...slug]]/route.ts` | Uses `resolveForPartition` + `driver.read()`; caches thumbnails locally in `storage/.cache/thumbnails/`. | Uses `resolveForAttachmentRecord(attachment, scope)`; keeps local thumbnail cache unchanged; maps missing object to 404. |
| Library delete API | `packages/core/src/modules/attachments/api/library/[id]/route.ts` | Preflights `resolveForPartition`, then resolves inside reference-count lock transaction. | Preflights and resolves with `resolveForAttachmentRecord(record, scope)`; preserves no-reference-lock fast-fail guarantee. |
| Scoped upload & `attachmentService` | `packages/core/src/modules/attachments/lib/{scoped-upload-service,attachment-service}.ts` | Uses `resolveForPartition`, `prepareStoragePath`, `store`, `toLocalPath`, `deleteStrict`. | Uploads stamp `uploadDriver.key`; reads/deletes use `resolveForAttachmentRecord`; `quota_target_exists` recognizes `StorageDriverError('object_already_exists')` in addition to `EEXIST`/`PreconditionFailed`. |
| Quota recovery worker | `packages/core/src/modules/attachments/workers/quota-recovery.ts` | Queries by `storage_driver` + `storage_path`, resolves via `resolveForPartition`, calls `deleteStrict`. | Uses `resolveForAttachmentRecord({ partitionCode: claimed.partitionCode, storageDriver: claimed.storageDriver }, scope)` (and `storage-host` for non-partition `storage_service` reservations) and invokes `deletePendingUpload?.() ?? deleteStrict?.() ?? delete()` so aborted multipart uploads on S3/R2/GCS/Azure are cleaned up too! |
| OCR & Document Structure workers | `packages/core/src/modules/attachments/workers/{ocr,document-structure}.ts` | Calls `resolveForPartition` + `toLocalPath()` / `read()`. | Calls `resolveForAttachmentRecord(attachment, scope)` + `toLocalPath()` / `readStream()` with guaranteed `cleanup()` in `finally`. |
| Attachments CLI | `packages/core/src/modules/attachments/cli.ts` | Resolves `storageDriverFactory` from DI container and deletes via `resolveForPartition`. | Ensures provider manifest is loaded in CLI bootstrap (`bootstrap-common.ts` / `dynamicLoader.ts`) and uses `resolveForAttachmentRecord`. |
| Warranty portal attachments | `packages/core/src/modules/warranty_claims/api/portal/attachments/route.ts` | `deletePortalAttachment` deletes DB record BEFORE resolving storage; lacks `withAttachmentStorageErrors` (pre-existing defect tracked in #7941). | Routes storage lookup through `resolveForAttachmentRecord` and maps `AttachmentStorageConfigurationError` to localized 503; aligns deletion order (resolve/validate before `removeAttachmentRecord`) explicitly referencing #7941 so Enterprise/strict rejections never orphan bytes. |
| Staff portal ticket attachments | `packages/core/src/modules/staff/api/portal/support-tickets/[id]/attachments/route.ts` | Resolves `storageDriverFactory` from DI. | Routes reads/deletes through `resolveForAttachmentRecord` and wraps storage config errors cleanly. |
| Messages email sender & AI assistant parts | `packages/core/src/modules/messages/lib/email-sender.ts`, `packages/ai-assistant/src/modules/ai_assistant/lib/attachment-parts.ts` | Reads attachment bytes via `storageDriverFactory`. | Uses `resolveForAttachmentRecord` (transparently supports R2, GCS, Azure Blob). |
| Excel sync upload storage | `packages/core/src/modules/sync_excel/lib/upload-storage.ts` | Uses partition `storageDriver` and `storageDriverFactory`. | Works automatically through `StorageDriverFactory` + `resolveForAttachmentRecord` (and may opt into `storageProviderService` for direct workbook staging); preserves private-partition scoping. |
| Data Exit Kit (Enterprise) | `packages/enterprise/src/modules/data_exit/lib/{runService,runtime,partStorage}.ts` | Ensures `data_exit` partition (`storageDriver: 'local'` default), uses `resolveForPartition` + `storeStream` / `readStream` / `deletePendingUpload`. | Works transparently on any configured partition driver (Local, S3, R2, GCS, Azure Blob) because every driver implements `storeStream`, `readStream`, `deleteStrict`, and `deletePendingUpload`. Attachment export reader uses `resolveForAttachmentRecord`; export part storage can also target `storageProviderService`. |
| Agent Orchestrator stager (Enterprise) | `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/attachmentStager.ts` | Calls `factory.resolveForPartition(attachment.partitionCode, scope)` + `driver.read()`. | Updates to `resolveForAttachmentRecord` (falling back to `resolveForPartition` on minimal test mocks) so agents can stage attachments from Local, S3, R2, GCS, or Azure Blob seamlessly. |

## 📝 Data Model

**No database tables, columns, or schema migrations are required.** All existing entities already carry the exact columns needed:

- `attachment_partitions` (`AttachmentPartition`):
  - `storage_driver` (`text`, default `'local'`) — stores the canonical `driverKey` (`'local'`, `'s3'`, `'cloudflare-r2'`, `'gcs'`, `'azure-blob'`, or a registered third-party driver key).
  - `config_json` (`jsonb`, nullable) — stores **non-secret** per-partition provider configuration only (e.g., `bucket`, `container`, `pathPrefix`, `region`, `jurisdiction`, `endpoint`, `forcePathStyle`, `credentialsEnvPrefix`).
  - `tenant_id`, `organization_id`, `updated_at`, `created_at` — unchanged; existing tenant/organization scoping and optimistic locking (`updated_at`) remain intact.
- `attachments` (`Attachment`):
  - `storage_driver` (`text`, default `'local'`) — stamped at upload time from the resolved `driver.key`, enabling per-record driver resolution (`resolveForAttachmentRecord`) even after a partition switches drivers.
  - `storage_path` (`text`) — canonical object key or relative path (for cloud drivers: `{pathPrefix}{namespaceOrPartitionCode}/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>`; for local driver: `org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>`).
  - `tenant_id`, `organization_id` — unchanged; strict tenant/org isolation enforced at both DB query and storage-key validation layers.
- **Non-attachment modules**: Store `{ providerKey, key, namespace }` (or partition code) in their own module entities as plain strings — zero foreign keys or ORM relations to `attachments` tables (honoring root `AGENTS.md`'s cross-module decoupling rule).

**Zero-Secret `config_json` / Override Invariant:**
Because `attachment_partitions.config_json` is unencrypted JSONB serialized in `GET /api/attachments/partitions`, partition create/update validators AND `storageProviderService.forProvider(..., { config })` reject any payload containing forbidden secret key names (case-insensitive match on `accessKeyId`, `secretAccessKey`, `sessionToken`, `connectionString`, `sasToken`, `accountKey`, `privateKey`, `clientSecret`, `password`, `token`, `apiKey`, `credentialsJson`). Cloud credentials always live in either:
1. Deployment environment / workload identity / `0600` key file referenced by provider `settings(env)` or allowlisted `credentialsEnvPrefix`, OR
2. Encrypted Integration Marketplace records (`integration_credentials`, encrypted via `defaultEncryptionMaps` / `tenantEncryptionService`) resolved server-side by a registered `StorageCredentialEnhancer` on `storage-host` (as `@open-mercato/storage-s3` already does).

## 📝 API Contracts & Provider SDK Contract

### 1. Driver Package Metadata (`package.json`)

Every npm storage provider package declares static metadata under `openMercato.storageDriver` so `yarn generate`, `storage-host.ts`, and `GET /api/storage-providers` can validate compatibility and inspect required env vars **without** importing the driver entrypoint:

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
    "storageDriver": {
      "contractVersion": 1,
      "id": "open-mercato/cloudflare-r2",
      "driverKey": "cloudflare-r2",
      "mode": "remote",
      "edition": "enterprise",
      "labelKey": "attachments.storageProviders.cloudflareR2.label",
      "defaultLabel": "Cloudflare R2",
      "credentialModes": ["env"],
      "capabilities": {
        "streamingUpload": true,
        "streamingDownload": true,
        "conditionalCreateOnly": true,
        "signedUrls": true,
        "listObjects": true,
        "pendingUploadCleanup": true
      },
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

Rules enforced by `validateStorageDriverPackageMetadata()`:
- `contractVersion === 1`.
- `id` matches `/^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/`.
- Reserved namespace `open-mercato/*` is permitted **only** for `@open-mercato/*` packages (`STORAGE_FIRST_PARTY_SCOPE`).
- `driverKey` matches `/^[a-z0-9][a-z0-9._:/-]{0,127}$/` and MUST NOT be `'legacyPublic'` (reserved internal read-only driver).
- `mode` is `'local' | 'remote'`; `edition` is `'oss' | 'enterprise'`.
- `configFields` (optional static array of non-secret field descriptors) and `capabilities` are validated statically from `package.json`, so `GET /api/storage-providers` and `/backend/config/attachments` render provider fields **without** ever calling `registration.load()`. For `status: 'enterprise_required'` or `'disabled'` providers, `GET /api/storage-providers` returns `configFields: []` (only labels, status, capabilities, and `missingEnv` hints) so inactive Enterprise packages are never evaluated or exposed for configuration.

### 2. Core Driver Contract (`@open-mercato/shared/lib/storage/storage-driver` — STABLE v1, primitive-only)

```ts
import type { Readable } from 'node:stream'

export const STORAGE_DRIVER_CONTRACT_VERSION = 1 as const
export const STORAGE_RESERVED_NAMESPACE = 'open-mercato' as const
export const STORAGE_FIRST_PARTY_SCOPE = '@open-mercato/' as const

export type StorageMode = 'local' | 'remote'
export type StorageEdition = 'oss' | 'enterprise'
export type StorageCredentialMode = 'none' | 'env' | 'integration' | 'workload_identity'

/** ADDITIVE-ONLY error code union */
export type StorageDriverErrorCode =
  | 'not_registered'
  | 'incompatible_driver'
  | 'invalid_settings'
  | 'invalid_config'
  | 'edition_unavailable'
  | 'provider_disabled'
  | 'capability_unsupported'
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

export interface StorageEnvHint {
  readonly envVar: string
  readonly hintKey?: string
  readonly defaultHint: string
}

export interface StorageConfigFieldDescriptor {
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
  readonly credentialModes?: readonly StorageCredentialMode[]
}

export interface StorageDriverLogger {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

export interface StorageDriverScope {
  readonly tenantId: string
  readonly organizationId: string
}

export interface StorageCapabilities {
  readonly streamingUpload: boolean
  readonly streamingDownload: boolean
  readonly conditionalCreateOnly: boolean
  readonly signedUrls: boolean
  readonly listObjects: boolean
  readonly pendingUploadCleanup: boolean
}

export interface StorageDriverHost {
  readonly logger: StorageDriverLogger
  readonly env: Record<string, string | undefined>
  readonly scope?: StorageDriverScope | null
  /** Namespace or Attachment partition code owning the object prefix */
  readonly namespace?: string
  /** Alias preserved for Attachment partition compatibility */
  readonly partitionCode?: string
}

/** Compatible superset of core's existing StorageDriver interface */
export interface StorageDriverInstance {
  readonly key: string
  readonly providerId: string
  readonly capabilities: StorageCapabilities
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
  probe?(signal?: AbortSignal): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }>
  close?(): Promise<void>
}

export interface StorageDriverDefinition<TSettings = unknown, TConfig = Record<string, unknown>> {
  readonly contractVersion: typeof STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly driverKey: string
  readonly mode: StorageMode
  readonly edition: StorageEdition
  readonly capabilities: StorageCapabilities
  readonly configFields?: readonly StorageConfigFieldDescriptor[]
  readonly settingsSchema: {
    safeParse(input: unknown):
      | { success: true; data: TSettings }
      | { success: false; error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> } }
  }
  readonly configSchema: {
    safeParse(input: unknown):
      | { success: true; data: TConfig }
      | { success: false; error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> } }
  }
  /** Synchronous purity-preserving validator used by strict storage validation */
  validateConfig(context: {
    readonly config: Readonly<Record<string, unknown>>
    readonly settings: TSettings
    readonly namespace?: string
    readonly partitionCode?: string
    readonly scope?: Readonly<StorageDriverScope>
    readonly stage: 'configured' | 'resolved'
  }): boolean
  create(
    input: {
      readonly settings: TSettings
      readonly config: TConfig
      readonly rawConfig: Readonly<Record<string, unknown>>
    },
    host: StorageDriverHost,
  ): Promise<StorageDriverInstance> | StorageDriverInstance
}
```

- **Global state (`Symbol.for`)**: Manifest loader and cache live on `globalThis[Symbol.for('@open-mercato/shared/storage-provider-manifest')]`, surviving Next.js server-bundle chunk duplication identically to `backup-storage-driver.ts` and `driverFactory.ts`.
- **Error class & secret scrubbing**: `StorageDriverError` carries a bundle-safe `Symbol.for('@open-mercato/StorageDriverError')` marker, `code: StorageDriverErrorCode`, `missing: readonly string[]`, and scrubs URL userinfo, SAS query parameters (`sig`, `signature`, `se`, `sp`, `sv`, `sr`, `st`, `token`, `access_token`, `X-Amz-Signature`, `X-Amz-Security-Token`, `X-Amz-Credential`), Azure semicolon secrets (`AccountKey`, `SharedAccessSignature`, `Password`, `Secret`, `AccessKey`, `SecretAccessKey`), and PEM private key blocks from both `message` and `cause`.

### 3. Cross-Module Programmatic DI API (`@open-mercato/shared/lib/storage/storage-service`)

Any module in Open Mercato (built-in or custom) can resolve `storageProviderService` from the Awilix DI container — without importing `packages/core/src/modules/attachments/*` or any cloud SDK:

```ts
import type { Readable } from 'node:stream'
import type {
  StorageCapabilities,
  StorageConfigFieldDescriptor,
  StorageCredentialMode,
  StorageDriverErrorCode,
  StorageEdition,
  StorageEnvHint,
  StorageMode,
} from './storage-driver'

export const STORAGE_PROVIDER_SERVICE_DI_KEY = 'storageProviderService' as const

export interface StorageScope {
  readonly tenantId: string
  readonly organizationId: string
}

export interface StorageProviderCatalogEntry {
  readonly id: string
  readonly driverKey: string
  readonly labelKey: string
  readonly defaultLabel: string
  readonly mode: StorageMode
  readonly edition: StorageEdition
  readonly status: 'ready' | 'enterprise_required' | 'disabled' | 'misconfigured'
  readonly capabilities: StorageCapabilities
  readonly credentialModes: readonly StorageCredentialMode[]
  readonly configFields: readonly StorageConfigFieldDescriptor[]
  readonly missingEnv: readonly StorageEnvHint[]
}

export type StorageObjectVisibility = 'private' | 'public'

export interface StoredObjectResult {
  readonly providerKey: string
  readonly providerId: string
  readonly key: string
  readonly namespace: string
  readonly fileName: string
  readonly size: number
  readonly contentType?: string
  readonly visibility: StorageObjectVisibility
  /** Authenticated app download URL (`/api/storage-providers/<provider>/objects/download?key=...`) */
  readonly downloadUrl: string
  /** Populated ONLY when `visibility === 'public'` (`/api/storage-providers/public/<token>/<slug>` or configured CDN URL) */
  readonly publicUrl?: string
  readonly driverMeta?: Record<string, unknown> | null
}

export interface StoragePublicUrlResult {
  readonly url: string
  readonly mode: 'app' | 'cdn'
  readonly expiresAt?: Date
}

export interface StorageListResult {
  readonly files: ReadonlyArray<{ readonly key: string; readonly size: number; readonly lastModified: Date }>
  readonly truncated: boolean
  readonly nextContinuationToken?: string
}

export interface ScopedStorageClient {
  readonly providerKey: string
  readonly providerId: string
  readonly capabilities: StorageCapabilities
  putObject(input: {
    namespace: string
    fileName: string
    buffer: Buffer
    contentType?: string
    /** Default `'private'`. Set `'public'` to store under the `public/` prefix and return a shareable `publicUrl`. */
    visibility?: StorageObjectVisibility
    key?: string
    /** Default true for tenant-scoped writes when quotaService is wired; set false only for system/exempt jobs */
    enforceQuota?: boolean
  }): Promise<StoredObjectResult>
  putStream(input: {
    namespace: string
    fileName: string
    stream: Readable
    contentType?: string
    sizeHintBytes?: number
    /** Default `'private'`. Set `'public'` to store under the `public/` prefix and return a shareable `publicUrl`. */
    visibility?: StorageObjectVisibility
    key?: string
    enforceQuota?: boolean
  }): Promise<StoredObjectResult>
  getObject(input: { namespace?: string; key: string }): Promise<{ buffer: Buffer; contentType?: string }>
  getStream(input: { namespace?: string; key: string }): Promise<Readable>
  toLocalPath(input: { namespace?: string; key: string }): Promise<{ filePath: string; cleanup: () => Promise<void> }>
  deleteObject(input: { namespace?: string; key: string }): Promise<void>
  deletePendingUpload(input: { namespace?: string; key: string }): Promise<void>
  listObjects(input: {
    namespace: string
    prefix?: string
    maxKeys?: number
    continuationToken?: string
  }): Promise<StorageListResult>
  /**
   * Build a public URL for an object uploaded with `visibility: 'public'`.
   * Rejects objects outside the `public/` prefix (`scope_violation`) so private
   * files can never accidentally be exposed as public links.
   * Works across ALL providers (including Local disk) via HMAC capability URLs,
   * or optional operator-configured `OM_STORAGE_<PROVIDER>_PUBLIC_BASE_URL` when `mode: 'cdn'`.
   */
  getPublicUrl(input: {
    key: string
    fileName?: string
    expiresInSeconds?: number
    mode?: 'app' | 'cdn'
  }): StoragePublicUrlResult
  getSignedUrl(input: {
    namespace?: string
    key: string
    operation: 'upload' | 'download'
    expiresInSeconds?: number
    contentType?: string
    contentLength?: number
    createOnly?: boolean
  }): Promise<{ url: string; expiresAt: Date }>
  probe(signal?: AbortSignal): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }>
}

export interface StorageProviderService {
  /** Sanitized provider catalog — zero secrets */
  listProviders(): StorageProviderCatalogEntry[]
  /** Single provider descriptor by driverKey or canonical id */
  getProvider(providerKeyOrId: string): StorageProviderCatalogEntry | null
  /** Default deployment provider key (OM_DEFAULT_STORAGE_PROVIDER or 'local') */
  getDefaultProviderKey(): string
  /** Resolve a scoped client for the deployment's default storage provider */
  forDefault(options: {
    scope: StorageScope
    config?: Readonly<Record<string, unknown>>
    namespace?: string
  }): Promise<ScopedStorageClient>
  /** Resolve a scoped client for a specific registered provider (driverKey or canonical id) */
  forProvider(
    providerKeyOrId: string,
    options: {
      scope: StorageScope
      config?: Readonly<Record<string, unknown>>
      namespace?: string
      /** Required when requesting allowlisted/superadmin credentialsEnvPrefix overrides */
      isSuperAdmin?: boolean
    },
  ): Promise<ScopedStorageClient>
  /** Optional bridge: resolve a scoped client backed by an admin-configured Attachment Partition */
  forPartition(partitionCode: string, scope: StorageScope): Promise<ScopedStorageClient>
  /** Resolve a scoped client matching an existing persisted object reference */
  forObject(
    ref: { providerKey: string; key: string; partitionCode?: string },
    scope: StorageScope,
  ): Promise<ScopedStorageClient>
}
```

**Example usage from another module (e.g., `sales` invoice PDFs, `documents` exports, `catalog` feeds, or a custom app module):**

```ts
import type { StorageProviderService } from '@open-mercato/shared/lib/storage/storage-service'

const storage = container.resolve<StorageProviderService>('storageProviderService')

// Option A: Upload a PUBLIC asset on the deployment's default provider and get a public link immediately
// (works identically on Local disk, S3, Cloudflare R2, GCS, and Azure Blob — zero Attachment rows required!)
const client = await storage.forDefault({ scope: { tenantId, organizationId } })
const banner = await client.putObject({
  namespace: 'marketing_banners',
  fileName: 'hero-banner.webp',
  buffer: imageBytes,
  contentType: 'image/webp',
  visibility: 'public',
})
// banner.publicUrl  -> '/api/storage-providers/public/<hmac-token>/hero-banner.webp' (or configured CDN URL)
// banner.downloadUrl -> '/api/storage-providers/local/objects/download?key=...'

// Option B: Upload a PRIVATE document and explicitly target a registered cloud provider / Marketplace integration
const cloud = await storage.forProvider('cloudflare-r2', {
  scope: { tenantId, organizationId },
  config: { pathPrefix: 'exports' },
})
const invoice = await cloud.putObject({
  namespace: 'sales_invoices',
  fileName: `invoice-${invoiceNumber}.pdf`,
  buffer: pdfBytes,
  contentType: 'application/pdf',
  // visibility defaults to 'private' -> invoice.publicUrl is undefined
})
const signed = await cloud.getSignedUrl({ key: invoice.key, operation: 'download', expiresInSeconds: 300 })
```

> **When to use `storageProviderService` vs. `attachmentService.createScoped`**:
> - Use **`storageProviderService`** when a module needs direct file upload, streaming, listing, deletion, signed URLs, or shareable `publicUrl` links on any registered storage provider without Attachment DB rows or partitions.
> - Use **`attachmentService.createScoped`** when a module additionally wants Attachment Library UI tracking, dynamic image resizing/thumbnails (`/api/attachments/image/[id]`), OCR, or document structure extraction (which automatically uses all registered storage providers via `StorageDriverFactory`).

**Security & Isolation Invariants on `storageProviderService`:**
- **Mandatory full scope**: Partial scope (`tenantId` without `organizationId`, or vice versa) is rejected fail-closed with `StorageDriverError('scope_violation')`.
- **Automatic namespace + tenant key isolation**: `putObject`/`putStream` sanitize `namespace` (`^[a-z0-9][a-z0-9._-]{0,63}$`) and `fileName`, generating `{pathPrefix}{namespace}/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>`. Every read, stream, download, delete, list, and signed-URL call asserts that the target key/prefix is contained inside the caller's `org_<orgId>/tenant_<tenantId>/` scope before invoking the underlying driver.
- **Integration Marketplace Credential Enhancer**: When resolving any provider via `forProvider` / `forDefault`, `storage-host` runs any registered `StorageCredentialEnhancer` for that `driverKey` (so `s3` automatically injects the tenant's encrypted Integration Marketplace credentials, and any future storage Marketplace integration works identically!).
- **Zero-secret override guard & `credentialsEnvPrefix` policy**: `options.config` rejects all forbidden secret keys and enforces `superAdminOrAllowlistedOnly` for `credentialsEnvPrefix` on Enterprise providers.
- **Quota accounting**: When `attachmentQuotaService` + `attachmentQuotaRecoveryScheduler` are wired in DI and `enforceQuota !== false`, `putObject` and `putStream` reserve and finalize tenant storage quota (cleaning up failed/aborted uploads via `deletePendingUpload`/`deleteStrict` and quota recovery, matching `storage-s3`'s `StorageService`).

### 4. Host Resolution, Lazy Loading & Legacy `OM_ENABLE_STORAGE_S3` Compatibility Bridge

`packages/shared/src/lib/storage/storage-host.ts` coordinates the app manifest, Integration Marketplace credential enhancers, legacy external registrations, synchronous strict validation, and the Enterprise fail-closed gate:

1. **Edition gate before evaluation**: Before calling `registration.load()`, `registration.settings()`, or `definition.create()`, `storage-host` inspects the static `registration.edition`. If `edition === 'enterprise'` and `parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false) !== true`, it immediately throws `StorageDriverError('edition_unavailable')` (mapped to `AttachmentStorageConfigurationError('edition_unavailable')` for attachment routes, HTTP `503`), under BOTH `OM_ATTACHMENT_STORAGE_POLICY=legacy` and `strict`.
2. **Async lazy load + sync validator registration**:
   - In `storageProviderService.forProvider()` / `forDefault()` and `StorageDriverFactory.resolveForPartition()` / `resolveForAttachmentRecord()` (async), `storage-host` enforces the edition gate, lazily awaits `registration.load()` once (caching the resolved `StorageDriverDefinition` in `globalThis[Symbol.for('@open-mercato/StorageProviderHost')]`), registers its synchronous `validateConfig` adapter in `storageValidation.ts`, runs `'configured'` validation, runs any registered `StorageCredentialEnhancer` for `driverKey`, runs `'resolved'` validation, and calls `definition.create({ settings, config, rawConfig }, host)`.
   - In synchronous `StorageDriverFactory.resolveForAttachment(driverKey, configJson)`: apply the same registration and static edition checks, then resolve from preloaded active definitions (bootstrap calls `preloadActiveStorageDrivers()` for configured OSS drivers such as `'local'` and `'s3'`) or legacy `registerExternalStorageDriver` factories. A registered remote driver that requires preloading throws `AttachmentStorageConfigurationError('driver_not_loaded')` when it is unavailable synchronously.
   - **Resolution order:** Check `retiredStorageProviderKeys` before resolution. A retired manifest key always throws `unknown_driver` before local I/O or metadata removal, even if a legacy factory attempts to claim it. Otherwise resolve built-ins, active manifest registrations (including the unconditional edition gate), and existing legacy factories. Catalog-only descriptors do not resolve keys. Check a historical record's explicit key before considering a partition mismatch.
   - **Legacy bridge (Attachment compatibility):** In the release that introduces `storage-host` and for at least one full minor release, preserve the existing `legacy` fallback for an unresolved key outside the active and retired manifest keys for Attachment partition/record resolution (`resolveForAttachment(driverKey, configJson)`, `resolveForPartition`, and pre-upgrade persisted references via `resolveForAttachmentRecord`). Keep default-local semantics for null drivers and missing partitions. In `strict`, unresolved explicit keys still throw `unknown_driver`. Emit a redacted, rate-limited deprecation warning when the explicit unknown-key fallback runs. New cross-module calls (`storageProviderService.forProvider()` / `forDefault()`), partition creation, and partition driver changes validate against an active provider and NEVER use the unknown-key fallback under either policy.
3. **Legacy `OM_ENABLE_STORAGE_S3=true` ↔ `storage-host` catalog & credential bridge**:
   - `packages/storage-s3/src/modules/storage_s3/di.ts` registers its static metadata (`registerStorageProviderMetadata('s3', staticDescriptor)`), driver factory, and Integration Marketplace credential enhancer (`registerStorageCredentialEnhancer('s3', ...)`) on `storage-host` (while existing `registerExternalStorageDriver('s3', ...)` / `registerExternalCredentialEnhancer('s3', ...)` in `driverFactory.ts` delegate to `storage-host` as BC bridges).
   - `getStorageProviderCatalog()` merges: (a) registrations from `src/providers/storage.ts`, plus (b) runtime-registered external drivers via `registerStorageProviderMetadata` / `registerLegacyStorageDriver` (deduplicated by `driverKey`; an explicit `storage.ts` entry takes precedence while still invoking any registered `StorageCredentialEnhancer` for `'s3'` so Integration Marketplace credentials keep working unchanged for both Attachments and `storageProviderService`).
   - When `OM_ENABLE_STORAGE_S3` is `false` and `@open-mercato/storage-s3` is not registered in `storage.ts`, `getStorageProviderCatalog()` still projects a static disabled S3 descriptor (`id: 'open-mercato/s3'`, `driverKey: 's3'`, `edition: 'oss'`, `status: 'disabled'`, `configFields: []`, `missingEnv: [{ envVar: 'OM_ENABLE_STORAGE_S3', ... }]`) so UI and catalog consumers preserve the exact existing disabled-S3 guidance without loading `@open-mercato/storage-s3`.

### 5. App Provider Manifest (`apps/mercato/src/providers/storage.ts`)

```ts
import localPackageMetadata from '@open-mercato/storage-provider-local/package.json'
import {
  defineStorageProviderRegistration,
  type StorageProviderRegistration,
} from '@open-mercato/shared/lib/storage/storage-driver'

/**
 * Platform storage providers available to all modules via `storageProviderService`,
 * `/api/storage-providers/*`, and Attachment Partitions.
 *
 * Local filesystem storage is registered and enabled by default for full
 * backward compatibility. Set OM_DEFAULT_STORAGE_PROVIDER=<driverKey|id> to
 * choose a different default provider for modules using `forDefault()`.
 *
 * To enable additional cloud storage providers, install the package, uncomment
 * or add its registration below, run `yarn generate`, and configure its
 * environment variables.
 *
 * OSS S3 (also activated automatically when OM_ENABLE_STORAGE_S3=true):
 *   import s3Pkg from '@open-mercato/storage-s3/package.json'
 *
 * Enterprise Cloud Providers (require OM_ENABLE_ENTERPRISE_MODULES=true):
 *   import r2Pkg from '@open-mercato/enterprise-storage-cloudflare-r2/package.json'
 *   import gcsPkg from '@open-mercato/enterprise-storage-gcs/package.json'
 *   import azurePkg from '@open-mercato/enterprise-storage-azure-blob/package.json'
 */
export const storageProviders: readonly StorageProviderRegistration[] = [
  defineStorageProviderRegistration({
    packageMetadata: localPackageMetadata,
    load: () => import('@open-mercato/storage-provider-local').then((mod) => mod.default),
    settings: (env = process.env) => ({
      storageRoot: env.STORAGE_LOCAL_ROOT?.trim() || env.ATTACHMENTS_STORAGE_ROOT?.trim() || undefined,
    }),
  }),
]
```

The manifest also exports an optional `retiredStorageProviderKeys: readonly string[]` list, defaulting to empty. To remove an OSS or Enterprise manifest provider during the bridge, move its persisted key and any accepted aliases to this list in the same deployment change as removing its registration. Retain the list in deployment source across process restarts and regeneration, even after the provider package is uninstalled. These are key-only reservations with no package import, settings, or edition metadata. Validate key syntax and reject collisions with built-ins and active manifest keys at startup. Refuse legacy factory registrations that claim retired keys and keep the retired-key check on the resolution path for factories registered before bootstrap. Restoring a provider removes its retired entry and restores its original binding in the same deployment change.

### 6. Generator & Bootstrap Wiring

- New generator: `packages/cli/src/lib/generators/storage-providers.ts` mirroring `backup-storage-providers.ts`:
  - Scans `<appDir>/src/providers/storage.{ts,js}` (rejects unsupported extensions `.tsx/.mts/.cts/.mjs/.cjs` and multiple manifests).
  - Emits `.mercato/generated/storage-providers.generated.ts` (and checksum file) without evaluating the manifest. Carries both `storageProviders` and optional `retiredStorageProviderKeys` into bootstrap for every entry point.
  - Exported from `packages/cli/src/lib/generators/index.ts`, invoked in `packages/cli/src/mercato.ts`, and added to `GenerateWatchGroup` in `packages/cli/src/lib/generate-watch-{plan,runner,structure}.ts`.
- `packages/shared/src/lib/bootstrap/dynamicLoader.ts` adds `loadStorageProviderManifestFromAppRoot()`.
- `apps/mercato/src/bootstrap-common.ts` and `packages/create-app/template/src/bootstrap-common.ts` both call:
  `setStorageProviderManifestLoader(() => import('@/.mercato/generated/storage-providers.generated'))`.
- `yarn template:sync:fix` mirrors `apps/mercato/src/providers/storage.ts` into `packages/create-app/template/src/providers/storage.ts` automatically (`SYNC_FOLDERS` includes `'providers'`).

### 7. HTTP API Endpoints

#### A. Provider-Agnostic Storage Providers API (NEW — for all modules & external integrations)

All routes live under `/api/storage-providers/*` (mounted without colliding with existing static `/api/storage-providers/s3/*` routes) and export `metadata` + `openApi` under tag `Storage Providers`:

1. **`GET /api/storage-providers`**
   - **Auth / ACL**: `requireAuth: true`; authorized when caller holds any of `storage_providers.view`, `storage_providers.manage`, or `attachments.manage`.
   - **Response `200`**:
     ```ts
     {
       items: StorageProviderCatalogEntry[]
       defaultProviderKey: string
       enterpriseEnabled: boolean
       policy: 'legacy' | 'strict'
     }
     ```
   - **Caching**: Computed from process-level registered manifest + current `process.env` (zero DB queries, zero secret values). Never cached across process restarts or env changes.

2. **`POST /api/storage-providers/[provider]/objects`** (Scoped Upload)
   - **Auth / ACL**: `requireAuth: true, requireFeatures: ['storage_providers.manage']` (tenant + org scope resolved from auth session/API key).
   - **Input**: `multipart/form-data` (`file`, `namespace` matching `/^[a-z0-9][a-z0-9._-]{0,63}$/`, optional `fileName`, optional `visibility`: `'private' | 'public'`, default `'private'`).
   - **Security**: Reuses attachment upload limits (`resolveAttachmentMaxBytes`, `parseMultipartFormDataWithinUploadLimit`), executable/active-content safety (`hasDangerousExecutableExtension`, `isActiveContentAttachment`, `detectAttachmentMimeType`), tenant quota reservation + recovery scheduling, and `StorageDriverError` secret-scrubbed error mapping. Public uploads store under `{pathPrefix}public/{namespace}/org_<orgId>/tenant_<tenantId>/...`.
   - **Response `201`**: `{ providerKey, providerId, key, namespace, fileName, size, contentType, visibility, downloadUrl, publicUrl? }`.

3. **`GET /api/storage-providers/[provider]/objects`** (Scoped List)
   - **Auth / ACL**: `requireAuth: true, requireFeatures: ['storage_providers.manage']`.
   - **Query**: `namespace` (required), `prefix?`, `maxKeys` (`1..1000`, default `100`), `continuationToken?`.
   - **Response `200`**: `{ providerKey, namespace, files: Array<{ key, size, lastModified }>, truncated, nextContinuationToken? }` (`501 STORAGE_CAPABILITY_UNSUPPORTED` if provider lacks `listObjects`).

4. **`GET /api/storage-providers/[provider]/objects/download`** (Scoped Download / Stream)
   - **Auth / ACL**: `requireAuth: true, requireFeatures: ['storage_providers.manage']`.
   - **Query**: `key` (required), `namespace?`, `download?` (`boolean`, default `true`).
   - **Security**: Verifies `key` is strictly within caller's `org_<orgId>/tenant_<tenantId>/` scope (`403` on mismatch), sets `X-Content-Type-Options: nosniff` + `buildAttachmentContentDisposition`, streams via `getStream()` when supported, and maps `object_not_found` to `404 STORAGE_FILE_MISSING`.

5. **`POST /api/storage-providers/[provider]/objects/public-url`** (Mint Public Link for Existing Public Object)
   - **Auth / ACL**: `requireAuth: true, requireFeatures: ['storage_providers.manage']`.
   - **Body**: `{ key: string, fileName?: string, expiresInSeconds?: number, mode?: 'app' | 'cdn' }`.
   - **Security**: Verifies `key` belongs to caller's tenant+org scope AND resides strictly inside the `public/` prefix (`403` if private or out of scope).
   - **Response `200`**: `{ url, mode, expiresAt? }`.

6. **`GET /api/storage-providers/public/[token]/[slug]`** (Unauthenticated Verified Public Object Serving)
   - **Auth / ACL**: `requireAuth: false` (public capability endpoint mirroring `/api/attachments/file/[id]` for public assets, without exposing `tenantId`/`orgId` or requiring Attachment rows).
   - **Security**:
     - Verifies the URL-safe base64url payload + HMAC-SHA256 signature (`STORAGE_PUBLIC_URL_SECRET`, falling back to a domain-separated HKDF derivation from the app's session/auth secret — failing closed with `503` if neither is configured) in constant time (`timingSafeEqual`).
     - Rejects expired (`exp`) tokens (`410`/`404`) and rejects any decoded key that is NOT strictly inside the `public/` prefix (`403`/`404`) before resolving any provider.
     - Enforces the provider's normal fail-closed Enterprise gate (`503` if Enterprise was disabled after upload).
     - Streams bytes via `readStream()`/`read()`, sets `X-Content-Type-Options: nosniff`, `Cache-Control: public, max-age=31536000, immutable` (or `public, max-age=86400` when `exp` is present), allows inline rendering ONLY for safe non-active MIME types (`canRenderInlineAttachment`, forcing `Content-Disposition: attachment` otherwise — never rendering HTML/SVG/JS inline), and maps missing objects to `404 STORAGE_FILE_MISSING`.

7. **`DELETE /api/storage-providers/[provider]/objects`** (Scoped Delete)
   - **Auth / ACL**: `requireAuth: true, requireFeatures: ['storage_providers.manage']`.
   - **Body**: `{ key: string, namespace?: string }`.
   - **Security**: Verifies tenant+org key scope before I/O; idempotent delete via `deleteObject()`.
   - **Response `200`**: `{ ok: true }`.

8. **`POST /api/storage-providers/[provider]/objects/signed-url`** & **`PUT /api/storage-providers/[provider]/objects/signed-upload/[token]`**
   - **Auth / ACL**: `POST` requires `requireAuth: true, requireFeatures: ['storage_providers.manage']`; `PUT` uses single-use HMAC/DB-backed upload token (`requireAuth: false`, matching `/api/storage-providers/s3/signed-upload/[token]`).
   - **Behavior**:
     - Returns `501 { error, code: 'STORAGE_CAPABILITY_UNSUPPORTED' }` when `capabilities.signedUrls === false` (e.g., `local`).
     - `operation: 'download'`: verifies key belongs to caller's tenant+org scope and returns a time-limited provider-signed download URL (`expiresIn` clamped `60..604800`, default `3600`).
     - `operation: 'upload'`: validates `namespace`, `fileName`, `size`, reserves tenant quota, and returns a server-fenced signed upload URL pointing to `PUT /api/storage-providers/[provider]/objects/signed-upload/[token]` so client uploads cannot bypass MIME/executable checks, size bounds, or quota reservations.

9. **`POST /api/storage-providers/[provider]/probe`** (Admin Health Check)
   - **Auth / ACL**: `requireAuth: true, requireFeatures: ['storage_providers.manage']`.
   - **Response `200` / `503`**: `{ providerKey, ok, code?, detail? }` — runs `driver.probe(signal)` without writing user data, scrubbing all secrets from error detail.

> **Backward Compatibility**: Existing `/api/storage-providers/s3/{upload,download,delete,list,signed-url,signed-upload/[token]}` routes in `@open-mercato/storage-s3` remain untouched and 100% compatible.

#### B. Attachment Partitions API (`GET / POST / PUT / DELETE /api/attachments/partitions` — MODIFIED, backward-compatible)
- **Metadata**: Unchanged (`requireAuth: true, requireFeatures: ['attachments.manage']`).
- **Validation (`partitionCreateSchema`, `partitionUpdateSchema`)**:
  - `storageDriver`: widened from `z.enum(['local', 's3'])` to `z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/)`, optional, default `'local'`.
  - On `POST` and `PUT`, the route validates:
    1. `storageDriver` resolves to a registered provider in the active `storage-host` catalog (rejects `'legacyPublic'`, unregistered drivers, disabled drivers with `400` field error `storageDriver`, and Enterprise-gated drivers when `OM_ENABLE_ENTERPRISE_MODULES !== true` with `403` / `{ code: 'EDITION_UNAVAILABLE', fieldErrors: { storageDriver: ... } }`).
    2. `configJson` contains zero forbidden secret keys (`400` field error `configJson`).
    3. For Enterprise providers (or any field marked `superAdminOrAllowlistedOnly: true`, notably `credentialsEnvPrefix`), non-superadmin callers are rejected with `403` unless the submitted prefix matches an entry in the operator's `allowedCredentialPrefixes` list (default: empty).
    4. Provider's `configSchema` accepts `configJson` (`400` field errors mapped to `configJson.<field>`).
  - **Binding guard on `PUT`**: Compare the saved binding with the effective candidate after merging the patch and applying provider normalization. A binding includes the driver key, account/project, bucket/container, endpoint/region/jurisdiction, path prefix, and credential source selector (including an Integration Marketplace binding or `credentialsEnvPrefix`). Treat any normalized config change as binding-changing unless the provider can establish it leaves the binding unchanged. If scoped attachment rows or upload/recovery reservations still depend on the partition's remote binding, reject changes with `409 ATTACHMENT_STORAGE_BINDING_IN_USE` and field errors on `storageDriver` or `configJson`. This also blocks switching away from a populated remote binding and later reusing its driver key with new settings. Metadata-only updates, equivalent inputs, and local-to-cloud upgrades with only historical local records remain valid.
  - Evaluate the guard within the same tenant/org-scoped partition lock used when resolving the upload binding and creating its quota reservation. An upload must reserve against the current binding before releasing that lock, so the edit either sees its reservation or wins before the upload resolves the binding. Keep reservations protective until the attachment row commits or recovery has removed the uploaded bytes. Use the same rule for partition binding changes through other host-controlled write paths. Operators must preserve deployment-provided locations and credential bindings while data depends on them, including in integration settings managed outside the partition API. Rotate credential material in place for the same binding, or create a new partition for a different binding.
  - `PUT` and `DELETE` enforce optimistic locking via `If-Unmodified-Since` / `X-Expected-Updated-At` header (already sent by `AttachmentPartitionSettings.tsx` via `buildOptimisticLockHeader`), returning `409` on stale concurrent edits.
  - `GET` response keeps exact existing fields on every `item` (`id`, `code`, `title`, `description`, `isPublic`, `requiresOcr`, `ocrModel`, `storageDriver`, `configJson`, `extractDocumentStructure`, `indexDocumentSections`, `createdAt`, `updatedAt`, `envKey`) plus an additive optional `hasAttachments?: boolean` flag so the edit dialog can warn before switching `storageDriver` on a populated partition.

### 8. Error Code Mapping

| Driver / Host Condition | `StorageDriverError.code` | `AttachmentStorageConfigurationError.reason` | HTTP Status & Body |
|---|---|---|---|
| Enterprise driver when `OM_ENABLE_ENTERPRISE_MODULES !== true` | `edition_unavailable` | `edition_unavailable` (additive reason) | `503` `{ error, code: 'STORAGE_PROVIDER_UNAVAILABLE' / 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason: 'edition_unavailable' }` (and `403` on partition create/update) |
| Provider lacks requested capability (e.g., `signedUrls` on `local`) | `capability_unsupported` | — | `501` `{ error, code: 'STORAGE_CAPABILITY_UNSUPPORTED' }` |
| Partition switched away from another remote driver whose config is absent | — | `driver_mismatch` (additive reason) | `503` `{ error, code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason: 'driver_mismatch' }` |
| Retired manifest key, unregistered provider on cross-module API, or unresolved explicit key in strict mode | `not_registered` | `unknown_driver` (existing reason) | `503` (or `404` on `/api/storage-providers/[provider]/*` when unknown) |
| Populated remote binding would change | — | — | `409` `{ error, code: 'ATTACHMENT_STORAGE_BINDING_IN_USE', fieldErrors }` |
| Missing object on read (`ENOENT`, `NoSuchKey`, `NotFound`, `BlobNotFound`, `object_not_found`) | `object_not_found` | — | `404` `{ error: 'File not available', code: 'STORAGE_FILE_MISSING' }` |
| Conditional create collision (`EEXIST`, `PreconditionFailed`, GCS 412, Azure `BlobAlreadyExists`) | `object_already_exists` | — | `409` (`quota_target_exists`) |
| Unsafe endpoint (SSRF) or `0600`/symlink custody failure | `unsafe_endpoint` / `custody_permissions_unsafe` | `validator_rejected` | `503` redacted configuration error (never echoing endpoint or key path) |
| Cross-tenant or cross-namespace storage key attempt | `scope_violation` / `path_traversal` | — | `403` on HTTP API / rejected before I/O, telemetry `reportError` with redacted context |

### 9. Module Facts & Agent Harness Integration

To ensure coding agents in both the monorepo and generated standalone apps automatically discover and correctly use Storage Providers (instead of writing raw `fs`, hardcoding cloud SDKs, or coupling modules to `attachments` internals):

1. **Module Facts (`packages/cli/src/lib/generators/module-facts.ts`)**:
   - `yarn generate` emits `storageProviderService` in DI registration facts (with `providerSymbol`, `lifetime: 'scoped'`, and exact `sourceRef`), `storage_providers.manage` + `storage_providers.view` in ACL feature facts, and `/api/storage-providers/*` (including `/api/storage-providers/public/[token]/[slug]`) in API route facts — verified by `packages/cli/src/lib/generators/__tests__/module-facts*.test.ts` and `module-facts.bc-guard.test.ts` with zero duplicate-ID violations when `storage_s3` is also enabled.
   - Extend generated facts output with a sanitized static `storageProviders` manifest summary (listing each registered provider's `id`, `driverKey`, `mode`, `edition`, `capabilities`, `credentialModes` from static `package.json` metadata — zero env values or secrets) so agents inspecting `.mercato/generated/module-facts/` know immediately which storage providers are installed and active in the app.
2. **Monorepo Agent Guidance (`AGENTS.md` + package `AGENTS.md`)**:
   - Add a **Storage Providers** row to root `AGENTS.md` Task Router pointing to `@open-mercato/shared/lib/storage/{storage-driver,storage-host,storage-service}`, `apps/mercato/src/providers/storage.ts`, `packages/shared/AGENTS.md`, and `packages/core/AGENTS.md` (verified with `yarn agents:check-budget`).
   - Document `storageProviderService` (`forDefault`, `forProvider`, `visibility: 'public'`, `publicUrl`, `getSignedUrl`), `defineStorageDriver`, `defineStorageProviderRegistration`, and `yarn generate` wiring in `packages/shared/AGENTS.md`, `packages/core/AGENTS.md`, and `packages/cli/AGENTS.md`.
3. **Standalone App Agent Harness (`packages/create-app/agentic/` + `om-refresh-standalone-harness`)**:
   - Update the single smallest primary knowledge owners in `packages/create-app/agentic/`:
     - `packages/create-app/agentic/guides/infrastructure-providers.md`: add the **Storage** family row (`src/providers/storage.ts` → `storageProviders`, `OM_DEFAULT_STORAGE_PROVIDER`, default `@open-mercato/storage-provider-local`, opt-in S3 & Enterprise R2/GCS/Azure Blob, `openMercato.storageDriver`, and `describeStorageDriverContract` conformance authoring).
     - `packages/create-app/agentic/guides/integrations.md`: update the `Storage/media` guidance so standalone agents resolve `storageProviderService` (`@open-mercato/shared/lib/storage/storage-service`) for cross-module uploads, public/private links, and signed URLs (and `attachmentService.createScoped` only when Attachment Library / image resizing / OCR is needed).
     - `packages/create-app/agentic/shared/AGENTS.md.template`: include storage in the `src/providers/` bullet ("cache, queue, KMS, and storage") while staying within instruction budget.
   - Execute the **`om-refresh-standalone-harness`** / **`om-evolve-harness`** workflow on the implementation release range (failure-first evaluation before editing knowledge owners, synchronized `packages/create-app/agentic/shared/ai/harness/cases.json`, `cases.schema.json`, `validators.json`, `release-matrix.json`, `references/surface-inventory.json`, `src/lib/agent-surface-coverage.test.ts`, `src/lib/agent-harness-evaluator.test.ts`, and harness docs, validated via `yarn harness:validate --all` and `yarn workspace create-mercato-app harness:validate-knowledge-change`), adding/expanding evaluations proving standalone agents can:
     1. Upload a public/private file from a custom module via `storageProviderService` and return its `publicUrl` / `downloadUrl` / `getSignedUrl` with tenant+org isolation; and
     2. Register or author a storage provider in `src/providers/storage.ts` with `openMercato.storageDriver` + `yarn generate`.

## 📝 First-Party Driver Specifications

### 1. `@open-mercato/storage-provider-local` (MIT OSS — Default Enabled)
- **ID / Key**: `open-mercato/local` / `'local'`, `mode: 'local'`, `edition: 'oss'`, `credentialModes: ['none']`, `capabilities: { streamingUpload: true, streamingDownload: true, conditionalCreateOnly: true, signedUrls: false, listObjects: true, pendingUploadCleanup: true }`.
- **Settings**: `STORAGE_LOCAL_ROOT` or legacy `ATTACHMENTS_STORAGE_ROOT` (must be absolute when set; default `path.join(process.cwd(), 'storage', 'attachments')`); per-partition override `ATTACHMENTS_PARTITION_<UPPER_SNAKE_CODE>_ROOT` (preserved verbatim).
- **Behavior**: Exact extraction of current `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` plus scoped `listObjects` and `probe`:
  - `prepareStoragePath`: `org_<orgId>/tenant_<tenantId>/<timestamp>_<12hex>_<sanitizedFileName>`.
  - `store` / `storeStream`: `resolveContainedPath` + `mkdir(..., { recursive: true })` + exclusive create (`flag: 'wx'`), mapping `EEXIST` to `StorageDriverError('object_already_exists')` and cleaning up partial stream files on error.
  - `read` / `readStream`: `resolveContainedPath` + `fs.readFile` / `fs.open(..., 'r')`, mapping `ENOENT` to `StorageDriverError('object_not_found')`.
  - `delete` / `deleteStrict`: `fs.rm(..., { force: true })`, ignoring `ENOENT`.
  - `toLocalPath`: returns contained absolute path with no-op `cleanup()`.
  - `listObjects`: walks contained directory under tenant+namespace prefix safely (ignoring symlinks outside root).
  - `probe`: verifies root directory accessibility without mutating user data.
- **Core Compatibility Bridge**: `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` re-exports `LocalStorageDriver` (marked `@deprecated` with `earliest-removal=0.13.0`), and `StorageDriverFactory` lazily falls back to it if an unbootstrapped test or older standalone app has not wired `storage-providers.generated.ts` yet.

### 2. `@open-mercato/storage-s3` (MIT OSS — Existing, Aligned)
- **ID / Key**: `open-mercato/s3` / `'s3'`, `mode: 'remote'`, `edition: 'oss'`, `credentialModes: ['integration', 'env', 'workload_identity']`.
- **100% Backward Compatibility & Cross-Module Integration**:
  - `OM_ENABLE_STORAGE_S3=true` continues enabling `storage_s3` in `src/modules.ts`, registering Integration Marketplace credentials (`storage_s3`), standalone `storageService` + `/api/storage-providers/s3/*` routes, `s3HealthCheck`, and `registerExternalStorageDriver('s3', ...)` / `registerExternalCredentialEnhancer('s3', ...)` / `registerStorageDriverValidator('s3', ...)`.
  - Registers its Integration Marketplace `CredentialEnhancer` and metadata on `@open-mercato/shared/lib/storage/storage-host` so any module calling `storageProviderService.forProvider('s3', { scope })` automatically resolves the tenant's encrypted Marketplace credentials!
  - Adds `openMercato.storageDriver` metadata to `packages/storage-s3/package.json` and exports a default `StorageDriverDefinition` from `@open-mercato/storage-s3/driver` (and package root) so apps can also register it declaratively in `src/providers/storage.ts`.
  - Preserves `S3StorageDriver` class, `S3DriverConfig`, `assertSafeS3Endpoint`, `OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS`, `credentialsEnvPrefix`, `authMode: 'ambient' | 'access_keys'`, `forcePathStyle` (MinIO), `IfNoneMatch: '*'`, 16 MiB multipart `storeStream`, `deletePendingUpload`, and tenant+namespace key scoping (`key-scope.ts`).
  - Maps `NoSuchKey`/`NotFound` to `StorageDriverError('object_not_found')` (preserving `name`/`Code` for existing tests) and `PreconditionFailed` to `StorageDriverError('object_already_exists')`.

### 3. `@open-mercato/enterprise-storage-kit` (Private Enterprise Helper & Conformance Kit)
- **Packaging**: `private: true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `repository.directory`, `exports` (`"."`, `"./conformance"`, `"./package.json"`), `LICENSE.md`.
- **Provides**:
  - `assertEnterpriseStorageEnabled(env, packageName)` — fail-closed `edition_unavailable` guard.
  - Shared canonical tenant+namespace key builder & validator (`buildStorageObjectKey`, `assertStorageKeyScoped`, `assertStorageListPrefixScoped`, `filterScopedObjects`) — ensuring identical `{pathPrefix}{namespace}/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>` isolation across R2, GCS, and Azure Blob.
  - Hardened SSRF endpoint guard (`assertStaticallySafeStorageEndpoint`, `assertSafeStorageEndpoint` with DNS resolution checks blocking loopback, RFC1918, link-local, cloud metadata `169.254.169.254`/`fd00:ec2::254`, IPv4-mapped IPv6, and redirects; opt-in `OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true` for private emulators/testing).
  - `0600` non-symlink custody-file validator (`assertSafeCustodyFile`) for GCP key files.
  - Streaming `toLocalPathFromStream()` helper creating a `0700` temp dir (`mkdtemp`) and `0600` temp file with atomic `try/finally` cleanup on error.
  - Zero-SDK SigV4 streaming HTTP client (reusing the proven streaming SigV4 pattern from `@open-mercato/enterprise-backup-storage-kit`, supporting single `PutObject` with `IfNoneMatch: '*'`, 8 MiB multipart upload with `CompleteMultipartUpload` + `IfNoneMatch: '*'`, `AbortMultipartUpload`, `ListMultipartUploads`, `GetObject`, `DeleteObject`, `ListObjectsV2`, and SigV4 query-string presigning for `getSignedUrl`).
  - `describeStorageDriverContract()` conformance test suite exercising every method, tenant-isolation rejection, conditional create collision, missing-object 404 mapping, `toLocalPath` temp cleanup, SSRF blocking, secret scrubbing, and `edition_unavailable` fail-closed behavior.

### 4. `@open-mercato/enterprise-storage-cloudflare-r2` (Private Enterprise)
- **ID / Key**: `open-mercato/cloudflare-r2` / `'cloudflare-r2'`, `mode: 'remote'`, `edition: 'enterprise'`, `credentialModes: ['env']`.
- **Dependencies**: `@open-mercato/enterprise-storage-kit`, `@open-mercato/shared`, `zod` (zero heavy AWS SDK dependency!).
- **Environment settings** (`settings(env)`):
  - `OM_STORAGE_R2_ACCOUNT_ID` (required unless custom `endpoint` is set; 32-hex Cloudflare account ID)
  - `OM_STORAGE_R2_BUCKET` (default bucket; overridable per partition or caller config)
  - `OM_STORAGE_R2_ACCESS_KEY_ID` / `OM_STORAGE_R2_SECRET_ACCESS_KEY` (required unless superadmin/allowlisted config supplies `credentialsEnvPrefix`)
  - `OM_STORAGE_R2_JURISDICTION` (`'default' | 'eu' | 'fedramp'`, optional — resolves `https://<accountId>.r2.cloudflarestorage.com`, `https://<accountId>.eu.r2.cloudflarestorage.com`, or `https://<accountId>.fedramp.r2.cloudflarestorage.com`)
  - `OM_STORAGE_R2_PATH_PREFIX` (optional default prefix)
  - `OM_STORAGE_R2_ENDPOINT` (optional override, deployment-env only, validated via SSRF guard)
  - `OM_STORAGE_R2_ALLOWED_CREDENTIAL_PREFIXES` (optional comma-separated allowlist permitting non-superadmin configs to reference specific env prefixes; default empty)
  - `OM_STORAGE_R2_TIMEOUT_MS` (optional, default `30000`)
- **Per-partition / caller `config`** (non-secret): `{ bucket?, jurisdiction?, pathPrefix?, credentialsEnvPrefix? }` (no `publicBaseUrl` or `endpoint` in v1 `config` — avoids open-redirect / SSRF / public-visibility bypass).
- **Protocol specifics**: SigV4 signing with `region: 'auto'`, path-style addressing, `IfNoneMatch: '*'` on `PutObject` and `CompleteMultipartUpload`, 8 MiB multipart chunks in `storeStream` with `AbortMultipartUpload` on error, `deletePendingUpload` aborting in-progress uploads via `ListMultipartUploads` + `AbortMultipartUpload`, `GetObject` / `DeleteObject` mapping `NoSuchKey`/`404` to `object_not_found` and `PreconditionFailed`/`412` to `object_already_exists`, and SigV4 query-string presigned URLs via `getSignedUrl` against the validated R2 endpoint. Public and private attachment visibility continues to be enforced exclusively through Open Mercato's authorized routes.

### 5. `@open-mercato/enterprise-storage-gcs` (Private Enterprise)
- **ID / Key**: `open-mercato/gcs` / `'gcs'`, `mode: 'remote'`, `edition: 'enterprise'`, `credentialModes: ['workload_identity', 'env']`.
- **Dependencies**: `@google-cloud/storage` (already in workspace at `^7.19.0`), `@open-mercato/enterprise-storage-kit`, `@open-mercato/shared`, `zod`.
- **Environment settings** (`settings(env)`):
  - `OM_STORAGE_GCS_BUCKET` (default bucket; overridable per partition or caller config)
  - `OM_STORAGE_GCS_PROJECT_ID` (optional)
  - `OM_STORAGE_GCS_KEY_FILE` (optional path — validated with `0600` non-symlink custody check before passing to `Storage`; when omitted, uses native GCP **Application Default Credentials / Workload Identity / GKE metadata**)
  - `OM_STORAGE_GCS_PATH_PREFIX` (optional default prefix)
  - `OM_STORAGE_GCS_ENDPOINT` (optional `apiEndpoint` for `fake-gcs-server`/private VPC endpoints, deployment-env only, SSRF-validated)
  - `OM_STORAGE_GCS_ALLOWED_CREDENTIAL_PREFIXES` (optional comma-separated allowlist for `credentialsEnvPrefix`; default empty)
  - `OM_STORAGE_GCS_TIMEOUT_MS` (optional, default `30000`)
- **Per-partition / caller `config`** (non-secret): `{ bucket?, pathPrefix?, credentialsEnvPrefix? }` (where `{PREFIX}_KEY_FILE` is custody-checked if superadmin/allowlisted `credentialsEnvPrefix` is specified).
- **Auth precedence**: (1) allowlisted/superadmin `{PREFIX}_KEY_FILE` (`0600` non-symlink), (2) `OM_STORAGE_GCS_KEY_FILE` (`0600` non-symlink), (3) native GCP Application Default Credentials (Workload Identity / GKE / Cloud Run / GCE metadata).
- **Protocol specifics**: `file.save(buffer, { preconditionOpts: { ifGenerationMatch: 0 }, resumable: false })` for `store()`, `file.createWriteStream({ resumable: true, preconditionOpts: { ifGenerationMatch: 0 }, contentType })` for `storeStream()` (destroying/aborting the resumable session on stream error), `file.download()` / `file.createReadStream()` mapping HTTP `404` to `StorageDriverError('object_not_found')` and HTTP `412` to `object_already_exists`, `file.delete({ ignoreNotFound: true })` for `deleteStrict`, `toLocalPath` via `toLocalPathFromStream()`, V4 signed URLs via `file.getSignedUrl({ version: 'v4', action, expires })` (reporting `auth_failed` cleanly if Workload Identity lacks IAM `iam.serviceAccounts.signBlob`).

### 6. `@open-mercato/enterprise-storage-azure-blob` (Private Enterprise)
- **ID / Key**: `open-mercato/azure-blob` / `'azure-blob'`, `mode: 'remote'`, `edition: 'enterprise'`, `credentialModes: ['workload_identity', 'env']`.
- **Dependencies**: `@azure/storage-blob` (`^12.27.0`), `@azure/identity` (`^4.14.1`), `@open-mercato/enterprise-storage-kit`, `@open-mercato/shared`, `zod`.
- **Environment settings** (`settings(env)`):
  - `OM_STORAGE_AZURE_CONTAINER` (default container; partition/caller overrides require superadmin or allowlist)
  - `OM_STORAGE_AZURE_ALLOWED_CONTAINERS` (optional comma-separated allowlist for non-superadmin `container` overrides; alias `OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS`; default empty)
  - `OM_STORAGE_AZURE_AUTH_MODE` (`'managed_identity' | 'connection_string' | 'sas' | 'account_key'`, default `'managed_identity'` when account name/endpoint is set without explicit secret)
  - `OM_STORAGE_AZURE_ACCOUNT_NAME` (required for `managed_identity`, `sas`, and `account_key`)
  - `OM_STORAGE_AZURE_ACCOUNT_KEY` / `OM_STORAGE_AZURE_SAS_TOKEN` / `OM_STORAGE_AZURE_CONNECTION_STRING` (mutually exclusive by auth mode; scrubbed in all error paths)
  - `OM_STORAGE_AZURE_ENDPOINT` (optional custom endpoint / Azurite URL, deployment-env only, SSRF-validated)
  - `OM_STORAGE_AZURE_PATH_PREFIX` (optional default prefix)
  - `OM_STORAGE_AZURE_ALLOWED_CREDENTIAL_PREFIXES` (optional comma-separated allowlist for `credentialsEnvPrefix`; default empty)
  - `OM_STORAGE_AZURE_TIMEOUT_MS` (optional, default `30000`)
- **Per-partition / caller `config`** (non-secret): `{ container?, pathPrefix?, credentialsEnvPrefix? }` (where superadmin/allowlisted `{PREFIX}_CONNECTION_STRING` / `{PREFIX}_ACCOUNT_NAME` + `{PREFIX}_ACCOUNT_KEY` / `{PREFIX}_SAS_TOKEN` are resolved from env).
- **Auth precedence**: Explicit `OM_STORAGE_AZURE_AUTH_MODE` rejects conflicting credentials (`invalid_settings`); when omitted, resolves mutually exclusive `connection_string` → `sas` → `account_key` → `managed_identity` (`DefaultAzureCredential`).
- **Protocol specifics**: `BlockBlobClient.uploadData(buffer, { conditions: { ifNoneMatch: '*' }, blobHTTPHeaders })` for `store()`, `BlockBlobClient.uploadStream(stream, 8 * 1024 * 1024, 4, { conditions: { ifNoneMatch: '*' }, blobHTTPHeaders })` for `storeStream()`, `downloadToBuffer` / `download()` mapping `BlobNotFound` / HTTP `404` to `StorageDriverError('object_not_found')` and `BlobAlreadyExists` / HTTP `412` to `object_already_exists`, `deleteIfExists()` for `deleteStrict`, `toLocalPath` via `toLocalPathFromStream()`, User Delegation SAS (for Managed Identity) or Account SAS (for `account_key`) for `getSignedUrl`.

## 📝 UI/UX

**Surface**: `Settings → Storage → Attachment partitions` (`/backend/config/attachments`).

1. **Partitions DataTable**:
   - The **Storage** column renders each partition's localized provider display label (resolved from the `storage-host` catalog, falling back to `storageDriver`), plus a compact `<StatusBadge>` when the partition's driver is Enterprise-gated (`Enterprise required`, warning status) or disabled/misconfigured (`Unavailable`, error/warning status).
2. **Create / Edit Partition Dialog**:
   - **Storage Driver** selector (`<Select>` from `@open-mercato/ui/primitives/select`, replacing the legacy raw `<select>` per Boy Scout rule) lists every registered provider in the catalog:
     - Ready OSS providers (`Local filesystem`, `Amazon S3 / S3-compatible`) and ready Enterprise providers (`Cloudflare R2`, `Google Cloud Storage`, `Azure Blob Storage`) are selectable.
     - Disabled or Enterprise-gated providers appear disabled with an inline badge (`Enterprise` / `Disabled`) and helper hint, unless the edited partition already references that driver (in which case it stays selected so the admin sees the exact current state alongside a warning `<Alert status="warning">`).
   - **Per-provider configuration card (`PartitionStorageDriverSection`)**:
     - `local`: displays the existing `ATTACHMENTS_PARTITION_<CODE>_ROOT` environment override hint box (no extra form fields).
     - `s3`: preserves the exact existing Integration Marketplace vs. env-prefix toggle + bucket/region/endpoint/forcePathStyle override fields.
     - `cloudflare-r2`, `gcs`, `azure-blob`, and third-party providers: dynamically renders the provider's declarative `configFields` (bucket/container, jurisdiction, path prefix, optional `credentialsEnvPrefix`) with `FormField`/label/help copy, plus a read-only deployment auth status badge (e.g., `Deployment env`, `Workload Identity / ADC`, `Managed Identity`) and a missing-env checklist `<Alert status="warning">` when required env vars are unset — never exposing secret values or secret inputs.
   - **Driver-change caution**: When editing a partition whose `storageDriver` differs from its saved value and the partition has existing attachments (`hasAttachments === true`), display an informational `<Alert status="info">` explaining that new uploads will use the new provider while existing local files remain readable. If the API reports `ATTACHMENT_STORAGE_BINDING_IN_USE`, surface the conflict and explain how to use a new partition for the new binding.
   - **Keyboard & accessibility**: Dialog preserves `Cmd/Ctrl+Enter` submit, `Escape` cancel, scrollable body on small viewports (`max-h-[85vh] overflow-y-auto`), semantic DS tokens (`text-status-error-text`, `Alert status="warning"`, `StatusBadge`), `lucide-react` icons only (zero inline `<svg>`), and `aria-label` on any icon-only control.

Pending design proposals (illustrative static HTML mockups using synthetic partition data):
- [Proposed partition list & edit dialog — Enterprise Cloudflare R2 configured](assets/pluggable-storage-providers/mockup-01-partition-r2-config.html) ([rendered preview](assets/pluggable-storage-providers/mockup-01-partition-r2-config.png))
- [Proposed edit dialog — Enterprise GCS unavailable (`OM_ENABLE_ENTERPRISE_MODULES=false`)](assets/pluggable-storage-providers/mockup-02-enterprise-unavailable.html) ([rendered preview](assets/pluggable-storage-providers/mockup-02-enterprise-unavailable.png))

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/backend/config/attachments` | `packages/core/src/modules/attachments/backend/config/attachments/page.tsx` | `AttachmentPartitionSettings` (existing) → `PartitionStorageDriverSection` (new leaf) | Server root loads sanitized `storageProviders` catalog from `@open-mercato/shared/lib/storage/storage-host` + passes to client island; partition CRUD loads via `apiCall('/api/attachments/partitions')` | Zero page-root `"use client"`; provider SDKs stay strictly server-only |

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
| `setStorageProviderManifestLoader` in `bootstrap-common.ts` | Yes (server-only) | Server web, workers, scheduler, CLI | Storage providers are shared across all modules (attachments, documents, sales, catalog, data exit, agent orchestrator, custom modules), background workers, and CLI | Lazy dynamic `import()` inside each registration ensures unregistered or unused drivers are never evaluated at startup |

#### 6. Internationalization (5 Locales)
All new strings MUST be added to `packages/core/src/modules/attachments/i18n/{en,de,es,ko,pl}.json` (plus `auth.acl.features.storage_providers.view` in `packages/core/src/modules/auth/i18n/{en,de,es,ko,pl}.json` — `storage_providers.manage` already exists in all 5 locales!) and verified by `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, and `yarn i18n:check-usage`:
- `attachments.storageProviders.{local,s3,cloudflareR2,gcs,azureBlob}.{label,description}`
- `attachments.storageProviders.status.{ready,enterpriseRequired,disabled,misconfigured}`
- `attachments.storageProviders.edition.{oss,enterprise}`
- `attachments.storageProviders.auth.{none,env,integration,workloadIdentity}`
- `attachments.partitions.form.{driverSwitchWarning,enterpriseRequiredNotice,unavailableNotice,missingEnvTitle,credentialsEnvPrefixLabel,credentialsEnvPrefixHelp,bucketLabel,containerLabel,pathPrefixLabel,jurisdictionLabel}`
- `attachments.partitions.errors.{providerUnavailable,enterpriseRequired,secretFieldForbidden,invalidProviderConfig}`

## 📝 Edge Cases & Failure Scenarios

| Scenario | Expected behavior |
|---|---|
| `OM_ENABLE_ENTERPRISE_MODULES` toggled from `true` to `false` while partitions or `OM_DEFAULT_STORAGE_PROVIDER` use `cloudflare-r2`, `gcs`, or `azure-blob` | Every `storageProviderService` call, `/api/storage-providers/[provider]/*` call, attachment upload/read/resize/OCR/structure/staging/delete on those providers fails closed with `StorageDriverError('edition_unavailable')` (HTTP 503 redacted) before calling `load()`/`create()`. Local and S3 keep working unaffected. UI shows warning disclosure on affected partitions. |
| Duplicate `id` or duplicate `driverKey` registered in `src/providers/storage.ts` | `validateStorageProviderRegistrations()` throws `StorageDriverError('incompatible_driver')` deterministically at manifest load time; never silently shadows `'local'` or `'s3'`. |
| Third-party package attempts to claim reserved `open-mercato/*` ID or `driverKey: 'legacyPublic'` | Rejected statically by `defineStorageProviderRegistration()` with `incompatible_driver`. |
| Non-attachment module calls `storageProviderService.forProvider('local', { scope })` and requests `getSignedUrl()` | Throws `StorageDriverError('capability_unsupported')` (and HTTP `POST /api/storage-providers/local/objects/signed-url` returns `501 STORAGE_CAPABILITY_UNSUPPORTED`). |
| Stream upload fails mid-flight (client disconnect, cloud 5xx, quota error) | Driver aborts in-progress multipart upload (R2/S3) or abandons uncommitted resumable/staged blocks (GCS/Azure), removes partial local file (Local), and quota recovery worker retries `deletePendingUpload`/`deleteStrict` before releasing reservation. |
| Conditional create collision (`key` / `storagePath` already exists) | Driver throws `StorageDriverError('object_already_exists')`; upload services map it to `quota_target_exists` (HTTP 409) without overwriting existing bytes. |
| Attachment partition switched from `'local'` to `'gcs'` while existing attachments live on disk | New uploads write to `'gcs'` (`attachment.storageDriver = 'gcs'`). Historical rows (`attachment.storageDriver = 'local'`) still resolve via `resolveForAttachmentRecord` to `@open-mercato/storage-provider-local` and remain readable/deletable. |
| Attachment partition switched from `'s3'` to `'cloudflare-r2'` while historical S3 attachments exist | New updates are rejected with `409 ATTACHMENT_STORAGE_BINDING_IN_USE`. If older data already has this mismatch, reads on historical `'s3'` rows with no retained S3 config fail closed with `AttachmentStorageConfigurationError('driver_mismatch')` (HTTP 503) rather than attempting to read an S3 key from an R2 bucket. |
| Concurrent edit to the same partition by two admins | Second `PUT /api/attachments/partitions` fails with HTTP `409` via optimistic lock header; `surfaceRecordConflict` informs the user without silently clobbering `configJson`. |
| Unbootstrapped unit test calls `new StorageDriverFactory(em)` directly | Built-in fallback bridge to `@open-mercato/storage-provider-local` keeps `'local'` working and existing `registerExternalStorageDriver` / `registerStorageDriverValidator` globals keep working unchanged. |
| Custom cloud endpoint points to `http://169.254.169.254` or DNS rebinds to `127.0.0.1` | SSRF validator rejects before network I/O (`unsafe_endpoint` → redacted 503) unless `OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true` (or legacy `OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true` for S3). |

## 📝 Migration & Backward Compatibility

Reviewed against every category in `BACKWARD_COMPATIBILITY.md`:

| Contract Surface | Classification | Impact & Compatibility Guarantee |
|---|---|---|
| §1 Auto-discovery files | FROZEN | Zero changes to existing module convention files. New optional `src/providers/storage.ts` follows the additive `src/providers/*` pattern. |
| §2 Type definitions | STABLE | `StorageDriver` in `@open-mercato/core/modules/attachments/lib/drivers/types.ts` keeps every existing required/optional member unchanged; `StorageDriverInstance` is structurally assignable to `StorageDriver`. `AttachmentStorageConfigurationReason` widens additively with `'edition_unavailable'` and `'driver_mismatch'`. |
| §3 Function signatures | STABLE | `StorageDriverFactory.resolveForPartition`, `resolveForAttachment`, `registerDriver`, `registerCredentialEnhancer`, `registerExternalStorageDriver`, `registerExternalCredentialEnhancer`, `registerStorageDriverValidator`, `LocalStorageDriver`, and `createStorageService` keep their exact signatures. `resolveForAttachmentRecord` and `storageProviderService` are additive. |
| §4 Import paths | STABLE | `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` and `lib/drivers/index.ts` keep exporting `LocalStorageDriver` as a `@deprecated` bridge (`earliest-removal=0.13.0`) pointing to `@open-mercato/storage-provider-local`. Deprecated helpers in `lib/storage.ts` remain intact. |
| §5 Event IDs | FROZEN | No existing event IDs renamed, removed, or narrowed. |
| §6 Widget injection spot IDs | FROZEN | No spot IDs modified. |
| §7 API route URLs | STABLE | No URLs renamed or removed. Existing `/api/storage-providers/s3/*` and `/api/attachments/partitions` remain valid; `/api/attachments/partitions` widens `storageDriver` additively and enforces the remote-binding conflict guard on populated partitions. `/api/storage-providers` and `/api/storage-providers/[provider]/*` are additive routes with zero path collision against `/api/storage-providers/s3/*`. |
| §8 Database schema | ADDITIVE-ONLY | Zero migrations, zero column renames/removals. Existing `storage_driver` and `config_json` columns hold all provider keys and non-secret configs. |
| §9 DI service names | STABLE | `storageDriverFactory`, `attachmentService`, `attachmentScopedUploadService`, `storageService` keep exact DI keys and interfaces. `storageProviderService` is a new additive DI service key. |
| §10 ACL feature IDs | FROZEN | Existing `attachments.view`, `attachments.manage`, and `storage_providers.manage` IDs remain unchanged (`storage_providers.manage` is promoted into always-enabled core and deduplicated with `storage_s3`; `storage_providers.view` is additive). |
| §11–§13 Notifications / AI / CLI | FROZEN / STABLE | No notification IDs, AI IDs, or CLI command flags removed or renamed. `yarn generate` gains an additive `storage-providers` generator step. |
| §14 Generated file contracts | STABLE | Adds `.mercato/generated/storage-providers.generated.ts` additively without altering any existing generated export or `BootstrapData` required field. |

**Upgrade & Rollback Path:**
- **Existing deployments**: Local, legacy-public, and configured S3 keep their existing keys, `/api/storage-providers/s3/*` routes, and `storageService` DI service with zero schema change or backfill. The implementation documents `src/providers/storage.ts`, `storageProviderService`, `/api/storage-providers/*`, and the separate `LocalStorageDriver` import bridge in `UPGRADE_NOTES.md`.
- **Emergency Security Cutover (#13881, #14665 — operator identity & bucket/container/endpoint isolation)**: Under the Emergency Security Exceptions recorded in `upgrade-notes/security-exceptions/2026-12-26-storage-s3-partition-operator-identity.md`, `upgrade-notes/unreleased/2026-12-26-storage-s3-partition-operator-identity.md`, `upgrade-notes/security-exceptions/2026-12-29-storage-azure-blob-container-override.md`, and `upgrade-notes/unreleased/2026-12-29-storage-azure-blob-container-override.md`, `ResolveStorageProviderOptions.trustedPartitionConfig` is `@deprecated` (`earliest-removal=0.13.0`) and **no longer bypasses runtime credential/bucket/container/endpoint policies or elevates `host.isSuperAdmin`** for persisted partitions (likewise, `azureBlobStorageDriver.create` no longer elevates `trustedCredentialsEnvPrefix`). Both save-time partition validation and runtime driver construction now refuse non-superadmin S3 `authMode: 'ambient'`, `credentialsEnvPrefix`, default AWS credential chain fallback, static operator settings keys with custom bucket/endpoint overrides, GCS / Cloudflare R2 tenant-chosen bucket overrides, and Azure Blob tenant-chosen container overrides unless explicitly allowlisted via `OM_STORAGE_S3_ALLOW_AMBIENT_AUTH`, `OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES`, `OM_STORAGE_S3_ALLOWED_BUCKETS`, `STORAGE_S3_BUCKET` / `STORAGE_S3_ENDPOINT`, `OM_STORAGE_GCS_ALLOWED_BUCKETS`, `OM_STORAGE_R2_ALLOWED_BUCKETS`, or `OM_STORAGE_AZURE_ALLOWED_CONTAINERS` (`OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS`). Tenant-scoped S3 partitions backed by Integration Marketplace explicit access keys continue working unchanged.
- **Unknown-key deprecation**: Phase 1 documents the behavior on the synchronous factory and partition factory entry points with `@deprecated` JSDoc scoped to the implicit unknown-key fallback. Use `earliest-removal=0.13.0` only if the bridge ships in 0.12.0. Otherwise set the marker to the minor after the actual bridge release. Keep both factory methods and their signatures after the fallback is removed. Publish the behavior change and migration steps in `UPGRADE_NOTES.md` in the bridge release, and record any eventual removal there in a separate release.
- **Migration during the bridge**: Application callers that intend local storage should pass `local` explicitly (or call `storageProviderService.forDefault()`). Provider callers should register their provider in every process. Operators inventory unresolved keys in scoped partitions, attachments, and outstanding upload reservations. Restore providers for data written remotely. Reconcile a key to `local` only after verifying the bytes and storage binding, and finish or recover affected reservations before changing a binding. Validate the migrated deployment under `strict` before the bridge expires.
- **Provider rollback**: Retire the removed provider keys in `retiredStorageProviderKeys` in `src/providers/storage.ts`, regenerate, and restart all consumers together. Affected records and reservations stay intact and unavailable until the original registration and binding are restored. Dropping both the registration and its retired keys during the bridge would make those keys indistinguishable from legacy unknown keys. Include the retired keys in the same deployment change and check this in the provider removal test and release instructions.

## 📝 Risks & Impact Review

### Data Integrity, Cascading Failures, Tenant Isolation, Migration & Operational Analysis

- **Data Integrity**: Conditional create-only writes (`flag: 'wx'`, `IfNoneMatch: '*'`, `ifGenerationMatch: 0`), server-fenced HTTP signed uploads, and `resolveForAttachmentRecord` prevent silent overwrites and prevent stranding local files after partition switches. Hardening `warranty_claims` portal deletion to resolve storage before DB removal eliminates orphaned-byte races on strict/Enterprise failures.
- **Cascading Failures**: Lazy `import()` per registration ensures a broken or unconfigured cloud provider cannot crash startup or affect modules/partitions on other drivers. Placing the contract, host, and service types in `@open-mercato/shared/lib/storage/*` guarantees zero cross-module ORM coupling or circular DI dependencies.
- **Tenant & Data Isolation**: Both `storageProviderService` and every cloud driver enforce `{pathPrefix}{namespace}/org_<orgId>/tenant_<tenantId>/...` key scoping before `store`, `storeStream`, `read`, `readStream`, `delete`, `deleteStrict`, `getSignedUrl`, and `listObjects` — blocking cross-tenant reads/writes even when multiple modules and tenants share one cloud bucket/container.
- **Migration & Deployment**: Zero-downtime, zero-migration rollout. All consuming processes (web server, workers, scheduler, CLI) MUST share the same `src/providers/storage.ts`, `OM_DEFAULT_STORAGE_PROVIDER`, `OM_ENABLE_ENTERPRISE_MODULES`, and provider env configuration.
- **Operational**: Every storage failure logs structured context (`providerKey`, `namespace`, `partitionCode`, `attachmentId`, `errorCode` — never secrets) and calls `getTelemetryRuntime()?.reportError(...)` with enumerated `storage.*` / `attachments.*` codes.

### Risk Register

#### Dropping a Retired Key During the Bridge
- **Scenario**: A deployment removes a manifest provider and omits its `retiredStorageProviderKeys` entries while running under `legacy`.
- **Severity**: High
- **Affected area**: Upload, read, and deletion for partitions and attachments bound to the removed provider.
- **Mitigation**: Keep each retired key and accepted alias in `retiredStorageProviderKeys` in `src/providers/storage.ts` when removing the registration. Use the same manifest across entry points and verify retired keys fail closed before allowing traffic. Switch to `strict` after reconciling historical fallback data.
- **Residual risk**: During the bridge, `legacy` cannot distinguish a key omitted from both lists from a pre-upgrade unknown key for Attachment partition fallback (new cross-module `storageProviderService` calls always fail closed).

#### Enterprise Gate Bypass / Silent Fallback to Local Disk
- **Scenario**: A production deployment configures `OM_DEFAULT_STORAGE_PROVIDER` or a partition for `cloudflare-r2`, `gcs`, or `azure-blob`, then accidentally boots a worker or web container with `OM_ENABLE_ENTERPRISE_MODULES=false` under `OM_ATTACHMENT_STORAGE_POLICY=legacy`.
- **Severity**: Critical
- **Affected area**: `storage-host.ts`, `storageProviderService`, `StorageDriverFactory`, all storage and attachment upload/read/delete/worker paths.
- **Mitigation**: Edition check runs before `load()`/`settings()`/`create()` in `storage-host.ts` AND inside every Enterprise driver package, throwing `edition_unavailable` unconditionally regardless of `legacy`/`strict` policy — never falling back to `local`.
- **Residual risk**: Operators must still keep `OM_ENABLE_ENTERPRISE_MODULES` consistent across web and worker containers; inconsistencies surface immediately as HTTP 503 / worker failure alerts instead of silent misrouting.

#### Cross-Tenant or Cross-Namespace Key Escape in Shared Buckets/Containers
- **Scenario**: A buggy module or crafted `key` on `/api/storage-providers/[provider]/objects*` attempts to read, delete, or list another tenant's objects inside a shared R2/GCS/Azure/S3 bucket.
- **Severity**: Critical
- **Affected area**: `storageProviderService`, `/api/storage-providers/[provider]/objects*`, `@open-mercato/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`, `@open-mercato/storage-s3`.
- **Mitigation**: Both `ScopedStorageClient` and the shared key-scope validator in `enterprise-storage-kit` (mirroring `storage-s3/lib/key-scope.ts`) reject any non-matching `org_<orgId>/tenant_<tenantId>` or namespace prefix before issuing any cloud SDK call, verified by the mandatory conformance suite and API integration tests.
- **Residual risk**: Low — partial scope is rejected everywhere; HTTP routes always bind scope strictly from authenticated request context.

#### Quota / Upload-Policy Bypass via Provider-Agnostic HTTP Signed Uploads
- **Scenario**: A caller requests a presigned upload URL via `POST /api/storage-providers/[provider]/objects/signed-url` to bypass file size limits, executable MIME checks, or tenant storage quota.
- **Severity**: High
- **Affected area**: `POST /api/storage-providers/[provider]/objects/signed-url`, `PUT /api/storage-providers/[provider]/objects/signed-upload/[token]`.
- **Mitigation**: HTTP upload signed URLs issue single-use server-fenced relay tokens bound to the tenant scope, namespace, target key, and quota reservation (mirroring `storage-s3`), validating MIME/executable rules and byte ceilings before forwarding to the provider.
- **Residual risk**: Low — direct provider `getSignedUrl({ operation: 'upload' })` remains available only to trusted in-process server modules via `storageProviderService`.

#### Public Link Forgery, Private Object Exposure, or Active-Content XSS
- **Scenario**: An attacker tampers with a public URL token to read a `'private'` object or another tenant's file, or uploads an HTML/SVG payload with `visibility: 'public'` to execute script on the app origin.
- **Severity**: Critical
- **Affected area**: `GET /api/storage-providers/public/[token]/[slug]`, `ScopedStorageClient.getPublicUrl`, `POST /api/storage-providers/[provider]/objects`.
- **Mitigation**: Public URLs use constant-time HMAC-SHA256 verification (`STORAGE_PUBLIC_URL_SECRET` / derived app secret) with zero raw `tenantId`/`orgId` in the URL path; `getPublicUrl()` and the public serving route both enforce that the object key sits strictly inside the `public/` prefix (never serving `'private'` keys); uploads reject executable/active content; the public route always sends `X-Content-Type-Options: nosniff` and permits inline rendering only for `canRenderInlineAttachment`-approved safe media types (forcing `Content-Disposition: attachment` otherwise).
- **Residual risk**: Low — optional operator-configured CDN base URLs (`OM_STORAGE_<PROVIDER>_PUBLIC_BASE_URL`) remain deployment-env-only and must serve from a separate static/CDN origin if enabled.

#### Multi-Tenant Arbitrary `credentialsEnvPrefix` Binding
- **Scenario**: In a multi-tenant deployment, a tenant admin with `attachments.manage` or `storage_providers.manage` submits an arbitrary `credentialsEnvPrefix` in `configJson` (e.g., pointing at another tenant's or deployment-wide R2/GCS/Azure env variables or key-file path).
- **Severity**: High
- **Affected area**: `POST/PUT /api/attachments/partitions`, `storageProviderService.forProvider`, Enterprise R2/GCS/Azure drivers.
- **Mitigation**: For Enterprise providers, `credentialsEnvPrefix` is rejected with `403` for non-superadmin callers unless explicitly listed in the operator's `OM_STORAGE_<PROVIDER>_ALLOWED_CREDENTIAL_PREFIXES` allowlist (default: empty). Even with shared deployment credentials, every object key is strictly isolated by `org_<orgId>/tenant_<tenantId>/...`.
- **Residual risk**: Low — existing S3 `credentialsEnvPrefix` remains backward-compatible for existing partitions and can opt into the same allowlist policy.

#### Credential Leakage via `configJson`, Logs, or Cloud SDK Errors
- **Scenario**: An admin pastes a secret key into `configJson`, or Azure/GCS/R2 SDK throws an exception embedding a SAS URL, `AccountKey=`, or `X-Amz-Signature`.
- **Severity**: High
- **Affected area**: `POST/PUT /api/attachments/partitions`, `storageProviderService`, `StorageDriverError`, logs, telemetry, API error responses.
- **Mitigation**: Partition and `storageProviderService` validators reject forbidden secret keys; `StorageDriverError` scrubs URL userinfo, SAS params, Azure connection-string tokens, SigV4 signatures, and PEM keys from `message` and `cause`; `GET /api/storage-providers` returns env-var names only; conformance tests assert zero sentinel secret leakage.
- **Residual risk**: Low — third-party custom drivers could log raw errors internally if they bypass `host.logger`; documented clearly in driver authoring rules.

#### SSRF via Custom Cloud Endpoints
- **Scenario**: A misconfigured env sets a custom R2/GCS/Azure endpoint targeting `169.254.169.254` or internal services.
- **Severity**: High
- **Affected area**: `enterprise-storage-kit`, R2/GCS/Azure/S3 drivers.
- **Mitigation**: Custom endpoints are deployment-env controlled for Enterprise drivers (not writable in `configJson` or caller `config`), statically validated and DNS-checked against private/loopback/link-local/metadata IP ranges with redirects disabled, unless explicit `OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true` is set by the operator.
- **Residual risk**: Low — DNS rebinding between pre-check and connect is mitigated via custom lookup/connect hooks matching `createSafeS3RequestHandler`.

#### Stranded Attachments After Switching Partition Storage Driver
- **Scenario**: An administrator changes an existing partition from `s3` to `cloudflare-r2`, overwriting S3 bucket/endpoint config in `configJson`.
- **Severity**: Medium
- **Affected area**: Existing attachments in that partition, `api/file/[id]`, `api/image/[id]`, `data_exit`, `agent_orchestrator`.
- **Mitigation**: Atomic binding guard returns `409 ATTACHMENT_STORAGE_BINDING_IN_USE` for populated remote partitions; `resolveForAttachmentRecord` keeps historical `'local'` / `'legacyPublic'` attachments readable across cutovers, warns admins in UI when changing drivers on populated partitions, and fails closed with `driver_mismatch` (503) rather than silently reading the wrong bucket for historical remote rows.
- **Residual risk**: Switching between two *different* remote cloud drivers on a single populated partition still requires migrating objects or keeping a separate partition for the new backend (documented in upgrade/operator docs).

#### Client Bundle Leakage of Server Storage SDKs
- **Scenario**: `AttachmentPartitionSettings` or `page.tsx` accidentally imports a storage driver package or cloud SDK from a `"use client"` file, pulling `@aws-sdk/*`, `@google-cloud/storage`, or `@azure/storage-blob` into browser bundles.
- **Severity**: Medium
- **Affected area**: `/backend/config/attachments`, Next.js production build.
- **Mitigation**: Server Component `page.tsx` reads only a plain JSON-serializable `StorageProviderCatalogEntry[]` snapshot and passes it as props; `yarn check:client-boundaries` and production build bundle inspection verify zero server SDK imports in client chunks.
- **Residual risk**: None once CI boundary checks pass.

## 📋 Phasing

Delivered across **5 independently mergeable, testable PRs**:

- **Phase 1 (OSS Foundation — Contract, Generator, Shared Host & `storageProviderService`)**: Primitive-only driver contract (`@open-mercato/shared/lib/storage/storage-driver`), shared host runtime (`storage-host`), cross-module service contract & factory (`storage-service`), conformance test suite (`testing`), CLI generator (`storage-providers`) + watch/bootstrap/dynamicLoader wiring, Enterprise fail-closed gate, and `StorageDriverFactory` characterization tests.
- **Phase 2 (OSS Local Extraction, S3 Alignment, DI Service Wiring & Downstream Hardening)**: Extract MIT OSS `@open-mercato/storage-provider-local` enabled by default in `apps/mercato/src/providers/storage.ts` + `create-app/template` (plus Docker 3-stage & dev dist-volume wiring), align MIT OSS `@open-mercato/storage-s3` (with Marketplace `CredentialEnhancer` bridged to `storage-host`), register `storageProviderService` in DI, add `resolveForAttachmentRecord` + `object_not_found`/`object_already_exists` error semantics, and harden downstream callers (`warranty_claims`, `staff`, `quota-recovery`, `ocr`, `document-structure`, `data_exit`, `agent_orchestrator`).
- **Phase 3 (OSS Provider-Agnostic HTTP API, Dynamic Partition API/UI & Integration Tests)**: Promote `storage_providers.manage` + `storage_providers.view`, add provider-agnostic `/api/storage-providers` and `/api/storage-providers/[provider]/{objects,objects/download,objects/signed-url,objects/signed-upload/[token],probe}`, widen `/api/attachments/partitions` with secret-key rejection, atomic binding guard, and optimistic locking, refactor `PartitionStorageDriverSection.tsx` + `AttachmentPartitionSettings.tsx` with 5-locale i18n, and add `TC-ATT-034`, `TC-ATT-035`, and `TC-STG-001` integration tests.
- **Phase 4 (Enterprise Kit + Guard + Cloudflare R2 + GCS)**: Private Enterprise `@open-mercato/enterprise-storage-kit`, `@open-mercato/enterprise-storage-cloudflare-r2`, and `@open-mercato/enterprise-storage-gcs` with `LICENSE.md`, 3-stage `Dockerfile` copies, `enterprise-contribution-guard.ts` `packages/enterprise-*/` extension, conformance suites, container/emulator tests, and `TC-ATT-036` / `TC-ATT-037` integration tests (covering both Attachment partitions and cross-module `storageProviderService` / `/api/storage-providers/*`).
- **Phase 5 (Enterprise Azure Blob + Docs + Agent Harness & Module Facts + Capability Archive)**: Private Enterprise `@open-mercato/enterprise-storage-azure-blob` (with Azurite container tests), `packages/enterprise/README.md` + `apps/docs/docs/architecture/infrastructure-providers.mdx` + `apps/docs/docs/user-guide/storage-hub.mdx` + `UPGRADE_NOTES.md` updates, monorepo `AGENTS.md` + standalone agent harness refresh (`om-refresh-standalone-harness` / `om-evolve-harness` + `module-facts` verification), `TC-ATT-038`, and archiving the Delta into `.ai/specs/capabilities/storage-providers.md`.

## 📋 Implementation Plan

### Phase 1 — OSS Contract, Generator, Shared Host & Cross-Module Service Foundation
1. **Characterize existing storage resolution, validation, and read/delete contracts.** Run and extend baseline characterization tests (`driverFactory.test.ts`, `localDriver.test.ts`, `storageValidation.test.ts`, `api/file/[id]/__tests__/route.test.ts`, `api/partitions/__tests__/route.test.ts`, `storage-s3/__tests__/s3-driver.test.ts`, `storage-s3/__tests__/storage-validation.test.ts`, plus a new baseline `AttachmentPartitionSettings.test.tsx`) on the unchanged branch and commit them before altering runtime behavior.
2. **Add primitive-only OSS contract, shared host, cross-module service factory & conformance suite.** Create `packages/shared/src/lib/storage/{storage-driver.ts,storage-host.ts,storage-service.ts,testing/conformance.ts}` (including `visibility: 'private' | 'public'`, HMAC capability public-token signing/verification, `publicUrl` / `downloadUrl` builders, and optional `OM_STORAGE_<PROVIDER>_PUBLIC_BASE_URL` CDN mode) and export all four subpaths in `packages/shared/package.json`. Unit-test metadata validation (`openMercato.storageDriver`), reserved `open-mercato/*` enforcement, duplicate detection, secret scrubbing, `Symbol.for` manifest registry caching, `OM_DEFAULT_STORAGE_PROVIDER` fail-closed resolution, `edition_unavailable` gating before `load()`/`settings()`/`create()`, `retiredStorageProviderKeys`, `ScopedStorageClient` tenant+org+namespace isolation, and public-token verification / private-key rejection.
3. **Add CLI generator, module-facts wiring, and bootstrap/watch wiring.** Implement `packages/cli/src/lib/generators/storage-providers.ts` (scanning `src/providers/storage.{ts,js}` → `.mercato/generated/storage-providers.generated.ts`), extend `packages/cli/src/lib/generators/module-facts.ts` to emit sanitized static `storageProviders` manifest summaries alongside DI/ACL/route facts, and register in `generators/index.ts`, `mercato.ts`, `generate-watch-{plan,runner,structure}.ts`, `packages/shared/src/lib/bootstrap/dynamicLoader.ts`, `apps/mercato/src/bootstrap-common.ts`, and `packages/create-app/template/src/bootstrap-common.ts`. Add generator, module-facts, and watch-plan unit tests.
4. **Wire `StorageDriverFactory` to `storage-host` and ship the legacy bridge.** Preserve the characterized attachment fallback during the bridge. Add retired-key manifest loading and tests for both policies across all three attachment resolvers (`resolveForAttachment`, `resolveForPartition`, `resolveForAttachmentRecord`), with zero calls to the local driver for retired keys. Verify the unchanged two-argument synchronous call still falls back for an unreserved legacy key, warns, and can migrate to explicit local in strict mode. Ship the JSDoc deprecation and upgrade notes with this phase, and add `AttachmentStorageConfigurationReason` additive extensions (`edition_unavailable`, `driver_mismatch`).

### Phase 2 — Extract OSS Local Package, Align OSS S3, Wire `storageProviderService` & Harden Consumers
5. **Extract `@open-mercato/storage-provider-local` (MIT OSS).** Create `packages/storage-provider-local/` (`package.json`, `build.mjs`, `watch.mjs`, `tsconfig.json`, `jest.config.cjs`, `src/index.ts`, `src/__tests__/local-driver.test.ts`), pass `describeStorageDriverContract()`, add to `apps/mercato/package.json` and `packages/create-app/template/package.json.template`, create `apps/mercato/src/providers/storage.ts` with local enabled by default, run `yarn template:sync:fix`, and wire Docker packaging (`Dockerfile` 3-stage manifest copies + `/opt/prebuilt/dist/storage-provider-local`, `docker/scripts/dev-entrypoint.sh` `seed_prebuilt()`, `pkg_storage_provider_local_dist` on `app` and `mcp` in `docker-compose.fullapp.dev.yml` and `starters/docker/compose.fullapp.dev.yml`, verified by `scripts/__tests__/dockerfile-runtime-copy.test.mjs`).
6. **Keep `@deprecated` core `LocalStorageDriver` bridge & register `storageProviderService` in DI.** Convert `packages/core/src/modules/attachments/lib/drivers/localDriver.ts` to re-export/bridge from `@open-mercato/storage-provider-local`, add `resolveForAttachmentRecord` to `StorageDriverFactory`, register `storageProviderService` in `packages/core/src/modules/attachments/di.ts` (wired to `storage-host`, `attachmentQuotaService`, `attachmentQuotaRecoveryScheduler`, and `storageDriverFactory.resolveForPartition`), and verify unit tests for both existing `attachments` callers and cross-module `storageProviderService` consumers (`forDefault`, `forProvider`, `forPartition`, `forObject`).
7. **Align `@open-mercato/storage-s3` (MIT OSS) with `storage-host`.** Add `openMercato.storageDriver` metadata to `packages/storage-s3/package.json`, export `StorageDriverDefinition` adapter (`driver.ts`), register its Integration Marketplace `CredentialEnhancer` and metadata on `storage-host` so both `storageProviderService.forProvider('s3', { scope })` and `StorageDriverFactory` resolve Marketplace credentials transparently, map `NoSuchKey`/`PreconditionFailed` cleanly while keeping existing error properties and `OM_ENABLE_STORAGE_S3` + standalone `storageService` + `/api/storage-providers/s3/*` 100% intact. Pass `describeStorageDriverContract()`.
8. **Update attachment routes, workers, and downstream consumers.** Update `api/file/[id]/route.ts`, `api/image/[id]/[[...slug]]/route.ts`, `api/route.ts`, `api/library/[id]/route.ts`, `cli.ts`, `workers/{quota-recovery,ocr,document-structure}.ts`, `warranty_claims/api/portal/attachments/route.ts` (resolve storage before DB deletion + 503 mapping), `staff/api/portal/support-tickets/[id]/attachments/route.ts`, `messages/lib/email-sender.ts`, `ai_assistant/lib/attachment-parts.ts`, `enterprise/data_exit`, and `enterprise/agent_orchestrator/lib/runtime/attachmentStager.ts` to use `resolveForAttachmentRecord` and recognize `object_not_found` / `object_already_exists`. Verify unit tests across all touched modules.

### Phase 3 — Provider-Agnostic HTTP API, Dynamic Partition API/UI & OSS Integration Tests
9. **Add provider-agnostic `/api/storage-providers/*` HTTP API (including public link serving) & promote ACL features.** Promote `storage_providers.manage` and additive `storage_providers.view` into always-enabled core (`packages/core/src/modules/attachments/{acl.ts,setup.ts}` + 5-locale `auth/i18n` for `.view`, deduplicating cleanly with `storage_s3`). Implement `GET /api/storage-providers`, `POST/GET/DELETE /api/storage-providers/[provider]/objects` (with `visibility: 'private' | 'public'`), `GET /api/storage-providers/[provider]/objects/download`, `POST /api/storage-providers/[provider]/objects/public-url`, `GET /api/storage-providers/public/[token]/[slug]` (unauthenticated verified HMAC public serving with `public/` prefix check, `nosniff`, and safe `Content-Disposition`), `POST /api/storage-providers/[provider]/objects/signed-url`, `PUT /api/storage-providers/[provider]/objects/signed-upload/[token]`, and `POST /api/storage-providers/[provider]/probe` with `metadata`, `openApi`, Zod validation, MIME/size/quota fencing, and zero route collision with `/api/storage-providers/s3/*`. Verify `module-facts` generation (`packages/cli/src/lib/generators/__tests__/module-facts*.test.ts` + `module-facts.bc-guard.test.ts`) emits `storageProviderService`, `storage_providers.{view,manage}`, and `/api/storage-providers/*` cleanly.
10. **Widen `/api/attachments/partitions` and refactor Partition Settings UI.** Update `data/validators.ts`, `api/partitions/route.ts`, and `api/openapi.ts` to validate against registered active providers from `storage-host`, reject forbidden secret keys in `configJson`, enforce optimistic locking on `PUT`/`DELETE`, include `hasAttachments` in `GET`, and enforce the atomic remote binding guard + reservation serialization. Update `backend/config/attachments/page.tsx` to pass sanitized `storageProviders` from `storage-host`, extract `PartitionStorageDriverSection.tsx` (<220 LOC) using DS primitives (`Select`, `Alert`, `StatusBadge`, `Input`, `SwitchField`, `lucide-react`), keep `s3Enabled` prop optional/BC, and update all 5 locale files (`en`, `de`, `es`, `ko`, `pl`). Run `yarn check:client-boundaries`, `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, and `yarn i18n:check-usage`.
11. **Add self-contained OSS integration tests (`TC-STG-001`, `TC-ATT-034`, `TC-ATT-035`).**
    - `TC-STG-001-storage-providers-cross-module-api.spec.ts`: Exercises `GET /api/storage-providers`, private & public uploads via `/api/storage-providers/local/objects` (`visibility=public` → anonymous `GET publicUrl` returns `200` with `nosniff` and zero raw `tenantId`/`orgId`; tampered token and private key on public route fail closed with `403`/`404`), `POST .../objects/public-url`, scoped list/download/delete/probe, `501 STORAGE_CAPABILITY_UNSUPPORTED` on `local` signed-url, cross-tenant `403` key isolation, forbidden executable/MIME rejection, and `storageProviderService` DI usage from a non-attachment namespace with teardown in `finally`.
    - `TC-ATT-034-storage-providers-catalog-and-ui.spec.ts`: Exercises `/backend/config/attachments` hydration + dialog open/create/edit/delete for default local provider, secret-key rejection (`400`) on `POST /api/attachments/partitions`, optimistic-lock `409` handling, atomic remote binding guard (rejected same-driver endpoint/prefix/credential-selector changes on populated remote partition, allowed metadata edit, intact read/delete), pre-upgrade legacy fallback + strict rejection + reconciliation, and API fixture cleanup in `finally`.
    - `TC-ATT-035-partition-driver-switch-and-read-semantics.spec.ts`: Exercises upload/read/resize/delete on default extracted local provider, missing-object `404 STORAGE_FILE_MISSING` semantics, and Enterprise-gated `edition_unavailable` (`503`) refusal when Enterprise is off (zero local fallback).

### Phase 4 — Private Enterprise Kit, Guard, Cloudflare R2 & Google Cloud Storage
12. **Create `@open-mercato/enterprise-storage-kit` (private Enterprise) & extend Enterprise guard.** Scaffold `packages/enterprise-storage-kit/` following the Enterprise Packaging & Licensing Contract (`private: true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `repository.directory`, `exports` including `./conformance` and `./package.json`, `LICENSE.md` matching `packages/enterprise-queue-kit/LICENSE.md`), implement SigV4 streaming client, SSRF endpoint guard, canonical tenant+namespace key-scope helpers, `0600` custody validator, `toLocalPathFromStream`, Enterprise gate, and unit tests. Add 3-stage `Dockerfile` manifest copies, extend `scripts/__tests__/dockerfile-runtime-copy.test.mjs` to cover `enterprise-storage-*`, and extend `scripts/ci/enterprise-contribution-guard.ts` (+ `scripts/__tests__/enterprise-contribution-guard.test.ts` and `CONTRIBUTING.md`) to guard `packages/enterprise-*/` alongside `packages/enterprise/`.
13. **Create `@open-mercato/enterprise-storage-cloudflare-r2` (private Enterprise).** Scaffold `packages/enterprise-storage-cloudflare-r2/` with full Enterprise manifest fields (`private: true`, `SEE LICENSE IN LICENSE.md`, `access: restricted`, `repository.directory`, `LICENSE.md`) and 3-stage `Dockerfile` manifest copies; implement R2 driver (`region: 'auto'`, jurisdiction hosts, 8 MiB multipart streaming, `IfNoneMatch: '*'`, `deletePendingUpload`, presigned URLs), pass full `describeStorageDriverContract()` suite + mocked HTTP/MinIO container tests, and add `TC-ATT-036-enterprise-storage-r2.spec.ts` (exercising both Attachment partitions and `/api/storage-providers/cloudflare-r2/objects*` with cleanup in `finally`, gated on container/emulator env).
14. **Create `@open-mercato/enterprise-storage-gcs` (private Enterprise).** Scaffold `packages/enterprise-storage-gcs/` with full Enterprise manifest fields (`private: true`, `SEE LICENSE IN LICENSE.md`, `access: restricted`, `repository.directory`, `LICENSE.md`) and 3-stage `Dockerfile` manifest copies; implement GCS driver (ADC / Workload Identity / `0600` key file, resumable `ifGenerationMatch: 0` streaming, signed URLs, 404/412 mapping), pass full conformance suite + `fake-gcs-server` container tests, and add `TC-ATT-037-enterprise-storage-gcs.spec.ts` with same-driver bucket-change rejection and `/api/storage-providers/gcs/objects*` coverage. Add a separate integration case using a third-party Enterprise fixture: upload, replace the registration with a key-only `retiredStorageProviderKeys` entry, uninstall the fixture package, regenerate and restart under each policy, then exercise upload, read, delete, `storageProviderService.forProvider()`, and the synchronous resolver, asserting zero local-driver calls and intact attachment metadata. Restore the original registration and binding and verify reads recover.

### Phase 5 — Private Enterprise Azure Blob, Documentation & Delta Archive
15. **Create `@open-mercato/enterprise-storage-azure-blob` (private Enterprise).** Scaffold `packages/enterprise-storage-azure-blob/` with full Enterprise manifest fields (`private: true`, `SEE LICENSE IN LICENSE.md`, `access: restricted`, `repository.directory`, `LICENSE.md`) and 3-stage `Dockerfile` manifest copies; implement Azure Blob driver (`DefaultAzureCredential` / Managed Identity / SAS / connection string / account key, 8 MiB staged block streaming with `ifNoneMatch: '*'`, User Delegation / Account SAS signed URLs, `BlobNotFound`/412 mapping), pass full conformance suite + Azurite container tests, and add `TC-ATT-038-enterprise-storage-azure-blob.spec.ts` with same-driver container-change rejection and `/api/storage-providers/azure-blob/objects*` coverage.
16. **Update documentation, env templates, and upgrade notes.** Update `apps/mercato/.env.example` + `packages/create-app/template/.env.example` (including `OM_DEFAULT_STORAGE_PROVIDER`, `STORAGE_LOCAL_ROOT`, `STORAGE_PUBLIC_URL_SECRET`, and optional `OM_STORAGE_<PROVIDER>_PUBLIC_BASE_URL`), `apps/docs/docs/architecture/infrastructure-providers.mdx` (adding the `Storage` family row for `src/providers/storage.ts`), `apps/docs/docs/user-guide/storage-hub.mdx` (documenting cross-module `storageProviderService`, public/private links, `/api/storage-providers/*`, and multi-cloud providers), `packages/enterprise/README.md` (adding `@open-mercato/enterprise-storage-{cloudflare-r2,gcs,azure-blob}` under **Enterprise Scalability Toolkit**), `BACKWARD_COMPATIBILITY.md` (additive change record for contract v1 + deprecated `LocalStorageDriver` bridge), and `UPGRADE_NOTES.md`. Run full configured validation gate (`yarn build:packages`, `yarn generate`, `yarn i18n:*`, `yarn typecheck`, `yarn test`, `yarn build:app`, plus `node --test scripts/__tests__/dockerfile-runtime-copy.test.mjs scripts/__tests__/enterprise-contribution-guard.test.ts`).
17. **Refresh Module Facts, monorepo `AGENTS.md`, and Standalone Agent Harness (`om-refresh-standalone-harness`).** Update root `AGENTS.md` Task Router (verify `yarn agents:check-budget`), `packages/{shared,core,cli}/AGENTS.md`, `packages/create-app/agentic/guides/{infrastructure-providers,integrations}.md`, and `packages/create-app/agentic/shared/AGENTS.md.template`. Run the `om-refresh-standalone-harness` / `om-evolve-harness` failure-first workflow to add/expand standalone harness evaluation cases for cross-module `storageProviderService` (including public/private links) and `src/providers/storage.ts` provider registration, synchronizing `cases.json`, `cases.schema.json`, `validators.json`, `release-matrix.json`, `references/surface-inventory.json`, harness tests/docs, and passing `yarn harness:validate --all` + `yarn workspace create-mercato-app harness:validate-knowledge-change`.
18. **Archive the Delta.** On the final implementation PR, write `.ai/specs/capabilities/storage-providers.md` from the `## 📝 Delta` section with `Source: .ai/specs/2026-12-08-pluggable-storage-providers.md`.

## Final Compliance Report — 2026-12-09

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
| root `AGENTS.md` | Cross-module decoupling — no direct ORM relationships or internal imports across modules | Compliant | Contract, host, and `StorageProviderService` live in `@open-mercato/shared/lib/storage/*`; any module resolves `storageProviderService` via DI with zero `attachments` or cloud SDK imports. |
| root `AGENTS.md` | Filter tenant-scoped entities by `organization_id` / never expose cross-tenant data | Compliant | All partition queries, `ScopedStorageClient` methods, `/api/storage-providers/*` routes, and cloud drivers enforce `org_<orgId>/tenant_<tenantId>` key scoping before I/O. |
| root `AGENTS.md` | Support optimistic locking on user-editable entities/forms | Compliant | `AttachmentPartitionSettings` keeps `buildOptimisticLockHeader` + `surfaceRecordConflict`; `PUT`/`DELETE /api/attachments/partitions` enforce lock verification. |
| root `AGENTS.md` | Mirror `apps/mercato/src/providers/**` and `.env.example` into `packages/create-app/template/` | Compliant | `src/providers/storage.ts` synced via `yarn template:sync:fix`; `bootstrap-common.ts`, `package.json.template`, and `.env.example` explicitly mirrored in Phases 1, 2, 5. |
| root `AGENTS.md` + `telemetry` | Structured logging (`createLogger`) and `reportError` on recorded error catches | Compliant | All driver/host/route error catches log redacted metadata via `createLogger` and call `getTelemetryRuntime()?.reportError(...)`. |
| `.ai/ds-rules.md` + `packages/ui/AGENTS.md` | Semantic status tokens, Tailwind text scale, DS primitives (`Select`, `Alert`, `StatusBadge`, `SwitchField`), `lucide-react` icons, `Cmd/Ctrl+Enter` + `Escape`, `aria-label` | Compliant | Specified in UI/UX and Frontend Architecture Contract; Boy Scout rule replaces legacy raw `<select>` in `AttachmentPartitionSettings`. |
| `packages/core/AGENTS.md` → API Routes | Routes export `metadata` and `openApi`; validate all inputs with Zod | Compliant | `/api/storage-providers/*` and updated `/api/attachments/partitions` declare `metadata`, `openApi`, and Zod schemas. |
| `packages/core/AGENTS.md` → Encryption | Credentials encrypted via Integration Marketplace (`defaultEncryptionMaps`) or kept in env/workload identity; zero plaintext secrets in DB | Compliant | `configJson` and caller `config` overrides explicitly reject secret keys; S3 (and future storage Marketplace integrations) resolve encrypted credentials via `storage-host`'s `CredentialEnhancer`. |
| `BACKWARD_COMPATIBILITY.md` §1–§14 | Preserve frozen/stable surfaces; provide `@deprecated` bridge + `UPGRADE_NOTES.md` | Compliant | `LocalStorageDriver` core path bridged with `@deprecated` (`earliest-removal=0.13.0`); `'local'` and `'s3'` values, `storageService`, `/api/storage-providers/s3/*`, DI names, and schemas 100% preserved. |
| `.ai/specs/AGENTS.md` | Naming `{YYYY-MM-DD}-{slug}.md`, required sections, self-contained integration test plan | Compliant | `TC-STG-001` and `TC-ATT-034` through `TC-ATT-038` specified with API fixtures and teardown in `finally`. |
| Frontend Architecture Contract | Server/Client boundary map, `"use client"` ledger, <300 LOC leaf guardrail, budgets, verification plan | Compliant | `PartitionStorageDriverSection.tsx` (<220 LOC) keeps `AttachmentPartitionSettings.tsx` from growing; zero cloud SDKs in client bundle. |
| `Dockerfile` + `scripts/__tests__/dockerfile-runtime-copy.test.mjs` | Register all new workspace manifests in `builder`, `dev-build`, `runner` and seed default OSS provider dist volume in dev compose/entrypoint | Compliant | Phases 2, 4, and 5 register `storage-provider-local` and `enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}` in all 3 Docker stages and wire `pkg_storage_provider_local_dist` in dev compose + `dev-entrypoint.sh`. |
| `scripts/ci/enterprise-contribution-guard.ts` + `CONTRIBUTING.md` | Restrict commercial Enterprise package modifications to allowlisted contributors | Compliant | Phase 4 extends `enterprise-contribution-guard.ts` from `packages/enterprise/` to `packages/enterprise-*/` alongside `enterprise-storage-*` scaffolding. |
| `module-facts` + `om-refresh-standalone-harness` + `AGENTS.md` | Keep generated facts, Task Router, and standalone agent harness in sync with new platform contracts and generators | Compliant | Phases 1, 3, and 5 update `module-facts.ts`, `AGENTS.md` (`yarn agents:check-budget`), `packages/create-app/agentic/guides/*`, `AGENTS.md.template`, and standalone eval cases via `om-refresh-standalone-harness`. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | Existing `storage_driver` + `config_json` columns align with widened Zod schemas and zero-secret validation; cross-module callers store plain `{ providerKey, key, namespace }` with zero ORM coupling. |
| API contracts match UI/UX section | Pass | `GET /api/storage-providers` and `GET /api/attachments/partitions` (`hasAttachments`) supply every UI state and disclosure. |
| Risks cover all write operations and gates | Pass | Enterprise gate bypass, cross-tenant/namespace escape, signed-upload quota bypass, secret leakage, SSRF, driver switch stranding, and client bundle leakage all mitigated. |
| Delta `MODIFIED` requirements have `Frozen by:` tests | Pass | Every `MODIFIED` requirement cites concrete test files and starts its phase with a characterization step. |
| Enterprise packaging & gating rules consistent across all sections | Pass | `packages/enterprise-storage-*` naming, `private: true`, `SEE LICENSE IN LICENSE.md`, `access: restricted`, `repository.directory`, `LICENSE.md`, `packages/enterprise/README.md`, `Dockerfile` 3-stage manifest registration, `enterprise-contribution-guard.ts` `packages/enterprise-*/` coverage, and `OM_ENABLE_ENTERPRISE_MODULES=true` fail-closed `edition_unavailable`. |

### Non-Compliant Items
None.

### Verdict
The specification is ready for re-review. Phase 1 must ship the documented legacy attachment fallback bridge before any later removal of the fallback.

## Changelog

### 2026-12-09 (Public Links, Module Facts & Agent Harness Coverage)
- Added first-class `visibility: 'private' | 'public'` support (default `'private'`) to `storageProviderService` (`putObject`, `putStream`, `getPublicUrl`) and `/api/storage-providers/[provider]/objects`, returning `downloadUrl` and (for public uploads) a verified stateless HMAC capability `publicUrl` served by `GET /api/storage-providers/public/[token]/[slug]` across all providers (Local, S3, R2, GCS, Azure Blob) plus optional deployment-env CDN override (`OM_STORAGE_<PROVIDER>_PUBLIC_BASE_URL`).
- Added explicit Module Facts (`packages/cli/src/lib/generators/module-facts.ts`), monorepo `AGENTS.md` Task Router, and standalone Agent Harness refresh requirements (`packages/create-app/agentic/guides/{infrastructure-providers,integrations}.md`, `AGENTS.md.template`, and `om-refresh-standalone-harness` / `om-evolve-harness` failure-first eval cases) so agents automatically discover and use `storageProviderService`, public/private links, and `src/providers/storage.ts`.

### 2026-12-09 (Cross-Module Storage Providers Generalization)
- Renamed the specification, assets, capability, app manifest (`src/providers/storage.ts` → `.mercato/generated/storage-providers.generated.ts`), metadata key (`openMercato.storageDriver`), and `@open-mercato/shared/lib/storage/*` contracts coherently for platform-wide **Storage Providers** rather than attachment-only storage.
- Elevated the provider host (`storage-host.ts`) into `@open-mercato/shared/lib/storage/` and added the cross-module programmatic DI API (`storageProviderService` / `ScopedStorageClient` in `@open-mercato/shared/lib/storage/storage-service`) plus provider-agnostic HTTP API (`/api/storage-providers` and `/api/storage-providers/[provider]/{objects,objects/download,objects/signed-url,objects/signed-upload/[token],probe}`) so any module can consume registered storage providers and Integration Marketplace storage integrations (starting with `storage_s3`) without coupling to `attachments`.
- Preserved 100% backward compatibility for Attachments (`StorageDriverFactory`, `AttachmentPartition`, `resolveForAttachmentRecord`, binding guard, retired keys, legacy fallback bridge) and `@open-mercato/storage-s3` (`storageService`, `/api/storage-providers/s3/*`, `OM_ENABLE_STORAGE_S3`).

### 2026-12-09 (Enterprise Packaging, Docker & Guard Hardening)
- Confirmed and hardened `packages/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}` (`@open-mercato/enterprise-storage-*`) packaging & licensing checklist (`private: true`, `SEE LICENSE IN LICENSE.md`, `publishConfig.access = "restricted"`, `repository.directory`, `exports`, per-package `LICENSE.md`, `packages/enterprise/README.md` Scalability Toolkit entry) to match `enterprise-queue-*` and `enterprise-backup-storage-*`.
- Added mandatory `Dockerfile` 3-stage manifest copy requirements (`builder`, `dev-build`, `runner` before `yarn workspaces focus`) for `storage-provider-local` and `enterprise-storage-*`, plus dev dist-volume seeding (`docker/scripts/dev-entrypoint.sh`, `docker-compose.fullapp.dev.yml`, `starters/docker/compose.fullapp.dev.yml`, `scripts/__tests__/dockerfile-runtime-copy.test.mjs`) for default-enabled `storage-provider-local`.
- Added Phase 4 requirement to extend `scripts/ci/enterprise-contribution-guard.ts` (+ unit tests and `CONTRIBUTING.md`) from `packages/enterprise/` to `packages/enterprise-*/`.

### 2026-12-08
- Initial specification drafted autonomously (`om-auto-write-spec` / `om-spec-writing --autonomous`) and revised through review to specify atomic protection for remote storage bindings, fail-closed retired manifest keys, and the legacy unknown-key fallback deprecation window.
