# UI-Defined Agents in Agent Orchestrator

> **Status:** Ready · **Date:** 2026-12-24 · **Scope:** Enterprise (`packages/enterprise/src/modules/agent_orchestrator/`) + additive OSS seams (`packages/ai-assistant/`, `packages/core/src/modules/workflows/`)
> **Pre-requisite context:** OpenCode removal (spec PR #14312) consolidates AO on the in-process `native` runtime. Phase 0 is independent and may land before #14312; Phases 1–3 build on the existing `NativeAgentRunner` (merging #14312 first minimizes merge churn in `agentRuntime.ts` and `api/agents/[id]/route.ts`).

---

## TLDR

**Key Points:**
- Enables organization operators and admins to create, version (`draft → published → archived`), dry-run in Playground, and publish **native, propose-only AI agents** (`custom.<slug>`) directly from the Agent Orchestrator cockpit without editing repository files or running `yarn generate`.
- Ships in four incremental phases: **Phase 0** (scoped async DI `agentRegistry` refactor, deliverable as standalone PR 1), **Phase 1** (versioned `agent_definitions` entity, pure compiler with strict proposal-envelope validation, encryption, and additive OSS execution/workflow seams), **Phase 2** (command-bus CRUD + publish/archive APIs with fail-closed anti-escalation and optimistic locking), and **Phase 3** (cockpit authoring UI with a Hybrid OUTCOME editor — managed proposal envelope + Visual Field Builder synchronized with live-validated JSON Schema — `allowedActions`, `skills`, `FACTS`, and Playwright integration tests).
- **Additive OSS seams:** Adds an optional, server-only per-call `agentDefinition` parameter to `runAiAgentObject` in `@open-mercato/ai-assistant` (never registering org-scoped DB agents in the global `agentsById` map) and adds optional `{ tenantId, organizationId }` scoping to `@open-mercato/core`'s `workflows` bridge/output-contract/grant-warning helpers so Workflow Studio sees published UI agents with full cross-organization isolation.

**Scope:**
- **In scope (MVP):** Phase 0 `agentRegistry` DI refactor; DB-backed `AgentDefinition` CRUD & versioning; `research` and `proposal` agents (`allowedActions`, `tools`, `skills`, `facts`, `outcomeSchema`, model/step settings, `sampleInput`, `requiredFeatures`); Playground draft dry-run; Workflow Studio scoped discovery, context ledger, and grant warnings; authoring pages under `/backend/agents/{new,[id]/edit}`.
- **Deferred (follow-ups):** Duplicating/disabling code/file agents per org; `subAgents`; `GOVERNANCE` (`integrity` / `untrustedInputs`); custom `AgentPrincipal` declarations and principal sync; Export/Import bundles; exposing `custom.*` through `/api/ai/run-object` or MCP `defineAgentTool` (`AiAgentRunDispatcher` stays unchanged in MVP); `ai_assistant` chat/copilot UI agents.

**Concerns (if any):**
- Because custom `AgentPrincipal` declarations are deferred, `agentNoBypassSubscriber` (which only attaches when `runAs` is present) does not fire for UI agents in MVP; mutation safety relies on two enforced layers (compiler `422` rejection + runtime `readOnly: true` / `mutationPolicy: 'read-only'` / tool ACL intersection).

---

## Overview

> **Market Reference:** Compared against Dify, LangSmith Studio, n8n AI Agent, and CrewAI Studio. Unlike generic builders that allow arbitrary write tools, unconstrained JSON Schema, or edit-in-place mutations, Open Mercato enforces a propose-only invariant, fail-closed `outcomeSchema.ts` compilation with a managed proposal envelope, coexisting `Published vN` + `Draft vN+1` versioning, and strict creator anti-escalation.

| Concern | Typical OSS builders (Dify / n8n) | Open Mercato AO approach |
|---|---|---|
| **Mutation safety** | Agents invoke arbitrary write tools directly during LLM loops. | **Propose-only invariant:** UI agents can only attach `isMutation: false` tools; writes flow through `proposal → disposition → effector`, optionally narrowed by `allowedActions`. |
| **Output contract** | Free-text or unconstrained JSON Schema (prone to `$ref`/`oneOf` failures across LLM providers). | **Fail-closed `outcomeSchema.ts` subset** + strict proposal envelope compiled to Zod & strict model schema at save/publish time, edited via a **Hybrid Visual Builder + JSON Schema** UI. |
| **Versioning** | Edit-in-place breaks live workflows and invalidates eval baselines. | **Coexisting `Published vN` + `Draft vN+1`** (matching `WorkflowDefinition`), with `definition_hash` stamped on every `AgentRun`. |
| **Privilege escalation** | Any builder user can attach any platform tool. | **Strict anti-escalation:** creator can only attach tools (and skills' tools) whose `requiredFeatures` they themselves hold. |

---

## Problem Statement

Every Agent Orchestrator agent today is authored in TypeScript (`defineAgent`) or repository files (`agents/<id>/AGENT.md`, `OUTCOME.md`) and compiled at build time into process-global in-memory maps (`lib/sdk/defineAgent.ts` and `ai-assistant/lib/agent-registry.ts`). This creates four bottlenecks:

1. **Developer bottleneck for business iteration:** Changing an agent's instructions, adding a read-only tool, or adjusting its `OUTCOME` contract requires a code PR, `yarn generate`, and a deployment.
2. **Global, non-tenant-scoped registries:** `getAgentEntry(id)` / `listAgentEntries()` in AO, `agentsById` in `ai-assistant`, and the process-wide `agentOutcomeContracts` cache in `core/workflows` are unscoped and cannot represent per-organization custom agents or coexisting `draft` and `published` versions safely.
3. **Preview UI dead-ends:** `/backend/agents` currently renders a disabled `New agent` button with a tooltip behind `NEXT_PUBLIC_OM_AGENT_ORCHESTRATOR_PREVIEW_UI` (alongside toast-only `Duplicate`/`Disable` row actions), offering no authoring workflow.
4. **No safe authoring surface for structured proposals:** Proposal agents require the `{ options[], rationale? }` envelope enforced by `shapeResult`; asking non-engineers to hand-write 4-level strict JSON Schema leads to runtime `AgentOutputInvalidError` failures.

---

## Proposed Solution

### Design Decisions
1. **Per-call `agentDefinition` execution seam in OSS `ai-assistant` (Decision 1A):** Add an optional, server-only `agentDefinition?: AiAgentDefinition` to `runAiAgentObject` (threaded into `resolveAiAgentTools` and `checkAgentPolicy`). DB agents are **never** registered into the global `agentsById` map. `AiAgentRunDispatcher` (`owns`/`isAvailable`) stays unchanged and static-only in MVP — `custom.*` agents execute via AO APIs, Playground, and Workflows (`INVOKE_AGENT`), not via `/api/ai/run-object` or MCP `defineAgentTool`.
2. **Managed proposal envelope + `allowedActions` (Decision 2A):** For `resultKind: 'proposal'`, store optional `allowed_actions` (`string[]`), validate the `{ options[], rationale? }` envelope fail-closed at save/publish (`422 agent_definition_invalid_proposal_envelope`), and generate/lock the envelope in the Visual Editor so authors choose `allowedActions` and edit typed `payload` fields visually while retaining a live-validated JSON Schema tab.
3. **Scoped workflow bridge in OSS `core/workflows` (Decision 3A):** Add optional trailing `scope?: AgentRegistryScope` to `AgentWorkflowBridge.listAgentOutcomeContracts` and `listAgentAccessRequirements` (returning static-only when omitted or missing `organizationId`). Replace process-global caching in `workflows/lib/server-output-contract.ts` with per-request contract maps loaded from `agentWorkflowBridge` (backed by AO's `(tenantId, organizationId)` DI cache), and pass `{ tenantId, organizationId }` from all workflow studio / generator / grant-warning callers.
4. **Phase 0 inside this spec as PR 1:** Keep the `agentRegistry` DI refactor in this spec with an explicit per-file disposition table, shippable independently as the first PR.

### Alternatives Considered
- *Registering DB agents in global `agentsById` via `registerRuntimeAiAgents`:* Rejected — `registerRuntimeAiAgents` skips existing IDs, causing cross-organization collisions on identical `custom.<slug>` IDs, draft/published collisions, and unbounded memory growth.
- *Adding async `ownsScoped` to `AiAgentRunDispatcher` in MVP:* Deferred — requires propagating tenant/org scope through MCP `filterRunnableAgentTools` and expanding the public OSS dispatcher contract before `custom.*` MCP usage is needed.
- *Raw JSON-only authoring for `proposal` agents without `allowedActions`:* Rejected — defeats self-service authoring for operators and leaves proposal agents with access to the entire workflow-safe action catalogue.
- *Keeping `core/workflows` unscoped in MVP:* Rejected — hides newly published UI agents from Workflow Studio's context ledger, AI generator, and `agent_invoke_not_covered` grant warnings.

---

## Architecture

### 1. Scoped Async `agentRegistry` (DI Service)

Register `agentRegistry` in `packages/enterprise/src/modules/agent_orchestrator/di.ts` (Awilix scoped service resolving `em`, optional `cache`, and static entries — zero DB queries or timers inside the DI registrar):

```ts
export interface AgentRegistryScope {
  tenantId: string
  organizationId: string
}

/** Non-sensitive, JSON-serializable metadata cached in @open-mercato/cache (never holds decrypted instructions or sampleInput). */
export interface CachedAgentDefinitionMeta {
  id: string
  agentId: string
  slug: string
  version: number
  lifecycle: 'published'
  definitionHash: string
  label: string
  description: string
  agentType: AgentType
  resultKind: 'research' | 'proposal'
  tools: string[]
  skills: string[]
  allowedActions: string[] | null
  facts: AgentFact[] | null
  outcomeSchema: JsonSchemaNode
  defaultProvider: string | null
  defaultModel: string | null
  modelSettings: AiAgentCallSettings | null
  maxSteps: number | null
  requiredFeatures: string[]
  updatedAt: string
}

export interface AgentRegistryService {
  /**
   * Resolves a published agent (static code/file first, then org-scoped DB published row).
   * Default (`includeSensitive: false`) uses cached `CachedAgentDefinitionMeta` (no `instructions`/`sampleInput` decryption).
   * Pass `{ includeSensitive: true }` for execution (`agentRuntime`) or author detail (`GET /agents/:id` with `agents.author`) to load and decrypt the single row via `findOneWithDecryption` without writing plaintext to cache.
   */
  get(id: string, scope: AgentRegistryScope, options?: { includeSensitive?: boolean }): Promise<AgentRegistryEntry | undefined>
  /** Resolves the active draft of a UI-defined agent directly via `findOneWithDecryption` (never cached; Playground / authoring only). */
  getDraft(id: string, scope: AgentRegistryScope): Promise<AgentRegistryEntry | undefined>
  /**
   * Lists all published agents visible to the organization (static code/file + DB published metadata).
   * Backed by cached `CachedAgentDefinitionMeta[]` (zero decryption). Isolates per-entry compilation errors so one stale DB agent returns `stale: true` instead of breaking the whole organization's agent list, Workflow Studio, or pricing watch.
   */
  list(scope: AgentRegistryScope): Promise<AgentRegistryEntry[]>
  /** Invalidates org-scoped cache entries via `deleteByTags` / `delete` after any definition write/publish/archive/delete/undo/redo. */
  invalidate(scope: AgentRegistryScope, agentId?: string): Promise<void>
}
```

**ID namespace & reserved prefix enforcement:**
- Every UI-defined agent gets canonical id `custom.<slug>` (`slug` validated `^[a-z][a-z0-9_-]{1,62}$`).
- `defineAgent` (`lib/sdk/defineAgent.ts`), `registerFileAgent` (`lib/sdk/defineAgent.ts`), and `parseAgentMarkdown` (`lib/sdk/agentMarkdown.ts`) MUST reject any static code/file agent ID starting with `custom.` so static and UI namespaces can never collide or shadow each other.
- `lib/sdk/agentDefinitionSource.ts` (`resolveAgentDefinitionSource`) and `AgentRegistryEntry.definitionSource` extend from `'code' | 'file'` to `'code' | 'file' | 'ui'`.

#### Phase 0 Call-Site Disposition (`getAgentEntry` / `listAgentEntries`)

Verified inventory: **19 non-test files (25 call sites) + 1 public re-export (`index.ts:17`)** in `packages/enterprise/src/modules/agent_orchestrator/` (`AO/`); **0 external callers** across `packages/`, `apps/`, and `external/`.

| File (`AO/...`) | Lines | Current Call | Disposition | Rationale / Scope Handling |
|---|---|---|---|---|
| `index.ts` | 17 | re-export both | **Keep static export** + export `AgentRegistryService`/`Scope` | Static SDK inspection & tests; add JSDoc clarifying static-only; document in upgrade note. |
| `lib/runtime/agentRuntime.ts` | 72 | `getAgentEntry` | **Migrate to `agentRegistry`** | Uses `ctx.{tenantId, organizationId}` (`get(id, scope, { includeSensitive: true })` for published, `getDraft` when `ctx.lifecycle === 'draft'`). |
| `lib/runtime/agentExternalRunService.ts` | 418 | `getAgentEntry` | **Migrate to `agentRegistry`** | Uses `run.{tenantId, organizationId}` via `this.container`. |
| `lib/runtime/invokeAgentForWorkflow.ts` | 185 | `getAgentEntry` | **Migrate to `agentRegistry`** | `invokeAgentForWorkflow` uses `args.ctx.{tenantId, organizationId}`. |
| `lib/runtime/invokeAgentForWorkflow.ts` | 346, 359 | `listAgentEntries` | **Migrate to `agentRegistry` (when scoped)** | `listAgentOutcomeContracts(scope?)` / `listAgentAccessRequirements(scope?)`: call `agentRegistry.list(scope)` when `scope` has both IDs; stay static-only when unscoped. |
| `api/agents/route.ts` | 123 | `listAgentEntries` | **Migrate to `agentRegistry`** | Calls `agentRegistry.list(scope)` when single org selected; static-only when All-orgs (null `organizationId`). |
| `api/agents/[id]/route.ts` | 125 | `getAgentEntry` | **Migrate to `agentRegistry`** | Resolve org scope & ACL first; call `agentRegistry.get(id, scope, { includeSensitive: hasAuthor })` (static fallback when org null). |
| `api/agents/[id]/settings/route.ts` | 39 | `getAgentEntry` | **Migrate to `agentRegistry`** | Move lookup after `resolveOrganizationScopeForRequest`; call `agentRegistry.get(id, scope)` so icons/tags work on published UI agents. |
| `api/agents/[id]/files/route.ts` | 45 | `getAgentEntry` | **Keep static-only** | Serves repository file-agent files only; UI agents have no repo files and return `404`. |
| `api/agents/[id]/principal/sync/route.ts` | 67 | `getAgentEntry` | **Keep static-only** | UI agents have no custom `AgentPrincipal` in MVP; returns `404` for `custom.*`. |
| `ai-tools.ts` | 99, 103, 219 | `getAgentEntry` | **Migrate to `agentRegistry`** | `delegateAgentTool` & `submitOutcomeTool` resolve `agentRegistry` from `ctx.container` with `{ tenantId, organizationId }` (static fallback if org null). |
| `lib/identity/resolveRunAsForAgent.ts` | 86 | `getAgentEntry` | **Migrate to `agentRegistry`** | Fallback when `input.entry` omitted uses `agentRegistry.get(agentId, ctx)` (UI agents have no `principal`, returning `null`). |
| `lib/eval/report/buildEvalReport.ts` | 316 | `getAgentEntry` | **Migrate to `agentRegistry`** | Accept optional `agentRegistry` (or `em` + `scope` fallback) to resolve UI agent labels/contracts in eval reports. |
| `lib/pricing/watchedModels.ts` | 69 | `listAgentEntries` | **Migrate to `agentRegistry`** | Pass `agentRegistry` into `loadTrackedModelSets(em, scope, agentRegistry?)` so published UI agents' models appear in pricing watch. |
| `lib/trace/otel/loadRunExportBundle.ts` | 192 | `getAgentEntry` | **Migrate to `agentRegistry`** | Resolve UI agent label asynchronously via `agentRegistry` using `run.{tenantId, organizationId}`. |
| `lib/workInbox/agentDispositionSource.ts` | 269 | `getAgentEntry` | **Migrate to `agentRegistry`** | Resolve UI agent labels asynchronously via `context.resolve('agentRegistry')` with `context.scope` (static fallback when multi-org). |
| `lib/runtime/aiAgentRunDispatcher.ts` | 50, 55 | `getAgentEntry` | **Keep static-only (Decision 1A)** | `owns(agentId)` is sync & scope-less; `isAvailable(agentId)` is scope-less. `custom.*` is out of scope for `/api/ai/run-object` & MCP `defineAgentTool` in MVP. |
| `setup.ts` | 147, 269 | `listAgentEntries` | **Keep static-only** | Tenant setup principal sync & default seeding apply only to static agents in MVP. |
| `lib/identity/principalSyncCommand.ts` | 78 | `listAgentEntries` | **Keep static-only** | CLI batch principal sync runs outside single-org scope; static agents only in MVP. |
| `lib/identity/syncAgentPrincipals.ts` | 142 | `listAgentEntries` | **Keep static-only** | Principal sync applies only to static agents declaring `principal`. |
| `lib/seeds.ts` | 129 | `getAgentEntry` | **Keep static-only** | `verifyDemoAgent()` checks the code-defined demo agent. |

### 2. Per-Call Execution Seam in `@open-mercato/ai-assistant` (Decision 1A)

`NativeAgentRunner` (`AO/lib/runtime/nativeAgentRunner.ts:661, 865`) calls `runAiAgentObject({ agentId, ... })`. Today `resolveAiAgentTools` (`AI/agent-tools.ts:520`) and `checkAgentPolicy` (`AI/agent-policy.ts:172`) look up `getAgent(agentId)` from the process-global `agentsById` map (`AI/agent-registry.ts:368`), returning `agent_unknown` for DB agents.

**Additive OSS change (`packages/ai-assistant/src/modules/ai_assistant/lib/`):**
1. Add optional `agentDefinition?: AiAgentDefinition` to:
   - `RunAiAgentObjectInput` (`agent-runtime.ts:2403`)
   - `ResolveAiAgentToolsInput` (`agent-tools.ts:56`)
   - `AgentPolicyCheckInput` (`agent-policy.ts:45`)
2. Thread `input.agentDefinition` from `runAiAgentObject` → `resolveAiAgentTools` → `checkAgentPolicy` (both agent-level at `agent-tools.ts:524` and per-tool loop at `agent-tools.ts:554`, and `declaredPolicy` at `agent-tools.ts:520`), resolving `const agent = input.agentDefinition ?? getAgent(agentId)` in `checkAgentPolicy` (`agent-policy.ts:172`). Note `ensureModuleToolsLoaded()` (`agent-tools.ts:503`) still runs so tool metadata is loaded.
3. **Trust rule (server-only):** `agentDefinition` is strictly an internal TypeScript parameter for trusted server callers (`NativeAgentRunner`). HTTP endpoints (such as `/api/ai/run-object`) MUST never accept or deserialize `agentDefinition` from request payloads. DB agents MUST NEVER be registered via `registerRuntimeAiAgents`.
4. **Overrides & tenant policies for `custom.*` per-call definitions:**
   - Code-level `aiAgentOverrides` (`entry.overrides.ai.agents`): never apply (static registry only).
   - `tenantAllowlistSnapshot`: **always enforced** (`resolveTenantAllowlistSnapshot` + `resolveAgentModel`).
   - `mutationPolicyOverride`: DB definitions set `readOnly: true` and `mutationPolicy: 'read-only'`; `resolveEffectiveMutationPolicy` takes the strictest policy, so `'read-only'` can never be loosened.
   - `AiAgentRuntimeOverrideRepository` (`tenantRuntimeOverride`) and `AiAgentPromptOverrideRepository` (`composeSystemPromptWithMeta`): **skipped when `input.agentDefinition` is provided** (the versioned DB definition's own `instructions`, `defaultProvider`, and `defaultModel` are the authoritative org-scoped configuration, avoiding cross-draft/published prompt-override collisions keyed only by `agentId`).
5. **`NativeAgentRunner` wiring:** When `entry.definitionSource === 'ui'`, build the ephemeral `AiAgentDefinition` per run (`id: entry.id`, `moduleId: 'agent_orchestrator'`, `label`, `description`, `systemPrompt: entry.effectiveInstructions ?? entry.instructions`, `allowedTools: entry.effectiveTools ?? entry.tools`, `requiredFeatures: entry.requiredFeatures`, `readOnly: true`, `mutationPolicy: 'read-only'`, `executionMode: 'object'`, `defaultProvider`, `defaultModel`, `modelSettings`, `loop: { maxSteps }`, `output`) and pass it to both the primary (`:661`) and repair-retry (`:865`) `runAiAgentObject` calls.

### 3. Shared Pure Compiler & Definition Hash (`lib/sdk/compileAgentDefinition.ts`)

Extract a pure, filesystem-free compiler for DB-backed UI agents:
1. **Outcome Schema & Strict Model Schema:**
   - Validates `outcomeSchema` via `jsonSchemaToZod(schema)` (`lib/sdk/outcomeSchema.ts`), rejecting unsupported keywords (`oneOf`, `anyOf`, `allOf`, `not`, `$ref`, `format`, `patternProperties`, `pattern`, `additionalItems`, `propertyNames`, `if/then/else`) with `422 agent_definition_invalid_outcome_schema`.
   - When `resultKind === 'proposal'`, additionally validates the structural proposal envelope required by `shapeResult` (`lib/runtime/persistence.ts:566-573`) and `proposalOptionSchema` / `proposedActionSchema` (`data/validators.ts`):
     - Root `type: 'object'` with `properties.options` (`type: 'array'`, `items` is an `object`) and optional `properties.rationale` (`type: 'string'`).
     - `options.items` declares `properties.actions` (`type: 'array'`, `items` is an `object`, `minItems >= 1`) and optional `id` (`string`), `label` (`string`), `rationale` (`string`), `confidence` (`number`).
     - `actions.items` declares `properties.type` (`type: 'string'`) and `properties.payload` (`type: 'object'` with non-empty `properties` so `toStrictOutcomeSchema` does not collapse it to `{}`), plus optional `risk` (`enum: ['low', 'medium', 'high']`).
     - When `allowedActions` is set (non-empty), `actions.items.properties.type` MUST declare either `const` (string) or non-empty `enum` (string[]) whose values are a strict subset of `allowedActions`; an open `{ type: 'string' }` without `const`/`enum` or any value outside `allowedActions` fails closed with `422 agent_definition_invalid_proposal_envelope`.
     - Any envelope violation fails closed with `422 agent_definition_invalid_proposal_envelope` + field path errors.
   - Calls `attachStrictModelSchema` (`toStrictOutcomeSchema` + `stripOptionalNulls` from `lib/sdk/strictOutcomeSchema.ts`) so strict-mode LLM providers (OpenAI/Azure) work identically to file agents.
   - **Live-path `allowedActions` enforcement (pre-persistence):** Because `executeProposal` (`lib/runtime/executeProposal.ts:44`) has no production caller today, `shapeResult` (`lib/runtime/persistence.ts:544-574`) / `NativeAgentRunner` (before `createProposal`) enforces `entry.allowedActions` directly on every normalized proposal: when `entry.allowedActions` is non-null, every action in every option MUST have `action.type` present in `entry.allowedActions` (and in `loadActionVocabulary()`); any disallowed action throws `AgentOutputInvalidError` (triggering the existing repair-retry or failing the run, never persisting a disallowed action into `AgentProposal`).
2. **Tools, Skills & `allowedActions` (Authored vs. Effective Fields):**
   - Validates every tool in `tools[]` exists in the live AI tool registry (`await loadAllModuleTools()` + `getToolRegistry().getTool(id)`, `422 agent_definition_unknown_tool`) and has `isMutation !== true` (`422 agent_definition_mutation_tool_forbidden`).
   - Resolves `skills[]` via `await ensureSkillsLoaded()` + `getSkillEntry(id)` (`422 agent_definition_unknown_skill` on save/publish).
   - **Authored vs. merged separation:** `AgentDefinition` DB rows and authoring APIs store and return **authored-only** `instructions` and `tools`. On the compiled `AgentRegistryEntry`, `instructions` and `tools` keep the authored values (matching `defineAgent.ts:411-416` for display/editing), while `compileAgentDefinition` also populates `effectiveInstructions` (authored `instructions` + `\n\n## Skill: ${skill.label}\n${skill.instructions}` for each declared skill) and `effectiveTools` (deduplicated union of authored `tools` + each skill's read-only tools), which `NativeAgentRunner` passes to `runAiAgentObject`.
   - **Stale reference handling:** If a previously published DB agent references a `skill` or `tool` removed in a later code deploy, `compileAgentDefinition` throws `AgentDefinitionStaleError`. On single-agent execution (`agentRegistry.get(..., { includeSensitive: true })`), this fails closed with `503 agent_definition_stale_reference` (mapped in `agentRunErrorResponse` and `api/runs/[id]/rerun/route.ts`). Inside `agentRegistry.list(scope)`, per-entry compilation is isolated in `try/catch` (matching `loadFileAgents()`): a stale published agent logs a warning (`createLogger().warn`) and returns a degraded metadata entry (`stale: true`, `staleReason`) rather than failing the org's agent list, pricing watch, or Workflow Studio (Workflow Studio `listAgentOutcomeContracts` skips `stale: true` entries).
   - When `resultKind === 'proposal'` and `allowedActions` is provided: rejects empty `[]` (`422`), validates every entry against `loadActionVocabulary()` (`lib/runtime/actionVocabulary.ts`) — returning `422 agent_definition_unknown_action` if unknown or `503 agent_definition_vocabulary_unavailable` if `!vocabulary.available` — and narrows via `narrowAllowedActions`. For `resultKind === 'research'`, `allowedActions` must be omitted/null (`422` if non-empty).
3. **Facts (`AgentFact`):**
   - Introduce shared Zod `agentFactSchema` in `AO/data/validators.ts` matching `AgentFact` (`lib/sdk/defineAgent.ts:233-238`: `{ label: string, source: 'input' | 'payload' | 'output', path: string, format?: 'text' | 'number' | 'boolean' | 'percent' }`), reused by `compileAgentDefinition.ts`, API validators, and `defineFileAgent.ts` (`loadFacts`).
4. **Model Allowlist & Settings:**
   - Validates `modelSettings` via `aiAgentCallSettingsSchema`.
   - Validates `defaultProvider` / `defaultModel` against the effective allowlist via `packages/ai-assistant/src/modules/ai_assistant/lib/model-allowlist.ts` (`intersectAllowlists`, `isProviderAllowedInEffective`, `isProviderModelAllowedInEffective`) using `AiTenantModelAllowlistRepository.getSnapshot` — rejecting disallowed pairs with `400` (`provider_not_allowlisted` / `model_not_allowlisted`).
5. **Definition Hash (`lib/trace/definitionHash.ts`):**
   - Computes canonical `sha256:` hash over `{ effectiveInstructions, effectiveTools (sorted), skills (sorted), allowedActions (sorted | null), outcomeSchema, facts, defaultProvider, defaultModel, modelSettings, maxSteps, resultKind, agentType }` using `canonicalJsonStringify` (so skill instruction/tool changes are captured in the hash, matching code/file agents). The DB column `agent_definitions.definition_hash` stores this hash at save/publish time for version-history display, while `compileAgentDefinition` recomputes `entry.definitionHash` from the live merged `effectiveInstructions`/`effectiveTools` at execution time so `AgentRun.definition_hash` always reflects code-deployed skill updates.
   - Update `resolveAgentDefinitionHash(entry)` (`AO/lib/trace/definitionHash.ts:63-77`) to return `entry.definitionHash` directly when present on a compiled `AgentRegistryEntry`, ensuring every `AgentRun.definition_hash` stamps the DB definition's hash rather than recomputing from `sourceFiles`/`aiDefinitionHash`.

### 4. Scoped Workflow Bridge & Cross-Module Coupling (Decision 3A)

| Peer module | Mechanism | Owner | Module-absent / unscoped behavior |
|---|---|---|---|
| `@open-mercato/ai-assistant` | Per-call `agentDefinition` in `runAiAgentObject` / `resolveAiAgentTools` / `checkAgentPolicy`; `loadAllModuleTools()` + `getToolRegistry()` (`tool-loader.ts:398`, `tool-registry.ts:116`); `model-allowlist.ts` (`intersectAllowlists`, `isProvider*AllowedInEffective`). | `ai_assistant` (seam) + `agent_orchestrator` (caller) | N/A (`ai_assistant` is a required peer of AO). |
| `workflows` (`@open-mercato/core`) | Duck-typed `agentWorkflowBridge` (`listAgentOutcomeContracts(scope?)`, `listAgentAccessRequirements(scope?)`, `invokeAgentForWorkflow`, `verifyProposalForInstance`). Core never imports `agent_orchestrator`. | `workflows` (scoped callers) + `agent_orchestrator` (bridge) | If AO absent: empty/unknown contracts. If `scope` omitted or `organizationId` null: static-only agents (zero cross-org leakage). |
| `cache` (`@open-mercato/cache`) | DI `tryResolve('cache')`. | `agent_orchestrator` | Falls back directly to DB query on miss/absence. |
| `events` (`@open-mercato/events`) | `createModuleEvents` (`agent_orchestrator.agent_definition.*`). | `agent_orchestrator` | No cross-module direct imports. |

**Required additive changes in `packages/core/src/modules/workflows/`:**
1. **`lib/server-output-contract.ts`:**
   - Add `loadWorkflowAgentOutcomeContracts(container, scope?: { tenantId: string; organizationId?: string | null }): Promise<ReadonlyMap<string, AgentOutcomeContract>>` calling `bridge.listAgentOutcomeContracts(scope)` (no process-global cache for scoped calls — AO's `agentRegistry` already caches per `(tenantId, organizationId)` with explicit invalidation).
   - Add `createServerOutputContractResolver(contracts?: ReadonlyMap<string, AgentOutcomeContract>): ResolveOutputContract` passing the per-request contract map synchronously into `activity-types.ts` (zero shared mutable state across concurrent requests).
   - Keep `ensureWorkflowAgentOutcomeContracts(container)` and `resolveServerOutputContract` backward-compatible (loading static-only contracts when called without scope).
2. **`lib/activity-types.ts`:**
   - Keep `bindAgentOutcomeSchemaResolver` / `resolveInvokeAgentOutputContract(config)` backward-compatible, and add `resolveInvokeAgentOutputContractWith(config, resolver)` (or optional resolver context passed from `createServerOutputContractResolver`) so `INVOKE_AGENT` contracts resolve synchronously from the request's scoped map.
3. **`lib/definition-context-schema.ts`:**
   - Add `loadContextLedgerContracts(container, scope?: { tenantId: string; organizationId?: string | null })` (or optional `scope` + returned map on `warmContextLedgerResolvers`) and optional `{ agentOutcomeContracts }` parameter on `computeDefinitionContextLedger(definition, options?)` (preserving existing 1-arg signature).
4. **`lib/agent-invoke-grant-warnings.ts`:**
   - Extend `collectAgentInvokeGrantWarnings(container, params)` with optional `scope?: { tenantId: string; organizationId?: string | null }` forwarded to `bridge.listAgentAccessRequirements(scope)`.
5. **Pass `{ tenantId, organizationId }` from all 6 workflow caller sites (each already has tenant/org in scope):**
   - `api/definitions/generate/route.ts` (`resolveDraftAgents` + `tryComputeLedger`; static-only when `organizationId` is null)
   - `api/definitions/[id]/context-schema/route.ts` (uses `definition.organizationId` / resolved single org)
   - `ai-tools/authoring-pack.ts` (`getContextSchemaTool`, `validateDefinitionTool`, `createDefinitionTool`, `updateDefinitionTool`, `validateWorkflowDraftTool` — passes `{ tenantId, organizationId }` when both are non-null, preferring `definition.organizationId` where loaded)
   - `api/definitions/route.ts` (`POST` → `collectAgentInvokeGrantWarnings`)
   - `api/definitions/[id]/route.ts` (`PUT` → `collectAgentInvokeGrantWarnings`)
   - `api/definitions/[id]/publish/route.ts` (`POST` → `collectAgentInvokeGrantWarnings`)

> **Workflow `requiredFeatures` note:** Because UI agents default to `requiredFeatures: ['agent_orchestrator.agents.run']`, any workflow identity invoking a `custom.*` agent via `INVOKE_AGENT` must hold `agent_orchestrator.agents.run`. Scoping `listAgentAccessRequirements(scope)` ensures Workflow Studio immediately raises the existing `agent_invoke_not_covered` grant warning on save/publish whenever a workflow lacks it.

### 5. Caching Strategy

- **Cache backend:** DI-resolved `cache` service (`@open-mercato/cache` `CacheStrategy`: `get`, `set`, `delete`, `deleteByTags`), never raw Redis/SQLite.
- **No plaintext sensitive data in cache (`packages/cache/AGENTS.md`):** Cache stores **only** `CachedAgentDefinitionMeta` (JSON-serializable non-sensitive metadata: `id`, `agentId`, `slug`, `version`, `lifecycle`, `definitionHash`, `label`, `description`, `agentType`, `resultKind`, `tools`, `skills`, `allowedActions`, `facts`, `outcomeSchema`, `defaultProvider`, `defaultModel`, `modelSettings`, `maxSteps`, `requiredFeatures`, `updatedAt`). Encrypted fields (`instructions`, `sample_input`) and non-serializable compiled artifacts (`ZodTypeAny` `schema`/`modelSchema`, `normalizeModelOutput`) are **never** written to `@open-mercato/cache`.
- **Keys & TTLs:**
  - `ao:agent_def:list:<tenantId>:<organizationId>` — stores `CachedAgentDefinitionMeta[]`, TTL `300s` (registry list, Workflow Studio discovery, pricing watch).
  - `ao:agent_def:item:<tenantId>:<organizationId>:<agentId>` — stores `CachedAgentDefinitionMeta`, TTL `60s` (non-author `GET /agents/:id` and settings lookups).
- **Tags:** `['tenant:<tenantId>', 'org:<organizationId>', 'ao:agent_definitions:<organizationId>', 'ao:agent_definition:<organizationId>:<agentId>']`.
- **Post-commit invalidation & error handling:** Every write command (`create`, `update`, `publish`, `archive`, `delete`, plus their `undo`/`redo` paths) calls `agentRegistry.invalidate(scope, agentId)` (using `cache.deleteByTags(...)` / `cache.delete(...)`) **after** the DB transaction commits. If cache eviction throws, catch, log via `createLogger().warn`, and report via `reportError` (never failing an already-committed write; bounded by the 60s item TTL).
- **Read / compile paths:**
  - *Metadata list/get (`list(scope)` / `get(id, scope)` with `includeSensitive: false`):* Reads `CachedAgentDefinitionMeta` from cache; on miss, queries `agent_definitions` (`lifecycle = 'published' AND deleted_at IS NULL`) with an explicit non-sensitive column projection excluding `instructions` and `sample_input` (zero decryption), populates cache, then compiles `schema`/`outcomeSchema` in memory after the cache read (`instructions: ''`, `sampleInput: undefined`).
  - *Execution & author detail (`get(id, scope, { includeSensitive: true })` and `getDraft(id, scope)`):* Bypasses cache and reads the single row directly via `findOneWithDecryption` (indexed by `agent_definitions_one_published_uq` / `agent_definitions_one_draft_uq`), compiling the full executable `AgentRegistryEntry` (including `effectiveInstructions`, `effectiveTools`, `modelSchema`, `normalizeModelOutput`) in memory for that call. Drafts are never cached.

### 6. Security, ACL & Anti-Escalation

#### ACL Feature (`acl.ts` + `setup.ts`)
- Add `agent_orchestrator.agents.author` (`title: 'Author and publish UI-defined agents'`, `dependsOn: ['agent_orchestrator.agents.view']`) to `acl.ts`.
- Separate from `agent_orchestrator.agents.manage` (tags/icons) so presentation editors cannot author executable agents.
- In `setup.ts` (`defaultRoleFeatures`), `superadmin` and `admin` already carry `agent_orchestrator.*` (automatically granting `agents.author`). Keep `agents.author` **default-OFF** for `engineer`, `operator`, and `employee` (matching `pricing.manage`, `trace.view_content`, `identity.tokens`), and run `yarn mercato auth sync-role-acls` on existing tenants (documented in upgrade notes) while keeping `acl-coverage.test.ts` green.

#### Fail-Closed Anti-Escalation Rules (Server-Side, Every Save & Publish)
1. **Propose-only tool gate:** Every id in `tools[]` MUST exist in the live tool registry and have `isMutation !== true` (`422 agent_definition_unknown_tool` / `agent_definition_mutation_tool_forbidden`).
2. **Creator tool-ACL subset check:** Unless caller is `superadmin`, for every tool in `tools[]` AND every tool contributed by `skills[]`, caller's effective `userFeatures` (wildcard-aware via `hasFeature`) MUST satisfy all of the tool's `requiredFeatures`; otherwise `403 agent_definition_tool_acl_escalation` naming the missing feature(s).
3. **`requiredFeatures` narrowing check:** Every feature in `requiredFeatures` MUST exist in declared ACL features and be held by caller (unless `superadmin`); `agent_orchestrator.agents.run` is always included.
4. **Model allowlist check:** `defaultProvider`/`defaultModel` validated via `intersectAllowlists` (`400 provider_not_allowlisted` / `model_not_allowlisted`).
5. **Runtime defense-in-depth (two-layer):** Compiler rejects mutation tools at save/publish (`422`), and `NativeAgentRunner` + `checkAgentPolicy` enforce `readOnly: true`, `mutationPolicy: 'read-only'`, and per-tool caller ACL intersection at execution time (even if creator's permissions are later revoked). *(Note: `agentNoBypassSubscriber` is NOT active for UI agents in MVP because custom principals/`runAs` are deferred.)*
6. **Input / XSS / Logging hygiene:** Zod-validated bodies; caps (`instructions` ≤ 32,768 chars, `sample_input` ≤ 32 KB serialized, `outcome_schema` ≤ 64 KB serialized & depth ≤ 8, ≤ 50 tools, ≤ 20 skills, ≤ 30 facts, ≤ 50 `allowedActions`); React text nodes only (no `dangerouslySetInnerHTML`); logs never emit `instructions` or `sample_input`.

### 7. Commands, Lifecycle Transitions & Undo Contract

All mutations execute via the command bus (`packages/enterprise/src/modules/agent_orchestrator/commands/agentDefinitions.ts`) with singular IDs (`agent_orchestrator.agent_definition.{create,update,publish,archive,delete}`):

#### Lifecycle State × Action × Undo Transition Table

States for a given `(tenant_id, organization_id, agent_id)` considering non-deleted rows (`deleted_at IS NULL`):
- `none`: no non-deleted rows (may have prior soft-deleted rows with `MAX(version) = M >= 0`)
- `draft_only`: 1 `draft` row
- `published_only`: 1 `published` row (0+ `archived` rows)
- `published_plus_draft`: 1 `published` + 1 `draft` row (0+ `archived` rows)
- `archived_only`: 0 `published`, 0 `draft`, ≥1 `archived` rows

| Action | Starting State | Rows Changed & Version | HTTP | Undo Behavior |
|---|---|---|---|---|
| `POST /agent-definitions` (`create`) | `none` | Inserts `draft` with `version = COALESCE(MAX(version), 0) + 1` (including soft-deleted rows → `v1` for fresh slug) | `201` | Soft-deletes the created draft row (`deleted_at = now()`) + invalidates cache. |
| `POST /agent-definitions` (`create`) | Any other state | None | `409 agent_definition_slug_exists` | N/A |
| `PUT /:agentId` (`update`) | `draft_only` or `published_plus_draft` | Updates existing `draft` in place (optimistic lock on draft's `updated_at`) | `200` | Restores previous draft snapshot fields + `definition_hash` + invalidates cache. |
| `PUT /:agentId` (`update`) | `published_only` or `archived_only` | Auto-creates new `draft` row (`version = MAX(version) + 1`, optimistic lock on latest published/archived row's `updated_at`; concurrent race hits `agent_definitions_one_draft_uq` → `409 agent_definition_draft_conflict`) | `200` | Command payload records `wasAutoCreated: true, createdDraftId`; undo **soft-deletes `createdDraftId`** (`deleted_at = now()`) + invalidates cache. |
| `POST /:agentId/publish` (`publish`) | `draft_only` or `published_plus_draft` | Single tx (optimistic lock on draft's `updated_at`): re-validates compiler & anti-escalation; **first** updates prior `published` row (if any) → `archived` and flushes (clearing `agent_definitions_one_published_uq`), **then** promotes draft → `published` and stamps `published_at` / `published_by_user_id` | `200` | Single tx: reverts newly published row → `draft` (flushing first if restoring a prior published row) and restores prior `published` row (if any) + invalidates cache. Fails (`409 agent_definition_undo_conflict`) if row state moved on or a newer draft occupies the draft slot. |
| `POST /:agentId/publish` (`publish`) | `published_only` or `archived_only` | None | `409 agent_definition_no_draft` | N/A |
| `POST /:agentId/archive` (`archive`, `{ includeDraft?: boolean }`, default `false`) | `published_only` | Archives `published` row (optimistic lock on published `updated_at`) | `200` | Restores `published` row if published slot is free (else `409`) + invalidates cache. |
| `POST /:agentId/archive` (`archive`) | `published_plus_draft` | Single tx: archives `published` row; if `includeDraft: true`, also archives `draft` row (optimistic lock on published `updated_at`) | `200` | Restores archived `published` (and `draft` if `includeDraft: true`) if their partial-unique slots are still free (else `409`) + invalidates cache. |
| `POST /:agentId/archive` (`archive`) | `draft_only` | None (use `DELETE` to discard a draft) | `409 agent_definition_no_published_version` | N/A |
| `POST /:agentId/archive` (`archive`) | `archived_only` | None | `409 agent_definition_already_archived` | N/A |
| `DELETE /:agentId` (`delete`) | `draft_only` or `published_plus_draft` | Soft-deletes **only** the active `draft` row (required optimistic lock on draft's `updated_at`, leaving `published` intact if present) | `200` | Clears `deleted_at` on that draft row only if the partial-unique `draft` slot is still free and row was not modified (else `409 agent_definition_undo_conflict`) + invalidates cache. |
| `DELETE /:agentId` (`delete`) | `published_only` | None (archive published first) | `409 agent_definition_published_cannot_delete` | N/A |
| `DELETE /:agentId` (`delete`) | `archived_only` | Soft-deletes all non-deleted `archived` rows for that `agent_id` in one tx (required optimistic lock on latest archived row's `updated_at`) | `200` | Clears `deleted_at` on those archived row IDs (no unique-slot conflict) + invalidates cache. |

**Command log, undo & redo implementation rules:**
- Every command's `buildLog()` loads `snapshotAfter` via a **forked `EntityManager`** (`em.fork()`) or explicit `refresh: true` (cloning scalar owner IDs and arrays before refresh) so MikroORM's identity map never returns a stale `snapshotBefore` (per `.ai/lessons/avoid-identity-map-stale-snapshots-in-command-logs.md`).
- Every command's `undo()` parses payloads via `extractUndoPayload()` (`@open-mercato/shared/lib/commands/undo`) with `dateFields: ['publishedAt', 'createdAt', 'updatedAt', 'deletedAt']`.
- **Undo stale-state guard (`409 agent_definition_undo_conflict`):** Every command's `undo()` verifies inside a single transaction that every affected row's current `lifecycle`, `deleted_at`, and `updated_at` still match its recorded `snapshotAfter` (e.g. refusing undo of an earlier `create` or `update` if the draft was subsequently edited, published, archived, or deleted) and that restoring rows will not collide with `agent_definitions_one_published_uq` / `agent_definitions_one_draft_uq`.
- **Redo contract (`CommandHandler.redo`, executed via `POST /api/audit_logs/audit-logs/actions/redo` → `commandBus.execute(..., { redoLogEntry })`):** Every command implements `handler.redo` (rather than falling back to `execute` and minting duplicate rows/versions):
  - `create` / `update (wasAutoCreated)`: clears `deleted_at` on the originally created `createdDraftId` row only if the partial-unique `draft` slot is free (and for `create`, no active rows exist for `agent_id`), else `409 agent_definition_redo_conflict`.
  - `update` (in-place): restores `snapshotAfter` fields onto the same draft row only if `lifecycle === 'draft'` and `updated_at` matches the undone state (else `409`).
  - `publish` / `archive` / `delete`: replays the exact row-ID transitions in a single tx (archive-before-promote for `publish`) only if the recorded rows are still in their expected pre-command states (else `409`).
  - `create`, `update`, and `publish` `redo()` re-run compiler & caller anti-escalation checks before committing, and every `redo()` invalidates org cache post-commit.
- **Events (`events.ts`, singular `agent_definition`):** `agent_orchestrator.agent_definition.{created,updated,deleted}` (`crud`) and `agent_orchestrator.agent_definition.{published,archived}` (`lifecycle`, `clientBroadcast: true`).

---

## Data Models

### Entity: `AgentDefinition` (`agent_definitions`)

Location: `packages/enterprise/src/modules/agent_orchestrator/data/entities.ts`.
Migration policy: Pre-GA stacked MikroORM migration (`yarn db:generate` + updated `migrations/.snapshot-open-mercato.json`).

| Column | Type | Nullable | Notes |
|---|---|---|---|
| `id` | `uuid` PK | No | Row primary key |
| `tenant_id` | `uuid` | No | Mandatory tenant scope |
| `organization_id` | `uuid` | No | Mandatory org scope |
| `agent_id` | `varchar(120)` | No | Canonical id `custom.<slug>` |
| `slug` | `varchar(64)` | No | Lowercase kebab/snake slug (`^[a-z][a-z0-9_-]{1,62}$`) |
| `version` | `integer` | No | Monotonic per `(tenant_id, organization_id, agent_id)`, starts at `1` |
| `lifecycle` | `varchar(20)` | No | `'draft' \| 'published' \| 'archived'` (default `'draft'`) |
| `definition_hash` | `varchar(80)` | No | `sha256:...` content hash stamped onto `AgentRun.definition_hash` |
| `label` | `varchar(160)` | No | Human display name |
| `description` | `text` | No | Short description shown in registry & workflow picker |
| `agent_type` | `varchar(32)` | No | `'researcher' \| 'decision_maker' \| 'action'` |
| `result_kind` | `varchar(20)` | No | `'research' \| 'proposal'` (`artifact` forbidden) |
| `instructions` | `text` | No | System prompt (max 32,768 chars; **encrypted** via `encryption.ts`) |
| `tools` | `jsonb` | No | `string[]` — validated read-only `defineAiTool` ids (max 50) |
| `skills` | `jsonb` | No | `string[]` — validated `defineSkill` ids (max 20) |
| `allowed_actions` | `jsonb` | Yes | `string[] \| null` — optional action-type narrowing for `proposal` agents (max 50; `null` for `research`) |
| `facts` | `jsonb` | Yes | `AgentFact[]` validated by `agentFactSchema` (max 30 items) |
| `outcome_schema` | `jsonb` | No | JSON Schema node validated by `outcomeSchema.ts` (+ proposal envelope when `proposal`; max 64 KB serialized, depth ≤ 8) |
| `default_provider` | `varchar(64)` | Yes | Optional provider id |
| `default_model` | `varchar(160)` | Yes | Optional model id |
| `model_settings` | `jsonb` | Yes | `AiAgentCallSettings` |
| `max_steps` | `integer` | Yes | Bounded `1..25` |
| `sample_input` | `jsonb` | Yes | Example Playground payload (max 32 KB serialized; **encrypted** via `encryption.ts`) |
| `required_features` | `jsonb` | No | `string[]`, default `['agent_orchestrator.agents.run']` |
| `created_by_user_id` | `uuid` | Yes | Plain UUID FK column |
| `published_by_user_id` | `uuid` | Yes | Plain UUID FK column |
| `published_at` | `timestamptz` | Yes | Set on transition to `published` |
| `created_at` | `timestamptz` | No | Default `now()` |
| `updated_at` | `timestamptz` | No | **Optimistic locking** column (`x-om-ext-optimistic-lock-expected-updated-at`) |
| `deleted_at` | `timestamptz` | Yes | Soft delete |

**Indexes & Constraints:**
1. `@Unique` on `(tenant_id, organization_id, agent_id, version)` — enforces unique version numbers per agent; new drafts always allocate `COALESCE(MAX(version), 0) + 1` including soft-deleted rows.
2. Partial unique index `agent_definitions_one_published_uq` on `(tenant_id, organization_id, agent_id) WHERE lifecycle = 'published' AND deleted_at IS NULL`.
3. Partial unique index `agent_definitions_one_draft_uq` on `(tenant_id, organization_id, agent_id) WHERE lifecycle = 'draft' AND deleted_at IS NULL` (concurrent first-`PUT` Postgres `23505` mapped to `409 agent_definition_draft_conflict`).
4. Composite index `agent_definitions_org_lifecycle_idx` on `(tenant_id, organization_id, lifecycle, updated_at DESC) WHERE deleted_at IS NULL` (covers org registry lists; expected cardinality < 500 rows/org).

**Encryption (`encryption.ts`):**
Add `{ entityId: 'agent_orchestrator:agent_definition', fields: [{ field: 'instructions' }, { field: 'sample_input' }] }` to `defaultEncryptionMaps` (verified by `__tests__/encryption-map-entity-ids.test.ts`; `EncryptionSubscriber` already supports `jsonb` columns). All reads MUST use `findWithDecryption` / `findOneWithDecryption` (5-arg signature).

**Privacy & Data Exit (`privacy.ts`, `data-exit.ts`):**
- **`privacy.ts` (`dataClasses`):** Add `id: 'agent_orchestrator.agent_definitions'` with `subjectKinds: ['auth:user']`, `identifierKinds: ['user_id']`, `tables: ['agent_definitions']`, `handler: 'agentDefinitionsPrivacyHandler'` (registered in `di.ts`), `eraseMode: 'anonymize'`, `erasePhase: 'dependant'`, `eraseOrder: 55`, `supportedEraseModes: ['anonymize']`, `capabilities: ['export', 'erase']`, and `retentionPolicy: { mode: 'controller_managed', reason: 'Organization-owned agent definitions retained until archived/deleted by tenant admins; user attribution is anonymized on user erasure.' }`. Its DI `PrivacyHandler` (`countSubject`, `exportSubject`, `eraseSubject`) matches rows where `created_by_user_id = userId OR published_by_user_id = userId`, respects `opts.dryRun`, reads with `findWithDecryption`, and on `eraseSubject` nulls `created_by_user_id` / `published_by_user_id` while leaving org-owned definitions intact. (The authoring UI warns authors to use synthetic fixture data—never live customer PII—in `sample_input`, which is encrypted at rest and erased on tenant purge.)
- **`data-exit.ts` (`gdprReturn.entities`):** Register `'agent_orchestrator:agent_definition'` with explicit narrow scalar `allowFields: ['id', 'organization_id', 'agent_id', 'slug', 'version', 'lifecycle', 'definition_hash', 'label', 'description', 'agent_type', 'result_kind', 'tools', 'skills', 'allowed_actions', 'facts', 'outcome_schema', 'default_provider', 'default_model', 'model_settings', 'max_steps', 'required_features', 'created_by_user_id', 'published_by_user_id', 'published_at', 'created_at', 'updated_at', 'deleted_at']`, explicitly omitting `instructions` and `sample_input` (matching `data-exit.ts`'s policy of omitting opaque prompts/free-form inputs so they surface in `manifest.omittedColumns`).

**Draft Dry-Run Isolation (`AgentRun.source` & `AgentProposal.source`):**
- Extend existing `AgentRunSource` and `AgentProposalSource` (`data/entities.ts:30, 1360`, `data/validators.ts:284`, `commands/runs.ts:49`, `commands/proposals.ts:23`, `lib/runtime/persistence.ts`, `lib/runtime/runContext.ts`, `lib/runtime/activeAgent.ts`) from `'runtime' | 'eval'` to `'runtime' | 'eval' | 'draft'` (no DB column migration needed; `source` is already `varchar`).
- When `agentRuntime.run` executes with `lifecycle === 'draft'`, it stamps `source: 'draft'` on the created `AgentRun` and `AgentProposal`. Because Caseload (`api/proposals/route.ts:75`) and Work Inbox (`lib/workInbox/agentDispositionSource.ts:143`) already filter `source = 'runtime'` (specifically closed-by-default for future sources), draft dry-run proposals never enter the operator queue. Harden `commands/dispose.ts:471` from `proposal.source === 'eval'` to `proposal.source !== 'runtime'` (`422`) so draft proposals cannot be disposed even via direct API calls from the trace inspector.

**Monetary fields:** N/A (run costs continue using `AgentRun`'s existing `MoneyColumns`).

---

## API Contracts

All routes live under `packages/enterprise/src/modules/agent_orchestrator/api/`, export `metadata` (per-method `requireAuth` + `requireFeatures`) and `openApi`, and run mutation guards (`runRouteMutationGuards`) on write endpoints. `/api/agent_orchestrator/agent-definitions/**` uses custom route handlers rather than `makeCrudRoute` because each logical `agent_id` groups multiple versioned lifecycle rows (`published`, `draft`, `archived`) with custom compiler, anti-escalation, and state-transition semantics rather than flat row CRUD or query-index registration (allowed by `packages/core/AGENTS.md` when `openApi` and `runRouteMutationGuards` are wired).

### Optimistic Locking & Error Envelope
- **Optimistic lock header:** `x-om-ext-optimistic-lock-expected-updated-at` (`OPTIMISTIC_LOCK_HEADER_NAME` in `packages/shared/src/lib/crud/optimistic-lock-headers.ts:15`), built on the client via `buildOptimisticLockHeader(record.updatedAt)` inside `withScopedApiRequestHeaders(...)` (or automatic via `<CrudForm>` `initialValues.updatedAt`). Required on `PUT`, `publish`, `archive`, and `DELETE`.
- **409 conflict body:** `{ error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt: string, expectedUpdatedAt: string }`.
- **422 validation error body:** `{ error: string, code: string, fieldErrors?: Record<string, string[]> }` (mapped directly by `<CrudForm>` / `createCrudFormError`).
- **Named error codes:** `agent_definition_slug_exists` (409), `agent_definition_draft_conflict` (409), `agent_definition_no_draft` (409), `agent_definition_no_published_version` (409), `agent_definition_already_archived` (409), `agent_definition_published_cannot_delete` (409), `agent_definition_undo_conflict` (409), `agent_definition_redo_conflict` (409), `agent_run_draft_cannot_rerun` (409), `agent_definition_draft_not_allowed` (403), `agent_definition_mutation_tool_forbidden` (422), `agent_definition_unknown_tool` (422), `agent_definition_unknown_skill` (422), `agent_definition_unknown_action` (422), `agent_definition_invalid_outcome_schema` (422), `agent_definition_invalid_proposal_envelope` (422), `agent_definition_tool_acl_escalation` (403), `provider_not_allowlisted` (400), `model_not_allowlisted` (400), `agent_definition_stale_reference` (503), `agent_definition_vocabulary_unavailable` (503).

### Endpoints

| Route | Method | Feature | Request / Response Contract |
|---|---|---|---|
| `/api/agent_orchestrator/agent-definitions` | `GET` | `agents.author` | Query: `page` (default 1), `pageSize` (≤ 100), `lifecycle?` (`draft\|published\|archived`), `search?`. Returns `{ items: AgentDefinitionSummary[], total, page, pageSize }` where summary contains `{ agentId, slug, label, description, agentType, resultKind, publishedVersion: number \| null, draftVersion: number \| null, status: 'draft' \| 'published' \| 'published_with_draft' \| 'archived', updatedAt }`. Gated on `agents.author` so unpublished drafts are never exposed to `agents.view`-only users. |
| `/api/agent_orchestrator/agent-definitions` | `POST` | `agents.author` | Body: `AgentDefinitionInput` (`slug`, `label`, `description`, `agentType`, `resultKind`, `instructions`, `tools`, `skills`, `allowedActions?`, `facts?`, `outcomeSchema`, `defaultProvider?`, `defaultModel?`, `modelSettings?`, `maxSteps?`, `sampleInput?`, `requiredFeatures?`). Returns `201 { item: AgentDefinitionRecord }`. |
| `/api/agent_orchestrator/agent-definitions/:agentId` | `GET` | `agents.author` | Returns `200 { agentId, published: AgentDefinitionRecord \| null, draft: AgentDefinitionRecord \| null, latestArchived: AgentDefinitionRecord \| null, versions: Array<{ version, lifecycle, definitionHash, publishedAt, updatedAt }> }` (`404` if unknown/other org; decrypted via `findWithDecryption`). |
| `/api/agent_orchestrator/agent-definitions/:agentId` | `PUT` | `agents.author` | Header: `x-om-ext-optimistic-lock-expected-updated-at`. Body: `AgentDefinitionUpdateInput` (same fields minus `slug`). Updates draft or auto-creates Draft `vN+1` from published/archived (`200 { item: AgentDefinitionRecord, autoCreated: boolean }`). |
| `/api/agent_orchestrator/agent-definitions/:agentId/publish` | `POST` | `agents.author` | Header: `x-om-ext-optimistic-lock-expected-updated-at`. Body: `{}` (optional). Re-runs full compiler + anti-escalation checks; returns `200 { item: AgentDefinitionRecord, archivedVersion: number \| null }`. |
| `/api/agent_orchestrator/agent-definitions/:agentId/archive` | `POST` | `agents.author` | Header: `x-om-ext-optimistic-lock-expected-updated-at`. Body: `{ includeDraft?: boolean }` (default `false`). Returns `200 { archivedVersions: number[] }`. |
| `/api/agent_orchestrator/agent-definitions/:agentId` | `DELETE` | `agents.author` | Header: `x-om-ext-optimistic-lock-expected-updated-at` (**required**; matched against target draft or latest archived row's `updated_at`). Follows lifecycle transition table (discards draft if present; deletes archived rows if `archived_only`; `409` if `published_only`). Returns `200 { deletedIds: string[] }`. |
| `/api/agent_orchestrator/agent-definitions/catalog` | `GET` | `agents.author` | Returns `200 { tools: Array<{ id, moduleId, label, description, requiredFeatures }>, skills: Array<{ id, label, description, tools: string[] }>, allowedActions: Array<{ id, kind: 'command' \| 'activity', label, risk: 'low' \| 'medium' \| 'high' \| null }>, providers: Array<{ id, label, models: Array<{ id, label }> }> }` filtered to caller-permitted read-only tools (`loadAllModuleTools()` + `getToolRegistry()`), registered skills (`ensureSkillsLoaded()` + `listSkillEntries()`), action vocabulary (`loadActionVocabulary()` enriched with `label` from `WorkflowSafeCommandDefinition.labelKey` / `ActivityTypeEntry.i18nKey` via `resolveTranslations` with ID fallback, and `risk` via `resolveServerActionRisk(id)`), and org-effective model allowlist. |
| `/api/agent_orchestrator/agents` *(updated)* | `GET` | `agents.view` | Uses `agentRegistry.list(scope)`. Wire field `source` extends to `'code' \| 'file' \| 'ui'`; optional `version?: number` and `stale?: boolean` added for `source === 'ui'`. **Sensitive-field redaction:** for `source === 'ui'`, omits `sampleInput` (zero decryption on list; non-authors never receive encrypted `sample_input`, and Playground gracefully hides "Insert sample" when `undefined`). |
| `/api/agent_orchestrator/agents/:id` *(updated)* | `GET` | `agents.view` | Uses `agentRegistry.get(id, scope, { includeSensitive: hasAuthor })`. Wire field `source` extends to `'code' \| 'file' \| 'ui'`; adds `version?: number`, `instructionsRedacted?: boolean`, and optional `sampleInput` (for `source === 'ui'` authors). **Visibility:** for `source === 'ui'`, returns authored `instructions` and `sampleInput` ONLY if caller holds `agent_orchestrator.agents.author`; otherwise returns `instructions: ''`, `instructionsRedacted: true`, and omits `sampleInput`. |
| `/api/agent_orchestrator/agents/:id/run` *(updated)* | `POST` | `agents.run` | Extends `agentRunRequestSchema` (`AO/data/validators.ts:391-395`) and `ParsedAgentRunRequest` / `parseAgentRunRequest` (`AO/lib/runtime/agentRunHttp.ts:166-183`) with `lifecycle: z.enum(['published', 'draft']).optional()` (default `'published'`), threading `lifecycle` through `runRouteMutationGuards`'s `mutationPayload` and re-parse. When `lifecycle === 'draft'`, requires `agent_orchestrator.agents.author` in addition to `agents.run`, resolves via `agentRegistry.getDraft(id, scope)`, and stamps `source: 'draft'` on `AgentRun`/`AgentProposal` (blocking Caseload/Work Inbox & disposition). Maps `AgentDefinitionStaleError` → `503 agent_definition_stale_reference` in `agentRunErrorResponse`. Always enforces resolved agent's `requiredFeatures` via `enforceAgentInvocable`. |
| `/api/agent_orchestrator/agent-api/agents/:id/run` *(updated)* | `POST` | Agent token | Shares `parseAgentRunRequest`: explicitly rejects `lifecycle === 'draft'` with `403 agent_definition_draft_not_allowed` (agent tokens run published agents only); inherits `AgentDefinitionStaleError` → `503` from `agentRunErrorResponse`. |
| `/api/agent_orchestrator/runs/:id/rerun` *(updated)* | `POST` | `agents.run` | Rejects rerunning draft dry-runs (`sourceRun.source === 'draft'`) with `409 agent_run_draft_cannot_rerun`; adds explicit `AgentDefinitionStaleError` → `503 agent_definition_stale_reference` handling alongside its existing catch block. |

### Request-Path Cost Budget (`.ai/lessons/request-path-work-runs-per-call.md`)
- **Auth & Container:**
  - **All new `/api/agent_orchestrator/agent-definitions/**` routes** read `const auth = ctx.auth ?? null` from the API dispatcher's `HandlerContext` (matching `api/cost-stats/route.ts:17-18` and `api/pricing/models/route.ts:29-30`) — **never** calling `getAuthFromRequest(req)` a second time.
  - **Touched existing routes** (`api/agents/route.ts`, `api/agents/[id]/route.ts`, `api/agents/[id]/run/route.ts`, `api/agents/[id]/settings/route.ts`, `api/runs/[id]/rerun/route.ts`) migrate to `ctx.auth ?? null` when modified in Phase 0 / Phase 2 (updating their route unit tests to pass `{ auth }`); `api/agents/route.ts` also deduplicates its current double `createRequestContainer()` and double `resolveOrganizationScopeForRequest()` calls. Untouched existing routes remain out of scope for this spec.
  - Every route calls `createRequestContainer()` at most once per request, passing the container/services down to `agentRegistry`, compiler, and command bus (never inside `lib/` helpers or loops).
- **Statement budget per route:**
  - `GET /agent-definitions`: 1–2 batched SQL statements (non-sensitive column projection excluding `instructions`/`sample_input` + count; zero decryption).
  - `GET /agent-definitions/:agentId`: 1 batched SQL statement (`findWithDecryption` for all non-deleted rows of `agent_id`, grouped in memory into `published`/`draft`/`latestArchived`/`versions`).
  - `GET /agent-definitions/catalog`: 1 DB read (`AiTenantModelAllowlistRepository.getSnapshot`) + in-memory registries (`loadAllModuleTools()` + `getToolRegistry()`, `ensureSkillsLoaded()` + `listSkillEntries()`, `loadActionVocabulary()`).
  - `POST` / `PUT` / `publish` / `archive` / `DELETE`: 1 DB transaction (read + write + command log) + 1 forked-EM `snapshotAfter` read + post-commit cache invalidation.
  - `GET /agents`: `agentRegistry.list(scope)` adds **0 DB reads on cache hit** (1 non-sensitive projected `agent_definitions` query on cache miss, zero decryption), alongside the route's existing reads: 1 org-scope resolution + 1 `agent_settings` query + 1 RBAC ACL load (when `needsAcl`) + 1 `agent_principals` query (for `agents.manage` callers only).
  - `GET /agents/:id`: non-author `agents.view` callers use cached `CachedAgentDefinitionMeta` (**0 `agent_definitions` DB reads on hit**, 1 projected read on miss); `agents.author` callers perform **1 indexed `findOneWithDecryption` read** on `agent_definitions` (never cached), alongside the route's existing `agent_settings` / ACL / `agent_principals` reads.
  - `POST /agents/:id/run`: for `custom.*` agents, **1 indexed `findOneWithDecryption` read** on `agent_definitions` (published or draft; 0 for static agents), plus the route's existing org-scope, mutation-guard, runtime persistence (`AgentRun` / `AgentProposal` / `AgentGuardrailCheck`), and `agentRunSuccessResponse` reads.

---

## Migration & Compatibility

Per `BACKWARD_COMPATIBILITY.md`:
- **`packages/enterprise/src/modules/agent_orchestrator/` (Pre-GA):** Exempt from Deprecation Protocol steps 1–3 and 5, but **Step 4 applies to every PR touching a contract surface**. Ship two additive `upgrade-notes/unreleased/` fragments (one per PR that changes AO contracts):
  - **Phase 0 PR (`upgrade-notes/unreleased/{YYYY-MM-DD}-ao-agent-registry-and-custom-prefix.md`):**
    1. Reserved `custom.` agent ID prefix enforced by `defineAgent` / `registerFileAgent` / `parseAgentMarkdown`.
    2. Introduction of DI `agentRegistry` (`getAgentEntry`/`listAgentEntries` remain exported on `index.ts` for static-only inspection).
  - **Phase 2 PR (`upgrade-notes/unreleased/{YYYY-MM-DD}-ao-ui-defined-agents.md`, or extend the fragment if shipped in one PR):**
    1. New `source: 'ui'` value on `GET /api/agent_orchestrator/agents` and `GET /api/agent_orchestrator/agents/:id` (exhaustive switch consumers must handle `'ui'`; `sampleInput` omitted on `GET /agents` for `source === 'ui'`).
    2. New `source: 'draft'` value on `AgentRunSource` / `AgentProposalSource` (draft dry-runs excluded from Caseload and blocked from disposition/rerun).
    3. New `agent_orchestrator.agents.author` ACL feature (`yarn mercato auth sync-role-acls` for existing tenants; `superadmin`/`admin` hold `agent_orchestrator.*`; default-OFF for `engineer`/`operator`/`employee`).
- **OSS `@open-mercato/ai-assistant` (GA — strict additive BC):**
  - `agentDefinition?: AiAgentDefinition` on `RunAiAgentObjectInput`, `ResolveAiAgentToolsInput`, and `AgentPolicyCheckInput` is strictly optional; all existing callers behave identically.
  - `AiAgentRunDispatcher` (`owns`, `isAvailable`, `runObject`) is untouched.
- **OSS `@open-mercato/core` (`workflows`, GA — strict additive BC):**
  - `AgentWorkflowBridge.listAgentOutcomeContracts(scope?)` and `listAgentAccessRequirements(scope?)` add an optional trailing argument; existing 0-arg callers continue receiving static-only agents.
  - `ensureWorkflowAgentOutcomeContracts`, `resolveServerOutputContract`, `bindAgentOutcomeSchemaResolver`, `computeDefinitionContextLedger(definition)`, and `collectAgentInvokeGrantWarnings(container, params)` retain their existing signatures and behavior when `scope` is omitted.
- **Database Migration:** Stacked MikroORM migration in `packages/enterprise/src/modules/agent_orchestrator/migrations/` adding `agent_definitions` table + 4 indexes + updated `migrations/.snapshot-open-mercato.json`. Fully additive and reversible (no destructive alterations to existing tables).

---

## UI/UX

### Screens & Surfaces
- **Agents list (`/backend/agents`, existing `"use client"` page `backend/agents/page.tsx`):**
  - For callers holding `agent_orchestrator.agents.author`, replace the `previewUi`-gated disabled `New agent` button (`L443-460`) with an active `New agent` button linking to `/backend/agents/new` (visible regardless of `previewUi`; `Duplicate`/`Disable` toast actions stay preview-gated).
  - Add a `Source` badge distinguishing `Code`, `File`, and `UI · Published vN` (plus `Draft vN+1` chip when caller holds `agents.author` and a draft exists; link row action `Edit` → `/backend/agents/[id]/edit`).
- **Agent detail (`/backend/agents/[id]`, existing `"use client"` page `backend/agents/[id]/page.tsx`):**
  - For `source === 'ui'`, render tabs `overview`, `activity`, `evaluation`, `configuration` (+ injected tabs; no `files` or `tokens` tab).
  - In `AgentHeaderCard`: display `UI · Published vN` badge (and `Draft vN+1` indicator for `agents.author`), plus `Edit` (`/backend/agents/[id]/edit`), `Publish draft` (when draft exists), and `Archive` actions gated on `agent_orchestrator.agents.author` (`useGuardedMutation` + `useConfirmDialog`).
  - When `instructionsRedacted === true`, show a concise notice ("Instructions are visible only to users with agent authoring permission") in the Configuration tab instead of an empty code block.
- **Authoring pages (`/backend/agents/new` and `/backend/agents/[id]/edit`):**
  - **States:**
    - *Loading:* Server root renders `<LoadingMessage>` boundary while catalog / definition loads.
    - *Permission denied:* Server root checks `agent_orchestrator.agents.author` (matching `page.meta.ts` `requireFeatures: ['agent_orchestrator.agents.author']`) and renders `<ErrorMessage>` (`403`) if unauthorized.
    - *Not found:* `/backend/agents/[id]/edit` renders `<ErrorMessage>` (`404`) if `id` is unknown, belongs to another org, or is not `custom.*`.
    - *Empty states:* Dedicated `<EmptyState>` in Read-Only Tools (0 permitted tools — explains agent can run on input data alone), Skills (0 skills — never blocks save/publish), and Facts (optional).
  - **Form structure (`<CrudForm>`, `<SectionHeader>`, `<CollapsibleSection>`, `<FormField>`):**
    1. *Identity & Behavior:* `label`, `slug` (immutable after create), `description`, `agentType`, `resultKind` (`research | proposal`), `instructions`.
    2. *Read-Only Tools:* **`Selected tools (N / 50)`** box distinguishing manually selected tools vs tools inherited from selected skills + **`+ Browse & select tools`** opening a full-height Slide-over Drawer with search and `moduleId` filter (no nested scrolling).
    3. *Skills (`defineSkill`):* **`Selected skills (N / 20)`** chips + searchable list showing each skill's description and contributed read-only tools.
    4. *Allowed Actions (visible when `resultKind === 'proposal'`):* Multiselect from `/catalog` (`allowedActions`, max 50) showing each action's kind (`command`/`activity`) and risk tier. Shows a non-blocking warning `<Alert>` if left unrestricted (full workflow-safe catalogue).
    5. *OUTCOME Contract (Hybrid Editor — `OutcomeSchemaEditor`):*
       - **`research` mode:** Default **Visual Field Builder** tab (1–2 nesting levels, add/remove fields, `type`, `required`, `nullable` serialized as sibling `"nullable": true` per `outcomeSchema.ts`, `enum`, `min`/`max`, `items`) synchronized bidirectionally with the **JSON Schema** tab.
       - **`proposal` mode:** Visual tab **generates and locks the fixed `{ options[], rationale? }` envelope** (`options[].{actions[], confidence?, rationale?, label?, id?}` + `actions[].{type, payload, risk?}` with `type` bound to `const`/`enum` of `allowedActions` when narrowed) and lets the author visually define the **typed `payload` fields** (1–2 nesting levels). The **JSON Schema** tab displays the complete generated envelope with live validation against both `outcomeSchema.ts` and the proposal envelope validator (`<Alert variant="destructive">` on violations). If an advanced user edits the JSON Schema beyond what the visual payload builder represents, the Visual tab shows an explanatory notice (JSON-only mode) without silent data loss.
    6. *Caseload Facts (`FACTS`, optional, visible when `resultKind === 'proposal'`):* Row editor `{ label, source, path, format }` feeding `ProposalFacts.tsx`.
    7. *Model & Sample Input:* `defaultProvider`, `defaultModel` (filtered to `/catalog` effective allowlist), `modelSettings`, `maxSteps` (`1..25`), `sampleInput` JSON (helper notice: use synthetic fixture data, never live customer PII; visible only to `agents.author`).
  - **Actions, Dialog Shortcuts & Error visibility:** `Save Draft` (optimistic-locked via `initialValues.updatedAt` + `surfaceRecordConflict`), `Test Draft in Playground` (`/backend/playground?agent=custom.<slug>&lifecycle=draft`), `Publish vN`, `Archive`, and `Discard Draft` (`DELETE`, sending required optimistic lock header via `buildOptimisticLockHeader`). `ToolPickerDrawer` and all confirmation dialogs (`Publish`, `Archive`, `Discard Draft`) MUST support `Cmd/Ctrl+Enter` for the primary action and `Escape` to cancel/close, communicating shortcuts with `<Kbd>` from `@open-mercato/ui` (never raw `<span>`/`<code>`). Every failed save/publish/conflict (`409`, `403`, `422`, `400`, or client validation) surfaces **both** a viewport-fixed `flash(msg, 'error')` toast **and** an inline `<Alert>` / field-level error (`createCrudFormError`) with `scrollIntoView({ behavior: 'smooth', block: 'center' })` + focus on the first error banner/field.
- **Playground draft dry-run (`/backend/playground`, existing `"use client"` page `backend/playground/page.tsx`):**
  - When URL carries `?agent=custom.<slug>&lifecycle=draft`, Playground fetches `GET /api/agent_orchestrator/agent-definitions/:agentId`, injects the active `draft` (badged `Draft vN` with a notice that draft dry-run proposals are non-disposable and excluded from Caseload) into the selector, pre-populates the input editor from `draft.sampleInput` when present, and submits `{ input, callSettings, lifecycle: 'draft' }` to `POST /api/agent_orchestrator/agents/:id/run`.
  - For published UI agents (`source === 'ui'`), `GET /agents` omits `sampleInput` (encrypted/author-only); non-author `agents.run` users enter JSON directly (Playground already defaults to `'{\n  \n}'` and hides "Insert sample" when `sampleInput === undefined`), while `agents.author` users receive `sampleInput` via `GET /agents/:id` or `/agent-definitions/:agentId`.
  - **Explicit not-found / forbidden handling:** Whenever `?agent=` is explicitly present in the URL (draft or published) and cannot be resolved, is unauthorized (`403`), or is not invocable, Playground MUST NOT silently fall back to `firstInvocable` (`page.tsx:295-303`); instead render an inline `<Alert variant="destructive">` with actions to return to `/backend/agents` or pick another agent.
- **Icons, tokens & i18n:** `lucide-react` (`size-4`, `aria-label` on icon-only buttons), semantic design-system tokens only, Tailwind text scale, all strings via `useT()` / `resolveTranslations()` across all 5 locales (`de.json`, `en.json`, `es.json`, `ko.json`, `pl.json`) under prefixes `agent_orchestrator.authoring.*`, `agent_orchestrator.agents.source.*`, `agent_orchestrator.agentDetail.uiActions.*`, `agent_orchestrator.playground.draft.*`, and `agent_orchestrator.errors.agentDefinition.*`.

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map

| Route / surface | Page root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/backend/agents` | `backend/agents/page.tsx` *(existing `"use client"`)* | Existing list client + `NewAgentButton` / `SourceBadge` | `/api/agent_orchestrator/agents` (+ draft status via `agents.author`) | Existing client page; do not convert unnecessarily, keep diff minimal. |
| `/backend/agents/[id]` | `backend/agents/[id]/page.tsx` *(existing `"use client"`)* | Existing detail tabs + `AgentHeaderCard` UI actions | `/api/agent_orchestrator/agents/:id` | Adds `Edit`/`Publish`/`Archive` actions for `source === 'ui'`. |
| `/backend/agents/new` | `backend/agents/new/page.tsx` *(new **server root**)* | `AgentDefinitionEditorClient`, `OutcomeSchemaEditor`, `FactsEditor` | `/api/agent_orchestrator/agent-definitions/catalog` + `POST /agent-definitions` | Server root resolves translations & ACL gate. |
| `/backend/agents/[id]/edit` | `backend/agents/[id]/edit/page.tsx` *(new **server root**)* | `AgentDefinitionEditorClient`, `OutcomeSchemaEditor`, `FactsEditor` | `GET/PUT/POST/DELETE /api/agent_orchestrator/agent-definitions/:agentId` | Server root validates params, ACL gate & `<LoadingMessage>` boundary. |
| `/backend/playground` | `backend/playground/page.tsx` *(existing `"use client"`)* | Existing playground client | `/api/agent_orchestrator/agents` + `GET /agent-definitions/:agentId` (when `lifecycle=draft`) | Removes silent fallback when `?agent=` fails. |

#### 2. `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `components/authoring/AgentDefinitionEditorClient.tsx` | Stateful `<CrudForm>`, optimistic-lock submit (`buildOptimisticLockHeader` / `surfaceRecordConflict`), `useGuardedMutation`, `useConfirmDialog`. | `new/page.tsx`, `[id]/edit/page.tsx` | No (`@open-mercato/ui` primitives only) | Low — no `window` reads during render. | Server Actions (breaks `apiCall` + mutation-guard contract). |
| `components/authoring/OutcomeSchemaEditor.tsx` + `VisualFieldBuilder.tsx` | Interactive field-tree / proposal-payload state, Visual ↔ JSON Schema sync, live `outcomeSchema` + proposal-envelope validation. | `AgentDefinitionEditorClient.tsx` | No (plain `<textarea>` + pure TS validators; zero Monaco/CodeMirror) | Low — deterministic initial state from props. | Monaco Editor (violates heavy-dep budget). |
| `components/authoring/FactsEditor.tsx` | Dynamic add/remove/reorder rows for `AgentFact` declarations. | `AgentDefinitionEditorClient.tsx` | No | Low — pure controlled array state. | Raw JSON textarea. |

#### 3. Client Blob Guardrail & Budgets
- **New unallowlisted `"use client"` page roots:** `0` (`new/page.tsx` and `[id]/edit/page.tsx` are server roots).
- **New client files over 300 LOC:** `0` (split across `AgentDefinitionEditorClient`, `OutcomeSchemaEditor`, `VisualFieldBuilder`, `ToolPickerDrawer`, `FactsEditor`, plus extracted helpers `NewAgentButton`/`SourceBadge`, `UiAgentHeaderActions`, and `PlaygroundDraftBanner` — < 250 LOC each).
- **Touched existing `"use client"` pages already > 300 LOC (minimal-diff boundary):** 3 legacy pages are modified without growing them into larger blobs (new UI logic lives in dedicated < 150 LOC subcomponents; keep per-page diff strictly minimal):
  - `backend/agents/page.tsx` (592 LOC) — swap disabled `New agent` button + render `SourceBadge` / `Edit` link.
  - `backend/agents/[id]/page.tsx` (422 LOC) — hide `files`/`tokens` tabs for `source === 'ui'`, mount `UiAgentHeaderActions`, show redacted-instructions notice.
  - `backend/playground/page.tsx` (779 LOC) — mount `PlaygroundDraftBanner`, load draft on `?lifecycle=draft`, replace silent `firstInvocable` fallback on explicit `?agent=` error.
- **Heavy browser libraries:** `0` (no Monaco/CodeMirror).
- **Provider/bootstrap scope:** None added (route-only, reuses existing app shell + DI container).
- **Hydration & bundle evidence:** Hydration smoke tests for `/backend/agents`, `/backend/agents/new`, `/backend/agents/[id]/edit`, `/backend/playground` + `yarn check:client-boundaries` + `yarn workspace @open-mercato/enterprise build`.

---

## Implementation Plan

### Phase 0 — Scoped Async `agentRegistry` DI Refactor *(standalone PR 1; independent of OpenCode PR #14312)*
- **Depends on:** None.
- **Step 0.1:** Add `AgentRegistryService` (`lib/sdk/agentRegistry.ts`) wrapping static entries with `get(id, scope, options?)`, `getDraft`, `list`, `invalidate`, registered in `di.ts`; add `custom.` reserved-prefix guard in `defineAgent`, `registerFileAgent`, and `parseAgentMarkdown`; extend `AgentRegistryEntry.definitionSource` and `resolveAgentDefinitionSource` to `'code' | 'file' | 'ui'`.
- **Step 0.2:** Migrate all 12 scoped call-site files (16 calls) from the Phase 0 Call-Site Disposition Table to DI `agentRegistry` (migrating touched `api/agents/**` handlers to `ctx.auth ?? null` and deduplicating `api/agents/route.ts`'s double container/org-scope calls), leaving the 7 explicitly static-only files (9 calls) unchanged and documenting `index.ts` exports. Ship `upgrade-notes/unreleased/{YYYY-MM-DD}-ao-agent-registry-and-custom-prefix.md`.
- **Step 0.3 (Exit gate):** Scoped Jest suite (`packages/enterprise/src/modules/agent_orchestrator`), unit tests for `custom.` prefix rejection, and `@open-mercato/enterprise` typecheck pass with zero behavior change.

### Phase 1 — Data Model, Compiler, Encryption & OSS Execution/Workflow Seams
- **Depends on:** Phase 0 (recommended after #14312 lands to avoid merge churn, though `NativeAgentRunner` already exists).
- **Step 1.1:** Add `AgentDefinition` (`agent_definitions`, including `allowed_actions`) to `data/entities.ts` with 4 indexes; extend `AgentRunSource` / `AgentProposalSource` to `'runtime' | 'eval' | 'draft'` (and harden `commands/dispose.ts:471` to `proposal.source !== 'runtime'`); generate stacked migration + update `migrations/.snapshot-open-mercato.json`; update `encryption.ts`, `privacy.ts` (`agent_orchestrator.agent_definitions` + `agentDefinitionsPrivacyHandler` in `di.ts`), and `data-exit.ts` (`gdprReturn.entities['agent_orchestrator:agent_definition']`).
- **Step 1.2:** Add shared `agentFactSchema` (`data/validators.ts`), extract pure `compileAgentDefinition` (`lib/sdk/compileAgentDefinition.ts`) with strict proposal-envelope + `allowedActions` `const`/`enum` validation, authored vs `effectiveInstructions`/`effectiveTools` skill merging, `attachStrictModelSchema`, `AgentDefinitionStaleError` (`503`), live-path `allowedActions` enforcement in `shapeResult` / `NativeAgentRunner` (before `createProposal`), and updated `resolveAgentDefinitionHash` (`lib/trace/definitionHash.ts`).
- **Step 1.3:** Connect `agentRegistry` to merge static + org-scoped published DB rows using non-sensitive `CachedAgentDefinitionMeta` in DI cache (`60s` item / `300s` list TTLs, zero plaintext `instructions`/`sample_input` in cache, per-entry stale isolation in `list()`, direct `findOneWithDecryption` when `includeSensitive: true` or `getDraft()`, post-commit invalidation via `deleteByTags`/`delete` with `reportError` on failure).
- **Step 1.4:** Implement additive per-call `agentDefinition` seam in `@open-mercato/ai-assistant` (`agent-runtime.ts`, `agent-tools.ts`, `agent-policy.ts`) and wire `NativeAgentRunner` (`nativeAgentRunner.ts:661,865`) with `effectiveInstructions`/`effectiveTools` per Architecture §2.
- **Step 1.5:** Implement scoped workflow bridge in `AO/lib/runtime/invokeAgentForWorkflow.ts` (skipping `stale: true` entries in contracts) and additive OSS updates in `packages/core/src/modules/workflows/` (`server-output-contract.ts`, `activity-types.ts`, `definition-context-schema.ts`, `agent-invoke-grant-warnings.ts`, and the 6 caller sites) per Architecture §4.
- **Step 1.6 (Exit gate):** Scoped Jest tests across `ai-assistant`, `workflows`, and `agent_orchestrator` covering encryption map IDs, `privacy-table-coverage.test.ts`, no plaintext in cache, per-entry stale isolation in `list()`, compiler + proposal envelope + open-`type` `allowedActions` 422 + live-path `allowedActions` enforcement, skill-inclusive `resolveAgentDefinitionHash`, same-slug cross-org execution isolation, draft vs published execution (`source: 'draft'` + blocked disposition), and scoped workflow contract/grant-warning cross-org isolation; package builds & typecheck green.

### Phase 2 — Commands, ACL, APIs & Playground Draft Execution
- **Depends on:** Phase 1.
- **Step 2.1:** Add `agent_orchestrator.agents.author` (`acl.ts`, keep default-OFF on narrow roles in `setup.ts`), singular `agent_definition.*` events (`events.ts`), and `lifecycle` field in `agentRunRequestSchema` + `parseAgentRunRequest` (`data/validators.ts:391`, `lib/runtime/agentRunHttp.ts:166`).
- **Step 2.2:** Implement `commands/agentDefinitions.ts` (`create`, `update`, `publish` with archive-before-promote ordering, `archive`, `delete` with required lock header) honoring the Lifecycle Transition Table, optimistic lock header, forked-EM `snapshotAfter` reads, `extractUndoPayload()` undo handlers with `409` stale-state guard, `handler.redo` implementations, and anti-escalation checks.
- **Step 2.3:** Add `/api/agent_orchestrator/agent-definitions/**` routes (`ctx.auth`, `metadata`, `openApi`, `runRouteMutationGuards`, `/catalog` using `loadAllModuleTools`/`getToolRegistry`, `ensureSkillsLoaded`/`listSkillEntries`, `resolveServerActionRisk`), update `GET /agents` (omit `sampleInput` for `source === 'ui'`, surface `stale`), `GET /agents/:id` (redact `instructions` & `sampleInput` for non-authors), `POST /agents/:id/run` (`ctx.auth`, `lifecycle: 'draft'`, `AgentDefinitionStaleError` → `503`), `POST /agent-api/agents/:id/run` (reject `draft` → `403`), and `POST /runs/:id/rerun` (`ctx.auth`, reject `source === 'draft'` → `409`, map `AgentDefinitionStaleError` → `503`). Run `yarn generate` and write `upgrade-notes/unreleased/{YYYY-MM-DD}-ao-ui-defined-agents.md`.
- **Step 2.4 (Exit gate):** `acl-coverage.test.ts`, `yarn mercato auth sync-role-acls` dry check, scoped Jest tests, and self-contained Playwright API integration test `__integration__/TC-AGENT-UIDEF-001.spec.ts` covering lifecycle transitions, undo-after-publish `409` & redo, `409` optimistic lock (including `DELETE`) & draft race, `403` tool/skill escalation, `422` mutation tool & proposal envelope & open-`type` `allowedActions`, `400` model allowlist rejection, `503` stale reference & list isolation, `403` draft on token route, `409` draft rerun, blocked Caseload disposition on draft proposals, `instructions`/`sampleInput` redaction, live publish/archive reflection in workflow endpoints, cross-org `404`, and request-path query budgets.

### Phase 3 — Authoring UI, Managed Proposal Editor & Integration Tests
- **Depends on:** Phase 2.
- **Step 3.1:** Build `OutcomeSchemaEditor`, `VisualFieldBuilder` (both `research` and managed `proposal` envelope modes), `ToolPickerDrawer` (`Cmd/Ctrl+Enter` + `Escape` + `<Kbd>`), and `FactsEditor`.
- **Step 3.2:** Build `AgentDefinitionEditorClient` (with `Cmd/Ctrl+Enter`/`Escape` confirm dialogs), server roots `backend/agents/new/page.tsx` and `backend/agents/[id]/edit/page.tsx`, extracted subcomponents (`NewAgentButton`, `SourceBadge`, `UiAgentHeaderActions`, `PlaygroundDraftBanner`), and minimal-diff wiring in `backend/agents/page.tsx`, `backend/agents/[id]/page.tsx`, and `backend/playground/page.tsx`. Add i18n keys across all 5 locales and run `yarn generate`.
- **Step 3.3 (Exit gate):** Add self-contained Playwright UI integration tests (`__integration__/TC-AGENT-UIDEF-002.spec.ts` and `__integration__/TC-AGENT-UIDEF-003.spec.ts` with API fixtures + teardown), run `yarn check:client-boundaries`, `yarn workspace @open-mercato/enterprise build`, and scoped Jest + Playwright suites.

### Acceptance Criteria & Traceability Matrix

| ID | Requirement / Acceptance Criterion | Phase | Verification (Unit / Integration Test) |
|---|---|---|---|
| AC-1 | Scoped `agentRegistry` replaces all 12 scoped call-site files (16 calls); 7 static-only files (9 calls) documented; `custom.` prefix rejected in static registration; Phase 0 upgrade note shipped. | 0 | Jest: `agentRegistry.test.ts`, `defineAgent.customPrefix.test.ts` |
| AC-2 | DB-defined `research` & `proposal` agents execute via `NativeAgentRunner` using per-call `agentDefinition` (`effectiveInstructions`/`effectiveTools`) without mutating global `agentsById`; cache never stores plaintext `instructions`/`sample_input`; same-slug (`custom.pricing`) in Org A & Org B and coexisting `draft`/`published` run with full isolation. | 1 | Jest: `agent-runtime.perCallDefinition.test.ts`, `nativeAgentRunner.uiAgent.test.ts`, `agentRegistry.cacheSecurity.test.ts` |
| AC-3 | `proposal` agents enforce `{ options[], rationale? }` envelope (`422 agent_definition_invalid_proposal_envelope`), require `const`/`enum` subset when `allowedActions` is set, enforce `allowedActions` live pre-persistence in `shapeResult`/`NativeAgentRunner`, and stamp skill-inclusive `definition_hash` onto `AgentRun.definition_hash`; stale agents isolate in `list()` and fail `503` on run. | 1 | Jest: `compileAgentDefinition.test.ts`, `definitionHash.test.ts`, `persistence.allowedActions.test.ts` |
| AC-4 | Workflow Studio context ledger, AI workflow generator, and `agent_invoke_not_covered` grant warnings include org's published `custom.*` agents, exclude other orgs' and unscoped calls, and reflect publish/archive immediately. | 1 (bridge/cache), 2 (API live publish/archive), 3 (UI) | Phase 1 Jest: `workflows/server-output-contract.scoped.test.ts`, `agent-invoke-grant-warnings.scoped.test.ts`; Phase 2 Playwright API: `TC-AGENT-UIDEF-001.spec.ts`; Phase 3 Playwright UI: `TC-AGENT-UIDEF-003.spec.ts` |
| AC-5 | Full lifecycle transitions (create, update, auto-create draft from published/archived, archive-before-promote publish, archive with `includeDraft`, delete draft vs archived vs 409 published) + command undo (including auto-created draft soft-delete, forked-EM snapshots, `409` stale-state guard) + `handler.redo` + optimistic lock `409` on `PUT`/`publish`/`archive`/`DELETE`. | 2 | Jest: `commands/agentDefinitions.test.ts`, `api/agentDefinitions.lifecycle.test.ts`; Playwright API: `TC-AGENT-UIDEF-001.spec.ts` |
| AC-6 | Security & fail-closed gates: `422` mutation tool, `403` tool/skill ACL escalation, `400` model allowlist rejection, `503` stale skill/tool reference on run/rerun, `403` draft on token route, `409` draft rerun, draft dry-run `source: 'draft'` excluded from Caseload & blocked from disposition (`422`), `instructions` & `sampleInput` encrypted at rest & redacted for non-authors, cross-org `404` on read/edit/run. | 2 | Jest: `api/agentDefinitions.security.test.ts`; Playwright API: `TC-AGENT-UIDEF-001.spec.ts` |
| AC-7 | Authoring UI: Visual Builder (`research` & managed `proposal` envelope + `allowedActions`) syncs with JSON Schema tab (rejecting `$ref`/invalid envelope); `skills` multiselect unions tools; `FACTS` rows render in `ProposalFacts.tsx` on resulting proposal; `Cmd/Ctrl+Enter`/`Escape` dialog shortcuts; dual error visibility (`flash` + inline scroll/focus); loading/403/404/empty states. | 3 | Playwright UI: `TC-AGENT-UIDEF-002.spec.ts` (includes hydration smoke, skills, FACTS rendering in Caseload) |
| AC-8 | Playground dry-run (`?agent=custom.<slug>&lifecycle=draft`) loads draft + `sampleInput` and runs with `lifecycle: 'draft'` (`source: 'draft'`, non-disposable); invalid/unauthorized `?agent=` renders error state instead of falling back to `firstInvocable`. | 3 | Playwright UI: `TC-AGENT-UIDEF-003.spec.ts` |

---

## Risks & Impact Review

### Data Integrity Failures
- **Concurrent first-`PUT` race / concurrent draft edits:** Handled by `agent_definitions_one_draft_uq` (Postgres `23505` → `409 agent_definition_draft_conflict`) and `x-om-ext-optimistic-lock-expected-updated-at` (`409 optimistic_lock_conflict` + `surfaceRecordConflict`).
- **Stale skill or tool references after deploy:** Isolated per entry in `agentRegistry.list()` (marking `stale: true` so one broken agent never takes down the org's agent list, Workflow Studio, or pricing watch) and caught fail-closed at execution/rerun (`503 agent_definition_stale_reference`) rather than running with degraded instructions/tools.
- **Late undo/redo mutating a published row:** Guarded in every command's `undo()`/`redo()` by checking current `lifecycle`, `deleted_at`, and `updated_at` against the recorded snapshot (`409 agent_definition_undo_conflict` / `agent_definition_redo_conflict`).

### Cascading Failures & Side Effects
- **Breaking live workflows during edit:** Edits only mutate `draft`; `INVOKE_AGENT` and Workflow Studio resolve only `published` until explicit `Publish`.
- **Draft dry-run proposals leaking into Caseload:** Draft dry-runs stamp `source: 'draft'` on `AgentRun` and `AgentProposal` (excluded by Caseload/Work Inbox's `source = 'runtime'` filter and blocked in `commands/dispose.ts` with `422`).
- **Workflow `requiredFeatures` denial:** Default `['agent_orchestrator.agents.run']` can block workflow runs lacking that grant; mitigated by scoped `listAgentAccessRequirements(scope)` surfacing `agent_invoke_not_covered` warnings at design/publish time.

### Tenant & Data Isolation Risks
- **Cross-org collision in global maps or workflow caches:** Eliminated by per-call `agentDefinition` (never touching `agentsById`), `(tenant_id, organization_id)` DB filters/indexes/cache tags, and per-request scoped contract maps in `core/workflows` (static-only when unscoped).
- **Prompt / `sample_input` disclosure via APIs or cache:** `instructions` and `sample_input` are encrypted at rest, **never stored in `@open-mercato/cache`** (cache holds only `CachedAgentDefinitionMeta`), omitted on `GET /agents` for `source === 'ui'`, and returned on `GET /agents/:id` and `/agent-definitions/**` only to `agents.author`.

### Migration & Deployment Risks
- **OpenCode PR #14312 sequencing:** Phase 0 is decoupled; Phases 1–3 touch `agentRuntime.ts` and `api/agents/[id]/route.ts`, so landing #14312 before Phase 1 avoids merge conflicts.
- **Existing tenants lacking `agents.author`:** `superadmin`/`admin` already carry `agent_orchestrator.*`; document `yarn mercato auth sync-role-acls` in the Phase 2 upgrade note.

### Operational Risks
- **Post-commit cache eviction failure:** Logged via `createLogger().warn` and reported via `reportError`; worst-case staleness for metadata caches is bounded to the `60s` item TTL (`300s` list TTL), while execution reads directly from Postgres via `findOneWithDecryption`.
- **Schema DoS / oversized payloads:** Bounded at Zod layer (`outcome_schema` ≤ 64 KB & depth ≤ 8, `instructions` ≤ 32,768 chars, `sample_input` ≤ 32 KB, ≤ 50 tools, ≤ 20 skills, ≤ 30 facts, ≤ 50 `allowedActions`).

### Risk Register

- **Scenario**: Privilege escalation via tools or skills (low-privilege author attaches high-privilege read tool or skill bundling one).
  - **Severity**: Critical
  - **Affected area**: ACL / Data Security
  - **Mitigation**: Server-side wildcard-aware subset check on save, publish, and redo against caller's `userFeatures` for every tool + skill tool; runtime still intersects caller/workflow ACL.
  - **Residual risk**: Low — only if an admin intentionally grants `agents.author` + broad read features.

- **Scenario**: Mutation bypass or unenforced `allowedActions` (author attaches an `isMutation: true` tool, or a proposal agent emits actions outside its declared `allowedActions`).
  - **Severity**: Critical
  - **Affected area**: Propose-only invariant
  - **Mitigation**: Compiler hard-rejects `isMutation: true` (`422`), validates `allowedActions` against `loadActionVocabulary()`, and requires `actions.items.properties.type` to declare `const`/`enum` within `allowedActions` (`422` on open `type: string`); `NativeAgentRunner` + `checkAgentPolicy` enforce `readOnly: true` / `mutationPolicy: 'read-only'`; live pre-persistence check in `shapeResult` / `NativeAgentRunner` rejects any proposed action outside `entry.allowedActions` (`AgentOutputInvalidError`) before `createProposal`. *(Note: `executeProposal` has no live production caller and is not relied upon.)*
  - **Residual risk**: Low for narrowed agents (two-layer compiler + live pre-persistence enforcement; `agentNoBypassSubscriber` activates once custom principals are added). For unrestricted proposal agents (`allowedActions: null`), the agent may propose any action in the workflow-safe catalogue and relies on Caseload human review / `autoApprovalPolicy`.

- **Scenario**: Plaintext exposure of encrypted `instructions` or `sample_input` in cache or to non-authors.
  - **Severity**: High
  - **Affected area**: Confidentiality / Cache
  - **Mitigation**: `@open-mercato/cache` stores only `CachedAgentDefinitionMeta` (zero encrypted fields); execution and author reads load via `findOneWithDecryption` without populating cache; `GET /agents` omits `sampleInput` for `source === 'ui'`; `GET /agents/:id` redacts both `instructions` and `sampleInput` unless caller holds `agents.author`.
  - **Residual risk**: Low.

- **Scenario**: Cross-organization leakage via `ai-assistant` global map, AO cache, or `workflows` contract cache.
  - **Severity**: Critical
  - **Affected area**: Multi-tenancy / Cache / Workflows
  - **Mitigation**: Per-call `agentDefinition` (never registered in `agentsById`); `(tenant_id, organization_id)` filters, indexes, and cache keys/tags; per-request scoped contract maps in `workflows` (static-only when unscoped); same-slug cross-org unit + E2E tests.
  - **Residual risk**: Low.

- **Scenario**: Invalid `proposal` schema passes save/publish and fails on every run with `AgentOutputInvalidError`.
  - **Severity**: High
  - **Affected area**: Runtime reliability / Authoring UX
  - **Mitigation**: Managed `{ options[], rationale? }` envelope in Visual Editor + fail-closed `422 agent_definition_invalid_proposal_envelope` validation + `attachStrictModelSchema`.
  - **Residual risk**: Low.

- **Scenario**: One stale published agent (referencing a removed tool/skill) crashes `agentRegistry.list()` for the entire organization.
  - **Severity**: Medium
  - **Affected area**: Availability
  - **Mitigation**: Per-entry `try/catch` isolation inside `agentRegistry.list()` returning degraded metadata (`stale: true`); Workflow Studio skips stale entries; direct execution/rerun still fails closed with `503 agent_definition_stale_reference`.
  - **Residual risk**: Low.

- **Scenario**: Concurrent draft edits, first-`PUT` creation races, or late undo/redo overwriting a published row.
  - **Severity**: Medium
  - **Affected area**: Data integrity
  - **Mitigation**: Required `x-om-ext-optimistic-lock-expected-updated-at` on `PUT`/`publish`/`archive`/`DELETE` + `surfaceRecordConflict` + partial unique index `agent_definitions_one_draft_uq` (`23505 → 409`) + archive-before-promote publish ordering + `409` stale-state guards in `undo()`/`redo()`.
  - **Residual risk**: Low.

- **Scenario**: Stale cache entry after post-commit invalidation failure keeps archived agent visible in metadata lists briefly.
  - **Severity**: Medium
  - **Affected area**: Availability / Lifecycle integrity
  - **Mitigation**: Post-commit `invalidate()` (`deleteByTags`/`delete`) with `reportError` on failure + bounded `60s` item / `300s` list TTLs (and direct DB reads on execution, so archived agents immediately return `404` when invoked).
  - **Residual risk**: Low (metadata-list staleness at most 60–300s under cache outage; zero stale execution).

---

## Final Compliance Report — 2026-12-24

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `BACKWARD_COMPATIBILITY.md`
- `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`
- `packages/ai-assistant/AGENTS.md`
- `packages/core/AGENTS.md` & `packages/core/src/modules/workflows/AGENTS.md`
- `packages/ui/AGENTS.md` & `packages/ui/src/backend/AGENTS.md`
- `packages/cache/AGENTS.md` & `packages/events/AGENTS.md`
- `.ai/lessons/request-path-work-runs-per-call.md` & `.ai/lessons/avoid-identity-map-stale-snapshots-in-command-logs.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | User/org/tenant references are plain UUID FK columns. |
| root `AGENTS.md` | Filter by `organization_id` + `tenant_id` | Compliant | Every query, unique index, cache key/tag, per-call `agentDefinition`, and workflow bridge lookup is scoped to `(tenant_id, organization_id)` (unscoped workflow calls stay static-only). |
| root `AGENTS.md` | Optimistic locking on user-editable entities | Compliant | `updated_at` column + required `x-om-ext-optimistic-lock-expected-updated-at` (`buildOptimisticLockHeader` / `surfaceRecordConflict`) on `PUT`, `publish`, `archive`, and `DELETE`. |
| root `AGENTS.md` | Update `privacy.ts` and `data-exit.ts` | Compliant | `agent_orchestrator.agent_definitions` data class (`agentDefinitionsPrivacyHandler`) in `privacy.ts` and explicit `allowFields` in `data-exit.ts` (`instructions`/`sample_input` omitted). |
| root `AGENTS.md` | Money value objects (`Money`/`MoneyColumns`) | N/A | No monetary fields added. |
| root `AGENTS.md` | Run `yarn generate` & ship tests with each change | Compliant | `yarn generate` in Phases 2–3; Playwright API integration test `TC-AGENT-UIDEF-001` ships in Phase 2, UI tests `TC-AGENT-UIDEF-002`/`003` in Phase 3. |
| `BACKWARD_COMPATIBILITY.md` | Additive OSS contracts + Pre-GA Step 4 upgrade notes | Compliant | OSS `ai-assistant` & `core/workflows` changes are strictly optional/additive; `upgrade-notes/unreleased/` fragments ship in Phase 0 PR and Phase 2 PR. |
| `agent_orchestrator/AGENTS.md` | Propose-only (`isMutation: false`), stacked migrations, `encryption.ts` maps, `acl.ts`/`setup.ts` parity | Compliant | Compiler (`const`/`enum` `allowedActions`) + live pre-persistence enforcement (`shapeResult`/`NativeAgentRunner`) + `readOnly`/`mutationPolicy: 'read-only'`; stacked migration + snapshot; `instructions`/`sample_input` encrypted; `agents.author` wired with `sync-role-acls`. |
| `packages/core/AGENTS.md` | Routes export `metadata` and `openApi`, run mutation guards | Compliant | Custom routes (justified by multi-version grouped rows per `agent_id`) export `metadata`, `openApi`, and wire `runRouteMutationGuards`. |
| `.ai/lessons/` | Dispatcher `ctx.auth`, request-path budget & forked-EM command log snapshots | Compliant | New routes and touched existing routes use `ctx.auth`; reconciled per-route query budget in API Contracts; forked `em`, `extractUndoPayload()`, stale-state `undo`/`redo` guards mandated in Commands section. |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | Canonical UI primitives, dialog shortcuts, semantic tokens, zero new `"use client"` page roots, zero heavy client libs | Compliant | New authoring pages are server roots; 0 new client files >300 LOC (3 touched legacy pages kept minimal-diff); `Cmd/Ctrl+Enter`/`Escape` + `<Kbd>` on drawer & confirm dialogs; 5-locale i18n key prefixes specified; zero Monaco/CodeMirror. |
| `packages/cache/AGENTS.md` & `events/AGENTS.md` | DI cache with tenant-scoped tags, no plaintext sensitive data, singular event IDs | Compliant | Cache stores only non-sensitive `CachedAgentDefinitionMeta` (`60s`/`300s` TTLs); execution reads directly via `findOneWithDecryption`; post-commit `deleteByTags`/`delete` with `reportError`; singular `agent_definition.*` events. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts & compiler | Pass | `allowed_actions`, `facts` (`AgentFact`), `outcome_schema`, `updated_at`, `source: 'draft'`, privacy/data-exit, and size caps align across entity, compiler, and routes. |
| API contracts match UI/UX & Playground flows | Pass | `/catalog` (`getToolRegistry`/`listSkillEntries`/`resolveServerActionRisk`), CRUD, `/publish`, `/archive` (`includeDraft`), required-lock `DELETE`, `instructions`/`sampleInput` redaction, and draft `/run` (`lifecycle`/`source: 'draft'`) map 1:1 to UI surfaces. |
| Phase 0 call-site table matches codebase | Pass | All 19 non-test files (25 call sites) + `index.ts` export accounted for with explicit scoped vs static-only dispositions and Phase 0 upgrade note. |
| Lifecycle states, commands, undo & redo align | Pass | Complete state × action × undo matrix, archive-before-promote publish ordering, `409` stale-state undo guards, and `handler.redo` semantics leave no undefined transitions. |
| Acceptance criteria trace to phases & tests | Pass | AC-1 through AC-8 align phases with Jest and `TC-AGENT-UIDEF-001..003` Playwright tests. |

### Non-Compliant Items
- None.

### Verdict
- **Fully compliant**: Approved — ready for implementation.

---

## Changelog

### 2026-12-24
- Authored initial specification resolving stakeholder scope questions (Phase 0 included as PR 1, MVP includes `skills` + `FACTS`, custom `AgentPrincipal` deferred).
- **Pre-implementation audit revisions (Decisions 1A, 2A, 3A + Rounds 1–2):**
  - Added per-call, server-only `agentDefinition` seam in OSS `@open-mercato/ai-assistant` (`runAiAgentObject`/`resolveAiAgentTools`/`checkAgentPolicy`) with explicit override/allowlist rules, static-only `AiAgentRunDispatcher`, and scoped `AgentWorkflowBridge` + per-request contract resolution across all 6 OSS `core/workflows` caller sites.
  - Added `allowed_actions`, fail-closed `{ options[], rationale? }` proposal envelope validation requiring `const`/`enum` within `allowedActions` (`422` on open `type: string`), live pre-persistence `allowedActions` enforcement in `shapeResult`/`NativeAgentRunner` (removing the inaccurate `executeProposal` claim), managed proposal envelope mode in `OutcomeSchemaEditor`, and authored vs. skill-merged `effectiveInstructions`/`effectiveTools` + skill-inclusive `definition_hash`.
  - Replaced plaintext caching with non-sensitive `CachedAgentDefinitionMeta` (direct `findOneWithDecryption` on execution/author reads, per-entry stale isolation in `agentRegistry.list()`, `503` mapping in `agentRunErrorResponse` and rerun).
  - Aligned codebase contracts and budgets: verified 19-file (25-call) Phase 0 table + `custom.` prefix guard, `ctx.auth` on new and touched routes, real symbols (`loadAllModuleTools`/`getToolRegistry`, `ensureSkillsLoaded`/`listSkillEntries`, `resolveServerActionRisk`, `AgentFact` + `agentFactSchema`, `x-om-ext-optimistic-lock-expected-updated-at`, `/backend/agents*` & `/backend/playground`, wire `source: 'code' | 'file' | 'ui'`), reconciled per-route query budgets, and Client Blob Guardrail split (0 new client files >300 LOC; minimal-diff bounds on 3 legacy pages).
  - Hardened lifecycle, draft dry-runs, and compliance: `source: 'draft'` on `AgentRun`/`AgentProposal` (excluded from Caseload & blocked in `commands/dispose.ts`, token route `403`, rerun `409`), `sampleInput` redacted for non-authors alongside `instructions`, archive-before-promote publish ordering, `409` stale-state undo guards + `handler.redo`, required lock header on `DELETE`, concrete `privacy.ts`/`data-exit.ts` declarations, `makeCrudRoute` rationale, `Cmd/Ctrl+Enter`/`Escape` + `<Kbd>` dialogs, 5-locale i18n key prefixes, Phase 0 + Phase 2 `upgrade-notes/unreleased/` fragments, and phase-aligned AC-1..AC-8 with `TC-AGENT-UIDEF-001..003` Playwright tests. Promoted status to `Ready`.
