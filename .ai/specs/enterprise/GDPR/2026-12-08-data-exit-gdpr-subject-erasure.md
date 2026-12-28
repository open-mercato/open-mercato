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
Supersedes: .ai/specs/enterprise/GDPR/2026-11-16-privacy-dsr-engine.md — sections: subject erasure, batch, and related operator contracts

## 📝 TLDR

Enterprise `data_exit` is the caller for subject export, anonymization, and permanent hard deletion. Every module owns its subject data policy through `privacy.ts` and DI drivers, including modules that own derived copies. Begin with CRM anonymization and eligible strict deletion, then deliver coverage across all Open Mercato modules before general availability. The subject-export implementation in #11885 is the dependency for the resolver, registry and operator workspace.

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

- **`.ai/specs/enterprise/GDPR/2026-11-16-privacy-dsr-engine.md` (Overview, Export run, Tenant export, Erasure run, Admin page):** Spec places all DSR flows in a new `packages/enterprise/src/modules/privacy/` module with synchronous `POST /api/privacy/erase`. **Code:** `packages/enterprise/src/modules/privacy/` does not exist; tenant export merged in `packages/enterprise/src/modules/data_exit/` (PR #11515), and GDPR subject export is implemented in `data_exit` (PR #11885) using async `DataExitRun` + configured worker + `ProgressJob`.
- **`.ai/specs/GDPR/2026-11-16-privacy-data-class-contract.md` (The three roots, Custom-field values, Data Models):** Spec assumes `auth`, `customers`, and `customer_accounts` handlers ship `eraseSubject`, `entitiesPrivacyService` exposes `deleteValues`, `customer_entities.anonymized_at` and `customer_users.anonymized_at` exist, and `attachmentService` exposes `deleteByIds`. **Code (PR #11885):** `packages/shared/src/modules/privacy.ts` ships the contract types with `eraseSubject?` optional and additive `identifierKinds` / `countSubject` / `identifiers`; the 6 shipped handlers (`auth`, `customers`, `customer_accounts`, `entities`, `attachments`, `data_exit`) implement `findSubjects`, `countSubject`, and `exportSubject` only; `deleteValues`, `deleteByIds`, and both `anonymized_at` columns are not yet implemented.
- **`.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md` (Sections 4–5):** Spec defines `action_logs.stripped_at` and `actionLogService.stripForResources(scope, refs)`. **Code (`origin/main`):** Neither exists yet in `packages/core/src/modules/audit_logs/`.
- **`.ai/specs/enterprise/GDPR/2026-11-25-data-exit-gdpr-subject-export.md` (Q2):** Defaulted to "`data_exit` runs exports; `privacy` keeps erasure/retention/purge" (flagged `⚠ NEEDS HUMAN CONFIRMATION`). This spec proposes superseding that split for subject erasure so all subject-level DSRs (Art. 15/20 Export + Art. 17 Anonymize & Permanent Hard Delete) share one `data_exit` runner, leaving scheduled retention (`pruneExpired`) and soft-deleted tenant purge (`purge-tenant`) cleanly decoupled.
- **`.ai/specs/enterprise/2026-07-08-gdpr-data-erasure.md`:** Already marked superseded by `2026-11-16-privacy-dsr-engine.md`; `data_erasure` was never created. The merged `backups` module (PR #11884) does not ship `erasureManifestService` yet.

## 📝 Proposed Solution

### Architecture Options Considered

| Option | Description | Pros | Cons | Verdict |
|---|---|---|---|---|
| **Option A: Per-Module `privacy.ts` / `PrivacyHandler` Drivers + Thin Enterprise `data_exit` Runner** | Keep **all** anonymize, hard-delete, and post-erase cleanup logic inside each owning module's `privacy.ts` + `PrivacyHandler` (`erasePhase: 'dependant' \| 'root' \| 'post_erase'`). Extend Enterprise `data_exit` strictly as the module-agnostic runner (`subject_anonymize` / `subject_delete` run kinds, preview/`planHash`, approval, configured worker, generic item-level retry, certificate, UI, CLI) with zero peer-module service imports. | Zero centralized deletion/anonymization logic; `data_exit` never hardcodes `entities`, `attachments`, `audit_logs`, `query_index`, or `search`; third-party and future modules (e.g. `backups`, custom search/sync) plug in cleanly via `privacy.ts`; zero duplication of PR #11885 subject resolution, masking, `SubjectPrivacyRegistry`, configured worker, `ProgressJob`, or UI; strict ACL separation (`subject_export` vs `subject_anonymize` vs `subject_delete`). | Expands `data_exit` beyond read-only export (mitigated by strict ACL separation, separate run kinds, and "Data & compliance → GDPR subject requests" navigation label; module ID `data_exit` stays frozen for BC). | **Selected** |
| **Option B: Separate Enterprise `privacy` module (`2026-11-16-privacy-dsr-engine.md`)** | Keep `data_exit` read-only; create `packages/enterprise/src/modules/privacy/` with its own routes, UI, and runner. | Hard read-only vs destructive module separation. | Duplicates PR #11885's subject resolver, custom-field scan, masking, registry, and UI (module isolation prohibits importing `data_exit` internals); breaks combined Art. 15 + Art. 17 workflow across two screens; synchronous HTTP erase times out on large tenants unless worker/progress infra is also duplicated; adds another module toggle (`OM_ENABLE_ENTERPRISE_MODULES_PRIVACY`). | Rejected |
| **Option C: Extract shared Enterprise `@open-mercato/enterprise-privacy-core` package + split `data_exit` & `privacy`** | Pull resolver/registry/masking out of `data_exit` into a new workspace package consumed by both modules. | Avoids code duplication while keeping two modules. | Premature abstraction: new npm workspace package to build/publish/sync in `create-app`, immediate refactor of PR #11885, still forces operators across two separate admin pages and two run histories for one DSR request. | Rejected |

### Market Reference

Surveyed GDPR Art. 17 engines across **ERPNext/Frappe** ("Personal Data Deletion Request"), **Odoo** (Data Cleaning / Partner Anonymization), **WordPress Core** (`wp_privacy_personal_data_erasers`), **HubSpot** (Permanent GDPR Delete), and **Salesforce** (Privacy Center / Right to Be Forgotten):

- **Adopted:** Per-module eraser registry returning removed + retained-with-reason outcomes (WordPress/ERPNext); explicit distinction between in-place anonymization (preserving accounting/deal structure, Odoo/ERPNext) and permanent hard deletion (HubSpot); fail-closed refusal when statutory/business records block deletion unless the operator selects fallback anonymization; minimized audit/certificate record; dry-run preview bound to execution.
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
| **Audit logs (`action_logs`)** | `audit_logs`'s own `post_erase` driver (`auditLogsPrivacyHandler.postErase`) strips pre-existing snapshots/payloads for `context.touchedRefs` (`stripped_at` set); actor/timestamp/commandId/resourceId kept for Art. 5(2). Owner erasure writes use irreversible paths with minimized outcome evidence. | Identical: `auditLogsPrivacyHandler.postErase` removes all PII snapshots for erased records; immutable minimized accountability header + Erasure Certificate preserved. |
| **Attachments & binary files** | `attachments`'s own `post_erase` driver (`attachmentsPrivacyHandler.postErase`) hard-deletes files listed in `context.filesToDelete` (DB row + extractions + sections + storage blob, skipping shared `other_party` files); invoice PDFs on legally retained orders are omitted from `filesToDelete` by the owning domain driver. | Same — and in clean-slate hard delete, ALL owned files are in `filesToDelete` and physically purged by `attachmentsPrivacyHandler.postErase`. |
| **Search / Query / Vector indexes** | `query_index` and `search` own their own `post_erase` drivers (`queryIndexPrivacyHandler.postErase`, `searchPrivacyHandler.postErase`): delete `context.touchedRefs`, then **rebuild ONLY `context.anonymizedRefs`** so anonymized rows reflect placeholder values with zero old PII. | `queryIndexPrivacyHandler.postErase` and `searchPrivacyHandler.postErase` delete `context.touchedRefs` **only** (NO rebuild for `context.deletedRefs`) — zero trace in `entity_indexes`, `search_tokens`, Meilisearch, pgvector/Qdrant/Chroma. |
| **ACL feature required** | `data_exit.subject_anonymize` (depends on `data_exit.view`) | `data_exit.subject_delete` (depends on `data_exit.view`; highest privilege, separate from `subject_export` and `subject_anonymize`) |

### Capability placement

| Capability | Owner |
|---|---|
| Subject resolution, access/portability exports, previews, anonymization, strict or fallback hard deletion, batch apply, approvals, retries and operator evidence | Enterprise Data Exit |
| Data policy, subject matching and projection, record mutations, retained-field decisions and cache/index/blob/audit cleanup | The module that owns the data or derived store, via public `privacy.ts` and typed DI capabilities |
| Tenant data return | Existing Enterprise Data Exit scope export, preserving the tenant exit field and archive requirements |
| Scheduled retention, expired business data and tenant purge | Enterprise `privacy`, through distinct scoped governance APIs and CLI commands. Retention uses the same owner policies where applicable |
| Request intake, case history and portal/MCP submissions | Enterprise `privacy` through the [request inbox and portal intake spec](https://github.com/open-mercato/open-mercato/pull/12034), including API, CLI and MCP intake. It links requests to Data Exit via its scoped Enterprise DI service and run ID |
| Transparency, sign-in logging, consent, marketing objections, deployment procedures and other program controls | Their existing [program work packages](../../GDPR/2026-11-15-gdpr-ready-deployments-program.md#work-packages) |

The modules may be enabled independently. Data Exit supports direct operator requests without an inbox. Privacy can accept requests while Data Exit is unavailable and presents execution as unavailable until the scoped service can be resolved. Reuse Data Exit preview and submit for reviewed cases, with run status read through the same service. Resolve callers' actor and tenant/organization scope again inside the execution service.

### Enterprise distribution and activation

- **Current delivery.** The integrated GDPR compliance tooling is a paid Enterprise capability. The commercial Enterprise package owns the subject-request API, CLI, queue/worker, orchestration, run ledger, and centralized admin UI. App and create-app registration require the Enterprise package and `OM_ENABLE_ENTERPRISE_MODULES` plus the `data_exit` module setting. When the package is absent or the module is disabled, there is no platform subject-request caller, API, CLI command, worker, or UI. Core and standalone OSS builds keep the shared contract and owner drivers and build without Enterprise.
- **Purchase enforcement after package extraction.** Customers buy access to the private npm distribution of `@open-mercato/enterprise` and Enterprise companion packages. Keep their source in private repositories. Authorized registry access controls installation and updates. Only apps with the commercial caller installed and registered can run the packaged workflow. Registry credentials belong in CI or operator installation secrets and stay out of app source, browser bundles, and runtime jobs. Feature permissions and tenant/org scope still govern operators on installed deployments. This spec requires no runtime billing lookup, license token, or network dependency. Package extraction and private-registry infrastructure are a future release project.
- **Dependency direction.** Enterprise depends on the public platform contracts. A module keeps its own export, anonymization, erasure, and cleanup business logic in its owning package, whether OSS, Enterprise, official, or app-specific. OSS declarations are server-only. Ordinary CRUD must never invoke the commercial subject-request workflow. The commercial release and standalone build tests prove absence of that workflow without the caller. An installation owner can still write their own software or use ordinary data operations against the modules they control.

### Core Design Guarantees

1. **One registry and module-owned writes.** Discover enabled modules through `Module.privacy`, validate class metadata through Zod and resolve DI by operation. Export uses export-capable classes. Erasure uses `dependant`, `root` and `post_erase` capabilities. Each owner decides what to change and owns the writes and invalidation. The runner orders and records work and never queries peer module tables. Legacy declarations do not imply hard-delete support.
2. **Verified target and review.** Reuse the resolver with explicit erasure intent and its ACL. Each plan targets either explicitly selected, scoped subject refs or verified identifier-only records (guests and previously removed roots). Reject ambiguous aliases and incomplete scans. Additional identifiers can locate copies only when the owner driver verifies their relationship to the confirmed target. Persist the normalized input encrypted only for the run, with just the run ID on the queue. Submit with a server-issued, 15-minute `planHash` binding the requester, scope, targets, mode, policy, and canonical per-driver impact. Approval uses a fresh plan and the worker rechecks material impact before mutation. Approval can wait up to 72 hours without extending the submit token.
3. **Fail closed on unknown coverage.** The active ORM and derived-store inventory supplies expected coverage. Report gaps by module/class/table and operation, including baselined tables, enabled modules with data but no declaration, missing drivers and unsupported actions. Proven zero-match classes can be skipped. Unknown, unsupported with matches, and uncountable coverage block apply. A declared retention or exemption with an explicit reason is a policy outcome, not a coverage gap.
4. **Safe order and durable execution.** Use the existing tenant transaction lock to check overlap and create a run atomically across modes and overlapping scopes. Queued, approval-pending, running and partially applied runs reserve the target; release on completion or explicit reconciliation. Include identifier-only target equivalence in the reservation before enabling it. Fence the worker lease and recheck blockers transactionally in owner writes. After preflight succeeds, owners lock login roots where needed, using the same lease and receipt discipline, then apply dependants, roots and cleanup in declared order. Before destructive writes, fence audit undo/redo for planned scoped refs and wait for in-flight replay to finish, then recheck the plan. Owner commands that can add blocking links use the same scoped write fence. If a new protected link appears after effects committed, keep the run incomplete and stop any newly unsafe work. Never report that run as a zero-write refusal. Each owner commits its data mutation together with the affected scoped refs and typed receipt, through the same database transaction or a transactional outbox. External operations consume committed work with idempotent retry. Already-committed work survives failure. Use `refused` only before domain mutation and `incomplete` when writes or required cleanup remain. A failed dependant defers roots and unsafe downstream work, but cleanup can process the refs already committed.
5. **Explicit deletion policy.** `strict` is the default. Refuse when in-scope identifiable data must be retained, when a required root ref cannot safely be removed, or when an owner reports an unsupported hard-delete action. Independent minimized consent evidence may be retained when its owner documents the permitted fields and confirms the root can be deleted. In `fallback_anonymize` scrub legally retained records to their allowlist and anonymize only roots whose links must survive. Require both mode grants if the operator chooses fallback. Protected principals, protected role floors, unresolved matches and open cases block either mode. Apply the result type per ref, including when rebuilding indexes within a mixed run.
6. **Minimized evidence.** Completed reports exclude raw lookup values and display labels. Stable IDs and actor references are restricted data. Limit them to the operator evidence, encrypt sensitive report/request fields, and apply explicit report retention. Scrub raw lookup values at every terminal state and within 30 days of an abandoned incomplete run. Reports give a canonical SHA-256 checksum computed over the canonical report before adding the checksum field and disclose retained data, archive expiry, and restore procedure. The controller’s access-controlled replay register lives outside the restored database and retains verified replay input only through the applicable backup horizon.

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
The system SHALL validate confirmed targets, queue and orchestrate irreversible in-place PII anonymization across all enabled per-module `privacy.ts` drivers (`lockSubject` → `dependant` → `root` → `post_erase`), scrub raw lookup identifiers on terminal completion, and produce a minimized Erasure Certificate.

##### Scenario: Anonymize a person with a sole-person deal and paid order
- WHEN a user with `data_exit.subject_anonymize` submits a valid preview `planHash` and typed confirmation for `mode: 'anonymize'`
- THEN the API returns `202 { runId, progressJobId }`; the Enterprise runner invokes each module's own `PrivacyHandler`: `customers` scrubs `customer_entities` and `customer_people` in place (`anonymized_at` set) and hard-deletes addresses/comments/activities, `sales` reduces the paid order to its Art. 17(3)(b) allowlisted buyer block, and each `post_erase` module driver executes its own cleanup (`entities` hard-deletes custom fields, `attachments` deletes non-retained files, `audit_logs` strips pre-existing `action_logs` snapshots with `stripped_at` set, `query_index` and `search` purge old PII and re-index anonymized placeholders); the runner then scrubs `subject_request.identifiers` and marks the run `completed` with a downloadable minimized `erasure-certificate.json` (scoped identifiers only, no `maskedLabel`)

#### ADDED Requirement: Execute permanent hard deletion ("once and for all") asynchronously via Data Exit runner over per-module drivers
The system SHALL orchestrate per-module `privacy.ts` drivers to physically delete all owned rows, custom field values, owned attachments, and search/query/vector index documents without rebuilding `deletedRefs`, while refusing blocked subjects under `strict` policy and selectively escalating only blocked subjects' roots under `fallback_anonymize`.

##### Scenario: Strict hard delete refuses blocked subject before any write
- WHEN a user submits `mode: 'hard_delete'`, `hardDeletePolicy: 'strict'` for a subject whose pre-flight check finds a `legal_retention`, `open_case`, `protected_role_floor`, or `handler_unsupported` blocker
- THEN the run is refused (`422` at submission or terminal `refused` at worker pre-flight) with zero rows deleted, zero accounts locked, raw `identifiers` scrubbed, and a `data_exit.subject_erasure.refused` audit entry

##### Scenario: Clean-slate hard delete removes all rows, files, and search entries
- WHEN a user with `data_exit.subject_delete` submits `mode: 'hard_delete'` for a subject with zero blockers
- THEN `dependant` and `root` module drivers physically delete every owned row (including `customer_users` and `customer_entities`), `data_exit`'s own `dataExitPrivacyHandler` purges prior `kind = 'subject'` export ZIPs, and `post_erase` module drivers physically purge `custom_field_values` (`entities`), `attachments` rows + blobs (`attachments`), `action_logs` snapshots (`audit_logs`), and `entity_indexes` / `search_tokens` / Meilisearch / vector documents (`query_index`, `search`) without rebuild; the run completes with a access-controlled `erasure-certificate.json`

##### Scenario: Multi-subject fallback_anonymize escalates only the blocked subject
- WHEN a user submits `mode: 'hard_delete'`, `hardDeletePolicy: 'fallback_anonymize'` for Subject A (has a paid order under `legal_retention`) and Subject B (no orders or deals)
- THEN Subject B is physically hard-deleted across all module drivers, Subject A's unblocked rows (cart, addresses) are physically hard-deleted while Subject A's root driver receives `mode: 'anonymize'` escalation so the retained order link stays valid, and the certificate records per-subject escalation accurately

#### ADDED Requirement: Recover partial per-module driver failures idempotently
The system SHALL record committed receipts, checkpoint work per driver and subject, and retry failed, incomplete and newly unblocked work. Cleanup consumes new receipts and completed mutations remain applied.

##### Scenario: Search provider outage during erasure
- WHEN Meilisearch is unavailable when `search`'s `post_erase` driver (`searchPrivacyHandler.postErase`) runs
- THEN domain erasures and other `post_erase` drivers (`entities`, `attachments`, `audit_logs`, `query_index`) complete normally, `searchPrivacyHandler.postErase` returns its failed ref IDs under `pending`, its `DataExitRunItem` (`privacy:search.indexes`) is marked `incomplete`, the run finishes as `incomplete`, and calling `POST /api/data_exit/runs/{id}/retry` after Meilisearch recovers re-runs ONLY `privacy:search.indexes` with its saved `pending` refs and transitions the run to `completed`

#### ADDED Requirement: Enforce optional two-person approval for erasure runs
The system SHALL hold API, UI and CLI erasure runs in `pending_approval` (72-hour TTL) until a second distinct user holding `data_exit.subject_erasure_approve`, the matching erasure mode feature, and matching organization/tenant scope approves them when `data_exit.requireTwoPersonErasureApproval` is enabled.

##### Scenario: Self-approval or narrower-org approval is rejected
- WHEN `data_exit.requireTwoPersonErasureApproval` is `true` and either the requester OR an approver lacking the run's tenant/org scope or mode feature calls `POST /api/data_exit/runs/{id}/approve`
- THEN the API returns HTTP `403` and the run remains `pending_approval`

##### Scenario: Unapproved run expires cleanly and scrubs identifiers
- WHEN a `pending_approval` run passes its 72-hour `approvalExpiresAt` deadline without approval
- THEN the `data_exit:expire` sweeper transitions it to `expired` and scrubs raw `subject_request.identifiers`

### Capability: data-exit-run

#### MODIFIED Requirement: Expire old run archives without deleting erasure certificates
The system SHALL delete expired export archive files (`kind` in `'scope' | 'subject'`) after the configured retention window, expire unapproved `pending_approval` erasure runs after 72h, scrub stale `incomplete` erasure identifiers after 30 days, and expire completed erasure report payloads according to their separate evidence policy.

##### Scenario: Archive expiry sweeper runs with export, pending-approval, and completed erasure runs present
- WHEN the `data_exit:expire` worker runs
- THEN expired `'scope'` and `'subject'` export ZIP parts are removed and marked `expired`, overdue `pending_approval` runs transition to `expired` with `identifiers` scrubbed, and unexpired erasure certificates remain available under erasure ACLs. The separate evidence retention rule removes expired report payloads

Frozen by: `packages/enterprise/src/modules/data_exit/__tests__/sweeps.test.ts` — characterize scoped and subject export expiry before extending the sweeper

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
    UI["/backend/config/data-exit/subject (extended)<br/>Mode: Export | Anonymize | Permanent Delete"] -->|1. Resolve| RES["POST /api/data_exit/subjects/resolve<br/>(existing PR #11885)"]
    RES -->|2. Three-stage dryRun| PREV["POST /api/data_exit/subjects/erasure/preview<br/>(new) -> 15m planHash + per-subject blockers"]
    PREV -->|3. Confirm + planHash| EXEC["POST /api/data_exit/subjects/erasure<br/>(new) -> 202 queued | pending_approval (72h TTL)"]
    EXEC -->|Optional 4-eyes| APPR["POST /api/data_exit/runs/:id/approve<br/>(new: distinct actor + mode ACL + org scope + fresh planHash)"]
    EXEC --> Q["Configured queue: data-exit-run (existing)"]
    APPR --> Q
    Q --> W["subjectErasureExecutor.ts (thin Enterprise runner)<br/>discovers all drivers solely via Module.privacy registry"]
    W --> PF["Step 1: Three-stage semantic dryRun pre-flight<br/>(recheck confirmed impact and coverage)"]
    PF --> LOCK["Step 2: Per-module PrivacyHandler.lockSubject<br/>(auth, customer_accounts — revoke sessions & block login)"]
    LOCK --> DEP["Step 3: Per-module dependant drivers (erasePhase='dependant')<br/>sales, cart, data_exit, etc. in (eraseOrder, classId) order"]
    DEP --> ROOT["Step 4: Per-module root drivers (erasePhase='root')<br/>auth, customers, customer_accounts (per-subject escalation when a root must survive)"]
    ROOT --> POST["Step 5: Per-module post_erase drivers (erasePhase='post_erase')<br/>entities, attachments, audit_logs, query_index, search, future modules<br/>(each owns its own delete/anonymize/rebuild + pending retry state)"]
    POST --> CERT["Step 6: Scrub subject_request.identifiers,<br/>aggregate minimized erasure-certificate.json from DataExitRunItems + SHA-256,<br/>emit data_exit.subject_erasure.completed (persistent)"]
```

Takeaway: **Zero delete, anonymize, or cleanup logic is centralized in `data_exit`.** Every module — domain (`dependant`), identity (`root`), and infrastructure (`post_erase`) — owns its own `privacy.ts` declaration and `PrivacyHandler` driver (including its own CRUD cache invalidation). Enterprise `data_exit` is strictly the module-agnostic runner that discovers drivers from `Module.privacy`, orders phases, tracks per-driver `DataExitRunItem` checkpoints/retries, enforces ACL/approval/confirmation gates, and emits the minimized Erasure Certificate.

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
  | 'coverage_unknown'
  | 'subject_unresolved'

export type PrivacyEraseBlocker = {
  table: string
  count: number
  reason: PrivacyEraseBlockerReason
  /** Additive: identifies which subject in a multi-subject run is blocked. */
  subject?: PrivacySubject
  retainedUntil?: string | null
  canFallbackAnonymize: boolean
  requiresRootRef?: PrivacySubject
  detailKey?: string
}

export type PrivacyEraseTableBreakdown = {
  table: string
  action: 'delete' | 'anonymize' | 'retain' | 'blocked'
  count: number
  reason?: PrivacyRetainReason | PrivacyEraseBlockerReason
}

export type PrivacyErasePending = {
  refs?: PrivacyErasureRecordRef[]
  fileIds?: string[]
  cursor?: string
}

export type PrivacyErasureRecordRef = PrivacyRecordRef & { organizationId: string | null }

export type PrivacyEraseOptions = {
  dryRun: boolean
  /** @deprecated Prefer `mode` ('anonymize' | 'hard_delete'). Bridge: 'delete' -> 'hard_delete', 'anonymize' -> 'anonymize'. */
  prefer?: 'delete' | 'anonymize'
  mode?: PrivacyEraseMode
  fallbackToAnonymize?: boolean
  classId?: string
  execution?: { runId: string; receiptId: string; leaseToken: string }
  previousPending?: PrivacyErasePending | null
}

/**
 * Context passed by the Enterprise runner to `erasePhase: 'post_erase'` module drivers
 * (e.g. `entities`, `attachments`, `audit_logs`, `query_index`, `search`, future `backups`).
 * Contains scoped record/file references accumulated from dependant + root drivers.
 */
export type PrivacyPostEraseContext = {
  scope: PrivacyScope
  mode: PrivacyEraseMode
  subjects: PrivacySubject[]
  touchedRefs: PrivacyErasureRecordRef[]
  deletedRefs: PrivacyErasureRecordRef[]
  anonymizedRefs: PrivacyErasureRecordRef[]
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
    disposition?: 'retained_personal_data' | 'independent_evidence'
    requiresRootRef?: PrivacySubject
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
  /** Additive: opaque, minimized ID/cursor state if this driver finished partially and requires retry. */
  pending?: PrivacyErasePending | null
}

export type PrivacyHandler = {
  findSubjects?(scope: PrivacyScope, lookup: PrivacyLookup, opts?: PrivacyFindSubjectsOptions): Promise<PrivacySubject[]>
  countSubject?(request: PrivacyRequest): Promise<PrivacyCountResult>
  exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult>
  /** Additive: Step 2 fail-safe lock (revoke sessions & block login) before dependant writes. */
  lockSubject?(request: PrivacyRequest, execution: NonNullable<PrivacyEraseOptions['execution']>): Promise<{ locked: boolean }>
  /** Per-module erase logic for `erasePhase: 'dependant' | 'root'` drivers. */
  eraseSubject?(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult>
  pruneExpired?(
    scope: PrivacyScope,
    olderThan: Date,
    opts: { dryRun: boolean; limit: number },
  ): Promise<{ deleted: number; anonymized: number; done: boolean }>
}

export type PrivacyErasureHandler = Pick<PrivacyHandler, 'findSubjects' | 'countSubject' | 'lockSubject'> & {
  eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult>
}

export type PrivacyPostEraseHandler = {
  postErase(context: PrivacyPostEraseContext, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult>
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
  /** Explicit owner-tested apply modes. Legacy eraseMode is a default only. */
  supportedEraseModes?: PrivacyEraseMode[]
  capabilities?: Array<'export' | 'erase' | 'post_erase' | 'retention'>
  derivedStores?: string[]
  retentionSetting?: string
  identifierKinds?: string[]
}
```

Helper exported from `@open-mercato/shared/modules/privacy`: `resolveEffectiveEraseMode(opts: PrivacyEraseOptions, defaultMode: 'delete' | 'anonymize'): PrivacyEraseMode`. Pass the class ID to the driver when a DI service handles more than one class. Resolve the legacy handlers as export-capable where an exporter is present. Validate explicit capabilities against registered DI methods. For derived-store-only classes, permit an empty table list when derived stores are declared. Append-only driver receipts contain class ID, batch ID, authorized scope and typed outcome, committed in the owner transaction with the assigned receipt ID. Dry runs receive no execution context and may write no domain data. Validate declarations and bounded checkpoint shapes with Zod. Cursor values are internal, bounded, and must omit lookup values. Keep the existing export type and export default behavior. Erasure enforces the stricter ref shape at its boundary. Every ref returned in `touched` / `deletedRefs` / `anonymizedRefs` MUST populate `organizationId` (`string | null`) so tenant-wide index cleanup targets exact org partitions.

### Per-Module Driver Semantics (Phases 1–2)

Every module owns its own anonymization, hard deletion, post-erase cleanup, and CRUD cache invalidation inside its own `<module>/privacy.ts` + DI `PrivacyHandler`:

| Module / Class (DI key) | `erasePhase` (`eraseOrder`) | Step 2 `lockSubject` | `mode: 'anonymize'` | `mode: 'hard_delete'` | Blockers / Notes |
|---|---|---|---|---|---|
| `auth.users` (`authPrivacyHandler`) | `root` (`100`) | Owner-only erasure path blocks sign-in and refresh and revokes sessions. Apply the protected-role and identity checks and commit a fenced receipt. | Owner-only `authUserService.anonymize(userId, scope)`: sets `email = 'erased+<id>@erased.invalid'`, `email_hash = hash(placeholder)`, nulls `name`, `password_hash`, sets `is_confirmed = false`, `deleted_at`, `anonymized_at = now()`; deletes `sessions`, `password_resets`, `user_acls`, `user_roles`, `user_sidebar_preferences`, `sidebar_variants`; scrubs `user_consents.ip_address` & `source` with recomputed `integrity_hash`; invalidates own cache. | Use owner erasure primitives to physically delete live or soft-deleted users and their dependent auth rows and invalidate owned caches. `user_consents` keeps `consent_type`, `is_granted`, `granted_at`, `withdrawn_at`, `user_id` (no blocking FK to `users`) with `ip_address` & `source` scrubbed and `integrity_hash` recomputed — reported under `retained` (`legal_retention`, Art. 7(1)) without blocking `users` physical delete. | Last protected-role holder (`enforceProtectedRoleFloor`) → `protected_role_floor` (hard refusal in both modes). Non-human principal (`auth.User.kind`) or protected identity reported by the owning Enterprise driver → `protected_principal` (hard refusal). |
| `customers.people` (`customersPrivacyHandler`) | `root` (`100`) | N/A (not a login account) | Keeps `customer_entities` + `customer_people` IDs; sets `display_name = 'Anonymized person'`, nulls email/phone/description/profile fields, sets `customer_entities.anonymized_at = now()`; hard-deletes addresses, comments, activities, interactions, tags, labels, company links/roles, entity roles, todo links, email shares; sole-person deals scrubbed in place; shared deals untouched (`other_party`); invalidates own cache. | Deletes `customer_person_company_roles` and `customer_entity_roles` first; deletes sole-person deals with no retained dependant references (or reports blocker under `strict`); physically deletes the scoped live or soft-deleted person through owner erasure primitives; invalidates own cache. | Shared deals → `other_party` blocker (`canFallbackAnonymize: true`). When a dependant explicitly requires a surviving root ref for this `customers:person`, the runner refuses under `strict` or passes `mode: 'anonymize'` to this person's root driver under `fallback_anonymize`. |
| `customer_accounts.users` (`customerAccountsPrivacyHandler`) | `root` (`100`) | Calls `customerSessionService.revokeAllUserSessions` and sets `is_active = false`. | Own `customerUserService.anonymize(userId, scope)`: sets `email = 'erased+<id>@erased.invalid'`, `email_hash`, nulls `password_hash`, `person_entity_id`, sets `display_name = 'Anonymized user'`, `is_active = false`, `deleted_at`, `sessions_revoked_at`, `anonymized_at = now()`, resets lockout counters; deletes sessions, verifications, resets, invitations, roles, ACLs; keeps `customer_entity_id` (company account); invalidates own cache. | Own `customerUserService.hardDelete(userId, scope)`: physically deletes sessions, verifications, resets, invitations, roles, ACLs, and `customer_users` row; invalidates own cache. Runner escalates this portal user to `anonymize` (under `fallback_anonymize`) or refuses (under `strict`) if an applicable dependant requires a surviving root ref for this `customer_accounts:user` — `customer_accounts` never queries peer tables directly. | Preserves strict module decoupling. |
| `data_exit.requests` (`dataExitPrivacyHandler`) | `dependant` (`100`) | N/A | Finds prior `data_exit_runs` (`kind = 'subject'`) whose `subject_keys` contain the subject; scrubs `subject_request.identifiers` and immediately deletes downloadable ZIP parts (`data_exit_parts` + storage objects). Preserves minimized erasure certificates. | Identical: purges prior `kind = 'subject'` export ZIPs and scrubs stored identifiers; never deletes erasure certificates. | Closes the 7-day export ZIP cache leak for subject exports inside `data_exit`'s own driver. |
| `entities.custom_entity_records` (`entitiesCustomRecordsPrivacyHandler`) | `dependant` (`90`) | N/A | Evaluates persisted per-entity `custom_entities.privacy_policy_json` (or `ce.ts` `CustomEntitySpec.privacy`). Nonempty `unclassified` storage blocks apply fail-closed with `coverage_unknown` (`canFallbackAnonymize: false`) even with zero matching records. `no_personal_data` skips cleanly. `subject_owned` verifies validated single-value `ownerFieldKey` + mixed-party/ciphertext guards and applies declared `hard_delete` or allowlisted `anonymize` (setting `anonymized_at` and clearing `ownerFieldKey`) under transactional `withReceipt`. `shared_or_work_product` and `legal_retention` retain/reduce explicitly with `requiresRootRef`. | Same per-entity policy enforcement: `subject_owned` with `eraseMode: 'hard_delete'` physically deletes rows (and lists `kind: 'attachment'` UUIDs in `filesToDelete`); `eraseMode: 'anonymize'`, linked `shared_or_work_product`, and linked `legal_retention` refuse under `strict` (`canFallbackAnonymize: true`) and anonymize/retain under `fallback_anonymize`. | Source: `packages/shared/src/modules/entities.ts`, `packages/core/src/modules/entities/lib/custom-entity-privacy{,-handler}.ts`, `packages/core/src/modules/entities/privacy.ts`; `data_exit` never imports `entities`. |
| `entities.custom_field_values` (`entitiesPrivacyHandler`) | `post_erase` (`10`) | N/A | **`postErase(context, opts)` owned by `entities`:** hard-deletes live + soft-deleted `custom_field_values` for `context.touchedRefs` in `scope` (`dryRun: true` counts matching rows without deleting). | Identical: physically deletes all `custom_field_values` for `context.touchedRefs`. | Cleans EAV backcompat rows for touched `custom_entities_storage` refs too; `data_exit` never imports `entities`. |
| `attachments.files` (`attachmentsPrivacyHandler`) | `post_erase` (`20`) | N/A | **`postErase(context, opts)` owned by `attachments`:** tenant-scoped hard delete of `attachments` rows, `attachment_document_extractions`, `attachment_document_sections`, and storage blobs for `context.filesToDelete` (skips files shared with untouched records as `retained / other_party`; failed IDs returned under `pending`). | Identical — invoice PDFs on legally retained orders are omitted from `filesToDelete` by the owning domain driver. | `data_exit` never imports `attachments`. |
| `audit_logs.action_logs` (`auditLogsPrivacyHandler`) | `post_erase` (`30`) | N/A | **`postErase(context, opts)` owned by `audit_logs`:** calls its own `actionLogService.stripForResources(scope, context.touchedRefs)` in chunks of 500 IDs (`stripped_at` set, actor/timestamp/commandId/resourceId kept). Rows in `undoing` state are retried up to 3× with backoff, then returned in `pending` for driver-level retry. | Identical: zero PII snapshots survive for erased records. | Prerequisite: `.ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md`. `data_exit` never imports `audit_logs`. |
| `query_index.entity_indexes` (`queryIndexPrivacyHandler`) | `post_erase` (`40`) | N/A | **`postErase(context, opts)` owned by `query_index`:** calls own `markDeleted` for `context.touchedRefs` (targeting per-ref `organizationId`), then calls own `upsertIndexRow` **ONLY for `context.anonymizedRefs`** so anonymized placeholders replace old PII. | Same ref-based cleanup. Rebuild fallback-anonymized refs and permanently remove deleted refs. | `data_exit` never imports `query_index`. |
| `search.indexes` (`searchPrivacyHandler`) | `post_erase` (`50`) | N/A | **`postErase(context, opts)` owned by `search`:** calls own `searchService.delete` for `context.touchedRefs` (Meilisearch, pgvector/Qdrant/Chroma, `search_tokens`), then calls own `searchIndexer.indexRecordById` **ONLY for `context.anonymizedRefs`**. Any failing refs are returned in `pending` so retrying `privacy:search.indexes` converges idempotently. | Same ref-based cleanup. Verify providers acknowledged deletes, and rebuild fallback-anonymized refs only. | Direct synchronous calls inside `search` (never fire-and-forget events). `data_exit` never imports `@open-mercato/search`. |

*(Remaining ~28 OSS and Enterprise domain modules — including `staff.members` as a 4th `root` driver once `staff/privacy.ts` lands, and future `backups` erasure-manifest `post_erase` driver — plug into the exact same `privacy.ts` + `PrivacyHandler` contract with zero changes to `data_exit`, following `.ai/specs/GDPR/2026-11-16-privacy-coverage.md` and `.ai/specs/enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md`.)*

### Cross-Module Coupling & Decoupling Table

| Touchpoint | Mechanism | Glue Owner | Absent-Peer Behavior |
|---|---|---|---|
| `data_exit` → **every** module's `PrivacyHandler` (`dependant`, `root`, and `post_erase`) | Generated `Module.privacy` registry + DI `tryResolve(container, dataClass.handler)` | `data_exit` (thin runner only; **zero** hardcoded module IDs or peer-module service imports) | Disabled module absent from registry (e.g., if `@open-mercato/search` or `audit_logs` is disabled, its `post_erase` class simply isn't registered); module with entities and no `privacy.ts` listed under `notCovered`; `dependant`/`root` handler omitting `eraseSubject` blocks (`handler_unsupported`) only when matching `subjectKind` has `> 0` rows (or uncountable), else reported as a verified zero match |
| Each module's own `PrivacyHandler` → own cache invalidation | Module's own commands or `invalidateCrudCache` from `@open-mercato/shared` | Each owning module | No-op when `ENABLE_CRUD_API_CACHE` is off; `data_exit` never knows peer entity cache tags |
| `data_exit` → downstream listeners (Art. 19 webhooks/workflows) | Persistent event `data_exit.subject_erasure.completed` via `createModuleEvents` | Downstream subscribers | Persistent delivery; minimized payload (`runId`, `mode`, `subjects: [{ kind, id }]`) |

### Durable cleanup and retry

1. The executor supplies the owner drivers with separate deleted, anonymized and touched refs and owner-selected file actions. Each ref carries exact `organizationId`, including explicit `null`. Reject unexpected legacy scope ambiguity. Use owner-level scope resolution before cleanup.
2. Track each driver, subject and batch with an additive, versioned erasure checkpoint. Track waiting, running, incomplete, and committed work and a cleanup watermark over committed receipts. Retrying reclaims incomplete and newly unblocked work and sends newly committed refs to the cleanup drivers. Completion requires acknowledgment of cleanup for current receipts. Completed mutations are idempotent and need no repeat write.
3. `entities` removes owner-selected custom values including soft-deleted values. `attachments` protects shared files and persists scoped blob reference data before dropping rows, then verifies object and derived-data removal. `audit_logs` strips personal snapshots even on rows already marked `stripped_at` by credential cleanup and handles in-flight undo. `query_index` and `search` remove derived copies and orphan tokens through the owner of each store, wait for configured provider acknowledgment, and fence stale indexing. Rebuild only anonymized refs, including those from `fallback_anonymize`.
4. The Data Exit driver resolves legacy subject exports that lack `subject_keys` using a scoped, bounded backfill or lookup, including related roots and portal users. It revokes access and stops overlapping export jobs from sealing new parts, then scrubs request/manifest copies and verifies part removal. Whole-scope exports follow their existing access and expiry rules and are disclosed in the report.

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
   - `subject_keys` (jsonb, nullable) stores restricted canonical target keys. Index live overlap checks, including incomplete runs with uncommitted cleanup or a held subject lock. Do the overlap check and insert under the existing tenant transaction lock.
   - `plan_hash` (`text`, nullable): SHA-256 digest of the canonical scoped plan. Submit receives a server-authenticated token binding it to scope, requester and expiry.
   - `report_expires_at` (timestamptz, nullable): set when evidence is finalized, separate from export part expiry. The retention sweep removes expired report payloads.
   - `approval_expires_at` (`timestamptz`, nullable): 72-hour deadline for `pending_approval` runs.
   - `approved_by_user_id` (`uuid`, nullable), `approved_at` (`timestamptz`, nullable), `rejected_by_user_id` (`uuid`, nullable), `rejected_at` (`timestamptz`, nullable).
   - `erasure_report` (`jsonb`, nullable): **minimized** immutable Erasure Certificate payload: `{ schemaVersion: 1, runId, mode, policy, via: 'ui' | 'api' | 'cli', reasonCode, ticketRef, tenantId, organizationId, requestedByUserId, approvedByUserId, startedAt, finishedAt, subjects: Array<{ kind, id }>, identifierKinds: string[], classes: Array<{ classId, moduleId, erasePhase, status, deleted, anonymized, retained, tableBreakdown }>, notCovered, knownLimits, backupRestoreNotice, certificateSha256 }`. Contains no names, emails, phones or masked labels. Encrypt identifiers and ticket references in `data_exit/encryption.ts`; restrict report access to mode and scope. `subject_request` remains encrypted in `data_exit/encryption.ts` and has its `identifiers` and `maskedLabel`s scrubbed on every terminal state (`completed`, `refused`, `cancelled`, `expired`) and after 30 days on abandoned `incomplete` runs.
   - Add nullable `data_exit_run_items.erasure_checkpoint` and `data_exit_runs.erasure_checkpoint` for versioned scoped receipts, deferred driver state, and cleanup progress. Keep the export cursor, format, and part counters. Dispatch erasure before ZIP workspace setup. Migrate then deploy readers/workers that understand the new kind before enabling submissions.
   - Indexes: add partial index `data_exit_runs_active_erasure_idx (tenant_id, status) WHERE status IN ('pending_approval', 'queued', 'running', 'incomplete')` and `data_exit_runs_approval_expires_idx (approval_expires_at) WHERE status = 'pending_approval'`.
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

The Enterprise `data_exit` module registers a scoped `dataExitSubjectService` for direct use by its API, CLI and the Enterprise `privacy` request module. Its operation-specific methods cover resolve, preview, submit, approve, retry and inspect. They accept verified operator context, perform the same access and plan checks, and return run references and authorized summaries. A case/request correlation ID is optional and idempotent within scope. The service does not accept unauthenticated actor fields. Keep its narrow contract importable without depending on the caller's UI or internal repositories.

Subject resolve accepts an additive intent field with export as the default. Use operation-specific permissions for resolve, identifier options, preview, submit, approve, run list/detail visibility, retry and report. Existing archive cancel/resume actions apply to export kinds, and erasure cancellation is allowed before effects begin. All routes under `/api/data_exit/` export `metadata` (`requireAuth: true`, per-method `requireFeatures`), validate inputs with `zod` (`data/validators.ts`), export `openApi`, enforce tenant + organization scope (tenant-wide requires all-org access), and run `runMutationGuards(...)` on every write route (stripping raw identifier values from guard payloads).

### ACL Features (`packages/enterprise/src/modules/data_exit/acl.ts`, additive)

| Feature ID | Title | Depends On | Default Role Grant |
|---|---|---|---|
| `data_exit.subject_anonymize` | Anonymize personal data of a data subject | `data_exit.view` | `superadmin` only |
| `data_exit.subject_delete` | Permanently hard-delete personal data of a data subject | `data_exit.view` | `superadmin` only |
| `data_exit.subject_erasure_approve` | Approve another administrator's GDPR subject erasure request | `data_exit.view` | `superadmin` only |

### Authorization and evidence states

Resolve/options and run list/detail visibility enforce mode-specific features and scope, with both erasure grants for fallback. Apply this even when no kind filter is specified. Any approval or rejection requires the approval grant, matching mode grants, and a distinct authorized actor. Download receipts through the same mode/scope check. Keep scoped run status after report expiry. Only completed, unexpired runs have a final certificate. For incomplete runs, the scoped run-detail response includes a minimized interim summary while evidence is available. Certificate retrieval returns `409` while incomplete, `410` after expiry for an authorized caller, and `404` if the run is inaccessible. Purge expired restricted report and receipt evidence when active recovery no longer needs it.

After raw lookup expiry, retry cleanup from durable committed refs. If a not-yet-run identifier-only phase still needs lookup, require re-verification of the original target under a scoped operator reconciliation flow before reopening that work. Keep the reservation until completion or an authorized, audited reconciliation. Never substitute a different target to release a lock.

### HTTP Endpoints

| Method & Path | Required Feature & Scope | Request Body / Query | Response |
|---|---|---|---|
| `POST /api/data_exit/subjects/erasure/preview` | `subject_anonymize` (if `mode='anonymize'`) or `subject_delete` (if `mode='hard_delete'`) | `{ organizationId?: uuid, mode: 'anonymize' \| 'hard_delete', hardDeletePolicy?: 'strict' \| 'fallback_anonymize', target: { subjects: Array<{ kind, id }> (1–20) } \| { verifiedIdentifiers: Array<{ kind, value }> (1–10) } }` | `200 { previewId, planHash, expiresAt (15m), mode, hardDeletePolicy, canApply, classes: [{ classId, moduleId, erasePhase, supportedModes, deleted, anonymized, retained, blockers, tableBreakdown, status }], totals: { deleted, anonymized, retained, blockers, filesToDelete }, notCovered, confirmationPhrase }` |
| `POST /api/data_exit/subjects/erasure` | Matching mode feature + org/tenant scope | `{ organizationId?: uuid, mode, hardDeletePolicy?, target, planHash, confirmationText, reasonCode?: 'dsr_art17_request' \| 'retention_review' \| 'account_closure' \| 'duplicate_cleanup' \| 'other', ticketRef?: string }` | `202 { runId, status: 'queued' \| 'pending_approval', approvalExpiresAt?, progressJobId? }`; `409 data_exit.erasure.plan_stale` (expired/mismatched `planHash`) or `409 data_exit.erasure.already_in_progress` (overlap on `subject_keys`); `422 data_exit.erasure.blocked` with `blockers[]` or bad confirmation text |
| `POST /api/data_exit/subjects/erasure/batch/preview` and `POST /api/data_exit/subjects/erasure/batch` | Matching mode features + org/tenant scope | Reviewed subject refs (1–100), mode and policy. Apply adds a batch plan token and confirmation. No alias inputs | Preview returns an outcome per subject. Apply queues the eligible subjects as individual runs, with one run ID and status per subject. Refused targets are reported and skipped. |
| `POST /api/data_exit/runs/[id]/approval-preview` | Approval + matching mode features + scope, actor differs from requester | Empty body. Load the sealed, tenant-scoped target from the stored request | Fresh plan with safe output and approver-bound token. It never echoes lookup values. |
| `POST /api/data_exit/runs/[id]/approve` | `data_exit.subject_erasure_approve` **AND** matching mode feature (`subject_anonymize` or `subject_delete`) **AND** caller covers the run's `organizationId` (or all orgs for tenant-wide) | `{ freshPlanHash: string, confirmationText: string }` (approver previews fresh impact first) | `202 { runId, status: 'queued', progressJobId }`; `403 data_exit.erasure.self_approval_forbidden` if actor equals `requestedByUserId`; `403` if approver lacks mode feature or org scope; `410` if `approvalExpiresAt` passed |
| `POST /api/data_exit/runs/[id]/reject` | Approval + matching mode features + matching scope, actor differs from requester | `{ reasonCode?: 'other' \| 'wrong_subject' \| 'legal_hold' }` | `200 { runId, status: 'cancelled' }` (scrubs `subject_request.identifiers` immediately) |
| `POST /api/data_exit/runs/[id]/retry` | Matching mode feature + org scope | `{}` | `202 { runId, status: 'queued', progressJobId }` (continues failed, incomplete, and newly unblocked drivers, then applies cleanup for newly committed refs) |
| `GET /api/data_exit/runs/[id]` (existing) | Matching mode features + scope for erasure runs | — | Existing run detail plus minimized `interimErasureSummary` for incomplete erasure runs while evidence is available. Omit the summary once evidence is purged. |
| `GET /api/data_exit/runs/[id]/certificate` | Matching mode feature + org scope | — | `200 application/json` (`Content-Disposition: attachment; filename="erasure-certificate-<runId>.json"`, `X-Certificate-SHA256` header); `409` while incomplete, `410` after evidence expiry for an authorized caller, and `404` for inaccessible or non-erasure runs |
| `GET /api/data_exit/runs` (existing) | `data_exit.view` | Additive `?kind=scope\|subject\|subject_anonymize\|subject_delete` (`pageSize <= 100`) | Existing paginated list + `erasurePolicy`, `approvalExpiresAt`, `approvedByUserId`, `approvedAt`, and minimized `erasureSummary` counts |

### CLI Commands (`packages/enterprise/src/modules/data_exit/cli.ts`, additive)

```bash
# Dry-run preview (default, writes nothing)
mercato data_exit subject-erase --tenant <id> --actor <userUuid> [--organization <id>] \
  --mode anonymize|hard_delete [--policy strict|fallback_anonymize] \
  (--subject <kind:id> | --identifier <kind:value>)...

# Apply through the same preview and approval policy; record via='cli'
mercato data_exit subject-erase --tenant <id> --actor <userUuid> [--organization <id>] \
  --mode anonymize|hard_delete [--policy strict|fallback_anonymize] \
  (--subject <kind:id> | --identifier <kind:value>)... \
  --apply --plan-hash <token> --confirm <phrase> [--out certificate.json]

# Batch erasure from file (one kind:id per line; sequential single-subject runs; continue-on-error per subject)
mercato data_exit subject-erase --tenant <id> --actor <userUuid> [--organization <id>] \
  --mode anonymize|hard_delete [--policy strict|fallback_anonymize] \
  --subjects-file <path> [--apply --plan-hash <token> --confirm <phrase>] [--out batch-report.json]

# Approve or reject a submitted run from a separate authorized operator session
mercato data_exit subject-erase --tenant <id> --actor <userUuid> --approval-preview <runId>
mercato data_exit subject-erase --tenant <id> --actor <userUuid> --approve <runId> --plan-hash <token> --confirm <phrase>
mercato data_exit subject-erase --tenant <id> --actor <userUuid> --reject <runId> [--reason-code <code>]

# Inspect, retry, or download scoped evidence
mercato data_exit status <runId>
mercato data_exit subject-erase --tenant <id> --actor <userUuid> --retry <runId> [--out certificate.json]
mercato data_exit subject-erase --tenant <id> --certificate <runId> --out certificate.json
```

- **Operator identity:** Use the same tenant operator UUID for preview and apply, and a different operator for approval or rejection.
- **Batch semantics (`--subjects-file`):** Runs sequentially one subject per `DataExitRun` (no `identifiers`, so address matching can never widen the batch). A refused or `incomplete` subject is recorded in `batch-report.json` and skipped — remaining subjects continue.
- **Exit codes:** `0` all planned or completed, `1` invalid input or single-subject run refused (nothing changed), `2` a single-subject run failed, was cancelled, was skipped or is incomplete, or a batch included unsuccessful subjects. A deferred single-subject run exits `3`.

### Events & DSR Action-Log IDs (Consistent `data_exit.subject_erasure.*` Namespace)

| Type | ID | Delivery / Storage | Payload / Context (minimized) |
|---|---|---|---|
| Persistent Event | `data_exit.subject_erasure.requested` | `persistent: true` | `{ runId, tenantId, organizationId, mode, policy, subjectCount, requiresApproval }` |
| Persistent Event | `data_exit.subject_erasure.completed` | `persistent: true` | `{ runId, tenantId, organizationId, mode, policy, subjects: Array<{ kind, id }>, deleted, anonymized, retained, certificateSha256 }` |
| Persistent Event | `data_exit.subject_erasure.incomplete` | `persistent: true` | `{ runId, tenantId, organizationId, mode, incompleteClasses: string[] }` |
| Action-Log DSR Entry | `data_exit.subject_erasure.{preview,requested,approved,rejected,started,completed,incomplete,refused}` | `actionLogService.log` (exempt from `audit_logs` age pruning alongside `privacy.*`) | `{ mode, policy, via, identifierKinds, subjectCount, deleted, anonymized, retained, blockerCount, certificateSha256? }` — never raw identifiers or `maskedLabel`s |

### Per-Module OSS Drivers (Additive, Self-Contained — Never Imported by `data_exit`)

| Module | `privacy.ts` Class (`erasePhase`, `eraseOrder`) | Driver DI Key & Internal Module Implementation |
|---|---|---|
| `auth` | `auth.users` (`root`, `100`) | `authPrivacyHandler`: `lockSubject` + `eraseSubject` delegating to owner erasure primitives + `enforceProtectedRoleFloor` + `user_consents` scrub + own cache invalidation. |
| `customers` | `customers.people` (`root`, `100`) | `customersPrivacyHandler`: `eraseSubject` handling in-place anonymization vs physical hard delete (cleaning `customer_person_company_roles` / `customer_entity_roles`, sole vs shared deal rules) + own cache invalidation. |
| `customer_accounts` | `customer_accounts.users` (`root`, `100`) | `customerAccountsPrivacyHandler`: `lockSubject` + `eraseSubject` delegating internally to `customerUserService.anonymize` / `customerUserService.hardDelete` + own cache invalidation. |
| `entities` | `entities.custom_entity_records` (`dependant`, `90`) | `entitiesCustomRecordsPrivacyHandler`: enforces persisted per-entity `privacy_policy_json` / `ce.ts` `privacy` classification (`unclassified` fail-closed `coverage_unknown`, `no_personal_data`, `subject_owned` validated single-owner `hard_delete`/`anonymize` + mixed-party/ciphertext refusal, `shared_or_work_product`, `legal_retention`) inside `withReceipt`. |
| `entities` | `entities.custom_field_values` (`post_erase`, `10`) | `entitiesPrivacyHandler.postErase`: hard-deletes live + soft-deleted `custom_field_values` for `context.touchedRefs` via `entitiesPrivacyService.deleteValues(scope, refs)`. |
| `attachments` | `attachments.files` (`post_erase`, `20`) | `attachmentsPrivacyHandler.postErase`: tenant-scoped hard delete of `attachments` rows, extractions, sections, and storage blobs for `context.filesToDelete` via `attachmentService.deleteByIds(scope, ids)` (skipping shared `other_party` files; failed IDs returned under `pending`). |
| `audit_logs` | `audit_logs.action_logs` (`post_erase`, `30`) | `auditLogsPrivacyHandler.postErase`: calls own `actionLogService.stripForResources(scope, refs)` (prerequisite from `2026-11-16-audit-snapshot-redaction.md`), retrying `undoing` rows up to 3× and returning any still-busy refs in `pending`. |
| `query_index` | `query_index.entity_indexes` (`post_erase`, `40`) | `queryIndexPrivacyHandler.postErase`: calls own `markDeleted` for `context.touchedRefs` and `upsertIndexRow` ONLY for `context.anonymizedRefs`. |
| `search` | `search.indexes` (`post_erase`, `50`) | `searchPrivacyHandler.postErase`: calls own `searchService.delete` for `context.touchedRefs` and `searchIndexer.indexRecordById` ONLY for `context.anonymizedRefs`; returns failed refs in `pending`. |

CLI submissions use the same verified targets and plan. With two-person approval enabled, the CLI queues an approval request and prints the run ID. A separate authorized session uses the approval preview and approve or reject action. CLI credentials resolve to an authenticated operator context and go through the same feature and scope checks as HTTP. The batch token binds the reviewed list and the canonical per-subject plans. The server verifies the token and creates each eligible child run from its own confirmed result. A drifting child is reported stale and does not invalidate other confirmed children. The CLI uses the batch API or the same service, and chunks longer files without widening the reviewed target set. Single-subject CLI mode defaults to preview.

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
   - For a completed run with unexpired evidence, show the **Erasure Certificate** and **Download Certificate (JSON)**. After evidence expires, show the scoped run status and hide the download action.
   - For an incomplete run, display the **Interim erasure summary** from the scoped run-detail response while evidence is available. Show per-driver outcomes across `dependant`/`root`/`post_erase`, the `notCovered` list, and the backup-restore notice. Keep the summary inline, hide **Download Certificate (JSON)**, and offer retry or authorized reconciliation.

### Proposed UI Mockups (Proposals Only — Not Yet Accepted)

| Screen | Role | Proposal Image |
|---|---|---|
| GDPR subject requests — Permanent Delete dry-run preview with blockers & side effects | proposed | ![preview](../assets/data-exit-gdpr-subject-erasure/mockup-01-subject-erasure-preview.png) |
| Typed confirmation modal & completed minimized Erasure Certificate detail view | proposed | ![confirm-certificate](../assets/data-exit-gdpr-subject-erasure/mockup-02-erasure-confirm-and-certificate.png) |

*(No current-app screenshots were captured during this autonomous spec run because no live app server was running in this worktree; mockups match the shipped `data_exit` layout from PR #11885 and `.ai/ds-rules.md`.)*

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behavior |
|---|---|
| **TOCTOU drift** (new order/payment created between preview/approval and worker execution) | Worker re-runs three-stage `dryRun: true` pre-flight before locking accounts or writing; if new blockers appear (`open_case`, `legal_retention`, `protected_role_floor`, `handler_unsupported`), run transitions to `refused` with zero writes and scrubs `subject_request.identifiers`. |
| **Two-person approval takes hours** | Submit `planHash` TTL (15m) applies only to initial submission; `pending_approval` holds a 72-hour `approvalExpiresAt`. Approver refreshes dry-run preview to obtain `freshPlanHash` before approving; worker checks the approved targets, coverage and impact rather than the 15-minute timestamp. Overdue runs transition to `expired` with `identifiers` scrubbed. |
| **Mid-run dependant handler failure / worker crash** | Failing class item marked `failed`; remaining dependants and ALL root drivers are skipped so FK links stay intact for retry; Step 2 account lock remains in place (fail-safe); Step 5 `post_erase` drivers STILL run for already-touched records; run ends `incomplete`; calling `POST /runs/[id]/retry` re-runs only unfinished drivers idempotently. |
| **Meilisearch or vector store unreachable** | `searchPrivacyHandler.postErase` catches provider errors and returns failed refs in `pending`; its `DataExitRunItem` (`privacy:search.indexes`) is marked `incomplete` (CLI exit 2); `POST /runs/[id]/retry` re-invokes ONLY `searchPrivacyHandler.postErase` with `previousPending` once search recovers (or run `mercato search reindex --tenant <id> --purgeFirst`). |
| **Concurrent undo on `action_logs` row** | `auditLogsPrivacyHandler.postErase` retries rows in `undoing` state up to 3× with backoff, then returns remaining ref IDs under `pending` (`incomplete`) for driver-level `POST /runs/[id]/retry`. |
| **Attachment shared between erased and untouched record** | `attachmentsPrivacyHandler.postErase` verifies ownership/reference count in scope; shared attachments are NOT deleted and are reported `retained` (`other_party`). |
| **Last superadmin / protected-role holder or agent principal** | `authPrivacyHandler` calls `enforceProtectedRoleFloor` / checks `agent_principals`; returns `protected_role_floor` / `protected_principal` blocker in preview and refuses execution before any lock or write. |
| **Two concurrent erasure runs for the same subject** | The creation transaction holds the existing tenant lock, checks overlap against canonical target keys and active or unreconciled incomplete work, and returns `409 data_exit.erasure.already_in_progress` on conflict. |
| **Prior `data_exit` export ZIPs** | `dataExitPrivacyHandler` immediately purges prior `kind = 'subject'` export ZIPs for the erased subject. Prior `kind = 'scope'` (whole-tenant/org) archives are immutable and bounded by the 7-day expiry sweeper (disclosed in certificate `knownLimits`). |
| **Database restore from pre-erasure backup** | Keep the restricted replay register outside the backup. Reapply requests using scoped subject refs or verified identifier-only replay input before reopening. Verify derived stores after replay. |
| **Export-only `privacy.ts` handler (no `eraseSubject`)** | Blocks (`handler_unsupported`) ONLY when the class matches a requested `subjectKind` and has `> 0` rows (or cannot be counted); zero-row classes are reported as verified zero matches. |
| **`data_exit` module disabled** | No routes, pages, workers, queues, or ACL features exist; OSS `privacy.ts` declarations remain inert. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected Area | Mitigation | Residual Risk |
|---|---|---|---|---|
| **Wrong person permanently hard-deleted** | Critical | All modules | Explicit masked subject selection (staff matches unchecked by default), two-stage dry-run preview, 15-min `planHash` binding, server-verified typed confirmation phrase, separate `data_exit.subject_delete` ACL grant (superadmin default), optional two-person approval (distinct actor + mode ACL + org scope). | Operator error after confirmation is irreversible except via backup restore. |
| **Statutory tax/VAT records deleted illegally** | High | `sales`, `checkout`, `auth` consents | `hardDeletePolicy: 'strict'` default refuses hard deletion when any `legal_retention` record exists; no UI "override legal retention" switch in v1; `user_consents` Art. 7(1) proof scrubbed and preserved. | Depends on tenants configuring `sales.retention.commercialRecordsDays` and `checkout.retention.completedPaymentsDays`. |
| **Erasure resurrects PII via `action_logs` undo snapshots** | High | `audit_logs`, command bus | Erasure uses irreversible owner paths that never build ordinary command snapshots; `audit_logs`'s own `post_erase` driver (`auditLogsPrivacyHandler.postErase`) strips pre-existing snapshots (`stripped_at` set); E2E test asserts zero subject PII in `action_logs`. | Third-party modules bypassing `{ skipLog: true }` must follow documented contract; caught by residue scan. |
| **Erasure run row or old export ZIP retains PII** | High | `data_exit` | `subject_request` encrypted at rest and scrubbed on ALL terminal states (`completed`, `refused`, `cancelled`, `expired`) + 30-day `incomplete` cleanup; the report encrypts restricted identifiers and ticket refs, excludes masked labels, and expires under policy; prior `subject` ZIPs purged immediately by `dataExitPrivacyHandler`. | Prior `scope` tenant ZIPs remain bounded by 7-day archive expiry (disclosed in certificate). |
| **Stale PII left in Meilisearch / pgvector** | Medium | `search`, `query_index` | `search` and `query_index` own direct synchronous `post_erase` drivers (never fire-and-forget events); `deletedRefs` never rebuilt; failures return `pending` on the driver's `DataExitRunItem` for idempotent `POST /runs/[id]/retry`. | Brief Meilisearch async task drain window. |
| **Program split divergence from `2026-11-16-privacy-dsr-engine.md`** | Medium (Direction) | `#8593` roadmap | The program assigns subject operations to Enterprise Data Exit and keeps the remaining work packages with their owners. | Implementation stays gated on coverage and recovery. |

### Migration & Backward Compatibility

- **Additive contract changes (`BACKWARD_COMPATIBILITY.md`):**
  - `packages/shared/src/modules/privacy.ts`: additive exported types (`PrivacyEraseMode`, `PrivacyHardDeletePolicy`, `PrivacyEraseBlocker`, `PrivacyEraseTableBreakdown`, `PrivacyEraseOptions`) and optional fields on `PrivacyHandler`, `PrivacyEraseResult`, and `PrivacyDataClass`. The existing `PrivacyHandler.exportSubject` member remains required. Erasure-only and cleanup-only drivers may use `PrivacyErasureHandler` and `PrivacyPostEraseHandler` without providing an export method. Existing `eraseSubject(request, { dryRun, prefer })` callers keep compiling and working via `resolveEffectiveEraseMode`.
  - Database migrations: strictly additive nullable columns (`erasure_policy`, `reason_code`, `ticket_ref`, `subject_keys`, `plan_hash`, `approval_expires_at`, `approved_by_user_id`, `approved_at`, `rejected_by_user_id`, `rejected_at`, `erasure_report` on `data_exit_runs`; `anonymized_at` on `users`, `customer_entities`, `customer_users`) and two partial indexes. Zero destructive DDL; safe for rolling upgrades once migrations apply.
  - Existing `/api/data_exit/subjects/*`, `/api/data_exit/runs*`, and `data_exit.subject_export` remain unchanged.
  - **`UPGRADE_NOTES.md` entry (at implementation time):** Document new ACL features (`data_exit.subject_anonymize`, `data_exit.subject_delete`, `data_exit.subject_erasure_approve`), optional `data_exit.requireTwoPersonErasureApproval` setting, and the `audit_logs` `stripped_at` prerequisite migration.
  - **Rollback:** Revoking the three new ACL features or disabling the erasure endpoints cleanly halts erasure without impacting existing `scope` or `subject` exports; additive columns are ignored by prior code.

## Decisions

- **Runner and coverage.** The maintainer selected Enterprise Data Exit as the packaged caller. The shared public contract and module-owned drivers are required across all platform modules. Optional Enterprise, official, and downstream modules use the same extension point.
- **Delivery.** Separate implementation PRs may land per wave. Export from #11885 is the dependency, CRM is the first vertical slice, and the final erasure release requires the all-module gate. Scheduled retention and tenant purge remain separate Enterprise delivery work.
- **Execution policy.** Strict hard delete is the default. Fallback uses explicit confirmation and both mode grants. Tenant-configurable two-person approval is off by default and covers CLI submission once enabled. Use protected evidence retention configurable by the deployment with a 90-day default. Reuse the existing export expiry for older scope archives. The external replay register follows the configured backup horizon.

## 📋 Phasing

| Phase | Delivery | Exit gate |
|---|---|---|
| 1 — Shared contract and CRM | Export dependency, operation-specific registry, CRM anonymize and strict deletion, and audit prerequisite | Customers PG tests prove safe ref scope, preview/apply parity, soft-deleted coverage, shared deals and protected links |
| 2 — End-to-end Enterprise runner | Durable planning/execution, module-owned cleanup, API/CLI, report and workspace | Minimal CRM fixture proves both modes, authorization and recovery. Public and disabled builds have no runnable workflow |
| 3 — All-module rollout | Coverage manifest plus parallel domain waves, named ownership and integration evidence | Every supported module and owned store is covered or explicitly exempt, with no platform baseline entries left |
| 4 — Standalone authoring and release | Create Mercato App, module guides and module facts, operator docs and closure | Clean standalone and all-modules Enterprise builds pass the release matrix |

## 📋 Implementation Plan

### Phase 1 — Establish the contract and start with CRM

1. Land or stack on #11885. Characterize existing export request/response, ZIP, run expiry, generated discovery, and module/feature registration. Update TypeScript and Zod together and keep existing export callers compiling. Validate scoped capabilities, distinct dependent, root and cleanup dispatch, mode declarations, and runtime coverage results.
2. Implement the first `customers` owner driver. Start with anonymization, then add strict hard deletion for eligible owned CRM records. Preserve shared deals and check soft-deleted sources, company/role links, owned custom values, and external dependencies. Reuse owner code through an irreversible internal service that never builds a reversible snapshot. PostgreSQL tests use two organizations and tenants, include an ordinary CRUD regression, and exercise idempotence.
3. Implement WP2 of the [audit spec](../../GDPR/2026-11-16-audit-snapshot-redaction.md) before enabling writes. Verify previously credential-stripped history, undo races, and new erasure mutations. Add `entities`, `attachments`, `audit_logs`, `query_index`, and `search` owner cleanup drivers with provider acknowledgment, scoped reconciliation, and failure injection.

### Phase 2 — Deliver the Enterprise vertical slice

1. Reuse claims, leases, queue and progress with erasure-specific dispatch and additive run data. Implement dry-run plan binding, atomic overlap, committed driver receipts, deferred retries, and final evidence. Add Data Exit archive cleanup and characterize existing archive expiry. Introduce status/kind-aware readers and workers before enabling the new actions.
2. Implement the intent-aware resolver, preview, batch, submit, run-scoped approval preview/approve/reject, run list/detail, retry, and certificate APIs plus `mercato data_exit subject-erase` and `mercato data_exit subject-export`, all behind scoped mode checks. Wire the Data Exit workspace and keyboard-accessible confirmation using the existing UI primitives. Keep the first CRM slice scoped to test fixtures and deployments with verified coverage until the release gate passes.
3. Add self-contained `TC-DXERASURE-001`–`010` for both modes, strict refusal, per-subject fallback, protected-role refusal, old and in-flight archive cleanup, cleanup-only retry, cross-tenant/org ACL and overlap, plan drift, UI choice, incomplete-run summary and recovery, completed-only certificate download, and two-person approval. Add crash-after-commit recovery, new dependent writes, cleanup provider outages, cancellation before effects, and retention expiry coverage. Verify public-only, Enterprise-disabled, and installed/enabled build behavior.

### Phase 3 — Finish every module

1. **Inventory and ownership.** Generate a rollout checklist from the registered module registry and schema inventory, cross-checked against the [core coverage matrix](../../GDPR/2026-11-16-privacy-coverage.md) and [Enterprise coverage matrix](2026-11-16-privacy-coverage-enterprise.md). Include current and new modules, official modules shipped with the deployment, and derived/file/external stores. Each entry names an owning module and its lookup, export, anonymize, hard-delete, derived cleanup or explicit exemption/retention. Attach the driver tests to the entry and remove its baseline exceptions when it lands.
2. **Identity and commerce.** Deliver portal `customer_accounts`, staff login `auth`, `staff`, sales, checkout/payments, cart, promotions and warranty. Cover soft-deleted identities, protected roles and agent/service identities, sessions, one-time tokens, retained invoice fields, legal retention, guest and rootless matching. Deliver dependants before removing any required root. Use established package and module owners for adjacent dependencies.
3. **Operational, communication, and content modules.** Follow the core matrix for personal stores, work planning, forms, messaging/channels/phone, workflows, notifications, AI, integrations, attachments, indexes and other enabled stores. Define ownership for personal data in custom entities and installed official providers, including typed retained or external outcomes. Every remaining configuration-only module supplies a reasoned exemption. Add owner-scoped export projections, safe writes and derived cleanup for each applicable class.
4. **Enterprise and downstream.** Complete all Enterprise data owners from the inventory, including security, SSO, record locks, agents, Data Exit, and backup/recovery metadata. For backup media enforce the documented replay and expiry procedure. Add official provider and app/reference coverage using the same API. App-specific modules require the standalone coverage gate at deployment, including explicit treatment of stores the platform cannot inventory automatically.

### Phase 4 — Ship standalone authoring and verify closure

1. **Create Mercato App and upgrade.** Update `packages/create-app` templates and managed harness sources, including standalone AGENTS guidance, the module scaffold and discovery references. Ship a sample `privacy.ts` and DI driver in the reference example and `src/__tests__/privacy-coverage.test.ts` with an empty downstream baseline. Make missing unactioned tables fail standalone tests. Keep `create-mercato-app` and `mercato agentic:init`/harness upgrade in parity. Test a new module, a managed harness upgrade, and an OSS scaffold with no private registry credentials.
2. **Module guides.** Document authoring in `.ai/docs/module-development.md`, the create-app module-system/tool guides, and the framework module docs. Show declaration, class strategies and exemptions, DI registration, scope, phase ordering, dry-run and durable retry, coverage verification, and the Enterprise caller boundary in one worked example.
3. **Module facts.** Add source-linked privacy metadata to `packages/cli/src/lib/generators/module-facts.ts`, discovery, and guide generation. Show declared class IDs, subject kinds, operation capabilities, phases, table/external-store names and exemptions with their file references. Expose facts in the existing generated package, app, and reference projections and indexes. Preserve v1 and v2 consumer contracts through additive fields, distinguish declared facts from runtime registration, and keep public guides free of absent private module internals and data values. Verify package mirrors, runtime/watch generation and scaffold output. Run the normal generators and template sync.
4. **Program gate.** Complete the [program closure rules](../../GDPR/2026-11-15-gdpr-ready-deployments-program.md#phasing). Run `TC-PRIVACY-013/014/016` with all core and available Enterprise and official reference modules. Require an empty platform baseline and no unknown active coverage. Prove export then erasure across every applicable module, exact retention allowlists, live API/search/blob readback, and the column-level residue scan with `TENANT_DATA_ENCRYPTION=no` alongside encryption-on fixtures. Reapply requests on isolated backup restore before reopening. Update deployment docs and upgrade notes and archive the Delta after all waves pass.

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
| root `AGENTS.md` | Encryption maps for sensitive/PII fields (`findWithDecryption`, no hand-rolled crypto) | Compliant | `subject_request` stays in `data_exit/encryption.ts` and is scrubbed on every terminal state; restricted report data uses an encryption map and explicit expiration. |
| root `AGENTS.md` | Optimistic locking on editable entities | N/A | Erasure runs and certificates are append-only/state-machine records with no edit form; TOCTOU protection uses `planHash` + pre-flight re-verification. |
| `.ai/specs/AGENTS.md` | Enterprise-only scope lives under `.ai/specs/enterprise/` | Compliant | Placed at `.ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md`. |
| `BACKWARD_COMPATIBILITY.md` | All contract changes additive or follow deprecation protocol | Compliant | All new `privacy.ts` fields/types, DB columns, routes, ACL features, and events are strictly additive; `prefer` kept as bridge to `mode`. |
| `packages/core/AGENTS.md` | Custom write routes run `runMutationGuards`, export `metadata` + `openApi`, validate with `zod` | Compliant | Specified for all erasure write routes; raw identifiers stripped from guard payloads. |
| `packages/core/AGENTS.md` | Commands & undoability | Compliant (justified exception) | Erasure is intentionally irreversible per GDPR Art. 17; owner paths reuse policy and mutation primitives and skip reversible snapshots; accountability kept via minimized DSR logs + Erasure Certificate. |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | Semantic status tokens, `DataTable` with stable `entityId`, `apiCall`/`useGuardedMutation`, `useConfirmDialog`, `Cmd/Ctrl+Enter` + `Escape`, `aria-label`, `lucide-react`, i18n `useT()` | Compliant | Explicitly specified in UI/UX section and verified in mockups. |
| `packages/cache/AGENTS.md` | DI-resolved cache, tenant-scoped tags, invalidation per write path | Compliant | Each owning module's `PrivacyHandler` invalidates its own CRUD cache through its own commands or `invalidateCrudCache`. |
| `packages/events/AGENTS.md` | Singular `module.entity.action` naming via `createModuleEvents` | Compliant | `data_exit.subject_erasure.{requested,completed,incomplete}` (`persistent: true`, minimized). |
| `.ai/qa/AGENTS.md` | Self-contained integration tests for all API & UI paths | Compliant | `TC-DXERASURE-001` through `TC-DXERASURE-010` + root PG tests defined. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `kind`, `status`, `erasure_policy`, `reason_code`, `ticket_ref`, `subject_keys`, `plan_hash`, `approval_expires_at`, `approved_by_user_id`, `erasure_report`, and `anonymized_at` columns match all routes and responses. |
| API contracts match UI/UX section | Pass | Resolve → Three-stage preview (`planHash`) → Confirm/Execute → Optional Approve (72h TTL) → Certificate/Retry map 1:1 to UI states. |
| Risks cover all write operations | Pass | Covers wrong-subject deletion, statutory retention, audit PII resurrection, old export ZIPs, terminal PII scrubbing, search outage, TOCTOU race, and backup restore. |
| Scope cohesion | Pass | One subject execution workflow over one registry. The all-module rollout is part of delivery. Intake, scheduled retention, and tenant purge retain their own specifications. |

### Verdict

**Ready to begin Phase 1.** Destructive routes require the audit, scope, recovery and readiness gates in the implementation plan. The initial CRM slice can prove the architecture before the remaining module waves.

## Changelog

### 2026-12-15

- Implemented the additive custom-entity GDPR privacy classification and subject-ownership contract (`packages/shared/src/modules/entities.ts`, `packages/shared/src/modules/entities/validators.ts`, `packages/core/src/modules/entities/data/entities.ts`, `Migration20261215120000_custom_entity_privacy_policy.ts`).
- Persisted explicit per-entity classification in `custom_entities.privacy_policy_json` (`unclassified` default for existing records, `no_personal_data`, `subject_owned`, `shared_or_work_product`, `legal_retention`) and `custom_entities_storage.anonymized_at`, validated against active single-value `CustomFieldDef` owner links and field allowlists (`packages/core/src/modules/entities/lib/custom-entity-privacy.ts`, `api/entities.ts`, `lib/custom-entity-metadata.ts`, `lib/install-from-ce.ts`).
- Replaced the `custom_entities_storage` exemption in `packages/core/src/modules/entities/privacy.ts` with `entities.custom_entity_records` (`entitiesCustomRecordsPrivacyHandler`, `erasePhase: 'dependant'`, `eraseOrder: 90`), blocking nonempty unclassified scoped storage with `coverage_unknown` (`canFallbackAnonymize: false`), refusing mixed-party/undecryptable rows fail-closed, and executing mutations inside `withReceipt`.
- Added an optional owner-controlled dynamic nested-path seam (`dynamicNestedColumns` / `resolveDynamicNestedPaths` in `packages/shared/src/modules/data-exit.ts` and `packages/enterprise/src/modules/data_exit/lib/{gdprReturn,tableJsonExporter,runExecutor,manifest}.ts`) so `entities/data-exit.ts` projects only declared `gdprReturnFieldKeys` on classified custom entities, omits undeclared fields fail-closed, and marks nonempty unclassified `custom_entities_storage.doc` rows as unresolved (`unclassified_custom_entity_doc`) without changing standard export parity.
- Classified `example:calendar_entity` as `no_personal_data` with explicit `gdprReturnFieldKeys` in both `apps/mercato/src/modules/example/ce.ts` and `packages/create-app/template/src/modules/example/ce.ts`.

### 2026-12-12

- Registered the erasure runner behind the privacy intake's existing Data Exit delegate. Intake uses the same scoped plan verification, two-person approval, and erasure runner as the Data Exit workbench. Intake runs retain an idempotent request/attempt origin for status reconciliation.
- Added delegate coverage for signed plans, subject and actor drift, duplicate admission, and approval-required status. `TC-PRIVACY-004` covers the linked-run approval boundaries alongside the standalone `TC-DXERASURE-*` suite.
- Count staff attribution in document work product, workflow authoring records, and SSO configuration during erasure. Count credit records by the canonical person-owned account and by staff attribution. Preview and apply report matched rows as retained personal data with their required root. Strict deletion is blocked when those references must survive.
- Require the residue fixture to find the test marker in the authenticated audit read before erasure, then verify that both the person and dependent address audit rows had their payload columns cleared. Read back the stored erasure request and report through authenticated decryption when encryption is active.
- Keep the release coverage gate open until the all-module and restore checks prove the remaining Phase 4 requirements.

### 2026-12-10

- Clarified incomplete-run recovery and completed-only certificate availability in the run-detail UI and HTTP contract.

### 2026-12-09

- Resolved Enterprise package distribution and caller ownership. Made module rollout, standalone guidance, and source-linked module facts required implementation work.
- Aligned scoped API authorization, plan binding, cleanup recovery, audit stripping, legacy archives, and the program release gate with the implementation baseline.

### 2026-12-08 (Revision 2 — Strict Per-Module Drivers + Thin Enterprise Runner)
- Removed all centralized Step 5 side-effect logic and peer-module DI service calls (`entitiesPrivacyService`, `attachmentService`, `actionLogService`, `searchService`, `query_index`) from `data_exit` per maintainer architecture feedback.
- Added `erasePhase: 'dependant' | 'root' | 'post_erase'`, `eraseOrder`, `PrivacyPostEraseContext`, `PrivacyHandler.postErase`, and driver-owned `pending` checkpoint state on `DataExitRunItem` so every module (`entities`, `attachments`, `audit_logs`, `query_index`, `search`, plus future/third-party modules) owns its own delete, anonymize, cleanup, and cache-invalidation logic while Enterprise `data_exit` acts strictly as the module-agnostic runner.
- Replaced `/api/data_exit/runs/[id]/retry-effects` with uniform driver-level `/api/data_exit/runs/[id]/retry`, updated `mockup-01-subject-erasure-preview`, and marked Q2 confirmed.

### 2026-12-08
- Initial specification authored autonomously (`om-auto-write-spec`) extending PR #11885 (`2026-11-25-data-exit-gdpr-subject-export.md`) with GDPR Subject Anonymization and Permanent Hard Deletion over per-module `privacy.ts` + `PrivacyHandler` drivers.

### Review — 2026-12-08
- **Reviewer**: Fresh-context Scope Cohesion Reviewer subagent + self-audit
- **Scope Cohesion**: **KEEP** — trimmed Phase 5 (~28-module rollout) out of this spec's acceptance boundary into follow-up tracking under `2026-11-16-privacy-coverage*.md`.
- **Security**: Passed after fixes — scrubbed `subject_request.identifiers` on all terminal states (`completed`, `refused`, `cancelled`, `expired`) + 30d `incomplete` expiry; dropped `maskedLabel` from unencrypted `erasure_report`; replaced free-text `reason` with closed `reasonCode` + validated `ticketRef`; enforced mode ACL + org/tenant scope on `/approve`; added non-PII `subject_keys` for overlap detection including `pending_approval`.
- **Architecture & Ordering**: Passed after fixes — separated 15m submit `planHash` TTL from 72h `approvalExpiresAt`; made `handler_unsupported` phased-safe (`count > 0`); added per-subject `subject?` metadata + two-stage preview/execution ordering for selective multi-subject root escalation; added explicit `PrivacyHandler.lockSubject` seam; assigned `entitiesPrivacyService.deleteValues` and `attachmentService.deleteByIds` unambiguously to Step 5; clarified `auth.users` hard-delete vs `user_consents` Art. 7(1) proof, tenant-wide per-ref `organizationId` index deletion, and unified `data_exit.subject_erasure.*` naming.
- **Verdict at that revision**: Draft. The December 9 design and phased coverage replace these earlier assumptions.
