# Execution Plan — Pluggable Storage Providers

- **Goal:** Implement the platform-wide pluggable Storage Providers architecture specified in `.ai/specs/2026-12-08-pluggable-storage-providers.md` (Refs #11994): primitive-only v1 contract, shared provider host, cross-module `storageProviderService` + `/api/storage-providers/*` (including verified public links), `src/providers/storage.ts` + CLI generator + module facts, MIT OSS `@open-mercato/storage-provider-local` extraction & `@open-mercato/storage-s3` alignment, Attachments dynamic partition API/UI & downstream consumer hardening, private Enterprise cloud drivers (`@open-mercato/enterprise-storage-{kit,cloudflare-r2,gcs,azure-blob}`) gated fail-closed on `OM_ENABLE_ENTERPRISE_MODULES=true`, Docker/guard/docs/agent-harness updates, and Delta archival.
- **Source doc:** .ai/specs/2026-12-08-pluggable-storage-providers.md
- **Spec PR:** #11994 (merged, design-only)
- **Branch:** `feat/pluggable-storage-providers`
- **Engine:** `om-auto-create-pr (steps: 18, --loop: no)`

## Scope

- **Phase 1 (OSS Foundation):** Baseline characterization tests (including `AttachmentPartitionSettings.test.tsx`), primitive-only `@open-mercato/shared/lib/storage/{storage-driver,storage-host,storage-service,testing}`, CLI `storage-providers` generator + `module-facts` static provider summaries + watch/bootstrap/dynamicLoader wiring, `StorageDriverFactory` host wiring with retired-key fail-closed enforcement and deprecated legacy fallback bridge.
- **Phase 2 (OSS Local Extraction, S3 Alignment, DI Service & Downstream Hardening):** MIT OSS `@open-mercato/storage-provider-local` enabled by default in `apps/mercato/src/providers/storage.ts` + `create-app/template`, `@deprecated` core `LocalStorageDriver` bridge, DI `storageProviderService` registration, `@open-mercato/storage-s3` alignment + Marketplace `CredentialEnhancer` bridging, `resolveForAttachmentRecord` + missing/collision error semantics across attachment routes, workers, CLI, `warranty_claims`, `staff`, `messages`, `ai-assistant`, `enterprise/data_exit`, and `enterprise/agent_orchestrator`.
- **Phase 3 (OSS HTTP API, Partition API/UI & Integration Tests):** Promote `storage_providers.{manage,view}`, implement `/api/storage-providers` + `/api/storage-providers/[provider]/{objects,objects/download,objects/public-url,objects/signed-url,objects/signed-upload/[token],probe}` + `/api/storage-providers/public/[token]/[slug]`, widen `/api/attachments/partitions` with zero-secret validation, atomic remote binding guard, optimistic locking, and `hasAttachments`, refactor `PartitionStorageDriverSection.tsx` (<220 LOC) + `AttachmentPartitionSettings.tsx` with 5-locale i18n, and ship self-contained OSS integration tests (`TC-STG-001`, `TC-ATT-034`, `TC-ATT-035`).
- **Phase 4 (Private Enterprise Kit, Guard, R2 & GCS):** Private Enterprise `@open-mercato/enterprise-storage-kit`, `@open-mercato/enterprise-storage-cloudflare-r2`, `@open-mercato/enterprise-storage-gcs` with `LICENSE.md`, `enterprise-contribution-guard.ts` extension to `packages/enterprise-*/`, conformance suites, and integration tests (`TC-ATT-036`, `TC-ATT-037`, retired-key fail-closed verification).
- **Phase 5 (Private Enterprise Azure Blob, Docker, Docs, Harness & Delta Archive):** Private Enterprise `@open-mercato/enterprise-storage-azure-blob` + `TC-ATT-038`, 3-stage `Dockerfile` + dev-entrypoint/compose wiring + `dockerfile-runtime-copy.test.mjs`, env templates, architecture/user docs, `packages/enterprise/README.md`, `BACKWARD_COMPATIBILITY.md`, `UPGRADE_NOTES.md`, monorepo `AGENTS.md` + standalone agent harness refresh, and Delta archival to `.ai/specs/capabilities/storage-providers.md`.

### Non-goals

- No database migrations, tables, or column renames/removals (`attachment_partitions.storage_driver`, `config_json`, and `attachments.storage_driver` already exist).
- No changes to `src/providers/backup-storage.ts` (`@open-mercato/enterprise-backup-storage-*`), which remains independent for DB-free DR backups.
- No automatic cross-cloud bucket-to-bucket data migration worker in v1.
- No breaking changes to existing `'local'`, `'s3'`, `'legacyPublic'`, `OM_ENABLE_STORAGE_S3`, `storageService`, or `/api/storage-providers/s3/*`.

## Implementation Plan

### Phase 1: OSS Contract, Generator, Shared Host & Cross-Module Service Foundation

- **1.1** Characterize existing storage resolution, validation, read/delete contracts, and add baseline `AttachmentPartitionSettings.test.tsx`.
- **1.2** Add primitive-only OSS contract, shared host, cross-module service factory & conformance suite in `@open-mercato/shared/lib/storage/*`.
- **1.3** Add CLI `storage-providers` generator, `module-facts` static summary wiring, and watch/bootstrap/dynamicLoader wiring.
- **1.4** Wire `StorageDriverFactory` to `storage-host`, ship retired-key fail-closed enforcement and deprecated legacy fallback bridge, and extend `AttachmentStorageConfigurationReason`.

### Phase 2: Extract OSS Local Package, Align OSS S3, Wire `storageProviderService` & Harden Consumers

- **2.1** Extract `@open-mercato/storage-provider-local` (MIT OSS), add `src/providers/storage.ts` (app + template synced), and wire Docker dev dist-volume/manifests.
- **2.2** Keep `@deprecated` core `LocalStorageDriver` bridge, add `resolveForAttachmentRecord`, and register `storageProviderService` in DI.
- **2.3** Align `@open-mercato/storage-s3` (MIT OSS) with `storage-host` (`openMercato.storageDriver`, driver adapter, Marketplace `CredentialEnhancer` bridge, conformance).
- **2.4** Update attachment routes, workers, CLI, and downstream consumers (`warranty_claims`, `staff`, `messages`, `ai-assistant`, `enterprise/data_exit`, `enterprise/agent_orchestrator`).

### Phase 3: Provider-Agnostic HTTP API, Dynamic Partition API/UI & OSS Integration Tests

- **3.1** Promote `storage_providers.{manage,view}` ACLs and add provider-agnostic `/api/storage-providers/*` HTTP API (including verified HMAC public link serving).
- **3.2** Widen `/api/attachments/partitions` (active provider check, zero-secret guard, atomic remote binding guard, optimistic locking, `hasAttachments`) and refactor Partition Settings UI (`PartitionStorageDriverSection.tsx`, 5-locale i18n).
- **3.3** Add self-contained OSS integration tests (`TC-STG-001`, `TC-ATT-034`, `TC-ATT-035`).

### Phase 4: Private Enterprise Kit, Guard, Cloudflare R2 & Google Cloud Storage

- **4.1** Create `@open-mercato/enterprise-storage-kit` (private Enterprise) and extend `scripts/ci/enterprise-contribution-guard.ts` to `packages/enterprise-*/`.
- **4.2** Create `@open-mercato/enterprise-storage-cloudflare-r2` (private Enterprise) with conformance tests and `TC-ATT-036`.
- **4.3** Create `@open-mercato/enterprise-storage-gcs` (private Enterprise) with conformance tests, `TC-ATT-037`, and retired-key fail-closed test.

### Phase 5: Private Enterprise Azure Blob, Docs, Agent Harness & Delta Archive

- **5.1** Create `@open-mercato/enterprise-storage-azure-blob` (private Enterprise) with conformance tests and `TC-ATT-038`.
- **5.2** Wire 3-stage `Dockerfile` copies and update `.env.example`, docs, `packages/enterprise/README.md`, `BACKWARD_COMPATIBILITY.md`, and `UPGRADE_NOTES.md`.
- **5.3** Refresh `module-facts`, monorepo `AGENTS.md`, and standalone agent harness (`packages/create-app/agentic/`).
- **5.4** Archive the spec Delta to `.ai/specs/capabilities/storage-providers.md`.

## Risks

- Subtle regressions in `StorageDriverFactory` legacy/strict compatibility, `OM_ENABLE_STORAGE_S3` Marketplace credentials, or `storage_s3` route precedence (`/api/storage-providers/s3/*` vs `/api/storage-providers/[provider]/*`).
- Fail-closed guarantees: Enterprise drivers (`edition_unavailable`), retired manifest keys (`unknown_driver`), private-key rejection on public URL route, and zero-secret `configJson` validation.
- Multi-package monorepo lockstep: `Dockerfile` 3-stage manifest copies, `create-app` template sync, client-boundary checks, and 5-locale i18n sync.

## Progress

PR: #12513

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: OSS Contract, Generator, Shared Host & Cross-Module Service Foundation

- [x] 1.1 Characterize existing storage resolution, validation, read/delete contracts, and AttachmentPartitionSettings baseline — e66d718656
- [x] 1.2 Add primitive-only OSS contract, shared host, cross-module service factory, and conformance suite — 825ff694af
- [x] 1.3 Add CLI storage-providers generator, module-facts summary, and watch/bootstrap/dynamicLoader wiring — 709f9a6a31
- [x] 1.4 Wire StorageDriverFactory to storage-host with retired-key fail-closed enforcement and deprecated legacy bridge — 0884c407e4

### Phase 2: Extract OSS Local Package, Align OSS S3, Wire storageProviderService & Harden Consumers

- [x] 2.1 Extract @open-mercato/storage-provider-local, add src/providers/storage.ts, and wire dev Docker packaging — 17929a3a75
- [x] 2.2 Keep deprecated core LocalStorageDriver bridge, add resolveForAttachmentRecord, and register storageProviderService in DI — b0bed05139
- [x] 2.3 Align @open-mercato/storage-s3 with storage-host and Marketplace credential enhancer — df49647abd
- [x] 2.4 Update attachment routes, workers, CLI, and downstream consumers to resolveForAttachmentRecord and unified error codes — 9aec8ac9b7

### Phase 3: Provider-Agnostic HTTP API, Dynamic Partition API/UI & OSS Integration Tests

- [x] 3.1 Promote storage_providers ACLs and implement provider-agnostic /api/storage-providers/* HTTP API including public links — 5f530229ed
- [x] 3.2 Widen /api/attachments/partitions and refactor Partition Settings UI with PartitionStorageDriverSection and 5-locale i18n — 8fb65008fb
- [x] 3.3 Add self-contained OSS integration tests (TC-STG-001, TC-ATT-034, TC-ATT-035) — 5d44c60911

### Phase 4: Private Enterprise Kit, Guard, Cloudflare R2 & Google Cloud Storage

- [x] 4.1 Create @open-mercato/enterprise-storage-kit and extend enterprise-contribution-guard to packages/enterprise-*/ — e15bec48e4
- [x] 4.2 Create @open-mercato/enterprise-storage-cloudflare-r2 with conformance suite and TC-ATT-036 — a6ed3e49b8
- [x] 4.3 Create @open-mercato/enterprise-storage-gcs with conformance suite, TC-ATT-037, and retired-key verification — dc20c496c7

### Phase 5: Private Enterprise Azure Blob, Docs, Agent Harness & Delta Archive

- [x] 5.1 Create @open-mercato/enterprise-storage-azure-blob with conformance suite and TC-ATT-038 — 47c2641797
- [x] 5.2 Wire 3-stage Dockerfile copies and update env templates, docs, enterprise README, BACKWARD_COMPATIBILITY, and UPGRADE_NOTES — 7f2d55c0b4
- [x] 5.3 Refresh module-facts, monorepo AGENTS.md, and standalone agent harness — 2cd4bf6ce8
- [x] 5.4 Archive Delta into .ai/specs/capabilities/storage-providers.md — 7f2d55c0b4

### Phase 6: Example Module Usage, Official Developer Docs & Browser QA Documentation

- [x] 6.1 Add example module storage providers API route, backend demo UI, 5-locale i18n, unit & integration tests, and create-app template sync — 31c774fa78
- [x] 6.2 Add official storage providers developer docs, sidebar entry, and cross-links — ad88d8bc8b
- [x] 6.3 Document and verify the live flow with om-auto-qa-pr browser QA and screenshot evidence on PR #12513 — issuecomment-7704826839
- [x] Post-review fix: decouple example storage-demo ACLs, add optimistic-lock delete header, use registered database icon, and add explicit sort comparator in storage-host.ts — 0563927af6
