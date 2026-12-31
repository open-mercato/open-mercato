# Execution Plan: MCP Transport Auth Audit Hardening (`G41`)

- **Branch:** `fix/mcp-transport-auth-audit-g41`
- **Base branch:** `main`
- **Source doc:** `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`
- **Engine:** `om-auto-create-pr`

## Goal

Record verified-key `tenant_inactive` rejections in `access_logs` (`ai_assistant.mcp_transport_auth`) on `mcp:serve-http` and rate-limit DB writes in `recordMcpTransportAuthFailure` per `(mcpServer, reason, apiKeyId)` so bursts cannot exhaust `AccessLogService`'s per-tenant pending write tracker, while keeping unauthenticated rejections (`api_key_missing`, `invalid_or_expired`, `throttled`, and `mcp:dev`) out of the database.

## Scope

- `packages/ai-assistant/src/modules/ai_assistant/lib/http-api-key-auth.ts` — allow `onReject` to receive the bcrypt-verified `ApiKey` record strictly on `'tenant_inactive'` (never on `'invalid_or_expired'` or `'throttled'`) and await it safely before sending the HTTP response.
- `packages/ai-assistant/src/modules/ai_assistant/lib/mcp-audit.ts` — extend `McpTransportAuthAuditReason` with `'tenant_inactive'`, add fixed-window rate-limiting (`createTransportAuthFailureRecorder`) per `(mcpServer, reason, apiKeyId)` with `suppressedCount` preserved in audit `context` and failure warn logs while always incrementing `om.mcp.transport_auth.rejected`.
- `packages/ai-assistant/src/modules/ai_assistant/lib/http-server.ts` — route `'tenant_inactive'` with verified `ApiKey` to `recordMcpTransportAuthFailure` instead of `logTransportAuthRejection`.
- Unit tests: `http-api-key-auth.test.ts`, `mcp-audit.test.ts`, `http-server.audit.test.ts`.
- Docs: `packages/ai-assistant/AGENTS.md`, `apps/docs/docs/framework/ai-assistant/mcp.mdx`, `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`.

### Non-goals

- Do not touch `@open-mercato/core` `api_keys` (`findApiKeyBySecret` `expired`/`revoked` distinction stays a follow-up).
- Do not modify `mcp-dev-server.ts` (confirmed all 4 rejection branches have no bcrypt-verified DB `ApiKey` record).
- Do not touch `agent_orchestrator` or `workflows`.

## Implementation Plan

### Phase 1: Transport auth audit & rate-limit implementation

- **1.1** Pass verified `ApiKey` on `tenant_inactive` via `onReject` in `http-api-key-auth.ts` and route it to `recordMcpTransportAuthFailure` in `http-server.ts`.
- **1.2** Add `'tenant_inactive'` to `McpTransportAuthAuditReason` and add fixed-window DB-write rate limiting with `suppressedCount` in `mcp-audit.ts`.

### Phase 2: Tests and documentation

- **2.1** Update and add unit tests in `http-api-key-auth.test.ts`, `mcp-audit.test.ts`, and `http-server.audit.test.ts`.
- **2.2** Update `packages/ai-assistant/AGENTS.md`, `apps/docs/docs/framework/ai-assistant/mcp.mdx`, and `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`.

### Phase 3: Validation and PR review

- **3.1** Run scoped `@open-mercato/ai-assistant` unit tests and package typecheck/build.
- **3.2** Run `om-auto-review-pr` pass, address any actionable findings, and finalize the PR.

## Risks

- **Double-counting telemetry metric:** avoided by routing `tenant_inactive` exclusively to `recordMcpTransportAuthFailure` (which already increments `om.mcp.transport_auth.rejected`), falling back to `logTransportAuthRejection` only if `verifiedApiKey` were unexpectedly absent.
- **Record leakage on unverified keys:** avoided by capturing and forwarding `verifiedApiKey` strictly inside the post-bcrypt `tenant_inactive` branch.
- **Async callback timing / failure:** `authenticateHttpApiKey` awaits `onReject` inside a `try/catch` before sending the unchanged 401/429 response so audit writes stay bounded (500 ms) and never drop or alter HTTP responses.
- **Conflict with PR #14211:** diff hunks checked against PR #14211 — disjoint regions in `http-server.ts`, `http-server.audit.test.ts`, and `mcp.mdx`.

## Progress

PR: #14353

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Transport auth audit & rate-limit implementation

- [x] 1.1 Pass verified `ApiKey` on `tenant_inactive` via `onReject` in `http-api-key-auth.ts` and route it to `recordMcpTransportAuthFailure` in `http-server.ts` — 488942dc831
- [x] 1.2 Add `'tenant_inactive'` to `McpTransportAuthAuditReason` and add fixed-window DB-write rate limiting with `suppressedCount` in `mcp-audit.ts` — 488942dc831

### Phase 2: Tests and documentation

- [x] 2.1 Update and add unit tests in `http-api-key-auth.test.ts`, `mcp-audit.test.ts`, and `http-server.audit.test.ts` — 1fd241bb494
- [x] 2.2 Update `packages/ai-assistant/AGENTS.md`, `apps/docs/docs/framework/ai-assistant/mcp.mdx`, and `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md` — bf274b5e159

### Phase 3: Validation and PR review

- [x] 3.1 Run scoped `@open-mercato/ai-assistant` unit tests and package typecheck/build — 1fd241bb494
- [x] 3.2 Run `om-auto-review-pr` pass, address any actionable findings, and finalize the PR — 5d7cd6ac5a8 (0 blockers/majors/minors)
