# Execution Plan — UI-Defined Agents Data Model, Compiler & OSS Seams (Phase 1)

- **Slug:** `ao-ui-defined-agents-phase1`
- **Branch:** `feat/ao-ui-defined-agents-phase1`
- **Source doc:** `.ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md` (Spec PR #14313, merged; Phase 0 landed in PR #14328)
- **Engine:** `om-auto-create-pr (steps: 6, --loop: no)`

## Goal

Implement Phase 1 (Steps 1.1–1.6) of the UI-defined agents specification: add the versioned `AgentDefinition` (`agent_definitions`) entity with stacked migration, encryption, privacy, and data-exit coverage; isolate `'draft'` runs/proposals; extract the fail-closed `compileAgentDefinition` compiler and UI-only live `allowedActions` enforcement; connect DI `agentRegistry` to org-scoped DB rows with non-sensitive caching and per-entry stale degradation; add the additive per-call `agentDefinition` seam in `@open-mercato/ai-assistant`; and scope the `workflows` output-contract and grant-warning bridge per `(tenantId, organizationId)`.

## Scope

- **Phase 1 (Step 1.1) — Data model, draft isolation, privacy & migration:**
  - Add `AgentDefinition` entity (`agent_definitions`, 4 indexes, monotonic `updated_at` `onUpdate`) to `packages/enterprise/src/modules/agent_orchestrator/data/entities.ts` and register in `di.ts`.
  - Extend `AgentRunCtx` with `lifecycle?: 'published' | 'draft'` and widen `AgentRunSource` / `AgentProposalSource` / `TraceCaptureRunSource` to `'runtime' | 'eval' | 'draft'` across entities, validators, commands (`runs.ts`, `proposals.ts`), runtime (`persistence.ts`, `runContext.ts`, `activeAgent.ts`, `agentRuntime.ts`), and trace capture (`capturePolicy.ts`).
  - Harden `commands/dispose.ts` (`proposal.source !== 'runtime'` → `422`) and `lib/eval/enqueueLiveJudge.ts` (skip all non-`'runtime'` sources).
  - Generate stacked MikroORM migration + update `migrations/.snapshot-open-mercato.json`.
  - Update `encryption.ts` (`agent_orchestrator:agent_definition` → `instructions`, `sample_input`), `privacy.ts` + `lib/privacy.ts` + `di.ts` (`agent_orchestrator.agent_definitions` / `agentDefinitionsPrivacyHandler`), and `data-exit.ts` (`gdprReturn.entities['agent_orchestrator:agent_definition']` + stale header count fix `20` → `28`).
  - Run `yarn generate` and ship `upgrade-notes/unreleased/2026-12-28-ao-ui-agent-runtime-and-draft-source.md`.
- **Phase 2 (Steps 2.1–2.2) — Compiler, live enforcement & DB-backed `agentRegistry`:**
  - Add shared `agentFactSchema` in `data/validators.ts` (reused by `compileAgentDefinition.ts` and `defineFileAgent.ts`).
  - Extract pure `compileAgentDefinition` (`lib/sdk/compileAgentDefinition.ts`) with 57-char slug cap, `agentRef` and `INTERNAL_AO_TOOL_IDS` rejection (`422 agent_definition_forbidden_tool`), strict required/non-nullable proposal envelope + `allowedActions` `const`/`enum` subset validation, `aiAgentHttpCallSettingsSchema` validation, `defaultModel` without `defaultProvider` rejection (`422 agent_definition_model_requires_provider`), authored vs `effectiveInstructions`/`effectiveTools` skill merging, `attachStrictModelSchema`, `AgentDefinitionStaleError` (`503`), and skill-inclusive `computeUiAgentDefinitionHash`.
  - Add UI-only live-path `allowedActions` enforcement in `NativeAgentRunner` (`nativeAgentRunner.ts` inside the async `try` block after `shapeResult` and before `completeRun`, leaving static agents untouched).
  - Update `resolveManifestAgentSource` (`lib/trace/runManifestEntry.ts`) to delegate to `resolveAgentDefinitionSource` and `resolveAgentDefinitionHash` (`lib/trace/definitionHash.ts`) to return `entry.definitionHash` when present.
  - Connect `agentRegistry` (`lib/sdk/agentRegistry.ts`) to merge static + org-scoped published DB rows using non-sensitive `CachedAgentDefinitionMeta` (`60s` item / `300s` list TTLs, zero plaintext `instructions`/`sample_input` in cache), per-entry stale degradation (`stale: true`, `staleReason`) in `list()` and `get(..., { allowStale: true })`, direct `findOneWithDecryption` when `includeSensitive: true` or `getDraft()`, and post-commit cache invalidation via `deferAfterTransactionCommit` + `deleteByTags`/`delete` with `reportError` on failure.
- **Phase 3 (Steps 3.1–3.2) — Additive OSS seams (`ai-assistant` & `core/workflows`):**
  - Add optional server-only `agentDefinition?: AiAgentDefinition` to `RunAiAgentObjectInput`, `ResolveAiAgentToolsInput`, and `AgentPolicyCheckInput` (`packages/ai-assistant/src/modules/ai_assistant/lib/{agent-runtime,agent-tools,agent-policy}.ts`), skipping per-agent runtime/prompt overrides while preserving tenant-wide `agentId: null` default-model fallback and precedence rules; wire `NativeAgentRunner` primary & repair-retry `runAiAgentObject` calls for `definitionSource === 'ui'`.
  - Update `AO/lib/runtime/invokeAgentForWorkflow.ts` (`listAgentOutcomeContracts` skips `stale: true` entries) and implement additive scoped workflow contracts & grant warnings in `packages/core/src/modules/workflows/lib/{server-output-contract,activity-types,definition-context-schema,agent-invoke-grant-warnings}.ts`, all 6 workflow caller sites, and `apps/docs/docs/framework/workflows/extending.mdx`.
- **Phase 4 (Step 4.1) — Tests & full validation gate:**
  - Add unit tests covering AC-2, AC-3, and Phase 1 of AC-4 across `agent_orchestrator`, `ai-assistant`, and `workflows`.
  - Run full validation gate and `om-auto-review-pr --autofix`.

## Non-goals (Explicitly Out of Scope)

- No Phase 2 or Phase 3 work: no `agent_orchestrator.agents.author` ACL feature or `setup.ts` edits, no `commands/agentDefinitions.ts` or `/api/agent_orchestrator/agent-definitions/**` routes, no `agentDefinitionActionLogRedactor`, no `/agents/:id/run` `lifecycle` HTTP parsing, no authoring UI pages/components or i18n keys, and no Playwright UI tests (`TC-AGENT-UIDEF-001..003`).

## Risks

- Changing `packages/ai-assistant` or `packages/core/src/modules/workflows` signatures could break existing callers; mitigated by keeping all new parameters strictly optional/additive and preserving zero-arg/unscoped behavior.
- MikroORM migration generation requires a clean entity/snapshot diff without touching unrelated modules; inspect generated migration and snapshot carefully before committing.
- Static code/file agents must remain completely unaffected by UI-only live `allowedActions` enforcement and `agentDefinition` per-call seam.

## Progress

PR: #14716

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Data Model, Draft Isolation, Privacy & Migration

- [x] 1.1 Add AgentDefinition entity, draft run/proposal source isolation, encryption/privacy/data-exit updates, migration, and upgrade note — e4d55774c80

### Phase 2: Pure Compiler, Live Enforcement & Registry Integration

- [x] 2.1 Add agentFactSchema, compileAgentDefinition, NativeAgentRunner UI-only allowedActions enforcement, and trace source/hash updates — 0fef9ab088f
- [x] 2.2 Connect agentRegistry to merge static and org-scoped DB definitions with non-sensitive caching and stale isolation — 38ccfb5a3a5

### Phase 3: Additive OSS Execution & Workflow Bridge Seams

- [x] 3.1 Add per-call agentDefinition seam in @open-mercato/ai-assistant and wire NativeAgentRunner — d00f2afe2df
- [x] 3.2 Add scoped workflow bridge and per-request contract/grant-warning scoping in core/workflows and docs — 36724728841

### Phase 4: Verification & Review

- [x] 4.1 Add Phase 1 unit tests across agent_orchestrator, ai-assistant, and workflows and pass full validation gate — e2d1c3050ef, 16aaa3a65c, ba5c7dbe63
