---
spec: .ai/specs/enterprise/2026-12-10-elevenlabs-voice-agents-integration.md
---

## Agent Orchestrator external tool gateway

No database migration. Additive only.

- New DI service `agentExternalToolGateway` (`AGENT_EXTERNAL_TOOL_GATEWAY_DI_KEY`) in `agent_orchestrator`: `execute({ runId, toolName, args, allowedTools, idempotencyKey, scope })` runs an allow-listed AI tool with `external.expose` on the `external-runtime` channel for a run in `waiting_external`, as the run's agent principal, and returns `{ ok: true, result } | { ok: false, error }` with safe codes only.
- Exported from `@open-mercato/enterprise/modules/agent_orchestrator`: `createAgentExternalToolGateway` and the types `AgentExternalToolGateway`, `AgentExternalToolRequest`, `AgentExternalToolResult`, `AgentExternalToolScope`, `AgentExternalToolSubject`, `AgentExternalToolErrorCode`.
- Each call writes an `MCP tool call` audit row (`channel: external-runtime`), a `tool` span plus `AgentToolCall` on the run, and `agent_orchestrator.run.progress` events. A repeated idempotency key on the same run returns the stored result without running the tool again.
- Write tools still need `external.allowMutation` and an explicit `OM_MCP_MUTATION_MODE=direct`. Tool calls need an enabled agent principal; without one they are refused with `agent_principal_missing`.
- Tool calls are limited per run to `OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE` (default 30) through the shared `rateLimiterService`; replays of an idempotency key do not count. Over the limit the gateway answers `RATE_LIMITED` (`RATE_LIMIT_UNAVAILABLE` when a registered limiter fails).
- `loadPrincipalAcl` in `lib/identity/resolveEffectiveToolAcl.ts` is now exported.
