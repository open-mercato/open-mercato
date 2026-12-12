# Capability: data-exit-run

Lets authorized administrators export all data of one organization or a whole tenant into standalone ZIP archives, from the backend or the CLI.

## Requirement: Queue a tenant-scope export
The system SHALL create a data exit run and enqueue it in the background when a user with `data_exit.export_tenant` submits a tenant-scope export.

### Scenario: A tenant export is submitted
- WHEN a user with `data_exit.export_tenant` submits a tenant-scope export
- THEN a `data_exit_runs` row is created in `queued` (or `scheduled` when `scheduledFor` is in the future), a background job is enqueued, and the API returns `202 { runId, progressJobId }`

Source: .ai/specs/enterprise/2026-11-25-data-exit-kit.md

## Requirement: Write module data into size-capped ZIP parts
The system SHALL write every included module's data into ZIP parts no larger than `partSizeBytes` and finish with a manifest.

### Scenario: A run executes
- WHEN a run executes
- THEN every included module produces entries under `modules/<moduleId>/…` in parts no larger than `partSizeBytes` (a single file larger than the cap gets a dedicated oversize part flagged in the manifest), and the last part carries `manifest.json`

Source: .ai/specs/enterprise/2026-11-25-data-exit-kit.md

## Requirement: Export encrypted data as stored
The system SHALL export encrypted columns exactly as stored in encrypted mode and never write key material.

### Scenario: An encrypted-mode run
- WHEN `mode = 'encrypted'`
- THEN encrypted columns are exported exactly as stored, `encryption/maps.json` lists the active encryption maps, and no key material is ever written

Source: .ai/specs/enterprise/2026-11-25-data-exit-kit.md

## Requirement: Export decrypted data only with explicit permission
The system SHALL read rows through the decryption helpers in plain mode and require `data_exit.export_plain`.

### Scenario: A plain-mode run
- WHEN `mode = 'plain'`
- THEN rows are read through the decryption helpers and the caller must hold `data_exit.export_plain`

Source: .ai/specs/enterprise/2026-11-25-data-exit-kit.md

## Requirement: Resume an interrupted run
The system SHALL resume an interrupted run from its last checkpoint instead of starting over.

### Scenario: The worker dies mid-run
- WHEN the worker dies mid-run
- THEN re-enqueueing resumes from the last sealed part's checkpoint and already uploaded parts are kept

Source: .ai/specs/enterprise/2026-11-25-data-exit-kit.md

## Requirement: Estimate an export without writing
The system SHALL return per-module estimates for a dry run without writing anything.

### Scenario: A dry run is requested
- WHEN `dryRun` is requested
- THEN per-module estimates `{ records, files, bytes, exact }` are returned and nothing is written

Source: .ai/specs/enterprise/2026-11-25-data-exit-kit.md

## Requirement: Stay inert when the module is disabled
The system SHALL expose no data exit surface and execute no module declarations when `data_exit` is not enabled.

### Scenario: data_exit is not enabled
- WHEN `data_exit` is not enabled
- THEN no route, page, worker, schedule or menu item exists, and modules' `data-exit.ts` files are never executed

Frozen by: `packages/core/src/__tests__/module-decoupling.test.ts` — "modules boot without data_exit"

Source: .ai/specs/enterprise/2026-11-25-data-exit-kit.md

## Requirement: Expire old run archives without deleting erasure certificates
The system SHALL delete expired export archive files (`kind` in `'scope' | 'subject'`) after the configured retention window, expire unapproved `pending_approval` erasure runs after 72h, scrub stale `incomplete` erasure identifiers after 30 days, and expire completed erasure report payloads according to their separate evidence policy.

### Scenario: Archive expiry sweeper runs with export, pending-approval, and completed erasure runs present
- WHEN the `data_exit:expire` worker runs
- THEN expired `'scope'` and `'subject'` export ZIP parts are removed and marked `expired`, overdue `pending_approval` runs transition to `expired` with `identifiers` scrubbed, and unexpired erasure certificates remain available under erasure ACLs. The separate evidence retention rule removes expired report payloads

Frozen by: `packages/enterprise/src/modules/data_exit/__tests__/sweeps.test.ts` — characterize scoped and subject export expiry before extending the sweeper

Source: .ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md
