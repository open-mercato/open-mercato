# Execution Plan: MCP Tool Call Default Core Retention

## Goal

Give `ai_assistant.mcp_tool_call` default 7-day (core) retention in `AccessLogService` without coupling `@open-mercato/core` to `@open-mercato/ai-assistant`, add startup/config validation logging for `AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA`, and update `.env.example`, template sync, and retention documentation.

## Scope

- `packages/shared/src/lib/db/accessLogCoreKinds.ts` — shared registry for module-contributed default core access-log resource kinds (`registerDefaultCoreAccessLogResourceKinds`, `getDefaultCoreAccessLogResourceKinds`, `resetDefaultCoreAccessLogResourceKindsForTests`).
- `packages/ai-assistant/src/modules/ai_assistant/di.ts` — register `MCP_AUDIT_RESOURCE_KIND` (`ai_assistant.mcp_tool_call`) in `register(container)`.
- `packages/core/src/modules/audit_logs/services/accessLogService.ts` — include registered default core kinds dynamically in `resolveCoreResourceKinds()` and rotation, log effective retention configuration once on initialization via `createLogger('audit_logs')`, and emit `logger.warn` for malformed `AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA` tokens while preserving permissive parsing.
- `apps/mercato/.env.example` and `packages/create-app/template/.env.example` (via `yarn template:sync:fix`).
- `apps/docs/docs/user-guide/audit-logs.mdx` and `apps/docs/docs/framework/ai-assistant/mcp.mdx` (Retention section and Environment variables table).
- Unit tests in `packages/core/src/modules/audit_logs/services/__tests__/accessLogService.coreKinds.test.ts` and `packages/enterprise/src/modules/database_usage/lib/__tests__/retentionResolver.test.ts`.

### Non-goals

- Do NOT edit Docker Compose files.
- Do NOT edit `/backend/audit-logs` UI or i18n files.
- Do NOT change `tool-executor.ts` or `pending-action-executor.ts`.
- Do NOT move `access_logs` rotation to a scheduled worker or touch `action_logs` retention.
- Do NOT touch the "Execution identity" paragraph in `apps/docs/docs/framework/ai-assistant/mcp.mdx`.

## Implementation Plan

- **Phase 1: Core Access-Log Resource Kind Registry & Validation Logging**
  - Add shared registry in `packages/shared` and register `ai_assistant.mcp_tool_call` from `ai_assistant` DI registrar.
  - Update `AccessLogService` to resolve core resource kinds dynamically (avoiding import-order capture), log effective retention config once, and warn on malformed extra tokens.
- **Phase 2: Environment Templates & Documentation**
  - Update `apps/mercato/.env.example` and sync `packages/create-app/template/.env.example`.
  - Update `audit-logs.mdx` and `mcp.mdx` with default 7-day retention and multi-process env consistency warning.
- **Phase 3: Unit Tests & Validation**
  - Update and add unit tests for dynamic core kind registration, retention resolution, startup config logging, and malformed extra-kind warnings.
  - Run full validation gate.

## Risks

- Import/initialization order across Next.js app, `mcp:serve-http`, `mcp:dev`, `mcp:serve`, and workers: mitigated by resolving default core kinds dynamically in `resolveCoreResourceKinds()` and `AccessLogService.performRotation()` instead of freezing at module import time.

## Progress
PR: #12146

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core Access-Log Resource Kind Registry & Validation Logging

- [x] 1.1 Add shared default core access-log resource kind registry and register ai_assistant.mcp_tool_call in ai_assistant DI — a570215a00
- [x] 1.2 Update AccessLogService to resolve registered core kinds dynamically, log effective retention config once, and warn on malformed extra kinds — a570215a00

### Phase 2: Environment Templates & Documentation

- [x] 2.1 Update apps/mercato/.env.example and sync create-app template — 35f69d83aa
- [x] 2.2 Update audit-logs.mdx and mcp.mdx retention documentation — 35f69d83aa

### Phase 3: Unit Tests & Validation

- [x] 3.1 Update and add unit tests for dynamic core kinds, config logging, and malformed extra-kind warnings — a1cc721f6a
- [x] 3.2 Run full validation gate — verified (exit 0)
