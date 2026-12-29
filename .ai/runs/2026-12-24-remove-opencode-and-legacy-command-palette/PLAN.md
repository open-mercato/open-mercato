# Execution Plan — Remove OpenCode Runtime and Legacy Command Palette

- **Date:** 2026-12-24
- **Branch:** `feat/remove-opencode-and-legacy-command-palette`
- **Source spec:** `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md` (Refs #14312)
- **Engine:** `om-auto-create-pr-loop` (43 steps > `engine.loopStepThreshold` of 20)
- **Validation runner:** local mode (`yarn ...`; no compose `app` container running)

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Create compatibility record and add exemption pointer to BACKWARD_COMPATIBILITY.md | inline | done | a19a853c6dc |
| 1 | 1.2 | Migrate inbox-ops llmProvider off opencode-provider | inline | done | 815c8fbc362 |
| 1 | 1.3 | Migrate ai-assistant settings API route off opencode-provider | inline | done | c8ae565c9c3 |
| 1 | 1.4 | Remove OPENCODE env fallbacks from model-factory, presets, and LLM adapters | inline | done | 037ee392f38 |
| 1 | 1.5 | Update AiAssistantLauncher setup instructions to OM_AI_PROVIDER and text-xs | inline | done | 70b8450b6ef |
| 2 | 2.1 | Delete OpenCode-exclusive runtime files and tests in agent_orchestrator | inline | done | 1fc6ca105cf |
| 2 | 2.2 | Remove submit_outcome tool and OpenCode DI bindings from agent_orchestrator | inline | done | 1af295087ea |
| 2 | 2.3 | Remove OpenCode dispatch and add fail-closed native file-agent and artifact guards | inline | done | 0c4ee8a67d7 |
| 2 | 2.4 | Remove agentRunSessionStore fallback from activeAgent and webSearch guardrails | inline | done | 96570f13f3f |
| 2 | 2.5 | Add AgentRuntimeUnsupportedError and clean trace, eval, event, and comment references | inline | done | fe320d4ed46 |
| 2 | 2.6 | Update agent_orchestrator health, UI, API routes, CLI, and i18n | inline | done | 0e765341dea |
| 2 | 2.7 | Hard-drop agent_run_sessions table, encryption_maps cleanup, privacy, and tableInventory | inline | done | d9cbbf2557d |
| 2 | 2.8 | Update agent_orchestrator unit, guard, rotation CLI, and integration tests | inline | done | da3dc1b3ef2 |
| 3 | 3.1 | Extract mcp-health helper and delete OpenCode and Legacy Command Palette in ai-assistant | inline | done | 1d9d308ad58 |
| 3 | 3.2 | Rewrite GET /api/ai_assistant/health and update AiAssistantSettingsPageClient atomically | inline | done | b528e0323d9 |
| 3 | 3.3 | Update ai-assistant package.json, yarn.lock, exports, DI, i18n, and tests | inline | done | 3e8d7ed0b3a |
| 3 | 3.4 | Remove AiAssistantShellIntegration and update BackendHeaderChrome in app and template | inline | done | 1285846aca4 |
| 3 | 3.5 | Clean agent_examples widget and i18n in app and template | inline | done | 35b4a23cb3d |
| 3 | 3.6 | Prune deleted-file entries from deprecation and peer-deps allowlists | inline | done | 80a91636ea7 |
| 3 | 3.7 | Add integration coverage for removed 404 routes, live health API, and Settings UI | inline | done | 70f3734fe5c |
| 4 | 4.1 | Delete shared opencode-provider and opencode-tool-parts modules and clean comments | inline | done | 6dcae0ca90c |
| 4 | 4.2 | Remove opencode_session_id from data_exit subjectErasureService raw SQL and tests | inline | done | 0f049c78943 |
| 4 | 4.3 | Remove OpenCode session binding helpers and test from api_keys service | inline | done | 94b9e8672a9 |
| 4 | 4.4 | Hard-drop api_keys.opencode_session_id column, index, references, and migration | inline | done | edb84a8eb67 |
| 4 | 4.5 | Clean stale OpenCode and submit_outcome comments in core workflows | inline | done | e5ec9ae8602 |
| 5 | 5.1 | Update CLI agent-files generator to drop OpenCode output and gate artifact/files | inline | done | 15daf00cd18 |
| 5 | 5.2 | Update CLI agent-files tests and enterprise FileAgentDescriptor test literals | inline | done | f239518dbd0 |
| 5 | 5.3 | Rewrite agent_examples markdowns in app and template and run yarn generate | inline | done | 771a3aa9eb4 |
| 6 | 6.1 | Delete docker/opencode, dev-docker-availability, and opencode.jsonc test case | inline | done | aad60b3f394 |
| 6 | 6.2 | Remove opencode service and env vars from starter and root Docker compose files | inline | done | cc8f60f7584 |
| 6 | 6.3 | Remove opencode service and agents profile from create-app template compose and infra | inline | done | 9f7c3171203 |
| 6 | 6.4 | Remove OpenCode and OM_HOST_GATEWAY plumbing from packages/starter and tests | inline | done | a5dfccab88d |
| 6 | 6.5 | Tighten mcp-ensure-api-key file mode to 0o600 on write and reuse with tests | inline | done | ea87e80e801 |
| 6 | 6.6 | Clean scripts/dev.mjs, restore loopback in dev-mcp.mjs, and run template:sync:fix | inline | done | b7d1cc7bf0b |
| 6 | 6.7 | Remove Build opencode container step from GitHub Actions CI workflow | inline | done | ee82bbe462b |
| 6 | 6.8 | Update scripts/__tests__ for removed OpenCode infra and loopback dev MCP host | inline | done | c012ea33000 |
| 7 | 7.1 | Remove agent_orchestrator opencode keys from scripts/i18n-baseline.json | inline | done | 0e765341dea |
| 7 | 7.2 | Relocate Azure Responses-API docs and delete opencode-runtime and Windows guide | inline | done | d994c07b114 |
| 7 | 7.3 | Rename om-create-opencode-agent skill to om-create-file-agent and clean skills | inline | done | 84805c822f8 |
| 7 | 7.4 | Update apps/docs, READMEs, Windows manuals, .ai/docs, and AGENTS.md files | inline | done | 4f2fabb4900 |
| 7 | 7.5 | Update create-app agentic harness files and guard tests | inline | done | 57b75133908 |
| 7 | 7.6 | Update lightweight-agent-runtime spec Phase 6 changelog and L200 note | inline | done | 8c62da90f02 |
| 7 | 7.7 | Add unreleased upgrade note, verify compatibility record, and complete grep audit | inline | done | 5c9eed1c9ec |

## Goal

Execute the single-stage removal of the OpenCode sidecar runtime and Legacy Command Palette (`Cmd+J`, `POST /api/ai_assistant/{chat,route}`, `@open-mercato/ai-assistant/frontend`) across the monorepo per `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md` (Refs #14312), while keeping external MCP servers, MCP Code Mode (`codemode-tools.ts`), `yarn dev` MCP auto-start, `sandbox.ts` (`isolated-vm`), `agent_run_artifacts`, and historical `runReasoningTokens('opencode')` intact.

## Scope

- **Phase 1**: OSS exemption pointer in `BACKWARD_COMPATIBILITY.md` + `upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md`, `inbox-ops`, `ai-assistant` settings + model-factory/adapters, `packages/ui/src/ai/AiAssistantLauncher.tsx`.
- **Phase 2**: `packages/enterprise/src/modules/agent_orchestrator`, `data_exit`, `agent_run_sessions` drop migration + `encryption_maps` soft-delete + snapshot + `tableInventory.generated.ts`, tests.
- **Phase 3**: `packages/ai-assistant` (delete legacy frontend, chat/route APIs, OpenCode client/handlers, rewrite `/api/ai_assistant/health`, update settings UI + deps), `apps/mercato` & `packages/create-app/template` (`BackendHeaderChrome`, delete `AiAssistantShellIntegration`, `agent_examples` widget/i18n), allowlists, new integration test.
- **Phase 4**: `packages/shared/src/lib/ai/opencode-*`, `data_exit/lib/subjectErasureService.ts` raw SQL, `packages/core/src/modules/api_keys` (`opencode_session_id` drop migration + snapshot + helpers), `business_rules`, `workflows` comments.
- **Phase 5**: `packages/cli` `agent-files.ts` generator + tests, `enterprise` `FileAgentDescriptor` test literals, `agent_examples/agents/*/{AGENT,OUTCOME}.md` (+ template mirror), `yarn generate`.
- **Phase 6**: `docker/opencode/`, compose files (starter + root + create-app template), `packages/starter`, `mcp-ensure-api-key.ts` `0o600` tightening, `scripts/dev.mjs`, `scripts/dev-mcp.mjs`, `scripts/template-sync.ts`, `.env.example`, `.gitignore`, `.devcontainer/devcontainer.json`, `.github/workflows/ci.yml`, `scripts/__tests__/*`.
- **Phase 7**: `scripts/i18n-baseline.json`, Azure Responses-API doc relocation + deletion of OpenCode docs, skill rename `om-create-opencode-agent` → `om-create-file-agent`, `apps/docs/`, READMEs, manuals, `AGENTS.md`, `packages/create-app/agentic/`, `2026-07-07-lightweight-agent-runtime.md`, `upgrade-notes/unreleased/2026-12-24-remove-opencode-and-legacy-command-palette.md`.

## Non-goals

- Implementing a native file plane (`in/`/`out/` sandbox, native `resultKind: 'artifact'`, `files.enabled`).
- Removing external MCP servers (`mcp:serve-http`, `mcp:dev`, `mcp:serve`), MCP Code Mode (`codemode-tools.ts`), `yarn dev` MCP auto-start (`scripts/dev-mcp.mjs`), `ai-assistant/lib/sandbox.ts`, `lib/truncate.ts`, `agent_run_artifacts`, `api_keys` MCP session-key columns, `workflows` queued/deferred `INVOKE_AGENT`, or read-only `runReasoningTokens('opencode')`.
- Modifying `external/official-modules` submodule pointer or committing the spec document (PR #14312 merges design-only).

## Risks

- Orphaned `encryption_maps` rows aborting key rotation — mitigated in Step 2.7 migration + Step 2.8 CLI test.
- Raw SQL breakage in `subjectErasureService.ts` — mitigated in Step 4.2 before Step 4.4 column drop.
- `BACKWARD_COMPATIBILITY.md` 48,000-byte / heading CI guard — verified in Step 1.1 with `node scripts/check-upgrade-notes-fragments.mjs`.
- Accidental removal of preserved primitives (`sandbox.ts`, `agent_run_artifacts`, `MCP_TOOL_EXECUTION_OBSERVER_DI_KEY`, `api_keys` session keys) — checked against spec boundaries at every Phase.

## External References

- None (`--skill-url` not passed).

## Implementation Plan

Every Step in the `## Tasks` table maps 1:1 to a single atomic conventional commit and follows the exact file paths, behavioral requirements, and phase verification commands defined in `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md`.
