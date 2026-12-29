# Execution Plan — First-Class `reasoningEffort` & `modelSettings` Parity

- **Slug:** `model-settings-reasoning-effort`
- **Branch:** `feat/model-settings-reasoning-effort`
- **Base:** `main`
- **Engine:** `om-auto-create-pr`

## Goal

Add first-class, provider-agnostic `reasoningEffort` (`'none' | 'low' | 'medium' | 'high'`) to the Open Mercato AI call contract with safe provider translation (OpenAI/Azure, Anthropic, Google, and graceful no-op for unknown/local providers), while closing `maxOutputTokens`/`modelSettings` parity gaps in file-defined agents (`AGENT.md`) and the `agent_orchestrator eval` CLI.

## Scope

1. **Shared Call Contract (`packages/ai-assistant`):**
   - Add `AI_AGENT_REASONING_EFFORTS`, `AiAgentReasoningEffort`, `aiAgentReasoningEffortSchema`, and optional `reasoningEffort` on `AiAgentCallSettings`, `aiAgentCallSettingsSchema`, `AI_AGENT_CALL_SETTING_KEYS`, and `aiAgentHttpCallSettingsSchema` (keeping `.strict()` with raw `providerOptions` strictly blocked over HTTP/UI/Eval APIs).
   - Export the reasoning effort constant/schema/type from `@open-mercato/ai-assistant`.
2. **Provider Translation (`packages/ai-assistant`):**
   - Shared helper translating `reasoningEffort` to installed Vercel AI SDK provider options:
     - OpenAI (`@ai-sdk/openai@4.0.50`) / Azure (`@ai-sdk/azure@4.0.63`): `{ openai: { reasoningEffort } }` (and preserving explicit caller `providerOptions.openai` / `providerOptions.azure`).
     - Anthropic (`@ai-sdk/anthropic@4.0.49`): `'none'` → `{ anthropic: { thinking: { type: 'disabled' } } }`; adaptive models (`claude-sonnet-4-6`, `claude-opus-4-6`, `claude-opus-4-7`, `claude-opus-4-8`, `claude-sonnet-5`, `claude-opus-5`) → `{ anthropic: { thinking: { type: 'adaptive' }, effort } }`; budget-based models (Claude 4 / 4.5 / Haiku 4.5 / default) → `{ anthropic: { thinking: { type: 'enabled', budgetTokens } } }` (`low: 1024`, `medium: 4096`, `high: 16384`) while ensuring caller-supplied `maxOutputTokens` stays safely above `budgetTokens` (at least `budgetTokens + 1024`).
     - Google (`@ai-sdk/google@4.0.56`): Gemini 3+ / default → `{ google: { thinkingConfig: { thinkingLevel } } }` (`none -> minimal`, `low`, `medium`, `high`); Gemini 2.5 → `{ google: { thinkingConfig: { thinkingBudget } } }` (`none -> 0`, `low -> 1024`, `medium -> 4096`, `high -> 16384`).
     - Unknown / local providers (e.g. Ollama): graceful no-op, stripping top-level `reasoningEffort` without throwing.
     - Explicit caller `providerOptions` keys always win over derived defaults.
   - Wire resolved `providerId`/`modelId` into `toSdkCallSettings` in `agent-runtime.ts` (`runAiAgentText` and `runAiAgentObject`).
3. **File-Defined Agents & UI-Defined Agent Parity (`packages/enterprise`, `packages/cli`):**
   - Parse optional `modelSettings` frontmatter (block mapping or inline flow object) in `parseAgentMarkdown` (`agentMarkdown.ts`), validated against `aiAgentHttpCallSettingsSchema`.
   - Mirror `modelSettings` frontmatter parsing in `packages/cli/src/lib/generators/extensions/agent-files.ts`, forward through `FileAgentDescriptor`, `defineFileAgent.ts`, and `defineAgent.ts` (`loadFileAgents`), with `GOVERNANCE.json` overriding key-by-key when both exist.
   - Verify `compileAgentDefinition.ts` flows `reasoningEffort` alongside `maxOutputTokens` for UI-defined agents.
4. **Eval CLI Parity (`packages/enterprise`):**
   - Extend `parseEvalCliCallSettings` (`evalRunSettings.ts`) and `cli.ts` (`mercato agent_orchestrator eval`) with `--max-output-tokens <int>` and `--reasoning-effort <none|low|medium|high>`.
5. **Non-goals:**
   - Do not expose raw `providerOptions` over HTTP/UI/Eval APIs or `AGENT.md`.
   - Do not add UI dropdown controls unless required by existing schemas/types.
   - Do not modify DB schemas or migrations (`modelSettings` and `callSettings` are already JSON columns).

## Risks

- Provider-specific option drift: verified against installed `@ai-sdk/openai@4.0.50`, `@ai-sdk/anthropic@4.0.49`, `@ai-sdk/google@4.0.56`, and `@ai-sdk/azure@4.0.63`.
- CLI generator (`packages/cli`) cannot import `@open-mercato/enterprise` or `@open-mercato/ai-assistant`; its `AGENT.md` frontmatter parser mirrors the `aiAgentHttpCallSettingsSchema` keys/ranges and the runtime loader validates again with `aiAgentHttpCallSettingsSchema`.

## Progress

PR: #14896

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared Call Contract & Provider Translation

- [x] 1.1 Add `reasoningEffort` to shared call contract schemas and exports — 84489292372
- [x] 1.2 Add provider-option translation helper for OpenAI, Anthropic, Google, and fallback — 84489292372
- [x] 1.3 Wire translation in `agent-runtime.ts` and add unit tests — 84489292372

### Phase 2: File-Defined Agents & UI-Defined Agent Parity

- [x] 2.1 Support validated `modelSettings` frontmatter in `AGENT.md`, file-agent loader, and CLI generator — 60e9538a188
- [x] 2.2 Add unit tests for `AGENT.md`, CLI generator, governance merge, and `compileAgentDefinition` — 60e9538a188

### Phase 3: Eval CLI Parity

- [x] 3.1 Add `--max-output-tokens` and `--reasoning-effort` to `evalRunSettings.ts` and `cli.ts` — 1b9ba040be7
- [x] 3.2 Add unit tests for eval CLI flags and HTTP `evalRunCreateSchema` — 1b9ba040be7

### Phase 4: Validation & Review

- [x] 4.1 Run validation gate across affected packages and app — e1529b09bf4
- [x] 4.2 Finalize PR metadata and run `om-auto-review-pr` autofix pass — e1529b09bf4
