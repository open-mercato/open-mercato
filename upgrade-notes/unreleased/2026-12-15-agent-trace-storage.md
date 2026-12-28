---
pr: 12657
spec: .ai/specs/enterprise/agent-orchestrator/2026-10-21-otel-genai-trace-export.md
---

## Agent Orchestrator stores retention cursors and export outcomes per organization (#12657)

Pause export and retention workers and back up the affected `module_configs` rows before applying `Migration20261215120000`. Deploy the updated application and workers together. The migration copies valid retention positions to `agent_trace_content_retention_cursors` and deletes the old cursor and `otel_export_health` entries. Invalid cursors restart from the beginning. Organization health starts empty and fills as deliveries and test spans reach `agent_trace_exports`. Rolling back drops both tables without restoring old entries.

- In `lib/trace/contentRetention`, replace `createModuleConfigTraceContentRetentionCursorStore(container)` with `createTraceContentRetentionCursorStore(em)`. Remove uses of `TRACE_CONTENT_RETENTION_WINDOW_DAYS`, `TRACE_CONTENT_RETENTION_CURSOR_CONFIG_PREFIX` and `traceContentRetentionCursorConfigName`. The sweep resumes from its stored position.
- In `lib/trace/otel/exportHealth`, pass `{ tenantId, organizationId }` to `readOtelExportHealth`. Replace `recordOtelExportHealth` and `OtelExportHealthUpdate` with `recordOtelExportOutcome(container, outcome)` and `OtelExportOutcome`. Include scope, run ID (null for test spans) and destination kind. Remove references to `OTEL_EXPORT_HEALTH_CONFIG_NAME` and the unused `OTEL_EXPORT_CONTENT_ERRORS.unavailable` member from `commands/otelExport`.
- Auto-approval settings now return `updatedAt`. Use `buildUpsertOptimisticLockHeader(updatedAt)` when saving, including null for a first save. Refresh after a 409. Writes now use the audited, undoable `agent_orchestrator.autoApprovalPolicy.update` command.
