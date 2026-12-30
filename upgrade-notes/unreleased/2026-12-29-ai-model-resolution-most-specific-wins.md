---
pr: 14757
---

## AI model resolution precedence changed to "most specific wins" (#14757)

No database migration.

- **Behavior change:** `@open-mercato/ai-assistant` now separates per-agent runtime overrides (`AiAgentRuntimeOverride` with `agentId !== null`) from org/tenant default overrides (`agentId: null`) and resolves models in "most specific wins" order:
  1. `requestOverride` (HTTP query params) — gated by `allowRuntimeOverride !== false`
  2. `callerOverride` / `providerOverride` / `baseUrlOverride` (programmatic)
  3. Per-agent DB override (`agentOverride`, `agentId !== null`) — gated by `allowRuntimeOverride !== false`
  4. Agent definition defaults (`agentDefaultModel` / `agentDefaultProvider` / `agentDefaultBaseUrl`)
  5. Org/tenant DB default (`tenantOverride`, `agentId: null`) — gated by `allowRuntimeOverride !== false`
  6. Module env (`OM_AI_<MODULE>_MODEL` / `OM_AI_<MODULE>_PROVIDER` / `<MODULE>_AI_BASE_URL`)
  7. Global env (`OM_AI_MODEL` / `OM_AI_PROVIDER`)
  8. Provider default (`provider.defaultModel`)
- **Impact on existing tenants:** Previously, setting an org/tenant default in AI Assistant Settings (`agentId: null`) or setting `OM_AI_<MODULE>_MODEL` silently overrode agents that declared an explicit `defaultProvider`/`defaultModel` (unless `allowRuntimeOverride: false` was set). Going forward, agents with an explicit `defaultProvider`/`defaultModel` keep their configured model unless overridden by a per-agent override, caller/request override, or clipped by the operator/tenant allowlist.
- **Migration / operator action:**
  - If you relied on the org/tenant default override (`agentId: null`) to force a model onto a specific agent that declares its own `defaultModel`, set a **per-agent override** for that agent in `/backend/config/ai-assistant/agents` (or `PUT /api/ai_assistant/settings` with `agentId`).
  - If you want to prohibit a provider or model across all agents regardless of agent defaults, continue using the operator/tenant allowlist (`OM_AI_AVAILABLE_PROVIDERS`, `OM_AI_AVAILABLE_MODELS_<PROVIDER>`, or `/backend/config/ai-assistant/allowlist`), which remains unchanged and continues to clip disallowed `agentDefaultModel` selections.
- **Direct `createModelFactory().resolveModel(...)` callers:** `AiModelFactoryInput` keeps `tenantOverride` unchanged (now at step 5 below `agentDefaultModel`) and adds an optional `agentOverride` field (step 3 above `agentDefaultModel`). `AiModelResolution.source` adds `'agent_override'` alongside `'tenant_override'`.
- **Org → tenant fallback in `AiAgentRuntimeOverrideRepository.getDefault()`:** When `organizationId` is non-null and no org-scoped row exists, `getDefault()` now falls back to the tenant-wide (`organizationId: null`) row within the same `tenantId`, preferring org-scoped rows over tenant-scoped rows and agent-specific rows over `agentId: null`. `getExact()`, `upsertDefault()`, and `clearDefault()` remain strictly exact on `organizationId` so org edits never mutate or delete the tenant-wide row.
