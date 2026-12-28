# Remove OpenCode Runtime and Legacy Command Palette

**Status:** Approved for implementation (single-stage OSS breaking-change exemption authorized by core-team maintainer `@kmrosiek` on 2026-12-24 on [PR #14312](https://github.com/open-mercato/open-mercato/pull/14312)).

## TLDR

**Key Points:**
- **Removes the OpenCode runtime, sidecar container, and Legacy Command Palette (`Cmd+J`) across the entire monorepo in a single deliberate breaking stage** — completing and expanding Phase 6 of [`.ai/specs/enterprise/agent-orchestrator/2026-07-07-lightweight-agent-runtime.md`](enterprise/agent-orchestrator/2026-07-07-lightweight-agent-runtime.md) without a multi-release deprecation bridge.
- **Unifies AI execution and UX on the shipped native stack**: Vercel AI SDK v7 (`ai@^7.0.83`), `llmProviderRegistry` (15 built-in cloud + local providers including Ollama, LM Studio, LiteLLM), `NativeAgentRunner` (for both code and file-defined agents), and `<AiAssistantLauncher>` (`Cmd/Ctrl+L` + `<AiChat>`).
- **Preserves external MCP servers and MCP Code Mode (`search`/`execute`)** — `mcp:serve-http`, `mcp:dev`, `mcp:serve`, `api/mcp-key`, `api/session-key`, `codemode-tools.ts`, and `yarn dev` auto-start via `scripts/dev-mcp.mjs` remain intact for external MCP clients (Claude Code, Cursor, Claude Desktop).
- **Hard-drops OpenCode DB artifacts (`agent_run_sessions` table and `api_keys.opencode_session_id` column)** in lockstep with raw-SQL and privacy/data-exit updates, while keeping `agent_run_artifacts` (actively coupled to GDPR return, tenant purge, and KMS readiness) and read-only historical `agent_runs.runtime = 'opencode'` reasoning-token display.
- **Explicitly excludes building a native file plane** (`in/`/`out/` sandbox, native `resultKind: 'artifact'`, `files.enabled`): native agents (`runtime !== 'external'`) declaring `artifact` or `files.enabled` fail closed — manifest agents declaring `kind: artifact` or truthy `files` are rejected by `yarn generate`, `loadFileAgents()` skips manifest `resultKind === 'artifact'`, and direct native `defineAgent()` / `registerFileAgent()` / `agentRuntime.run()` calls reject `artifact` and `files.enabled` (while `runtime: 'external'` artifact agents remain supported), and `nativeAgentRunner.ts` retains its current `warn + drop` handling for stray `__files` envelopes until the dedicated native file-plane ticket lands.

**Scope:**
- **OSS Core & Shared**: `packages/ai-assistant` (remove OpenCode client/handlers, Legacy Command Palette `src/frontend/**`, `/api/ai_assistant/{chat,route}`, legacy settings page, `OPENCODE_*` fallbacks; rewrite `GET /api/ai_assistant/health` and `GET/PUT /api/ai_assistant/settings`), `packages/core/src/modules/api_keys` (drop `opencode_session_id` + helpers), `packages/core/src/modules/business_rules`, `packages/core/src/modules/workflows` (stale comments only), `packages/shared/src/lib/ai` (remove `opencode-{provider,tool-parts}.ts`), `packages/inbox-ops` (migrate off `opencode-provider.ts`), `packages/ui/src/ai/AiAssistantLauncher.tsx`.
- **Enterprise**: `packages/enterprise/src/modules/agent_orchestrator` (remove `OpenCodeAgentRunner`, `openCodeMessageTrace`, `agentRunSessionStore` / `AgentRunSession`, `agentWorkspaceManager`, `artifactCollector`, `attachmentStager`, `mcpToolObservationBinder`, `submit_outcome`, OpenCode health indicators, `OM_AGENT_FILE_AGENT_RUNTIME` bridge), `packages/enterprise/src/modules/data_exit` (update raw SQL in `subjectErasureService.ts:101`, `secretsDenylist.ts`, and `TC-PRIVACY-AGENT-RETURN-001.spec.ts`).
- **Apps, CLI, Infra, Starters, CI, Docs & Governance**: `apps/mercato` (`BackendHeaderChrome.tsx`, delete `AiAssistantShellIntegration.tsx`, update `agent_examples`, `.env.example`), `packages/cli` (`agent-files.ts` generator + `findRepoRoot()` fix), `docker/opencode/` (delete), `starters/docker/compose*.yml` + root `docker-compose*.yml` (parity), `packages/starter`, `scripts/dev.mjs`, `scripts/dev-docker-availability.mjs` (delete), `scripts/template-sync.ts`, `packages/create-app/{template,agentic}`, `.github/workflows/ci.yml`, `.devcontainer/devcontainer.json`, `scripts/{deprecation-allowlist,package-peer-deps-allowlist,i18n-baseline}.json`, `apps/docs/`, `.ai/skills/om-create-opencode-agent` → `om-create-file-agent`, `upgrade-notes/{unreleased,compatibility-records}/`.

**Concerns (if any):**
- **Deliberate OSS breaking change**: Removing `@open-mercato/ai-assistant/frontend`, `POST /api/ai_assistant/{chat,route}`, `OPENCODE_*` env vars, and `api_keys.opencode_session_id` bypasses the 1-minor bridge in `BACKWARD_COMPATIBILITY.md` under an explicit maintainer exemption (`@kmrosiek`, 2026-12-24, [PR #14312](https://github.com/open-mercato/open-mercato/pull/14312)). Ships a concise undated-heading exemption pointer (≤300 bytes, keeping `BACKWARD_COMPATIBILITY.md` ≤ 48,000 bytes) linking to `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` (created in Phase 1 with the full surface list and sign-off), an `upgrade-notes/unreleased/` fragment, and operator migration guidance (stop old replicas before `yarn db:migrate` to avoid PG `42703` on `api_keys.opencode_session_id`).
- **Silent erasure breakage if raw SQL is missed**: `packages/enterprise/src/modules/data_exit/lib/subjectErasureService.ts:100-118` executes a raw SQL `SELECT ... opencode_session_id FROM api_keys` inside a `try/catch` that swallows errors and returns `null`. Dropping the column without updating that query silently breaks API-key two-person erasure approval.
- **Preserved shared primitives that look OpenCode-adjacent**: `packages/ai-assistant/src/modules/ai_assistant/lib/sandbox.ts` (`isolated-vm`) is imported by `agent_orchestrator/lib/runtime/sandboxedScript.ts`; `lib/truncate.ts` is imported by `agent-run-recorder.ts`; `agent_run_artifacts` is queried by `privacy/lib/tenantPurgeService.ts` and `kmsReadinessStub.ts`; `AgentCallSettingsUnsupportedError` is still used by `runtime: 'external'` (e.g., ElevenLabs); `api_keys` session-key columns (`sessionTokenHash`, `sessionUserId`, `sessionSecretEncrypted`) remain active for MCP HTTP `_sessionToken`. None of these may be removed.
- **`external/official-modules` not checked out in this worktree**: If populated in downstream clones, verify separately for any `OPENCODE_*` or `runtime: 'opencode'` references.

---

## Overview

OpenCode was originally introduced to power two surfaces in Open Mercato: (1) an in-app ad-hoc chat Command Palette (`Cmd+J`, `POST /api/ai_assistant/chat`, `ToolChatPage`, `DockableChat`), and (2) file-defined `agent_orchestrator` agents (`agents/<id>/`) communicating back to Open Mercato over a cross-process MCP HTTP bridge using per-run session API keys and `submit_outcome`.

Since then, both surfaces have been superseded by native in-process capabilities:
- **In-app AI chat** moved to the unified typed-agent framework (`@open-mercato/ui/ai` `<AiAssistantLauncher>` on `Cmd/Ctrl+L` + `<AiChat>`, `/api/ai_assistant/ai/*`, Vercel AI SDK v7 `ai@^7.0.83`, and `llmProviderRegistry` supporting 15 cloud and local providers including Ollama, LM Studio, and LiteLLM).
- **File-defined orchestrator agents** moved to `NativeAgentRunner` in Phase 3 of `.ai/specs/enterprise/agent-orchestrator/2026-07-07-lightweight-agent-runtime.md` (shipped 2026-11-16, with provider-native strict structured outputs and `GOVERNANCE.json` shipped 2026-11-17). All 6 shipped example file agents already run natively by default, and zero production/example agents anywhere in `packages/` or `apps/` use `resultKind: 'artifact'`, `files.enabled`, or `runtime: 'opencode'`.

This specification defines the complete, single-stage removal of OpenCode and the Legacy Command Palette across every package, generator, compose file, starter, CI job, documentation page, and database schema, while keeping external MCP servers (`mcp:serve-http`, `mcp:dev`, `mcp:serve`), MCP Code Mode (`search`/`execute`), and `yarn dev` MCP auto-start fully operational.

> **Market Reference**: Studied **OpenAI Agents SDK**, **LangGraph**, and **Dify**. All three converge on a single in-process model-SDK tool loop over standardized provider adapters plus optional external MCP exposure for IDE/CLI clients — none ship a separate coding-agent sidecar container to run application agents or an in-app chat palette. We adopt their single-runtime posture (Vercel AI SDK v7 + in-process `NativeAgentRunner` + standalone MCP servers for external tools) and reject maintaining a dual-runtime sidecar or rewriting the legacy Command Palette onto the native runtime (the unified `<AiAssistantLauncher>` already fulfills the in-app assistant role).

---

## Problem Statement

1. **Operational and CI drag from a dead sidecar**: Every developer stack (`docker-compose*.yml`, `starters/docker/compose*.yml`, `packages/starter`, `scripts/dev.mjs`), standalone scaffold (`packages/create-app/template`), and CI run (`.github/workflows/ci.yml:2072-2076`) still builds, configures, probes, or reconciles a pinned `docker/opencode` container image (`OPENCODE_BASE_IMAGE`, `OPENCODE_PASSWORD`, `OPENCODE_PORT`) that zero production agents use.
2. **Duplicate in-app AI UI and stale setup guidance**: `apps/mercato/src/components/BackendHeaderChrome.tsx` still dynamically mounts `AiAssistantShellIntegration` + `LazyAiChatHeaderButton` (`@open-mercato/ai-assistant/frontend`, `Cmd+J`, 35 client files, plus 5 otherwise unused npm dependencies) alongside the canonical `<AiAssistantLauncher>` (`Cmd/Ctrl+L` in `AppShell.tsx:1733`). Meanwhile, `AiAssistantLauncher.tsx:931-942` still prints `OPENCODE_PROVIDER=...` in its setup instructions.
3. **Cross-cutting legacy coupling across 10+ packages**: OpenCode leaks into `packages/core/src/modules/api_keys` (`opencode_session_id` column, index, binding helpers), `packages/enterprise/src/modules/data_exit` (raw SQL on `api_keys.opencode_session_id` and `agent_run_sessions` fixtures), `packages/shared/src/lib/ai` (`opencode-{provider,tool-parts}.ts`), `packages/inbox-ops` (`llmProvider.ts`), `packages/cli` (`agent-files.ts` emitting `docker/opencode/{agents,skills}/` and probing `docker/opencode` in `findRepoRoot()`), and `agent_orchestrator` (`OpenCodeAgentRunner`, `AgentRunSession`, `submit_outcome`, `agentWorkspaceManager`, `systemHealth.ts`).
4. **Broken health semantics once OpenCode stops running**: `GET /api/ai_assistant/health` delegates to `handleOpenCodeHealth()`, and `AiAssistantSettingsPageClient.tsx:626-681` reads the MCP Server tile from OpenCode's bridge map (`health.mcp`) rather than direct MCP `/health` (`health.mcpHealth`). Without rewriting the health endpoint, removing OpenCode makes the Settings, Overview, and Playground health panels report MCP as disconnected.

---

## Proposed Solution

Remove OpenCode and the Legacy Command Palette in **one coherent breaking release**, executed in 7 ordered, independently testable phases within the same release window:

1. **Decouple shared provider surfaces & add OSS exemption pointer + compatibility record**: Create `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` (full OSS surface + env var list, sign-off, migration paths) and add a concise undated-heading exemption pointer (≤300 bytes) in `BACKWARD_COMPATIBILITY.md` linking to it; migrate `inbox-ops` (`llmProvider.ts` preserves `resolveExtractionProviderId` & `createStructuredModel` with `string` provider IDs) and `ai-assistant/api/settings` off `opencode-provider.ts`; drop `OPENCODE_*` env fallbacks from `model-factory.ts` and LLM adapters; update `AiAssistantLauncher.tsx` copy to `OM_AI_PROVIDER` (Boy Scout: `text-[11px]` → `text-xs`). Note: `GET /api/ai_assistant/health` already returns `mcpHealth`, `search`, and `mcpUrl` today, so it stays backward-compatible until Phase 3 rewrites it after all UI consumers switch to `mcpHealth`.
2. **Remove OpenCode from `agent_orchestrator` and hard-drop `agent_run_sessions`**: Delete the OpenCode runner, message trace collector, session store, workspace/staging/artifact-collector layer, MCP observation binder, and `submit_outcome`; switch `systemHealth.ts` and `playground/page.tsx` to `mcpHealth`; fail closed on native `resultKind: 'artifact'` (and directly registered `files.enabled`), external MCP calls to `load_skill`/`run_skill_script`/`delegate_agent`, and native-registration ID collisions; retain `agent_run_artifacts` and `runReasoningTokens('opencode')`; ship a stacked `DROP TABLE IF EXISTS "agent_run_sessions"` migration that also soft-deletes live `encryption_maps` rows for `agent_orchestrator:agent_run_session`, synchronized with `encryption.ts`, `privacy.ts`, `data_exit`, and `tableInventory.generated.ts`.
3. **Remove OpenCode and Legacy Command Palette from `ai-assistant`, `apps/mercato`, and `create-app/template` + rewrite `GET /api/ai_assistant/health`**: Delete `src/frontend/**`, `api/{chat,route}/**`, `backend/config/ai-assistant/legacy/**`, `lib/{opencode-client,opencode-handlers,chat-config}.ts`, `AiAssistantShellIntegration.tsx`, and unused npm deps (`cmdk`, `framer-motion`, `react-json-view-lite`, `react-markdown`, `zod-to-json-schema`); update both `apps/mercato` and `packages/create-app/template` (`BackendHeaderChrome`, tests, `agent_examples` widget + i18n — deferring `agent_examples/agents/*/{AGENT,OUTCOME}.md` rewrites to Phase 5 right before `yarn generate` so the committed manifest stays in sync) so the template never breaks mid-series; move `checkMcpHealth` to a neutral helper, rewrite `GET /api/ai_assistant/health` (using `MCP_URL`, `ctx.auth`, single disposed container, parallel checks), and switch `AiAssistantSettingsPageClient.tsx` to `mcpHealth` atomically (Boy Scout: replace inline `<svg>` checkmark with `lucide-react` `Check`); retain `lib/sandbox.ts` (`isolated-vm`), `lib/truncate.ts`, external MCP servers, and MCP Code Mode (`codemode-tools.ts`).
4. **Remove `shared/lib/ai/opencode-*` and hard-drop `api_keys.opencode_session_id`**: Delete `opencode-{provider,tool-parts}.ts` and `apiKeyService` OpenCode binding helpers; update `data_exit/lib/subjectErasureService.ts:100-118` raw SQL, `api_keys` entity/services/tests, `business_rules/lib/openmercato-call-options.ts`, and `workflows` stale comments; ship a `DROP INDEX` + `DROP COLUMN` migration for `api_keys.opencode_session_id`.
5. **Update `packages/cli` generator, rewrite `agent_examples` markdowns, and regenerate manifests**: Stop emitting `docker/opencode/{agents,skills}/`, drop `openCodeAgentName` / `submit_outcome` generation, fix `findRepoRoot()` to probe `packages` + `apps` instead of `docker/opencode`, teach `parseAgentMarkdown` the `files` frontmatter key (matching `agentMarkdown.ts` truthy tokens) to fail generation on `kind: artifact` or truthy `files` for both primary and sub-agents, rewrite `agent_examples/agents/*/{AGENT,OUTCOME}.md` (+ template mirror), and run `yarn build:packages && yarn generate`.
6. **Remove Docker/compose/starter/CI OpenCode infra, restore Linux dev MCP loopback default, tighten MCP key mode, and sync `create-app/template`**: Delete `docker/opencode/`, `scripts/dev-docker-availability.mjs`, compose `opencode` services (keeping root ↔ `starters/docker/` byte parity and preserving `MCP_HTTP_HOST: "0.0.0.0"` on Compose `mcp` services), starter OpenCode orchestration, and the CI Docker build step; tighten `mcp-ensure-api-key.ts` file mode from `0o644` to `0o600` (including on existing-key reuse) now that the non-root `opencode` container is gone; drop the Linux `0.0.0.0` branch from `resolveDevMcpHost()` (`scripts/dev-mcp.mjs`) so `yarn dev` defaults to loopback on every platform with `MCP_HTTP_HOST` as opt-in; retain `scripts/dev-mcp.mjs` auto-start in `scripts/dev.mjs`; run `yarn template:sync:fix`.
7. **Clean governance, docs, skills, standalone harness, specs, and upgrade notes**: Prune `i18n-baseline.json`, `deprecation-allowlist.json`, `package-peer-deps-allowlist.json`; relocate Azure Responses-API notes before deleting `.ai/docs/opencode-runtime.md`; rename `.ai/skills/om-create-opencode-agent` → `om-create-file-agent`; update `apps/docs/`, `packages/ai-assistant/README.md`, `AGENTS.md`, `packages/create-app/agentic/` + guard tests, `2026-07-07-lightweight-agent-runtime.md`, and ship the `upgrade-notes/unreleased/` fragment.

### Design Decisions

| Decision | Rationale |
|---|---|
| **Single-stage breaking removal** (no 1-minor bridge) | Core-team maintainer sign-off (`@kmrosiek`, 2026-12-24, [PR #14312](https://github.com/open-mercato/open-mercato/pull/14312)): OpenCode has zero production agent consumers and Legacy Command Palette is superseded by `<AiAssistantLauncher>`. Paying a bridge release across 10+ packages delays infra/CI/starter cleanup for zero real users. Governed by a concise undated-heading exemption pointer (≤300 bytes) in `BACKWARD_COMPATIBILITY.md` linking to `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` (created in Phase 1) + `upgrade-notes/unreleased/`. |
| **Delete Legacy Command Palette (`Cmd+J`) instead of porting** | `POST /api/ai_assistant/chat` and `src/frontend/**` are tightly coupled to OpenCode sessions/questions and duplicate `<AiAssistantLauncher>` (`Cmd/Ctrl+L`, `<AiChat>`). Removing them eliminates 35 client files and 5 npm dependencies. |
| **Keep MCP servers (`mcp:serve-http`, `mcp:dev`, `mcp:serve`), MCP Code Mode (`codemode-tools.ts`), and `yarn dev` auto-start (`dev-mcp.mjs`)** | External MCP clients (Claude Code, Cursor, Claude Desktop) actively rely on MCP servers out-of-the-box in local dev and production. `search`/`execute` in `codemode-tools.ts` have zero OpenCode dependency and let external MCP clients query arbitrary REST modules with RBAC/tenant scoping. |
| **Hard `DROP` for both `agent_run_sessions` and `api_keys.opencode_session_id`** | `agent_orchestrator` is Pre-GA (explicitly exempt from BC bridges). For `api_keys.opencode_session_id`, data is ephemeral OpenCode chat session bindings with zero business-data loss; since this release is already a deliberate breaking change requiring restart deployment, dropping it avoids carrying dead fields and 4 test suites into another cycle. Raw SQL in `data_exit/lib/subjectErasureService.ts:101` is updated in lockstep. |
| **Keep `agent_run_artifacts` table and services untouched** | Actively wired into `data_exit` GDPR return (`artifactDataExitService`), `privacy` erasure (`lib/privacy.ts`, `lib/privacyStorage.ts`), `privacy/lib/tenantPurgeService.ts:835-845,1525-1532`, `kmsReadinessStub.ts`, `RunFilesCard.tsx`, and 4 privacy integration specs. |
| **Keep read-only historical `agent_runs.runtime = 'opencode'` in `runReasoningTokens.ts:28`** | One line preserves accurate reasoning-token attribution in Trace Explorer for historical runs with zero infra cost, while live `AgentRuntime` and `/api/agent_orchestrator/agents` narrow to `'native' | 'external'`. |
| **File plane cut-off without implementing native file plane** | Fail closed for native (`runtime !== 'external'`) `resultKind: 'artifact'` and `files.enabled` — manifest agents declaring `kind: artifact` or truthy `files` are rejected by `yarn generate` (primary + sub-agents), `loadFileAgents()` skips manifest `resultKind === 'artifact'`, and direct native `defineAgent()` / `registerFileAgent()` / `agentRuntime.run()` calls reject `artifact` and `files.enabled` (preserving `runtime: 'external'` artifact agents); retain existing `warn + drop` on `__files` in `nativeAgentRunner.ts:176-179` (with updated log text) because native file-plane support is planned as a separate follow-up ticket. |
| **Keep `rewriteOpenCodeToolNames()` in `fileAgentNative.ts:110`; migrate shipped `AGENT.md`s** | Rewriting shipped `agent_examples/agents/*/AGENT.md` removes OpenCode tool names from the repo while retaining the 10-line normalizer prevents unnecessary breakage for out-of-tree `AGENT.md` files. |
| **Rename `.ai/skills/om-create-opencode-agent` → `om-create-file-agent`** | File-defined agents (`agents/<id>/`) already run natively on `NativeAgentRunner` (Phase 3 shipped 2026-11-16). Renaming preserves the authoring skill for native file agents while stripping OpenCode residue. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Two-release deprecation bridge (`0.12.x` bridge → `0.13.0` cleanup) | Rejected by maintainer: keeps Docker/compose/CI/starter OpenCode infrastructure and 35 legacy Command Palette files alive across another release despite zero production OpenCode agents. |
| Soft-deprecate `api_keys.opencode_session_id` (keep nullable column) | Rejected by maintainer: forces dead column/field maintenance in `entities.ts`, `principalService.ts`, `sessionKeyRoles.ts`, `openmercato-call-options.ts`, `subjectErasureService.ts`, and 4 test suites when the release is already a breaking upgrade. |
| Remove `codemode-tools.ts` (`search`/`execute`) and `dev-mcp.mjs` auto-start | Rejected: both operate 100% independently of OpenCode and deliver out-of-the-box MCP DX for Claude Code / Cursor / external MCP clients. |
| Build a native file plane (`in/`/`out/` sandbox + `artifact` outcomes) in this spec | Explicitly out of scope (separate follow-up ticket); zero shipped agents use `artifact` or `files.enabled`, so gating removal on a new sandbox design would stall cleanup unnecessarily. |
| Delete `.ai/skills/om-create-opencode-agent` outright | Rejected: native file-defined agents (`agents/<id>/`) are already shipped and active; deleting the skill would leave developers without scaffolding guidance. |

---

## User Stories / Use Cases

- **Operator / Developer** runs `yarn dev` or `docker compose up` without building, configuring, or troubleshooting an `opencode` sidecar container (`OPENCODE_PASSWORD`, `OPENCODE_BASE_IMAGE`, port `4096`), while local MCP (`mcp:serve-http`) still starts automatically for external MCP clients.
- **Admin User** opens the backend top bar and sees a single unified AI entry point (`<AiAssistantLauncher>`, `Cmd/Ctrl+L`), with accurate setup instructions referencing `OM_AI_PROVIDER` and a Settings → Connections panel showing live MCP Server and Meilisearch status (no broken OpenCode card).
- **Agent Orchestrator Operator** views existing agents (`native` / `external`), runs Playground tests (with per-call model settings disabled only for `external` agents, not `opencode`), inspects historical `'opencode'` runs in Trace Explorer with accurate reasoning-token counts, and sees live System Health without stale `opencode`/`opencodeMcp` indicators.
- **Module / Standalone App Author** scaffolds file-defined native agents via `om-create-file-agent` and runs `yarn generate` without producing `docker/opencode/` artifacts; any accidental `kind: artifact` or truthy `files` declaration fails fast with a clear diagnostic.
- **Compliance / Privacy Operator** runs GDPR subject erasure, two-person erasure approval, data-exit return, and tenant purge without errors after `agent_run_sessions` and `api_keys.opencode_session_id` are dropped, while historical `agent_run_artifacts` remain exportable and erasable.

---

## Architecture

```
Before:
  BackendHeaderChrome ─► AiAssistantShellIntegration ─► @open-mercato/ai-assistant/frontend (Cmd+J)
                                                              │ POST /api/ai_assistant/{chat,route}
                                                              ▼
  AppShell ─► AiAssistantLauncher (Cmd+L) ──► /api/ai_assistant/health ──► OpenCode sidecar (:4096)
                                                              ▲                    │
  agent_orchestrator ─► agentRuntime ─┬─► NativeAgentRunner   │                    ▼ MCP HTTP (:3001)
                                      ├─► ExternalRunner      │          agent_run_sessions + submit_outcome
                                      └─► OpenCodeAgentRunner ┘          api_keys.opencode_session_id

After:
  AppShell ─► AiAssistantLauncher (Cmd+L) ──► /api/ai_assistant/ai/* (Vercel AI SDK v7, in-process)
                     │                        /api/ai_assistant/health ──► MCP HTTP (:3001) /health + Meilisearch
                     └─► Settings / Overview / Playground (mcpHealth only)

  agent_orchestrator ─► agentRuntime ─┬─► NativeAgentRunner (code + file agents, isolated-vm via ai-assistant/lib/sandbox)
                                      ├─► ExternalRunner (e.g. ElevenLabs; external artifact results preserved; callSettings refused via AgentCallSettingsUnsupportedError)
                                      └─► native artifact / files.enabled ──► FAIL-CLOSED error (native file plane = follow-up)

  External MCP clients (Claude Code, Cursor, Claude Desktop)
        └──► mcp:serve-http / mcp:dev / mcp:serve (auto-started in yarn dev via dev-mcp.mjs)
              ├─► registered ai-tools.ts (RBAC + _sessionToken via api_keys.sessionTokenHash)
              └─► MCP Code Mode (codemode-tools.ts: search + execute, zero OpenCode dependency)
```

### Preserved Cross-Module Boundaries (Do Not Break)
1. **`agent_orchestrator` → `ai-assistant`**:
   - **KEEP** `@open-mercato/ai-assistant/modules/ai_assistant/lib/sandbox` (`createSandbox`, `isolated-vm`) — used by `agent_orchestrator/lib/runtime/sandboxedScript.ts:38`.
   - **KEEP** `AiAgentDispatchDeniedCode: 'agent_call_settings_unsupported'` (`ai-assistant/lib/agent-run-dispatcher.ts:47-48`) — still returned for `runtime: 'external'`.
   - **REMOVE** `openCodeClient` DI resolution (`agentRuntime.ts:99` ← `ai-assistant/di.ts:35-38`) and `MCP_TOOL_EXECUTION_OBSERVER_DI_KEY` registration (`agent_orchestrator/di.ts:190` ← `mcpToolObservationBinder.ts`). Note: keep `MCP_TOOL_EXECUTION_OBSERVER_DI_KEY` hook itself in `ai-assistant/lib/mcp-tool-execution-observer.ts` (STABLE public DI extension point in `packages/ai-assistant/src/index.ts:153`) — only remove `agent_orchestrator`'s OpenCode binder registration.
2. **`core/workflows` → `agent_orchestrator`**:
   - **KEEP** queued `workflow-invoke-agent` execution (`handleInvokeAgentJob`) and deferred `INVOKE_AGENT` completion (`kind: 'pending'`, FROZEN spot `workflows.instance.step:deferred-agent`) — required by native agents (transaction isolation) and external async runtimes (ElevenLabs). Only update 4 stale comments.
3. **`enterprise/data_exit` & `enterprise/privacy` → `core/api_keys` & `agent_orchestrator`**:
   - **UPDATE** raw SQL in `data_exit/lib/subjectErasureService.ts:100-118` to stop selecting `opencode_session_id` (keep `session_user_id`, `session_token_hash`, `session_token`, `session_secret_encrypted`).
   - **KEEP** all `agent_run_artifacts` hooks (`artifactDataExitService`, `privacyStorage.ts`, `tenantPurgeService.ts:835-845,1525-1532`, `kmsReadinessStub.ts`).
   - **REMOVE** `agent_run_sessions` from `secretsDenylist.ts:23`, `agent_orchestrator/privacy.ts:22`, `agent_orchestrator/lib/privacy.ts`, `agentNoBypassSubscriber.ts:44`, and `TC-PRIVACY-AGENT-RETURN-001.spec.ts`.

### Commands & Events
- **No new commands or events are introduced.**
- **Removed MCP tool**: `agent_orchestrator.submit_outcome` (`packages/enterprise/src/modules/agent_orchestrator/ai-tools.ts:21,155-254,385`).
- **Native-run-only MCP tools (`load_skill`, `run_skill_script`, `delegate_agent`)**: After removing `agentRunSessionStore` from `lib/runtime/activeAgent.ts`, `resolveActiveAgentRunContext` and `resolveActiveAgentId` read exclusively from in-process `runContext` ALS (`NativeAgentRunner`). Over external MCP (`mcp:serve-http` / `mcp:dev`), where no in-process `runContext` is bound (even if `ctx.sessionId` is supplied), all three tools fail closed with their existing refusal shapes unchanged: `load_skill` and `run_skill_script` return `{ ok: false, code: 'no_active_run', error: 'no active run for this call' }` (`ai-tools.ts:293,354`), while `delegate_agent` remains `{ ok: false, agentId, error: 'no_active_run' }` (no `code` field; `ai-tools.ts:94-96`).
- **Retained events**: `agent_orchestrator.artifact.captured`, `agent_orchestrator.artifact.promoted`, and all run/proposal/eval events remain unchanged (singular naming preserved).
- **Retained commands**: `agent_orchestrator.artifact.capture`, `agent_orchestrator.artifact.promote` (still used for historical/existing artifacts and tests), and all run/proposal/trace commands remain unchanged. `commands/trace.ts:46` removes only the `authority?.source === 'opencode'` branch (`source: 'webhook'` remains).

---

## Data Models

### Dropped Tables & Columns

#### 1. `agent_run_sessions` (`packages/enterprise/src/modules/agent_orchestrator`) — HARD DROP
- **Entity removed**: `AgentRunSession` (`data/entities.ts:963-1020`) and `AgentRunSessionStatus`.
- **Migration**: New stacked MikroORM migration in `packages/enterprise/src/modules/agent_orchestrator/migrations/`:
  - `up`: Drops the table and soft-deletes live `encryption_maps` rows for `'agent_orchestrator:agent_run_session'` (backfilled by `Migration20261214120000_agent_orchestrator_currencies_rollups_indexes.ts:109`) so `rotate-encryption-key` and `decrypt-database` (`packages/core/src/modules/entities/cli.ts` `classifyEncryptionMap` / `resolveRotationMaps`) do not abort with `unresolvable`:
    ```sql
    drop table if exists "agent_run_sessions";
    do $$
    begin
      if to_regclass('encryption_maps') is not null then
        update "encryption_maps"
        set "deleted_at" = now(), "is_active" = false, "updated_at" = now()
        where "entity_id" = 'agent_orchestrator:agent_run_session'
          and "deleted_at" is null;
      end if;
    end $$;
    ```
  - `down`: Recreates `agent_run_sessions` with its pre-drop schema (columns + `agent_run_sessions_session_token_unique`, `agent_run_sessions_tenant_org_idx`, `agent_run_sessions_expires_at_idx`) and re-seeds live `encryption_maps` rows via `buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_run_session', fields: [{ field: 'outcome' }] })` (idempotent, guarded by `to_regclass('encryption_maps')`, does not resurrect previously soft-deleted rows).
- **Synchronized artifacts**:
  - Remove `agent_run_sessions` from `packages/enterprise/src/modules/agent_orchestrator/migrations/.snapshot-open-mercato.json` (L6162-6395).
  - Remove `agent_orchestrator:agent_run_session` entry from `packages/enterprise/src/modules/agent_orchestrator/encryption.ts:39-43` (guarded by `__tests__/encryption-map-entity-ids.test.ts`).
  - Remove `AgentRunSession` references from `privacy.ts:22`, `lib/privacy.ts` (9 call sites), `data-exit.ts:15-16`, `lib/identity/agentNoBypassSubscriber.ts:44`, `data_exit/lib/secretsDenylist.ts:23`.
  - Regenerate `packages/shared/src/lib/db/tableInventory.generated.ts` via `yarn build:packages && node scripts/generate-rls-table-inventory.mjs` (drops line 27 entry for `public.agent_run_sessions`; verified by `scripts/__tests__/tenant-table-inventory.test.mjs`).

#### 2. `api_keys.opencode_session_id` (`packages/core/src/modules/api_keys`) — HARD DROP
- **Column & index removed**: `opencode_session_id` (`data/entities.ts:77-84`) and partial unique index `api_keys_opencode_session_id_uq` (`data/entities.ts:8-12`).
- **Migration**: New stacked MikroORM migration in `packages/core/src/modules/api_keys/migrations/`:
  - `up`:
    ```sql
    drop index if exists "api_keys_opencode_session_id_uq";
    alter table "api_keys" drop column if exists "opencode_session_id";
    ```
  - `down`: Restores nullable `opencode_session_id text null` and `api_keys_opencode_session_id_uq`.
- **Synchronized artifacts**:
  - Update `packages/core/src/modules/api_keys/migrations/.snapshot-open-mercato.json` (remove column L181-197 and index L346-354).
  - **CRITICAL raw SQL fix**: Update `packages/enterprise/src/modules/data_exit/lib/subjectErasureService.ts:100-118` to remove `opencode_session_id as "opencodeSessionId"` from the `SELECT` and `Boolean(row.opencodeSessionId)` from the session-key check.
  - Remove `opencodeSessionId` from `sessionKeyRoles.ts:7`, `principalService.ts:28`, `data-exit.ts:14-15`, `business_rules/lib/openmercato-call-options.ts:282-286` (and add `sessionTokenHash` check or delegate to `isSessionBoundApiKey`), and tests (`api_keys/__tests__/data-exit.test.ts:97`, `privacy.test.ts:45`, `principalService.test.ts:49`, `auth/.../rbacService.session-role-revocation.test.ts:281`, `shared/.../server.apiKeyCache.test.ts`).
  - **RETAINED untouched**: `session_token`, `session_token_hash`, `session_user_id`, `session_secret_encrypted` and all session-key creation/verification services (`createSessionApiKey`, `findApiKeyBySessionToken`, `sessionKeyRoles.ts`, `principalService.ts`).

### Retained Tables & Historical Data Compatibility
- **`agent_run_artifacts`**: **Unchanged.** Continues to back historical artifact downloads (`/api/runs/:id/artifacts`, `/api/artifacts/file/:id`), `RunFilesCard.tsx`, GDPR return (`artifactDataExitService`), privacy erasure (`lib/privacy.ts`, `lib/privacyStorage.ts`), `tenantPurgeService.ts`, and `kmsReadinessStub.ts`.
- **`agent_runs`**: **Unchanged.** `runtime` (`varchar(50)`, nullable, no `CHECK` constraint) continues to store historical `'opencode'` rows cleanly. `lib/trace/runReasoningTokens.ts:28` keeps `if (runtime === 'opencode') return 'separate'` so Trace Explorer displays historical reasoning tokens accurately.

---

## API Contracts

### Removed Endpoints
| Method & Path | Owner | Replacement |
|---|---|---|
| `POST /api/ai_assistant/chat` | `packages/ai-assistant` | `POST /api/ai_assistant/ai/chat` (unified AI agent chat) |
| `POST /api/ai_assistant/route` | `packages/ai-assistant` | Unified agent selection via `GET /api/ai_assistant/ai/agents` |
| Page `/backend/config/ai-assistant/legacy` | `packages/ai-assistant` | `/backend/config/ai-assistant/settings` & `/agents` |

### Modified Endpoints

#### 1. `GET /api/ai_assistant/health` (`packages/ai-assistant/src/modules/ai_assistant/api/health/route.ts`)
- **Auth & metadata**: Unchanged (`requireAuth: true`, `requireFeatures: ['ai_assistant.view']`, exports `openApi` updated to remove OpenCode wording).
- **Request-path contract** (`.ai/lessons/request-path-work-runs-per-call.md`):
  - **Auth**: Accept `(req: NextRequest, ctx?: { auth?: AuthContext | null })` and read `ctx.auth` provided by the API dispatcher (falling back to `getAuthFromRequest(req)` only when `ctx` does not carry `auth`, e.g., direct unit-test invocation) — never repeat `getAuthFromRequest` on dispatched HTTP requests.
  - **Container lifecycle**: Create at most one `createRequestContainer()` inside the route handler (never inside `lib/` helpers) to resolve `searchService`, and always `await container.dispose()` in a `finally` block (catching DI resolution errors gracefully as `{ available: false, driver: null, url: meilisearchHost }`).
  - **Concurrency & DB cost**: Run the MCP `/health` probe and `await searchService.isStrategyAvailable('fulltext')` in parallel (`Promise.all`); expected handler-own DB statements = `0`. Note: current `handleOpenCodeHealth()` (`opencode-handlers.ts:249`) does not `await` the async `isStrategyAvailable()` method (`packages/search/src/service.ts:701`), causing `search.available` to evaluate truthy whenever `searchService` resolves; awaiting it fixes that bug so deployments without fulltext search now accurately receive `search: { available: false, driver: null, url }` (and the Meilisearch card in Settings → Connections can report unavailable).
- **Behavior**: Removes `handleOpenCodeHealth()`. Move the existing `checkMcpHealth` helper (`opencode-handlers.ts:203-225`, which already handles trailing slashes and `MCP_HEALTH_TIMEOUT_MS` default `5000` ms) to a neutral file (e.g., `lib/mcp-health.ts`) before deleting `opencode-handlers.ts`. Resolve `mcpUrl` identically to existing code: `process.env.MCP_URL ?? \`http://localhost:\${process.env.MCP_DEV_PORT ?? '3001'}\`` (matching `scripts/dev-mcp.mjs:160`, `starters/docker/compose.fullapp*.yml`, and `.env.example:1288`). When MCP is unreachable or times out, still returns HTTP `200` with `{ status: 'ok', healthy: true, mcpHealth: { healthy: false }, search, mcpUrl }` so `<AiAssistantLauncher>` stays visible for the installed native AI runtime.
- **Response (`200 OK`)**:
  ```json
  {
    "status": "ok",
    "healthy": true,
    "mcpUrl": "http://localhost:3001",
    "mcpHealth": {
      "healthy": true,
      "status": "ok",
      "tools": 42
    },
    "search": {
      "available": true,
      "driver": "meilisearch",
      "url": "http://localhost:7700"
    }
  }
  ```
- **Error responses (unchanged)**:
  - `401 Unauthorized`: `{ "error": "Unauthorized" }` when `!auth?.sub`.
  - `500 Internal Server Error`: via `toRouteErrorResponse(error, { request: req, module: 'ai_assistant', code: 'ai_assistant.health_failed', body: (message) => ({ error: 'Failed to check health', message }) })` — returns `{ "error": "Failed to check health", "message": "Internal server error", "requestId": "..." }` with `x-request-id` header and calls `reportError`.
- **Breaking payload removals**: Drops top-level `opencode`, `mcp` (OpenCode bridge status map), and `url` (`OPENCODE_URL`).
- **Consumers updated before/with rewrite**: `agent_orchestrator/lib/systemHealth.ts`, `SystemHealthTile.tsx`, `SystemHealthPanel.tsx`, and `backend/playground/page.tsx` switch to `mcpHealth` in Phase 2 (compatible with current response); `AiAssistantSettingsPageClient.tsx` and `api/health/route.ts` update atomically in Phase 3. `<AiAssistantLauncher>` remains compatible (`healthy !== false`).

#### 2. `GET / PUT /api/ai_assistant/settings` (`packages/ai-assistant/src/modules/ai_assistant/api/settings/route.ts`)
- **Auth & `openApi`**: Unchanged.
- **Behavior**: Replaces `@open-mercato/shared/lib/ai/opencode-provider` lookups (`OPEN_CODE_PROVIDER_IDS`, `OPEN_CODE_PROVIDERS`, `getOpenCodeProviderConfiguredEnvKey`, `isOpenCodeProviderConfigured`) with `llmProviderRegistry.list()` (auto-bootstrapped via `lib/llm-registry.ts:21` importing `./llm-bootstrap`) and drops `OPENCODE_PROVIDER`/`OPENCODE_MODEL` fallback reads. When `OM_AI_PROVIDER` is unset or unrecognized, falls back deterministically to the first configured registry provider or `llmProviderRegistry.get('openai') ?? registryProviders[0]`. Response shape stays structurally identical for all configured providers.

#### 3. `GET /api/agent_orchestrator/agents` & `GET /api/agent_orchestrator/agents/[id]`
- **Schema change**: Narrows live `runtime` Zod/OpenAPI enum from `z.enum(['native', 'opencode', 'external'])` to `z.enum(['native', 'external'])`.
- **Error contracts on `POST /api/agent_orchestrator/agents/[id]/run`, `POST /api/agent_orchestrator/agent-api/agents/[id]/run`, and `POST /api/agent_orchestrator/runs/[id]/rerun`**:
  - Keeps `422 agent_call_settings_unsupported` (`AgentCallSettingsUnsupportedError` via `agentRunHttp.ts:50,229`) for `runtime: 'external'`, updating OpenAPI descriptions and error messages to remove OpenCode wording. (`POST /api/ai_assistant/ai/run-object` separately continues to map it to `422 dispatch_option_unsupported` via `aiAgentRunDispatcher.ts`.)
  - Adds `AgentRuntimeUnsupportedError` (`code: 'agent_runtime_unsupported'`) in `lib/runtime/errors.ts`, mapped to `422 agent_runtime_unsupported` in `lib/runtime/agentRunHttp.ts`, `api/runs/[id]/rerun/route.ts`, `api/agent-api/agents/[id]/run/route.ts`, route `openApi` error schemas, and `playgroundRunError.ts`: defense-in-depth fail-closed error if a **native (`entry.runtime !== 'external'`)** agent with `resultKind === 'artifact'` or directly registered `files?.enabled` reaches `agentRuntime.run()` before creating an `AgentRun` row. (`runtime: 'external'` agents with `resultKind === 'artifact'` remain accepted and continue settling through `agentExternalRunService.ts`.) `AgentRuntimeUnsupportedError` is intentionally left unmapped in `aiAgentRunDispatcher.ts` (avoiding widening `AiAgentDispatchDeniedCode` for a load-time-guarded fallback), so if ever reached through `POST /api/ai_assistant/ai/run-object` it propagates as a generic `500` error.
  - **Native `artifact` / `files.enabled` registration & generation rules (`defineAgent.ts` & `agent-files.ts`)**: consistent with existing validation in `defineAgent.ts`, `defineAgent()` throws synchronously when `runtime !== 'external'` and `result.kind === 'artifact'` (while still accepting `runtime: 'external'` with `result.kind === 'artifact'`); `loadFileAgents()` logs a warning and skips registration (`continue`) for any manifest descriptor with `resultKind === 'artifact'` (because `FileAgentDescriptor` carries no `files` field, manifest file agents declaring truthy `files` are gated at generation time in `packages/cli/src/lib/generators/extensions/agent-files.ts`, Phase 5, matching `agentMarkdown.ts`'s truthy tokens); direct `registerFileAgent()` calls with `runtime !== 'external'` and `resultKind === 'artifact'` or `files?.enabled` throw synchronously.

#### 4. Preserved Endpoints & Module Public Exports (Unchanged / Widened)
- All `/api/ai_assistant/ai/*` routes (`agents`, `chat`, `conversations`, `actions`, `run-object`, `runs`), `/api/ai_assistant/tools`, `/api/ai_assistant/tools/execute`, `/api/ai_assistant/mcp-key`, `/api/ai_assistant/session-key`, `/api/ai_assistant/usage/*`, `/api/ai_assistant/moderation-flags`.
- All `/api/agent_orchestrator/runs/*`, `/api/agent_orchestrator/runs/[id]/artifacts`, `/api/agent_orchestrator/artifacts/file/[id]`, `/api/agent_orchestrator/trace/ingest` (`runtime` remains free string so historical `'opencode'` reads and external webhook ingests keep working).
- **`packages/inbox-ops/src/modules/inbox_ops/lib/llmProvider.ts` exports**: Preserve `resolveExtractionProviderId(): string` and `createStructuredModel(providerId: string, apiKey: string, modelId: string): Promise<AiModel>` (widening `OpenCodeProviderId` → `string`), backed by `llmProviderRegistry` / `createModelFactory` (honoring `OM_AI_PROVIDER`, `OM_AI_INBOX_OPS_MODEL`, legacy `INBOX_OPS_AI_MODEL`, and `input.modelOverride`; dropping `OPENCODE_PROVIDER`/`OPENCODE_MODEL`). When no provider is configured (or `OM_AI_PROVIDER` names an unconfigured/unknown provider), `resolveConfiguredStructuredModel` and `resolveExtractionProviderId` fail loudly with `AiModelFactoryError` or a descriptive `Error` naming `OM_AI_PROVIDER` and the missing provider API key rather than silently falling back to an unconfigured provider.

---

## UI/UX & Frontend Architecture Contract

### UI Changes Summary
- **Backend Top Bar (`apps/mercato` & `packages/create-app/template`)**: Remove `AiAssistantShellIntegration` and `LazyAiChatHeaderButton` from `BackendHeaderChrome.tsx`. `<AiAssistantLauncher variant="topbar" />` in `AppShell.tsx:1733` becomes the sole topbar AI entry point (`Cmd/Ctrl+L`).
- **`AiAssistantLauncher.tsx` (`packages/ui/src/ai/`)**: Replace hardcoded `OPENCODE_PROVIDER=anthropic|openai|google` in `AiProviderSetupPanel` (L931-942) with `OM_AI_PROVIDER=anthropic|openai|google` (matching existing `i18n/*.json:363`).
- **`AiAssistantSettingsPageClient.tsx` (`packages/ai-assistant`)**:
  - Delete dead duplicate at `packages/ai-assistant/src/modules/ai_assistant/frontend/components/AiAssistantSettingsPageClient.tsx` and legacy route `/backend/config/ai-assistant/legacy`.
  - Remove `useAiAssistantVisibility`, `launchMode`, `showVisibilityControl`, `om:open-ai-chat`, and the OpenCode card from Connections (change grid from `sm:grid-cols-3` to `sm:grid-cols-2`).
  - Rewire the MCP Server card (L626-681) to read `health?.mcpHealth?.healthy` (and tool count) instead of OpenCode's `health?.mcp` bridge map.
- **`agent_orchestrator` UI**:
  - `SystemHealthTile.tsx` / `components/health/SystemHealthPanel.tsx` / `components/health/vocabulary.ts`: remove `opencode` and `opencodeMcp` indicators; show `mcp` from `mcpHealth`.
  - `backend/playground/page.tsx`: remove OpenCode & MCP↔OpenCode badges from `ConnectionBadges` (keep direct MCP status); fix L334 (`selectedAgent?.runtime !== 'opencode'` → `!== 'external'`) and L535 (`selectedAgent?.runtime === 'opencode'` → `=== 'external'`) for disabling per-call model settings.
  - `backend/agents/page.tsx` & `components/agentChips.tsx`: remove `'opencode'` from `RUNTIME_VALUES`, `RUNTIME_LABEL` (L41-45), and `RUNTIME_ICON`.
  - `apps/mercato/src/modules/agent_examples/widgets/injection/company-research-trigger/widget.client.tsx` (+ template mirror): remove `case 'submit_outcome':` (L332) and `"restart OpenCode"` fallback string (L209).
- **Design System & Boy Scout Rule**: Any touched lines in `AiAssistantSettingsPageClient.tsx`, `SystemHealthPanel.tsx`, `playground/page.tsx`, `agents/page.tsx`, and `AiAssistantLauncher.tsx` must use DS semantic status tokens (`text-status-*-text`, `bg-status-*-bg`, `border-status-*-border`), Tailwind text scale (`text-xs`..`text-2xl`), `lucide-react` icons, and `apiCall` (never raw `fetch`). Specific Boy Scout fixes on touched lines:
  - `packages/ui/src/ai/AiAssistantLauncher.tsx:935`: migrate arbitrary `text-[11px]` on the provider setup code block to `text-xs`.
  - `packages/ai-assistant/src/modules/ai_assistant/components/AiAssistantSettingsPageClient.tsx:673-675`: replace inline `<svg>` checkmark inside the rewritten MCP Server card with `lucide-react` `Check`.

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map
| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| Backend shell topbar (`apps/mercato` + `create-app/template`) | `app/(backend)/backend/layout.tsx` | `BackendHeaderChrome` (shrunk), `AiAssistantLauncher` (in `AppShell`) | `/api/ai_assistant/ai/agents`, `/api/ai_assistant/health` | `AiAssistantShellIntegration` + `LazyAiChatHeaderButton` **deleted**; removes `CommandPaletteProvider` from global shell |
| `/backend/config/ai-assistant/settings` | `backend/config/ai-assistant/settings/page.tsx` | `AiAssistantSettingsPageClient` (shrunk) | `/api/ai_assistant/settings`, `/api/ai_assistant/health`, `/api/ai_assistant/tools` | Legacy route `/backend/config/ai-assistant/legacy` **deleted** |
| `/backend/agent-orchestrator/agents` | `backend/agents/page.tsx` (existing client page) | Existing client page (shrunk), `agentChips` | `/api/agent_orchestrator/agents` | Pre-existing client page; removes `'opencode'` filter/label/icon only |
| `/backend/agent-orchestrator/playground` | `backend/playground/page.tsx` (existing client page) | Existing client page (shrunk) | `/api/agent_orchestrator/agents`, `/api/ai_assistant/health` | Pre-existing client page; removes OpenCode connection badges |
| `/backend/agent-orchestrator/overview` | `backend/overview/page.tsx` (existing 799-LOC client page) | `SystemHealthTile`, `components/health/SystemHealthPanel` | `/api/ai_assistant/health` | Pre-existing client page (untouched); tile/panel drop `opencode`/`opencodeMcp` indicators |
| Company research injection widget (`agent_examples` + template) | Host detail page | `company-research-trigger/widget.client.tsx` | `/api/agent_orchestrator/agents/deals.company_researcher/run` | Drops `case 'submit_outcome':` and `"restart OpenCode"` fallback string |

#### 2. `"use client"` Ledger (Touched Files Only — 0 New Client Files)
| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `apps/mercato/src/components/BackendHeaderChrome.tsx` (+ `packages/create-app/template` mirror; 219 LOC → ~190 LOC) | Header chrome dropdown/menu state & client navigation hooks | `backend/layout.tsx` | **Removed** dynamic import of `@open-mercato/ai-assistant/frontend` | Low; removes dynamic chunk + provider mount | N/A (existing shell island, net reduction) |
| `packages/ui/src/ai/AiAssistantLauncher.tsx` (964 LOC, unchanged LOC) | Global keyboard shortcut (`Cmd/Ctrl+L`), drawer state, `CustomEvent` listener, `<AiChat>` streaming | `AppShell.tsx` | None added | None (text/snippet + `text-xs` Boy Scout edit only) | Server-rendering setup panel rejected (conditional on live client agent query) |
| `packages/ai-assistant/src/modules/ai_assistant/components/AiAssistantSettingsPageClient.tsx` (909 LOC → ~810 LOC) | React Query polling of `/health` & `/settings`, modal dialogs (`McpConfigDialog`, `SessionKeyDialog`), override forms | `settings/page.tsx` | None added (`useAiAssistantVisibility` removed) | Low; removes `localStorage` visibility state | Splitting whole page is out of scope for OpenCode removal; net ~100 LOC reduction |
| `packages/enterprise/src/modules/agent_orchestrator/components/SystemHealthTile.tsx` (208 LOC) | Live health refresh button & `apiCall` state | `backend/overview/page.tsx` | None | Low | Existing island under 300 LOC |
| `packages/enterprise/src/modules/agent_orchestrator/components/health/SystemHealthPanel.tsx` (215 LOC) | Collapsible health panel & status rendering | `SystemHealthTile.tsx` | None | Low | Existing island under 300 LOC |
| `packages/enterprise/src/modules/agent_orchestrator/components/agentChips.tsx` (122 LOC) | `useT()` runtime/type/result badge rendering | `agents/page.tsx`, `playground/page.tsx` | None | None | Existing island under 300 LOC |
| `packages/enterprise/src/modules/agent_orchestrator/backend/playground/page.tsx` (779 LOC → ~740 LOC) | Interactive run form, `useSearchParams`, streaming run status | Next.js module backend route | None added (`SquareCode` icon removed) | Low | Existing page; refactoring to RSC out of scope, net LOC reduction |
| `packages/enterprise/src/modules/agent_orchestrator/backend/agents/page.tsx` (592 LOC → ~580 LOC) | `useUrlSearchState`, `useRouter`, `DataTable` filters | Next.js module backend route | None added | Low | Existing page; net LOC reduction |
| `apps/mercato/src/modules/agent_examples/widgets/injection/company-research-trigger/widget.client.tsx` (+ template mirror; 574 LOC) | Interactive trigger widget, live SSE run progress (`useAppEvent`), result drawer | `widgets/injection-table.ts` | None added | Low (2-line removal/string edit) | Existing injection widget (>300 LOC pre-existing exception; splitting out of scope) |

#### 3. Client Blob Guardrail & Budgets
| Budget | Default target | Spec value |
|---|---|---|
| New `"use client"` files added | 0 | **0** (deletes 36 client files: 35 in `ai-assistant/src/frontend/` + `AiAssistantShellIntegration.tsx`) |
| Generated backend page-root `"use client"` | 0 new unallowlisted | **0** (deletes `legacy/page.tsx`) |
| Touched client files over 300 LOC | 0 unless justified | 5 pre-existing files (`AiAssistantLauncher`, `AiAssistantSettingsPageClient`, `playground/page.tsx`, `agents/page.tsx`, `company-research-trigger/widget.client.tsx`) — **all shrink or stay flat LOC**, zero new deps; splitting them is outside this removal's scope |
| Heavy browser libraries removed from `@open-mercato/ai-assistant` | — | Removes 5 deps (`cmdk`, `framer-motion`, `react-json-view-lite`, `react-markdown`, `zod-to-json-schema`) |
| Per-route hydration / interaction verification | Required for changed routes | Unit/RTL tests (`BackendHeaderChrome.test.tsx`, `AiAssistantLauncher.test.tsx`), Playwright (`TC-AI-LAUNCHER-001-footer.spec.ts`, `TC-AI-IMAGE-001.spec.ts`), `yarn check:client-boundaries` |
| Performance evidence | Static check + build/bundle signal | `yarn check:client-boundaries` + `yarn workspace @open-mercato/ai-assistant build` confirming `@open-mercato/ai-assistant/frontend` bundle is gone |

#### 4. Provider / Bootstrap Scope
| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| `CommandPaletteProvider` (via `AiAssistantShellIntegration`) | **Was global** | **DELETED** | Legacy `Cmd+J` OpenCode Command Palette | Removed in Phase 3 (reduces global backend shell hydration cost) |
| `AiAssistantLauncher` (in `AppShell.tsx`) | Yes | Backend shell | Canonical global `Cmd/Ctrl+L` AI assistant | Unchanged |

---

## Internationalization (i18n)

All locale edits apply across all 5 locales (`en`, `de`, `es`, `ko`, `pl`) and must pass `yarn i18n:check-sync`:

- **`packages/ai-assistant/src/modules/ai_assistant/i18n/{en,de,es,ko,pl}.json`**:
  - Remove legacy Command Palette / DockableChat / visibility keys: `ai_assistant.dock.{bottom,close,floating,left,minimize,right}`, `ai_assistant.status.{thinking,responding,executing,working,analyzing}`, `ai_assistant.chat.{idleTitle,idleExamples,placeholder,describePlaceholder}`, `ai_assistant.chat.example.{search,create,show}`, `ai_assistant.settings.{visibilityDisabled,visibilityEnabled,visibilityToggleLabel,openButton}`.
  - Keep `ai_assistant.launcher.setup.body` (already references `OM_AI_PROVIDER`) and `ai_assistant.settings.visibilityTitle` (if still used by `AiAssistantLauncherCard` — or rename cleanly).
- **`packages/enterprise/src/modules/agent_orchestrator/i18n/{en,de,es,ko,pl}.json`**:
  - Remove 5 OpenCode keys: `agent_orchestrator.agents.list.runtime.opencode`, `agent_orchestrator.overview.health.opencode`, `agent_orchestrator.overview.health.opencodeMcp`, `agent_orchestrator.playground.connections.mcpBridge`, `agent_orchestrator.playground.connections.opencode`.
  - Reword `agent_orchestrator.playground.modelSettings.unsupported` to reference external runtimes instead of OpenCode.
- **`apps/mercato/src/modules/agent_examples/i18n/{de,en,es,ko,pl}.json` + `packages/create-app/template` mirror**:
  - Update line 7 (`"Run \"yarn generate\" and restart OpenCode"` → `"Run \"yarn generate\" and restart the app"`).
- **`scripts/i18n-baseline.json`**:
  - Remove the 4 `agent_orchestrator.*opencode*` keys across all 4 non-`en` locale blocks (16 lines). **Do NOT touch `workflows.commandPalette.*`** (Workflow Visual Editor `Cmd+K` palette).

---

## Configuration

### Removed Environment Variables (from code, `.env.example`, compose files, `.devcontainer/devcontainer.json`, `scripts/template-sync.ts`)
- `OPENCODE_URL`, `OPENCODE_PASSWORD`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_PORT`, `OPENCODE_BASE_IMAGE`, `OPENCODE_MCP_URL`, `OPENCODE_MCP_KEY_WAIT_SECONDS`
- `OPENCODE_PROVIDER`, `OPENCODE_MODEL`, `OPENCODE_OPENAI_API_KEY`, `OPENCODE_ANTHROPIC_API_KEY`, `OPENCODE_GOOGLE_API_KEY`
- `OPENCODE_REQUEST_TIMEOUT_MS`, `OPENCODE_SSE_CONNECT_TIMEOUT_MS`, `OPENCODE_SEND_MESSAGE_TIMEOUT_MS`
- `OM_OPENCODE_RUN_TIMEOUT_MS`, `OM_OPENCODE_LEASE_TIMEOUT_MS`, `OM_OPENCODE_FILES_ENABLED`, `OM_OPENCODE_POOL_SIZE`, `OM_OPENCODE_WORKSPACE_ROOT`, `OM_OPENCODE_WORKSPACE_ROOT_CONTAINER`
- `OM_AGENT_FILE_AGENT_RUNTIME`, `OM_HYBRID_OPENCODE_USER`, `OM_HOST_GATEWAY`, `OM_MCP_SHARED_DIR`

### Retained Environment Variables (Canonical Replacements)
- `OM_AI_PROVIDER`, `OM_AI_MODEL`, provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `AZURE_OPENAI_API_KEY`, `OLLAMA_BASE_URL`, `LM_STUDIO_BASE_URL`, `LITELLM_BASE_URL`, etc.)
- `OM_AGENT_RUN_TIMEOUT_MS`, `OM_AGENT_MAX_CONCURRENT_RUNS[_PER_TENANT]`, `OM_AGENT_PROVIDER_MAX_CONCURRENT[_<PROVIDER>]`, `OM_AGENT_TRACE_CAPTURE`
- `MCP_URL`, `MCP_DEV_PORT`, `MCP_HTTP_HOST`, `MCP_HEALTH_TIMEOUT_MS`, `MCP_SERVER_API_KEY`, `MCP_SERVER_API_KEY_FILE`, `OM_MCP_MUTATION_MODE`, `OPEN_MERCATO_API_KEY`

---

## Migration & Backward Compatibility

> **Governance note (`BACKWARD_COMPATIBILITY.md` & `UPGRADE_NOTES.md`)**:
> - `packages/enterprise/src/modules/agent_orchestrator/` is **Pre-GA exempt** (maintainer decision 2026-12-13) — only `upgrade-notes/unreleased/` is required.
> - **OSS Single-Stage Removal Exemption (authorized in writing by core-team maintainer `@kmrosiek`, `.github/core-team.json`, on 2026-12-24 via [PR #14312](https://github.com/open-mercato/open-mercato/pull/14312))**: `BACKWARD_COMPATIBILITY.md` is enforced by `scripts/check-upgrade-notes-fragments.mjs` (`BACKWARD_COMPATIBILITY_MAX_BYTES = 48,000`, currently 47,678 bytes; rejects headings containing dates `YYYY-MM[-DD]` or issue/PR `#N`, and rejects manual bullet entries under `## Change Records`). Therefore, following the `Pre-GA Modules Exemption` precedent while honoring the CI guard, Phase 1 creates `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` with the complete list of exempted OSS surfaces + env vars, `@kmrosiek`'s sign-off, and migration paths, and adds only a concise **undated-heading** exemption pointer (≤300 bytes, e.g. `### Single-Stage Removal Exemptions` next to `### Pre-GA Modules Exemption`, not under `## Change Records`, keeping `BACKWARD_COMPATIBILITY.md` ≤ 48,000 bytes) linking directly to that record. Implementation PRs touching these OSS surfaces MUST carry `@kmrosiek`'s written approval/acknowledgment, and the release MUST ship:
>   1. This spec in `.ai/specs/` (Protocol step 5),
>   2. `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` (created in Phase 1 before any OSS removal lands; `UPGRADE_NOTES.md:20`),
>   3. The concise undated-heading exemption pointer (≤300 bytes) in `BACKWARD_COMPATIBILITY.md` linking to that compatibility record (added in Phase 1, verified with `node scripts/check-upgrade-notes-fragments.mjs`),
>   4. `upgrade-notes/unreleased/2026-12-24-remove-opencode-and-legacy-command-palette.md` (Protocol step 4).

### Complete Breaking-Contract Table (to include in `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` & `upgrade-notes/unreleased/`)

| Contract Category (`BACKWARD_COMPATIBILITY.md`) | Removed / Changed Surface | Migration Path |
|---|---|---|
| **§2–4 Subpath & TS Exports (`ai-assistant`)** | Removed `@open-mercato/ai-assistant/frontend` subpath (`CommandPalette*`, `ToolChatPage`, `DockableChat`, `AiChatHeaderButton`, `AiAssistantIntegration`, `useCommandPalette`, `useAiAssistantVisibility`, `AI_CHAT_SHORTCUT`). Removed from `@open-mercato/ai-assistant`: `OpenCodeClient`, `createOpenCodeClient`, `handleOpenCode*`, `get*PendingQuestions`, `OpenCodeSessionOwnershipError`, `extract*FromResponse`, and all `OpenCode*` types. | Use `@open-mercato/ui/ai` (`<AiAssistantLauncher>`, `<AiChat>`, `useAiChat`, `AI_ASSISTANT_LAUNCHER_OPEN_EVENT`) and native runtime APIs (`runAiAgentChat`, `runAiAgentObject`). |
| **§4 Import Paths (`shared`)** | Removed `@open-mercato/shared/lib/ai/opencode-provider` and `@open-mercato/shared/lib/ai/opencode-tool-parts`. | Use `llmProviderRegistry` (`@open-mercato/shared/lib/ai/llm-provider`) and `createModelFactory` (`@open-mercato/ai-assistant`). |
| **§3 Function Signatures (`core/api_keys`)** | Removed `bindOpencodeSessionToApiKey` and `findApiKeyByOpencodeSessionId` from `packages/core/src/modules/api_keys/services/apiKeyService.ts`. | None — OpenCode sessions are removed; MCP HTTP session keys continue using `createSessionApiKey` / `findApiKeyBySessionToken`. |
| **§3 Function Signatures (`inbox-ops`, widened — non-breaking)** | Preserved `resolveExtractionProviderId(): string` and `createStructuredModel(providerId: string, apiKey, modelId)` in `packages/inbox-ops/src/modules/inbox_ops/lib/llmProvider.ts`, widening `OpenCodeProviderId` → `string` and dropping `OPENCODE_*` fallbacks. | Existing callers keep compiling; configure `OM_AI_PROVIDER` + provider API key (`OM_AI_INBOX_OPS_MODEL` / `INBOX_OPS_AI_MODEL` optional). |
| **§2–3 Exports (`agent_orchestrator`, Pre-GA)** | Removed `OpenCodeAgentRunner`, `openCodeMessageTrace`, `AgentRunSessionStore`, `AgentWorkspaceManager`, `collectArtifacts`, `stageAttachments`, `createMcpToolObservationBinder`, `FileAgentDescriptor.openCodeAgentName`; narrowed `AgentRuntime` to `'native' \| 'external'`; native (`runtime !== 'external'`) `resultKind: 'artifact'` and directly registered `files.enabled` fail closed at registration/run (manifest `files` is gated at `yarn generate`; `runtime: 'external'` artifact agents remain supported). | File-defined agents run on `native` by default; external async integrations (including `result.kind: 'artifact'`) use `runtime: 'external'`. |
| **§7 API Routes & Payloads** | Removed `POST /api/ai_assistant/chat`, `POST /api/ai_assistant/route`, and `/backend/config/ai-assistant/legacy`. Changed `GET /api/ai_assistant/health` payload (removed `opencode`, `mcp`, `url`; retained `mcpHealth`, `search`, `mcpUrl`; preserved `401`/`500` error envelopes; fixed `search.available` to `await searchService.isStrategyAvailable('fulltext')` so unavailable Meilisearch now reports `false` instead of a truthy Promise). Narrowed `runtime` enum on `GET /api/agent_orchestrator/agents` and `/agents/:id`. | Use `POST /api/ai_assistant/ai/chat`, `POST /api/ai_assistant/ai/run-object`, `/backend/config/ai-assistant/settings`, and `health.mcpHealth`. Note in upgrade notes that Settings → Connections Meilisearch status now reflects real fulltext availability. |
| **§8 Database Schema** | Hard-dropped table `agent_run_sessions` (`agent_orchestrator`, plus soft-deleting live `encryption_maps` rows for `agent_orchestrator:agent_run_session`) and column `api_keys.opencode_session_id` + index `api_keys_opencode_session_id_uq` (`api_keys`). `agent_run_artifacts` and historical `agent_runs.runtime = 'opencode'` rows are preserved. | **Operator procedure**: stop old application instances before running `yarn db:migrate` (prevents PG `42703` from old replicas selecting `api_keys.opencode_session_id`). Key rotation (`rotate-encryption-key`) remains operational via automatic `encryption_maps` cleanup. |
| **§9 DI Keys & Telemetry** | Removed DI keys `openCodeClient` (`ai_assistant`), `agentRunSessionStore`, `agentWorkspaceManager`, and `agent_orchestrator`'s binding for `MCP_TOOL_EXECUTION_OBSERVER_DI_KEY`. Removed `source: 'opencode'` from `TraceIngestAuthority` and `'opencode' \| 'opencodeMcp'` from `HealthIndicatorId`. | Use `agentRuntime`, `ingestTrace` (`native` / `webhook`), and `mcpHealth`. |
| **§12 & §14 MCP Tools & Generators** | Removed MCP tool `agent_orchestrator.submit_outcome` (§12, Pre-GA); `load_skill`, `run_skill_script`, and `delegate_agent` become native-run-only (fail closed with `no_active_run` over external MCP). `yarn generate` no longer writes `docker/opencode/{agents,skills}/` (§14, Pre-GA) and fails fast on `kind: artifact` or truthy `files` (`enabled`/`true`/`yes`/`1`/`on`) on primary or sub-agents (native file plane deferred to a follow-up). | Native file agents return structured outputs directly via `OUTCOME.md`. External MCP servers + Code Mode (`search`/`execute`) stay unchanged. |
| **Env Vars, Docker & Starter (covered by compatibility-record exemption)** | Removed all `OPENCODE_*`, `OM_OPENCODE_*`, `OM_AGENT_FILE_AGENT_RUNTIME`, `OM_HYBRID_OPENCODE_USER`, `OM_HOST_GATEWAY`, `OM_MCP_SHARED_DIR` env vars, `docker/opencode/`, compose `opencode` services, `--profile agents` in `create-app`, and OpenCode container orchestration + container-to-host probing (`checkContainerToHost`, `hostGatewayStep`) in `packages/starter` and `scripts/dev.mjs`. Changed `yarn dev` MCP bind default on Linux from `0.0.0.0` back to loopback (`127.0.0.1`) in `scripts/dev-mcp.mjs` (`compose.fullapp*.yml` `mcp` services retain `MCP_HTTP_HOST: "0.0.0.0"`). | Configure `OM_AI_PROVIDER` + `OM_AI_MODEL` + provider key (or `ollama` / `lm-studio` / `litellm`), `MCP_URL` / `MCP_DEV_PORT`, and `OM_AGENT_RUN_TIMEOUT_MS`; delete `OM_HOST_GATEWAY` and `OM_MCP_SHARED_DIR` from `.env` (no replacement). Linux developers reaching the `yarn dev` MCP server from a container or LAN must set `MCP_HTTP_HOST` explicitly. |

---

## Performance, Cache & Scale (Checklist §6)

- **Net performance improvement**: Deletes 36 client files, removes 5 npm dependencies from `@open-mercato/ai-assistant`, removes the `CommandPaletteProvider` global shell mount, eliminates OpenCode sidecar container memory/CPU, per-run SSE firehose connections, bcrypt session-key minting per agent run, and 750 ms DB outcome polling.
- **Database & queries**: Net reduction of 1 table (`agent_run_sessions`), 3 indexes on `agent_run_sessions`, 1 column (`api_keys.opencode_session_id`), and 1 partial unique index (`api_keys_opencode_session_id_uq`). No new queries, no N+1 patterns, no backfill required.
- **Caching**: N/A — no new caches or cache keys introduced. `packages/shared/src/lib/auth/__tests__/server.apiKeyCache.test.ts` is updated alongside `opencodeSessionId` removal; existing API-key caching semantics remain unchanged.
- **Health endpoint latency & request-path cost**: Rewritten `GET /api/ai_assistant/health` reuses `ctx.auth`, creates at most one disposed `createRequestContainer()` for `searchService`, executes the `MCP_HEALTH_TIMEOUT_MS`-bounded (default `5000` ms) `{mcpUrl}/health` probe and fulltext availability check in parallel (`0` handler-own DB statements), and degrades cleanly to `{ healthy: true, mcpHealth: { healthy: false } }` without blocking launcher hydration.

---

## Implementation Plan

Delivered as 7 ordered, build-and-test-clean phases within a single release (each phase leaves the application compiling and runtime-functional if landed as stacked PRs, or as ordered commits in one coordinated PR):

### Phase 1 — Add OSS Exemption Pointer & Compatibility Record, Decouple `opencode-provider`, `OPENCODE_*` Fallbacks, and `AiAssistantLauncher`
1. Create `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` (with `## <Title>`, `@kmrosiek`'s 2026-12-24 [PR #14312](https://github.com/open-mercato/open-mercato/pull/14312) sign-off, the full list of removed OSS contract surfaces + `OPENCODE_*`/`OM_OPENCODE_*`/`OM_AGENT_FILE_AGENT_RUNTIME`/`OM_HYBRID_OPENCODE_USER`/`OM_HOST_GATEWAY`/`OM_MCP_SHARED_DIR` env vars, and migration paths from *Migration & Backward Compatibility*), and add a concise **undated-heading** exemption pointer (≤300 bytes, no `YYYY-MM-DD` or `#14312` in the heading, not under `## Change Records`, keeping `BACKWARD_COMPATIBILITY.md` ≤ 48,000 bytes) to `BACKWARD_COMPATIBILITY.md` linking to that record.
2. Migrate `packages/inbox-ops/src/modules/inbox_ops/lib/llmProvider.ts` off `@open-mercato/shared/lib/ai/opencode-provider` per *API Contracts §4* (keep `resolveExtractionProviderId(): string` and `createStructuredModel(providerId: string, apiKey, modelId)`, backed by `llmProviderRegistry`/`createModelFactory`, failing loudly when unconfigured); update `llmProvider.factory.test.ts` and `translationProvider.test.ts`.
3. Migrate `packages/ai-assistant/src/modules/ai_assistant/api/settings/route.ts` off `opencode-provider.ts` onto `llmProviderRegistry.list()` (fallback: first configured provider or `llmProviderRegistry.get('openai') ?? registryProviders[0]`); drop `OPENCODE_PROVIDER`/`OPENCODE_MODEL` fallbacks; update `api/settings/__tests__/route.test.ts`.
4. Remove `OPENCODE_PROVIDER`, `OPENCODE_MODEL`, and `OPENCODE_{ANTHROPIC,GOOGLE,OPENAI}_API_KEY` fallbacks from `packages/ai-assistant/src/modules/ai_assistant/lib/{model-factory,openai-compatible-presets,llm-adapters/anthropic,llm-adapters/google}.ts`; update the 5 corresponding adapter/factory unit tests (plus optional env-scrub cleanup in `fakeLlmServer.ts:26` and `provider-scoped-dispatch.test.ts:75`).
5. Update `packages/ui/src/ai/AiAssistantLauncher.tsx:27-28,931-942` to render `OM_AI_PROVIDER=...` instead of `OPENCODE_PROVIDER=...` and migrate L935 `text-[11px]` → `text-xs` (Boy Scout).
- **Verification**: `node scripts/check-upgrade-notes-fragments.mjs`, `yarn workspace @open-mercato/inbox-ops test src/modules/inbox_ops/__tests__/llmProvider.factory.test.ts src/modules/inbox_ops/lib/__tests__/translationProvider.test.ts`, `yarn workspace @open-mercato/ai-assistant test src/modules/ai_assistant/api/settings/__tests__/route.test.ts src/modules/ai_assistant/lib/__tests__/model-factory src/modules/ai_assistant/lib/__tests__/llm-adapters-`, `yarn workspace @open-mercato/ui test src/ai/__tests__/AiAssistantLauncher.test.tsx`.

### Phase 2 — Remove OpenCode runtime from `packages/enterprise/src/modules/agent_orchestrator` (+ `data_exit` + `agent_run_sessions` drop)
1. Delete OpenCode-exclusive runtime files (`lib/runtime/{openCodeAgentRunner,openCodeMessageTrace,agentRunSessionStore,agentWorkspaceManager,artifactCollector,attachmentStager,mcpToolObservationBinder}.ts`), `lib/runtime/__tests__/attachmentStager.resolveForAttachmentRecord.test.ts`, and the 14 OpenCode-only test suites.
2. Remove `SUBMIT_OUTCOME_TOOL_ID` / `submitOutcomeTool` from `ai-tools.ts`, and remove `agentRunSessionStore`, `agentWorkspaceManager`, and `MCP_TOOL_EXECUTION_OBSERVER_DI_KEY` binder from `di.ts` (**keep** `AgentRunArtifact` / `artifactDataExitService`).
3. Update `agentRuntime.ts`, `defineAgent.ts`, `fileAgentNative.ts`, `fileAgentGovernance.ts`, `agentDefinitionSource.ts`, and `defineFileAgent.ts`:
   - Remove `opencode` dispatch, `openCodeClient` DI lookup, `OM_AGENT_FILE_AGENT_RUNTIME` bridge, `canRunOnOpenCode`, and fallback-to-OpenCode paths.
   - **Fail closed on native file-agent load/build failures (`lib/sdk/defineAgent.ts:685-690,764-785`)**: in `loadFileAgents()`, if `import('./fileAgentNative')` fails (`nativeSupport === null`), log a warning and return early without registering any file agents, rubrics, or skills; if `attachStrictModelSchema(entry)` or `buildFileAgentAiDefinition(...)` throws for a descriptor, log a warning and `continue` (skipping `registerFileAgent`, `registerAgentRubrics`, and `registerAgentSkills` so no file agent is ever registered as `'native'` without its definition or with leftover rubrics/skills). Add unit tests covering both failure paths.
   - **Fail closed on native registration collision (`lib/sdk/defineAgent.ts:796-831`)**: in `registerNativeFileAgentDefinitions()`, for any `entry.id` not accepted into `registeredIds` (or if `registerRuntimeAiAgents` throws), evict it immediately (`registry.delete(entry.id)`), clear `registerAgentRubrics(entry.id, undefined)` and `registerAgentSkills(entry.id, [])`, and log a warning — never leave a colliding file agent registered with `runtime: 'native'`.
   - Narrow `AgentRuntime = 'native' | 'external'`; base `agentDefinitionSource` on `entry.definitionSource ?? (entry.sourceFiles ? 'file' : 'code')`.
   - **Fail closed on native `artifact` / `files.enabled`** per *API Contracts §3* (`runtime !== 'external'` only — `runtime: 'external'` with `result.kind === 'artifact'` remains accepted): `defineAgent()` throws synchronously for native `result.kind === 'artifact'`, direct `registerFileAgent()` throws synchronously for native `resultKind === 'artifact'` or `files?.enabled`, `loadFileAgents()` warns and skips manifest descriptors with `resultKind === 'artifact'` (manifest `files` gating lives in `yarn generate`, Phase 5), and `agentRuntime.run()` throws `AgentRuntimeUnsupportedError` for native `resultKind === 'artifact'` or directly registered `files?.enabled`. Add unit tests covering native `defineAgent()` throw, direct `registerFileAgent()` throw for `files.enabled`, `loadFileAgents()` skip for `resultKind === 'artifact'`, `agentRuntime.run()` refusal for both `artifact` and `files.enabled`, and `runtime: 'external'` artifact acceptance.
   - Keep `rewriteOpenCodeToolNames()` in `fileAgentNative.ts:110` for out-of-tree `AGENT.md` compatibility.
   - Keep `warn + drop` for `__files` in `nativeAgentRunner.ts:176-179` (update log/comment to `"file plane is not yet supported on native"`).
4. Remove `agentRunSessionStore` fallback from `lib/runtime/activeAgent.ts` and `lib/webSearch/guardrails.ts:4,25-38` (rely solely on `runContext` ALS; per *Commands & Events*, outside `withRunContext` even when `ctx.sessionId` is supplied, `load_skill` and `run_skill_script` return `{ ok: false, code: 'no_active_run', error: 'no active run for this call' }` while `delegate_agent` remains `{ ok: false, agentId, error: 'no_active_run' }` — add a unit test asserting each tool's exact shape).
5. Error, event & trace cleanup:
   - Reword `AgentCallSettingsUnsupportedError` (`errors.ts:68-76`) and OpenAPI descriptions on `api/agents/[id]/run/route.ts:160`, `api/agent-api/agents/[id]/run/route.ts:205`, and `api/runs/[id]/rerun/route.ts:162` (keep `422 agent_call_settings_unsupported` for `runtime: 'external'`).
   - Add `AgentRuntimeUnsupportedError` (`code: 'agent_runtime_unsupported'`) in `lib/runtime/errors.ts` and map it to `422 agent_runtime_unsupported` across `lib/runtime/agentRunHttp.ts`, `api/runs/[id]/rerun/route.ts`, `api/agent-api/agents/[id]/run/route.ts`, route `openApi` error schemas, and `playgroundRunError.ts`.
   - Clean `runTimeouts.ts`, `evalReplayService.ts:8,497,703-705`, `aiAgentRunDispatcher.ts:42,120`, `ingestAuthority.ts:5`, `ingestScope.ts:44,59-64`, `commands/trace.ts:46`, `runManifest.ts:10`, `toolObservation.ts:12,164-165`, OpenAPI description in `api/agents/[id]/files/route.ts:67`, and stale OpenCode comments in `data/entities.ts:260,2060`, `api/agents/[id]/route.ts:84,164`, `events.ts:81`, `lib/trace/traceIngestionService.ts:261`, `lib/eval/enqueueLiveJudge.ts:24`, `lib/{persistence,admission,fileAgentSkills,runContext,tokens/types}.ts`, `lib/guardrails/integrity/rules/toolConsulted.ts:140`, `lib/pricing/usageNormalizer.ts:148`, `lib/runtime/{modelPricing,nativeTraceCapture}.ts`, `lib/sdk/skillMarkdown.ts:113`, `backend/agents/[id]/components/workspaceShared.ts:235`, and `api/runs/[id]/artifacts/route.ts:13`; **preserve** `lib/trace/runReasoningTokens.ts:28` (`runtime === 'opencode' → 'separate'`).
6. Update health/UI/API/CLI/i18n: `lib/systemHealth.ts`, `SystemHealthTile.tsx`, `components/health/SystemHealthPanel.tsx`, `components/health/vocabulary.ts`, `backend/playground/page.tsx` (switch MCP badge to `mcpHealth` — already present on `/api/ai_assistant/health` — and fix L334 `!== 'opencode'` → `!== 'external'` and L535 `=== 'opencode'` → `=== 'external'`), `api/agents/{route,[id]/route}.ts`, `backend/agents/page.tsx` (`RUNTIME_VALUES` + `RUNTIME_LABEL` L41-45), `components/agentChips.tsx`, `components/types.ts`, `cli.ts:219,255,275` (seed `'native'`), and `i18n/{en,de,es,ko,pl}.json`.
7. Hard-drop `agent_run_sessions` per *Data Models §1*: remove `AgentRunSession` from `data/entities.ts`, `encryption.ts:39-43`, `privacy.ts:22`, `lib/privacy.ts`, `agentNoBypassSubscriber.ts:44`, `data_exit/lib/secretsDenylist.ts:23`, and `data_exit/__integration__/TC-PRIVACY-AGENT-RETURN-001.spec.ts:505-666`; generate stacked migration (`DROP TABLE IF EXISTS "agent_run_sessions"` + guarded soft-delete of live `encryption_maps` rows for `agent_orchestrator:agent_run_session`, with symmetric `down()`) + update `.snapshot-open-mercato.json` + regenerate `packages/shared/src/lib/db/tableInventory.generated.ts` via `yarn build:packages && node scripts/generate-rls-table-inventory.mjs`.
8. Update ~30 shared unit tests in `agent_orchestrator/__tests__/` (explicitly including `defineFileAgent.test.ts` and guard tests `schema-currencies-rollups-indexes.test.ts:63,191-193`, `entity-hygiene-dropped-fields.test.ts:64`, `vocabulary-labels.test.ts:51`, `encryption-map-entity-ids.test.ts`, `agent-no-bypass.test.ts`), update `lib/webSearch/__tests__/{webSearchAccounting.integration,webSearchGuardrails}.test.ts` to drop `agentRunSessionStore` mocks, clean OpenCode references in `__integration__/TC-AGENT-PERF-ENV-README.md:83,88`, add a test invoking the `rotate-encryption-key` CLI command (following the existing `packages/core/src/modules/entities/__tests__/cli-rotate-encryption.test.ts` pattern — no new exports from `entities/cli.ts`) verifying rotation succeeds once `agent_orchestrator:agent_run_session` rows are soft-deleted, and update `TC-AGENT-RUN-CALLSETTINGS-001.spec.ts` to target `runtime: 'external'` (prerequisite: the only shipped external agent is `@open-mercato/enterprise-elevenlabs`, requiring `OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS=true` — enabled in the enterprise CI lane at `.github/workflows/ci.yml:66` — and a caller holding `elevenlabs.conversations.start`, granted to `admin` by `elevenlabs/setup.ts`; assert rather than silently skipping when `OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS === 'true'`).
- **Verification**: `yarn workspace @open-mercato/enterprise test src/modules/agent_orchestrator`, `yarn workspace @open-mercato/enterprise test src/modules/data_exit/__tests__`, `yarn workspace @open-mercato/core test src/modules/entities/__tests__/cli-rotate-encryption.test.ts`, `node --test scripts/__tests__/tenant-table-inventory.test.mjs`, `yarn workspace @open-mercato/enterprise typecheck`.

### Phase 3 — Remove OpenCode & Legacy Command Palette from `packages/ai-assistant`, `apps/mercato`, and `create-app/template` + rewrite `GET /api/ai_assistant/health`
1. Move `checkMcpHealth` (`opencode-handlers.ts:203-225`) to a neutral helper (e.g., `lib/mcp-health.ts`), then delete `packages/ai-assistant/src/frontend/**` (35 files), `modules/ai_assistant/frontend/**` (dead duplicate), `backend/config/ai-assistant/legacy/**`, `api/chat/**`, `api/route/**`, `lib/{opencode-client,opencode-handlers,chat-config}.ts`, 7 OpenCode/chat unit tests, and `TC-AI-CHAT-OWNERSHIP-001-opencode-session.spec.ts`.
2. **Keep** `lib/sandbox.ts` (`isolated-vm`), `lib/truncate.ts`, `lib/codemode-tools.ts` (+ `api-endpoint-index.ts`, `session-memory.ts`, `scope-injection.ts`), and all external MCP server files (`http-server.ts`, `mcp-dev-server.ts`, `mcp-server.ts`, `mcp-ensure-api-key.ts`, `api/mcp-key`, `api/session-key`).
3. Rewrite `packages/ai-assistant/src/modules/ai_assistant/api/health/route.ts` per *API Contracts §1* (`MCP_URL`, `checkMcpHealth`, `ctx.auth`, single disposed container, parallel checks with awaited `isStrategyAvailable('fulltext')`, unchanged `401`/`500` responses) atomically with updating `components/AiAssistantSettingsPageClient.tsx` (remove OpenCode card + visibility toggle; wire MCP Server card to `health.mcpHealth`; Boy Scout: replace inline `<svg>` checkmark at L673-675 with `lucide-react` `Check`) and `api/health/__tests__/route.test.ts` (update synthetic `500` failure injection off deleted `handleOpenCodeHealth`, plus tests for `401`, non-default `MCP_URL`, unreachable MCP, and `isStrategyAvailable('fulltext')` resolving to `false` → `search: { available: false, driver: null, url }`).
4. Update `packages/ai-assistant/package.json` (remove `./frontend` export and 5 unused deps: `cmdk`, `framer-motion`, `react-json-view-lite`, `react-markdown`, `zod-to-json-schema`, and update `yarn.lock`), `src/index.ts`, `di.ts` (remove `openCodeClient`), `backend/config/ai-assistant/page.{tsx,meta.ts}` (update stale `/legacy` comments at L6), `cli.ts:243`, `lib/http-server.ts` (including updating the `McpHttpServerOptions.host` JSDoc at `L96-103` to remove the OpenCode sidecar / Linux `0.0.0.0` exception while keeping the loopback-default warning), `lib/agent-run-dispatcher.ts`, stale comment in `lib/agent-tools.ts:89`, `data-exit.ts:136-139`, `i18n/{en,de,es,ko,pl}.json`, 4 unit tests (`di-process-scope`, `di-agent-object-runner`, `chat-attachment-references`, plus renaming the `"agent_orchestrator.submit_outcome"` fixture to `"agent_orchestrator.load_skill"` in `lib/__tests__/generated-registry-loader.test.ts:465,565`), and `TC-AI-IMAGE-001.spec.ts` (drop `legacy-message`/`legacy-question` cases, keep `chat` and `standalone`). (Defer `lib/mcp-ensure-api-key.ts` mode tightening to Phase 6 while the `opencode` container still exists.)
5. Delete `apps/mercato/src/components/AiAssistantShellIntegration.tsx` (+ 2 tests) and mirror `packages/create-app/template/src/components/AiAssistantShellIntegration.tsx`; remove `AiAssistantShellIntegration` and `LazyAiChatHeaderButton` from **both** `apps/mercato/src/components/BackendHeaderChrome.tsx` (+ test) **and** `packages/create-app/template/src/components/BackendHeaderChrome.tsx` (+ `packages/create-app/template/src/components/__tests__/BackendHeaderChrome.test.tsx`) so the standalone template stays compiling.
6. Clean `apps/mercato/src/modules/agent_examples/` UI & locale files **and their `packages/create-app/template/src/modules/agent_examples/` mirrors**: remove `case 'submit_outcome':` and `"restart OpenCode"` from `company-research-trigger/widget.client.tsx:209,332` and `i18n/{de,en,es,ko,pl}.json:7`. (Defer rewriting `agent_examples/agents/*/{AGENT,OUTCOME}.md` + template mirror to Phase 5 right before `yarn generate` so the committed `file-agents.generated.ts` manifest stays byte-for-byte in sync with `agent-source-files.test.ts` and `agent-token-usage.test.ts` throughout Phases 3–4.)
7. Remove the 2 deleted-file entries from `scripts/deprecation-allowlist.json` and line 6 (`react-markdown`) from `scripts/package-peer-deps-allowlist.json`.
- **Verification**: `yarn workspace @open-mercato/ai-assistant build`, `yarn workspace @open-mercato/ai-assistant test`, `yarn workspace @open-mercato/app typecheck`, `yarn workspace @open-mercato/app test src/components/__tests__/BackendHeaderChrome.test.tsx`, `yarn deprecations:check`, `yarn check:client-boundaries`, `yarn template:sync`.

### Phase 4 — Remove `packages/shared/src/lib/ai/opencode-*` and hard-drop `api_keys.opencode_session_id`
1. Delete `packages/shared/src/lib/ai/opencode-{provider,tool-parts}.ts` (+ unit tests); clean stale comments in `llm-provider.ts:91,148` and `entityReferenceResolver.ts:62-63`.
2. **Update raw SQL first**: remove `opencode_session_id` from `packages/enterprise/src/modules/data_exit/lib/subjectErasureService.ts:100-118` and `two-person-erasure-approval.test.ts:669,680`.
3. Remove `bindOpencodeSessionToApiKey` and `findApiKeyByOpencodeSessionId` from `packages/core/src/modules/api_keys/services/apiKeyService.ts:451-510` and delete `apiKeyService.opencodeBinding.test.ts`.
4. Remove `opencodeSessionId` and `api_keys_opencode_session_id_uq` from `packages/core/src/modules/api_keys/data/entities.ts`, `sessionKeyRoles.ts:7`, `principalService.ts:28`, `data-exit.ts:14-15`, `business_rules/lib/openmercato-call-options.ts:282-286` (ensure `sessionTokenHash` / `isSessionBoundApiKey` coverage), and tests (`api_keys/__tests__/{data-exit,lib/privacy,services/principalService}.test.ts`, `auth/.../rbacService.session-role-revocation.test.ts:281`, `shared/.../server.apiKeyCache.test.ts`). Ship stacked migration dropping index + column and update `.snapshot-open-mercato.json`.
5. Update the 4 stale OpenCode/`submit_outcome` comments in `packages/core/src/modules/workflows/` (zero functional changes).
- **Verification**: `yarn workspace @open-mercato/shared test src/lib/auth/__tests__/server.apiKeyCache.test.ts`, `yarn workspace @open-mercato/core test src/modules/api_keys src/modules/business_rules/lib/__tests__/openmercato-call-options.test.ts src/modules/auth/services/__tests__/rbacService.session-role-revocation.test.ts`, `yarn workspace @open-mercato/enterprise test src/modules/data_exit/__tests__`, `yarn workspace @open-mercato/shared build`, `yarn workspace @open-mercato/core typecheck`.

### Phase 5 — Update `packages/cli` generator, rewrite `agent_examples` markdowns, and regenerate manifests
1. Update `packages/cli/src/lib/generators/extensions/agent-files.ts`:
   - Remove `renderOpenCodeAgentFile()`, `renderOpenCodeSkillFile()`, `docker/opencode/{agents,skills}/` writes/pruning, `OPENCODE_MCP_SERVER_KEY`, `toOpenCodeMcpToolId`, `submit_outcome` prompt text, `openCodeAgentName` on `FileAgentDescriptor`, and `openCodeSkillName`.
   - Fix `findRepoRoot()` (L1022-1036) to locate monorepo root via `packages` + `apps` directories instead of `docker/opencode`.
   - Teach `parseAgentMarkdown` (L194-250) to parse the `files` frontmatter key with the exact same truthy tokens as `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/agentMarkdown.ts:33` (`enabled`, `true`, `yes`, `1`, `on` — case-insensitive after quote stripping; non-truthy values like `false` remain allowed), and fail generation with an actionable error for **both primary agents (`scanAgentsTree`) and sub-agents (`discoverSubAgents`)** if an agent declares `kind: artifact` or truthy `files`.
2. Update `packages/cli/src/__tests__/agent-files.test.ts` and `packages/cli/src/lib/generators/__tests__/agent-files-extension.test.ts` (adding explicit tests for `kind: artifact` rejection, `files: enabled` rejection, `files: true` rejection, `files: false` acceptance, and a sub-agent with truthy `files` rejected), **and the 4 `packages/enterprise` test files that construct `FileAgentDescriptor` literals with `openCodeAgentName`**:
   - `packages/enterprise/src/modules/agent_orchestrator/__tests__/defineFileAgent.test.ts:83-204`
   - `packages/enterprise/src/modules/agent_orchestrator/__tests__/ensureAgentsLoaded.requiredFeatures.test.ts:28`
   - `packages/enterprise/src/modules/agent_orchestrator/__tests__/propose-only-gate-app-tools.test.ts:46,59`
   - `packages/enterprise/src/modules/agent_orchestrator/__tests__/propose-only-gate.test.ts:45,58`
3. Rewrite `open-mercato_agent_orchestrator_*` in `apps/mercato/src/modules/agent_examples/agents/*/{AGENT,OUTCOME}.md` (including `company_researcher/sub-agents/revenue_estimator/AGENT.md`) to native tool names and drop `submit_outcome` prose from `OUTCOME.md`, mirroring the exact edits into `packages/create-app/template/src/modules/agent_examples/agents/`, then run `yarn build:packages && yarn generate` to regenerate `packages/enterprise/src/modules/agent_orchestrator/generated/file-agents.generated.ts` and `.mercato/generated/*`.
- **Verification**: `yarn workspace @open-mercato/cli test agent-files --passWithNoTests=false`, `yarn generate`, `yarn template:sync`, `yarn workspace @open-mercato/enterprise typecheck`, `yarn workspace @open-mercato/enterprise test src/modules/agent_orchestrator/__tests__/defineFileAgent.test.ts src/modules/agent_orchestrator/__tests__/ensureAgentsLoaded.requiredFeatures.test.ts src/modules/agent_orchestrator/__tests__/propose-only-gate src/modules/agent_orchestrator/__tests__/agent-source-files.test.ts src/modules/agent_orchestrator/__tests__/agent-token-usage.test.ts`.

### Phase 6 — Remove Docker, Compose, Starter, Script, and CI OpenCode infra + Tighten MCP Key Mode + Template Sync
1. Delete `docker/opencode/**`, `packages/create-app/template/docker/opencode/**`, `scripts/dev-docker-availability.mjs`, `packages/create-app/template/scripts/dev-docker-availability.mjs`, `scripts/__tests__/{opencode-entrypoint,dev-docker-availability}.test.mjs`; in `packages/enterprise/src/modules/agent_orchestrator/__tests__/webSearchEgress.integration.test.ts`, remove only the `keeps OpenCode native web tools disabled in opencode.jsonc` test case (L132-148) and update its header comment (keeping the ACL, trace capture, and `isolated-vm` no-net sandbox cases intact).
2. Remove `opencode` service and `OPENCODE_*`/`OM_OPENCODE_*`/`OM_HYBRID_OPENCODE_USER`/`OM_HOST_GATEWAY`/`OM_MCP_SHARED_DIR` vars from `starters/docker/compose.{infra,fullapp,fullapp.dev}.yml` **and mirror byte-for-byte** into root `docker-compose{,.fullapp,.fullapp.dev}.yml` (**keep** `MCP_HTTP_HOST: "0.0.0.0"` on the Compose `mcp` service in `compose.fullapp*.yml`, required for container-to-container `app` → `mcp` traffic).
3. Update `packages/create-app/template/docker-compose{,.fullapp,.fullapp.dev}.yml` (including removing `opencode`, `OM_HOST_GATEWAY`, and `OM_MCP_SHARED_DIR`) and `packages/create-app/template/scripts/infra.mjs:24,39` (remove `AGENTS_SERVICE` / `--profile agents`).
4. Remove OpenCode container/password/port/cert/probe logic **and container-to-host `OM_HOST_GATEWAY` plumbing** from `packages/starter/src/{constants,certs,env-setup,infra,providers,steps,cli,supervise,doctor,waits}.mjs`, `packages/starter/README.md`, and `packages/starter/src/__tests__/{starter,service-compose-security,existing-infra}.test.mjs`:
   - In `packages/starter/src/doctor.mjs`: delete `probeContainerToHost`, `hostIpCandidates`, `detectHostGateway`, `checkContainerToHost` (`L378-462`), the `includeContainerProbe` option and call (`L464,484`), and now-unused `spawnSync` import (`L1`); remove `includeContainerProbe: true` from `packages/starter/src/cli.mjs:413`.
   - In `packages/starter/src/steps.mjs`: delete `startHostProbeListener` (`L817-835`), `hostGatewayStep` (`L837-879`), its registration in `buildUpSteps()` (`L892`), and now-unused imports (`spawn` `L1`, `resolveStackPorts` `L9`, `detectHostGateway` `L10`, `addEnvValue` `L13`).
   - In `packages/starter/src/__tests__/starter.test.mjs`: remove `hostGatewayStep`/`detectHostGateway`/`hostIpCandidates` imports (`L14,18`), the `detectHostGateway` and `hostIpCandidates` tests (`L431-463`), and the `hostGatewayStep.appliesTo(ctx)` assertions (`L836,1136`).
5. Tighten `packages/ai-assistant/src/modules/ai_assistant/lib/mcp-ensure-api-key.ts` file mode from `0o644` to `0o600` in both `writeSecretFile` (`L49-55`, plus comment) **and** the non-hybrid reuse path (`L74-76`: attempt `await fs.chmod(options.filePath, 0o600)` inside a best-effort `try/catch` that logs a warning via `createLogger('ai_assistant')` on `EROFS`/`EPERM` failure without rejecting a valid key, so existing writable `mcp_shared` volumes tighten automatically while custom read-only or other-owner mounts still succeed): the non-root `opencode` container is now gone, and both `app` and `mcp` run as `user: "0"` in all shipped `compose.fullapp*.yml` files (custom non-root deployments should run `app` and `mcp` under matching UIDs). Update `mcp-ensure-api-key.test.ts` to assert `0o600` on creation, `0o644` → `0o600` tightening on reuse (POSIX), warning + `{ status: 'valid' }` fallback when `fs.chmod` fails on reuse, and removal of the obsolete `OM_TEST_OPENCODE_IMAGE` container test (`L100-126`).
6. Update `scripts/dev.mjs`, `scripts/dev-mcp.mjs`, and template sync:
   - In `scripts/dev.mjs`: remove the `dev-docker-availability.mjs` import (`L37`), unused `noInfra` / comment (`L259-261`), OpenCode state flags (`opencodeKeyRefreshNeeded`, `opencodeEndpointRefreshNeeded`, `opencodeLastRestartEndpoint` and their assignments at `L2442`, `L2721`, `L3017`), and OpenCode helper functions (`fetchOpencodeMcpStatus`, `resolveOpencodeComposeArgs`, `opencodeRestartCommand`, `dockerUnavailableNoticeShown`, `noteDockerUnavailable`, `isOpencodeContainerRunning`, `restartOpencodeContainer`, `checkOpencodeMcpWiring`, `refreshOpencodeMcpBinding` and its calls at `L2657`, `L2700`), and strip OpenCode wording from the rotation hint (`L2443`, keeping the `isKeyRotationOutput` log) and comments (`L2650`, `L2976`). **Explicitly preserve** `scripts/dev-mcp.mjs` auto-start, `provisionMcpApiKey` error handling (`L2450-2480`), `waitForMcpHealthy`, `readKnownMcpApiKeys`, `armLazyMcpEndpoint`, `runMcpLifecycle`, `resolveLazyMcpProxyHost`, and `prepareMcpEndpoint`.
   - In `scripts/dev-mcp.mjs`: drop the `if (platform === 'linux') return '0.0.0.0'` branch from `resolveDevMcpHost()` (`L47-59`) while **keeping the exported function** returning explicit trimmed `MCP_HTTP_HOST` or `null` (loopback default on every platform, matching `scripts/dev.mjs:59,2685,2978`), and update its JSDoc (`L47-53`) and `resolveMcpKeyFilePath` comment (`L122-124`).
   - Update `scripts/template-sync.ts` (drop `OPENCODE_URL` from `STANDALONE_ENV_OPTION_KEYS` and remove `dev-docker-availability.mjs` entry), clean `.gitignore:139-140,196-197`, `apps/mercato/.env.example`, and `.devcontainer/devcontainer.json:25-26`, then run `yarn template:sync:fix` (which also mirrors `scripts/dev.mjs` and `scripts/dev-mcp.mjs` into `packages/create-app/template/scripts/`).
7. Remove `Build opencode container` step from `.github/workflows/ci.yml:2053,2072-2076`.
8. Update `scripts/__tests__/{dev-mcp,fullapp-dev-agent-security,fullapp-compose-encryption,fullapp-compose-runtime-env,fullapp-compose-traefik-ports,fullapp-traefik-tls,resolve-ci-scope,template-sync-env-example}.test.*` (explicitly updating `scripts/__tests__/dev-mcp.test.mjs:246-256` to assert `resolveDevMcpHost()` returns `null` on `linux`, `darwin`, and `win32` when `MCP_HTTP_HOST` is unset or blank, and honors explicit `MCP_HTTP_HOST` on every platform).
- **Verification**: `yarn test:scripts` (runs `scripts/__tests__/*` including `root-compose-backcompat.test.mjs` and `packages/starter/src/__tests__/*.test.mjs`), `node --test packages/starter/src/__tests__/*.test.mjs`, `yarn workspace @open-mercato/ai-assistant test src/modules/ai_assistant/lib/__tests__/mcp-ensure-api-key.test.ts`, `yarn workspace @open-mercato/enterprise test src/modules/agent_orchestrator/__tests__/webSearchEgress.integration.test.ts`, `yarn template:sync`.

### Phase 7 — Governance, Docs, Skills, Standalone Harness, Spec & Upgrade Notes
1. Remove the 4 `agent_orchestrator.*opencode*` keys across 4 locales in `scripts/i18n-baseline.json`.
2. Relocate the Azure Responses-API adapter documentation linked by `packages/ai-assistant/AGENTS.md:387` into `apps/docs/docs/framework/ai-assistant/` (or `packages/ai-assistant/AGENTS.md`), then delete `.ai/docs/opencode-runtime.md` and `RUN_AGENT_ON_OPENCODE_WINDOWS.md`.
3. Rename `packages/enterprise/src/modules/agent_orchestrator/.ai/skills/om-create-opencode-agent` → `om-create-file-agent` and update symlink `.ai/skills/om-create-file-agent` + strip OpenCode/`artifact`/`submit_outcome`/`docker/opencode` from `SKILL.md`; clean `.ai/skills/om-create-ai-agent/SKILL.md:10` and `.ai/skills/om-dev-container-maintenance/references/audit-checklist.md:24`.
4. Update 18 docs files under `apps/docs/docs/` (explicitly updating `apps/docs/docs/framework/ai-assistant/mcp.mdx:34,42` to remove the Linux `0.0.0.0` / OpenCode container exception from the loopback caution and OpenCode references in the Managed MCP note), `packages/ai-assistant/README.md` (32 lines of OpenCode setup/architecture docs), `packages/enterprise/README.md:120`, `docs/agent-dla-biznesu.md`, `docs/manuals/windows/windows-setup-manual-{en,pl}.html` (explicitly removing the `OM_HOST_GATEWAY` / container-to-host doctor troubleshooting row at `L174` in both files), `docker/{,certs/}README.md`, `starters/{,docker/}README.md`, `.ai/docs/agent-orchestrator/*.md`, and `AGENTS.md` (root, `packages/ai-assistant`, `packages/enterprise/src/modules/agent_orchestrator`, `packages/create-app/template`).
5. Update `packages/create-app/agentic/**` (`guides/ai-workflows.md`, `shared/AGENTS.md.template`, `shared/ai/skills/om-create-ai-agent/**`, `om-module-scaffold/SKILL.md`, `shared/ai/harness/cases.json`) and its 2 guard tests (`agent-surface-coverage.test.ts`, `agent-offline-eval-harness.test.mjs`).
6. Update `.ai/specs/enterprise/agent-orchestrator/2026-07-07-lightweight-agent-runtime.md` (Phase 6 changelog referencing this spec, plus update L200's outdated note on external MCP clients for `load_skill`/`run_skill_script`).
7. Add `upgrade-notes/unreleased/2026-12-24-remove-opencode-and-legacy-command-palette.md` (including the awaited `isStrategyAvailable` behavior change on `GET /api/ai_assistant/health`, and noting that Linux `yarn dev` now binds MCP to loopback by default so developers reaching the dev MCP server from a container or LAN must set `MCP_HTTP_HOST`), and verify `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` (created in Phase 1) matches the final shipped surfaces.
- **Verification**: `node scripts/check-upgrade-notes-fragments.mjs`, `yarn i18n:check-sync`, `yarn agents:check-budget`, `yarn deprecations:check`, `yarn test:create-app`, final `git grep -i opencode` audit — allowed survivors: archival `.ai/specs/`, `.ai/runs/`, `.ai/analysis/`, `.ai/qa/`, `.ai/mockups/`, `CHANGELOG.md`, `BACKWARD_COMPATIBILITY.md` exemption pointer, `upgrade-notes/{unreleased,versions,compatibility-records}/*` / `om-auto-upgrade-*`, `runReasoningTokens.ts:28` + `__tests__/run-reasoning-tokens.test.ts:104`, `i18n/.hardcoded-allowlist.json:8` (archived spec citation), `rewriteOpenCodeToolNames()` (`fileAgentNative.ts` + `file-agent-native.test.ts`), immutable historical migrations (`Migration20260523234901.ts` + new drop migrations), archival `report-high.md`, unrelated `openCodeView` identifier (`workflows/.../codeView.test.tsx:118`), and external CLI mentions (including root `README.md:133`) — plus `git grep -E 'submit_outcome|agentRunSession|agent_run_session|ai-assistant/frontend'` audit — allowed survivors: archival `.ai/{specs,runs,analysis}/`, immutable historical migrations (`Migration20260906141535_agent_orchestrator.ts`, `Migration20261214120000_agent_orchestrator_currencies_rollups_indexes.ts`, `Migration20261216120000_agent_orchestrator_entity_hygiene.ts`, plus the new drop migration), `upgrade-notes/{unreleased,versions,compatibility-records}/*`, and negative-guard assertions in `packages/enterprise/src/modules/agent_orchestrator/__tests__/file-agent-native.test.ts:76,89,102`.

### Integration & E2E Coverage Plan
| Path / Flow | Verification Spec |
|---|---|
| Unified AI launcher & topbar health | `packages/ui/src/ai/__integration__/TC-AI-LAUNCHER-001-footer.spec.ts` + `packages/ai-assistant/.../TC-AI-IMAGE-001.spec.ts` (`chat` + `standalone` surfaces; legacy surfaces removed) |
| Removed legacy routes & live `/api/ai_assistant/health` + Settings UI | New/extended integration spec covering: `POST /api/ai_assistant/chat` and `POST /api/ai_assistant/route` returning `404`; live `GET /api/ai_assistant/health` against a running MCP HTTP server (`200`, `healthy: true`, `mcpHealth.healthy: true`, no `opencode`/`mcp`/`url` keys) and with MCP unreachable (`200`, `healthy: true`, `mcpHealth.healthy: false`); Settings → Connections panel showing MCP Server & Search cards without the OpenCode card |
| External MCP HTTP server & Code Mode | Existing `TC-AI-MCP-SERVER-019`, `TC-AI-MCP-HYBRID-001`, `TC-AI-SESSION-KEY-006` (must remain green with OpenCode gone) |
| Native file agents + governance + callSettings refusal | `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-RUN-CALLSETTINGS-001.spec.ts` (updated to `external` runtime; requires `OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS=true` and `elevenlabs.conversations.start` on `admin`, asserted without skipping in the enterprise CI lane) + native file-agent unit/integration suites |
| GDPR subject return & two-person erasure | `packages/enterprise/src/modules/data_exit/__integration__/TC-PRIVACY-AGENT-RETURN-001.spec.ts` (updated after `agent_run_sessions` drop; `agent_run_artifacts` return still verified) + `two-person-erasure-approval.test.ts` |
| Compose & standalone template parity | `scripts/__tests__/root-compose-backcompat.test.mjs`, `yarn template:sync`, `packages/create-app/src/lib/agent-{surface-coverage,offline-eval-harness}.test.*` |

---

## Risks & Impact Review

### Risk Register

#### Orphaned `encryption_maps` Rows Aborting Key Rotation (`rotate-encryption-key` / `decrypt-database`)
- **Scenario**: `agent_run_sessions` is dropped and `AgentRunSession` metadata is removed from code while per-tenant live rows for `agent_orchestrator:agent_run_session` (backfilled by `Migration20261214120000`) remain in `encryption_maps`. `classifyEncryptionMap` / `resolveRotationMaps` in `packages/core/src/modules/entities/cli.ts` marks those rows `unresolvable` and aborts key rotation and database decryption for every affected tenant.
- **Severity**: **Critical**
- **Affected area**: Tenant encryption key rotation & decryption (`packages/core/src/modules/entities/cli.ts`), `agent_orchestrator`.
- **Mitigation**: The Phase 2 `agent_run_sessions` drop migration soft-deletes live `encryption_maps` rows (`deleted_at = now(), is_active = false, updated_at = now()`) guarded by `to_regclass('encryption_maps') IS NOT NULL`, verified by a `rotate-encryption-key` CLI test (`packages/core/src/modules/entities/__tests__/cli-rotate-encryption.test.ts` pattern).
- **Residual risk**: Low.

#### Silent Breakage of Two-Person GDPR Erasure Approval (`subjectErasureService.ts` Raw SQL)
- **Scenario**: `api_keys.opencode_session_id` is dropped by migration while `packages/enterprise/src/modules/data_exit/lib/subjectErasureService.ts:100-118` still selects `opencode_session_id`. PostgreSQL throws `42703`, caught by the function's `catch` block, returning `null` and silently breaking API-key requester identification.
- **Severity**: **Critical**
- **Affected area**: `packages/enterprise/src/modules/data_exit` (GDPR erasure approval), `packages/core/src/modules/api_keys`.
- **Mitigation**: Update `subjectErasureService.ts:100-118` and `two-person-erasure-approval.test.ts` in the exact same phase/PR (Phase 4) as the `DROP COLUMN` migration, and verify with `two-person-erasure-approval.test.ts` plus a repo-wide `git grep opencode_session_id` check before merge.
- **Residual risk**: Low (compile/grep/test verifiable).

#### Rolling-Deploy Crash on `DROP COLUMN api_keys.opencode_session_id` / `DROP TABLE agent_run_sessions`
- **Scenario**: An operator runs `yarn db:migrate` while older application replicas are still serving traffic; old replicas execute ORM queries selecting `api_keys.opencode_session_id` or accessing `agent_run_sessions` and fail with PG `42703` / `42P01`.
- **Severity**: **High**
- **Affected area**: Auth / API-key authentication (`packages/core/src/modules/api_keys`), `agent_orchestrator`.
- **Mitigation**: Document explicit deployment order in `upgrade-notes/unreleased/` and `upgrade-notes/compatibility-records/` ("stop old instances before running `yarn db:migrate`"). Both migrations remain idempotent (`DROP ... IF EXISTS`) and reversible (`down()` restores schema).
- **Residual risk**: Low-Medium — accepted by maintainer as part of the deliberate single-stage breaking release.

#### Accidental Removal of Shared Primitives (`sandbox.ts` / `isolated-vm`, `agent_run_artifacts`, `api_keys` Session Keys, `workflows` Deferred Queue)
- **Scenario**: Cleanup removes `ai-assistant/lib/sandbox.ts` (`isolated-vm`), `lib/truncate.ts`, `agent_run_artifacts`, `api_keys.sessionTokenHash`, `AgentCallSettingsUnsupportedError`, or `workflows` deferred/queued `INVOKE_AGENT` — breaking native file-agent scripts, GDPR tenant purge, MCP HTTP `_sessionToken`, or ElevenLabs external agents.
- **Severity**: **High**
- **Affected area**: `agent_orchestrator`, `privacy`, `data_exit`, `ai-assistant`, `workflows`, `enterprise-elevenlabs`.
- **Mitigation**: Each preserved surface is explicitly enumerated in this spec's Architecture and Data Models sections, guarded by existing unit/integration suites (`sandboxedScript`, `tenantPurgeService`, `TC-PRIVACY-013/017`, `TC-AI-SESSION-KEY-006`, `external-runtime-dispatch.test.ts`), and excluded from every Phase's delete list.
- **Residual risk**: Low.

#### Broken Health & MCP Status Across Settings, Overview, Playground, and `<AiAssistantLauncher>`
- **Scenario**: Deleting `handleOpenCodeHealth` without rewriting `GET /api/ai_assistant/health` or updating `AiAssistantSettingsPageClient.tsx` (which currently reads `health.mcp` instead of `health.mcpHealth`) causes Settings/Overview/Playground to display MCP as permanently disconnected or hides `<AiAssistantLauncher>`.
- **Severity**: **Medium**
- **Affected area**: `packages/ai-assistant`, `packages/ui/src/ai`, `packages/enterprise/src/modules/agent_orchestrator`.
- **Mitigation**: Phase 2 switches `agent_orchestrator` UI (`systemHealth.ts`, `playground/page.tsx`) to `mcpHealth` (which today's `/api/ai_assistant/health` already emits); Phase 3 atomically rewrites `/api/ai_assistant/health` (returning `healthy: true` + `mcpHealth` with a bounded 5s timeout) alongside `AiAssistantSettingsPageClient.tsx`, verified by `api/health/__tests__/route.test.ts`, `system-health.test.ts`, and `TC-AI-LAUNCHER-001-footer.spec.ts`.
- **Residual risk**: Low.

#### CLI Generator / CI / Template-Sync / Harness Regressions
- **Scenario**: Deleting `docker/opencode/` breaks `agent-files.ts` `findRepoRoot()`, `.github/workflows/ci.yml` Docker build, `root-compose-backcompat.test.mjs`, `scripts/template-sync.ts`, `mcp-ensure-api-key.test.ts:108`, or `packages/create-app` agentic harness regex tests.
- **Severity**: **Medium**
- **Affected area**: Build/CI pipeline, `packages/cli`, `packages/create-app`, `packages/starter`, `scripts/`.
- **Mitigation**: Phases 5–7 address every identified guard explicitly (`findRepoRoot()`, CI step removal, root ↔ starter compose mirror, `yarn template:sync:fix`, allowlists, and harness tests) with dedicated verification commands at each phase.
- **Residual risk**: Low.

#### Out-of-Tree Consumers of `artifact` / `files.enabled` or `OPENCODE_*`
- **Scenario**: A downstream standalone app still sets `OPENCODE_PROVIDER` or declares an `artifact` / `files.enabled` agent after upgrading.
- **Severity**: **Medium**
- **Affected area**: Downstream standalone applications.
- **Mitigation**: Manifest-defined file agents declaring `kind: artifact` or truthy `files` (`enabled`/`true`/`yes`/`1`/`on`, primary or sub-agents) are rejected at `yarn generate` (not at `loadFileAgents()` or `agentRuntime.run()`, because `FileAgentDescriptor` carries no `files` field). For runtime/code paths, native (`runtime !== 'external'`) `resultKind: 'artifact'` fails closed in `defineAgent()`, `registerFileAgent()`, `loadFileAgents()`, and `agentRuntime.run()`, and directly registered native `files.enabled` entries fail closed in `registerFileAgent()` and `agentRuntime.run()` (`runtime: 'external'` artifact agents remain accepted). `upgrade-notes/unreleased/` lists every removed env var, export, route, and migration step; `rewriteOpenCodeToolNames()` remains in `fileAgentNative.ts` for out-of-tree `AGENT.md` tool-name compatibility.
- **Residual risk**: Low (expected for a documented breaking change).

---

## Final Compliance Report — 2026-12-24

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/ai-assistant/AGENTS.md`
- `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/cli/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md` & `UPGRADE_NOTES.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules; preserve tenant/org scoping | Compliant | No new ORM links; all retained queries keep `tenantId` + `organizationId` scoping |
| root `AGENTS.md` | Never edit generated files by hand; run generators | Compliant | `file-agents.generated.ts` & `.mercato/generated/*` via `yarn generate`; `tableInventory.generated.ts` via `yarn build:packages && node scripts/generate-rls-table-inventory.mjs` |
| root `AGENTS.md` | Mirror `apps/mercato` + `.env.example` + `scripts/dev.mjs` into `packages/create-app/template` (`yarn template:sync:fix`) | Compliant | Covered explicitly in Phases 3 & 6 with `yarn template:sync` |
| root `AGENTS.md` + `UPGRADE_NOTES.md` | Never edit `UPGRADE_NOTES.md` directly; ship `upgrade-notes/unreleased/` fragment | Compliant | Phase 1 adds `upgrade-notes/compatibility-records/` and Phase 7 adds `upgrade-notes/unreleased/` (validated via `node scripts/check-upgrade-notes-fragments.mjs`) |
| `BACKWARD_COMPATIBILITY.md` | Pre-GA exemption for `agent_orchestrator` (step 4 required); Deprecation protocol for OSS surfaces | **Exempted (Maintainer Exemption)** | Single-stage breaking removal authorized by core-team maintainer `@kmrosiek` (2026-12-24, [PR #14312](https://github.com/open-mercato/open-mercato/pull/14312)); Phase 1 adds an undated-heading exemption pointer (≤300 bytes, staying ≤48,000 bytes) in `BACKWARD_COMPATIBILITY.md` linking to `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md`, paired with `upgrade-notes/unreleased/` |
| `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md` | Stacked migrations + `.snapshot-open-mercato.json`; keep `encryption.ts` in sync; preserve propose-only gates | Compliant | Stacked `DROP TABLE` migration + snapshot + `encryption.ts` sync; native `readOnly` + `mutationPolicy: 'read-only'` and `loadFileAgents` mutation-tool gate preserved |
| `packages/core/AGENTS.md` | API routes export `openApi` and per-method `metadata`; migrations ship with snapshots | Compliant | Rewritten `health/route.ts` and `settings/route.ts` retain `openApi` + `metadata`; `api_keys` migration updates `.snapshot-open-mercato.json` |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | Semantic status tokens, Tailwind text scale, `lucide-react`, `apiCall`, Frontend Architecture Contract | Compliant | Net deletion of 36 client files and 5 npm deps; touched files obey Boy Scout rule and Frontend Architecture Contract |
| `packages/create-app/AGENTS.md` | Keep standalone template + agentic harness + instruction budget in sync | Compliant | Phases 6–7 sync template, update `agentic/` + guard tests, verify `yarn agents:check-budget` and `yarn test:create-app` |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `agent_run_sessions` & `api_keys.opencode_session_id` removed consistently; `agent_run_artifacts` and `agent_runs.runtime` historical rows preserved |
| API contracts match UI/UX section | Pass | `/api/ai_assistant/health` (`mcpHealth`, `search`) matches Settings, Overview, Playground, and `<AiAssistantLauncher>` |
| Risks cover all destructive operations | Pass | Covers raw SQL `subjectErasureService.ts`, rolling-deploy DDL risk, shared-primitive retention, health rewiring, and CI/template guards |
| Commands/events consistent | Pass | No new mutations; `submit_outcome` MCP tool removed; existing artifact/run commands & events preserved |
| Phasing preserves buildability | Pass | Consumer migrations (Phase 1) precede runtime/package deletions (Phases 2–4), followed by CLI/infra/template/docs (Phases 5–7) |

### Non-Compliant Items
- **Rule**: `BACKWARD_COMPATIBILITY.md` Deprecation Protocol steps 1–3 ("Never remove or rename a public contract surface in a single release", including `@open-mercato/ai-assistant/frontend`, `POST /api/ai_assistant/{chat,route}`, `OPENCODE_*`, and `api_keys.opencode_session_id`).
- **Source**: `BACKWARD_COMPATIBILITY.md` (lines 8–15, 239–240).
- **Gap**: Single-stage removal without a 1-minor bridge release.
- **Resolution / Exemption**: Explicitly authorized by core-team maintainer `@kmrosiek` (`.github/core-team.json`, 2026-12-24, [PR #14312](https://github.com/open-mercato/open-mercato/pull/14312)). Phase 1 creates `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` (enumerating every removed OSS surface and `OPENCODE_*` env var, sign-off, and migration paths) and adds a concise undated-heading exemption pointer (≤300 bytes, keeping `BACKWARD_COMPATIBILITY.md` ≤ 48,000 bytes, passing `node scripts/check-upgrade-notes-fragments.mjs`) linking to it; paired with this spec's *Migration & Backward Compatibility* section and Phase 7's `upgrade-notes/unreleased/` operator/developer instructions.

### Verdict
**Compliant after pre-implementation audit rounds 1–6 fixes (with maintainer OSS single-stage removal exemption by `@kmrosiek`)** — ready for re-audit and implementation.

---

## Changelog

### 2026-12-24 (pre-implementation audit rounds 1–6 fixes)
- Addressed all confirmed findings from pre-implementation audit rounds 1 (`C1`–`C3`, `I1`–`I8`, `N1`–`N4`), 2 (`C1`, `I1`–`I2`, `N1`–`N4`), 3 (`C1`, `I1`, `N1`–`N5`), 4 (`C1`, `I1`–`I2`, `N1`–`N2`), 5 (`I1`, `N1`–`N2`), and 6 (`I1`, `N1`–`N4`):
  - **OSS breaking-change governance & CI budget (`R1 C3`/Option A, `R1 I8`, `R1 N4`, `R2 C1`, `R3 N2`)**: Added explicit Status header, recorded `@kmrosiek` (2026-12-24, PR #14312) sign-off, moved creation of `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md` (full OSS surface + env var list including `OPENCODE_MCP_KEY_WAIT_SECONDS`, sign-off, migration paths) into Phase 1 with a ≤300-byte undated-heading exemption pointer in `BACKWARD_COMPATIBILITY.md` (staying ≤48,000 bytes for `node scripts/check-upgrade-notes-fragments.mjs`), and corrected contract table numbering (`§12 & §14`).
  - **Health probe & request path (`R1 C1`, `R1 I2`, `R1 I4`, `R2 N3`)**: Switched `GET /api/ai_assistant/health` from nonexistent `MCP_SERVER_URL` to real `MCP_URL ?? http://localhost:${MCP_DEV_PORT ?? '3001'}` reusing moved `checkMcpHealth` (`lib/mcp-health.ts`), added `MCP_URL`/`MCP_DEV_PORT`/`MCP_HEALTH_TIMEOUT_MS` to Retained Environment Variables, defined `ctx.auth` + single disposed container + parallel checks + `0` DB statements contract, documented unchanged `401`/`500` envelopes, and called out awaiting `searchService.isStrategyAvailable('fulltext')` (fixing the unawaited-Promise bug, with upgrade-note callout and `false`-case test).
  - **Key rotation, native file-agent load safety & runtime contracts (`R1 C2`, `R2 I2`, `R2 N4`, `R3 C1`, `R3 I1`, `R3 N1`, `R4 C1`)**: Added guarded `encryption_maps` soft-delete for `agent_orchestrator:agent_run_session` to the Phase 2 drop migration (with idempotent `buildEncryptionMapBackfillSql` rollback in `down()`), Risk Register entry, and `rotate-encryption-key` CLI test (`cli-rotate-encryption.test.ts` pattern); defined fail-closed skip + warning + unit tests in `loadFileAgents()` (`defineAgent.ts`) when `./fileAgentNative` import fails or `attachStrictModelSchema`/`buildFileAgentAiDefinition` throws; documented both exact `no_active_run` refusal shapes (`load_skill`/`run_skill_script` vs unchanged `delegate_agent` `{ ok: false, agentId, error: 'no_active_run' }`); aligned `artifact` / `files.enabled` fail-closed enforcement with actual code (`FileAgentDescriptor` carries no `files` field, so manifest `files` — matching `agentMarkdown.ts` truthy tokens `enabled`/`true`/`yes`/`1`/`on` on primary and sub-agents — is gated at `yarn generate` with explicit CLI tests, `loadFileAgents()` skips manifest `resultKind === 'artifact'`, direct `defineAgent()` / `registerFileAgent()` / `agentRuntime.run()` reject native `artifact` / `files.enabled`, `AgentRuntimeUnsupportedError` stays unmapped in `aiAgentRunDispatcher.ts` → generic `500` on `run-object`, and `runtime: 'external'` artifact agents remain accepted).
  - **Executable phase checks, phasing, contracts, coverage & inventory (`R1 I1`, `R1 I3`, `R1 I5`–`I7`, `R1 N1`–`N3`, `R2 I1`, `R2 N1`–`N2`, `R3 N3`–`N5`, `R4 I1`–`I2`, `R4 N1`–`N2`)**: Replaced nonexistent `yarn template:sync:check` and invalid `yarn test <path>` commands across all phases with runnable `yarn template:sync`, `yarn workspace <pkg> test <path>`, `yarn workspace @open-mercato/app typecheck` (plus `yarn.lock` update in Phase 3), and `node --test <file>` commands plus `node scripts/check-upgrade-notes-fragments.mjs`; narrowed `findRepoRoot()` probe in Phase 5 to `packages` + `apps` only; kept standalone template `BackendHeaderChrome` + `agent_examples` widget/i18n edits in Phase 3 while moving `agent_examples/agents/*/{AGENT,OUTCOME}.md` (+ template mirror) rewrites into Phase 5 right before `yarn generate` (with `agent-source-files.test.ts`, `agent-token-usage.test.ts`, and `yarn template:sync` in Phase 5 verification so the committed manifest never drifts); removed only the `opencode.jsonc` test case from `webSearchEgress.integration.test.ts` in Phase 6 step 1 + added it to Phase 6 verification; documented `TC-AGENT-RUN-CALLSETTINGS-001` external-agent (`OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS=true` + `elevenlabs.conversations.start`) CI prerequisite; preserved `inbox-ops/lib/llmProvider.ts` exports with `string` provider IDs; moved `mcp-ensure-api-key.ts` `0o600` tightening to Phase 6; added integration coverage for removed `404` routes + live `/api/ai_assistant/health` + Settings UI; renamed `"agent_orchestrator.submit_outcome"` fixture in `generated-registry-loader.test.ts:465,565`; added missed files (`packages/ai-assistant/README.md`, `api/agents/[id]/files/route.ts:67`, comment-only files, `.gitignore`, `packages/enterprise/README.md`, `docs/`, tests) and expanded Phase 7's final grep audit with verified allowed survivors for both `opencode` and `submit_outcome|agentRunSession|agent_run_session|ai-assistant/frontend`.
  - **Dev MCP loopback default, key-file reuse chmod & surgical `dev.mjs` cleanup (`R5 I1`, `R5 N1`–`N2`, `R6 N3`)**: Dropped the Linux `0.0.0.0` branch from `resolveDevMcpHost()` in `scripts/dev-mcp.mjs:47-59` (keeping the export returning explicit `MCP_HTTP_HOST` or `null` loopback on all platforms, mirrored via `yarn template:sync:fix`, while keeping `MCP_HTTP_HOST: "0.0.0.0"` on Compose `mcp` services), with updates to `scripts/__tests__/dev-mcp.test.mjs:246-256`, `lib/http-server.ts:96-103`, `apps/docs/docs/framework/ai-assistant/mcp.mdx:34,42`, Retained Environment Variables (`MCP_HTTP_HOST`), and Phase 7 upgrade notes; added best-effort `fs.chmod(options.filePath, 0o600)` with `createLogger('ai_assistant')` warning fallback on the non-hybrid reuse path (`mcp-ensure-api-key.ts:74-76`) + POSIX unit tests (including `chmod` failure fallback) + removal of obsolete `OM_TEST_OPENCODE_IMAGE` test (`L100-126`); replaced the broad `scripts/dev.mjs` line range in Phase 6 step 6 with exact OpenCode symbols to delete and MCP lifecycle helpers to preserve.
  - **Starter container-to-host removal, playground condition & remaining inventory (`R6 I1`, `R6 N1`–`N2`, `R6 N4`)**: Named starter container-to-host `OM_HOST_GATEWAY` plumbing for deletion in Phase 6 step 4 (`doctor.mjs` `probeContainerToHost`/`hostIpCandidates`/`detectHostGateway`/`checkContainerToHost`/`includeContainerProbe`/`spawnSync`, `cli.mjs:413`, `steps.mjs` `startHostProbeListener`/`hostGatewayStep`/`buildUpSteps()` + unused imports, `starter.test.mjs` imports/tests/assertions) and added `OM_HOST_GATEWAY` + `OM_MCP_SHARED_DIR` to Removed Environment Variables, Breaking-Contract Table, Phase 1 compatibility record, Phase 6 compose steps, and Phase 7 Windows manuals (`L174`); fixed `playground/page.tsx:334` condition (`!== 'opencode'` → `!== 'external'`, distinct from `L535` `=== 'external'`); added `src/modules/inbox_ops/__tests__/llmProvider.factory.test.ts` to Phase 1 verification; added `TC-AGENT-PERF-ENV-README.md:83,88`, `data/entities.ts:260,2060`, `api/agents/[id]/route.ts:84,164`, and explicit `/legacy` comment note on `backend/config/ai-assistant/page.{tsx,meta.ts}`.

### Review — 2026-12-24
- **Reviewer**: Agent (fresh-context independent adversarial review, §1 scope-cohesion **PASS**, 10+ repo citations verified)
- **Security**: Passed after revision — added explicit fail-closed eviction in `registerNativeFileAgentDefinitions()` (`defineAgent.ts:796-831`) on ID collision/registration failure and explicit `0o600` tightening check in `mcp-ensure-api-key.ts:49-55`.
- **Performance**: Passed after revision — added Performance, Cache & Scale (§6) section, `MCP_HEALTH_TIMEOUT_MS` (5s) bound on `/api/ai_assistant/health`, and `widget.client.tsx` (574 LOC) Frontend Architecture Contract ledger row.
- **Cache**: Passed (N/A — no new caches; `server.apiKeyCache.test.ts` updated alongside `opencodeSessionId` removal).
- **Commands**: Passed — `submit_outcome` removed; artifact/run/trace commands & events preserved.
- **Risks**: Passed after revision — moved `/api/ai_assistant/health` rewrite from Phase 1 into Phase 3 (zero broken intermediate window), corrected `422 agent_call_settings_unsupported` vs `dispatch_option_unsupported`, wired `AgentRuntimeUnsupportedError` (`422 agent_runtime_unsupported`), added 3 enterprise `FileAgentDescriptor` tests to Phase 5, fixed `agent_run_sessions_session_token_unique` rollback name, fixed `tableInventory.generated.ts` regeneration command (`node scripts/generate-rls-table-inventory.mjs`), added missing `"use client"` ledger rows + `backend/overview/page.tsx` correction, and added Boy Scout DS fixes (`text-[11px]` → `text-xs`, inline `<svg>` → `Check`).
- **Verdict**: Approved (after applying all 9 findings)

### 2026-12-24 (revision)
- Resolved all 9 findings from fresh-context adversarial review (4 High, 3 Medium, 2 Low) — see Review entry above.

### 2026-12-24
- Initial specification authored from the repository-wide read-only OpenCode removal audit (`opencode-removal-analysis.md`) and maintainer decisions: single-stage breaking removal of OpenCode + Legacy Command Palette, retain external MCP servers + MCP Code Mode (`codemode-tools.ts`) + `yarn dev` MCP auto-start, hard-drop `agent_run_sessions` and `api_keys.opencode_session_id`, retain `agent_run_artifacts` and historical `runReasoningTokens('opencode')`, keep `__files` `warn + drop` until follow-up native file-plane ticket, rename `om-create-opencode-agent` → `om-create-file-agent`.
