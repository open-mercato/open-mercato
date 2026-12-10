# Execution Plan: Propagate MCP Audit Correlation to action_logs

Source doc: `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`

## Goal

Propagate MCP / `/tools/execute` and pending-action audit correlation (`correlationId`, `apiKeyId`, `pendingActionId`, `requestedByUserId`, `channel`) into `action_logs` via `withAuditCorrelation` for in-process `CommandBus` writes, without changing `access_logs` retention or cross-process HTTP Code Mode behavior.

## Scope

- `packages/shared/src/lib/ai/tool-types.ts` — allow optional `pendingActionId`, `requestedByUserId`, and `channel` on `McpToolAuditCorrelation` so direct `tool-executor` calls can populate `auditCorrelation` cleanly.
- `packages/ai-assistant/src/modules/ai_assistant/lib/pending-action-executor.ts` — wrap `tool.handler(...)` in `executePendingActionConfirm` with `withAuditCorrelation(...)` passing non-empty `correlationId`, `apiKeyId`, `pendingActionId`, `requestedByUserId`, and `channel`.
- `packages/ai-assistant/src/modules/ai_assistant/lib/tool-executor.ts` — wrap `tool.handler(...)` in `executeTool` with `withAuditCorrelation(...)` when correlation context is present, and populate `handlerContext.auditCorrelation` consistently.
- Unit tests in `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/` for both executors (ambient correlation, cleanup on success/error, omission of null/empty fields, and `CommandBus` `action_logs` persistence).
- Integration test coverage in `packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-MCP-APPROVAL-015-approval-flow.spec.ts` (when appropriate).
- Documentation updates in `apps/docs/docs/framework/ai-assistant/mcp.mdx` and `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`.

## Non-goals

- Do NOT change `access_logs` retention, `AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA`, Docker Compose, or `action_logs` retention/pruning.
- Do NOT implement cross-process HTTP correlation header forwarding for Code Mode `api.request()`.

## Implementation Plan

### Phase 1: Propagate audit correlation in executors and types

- **1.1** Update `McpToolAuditCorrelation` in `packages/shared/src/lib/ai/tool-types.ts` so `pendingActionId`, `requestedByUserId`, and `channel` are optional/nullable as needed for direct tool calls.
- **1.2** Wrap `tool.handler(...)` with `withAuditCorrelation(...)` in `packages/ai-assistant/src/modules/ai_assistant/lib/pending-action-executor.ts`.
- **1.3** Wrap `tool.handler(...)` with `withAuditCorrelation(...)` and populate `handlerContext.auditCorrelation` in `packages/ai-assistant/src/modules/ai_assistant/lib/tool-executor.ts`.

### Phase 2: Tests

- **2.1** Add unit tests for `pending-action-executor.ts` verifying ambient correlation propagation, cleanup, omission of null/empty fields, and `CommandBus` persistence.
- **2.2** Add unit tests for `tool-executor.ts` verifying ambient correlation propagation, cleanup, omission of null/empty fields, and `CommandBus` persistence.
- **2.3** Check and update integration test coverage in `TC-AI-MCP-APPROVAL-015-approval-flow.spec.ts` if appropriate.

### Phase 3: Documentation and spec updates

- **3.1** Update `apps/docs/docs/framework/ai-assistant/mcp.mdx` to document in-process `action_logs` correlation propagation and the cross-process HTTP Code Mode boundary.
- **3.2** Update `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md` to reflect that raw MCP / pending-action `withAuditCorrelation` propagation is implemented.

## Risks

- Changing `McpToolAuditCorrelation` must remain backward compatible with existing `pending-action-executor.ts` consumers and tests (`route.test.ts`).
- `withAuditCorrelation` must never overwrite explicit `ctx.auditCorrelation` on `CommandBus` or break Agent Orchestrator attribution.

## Progress

PR: #12143

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Propagate audit correlation in executors and types

- [x] 1.1 Update McpToolAuditCorrelation in tool-types.ts — 105c0ed3fd
- [x] 1.2 Wrap tool.handler with withAuditCorrelation in pending-action-executor.ts — 105c0ed3fd
- [x] 1.3 Wrap tool.handler and populate auditCorrelation in tool-executor.ts — 105c0ed3fd

### Phase 2: Tests

- [x] 2.1 Add unit tests for pending-action-executor audit correlation — 85e40b0e0d
- [x] 2.2 Add unit tests for tool-executor audit correlation — 85e40b0e0d
- [x] 2.3 Verify or update integration test coverage — 85e40b0e0d

### Phase 3: Documentation and spec updates

- [x] 3.1 Update mcp.mdx documentation — 688975efe2
- [x] 3.2 Update 2026-10-21-mcp-tool-exposure-parity-and-audit.md spec — 688975efe2
