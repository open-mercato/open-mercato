# GDPR Subject Anonymization & Permanent Hard Deletion via Data Exit Kit (Enterprise)

> **Tracker:** open-mercato/open-mercato#8593 (GDPR umbrella) · builds on PR #11885 (`feat/data-exit-gdpr-subject-export`) and PR #11515 (`feat/data-exit-kit`)
> **Program:** [GDPR-ready deployments](../../GDPR/2026-11-15-gdpr-ready-deployments-program.md)
> **Edition:** Enterprise runner (`data_exit`); **all delete, anonymize, and post-erase cleanup logic lives per module** inside each module's own `privacy.ts` declaration and `PrivacyHandler` driver (`dependant`, `root`, and `post_erase` phases) — Enterprise `data_exit` is strictly a module-agnostic orchestrator with zero peer-module imports or hardcoded cleanup logic
> **Depends on:** [Data Exit Kit](../2026-11-25-data-exit-kit.md), [GDPR Subject Export](2026-11-25-data-exit-gdpr-subject-export.md) (PR #11885), [Audit Snapshot Redaction](../../GDPR/2026-11-16-audit-snapshot-redaction.md)
> **GDPR basis:** Art. 5(1)(e), 5(2), 12(3), 17, 17(3)(b), Recital 26

Extends: .ai/specs/enterprise/GDPR/2026-11-25-data-exit-gdpr-subject-export.md
Extends: .ai/specs/GDPR/2026-11-16-privacy-data-class-contract.md
Extends: .ai/specs/GDPR/2026-11-16-privacy-coverage.md
Extends: .ai/specs/enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md
Extends: .ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md
Supersedes: .ai/specs/enterprise/GDPR/2026-11-16-privacy-dsr-engine.md — sections: Erasure run, Batch erasure, Admin page (subject erasure only)

## 📝 TLDR

**Proposal, not implementation.** PR #11885 ships GDPR Subject Export (Art. 15 / Art. 20) inside Enterprise `data_exit` over per-module `privacy.ts` + `PrivacyHandler` drivers, but today Open Mercato has **no cross-module GDPR Art. 17 erasure runner**: zero `PrivacyHandler` implementations provide `eraseSubject` or `postErase`, deleting a CRM person fails when deals link to them (`PERSON_HAS_DEPENDENTS`), portal user deletion only soft-deletes while keeping email/name/password hash, and audit snapshots + Meilisearch/vector indexes retain erased PII indefinitely. **Proposed (future):** keep **100% of delete, anonymize, and post-erase cleanup logic strictly per module** inside each module's own `privacy.ts` + `PrivacyHandler` driver (across three declarative phases: `dependant`, `root`, and `post_erase`), while extending Enterprise `data_exit` strictly as the **module-agnostic runner** (preview, `planHash`, ACL/approval gates, BullMQ worker orchestration, item-level retry, PII-free certificate, UI, and CLI) over the exact same identifier-resolution pipeline. Two distinct, previewed, background-queued Art. 17 modes are supported: **(1) Anonymize** (irreversible in-place PII scrubbing that preserves structural, reporting, and statutory accounting integrity) and **(2) Permanent Hard Delete ("once and for all")** (physical row, custom-field, attachment, and search/vector index deletion with fail-closed legal-retention/open-case/referential guards, plus an explicit fallback-to-anonymize policy when statutory retention blocks a subset of rows). Infrastructure modules (`entities`, `attachments`, `audit_logs`, `query_index`, `search`, and any future module) register their own `post_erase` `PrivacyHandler` drivers rather than being hardcoded in `data_exit`. Both modes scrub raw lookup identifiers on every terminal state, emit a strictly PII-free immutable **Erasure Certificate** (JSON + SHA-256 digest), and remain completely inert in OSS deployments when `data_exit` is disabled.

## 📝 Problem Statement

- **No Art. 17 erasure execution exists in code.** Auditing `origin/main` and PR #11885 (`feat/data-exit-gdpr-subject-export`) confirms that `packages/enterprise/src/modules/privacy/` does not exist, zero modules implement `PrivacyHandler.eraseSubject`, and ordinary deletes do not satisfy GDPR Art. 17:
  - `customers.people.delete` throws 422 `PERSON_HAS_DEPENDENTS` when any deal links the person (`packages/core/src/modules/customers/commands/people.ts:316`).
  - `customerUserService.softDelete` only sets `is_active = false` and `deleted_at` while preserving `email`, `email_hash`, `password_hash`, and `display_name` (`packages/core/src/modules/customer_accounts/services/customerUserService.ts:197`).
  - `packages/shared/src/lib/data/engine.ts` soft-deletes `custom_field_values` instead of physically deleting them.
  - `action_logs` retains full `snapshot_before` / `snapshot_after` / `command_payload` copies of deleted records; `stripped_at` and `actionLogService.stripForResources` from `2026-11-16-audit-snapshot-redaction.md` have not yet landed on `main`.
  - Search and query-index delete subscribers (`query_index.delete_one`, `search.delete_record`, `vector_delete`) are fire-and-forget (`persistent: false`), so dropped events leave erased PII searchable in Meilisearch, pgvector, and `search_tokens`.
- **Operators need two distinct erasure semantics, not one blurred "erase" button.**
  - **Anonymize** is needed when the controller must strip all personal data (Recital 26) while preserving business continuity, revenue/pipeline aggregates, deal links, or statutory VAT/tax invoices (Art. 17(3)(b)).
  - **Permanent Hard Delete ("once and for all")** is needed when no statutory retention applies (prospects, rejected leads, test/sandbox contacts, portal users without orders, or records past retention expiry) and the controller wants zero residual database rows, files, custom fields, or index documents for the subject.
- **Architectural split risk.** Prior spec `2026-11-16-privacy-dsr-engine.md` placed erasure in a separate synchronous Enterprise `privacy` module that only knew `emails`/`phones`, while PR #11885 built the real identifier resolver (including `national_id`/PESEL, `tax_id`, custom fields, masking, async worker, `ProgressJob`, and UI) inside Enterprise `data_exit`. Building a second Enterprise module for erasure would duplicate subject resolution and fracture the single operator workflow ("Export my data, then delete me").

## 📝 Prior spec drift

Verified against `origin/main` (HEAD `0dd5676656`) and open PR #11885 (`origin/feat/data-exit-gdpr-subject-export`):

- **`.ai/specs/enterprise/GDPR/2026-11-16-privacy-dsr-engine.md` (Overview, Export run, Tenant export, Erasure run, Admin page):** Spec places all DSR flows in a new `packages/enterprise/src/modules/privacy/` module with synchronous `POST /api/privacy/erase`. **Code:** `packages/enterprise/src/modules/privacy/` does not exist; tenant export merged in `packages/enterprise/src/modules/data_exit/` (PR #11515), and GDPR subject export is implemented in `data_exit` (PR #11885) using async `DataExitRun` + BullMQ worker + `ProgressJob`.
- **`.ai/specs/GDPR/2026-11-16-privacy-data-class-contract.md` (The three roots, Custom-field values, Data Models):** Spec assumes `auth`, `customers`, and `customer_accounts` handlers ship `eraseSubject`, `entitiesPrivacyService` exposes `deleteValues`, `customer_entities.anonymized_at` and `customer_users.anonymized_at` exist, and `attachmentService` exposes `deleteByIds`. **Code (PR #11885):** `packages/shared/src/modules/privacy.ts` ships the contract types with `eraseSubject?` optional and additive `identifierKinds` / `countSubject` / `identifiers`; the 6 shipped handlers (`auth`, `customers`, `customer_accounts`, `entities`, `attachments`, `data_exit`) implement `findSubjects`, `countSubject`, and `exportSubject` only; `deleteValues`, `deleteByIds`, and both `anonymized_at` columns are not yet implemented.
- **`.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md` (Sections 4–5):** Spec defines `action_logs.stripped_at` and `actionLogService.stripForResources(scope, refs)`. **Code (`origin/main`):** Neither exists yet in `packages/core/src/modules/audit_logs/`.
- **`.ai/specs/enterprise/GDPR/2026-11-25-data-exit-gdpr-subject-export.md` (Q2):** Defaulted to "`data_exit` runs exports; `privacy` keeps erasure/retention/purge" (flagged `⚠ NEEDS HUMAN CONFIRMATION`). This spec proposes superseding that split for subject erasure so all subject-level DSRs (Art. 15/20 Export + Art. 17 Anonymize & Permanent Hard Delete) share one `data_exit` runner, leaving scheduled retention (`pruneExpired`) and soft-deleted tenant purge (`purge-tenant`) cleanly decoupled.
- **`.ai/specs/enterprise/2026-07-08-gdpr-data-erasure.md`:** Already marked superseded by `2026-11-16-privacy-dsr-engine.md`; `data_erasure` was never created. The merged `backups` module (PR #11884) does not ship `erasureManifestService` yet.

## 📝 Proposed Solution

### Architecture Options Considered

| Option | Description | Pros | Cons | Verdict |
|---|---|---|---|---|
| **Option A: Per-Module `privacy.ts` / `PrivacyHandler` Drivers + Thin Enterprise `data_exit` Runner** | Keep **all** anonymize, hard-delete, and post-erase cleanup logic inside each owning module's `privacy.ts` + `PrivacyHandler` (`erasePhase: 'dependant' \| 'root' \| 'post_erase'`). Extend Enterprise `data_exit` strictly as the module-agnostic runner (`subject_anonymize` / `subject_delete` run kinds, preview/`planHash`, approval, BullMQ worker, generic item-level retry, certificate, UI, CLI) with zero peer-module service imports. | Zero centralized deletion/anonymization logic; `data_exit` never hardcodes `entities`, `attachments`, `audit_logs`, `query_index`, or `search`; third-party and future modules (e.g. `backups`, custom search/sync) plug in cleanly via `privacy.ts`; zero duplication of PR #11885 subject resolution, masking, `SubjectPrivacyRegistry`, BullMQ worker, `ProgressJob`, or UI; strict ACL separation (`subject_export` vs `subject_anonymize` vs `subject_delete`). | Expands `data_exit` beyond read-only export (mitigated by strict ACL separation, separate run kinds, and "Data & compliance → GDPR subject requests" navigation label; module ID `data_exit` stays frozen for BC). | **Recommended** (Q1 `⚠ NEEDS HUMAN CONFIRMATION`) |
| **Option B: Separate Enterprise `privacy` module (`2026-11-16-privacy-dsr-engine.md`)** | Keep `data_exit` read-only; create `packages/enterprise/src/modules/privacy/` with its own routes, UI, and runner. | Hard read-only vs destructive module separation. | Duplicates PR #11885's subject resolver, custom-field scan, masking, registry, and UI (module isolation prohibits importing `data_exit` internals); breaks combined Art. 15 + Art. 17 workflow across two screens; synchronous HTTP erase times out on large tenants unless worker/progress infra is also duplicated; adds another module toggle (`OM_ENABLE_ENTERPRISE_MODULES_PRIVACY`). | Rejected |
| **Option C: Extract shared Enterprise `@open-mercato/enterprise-privacy-core` package + split `data_exit` & `privacy`** | Pull resolver/registry/masking out of `data_exit` into a new workspace package consumed by both modules. | Avoids code duplication while keeping two modules. | Premature abstraction: new npm workspace package to build/publish/sync in `create-app`, immediate refactor of PR #11885, still forces operators across two separate admin pages and two run histories for one DSR request. | Rejected |

### Market Reference

Surveyed GDPR Art. 17 engines across **ERPNext/Frappe** ("Personal Data Deletion Request"), **Odoo** (Data Cleaning / Partner Anonymization), **WordPress Core** (`wp_privacy_personal_data_erasers`), **HubSpot** (Permanent GDPR Delete), and **Salesforce** (Privacy Center / Right to Be Forgotten):

- **Adopted:** Per-module eraser registry returning removed + retained-with-reason outcomes (WordPress/ERPNext); explicit distinction between in-place anonymization (preserving accounting/deal structure, Odoo/ERPNext) and permanent hard deletion (HubSpot); fail-closed refusal when statutory/business records block deletion unless the operator selects fallback anonymization; PII-free audit/certificate record; dry-run preview bound to execution.
- **Rejected:** Subject self-service email-click deletion (identity verification stays with the controller per Art. 12(6) and deployment docs); silent unlinking/cascade-deleting of invoiced orders (violates VAT Directive 2006/112/EC Art. 226/247); synchronous single-request HTTP erasure without background queue/checkpointing (fragile at scale).

### Anonymize vs. Permanent Hard Delete ("Once and For All")

| Dimension | Mode 1: **Anonymize** (`mode: 'anonymize'`) | Mode 2: **Permanent Hard Delete** (`mode: 'hard_delete'`) |
|---|---|---|
| **Intent** | Irreversibly strip all PII (Recital 26) while keeping row IDs, FK graph, pipeline/revenue totals, and statutory records intact. | Physically `DELETE` every row, custom field value, attachment, and search/vector document owned by the subject — leaving zero residual records wherever law and referential integrity allow. |
| **Root records** (`auth:user`, `customers:person`, `customer_accounts:user`) | Kept in place with non-identifying placeholders (`display_name = 'Anonymized person'`, `email = 'erased+<uuid>@erased.invalid'`, `email_hash = hash(placeholder)`), phone/profile/passwordHash nulled, sessions/tokens/MFA/SSO deleted, `is_active = false`, `anonymized_at = now()`. | Physically deleted (`auth.users.delete`, `customers.people.delete` after role cleanup, new `customerUserService.hardDelete`). If `hardDeletePolicy = 'fallback_anonymize'` and a retained dependant still requires a specific subject's root FK, **only that subject's root** escalates to `anonymize` (recorded in the certificate). |
| **Child PII-only rows** (addresses, comments, activities, interactions, notifications, devices, sessions, API keys, perspectives, dashboards, custom field values) | Physically hard-deleted (no structural value without the person). | Physically hard-deleted (including soft-deleted rows). |
| **Sole-subject business records** (sole-person deals, quotes, non-commercial orders, closed warranty claims, carts, forms, phone calls) | Scrubbed in place (names, emails, phones, snapshots, free text cleared; amounts/dates/status kept; `anonymized_at`/`privacy_cleared_at` set). | Physically hard-deleted when no statutory or cross-party link exists (e.g., open quotes, carts, non-commercial orders, sole-person deals without linked invoices/payments); retained commercial records obey `hardDeletePolicy` below. |
| **Legal retention (Art. 17(3)(b))** (paid/invoiced orders, invoices, completed checkout payments, `user_consents` Art. 7(1) proof, HR employment block) | Reduced to statutory allowlisted fields; reported `retained` (`reason: 'legal_retention'`, `retainedUntil`). | **`strict` (default):** Preview reports blocker; Apply refuses (422) before any write, directing operator to Anonymize or Fallback.<br>**`fallback_anonymize`:** Unblocked classes hard-deleted; legally retained records reduced to statutory allowlist and recorded under `fallbackAnonymized` / `retained`. |
| **Hard blockers** (last protected-role admin, `agent_principals` service account, `open_case` pending payment / open claim / locked cart / running workflow or agent process) | Refused / left unchanged (`open_case` / `protected_role_floor` / `protected_principal`); operator must resolve first. | Always refused before any write (never bypassed in either policy). |
| **Other-party records** (deals shared with a company or another person, multi-user lock conflicts, shared documents) | Left intact (`other_party`); subject's own participant reference scrubbed where applicable. | **`strict`:** Refused if subject's root is still referenced unless unlinked safely; **`fallback_anonymize`:** shared record untouched (`other_party`), subject's link/root anonymized. |
| **Prior `data_exit` export ZIPs** | Prior `kind = 'subject'` export runs for the subject have raw `subject_request.identifiers` cleared and downloadable ZIP archive parts deleted immediately. | Same: prior `kind = 'subject'` export ZIPs and stored files deleted immediately. *(Prior `kind = 'scope'` tenant archives remain immutable and expire via the 7-day retention sweeper; disclosed in certificate known limits.)* |
| **Audit logs (`action_logs`)** | `audit_logs`'s own `post_erase` driver (`auditLogsPrivacyHandler.postErase`) strips pre-existing snapshots/payloads for `context.touchedRefs` (`stripped_at` set); actor/timestamp/commandId/resourceId kept for Art. 5(2). All module handler writes pass `{ skipLog: true }`. | Identical: `auditLogsPrivacyHandler.postErase` removes all PII snapshots for erased records; immutable PII-free accountability header + Erasure Certificate preserved. |
| **Attachments & binary files** | `attachments`'s own `post_erase` driver (`attachmentsPrivacyHandler.postErase`) hard-deletes files listed in `context.filesToDelete` (DB row + extractions + sections + storage blob, skipping shared `other_party` files); invoice PDFs on legally retained orders are omitted from `filesToDelete` by the owning domain driver. | Same — and in clean-slate hard delete, ALL owned files are in `filesToDelete` and physically purged by `attachmentsPrivacyHandler.postErase`. |
| **Search / Query / Vector indexes** | `query_index` and `search` own their own `post_erase` drivers (`queryIndexPrivacyHandler.postErase`, `searchPrivacyHandler.postErase`): delete `context.touchedRefs`, then **rebuild ONLY `context.anonymizedRefs`** so anonymized rows reflect placeholder values with zero old PII. | `queryIndexPrivacyHandler.postErase` and `searchPrivacyHandler.postErase` delete `context.touchedRefs` **only** (NO rebuild for `context.deletedRefs`) — zero trace in `entity_indexes`, `search_tokens`, Meilisearch, pgvector/Qdrant/Chroma. |
| **ACL feature required** | `data_exit.subject_anonymize` (depends on `data_exit.view`) | `data_exit.subject_delete` (depends on `data_exit.view`; highest privilege, separate from `subject_export` and `subject_anonymize`) |

### Core Design Guarantees

1. **100% per-module drivers, zero centralized erasure logic in `data_exit`.** Every module — domain (`customers`, `sales`, `data_exit`), root (`auth`, `customers`, `customer_accounts`, `staff`), and cross-cutting infrastructure (`entities`, `attachments`, `audit_logs`, `query_index`, `search`, future `backups`) — owns its own delete/anonymize/cleanup behavior in `<module>/privacy.ts` + its DI `PrivacyHandler` (`eraseSubject` for `dependant`/`root` classes, `postErase` for `post_erase` classes, plus optional `lockSubject`). Enterprise `data_exit` NEVER imports peer module services or hardcodes module IDs; it only discovers drivers from the generated `Module.privacy` registry and runs them in declared `(erasePhase, eraseOrder, classId)` order. Each module also invalidates its own CRUD cache through its own commands or `invalidateCrudCache`.
2. **Three-stage dry-run preview & separate submit vs approval TTLs.**
   - Preview runs **dependant drivers first** (per `(classId, subject)`), computes per-subject escalation when `hardDeletePolicy = 'fallback_anonymize'`, runs **root drivers second**, then runs **`post_erase` drivers third** with the previewed `touchedRefs`/`deletedRefs`/`anonymizedRefs`/`filesToDelete` (`dryRun: true`) — guaranteeing preview counts and `planHash` match execution 1:1 even in multi-subject runs.
   - **Submit-time `planHash` TTL = 15 minutes** (validated at `POST /subjects/erasure`).
   - **Approval TTL = 72 hours** (`approvalExpiresAt` for `pending_approval` runs when two-person approval is enabled). On `POST /runs/[id]/approve`, the server re-runs the dry-run planner, displays/verifies the fresh `planHash`, and queues execution. At worker start, pre-flight re-verifies **semantic blocker equivalence** (no new `open_case`, `legal_retention`, `protected_role_floor`, or `handler_unsupported` blockers) rather than the 15-min preview wall-clock timestamp — so hours-later approvals work cleanly while TOCTOU races still fail closed (`status = 'refused'`, zero writes).
3. **Phased-safe export-only handler handling (`handler_unsupported`).** An enabled module whose `privacy.ts` handler omits `eraseSubject` (for `dependant`/`root` classes) ONLY blocks erasure (`reason: 'handler_unsupported'`) when its class matches a requested `subjectKind` **and** holds `> 0` records (verified via `countSubject` or bounded `exportSubject`, or when uncountable). Export-only classes with zero matching records are skipped and listed under `notCovered` (`reason: 'erase_not_implemented_zero_records'`), allowing Phases 1–4 to ship safely before every remaining module completes Phase 5 coverage.
4. **Strict driver-phase ordering & uniform item-level crash resumability.**
   - Step 1: Pre-flight dry run (`dependant` → `root` → `post_erase`, zero writes) → refuse on any unhandled blocker.
   - Step 2: Account lock via optional `PrivacyHandler.lockSubject(request)` on any driver implementing it (sessions revoked, login blocked). Runs only after pre-flight passes; intentionally not rolled back on mid-run failure so a partially erased account cannot log back in before retry finishes.
   - Step 3: `dependant` drivers in deterministic `(eraseOrder, classId)` order. First failure halts remaining dependants and skips roots (preserving FK links for idempotent retry), while still running Step 5 `post_erase` drivers for already-touched records.
   - Step 4: `root` drivers LAST (`erasePhase: 'root'`), with **per-subject** `anonymize` escalation when `fallback_anonymize` is active and a dependant retained records for that specific subject.
   - Step 5: `post_erase` drivers in deterministic `(eraseOrder, classId)` order (`entities`, `attachments`, `audit_logs`, `query_index`, `search`, plus any third-party/enterprise `post_erase` driver), each receiving `PrivacyPostEraseContext` (`scope`, `mode`, `subjects`, `touchedRefs`, `deletedRefs`, `anonymizedRefs`, `filesToDelete`, `previousPending`). Every driver (across all phases) is tracked uniformly as a `DataExitRunItem`; any driver returning `pending` or throwing marks only its own `DataExitRunItem` `incomplete`/`failed` so `POST /runs/[id]/retry` re-runs ONLY unfinished drivers idempotently.
5. **Zero-PII terminal cleanup & truly PII-free non-expiring Erasure Certificate.**
   - Raw `subject_request.identifiers` (and ephemeral `maskedLabel`s) are scrubbed on **EVERY terminal state** (`completed`, `refused`, `cancelled`, `expired`), and abandoned `incomplete` runs have their encrypted `identifiers` scrubbed automatically after 30 days by the expiry sweeper (while preserving UUID-only `subjectKeys` for retry).
   - Unencrypted `erasure_report` / `erasure-certificate.json` stores ONLY subject UUIDs `{ kind, id }`, `identifierKinds`, per-driver counts/outcomes (aggregated generically from `DataExitRunItem`s), `notCovered`, and `certificateSha256` — **never `maskedLabel` or raw values** — so it is strictly PII-free and safe to retain non-expiring (`retentionExpiresAt = null`) for Art. 5(2) accountability.
6. **Gating when `data_exit` is disabled.** OSS modules register inert `PrivacyHandler`s in their own `di.ts` with zero `@open-mercato/enterprise` imports; disabling `data_exit` removes all erasure routes, workers, ACL features, and UI.

## 📝 Delta

### Capability: data-exit-subject-erasure

#### ADDED Requirement: Preview subject anonymization or permanent hard deletion
The system SHALL execute a three-stage (`dependant` → `root` → `post_erase`) dry-run preview across all registered per-module `privacy.ts` drivers returning per-class, per-table counts, per-subject blockers, and a 15-minute `planHash` without mutating any data.

##### Scenario: Strict hard-delete preview surfaces legal-retention blocker
- WHEN a user with `data_exit.subject_delete` previews `mode: 'hard_delete'` with `hardDeletePolicy: 'strict'` for a CRM person who has a paid, invoiced order
- THEN the response returns HTTP 200 with `canApply: false`, lists `sales_orders` and `sales_invoices` under `blockers` with `subject`, `reason: 'legal_retention'`, and `canFallbackAnonymize: true`, and mutates zero database rows, files, or search documents

##### Scenario: Clean-slate hard-delete preview succeeds
- WHEN a user with `data_exit.subject_delete` previews `mode: 'hard_delete'` with `hardDeletePolicy: 'strict'` for a CRM person with addresses, comments, custom fields, and attachments but no deals or orders
- THEN the response returns HTTP 200 with `canApply: true`, empty `blockers`, per-table `action: 'delete'` counts across `dependant`, `root`, and `post_erase` module drivers (`entities`, `attachments`, `audit_logs`, `query_index`, `search`), `notCovered` modules, and a `planHash` valid for 15 minutes

#### ADDED Requirement: Execute subject anonymization asynchronously via Data Exit runner over per-module drivers
The system SHALL queue and orchestrate irreversible in-place PII anonymization across all enabled per-module `privacy.ts` drivers (`lockSubject` → `dependant` → `root` → `post_erase`), scrub raw lookup identifiers on terminal completion, and produce a strictly PII-free Erasure Certificate.

##### Scenario: Anonymize a person with a sole-person deal and paid order
- WHEN a user with `data_exit.subject_anonymize` submits a valid preview `planHash` and typed confirmation for `mode: 'anonymize'`
- THEN the API returns `202 { runId, progressJobId }`; the Enterprise runner invokes each module's own `PrivacyHandler`: `customers` scrubs `customer_entities` and `customer_people` in place (`anonymized_at` set) and hard-deletes addresses/comments/activities, `sales` reduces the paid order to its Art. 17(3)(b) allowlisted buyer block, and each `post_erase` module driver executes its own cleanup (`entities` hard-deletes custom fields, `attachments` deletes non-retained files, `audit_logs` strips pre-existing `action_logs` snapshots with `stripped_at` set, `query_index` and `search` purge old PII and re-index anonymized placeholders); the runner then scrubs `subject_request.identifiers` and marks the run `completed` with a downloadable PII-free `erasure-certificate.json` (UUIDs only, no `maskedLabel`)

#### ADDED Requirement: Execute permanent hard deletion ("once and for all") asynchronously via Data Exit runner over per-module drivers
The system SHALL orchestrate per-module `privacy.ts` drivers to physically delete all owned rows, custom field values, owned attachments, and search/query/vector index documents without rebuilding `deletedRefs`, while refusing blocked subjects under `strict` policy and selectively escalating only blocked subjects' roots under `fallback_anonymize`.

##### Scenario: Strict hard delete refuses blocked subject before any write
- WHEN a user submits `mode: 'hard_delete'`, `hardDeletePolicy: 'strict'` for a subject whose pre-flight check finds a `legal_retention`, `open_case`, `protected_role_floor`, or `handler_unsupported` blocker
- THEN the run is refused (`422` at submission or terminal `refused` at worker pre-flight) with zero rows deleted, zero accounts locked, raw `identifiers` scrubbed, and a `data_exit.subject_erasure.refused` audit entry

##### Scenario: Clean-slate hard delete removes all rows, files, and search entries
- WHEN a user with `data_exit.subject_delete` submits `mode: 'hard_delete'` for a subject with zero blockers
- THEN `dependant` and `root` module drivers physically delete every owned row (including `customer_users` and `customer_entities`), `data_exit`'s own `dataExitPrivacyHandler` purges prior `kind = 'subject'` export ZIPs, and `post_erase` module drivers physically purge `custom_field_values` (`entities`), `attachments` rows + blobs (`attachments`), `action_logs` snapshots (`audit_logs`), and `entity_indexes` / `search_tokens` / Meilisearch / vector documents (`query_index`, `search`) without rebuild; the run completes with a non-expiring PII-free `erasure-certificate.json`

##### Scenario: Multi-subject fallback_anonymize escalates only the blocked subject
- WHEN a user submits `mode: 'hard_delete'`, `hardDeletePolicy: 'fallback_anonymize'` for Subject A (has a paid order under `legal_retention`) and Subject B (no orders or deals)
- THEN Subject B is physically hard-deleted across all module drivers, Subject A's unblocked rows (cart, addresses) are physically hard-deleted while Subject A's root driver receives `mode: 'anonymize'` escalation so the retained order link stays valid, and the certificate records per-subject escalation accurately

#### ADDED Requirement: Recover partial per-module driver failures idempotently
The system SHALL record per-driver execution status and optional PII-free driver-returned `pending` state on each `DataExitRunItem` and allow retrying only failed or incomplete drivers without re-mutating completed drivers.

##### Scenario: Search provider outage during erasure
- WHEN Meilisearch is unavailable when `search`'s `post_erase` driver (`searchPrivacyHandler.postErase`) runs
- THEN domain erasures and other `post_erase` drivers (`entities`, `attachments`, `audit_logs`, `query_index`) complete normally, `searchPrivacyHandler.postErase` returns its failed ref IDs under `pending`, its `DataExitRunItem` (`privacy:search.indexes`) is marked `incomplete`, the run finishes as `incomplete`, and calling `POST /api/data-exit/runs/{id}/retry` after Meilisearch recovers re-runs ONLY `privacy:search.indexes` with its saved `pending` refs and transitions the run to `completed`

#### ADDED Requirement: Enforce optional two-person approval for erasure runs
The system SHALL hold UI/API erasure runs in `pending_approval` (72-hour TTL) until a second distinct user holding `data_exit.subject_erasure_approve`, the matching erasure mode feature, and matching organization/tenant scope approves them when `data_exit.requireTwoPersonErasureApproval` is enabled.

##### Scenario: Self-approval or narrower-org approval is rejected
- WHEN `data_exit.requireTwoPersonErasureApproval` is `true` and either the requester OR an approver lacking the run's tenant/org scope or mode feature calls `POST /api/data-exit/runs/{id}/approve`
- THEN the API returns HTTP `403` and the run remains `pending_approval`

##### Scenario: Unapproved run expires cleanly and scrubs identifiers
- WHEN a `pending_approval` run passes its 72-hour `approvalExpiresAt` deadline without approval
- THEN the `data_exit:expire` sweeper transitions it to `expired` and scrubs raw `subject_request.identifiers`

### Capability: data-exit-run

#### MODIFIED Requirement: Expire old run archives without deleting erasure certificates
The system SHALL delete expired export archive files (`kind` in `'scope' | 'subject'`) after the configured retention window, expire unapproved `pending_approval` erasure runs after 72h, scrub stale `incomplete` erasure identifiers after 30 days, and preserve completed erasure runs (`kind` in `'subject_anonymize' | 'subject_delete'`) and their PII-free erasure certificates (`retentionExpiresAt = null`).

##### Scenario: Archive expiry sweeper runs with export, pending-approval, and completed erasure runs present
- WHEN the `data_exit:expire` worker runs
- THEN expired `'scope'` and `'subject'` export ZIP parts are removed and marked `expired`, overdue `pending_approval` runs transition to `expired` with `identifiers` scrubbed, and completed `'subject_anonymize'` / `'subject_delete'` runs remain `completed` with their `erasure-certificate.json` downloadable

Frozen by: `packages/enterprise/src/modules/data_exit/__tests__/sweeps.test.ts` — "expires scope and subject export runs while preserving erasure certificates"

#### MODIFIED Requirement: Stay inert when the module is disabled
The system SHALL expose no data exit export or erasure surface and execute no module `data-exit.ts` or `privacy.ts` handlers when `data_exit` is not enabled.

##### Scenario: data_exit is not enabled
- WHEN `data_exit` is not enabled in `modules.ts` or `OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT` is off
- THEN no export or erasure route, page, worker, ACL feature, or menu item exists, OSS modules boot with their `privacy.ts` declarations inert, and no OSS module resolves `data_exit*` DI keys

Frozen by: `packages/core/src/__tests__/module-decoupling.test.ts` — "modules boot without data_exit"

## 📝 Architecture

### End-to-End Execution Flow

```mermaid
flowchart TD
    UI["/backend/config/data-exit/subject (extended)<br/>Mode: Export | Anonymize | Permanent Delete"] -->|1. Resolve| RES["POST /api/data-exit/subjects/resolve<br/>(existing PR #11885)"]
    RES -->|2. Three-stage dryRun| PREV["POST /api/data-exit/subjects/erasure/preview<br/>(new) -> 15m planHash + per-subject blockers"]
    PREV -->|3. Confirm + planHash| EXEC["POST /api/data-exit/subjects/erasure<br/>(new) -> 202 queued | pending_approval (72h TTL)"]
    EXEC -->|Optional 4-eyes| APPR["POST /api/data-exit/runs/:id/approve<br/>(new: distinct actor + mode ACL + org scope + fresh planHash)"]
    EXEC --> Q["BullMQ queue: data-exit-run (existing)"]
    APPR --> Q
    Q --> W["subjectErasureExecutor.ts (thin Enterprise runner)<br/>discovers all drivers solely via Module.privacy registry"]
    W --> PF["Step 1: Three-stage semantic dryRun pre-flight<br/>(refuse if new blockers / TOCTOU)"]
    PF --> LOCK["Step 2: Per-module PrivacyHandler.lockSubject<br/>(auth, customer_accounts — revoke sessions & block login)"]
    LOCK --> DEP["Step 3: Per-module dependant drivers (erasePhase='dependant')<br/>sales, cart, data_exit, etc. in (eraseOrder, classId) order"]
    DEP --> ROOT["Step 4: Per-module root drivers (erasePhase='root')<br/>auth, customers, customer_accounts (per-subject escalation if fallback + retained)"]
    ROOT --> POST["Step 5: Per-module post_erase drivers (erasePhase='post_erase')<br/>entities, attachments, audit_logs, query_index, search, future modules<br/>(each owns its own delete/anonymize/rebuild + pending retry state)"]
    POST --> CERT["Step 6: Scrub subject_request.identifiers,<br/>aggregate PII-free erasure-certificate.json from DataExitRunItems + SHA-256,<br/>emit data_exit.subject_erasure.completed (persistent)"]
```

Takeaway: **Zero delete, anonymize, or cleanup logic is centralized in `data_exit`.** Every module — domain (`dependant`), identity (`root`), and infrastructure (`post_erase`) — owns its own `privacy.ts` declaration and `PrivacyHandler` driver (including its own CRUD cache invalidation). Enterprise `data_exit` is strictly the module-agnostic runner that discovers drivers from `Module.privacy`, orders phases, tracks per-driver `DataExitRunItem` checkpoints/retries, enforces ACL/approval/confirmation gates, and emits the PII-free Erasure Certificate.

### Additive OSS Contract Extensions (`packages/shared/src/modules/privacy.ts`)

All additions are strictly optional / backward-compatible with PR #11885:

```ts
export const PRIVACY_ERASE_PHASES = ['dependant', 'root', 'post_erase'] as const
export type PrivacyErasePhase = (typeof PRIVACY_ERASE_PHASES)[number]

export const PRIVACY_ERASE_MODES = ['anonymize', 'hard_delete'] as const
export type PrivacyEraseMode = (typeof PRIVACY_ERASE_MODES)[number]

export const PRIVACY_HARD_DELETE_POLICIES = ['strict', 'fallback_anonymize'] as const
export type PrivacyHardDeletePolicy = (typeof PRIVACY_HARD_DELETE_POLICIES)[number]

export type PrivacyEraseBlockerReason =
  | 'legal_retention'
  | 'open_case'
  | 'other_party'
  | 'referential_integrity'
  | 'protected_role_floor'
  | 'protected_principal'
  | 'handler_unsupported'

export type PrivacyEraseBlocker = {
  table: string
  count: number
  reason: PrivacyEraseBlockerReason
  /** Additive: identifies which subject in a multi-subject run is blocked. */
  subject?: PrivacySubject
  retainedUntil?: string | null
  canFallbackAnonymize: boolean
  detailKey?: string
}

export type PrivacyEraseTableBreakdown = {
  table: string
  action: 'delete' | 'anonymize' | 'retain' | 'blocked'
  count: number
  reason?: PrivacyRetainReason | PrivacyEraseBlockerReason
}

export type PrivacyEraseOptions = {
  dryRun: boolean
  /** @deprecated Prefer `mode` ('anonymize' | 'hard_delete'). Bridge: 'delete' -> 'hard_delete', 'anonymize' -> 'anonymize'. */
  prefer?: 'delete' | 'anonymize'
  mode?: PrivacyEraseMode
  fallbackToAnonymize?: boolean
  /** Additive: opaque, strictly PII-free retry state returned by this driver on an earlier incomplete attempt. */
  previousPending?: Record<string, unknown> | null
}

/**
 * Context passed by the Enterprise runner to `erasePhase: 'post_erase'` module drivers
 * (e.g. `entities`, `attachments`, `audit_logs`, `query_index`, `search`, future `backups`).
 * Contains strictly non-PII record/file UUID references accumulated from dependant + root drivers.
 */
export type PrivacyPostEraseContext = {
  scope: PrivacyScope
  mode: PrivacyEraseMode
  subjects: PrivacySubject[]
  touchedRefs: PrivacyRecordRef[]
  deletedRefs: PrivacyRecordRef[]
  anonymizedRefs: PrivacyRecordRef[]
  filesToDelete: string[]
}

export type PrivacyEraseResult = {
  deleted: number
  anonymized: number
  retained: Array<{
    table: string
    count: number
    reason: PrivacyRetainReason
    retainedUntil: string | null
    /** Additive: subject owning the retained rows for selective root escalation. */
    subject?: PrivacySubject
  }>
  touched: PrivacyRecordRef[]
  filesToDelete: string[]
  /** Additive: refs physically deleted (excluded from search/query index rebuild). */
  deletedRefs?: PrivacyRecordRef[]
  /** Additive: refs anonymized in place (eligible for search/query index rebuild). */
  anonymizedRefs?: PrivacyRecordRef[]
  /** Additive: concrete blockers preventing hard_delete or any erasure. */
  blockers?: PrivacyEraseBlocker[]
  /** Additive: per-table action summary for preview UI and erasure certificate. */
  tableBreakdown?: PrivacyEraseTableBreakdown[]
  /** Additive: opaque, strictly PII-free ID/cursor state if this driver finished partially and requires retry. */
  pending?: Record<string, unknown> | null
}

export type PrivacyHandler = {
  findSubjects?(scope: PrivacyScope, lookup: PrivacyLookup, opts?: PrivacyFindSubjectsOptions): Promise<PrivacySubject[]>
  countSubject?(request: PrivacyRequest): Promise<PrivacyCountResult>
  exportSubject?(request: PrivacyRequest): Promise<PrivacyExportResult>
  /** Additive: Step 2 fail-safe lock (revoke sessions & block login) before dependant writes. */
  lockSubject?(request: PrivacyRequest): Promise<{ locked: boolean }>
  /** Per-module erase logic for `erasePhase: 'dependant' | 'root'` drivers. */
  eraseSubject?(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult>
  /** Per-module cleanup logic for `erasePhase: 'post_erase'` drivers (entities, attachments, audit_logs, query_index, search, etc.). */
  postErase?(context: PrivacyPostEraseContext, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult>
  pruneExpired?(
    scope: PrivacyScope,
    olderThan: Date,
    opts: { dryRun: boolean; limit: number },
  ): Promise<{ deleted: number; anonymized: number; done: boolean }>
}

export type PrivacyDataClass = {
  id: string
  subjectKinds: string[]
  tables: string[]
  handler: string
  eraseMode: 'delete' | 'anonymize'
  /** Additive: driver execution phase (defaults to 'dependant'). */
  erasePhase?: PrivacyErasePhase
  /** Additive: deterministic tie-breaker within an erasePhase (defaults to 100; lower runs earlier). */
  eraseOrder?: number
  /** Additive: explicit supported modes (defaults to ['anonymize', 'hard_delete'] when eraseMode='delete', ['anonymize'] when eraseMode='anonymize'). */
  supportedEraseModes?: PrivacyEraseMode[]
  retentionSetting?: string
  identifierKinds?: string[]
}
```

Helper exported from `@open-mercato/shared/modules/privacy`: `resolveEffectiveEraseMode(opts: PrivacyEraseOptions, defaultMode: 'delete' | 'anonymize'): PrivacyEraseMode`. Every `PrivacyRecordRef` returned in `touched` / `deletedRefs` / `anonymizedRefs` MUST populate `organizationId` (`string | null`) so tenant-wide index cleanup targets exact org partitions.

### Per-Module Driver Semantics (Phases 1–2)

Every module owns its own anonymization, hard deletion, post-erase cleanup, and CRUD cache invalidation inside its own `<module>/privacy.ts` + DI `PrivacyHandler`:

| Module / Class (DI key) | `erasePhase` (`eraseOrder`) | Step 2 `lockSubject` | `mode: 'anonymize'` | `mode: 'hard_delete'` | Blockers / Notes |
|---|---|---|---|---|---|
| `auth.users` (`authPrivacyHandler`) | `root` (`100`) | Calls `auth.users.update` with `isConfirmed: false` (`{ skipLog: true }`), revoking all sessions and blocking login/refresh. | Own `authUserService.anonymize(userId, scope)` (`{ skipLog: true }`): sets `email = 'erased+<id>@erased.invalid'`, `email_hash = hash(placeholder)`, nulls `name`, `password_hash`, sets `is_confirmed = false`, `deleted_at`, `anonymized_at = now()`; deletes `sessions`, `password_resets`, `user_acls`, `user_roles`, `user_sidebar_preferences`, `sidebar_variants`; scrubs `user_consents.ip_address` & `source` with recomputed `integrity_hash`; invalidates own cache. | Calls `auth.users.delete` (`{ skipLog: true }`, physically deletes `users` + cascades ACLs/roles/sessions/resets/sidebar; invalidates own cache). `user_consents` keeps `consent_type`, `is_granted`, `granted_at`, `withdrawn_at`, `user_id` (no blocking FK to `users`) with `ip_address` & `source` scrubbed and `integrity_hash` recomputed — reported under `retained` (`legal_retention`, Art. 7(1)) without blocking `users` physical delete. | Last protected-role holder (`enforceProtectedRoleFloor`) → `protected_role_floor` (hard refusal in both modes). Agent principal (`agent_principals.user_id`) → `protected_principal` (hard refusal). |
| `customers.people` (`customersPrivacyHandler`) | `root` (`100`) | N/A (not a login account) | Keeps `customer_entities` + `customer_people` IDs; sets `display_name = 'Anonymized person'`, nulls email/phone/description/profile fields, sets `customer_entities.anonymized_at = now()`; hard-deletes addresses, comments, activities, interactions, tags, labels, company links/roles, entity roles, todo links, email shares; sole-person deals scrubbed in place; shared deals untouched (`other_party`); invalidates own cache. | Deletes `customer_person_company_roles` and `customer_entity_roles` first; deletes sole-person deals with no retained dependant references (or reports blocker under `strict`); calls `customers.people.delete` (`{ skipLog: true }`); invalidates own cache. | Shared deals → `other_party` blocker (`canFallbackAnonymize: true`). When any dependant driver retains rows for this specific `customers:person`, the runner refuses under `strict` or passes `mode: 'anonymize'` to this person's root driver under `fallback_anonymize`. |
| `customer_accounts.users` (`customerAccountsPrivacyHandler`) | `root` (`100`) | Calls `customerSessionService.revokeAllUserSessions` and sets `is_active = false`. | Own `customerUserService.anonymize(userId, scope)`: sets `email = 'erased+<id>@erased.invalid'`, `email_hash`, nulls `password_hash`, `person_entity_id`, sets `display_name = 'Anonymized user'`, `is_active = false`, `deleted_at`, `sessions_revoked_at`, `anonymized_at = now()`, resets lockout counters; deletes sessions, verifications, resets, invitations, roles, ACLs; keeps `customer_entity_id` (company account); invalidates own cache. | Own `customerUserService.hardDelete(userId, scope)`: physically deletes sessions, verifications, resets, invitations, roles, ACLs, and `customer_users` row; invalidates own cache. Runner escalates this portal user to `anonymize` (under `fallback_anonymize`) or refuses (under `strict`) if any dependant driver returned `retained` rows for this `customer_accounts:user` — `customer_accounts` never queries peer tables directly. | Preserves strict module decoupling. |
| `data_exit.requests` (`dataExitPrivacyHandler`) | `dependant` (`100`) | N/A | Finds prior `data_exit_runs` (`kind = 'subject'`) whose `subject_keys` contain the subject; scrubs `subject_request.identifiers` and immediately deletes downloadable ZIP parts (`data_exit_parts` + storage objects). Preserves PII-free erasure certificates. | Identical: purges prior `kind = 'subject'` export ZIPs and scrubs stored identifiers; never deletes erasure certificates. | Closes the 7-day export ZIP cache leak for subject exports inside `data_exit`'s own driver. |
| `entities.custom_field_values` (`entitiesPrivacyHandler`) | `post_erase` (`10`) | N/A | **`postErase(context, opts)` owned by `entities`:** hard-deletes live + soft-deleted `custom_field_values` for `context.touchedRefs` in `scope` (`dryRun: true` counts matching rows without deleting). | Identical: physically deletes all `custom_field_values` for `context.touchedRefs`. | `custom_entities_storage` remains a stated limit; `data_exit` never imports `entities`. |
| `attachments.files` (`attachmentsPrivacyHandler`) | `post_erase` (`20`) | N/A | **`postErase(context, opts)` owned by `attachments`:** tenant-scoped hard delete of `attachments` rows, `attachment_document_extractions`, `attachment_document_sections`, and storage blobs for `context.filesToDelete` (skips files shared with untouched records as `retained / other_party`; failed IDs returned under `pending`). | Identical — invoice PDFs on legally retained orders are omitted from `filesToDelete` by the owning domain driver. | `data_exit` never imports `attachments`. |
| `audit_logs.action_logs` (`auditLogsPrivacyHandler`) | `post_erase` (`30`) | N/A | **`postErase(context, opts)` owned by `audit_logs`:** calls its own `actionLogService.stripForResources(scope, context.touchedRefs)` in chunks of 500 IDs (`stripped_at` set, actor/timestamp/commandId/resourceId kept). Rows in `undoing` state are retried up to 3× with backoff, then returned in `pending` for driver-level retry. | Identical: zero PII snapshots survive for erased records. | Prerequisite: `.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md`. `data_exit` never imports `audit_logs`. |
| `query_index.entity_indexes` (`queryIndexPrivacyHandler`) | `post_erase` (`40`) | N/A | **`postErase(context, opts)` owned by `query_index`:** calls own `markDeleted` for `context.touchedRefs` (targeting per-ref `organizationId`), then calls own `upsertIndexRow` **ONLY for `context.anonymizedRefs`** so anonymized placeholders replace old PII. | Calls own `markDeleted` for `context.touchedRefs` **only** (NO rebuild for `context.deletedRefs`). | `data_exit` never imports `query_index`. |
| `search.indexes` (`searchPrivacyHandler`) | `post_erase` (`50`) | N/A | **`postErase(context, opts)` owned by `search`:** calls own `searchService.delete` for `context.touchedRefs` (Meilisearch, pgvector/Qdrant/Chroma, `search_tokens`), then calls own `searchIndexer.indexRecordById` **ONLY for `context.anonymizedRefs`**. Any failing refs are returned in `pending` so retrying `privacy:search.indexes` converges idempotently. | Calls own `searchService.delete` **only** (NO rebuild for `context.deletedRefs`). | Direct synchronous calls inside `search` (never fire-and-forget events). `data_exit` never imports `@open-mercato/search`. |

*(Remaining ~28 OSS and Enterprise domain modules — including `staff.members` as a 4th `root` driver once `staff/privacy.ts` lands, and future `backups` erasure-manifest `post_erase` driver — plug into the exact same `privacy.ts` + `PrivacyHandler` contract with zero changes to `data_exit`, following `.ai/specs/GDPR/2026-11-16-privacy-coverage.md` and `.ai/specs/enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md`.)*

### Cross-Module Coupling & Decoupling Table

| Touchpoint | Mechanism | Glue Owner | Absent-Peer Behavior |
|---|---|---|---|
| `data_exit` → **every** module's `PrivacyHandler` (`dependant`, `root`, and `post_erase`) | Generated `Module.privacy` registry + DI `tryResolve(container, dataClass.handler)` | `data_exit` (thin runner only; **zero** hardcoded module IDs or peer-module service imports) | Disabled module absent from registry (e.g., if `@open-mercato/search` or `audit_logs` is disabled, its `post_erase` class simply isn't registered); module with entities and no `privacy.ts` listed under `notCovered`; `dependant`/`root` handler omitting `eraseSubject` blocks (`handler_unsupported`) only when matching `subjectKind` has `> 0` rows (or uncountable), else skipped under `notCovered` |
| Each module's own `PrivacyHandler` → own cache invalidation | Module's own commands or `invalidateCrudCache` from `@open-mercato/shared` | Each owning module | No-op when `ENABLE_CRUD_API_CACHE` is off; `data_exit` never knows peer entity cache tags |
| `data_exit` → downstream listeners (Art. 19 webhooks/workflows) | Persistent event `data_exit.subject_erasure.completed` via `createModuleEvents` | Downstream subscribers | Persistent delivery; strictly PII-free payload (`runId`, `mode`, `subjects: [{ kind, id }]`) |

### Step 5 Per-Module `post_erase` Driver Pipeline & Uniform Item Retry

Instead of centralizing cleanup inside `data_exit`, Step 5 iterates over every registered `PrivacyDataClass` with `erasePhase === 'post_erase'` sorted by `(eraseOrder ?? 100, classId)` and invokes `handler.postErase(context, opts)`:

1. **Runner builds `PrivacyPostEraseContext`** from the union of `touched`, `deletedRefs`, `anonymizedRefs`, and deduplicated `filesToDelete` returned by Steps 3–4 (strictly UUID references, zero PII).
2. **Runner invokes each `post_erase` driver as a normal `DataExitRunItem`** (`privacy:<classId>`):
   - In standard deployments this naturally runs `entities.custom_field_values` (`10`) → `attachments.files` (`20`) → `audit_logs.action_logs` (`30`) → `query_index.entity_indexes` (`40`) → `search.indexes` (`50`), plus any custom/enterprise `post_erase` driver (e.g., future `backups.erasure_manifest` at `60`) without modifying `data_exit`.
   - Every `PrivacyRecordRef` carries `organizationId` (`string | null`) so per-module drivers target exact org partitions (and when a tenant-wide run receives a legacy ref with `organizationId === undefined`, the owning driver fans out across active org IDs plus `null`).
3. **Uniform driver-level retry (`POST /api/data-exit/runs/[id]/retry`):**
   - If any driver (in `dependant`, `root`, or `post_erase`) fails or returns a non-empty `pending` payload (for example, `searchPrivacyHandler.postErase` returning `{ pendingRefIds: [...] }` during a Meilisearch outage, or `auditLogsPrivacyHandler.postErase` returning busy `undoing` ref IDs), the runner stores that strictly PII-free `pending` object on that driver's `DataExitRunItem.checkpoint` and marks the item `incomplete` (or `failed`).
   - Subsequent `post_erase` drivers still run independently so a Meilisearch outage never blocks `entities`, `attachments`, or `audit_logs` cleanup.
   - Calling `POST /api/data-exit/runs/[id]/retry` re-invokes ONLY `failed` / `incomplete` `DataExitRunItem`s, passing their saved `previousPending` object back to the owning driver — zero driver-specific retry code in `data_exit`.

### Frontend Architecture Contract

- **Server / Client boundary:**
  - `packages/enterprise/src/modules/data_exit/backend/config/data-exit/subject/page.tsx`: existing `"use client"` workspace extended with action-mode tabs, preview table, and confirmation dialog trigger — zero new server-to-client PII blobs.
  - `packages/enterprise/src/modules/data_exit/backend/config/data-exit/[id]/page.tsx`: existing run detail page extended with Erasure Certificate view, Approve/Reject bar (`pending_approval`), and Retry Incomplete Drivers button (`incomplete`).
- **`"use client"` ledger:** Modular components (`SubjectErasurePreviewPanel.tsx`, `SubjectErasureConfirmDialog.tsx`, `ErasureCertificateView.tsx`) under `packages/enterprise/src/modules/data_exit/components/`, loaded only on `/backend/config/data-exit/**`. No global providers or root layout changes.
- **Client blob guardrails:** Bounded to max 20 subjects per UI preview, returning aggregated table counts (never raw rows); downloadable certificate JSON is `< 100 KB`.
- **Budgets & evidence:** Zero new runtime npm dependencies; route JS delta `< 25 KB` gzipped; keyboard/a11y/hydration verified via Playwright `TC-DXERASURE-009` and `TC-DXERASURE-010`.

## 📝 Data Model

### Additive Schema Changes

1. **`data_exit_runs` (`packages/enterprise/src/modules/data_exit/data/entities.ts`, additive migration):**
   - `kind` (`text`, existing): widens TypeScript union to `'scope' | 'subject' | 'subject_anonymize' | 'subject_delete'`.
   - `status` (`text`, existing): widens TypeScript union to add `'pending_approval' | 'refused'`.
   - `erasure_policy` (`text`, nullable): `'strict' | 'fallback_anonymize' | null`.
   - `reason_code` (`text`, nullable): closed enum `'dsr_art17_request' | 'retention_review' | 'account_closure' | 'duplicate_cleanup' | 'other'` (prevents accidental free-text PII storage).
   - `ticket_ref` (`text`, nullable): optional external ticket ID validated against `/^[A-Za-z0-9._-]{1,64}$/` (no free text).
   - `subject_keys` (`jsonb`, nullable): array of non-PII `'<subjectKind>:<subjectId>'` strings (UUIDs only) enabling overlap checks across `status IN ('pending_approval', 'queued', 'running')` and `dataExitPrivacyHandler` lookups **without** decrypting `subject_request`.
   - `plan_hash` (`text`, nullable): SHA-256 hex of the approved preview plan.
   - `approval_expires_at` (`timestamptz`, nullable): 72-hour deadline for `pending_approval` runs.
   - `approved_by_user_id` (`uuid`, nullable), `approved_at` (`timestamptz`, nullable), `rejected_by_user_id` (`uuid`, nullable), `rejected_at` (`timestamptz`, nullable).
   - `erasure_report` (`jsonb`, nullable): **strictly PII-free** immutable Erasure Certificate payload: `{ schemaVersion: 1, runId, mode, policy, via: 'ui' | 'api' | 'cli', reasonCode, ticketRef, tenantId, organizationId, requestedByUserId, approvedByUserId, startedAt, finishedAt, subjects: Array<{ kind, id }>, identifierKinds: string[], classes: Array<{ classId, moduleId, erasePhase, status, deleted, anonymized, retained, tableBreakdown }>, notCovered, knownLimits, backupRestoreNotice, certificateSha256 }`. Contains **zero** names, emails, phones, or `maskedLabel`s — justified N/A for `data_exit/encryption.ts`. `subject_request` remains encrypted in `data_exit/encryption.ts` and has its `identifiers` and `maskedLabel`s scrubbed on every terminal state (`completed`, `refused`, `cancelled`, `expired`) and after 30 days on abandoned `incomplete` runs.
   - `data_exit_run_items.checkpoint` (`jsonb`, existing): stores each driver's opaque, strictly PII-free `pending` state (returned by `eraseSubject` or `postErase`) plus the accumulated UUID-only `postEraseContext` on `data_exit_runs.checkpoint` so retries resume cleanly without any hardcoded per-module schema in `data_exit`.
   - Indexes: add partial index `data_exit_runs_active_erasure_idx (tenant_id, status) WHERE status IN ('pending_approval', 'queued', 'running')` and `data_exit_runs_approval_expires_idx (approval_expires_at) WHERE status = 'pending_approval'`.
2. **Root module `anonymized_at` columns (additive nullable `timestamptz`, no backfill):**
   - `users.anonymized_at` (`packages/core/src/modules/auth/data/entities.ts`).
   - `customer_entities.anonymized_at` (`packages/core/src/modules/customers/data/entities.ts`).
   - `customer_users.anonymized_at` (`packages/core/src/modules/customer_accounts/data/entities.ts`).
3. **OSS prerequisite (`audit_logs`):**
   - `action_logs.stripped_at` (`timestamptz`, nullable) from `.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md`.
4. **Tenant setting (`module_configs`, no new table):**
   - `data_exit.requireTwoPersonErasureApproval` (`boolean`, default `false`).

### Data Model Graph

```mermaid
flowchart LR
    classDef newEntity fill:#2f6feb,color:#fff,stroke:#1b4fb0
    classDef existingEntity fill:#e5e7eb,color:#111,stroke:#9ca3af

    entity_1["data_exit_runs (+erasure_policy, reason_code, subject_keys, plan_hash, approval_expires_at, erasure_report)"]:::newEntity
    entity_2["data_exit_run_items (per-module driver outcome + pending checkpoint)"]:::existingEntity
    entity_3["data_exit_parts (prior subject export ZIPs purged by data_exit driver)"]:::existingEntity
    entity_4["users (+anonymized_at, owned by auth driver)"]:::newEntity
    entity_5["customer_entities (+anonymized_at, owned by customers driver)"]:::newEntity
    entity_6["customer_users (+anonymized_at, owned by customer_accounts driver)"]:::newEntity
    entity_7["action_logs (+stripped_at prereq, owned by audit_logs post_erase driver)"]:::newEntity
    entity_8["custom_field_values (owned by entities post_erase driver)"]:::existingEntity
    entity_9["attachments (owned by attachments post_erase driver)"]:::existingEntity

    entity_1 -->|1-n| entity_2
    entity_1 -->|1-n| entity_3
    entity_2 -.->|PrivacyHandler root| entity_4
    entity_2 -.->|PrivacyHandler root| entity_5
    entity_2 -.->|PrivacyHandler root| entity_6
    entity_2 -.->|PrivacyHandler post_erase| entity_7
    entity_2 -.->|PrivacyHandler post_erase| entity_8
    entity_2 -.->|PrivacyHandler post_erase| entity_9
```

*(Dashed edges denote service/command boundaries using FK UUIDs — never cross-module ORM relations.)*

## 📝 API Contracts

All routes under `/api/data-exit/` export `metadata` (`requireAuth: true`, per-method `requireFeatures`), validate inputs with `zod` (`data/validators.ts`), export `openApi`, enforce tenant + organization scope (tenant-wide requires all-org access), and run `runMutationGuards(...)` on every write route (stripping raw identifier values from guard payloads).

### ACL Features (`packages/enterprise/src/modules/data_exit/acl.ts`, additive)

| Feature ID | Title | Depends On | Default Role Grant |
|---|---|---|---|
| `data_exit.subject_anonymize` | Anonymize personal data of a data subject | `data_exit.view` | `superadmin` only |
| `data_exit.subject_delete` | Permanently hard-delete personal data of a data subject | `data_exit.view` | `superadmin` only |
| `data_exit.subject_erasure_approve` | Approve another administrator's GDPR subject erasure request | `data_exit.view` | `superadmin` only |

### HTTP Endpoints

| Method & Path | Required Feature & Scope | Request Body / Query | Response |
|---|---|---|---|
| `POST /api/data-exit/subjects/erasure/preview` | `subject_anonymize` (if `mode='anonymize'`) or `subject_delete` (if `mode='hard_delete'`) | `{ organizationId?: uuid, mode: 'anonymize' \| 'hard_delete', hardDeletePolicy?: 'strict' \| 'fallback_anonymize', subjects: Array<{ kind, id }> (1–20), identifiers?: Array<{ kind, value }> (max 10) }` | `200 { previewId, planHash, expiresAt (15m), mode, hardDeletePolicy, canApply, classes: [{ classId, moduleId, erasePhase, supportedModes, deleted, anonymized, retained, blockers, tableBreakdown, status }], totals: { deleted, anonymized, retained, blockers, filesToDelete }, notCovered, confirmationPhrase }` |
| `POST /api/data-exit/subjects/erasure` | Matching mode feature + org/tenant scope | `{ organizationId?: uuid, mode, hardDeletePolicy?, subjects, identifiers?, planHash, confirmationText, reasonCode?: 'dsr_art17_request' \| 'retention_review' \| 'account_closure' \| 'duplicate_cleanup' \| 'other', ticketRef?: string }` | `202 { runId, status: 'queued' \| 'pending_approval', approvalExpiresAt?, progressJobId? }`; `409 data_exit.erasure.plan_stale` (expired/mismatched `planHash`) or `409 data_exit.erasure.already_in_progress` (overlap on `subject_keys`); `422 data_exit.erasure.blocked` with `blockers[]` or bad confirmation text |
| `POST /api/data-exit/runs/[id]/approve` | `data_exit.subject_erasure_approve` **AND** matching mode feature (`subject_anonymize` or `subject_delete`) **AND** caller covers the run's `organizationId` (or all orgs for tenant-wide) | `{ freshPlanHash: string, confirmationText: string }` (approver previews fresh impact first) | `202 { runId, status: 'queued', progressJobId }`; `403 data_exit.erasure.self_approval_forbidden` if actor equals `requestedByUserId`; `403` if approver lacks mode feature or org scope; `410` if `approvalExpiresAt` passed |
| `POST /api/data-exit/runs/[id]/reject` | `data_exit.subject_erasure_approve` + matching org scope | `{ reasonCode?: 'other' \| 'wrong_subject' \| 'legal_hold' }` | `200 { runId, status: 'cancelled' }` (scrubs `subject_request.identifiers` immediately) |
| `POST /api/data-exit/runs/[id]/retry` | Matching mode feature + org scope | `{}` | `202 { runId, status: 'queued', progressJobId }` (re-runs ONLY `failed` / `incomplete` per-module `DataExitRunItem` drivers with their saved `previousPending` checkpoint) |
| `GET /api/data-exit/runs/[id]/certificate` | `data_exit.view` + org scope | — | `200 application/json` (`Content-Disposition: attachment; filename="erasure-certificate-<runId>.json"`, `X-Certificate-SHA256` header); `404` for non-erasure runs or cross-tenant IDs |
| `GET /api/data-exit/runs` (existing) | `data_exit.view` | Additive `?kind=scope\|subject\|subject_anonymize\|subject_delete` (`pageSize <= 100`) | Existing paginated list + `erasurePolicy`, `approvalExpiresAt`, `approvedByUserId`, `approvedAt`, and PII-free `erasureSummary` counts |

### CLI Commands (`packages/enterprise/src/modules/data_exit/cli.ts`, additive)

```bash
# Dry-run preview (default, writes nothing)
mercato data_exit subject-erase --tenant <id> [--organization <id>] \
  --mode anonymize|hard_delete [--policy strict|fallback_anonymize] \
  (--subject <kind:id> | --identifier <kind:value>)...

# Apply (super-admin CLI operator path; bypasses UI two-person approval by design and records via='cli')
mercato data_exit subject-erase --tenant <id> [--organization <id>] \
  --mode anonymize|hard_delete [--policy strict|fallback_anonymize] \
  (--subject <kind:id> | --identifier <kind:value>)... \
  --apply [--out certificate.json]

# Batch erasure from file (one kind:id per line; sequential single-subject runs; continue-on-error per subject)
mercato data_exit subject-erase --tenant <id> [--organization <id>] \
  --mode anonymize|hard_delete [--policy strict|fallback_anonymize] \
  --subjects-file <path> [--apply] [--out batch-report.json]

# Retry unfinished per-module drivers on an incomplete run
mercato data_exit subject-erase --tenant <id> --retry <runId> [--out certificate.json]
```

- **Batch semantics (`--subjects-file`):** Runs sequentially one subject per `DataExitRun` (no `identifiers`, so address matching can never widen the batch). A refused or `incomplete` subject is recorded in `batch-report.json` and skipped — remaining subjects continue.
- **Exit codes:** `0` all planned or completed, `1` invalid input or single-subject run refused (nothing changed), `2` single-subject run `incomplete` OR batch had any refused/incomplete subject.

### Events & DSR Action-Log IDs (Consistent `data_exit.subject_erasure.*` Namespace)

| Type | ID | Delivery / Storage | Payload / Context (strictly PII-free) |
|---|---|---|---|
| Persistent Event | `data_exit.subject_erasure.requested` | `persistent: true` | `{ runId, tenantId, organizationId, mode, policy, subjectCount, requiresApproval }` |
| Persistent Event | `data_exit.subject_erasure.completed` | `persistent: true` | `{ runId, tenantId, organizationId, mode, policy, subjects: Array<{ kind, id }>, deleted, anonymized, retained, certificateSha256 }` |
| Persistent Event | `data_exit.subject_erasure.incomplete` | `persistent: true` | `{ runId, tenantId, organizationId, mode, incompleteClasses: string[] }` |
| Action-Log DSR Entry | `data_exit.subject_erasure.{preview,requested,approved,rejected,started,completed,incomplete,refused}` | `actionLogService.log` (exempt from `audit_logs` age pruning alongside `privacy.*`) | `{ mode, policy, via, identifierKinds, subjectCount, deleted, anonymized, retained, blockerCount, certificateSha256? }` — never raw identifiers or `maskedLabel`s |

### Per-Module OSS Drivers (Additive, Self-Contained — Never Imported by `data_exit`)

| Module | `privacy.ts` Class (`erasePhase`, `eraseOrder`) | Driver DI Key & Internal Module Implementation |
|---|---|---|
| `auth` | `auth.users` (`root`, `100`) | `authPrivacyHandler`: `lockSubject` + `eraseSubject` delegating internally to `authUserService.anonymize` / `auth.users.delete` (`{ skipLog: true }`) + `enforceProtectedRoleFloor` + `user_consents` scrub + own cache invalidation. |
| `customers` | `customers.people` (`root`, `100`) | `customersPrivacyHandler`: `eraseSubject` handling in-place anonymization vs physical hard delete (cleaning `customer_person_company_roles` / `customer_entity_roles`, sole vs shared deal rules) + own cache invalidation. |
| `customer_accounts` | `customer_accounts.users` (`root`, `100`) | `customerAccountsPrivacyHandler`: `lockSubject` + `eraseSubject` delegating internally to `customerUserService.anonymize` / `customerUserService.hardDelete` + own cache invalidation. |
| `entities` | `entities.custom_field_values` (`post_erase`, `10`) | `entitiesPrivacyHandler.postErase`: hard-deletes live + soft-deleted `custom_field_values` for `context.touchedRefs` via `entitiesPrivacyService.deleteValues(scope, refs)`. |
| `attachments` | `attachments.files` (`post_erase`, `20`) | `attachmentsPrivacyHandler.postErase`: tenant-scoped hard delete of `attachments` rows, extractions, sections, and storage blobs for `context.filesToDelete` via `attachmentService.deleteByIds(scope, ids)` (skipping shared `other_party` files; failed IDs returned under `pending`). |
| `audit_logs` | `audit_logs.action_logs` (`post_erase`, `30`) | `auditLogsPrivacyHandler.postErase`: calls own `actionLogService.stripForResources(scope, refs)` (prerequisite from `2026-11-16-audit-snapshot-redaction.md`), retrying `undoing` rows up to 3× and returning any still-busy refs in `pending`. |
| `query_index` | `query_index.entity_indexes` (`post_erase`, `40`) | `queryIndexPrivacyHandler.postErase`: calls own `markDeleted` for `context.touchedRefs` and `upsertIndexRow` ONLY for `context.anonymizedRefs`. |
| `search` | `search.indexes` (`post_erase`, `50`) | `searchPrivacyHandler.postErase`: calls own `searchService.delete` for `context.touchedRefs` and `searchIndexer.indexRecordById` ONLY for `context.anonymizedRefs`; returns failed refs in `pending`. |

## 📝 UI/UX

Extends **Settings → Data & compliance → GDPR subject requests** (`/backend/config/data-exit/subject`, keeping URL intact for BC) and `/backend/config/data-exit/[id]`:

1. **Action mode segmented bar** (feature-gated per tab — tabs without ACL permission are hidden):
   - **Export (Art. 15 / 20)** (`data_exit.subject_export`) — existing PR #11885 flow unchanged.
   - **Anonymize (Art. 17)** (`data_exit.subject_anonymize`) — irreversible in-place PII scrubbing.
   - **Permanent Delete (Art. 17)** (`data_exit.subject_delete`) — remove all rows, files, and search entries once and for all, with policy toggle: **Strict (fail-closed, default)** vs **Fallback to anonymize for retained records**.
2. **Unified Resolve → Three-Stage Preview flow:** Operator enters identifier(s), selects matched people (masked labels shown ephemerally during review; unexpected staff matches unchecked by default), chooses `reasonCode` + optional `ticketRef`, and clicks **Preview impact** to render:
   - Summary KPI strip (`Rows to Hard Delete`, `Rows to Anonymize`, `Legally Retained`, `Files to Purge`, `Blockers`).
   - `<Alert status="warning" style="light">` explaining irreversibility; `<Alert status="error" style="light">` with one-click "Switch to Anonymize" / "Use Fallback Policy" actions when `strict` hard delete finds blockers.
   - Per-module `<DataTable>` (stable `entityId="data_exit:subject_erasure_preview"`) showing Class, Module, Phase (`dependant` / `root` / `post_erase`), Tables, Action `<StatusBadge>`, Records, Files, and Reason/Retention date.
   - Registered `post_erase` module drivers strip (`entities`, `attachments`, `audit_logs`, `query_index`, `search`, plus any custom `post_erase` driver) and `notCovered` module disclosure.
3. **Typed Confirmation Dialog** (`useConfirmDialog()`, `useGuardedMutation().runMutation`, `apiCallOrThrow` — never raw `fetch`):
   - Shows ephemeral masked labels, mode, policy, `planHash` fingerprint, and required typed phrase (`ANONYMIZE N SUBJECT(S)` / `PERMANENTLY DELETE N SUBJECT(S)`).
   - Confirm button uses `<Button variant="destructive-solid">` (enabled only on exact match); supports `Cmd/Ctrl+Enter` to submit and `Escape` to cancel; every icon-only button carries `aria-label`.
   - Uses semantic DS tokens (`text-status-error-text`, `bg-status-warning-bg`, `border-status-error-border`, `text-destructive`, `bg-destructive`), Tailwind text/spacing scales, `lucide-react` icons in page body, `useT()` i18n keys, `<LoadingMessage>`/`<Spinner>`, and `<EmptyState>`.
4. **Run Detail & Erasure Certificate (`/backend/config/data-exit/[id]`):**
   - Live progress via existing `useOperationProgress` + top-bar `ProgressJob`.
   - When `pending_approval`: shows `<Alert status="information">` with approval deadline, fresh impact preview button, and **Approve & execute** / **Reject** buttons (disabled for requester or insufficient scope/ACL).
   - When `completed` or `incomplete`: displays the **Erasure Certificate** card (SHA-256 checksum, UUID-only subjects, per-driver outcomes across `dependant`/`root`/`post_erase`, `notCovered` list, backup-restore notice), **Download Certificate (JSON)** button, and **Retry incomplete drivers** button when `incomplete`.

### Proposed UI Mockups (Proposals Only — Not Yet Accepted)

| Screen | Role | Proposal Image |
|---|---|---|
| GDPR subject requests — Permanent Delete dry-run preview with blockers & side effects | proposed | ![preview](../assets/data-exit-gdpr-subject-erasure/mockup-01-subject-erasure-preview.png) |
| Typed confirmation modal & completed PII-free Erasure Certificate detail view | proposed | ![confirm-certificate](../assets/data-exit-gdpr-subject-erasure/mockup-02-erasure-confirm-and-certificate.png) |

*(No current-app screenshots were captured during this autonomous spec run because no live app server was running in this worktree; mockups match the shipped `data_exit` layout from PR #11885 and `.ai/ds-rules.md`.)*

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behavior |
|---|---|
| **TOCTOU drift** (new order/payment created between preview/approval and worker execution) | Worker re-runs three-stage `dryRun: true` pre-flight before locking accounts or writing; if new blockers appear (`open_case`, `legal_retention`, `protected_role_floor`, `handler_unsupported`), run transitions to `refused` with zero writes and scrubs `subject_request.identifiers`. |
| **Two-person approval takes hours** | Submit `planHash` TTL (15m) applies only to initial submission; `pending_approval` holds a 72-hour `approvalExpiresAt`. Approver refreshes dry-run preview to obtain `freshPlanHash` before approving; worker checks semantic blockers rather than the 15-min timestamp. Overdue runs transition to `expired` with `identifiers` scrubbed. |
| **Mid-run dependant handler failure / worker crash** | Failing class item marked `failed`; remaining dependants and ALL root drivers are skipped so FK links stay intact for retry; Step 2 account lock remains in place (fail-safe); Step 5 `post_erase` drivers STILL run for already-touched records; run ends `incomplete`; calling `POST /runs/[id]/retry` re-runs only unfinished drivers idempotently. |
| **Meilisearch or vector store unreachable** | `searchPrivacyHandler.postErase` catches provider errors and returns failed refs in `pending`; its `DataExitRunItem` (`privacy:search.indexes`) is marked `incomplete` (CLI exit 2); `POST /runs/[id]/retry` re-invokes ONLY `searchPrivacyHandler.postErase` with `previousPending` once search recovers (or run `mercato search reindex --tenant <id> --purgeFirst`). |
| **Concurrent undo on `action_logs` row** | `auditLogsPrivacyHandler.postErase` retries rows in `undoing` state up to 3× with backoff, then returns remaining ref IDs under `pending` (`incomplete`) for driver-level `POST /runs/[id]/retry`. |
| **Attachment shared between erased and untouched record** | `attachmentsPrivacyHandler.postErase` verifies ownership/reference count in scope; shared attachments are NOT deleted and are reported `retained` (`other_party`). |
| **Last superadmin / protected-role holder or agent principal** | `authPrivacyHandler` calls `enforceProtectedRoleFloor` / checks `agent_principals`; returns `protected_role_floor` / `protected_principal` blocker in preview and refuses execution before any lock or write. |
| **Two concurrent erasure runs for the same subject** | Pre-flight queries active `data_exit_runs` (`status IN ('pending_approval', 'queued', 'running')`) in the tenant checking overlap against non-PII `subject_keys` (no decryption needed) and returns `409 data_exit.erasure.already_in_progress`; even under a race, all handlers and Step 5 effects are idempotent. |
| **Prior `data_exit` export ZIPs** | `dataExitPrivacyHandler` immediately purges prior `kind = 'subject'` export ZIPs for the erased subject. Prior `kind = 'scope'` (whole-tenant/org) archives are immutable and bounded by the 7-day expiry sweeper (disclosed in certificate `knownLimits`). |
| **Database restore from pre-erasure backup** | Restoring a backup resurrects erased rows. The controller retains downloaded PII-free `erasure-certificate.json` files outside the DB until backups age out (`OM_BACKUP_RETENTION_DAYS`, default 35 days) and re-runs `mercato data_exit subject-erase` for the listed subject UUIDs after restore. |
| **Export-only `privacy.ts` handler (no `eraseSubject`)** | Blocks (`handler_unsupported`) ONLY when the class matches a requested `subjectKind` and has `> 0` rows (or cannot be counted); zero-row classes are reported under `notCovered` (`erase_not_implemented_zero_records`). |
| **`data_exit` module disabled** | No routes, pages, workers, queues, or ACL features exist; OSS `privacy.ts` declarations remain inert. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected Area | Mitigation | Residual Risk |
|---|---|---|---|---|
| **Wrong person permanently hard-deleted** | Critical | All modules | Explicit masked subject selection (staff matches unchecked by default), two-stage dry-run preview, 15-min `planHash` binding, server-verified typed confirmation phrase, separate `data_exit.subject_delete` ACL grant (superadmin default), optional two-person approval (distinct actor + mode ACL + org scope). | Operator error after confirmation is irreversible except via backup restore. |
| **Statutory tax/VAT records deleted illegally** | High | `sales`, `checkout`, `auth` consents | `hardDeletePolicy: 'strict'` default refuses hard deletion when any `legal_retention` record exists; no UI "override legal retention" switch in v1; `user_consents` Art. 7(1) proof scrubbed and preserved. | Depends on tenants configuring `sales.retention.commercialRecordsDays` and `checkout.retention.completedPaymentsDays`. |
| **Erasure resurrects PII via `action_logs` undo snapshots** | High | `audit_logs`, command bus | Every module driver write invokes owner commands with `{ skipLog: true }`; `audit_logs`'s own `post_erase` driver (`auditLogsPrivacyHandler.postErase`) strips pre-existing snapshots (`stripped_at` set); E2E test asserts zero subject PII in `action_logs`. | Third-party modules bypassing `{ skipLog: true }` must follow documented contract; caught by residue scan. |
| **Erasure run row or old export ZIP retains PII** | High | `data_exit` | `subject_request` encrypted at rest and scrubbed on ALL terminal states (`completed`, `refused`, `cancelled`, `expired`) + 30-day `incomplete` cleanup; unencrypted `erasure_report` stores UUIDs only (no `maskedLabel`); `reasonCode`/`ticketRef` forbid free-text PII; prior `subject` ZIPs purged immediately by `dataExitPrivacyHandler`. | Prior `scope` tenant ZIPs remain bounded by 7-day archive expiry (disclosed in certificate). |
| **Stale PII left in Meilisearch / pgvector** | Medium | `search`, `query_index` | `search` and `query_index` own direct synchronous `post_erase` drivers (never fire-and-forget events); `deletedRefs` never rebuilt; failures return `pending` on the driver's `DataExitRunItem` for idempotent `POST /runs/[id]/retry`. | Brief Meilisearch async task drain window. |
| **Program split divergence from `2026-11-16-privacy-dsr-engine.md`** | Medium (Direction) | `#8593` roadmap | Explicit Q1 `⚠ NEEDS HUMAN CONFIRMATION` gate keeps this spec PR draft until maintainers approve unifying subject erasure in `data_exit`. | None once confirmed. |

### Migration & Backward Compatibility

- **100% additive contract changes (`BACKWARD_COMPATIBILITY.md`):**
  - `packages/shared/src/modules/privacy.ts`: additive exported types (`PrivacyEraseMode`, `PrivacyHardDeletePolicy`, `PrivacyEraseBlocker`, `PrivacyEraseTableBreakdown`, `PrivacyEraseOptions`) and optional fields on `PrivacyHandler`, `PrivacyEraseResult`, and `PrivacyDataClass`. Existing `eraseSubject(request, { dryRun, prefer })` callers keep compiling and working via `resolveEffectiveEraseMode`.
  - Database migrations: strictly additive nullable columns (`erasure_policy`, `reason_code`, `ticket_ref`, `subject_keys`, `plan_hash`, `approval_expires_at`, `approved_by_user_id`, `approved_at`, `rejected_by_user_id`, `rejected_at`, `erasure_report` on `data_exit_runs`; `anonymized_at` on `users`, `customer_entities`, `customer_users`) and two partial indexes. Zero destructive DDL; safe for rolling upgrades once migrations apply.
  - Existing `/api/data-exit/subjects/*`, `/api/data-exit/runs*`, and `data_exit.subject_export` remain unchanged.
  - **`UPGRADE_NOTES.md` entry (at implementation time):** Document new ACL features (`data_exit.subject_anonymize`, `data_exit.subject_delete`, `data_exit.subject_erasure_approve`), optional `data_exit.requireTwoPersonErasureApproval` setting, and the `audit_logs` `stripped_at` prerequisite migration.
  - **Rollback:** Revoking the three new ACL features or disabling the erasure endpoints cleanly halts erasure without impacting existing `scope` or `subject` exports; additive columns are ignored by prior code.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|---|---|---|---|
| Q1 | Should GDPR subject anonymization & permanent hard deletion run in Enterprise `data_exit` (unified with PR #11885 subject export) or in a separate Enterprise `privacy` module (`2026-11-16-privacy-dsr-engine.md`)? | Extend Enterprise `data_exit` as the unified Subject DSR runner; supersede subject-erasure sections of `2026-11-16-privacy-dsr-engine.md`; leave scheduled retention & tenant purge cleanly decoupled. | Reuses PR #11885's shipped subject resolver, custom-field `privacyIdentifierKind` scan, masking, async BullMQ worker, `ProgressJob`, and UI without duplicating an Enterprise module. | ⚠ NEEDS HUMAN CONFIRMATION |
| Q2 | Should delete, anonymize, and post-erase cleanup logic be centralized in `data_exit` or implemented strictly per module via `privacy.ts` + `PrivacyHandler` drivers? | **100% per module** via additive `privacy.ts` + `PrivacyHandler` (`erasePhase: 'dependant' \| 'root' \| 'post_erase'`, `lockSubject?`, `eraseSubject?`, `postErase?`, `pending?`); Enterprise `data_exit` is strictly the module-agnostic runner with zero peer-module service imports. | Confirmed by maintainer requirement ("must not be centralized; delete and anonymize logic must be per module + the enterprise runner running it"). Eliminates cross-module coupling and makes every core, enterprise, and third-party module pluggable identically. | confirmed |
| Q3 | How should `hard_delete` handle `legal_retention` or `other_party` / FK blockers? | Default `hardDeletePolicy: 'strict'` (fail-closed refusal with detailed blockers), plus explicit opt-in `'fallback_anonymize'` (per-subject selective root escalation). No UI "override legal retention" switch in v1. | Protects VAT/tax statutory obligations (Art. 17(3)(b)) and referential integrity by default while supporting single-pass mixed erasure when explicitly chosen. | ⚠ NEEDS HUMAN CONFIRMATION |
| Q4 | Bundle Anonymize + Permanent Hard Delete in one spec or split into two specs? | Keep both in one spec as two modes of one erasure engine; keep scheduled retention and tenant purge out of scope. | Both share ~95% of the per-module driver contract (`dependant`/`root`/`post_erase`), runner, confirmation, and certificate machinery; `fallback_anonymize` directly depends on `anonymize`. | reversible |
| Q5 | Typed confirmation only, or mandatory two-person approval? | Mandatory `planHash` + typed confirmation in Phases 1–3; optional tenant-configurable two-person approval (`default: false`, 72h TTL) in Phase 4. | Prevents deadlocking single-admin tenants while supporting regulated four-eyes governance via opt-in setting. | reversible |
| Q6 | How to handle unshipped OSS prerequisites (`audit_logs.stripForResources`, `entitiesPrivacyService.deleteValues`, `attachmentService.deleteByIds`, `anonymized_at` columns)? | Require `audit_logs` spec (`2026-11-16-audit-snapshot-redaction.md`) as a hard prerequisite before Phase 3 merges; ship the additive `entities`, `attachments`, and root `anonymized_at` seams in Phases 1–2. | Keeps the implementation plan self-contained and executable without blocking on an unbuilt `privacy` module. | reversible |

## 📋 Phasing

1. **Phase 1 — Additive OSS Contract & Per-Module `post_erase` Drivers (`shared`, `entities`, `attachments`, `audit_logs`, `query_index`, `search`):** Extend `@open-mercato/shared/modules/privacy` (`erasePhase`, `eraseOrder`, `PrivacyPostEraseContext`, `postErase?`, `lockSubject?`, `pending?`), and ship self-contained `post_erase` `PrivacyHandler` drivers inside `entities`, `attachments`, `audit_logs` (after `2026-11-16-audit-snapshot-redaction.md` prerequisite), `query_index`, and `search`.
2. **Phase 2 — Per-Module Root & Self-Erasure Drivers (`auth`, `customers`, `customer_accounts`, `data_exit`):** Add `anonymized_at` migrations, `authUserService.anonymize`, `customerUserService.anonymize` / `hardDelete`, `customers` role-cleanup fix + delete/anonymize paths, own cache invalidation, and `lockSubject` + `eraseSubject` on each module's `PrivacyHandler`.
3. **Phase 3 — Thin Enterprise `data_exit` Runner, API & CLI:** Additive `data_exit_runs` migration, three-stage preview (`planHash`) + execute + generic driver retry (`POST /runs/[id]/retry`) + certificate APIs, `subjectErasureExecutor.ts` (zero peer-module service imports), archive-expiry preservation, CLI `subject-erase` (incl. `--subjects-file`), and integration tests.
4. **Phase 4 — UI Workspace, Certificate View, Two-Person Approval & Archive:** Extend `/backend/config/data-exit/subject` and `/backend/config/data-exit/[id]`, add approval/reject endpoints + 72h TTL + tenant setting, i18n (`en`, `de`, `es`, `pl`, `ko`), Playwright UI tests, and Delta archive.

*(**Follow-up Module Coverage — tracked outside this spec's acceptance boundary:** Implementing `eraseSubject` / `postErase` across the remaining ~28 OSS and Enterprise modules — including `staff.members` as a `root` driver and future `backups` erasure manifest as a `post_erase` driver — follows `.ai/specs/GDPR/2026-11-16-privacy-coverage.md` and `.ai/specs/enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md` in package-grouped PRs with zero changes to `data_exit`, culminating in the all-modules `TENANT_DATA_ENCRYPTION=no` residue scan closure gate.)*

## 📋 Implementation Plan

### Phase 1 — Additive OSS Contract & Per-Module `post_erase` Drivers
1. **Contract types & helpers (`packages/shared/src/modules/privacy.ts`):** Add `PrivacyErasePhase` (`'dependant' | 'root' | 'post_erase'`), `PrivacyEraseMode`, `PrivacyHardDeletePolicy`, `PrivacyEraseBlocker`, `PrivacyEraseTableBreakdown`, `PrivacyEraseOptions` (`previousPending?`), `PrivacyPostEraseContext`, optional fields on `PrivacyHandler` (`lockSubject?`, `postErase?`), `PrivacyEraseResult` (`deletedRefs?`, `anonymizedRefs?`, `blockers?`, `tableBreakdown?`, `pending?`, per-subject `subject?`), and `PrivacyDataClass` (`erasePhase?`, `eraseOrder?`, `supportedEraseModes?`), zod schemas, and `resolveEffectiveEraseMode`. Verify with unit tests.
2. **`entities` `post_erase` driver (`packages/core/src/modules/entities/`):** Declare `erasePhase: 'post_erase', eraseOrder: 10` on `entities.custom_field_values` in `privacy.ts`, implement `entitiesPrivacyService.deleteValues(scope, refs)` + `entitiesPrivacyHandler.postErase` (hard-deletes live + soft-deleted `custom_field_values` scoped by `tenant_id` + org; `dryRun: true` counts only). Verify with unit + PG integration tests.
3. **`attachments` `post_erase` driver (`packages/core/src/modules/attachments/`):** Declare `erasePhase: 'post_erase', eraseOrder: 20` on `attachments.files` in `privacy.ts`, implement `attachmentService.deleteByIds(scope, ids)` + `attachmentsPrivacyHandler.postErase` (deletes DB rows, extractions, sections, and storage blobs; skips shared `other_party` files; returns failed IDs in `pending`). Verify with unit tests.
4. **`audit_logs` `post_erase` driver (`packages/core/src/modules/audit_logs/`):** Ensure `.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md` Phases 2–3 (`action_logs.stripped_at` + `actionLogService.stripForResources`) are merged on `main` (exempting `data_exit.subject_erasure.*` + `data_exit.subject.*` DSR entries from age-pruning alongside `privacy.*`), then add `audit_logs/privacy.ts` (`audit_logs.action_logs`, `erasePhase: 'post_erase', eraseOrder: 30`) + `auditLogsPrivacyHandler.postErase` (chunks of 500, 3× retry for `undoing` rows, returns busy refs in `pending`). Verify with unit tests.
5. **`query_index` & `search` `post_erase` drivers (`packages/core/src/modules/query_index/`, `packages/search/src/modules/search/`):** Add `privacy.ts` + `postErase` handlers (`query_index.entity_indexes` at `eraseOrder: 40`; `search.indexes` at `eraseOrder: 50`) calling their own direct `markDeleted` / `searchService.delete` for `touchedRefs` and rebuilding ONLY `anonymizedRefs`, returning any failing refs in `pending`. Verify with unit tests (including failing search provider double).

### Phase 2 — Per-Module Root & Self-Erasure Drivers
1. **`auth` root driver (`packages/core/src/modules/auth/`):** Declare `erasePhase: 'root'` in `privacy.ts`; add `users.anonymized_at` migration + snapshot, `authUserService.anonymize(userId, scope)`, login/reset guard rejecting `anonymized_at IS NOT NULL`, `authPrivacyHandler.lockSubject`, and `authPrivacyHandler.eraseSubject` (both `anonymize` and `hard_delete`, respecting `enforceProtectedRoleFloor`, `user_consents` Art. 7(1) scrub, and own cache invalidation). Unit + PG tests (`TC-DXERASURE-AUTH-001`).
2. **`customers` root driver (`packages/core/src/modules/customers/`):** Declare `erasePhase: 'root'` in `privacy.ts`; add `customer_entities.anonymized_at` migration + snapshot, delete `customer_person_company_roles` / `customer_entity_roles` before `customers.people.delete` (`{ skipLog: true }`), and implement `customersPrivacyHandler.eraseSubject` (`anonymize` in place vs `hard_delete`, sole-person vs shared deal rules, returning explicit `deletedRefs` / `anonymizedRefs` with `organizationId`, and own cache invalidation). Unit + PG tests (`TC-DXERASURE-CUST-001`).
3. **`customer_accounts` root driver (`packages/core/src/modules/customer_accounts/`):** Declare `erasePhase: 'root'` in `privacy.ts`; add `customer_users.anonymized_at` migration + snapshot, `customerUserService.anonymize` + `customerUserService.hardDelete`, `customerAccountsPrivacyHandler.lockSubject`, and `customerAccountsPrivacyHandler.eraseSubject` (with own cache invalidation). Unit + PG tests (`TC-DXERASURE-CACC-001`).
4. **`data_exit` self-erasure driver (`packages/enterprise/src/modules/data_exit/lib/privacy.ts`):** Implement `dataExitPrivacyHandler.eraseSubject` (`erasePhase: 'dependant'`) to match prior `kind = 'subject'` runs via `subject_keys`, scrub `subject_request.identifiers`, and delete downloadable ZIP parts while preserving erasure certificates. Unit tests.

### Phase 3 — Thin Enterprise `data_exit` Runner, API & CLI
1. **Characterize archive expiry & decoupling:** Add characterization test in `packages/enterprise/src/modules/data_exit/__tests__/sweeps.test.ts` pinning current expiry behavior for `scope`/`subject` runs, commit green, then extend sweeper to preserve completed erasure certificates (`retentionExpiresAt = null`), expire overdue `pending_approval` runs (> 72h) with identifier scrubbing, and scrub abandoned `incomplete` identifiers (> 30d). Verify `packages/core/src/__tests__/module-decoupling.test.ts` stays green (and assert `data_exit` imports zero peer-module services).
2. **Schema, ACL & Events (`packages/enterprise/src/modules/data_exit/`):** Add additive `data_exit_runs` migration + snapshot (`erasure_policy`, `reason_code`, `ticket_ref`, `subject_keys`, `plan_hash`, `approval_expires_at`, `approved_by_user_id`, `approved_at`, `rejected_by_user_id`, `rejected_at`, `erasure_report`, partial indexes), add the 3 ACL features in `acl.ts` + `setup.ts`, and declare the 3 persistent `data_exit.subject_erasure.*` events in `events.ts`. Run `yarn generate`.
3. **Three-stage preview & `planHash` planner (`lib/subjectErasurePlanner.ts`):** Discover all drivers solely from `Module.privacy`; run `dependant` dry-runs first (per `(classId, subject)`), compute per-subject escalation under `fallback_anonymize`, run `root` dry-runs second, then run `post_erase` dry-runs third with accumulated preview refs; enforce phased-safe `handler_unsupported` check (`count > 0` or uncountable); compute deterministic 15-min `planHash`; write `data_exit.subject_erasure.preview` DSR log entry. Unit tests.
4. **Module-agnostic erasure runner (`lib/subjectErasureExecutor.ts`, `lib/runWorker.ts`):** Step 1 three-stage semantic pre-flight → Step 2 `lockSubject` on drivers declaring it → Step 3 `dependant` drivers in `(eraseOrder, classId)` order → Step 4 `root` drivers with per-subject escalation → Step 5 `post_erase` drivers in `(eraseOrder, classId)` order passing `PrivacyPostEraseContext` + each item's `previousPending` → Step 6 scrub `subject_request.identifiers` + aggregate strictly PII-free `erasure-certificate.json` (UUIDs only) from `DataExitRunItem`s + SHA-256 + emit persistent event. Zero peer-module service imports or hardcoded module IDs. Unit tests with fake `dependant`/`root`/`post_erase` drivers (including partial `pending` retry).
5. **HTTP routes & CLI:** Implement `POST /subjects/erasure/preview`, `POST /subjects/erasure` (checking `subject_keys` overlap across `pending_approval`/`queued`/`running`), `POST /runs/[id]/retry` (re-running only `failed`/`incomplete` `DataExitRunItem` drivers), `GET /runs/[id]/certificate`, `?kind=` filter on `GET /runs` (with zod, `openApi`, `runMutationGuards`), and `mercato data_exit subject-erase` CLI (including `--subjects-file` continue-on-error batching).
6. **API & Worker Integration Tests (`packages/enterprise/src/modules/data_exit/__integration__/`):** Self-contained fixtures, full teardown in `finally`:
   - `TC-DXERASURE-001`: Clean-slate `hard_delete` (`strict`) executes per-module drivers to remove CRM person + custom fields + attachments + search entries + audit snapshots, emits PII-free certificate (asserts zero PII & zero `maskedLabel` in certificate and scrubbed `subject_request`).
   - `TC-DXERASURE-002`: `hard_delete` (`strict`) refuses person with linked deal/retained record (422, zero writes, scrubbed identifiers); multi-subject `hard_delete` (`fallback_anonymize`) hard-deletes clean subject while escalating only the blocked subject's root driver.
   - `TC-DXERASURE-003`: `anonymize` scrubs CRM person + portal user + staff user in place via each module's driver (`anonymized_at` set, login refused, sessions gone, `search` & `query_index` drivers re-index without old PII).
   - `TC-DXERASURE-004`: Last protected-role admin refused by `authPrivacyHandler` (`protected_role_floor`, zero writes, sessions intact).
   - `TC-DXERASURE-005`: Prior `kind = 'subject'` export ZIP is purged by `dataExitPrivacyHandler` when the same subject is later erased; erasure certificate survives export-expiry sweep.
   - `TC-DXERASURE-006`: Failing `searchPrivacyHandler.postErase` marks only `privacy:search.indexes` `incomplete` with `pending` refs; `POST /runs/[id]/retry` re-runs only that driver and completes idempotently.
   - `TC-DXERASURE-007`: ACL enforcement (403 for `subject_export`-only caller attempting anonymize/delete; 403 for `subject_anonymize`-only caller attempting `hard_delete`; cross-tenant ID finds/mutates nothing; concurrent overlap returns 409).
   - `TC-DXERASURE-008`: TOCTOU check refuses execution when a blocking record is created between preview and execute (zero writes, `refused` status, identifiers scrubbed).

### Phase 4 — UI Workspace, Certificate View, Two-Person Approval & Archive
1. **Two-person approval API & setting:** Add `data_exit.requireTwoPersonErasureApproval` setting (`module_configs`), `POST /runs/[id]/approve` (enforcing distinct actor + mode ACL + matching org/tenant scope + fresh `planHash` + 72h TTL), and `POST /runs/[id]/reject` (scrubbing identifiers immediately). Unit + integration tests.
2. **UI extension & components:** Extend `/backend/config/data-exit/subject` with action mode tabs, `SubjectErasurePreviewPanel`, `SubjectErasureConfirmDialog` (`useGuardedMutation`, `Cmd/Ctrl+Enter`, `Escape`, semantic DS tokens), and extend `/backend/config/data-exit/[id]` with `ErasureCertificateView`, Approve/Reject controls, and Retry Incomplete Drivers button. Update `i18n/{en,de,es,pl,ko}.json` (`yarn i18n:check-sync`, `yarn i18n:check-usage`).
3. **UI Playwright Integration Tests:**
   - `TC-DXERASURE-009`: End-to-end UI flow — resolve by email/custom-field `national_id` → Preview Permanent Delete → inspect blockers → switch to Anonymize → typed confirmation dialog (`Cmd/Ctrl+Enter`) → progress completes → download PII-free Erasure Certificate.
   - `TC-DXERASURE-010`: Two-person approval UI — User A submits erasure (`pending_approval`, self-approve disabled) → User B (with matching org scope & mode ACL) refreshes preview & approves → worker executes to `completed`.
4. **Archive the Delta:** On the implementation PR that completes Phases 1–4, archive the `## 📝 Delta` into `.ai/specs/capabilities/data-exit-subject-erasure.md` and update `.ai/specs/capabilities/data-exit-run.md`.

## Final Compliance Report — 2026-12-08

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`
- `.ai/ds-rules.md`
- `packages/core/AGENTS.md` (API Routes, Encryption, Access Control, Cross-Module Coupling, Events)
- `packages/ui/AGENTS.md` (CrudForm, DataTable, apiCall, useGuardedMutation, Design System)

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | All cross-module calls go strictly through the generated `Module.privacy` registry and per-module `PrivacyHandler` DI keys (`dependant`, `root`, `post_erase`); `data_exit` has zero peer-module service imports. |
| root `AGENTS.md` | Filter every scoped query by `tenant_id` and `organization_id` | Compliant | `PrivacyScope` enforced on every handler, preview, execution, and approval route; tenant-wide requires all-org access. |
| root `AGENTS.md` | Encryption maps for sensitive/PII fields (`findWithDecryption`, no hand-rolled crypto) | Compliant | `subject_request` stays in `data_exit/encryption.ts` and is scrubbed on every terminal state; unencrypted `erasure_report` holds UUIDs only (zero PII, zero `maskedLabel`, justified N/A). |
| root `AGENTS.md` | Optimistic locking on editable entities | N/A | Erasure runs and certificates are append-only/state-machine records with no edit form; TOCTOU protection uses `planHash` + pre-flight re-verification. |
| `.ai/specs/AGENTS.md` | Enterprise-only scope lives under `.ai/specs/enterprise/` | Compliant | Placed at `.ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md`. |
| `BACKWARD_COMPATIBILITY.md` | All contract changes additive or follow deprecation protocol | Compliant | All new `privacy.ts` fields/types, DB columns, routes, ACL features, and events are strictly additive; `prefer` kept as bridge to `mode`. |
| `packages/core/AGENTS.md` | Custom write routes run `runMutationGuards`, export `metadata` + `openApi`, validate with `zod` | Compliant | Specified for all erasure write routes; raw identifiers stripped from guard payloads. |
| `packages/core/AGENTS.md` | Commands & undoability | Compliant (justified exception) | Erasure is intentionally irreversible per GDPR Art. 17; delegated commands pass `{ skipLog: true }` to prevent PII resurrection; accountability kept via PII-free DSR logs + Erasure Certificate. |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | Semantic status tokens, `DataTable` with stable `entityId`, `apiCall`/`useGuardedMutation`, `useConfirmDialog`, `Cmd/Ctrl+Enter` + `Escape`, `aria-label`, `lucide-react`, i18n `useT()` | Compliant | Explicitly specified in UI/UX section and verified in mockups. |
| `packages/cache/AGENTS.md` | DI-resolved cache, tenant-scoped tags, invalidation per write path | Compliant | Each owning module's `PrivacyHandler` invalidates its own CRUD cache through its own commands or `invalidateCrudCache`. |
| `packages/events/AGENTS.md` | Singular `module.entity.action` naming via `createModuleEvents` | Compliant | `data_exit.subject_erasure.{requested,completed,incomplete}` (`persistent: true`, PII-free). |
| `.ai/qa/AGENTS.md` | Self-contained integration tests for all API & UI paths | Compliant | `TC-DXERASURE-001` through `TC-DXERASURE-010` + root PG tests defined. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `kind`, `status`, `erasure_policy`, `reason_code`, `ticket_ref`, `subject_keys`, `plan_hash`, `approval_expires_at`, `approved_by_user_id`, `erasure_report`, and `anonymized_at` columns match all routes and responses. |
| API contracts match UI/UX section | Pass | Resolve → Three-stage preview (`planHash`) → Confirm/Execute → Optional Approve (72h TTL) → Certificate/Retry map 1:1 to UI states. |
| Risks cover all write operations | Pass | Covers wrong-subject deletion, statutory retention, audit PII resurrection, old export ZIPs, terminal PII scrubbing, search outage, TOCTOU race, and backup restore. |
| Scope cohesion | Pass | Fresh-context adversarial review returned **KEEP** (single cohesive Art. 17 subject erasure capability; follow-up ~28-module coverage rollout moved outside Phases 1–4 boundary). |

### Verdict
**Conditional — draft pending confirmation of Q1 (unifying subject erasure inside `data_exit`) and Q3 (`strict` vs `fallback_anonymize` legal-retention policy).** Architecturally compliant with all repository rules once confirmed.

## Changelog

### 2026-12-08 (Revision 2 — Strict Per-Module Drivers + Thin Enterprise Runner)
- Removed all centralized Step 5 side-effect logic and peer-module DI service calls (`entitiesPrivacyService`, `attachmentService`, `actionLogService`, `searchService`, `query_index`) from `data_exit` per maintainer architecture feedback.
- Added `erasePhase: 'dependant' | 'root' | 'post_erase'`, `eraseOrder`, `PrivacyPostEraseContext`, `PrivacyHandler.postErase`, and driver-owned `pending` checkpoint state on `DataExitRunItem` so every module (`entities`, `attachments`, `audit_logs`, `query_index`, `search`, plus future/third-party modules) owns its own delete, anonymize, cleanup, and cache-invalidation logic while Enterprise `data_exit` acts strictly as the module-agnostic runner.
- Replaced `/api/data-exit/runs/[id]/retry-effects` with uniform driver-level `/api/data-exit/runs/[id]/retry`, updated `mockup-01-subject-erasure-preview`, and marked Q2 confirmed.

### 2026-12-08
- Initial specification authored autonomously (`om-auto-write-spec`) extending PR #11885 (`2026-11-25-data-exit-gdpr-subject-export.md`) with GDPR Subject Anonymization and Permanent Hard Deletion over per-module `privacy.ts` + `PrivacyHandler` drivers.

### Review — 2026-12-08
- **Reviewer**: Fresh-context Scope Cohesion Reviewer subagent + self-audit
- **Scope Cohesion**: **KEEP** — trimmed Phase 5 (~28-module rollout) out of this spec's acceptance boundary into follow-up tracking under `2026-11-16-privacy-coverage*.md`.
- **Security**: Passed after fixes — scrubbed `subject_request.identifiers` on all terminal states (`completed`, `refused`, `cancelled`, `expired`) + 30d `incomplete` expiry; dropped `maskedLabel` from unencrypted `erasure_report`; replaced free-text `reason` with closed `reasonCode` + validated `ticketRef`; enforced mode ACL + org/tenant scope on `/approve`; added non-PII `subject_keys` for overlap detection including `pending_approval`.
- **Architecture & Ordering**: Passed after fixes — separated 15m submit `planHash` TTL from 72h `approvalExpiresAt`; made `handler_unsupported` phased-safe (`count > 0`); added per-subject `subject?` metadata + two-stage preview/execution ordering for selective multi-subject root escalation; added explicit `PrivacyHandler.lockSubject` seam; assigned `entitiesPrivacyService.deleteValues` and `attachmentService.deleteByIds` unambiguously to Step 5; clarified `auth.users` hard-delete vs `user_consents` Art. 7(1) proof, tenant-wide per-ref `organizationId` index deletion, and unified `data_exit.subject_erasure.*` naming.
- **Verdict**: Approved (draft pending Q1 & Q3 maintainer confirmation).
