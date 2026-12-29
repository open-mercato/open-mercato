---
pr: 12135
---

## MCP mutation mode defaults to `approval` in production {#mcp-mutation-mode-production-approval}

**Behaviour change (no database migration).** When `NODE_ENV=production` and neither `--mutation-mode` nor `OM_MCP_MUTATION_MODE` is set, MCP servers (`mcp:serve-http`, `mcp:serve`, `mcp:dev`), `GET /api/ai_assistant/tools?view=mcp`, `POST /api/ai_assistant/tools/execute` (agent-tool policy), and pending-action exposure re-checks now default to `OM_MCP_MUTATION_MODE=approval` instead of `direct`. Production full-app Docker Compose manifests (`starters/docker/compose.fullapp.yml`, `docker-compose.fullapp.yml`, `packages/create-app/template/docker-compose.fullapp.yml`) and `mercato deploy railway` also default `OM_MCP_MUTATION_MODE` to `approval`.

- **Impact:** Production deployments that left `OM_MCP_MUTATION_MODE` unset will queue typed MCP mutation tool calls for human approval on **Pending AI actions** (`/backend/config/ai-assistant/pending-actions`) instead of executing them immediately. Local development and test environments (`NODE_ENV !== 'production'`) keep `direct`.
- **Action:** Set `OM_MCP_MUTATION_MODE=deny` on read-only production MCP servers, keep `approval` (now default) to review writes before execution, or set `OM_MCP_MUTATION_MODE=direct` (or `--mutation-mode direct`) only if your deployment deliberately allows unattended MCP writes.
