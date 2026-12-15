# Enterprise Privacy governance — retention and tenant purge

> **Tracker:** open-mercato/open-mercato#8593
> **Program:** [GDPR-ready deployments](../../GDPR/2026-11-15-gdpr-ready-deployments-program.md)
> **Edition:** Enterprise
> **GDPR basis:** Art. 5(1)(e), 5(2), 28(3)(g)

> **Superseded by** [GDPR subject export](2026-11-25-data-exit-gdpr-subject-export.md) and [GDPR subject erasure](2026-12-08-data-exit-gdpr-subject-erasure.md) for all subject execution, batch, request progress, reports, audit events, and operator workspaces. [Data Exit Kit](../2026-11-25-data-exit-kit.md) supersedes the former planned tenant export command.

Supersedes: .ai/specs/enterprise/2026-07-08-gdpr-data-erasure.md

## TLDR

Enterprise `privacy` owns the governance layer, including tenant-configured business-record and action-log retention and whole-tenant purge for a soft-deleted tenant. A separate Enterprise request-intake spec owns the operator inbox and portal submissions under governance. Enterprise `data_exit` owns subject execution and tenant returns.

## Routing

| Operator need | Carrier |
|---|---|
| Find and export a data subject | [Subject export](2026-11-25-data-exit-gdpr-subject-export.md), including the workbench at `/backend/config/data-exit/subject` |
| Anonymize, erase, or retry a subject run or batch | [Subject erasure](2026-12-08-data-exit-gdpr-subject-erasure.md), including mode-specific permissions and driver-owned cleanup |
| Schedule age-based retention and purge a soft-deleted tenant | This spec |
| Record and review requests before execution | [Enterprise Privacy request inbox](https://github.com/open-mercato/open-mercato/pull/12034). Its operator actions hand off to Data Exit planning, confirmation and execution. |

### Tenant export

At end of service, return a tenant's data using the [Data Exit Kit](../2026-11-25-data-exit-kit.md). Review its scope and manifest, verify attachments and module-owned external data, and resolve exclusions before completing offboarding. See the [deployment procedure](../../GDPR/2026-11-16-gdpr-deployment-docs.md#10-tenant-offboarding).

### Export destinations

Data Exit CLI exports write into a fresh, private directory at the operator's `--out` path. The writer verifies the root and its destination path components, rejects symlinks and Windows junctions, and confirms each resolved destination is strictly inside its intended export subdirectory before writing. It creates output files exclusively and fails closed if it cannot guarantee containment or exclusive creation. An unsafe output root refuses the run before any export writes.

Attachment paths are `files/<attachmentId>`, using the validated attachment UUID as the entire basename. Any original filename included in `subject.json` or the tenant manifest is display metadata only. An invalid UUID, a rejected destination, or an unreadable object gives that attachment a safe error code and makes the run `incomplete`.

## Problem Statement

Business records and the action log lack tenant-configured retention (#2980). Soft-deleting a tenant sets `deleted_at` but leaves its records, indexes, and files. Operators need the retention and end-of-service purge controls even if a self-service request intake is added later.

## Proposed Solution

### Retention runner

A daily system-scoped schedule (registered idempotently in `setup.ts` `seedDefaults`, with the same registration service used by HTTP and CLI) enqueues one job on queue `privacy-retention` (worker `privacy:retention`, concurrency 1). For each active tenant, for each class with `retentionSetting`:
- read the days through `moduleConfigService.getValue(moduleId, name, { scope: { tenantId } })`; unset or `0` skips the class;
- call `pruneExpired({ tenantId }, now − days, { dryRun: false, limit: 500 })` until `done` or a 5-minute budget per class; the rest continues next day;
- log one `privacy.retention.run` entry per tenant when anything changed (per-class counts).

`legal_retention` rows end here: a class keeping invoices or orders under tax law uses the same setting to compute `retainedUntil` and anonymizes the retained block in `pruneExpired` once it passes. `pruneExpired` returns counts only, so the class deletes or anonymizes through its owner commands (normal CRUD index and cache side effects run), and the old action-log snapshots of pruned records end with the action-log age bound below.

**Action-log age bound (#2980).** The OSS `audit_logs` module declares class `audit_logs.action_log` with `retentionSetting` `audit_logs.action_log_retention_days`. Its `pruneExpired` deletes the tenant's action-log entries older than the cutoff in batches, while preserving DSR evidence for its independently configured evidence-retention period (including Data Exit subject and erasure entries). Unset keeps everything; the settings form enforces at least 90 days (the change-log UI reads up to 90 days); the docs recommend 365. The method lives in `audit_logs`, which owns the table and applies the configured retention rules. The Enterprise module supplies the schedule and setting for it.

### Tenant purge

Tenant purge previews per-table and external-store counts against one explicitly selected soft-deleted tenant. It requires a verified installation superadmin with an installation-wide `privacy.tenant_purge` grant and effective access to every organization of that tenant, including archived organizations. Apply requires a fresh confirmed preview and rechecks the tenant’s soft-delete marker, scope and material coverage immediately before writes. Claim work for that tenant atomically so concurrent purge or restore cannot overlap. Apply:
1. **Files:** for each `attachments` row of the tenant, delete its stored object through the attachments storage driver; then `pruneExpired(scope, purgeTime)` on classes whose rows point at objects outside PostgreSQL (today `agent_orchestrator.runs`, see [enterprise coverage](2026-11-16-privacy-coverage-enterprise.md)).
2. **Search:** `searchService.purge(entityId, tenantId)` for every registered entity id (fulltext, vector, tokens), then the fulltext strategy's `clearIndex(tenantId)` (`search/src/strategies/fulltext.strategy.ts:128`).
3. **Rows:** the table list comes from the same `migrations/.snapshot-open-mercato.json` inventory the OSS coverage test reads. Tables with `tenant_id`: delete `where tenant_id = X`. Tables without it are deleted through their parent: `organization_id` in the tenant's organizations, a snapshot foreign key, or an explicit parent-column map (`message_*` → `message_id`, `forms_form_submission_*` → `submission_id`, …). `tenants` goes last. Children before parents (snapshot foreign keys), batches of 1000, idempotent re-run. Tables with no tenant data (`feature_toggles`, `example_items`) are listed as `global`. Any other table in `information_schema` with a `tenant_id` column (for example the pgvector `vector_search` table, created by its driver) is purged by `tenant_id` too and reported as `outside_inventory`.
4. Log one instance-level action-log entry (`privacy.tenant.purge`, `tenantId` null, table counts).

Tenant purge is a separately authorized instance-wide operation over a soft-deleted tenant. A unit test fails when a snapshot table resolves to no rule. Module-owned external data must be included in the purge inventory or reported as unresolved.

## Architecture

Install and register the Enterprise `privacy` module to expose its governance API, settings, schedule, and CLI. Portal and administrative intake are authored separately. Its verified subject and requested action are handed to the Enterprise `data_exit` execution contract with the original actor’s authorization. Governance does not duplicate subject identity resolution, erasure planning or domain writes. Use the generated `Module.privacy` registry and DI for `pruneExpired` capabilities and read settings through the configuration module. Keep pruning writes and their side effects with their owners. Use the instance scope and tenant purge inventory for the separately guarded whole-tenant operation.

## Data Models

Retention settings use `module_configs` with the class's `retentionSetting` and tenant scope. The Enterprise governance operation ledger stores the ID, kind, tenant, authorizing actor, plan digest, status, worker lease, timestamps and redacted counters or unresolved-store codes. It has no destructive foreign key to a tenant that will be purged. Final action-log entries retain scoped counts and references. Subject lookup input never enters this ledger.

## API Contracts

API and CLI use the same governance services and permission checks. Retention permissions are independent of request-review and Data Exit execution grants. Tenant settings, retention preview and apply use `privacy.retention.manage` with a tenant-wide grant and effective access to all organizations in that tenant. The installation superadmin alone can register the system-wide schedule through `privacy.retention.schedule`. Purge uses the separate `privacy.tenant_purge` guard described above. No organization-scoped token can approve a tenant-wide operation. Recheck effective permissions at apply and bind jobs to the authorized scope.

Validate the routes through Zod and OpenAPI and run mutation guards before updates or new work. Preview does not mutate target data. A successful apply accepts work and returns its operation reference. Return `409` for stale previews or in-progress conflicts and `422` for an ineligible tenant unless doing so would disclose an out-of-scope tenant. Out-of-scope run or tenant IDs are hidden.

| Route | Request | Response |
|---|---|---|
| `GET /api/privacy/settings` | — | `{ classes: [{ classId, settingKey, days }], updatedAt }` |
| `PUT /api/privacy/settings` | `{ days: Record<settingKey, number or null> }` and a scoped optimistic-lock header | Same as GET |
| `POST /api/privacy/retention/preview` | — (scope from auth) | `{ planHash, expiresAt, classes, totals, canApply }` |
| `POST /api/privacy/retention/apply` | `{ planHash }` | `202 { operationId, status }` |
| `PUT /api/privacy/retention/schedule` | — | Idempotent registration response `{ scheduleId, enabled, nextRunAt }` |
| `POST /api/privacy/tenants/purge/preview` | `{ tenantId }` | `{ tenantId, counts, unresolvedStores, canApply, planHash, expiresAt, confirmationPhrase }` |
| `POST /api/privacy/tenants/purge/apply` | `{ tenantId, planHash, confirmationText }` | `202 { operationId, status }` |
| `GET /api/privacy/operations/{id}` | — | `{ operationId, kind, status, counts, unresolvedStores }`, restricted to the operation’s permission and scope |

Bind each server-issued plan token, valid for 15 minutes, to the actor, operation, authorized scope and reviewed policy or inventory. For purge bind the tenant’s soft-delete marker and require the typed confirmation associated with that preview. A retry or repeated submission cannot widen scope or create a second active operation. Operations that start and fail remain visible as incomplete with scoped reconciliation information. Shared workers preserve job evidence and never report completion while required work remains.

The retention settings page at `/backend/privacy` exposes the same settings through `CrudForm` and uses the scoped optimistic-lock header.

### CLI

```text
mercato privacy retention [--tenant <id>] [--apply --plan-hash <token>] [--register-schedule]
mercato privacy purge-tenant --tenant <id> [--apply --plan-hash <token> --confirm <phrase>] [--out report.json]
mercato privacy operation-status <operationId>
```

The existing command spellings and flags remain. Preview is the default and prints the token, impact and confirmation phrase where applicable. Apply uses the same service as HTTP and verifies an authenticated operator session or credential against the same effective features and scope. Merely having a shell or setting an environment flag does not substitute for authorization. Current tenant context scopes ordinary retention. An installation-wide preview without `--tenant` lists individual tenant plans and requires a separate valid tenant plan for each apply. `--register-schedule` maps to the authorized, idempotent installation schedule operation. `purge-tenant --out` writes the reviewed or final report with counts and unresolved storage copies. Asynchronous operations can be checked by the scoped status command.

## Migration & Compatibility

Add Enterprise retention settings, API, worker registration and CLI without changing the Data Exit contracts. Retention is inactive until a tenant sets a period. Document schedule registration in upgrade notes.

## Risks & Impact Review

| Risk | Mitigation |
|---|---|
| A period is too short | Unset keeps records. Enforce the action-log floor and provide a CLI dry run and operation counts. |
| Purge targets a live tenant or misses an external copy | Require an explicit tenant and verify soft-delete before applying. Test inventory completeness and surface unresolved copies in the report. |
| Restore revives prior data | Follow the separate [restore procedure](../../GDPR/2026-11-16-gdpr-deployment-docs.md#6-backups-and-restore) and replay confirmed removals before reopening. |

## Implementation Plan

1. **Retention setup.** Add governance permission registration, per-class settings, validation, UI and audit. Test API round-trip, organization and tenant scope, and optimistic concurrency.
2. **Retention worker.** Add schedule, owner invocation, and API/CLI parity for preview, apply, schedule registration, and status. Test unset settings, paging, budgets, action-log age bounds, and DSR evidence retention.
3. **Tenant purge.** Add API and CLI over an inventory-based preview and confirmed apply. Verify installation superadmin authority, all-org scope, token expiry, concurrent suppression, successful cleanup, and failed or unresolved stores. Test a live tenant, a restored tenant after preview, and isolation from other tenants.

## Integration Coverage

Create self-contained fixtures and clean them up in `finally`.

| Test | Asserts |
|---|---|
| TC-PRIVACY-009 | Settings round-trip, all-org scope and concurrent edits. HTTP and CLI preview, apply, schedule registration, and status agree. Unset periods keep records, duplicate registration is idempotent, and a tenant-scoped operator cannot register the installation-wide schedule. |
| TC-PRIVACY-010 | Action-log retention enforces the 90-day floor and preserves DSR evidence according to its separate retention policy. |
| TC-PRIVACY-011 | API and CLI preview a soft-deleted tenant. Only authorized installation superadmins with all-org access can confirm apply. A live or restored tenant, stale token, missing confirmation, wrong tenant, and concurrent operation are refused. Successful purge removes inventoried rows and stored copies and leaves other tenants intact. |

### Requirements transferred to Data Exit

Subject release evidence in the owning specs covers the original cases from this carrier:

| Original cases | Required outcome and destination |
|---|---|
| TC-PRIVACY-001 | Export owned address, comment and attachment records, with a value-free DSR audit entry. |
| TC-PRIVACY-002 | Email-only export returns verified lookup records and lists related identity matches without exporting their rows until selected. |
| TC-PRIVACY-003 | Erasure preview writes no subject data and returns per-class counts. |
| TC-PRIVACY-004 | Anonymize a person with a linked deal, remove their files and audit snapshots, verify search misses the old name, and emit the completion event once. |
| TC-PRIVACY-005 | Erase staff access including sessions and credentials in every enabled Enterprise identity module. |
| TC-PRIVACY-006 | Refuse last protected-role and matching unsupported-driver cases with no changes. |
| TC-PRIVACY-007 | Repeating an applied run reports zero new mutations. A search outage leaves an incomplete run, and retry removes the pending index entries. |
| TC-PRIVACY-008 | Mode-specific denial and tenant/org isolation prevent unauthorized lookup or mutation. |
| TC-PRIVACY-012 | Workspace download, erasure preview, confirm, progress history and restricted evidence are available under the appropriate grants. |
| TC-PRIVACY-015 | A confirmed batch includes a clean deletion, a linked person anonymized under explicit fallback, and a protected-role refusal. The refused subject stays unchanged, mixed CLI results exit 2, the batch and child audit entries are recorded, and re-running reports zero newly applied changes. |
| TC-PRIVACY-017 | Data Exit verifies scoped decrypted tenant return, attachment bytes and safe paths, strict projections for return including omission of undeclared structured fields, credential and lookup-hash exclusion, external object isolation, and a visible incomplete manifest when a required source is unavailable. Test linked and pre-existing destinations and confirm that files outside the export root remain untouched. [Data Exit Kit](../2026-11-25-data-exit-kit.md) |

### Subject program closure

These test definitions are the [program closure gate](../../GDPR/2026-11-15-gdpr-ready-deployments-program.md#phasing). Implement them under the [Data Exit subject erasure plan](2026-12-08-data-exit-gdpr-subject-erasure.md#-implementation-plan). The Data Exit Kit owns tenant export verification, including scope, credential exclusions, archive containment and external-object manifest reporting.

| Test | Asserts |
|---|---|
| TC-PRIVACY-013 | **Tandem closure.** On an Enterprise build with all supported core, Enterprise, and official modules plus a reference downstream module enabled, a fixture person, portal user and staff user are seeded through the real APIs into every module holding personal data: CRM, sales and checkout, cart, forms, messages, channels, phone calls, workflows, AI assistant, staff, notifications, warranty, SSO, security, agent orchestrator. Export returns a section from each module. Erase apply ends `completed` with `notCovered` empty. Afterwards no seeded name, email or phone is returned by any list, detail or search API, and every legally retained order keeps only its allowlisted fields |
| TC-PRIVACY-014 | A fixture app module with an entity and no `privacy.ts` is enabled; the export report and erasure preview list it under `notCovered` by module ID, and destructive apply is blocked while coverage is unknown |
| TC-PRIVACY-016 | **Column-level residue scan.** Runs after `TC-PRIVACY-013`'s erase apply, in a closure job whose environment starts with `TENANT_DATA_ENCRYPTION=no`, so every column is readable to SQL. The seeded names, emails and phones carry a per-run marker. Through `withClient` the test reads every table of the `public` schema and every `text`, `varchar` and `jsonb` column with `col::text ILIKE '%<marker>%'`. A hit fails the test unless it matches a fixture-specific retained row and an explicitly permitted column or structured leaf path for its reported retention reason, or the table is an age-bounded operational table named with its window in the retention spec. Parse matching structured values to assert the exact permitted paths. As a negative control, temporarily seed the marker into a disallowed field of an otherwise legally retained row and assert that the scan flags it. The failure message names each table and column. This catches a column a handler forgot, which the table-level coverage check cannot see |

## Final Compliance Report — 2026-12-09

The subject request and tenant-export contracts are carried by the Data Exit specs. The remaining retention and purge implementation requires scoped tests, external-store coverage, and release validation under this spec.

## Changelog

### 2026-12-09

- Moved subject execution and tenant return to their Data Exit carriers. Kept scheduled retention, tenant purge, and the program test definitions.

### 2026-11-21
- Required external object coverage before declaring tenant export complete and narrowed the residue-scan exceptions to allowed fields on retained records.
- Hardened export destinations and specified default-deny tenant field projections and acceptance coverage.

### 2026-11-20
- Rewritten to minimal GDPR scope.
- Post-minimization review: batch erasure for periodic reviews, decrypted tenant export (Art. 28(3)(g)), erasure-register retention, and the column-level residue scan `TC-PRIVACY-016` in the closure gate.
