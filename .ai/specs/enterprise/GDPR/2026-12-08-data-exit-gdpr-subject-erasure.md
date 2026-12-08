# GDPR Subject Anonymization & Permanent Hard Deletion via Data Exit Kit (Enterprise)

> **Tracker:** open-mercato/open-mercato#8593 (GDPR umbrella) · builds on PR #11885 (`feat/data-exit-gdpr-subject-export`) and PR #11515 (`feat/data-exit-kit`)
> **Program:** [GDPR-ready deployments](../../GDPR/2026-11-15-gdpr-ready-deployments-program.md)
> **Edition:** Enterprise runner (`data_exit`); OSS modules ship only the declarative per-module `privacy.ts` declarations, `PrivacyHandler.eraseSubject` / `lockSubject` drivers, and owner-scoped deletion/redaction seams defined by the [privacy data-class contract](../../GDPR/2026-11-16-privacy-data-class-contract.md)
> **Depends on:** [Data Exit Kit](../2026-11-25-data-exit-kit.md), [GDPR Subject Export](2026-11-25-data-exit-gdpr-subject-export.md) (PR #11885), [Audit Snapshot Redaction](../../GDPR/2026-11-16-audit-snapshot-redaction.md)
> **GDPR basis:** Art. 5(1)(e), 5(2), 12(3), 17, 17(3)(b), Recital 26

Extends: .ai/specs/enterprise/GDPR/2026-11-25-data-exit-gdpr-subject-export.md
Extends: .ai/specs/GDPR/2026-11-16-privacy-data-class-contract.md
Extends: .ai/specs/GDPR/2026-11-16-privacy-coverage.md
Extends: .ai/specs/enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md
Extends: .ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md
Supersedes: .ai/specs/enterprise/GDPR/2026-11-16-privacy-dsr-engine.md — sections: Erasure run, Batch erasure, Admin page (subject erasure only)

## 📝 TLDR

**Proposal, not implementation.** PR #11885 ships GDPR Subject Export (Art. 15 / Art. 20) inside Enterprise `data_exit` over per-module `privacy.ts` + `PrivacyHandler` drivers, but today Open Mercato has **no cross-module GDPR Art. 17 erasure runner**: zero `PrivacyHandler` implementations provide `eraseSubject`, deleting a CRM person fails when deals link to them (`PERSON_HAS_DEPENDENTS`), portal user deletion only soft-deletes while keeping email/name/password hash, and audit snapshots + Meilisearch/vector indexes retain erased PII indefinitely. **Proposed (future):** extend Enterprise `data_exit` and the additive OSS `privacy.ts` + `PrivacyHandler` contract to execute two distinct, previewed, background-queued Art. 17 operations over the exact same identifier-resolution pipeline: **(1) Anonymize** (irreversible in-place PII scrubbing that preserves structural, reporting, and statutory accounting integrity) and **(2) Permanent Hard Delete ("once and for all")** (physical row, custom-field, attachment, and search/vector index deletion with fail-closed legal-retention/open-case/referential guards, plus an explicit fallback-to-anonymize policy when statutory retention blocks a subset of rows). Both modes strip pre-existing `action_logs` snapshots centrally, scrub raw lookup identifiers on every terminal state, emit a strictly PII-free immutable **Erasure Certificate** (JSON + SHA-256 digest), and remain completely inert in OSS deployments when `data_exit` is disabled.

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
| **Option A: Extend Enterprise `data_exit` as the unified Subject DSR Runner** | Add `subject_anonymize` and `subject_delete` run kinds, preview/execute/approve/retry APIs, central side-effect pipeline, and UI controls inside `data_exit`, reusing OSS `privacy.ts` + `PrivacyHandler` drivers. | Zero duplication of subject resolution, custom-field `privacyIdentifierKind` scan, masking, `SubjectPrivacyRegistry`, BullMQ worker, `ProgressJob`, leases/heartbeats, or UI; async + resumable by default; natural "Export → Anonymize / Delete" operator flow; strict ACL separation (`subject_export` vs `subject_anonymize` vs `subject_delete`); zero new Enterprise module toggles. | Expands `data_exit` beyond read-only export (mitigated by strict ACL separation, separate run kinds, and "Data & compliance → GDPR subject requests" navigation label; module ID `data_exit` stays frozen for BC). | **Recommended** (Q1 `⚠ NEEDS HUMAN CONFIRMATION`) |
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
| **Audit logs (`action_logs`)** | Pre-existing snapshots/payloads for `touched` records stripped centrally (`actionLogService.stripForResources`, `stripped_at` set); actor/timestamp/commandId/resourceId kept for Art. 5(2). All handler writes pass `{ skipLog: true }`. | Identical: zero PII snapshots survive for erased records; immutable PII-free accountability header + Erasure Certificate preserved. |
| **Attachments & binary files** | Files listed in `filesToDelete` hard-deleted centrally in Step 5 (DB row + extractions + sections + storage blob via `attachmentService.deleteByIds`); invoice PDFs on legally retained orders kept. | Same — and in clean-slate hard delete, ALL owned files are in `filesToDelete` and physically purged. |
| **Search / Query / Vector indexes** | `markDeleted` + `searchService.delete`, then **rebuild** ONLY for `anonymizedRefs` (`upsertIndexRow` + `searchIndexer.indexRecordById`) so anonymized rows reflect placeholder values with zero old PII. | `markDeleted` + `searchService.delete` **only** (NO rebuild for `deletedRefs`) — zero trace in `entity_indexes`, `search_tokens`, Meilisearch, pgvector/Qdrant/Chroma. |
| **ACL feature required** | `data_exit.subject_anonymize` (depends on `data_exit.view`) | `data_exit.subject_delete` (depends on `data_exit.view`; highest privilege, separate from `subject_export` and `subject_anonymize`) |

### Core Design Guarantees

1. **Reuse `privacy.ts` + `PrivacyHandler` — zero parallel registries.** Every module continues to declare its classes in `<module>/privacy.ts` and register one `PrivacyHandler` in `di.ts`. We extend `PrivacyHandler` additively (`eraseSubject` options/result + optional `lockSubject`) — no parallel `planErasure` or `purgeSubject` method that would drift from execution.
2. **Two-stage dry-run preview & separate submit vs approval TTLs.**
   - Preview executes **dependant dry-runs first** (per `(classId, subject)`), computes per-subject escalation when `hardDeletePolicy = 'fallback_anonymize'`, then executes **root dry-runs second** — guaranteeing preview counts and `planHash` match execution 1:1 even in multi-subject runs.
   - **Submit-time `planHash` TTL = 15 minutes** (validated at `POST /subjects/erasure`).
   - **Approval TTL = 72 hours** (`approvalExpiresAt` for `pending_approval` runs when two-person approval is enabled). On `POST /runs/[id]/approve`, the server re-runs the dry-run planner, displays/verifies the fresh `planHash`, and queues execution. At worker start, pre-flight re-verifies **semantic blocker equivalence** (no new `open_case`, `legal_retention`, `protected_role_floor`, or `handler_unsupported` blockers) rather than the 15-min preview wall-clock timestamp — so hours-later approvals work cleanly while TOCTOU races still fail closed (`status = 'refused'`, zero writes).
3. **Phased-safe export-only handler handling (`handler_unsupported`).** An enabled module whose `privacy.ts` handler omits `eraseSubject` ONLY blocks erasure (`reason: 'handler_unsupported'`) when its class matches a requested `subjectKind` **and** holds `> 0` records (verified via `countSubject` or bounded `exportSubject`, or when uncountable). Export-only classes with zero matching records are skipped and listed under `notCovered` (`reason: 'erase_not_implemented_zero_records'`), allowing Phases 1–4 to ship safely before every remaining module completes Phase 5 coverage.
4. **Strict execution ordering & crash resumability.**
   - Step 1: Pre-flight two-stage dry run (dependants → roots, zero writes) → refuse on any unhandled blocker.
   - Step 2: Account lock via optional `PrivacyHandler.lockSubject(request)` (sessions revoked, login blocked). Runs only after pre-flight passes; intentionally not rolled back on mid-run failure so a partially erased account cannot log back in before retry finishes.
   - Step 3: Dependant classes in deterministic `classId` order (skipping central-only classes `entities.custom_field_values` and `attachments.files`). First failure halts remaining dependants and skips roots (preserving FK links for idempotent retry), while still running Step 5 central side effects for already-touched records.
   - Step 4: Root classes LAST (`auth.users`, `customers.people`, `customer_accounts.users`, and `staff.members` once covered), with **per-subject** `anonymize` escalation when `fallback_anonymize` is active and a dependant retained records for that specific subject.
   - Step 5: Central idempotent side effects (custom-field hard delete → audit history strip → attachment delete → direct query-index/search/vector delete + conditional rebuild for `anonymizedRefs` only → CRUD cache invalidation), tracked per-item in `checkpoint.sideEffects` so `POST /runs/[id]/retry-effects` retries only `pending` effects.
5. **Zero-PII terminal cleanup & truly PII-free non-expiring Erasure Certificate.**
   - Raw `subject_request.identifiers` (and ephemeral `maskedLabel`s) are scrubbed on **EVERY terminal state** (`completed`, `refused`, `cancelled`, `expired`), and abandoned `incomplete` runs have their encrypted `identifiers` scrubbed automatically after 30 days by the expiry sweeper (while preserving UUID-only `subjectKeys` for retry).
   - Unencrypted `erasure_report` / `erasure-certificate.json` stores ONLY subject UUIDs `{ kind, id }`, `identifierKinds`, counts, outcomes, side-effect verification, `notCovered`, and `certificateSha256` — **never `maskedLabel` or raw values** — so it is strictly PII-free and safe to retain non-expiring (`retentionExpiresAt = null`) for Art. 5(2) accountability.
6. **Gating when `data_exit` is disabled.** OSS modules register inert `PrivacyHandler`s in their own `di.ts` with zero `@open-mercato/enterprise` imports; disabling `data_exit` removes all erasure routes, workers, ACL features, and UI.

## 📝 Delta

### Capability: data-exit-subject-erasure

#### ADDED Requirement: Preview subject anonymization or permanent hard deletion
The system SHALL execute a two-stage (dependants then roots) dry-run preview returning per-class, per-table counts, per-subject blockers, central side-effect estimates, and a 15-minute `planHash` without mutating any data.

##### Scenario: Strict hard-delete preview surfaces legal-retention blocker
- WHEN a user with `data_exit.subject_delete` previews `mode: 'hard_delete'` with `hardDeletePolicy: 'strict'` for a CRM person who has a paid, invoiced order
- THEN the response returns HTTP 200 with `canApply: false`, lists `sales_orders` and `sales_invoices` under `blockers` with `subject`, `reason: 'legal_retention'`, and `canFallbackAnonymize: true`, and mutates zero database rows, files, or search documents

##### Scenario: Clean-slate hard-delete preview succeeds
- WHEN a user with `data_exit.subject_delete` previews `mode: 'hard_delete'` with `hardDeletePolicy: 'strict'` for a CRM person with addresses, comments, custom fields, and attachments but no deals or orders
- THEN the response returns HTTP 200 with `canApply: true`, empty `blockers`, per-table `action: 'delete'` counts, planned attachment/custom-field/audit-strip counts, `notCovered` modules, and a `planHash` valid for 15 minutes

#### ADDED Requirement: Execute subject anonymization asynchronously via Data Exit worker
The system SHALL queue and execute irreversible in-place PII anonymization across all enabled `privacy.ts` handlers, run Step 5 central side effects (custom-field hard delete, audit strip, attachment delete, search delete + rebuild for anonymized refs, cache invalidation), scrub raw lookup identifiers on terminal completion, and produce a strictly PII-free Erasure Certificate.

##### Scenario: Anonymize a person with a sole-person deal and paid order
- WHEN a user with `data_exit.subject_anonymize` submits a valid preview `planHash` and typed confirmation for `mode: 'anonymize'`
- THEN the API returns `202 { runId, progressJobId }`; the worker scrubs `customer_entities` and `customer_people` in place (`anonymized_at` set), hard-deletes addresses/comments/activities/custom fields/non-retained files, reduces the paid order to its Art. 17(3)(b) allowlisted buyer block, strips pre-existing `action_logs` snapshots (`stripped_at` set) without writing fresh PII snapshots, removes old PII from Meilisearch/vector/query indexes and re-indexes anonymized placeholders, scrubs `subject_request.identifiers`, and marks the run `completed` with a downloadable PII-free `erasure-certificate.json` (UUIDs only, no `maskedLabel`)

#### ADDED Requirement: Execute permanent hard deletion ("once and for all") asynchronously via Data Exit worker
The system SHALL physically delete all owned rows across dependant and root handlers, custom field values, owned attachments, and search/query/vector index documents without rebuilding `deletedRefs`, while refusing blocked subjects under `strict` policy and selectively escalating only blocked subjects' roots under `fallback_anonymize`.

##### Scenario: Strict hard delete refuses blocked subject before any write
- WHEN a user submits `mode: 'hard_delete'`, `hardDeletePolicy: 'strict'` for a subject whose pre-flight check finds a `legal_retention`, `open_case`, `protected_role_floor`, or `handler_unsupported` blocker
- THEN the run is refused (`422` at submission or terminal `refused` at worker pre-flight) with zero rows deleted, zero accounts locked, raw `identifiers` scrubbed, and a `data_exit.subject_erasure.refused` audit entry

##### Scenario: Clean-slate hard delete removes all rows, files, and search entries
- WHEN a user with `data_exit.subject_delete` submits `mode: 'hard_delete'` for a subject with zero blockers
- THEN dependant and root handlers physically delete every owned row (including `customer_users`, `customer_entities`, `custom_field_values`, and `attachments` rows + blobs), `action_logs` snapshots are stripped, Meilisearch/vector/`entity_indexes`/`search_tokens` entries are removed without rebuild, prior `kind = 'subject'` export ZIPs for that subject are deleted, and the run completes with a non-expiring PII-free `erasure-certificate.json`

##### Scenario: Multi-subject fallback_anonymize escalates only the blocked subject
- WHEN a user submits `mode: 'hard_delete'`, `hardDeletePolicy: 'fallback_anonymize'` for Subject A (has a paid order under `legal_retention`) and Subject B (no orders or deals)
- THEN Subject B is physically hard-deleted across all tables, Subject A's unblocked rows (cart, addresses) are physically hard-deleted while Subject A's root escalates to in-place anonymization so the retained order link stays valid, and the certificate records per-subject escalation accurately

#### ADDED Requirement: Recover partial side-effect failures idempotently
The system SHALL record pending Step 5 central side effects in `checkpoint.sideEffects` and allow retrying only unfinished side effects without re-mutating completed classes.

##### Scenario: Search provider outage during erasure
- WHEN Meilisearch is unavailable during Step 5 of an erasure run
- THEN database erasures and audit strips succeed, failed search-delete refs are recorded under `checkpoint.sideEffects.search.pending`, the run finishes as `incomplete`, and calling `POST /api/data-exit/runs/{id}/retry-effects` after Meilisearch recovers clears the pending entries and transitions the run to `completed`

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
    RES -->|2. Two-stage dryRun| PREV["POST /api/data-exit/subjects/erasure/preview<br/>(new) -> 15m planHash + per-subject blockers"]
    PREV -->|3. Confirm + planHash| EXEC["POST /api/data-exit/subjects/erasure<br/>(new) -> 202 queued | pending_approval (72h TTL)"]
    EXEC -->|Optional 4-eyes| APPR["POST /api/data-exit/runs/:id/approve<br/>(new: distinct actor + mode ACL + org scope + fresh planHash)"]
    EXEC --> Q["BullMQ queue: data-exit-run (existing)"]
    APPR --> Q
    Q --> W["subjectErasureExecutor.ts (new)<br/>in data_exit:run worker"]
    W --> PF["Step 1: Two-stage semantic dryRun pre-flight<br/>(refuse if new blockers / TOCTOU)"]
    PF --> LOCK["Step 2: PrivacyHandler.lockSubject<br/>(revoke sessions & block login; auth + customer_accounts)"]
    LOCK --> DEP["Step 3: Dependant PrivacyHandlers in classId order<br/>(skip central-only entities/attachments classes)"]
    DEP --> ROOT["Step 4: Root PrivacyHandlers LAST<br/>(per-subject anonymize escalation if fallback + retained)"]
    ROOT --> SE["Step 5: Central Idempotent Side Effects<br/>1. entitiesPrivacyService.deleteValues(allTouchedRefs)<br/>2. actionLogService.stripForResources(allTouchedRefs)<br/>3. attachmentService.deleteByIds(uniqueFilesToDelete)<br/>4. query_index.markDeleted + searchService.delete<br/>   (+ rebuild ONLY for anonymizedRefs)<br/>5. invalidateCrudCache"]
    SE --> CERT["Step 6: Scrub subject_request.identifiers,<br/>write PII-free erasure-certificate.json (UUIDs only) + SHA-256,<br/>emit data_exit.subject_erasure.completed (persistent)"]
```

Takeaway: Modules own reading, locking, anonymizing, and physically deleting their own tables through `privacy.ts` + `PrivacyHandler`; `data_exit` owns two-stage planning, ordering, per-subject escalation, Step 5 central side effects, resumability, and the strictly PII-free Erasure Certificate.

### Additive OSS Contract Extensions (`packages/shared/src/modules/privacy.ts`)

All additions are strictly optional / backward-compatible with PR #11885:

```ts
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
}

export type PrivacyHandler = {
  findSubjects?(scope: PrivacyScope, lookup: PrivacyLookup, opts?: PrivacyFindSubjectsOptions): Promise<PrivacySubject[]>
  countSubject?(request: PrivacyRequest): Promise<PrivacyCountResult>
  exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult>
  /** Additive: Step 2 fail-safe lock (revoke sessions & block login) before dependant writes. */
  lockSubject?(request: PrivacyRequest): Promise<{ locked: boolean }>
  eraseSubject?(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult>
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
  /** Additive: explicit supported modes (defaults to ['anonymize', 'hard_delete'] when eraseMode='delete', ['anonymize'] when eraseMode='anonymize'). */
  supportedEraseModes?: PrivacyEraseMode[]
  retentionSetting?: string
  identifierKinds?: string[]
}
```

Helper exported from `@open-mercato/shared/modules/privacy`: `resolveEffectiveEraseMode(opts: PrivacyEraseOptions, defaultMode: 'delete' | 'anonymize'): PrivacyEraseMode`. Every `PrivacyRecordRef` returned in `touched` / `deletedRefs` / `anonymizedRefs` MUST populate `organizationId` (`string | null`) so tenant-wide index cleanup targets exact org partitions.

### Root & Shipped Handler Semantics (Phase 2)

| Module (DI key) | Step 2 `lockSubject` | `mode: 'anonymize'` | `mode: 'hard_delete'` | Blockers / Notes |
|---|---|---|---|---|
| `auth.users` (`authPrivacyHandler`) | Calls `auth.users.update` with `isConfirmed: false` (`{ skipLog: true }`), revoking all sessions and blocking login/refresh. | New `authUserService.anonymize(userId, scope)` (`{ skipLog: true }`): sets `email = 'erased+<id>@erased.invalid'`, `email_hash = hash(placeholder)`, nulls `name`, `password_hash`, sets `is_confirmed = false`, `deleted_at`, `anonymized_at = now()`; deletes `sessions`, `password_resets`, `user_acls`, `user_roles`, `user_sidebar_preferences`, `sidebar_variants`; scrubs `user_consents.ip_address` & `source` with recomputed `integrity_hash`. | Calls `auth.users.delete` (`{ skipLog: true }`, physically deletes `users` + cascades ACLs/roles/sessions/resets/sidebar). `user_consents` keeps `consent_type`, `is_granted`, `granted_at`, `withdrawn_at`, `user_id` (no blocking FK to `users`) with `ip_address` & `source` scrubbed and `integrity_hash` recomputed — reported under `retained` (`legal_retention`, Art. 7(1)) without blocking `users` physical delete. | Last protected-role holder (`enforceProtectedRoleFloor`) → `protected_role_floor` (hard refusal in both modes). Agent principal (`agent_principals.user_id`) → `protected_principal` (hard refusal). |
| `customers.people` (`customersPrivacyHandler`) | N/A (not a login account) | Keeps `customer_entities` + `customer_people` IDs; sets `display_name = 'Anonymized person'`, nulls email/phone/description/profile fields, sets `customer_entities.anonymized_at = now()`; hard-deletes addresses, comments, activities, interactions, tags, labels, company links/roles, entity roles, todo links, email shares; sole-person deals scrubbed in place; shared deals untouched (`other_party`). | Deletes `customer_person_company_roles` and `customer_entity_roles` first; deletes sole-person deals with no retained dependant references (or reports blocker under `strict`); calls `customers.people.delete` (`{ skipLog: true }`). Custom field values for all touched refs are hard-deleted centrally in Step 5 (`entitiesPrivacyService.deleteValues`). | Shared deals → `other_party` blocker (`canFallbackAnonymize: true`). When a dependant (e.g. `sales`) retains rows for this specific `customers:person`, orchestrator refuses under `strict` or escalates this person's root to `anonymize` under `fallback_anonymize`. |
| `customer_accounts.users` (`customerAccountsPrivacyHandler`) | Calls `customerSessionService.revokeAllUserSessions` and sets `is_active = false`. | New `customerUserService.anonymize(userId, scope)`: sets `email = 'erased+<id>@erased.invalid'`, `email_hash`, nulls `password_hash`, `person_entity_id`, sets `display_name = 'Anonymized user'`, `is_active = false`, `deleted_at`, `sessions_revoked_at`, `anonymized_at = now()`, resets lockout counters; deletes sessions, verifications, resets, invitations, roles, ACLs. Keeps `customer_entity_id` (company account). | New `customerUserService.hardDelete(userId, scope)`: physically deletes sessions, verifications, resets, invitations, roles, ACLs, and `customer_users` row. Orchestrator escalates this portal user to `anonymize` (under `fallback_anonymize`) or refuses (under `strict`) if any dependant (e.g. `sales`, `warranty_claims`, `cart`) returned `retained` rows for this `customer_accounts:user` — `customer_accounts` never queries peer tables directly. | Preserves strict module decoupling. |
| `data_exit.requests` (`dataExitPrivacyHandler`) | N/A | Finds prior `data_exit_runs` (`kind = 'subject'`) whose `subject_keys` contain the subject; scrubs `subject_request.identifiers` and immediately deletes downloadable ZIP parts (`data_exit_parts` + storage objects). Preserves PII-free erasure certificates. | Identical: purges prior `kind = 'subject'` export ZIPs and scrubs stored identifiers; never deletes erasure certificates. | Closes the 7-day export ZIP cache leak for subject exports. |
| `entities.custom_field_values` & `attachments.files` | Central Step 5 only | **Skipped in Step 3 loop; executed once centrally in Step 5** over the complete union of `allTouchedRefs` (`entitiesPrivacyService.deleteValues`) and `uniqueFilesToDelete` (`attachmentService.deleteByIds`). | Identical: unambiguous execution AFTER Steps 3–4 complete, eliminating alphabetical `classId` ordering bugs and duplicate calls. | `custom_entities_storage` remains a stated limit; invoice PDFs on `legal_retention` records are omitted from `filesToDelete` by the owning handler. |

*(Remaining ~28 OSS and Enterprise modules — including `staff.members` as a 4th root once `staff/privacy.ts` lands — follow `.ai/specs/GDPR/2026-11-16-privacy-coverage.md` and `.ai/specs/enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md` in follow-up rollout PRs.)*

### Cross-Module Coupling & Decoupling Table

| Touchpoint | Mechanism | Glue Owner | Absent-Peer Behavior |
|---|---|---|---|
| `data_exit` → any module's `PrivacyHandler` | Generated `Module.privacy` registry + DI `tryResolve(container, dataClass.handler)` | `data_exit` | Disabled module absent from registry; module with entities and no `privacy.ts` listed under `notCovered`; handler omitting `eraseSubject` blocks (`handler_unsupported`) only when matching `subjectKind` has `> 0` rows (or uncountable), else skipped under `notCovered` |
| `data_exit` → `entities` (`deleteValues`) | Soft-optional DI `tryResolve(container, 'entitiesPrivacyService')` | `data_exit` | Reported `not_configured` if `entities` disabled; otherwise hard-deletes all `custom_field_values` for `allTouchedRefs` in Step 5 |
| `data_exit` → `audit_logs` (`stripForResources`) | Soft-optional DI `tryResolve(container, 'actionLogService')` | `data_exit` | Reported `not_configured` if `audit_logs` disabled |
| `data_exit` → `attachments` (`deleteByIds`) | Soft-optional DI `tryResolve(container, 'attachmentService')` | `data_exit` | Reported `not_configured` if `filesToDelete` empty; `pending` (`incomplete`) if non-empty and unavailable |
| `data_exit` → `query_index` / `search` | Soft-optional DI `tryResolve` (`searchService`, `searchIndexer`) + `@open-mercato/core/modules/query_index/lib/indexer` (`markDeleted`, `upsertIndexRow`) | `data_exit` | Reported `not_configured` if `@open-mercato/search` absent; strategy error marks ref `pending` (`incomplete`) |
| `data_exit` → `cache` (`invalidateCrudCache`) | DI `tryResolve(container, 'cache')` via shared `invalidateCrudCache` | `data_exit` | No-op when `ENABLE_CRUD_API_CACHE` is off |
| `data_exit` → `backups` (future erasure manifest) | Soft-optional DI `tryResolve(container, 'erasureManifestService')` | `data_exit` | Currently absent in `backups`; skipped cleanly; Erasure Certificate serves as external register |
| `data_exit` → downstream listeners (Art. 19 webhooks/workflows) | Persistent event `data_exit.subject_erasure.completed` via `createModuleEvents` | Downstream subscribers | Persistent delivery; strictly PII-free payload (`runId`, `mode`, `subjects: [{ kind, id }]`) |

### Step 5 Central Side-Effect Pipeline & Cache Invalidation

All five effects are idempotent and tracked individually in `checkpoint.sideEffects` so `POST /runs/[id]/retry-effects` retries only `pending` entries:

1. **Custom field values:** `entitiesPrivacyService.deleteValues(scope, allTouchedRefs)` (hard-deletes live + soft-deleted `custom_field_values`).
2. **Audit history strip:** `actionLogService.stripForResources(scope, allTouchedRefs)` in chunks of 500 IDs. Rows in `undoing` state are counted as `pending`, retried up to 3 times with backoff, and recorded under `checkpoint.sideEffects.auditLogs.pendingRefIds` if still busy. *(Note: `actor_user_id` on unrelated business records remains a non-identifying UUID reference for Art. 5(2); standard commands never write actor email/name into `context_json`.)*
3. **Attachments & binary files:** `attachmentService.deleteByIds(scope, uniqueFilesToDelete)`. Failures tracked in `checkpoint.sideEffects.attachments.pendingIds`; files shared with untouched records are kept and reported `retained / other_party`.
4. **Query index & search / vector purge (direct calls, never fire-and-forget events):**
   - For every ref in `allTouchedRefs`: call `markDeleted(em, { entityType, recordId, organizationId: ref.organizationId ?? scope.organizationId ?? null, tenantId })` — and when a tenant-wide run receives a legacy ref with `organizationId === undefined`, run across each active organization ID of the tenant plus `null` — then call `searchService.delete(entityType, recordId, tenantId)`.
   - **ONLY for refs in `anonymizedRefs`** (never for `deletedRefs`): rebuild via `upsertIndexRow` and `searchIndexer.indexRecordById` so anonymized placeholder text replaces old PII.
   - Any failing ref is recorded under `checkpoint.sideEffects.search.pendingRefs` (`incomplete`).
5. **CRUD cache:** Call `invalidateCrudCache(container, ref.entityType, { id: ref.recordId, tenantId, organizationId: ref.organizationId ?? scope.organizationId ?? null }, tenantId, 'data_exit.erasure')` for every ref in `allTouchedRefs` (invalidating `tenant:<tenantId>` and `org:<orgId>` tags).

### Frontend Architecture Contract

- **Server / Client boundary:**
  - `packages/enterprise/src/modules/data_exit/backend/config/data-exit/subject/page.tsx`: existing `"use client"` workspace extended with action-mode tabs, preview table, and confirmation dialog trigger — zero new server-to-client PII blobs.
  - `packages/enterprise/src/modules/data_exit/backend/config/data-exit/[id]/page.tsx`: existing run detail page extended with Erasure Certificate view, Approve/Reject bar (`pending_approval`), and Retry Side Effects button (`incomplete`).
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
   - `erasure_report` (`jsonb`, nullable): **strictly PII-free** immutable Erasure Certificate payload: `{ schemaVersion: 1, runId, mode, policy, via: 'ui' | 'api' | 'cli', reasonCode, ticketRef, tenantId, organizationId, requestedByUserId, approvedByUserId, startedAt, finishedAt, subjects: Array<{ kind, id }>, identifierKinds: string[], classes: [...], sideEffects: { customFields, auditLogs, attachments, search, cache }, notCovered, knownLimits, backupRestoreNotice, certificateSha256 }`. Contains **zero** names, emails, phones, or `maskedLabel`s — justified N/A for `data_exit/encryption.ts`. `subject_request` remains encrypted in `data_exit/encryption.ts` and has its `identifiers` and `maskedLabel`s scrubbed on every terminal state (`completed`, `refused`, `cancelled`, `expired`) and after 30 days on abandoned `incomplete` runs.
   - `checkpoint` (`jsonb`, existing): extended with `sideEffects?: { customFields, auditLogs, attachments, search, cache }`.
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
    entity_2["data_exit_run_items (per-class erasure outcome)"]:::existingEntity
    entity_3["data_exit_parts (prior subject export ZIPs purged)"]:::existingEntity
    entity_4["users (+anonymized_at)"]:::newEntity
    entity_5["customer_entities (+anonymized_at)"]:::newEntity
    entity_6["customer_users (+anonymized_at)"]:::newEntity
    entity_7["action_logs (+stripped_at prereq)"]:::newEntity
    entity_8["custom_field_values (Step 5 hard-deleted)"]:::existingEntity
    entity_9["attachments (Step 5 deleteByIds)"]:::existingEntity

    entity_1 -->|1-n| entity_2
    entity_1 -->|1-n| entity_3
    entity_1 -.->|subject_keys UUID ref| entity_4
    entity_1 -.->|subject_keys UUID ref| entity_5
    entity_1 -.->|subject_keys UUID ref| entity_6
    entity_1 -.->|Step 5 stripForResources| entity_7
    entity_1 -.->|Step 5 deleteValues| entity_8
    entity_1 -.->|Step 5 deleteByIds| entity_9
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
| `POST /api/data-exit/subjects/erasure/preview` | `subject_anonymize` (if `mode='anonymize'`) or `subject_delete` (if `mode='hard_delete'`) | `{ organizationId?: uuid, mode: 'anonymize' \| 'hard_delete', hardDeletePolicy?: 'strict' \| 'fallback_anonymize', subjects: Array<{ kind, id }> (1–20), identifiers?: Array<{ kind, value }> (max 10) }` | `200 { previewId, planHash, expiresAt (15m), mode, hardDeletePolicy, canApply, classes: [{ classId, moduleId, supportedModes, deleted, anonymized, retained, blockers, tableBreakdown, status }], sideEffectsPlan: { estimatedTouchedRefs, filesToDelete, searchIndexesConfigured, auditLogsConfigured }, totals: { deleted, anonymized, retained, blockers, filesToDelete }, notCovered, confirmationPhrase }` |
| `POST /api/data-exit/subjects/erasure` | Matching mode feature + org/tenant scope | `{ organizationId?: uuid, mode, hardDeletePolicy?, subjects, identifiers?, planHash, confirmationText, reasonCode?: 'dsr_art17_request' \| 'retention_review' \| 'account_closure' \| 'duplicate_cleanup' \| 'other', ticketRef?: string }` | `202 { runId, status: 'queued' \| 'pending_approval', approvalExpiresAt?, progressJobId? }`; `409 data_exit.erasure.plan_stale` (expired/mismatched `planHash`) or `409 data_exit.erasure.already_in_progress` (overlap on `subject_keys`); `422 data_exit.erasure.blocked` with `blockers[]` or bad confirmation text |
| `POST /api/data-exit/runs/[id]/approve` | `data_exit.subject_erasure_approve` **AND** matching mode feature (`subject_anonymize` or `subject_delete`) **AND** caller covers the run's `organizationId` (or all orgs for tenant-wide) | `{ freshPlanHash: string, confirmationText: string }` (approver previews fresh impact first) | `202 { runId, status: 'queued', progressJobId }`; `403 data_exit.erasure.self_approval_forbidden` if actor equals `requestedByUserId`; `403` if approver lacks mode feature or org scope; `410` if `approvalExpiresAt` passed |
| `POST /api/data-exit/runs/[id]/reject` | `data_exit.subject_erasure_approve` + matching org scope | `{ reasonCode?: 'other' \| 'wrong_subject' \| 'legal_hold' }` | `200 { runId, status: 'cancelled' }` (scrubs `subject_request.identifiers` immediately) |
| `POST /api/data-exit/runs/[id]/retry-effects` | Matching mode feature + org scope | `{}` | `202 { runId, status: 'queued', progressJobId }` (retries only unfinished classes and `pending` Step 5 side effects) |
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

# Retry pending central side effects on an incomplete run
mercato data_exit subject-erase --tenant <id> --retry <runId> [--out certificate.json]
```

- **Batch semantics (`--subjects-file`):** Runs sequentially one subject per `DataExitRun` (no `identifiers`, so address matching can never widen the batch). A refused or `incomplete` subject is recorded in `batch-report.json` and skipped — remaining subjects continue.
- **Exit codes:** `0` all planned or completed, `1` invalid input or single-subject run refused (nothing changed), `2` single-subject run `incomplete` OR batch had any refused/incomplete subject.

### Events & DSR Action-Log IDs (Consistent `data_exit.subject_erasure.*` Namespace)

| Type | ID | Delivery / Storage | Payload / Context (strictly PII-free) |
|---|---|---|---|
| Persistent Event | `data_exit.subject_erasure.requested` | `persistent: true` | `{ runId, tenantId, organizationId, mode, policy, subjectCount, requiresApproval }` |
| Persistent Event | `data_exit.subject_erasure.completed` | `persistent: true` | `{ runId, tenantId, organizationId, mode, policy, subjects: Array<{ kind, id }>, deleted, anonymized, retained, certificateSha256 }` |
| Persistent Event | `data_exit.subject_erasure.incomplete` | `persistent: true` | `{ runId, tenantId, organizationId, mode, failedClasses: string[], pendingSideEffects: string[] }` |
| Action-Log DSR Entry | `data_exit.subject_erasure.{preview,requested,approved,rejected,started,completed,incomplete,refused}` | `actionLogService.log` (exempt from `audit_logs` age pruning alongside `privacy.*`) | `{ mode, policy, via, identifierKinds, subjectCount, deleted, anonymized, retained, blockerCount, certificateSha256? }` — never raw identifiers or `maskedLabel`s |

### OSS Service Seams (Additive)

| Service / Method | Owning Module | Contract |
|---|---|---|
| `entitiesPrivacyService.deleteValues(scope, refs)` | `entities` | Hard-deletes `custom_field_values` (live + soft-deleted) for `refs` in `scope`; returns `{ deleted: number }`. |
| `attachmentService.deleteByIds(scope, ids)` | `attachments` | Tenant-scoped hard delete of `attachments` rows, `attachment_document_extractions`, `attachment_document_sections`, and stored blob objects; skips IDs shared with untouched records and returns `{ deletedIds, retainedIds, failed: Array<{ id, reason }> }`. |
| `customerUserService.anonymize(userId, scope)` & `customerUserService.hardDelete(userId, scope)` | `customer_accounts` | `anonymize` scrubs PII in place (`anonymized_at` set) and deletes tokens/sessions/roles/ACLs; `hardDelete` physically deletes all child rows + `customer_users` row. |
| `authUserService.anonymize(userId, scope)` | `auth` | Scrubs staff user PII in place (`anonymized_at` set, `isConfirmed = false`), revokes sessions/roles/ACLs/sidebar prefs, scrubs `user_consents` IP/source with recomputed hash; enforces `enforceProtectedRoleFloor`. |
| `actionLogService.stripForResources(scope, refs)` | `audit_logs` | Prerequisite from `2026-11-16-audit-snapshot-redaction.md`: nulls snapshots/payloads/context/undoToken and sets `stripped_at`; returns `{ stripped, pending }`. |

## 📝 UI/UX

Extends **Settings → Data & compliance → GDPR subject requests** (`/backend/config/data-exit/subject`, keeping URL intact for BC) and `/backend/config/data-exit/[id]`:

1. **Action mode segmented bar** (feature-gated per tab — tabs without ACL permission are hidden):
   - **Export (Art. 15 / 20)** (`data_exit.subject_export`) — existing PR #11885 flow unchanged.
   - **Anonymize (Art. 17)** (`data_exit.subject_anonymize`) — irreversible in-place PII scrubbing.
   - **Permanent Delete (Art. 17)** (`data_exit.subject_delete`) — remove all rows, files, and search entries once and for all, with policy toggle: **Strict (fail-closed, default)** vs **Fallback to anonymize for retained records**.
2. **Unified Resolve → Two-Stage Preview flow:** Operator enters identifier(s), selects matched people (masked labels shown ephemerally during review; unexpected staff matches unchecked by default), chooses `reasonCode` + optional `ticketRef`, and clicks **Preview impact** to render:
   - Summary KPI strip (`Rows to Hard Delete`, `Rows to Anonymize`, `Legally Retained`, `Files to Purge`, `Blockers`).
   - `<Alert status="warning" style="light">` explaining irreversibility; `<Alert status="error" style="light">` with one-click "Switch to Anonymize" / "Use Fallback Policy" actions when `strict` hard delete finds blockers.
   - Per-module `<DataTable>` (stable `entityId="data_exit:subject_erasure_preview"`) showing Class, Module, Tables, Action `<StatusBadge>`, Records, Files, and Reason/Retention date.
   - Step 5 central side-effects strip (`Custom fields`, `Audit history strip`, `Attachments & blobs`, `Search & vector purge`, `Prior subject export ZIPs`, `Erasure Certificate`) and `notCovered` module disclosure.
3. **Typed Confirmation Dialog** (`useConfirmDialog()`, `useGuardedMutation().runMutation`, `apiCallOrThrow` — never raw `fetch`):
   - Shows ephemeral masked labels, mode, policy, `planHash` fingerprint, and required typed phrase (`ANONYMIZE N SUBJECT(S)` / `PERMANENTLY DELETE N SUBJECT(S)`).
   - Confirm button uses `<Button variant="destructive-solid">` (enabled only on exact match); supports `Cmd/Ctrl+Enter` to submit and `Escape` to cancel; every icon-only button carries `aria-label`.
   - Uses semantic DS tokens (`text-status-error-text`, `bg-status-warning-bg`, `border-status-error-border`, `text-destructive`, `bg-destructive`), Tailwind text/spacing scales, `lucide-react` icons in page body, `useT()` i18n keys, `<LoadingMessage>`/`<Spinner>`, and `<EmptyState>`.
4. **Run Detail & Erasure Certificate (`/backend/config/data-exit/[id]`):**
   - Live progress via existing `useOperationProgress` + top-bar `ProgressJob`.
   - When `pending_approval`: shows `<Alert status="information">` with approval deadline, fresh impact preview button, and **Approve & execute** / **Reject** buttons (disabled for requester or insufficient scope/ACL).
   - When `completed` or `incomplete`: displays the **Erasure Certificate** card (SHA-256 checksum, UUID-only subjects, per-class outcomes, Step 5 verification badges, `notCovered` list, backup-restore notice), **Download Certificate (JSON)** button, and **Retry pending side effects** button when `incomplete`.

### Proposed UI Mockups (Proposals Only — Not Yet Accepted)

| Screen | Role | Proposal Image |
|---|---|---|
| GDPR subject requests — Permanent Delete dry-run preview with blockers & side effects | proposed | ![preview](../assets/data-exit-gdpr-subject-erasure/mockup-01-subject-erasure-preview.png) |
| Typed confirmation modal & completed PII-free Erasure Certificate detail view | proposed | ![confirm-certificate](../assets/data-exit-gdpr-subject-erasure/mockup-02-erasure-confirm-and-certificate.png) |

*(No current-app screenshots were captured during this autonomous spec run because no live app server was running in this worktree; mockups match the shipped `data_exit` layout from PR #11885 and `.ai/ds-rules.md`.)*

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behavior |
|---|---|
| **TOCTOU drift** (new order/payment created between preview/approval and worker execution) | Worker re-runs two-stage `dryRun: true` pre-flight before locking accounts or writing; if new blockers appear (`open_case`, `legal_retention`, `protected_role_floor`, `handler_unsupported`), run transitions to `refused` with zero writes and scrubs `subject_request.identifiers`. |
| **Two-person approval takes hours** | Submit `planHash` TTL (15m) applies only to initial submission; `pending_approval` holds a 72-hour `approvalExpiresAt`. Approver refreshes dry-run preview to obtain `freshPlanHash` before approving; worker checks semantic blockers rather than the 15-min timestamp. Overdue runs transition to `expired` with `identifiers` scrubbed. |
| **Mid-run dependant handler failure / worker crash** | Failing class item marked `failed`; remaining dependants and ALL root handlers are skipped so FK links stay intact for retry; Step 2 account lock remains in place (fail-safe); Step 5 central side effects STILL run for already-touched records; run ends `incomplete`; re-running or calling `retry-effects` converges idempotently. |
| **Meilisearch or vector store unreachable** | Direct `searchService.delete` throws; failed refs recorded in `checkpoint.sideEffects.search.pendingRefs`; run ends `incomplete` (CLI exit 2); `retry-effects` clears pending refs once search recovers (or run `mercato search reindex --tenant <id> --purgeFirst`). |
| **Concurrent undo on `action_logs` row** | `stripForResources` skips rows in `undoing` state (`pending > 0`); worker retries up to 3 times with backoff, then records remaining refs as `pending` (`incomplete`) for `retry-effects`. |
| **Attachment shared between erased and untouched record** | `attachmentService.deleteByIds` verifies ownership/reference count in scope; shared attachments are NOT deleted and are reported `retained` (`other_party`). |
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
| **Erasure resurrects PII via `action_logs` undo snapshots** | High | `audit_logs`, command bus | Every handler write invokes owner commands with `{ skipLog: true }`; Step 5 `actionLogService.stripForResources` strips pre-existing snapshots (`stripped_at` set); E2E test asserts zero subject PII in `action_logs`. | Third-party modules bypassing `{ skipLog: true }` must follow documented contract; caught by residue scan. |
| **Erasure run row or old export ZIP retains PII** | High | `data_exit` | `subject_request` encrypted at rest and scrubbed on ALL terminal states (`completed`, `refused`, `cancelled`, `expired`) + 30-day `incomplete` cleanup; unencrypted `erasure_report` stores UUIDs only (no `maskedLabel`); `reasonCode`/`ticketRef` forbid free-text PII; prior `subject` ZIPs purged immediately. | Prior `scope` tenant ZIPs remain bounded by 7-day archive expiry (disclosed in certificate). |
| **Stale PII left in Meilisearch / pgvector** | Medium | `search`, `query_index` | Direct synchronous calls (`markDeleted`, `searchService.delete`) instead of fire-and-forget events; `deletedRefs` never rebuilt; failures mark run `incomplete` with `pending` refs and `retry-effects` recovery. | Brief Meilisearch async task drain window. |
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
| Q2 | Reuse `privacy.ts` + `PrivacyHandler.eraseSubject` (extended additively with `mode`, `fallbackToAnonymize`, `blockers`, `tableBreakdown`, `deletedRefs`, `anonymizedRefs`, and optional `lockSubject`) or add parallel `planErasure` / `purgeSubject` methods? | Extend `PrivacyHandler` and `PrivacyEraseResult` additively; keep `dryRun: true` as the planner and `prefer` as a deprecated bridge. | Eliminates plan-vs-apply drift across ~35 module handlers and preserves 100% additive compatibility with PR #11885. | reversible |
| Q3 | How should `hard_delete` handle `legal_retention` or `other_party` / FK blockers? | Default `hardDeletePolicy: 'strict'` (fail-closed refusal with detailed blockers), plus explicit opt-in `'fallback_anonymize'` (per-subject selective root escalation). No UI "override legal retention" switch in v1. | Protects VAT/tax statutory obligations (Art. 17(3)(b)) and referential integrity by default while supporting single-pass mixed erasure when explicitly chosen. | ⚠ NEEDS HUMAN CONFIRMATION |
| Q4 | Bundle Anonymize + Permanent Hard Delete in one spec or split into two specs? | Keep both in one spec as two modes of one erasure engine; keep scheduled retention and tenant purge out of scope. | Both share ~95% of the contract, central side-effect pipeline, worker, confirmation, and certificate machinery; `fallback_anonymize` directly depends on `anonymize`. | reversible |
| Q5 | Typed confirmation only, or mandatory two-person approval? | Mandatory `planHash` + typed confirmation in Phases 1–3; optional tenant-configurable two-person approval (`default: false`, 72h TTL) in Phase 4. | Prevents deadlocking single-admin tenants while supporting regulated four-eyes governance via opt-in setting. | reversible |
| Q6 | How to handle unshipped OSS prerequisites (`audit_logs.stripForResources`, `entitiesPrivacyService.deleteValues`, `attachmentService.deleteByIds`, `anonymized_at` columns)? | Require `audit_logs` spec (`2026-11-16-audit-snapshot-redaction.md`) as a hard prerequisite before Phase 3 merges; ship the additive `entities`, `attachments`, and root `anonymized_at` seams in Phases 1–2. | Keeps the implementation plan self-contained and executable without blocking on an unbuilt `privacy` module. | reversible |

## 📋 Phasing

1. **Phase 1 — Additive OSS Contract & Core Seams (`shared`, `entities`, `attachments`, `audit_logs` prerequisite):** Extend `@open-mercato/shared/modules/privacy`, add `entitiesPrivacyService.deleteValues`, `attachmentService.deleteByIds`, verify `audit_logs` `stripForResources` + `stripped_at` landed.
2. **Phase 2 — Root Handlers (`auth`, `customers`, `customer_accounts`) & `data_exit` Self-Erasure Handler:** Add `anonymized_at` migrations, `authUserService.anonymize`, `customerUserService.anonymize` / `hardDelete`, `customers` role-cleanup fix + delete/anonymize paths, and `lockSubject` + `eraseSubject` on the shipped handlers.
3. **Phase 3 — Enterprise `data_exit` Erasure Runner, Central Side Effects, API & CLI:** Additive `data_exit_runs` migration, two-stage preview (`planHash`) + execute + retry-effects + certificate APIs, `subjectErasureExecutor.ts`, Step 5 central side-effect pipeline, archive-expiry preservation, CLI `subject-erase` (incl. `--subjects-file`), and integration tests.
4. **Phase 4 — UI Workspace, Confirmation Dialog, Certificate View & Optional Two-Person Approval:** Extend `/backend/config/data-exit/subject` and `/backend/config/data-exit/[id]`, add approval/reject endpoints + 72h TTL + tenant setting, i18n (`en`, `de`, `es`, `pl`, `ko`), Playwright UI tests, and Delta archive.

*(**Follow-up Module Coverage — tracked outside this spec's acceptance boundary:** Implementing `eraseSubject` across the remaining ~28 OSS and Enterprise modules including `staff.members` follows `.ai/specs/GDPR/2026-11-16-privacy-coverage.md` and `.ai/specs/enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md` in package-grouped PRs, culminating in the all-modules `TENANT_DATA_ENCRYPTION=no` residue scan closure gate.)*

## 📋 Implementation Plan

### Phase 1 — Additive OSS Contract & Core Seams
1. **Contract types & helpers (`packages/shared/src/modules/privacy.ts`):** Add `PrivacyEraseMode`, `PrivacyHardDeletePolicy`, `PrivacyEraseBlocker`, `PrivacyEraseTableBreakdown`, `PrivacyEraseOptions`, optional fields on `PrivacyHandler` (`lockSubject?`), `PrivacyEraseResult` (`deletedRefs?`, `anonymizedRefs?`, `blockers?`, `tableBreakdown?`, per-subject `subject?`), and `PrivacyDataClass` (`supportedEraseModes?`), zod schemas, and `resolveEffectiveEraseMode`. Verify with unit tests.
2. **Custom field hard-delete seam (`packages/core/src/modules/entities/lib/privacy.ts`):** Implement `entitiesPrivacyService.deleteValues(scope, refs)` (hard-deletes live + soft-deleted `custom_field_values` scoped by `tenant_id` + org). Verify with unit + PG integration tests confirming soft-deleted values are physically removed and other tenants are untouched.
3. **Attachment hard-delete seam (`packages/core/src/modules/attachments/lib/attachment-service.ts`):** Implement `deleteByIds(scope, ids)` deleting DB rows, extractions, sections, and storage objects while skipping shared attachments (`other_party`). Verify with unit tests (idempotent missing IDs, cross-tenant refused, shared file retained).
4. **Prerequisite gate — Audit history strip (`packages/core/src/modules/audit_logs/`):** Ensure `.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md` Phases 2–3 (`action_logs.stripped_at` + `actionLogService.stripForResources`) are merged on `main` (and exempt `data_exit.subject_erasure.*` + `data_exit.subject.*` DSR entries from age-pruning alongside `privacy.*`).

### Phase 2 — Root Handlers & `data_exit` Self-Erasure
1. **`auth` root (`packages/core/src/modules/auth/`):** Add `users.anonymized_at` migration + snapshot, `authUserService.anonymize(userId, scope)`, login/reset guard rejecting `anonymized_at IS NOT NULL`, `authPrivacyHandler.lockSubject`, and `authPrivacyHandler.eraseSubject` (both `anonymize` and `hard_delete`, respecting `enforceProtectedRoleFloor` and `user_consents` Art. 7(1) scrub). Unit + PG tests (`TC-DXERASURE-AUTH-001`).
2. **`customers` root (`packages/core/src/modules/customers/`):** Add `customer_entities.anonymized_at` migration + snapshot, delete `customer_person_company_roles` / `customer_entity_roles` before `customers.people.delete` (`{ skipLog: true }`), and implement `customersPrivacyHandler.eraseSubject` (`anonymize` in place vs `hard_delete`, sole-person vs shared deal rules, returning explicit `deletedRefs` / `anonymizedRefs` with `organizationId`). Unit + PG tests (`TC-DXERASURE-CUST-001`).
3. **`customer_accounts` root (`packages/core/src/modules/customer_accounts/`):** Add `customer_users.anonymized_at` migration + snapshot, `customerUserService.anonymize` + `customerUserService.hardDelete`, `customerAccountsPrivacyHandler.lockSubject`, and `customerAccountsPrivacyHandler.eraseSubject`. Unit + PG tests (`TC-DXERASURE-CACC-001`).
4. **`data_exit` self-erasure (`packages/enterprise/src/modules/data_exit/lib/privacy.ts`):** Implement `dataExitPrivacyHandler.eraseSubject` to match prior `kind = 'subject'` runs via `subject_keys`, scrub `subject_request.identifiers`, and delete downloadable ZIP parts while preserving erasure certificates. Unit tests.

### Phase 3 — Enterprise Erasure Runner, Central Side Effects, API & CLI
1. **Characterize archive expiry & decoupling:** Add characterization test in `packages/enterprise/src/modules/data_exit/__tests__/sweeps.test.ts` pinning current expiry behavior for `scope`/`subject` runs, commit green, then extend sweeper to preserve completed erasure certificates (`retentionExpiresAt = null`), expire overdue `pending_approval` runs (> 72h) with identifier scrubbing, and scrub abandoned `incomplete` identifiers (> 30d). Verify `packages/core/src/__tests__/module-decoupling.test.ts` stays green.
2. **Schema, ACL & Events (`packages/enterprise/src/modules/data_exit/`):** Add additive `data_exit_runs` migration + snapshot (`erasure_policy`, `reason_code`, `ticket_ref`, `subject_keys`, `plan_hash`, `approval_expires_at`, `approved_by_user_id`, `approved_at`, `rejected_by_user_id`, `rejected_at`, `erasure_report`, partial indexes), add the 3 ACL features in `acl.ts` + `setup.ts`, and declare the 3 persistent `data_exit.subject_erasure.*` events in `events.ts`. Run `yarn generate`.
3. **Two-stage preview & `planHash` service (`lib/subjectErasurePlanner.ts`):** Run dependant dry-runs first (per `(classId, subject)`), compute per-subject escalation under `fallback_anonymize`, then run root dry-runs; enforce phased-safe `handler_unsupported` check (`count > 0` or uncountable); compute deterministic 15-min `planHash`; write `data_exit.subject_erasure.preview` DSR log entry. Unit tests.
4. **Step 5 central side-effect runner (`lib/subjectErasureEffects.ts`):** Implement idempotent custom-field hard delete, audit strip, attachment delete, direct query-index/search/vector delete (+ conditional rebuild ONLY for `anonymizedRefs`, respecting per-ref `organizationId`), and CRUD cache invalidation, persisting per-effect `pending` state in `checkpoint.sideEffects`. Unit tests with failing doubles.
5. **Erasure executor & worker branch (`lib/subjectErasureExecutor.ts`, `lib/runWorker.ts`):** Step 1 two-stage semantic pre-flight → Step 2 `lockSubject` → Step 3 dependants in `classId` order (skipping central-only `entities`/`attachments`) → Step 4 roots last with per-subject escalation → Step 5 central side effects → Step 6 scrub `subject_request.identifiers` + write strictly PII-free `erasure-certificate.json` (UUIDs only) + SHA-256 + emit persistent event. Unit tests.
6. **HTTP routes & CLI:** Implement `POST /subjects/erasure/preview`, `POST /subjects/erasure` (checking `subject_keys` overlap across `pending_approval`/`queued`/`running`), `POST /runs/[id]/retry-effects`, `GET /runs/[id]/certificate`, `?kind=` filter on `GET /runs` (with zod, `openApi`, `runMutationGuards`), and `mercato data_exit subject-erase` CLI (including `--subjects-file` continue-on-error batching).
7. **API & Worker Integration Tests (`packages/enterprise/src/modules/data_exit/__integration__/`):** Self-contained fixtures, full teardown in `finally`:
   - `TC-DXERASURE-001`: Clean-slate `hard_delete` (`strict`) removes CRM person + custom fields + attachments + search entries + audit snapshots, emits PII-free certificate (asserts zero PII & zero `maskedLabel` in certificate and scrubbed `subject_request`).
   - `TC-DXERASURE-002`: `hard_delete` (`strict`) refuses person with linked deal/retained record (422, zero writes, scrubbed identifiers); multi-subject `hard_delete` (`fallback_anonymize`) hard-deletes clean subject while escalating only the blocked subject's root.
   - `TC-DXERASURE-003`: `anonymize` scrubs CRM person + portal user + staff user in place (`anonymized_at` set, login refused, sessions gone, search re-indexed without old PII).
   - `TC-DXERASURE-004`: Last protected-role admin refused (`protected_role_floor`, zero writes, sessions intact).
   - `TC-DXERASURE-005`: Prior `kind = 'subject'` export ZIP is purged when the same subject is later erased; erasure certificate survives export-expiry sweep.
   - `TC-DXERASURE-006`: Failed search strategy marks run `incomplete` with pending refs; `POST /runs/[id]/retry-effects` completes it idempotently.
   - `TC-DXERASURE-007`: ACL enforcement (403 for `subject_export`-only caller attempting anonymize/delete; 403 for `subject_anonymize`-only caller attempting `hard_delete`; cross-tenant ID finds/mutates nothing; concurrent overlap returns 409).
   - `TC-DXERASURE-008`: TOCTOU check refuses execution when a blocking record is created between preview and execute (zero writes, `refused` status, identifiers scrubbed).

### Phase 4 — UI Workspace, Certificate View, Two-Person Approval & Archive
1. **Two-person approval API & setting:** Add `data_exit.requireTwoPersonErasureApproval` setting (`module_configs`), `POST /runs/[id]/approve` (enforcing distinct actor + mode ACL + matching org/tenant scope + fresh `planHash` + 72h TTL), and `POST /runs/[id]/reject` (scrubbing identifiers immediately). Unit + integration tests.
2. **UI extension & components:** Extend `/backend/config/data-exit/subject` with action mode tabs, `SubjectErasurePreviewPanel`, `SubjectErasureConfirmDialog` (`useGuardedMutation`, `Cmd/Ctrl+Enter`, `Escape`, semantic DS tokens), and extend `/backend/config/data-exit/[id]` with `ErasureCertificateView`, Approve/Reject controls, and Retry Side Effects button. Update `i18n/{en,de,es,pl,ko}.json` (`yarn i18n:check-sync`, `yarn i18n:check-usage`).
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
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | All cross-module calls go through `PrivacyHandler` DI keys, `entitiesPrivacyService`, `attachmentService`, `actionLogService`, and `searchService`. |
| root `AGENTS.md` | Filter every scoped query by `tenant_id` and `organization_id` | Compliant | `PrivacyScope` enforced on every handler, preview, execution, and approval route; tenant-wide requires all-org access. |
| root `AGENTS.md` | Encryption maps for sensitive/PII fields (`findWithDecryption`, no hand-rolled crypto) | Compliant | `subject_request` stays in `data_exit/encryption.ts` and is scrubbed on every terminal state; unencrypted `erasure_report` holds UUIDs only (zero PII, zero `maskedLabel`, justified N/A). |
| root `AGENTS.md` | Optimistic locking on editable entities | N/A | Erasure runs and certificates are append-only/state-machine records with no edit form; TOCTOU protection uses `planHash` + pre-flight re-verification. |
| `.ai/specs/AGENTS.md` | Enterprise-only scope lives under `.ai/specs/enterprise/` | Compliant | Placed at `.ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md`. |
| `BACKWARD_COMPATIBILITY.md` | All contract changes additive or follow deprecation protocol | Compliant | All new `privacy.ts` fields/types, DB columns, routes, ACL features, and events are strictly additive; `prefer` kept as bridge to `mode`. |
| `packages/core/AGENTS.md` | Custom write routes run `runMutationGuards`, export `metadata` + `openApi`, validate with `zod` | Compliant | Specified for all erasure write routes; raw identifiers stripped from guard payloads. |
| `packages/core/AGENTS.md` | Commands & undoability | Compliant (justified exception) | Erasure is intentionally irreversible per GDPR Art. 17; delegated commands pass `{ skipLog: true }` to prevent PII resurrection; accountability kept via PII-free DSR logs + Erasure Certificate. |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | Semantic status tokens, `DataTable` with stable `entityId`, `apiCall`/`useGuardedMutation`, `useConfirmDialog`, `Cmd/Ctrl+Enter` + `Escape`, `aria-label`, `lucide-react`, i18n `useT()` | Compliant | Explicitly specified in UI/UX section and verified in mockups. |
| `packages/cache/AGENTS.md` | DI-resolved cache, tenant-scoped tags, invalidation per write path | Compliant | Central `invalidateCrudCache` runs in Step 5 for every `touched` ref. |
| `packages/events/AGENTS.md` | Singular `module.entity.action` naming via `createModuleEvents` | Compliant | `data_exit.subject_erasure.{requested,completed,incomplete}` (`persistent: true`, PII-free). |
| `.ai/qa/AGENTS.md` | Self-contained integration tests for all API & UI paths | Compliant | `TC-DXERASURE-001` through `TC-DXERASURE-010` + root PG tests defined. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `kind`, `status`, `erasure_policy`, `reason_code`, `ticket_ref`, `subject_keys`, `plan_hash`, `approval_expires_at`, `approved_by_user_id`, `erasure_report`, and `anonymized_at` columns match all routes and responses. |
| API contracts match UI/UX section | Pass | Resolve → Two-stage preview (`planHash`) → Confirm/Execute → Optional Approve (72h TTL) → Certificate/Retry map 1:1 to UI states. |
| Risks cover all write operations | Pass | Covers wrong-subject deletion, statutory retention, audit PII resurrection, old export ZIPs, terminal PII scrubbing, search outage, TOCTOU race, and backup restore. |
| Scope cohesion | Pass | Fresh-context adversarial review returned **KEEP** (single cohesive Art. 17 subject erasure capability; follow-up ~28-module coverage rollout moved outside Phases 1–4 boundary). |

### Verdict
**Conditional — draft pending confirmation of Q1 (unifying subject erasure inside `data_exit`) and Q3 (`strict` vs `fallback_anonymize` legal-retention policy).** Architecturally compliant with all repository rules once confirmed.

## Changelog

### 2026-12-08
- Initial specification authored autonomously (`om-auto-write-spec`) extending PR #11885 (`2026-11-25-data-exit-gdpr-subject-export.md`) with GDPR Subject Anonymization and Permanent Hard Deletion over per-module `privacy.ts` + `PrivacyHandler` drivers.

### Review — 2026-12-08
- **Reviewer**: Fresh-context Scope Cohesion Reviewer subagent + self-audit
- **Scope Cohesion**: **KEEP** — trimmed Phase 5 (~28-module rollout) out of this spec's acceptance boundary into follow-up tracking under `2026-11-16-privacy-coverage*.md`.
- **Security**: Passed after fixes — scrubbed `subject_request.identifiers` on all terminal states (`completed`, `refused`, `cancelled`, `expired`) + 30d `incomplete` expiry; dropped `maskedLabel` from unencrypted `erasure_report`; replaced free-text `reason` with closed `reasonCode` + validated `ticketRef`; enforced mode ACL + org/tenant scope on `/approve`; added non-PII `subject_keys` for overlap detection including `pending_approval`.
- **Architecture & Ordering**: Passed after fixes — separated 15m submit `planHash` TTL from 72h `approvalExpiresAt`; made `handler_unsupported` phased-safe (`count > 0`); added per-subject `subject?` metadata + two-stage preview/execution ordering for selective multi-subject root escalation; added explicit `PrivacyHandler.lockSubject` seam; assigned `entitiesPrivacyService.deleteValues` and `attachmentService.deleteByIds` unambiguously to Step 5; clarified `auth.users` hard-delete vs `user_consents` Art. 7(1) proof, tenant-wide per-ref `organizationId` index deletion, and unified `data_exit.subject_erasure.*` naming.
- **Verdict**: Approved (draft pending Q1 & Q3 maintainer confirmation).
