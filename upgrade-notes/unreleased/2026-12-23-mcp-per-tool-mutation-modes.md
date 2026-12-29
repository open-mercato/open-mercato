---
pr: 14211
---

## Per-tool MCP mutation modes and policies UI (#14211)

Open Mercato now supports tenant- and organization-scoped per-tool MCP write modes (`deny` | `approval` | `direct`) stored in `ai_mcp_tool_policies` and managed at **Settings → MCP Tools** (`/backend/config/ai-assistant/mcp-tools`).

### Upgrade actions

1. **Apply database migrations** to create the additive `ai_mcp_tool_policies` table (`yarn db:migrate`).
2. **Sync admin role ACLs** so existing `admin` roles receive the new dedicated `ai_assistant.mcp_policies.manage` permission:
   ```bash
   yarn mercato auth sync-role-acls
   ```
   Users holding only `ai_assistant.settings.manage` (or `ai_assistant.view`) see `/backend/config/ai-assistant/mcp-tools` in read-only mode until granted `ai_assistant.mcp_policies.manage`.

### Backward-compatibility notes

- **No overrides saved:** Deployments with no rows in `ai_mcp_tool_policies` behave identically to previous releases.
- **`OM_MCP_MUTATION_MODE=deny` stays locked by default:** Existing deployments setting `OM_MCP_MUTATION_MODE=deny` without `OM_MCP_MAX_MUTATION_MODE` automatically receive an implicit hard `'deny'` ceiling (`env_deny_implicit`), so upgrading never lets a database override activate writes. To run deny-by-default with selected per-tool overrides, explicitly set `OM_MCP_MAX_MUTATION_MODE=approval` or `OM_MCP_MAX_MUTATION_MODE=direct` (or change `OM_MCP_MUTATION_MODE`).
- **Compose & sidecars:** Forward `OM_MCP_MAX_MUTATION_MODE` alongside `OM_MCP_MUTATION_MODE` to both the `app` and `mcp` services when using custom Compose manifests (all built-in full-app Compose files are updated).
