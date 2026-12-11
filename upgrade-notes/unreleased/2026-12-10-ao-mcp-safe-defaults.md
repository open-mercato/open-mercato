---
pr: 12234
spec: .ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-invocation-access-and-identity-binding.md
---

## Safe defaults for Agent Orchestrator tool ACL and MCP mutation mode (#12234)

**Behaviour change (no database migration).** Emergency Security Exception steps 1–3 [waived by @kmrosiek](https://github.com/open-mercato/open-mercato/pull/12234#issuecomment-7615318447).

1. **`OM_AGENT_TOOL_ACL_MODE` defaults to `intersect` across all environments (`dev`, `test`, `prod`).**
   - Unset or malformed `OM_AGENT_TOOL_ACL_MODE` values now resolve to `intersect` instead of `caller` everywhere. `summarizeAgentPrincipal` (`GET /api/agent_orchestrator/agents` and `/agents/:id`) also reflects `resolveToolAclMode(entry)`.
   - **Fail-closed for missing declared principals:** When `mode === 'intersect'` and an agent declares `principal` (`defineAgent({ principal })` or `GOVERNANCE.json`), a missing or disabled `AgentPrincipal` in the organization now fails closed with `409 agent_principal_missing` (`AgentPrincipalMissingError`) even when `principal.required` is omitted — preventing silent escalation to the caller's (e.g., superadmin) ACL.
   - **Explicit fallback for agents without a declared principal:** When no `principal` is declared, `intersect` falls back to caller ACL with a deduplicated per-agent `logger.warn` and records additive `effective_mode: 'caller'` and `fallback_reason: 'no_principal'` in `run.manifest` (`om.tool_acl`), surfaced in the Trace inspector (`RunManifestCard`).
   - **OpenCode file agents:** Because OpenCode cannot enforce `intersect`, any file agent declaring `principal` without explicit `toolAcl: 'caller'` that targets OpenCode (e.g. `artifact` outcome or `OM_AGENT_FILE_AGENT_RUNTIME=opencode`) is skipped at registration.
   - **Action:** Run `yarn mercato agent_orchestrator principals:sync` for every organization that runs agents declaring `principal`, or explicitly set `principal.toolAcl: 'caller'` / `OM_AGENT_TOOL_ACL_MODE=caller` where caller-only tool access is intended.

2. **`OM_MCP_MUTATION_MODE` defaults to `approval` across all environments.**
   - Extends `#12135` from `NODE_ENV=production` to every environment (`dev`, `test`, `prod`), closing the `NODE_ENV` mismatch where standalone `mercato ai_assistant mcp:serve-http` or `mcp:serve` processes could run in `direct` mode while `next start` ran in `approval` mode.
   - **Action:** Set `OM_MCP_MUTATION_MODE=direct` (or `--mutation-mode direct`) in local dev `.env` or deployments that intentionally allow unattended MCP writes / Code Mode `execute`, or `OM_MCP_MUTATION_MODE=deny` for read-only MCP servers.

3. **Startup diagnostic warning for overly broad `MCP_SERVER_API_KEY`.**
   - `mcp:serve-http` now checks the configured transport key (`MCP_SERVER_API_KEY`, else `MCP_SERVER_API_KEY_FILE` / `MCP_API_KEY_FILE`) at startup and logs a non-blocking `logger.warn` (with only `{ source, isSuperAdmin, hasWildcard }` — never the secret, key id, or prefix) if the key holds `isSuperAdmin` or the global `*` wildcard for `tools/list`.
   - **Action:** No breaking impact; optionally scope `MCP_SERVER_API_KEY` to least-privilege roles required for `tools/list`.
