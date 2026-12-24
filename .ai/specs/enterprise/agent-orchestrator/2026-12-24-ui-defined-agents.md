# UI-Defined Agents in Agent Orchestrator

> **Status:** Draft · **Date:** 2026-12-24 · **Scope:** Enterprise (`packages/enterprise/src/modules/agent_orchestrator/`)
> **Pre-requisite context:** OpenCode removal (separate spec/PR in progress) consolidates AO on the in-process `native` runtime.

## TLDR

Enable organization operators and admins to create, version (`draft → published → archived`), test in Playground, and publish **native, propose-only AI agents** directly from the Agent Orchestrator cockpit without editing repository files or running `yarn generate`.

The spec ships in four incremental phases, starting with **Phase 0** (refactoring the static global `getAgentEntry` / `listAgentEntries` registry into a tenant/org-scoped async DI `agentRegistry` service, deliverable as its own first PR), followed by the versioned `agent_definitions` PostgreSQL entity, command-bus CRUD + publish/archive APIs with fail-closed anti-escalation checks, and the cockpit authoring UI featuring a **Hybrid OUTCOME editor** (Visual Field Builder synchronized with a live-validated JSON Schema tab), existing `skills` multiselect, and `FACTS` declarations.

**Deferred to follow-up specs (explicitly out of MVP):** duplicating/disabling code-defined agents per org, `subAgents`, `GOVERNANCE` (integrity rules / `untrustedInputs`), custom `AgentPrincipal` declarations, and Export/Import (`agents/<id>/` bundles).

---

## Problem Statement

Every Agent Orchestrator agent today is authored in TypeScript (`defineAgent`) or repository Markdown/JSON files (`agents/<id>/AGENT.md`, `OUTCOME.md`) and compiled at build time into global in-memory maps (`defineAgent.ts`). This creates three bottlenecks:

1. **Developer bottleneck for business iteration:** Changing an agent's instructions, adding a read-only tool, or adjusting its `OUTCOME` contract requires a code PR, `yarn generate`, and a deployment.
2. **Global, non-tenant-scoped registry:** `getAgentEntry(id)` and `listAgentEntries()` are synchronous process-wide maps that cannot represent per-organization custom agents or coexisting `draft` and `published` versions.
3. **Preview UI dead-ends:** The cockpit already exposes `New agent` / `Configure` placeholders behind `NEXT_PUBLIC_OM_AGENT_ORCHESTRATOR_PREVIEW_UI`, signaling expected authoring workflows with no backend behind them.

With OpenCode being removed in a sibling effort, all AO agents execute in-process on `NativeAgentRunner`, eliminating the container filesystem sync barrier and making DB-backed agents clean and self-contained.

---

## Market Research & Design Validation

Comparing against OSS/enterprise agent builders (**Dify**, **LangSmith Studio**, **n8n AI Agent**, **CrewAI Studio**):

| Concern | Typical OSS builders (Dify / n8n) | Open Mercato AO approach |
|---|---|---|
| **Mutation safety** | Agents invoke arbitrary write tools directly during LLM loops. | **Propose-only invariant:** UI agents can only attach `isMutation: false` tools; writes flow through `proposal → disposition → effector`. |
| **Output contract** | Free-text or unconstrained JSON Schema (prone to `$ref`/`oneOf` runtime failures across LLM providers). | **Fail-closed `outcomeSchema.ts` subset** compiled to Zod at save/publish time, edited via a **Hybrid Visual Builder + JSON Schema** UI. |
| **Versioning** | Often edit-in-place, breaking live workflows and invalidating eval baselines. | **Coexisting `Published vN` + `Draft vN+1`** (matching `WorkflowDefinition`), with `definition_hash` stamped on every `AgentRun`. |
| **Privilege escalation** | Any builder user can attach any platform tool. | **Strict anti-escalation:** creator can only attach tools (and skills' tools) whose `requiredFeatures` they themselves hold. |

---

## Confirmed Scope & Boundaries

### In Scope (MVP)
- **Phase 0:** Scoped async DI `agentRegistry` service (`get`, `getDraft`, `list`, `invalidate`) replacing direct synchronous `getAgentEntry`/`listAgentEntries` calls across `agent_orchestrator`.
- **Authoring fields:** `slug` (becomes stable id `custom.<slug>`), `label`, `description`, `agentType` (`researcher | decision_maker | action`), `resultKind` (`research | proposal`), `instructions`, `tools` (existing read-only `defineAiTool` ids), `skills` (existing `defineSkill` ids), `facts` (`FACTS.json` shape for Caseload), `outcomeSchema` (JSON Schema in `outcomeSchema.ts` subset), `defaultProvider`, `defaultModel`, `modelSettings`, `maxSteps`, `sampleInput`, `requiredFeatures` (default `['agent_orchestrator.agents.run']`, optionally narrowed by features creator holds).
- **Lifecycle:** `draft → published → archived` with immutable integer `version` rows; editing a published agent creates/updates a coexisting `draft` row (`version = publishedVersion + 1`); Playground can dry-run a `draft` without affecting live workflows.
- **UI:** Dedicated authoring pages (`/backend/agent-orchestrator/agents/new`, `/backend/agent-orchestrator/agents/[id]/edit`) with Hybrid OUTCOME editor, plus removing the toast-only `New agent` placeholder for authorized users.

### Out of Scope (Deferred Follow-ups)
- Duplicating or disabling code/file-defined agents per organization.
- `subAgents` delegation from UI-defined agents.
- `GOVERNANCE` authoring (`integrity` rules, `untrustedInputs`).
- Custom `AgentPrincipal` declarations and automatic principal sync (MVP executes under caller/workflow identity).
- Export/Import of UI agents as `agents/<id>/` Markdown/JSON bundles.
- `ai_assistant` chat/copilot UI-defined agents (separate OSS module).

---

## Architecture & Module Isolation

### 1. Scoped Async `agentRegistry` (DI Service)

Register `agentRegistry` in `packages/enterprise/src/modules/agent_orchestrator/di.ts` (Awilix, scoped/singleton resolving `em`, `cache`, and static registry):

```ts
export interface AgentRegistryScope {
  tenantId: string
  organizationId: string
}

export interface AgentRegistryService {
  /** Resolves a published agent (code/file first, then org-scoped DB published row). */
  get(id: string, scope: AgentRegistryScope): Promise<AgentRegistryEntry | undefined>
  /** Resolves the active draft of a UI-defined agent (Playground / authoring only). */
  getDraft(id: string, scope: AgentRegistryScope): Promise<AgentRegistryEntry | undefined>
  /** Lists all published agents visible to the organization (code/file + DB published). */
  list(scope: AgentRegistryScope): Promise<AgentRegistryEntry[]>
  /** Invalidates org-scoped cache entries after any definition write/publish/archive. */
  invalidate(scope: AgentRegistryScope, agentId?: string): Promise<void>
}
```

**ID namespace & collision rule:**
- Every UI-defined agent gets canonical id `custom.<slug>` (validated `^[a-z][a-z0-9_-]{1,62}$`).
- Code/file agents are never allowed to use the `custom.` prefix (and UI agents can never claim a non-`custom.` id), guaranteeing zero shadowing or collision with static definitions.

### 2. Shared Pure Compiler (`lib/sdk/compileAgentDefinition.ts`)

Extract a pure, filesystem-free compiler function shared by DB-backed UI agents (and reusable by file agents):
- Validates `outcomeSchema` via `jsonSchemaToZod(schema)` (`lib/sdk/outcomeSchema.ts`) — fails closed with structured `422` field errors on any unsupported keyword (`oneOf`, `anyOf`, `allOf`, `not`, `$ref`, `format`, `pattern`, `if/then/else`).
- Resolves `skills` via `getSkillEntry(id)`, unions skill instructions and read-only tools, and rejects unknown skill ids on save/publish. If a previously published DB agent later references a `skill` or `tool` removed in a subsequent code deploy, `compileAgentDefinition` fails closed at invocation time with `AgentDefinitionStaleError` (`503 agent_definition_stale_reference`) rather than silently running with missing instructions/tools.
- Strips/rejects any tool where `isMutation === true` or unknown tool id (fail-closed — never silently accepts mutation tools).
- Validates `facts` against the `ProposalFactDeclaration` Zod schema (same shape as `FACTS.json` consumed by `ProposalFacts.tsx`).
- Validates `modelSettings` via `aiAgentCallSettingsSchema` and `defaultProvider`/`defaultModel` against the organization's effective allowlist (`OM_AI_AVAILABLE_*` ∩ tenant allowlist).
- Computes deterministic `definitionHash` (`sha256:` over canonicalized instructions, tools, skills, outcomeSchema, facts, modelSettings, resultKind, agentType).

### 3. Cross-Module Coupling & Module Isolation

| Peer module | Mechanism | Owner | Module-absent behavior |
|---|---|---|---|
| `@open-mercato/ai-assistant` | Read registered tool metadata via `getAiTools()` / `llmProviderRegistry` + model allowlist helper (existing hard dependency of `agent_orchestrator`). | `agent_orchestrator` | N/A (`ai_assistant` is required by AO). |
| `workflows` (`@open-mercato/core`) | Duck-typed `agentWorkflowBridge.listAgentOutcomeContracts(scope)` (already decoupled — core never imports `agent_orchestrator`). | `agent_orchestrator` | Workflows continue working with code/static contracts if AO is absent. |
| `cache` (`@open-mercato/cache`) | Resolved via DI (`container.resolve('cache')`), soft-optional `tryResolve`. | `agent_orchestrator` | Falls back directly to DB query on cache miss/absence. |
| `events` (`@open-mercato/events`) | Emits `agent_orchestrator.agent_definition.*` via `createModuleEvents`. | `agent_orchestrator` | No cross-module direct imports. |

No direct ORM relations across modules — all references (`createdByUserId`, `publishedByUserId`) are plain UUID FK columns.

### 4. Caching Strategy

- **Cache backend:** DI-resolved `cache` service (`@open-mercato/cache`), never raw Redis/SQLite.
- **Keys & TTL:**
  - `ao:agent_def:list:<tenantId>:<organizationId>` (TTL: `300s`)
  - `ao:agent_def:item:<tenantId>:<organizationId>:<agentId>` (TTL: `300s`)
- **Tags:** `['tenant:<tenantId>', 'org:<organizationId>', 'ao:agent_definitions:<organizationId>', 'ao:agent_definition:<organizationId>:<agentId>']`.
- **Invalidation:** Every write command (`create`, `update`, `publish`, `archive`, `delete`, plus their `undo` paths) calls `agentRegistry.invalidate(scope, agentId)` to evict both the item and org list tags.
- **Miss / cold-start:** Falls back to `findWithDecryption` on `agent_definitions` (`lifecycle = 'published' AND deleted_at IS NULL`) and populates cache.
- **Cross-tenant safety:** Every cache key and tag embeds both `tenantId` and `organizationId`; drafts are never cached in the published list key.

---

## Data Model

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
| `instructions` | `text` | No | System prompt (**encrypted** via `encryption.ts`) |
| `tools` | `jsonb` | No | `string[]` — validated read-only `defineAiTool` ids (max 50) |
| `skills` | `jsonb` | No | `string[]` — validated `defineSkill` ids (max 20) |
| `facts` | `jsonb` | Yes | `ProposalFactDeclaration[]` (max 30 items) |
| `outcome_schema` | `jsonb` | No | JSON Schema node validated by `outcomeSchema.ts` (max 64 KB serialized) |
| `default_provider` | `varchar(64)` | Yes | Optional provider id |
| `default_model` | `varchar(160)` | Yes | Optional model id |
| `model_settings` | `jsonb` | Yes | `AiAgentCallSettings` |
| `max_steps` | `integer` | Yes | Bounded `1..25` |
| `sample_input` | `jsonb` | Yes | Example Playground payload (**encrypted** via `encryption.ts`) |
| `required_features` | `jsonb` | No | `string[]`, default `['agent_orchestrator.agents.run']` |
| `created_by_user_id` | `uuid` | Yes | Creator FK id |
| `published_by_user_id` | `uuid` | Yes | Publisher FK id |
| `published_at` | `timestamptz` | Yes | Set on transition to `published` |
| `created_at` | `timestamptz` | No | Default `now()` |
| `updated_at` | `timestamptz` | No | **Optimistic locking** column for user-editable drafts |
| `deleted_at` | `timestamptz` | Yes | Soft delete |

**Indexes & Constraints:**
1. `@Unique` on `(tenant_id, organization_id, agent_id, version)` — enforces unique version numbers per agent. New drafts always allocate `version = COALESCE(MAX(version), 0) + 1` **including soft-deleted rows**, so soft-deleting a draft and creating a new one never collides on this constraint.
2. Partial unique index `agent_definitions_one_published_uq` on `(tenant_id, organization_id, agent_id) WHERE lifecycle = 'published' AND deleted_at IS NULL` — guarantees at most ONE active published version per agent.
3. Partial unique index `agent_definitions_one_draft_uq` on `(tenant_id, organization_id, agent_id) WHERE lifecycle = 'draft' AND deleted_at IS NULL` — guarantees at most ONE editable draft per agent (concurrent first-`PUT` races against `Published vN` catch Postgres `23505` on this index and return `409 agent_definition_draft_conflict`).
4. Composite index `agent_definitions_org_lifecycle_idx` on `(tenant_id, organization_id, lifecycle, updated_at DESC) WHERE deleted_at IS NULL` — covers registry list queries (`O(org_agents)`, expected cardinality < 500 rows/org).

**Encryption (`encryption.ts`):**
Add entry to `defaultEncryptionMaps` (guarded by `__tests__/encryption-map-entity-ids.test.ts`):
```ts
{
  entityId: 'agent_orchestrator:agent_definition',
  fields: [
    { field: 'instructions' },
    { field: 'sample_input' },
  ],
}
```
All reads MUST use `findWithDecryption` / `findOneWithDecryption` (5-arg signature).

**Privacy & Data Exit (`privacy.ts`, `data-exit.ts`):**
- Classify `agent_definitions` in `privacy.ts` (operational config + encrypted prompt/sample data; user FK ids anonymized/nulled on user erasure).
- Include `agent_definitions` in `data-exit.ts` tenant export/erasure plan.

**Monetary fields:** N/A — `AgentDefinition` stores no monetary values (run costs continue using `AgentRun`'s existing `MoneyColumns`).

---

## Security, ACL & Anti-Escalation

### 1. New ACL Feature (`acl.ts` + `setup.ts`)
- Add `agent_orchestrator.agents.author` (`title: 'Author and publish UI-defined agents'`, `dependsOn: ['agent_orchestrator.agents.view']`).
- Keep separate from `agent_orchestrator.agents.manage` (presentation tags/icons) so tag editors cannot author executable agents.
- Mirror in `setup.ts` `defaultRoleFeatures` (admin/superadmin) and keep `acl-coverage.test.ts` green.

### 2. Fail-Closed Anti-Escalation Rules (Server-Side, Every Save & Publish)
1. **Propose-only tool gate:** Every id in `tools[]` MUST exist in the live tool registry AND have `isMutation !== true`. Any mutation tool or unknown tool returns `422` (`agent_definition_mutation_tool_forbidden` / `agent_definition_unknown_tool`).
2. **Creator tool-ACL subset check:** Unless caller is `superadmin`, for every tool in `tools[]` AND every tool pulled in by `skills[]`, the caller's effective `userFeatures` (wildcard-aware via `hasFeature`) MUST satisfy all of the tool's `requiredFeatures`. Missing any feature returns `403` (`agent_definition_tool_acl_escalation`) naming the missing feature id.
3. **`requiredFeatures` narrowing check:** Every feature in the agent's `requiredFeatures` MUST exist in declared ACL features and be held by the caller (unless `superadmin`); `agent_orchestrator.agents.run` is always included.
4. **Model allowlist check:** If `defaultProvider` or `defaultModel` is set, validate against the effective allowlist (`OM_AI_AVAILABLE_*` ∩ tenant allowlist) — reject out-of-allowlist pairs with `400` (`provider_not_allowlisted` / `model_not_allowlisted`).
5. **Runtime defense-in-depth:** `NativeAgentRunner` still enforces `readOnly: true`, `mutationPolicy: 'read-only'`, `agentNoBypassSubscriber`, and per-tool caller ACL intersection at execution time — even if a creator's permissions are later revoked.
6. **Input / XSS / Logging hygiene:** All request bodies validated with Zod; `outcome_schema` size capped at 64 KB and depth ≤ 8; UI renders all text via React text nodes (no `dangerouslySetInnerHTML`); logs never print `instructions` or `sample_input`.

---

## Commands, Events & Undo Contract

All mutations execute through the command bus (`packages/enterprise/src/modules/agent_orchestrator/commands/agentDefinitions.ts`) with singular naming and explicit undo contracts:

| Command ID | Atomicity | Undo behavior | Side effects |
|---|---|---|---|
| `agent_orchestrator.agent_definition.create` | Single DB tx | Soft-deletes the created draft row (`deleted_at = now()`) + invalidates cache. | Emits `agent_definition.created` (non-reversible audit event). |
| `agent_orchestrator.agent_definition.update` | Single DB tx + optimistic lock (`updated_at`) | Restores previous draft snapshot fields + `definition_hash` + invalidates cache. | Emits `agent_definition.updated`. |
| `agent_orchestrator.agent_definition.publish` | Single DB tx: archives prior `published` row (if any) → sets draft `lifecycle = 'published'`, stamps `published_at` / `published_by_user_id`. | Reverts newly published row back to `draft` and restores prior `published` row (if one existed) in one tx + invalidates cache. Fails if a newer draft was already created on top. | Emits `agent_definition.published` (`clientBroadcast: true`). |
| `agent_orchestrator.agent_definition.archive` | Single DB tx | Restores `lifecycle` back to previous state (`published` or `draft`) if partial-unique slot is still free + invalidates cache. | Emits `agent_definition.archived` (`clientBroadcast: true`). |
| `agent_orchestrator.agent_definition.delete` | Single DB tx (drafts or archived only; published must be archived first) | Clears `deleted_at` only if the partial-unique `draft` slot is still free (returns `409` if a newer draft was created meanwhile) + invalidates cache. | Emits `agent_definition.deleted`. |

**Events (`events.ts` — singular `agent_definition`):**
- `agent_orchestrator.agent_definition.created` (`crud`)
- `agent_orchestrator.agent_definition.updated` (`crud`)
- `agent_orchestrator.agent_definition.published` (`lifecycle`, `clientBroadcast: true`)
- `agent_orchestrator.agent_definition.archived` (`lifecycle`, `clientBroadcast: true`)
- `agent_orchestrator.agent_definition.deleted` (`crud`)

---

## API Contracts

All routes live under `packages/enterprise/src/modules/agent_orchestrator/api/`, export `metadata` (per-method `requireAuth` + `requireFeatures`) and `openApi`, and run mutation guards (`runMutationGuards` + `bridgeLegacyGuard`) on custom write endpoints.

| Route | Method | Feature | Behavior & Status Codes |
|---|---|---|---|
| `/api/agent_orchestrator/agent-definitions` | `GET` | `agents.author` | Paginated (`pageSize <= 100`) list of org's DB-defined agents (published + active draft metadata; gated on `agents.author` so unpublished draft prompts/samples are never exposed to `agents.view`-only users). |
| `/api/agent_orchestrator/agent-definitions` | `POST` | `agents.author` | Create new draft v1 (`201`). Validates slug uniqueness, `outcomeSchema`, read-only tools + anti-escalation, skills, facts, model allowlist. |
| `/api/agent_orchestrator/agent-definitions/:agentId` | `GET` | `agents.author` | Returns active `published` + `draft` (if any, decrypted via `findOneWithDecryption`) + version history summary (`404` if unknown/other org). |
| `/api/agent_orchestrator/agent-definitions/:agentId` | `PUT` | `agents.author` | Updates active draft (or auto-creates Draft `vN+1` from `Published vN` when no draft exists; concurrent first-`PUT` races on `agent_definitions_one_draft_uq` return `409`). Optimistic-locked via `If-Unmodified-Since` / `updatedAt` (`409` on conflict). |
| `/api/agent_orchestrator/agent-definitions/:agentId/publish` | `POST` | `agents.author` | Re-runs full compiler + anti-escalation validation, atomically publishes draft (`200`). Optimistic-locked (`409`). |
| `/api/agent_orchestrator/agent-definitions/:agentId/archive` | `POST` | `agents.author` | Archives active published agent (and optionally draft) (`200`). Optimistic-locked (`409`). |
| `/api/agent_orchestrator/agent-definitions/:agentId` | `DELETE` | `agents.author` | Soft-deletes draft/archived definition (`409` if still `published`). |
| `/api/agent_orchestrator/agent-definitions/catalog` | `GET` | `agents.author` | Returns caller-permitted read-only `tools[]`, `skills[]`, and effective allowed `providers/models` for the authoring pickers (never leaks unauthorized tools). |
| `/api/agent_orchestrator/agents` *(updated)* | `GET` | `agents.view` | Reads from `agentRegistry.list(scope)` — seamlessly includes published UI-defined agents (`definitionSource: 'ui'`). |
| `/api/agent_orchestrator/agents/:id/run` *(updated)* | `POST` | `agents.run` | Accepts optional `{ lifecycle?: 'draft' }` (requiring `agents.author` in addition to `agents.run` and resolving via `agentRegistry.getDraft(id, scope)`) so Playground can dry-run a Draft before publishing. Always enforces the resolved agent's `requiredFeatures` via `enforceAgentInvocable`. |

---

## UI/UX & Frontend Architecture Contract

### Design System & UX

Based on the approved clickable prototype (`ao-ui-agent-outcome-editor` revision-001):
- **List page (`/backend/agent-orchestrator/agents`):** Existing `<DataTable>` gains a `New agent` action button (gated on `agents.author`, replacing the preview-flag toast) and displays a `<StatusBadge>` distinguishing `Code` vs `UI · Published vN` / `Draft vN+1`. Any touched lines follow the Boy Scout rule (semantic tokens only).
- **Authoring form (`/backend/agent-orchestrator/agents/new` and `/backend/agent-orchestrator/agents/[id]/edit`):**
  - Uses `<CrudForm>` + `createCrud`/`updateCrud` (`apiCall` under the hood) with optimistic locking (`initialValues.updatedAt` + `surfaceRecordConflict`). Publish/Archive buttons use `useGuardedMutation` + `useConfirmDialog()` (with `Cmd/Ctrl+Enter` / `Escape` support).
  - **Sections** (`<SectionHeader>`, `<CollapsibleSection>`, `<FormField>`):
    1. *Identity & Behavior:* `label`, `slug`, `description`, `agentType`, `resultKind` (`research | proposal`), `instructions`.
    2. *Read-Only Tools:* Separate card with a dedicated **`Selected tools (N / 50)`** box at the top (clearly distinguishing manually selected tools from tools *inherited from selected skills*) and a **`+ Browse & select tools`** button opening a full-height **Slide-over Drawer** with search + `moduleId` filter (zero nested scrolling on the main form). When the caller has zero permitted read-only tools, renders `<EmptyState>` explaining that the agent can still run on input data alone.
    3. *Skills (`defineSkill`):* Dedicated separate card with **`Selected skills (N / 20)`** chips and a searchable list showing each skill's description and the read-only tools it contributes (renders `<EmptyState>` when no skills exist — never blocks save/publish).
    4. *OUTCOME Contract (Hybrid Editor):* Default **Visual Field Builder** tab (1–2 nesting levels, add/remove fields, `type`, `required`, `nullable` — serialized as sibling `"nullable": true` per `outcomeSchema.ts`, never `anyOf`/`oneOf`, full-width `enum` input, `min`/`max`, `items`) synchronized bidirectionally with a **JSON Schema** tab featuring live `outcomeSchema.ts` validation (`<Alert variant="destructive">` on unsupported keywords like `oneOf`/`$ref`).
    5. *Caseload Facts (`FACTS`, optional):* Compact row editor `{ label, source, path, format }` (visible when `resultKind === 'proposal'`; populates top-of-card tiles in `ProposalFacts.tsx`, with automatic fallback when empty).
    6. *Model & Sample Input:* `defaultProvider`, `defaultModel`, `modelSettings`, `maxSteps`, `sampleInput` JSON (feeds "Insert sample" in Playground).
  - **Action bar & Error visibility:** `Save Draft`, `Test Draft in Playground` (navigates to the existing `/backend/agent-orchestrator/playground?agent=custom.<slug>&lifecycle=draft` with Draft + `sampleInput` pre-loaded), and `Publish vN`. Every failed save/publish/conflict (`409`, `403`, `422`, or client validation) MUST surface **both** a viewport-fixed `flash(msg, 'error')` toast (always visible regardless of scroll position) **and** an inline `<Alert>` / field-level error (`createCrudFormError`) with automatic `scrollIntoView({ behavior: 'smooth', block: 'center' })` + focus on the first error banner/field.
  - **Icons & Tokens:** `lucide-react` icons (`size-4`, `aria-label` on icon-only buttons), semantic tokens (`text-status-error-text`, `bg-status-success-bg`, `text-destructive`), Tailwind text scale (`text-xs`, `text-sm`, `text-base`), all user-facing strings via `useT()` / `resolveTranslations()` across all 5 locales.

### 1. Server/Client Boundary Map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/backend/agent-orchestrator/agents` | `backend/agents/page.tsx` | Existing list client + `NewAgentButton` | `/api/agent_orchestrator/agents` | Keep server root thin; no new global providers. |
| `/backend/agent-orchestrator/agents/new` | `backend/agents/new/page.tsx` | `AgentDefinitionEditorClient`, `OutcomeSchemaEditor`, `FactsEditor` | `/api/agent_orchestrator/agent-definitions/catalog` + `POST /agent-definitions` | Server root resolves translations & ACL gate. |
| `/backend/agent-orchestrator/agents/[id]/edit` | `backend/agents/[id]/edit/page.tsx` | `AgentDefinitionEditorClient`, `OutcomeSchemaEditor`, `FactsEditor` | `GET/PUT /api/agent_orchestrator/agent-definitions/:id` | Server root validates params & renders `<LoadingMessage>` boundary. |

### 2. `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `components/authoring/AgentDefinitionEditorClient.tsx` | Stateful `<CrudForm>`, optimistic-lock submit, `useGuardedMutation` for Publish/Archive, `useConfirmDialog`. | `new/page.tsx`, `[id]/edit/page.tsx` | No (`@open-mercato/ui` primitives only) | Low — no `window` reads during render. | Server Actions (breaks `apiCall` + mutation-guard contract). |
| `components/authoring/OutcomeSchemaEditor.tsx` | Interactive field-tree state, tab toggle (Visual Builder ↔ JSON Schema), live client-side `outcomeSchema` validation. | `AgentDefinitionEditorClient.tsx` | No (plain `<textarea>` + pure TS validator; no Monaco/CodeMirror) | Low — deterministic initial state from props. | Embedding Monaco Editor (violates heavy-dep budget). |
| `components/authoring/FactsEditor.tsx` | Dynamic add/remove/reorder rows for `FACTS` declarations. | `AgentDefinitionEditorClient.tsx` | No | Low — pure controlled array state. | Raw JSON textarea (poor UX for non-engineers). |

### 3. Client Blob Guardrail & Budgets

| Budget | Default target | Spec value |
|---|---|---|
| Generated backend page-root `"use client"` | 0 new unallowlisted | 0 (server roots `new/page.tsx`, `[id]/edit/page.tsx`) |
| Touched client files over 300 LOC | 0 unless justified | 0 — split into `AgentDefinitionEditorClient`, `OutcomeSchemaEditor`, `VisualFieldBuilder`, `FactsEditor` (< 250 LOC each) |
| Heavy browser libraries at page/provider root | 0 | 0 (zero Monaco/CodeMirror; pure `<textarea>` + live validator) |
| Per-route hydration smoke test | Required | Required for `/agents`, `/agents/new`, `/agents/[id]/edit` |
| Performance evidence | Static check + 1 build/bundle signal | `yarn check:client-boundaries` + `yarn workspace @open-mercato/enterprise build` |

### 4. Provider / Bootstrap Scope

| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| None added | No | Route-only | Reuses existing app shell + DI container. | N/A |

### 5. Test & Evidence Plan
- Playwright integration tests (self-contained API fixtures + teardown):
  1. Hydration smoke + create Draft v1 via Visual Builder → switch to JSON tab → verify unsupported `$ref` rejected → fix & Save Draft.
  2. Dry-run Draft in Playground → Publish v1 → verify appears in `/agents` list and is runnable by `INVOKE_AGENT` workflow step.
  3. Edit Published v1 → creates Draft v2 while v1 remains published → Publish v2 → Archive.
  4. Anti-escalation API test: non-superadmin without feature X receives `403` when attaching tool/skill requiring X; `isMutation: true` tool returns `422`.
  5. Cross-tenant isolation test: Org B cannot read, edit, or run Org A's `custom.*` agent.
- Run `yarn check:client-boundaries` and scoped Jest + Playwright suites before merge.

---

## Phasing & Implementation Breakdown

### Phase 0 — Scoped Async `agentRegistry` DI Refactor *(shippable as standalone PR 1)*
- **Step 0.1:** Add `AgentRegistryService` (`lib/sdk/agentRegistry.ts`) wrapping existing static `defineAgent` / file-agent entries with async `get(id, scope)`, `getDraft(id, scope)`, `list(scope)`, and `invalidate(scope, agentId?)`, registered in `di.ts`.
- **Step 0.2:** Migrate all ~51 call sites of `getAgentEntry` / `listAgentEntries` (`agentRuntime.ts`, `api/**`, `invokeAgentForWorkflow.ts`, `eval/**`, `metrics/**`, `backend/**`) to resolve `agentRegistry` from DI.
- **Step 0.3:** Verify zero behavior change with existing `agent_orchestrator` Jest suite + typecheck.

### Phase 1 — Data Model, Compiler & Encryption
- **Step 1.1:** Add `AgentDefinition` entity (`agent_definitions`) to `data/entities.ts` with partial unique indexes; generate stacked migration + update `migrations/.snapshot-open-mercato.json`.
- **Step 1.2:** Wire `encryption.ts` (`instructions`, `sample_input`), `privacy.ts`, `data-exit.ts`, and verify `__tests__/encryption-map-entity-ids.test.ts`.
- **Step 1.3:** Extract pure `compileAgentDefinition` (`lib/sdk/compileAgentDefinition.ts`) reusing `jsonSchemaToZod`, `getSkillEntry`, `ProposalFactDeclaration`, `aiAgentCallSettingsSchema`, and `computeAgentDefinitionHash`.
- **Step 1.4:** Connect `agentRegistry` to merge static entries with org-scoped published DB rows + DI cache (`tenant`/`org` tags + invalidation).

### Phase 2 — Commands, ACL, APIs & Playground Draft Execution
- **Step 2.1:** Add `agent_orchestrator.agents.author` to `acl.ts` + `setup.ts`; add singular `agent_definition.*` events to `events.ts`.
- **Step 2.2:** Implement `commands/agentDefinitions.ts` (`create`, `update`, `publish`, `archive`, `delete`) with full undo handlers, optimistic locking, and anti-escalation validator.
- **Step 2.3:** Add `/api/agent_orchestrator/agent-definitions/**` routes (`metadata`, `openApi`, mutation guards) + `/catalog` endpoint + draft support on `POST /agents/:id/run`.
- **Step 2.4:** Unit tests for compiler, anti-escalation, undo/rollback, optimistic lock 409, cache invalidation, and cross-tenant isolation.

### Phase 3 — Authoring UI, Hybrid OUTCOME Editor & Integration Tests
- **Step 3.1:** Build `OutcomeSchemaEditor` (Visual Field Builder + synchronized JSON Schema tab with live `outcomeSchema.ts` validation) and `FactsEditor`.
- **Step 3.2:** Build `AgentDefinitionEditorClient` + server roots (`agents/new/page.tsx`, `agents/[id]/edit/page.tsx`) + wire `New agent` button and `UI` status badges on `agents/page.tsx`; add i18n keys across all 5 locales.
- **Step 3.3:** Wire "Test Draft in Playground" flow on `backend/playground`.
- **Step 3.4:** Add self-contained Playwright integration tests (CRUD, hybrid editor, draft/publish, Playground dry-run, anti-escalation, tenant isolation) and run `yarn check:client-boundaries`.

---

## Risks & Impact Review

| # | Scenario | Severity | Affected Area | Mitigation | Residual Risk |
|---|---|---|---|---|---|
| 1 | **Privilege escalation via tools/skills:** Low-privilege author attaches a high-privilege read tool (or skill bundling one) and runs it via workflow/other user. | **Critical** | ACL / Data Security | Server-side subset check on save & publish against caller's `userFeatures` for every tool + skill tool; runtime still intersects caller/workflow ACL. | Low — only if an admin intentionally grants `agents.author` + broad read features. |
| 2 | **Mutation bypass:** Author tries to attach an `isMutation: true` tool. | **Critical** | Propose-only invariant | Compiler hard-rejects `isMutation: true` with `422`; `NativeAgentRunner` strips mutation tools; `agentNoBypassSubscriber` blocks ORM flush. | Negligible (triple defense-in-depth). |
| 3 | **Cross-tenant leakage via cache or registry:** Org A's `custom.pricing` returned to Org B. | **Critical** | Multi-tenancy / Cache | All DB queries filter `(tenant_id, organization_id)`; cache keys & tags include both IDs; `agent_id` is never cached globally. | Low — covered by cross-tenant unit + integration tests. |
| 4 | **Breaking live workflows during edit:** Author edits an active agent used by a running `ProcessDefinition`. | **High** | Workflow reliability | Coexisting `Published vN` + `Draft vN+1`; edits only mutate Draft; workflows resolve only `published` until explicit Publish. | Low — publishing a breaking OUTCOME change still requires operator review (future: eval gate before publish). |
| 5 | **Concurrent draft edits:** Two admins edit the same draft simultaneously. | **Medium** | Data integrity | `updated_at` optimistic locking on `PUT`/`publish`/`archive` + `surfaceRecordConflict` in UI; partial unique index prevents duplicate drafts. | Low. |
| 6 | **Schema DoS / oversized JSON:** Maliciously deep or huge `outcome_schema` stalls Zod compilation. | **Medium** | Performance / Availability | Cap serialized `outcome_schema` at 64 KB, max nesting depth 8, max 50 tools / 20 skills / 30 facts in Zod request schema. | Low. |

**Blast radius & detection:** Isolated to `agent_orchestrator` (Enterprise, gated by `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true`). Failures surface via structured `422`/`403`/`409` API responses, `agent_runs` error telemetry, and `encryption-map-entity-ids` / `acl-coverage` CI tests.

---

## Final Compliance Report — 2026-12-24

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md` (+ `.ai/docs/agent-orchestrator/{file-agents-and-surfaces,data-model}.md`)
- `packages/ai-assistant/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/ui/AGENTS.md` & `packages/ui/src/backend/AGENTS.md`
- `packages/cache/AGENTS.md` & `packages/events/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | User/org/tenant references are plain UUID FK columns. |
| root `AGENTS.md` | Filter by `organization_id` + `tenant_id` | Compliant | Every query, unique index, and cache key/tag is scoped to `(tenant_id, organization_id)`. |
| root `AGENTS.md` | Optimistic locking on user-editable entities | Compliant | `updated_at` column + `If-Unmodified-Since` / `surfaceRecordConflict` on draft updates, publish, archive. |
| root `AGENTS.md` | Update `privacy.ts` and `data-exit.ts` | Compliant | `agent_definitions` explicitly mapped in Data Model section. |
| root `AGENTS.md` | Money value objects (`Money`/`MoneyColumns`) | N/A | No monetary fields added by this spec. |
| `agent_orchestrator/AGENTS.md` | Keep every agent propose-only (`isMutation: false`) | Compliant | Hard-rejected at compiler (`422`), runtime, and `agentNoBypassSubscriber`. |
| `agent_orchestrator/AGENTS.md` | Stacked MikroORM migrations + snapshot | Compliant | Phase 1 Step 1.1 generates stacked migration + `.snapshot-open-mercato.json`. |
| `agent_orchestrator/AGENTS.md` | Sync `encryption.ts` plain-string `entityId` maps | Compliant | `agent_orchestrator:agent_definition` encrypts `instructions` + `sample_input`; reads use `findWithDecryption`. |
| `agent_orchestrator/AGENTS.md` | Mirror new `acl.ts` features in `setup.ts` | Compliant | `agent_orchestrator.agents.author` mirrored in `setup.ts` + `acl-coverage.test.ts`. |
| `packages/core/AGENTS.md` | API routes export `metadata` and `openApi`, run mutation guards | Compliant | All routes under `/api/agent_orchestrator/agent-definitions/**` specified with `metadata`, `openApi`, and `runMutationGuards`. |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | Canonical UI primitives (`CrudForm`, `DataTable`, `apiCall`, `useGuardedMutation`, `StatusBadge`, `Alert`, `FormField`, `SectionHeader`, `CollapsibleSection`, `useConfirmDialog`), semantic tokens, no raw `fetch` or inline `<svg>` | Compliant | Covered in UI/UX section and Frontend Architecture Contract. |
| `packages/cache/AGENTS.md` | DI-resolved cache, tenant-scoped tags, explicit invalidation | Compliant | `agentRegistry.invalidate(scope, agentId)` called on every write/undo path. |
| `packages/events/AGENTS.md` | Singular `createModuleEvents` IDs | Compliant | `agent_orchestrator.agent_definition.{created,updated,published,archived,deleted}`. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | All fields, lifecycle states, and optimistic lock checks align. |
| API contracts match UI/UX section | Pass | `/catalog`, CRUD, `/publish`, `/archive`, and draft `/run` map 1:1 to UI actions. |
| Risks cover all write operations | Pass | Escalation, mutation bypass, tenant isolation, concurrent edits, live-workflow stability covered. |
| Commands defined for all mutations | Pass | All 5 mutations have command IDs and explicit undo contracts. |
| Cache strategy covers all read APIs | Pass | Org list + item keys, TTLs, tags, invalidation, and miss fallback defined. |

### Verdict
- **Fully compliant**: Approved — ready for implementation.

---

## Changelog

### 2026-12-24
- Created initial skeleton spec, resolved all 3 Open Questions with stakeholder (Phase 0 included, MVP = core + `skills` + `FACTS`, custom `principal` deferred), and authored full specification with Frontend Architecture Contract and Compliance Report.
- Addressed all findings from fresh-context adversarial review: unified `AgentRegistryService` (`get`/`getDraft`/`list`/`invalidate`), gated draft reads/runs strictly on `agents.author` + `enforceAgentInvocable`, defined `503 agent_definition_stale_reference` for removed skills/tools, added `MAX(version) + 1` (including soft-deleted rows), `delete` undo slot check, `23505 → 409` on concurrent first-`PUT`, and explicit `"nullable": true` serialization.
- Addressed UX feedback from interactive DS prototype: replaced flat tools checklist with a searchable, `moduleId`-grouped picker (for 100+ tools) and mandated dual error visibility (`flash` viewport toast + auto-scroll/focus to inline `<Alert>` / field error).

### Review — 2026-12-24
- **Reviewer**: Agent (fresh-context `research` subagent for §1 scope cohesion + adversarial pass)
- **Scope cohesion (§1)**: Passed (single cohesive capability; Phase 0 is an accepted prerequisite refactor PR)
- **Security**: Passed (anti-escalation, `isMutation: false` fail-closed, `agents.author` gating on drafts, `encryption.ts` maps)
- **Performance**: Passed (partial unique + composite org indexes, 64 KB schema cap, zero heavy client bundles)
- **Cache**: Passed (DI cache, `(tenant, org)` keys/tags, invalidation on all writes & undos)
- **Commands**: Passed (singular `agent_definition.*` commands with undo + slot guards)
- **Risks**: Passed (6 concrete scenarios including concurrent first-`PUT` and stale skill references)
- **Verdict**: Approved
