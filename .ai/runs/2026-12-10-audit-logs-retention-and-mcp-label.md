# Execution Plan: Access Log Retention Notice & MCP Tool Call Label

## Goal

Surface the effective Access Log retention policy in the `/backend/audit-logs` Access Log tab UI (sourced from `resolveAccessLogRetentionConfig()`) and add the missing localized `ai_assistant.audit.resources.mcp_tool_call.label` translation across all 5 locales.

## Scope

- `packages/core/src/modules/audit_logs/api/audit-logs/access/route.ts` — expose additive `retention` metadata (`coreRetentionDays`, `nonCoreRetentionHours`, `coreResourceKinds`) in the response, Zod schema, and OpenAPI doc.
- `packages/core/src/modules/audit_logs/backend/audit-logs/page.tsx` & `packages/core/src/modules/audit_logs/components/AccessLogsTable.tsx` — render a compact, DS-compliant `<Alert status="information" style="lighter" size="xs">` notice above the Access Log table when retention metadata is present.
- `packages/core/src/modules/audit_logs/i18n/{de,en,es,ko,pl}.json` — add localized retention notice strings.
- `packages/ai-assistant/src/modules/ai_assistant/i18n/{de,en,es,ko,pl}.json` — add `ai_assistant.audit.resources.mcp_tool_call.label`.
- `packages/core/src/modules/audit_logs/api/__tests__/access.route.test.ts` & `packages/core/src/modules/audit_logs/components/__tests__/AccessLogsTable.details.test.tsx` — add unit/component test coverage.

## Non-goals

- Modifying `DEFAULT_CORE_RESOURCE_KINDS` or `accessLogService.ts` retention/rotation logic.
- Editing Docker Compose files, `.env.example`, `tool-executor.ts`, `pending-action-executor.ts`, or `apps/docs/`.
- Adding DB-backed retention settings UI.

## Implementation Plan

### Phase 1: API retention metadata

- 1.1 Expose `retention` on `GET /api/audit_logs/audit-logs/access` and update `access.route.test.ts`.

### Phase 2: UI retention notice & localized MCP label

- 2.1 Add `ai_assistant.audit.resources.mcp_tool_call.label` across all 5 `ai_assistant` locale files.
- 2.2 Add retention notice i18n keys across all 5 `audit_logs` locale files and render the retention `<Alert>` in `AccessLogsTable` / `AuditLogsPage` with component tests.

## Risks

- Existing i18n sync/usage/value checks (`yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, `yarn i18n:check-usage`) require exact key parity and alphabetical sorting across all 5 locales.

## Progress

PR: #12145

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: API retention metadata

- [x] 1.1 Expose `retention` on `GET /api/audit_logs/audit-logs/access` and update `access.route.test.ts` — e14b4e7530

### Phase 2: UI retention notice & localized MCP label

- [x] 2.1 Add `ai_assistant.audit.resources.mcp_tool_call.label` across all 5 `ai_assistant` locale files — f150d1f12b
- [x] 2.2 Add retention notice i18n keys across all 5 `audit_logs` locale files and render the retention `<Alert>` in `AccessLogsTable` / `AuditLogsPage` with component tests — 3219cbb39a
