# Execution Plan — AO/MCP Safe Defaults Hardening

- **Branch:** `fix/ao-mcp-safe-defaults`
- **Base branch:** `main`
- **Owner:** `kmrosiek`
- **Source doc:** `.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-invocation-access-and-identity-binding.md`, `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`

## Goal

Enforce safe security defaults across Agent Orchestrator Tool ACL and MCP servers consistently across all environments: default `OM_AGENT_TOOL_ACL_MODE` to `intersect` everywhere, fail closed when a declared agent principal is missing in `intersect` mode while surfacing undeclared-principal `caller` fallbacks explicitly in `run.manifest` (`om.tool_acl`) and the Trace UI, warn on startup when `MCP_SERVER_API_KEY` holds `isSuperAdmin` or global wildcard `*`, and align `OM_MCP_MUTATION_MODE` to default to `approval` unconditionally across dev, test, and production.

## Scope

1. **Agent Orchestrator Tool ACL & Manifest (`packages/enterprise/src/modules/agent_orchestrator/`):**
   - Default `OM_AGENT_TOOL_ACL_MODE` to `intersect` in all environments (dev/test/prod) including malformed-env fallback.
   - Align `summarizeAgentPrincipal` to resolve effective mode via `resolveToolAclMode(entry)`.
   - Fail closed (`AgentPrincipalMissingError`) in `intersect` mode whenever an agent declares `principal` (`entry?.principal`) but has no bound `ctx.runAs` (preventing silent escalation to caller/superadmin permissions).
   - For agents without a declared `principal` (`!entry?.principal`), preserve fallback to caller ACL, emit a deduplicated per-`agentId` `logger.warn`, and record additive `effectiveMode: 'caller'` + `fallbackReason: 'no_principal'` on `EffectiveToolAcl` and `effective_mode` / `fallback_reason` in `run.manifest` (`om.tool_acl`).
   - Update `runManifestView.ts`, `RunManifestCard.tsx`, and all 5 AO locale files (`en`, `de`, `es`, `ko`, `pl`) to display the fallback warning badge accurately.
2. **MCP Server Safe Defaults & Startup Key Warning (`packages/ai-assistant/src/modules/ai_assistant/`):**
   - Align `OM_MCP_MUTATION_MODE` default (`DEFAULT_MCP_EXPOSURE_CONFIG.mutationMode` and `resolveMcpExposureConfig`) to `approval` unconditionally across all environments (closing the standalone `mcp:serve-http` vs `next start` `NODE_ENV` mismatch), keeping explicit `OM_MCP_MUTATION_MODE=direct` / `--mutation-mode direct` and `deny`.
   - Extract shared transport-key reader (`MCP_SERVER_API_KEY` env, fallback `MCP_SERVER_API_KEY_FILE` / `MCP_API_KEY_FILE`) and add a non-blocking startup diagnostic `warnIfOverlyBroadMcpServerApiKey(container)` in `http-server.ts` (using a pure helper in `mcp-exposure.ts` compliant with `feature-policy-authorization-coverage.test.ts`), logging minimal metadata (`source`, `isSuperAdmin`, `hasWildcard` — never secret, `keyId`, or `keyPrefix`).
3. **Docs, Env Templates, Upgrade Notes & Tests:**
   - Update `apps/mercato/.env.example` and mirror into `packages/create-app/template/.env.example` via `yarn template:sync:fix`.
   - Update `apps/docs/docs/framework/ai-assistant/mcp.mdx`, `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`, `packages/ai-assistant/src/modules/ai_assistant/cli.ts`, `BACKWARD_COMPATIBILITY.md`, and add `upgrade-notes/unreleased/2026-12-10-ao-mcp-safe-defaults.md`.
   - Update and add unit tests across `@open-mercato/enterprise`, `@open-mercato/ai-assistant`, and verify `@open-mercato/core` guard tests.

## Non-goals

- No database migrations or schema changes.
- No changes to `aiAgentRunDispatcher.ts` or `NativeAgentRunner` `AbortSignal` loop (handled in a separate task).
- Startup warning for `MCP_SERVER_API_KEY` is strictly diagnostic (`logger.warn`) and never aborts startup.

## Risks

- Changing default `OM_AGENT_TOOL_ACL_MODE` to `intersect` and failing closed when a declared `principal` is missing affects any deployment with agents declaring `principal` that have not run `principals:sync` or relied on `caller` mode; mitigated by clear `409 agent_principal_missing` errors, explicit opt-out (`OM_AGENT_TOOL_ACL_MODE=caller` or `principal.toolAcl: 'caller'`), and an upgrade note fragment.
- Changing default `OM_MCP_MUTATION_MODE` to `approval` everywhere affects local dev/test flows expecting implicit `direct`; mitigated by explicit `OM_MCP_MUTATION_MODE=direct` / `--mutation-mode direct`, updated tests, and docs.

## Progress

PR: #12234

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Agent Orchestrator Tool ACL defaults & manifest fallback

- [x] 1.1 Default `OM_AGENT_TOOL_ACL_MODE` to `intersect` everywhere, fail closed for missing declared principals, and add `effectiveMode`/`fallbackReason` to `EffectiveToolAcl` & `summarizeAgentPrincipal` — b43370013e
- [x] 1.2 Propagate `effective_mode` and `fallback_reason` through `principalDeniedTools`, `runManifest`, `runManifestView`, `RunManifestCard`, and all 5 AO locale files — b43370013e
- [x] 1.3 Update and add AO unit tests (`effective-tool-acl`, `principal-denied-tools`, `run-manifest`, `run-manifest-card`, `agents-principal-summary`, `native-run-under-runas`) — b43370013e

### Phase 2: MCP safe defaults & broad transport key warning

- [x] 2.1 Align `OM_MCP_MUTATION_MODE` default to `approval` unconditionally across all environments and update CLI help/compose tests — 1d0ea290cd
- [x] 2.2 Add non-blocking startup `logger.warn` for overly broad `MCP_SERVER_API_KEY` (`isSuperAdmin` or `*`) with minimal metadata in `http-server.ts` and pure helper in `mcp-exposure.ts` — 1d0ea290cd
- [x] 2.3 Update and add `@open-mercato/ai-assistant` unit tests and verify `feature-policy-authorization-coverage.test.ts` — 1d0ea290cd

### Phase 3: Documentation, env template sync & full validation

- [x] 3.1 Update `.env.example` (+ `yarn template:sync:fix`), `mcp.mdx`, `AGENTS.md`, `BACKWARD_COMPATIBILITY.md`, and add `upgrade-notes/unreleased/2026-12-10-ao-mcp-safe-defaults.md` — 320ddec97a
- [x] 3.2 Run full configured validation gate (`validation.commands`) and review pass — 6c9d2dc804
