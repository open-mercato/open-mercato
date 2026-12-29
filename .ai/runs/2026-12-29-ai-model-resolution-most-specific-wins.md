# Execution Plan — AI Model Resolution Precedence ("Most Specific Wins" / Option A)

- **Branch:** `fix/ai-model-resolution-most-specific-wins`
- **Base:** `main`
- **Owner:** `kmrosiek`
- **Engine:** `om-auto-create-pr (steps: 8, --loop: no)`

## Goal

Change AI model resolution precedence in `@open-mercato/ai-assistant` to follow "most specific wins" (Option A), aligning runtime behavior with the Settings UI promise so an org/tenant default DB override (`agentId: null`) no longer silently overwrites agents that explicitly pin `defaultProvider`/`defaultModel`, while per-agent DB overrides (`agentId !== null`) continue to beat agent defaults.

## Scope

### In scope
1. Separate per-agent DB override (`agentOverride`) from org/tenant DB default (`tenantOverride`) in `model-factory.ts`, `agent-runtime.ts`, `api/settings/route.ts`, `api/ai/agents/[agentId]/models/route.ts`, and `api/ai/chat/route.ts`.
2. Enforce Option A precedence (highest to lowest):
   1. `requestOverride` (HTTP query params) — gated by `allowRuntimeOverride !== false`
   2. `callerOverride` / `providerOverride` / `baseUrlOverride` (programmatic)
   3. `agentOverride` (per-agent DB row, `agentId !== null`) — gated by `allowRuntimeOverride !== false`
   4. `agentDefaultModel` / `agentDefaultProvider` / `agentDefaultBaseUrl` (agent definition)
   5. `tenantOverride` (org/tenant DB default, `agentId: null`) — gated by `allowRuntimeOverride !== false`
   6. `module_env` (`OM_AI_<MODULE>_MODEL` / `_PROVIDER` / `<MODULE>_AI_BASE_URL`)
   7. `global_env` (`OM_AI_MODEL` / `OM_AI_PROVIDER`)
   8. `provider_default` (`provider.defaultModel`)
3. Preserve backward compatibility for direct callers passing `tenantOverride` (additive `agentOverride` input field and additive `'agent_override'` resolution `source` value).
4. Keep `enforceAllowlist` / `AiTenantModelAllowlistRepository` unchanged.
5. Update Settings UI copy (`AiAssistantSettingsPageClient.tsx`), all 5 `ai_assistant/i18n/*.json` locale files, OpenAPI/repository comments, and `packages/ai-assistant/AGENTS.md`.
6. Add an unreleased upgrade note fragment under `upgrade-notes/unreleased/`.
7. Update and expand unit tests covering the new precedence contract.

### Non-goals
- Do NOT modify PR #14748 files in `packages/enterprise/src/modules/agent_orchestrator/components/authoring/` or any `packages/enterprise/` files.
- Do NOT change `AiAgentRuntimeOverrideRepository.getDefault()` org-scoping semantics (exact match on `organizationId: ctx.organizationId ?? null`, no fallback from `orgId` to `null`); document this clearly in the PR summary.
- Do NOT modify `enforceAllowlist` / `AiTenantModelAllowlistRepository` policy enforcement.

## Risks

- **Behavior change for existing tenants:** Tenants that previously set an org/tenant default (`agentId: null`) expecting it to override agents with explicit `defaultModel` will now have those agents use their own `defaultModel` unless a per-agent DB override or allowlist restriction is configured. Mitigated via an explicit upgrade note fragment in `upgrade-notes/unreleased/`.
- **Cross-provider mixing when higher tier sets only `provider`:** If an agent pins `defaultProvider` without `defaultModel` (or `requestOverride` pins only `providerId`), a lower tier's `(provider, model)` pair pinned to a different provider must not be mixed with the higher tier's provider. Handled explicitly in `resolveModelSelection`.
- **Route/runtime parity:** All four DB-override consumers (`agent-runtime.ts`, `api/settings/route.ts`, `api/ai/agents/[agentId]/models/route.ts`, `api/ai/chat/route.ts`) must pass `agentOverride` and `tenantOverride` separately so Settings, chat picker defaults, chat preflight checks, and runtime execution never diverge.

## Implementation Plan

### Phase 1: Separate per-agent override from org/tenant default & implement Option A precedence

- **1.1** Update `model-factory.ts` (`AiModelFactoryInput.agentOverride`, `AiModelResolution.source` adding `'agent_override'`, Option A precedence for model, provider, and baseURL axes, cross-provider guard, and JSDoc).
- **1.2** Update `agent-runtime.ts` (`resolveRuntimeModelOverride` returning separated `agentOverride` and `tenantOverride`, `resolveAgentModel`, `resolvePerCallTenantRuntimeOverride`, `toAgentRunModelSource`).
- **1.3** Update `api/settings/route.ts`, `api/ai/agents/[agentId]/models/route.ts`, and `api/ai/chat/route.ts` to hydrate and pass `agentOverride` and `tenantOverride` separately.

### Phase 2: Update Settings UI copy, locales, and documentation

- **2.1** Update Settings UI copy in `AiAssistantSettingsPageClient.tsx`, all 5 `ai_assistant/i18n/*.json` locale files, OpenAPI/repository comments, and `packages/ai-assistant/AGENTS.md`.
- **2.2** Add upgrade note fragment in `upgrade-notes/unreleased/2026-12-29-ai-model-resolution-most-specific-wins.md`.

### Phase 3: Update and expand tests & run validation

- **3.1** Update and expand `model-factory.test.ts` and `model-factory.integration.test.ts` for Option A precedence.
- **3.2** Update and expand `agent-runtime-phase4a.test.ts`, `agent-runtime.perCallDefinition.test.ts`, `api/settings/__tests__/route.test.ts`, and `api/ai/agents/[agentId]/models/__tests__/route.test.ts`.
- **3.3** Run validation (scoped Jest tests, `@open-mercato/ai-assistant` typecheck/build, i18n checks).

## Progress
PR: #14757

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Separate per-agent override from org/tenant default & implement Option A precedence

- [x] 1.1 Update model-factory.ts with agentOverride and Option A precedence — df8bdf2d2c5
- [x] 1.2 Update agent-runtime.ts to pass agentOverride and tenantOverride separately — 26c6a971520
- [x] 1.3 Update settings, agent-models, and chat routes to pass overrides separately — 55558535168

### Phase 2: Update Settings UI copy, locales, and documentation

- [x] 2.1 Update Settings UI copy, i18n locales, comments, and AGENTS.md — ad8cab4d7cf
- [x] 2.2 Add unreleased upgrade note fragment — cfeca5d9cd2

### Phase 3: Update and expand tests & run validation

- [x] 3.1 Update and expand model-factory unit and integration tests — adc67c5b367 (with allowlist fix a0b698da7dd)
- [x] 3.2 Update and expand agent-runtime, settings, and agent-models route tests — 4c56eafed71
- [x] 3.3 Run scoped validation checks for @open-mercato/ai-assistant and i18n — 4c56eafed71
- [x] Post-review fix: normalize slash-qualified agent default provider in allowlist fallback — ca8283816c5
