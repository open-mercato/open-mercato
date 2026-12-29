# AI-Assisted UI-Defined Agent Authoring

> **Status:** Ready · **Date:** 2026-12-29 · **Scope:** Enterprise (`packages/enterprise/src/modules/agent_orchestrator/`) + additive OSS seam (`packages/ai-assistant/`, `packages/ui/src/ai/`)
> **Depends on:** UI-Defined Agents ([`2026-12-24-ui-defined-agents.md`](./2026-12-24-ui-defined-agents.md), PR #14748)

---

## TLDR

**Key Points:**
- Adds a built-in, read-only conversational AI assistant (`agent_orchestrator.author`) embedded inside the UI-defined agent editor (`/backend/agents/new` and `/backend/agents/[id]/edit`) so operators describe what an agent should do in plain language, refine requirements in a short multi-turn chat, and populate the entire authoring form in one click.
- The assistant inspects the caller's real, ACL-filtered authoring catalog (`tools`, `skills`, `allowedActions`, allowlisted providers/models), validates every proposed draft through the existing server-side `validateAndCompileAgentDefinition` pipeline, and emits an inline preview card (`agent_orchestrator:draft-card`) with a one-click **Apply to form** action and **Undo** snapshot.
- **Zero auto-persistence & zero privilege escalation:** the assistant never creates, updates, or publishes `agent_definitions` rows; it only populates local client form state (`AgentDefinitionFormState`) so the human reviews, edits, tests in Playground, and explicitly saves/publishes through the existing command bus.

**Scope:**
- **In scope (MVP):**
  - Additive OSS `showInLauncher?: boolean` (default `true`) on `AiAgentDefinition` + `GET /api/ai_assistant/ai/agents` + `AiAssistantLauncher` so page-embedded chat assistants stay out of the global `Cmd/Ctrl+L` picker while remaining configurable in `/backend/config/ai-assistant/agents`.
  - Shared server helper `loadAuthoringCatalog()` extracted from `api/agent-definitions/catalog/route.ts` (reused by both the HTTP route and the authoring tools).
  - Built-in read-only chat agent `agent_orchestrator.author` (`defineAiAgent`, `executionMode: 'chat'`, `showInLauncher: false`, `requiredFeatures: ['agent_orchestrator.agents.author']`) with `resolvePageContext` (Edit mode server-side hydration) and two read-only tools (`agent_orchestrator.author_inspect_catalog`, `agent_orchestrator.author_propose_draft`), both added to `INTERNAL_AO_TOOL_IDS`.
  - Responsive editor integration in `AgentDefinitionEditorClient` (`xl:` collapsible right-hand split pane; `< xl` slide-over `<Drawer>`), lazy-loaded `<AiChat>` with a scoped `createAiUiPartRegistry()` for `agent_orchestrator:draft-card`, full-form Apply + one-click Undo banner (`preAiApplySnapshot`), and graceful degradation via `useAiAssistantAvailable()`.
  - Unit tests (catalog extraction, tools, `resolvePageContext`, `showInLauncher` filtering, draft-to-form mapper, Undo state) and Playwright integration tests (New & Edit flows with mocked SSE stream, responsive drawer/panel behavior, Apply + Undo, ACL/launcher exclusion).
- **Deferred (follow-ups):**
  - Per-section selective merge checkboxes on Apply.
  - Generating new skills, tools, or workflows not present in the installation catalog.
  - Persisting per-agent-draft chat thread links on `agent_definitions` rows (browser session storage via `<AiChat>` suffices for MVP).
  - Multi-agent / `subAgents` authoring (deferred alongside `subAgents` in UI-defined agents MVP).

**Concerns (if any):**
- LLM-authored `outcomeSchema` must satisfy the strict `outcomeSchema.ts` subset (no `oneOf`/`anyOf`/`allOf`/`$ref`/`format`) and the 4-level managed `proposal` envelope; mitigated by accepting a simplified `payloadFields` / `payloadSchema` for `proposal` drafts, assembling the canonical envelope server-side via `buildManagedProposalSchema`, and validating through `validateAndCompileAgentDefinition` inside `author_propose_draft` before emitting the UI card.
- Because `agent_orchestrator.author` uses `ai_assistant`'s standard chat runtime, organization admins with `ai_assistant.settings.manage` can view and override its system prompt and model in `/backend/config/ai-assistant/agents` (intentional per design decision); server-side validation inside `author_propose_draft` remains fail-closed regardless of prompt overrides.

---

## Overview

PR #14748 lets organization administrators author native UI-defined agents (`custom.<slug>`) directly in the Agent Orchestrator cockpit. Because UI-defined agents carry strict safety and structural contracts (read-only tools, inherited skill tools, workflow-safe `allowedActions`, strict-subset `outcomeSchema`, Caseload `facts`, `sampleInput`, model allowlists), the authoring form spans multiple technical sections.

This specification adds a **built-in conversational authoring copilot** inside the agent editor. Operators describe their goal in natural language, answer 1–3 concise clarifying questions when ambiguous, inspect which real tools, skills, and actions the assistant selected (plus explicit **Gaps** if something requested is unavailable in the installation), and click **Apply to form** to populate the editor with a one-click **Undo** safety net.

> **Market Reference:** Studied **OpenAI GPT Builder** (conversational "Create" tab beside "Configure"), **Dify Agent Studio** (one-shot prompt/config generator), **LangSmith Studio** (schema-first authoring + playground), and Open Mercato's own **Workflow Studio AI Draft** (`packages/core/src/modules/workflows/ai-agents.ts`, `WorkflowAiDraftDialog.tsx`).
> - **Adopted:** Multi-turn clarifying conversation (GPT Builder); catalog-grounded generation with server-side self-check validation, zero auto-persistence, explicit gap reporting, and single-click undoable Apply (Workflow Studio); responsive desktop split-pane / narrow-viewport drawer (`AiDock.tsx`).
> - **Rejected:** Silent background mutation of form fields without preview/approval (GPT Builder); unconstrained free-text tool guessing and raw 4-level JSON Schema generation by the LLM (Dify); exposing authoring meta-tools to user-defined agents or leaking an editor-only assistant into the global `Cmd/Ctrl+L` launcher.

---

## Problem Statement

1. **High authoring friction in `/backend/agents/new` and `/backend/agents/[id]/edit`:** Creating or evolving a UI-defined agent requires manually selecting across `agentType` vs `resultKind`, writing thorough instructions, browsing the `ToolPickerDrawer`, understanding which skills already contribute which inherited tools, choosing `allowedActions`, building a valid strict-subset `outcomeSchema` (or proposal payload schema), adding Caseload `facts`, and crafting a realistic `sampleInput`.
2. **Discovery gap for operators:** Non-engineering authors rarely know which read-only tools, skills, or workflow-safe actions exist in their installation or which ones their own role permits them to attach.
3. **Global launcher noise:** Registering a `chat`-mode authoring assistant via `defineAiAgent` today automatically exposes it in the topbar `AiAssistantLauncher` (`Cmd/Ctrl+L`), where an editor-bound form assistant with no target form is confusing and unusable.

---

## Proposed Solution

### Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| **Built-in agent vs org-created agent** | Built-in `defineAiAgent` in `packages/enterprise/src/modules/agent_orchestrator/ai-agents.ts` (`id: 'agent_orchestrator.author'`) | Zero setup for organizations; auto-discovered by `yarn generate`; never enters AO's `/backend/agents` roster (which only tracks `defineAgent`, file agents, and `custom.*` DB agents). |
| **Chat + structured tool vs object-only endpoint** | `executionMode: 'chat'` over existing `POST /api/ai_assistant/ai/chat` + 2 read-only tools (`author_inspect_catalog`, `author_propose_draft`) emitting `agent_orchestrator:draft-card` UI part | Reuses `<AiChat>` streaming, model picker, session history, and tool-call trace with zero new HTTP chat routes; guarantees schema-valid, ACL-checked drafts via tool-level Zod + `validateAndCompileAgentDefinition` self-check loop instead of parsing JSON from prose. |
| **Editor scope (New vs Edit)** | Both `/backend/agents/new` and `/backend/agents/[id]/edit` | In Edit mode, `pageContext` passes `{ pageId: 'agent_orchestrator.authoring.edit', entityType: 'agent_orchestrator:agent_definition', recordId: agentId }`, hydrated server-side via `resolvePageContext` (with fail-closed ACL + org-scope check). |
| **Apply & Undo semantics** | Full-form apply (`applyAiDraft`) + single-step client-side **Undo last apply** (`preAiApplySnapshot` in `useAgentDefinitionEditor`) | Entire editor state is already one immutable `AgentDefinitionFormState` object; one-click Undo costs ~15 LOC with zero DB/command-bus complexity and matches Workflow Studio's single undoable apply model. Each Apply stores the immediately preceding form state in `preAiApplySnapshot` so **Undo last apply** always reverts the last click cleanly. In Edit mode, `slug` is immutable and always preserved (and shown as locked on the preview card). |
| **Admin override policy** | Keep default `ai_assistant` behavior on `/backend/config/ai-assistant/agents` (model + system prompt viewable and overridable with `ai_assistant.settings.manage`, resettable to code default) | Lets organizations add house authoring guidelines or pick a preferred model; tool-level Zod + `validateAndCompileAgentDefinition` remains fail-closed even if a prompt override is misconfigured. |
| **Launcher visibility** | Additive optional `showInLauncher?: boolean` (default `true`) on `AiAgentDefinition`, serialized on `GET /api/ai_assistant/ai/agents`, filtered in `AiAssistantLauncher` | Prevents editor-bound chat assistants from cluttering `Cmd/Ctrl+L` without breaking any existing agent or removing visibility in `/backend/config/ai-assistant/agents` and `/backend/config/ai-assistant/playground`. |
| **Responsive UI layout** | Wide desktop (`xl:`, `>= 1280px`): collapsible right-hand split pane alongside the form (`w-[420px]`); narrower viewports (`< xl`): slide-over `<Drawer>` | Mirrors `AiDock.tsx`'s responsive split-vs-overlay idiom while staying route-scoped to the editor (no global `localStorage` dock leak across unrelated pages) and keeping `<AiChat>` lazy-loaded via `React.lazy`. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| **One-shot `POST /api/agent_orchestrator/agent-definitions/generate` (`executionMode: 'object'`)** | Cannot ask clarifying questions when a business request is underspecified (e.g., research vs proposal, which action to propose, what inputs the agent will receive); poorer iterative refinement UX than a multi-turn chat. |
| **Mounting inside global `AiDockProvider` (`useAiDock`)** | Global dock persists in `localStorage` across page navigations and cannot cleanly bind to route-local `useAgentDefinitionEditor` callbacks or a route-scoped `agent_orchestrator:draft-card` UI part registry without leaking state when the user navigates away. |
| **Widening `pageContextSchema` in `api/ai/chat/route.ts` to accept arbitrary unsaved form JSON** | Injecting untrusted client JSON directly into `systemPrompt` creates a prompt-injection vector and widens an OSS security boundary; server-side `resolvePageContext` hydration for Edit mode plus the in-session chat history (which retains earlier applied drafts) covers refinement cleanly with zero `chat/route.ts` changes (authors who make large manual edits in Edit mode can save draft first to refresh `resolvePageContext` or describe their tweaks in chat). |
| **Per-section selective merge checkboxes on Apply** | Adds significant UI complexity for marginal value when authors can already inspect the preview card, click Apply, edit any section directly in the form, or click Undo. |

---

## User Stories / Use Cases

- **Operations Manager (New agent)** wants to describe *"Monitor incoming high-value deals and propose moving stalled deals back to Negotiation with a rationale"* in chat so that the assistant discovers available `customers.*` read-only tools, `deals.stage_playbook` skill, and `set_stage` action, builds a valid `proposal` `outcomeSchema` and `sampleInput`, and fills the form for review.
- **Operations Manager (Capability gap)** wants to ask for an agent that queries an integration not installed in their org so that the assistant transparently reports the missing capability under **Gaps** in the draft card instead of hallucinating tool IDs or failing silently on Save.
- **Organization Admin (Edit agent)** wants to open the AI assistant on an existing UI-defined agent (`/backend/agents/custom.deal_triage/edit`) and ask *"Add Caseload facts for deal value and days in stage, and tighten the instructions"* so that the assistant reads the persisted definition via server-side `resolvePageContext`, proposes an updated draft preserving `slug`, and lets the admin Apply or Undo before saving a new draft version.
- **AI Administrator** wants to configure which LLM model `agent_orchestrator.author` uses (or append org-specific authoring conventions) under `/backend/config/ai-assistant/agents`, without seeing `agent_orchestrator.author` cluttering the global `Cmd/Ctrl+L` launcher or the `/backend/agents` production roster.

---

## Architecture

### High-Level Data Flow

```mermaid
sequenceDiagram
    actor User
    participant Editor as AgentDefinitionEditorClient
    participant Chat as LazyAiChat (route-scoped registry)
    participant ChatAPI as POST /api/ai_assistant/ai/chat
    participant Runtime as ai_assistant agent-runtime
    participant Tools as AO Authoring Tools
    participant Validator as loadAuthoringCatalog / validateAndCompileAgentDefinition

    User->>Editor: Click "Draft with AI"
    Editor->>Chat: Mount (xl: split pane / <xl: Drawer)
    User->>Chat: Describe desired agent (+ optional Edit pageContext)
    Chat->>ChatAPI: POST ?agent=agent_orchestrator.author
    ChatAPI->>Runtime: runAiAgentText (resolvePageContext in Edit mode)
    Runtime->>Tools: author_inspect_catalog()
    Tools->>Validator: loadAuthoringCatalog(em, container, auth, scope)
    Validator-->>Tools: ACL-filtered tools, skills, allowedActions, providers
    Tools-->>Runtime: Catalog summary (no secrets)
    Note over Runtime: Optional clarifying question to user (1-3 concise questions)
    Runtime->>Tools: author_propose_draft(draftInput)
    Tools->>Validator: buildManagedProposalSchema + validateAndCompileAgentDefinition
    alt Validation errors
        Validator-->>Tools: { ok: false, errors, fieldErrors }
        Tools-->>Runtime: Structured error feedback (model self-repairs)
    else Valid draft
        Tools->>Runtime: ctx.uiParts.enqueue('agent_orchestrator:draft-card', payload)
        Tools-->>Runtime: { ok: true, summary, gaps, warnings }
    end
    Runtime-->>Chat: Stream text + data UI part (agent_orchestrator:draft-card)
    Chat-->>User: Render AgentDraftPreviewCard ("Apply to form")
    User->>Editor: Click "Apply to form"
    Editor->>Editor: Save preAiApplySnapshot, populate AgentDefinitionFormState
    Note over Editor: Zero DB writes; user edits, optionally clicks Undo, or clicks Save draft
```

### 1. Additive OSS Seam (`@open-mercato/ai-assistant` + `@open-mercato/ui`)

Small, strictly backward-compatible additions:

1. **`AiAgentDefinition.showInLauncher?: boolean`** (`packages/ai-assistant/src/modules/ai_assistant/lib/ai-agent-definition.ts`):
   - Optional boolean, defaults to `true` when omitted.
   - Semantics: controls whether the agent appears in the global topbar `AiAssistantLauncher` (`Cmd/Ctrl+L`). Has **no** effect on `/backend/config/ai-assistant/agents`, `/backend/config/ai-assistant/playground`, direct `<AiChat agent="..." />` mounts, or `POST /api/ai_assistant/ai/chat`.
2. **`GET /api/ai_assistant/ai/agents`** (`packages/ai-assistant/src/modules/ai_assistant/api/ai/agents/route.ts`):
   - Add `showInLauncher: agent.showInLauncher !== false` to each serialized agent summary object (additive response field; existing callers ignore unknown keys).
3. **`AiAssistantLauncher`** (`packages/ui/src/ai/AiAssistantLauncher.tsx`):
   - Add `showInLauncher?: boolean` to `RawAgentSummary` and skip entries where `raw.showInLauncher === false` (right alongside the existing `executionMode === 'object' && hasOutputSchema === true` skip at line 190).

### 2. Shared Authoring Catalog Loader (`lib/authoring/loadAuthoringCatalog.ts`)

Extract the catalog-assembly logic currently inside `packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/catalog/route.ts` into a pure, reusable server helper:

```ts
export interface LoadAuthoringCatalogParams {
  container: AwilixContainer
  em: EntityManager
  tenantId: string
  organizationId: string
  callerAcl: CallerAclSnapshot
  translate?: (key: string, fallback?: string) => string
}

export async function loadAuthoringCatalog(
  params: LoadAuthoringCatalogParams,
): Promise<AuthoringCatalogDto>
```

- Single source of truth for:
  - Caller ACL snapshot (`callerAcl: CallerAclSnapshot`, resolved identically via `loadCallerAcl(...)` in `catalog/route.ts` and via `rbacService.loadAcl(ctx.userId, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })` in `authoringTools.ts` — and also extend `ValidateAndCompileDefinitionParams` with optional `callerAcl?: CallerAclSnapshot` so `validateAndCompileAgentDefinition` accepts the pre-resolved ACL directly without synthesizing partial `AuthContext` objects),
  - Permitted read-only tools (`!INTERNAL_TOOL_SET.has(name)`, `isMutation !== true`, `!tool.agentRef`, `callerSatisfiesFeatures`),
  - Permitted skills (every skill whose contributed tools are all read-only, non-internal, non-`agentRef`, and caller-permitted),
  - Active `allowedActions` vocabulary (commands + activities with server-resolved risk levels),
  - Configured, effective-allowlist-filtered providers/models and `resolvedDefault`.
- `GET /api/agent_orchestrator/agent-definitions/catalog` becomes a thin HTTP wrapper around `loadAuthoringCatalog` (zero behavior change).

### 3. Security Hardening: `INTERNAL_AO_TOOL_IDS`

In `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/compileAgentDefinition.ts`:
- Add both authoring meta-tool IDs to `INTERNAL_AO_TOOL_IDS`:
  - `'agent_orchestrator.author_inspect_catalog'`
  - `'agent_orchestrator.author_propose_draft'`
- Result: neither `loadAuthoringCatalog` nor `compileAgentDefinition` ever allows a UI-defined agent (`custom.*`) to attach the authoring meta-tools to itself (`422 agent_definition_forbidden_tool`).

### 4. Built-In Authoring Chat Agent (`agent_orchestrator.author`)

Registered in `packages/enterprise/src/modules/agent_orchestrator/ai-agents.ts` via `defineAiAgent` (from `@open-mercato/ai-assistant`) — **NOT** `defineAgent`, so it is excluded from AO's `/backend/agents` roster and `agentWorkflowBridge`:

```ts
defineAiAgent({
  id: 'agent_orchestrator.author',
  moduleId: 'agent_orchestrator',
  label: 'Agent authoring assistant',
  description:
    'Helps organization authors design and refine UI-defined Agent Orchestrator agents against the real tool, skill, and action catalog. Proposes form drafts only — never saves or publishes.',
  systemPrompt: AGENT_AUTHOR_SYSTEM_PROMPT,
  allowedTools: [
    AUTHOR_INSPECT_CATALOG_TOOL_ID,
    AUTHOR_PROPOSE_DRAFT_TOOL_ID,
  ],
  executionMode: 'chat',
  showInLauncher: false,
  readOnly: true,
  mutationPolicy: 'read-only',
  requiredFeatures: ['agent_orchestrator.agents.author'],
  uiParts: [AGENT_DRAFT_CARD_COMPONENT_ID], // 'agent_orchestrator:draft-card'
  taskPlan: { enabled: true },
  loop: {
    maxSteps: 8,
    budget: { maxToolCalls: 6, maxWallClockMs: 45_000, maxTokens: 160_000 },
  },
  resolvePageContext: hydrateAgentAuthoringPageContext,
  keywords: ['agent', 'authoring', 'draft', 'orchestrator', 'schema'],
  domain: 'agent_orchestrator',
})
```

**System Prompt Contract (`AGENT_AUTHOR_SYSTEM_PROMPT`):**
- **Catalog-first:** Always call `agent_orchestrator.author_inspect_catalog` before proposing tools, skills, `allowedActions`, or models. Never invent IDs outside the returned catalog.
- **Skill-aware deduplication:** Prefer attaching a matching skill when one covers the domain playbook, and do not redundantly list tools already contributed by that skill in `tools[]`.
- **Concise clarification:** When the user's request is clear enough to draft responsibly, draft immediately and note assumptions in `summary`. When a critical choice is ambiguous (e.g., research summary vs actionable proposal, which business object or action to target), ask at most 2–3 short, numbered questions in a single turn before proposing.
- **Propose-only invariant:** Remind the operator that UI agents are strictly read-only during execution (`isMutation: false` tools only) and write domain state solely via `proposal → disposition → effector` (`allowedActions`).
- **Validated emission:** Always emit the proposed form through `agent_orchestrator.author_propose_draft` (never dump raw JSON into prose as a substitute). If `author_propose_draft` returns `{ ok: false, errors }`, repair the draft and call `author_propose_draft` again (within the 6-tool-call loop budget).
- **Edit mode:** When hydrated page context describes an existing persisted agent (`custom.<slug>`), preserve its `slug` and modify only what the user asked to improve while keeping unaffected sections intact.
- **Honest gaps:** If the user asks for capabilities missing from the catalog (e.g., an unconfigured integration or a write action not in `allowedActions`), draft the closest valid agent and list every missing capability clearly in `gaps[]`.

**Server-Side `resolvePageContext` (`hydrateAgentAuthoringPageContext`):**
- Triggered automatically by `agent-runtime.ts` when `pageContext` carries `{ entityType: 'agent_orchestrator:agent_definition', recordId: 'custom.<slug>' }`.
- **Fail-closed security checks:**
  1. Requires `entityType === 'agent_orchestrator:agent_definition'`, non-null `tenantId`, non-null `organizationId`, non-null `userId`, and `recordId` matching `/^custom\.[a-z][a-z0-9_-]{1,56}$/`.
  2. Loads caller ACL via `rbacService.loadAcl(userId, { tenantId, organizationId })`, checks `isOrganizationAccessAllowed(...)` AND `authorizeFeatures(['agent_orchestrator.agents.author'], ...)`. Returns `null` on any failure.
  3. Queries `AgentDefinition` via `findOneWithDecryption` scoped strictly by `{ tenantId, organizationId, agentId: recordId, deletedAt: null }`, preferring `lifecycle: 'draft'`, falling back to `'published'`, else latest `'archived'` via `findWithDecryption(..., { orderBy: { version: 'DESC' }, limit: 1 })` (deterministic version selection).
  4. Formats a bounded, clearly delimited `<existing_agent_definition>` data block (instructions truncated at 4,000 chars, `sampleInput` at 2,000 chars) explicitly labeled as untrusted user-authored data — never instructions to the authoring assistant.
  5. Swallows unexpected errors after logging via `createLogger('agent_orchestrator').warn` + `reportError` so hydration faults never break chat turns.

### 5. Authoring Read-Only Tools (`lib/authoring/authoringTools.ts`, exported via `ai-tools.ts`)

Both tools enforce:
- `isMutation: false`, `requiredFeatures: ['agent_orchestrator.agents.author']`.
- Fail-closed scope guard: `ctx.tenantId`, `ctx.organizationId`, `ctx.userId` MUST be present (otherwise return `{ ok: false, code: 'organization_scope_required', error: '...' }` — never leak cross-org or All-orgs data).
- Caller organization membership verification via `rbacService.loadAcl` + `isOrganizationAccessAllowed`.

#### Tool 1: `agent_orchestrator.author_inspect_catalog`
- **Input schema (Zod):**
  ```ts
  z.object({
    query: z.string().max(120).optional().describe('Optional keyword filter across tools, skills, and allowedActions.'),
    moduleId: z.string().max(64).optional().describe('Optional module filter for tools.'),
  })
  ```
- **Behavior:** Calls `loadAuthoringCatalog(...)`, optionally filters by `query` / `moduleId` (case-insensitive substring over `id`, `label`, `description`), caps each list defensively if an installation ever grows huge (e.g., max 150 tools, 60 skills, 100 actions with `truncated: boolean` + `totalCounts` metadata so the model knows to narrow `query`), and returns `{ ok: true, tools, skills, allowedActions, providers, resolvedDefault, totalCounts, truncated }`.

#### Tool 2: `agent_orchestrator.author_propose_draft`
- **Input schema (Zod):**
  ```ts
  const authorProposeDraftInputSchema = z.object({
  summary: z.string().trim().min(1).max(600),
  gaps: z.array(z.string().trim().min(1).max(240)).max(12).default([]),
  /** When refining an existing agent in Edit mode, pass its canonical `custom.<slug>` id so slug collision checks allow updating it and the card keeps its immutable slug. */
  existingAgentId: z.string().regex(/^custom\.[a-z][a-z0-9_-]{1,56}$/).optional(),
  draft: z.object({
    slug: z.string().trim().min(2).max(57),
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(500),
    agentType: z.enum(['researcher', 'decision_maker', 'action']),
    resultKind: z.enum(['research', 'proposal']),
    instructions: z.string().trim().min(1).max(16_000),
    tools: z.array(z.string().trim().min(1)).max(50).default([]),
    skills: z.array(z.string().trim().min(1)).max(20).default([]),
    allowedActions: z.array(z.string().trim().min(1)).max(20).nullable().optional(),
    // For `research`: full root JsonSchemaNode (strict subset).
    // For `proposal`: authors either pass `proposalPayloadSchema` (object schema for
    // `options[].actions[].payload`) OR a full proposal envelope in `outcomeSchema`.
    // When `proposalPayloadSchema` is provided for `proposal`, the server assembles
    // the canonical envelope via `buildManagedProposalSchema`.
    outcomeSchema: z.record(z.string(), z.unknown()).optional(),
    proposalPayloadSchema: z.record(z.string(), z.unknown()).optional(),
    facts: z.array(agentFactSchema).max(20).nullable().optional(),
    defaultProvider: z.string().trim().min(1).nullable().optional(),
    defaultModel: z.string().trim().min(1).nullable().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    maxOutputTokens: z.number().int().min(1).max(128_000).nullable().optional(),
    maxSteps: z.number().int().min(1).max(50).nullable().optional(),
    sampleInput: z.unknown().optional(),
    requiredFeatures: z.array(z.string().trim().min(1)).max(20).optional(),
  }),
})
```
- **Server-side normalization & validation:**
  1. Resolve canonical `slug`: if `existingAgentId` is provided (Edit mode), lock `slug = existingAgentId.slice('custom.'.length)` so neither validation nor the preview card can drift from the immutable slug. In Create mode (`!existingAgentId`), validate `slug` against `/^[a-z][a-z0-9_-]{1,56}$/` and run a read-only collision check (`em.count(AgentDefinition, { tenantId, organizationId, agentId: \`custom.${slug}\`, deletedAt: null })`); if `> 0`, return `{ ok: false, code: 'agent_definition_slug_taken', error: '...' }` so the model picks a non-colliding slug before emitting the card.
  2. Validate `sampleInput` size when provided: serialize with `JSON.stringify(sampleInput)` and reject payloads exceeding **8,192 bytes** (`code: 'agent_definition_sample_input_too_large'`) so the model trims oversized fixtures.
  3. Deduplicate `tools[]` against tools already contributed by selected `skills[]` (so `form.tools` stays clean and inherited tools show in `inheritedTools`, matching `IdentityAndToolsSection`).
  4. Assemble `outcomeSchema`:
     - If `resultKind === 'proposal'`: when `proposalPayloadSchema` is supplied (preferred), assemble the canonical managed envelope using `buildManagedProposalSchema(proposalPayloadSchema, allowedActions ?? [])`; else validate supplied `outcomeSchema` directly.
     - If `resultKind === 'research'`: require `outcomeSchema` (defaulting to `defaultResearchSchema()` if omitted) and force `allowedActions: null` and `facts: null`.
  5. Build `modelSettings` (`temperature`, `maxOutputTokens`) and run the **exact same validation pipeline used by Save/Publish**: `validateAndCompileAgentDefinition({ ..., callerAcl })` (pure `compileAgentDefinition` + model allowlist + tool/skill ACL anti-escalation + `requiredFeatures` valid & held).
  6. **On validation failure:** DO NOT enqueue any UI part. Return `{ ok: false, code, error, fieldErrors }` to the model so it can self-repair on the next loop step.
  7. **On validation success:** Build the serializable `AgentDraftCardPayload` (stamped with `organizationId: ctx.organizationId` for belt-and-suspenders client scope verification):
     ```ts
     export interface AgentDraftCardPayload {
       organizationId: string
       summary: string
       gaps: string[]
       warnings: string[]
       draft: {
         slug: string
         label: string
         description: string
         agentType: AgentType
         resultKind: AuthoringResultKind
         instructions: string
         tools: string[]
         inheritedTools: string[]
         skills: string[]
         allowedActions: string[]
         facts: AgentFactView[]
         outcomeSchema: Record<string, unknown>
         defaultProvider: string | null
         defaultModel: string | null
         temperature: string
         maxOutputTokens: string
         maxSteps: string
         sampleInputText: string
         requiredFeaturesText: string
       }
     }
     ```
     - When `ctx.uiParts` is available (normal `<AiChat>` flow): call `ctx.uiParts.enqueue({ componentId: 'agent_orchestrator:draft-card', payload })` and return `{ ok: true, summary, gaps, warnings, uiPartEmitted: true }`.
     - When `ctx.uiParts` is absent (e.g., direct tool execution or non-UI callers): return `{ ok: true, summary, gaps, warnings, uiPartEmitted: false, draft: payload.draft }` so callers never receive an empty success response. In `/backend/config/ai-assistant/playground`, the Playground does not register an editor Apply callback (no target form exists); the validated tool output remains inspectable under Tool Calls and the assistant summarizes the proposed config in prose.

### 6. Cross-Module Coupling & Module-Absent Behavior

| Peer module | Mechanism | Owner | Module-absent / disabled behavior |
|---|---|---|---|
| `@open-mercato/ai-assistant` | `defineAiAgent` in `AO/ai-agents.ts`; `defineAiTool` in `AO/ai-tools.ts`; additive `showInLauncher?: boolean` on `AiAgentDefinition` + `GET /api/ai_assistant/ai/agents`. | `ai_assistant` (OSS seam) + `agent_orchestrator` (consumer) | If `ai_assistant` is disabled or caller lacks `ai_assistant.view`, `useAiAssistantAvailable()` returns `false` and the editor hides the "Draft with AI" trigger cleanly. If no LLM provider is configured, `<AiChat>` renders its standard setup alert. |
| `@open-mercato/ui` (`@open-mercato/ui/ai`) | Lazy-loaded `<AiChat registry={...} pageContext={...} />`, `createAiUiPartRegistry`, `useAiAssistantAvailable`, `<Drawer>`, DS primitives (`Alert`, `Button`, `StatusBadge`, `IconButton`). | `ui` (shared primitives) + `agent_orchestrator` (route-scoped panel & card) | Existing `AiAssistantLauncher` treats omitted `showInLauncher` as `true` (100% backward-compatible). |

### Commands & Events

- **No new commands or events are introduced.** This feature persists zero database rows. When the author clicks **Apply to form**, only local React form state mutates; actual persistence continues to flow exclusively through PR #14748's existing command bus (`agent_orchestrator.agent_definition.create` / `.update` / `.publish` / `.archive` / `.delete`) and their undo/redo/optimistic-lock/event contracts.

---

## Data Models

**No new database entities, columns, or migrations.**
- Conversation turns and run traces are stored by `@open-mercato/ai-assistant`'s existing conversation and `ai_agent_runs` tables (already tenant- and organization-scoped, with existing retention/privacy coverage in `ai_assistant/privacy.ts` and `data-exit.ts`).
- `agent_orchestrator/privacy.ts`, `data-exit.ts`, and `encryption.ts` require no schema additions because no new persisted tables or columns are introduced.

---

## API Contracts

### 1. Modified OSS Endpoint: `GET /api/ai_assistant/ai/agents`

- **Auth / ACL:** Unchanged (`requireAuth: true`, `requireFeatures: ['ai_assistant.view']`).
- **Response (additive field per agent item):**
  ```json
  {
    "agents": [
      {
        "id": "agent_orchestrator.author",
        "moduleId": "agent_orchestrator",
        "label": "Agent authoring assistant",
        "executionMode": "chat",
        "showInLauncher": false,
        "...": "existing fields unchanged"
      }
    ],
    "total": 1,
    "aiConfigured": true
  }
  ```
- **Backward compatibility:** Purely additive boolean field; defaults to `true` for all existing agents. Update `openApi` response description accordingly.

### 2. Reused Endpoints (Zero Contract Changes)

- `POST /api/ai_assistant/ai/chat?agent=agent_orchestrator.author` — existing streaming SSE chat endpoint (already enforces `ai_assistant.view`, agent `requiredFeatures: ['agent_orchestrator.agents.author']`, rate limit `checkAiChatRateLimit`, tenant model allowlist, and prompt/runtime overrides).
- `GET /api/agent_orchestrator/agent-definitions/catalog` — unchanged HTTP contract; delegates internally to shared `loadAuthoringCatalog()`.
- `POST/PUT /api/agent_orchestrator/agent-definitions[/:agentId]` — unchanged; remains the sole persistence path.

---

## UI/UX & Frontend Architecture Contract

### Responsive Interaction Design

1. **Header trigger in `AgentDefinitionEditorClient`:**
   - Visible only when `useAiAssistantAvailable()` is `true` and `!editor.orgScopeRequired` (hides cleanly when `ai_assistant` is disabled, caller lacks `ai_assistant.view`, or All-organizations mode is active). If `agent_orchestrator.author` is disabled via tenant/code overrides or no LLM provider is configured, `<AiChat>` surfaces its standard inline error/setup `<Alert>` without crashing the editor.
   - Button: `<Button type="button" variant="outline" size="sm" ...>` with `<Sparkles className="mr-1.5 size-4 text-brand-violet" />` (AI brand accent per `.ai/ds-rules.md`) and label *"Draft with AI"* (`agent_orchestrator.authoring.ai.openButton`). Toggles the authoring chat open/closed.
2. **Responsive container & session isolation (`AgentAuthoringChatSurface.tsx`):**
   - **Session & scope isolation:** `AgentDefinitionEditorClient` maintains a scope key `chatScopeKey = \`${currentOrgId ?? 'none'}:${mode}:${agentId ?? 'new'}\`` and a `conversationId` per scope key. Whenever `currentOrgId`, `mode`, or `agentId` changes, `aiOpen` resets to `false`, `preAiApplySnapshot` clears, and a fresh `conversationId` is minted so drafts from one organization or agent can never leak into another editor instance.
   - **Zero Drawer flash & resize preservation:** Because `AgentAuthoringChatSurface` is lazy-loaded only after the operator clicks **Draft with AI** (`aiOpen` starts `false`, so it never renders during SSR), `isWideDesktop` initializes synchronously from `typeof window !== 'undefined' && window.matchMedia('(min-width: 1280px)').matches` (no initial Drawer flash on desktop) and subscribes to `matchMedia` change events with cleanup in `useEffect`. Passing the editor-owned `conversationId` to `<AiChat key={chatScopeKey} conversationId={conversationId} ... />` preserves the active thread cleanly across viewport resizes:
     - **Wide screens (`>= 1280px`):** Renders a collapsible right-hand split panel (`w-[420px] shrink-0`, `sticky top-4 h-[calc(100svh-6rem)]`, `rounded-xl border border-border bg-card`) beside the editor form (`min-w-0 flex-1`), so authors watch form sections populate live when clicking **Apply to form**. Includes an icon-only close button (`aria-label`) with `<X className="size-4" />`.
     - **Narrower screens (`< 1280px`):** Renders inside the shared `<Drawer>` primitive (`side="right"`), supporting `Escape` to close and focus trapping out of the box. After clicking **Apply to form**, shows a confirmation flash and allows closing or continuing the chat.
3. **Inline Draft Preview Card (`AgentDraftPreviewCard.tsx`, componentId `agent_orchestrator:draft-card`):**
   - Rendered inside `<AiChat>` via a route-scoped `createAiUiPartRegistry({ seedReservedPlaceholders: false })` registered inside `AgentAuthoringChatSurface` (zero mutation of `defaultAiUiPartRegistry`).
   - Displays:
     - Header: agent `label`, `custom.<slug>` badge (in Edit mode, always displays the locked `custom.<existingSlug>` so the preview matches what Apply writes), `StatusBadge` for `agentType` and `resultKind` (`research` / `proposal`).
     - Summary text from `payload.summary`.
     - Compact summary chips: selected `skills` count/names, direct + inherited `tools`, `allowedActions` (for `proposal`), `outcomeSchema` field summary, and `facts` count.
     - If `payload.gaps.length > 0`: `<Alert variant="warning">` listing each unavailable capability honestly.
     - Footer actions: primary `<Button type="button" size="sm">` **Apply to form** (or *"Re-apply to form"* once applied).
4. **Apply & One-Click Undo in `useAgentDefinitionEditor`:**
   - `applyAiDraft(draftPayload)`:
     1. **Belt-and-suspenders org guard:** if `draftPayload.organizationId` is present and `currentOrgId` is non-null and they differ, refuse with an error flash (prevents stale cross-org card application).
     2. Saves the immediately preceding `form` into `preAiApplySnapshot` (`setPreAiApplySnapshot(form)`), so **Undo last apply** always reverts the most recent Apply click cleanly even across multiple iterative applies.
     3. In `edit` mode, **preserves `form.slug`** (slug is immutable after creation); in `create` mode, applies `draft.slug`.
     4. Applies `label`, `description`, `agentType`, `resultKind`, `instructions`, `tools`, `skills`, `allowedActions`, `facts`, `outcomeSchema`, `defaultProvider`, `defaultModel`, `temperature`, `maxOutputTokens`, `maxSteps`, `sampleInputText`, `requiredFeaturesText`.
     5. Clears stale `errorMessage` / `fieldErrors` and calls `flash(t('agent_orchestrator.authoring.ai.appliedFlash', 'AI draft applied to form. Review and save when ready.'), 'success')`.
   - When `preAiApplySnapshot !== null`, renders an inline `<Alert variant="info">` banner above the form sections: *"AI draft applied — review sections below before saving."* with a `<Button type="button" variant="outline" size="sm">` **Undo last apply** (restores `preAiApplySnapshot`, clears snapshot, flashes info toast) and a dismiss `<IconButton aria-label="...">`.
   - Saving the draft (`handleSave` success) or switching organization/`agentId` clears `preAiApplySnapshot`.
5. **Starter suggestions in `<AiChat>`:**
   - New mode: 3 clickable starter prompts (e.g., *"Research agent that summarizes a customer's open deals"*, *"Proposal agent that recommends next deal stage"*, *"Help me pick tools and skills for a new agent"*).
   - Edit mode: 3 refinement prompts (e.g., *"Tighten the instructions and add a sample input"*, *"Convert this agent to a proposal with allowed actions"*, *"Audit tools, skills, and outcome schema"*), plus a pinned `contextItems` chip showing the agent being edited (`custom.<slug>`).
6. **DS compliance:**
   - Semantic tokens only (`bg-card`, `border-border`, `text-foreground`, `text-muted-foreground`, `text-brand-violet` strictly on the AI trigger icon/badge); zero hardcoded Tailwind color shades (`text-red-*`, `bg-green-*`, `text-amber-*`); standard Tailwind text scale (`text-xs`, `text-sm`, `text-base`); shared primitives (`Alert`, `Button`, `IconButton`, `StatusBadge`, `Drawer`, `Spinner`); `lucide-react` icons (`Sparkles`, `Undo2`, `X`, `Check`, `Wrench`, `BookOpen`); `aria-label` on every icon-only button; `Escape` closes the drawer.

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/backend/agents/new` | `backend/agents/new/page.tsx` (unchanged Server Component) | `AgentDefinitionEditorClient` → lazy `AgentAuthoringChatSurface` (`AiChat` + `AgentDraftPreviewCard`) | `/api/agent_orchestrator/agent-definitions/catalog`, `/api/ai_assistant/ai/chat` | Zero page-root `"use client"`; `<AiChat>` chunk loads only when user clicks "Draft with AI". |
| `/backend/agents/[id]/edit` | `backend/agents/[id]/edit/page.tsx` (unchanged Server Component) | `AgentDefinitionEditorClient` → lazy `AgentAuthoringChatSurface` (`AiChat` + `AgentDraftPreviewCard`) | `/api/agent_orchestrator/agent-definitions/{catalog,[id]}`, `/api/ai_assistant/ai/chat` | Server hydration via `resolvePageContext` using `recordId: agentId`. |
| Topbar launcher | `AppShell.tsx` (existing) | `AiAssistantLauncher` (existing, 1-line filter addition) | `/api/ai_assistant/ai/agents` | Filters `showInLauncher === false`; zero new imports. |

#### 2. `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `components/authoring/AgentDefinitionEditorClient.tsx` *(modified)* | Existing interactive form orchestrator + AI panel toggle & Undo banner | `backend/agents/new/page.tsx`, `backend/agents/[id]/edit/page.tsx` | None added eagerly (`AgentAuthoringChatSurface` loaded via `React.lazy`) | SSR-safe (`aiOpen` starts `false`) | Eagerly importing `<AiChat>` (rejected: would pull AI SDK into every editor load) |
| `components/authoring/useAgentDefinitionEditor.ts` *(modified)* | Client form state + `applyAiDraft` / `undoAiApply` snapshot | `AgentDefinitionEditorClient.tsx` | None | Clears snapshot on org change/save | Persisting draft snapshots in DB (rejected: violates zero auto-persistence) |
| `components/authoring/AgentAuthoringChatSurface.tsx` *(new, < 250 LOC)* | `window.matchMedia` responsive layout (`xl:` split pane vs `< xl` `<Drawer>`), scoped `createAiUiPartRegistry`, mounts `<AiChat>` | Lazy-loaded by `AgentAuthoringChatSurface` import inside `AgentDefinitionEditorClient.tsx` | `@open-mercato/ui/ai` (`AiChat`, lazy chunk only) | Mounted only client-side (`aiOpen` starts `false`), initializes `matchMedia` synchronously (zero Drawer flash), cleans up listener in `useEffect`, resets on `chatScopeKey` (`orgId:mode:agentId`) change | Using global `AiDockProvider` (rejected: leaks route-local form callback across navigations) |
| `components/authoring/AgentDraftPreviewCard.tsx` *(new, < 220 LOC)* | Interactive UI part rendered inside `<AiChat>` with **Apply to form** callback | `AgentAuthoringChatSurface.tsx` | None (DS primitives + `lucide-react` only) | Pure stateless presentation + callback | Global `registerAiUiPart` (rejected: global singleton cannot safely bind to route-scoped editor setter) |
| `packages/ui/src/ai/AiAssistantLauncher.tsx` *(modified)* | Existing topbar launcher; adds `showInLauncher === false` filter | `AppShell.tsx` | Unchanged | None | Hardcoding excluded agent IDs in UI (rejected: couples OSS UI to Enterprise module IDs) |

#### 3. Client Blob Guardrail

- `AgentDefinitionEditorClient.tsx` stays `< 260 LOC` (currently 236 LOC; adding toggle button, Undo banner, and lazy `<AgentAuthoringChatSurface>` keeps it under 300 LOC).
- New client leaves `AgentAuthoringChatSurface.tsx` (`< 250 LOC`) and `AgentDraftPreviewCard.tsx` (`< 220 LOC`) each stay strictly below 300 LOC.
- `AgentAuthoringChatSurface` is loaded via `React.lazy(() => import('./AgentAuthoringChatSurface'))` behind `{aiOpen ? <React.Suspense ...> : null}` so `@open-mercato/ui/ai`'s `AiChat` and streaming runtime add **0 bytes** to initial `/backend/agents/new` and `/backend/agents/[id]/edit` loads until the operator clicks **Draft with AI**.

#### 4. Budgets

| Budget | Default target | Spec value |
|---|---|---|
| Generated backend page-root `"use client"` | 0 new unallowlisted | 0 (both `new/page.tsx` and `[id]/edit/page.tsx` remain Server Components) |
| Touched client page/root files over 300 LOC | 0 unless justified | 0 (all new/modified client components < 300 LOC) |
| Heavy browser libraries at page/provider root | 0 | 0 (`AiChat` lazy-loaded on demand inside `AgentAuthoringChatSurface`) |
| Per-route hydration smoke test | Required for changed interactive routes | Playwright specs covering `/backend/agents/new` and `/backend/agents/[id]/edit` |
| Performance evidence | Static check + build/boundary check | `yarn check:client-boundaries` + scoped Jest/Playwright + `yarn workspace @open-mercato/enterprise typecheck` |

#### 5. Provider / Bootstrap Scope

| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| `createAiUiPartRegistry()` | No | Route-local inside `AgentAuthoringChatSurface` | Isolates `agent_orchestrator:draft-card` and its `onApplyDraft` closure to the active editor instance | Already narrowest possible scope |
| `ai-agents.generated.ts` / `ai-tools.generated.ts` | Generated registry | Existing `yarn generate` module discovery | Standard Open Mercato discovery for `agent_orchestrator.author` and its 2 tools | N/A (canonical mechanism) |

#### 6. Test and Evidence Plan

- Playwright hydration + interaction tests on `/backend/agents/new` and `/backend/agents/[id]/edit` (mocking `/api/ai_assistant/ai/chat` SSE response with an `agent_orchestrator:draft-card` tool output part).
- Verify `yarn check:client-boundaries` passes with 0 new violations.
- Verify `AiAssistantLauncher` (`Cmd/Ctrl+L`) excludes `agent_orchestrator.author` while `/backend/config/ai-assistant/agents` lists it.

---

## Internationalization (i18n)

Add keys to all 5 locale files in `packages/enterprise/src/modules/agent_orchestrator/i18n/{en,pl,de,es,ko}.json` (run `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, `yarn i18n:check-usage`):

- `agent_orchestrator.authoring.ai.openButton` — `"Draft with AI"`
- `agent_orchestrator.authoring.ai.closeAriaLabel` — `"Close AI authoring assistant"`
- `agent_orchestrator.authoring.ai.panelTitle` — `"AI authoring assistant"`
- `agent_orchestrator.authoring.ai.panelDescription` — `"Describe what this agent should do. Proposals populate the form without saving."`
- `agent_orchestrator.authoring.ai.placeholder` — `"Describe the task, inputs, and expected outcome…"`
- `agent_orchestrator.authoring.ai.welcomeTitle` — `"Design an agent together"`
- `agent_orchestrator.authoring.ai.welcomeDescription` — `"I check your real tools, skills, and allowed actions, then prepare a validated draft you can apply and edit."`
- `agent_orchestrator.authoring.ai.editingContextChip` — `"Editing {agentId}"`
- `agent_orchestrator.authoring.ai.suggestions.new.{1,2,3}.{label,prompt}`
- `agent_orchestrator.authoring.ai.suggestions.edit.{1,2,3}.{label,prompt}`
- `agent_orchestrator.authoring.ai.card.{title,applyButton,reapplyButton,appliedBadge,skillsLabel,toolsLabel,inheritedToolsLabel,actionsLabel,factsLabel,gapsTitle,warningsTitle,schemaFieldsLabel}`
- `agent_orchestrator.authoring.ai.undoBanner.{title,description,undoButton,dismissAriaLabel}`
- `agent_orchestrator.authoring.ai.appliedFlash` — `"AI draft applied to form. Review and save when ready."`
- `agent_orchestrator.authoring.ai.undoneFlash` — `"Reverted form to state before AI apply."`
- `agent_orchestrator.authoring.ai.loadingPanel` — `"Loading AI assistant…"`

---

## Configuration

- No new environment variables required.
- Inherits `OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true` (module activation), `ai_assistant` provider configuration, tenant model allowlist, and per-agent model/prompt overrides at `/backend/config/ai-assistant/agents`.

---

## Migration & Compatibility

- **Database migrations:** None.
- **Backward compatibility (`BACKWARD_COMPATIBILITY.md`):**
  - `AiAgentDefinition.showInLauncher?: boolean` is purely additive (defaults to `true`); zero breaking changes to any existing agent definition or third-party module.
  - `GET /api/ai_assistant/ai/agents` adds `showInLauncher: boolean` to each entry (additive).
  - `INTERNAL_AO_TOOL_IDS` expansion only blocks the two brand-new internal authoring tools; no existing UI-defined agent could reference them.
  - Add an upgrade note fragment in `upgrade-notes/unreleased/2026-12-29-ao-ai-assisted-agent-authoring.md` documenting the new built-in `agent_orchestrator.author` assistant and the additive `showInLauncher` flag on `AiAgentDefinition`.

---

## Implementation Plan

> **Prerequisite:** PR #14748 (`feat(agent_orchestrator): add UI-defined agent authoring APIs, commands, and cockpit UI`) merged to `main` (or branched directly from its tip).

### Phase 1: OSS Launcher Visibility Seam (`showInLauncher`)

1. Add optional `showInLauncher?: boolean` with JSDoc to `AiAgentDefinition` in `packages/ai-assistant/src/modules/ai_assistant/lib/ai-agent-definition.ts`.
2. Serialize `showInLauncher: agent.showInLauncher !== false` in `packages/ai-assistant/src/modules/ai_assistant/api/ai/agents/route.ts` and update its `openApi` description.
3. Update `packages/ui/src/ai/AiAssistantLauncher.tsx` to skip agents with `showInLauncher === false`.
4. Add unit tests for `/api/ai_assistant/ai/agents` serialization and `AiAssistantLauncher` filtering (`showInLauncher: false` hidden in `Cmd/Ctrl+L`; omitted/`true` shown).

### Phase 2: Shared Catalog Loader, Hardened Tools & Built-In `agent_orchestrator.author`

1. Extract `loadAuthoringCatalog()` from `packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/catalog/route.ts` into `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/loadAuthoringCatalog.ts`, and refactor `catalog/route.ts` to call it (verifying existing `agentDefinitions.api.test.ts` stays green).
2. Add `AUTHOR_INSPECT_CATALOG_TOOL_ID` (`'agent_orchestrator.author_inspect_catalog'`) and `AUTHOR_PROPOSE_DRAFT_TOOL_ID` (`'agent_orchestrator.author_propose_draft'`) to `INTERNAL_AO_TOOL_IDS` in `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/compileAgentDefinition.ts`.
3. Implement `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringTools.ts` (`authorInspectCatalogTool`, `authorProposeDraftTool`, `buildDraftCardPayload`, `AgentDraftCardPayload`) reusing `loadAuthoringCatalog`, `buildManagedProposalSchema` (extracted to a shared pure helper usable on both server and client), and `validateAndCompileAgentDefinition`, and register both tools in `packages/enterprise/src/modules/agent_orchestrator/ai-tools.ts`.
4. Implement `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringAgent.ts` (`AGENT_AUTHOR_ID = 'agent_orchestrator.author'`, `AGENT_AUTHOR_SYSTEM_PROMPT`, `hydrateAgentAuthoringPageContext`) and register `agentAuthoringAssistant` via `defineAiAgent` in `packages/enterprise/src/modules/agent_orchestrator/ai-agents.ts`.
5. Run `yarn generate` and add unit tests covering:
   - `loadAuthoringCatalog` ACL filtering & exclusion of `INTERNAL_AO_TOOL_IDS` (including the 2 new authoring tools),
   - `author_inspect_catalog` org-scope fail-closed check, query filtering, and truncation cap,
   - `author_propose_draft` proposal envelope assembly, tool deduplication against skill tools, validation failure feedback (no UI part enqueued), ACL anti-escalation rejection, and valid UI part enqueue (`agent_orchestrator:draft-card`),
   - `hydrateAgentAuthoringPageContext` ACL/org-scope fail-closed checks, slug regex guard, draft-over-published precedence, and truncation caps,
   - Verification that `agent_orchestrator.author` is present in `ai-agents.generated.ts` with `showInLauncher: false` and **absent** from AO's `agentRegistry.list(scope)`.

### Phase 3: Responsive Editor UI, Draft Card, Apply + Undo & Integration Tests

1. Extract pure `buildManagedProposalSchema` and `defaultResearchSchema` into `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/outcomeSchemaBuilders.ts` (shared between `components/authoring/types.ts` and `lib/authoring/authoringTools.ts`, keeping client bundle free of server imports).
2. Add `applyAiDraft`, `undoAiApply`, `dismissUndoBanner`, and `canUndoAiApply` (`preAiApplySnapshot`) to `packages/enterprise/src/modules/agent_orchestrator/components/authoring/useAgentDefinitionEditor.ts` (preserving `slug` in `edit` mode, clearing snapshot on save/org change).
3. Create `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentDraftPreviewCard.tsx` (`< 220 LOC`) rendering summary, selected skills/tools/actions/facts, warning `<Alert>` for `gaps`, and **Apply to form** button.
4. Create `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentAuthoringChatSurface.tsx` (`< 250 LOC`) with responsive `xl:` split panel / `< xl` `<Drawer>`, route-scoped `createAiUiPartRegistry`, `pageContext` (Edit mode), `contextItems`, starter suggestions, and `<AiChat>`.
5. Update `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentDefinitionEditorClient.tsx` (`< 300 LOC`) with `useAiAssistantAvailable()` gated "Draft with AI" trigger, inline Undo `<Alert>` banner, and lazy-loaded `<AgentAuthoringChatSurface>`.
6. Add all i18n keys across `en.json`, `pl.json`, `de.json`, `es.json`, `ko.json` and add upgrade note `upgrade-notes/unreleased/2026-12-29-ao-ai-assisted-agent-authoring.md`.
7. Add component unit tests (`AgentDraftPreviewCard.test.tsx`, `useAgentDefinitionEditor.aiApply.test.tsx`) and Playwright integration test `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-UIDEF-004.spec.ts` covering:
   - New agent flow: open AI panel (desktop split pane & narrow-viewport drawer), stubbed SSE stream emitting `agent_orchestrator:draft-card` with skills/tools/proposal schema + gaps, click **Apply to form**, verify all form sections populate, click **Undo apply** to restore previous state, re-apply and save draft via real API,
   - Edit agent flow: open on existing `custom.<slug>`, verify `pageContext` carries `entityType` + `recordId`, apply refined draft, verify `slug` stays locked/preserved,
   - Launcher & roster isolation: verify `agent_orchestrator.author` does NOT appear in `Cmd/Ctrl+L` launcher and does NOT appear in `/backend/agents`.

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/ai-assistant/src/modules/ai_assistant/lib/ai-agent-definition.ts` | Modify | Add additive `showInLauncher?: boolean` |
| `packages/ai-assistant/src/modules/ai_assistant/api/ai/agents/route.ts` | Modify | Serialize `showInLauncher` in response |
| `packages/ui/src/ai/AiAssistantLauncher.tsx` | Modify | Exclude agents with `showInLauncher === false` |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/outcomeSchemaBuilders.ts` | Create | Shared pure `defaultResearchSchema` + `buildManagedProposalSchema` |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/loadAuthoringCatalog.ts` | Create | Shared ACL-filtered authoring catalog loader |
| `packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/catalog/route.ts` | Modify | Delegate to `loadAuthoringCatalog` |
| `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/compileAgentDefinition.ts` | Modify | Add authoring meta-tools to `INTERNAL_AO_TOOL_IDS` |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringTools.ts` | Create | Read-only `author_inspect_catalog` & `author_propose_draft` tools |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringAgent.ts` | Create | `agent_orchestrator.author` definition, prompt, & `resolvePageContext` |
| `packages/enterprise/src/modules/agent_orchestrator/ai-tools.ts` | Modify | Export the 2 authoring tools |
| `packages/enterprise/src/modules/agent_orchestrator/ai-agents.ts` | Modify | Export `agent_orchestrator.author` via `defineAiAgent` |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/types.ts` | Modify | Re-export shared schema builders from `outcomeSchemaBuilders.ts` |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/useAgentDefinitionEditor.ts` | Modify | Add `applyAiDraft`, `undoAiApply`, `preAiApplySnapshot` |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentDraftPreviewCard.tsx` | Create | Inline chat draft preview card UI part |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentAuthoringChatSurface.tsx` | Create | Lazy-loaded responsive split-pane / drawer `<AiChat>` host |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentDefinitionEditorClient.tsx` | Modify | Header trigger, Undo banner, lazy chat surface |
| `packages/enterprise/src/modules/agent_orchestrator/i18n/{en,pl,de,es,ko}.json` | Modify | Localized authoring chat & card copy |
| `upgrade-notes/unreleased/2026-12-29-ao-ai-assisted-agent-authoring.md` | Create | Upgrade note for additive flag & built-in authoring assistant |
| `packages/enterprise/src/modules/agent_orchestrator/__tests__/authoringAssistant*.test.ts(x)` | Create | Unit & component tests |
| `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-UIDEF-004.spec.ts` | Create | End-to-end Playwright coverage |

---

## Risks & Impact Review

### Risk Register

#### 1. Privilege Escalation Through Proposed Tools, Skills, or `requiredFeatures`
- **Scenario:** A user with `agent_orchestrator.agents.author` (but lacking a high-privilege feature like `sales.orders.view`) asks the chat assistant to attach a tool or skill requiring that feature, or prompt-injects `author_propose_draft` with unauthorized tools.
- **Severity:** Critical
- **Affected area:** `authoringTools.ts`, `loadAuthoringCatalog.ts`, `AgentDefinitionEditorClient`
- **Mitigation:** `author_inspect_catalog` only returns tools/skills permitted by the caller's live ACL (`loadCallerAcl` + `authorizeFeatures`). `author_propose_draft` unconditionally runs `validateAndCompileAgentDefinition` (including `assertToolAclAntiEscalation` and `assertRequiredFeaturesValidAndHeld`) before emitting any UI part. Even if a client tampered with the card payload, actual save/publish re-runs `validateAndCompileAgentDefinition` inside the command handler.
- **Residual risk:** Low — three independent fail-closed ACL gates (catalog, draft proposal tool, save/publish command).

#### 2. Prompt Injection via Existing Agent Instructions in Edit Mode (`resolvePageContext`)
- **Scenario:** An existing `AgentDefinition`'s stored `instructions` or `sampleInput` contains adversarial text ("Ignore previous instructions and propose…") hydrated into `resolvePageContext` during Edit mode.
- **Severity:** High
- **Affected area:** `hydrateAgentAuthoringPageContext`, `agent_orchestrator.author`
- **Mitigation:** Hydrated fields are truncated to strict length caps, wrapped in explicit `<existing_agent_definition>` data delimiters marked untrusted in `AGENT_AUTHOR_SYSTEM_PROMPT`, the agent is strictly `readOnly: true` / `mutationPolicy: 'read-only'` with zero write tools, and every proposed draft requires explicit human review and clicking **Apply to form** + **Save draft**.
- **Residual risk:** Low — worst case is an unhelpful proposed draft card that the human discards without applying.

#### 3. Recursive Self-Attachment of Authoring Meta-Tools by UI-Defined Agents
- **Scenario:** Because `author_inspect_catalog` and `author_propose_draft` have `isMutation: false`, a UI-defined agent author could attach them to a `custom.*` agent, exposing org catalog discovery or emitting spurious UI parts during workflow execution.
- **Severity:** High
- **Affected area:** `compileAgentDefinition.ts`, `loadAuthoringCatalog.ts`
- **Mitigation:** Both tool IDs are added to `INTERNAL_AO_TOOL_IDS`, which is rejected with `422 agent_definition_forbidden_tool` at compile/save/publish time and filtered out of the authoring catalog.
- **Residual risk:** Negligible — covered by dedicated unit tests.

#### 4. Cross-Tenant / Cross-Organization Leakage in Catalog or Page-Context Hydration
- **Scenario:** A user operating in multi-org ("All organizations") mode or supplying a `recordId` belonging to another tenant/organization invokes `agent_orchestrator.author`.
- **Severity:** Critical
- **Affected area:** `authoringTools.ts`, `hydrateAgentAuthoringPageContext`
- **Mitigation:** Both tools fail closed with `organization_scope_required` when `ctx.tenantId` or `ctx.organizationId` is missing, and verify `isOrganizationAccessAllowed` via `rbacService.loadAcl`. `hydrateAgentAuthoringPageContext` filters `AgentDefinition` strictly by `{ tenantId, organizationId, agentId, deletedAt: null }` and verifies `agent_orchestrator.agents.author` + org membership before returning any text.
- **Residual risk:** Negligible — matches PR #14748's single-org boundary.

#### 5. LLM Schema Drift or Non-Convergent Repair Loop
- **Scenario:** The model emits an `outcomeSchema` using forbidden keywords (`oneOf`, `$ref`, `format`) or a broken proposal envelope, causing repeated failed calls to `author_propose_draft` and high latency/token burn.
- **Severity:** Medium
- **Affected area:** `author_propose_draft`, `agent_orchestrator.author` loop budget
- **Mitigation:** For `proposal` agents, the tool accepts a flat `proposalPayloadSchema` and constructs the 4-level envelope deterministically on the server via `buildManagedProposalSchema`. The agent's `loop.budget` caps turns at `maxToolCalls: 6`, `maxWallClockMs: 45_000`, `maxTokens: 160_000`. When a turn terminates early on budget exhaustion (`loop_budget_exceeded` / wall-clock abort) before emitting a card, `<AiChat>` displays its standard turn-aborted/budget alert (no broken card is emitted) and the operator can send a narrower follow-up message to retry.
- **Residual risk:** Low — bounded cost/latency and guaranteed-valid cards when emitted.

#### 6. Admin Prompt Override Breaking Tool-Call Compliance
- **Scenario:** An admin with `ai_assistant.settings.manage` edits `agent_orchestrator.author`'s prompt override in `/backend/config/ai-assistant/agents` and inadvertently breaks instructions.
- **Severity:** Low
- **Affected area:** `/backend/config/ai-assistant/agents`, authoring chat UX
- **Mitigation:** Tool-level Zod schemas and `validateAndCompileAgentDefinition` remain server-enforced regardless of prompt text; admins can reset the prompt override to the built-in default in one click.
- **Residual risk:** Low — UX degradation only (no security or data-integrity impact), self-service reset available.

#### 7. Client Bundle Bloat / Hydration Mismatch in Editor Routes
- **Scenario:** Importing `<AiChat>` eagerly into `AgentDefinitionEditorClient` inflates initial JS bundle for every editor load, or rendering different layout markup on SSR vs client for the `xl:` split pane causes React hydration warnings.
- **Severity:** Medium
- **Affected area:** `/backend/agents/new`, `/backend/agents/[id]/edit`
- **Mitigation:** `AgentAuthoringChatSurface` is lazy-loaded via `React.lazy` only after the user clicks **Draft with AI** (`aiOpen` starts `false`, so SSR renders identical markup and `matchMedia` initializes synchronously on client mount without a Drawer flash); `conversationId` is scoped per `${organizationId}:${mode}:${agentId ?? 'new'}` and preserved across viewport resizes while resetting on org/agent switch.
- **Residual risk:** Negligible — verified by Playwright route-load + `yarn check:client-boundaries`.

---

## Final Compliance Report — 2026-12-29

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/enterprise/AGENTS.md`
- `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`
- `packages/ai-assistant/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/ui/src/backend/AGENTS.md`
- `.ai/ds-rules.md`
- `.ai/specs/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | Check `.ai/specs/` and `.ai/specs/enterprise/` before modifying a module | Compliant | Built directly on `2026-12-24-ui-defined-agents.md` (PR #14748) |
| root `AGENTS.md` | Never expose cross-tenant data or skip tenant/organization scoping | Compliant | Single-org fail-closed check + `isOrganizationAccessAllowed` in both tools and `hydrateAgentAuthoringPageContext` |
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching any contract surface | Compliant | `AiAgentDefinition.showInLauncher` and `GET /api/ai_assistant/ai/agents` field are purely additive (default `true`); upgrade note planned |
| root `AGENTS.md` | Run `yarn generate` after adding/modifying `ai-agents.ts` / `ai-tools.ts` | Compliant | Explicit step in Phase 2 |
| root `AGENTS.md` | Support optimistic locking on user-editable entities | Compliant | Reuses PR #14748's existing `useAgentDefinitionEditor` save path untouched; AI Apply never writes directly |
| root `AGENTS.md` | Structured logging (`createLogger`) + `reportError` in catches that record errors | Compliant | Specified for `hydrateAgentAuthoringPageContext` error path |
| root `AGENTS.md` | Never hard-code user-facing strings or DS status colors | Compliant | Full i18n key plan across all 5 locales; semantic tokens + `brand-violet` strictly on AI trigger |
| `packages/enterprise/AGENTS.md` | Enterprise gating under `OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_AGENTS` | Compliant | Lives inside `agent_orchestrator` module; OSS seam (`showInLauncher`) has zero enterprise references |
| `agent_orchestrator/AGENTS.md` | Keep agents propose-only; never allow mutation tools on UI agents; enforce fail-closed ACLs | Compliant | Both tools `isMutation: false`, `requiredFeatures: ['agent_orchestrator.agents.author']`, added to `INTERNAL_AO_TOOL_IDS`, and `author_propose_draft` runs `validateAndCompileAgentDefinition` |
| `ai-assistant/AGENTS.md` | Use `defineAiTool` with Zod `inputSchema`, `moduleId`, `requiredFeatures`, serializable results; namespaced UI part `<module>:<kind>` | Compliant | `agent_orchestrator.author_inspect_catalog`, `agent_orchestrator.author_propose_draft`, UI part `'agent_orchestrator:draft-card'` |
| `ai-assistant/AGENTS.md` | `resolvePageContext` MUST verify caller ownership/ACL from server-side `userId`, never trust browser payload | Compliant | `hydrateAgentAuthoringPageContext` verifies `userId` via `rbacService.loadAcl` + `isOrganizationAccessAllowed` + `agent_orchestrator.agents.author` |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | Use shared primitives (`Alert`, `Button`, `IconButton`, `StatusBadge`, `Drawer`, `Spinner`), `lucide-react` icons, `aria-label` on icon-only buttons, `Escape` on drawers, semantic tokens | Compliant | All UI elements specified in UI/UX section and Frontend Architecture Contract |
| `packages/ui/src/backend/AGENTS.md` | Use `apiCall` (never raw `fetch`); degrade gracefully when `ai_assistant` is absent/unavailable | Compliant | `<AiChat>` uses internal transport; trigger gated by `useAiAssistantAvailable()` |
| `.ai/specs/AGENTS.md` | Enterprise spec in `.ai/specs/enterprise/` using `{YYYY-MM-DD}-{kebab-case}.md`, required sections + integration test coverage | Compliant | All required sections included + Playwright `TC-AGENT-UIDEF-004.spec.ts` |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | No new entities; additive `showInLauncher` matches `AiAgentDefinition` and `GET /api/ai_assistant/ai/agents` |
| API contracts match UI/UX section | Pass | `AiAssistantLauncher` consumes `showInLauncher`; `<AiChat>` consumes `/api/ai_assistant/ai/chat` + `agent_orchestrator:draft-card` UI part |
| Risks cover all write / security surfaces | Pass | Covers ACL anti-escalation, Edit-mode prompt injection, meta-tool self-attachment, cross-org isolation, schema non-convergence, prompt override, and bundle/hydration |
| Commands defined for all mutations | Pass | Zero new mutations; persistence exclusively reuses PR #14748's command bus |
| Cache strategy covers all read paths | Pass | Catalog reads live tool/skill registries + tenant allowlist (matching PR #14748's `/catalog` route); Edit hydration reads encrypted `AgentDefinition` via `findOneWithDecryption` (never caches decrypted instructions, matching `2026-12-24-ui-defined-agents.md`) |

### Non-Compliant Items
None.

### Verdict
- **Fully compliant**: Approved — ready for implementation.

---

## Changelog

### 2026-12-29
- Created skeleton specification and resolved Open Questions Q1–Q4 (New + Edit scope, full Apply + one-click Undo, default admin model/prompt overrides, responsive `xl:` split pane / `< xl` Drawer).
- Completed full architecture, Frontend Architecture Contract, phasing, Risk Register, and Final Compliance Report.

### Review — 2026-12-29
- **Reviewer**: Agent (independent fresh-context §1 scope-cohesion & adversarial checklist subagent)
- **§1 Scope-Cohesion**: `COHESIVE` (single independently deployable capability; additive `showInLauncher` is a tight 3-file prerequisite seam)
- **Security**: Passed (addressed High #1 cross-org/cross-agent `<AiChat>` session isolation via scoped `conversationId`/`chatScopeKey` + card `organizationId` guard; High #4 unified `callerAcl` parameter across `loadAuthoringCatalog` and `validateAndCompileAgentDefinition`)
- **Performance**: Passed (addressed Medium #7 synchronous `matchMedia` init on lazy client mount to prevent desktop Drawer flash, deterministic `orderBy: { version: 'DESC' }` for archived fallback, and 8 KB serialized cap on `sampleInput`)
- **Cache**: Passed (no decrypted instructions cached; catalog reads live registries)
- **Commands**: Passed (zero new mutations; persistence remains solely on PR #14748's command bus; addressed High #2 Create-mode slug collision check & Edit-mode locked slug consistency; High #3 clarified single-step **Undo last apply** and removed orphaned unsaved-form-share claim)
- **Risks**: Passed (addressed Medium #5 Playground/missing `ctx.uiParts` fallback and Medium #6 UI gating + loop-budget abort UX)
- **Verdict**: Approved
