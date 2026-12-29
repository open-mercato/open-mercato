# Capability: data-exit-subject-erasure

Lets authorized Enterprise administrators preview, submit, approve, retry, and certify irreversible GDPR Art. 17 subject anonymization and permanent hard deletion over per-module `privacy.ts` drivers.

## Requirement: Preview subject anonymization or permanent hard deletion
The system SHALL execute a three-stage (`dependant` → `root` → `post_erase`) dry-run preview across all registered per-module `privacy.ts` drivers returning per-class, per-table counts, per-subject blockers, and a 15-minute `planHash` without mutating any data.

### Scenario: Strict hard-delete preview surfaces legal-retention blocker
- WHEN a user with `data_exit.subject_delete` previews `mode: 'hard_delete'` with `hardDeletePolicy: 'strict'` for a CRM person who has a paid, invoiced order
- THEN the response returns HTTP 200 with `canApply: false`, lists `sales_orders` and `sales_invoices` under `blockers` with `subject`, `reason: 'legal_retention'`, and `canFallbackAnonymize: true`, and mutates zero database rows, files, or search documents

### Scenario: Clean-slate hard-delete preview succeeds
- WHEN a user with `data_exit.subject_delete` previews `mode: 'hard_delete'` with `hardDeletePolicy: 'strict'` for a CRM person with addresses, comments, custom fields, and attachments but no deals or orders
- THEN the response returns HTTP 200 with `canApply: true`, empty `blockers`, per-table `action: 'delete'` counts across `dependant`, `root`, and `post_erase` module drivers (`entities`, `attachments`, `audit_logs`, `query_index`, `search`), `notCovered` modules, and a `planHash` valid for 15 minutes

Source: .ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md

## Requirement: Execute subject anonymization asynchronously via Data Exit runner over per-module drivers
The system SHALL validate confirmed targets, queue and orchestrate irreversible in-place PII anonymization across all enabled per-module `privacy.ts` drivers (`lockSubject` → `dependant` → `root` → `post_erase`), scrub raw lookup identifiers on terminal completion, and produce a minimized Erasure Certificate.

### Scenario: Anonymize a person with a sole-person deal and paid order
- WHEN a user with `data_exit.subject_anonymize` submits a valid preview `planHash` and typed confirmation for `mode: 'anonymize'`
- THEN the API returns `202 { runId, progressJobId }`; the Enterprise runner invokes each module's own `PrivacyHandler`: `customers` scrubs `customer_entities` and `customer_people` in place (`anonymized_at` set) and hard-deletes addresses/comments/activities, `sales` reduces the paid order to its Art. 17(3)(b) allowlisted buyer block, and each `post_erase` module driver executes its own cleanup (`entities` hard-deletes custom fields, `attachments` deletes non-retained files, `audit_logs` strips pre-existing `action_logs` snapshots with `stripped_at` set, `query_index` and `search` purge old PII and re-index anonymized placeholders); the runner then scrubs `subject_request.identifiers` and marks the run `completed` with a downloadable minimized `erasure-certificate.json` (scoped identifiers only, no `maskedLabel`)

Source: .ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md

## Requirement: Execute permanent hard deletion ("once and for all") asynchronously via Data Exit runner over per-module drivers
The system SHALL orchestrate per-module `privacy.ts` drivers to physically delete all owned rows, custom field values, owned attachments, and search/query/vector index documents without rebuilding `deletedRefs`, while refusing blocked subjects under `strict` policy and selectively escalating only blocked subjects' roots under `fallback_anonymize`.

### Scenario: Strict hard delete refuses blocked subject before any write
- WHEN a user submits `mode: 'hard_delete'`, `hardDeletePolicy: 'strict'` for a subject whose pre-flight check finds a `legal_retention`, `open_case`, `protected_role_floor`, or `handler_unsupported` blocker
- THEN the run is refused (`422` at submission or terminal `refused` at worker pre-flight) with zero rows deleted, zero accounts locked, raw `identifiers` scrubbed, and a `data_exit.subject_erasure.refused` audit entry

### Scenario: Clean-slate hard delete removes all rows, files, and search entries
- WHEN a user with `data_exit.subject_delete` submits `mode: 'hard_delete'` for a subject with zero blockers
- THEN `dependant` and `root` module drivers physically delete every owned row (including `customer_users` and `customer_entities`), `data_exit`'s own `dataExitPrivacyHandler` purges prior `kind = 'subject'` export ZIPs, and `post_erase` module drivers physically purge `custom_field_values` (`entities`), `attachments` rows + blobs (`attachments`), `action_logs` snapshots (`audit_logs`), and `entity_indexes` / `search_tokens` / Meilisearch / vector documents (`query_index`, `search`) without rebuild; the run completes with a access-controlled `erasure-certificate.json`

### Scenario: Multi-subject fallback_anonymize escalates only the blocked subject
- WHEN a user submits `mode: 'hard_delete'`, `hardDeletePolicy: 'fallback_anonymize'` for Subject A (has a paid order under `legal_retention`) and Subject B (no orders or deals)
- THEN Subject B is physically hard-deleted across all module drivers, Subject A's unblocked rows (cart, addresses) are physically hard-deleted while Subject A's root driver receives `mode: 'anonymize'` escalation so the retained order link stays valid, and the certificate records per-subject escalation accurately

Source: .ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md

## Requirement: Recover partial per-module driver failures idempotently
The system SHALL record committed receipts, checkpoint work per driver and subject, and retry failed, incomplete and newly unblocked work. Cleanup consumes new receipts and completed mutations remain applied.

### Scenario: Search provider outage during erasure
- WHEN Meilisearch is unavailable when `search`'s `post_erase` driver (`searchPrivacyHandler.postErase`) runs
- THEN domain erasures and other `post_erase` drivers (`entities`, `attachments`, `audit_logs`, `query_index`) complete normally, `searchPrivacyHandler.postErase` returns its failed ref IDs under `pending`, its `DataExitRunItem` (`privacy:search.indexes`) is marked `incomplete`, the run finishes as `incomplete`, and calling `POST /api/data_exit/runs/{id}/retry` after Meilisearch recovers re-runs ONLY `privacy:search.indexes` with its saved `pending` refs and transitions the run to `completed`

Source: .ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md

## Requirement: Enforce optional two-person approval for erasure runs
The system SHALL hold API, UI and CLI erasure runs in `pending_approval` (72-hour TTL) until a second distinct user holding `data_exit.subject_erasure_approve`, the matching erasure mode feature, and matching organization/tenant scope approves them when `data_exit.requireTwoPersonErasureApproval` is enabled.

### Scenario: Self-approval or narrower-org approval is rejected
- WHEN `data_exit.requireTwoPersonErasureApproval` is `true` and either the requester OR an approver lacking the run's tenant/org scope or mode feature calls `POST /api/data_exit/runs/{id}/approve`
- THEN the API returns HTTP `403` and the run remains `pending_approval`

### Scenario: Unapproved run expires cleanly and scrubs identifiers
- WHEN a `pending_approval` run passes its 72-hour `approvalExpiresAt` deadline without approval
- THEN the `data_exit:expire` sweeper transitions it to `expired` and scrubs raw `subject_request.identifiers`

Source: .ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md
