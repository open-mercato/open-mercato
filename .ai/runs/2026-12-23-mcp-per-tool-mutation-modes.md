# Execution Plan — Per-Tool MCP Mutation Modes & Policies UI

Source doc: .ai/specs/2026-12-23-mcp-per-tool-mutation-modes.md
Spec PR: #14141
Engine: om-auto-create-pr (steps: 15, --loop: no)

## Goal

Implement tenant/organization-scoped per-tool MCP mutation modes (`deny | approval | direct`) persisted in PostgreSQL (`ai_mcp_tool_policies`) with fail-closed server ceiling enforcement, dedicated `ai_assistant.mcp_policies.manage` RBAC, undoable Command Bus writes, the `/backend/config/ai-assistant/mcp-tools` Settings UI, live PostgreSQL policy rechecks on all mutation transports (MCP HTTP/stdio/dev, pending-action recheck, agent-tools, external-runtime), and additive Enterprise (`agent_orchestrator` + `enterprise-elevenlabs`) adoption.

## Scope

- **OSS `@open-mercato/ai-assistant`:**
  - `lib/mcp-exposure.ts`: `maxMutationMode`, `mutationModeSource`, `maxMutationModeSource`, `maxMutationModeInvalid`, implicit `'deny'` ceiling on `OM_MCP_MUTATION_MODE=deny`, pure `resolveToolMutationMode`, observability updates (`describeMcpExposureConfig`, `buildDirectMutationModeWarning`, `buildExposureHealth`).
  - `data/entities.ts`, stacked migration + snapshot, `privacy.ts`, `data-exit.ts`, `data/repositories/AiMcpToolPolicyRepository.ts`, `lib/mcp-tool-policies.ts` (DI-cached discovery wrapped in `runWithCacheTenant` + mandatory `bypassCache: true` / `em.fork({ clear: true })` live PostgreSQL path for mutations).
  - `acl.ts`, `setup.ts`, auth i18n (`en/pl/de/es/ko`), `events.ts`, `commands/mcp-tool-policies.ts` (`ai_assistant.mcp_tool_policy.save` with `atomicReplay: true`, `authorizeReplay`, `undo`, `redo`).
  - `api/mcp-policies/route.ts` (`GET`/`PUT`/`DELETE`), shared scope helper, additive `api/tools/route.ts?view=mcp`, `api/tools/execute/route.ts`, `cli.ts`, `http-server.ts`, `mcp-server.ts`, `mcp-dev-server.ts`, `pending-action-recheck.ts`, `agent-tools.ts`.
  - `backend/config/ai-assistant/mcp-tools/{page.meta.ts,page.tsx,McpToolsPolicyPageClient.tsx}`, simplified `McpExposureSection.tsx` on AI Settings, i18n across `en/pl/de/es/ko`.
- **Enterprise `@open-mercato/enterprise` & `@open-mercato/enterprise-elevenlabs`:**
  - `agent_orchestrator/lib/runtime/externalToolGateway.ts` wired to `resolveExternalRuntimeToolMutationMode` (`bypassCache: true`).
  - `enterprise-elevenlabs` (`tool-candidates.ts`, `api/tool-candidates/route.ts`, `api/status/route.ts`, `commands/provisioning.ts`, `lib/provisioning.ts`, `ToolSelector.tsx`, `ConfigurationPanel.tsx`).
- **Tests, Compose, Docs & Delta Archive:**
  - Unit tests across OSS & enterprise packages, self-contained Playwright integration tests (`TC-AI-MCP-POLICY-020-per-tool-modes.spec.ts` + ElevenLabs per-tool write test), 6 full-app Compose files + test, docs, `.env.example` + template sync, `upgrade-notes/unreleased/` fragment, and `.ai/specs/capabilities/mcp-tool-write-policies.md`.

## Non-goals

- Do not commit `.ai/specs/2026-12-23-mcp-per-tool-mutation-modes.md` (stays on spec PR #14141).
- Do not add per-API-key mutation-mode matrices or `OM_MCP_TOOL_MUTATION_MODES` env map syntax (deferred to Future Work).
- Do not allow raw `isMutation: true` tools on `POST /api/ai_assistant/tools/execute`.
- Do not relax `agentRef` channel downgrade under deployment `direct`/`deny` or allow `agentRef` to run unattended `direct` writes.

## Risks

- Fail-closed guarantees: DB errors, invalid env/CLI ceilings, legacy `OM_MCP_MUTATION_MODE=deny` upgrades, and cross-process revocation must never fail open.
- Tenant/org scope isolation: `"All organizations"` (`om_selected_org=__all__`) must require unrestricted tenant-wide authority and never silently narrow to an org.
- Optimistic locking & undo/redo replay: atomic advisory lock, monotonic `updated_at`, tombstone reuse, and replay authorization/ceiling rechecks must hold.

## Implementation Plan & Progress

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core Resolver, Schema, ACL & Command

- [x] 1.1 Characterize existing exposure and pending-action recheck behavior — 1410b6fafa3
- [x] 1.2 Extend mcp-exposure with per-tool resolution, ceiling, and observability — ca82dce0b18
- [x] 1.3 Add AiMcpToolPolicy entity, migration, privacy, and data-exit — ecafdf41f30
- [x] 1.4 Implement AiMcpToolPolicyRepository and DI-cached / live-recheck policy loader — 73783faf6c1
- [x] 1.5 Add ACL feature, event, and undoable ai_assistant.mcp_tool_policy.save command — dfe969b8887

### Phase 2: Runtime Enforcement & API Routes

- [x] 2.1 Add /api/ai_assistant/mcp-policies (GET/PUT/DELETE) with shared scope helper and tests — d548cc2ef0e
- [x] 2.2 Wire MCP servers, pending-action-recheck, agent-tools, cli, and /api/ai_assistant/tools routes with revocation tests — c8a7e1b9046

### Phase 3: Dedicated MCP Tools UI & Settings Integration

- [x] 3.1 Characterize existing McpExposureSection behavior — verified existing McpExposureSection.test.tsx (4/4)
- [x] 3.2 Build /backend/config/ai-assistant/mcp-tools page and interactive policy client — 5e1d2a8f3ee
- [x] 3.3 Simplify McpExposureSection on AI Settings, add i18n across locales, and update tests — 3ff6c0f106d

### Phase 4: Enterprise Consumers (external-runtime + ElevenLabs)

- [x] 4.1 Characterize existing external-runtime gate and ElevenLabs tool candidates — verified existing suites (237/237 + external-runtime gate)
- [x] 4.2 Wire externalToolGateway and ElevenLabs API, provisioning, and UI surfaces — 01bd29e1669

### Phase 5: Integration Tests, Docs & Delta Archive

- [x] 5.1 Add self-contained Playwright integration tests for per-tool modes and ElevenLabs writes — a0f57445802
- [x] 5.2 Update Compose env forwarding, docs, .env.example template sync, and upgrade notes — 28766629ad4
- [x] 5.3 Archive Delta into .ai/specs/capabilities/mcp-tool-write-policies.md — 8756f4b81ac

PR: #14211
