# Execution Plan — Agent Orchestrator Scoped `agentRegistry` (Phase 0)

- **Slug:** `ao-agent-registry-phase0`
- **Branch:** `feat/ao-agent-registry-phase0`
- **Source doc:** `.ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md` (open spec PR #14313; spec PR remains design-only and is not committed to this branch)
- **Engine:** `om-auto-create-pr (steps: 5, --loop: no)`

## Goal

Introduce a tenant- and organization-scoped async DI `AgentRegistryService` (`agentRegistry`) in `packages/enterprise/src/modules/agent_orchestrator/`, enforce the reserved `custom.` agent ID prefix for static definitions, extend `definitionSource` to `'code' | 'file' | 'ui'`, and migrate all 12 scoped call-site files (16 calls) with zero runtime behavior change.

## Scope

- **Step 0.1 (Phase 1):**
  - Create `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/agentRegistry.ts` exposing `AgentRegistryService` (`get`, `getDraft`, `list`, `invalidate`), `AgentRegistryScope`, `AgentRegistryGetOptions`, `AGENT_REGISTRY_DI_KEY`, `createAgentRegistryService`, `resolveAgentRegistry`, `tryResolveAgentRegistry`, and static fallback helpers (`getStaticAgent`, `listStaticAgents`).
  - Register `agentRegistry` as a scoped DI service in `packages/enterprise/src/modules/agent_orchestrator/di.ts` (zero DB queries or timers during registration).
  - Add the reserved `custom.` prefix guard (`CUSTOM_AGENT_ID_PREFIX`, `assertNotReservedCustomAgentId`) in `defineAgent`, `registerFileAgent` (`lib/sdk/defineAgent.ts`), and `parseAgentMarkdown` (`lib/sdk/agentMarkdown.ts`).
  - Extend `AgentRegistryEntry.definitionSource` and `resolveAgentDefinitionSource` (`lib/sdk/agentDefinitionSource.ts`) to `'code' | 'file' | 'ui'`.
- **Step 0.2 (Phase 2):**
  - Migrate all 12 scoped call-site files (16 calls) from the spec's Phase 0 Call-Site Disposition Table to DI `agentRegistry`:
    1. `lib/runtime/agentRuntime.ts`
    2. `lib/runtime/agentExternalRunService.ts`
    3. `lib/runtime/invokeAgentForWorkflow.ts` (3 calls; optional trailing `scope` on `listAgentOutcomeContracts` / `listAgentAccessRequirements`)
    4. `api/agents/route.ts` (also migrate to `ctx.auth ?? null` and deduplicate double `createRequestContainer` / `resolveOrganizationScopeForRequest` calls)
    5. `api/agents/[id]/route.ts` (also migrate to `ctx.auth ?? null` and deduplicate org-scope resolution)
    6. `api/agents/[id]/settings/route.ts` (also migrate to `ctx.auth ?? null` and move lookup after org scope resolution)
    7. `ai-tools.ts` (3 calls)
    8. `lib/identity/resolveRunAsForAgent.ts`
    9. `lib/eval/report/buildEvalReport.ts` (+ pass `agentRegistry` from `api/eval-runs/[id]/report/route.ts` and `cli.ts`)
    10. `lib/pricing/watchedModels.ts` (+ pass `agentRegistry` from `api/pricing/models/route.ts`)
    11. `lib/trace/otel/loadRunExportBundle.ts` (+ pass `container` from `workers/otel-export.ts` and `cli.ts`)
    12. `lib/workInbox/agentDispositionSource.ts`
  - Keep the 7 explicitly static-only files (9 calls) unchanged: `api/agents/[id]/files/route.ts`, `api/agents/[id]/principal/sync/route.ts`, `lib/runtime/aiAgentRunDispatcher.ts`, `setup.ts`, `lib/identity/principalSyncCommand.ts`, `lib/identity/syncAgentPrincipals.ts`, `lib/seeds.ts`.
  - Document `getAgentEntry`/`listAgentEntries` as static-only in `index.ts` and export `AgentRegistryService` / `AgentRegistryScope` / helpers.
  - Update affected route unit tests (`agent-outcome-schema-exposure.test.ts`, `agents-list-invocability.test.ts`, `agents-principal-summary.test.ts`) to pass `{ auth }`.
  - Ship `upgrade-notes/unreleased/2026-12-25-ao-agent-registry-and-custom-prefix.md`.
- **Step 0.3 (Phase 3):**
  - Add `__tests__/agentRegistry.test.ts` and `__tests__/defineAgent.customPrefix.test.ts`.
  - Pass scoped Jest suite (`packages/enterprise/src/modules/agent_orchestrator`), `@open-mercato/enterprise` build, and `@open-mercato/enterprise` typecheck.

## Non-goals (Explicitly Out of Scope)

- No Phase 1, Phase 2, or Phase 3 work: no `agent_definitions` entity or DB migration, no `compileAgentDefinition`, no `@open-mercato/ai-assistant` or `packages/core/src/modules/workflows` edits, no new API routes or authoring UI, and do not commit the spec file from PR #14313.

## Risks

- Unit tests passing custom mock containers without `agentRegistry` registered could throw if lookup fails loudly; mitigated by `resolveAgentRegistry(container)` falling back cleanly to a static `AgentRegistryService` when the container does not register `agentRegistry`.
- Partial mocks of `lib/sdk/defineAgent` omitting `ensureAgentsLoaded` in existing tests; mitigated by guarding `typeof ensureAgentsLoaded === 'function'` inside `agentRegistry.ts`.
- Switching touched `api/agents/**` handlers to `ctx.auth ?? null` requires updating existing route unit tests that previously mocked `getAuthFromRequest`.

## Progress

PR: #14328

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Scoped AgentRegistryService and prefix/source guards

- [x] 1.1 Add `AgentRegistryService`, register in `di.ts`, enforce `custom.` prefix guard, and widen `definitionSource` to `'code' | 'file' | 'ui'` — 3c5cba70a5d

### Phase 2: Call-site migration, index exports, and upgrade note

- [x] 2.1 Migrate all 12 scoped call-site files (16 calls) to DI `agentRegistry` and update touched `api/agents/**` routes to `ctx.auth ?? null` — 3281aaf41e5
- [x] 2.2 Update `index.ts` exports, affected route unit tests, and add Phase 0 upgrade note — cebbd6f77a6

### Phase 3: Unit tests and validation gate

- [x] 3.1 Add unit tests (`agentRegistry.test.ts`, `defineAgent.customPrefix.test.ts`) — 435c6a17b96
- [x] 3.2 Run scoped Jest suite, package build, and `@open-mercato/enterprise` typecheck — 956d2a6757e
