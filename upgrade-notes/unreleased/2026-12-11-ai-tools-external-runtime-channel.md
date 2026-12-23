---
spec: .ai/specs/2026-12-11-ai-tools-external-runtime-channel.md
---

## AI tools gain an `external-runtime` channel

No database migration. `McpToolContext.channel` (and `ToolExecutionChannel`, `McpAuditChannel`) gain the value `'external-runtime'`, and `McpAuditPrincipal` gains `'external_runtime'`. Code that switches exhaustively over the channel should treat an unknown channel like a non-agent channel. Existing tools are not callable on the new channel unless they opt in with `external: { expose: true, subjectArg | subjectFree }`; see `apps/docs/docs/framework/ai-assistant/mcp.mdx` → "External agent runtime channel".
