---
pr: 12799
---

## Agent Orchestrator: encrypted process subject facets, decrypted KPI reads, span length limits (#12799)

Adds migration `Migration20261216180000_process_instance_subject_facets_encryption` (encryption-map backfill only, no schema change).

- `process_instances.subject_facets` (the free-form display extras such as `subjectParty` and `ownerLabel`) is now encrypted at rest under the `agent_orchestrator:process_instance` encryption map. The migration appends the `subject_facets` rule to every tenant that already has active encryption maps; new tenants get it at setup.
- Existing rows are not rewritten by the migration and stay plaintext (still readable) until their facets change, or until an operator runs `yarn mercato entities rotate-encryption-key --tenant <tenantId>` (no old key: encrypt mode seals plaintext values of mapped fields).
- Process KPI insights now decrypt what they read: "top correction reasons" groups the decrypted reasons of the most recent 500 corrections in the window (previously grouped ciphertext when tenant encryption was on), and case facets used for segment insights and SLA due dates are decrypted per row.
- `POST /api/agent_orchestrator/trace/ingest` rejects a span whose `name` or `externalSpanId` is longer than 200 characters with `422 Invalid trace payload` instead of failing at the database with a 500. Adapters that send longer values must truncate them.
- `agent_orchestrator.runs.complete` and `agent_orchestrator.runs.fail` now require `ctx.auth.tenantId` and `ctx.selectedOrganizationId` and only load a run in that scope. Callers that build the context with `buildCommandContext` are unaffected.
- Recording a correction and drafting its eval case is now one transaction: a failed draft no longer leaves a correction without its eval case.
