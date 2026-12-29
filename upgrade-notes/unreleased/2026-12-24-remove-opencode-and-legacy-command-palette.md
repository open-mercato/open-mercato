---
pr: 14316
---

## Remove OpenCode runtime and Legacy Command Palette (#14316)

**Breaking change (maintainer-authorized single-stage removal).** Full contract inventory and migration mapping: [`upgrade-notes/compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md`](../compatibility-records/2026-12-24-remove-opencode-and-legacy-command-palette.md) (spec: `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md`, PR #14312).

### Required database migrations & deployment order

**Stop all older application instances before running `yarn db:migrate`** — older replicas that still select `api_keys.opencode_session_id` or query `agent_run_sessions` will fail with PostgreSQL `42703` / `42P01` once the drop migrations apply.

1. `packages/core/src/modules/api_keys/migrations/`: hard-drops `api_keys.opencode_session_id` and index `api_keys_opencode_session_id_uq`.
2. `packages/enterprise/src/modules/agent_orchestrator/migrations/`: hard-drops `agent_run_sessions` and soft-deletes any live `encryption_maps` rows for `agent_orchestrator:agent_run_session` so `rotate-encryption-key` / `decrypt-database` continue to work without orphaned-map errors.

`agent_run_artifacts` and historical `agent_runs` rows with `runtime = 'opencode'` are preserved for read-only inspection and GDPR data-exit operations.

### Removed surfaces & migration paths

- **Legacy Command Palette & `@open-mercato/ai-assistant/frontend`:** Removed the `Cmd+J` command palette, `@open-mercato/ai-assistant/frontend` subpath, `POST /api/ai_assistant/chat`, `POST /api/ai_assistant/route`, `/backend/config/ai-assistant/legacy`, and `AiAssistantShellIntegration`. Use `<AiAssistantLauncher>` (`Cmd/Ctrl+L`) and `<AiChat>` from `@open-mercato/ui/ai`, backed by `POST /api/ai_assistant/ai/chat` and `POST /api/ai_assistant/ai/run-object`.
- **OpenCode client, handlers & shared modules:** Removed `OpenCodeClient`, `createOpenCodeClient`, `handleOpenCode*`, `OpenCodeSessionOwnershipError`, `openCodeClient` DI key, `@open-mercato/shared/lib/ai/opencode-provider`, `@open-mercato/shared/lib/ai/opencode-tool-parts`, and `bindOpencodeSessionToApiKey` / `findApiKeyByOpencodeSessionId` in `api_keys`.
- **Agent Orchestrator (Pre-GA):** Removed `OpenCodeAgentRunner`, `agentRunSessionStore`, `agentWorkspaceManager`, `submitOutcomeTool` (`agent_orchestrator.submit_outcome` in `ai-tools.ts`), `mcpToolObservationBinder.ts`, and `OM_AGENT_FILE_AGENT_RUNTIME=opencode`. Narrowed `AgentRuntime` to `'native' | 'external'`. File-defined agents run natively; `kind: artifact` and truthy `files` on file-defined agents fail fast at `yarn generate` and runtime (`runtime: 'external'` artifact agents remain supported). `load_skill`, `run_skill_script`, and `delegate_agent` are native-run-only (external MCP calls fail closed with `no_active_run`). Renamed skill `om-create-opencode-agent` → `om-create-file-agent`.
- **Environment variables:** Removed `OPENCODE_*`, `OM_OPENCODE_*`, `OM_AGENT_FILE_AGENT_RUNTIME`, `OM_HYBRID_OPENCODE_USER`, `OM_HOST_GATEWAY`, and `OM_MCP_SHARED_DIR` (including `OPENCODE_PROVIDER` / `OPENCODE_MODEL` fallbacks in `model-factory` and `inbox_ops`). Configure `OM_AI_PROVIDER`, `OM_AI_MODEL`, provider API keys, and `OM_AGENT_RUN_TIMEOUT_MS` instead.
- **Docker, starter & CLI generator:** Removed `docker/opencode/`, Compose `opencode` services, `--profile agents` in `create-app`, container-to-host gateway probing in `@open-mercato/starter`, and `docker/opencode/{agents,skills}` generation in `packages/cli`.

### Behavior changes

- **`GET /api/ai_assistant/health`:** Removed `opencode`, `mcp`, and `url` fields; retained `mcpHealth`, `search`, and `mcpUrl`. Fixed `search.available` to `await searchService.isStrategyAvailable('fulltext')` (previously checked the unresolved Promise object as truthy, so deployments with a configured but unreachable fulltext strategy now accurately report `search.available: false`).
- **Linux `yarn dev` MCP bind default:** `resolveDevMcpHost()` in `scripts/dev-mcp.mjs` no longer defaults to `0.0.0.0` on native Linux — `yarn dev` now binds the dev MCP server to loopback (`127.0.0.1`) on every platform. Linux developers reaching the dev MCP server from a container or LAN must set `MCP_HTTP_HOST` explicitly. Compose `mcp` services retain `MCP_HTTP_HOST: "0.0.0.0"` inside their container network.
- **MCP API key file permissions:** `mcp:ensure-api-key` (`mcp-ensure-api-key.ts`) now writes the key file with mode `0o600` (down from `0o644`) and tightens existing writable files to `0o600` on reuse (best-effort on read-only mounts).

### Preserved unchanged

- Standalone MCP servers (`mcp:serve-http`, `mcp:dev`, `mcp:serve`), MCP Code Mode (`search` + `execute`), `yarn dev` MCP auto-start, `sandbox.ts` (`isolated-vm`), `api_keys` MCP session-key columns, `agent_run_artifacts`, `workflows` deferred `INVOKE_AGENT`, `runtime: 'external'` agents, and read-only historical `agent_runs.runtime = 'opencode'` reasoning-token display.
