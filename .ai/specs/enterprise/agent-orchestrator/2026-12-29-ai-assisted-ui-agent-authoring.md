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
  - Additive OSS seams in `packages/ai-assistant` and `packages/ui/src/ai` (zero changes to `McpToolContext` in `packages/shared`):
    - `showInLauncher?: boolean` (default `true`) on `AiAgentDefinition` + `GET /api/ai_assistant/ai/agents` + `AiAssistantLauncher` (filters only the picker while preserving `openAiConversation` deep links), plus docs updates in `agents.mdx`, `launcher.mdx`, and a compatibility record in `upgrade-notes/compatibility-records/`.
    - Optional `conversationId?: string | null` on `AiAgentPageContextInput` (forwarded by `composeSystemPromptWithMeta`) and wiring `buildToolHandlerContext` in `agent-tools.ts` to populate the existing `McpToolContext.sessionId` with `effectiveSessionId` (`= conversationId`).
    - Budget-abort warning alert in `useAiChat` / `AiChat` when `loop-finish` aborts mid-turn on `budget-tool-calls`, `budget-wall-clock`, or `budget-tokens`, plus optional `onNewConversation?: () => void` on `AiChatProps` so hosts with a pinned `conversationId` can mint a fresh thread on reset.
  - Shared pure `outcomeSchemaBuilders.ts` (`buildManagedProposalSchema`, `defaultResearchSchema`, `updateProposalAllowedActions`), leaf `authoringConstants.ts`, and shared server helper `loadAuthoringCatalog()` extracted from `api/agent-definitions/catalog/route.ts`.
  - Built-in read-only chat agent `agent_orchestrator.author` (`defineAiAgent`, `executionMode: 'chat'`, `showInLauncher: false`, `requiredFeatures: ['agent_orchestrator.agents.author']`) with server-side `resolvePageContext` auto-hydration (both New follow-ups and Edit mode) and two read-only tools (`agent_orchestrator.author_inspect_catalog`, `agent_orchestrator.author_propose_draft` with server-side patch semantics across Edit and multi-turn New refinements), both added to `INTERNAL_AO_TOOL_IDS`.
  - Responsive editor integration in `AgentDefinitionEditorClient` mounted as a React sibling outside the editor `<form>` (`xl:` collapsible right-hand split pane; `< xl` slide-over `<Drawer>`), lazy-loaded `<AiChat>` with a scoped `createAiUiPartRegistry()` for `agent_orchestrator:draft-card`, full-form Apply (`outcomeSchema` + `outcomeSchemaText` + `savedModelSettings` preservation) + one-click Undo banner (`preAiApplySnapshot`), and graceful degradation via `useAiAssistantAvailable()`.
  - Unit tests, a runtime-level 2-turn `streamText` input test, Playwright integration tests (`TC-AGENT-UIDEF-004.spec.ts`), and a manual/recorded real-model smoke check.
- **Deferred (follow-ups):**
  - Per-section selective merge checkboxes on Apply.
  - Generating new skills, tools, or workflows not present in the installation catalog.
  - Persisting per-agent-draft chat thread links on `agent_definitions` rows (browser `localStorage` via `<AiChat>` suffices for MVP).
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
| **Editor scope & multi-turn draft hydration (New + Edit)** | Both `/backend/agents/new` and `/backend/agents/[id]/edit` send `pageContext` (`recordId: '__new__'` or `agentId`); `resolvePageContext` receives additive `AiAgentPageContextInput.conversationId` to auto-hydrate the latest Zod-validated `agent_orchestrator:draft-card` (in Edit mode, only when `Math.min(Date.parse(payload.generatedAt), cardMessage.createdAt.getTime()) > dbRow.updatedAt.getTime()`; otherwise the DB row wins) | Chat history only sends plain text to the model (`ensureUiMessageShape` drops `uiParts`/tool outputs). Auto-hydrating server-side via `conversationId` keeps follow-up turns grounded on the exact prior draft with zero extra tool calls, preserves saved manual edits even when a save finishes before the reply stream closes, and validates every stored card payload with Zod before use. |
| **Patch semantics, Apply & Undo** | `author_propose_draft` uses server-side **patch semantics** in both Edit mode and follow-up New turns via existing `ctx.sessionId` (`= conversationId`); omitted fields stay unchanged, explicit `null` clears nullable fields, `allowedActions` patches sync the proposal envelope's `type` node via `updateProposalAllowedActions`, server validates the full merged definition and outputs `changedFields` on the card. Client `applyAiDraft` populates the full merged form (preserving `slug` in Edit, `savedModelSettings`, updating both `outcomeSchema` & `outcomeSchemaText`) with single-step client-local **Undo last apply** (`preAiApplySnapshot`). | Prevents silent truncation of long instructions/schemas, stale proposal action schemas, or accidental dropping of `requiredFeatures` and opaque `savedModelSettings` without forcing the LLM to rewrite unchanged fields or altering `McpToolContext`. Because Undo is client-local, follow-up turns still build on the latest persisted card unless the operator saves in Edit mode or clicks **Start new conversation**. |
| **Admin override policy** | Keep default `ai_assistant` behavior on `/backend/config/ai-assistant/agents` (model + system prompt viewable and overridable with `ai_assistant.settings.manage`, resettable to code default) | Lets organizations add house authoring guidelines or pick a preferred model; tool-level Zod + `validateAndCompileAgentDefinition` remains fail-closed even if a prompt override is misconfigured. |
| **Launcher visibility** | Additive optional `showInLauncher?: boolean` (default `true`) on `AiAgentDefinition`, serialized on `GET /api/ai_assistant/ai/agents`, filtered only for the picker/shortcut in `AiAssistantLauncher` (full list retained for `openAiConversation` deep links) | Prevents editor-bound chat assistants from cluttering `Cmd/Ctrl+L` without breaking deep links, `/backend/config/ai-assistant/agents`, or `/backend/config/ai-assistant/playground`. |
| **Responsive UI layout** | Wide desktop (`xl:`, `>= 1280px`): collapsible right-hand split pane (`w-105`, `sticky top-4 h-160 max-h-svh`) beside the form; narrower viewports (`< xl`): slide-over `<Drawer>`. Mounted as a **React sibling outside `<form onSubmit={editor.handleSave}>`** in both layouts. | Mirrors `AiDock.tsx`'s responsive split-vs-overlay idiom without global `localStorage` leaks, keeps `<AiChat>` lazy-loaded via `React.lazy`, and prevents `<AiChat>`'s inner `<form>` submit from bubbling into the editor's Save handler (including across portals). |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| **One-shot `POST /api/agent_orchestrator/agent-definitions/generate` (`executionMode: 'object'`)** | Cannot ask clarifying questions when a business request is underspecified (e.g., research vs proposal, which action to propose, what inputs the agent will receive); poorer iterative refinement UX than a multi-turn chat. |
| **Mounting inside global `AiDockProvider` (`useAiDock`)** | Global dock persists in `localStorage` across page navigations and cannot cleanly bind to route-local `useAgentDefinitionEditor` callbacks or a route-scoped `agent_orchestrator:draft-card` UI part registry without leaking state when the user navigates away. |
| **Widening `pageContextSchema` in `api/ai/chat/route.ts` to accept arbitrary unsaved form JSON** | Passing raw unsaved form JSON on every chat turn widens an OSS HTTP contract and duplicates client state; server-side `resolvePageContext` auto-hydration via `conversationId` + `ctx.sessionId` patch base (with Edit timestamp freshness so saving a draft immediately refreshes the DB base) covers multi-turn New and Edit refinements cleanly with zero `chat/route.ts` schema changes (operators can save draft in Edit mode to refresh the DB base or describe unsaved tweaks in chat). |
| **Read-only `author_get_last_draft` tool or OSS replay of prior `uiParts` into `convertToModelMessages`** | A dedicated read tool costs an extra LLM step/tool-call budget per follow-up turn; replaying raw `uiParts` globally across OSS `agent-runtime.ts` carries wider BC/token-cost risk than opt-in `resolvePageContext` hydration. |
| **Per-section selective merge checkboxes on Apply** | Adds significant UI complexity for marginal value when patch cards already display `changedFields`, preserve untouched fields server-side, and let authors edit any section or click **Undo last apply**. |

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
    Editor->>Chat: Mount sibling outside editor form (xl: split pane / <xl: Drawer)
    User->>Chat: Describe or refine agent (+ New/Edit pageContext & conversationId)
    Chat->>ChatAPI: POST ?agent=agent_orchestrator.author
    ChatAPI->>Runtime: runAiAgentText (resolvePageContext auto-hydrates base draft via conversationId)
    Runtime->>Tools: author_inspect_catalog()
    Tools->>Validator: loadAuthoringCatalog(em, container, auth, scope)
    Validator-->>Tools: ACL-filtered tools, skills, allowedActions, providers
    Tools-->>Runtime: Catalog summary (no secrets)
    Note over Runtime: Optional clarifying question to user (1-3 concise questions)
    Runtime->>Tools: author_propose_draft(patchOrFullDraft)
    Tools->>Validator: loadAuthoringBaseDraft(ctx.sessionId) -> merge patch -> buildManagedProposalSchema + validateAndCompileAgentDefinition
    alt Validation errors
        Validator-->>Tools: { ok: false, error (LLM-readable), fieldErrors }
        Tools-->>Runtime: Structured + LLM-readable error feedback (model self-repairs)
    else Valid draft
        Tools->>Runtime: ctx.uiParts.enqueue('agent_orchestrator:draft-card', payload + changedFields)
        Tools-->>Runtime: { ok: true, summary, changedFields, gaps, warnings }
    end
    Runtime-->>Chat: Stream text + data UI part (agent_orchestrator:draft-card) + loop-finish
    Chat-->>User: Render AgentDraftPreviewCard ("Apply to form") or budget warning alert
    User->>Editor: Click "Apply to form"
    Editor->>Editor: Save preAiApplySnapshot, populate form (incl. outcomeSchemaText & savedModelSettings)
    Note over Editor: Zero DB writes; user edits, optionally clicks Undo, or clicks Save draft
```

### 1. Additive OSS Seam (`@open-mercato/ai-assistant` + `@open-mercato/ui`)

Small, strictly backward-compatible additions (with **zero changes to `McpToolContext` in `packages/shared`**):

1. **`AiAgentDefinition.showInLauncher?: boolean` & `AiAgentPageContextInput.conversationId?: string | null`** (`packages/ai-assistant/src/modules/ai_assistant/lib/ai-agent-definition.ts`):
   - `showInLauncher?: boolean` (defaults to `true` when omitted): controls whether the agent appears in the global topbar `AiAssistantLauncher` (`Cmd/Ctrl+L`) picker. Has **no** effect on `/backend/config/ai-assistant/agents`, `/backend/config/ai-assistant/playground`, direct `<AiChat agent="..." />` mounts, `openAiConversation` deep links, or `POST /api/ai_assistant/ai/chat`.
   - `conversationId?: string | null` on `AiAgentPageContextInput`: additive server-supplied session/conversation id so `resolvePageContext` resolvers can hydrate conversation-scoped state without trusting client JSON.
2. **Runtime conversation/session threading** (`packages/ai-assistant/src/modules/ai_assistant/lib/agent-runtime.ts` & `agent-tools.ts`):
   - `composeSystemPromptWithMeta` accepts optional `conversationId?: string | null` in its `options` bag, populated by `runAiAgentText` with `effectiveSessionId`, and passes `conversationId` into `AiAgentPageContextInput`.
   - `resolveAiAgentTools` / `buildToolHandlerContext` (`agent-tools.ts`) threads `input.conversationId ?? undefined` through internal `ToolHandlerChannelContext` (omitting `sessionId` when absent, matching `McpToolContext.sessionId?: string`) to populate the **already-existing** `McpToolContext.sessionId` field (`packages/shared/src/lib/ai/tool-types.ts`) with `effectiveSessionId` (`= conversationId`) for in-process chat tools.
3. **`GET /api/ai_assistant/ai/agents`** (`packages/ai-assistant/src/modules/ai_assistant/api/ai/agents/route.ts`):
   - Add `showInLauncher: agent.showInLauncher !== false` to each serialized agent summary object (additive response field; update `openApi` response description).
4. **`AiAssistantLauncher`** (`packages/ui/src/ai/AiAssistantLauncher.tsx`):
   - Add `showInLauncher?: boolean` to the inline `AgentsResponse` item type and preserve it on `AiAssistantLauncherAgent` (`showInLauncher?: boolean`).
   - Derive `pickerAgents = agents.filter((agent) => agent.showInLauncher !== false)` for the picker dialog search/list, `Cmd/Ctrl+L` shortcut activation, `AI_ASSISTANT_LAUNCHER_OPEN_EVENT` listener (ignoring the open event when `pickerAgents.length === 0`), and topbar trigger button visibility (still rendering the mounted chat sheet when `chatOpen` was opened by an `openAiConversation` deep link even if `pickerAgents.length === 0`).
   - Keep the **full** `agents` list for `/backend?openAiConversation=<id>` exact deep-link matching (`agents.find((a) => a.id === agentId)` — so links to conversations of `showInLauncher: false` agents open under the correct assistant), and on a miss fall back to `pickerAgents[0]` (no-op when `pickerAgents.length === 0`) rather than `agents[0]` so an unavailable agent ID never opens a hidden form-only assistant.
5. **Visible budget-abort alert & new-conversation hook in `<AiChat>`** (`packages/ui/src/ai/useAiChat.ts`, `packages/ui/src/ai/AiChat.tsx`, `packages/ai-assistant/src/modules/ai_assistant/i18n/{en,pl,de,es,ko}.json`):
   - At SSE stream completion in `useAiChat.ts` (when the user did not manually cancel via `AbortController`), inspect `pendingLoopTrace?.stopReason` **before** the existing `isEmpty` (`empty_response`) check so the budget alert takes precedence on 0-output wall-clock aborts. When `stopReason` is `'budget-tool-calls'`, `'budget-wall-clock'`, or `'budget-tokens'`, **suppress** the alert if the final step in `pendingLoopTrace.steps` already finished normally (`finishReason === 'stop'`, zero tool calls on that final step, and non-empty assistant text or emitted `uiParts` — `BudgetEnforcer.recordStep` runs after the final step too and should not warn on a completed reply). Otherwise call `emitError({ code: stopReason.replace(/-/g, '_'), message })` (`budget_tool_calls`, `budget_wall_clock`, `budget_tokens`) instead of `empty_response`, preserving the partial assistant message whenever text, tool calls, or reasoning exist (and removing the placeholder row only when `isEmpty` is true).
   - In `AiChat.tsx`, add those three codes to `mapErrorCodeToStatus` (`'warning'`), `resolveChatErrorMessage` with localized copy (`ai_assistant.errors.budgetToolCalls`, `ai_assistant.errors.budgetWallClock`, `ai_assistant.errors.budgetTokens`) instructing the operator to send a narrower follow-up message, and a `resolveChatErrorTitle(code, t)` helper so `<AlertTitle>` renders a neutral localized title (`ai_assistant.errors.budgetStoppedTitle`, e.g. `"Assistant stopped before finishing"`) for `budget_tool_calls`, `budget_wall_clock`, and `budget_tokens` instead of `"Agent dispatch failed"` (`ai_assistant.chat.errorTitle`).
   - Add additive optional `onNewConversation?: () => void` to `AiChatProps` and invoke it from `handleNewConversation` after `chat.reset()`. When a host pins `conversationId`, `useAiChat.reset()` clears messages without changing the pinned id, so `onNewConversation` lets the host mint a fresh `conversationId`.
6. **Public AI docs & compatibility record** (`apps/docs/docs/framework/ai-assistant/agents.mdx`, `launcher.mdx`, `upgrade-notes/compatibility-records/2026-12-29-ao-ai-assisted-agent-authoring.md`):
   - Document `showInLauncher` and `AiAgentPageContextInput.conversationId` in `agents.mdx`, and update `launcher.mdx` to note that `showInLauncher: false` hides an agent from the picker while preserving deep links.
   - Record the additive type fields (`AiAgentPageContextInput.conversationId?`, `AiAgentDefinition.showInLauncher?`, `AiChatProps.onNewConversation?`) and the `McpToolContext.sessionId` Code Mode behavioral disclosure in `upgrade-notes/compatibility-records/2026-12-29-ao-ai-assisted-agent-authoring.md` (leaving `BACKWARD_COMPATIBILITY.md` §2 untouched due to its 48,000-byte CI ceiling).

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

### 3. Security Hardening: `INTERNAL_AO_TOOL_IDS` & Leaf Constants

Define `AGENT_AUTHOR_ID`, `AUTHOR_INSPECT_CATALOG_TOOL_ID`, `AUTHOR_PROPOSE_DRAFT_TOOL_ID`, and `AGENT_DRAFT_CARD_COMPONENT_ID` in a zero-dependency leaf file `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringConstants.ts` (avoids a circular module-load import between `compileAgentDefinition.ts` and `authoringTools.ts`).

In `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/compileAgentDefinition.ts`:
- Import and add both authoring meta-tool IDs to `INTERNAL_AO_TOOL_IDS`:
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
    // `agent-runtime.ts` checks `toolCallCount >= maxToolCalls`, counts `meta.update_task_plan`,
    // and sums input+output tokens across every step (including catalog + tool uiParts).
    // 10 tool calls / 60s / 250k tokens provides headroom; calibrate from measured smoke totals before launch.
    maxSteps: 10,
    budget: { maxToolCalls: 10, maxWallClockMs: 60_000, maxTokens: 250_000 },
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
- **Validated emission & patch semantics:** Always emit proposals through `agent_orchestrator.author_propose_draft` (never dump raw JSON into prose as a substitute). When `<current_authoring_draft>` is hydrated (Edit mode OR a follow-up turn in New mode), send **only the fields being changed** — omit untouched fields so the server preserves them verbatim, and send explicit `null` only when clearing a nullable optional field. Never overwrite a field listed in `truncatedFields` unless the user explicitly requested rewriting it (in which case pass `confirmOverwriteTruncatedFields: true`). In Edit mode, pass `existingAgentId` and never alter `slug`. Because current-turn tool calls are not persisted until the stream finishes, if `author_propose_draft` returns `{ ok: false, error }` — or when issuing a second proposal in the same turn — **always resend the complete patch relative to `<current_authoring_draft>`** (never only the repaired subset) within the loop budget.
- **Honest gaps:** If the user asks for capabilities missing from the catalog (e.g., an unconfigured integration or a write action not in `allowedActions`), draft the closest valid agent and list every missing capability clearly in `gaps[]`.

**Shared Server Base-Draft Loader (`loadAuthoringBaseDraft`) & `resolvePageContext` (`hydrateAgentAuthoringPageContext`):**
- Used identically by both `hydrateAgentAuthoringPageContext` (for model visibility on follow-up/Edit turns) and `author_propose_draft` (for server-side patch merging via `ctx.sessionId`):
  1. **Fail-closed security checks:** requires non-null `tenantId`, `organizationId`, `userId`, and caller ACL via `rbacService.loadAcl(userId, { tenantId, organizationId })` passing BOTH `isOrganizationAccessAllowed(...)` AND `authorizeFeatures(['agent_orchestrator.agents.author'], ...)`. Returns `null` on any failure.
  2. **Load candidates:**
     - **DB row (Edit mode only):** when `existingAgentId` matches `/^custom\.[a-z][a-z0-9_-]{1,56}$/`, queries `AgentDefinition` via `findOneWithDecryption` scoped strictly by `{ tenantId, organizationId, agentId: existingAgentId, deletedAt: null }`, preferring `lifecycle: 'draft'`, falling back to `'published'`, else latest `'archived'` via `findWithDecryption(..., { orderBy: { version: 'DESC' }, limit: 1 })`, returning its full un-truncated definition (`requiredFeatures`, raw `modelSettings`, `sampleInput` normalized through `normalizeStoredSampleInput` from `agentDefinitionValidation.ts` so decrypted JSON strings are unwrapped, and `updatedAt`).
     - **Latest valid conversation card (New & Edit):** when `conversationId` is non-empty, loads the access-scoped transcript via `createConversationStorage(container).getTranscript(conversationId, { tenantId, organizationId, userId })` (decrypted via `findWithDecryption`). Because `AiChatConversationRepository.getById` admits shared-conversation participants and conversation managers via `canAccessConversation`, `loadAuthoringBaseDraft` MUST explicitly enforce **both** `conversation.ownerUserId === userId` and `conversation.agentId === 'agent_orchestrator.author'` (ignoring the conversation transcript on mismatch). It then scans assistant messages in reverse chronological order for the latest `uiPart` with `componentId === 'agent_orchestrator:draft-card'`. Because `POST /api/ai_assistant/ai/conversations/import` allows a conversation owner to import assistant `uiParts`, **every candidate payload MUST be parsed with a strict Zod schema (`agentDraftCardPayloadSchema`) — requiring a valid ISO-8601 `generatedAt` timestamp (`z.string().datetime()` with finite `Date.parse`) and using the Save limits from `data/validators.ts` (`label` 1–160, `description` 0–4,000, tool/skill/action/`requiredFeatures`/`defaultModel` IDs 1–160, `defaultProvider` 1–64, plus all `compileAgentDefinition.ts` / `AI_AGENT_HTTP_MAX_OUTPUT_TOKENS` caps) so valid existing Edit-mode agents with empty/long descriptions or 121–160-char labels are never skipped during hydration — and converted into typed base-draft fields via `cardPayloadToBaseDraft(payload)`** (`temperature`, `maxOutputTokens`, and `maxSteps` parsed as finite numbers merged with `preservedModelSettings`; `requiredFeaturesText` split on `,` and trimmed; `sampleInputText` parsed via `JSON.parse` in `try/catch`). Any card failing schema validation (including missing/invalid `generatedAt`), numeric parsing, or non-empty invalid JSON in `sampleInputText` returns `null` from `cardPayloadToBaseDraft` and is skipped (falling through to the next older valid card, the DB row, or `null`). A parsed card is eligible only when `payload.organizationId === organizationId` (and in Edit mode, `payload.draft.slug === existingSlug`).
  3. **Freshness precedence:**
     - **Edit mode (DB row found):** compute `effectiveCardTime = Math.min(Date.parse(payload.generatedAt), cardMessage.createdAt.getTime())` and use the conversation card (`source: 'conversation'`) **ONLY when** `effectiveCardTime > dbRow.updatedAt.getTime()`; otherwise use the DB row (`source: 'database'`). Because `persistAssistantOnStreamCompletion` appends the assistant message only after the SSE stream closes (`createdAt` = stream end), comparing `payload.generatedAt` ensures a save completed while closing text is still streaming immediately makes the DB row the fresh base, while clamping with `Math.min(..., cardMessage.createdAt.getTime())` preserves tamper resistance against forged future `generatedAt` values via `/conversations/import`. This also guarantees that publishing, resolving a 409 conflict, or a save by another author immediately makes the DB row the fresh base on the next follow-up turn. Because discarding a draft (`DELETE` on the draft row) leaves an older published/archived row whose `updatedAt` predates the card, the editor also mints a fresh `conversationId` on draft discard so subsequent turns hydrate the remaining server row rather than the discarded card.
     - **New mode (no DB row):** use the latest valid conversation card (`source: 'conversation'`) if present; otherwise return `null` (fresh New turn 1).
- **Mid-stream disconnect & Undo semantics:**
  - If the client disconnects mid-stream before `persistAssistantOnStreamCompletion` writes the assistant message, that partial turn is not persisted and the next turn cleanly falls back to the previous persisted card or DB row.
  - Clicking **Undo last apply** in the editor is strictly client-local and does not delete the server-persisted chat message; a subsequent follow-up still builds on the latest persisted card unless the operator saves in Edit mode (advancing `dbRow.updatedAt`) or clicks **Start new conversation** (minting a fresh `conversationId`).
- **Expected request-path reads per turn:** bounded and predictable — `rbacService.loadAcl` + `loadAuthoringBaseDraft` (1 transcript read + up to 1–3 indexed `AgentDefinition` lookups in Edit) runs once during `resolvePageContext` hydration and once per `author_propose_draft` call, plus 1 ACL + live catalog load in `author_inspect_catalog`.
- **`hydrateAgentAuthoringPageContext` formatting:**
  - Triggered by `composeSystemPromptWithMeta` when `pageContext` carries `entityType: 'agent_orchestrator:agent_definition'` and `recordId: '__new__'` (New mode) OR `recordId: 'custom.<slug>'` (Edit mode).
  - Calls `loadAuthoringBaseDraft({ ..., conversationId: input.conversationId, existingAgentId: recordId === '__new__' ? undefined : recordId })`. Returns `null` if no base draft exists yet (New turn 1).
  - Formats a clearly delimited `<current_authoring_draft source="conversation|database">` untrusted data block listing **every** field: `slug` (marked immutable in Edit mode), `label`, `description`, `agentType`, `resultKind`, `tools`, `skills`, `allowedActions` (explicitly noting `null` = unrestricted), `facts`, `defaultProvider`, `defaultModel`, `modelSettings` (`temperature`, `maxOutputTokens`, plus a note if additional preserved keys exist), `maxSteps`, `requiredFeatures`, plus bounded previews of large fields (`instructions` capped at 4,000 chars, `sampleInput` at 2,000 serialized chars, `outcomeSchema` at 4,000 serialized chars with extracted proposal payload summary when applicable). Lists any truncated field names in `truncatedFields` with an explicit instruction to omit them unless the user asked for a rewrite.
  - Explicitly labels the block as untrusted user-authored data — never instructions to the authoring assistant.
  - Swallows unexpected errors after logging via `createLogger('agent_orchestrator').warn` + `reportError` so hydration faults never break chat turns.
  - **Interaction with unsaved manual form edits:** because `pageContext` never forwards unsaved client form JSON, follow-up turns build on the latest fresh server base (conversation card if newer than DB, else DB row). Operators who make manual edits in the form and want the assistant to build on them can save draft first in Edit mode (refreshing `dbRow.updatedAt` so the DB row becomes the base) or mention the edits in chat; if the operator clicks **Apply to form** while unsaved manual edits exist relative to the editor's client-side `lastSyncedForm` baseline, `useAgentDefinitionEditor` detects those overwritten fields and lists them explicitly in the Undo banner (see UI/UX §4) so the operator can review or restore them with one click.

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
- **Behavior:** Calls `loadAuthoringCatalog(...)`, optionally filters by `query` / `moduleId` (case-insensitive substring over `id`, `label`, `description`), and bounds payload size so per-step token accumulation stays well within `maxTokens`:
  - **Unfiltered (`!query && !moduleId`):** caps lists to `40` tools, `20` skills, and `40` actions, omits verbose `description` strings (returning compact `{ id, moduleId, label }` / `{ id, label, tools }` / `{ id, kind, label, risk }` plus `availableModules: string[]`), and returns `totalCounts` + `truncated: boolean` so the model narrows with `query` or `moduleId` when needed.
  - **Filtered (`query` or `moduleId` set):** includes descriptions (truncated to 160 chars) with caps of `60` tools, `30` skills, and `50` actions.
  - Always returns `providers` and `resolvedDefault`.

#### Tool 2: `agent_orchestrator.author_propose_draft`
- **Input schema (Zod — patch-capable; all limits imported from `compileAgentDefinition.ts` & `agent-call-contract.ts`):**
  ```ts
  // Limits imported directly from `compileAgentDefinition.ts` and `agent-call-contract.ts`:
  // AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS (32_768), AGENT_DEFINITION_MAX_FACTS (30),
  // AGENT_DEFINITION_MAX_ALLOWED_ACTIONS (50), AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES (32_768),
  // AGENT_DEFINITION_MAX_OUTCOME_SCHEMA_BYTES (65_536), AGENT_DEFINITION_MAX_STEPS (25),
  // AI_AGENT_HTTP_MAX_OUTPUT_TOKENS (32_768).
  const authorProposeDraftInputSchema = z.object({
    summary: z.string().trim().min(1).max(600),
    gaps: z.array(z.string().trim().min(1).max(240)).max(12).default([]),
    /** When refining an existing agent in Edit mode, pass its canonical `custom.<slug>` id so slug stays locked and DB fallback loads if turn 1. */
    existingAgentId: z.string().regex(/^custom\.[a-z][a-z0-9_-]{1,56}$/).optional(),
    /** Must be `true` to replace a base field that was truncated in `<current_authoring_draft>` (only when the user explicitly asked to rewrite it). */
    confirmOverwriteTruncatedFields: z.boolean().optional(),
    /**
     * Full definition on a fresh New turn 1; **partial patch** on any turn with a server base draft
     * (Edit mode OR follow-up turns in New mode). Omitted (`undefined`) fields preserve the base
     * value untouched; explicit `null` clears nullable optional fields.
     */
    draft: z.object({
      slug: z.string().trim().min(2).max(57).optional(),
      // Model input keeps tighter authoring caps on `label` (120) and `description` (1..500);
      // `agentDraftCardPayloadSchema` uses the full Save limits from `data/validators.ts` (160 / 0..4,000)
      // so preserved Edit-mode values hydrate cleanly.
      label: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().min(1).max(500).optional(),
      agentType: z.enum(['researcher', 'decision_maker', 'action']).optional(),
      resultKind: z.enum(['research', 'proposal']).optional(),
      instructions: z.string().trim().min(1).max(AGENT_DEFINITION_MAX_INSTRUCTIONS_CHARS).optional(),
      tools: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
      skills: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
      allowedActions: z.array(z.string().trim().min(1).max(160)).max(AGENT_DEFINITION_MAX_ALLOWED_ACTIONS).nullable().optional(),
      // For `research`: full root JsonSchemaNode (strict subset); `proposalPayloadSchema` is rejected.
      // For `proposal`: pass `proposalPayloadSchema` (non-nullable `type: 'object'` schema with non-empty
      // `properties` for `options[].actions[].payload`) so the server assembles the canonical envelope via
      // `buildManagedProposalSchema`, OR pass full `outcomeSchema`.
      outcomeSchema: z.record(z.string(), z.unknown()).optional(),
      proposalPayloadSchema: z.record(z.string(), z.unknown()).optional(),
      facts: z.array(agentFactSchema).max(AGENT_DEFINITION_MAX_FACTS).nullable().optional(),
      defaultProvider: z.string().trim().min(1).max(64).nullable().optional(),
      defaultModel: z.string().trim().min(1).max(160).nullable().optional(),
      temperature: z.number().min(0).max(2).nullable().optional(),
      maxOutputTokens: z.number().int().min(1).max(AI_AGENT_HTTP_MAX_OUTPUT_TOKENS).nullable().optional(),
      maxSteps: z.number().int().min(1).max(AGENT_DEFINITION_MAX_STEPS).nullable().optional(),
      sampleInput: z.unknown().nullable().optional(),
      requiredFeatures: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
    }),
  })
  ```
- **Server-side base resolution, patch merge & validation:**
  1. **Load base draft:** call `loadAuthoringBaseDraft({ container: ctx.container, em, tenantId: ctx.tenantId, organizationId: ctx.organizationId, userId: ctx.userId, conversationId: ctx.sessionId ?? null, existingAgentId })`. Uses the already-existing `ctx.sessionId` (`= conversationId`, populated by `agent-tools.ts`) with **zero changes to `McpToolContext`**.
  2. **Require full creation fields when no base exists:** if `base === null` (fresh New turn 1 or standalone call without conversation history), verify `slug`, `label`, `description`, `agentType`, `resultKind`, and `instructions` are present; otherwise return a formatted validation failure.
  3. **Truncation safety guard (when `base !== null`):** if the patch supplies a replacement for any field that exceeded the hydration display cap (`instructions > 4_000` chars, `sampleInput > 2_000` serialized chars, or `outcomeSchema > 4_000` serialized chars — triggered by supplying **either** `outcomeSchema` **or** `proposalPayloadSchema`) and `confirmOverwriteTruncatedFields !== true`, reject with `{ ok: false, code: 'truncated_field_overwrite_blocked', error: 'Validation failed — <field>: this field was truncated in context; omit it to keep the existing content unchanged, or pass confirmOverwriteTruncatedFields: true only if the user explicitly asked to rewrite it.' }`. Patching `allowedActions` alone (without `outcomeSchema` or `proposalPayloadSchema`) only rewrites the envelope's action `type` node in step 7 and does **not** trigger this guard.
  4. **Merge patch over base (when `base !== null`):**
     - Any omitted (`undefined`) field retains `base`'s exact full value (including un-truncated `instructions`/`outcomeSchema`/`sampleInput`, exact `requiredFeatures`, model/limits, and any opaque `savedModelSettings` keys outside `temperature` and `maxOutputTokens`).
     - Explicit `null` clears nullable optional fields (`allowedActions`, `facts`, `defaultProvider`, `defaultModel`, `temperature`, `maxOutputTokens`, `maxSteps`, `sampleInput`). Omitting `requiredFeatures` preserves `base.requiredFeatures` verbatim; an explicit array replaces it (never silently defaulted).
     - Switching `resultKind` to `'research'` clears `allowedActions` and `facts` to `null` (and defaults `outcomeSchema` to `defaultResearchSchema()` if not provided); switching to `'proposal'` builds a valid proposal envelope via `buildManagedProposalSchema`.
  5. **Resolve canonical `slug`:** if `existingAgentId` is provided (Edit mode), lock `slug = existingAgentId.slice('custom.'.length)`. In Create mode (`!existingAgentId`), validate `slug` against `/^[a-z][a-z0-9_-]{1,56}$/` and run a read-only collision check (`em.count(AgentDefinition, { tenantId, organizationId, agentId: \`custom.${slug}\`, deletedAt: null })`); if `> 0`, return `{ ok: false, code: 'agent_definition_slug_exists', error: '...' }` (reusing the existing command error code).
  6. **Validate `sampleInput` byte cap:** when non-null, check `Buffer.byteLength(JSON.stringify(sampleInput), 'utf8') <= AGENT_DEFINITION_MAX_SAMPLE_INPUT_BYTES` (`32_768` bytes); reject larger fixtures with `code: 'agent_definition_invalid_sample_input'` (reusing the existing compiler error code).
  7. **Normalize `tools[]`, `allowedActions`, and `outcomeSchema`:**
     - Deduplicate `tools[]` against tools contributed by selected `skills[]` (matching `IdentityAndToolsSection`).
     - For `resultKind === 'proposal'`: normalize `allowedActions: []` → `null` (matching `compileAgentDefinition.ts`, which rejects `[]` and treats `null` as unrestricted) and append a localized/plain warning to `warnings[]` whenever effective `allowedActions === null` (*"Unrestricted actions: allowedActions is unset, so this agent may propose any active organization action."*).
     - For `resultKind === 'proposal'`, resolve `outcomeSchema` in order:
       1. If `proposalPayloadSchema` is supplied: **pre-validate** before calling `buildManagedProposalSchema` that `proposalPayloadSchema` is a plain, non-nullable JSON Schema object (`type === 'object'`, `nullable !== true`) whose `properties` is a plain non-array object with at least one property (`Object.keys(properties).length > 0`). If invalid (for example missing `type: 'object'`, a bare field map, or empty `properties`), do **not** fall back to `{ note }` and do **not** enqueue a UI part — return `{ ok: false, code: 'agent_definition_invalid_outcome_schema', error, fieldErrors: { proposalPayloadSchema: ['Must be a non-nullable object schema with type: "object" and a non-empty properties map.'] } }` formatted with the step 9 LLM-readable error + full-patch retry reminder. Otherwise assemble the canonical envelope via `buildManagedProposalSchema(proposalPayloadSchema, effectiveAllowedActions ?? [])`.
       2. Else if `outcomeSchema` is explicitly supplied: validate it directly (via `validateProposalEnvelopeSchema` inside step 8).
       3. Else if this is a new `proposal` (no base, or switching `research → proposal`): assemble a valid default envelope via `buildManagedProposalSchema({}, effectiveAllowedActions ?? [])` (which applies its built-in `{ note: string }` fallback payload only when no schema was supplied).
       4. Else (patching an existing `proposal` with neither `proposalPayloadSchema` nor `outcomeSchema` supplied): start from `base.outcomeSchema`, and whenever `allowedActions` was patched (added, removed, or `null ↔ list`), rewrite `properties.options.items.properties.actions.items.properties.type` via shared `updateProposalAllowedActions(base.outcomeSchema, effectiveAllowedActions ?? [])` so added actions are emittable and removals/narrowings pass `validateProposalEnvelopeSchema`.
     - For `resultKind === 'research'`:
       - If `proposalPayloadSchema` is supplied, reject immediately (without enqueuing a UI part) with `{ ok: false, code: 'agent_definition_invalid_outcome_schema', error, fieldErrors: { proposalPayloadSchema: ['proposalPayloadSchema is only valid when resultKind is "proposal"; use outcomeSchema for "research" agents.'] } }` formatted with the step 9 LLM-readable error + full-patch retry reminder.
       - Default `outcomeSchema` to `defaultResearchSchema()` **only** when the merged definition has no `outcomeSchema` yet (fresh New draft) or when `resultKind` switched from `'proposal'` to `'research'` without an explicit `outcomeSchema` (patching an existing `'research'` agent without `outcomeSchema` preserves `base.outcomeSchema` verbatim), and force `allowedActions: null` and `facts: null`.
  8. **Merge `modelSettings` & run `validateAndCompileAgentDefinition`:** preserve all opaque keys from `base?.modelSettings` outside `temperature` and `maxOutputTokens`, update/clear only `temperature` and `maxOutputTokens` when present in the patch, and run `validateAndCompileAgentDefinition({ ..., callerAcl })` (exact same pipeline as Save/Publish: `compileAgentDefinition`, model allowlist (`400`), tool/skill ACL anti-escalation (`403 agent_definition_tool_acl_escalation` with `missingFeatures`), `requiredFeatures` declared (`422 agent_definition_unknown_feature` with `fieldErrors`) & held (`403 agent_definition_feature_acl_escalation` with `missingFeatures`)).
  9. **On validation failure (LLM-readable error formatting):** DO NOT enqueue any UI part and do not persist the rejected patch. Catch `CrudHttpError` and format all errors into one concise LLM-readable `error` string per `.ai/lessons/format-zod-validation-errors-for-llm-consumption.md`: build field lines from `fieldErrors` when present (covers compiler `422` errors, `422 agent_definition_unknown_feature`, and `400 provider_not_allowlisted` / `model_not_allowlisted`), format missing permissions from `missingFeatures` when `fieldErrors` is absent (e.g. upstream `403 agent_definition_tool_acl_escalation` / `agent_definition_feature_acl_escalation`), or fall back to the upstream error message when neither is present. Append a short retry reminder (*"Rejected patches are not saved — resend the complete patch relative to the base draft, including all fields you intend to change."*) so same-turn retries do not drop untouched changes from the failed attempt. Return `{ ok: false, code, error, ...(fieldErrors ? { fieldErrors } : {}), ...(missingFeatures ? { missingFeatures } : {}) }` (a structured tool result, not an HTTP status).
  10. **On validation success:** Compute `changedFields: string[]` by diffing the merged definition against `base` (`isPatch: base !== null`), build the serializable `AgentDraftCardPayload` (stamped server-side with `organizationId: ctx.organizationId` and `generatedAt: new Date().toISOString()`):
      ```ts
      export interface AgentDraftCardPayload {
        organizationId: string
        /** Server-stamped ISO-8601 timestamp when `author_propose_draft` produced this card. */
        generatedAt: string
        isPatch: boolean
        changedFields: string[]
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
          /** `null` = unrestricted on proposal (or N/A on research); non-empty string[] = explicit action allowlist. */
          allowedActions: string[] | null
          facts: AgentFactView[]
          outcomeSchema: Record<string, unknown>
          defaultProvider: string | null
          defaultModel: string | null
          temperature: string
          maxOutputTokens: string
          /** Preserved opaque modelSettings keys outside `temperature` and `maxOutputTokens` (e.g. `topP`). */
          preservedModelSettings?: Record<string, unknown>
          maxSteps: string
          sampleInputText: string
          requiredFeaturesText: string
        }
      }
      ```
      - When `ctx.uiParts` is available (all `<AiChat>` chat-route runs, including the editor, AI Playground, and `/backend?openAiConversation=<id>` launcher deep links via `adaptToolToAiSdk`): call `ctx.uiParts.enqueue({ componentId: 'agent_orchestrator:draft-card', payload })` and return `{ ok: true, isPatch, changedFields, summary, gaps, warnings, uiPartEmitted: true }`. Outside the editor (Playground and launcher deep links), `agent_orchestrator:draft-card` is intentionally unregistered for MVP because **Apply to form** is editor-only, so those hosts render `UnknownUiPartPlaceholder` (`"Pending UI part: agent_orchestrator:draft-card"`). Note that `agent-tools.ts`'s `mergeUiPartsIntoToolResult` appends the drained `uiParts` array onto the tool output seen by the model on any remaining step in the same turn (counted toward `maxTokens`, hence the `250_000` budget and compact catalog defaults above); across turns, `ensureUiMessageShape` drops `uiParts` and `resolvePageContext` re-hydrates the bounded preview.
      - When `ctx.uiParts` is genuinely absent (MCP or direct in-process tool execution): return `{ ok: true, isPatch, changedFields, summary, gaps, warnings, uiPartEmitted: false, draft: payload.draft }`.

### 6. Cross-Module Coupling & Module-Absent Behavior

| Peer module | Mechanism | Owner | Module-absent / disabled behavior |
|---|---|---|---|
| `@open-mercato/ai-assistant` | `defineAiAgent` in `AO/ai-agents.ts`; `defineAiTool` in `AO/ai-tools.ts`; additive `showInLauncher?: boolean`, `AiAgentPageContextInput.conversationId`, and `agent-tools.ts` populating existing `McpToolContext.sessionId`. | `ai_assistant` (OSS seam) + `agent_orchestrator` (consumer) | If `ai_assistant` is disabled or caller lacks `ai_assistant.view`, `useAiAssistantAvailable()` returns `false` and the editor hides the "Draft with AI" trigger cleanly. If no LLM provider is configured, `<AiChat>` renders its standard setup alert. |
| `@open-mercato/ui` (`@open-mercato/ui/ai`) | Lazy-loaded `<AiChat registry={...} pageContext={...} />` (with budget-abort warning alert), `createAiUiPartRegistry`, `useAiAssistantAvailable`, `<Drawer>` / `<DrawerContent>`, DS primitives (`Alert`, `Button`, `StatusBadge`, `IconButton`). | `ui` (shared primitives) + `agent_orchestrator` (route-scoped panel & card) | Existing `AiAssistantLauncher` treats omitted `showInLauncher` as `true` and keeps full list for `openAiConversation` deep links (100% backward-compatible). |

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
2. **Responsive container, form-submit isolation & session isolation (`AgentAuthoringChatSurface.tsx`):**
   - **Sibling mount outside `<form>` (mandatory):** `AgentDefinitionEditorClient` renders the outer flex wrapper with `<form onSubmit={editor.handleSave}>` in the left/primary column (`min-w-0 flex-1`) and mounts `<AgentAuthoringChatSurface>` as a **React sibling outside `<form>`** in both desktop split-pane and `<Drawer>` layouts. Never mount `<AiChat>` inside `<form>` (React synthetic `onSubmit` events bubble through portals and `<AiChat>`'s composer form does not call `stopPropagation()`, so nesting would accidentally fire **Save draft** on chat send).
   - **Session, reset & scope isolation:** `AgentDefinitionEditorClient` maintains a scope key `chatScopeKey = \`${currentOrgId ?? 'none'}:${mode}:${agentId ?? 'new'}\`` and a `conversationId` per scope key. Whenever `currentOrgId`, `mode`, or `agentId` changes, `aiOpen` resets to `false`, `preAiApplySnapshot` clears, and a fresh `conversationId` is minted so drafts from one organization or agent can never leak into another editor instance. `AgentAuthoringChatSurface` passes `onNewConversation` into `<AiChat key={\`${chatScopeKey}:${conversationId}\`} conversationId={conversationId} onNewConversation={onNewConversation} ... />`; when the operator clicks **Start new conversation** or discards a draft (`onDraftDiscarded` from `useAgentDefinitionEditor`), `AgentDefinitionEditorClient` mints a fresh `conversationId` so subsequent turns start clean without re-hydrating prior or discarded cards. Both modes pass `pageContext` (`{ pageId: 'agent_orchestrator.authoring.new', entityType: 'agent_orchestrator:agent_definition', recordId: '__new__' }` in New mode; `{ pageId: 'agent_orchestrator.authoring.edit', entityType: 'agent_orchestrator:agent_definition', recordId: agentId }` in Edit mode) so `resolvePageContext` auto-hydrates the latest fresh base draft on every follow-up turn.
   - **Zero Drawer flash, remount & resize behavior:** Because `AgentAuthoringChatSurface` is lazy-loaded only after the operator clicks **Draft with AI** (`aiOpen` starts `false`, so it never renders during SSR), `isWideDesktop` initializes synchronously from `typeof window !== 'undefined' && window.matchMedia('(min-width: 1280px)').matches` (no initial Drawer flash on desktop) and subscribes to `matchMedia` change events with cleanup in `useEffect`. Passing the editor-owned `conversationId` preserves the persisted thread across viewport resizes and Edit-mode reloads; note that Edit-mode Save briefly renders `<LoadingMessage>` (while `reloadKey` reloads the row) and crossing the `1280px` breakpoint switches containers, both of which remount `<AiChat>` (historical turns re-hydrate via `conversationId`, while any in-flight stream flushes to `localStorage` via `useAiChat` unmount cleanup — operators should let an in-flight reply finish before saving):
     - **Wide screens (`>= 1280px`):** Renders a collapsible right-hand split panel (`w-105 shrink-0`, `sticky top-4 h-160 max-h-svh`, `rounded-xl border border-border bg-card`) beside the editor form (`min-w-0 flex-1`), using Tailwind 4 scale tokens with zero arbitrary values. Includes an icon-only close button (`aria-label`) with `<X className="size-4" />`.
     - **Narrower screens (`< 1280px`):** Renders inside the shared `<Drawer>` with `<DrawerContent side="right">`, supporting `Escape` to close and focus trapping out of the box. After clicking **Apply to form**, shows a confirmation flash and allows closing or continuing the chat.
3. **Inline Draft Preview Card (`AgentDraftPreviewCard.tsx`, componentId `agent_orchestrator:draft-card`):**
   - Rendered inside `<AiChat>` via a route-scoped `createAiUiPartRegistry({ seedReservedPlaceholders: false })` registered inside `AgentAuthoringChatSurface` (zero mutation of `defaultAiUiPartRegistry`).
   - Displays:
     - Header: agent `label`, `custom.<slug>` badge (in Edit mode, always displays the locked `custom.<existingSlug>` so the preview matches what Apply writes), `StatusBadge` for `agentType` and `resultKind` (`research` / `proposal`).
     - Summary text from `payload.summary`.
     - When `payload.isPatch && payload.changedFields.length > 0`: a compact *"Updated fields"* list showing each modified field name (`agent_orchestrator.authoring.ai.card.changedFieldsLabel`).
     - Compact summary chips: selected `skills` count/names, direct + inherited `tools`, `allowedActions` (for `proposal`; shows *"Unrestricted"* chip when `null`), `outcomeSchema` field summary, and `facts` count.
     - If `payload.warnings.length > 0` (including unrestricted `allowedActions` on a `proposal` agent): `<Alert status="warning">` listing each warning.
     - If `payload.gaps.length > 0`: `<Alert status="warning">` listing each unavailable capability honestly.
     - Footer actions: primary `<Button type="button" size="sm" disabled={applyDisabled}>` **Apply to form** (or *"Re-apply to form"* once applied), disabled while `editor.busy` is `true` so a draft cannot be applied mid-save and silently overwritten by the reload.
4. **Apply & One-Click Undo in `useAgentDefinitionEditor`:**
   - `applyAiDraft(draftPayload)`:
     1. **Busy, org & Edit-target guards:** return immediately when `busy` is `true`. If `draftPayload.organizationId` is present and `currentOrgId` is non-null and they differ, refuse mutation with an error flash (`agent_orchestrator.authoring.ai.orgMismatchError`). In `edit` mode, when `form.slug` is non-empty and `draftPayload.draft.slug !== form.slug`, refuse mutation with an error flash (`agent_orchestrator.authoring.ai.agentMismatchError`) so a card generated against another `existingAgentId` can never overwrite the open agent.
     2. Tracks a client-side baseline `lastSyncedForm: AgentDefinitionFormState` in `useAgentDefinitionEditor` (initialized to `initialCreateForm()` in `create` mode, set to `recordToForm(active)` on every server record load / `reloadKey` refresh, updated to the resulting applied form after each `applyAiDraft`, and restored to the previous baseline on `undoAiApply`). Computes `overwrittenUnsavedFields: string[]` uniformly for both full and patch cards by listing every canonical `AgentDefinitionFormState` field (excluding `slug` in `edit` mode and deduplicating `outcomeSchemaText` under `outcomeSchema`) whose pre-apply `form[field]` differs from `lastSyncedForm[field]` **and** differs from the incoming applied form value — so refining across multiple unapplied cards never falsely flags earlier AI changes as manual edits. Saves the immediately preceding editor snapshot into `preAiApplySnapshot` (`{ form, lastSyncedForm, visualFieldsValid, savedModelSettings, overwrittenUnsavedFields }`), so **Undo last apply** always reverts both the form and baseline cleanly even across multiple iterative applies.
     3. In `edit` mode, **preserves `form.slug`** (slug is immutable after creation); in `create` mode, applies `draft.slug`.
     4. Applies `label`, `description`, `agentType`, `resultKind`, `instructions`, `tools`, `skills`, `allowedActions` (`draft.allowedActions ?? []`), `facts`, `outcomeSchema`, **`outcomeSchemaText: JSON.stringify(draft.outcomeSchema, null, 2)`**, `defaultProvider`, `defaultModel`, `temperature`, `maxOutputTokens`, `maxSteps`, `sampleInputText`, `requiredFeaturesText`, resets `visualFieldsValid` to `true`, and preserves `savedModelSettings` keys outside `temperature` and `maxOutputTokens` (merging any `draft.preservedModelSettings` without dropping existing opaque keys).
     5. Clears stale `errorMessage` / `fieldErrors` and calls `flash(t('agent_orchestrator.authoring.ai.appliedFlash', 'AI draft applied to form. Review and save when ready.'), 'success')`.
   - When `preAiApplySnapshot !== null`, renders an inline `<Alert status={preAiApplySnapshot.overwrittenUnsavedFields.length > 0 ? 'warning' : 'information'}>` banner above the form sections: *"AI draft applied — review sections below before saving."* When `overwrittenUnsavedFields.length > 0`, explicitly appends `agent_orchestrator.authoring.ai.undoBanner.overwrittenFields` listing the overwritten unsaved field names (*"Also replaced unsaved manual edits in: {fields}. Click Undo last apply to restore them."*). Includes `<Button type="button" variant="outline" size="sm">` **Undo last apply** (restores `form` including `outcomeSchema` & `outcomeSchemaText`, `lastSyncedForm`, `visualFieldsValid`, and `savedModelSettings`, clears snapshot, flashes info toast) and a dismiss `<IconButton aria-label="...">`. Undo is strictly client-local (see §4 for post-Undo follow-up behavior).
   - Every server record load in `useAgentDefinitionEditor`'s load effect (`reloadKey` refresh after save, publish, archive, discard, or a 409 conflict reload) as well as any organization/`agentId` switch clears `preAiApplySnapshot`, preventing a stale Undo banner from restoring an older form against a freshly reloaded `detail.updatedAt`. When `handleConfirmAction` succeeds on `confirmKind === 'discard'` (and a published/archived version remains), it also invokes the optional `onDraftDiscarded` callback so `AgentDefinitionEditorClient` mints a fresh `conversationId`.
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
| `components/authoring/useAgentDefinitionEditor.ts` *(modified)* | Client form state + `applyAiDraft` / `undoAiApply` snapshot | `AgentDefinitionEditorClient.tsx` | None | Clears snapshot on server record reload & org/agent switch | Persisting draft snapshots in DB (rejected: violates zero auto-persistence) |
| `components/authoring/AgentAuthoringChatSurface.tsx` *(new, < 250 LOC)* | `window.matchMedia` responsive layout (`xl:` split pane vs `< xl` `<Drawer>`), scoped `createAiUiPartRegistry`, mounts `<AiChat>` | Lazy-loaded by `AgentAuthoringChatSurface` import inside `AgentDefinitionEditorClient.tsx` | `@open-mercato/ui/ai` (`AiChat`, lazy chunk only) | Mounted only client-side (`aiOpen` starts `false`), initializes `matchMedia` synchronously (zero Drawer flash), cleans up listener in `useEffect`, resets on `chatScopeKey` (`orgId:mode:agentId`) change | Using global `AiDockProvider` (rejected: leaks route-local form callback across navigations) |
| `components/authoring/AgentDraftPreviewCard.tsx` *(new, < 220 LOC)* | Interactive UI part rendered inside `<AiChat>` with **Apply to form** callback | `AgentAuthoringChatSurface.tsx` | None (DS primitives + `lucide-react` only) | Pure stateless presentation + callback | Global `registerAiUiPart` (rejected: global singleton cannot safely bind to route-scoped editor setter) |
| `packages/ui/src/ai/AiAssistantLauncher.tsx` *(modified)* | Existing topbar launcher; filters `pickerAgents` on `showInLauncher !== false` while keeping full list for `openAiConversation` deep links | `AppShell.tsx` | Unchanged | None | Hardcoding excluded agent IDs in UI (rejected: couples OSS UI to Enterprise module IDs) |
| `packages/ui/src/ai/{useAiChat.ts,AiChat.tsx}` *(modified)* | Surface budget-abort `loop-finish` `stopReason` as a localized warning `<Alert>` without clearing tool rows | All `<AiChat>` hosts | Unchanged | None | Ignoring abort events or duplicating trace listeners in every consumer |

#### 3. Client Blob Guardrail

- `AgentDefinitionEditorClient.tsx` stays `< 300 LOC` (currently 247 LOC in PR #14748; adding the toggle button, Undo banner, and lazy sibling `<AgentAuthoringChatSurface>` stays within the 300 LOC ceiling).
- New client leaves `AgentAuthoringChatSurface.tsx` (`< 250 LOC`) and `AgentDraftPreviewCard.tsx` (`< 220 LOC`) each stay strictly below 300 LOC.
- `AgentAuthoringChatSurface` is loaded via `React.lazy(() => import('./AgentAuthoringChatSurface'))` behind `{aiOpen ? <React.Suspense ...> : null}` so `@open-mercato/ui/ai`'s `AiChat` and streaming runtime add **0 bytes** to initial `/backend/agents/new` and `/backend/agents/[id]/edit` loads until the operator clicks **Draft with AI**.

#### 4. Budgets

| Budget | Default target | Spec value |
|---|---|---|
| Generated backend page-root `"use client"` | 0 new unallowlisted | 0 (both `new/page.tsx` and `[id]/edit/page.tsx` remain Server Components) |
| Touched client page/root files over 300 LOC | 0 unless justified | 0 for client components (`AgentDefinitionEditorClient.tsx`, `AgentAuthoringChatSurface.tsx`, `AgentDraftPreviewCard.tsx` all `< 300 LOC`; note `useAgentDefinitionEditor.ts` is an existing 394-LOC state hook in PR #14748 receiving a small additive Apply/Undo patch) |
| Heavy browser libraries at page/provider root | 0 | 0 (`AiChat` lazy-loaded on demand inside `AgentAuthoringChatSurface`) |
| Per-route hydration smoke test | Required for changed interactive routes | Playwright specs covering `/backend/agents/new` and `/backend/agents/[id]/edit` |
| Performance evidence | Static check + build/boundary check | `yarn check:client-boundaries:fail` + scoped Jest/Playwright + `yarn workspace @open-mercato/enterprise typecheck` |

#### 5. Provider / Bootstrap Scope

| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| `createAiUiPartRegistry()` | No | Route-local inside `AgentAuthoringChatSurface` | Isolates `agent_orchestrator:draft-card` and its `onApplyDraft` closure to the active editor instance | Already narrowest possible scope |
| `ai-agents.generated.ts` / `ai-tools.generated.ts` | Generated registry | Existing `yarn generate` module discovery | Standard Open Mercato discovery for `agent_orchestrator.author` and its 2 tools | N/A (canonical mechanism) |

#### 6. Test and Evidence Plan

- Playwright hydration + interaction tests on `/backend/agents/new` and `/backend/agents/[id]/edit` (mocking `/api/ai_assistant/ai/chat` SSE response with an `agent_orchestrator:draft-card` tool output part).
- Verify `yarn check:client-boundaries:fail` passes with 0 new violations.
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
- `agent_orchestrator.authoring.ai.card.{title,applyButton,reapplyButton,appliedBadge,changedFieldsLabel,unrestrictedActionsChip,unrestrictedActionsWarning,skillsLabel,toolsLabel,inheritedToolsLabel,actionsLabel,factsLabel,gapsTitle,warningsTitle,schemaFieldsLabel}`
- `agent_orchestrator.authoring.ai.undoBanner.{title,description,overwrittenFields,undoButton,dismissAriaLabel}`
- `agent_orchestrator.authoring.ai.appliedFlash` — `"AI draft applied to form. Review and save when ready."`
- `agent_orchestrator.authoring.ai.undoneFlash` — `"Reverted form to state before AI apply."`
- `agent_orchestrator.authoring.ai.orgMismatchError` — `"This draft belongs to a different organization and cannot be applied here."`
- `agent_orchestrator.authoring.ai.agentMismatchError` — `"This draft targets a different agent and cannot be applied here."`
- `agent_orchestrator.authoring.ai.loadingPanel` — `"Loading AI assistant…"`

Add keys to all 5 locale files in `packages/ai-assistant/src/modules/ai_assistant/i18n/{en,pl,de,es,ko}.json`:
- `ai_assistant.errors.budgetStoppedTitle` — `"Assistant stopped before finishing"`
- `ai_assistant.errors.budgetToolCalls` — `"The assistant reached its tool-call limit for this turn. Send a narrower follow-up message to continue."`
- `ai_assistant.errors.budgetWallClock` — `"The assistant timed out before finishing this turn. Send a shorter follow-up message to continue."`
- `ai_assistant.errors.budgetTokens` — `"The assistant reached its token budget for this turn. Send a narrower follow-up message to continue."`

---

## Configuration

- No new environment variables required.
- Inherits `OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true` (module activation), `ai_assistant` provider configuration, tenant model allowlist, and per-agent model/prompt overrides at `/backend/config/ai-assistant/agents`.

---

## Migration & Compatibility

- **Database migrations:** None.
- **Backward compatibility (`BACKWARD_COMPATIBILITY.md`):**
  | Category | Surface | Change | Impact / Notes |
  |---|---|---|---|
  | Cat 2 (Types) | `AiAgentDefinition.showInLauncher?: boolean`; `AiAgentPageContextInput.conversationId?: string \| null`; `AiChatProps.onNewConversation?: () => void` | Additive optional properties | 100% backward-compatible (`showInLauncher` defaults to `true`; `conversationId` and `onNewConversation` optional). Recorded in `upgrade-notes/compatibility-records/2026-12-29-ao-ai-assisted-agent-authoring.md`. |
  | Cat 2 (Behavior — Warning) | `McpToolContext.sessionId` (unchanged type in `packages/shared`) | Populated with `effectiveSessionId` (`= conversationId`) for in-process chat agents via `agent-tools.ts` | Zero `packages/shared` type changes. **Behavioral disclosure:** Code Mode's `search` and `execute` tools (`codemode-tools.ts`) branch on `ctx.sessionId` to enable a per-session 10-call/60s cap and 5-minute search cache (`session-memory.ts`). No shipped agent whitelists Code Mode `search`/`execute`, but third-party chat agents whitelisting them will now have that per-session cap and cache active; disclosed in the upgrade note. |
  | Cat 7 (HTTP / URL) | `GET /api/ai_assistant/ai/agents` (`showInLauncher: boolean`); `/backend?openAiConversation=<id>` | Additive response field; deep-link preservation | Callers ignore unknown fields; `AiAssistantLauncher` filters only the picker so deep links to hidden agents still open under the exact `agentId`. |
  | Cat 12 (AI IDs) | `agent_orchestrator.author`, `agent_orchestrator.author_inspect_catalog`, `agent_orchestrator.author_propose_draft`, `agent_orchestrator:draft-card` | New permanent AI agent, tool, and UI part IDs | Names locked now for stability. (`agent_orchestrator` is currently classified Pre-GA in `BACKWARD_COMPATIBILITY.md` & `agent_orchestrator/AGENTS.md`, while still following upgrade-note discipline.) |
  | UI Chat runtime | `useAiChat` / `AiChat` warning codes `budget_tool_calls`, `budget_wall_clock`, `budget_tokens` | Additive error-code handling on mid-turn `loop-finish` budget abort | Surfaces warning `<Alert status="warning">` without removing partial tool/text output (suppressed when the final step already finished normally). |
  - `BACKWARD_COMPATIBILITY.md` §2 is intentionally left untouched because the file sits at `47,960 / 48,000` bytes under `scripts/check-upgrade-notes-fragments.mjs`; the additive type fields and `McpToolContext.sessionId` Code Mode behavioral disclosure are recorded in `upgrade-notes/compatibility-records/2026-12-29-ao-ai-assisted-agent-authoring.md` instead.
  - `INTERNAL_AO_TOOL_IDS` expansion only blocks the two brand-new internal authoring tools; no existing UI-defined agent could reference them.
  - Add an upgrade note fragment in `upgrade-notes/unreleased/2026-12-29-ao-ai-assisted-agent-authoring.md` documenting the built-in `agent_orchestrator.author` assistant, the additive `showInLauncher`, `AiAgentPageContextInput.conversationId`, and `AiChatProps.onNewConversation` properties, the `<AiChat>` budget-abort warning alert, and the behavioral note that populating `McpToolContext.sessionId` for in-process chat agents activates Code Mode's per-session call cap/cache for any third-party agent whitelisting `search`/`execute`.

---

## Implementation Plan

> **Prerequisite:** PR #14748 (`feat(agent_orchestrator): add UI-defined agent authoring APIs, commands, and cockpit UI`) merged to `main` (or branched directly from its tip). Before starting Phase 2, re-verify symbol names, limits, and line references against the merged PR #14748 commit.

### Phase 1: OSS Seams (Launcher Visibility, Conversation Context, Budget-Abort Alert & Docs)

- **Depends on:** None.
- **Exit gate:** Scoped Jest tests pass for `ai-assistant` (`agents/route`, `agent-runtime`, `agent-tools`) and `ui` (`AiAssistantLauncher` picker + deep-link, `useAiChat`/`AiChat` budget abort incl. 0-output wall-clock precedence over `empty_response`), `yarn workspace @open-mercato/ai-assistant build`, `yarn workspace @open-mercato/ui typecheck`, and `yarn workspace @open-mercato/app typecheck` pass (`@open-mercato/ai-assistant` has no standalone `typecheck` script and its `tsconfig.json` inherits root `exclude: ["packages"]`, so `@open-mercato/app typecheck` typechecks its workspace-exported sources), `yarn i18n:check-sync` passes, and `node scripts/check-upgrade-notes-fragments.mjs` passes.

1. Add optional `showInLauncher?: boolean` to `AiAgentDefinition` and optional `conversationId?: string | null` to `AiAgentPageContextInput` in `packages/ai-assistant/src/modules/ai_assistant/lib/ai-agent-definition.ts`.
2. Thread `effectiveSessionId` as `conversationId` into `composeSystemPromptWithMeta` (`agent-runtime.ts`) and populate existing `McpToolContext.sessionId` from `input.conversationId ?? undefined` (omitted when absent) in `buildToolHandlerContext` (`agent-tools.ts`).
3. Serialize `showInLauncher: agent.showInLauncher !== false` in `packages/ai-assistant/src/modules/ai_assistant/api/ai/agents/route.ts` and update its `openApi` description.
4. Update `packages/ui/src/ai/AiAssistantLauncher.tsx` to preserve the full `agents` list for exact `openAiConversation` deep-link matching (`agents.find(...)`) while falling back on a miss to `pickerAgents[0]` (no-op when `pickerAgents` is empty, never `agents[0]`), and deriving `pickerAgents` (`showInLauncher !== false`) for the picker, `Cmd/Ctrl+L` shortcut, `AI_ASSISTANT_LAUNCHER_OPEN_EVENT` listener, and trigger visibility.
5. Update `packages/ui/src/ai/useAiChat.ts` and `packages/ui/src/ai/AiChat.tsx` to surface mid-turn `loop-finish` budget aborts as warning `<Alert status="warning">` with a neutral localized title via `resolveChatErrorTitle` (`ai_assistant.errors.budgetStoppedTitle`, running before `isEmpty` so budget alerts take precedence over `empty_response` on 0-output aborts, and suppressing the warning when the final step finished normally), add optional `onNewConversation?: () => void` on `AiChatProps`, and add localized keys in `packages/ai-assistant/src/modules/ai_assistant/i18n/{en,pl,de,es,ko}.json`.
6. Update `apps/docs/docs/framework/ai-assistant/{agents,launcher}.mdx`, create `upgrade-notes/compatibility-records/2026-12-29-ao-ai-assisted-agent-authoring.md` (leaving `BACKWARD_COMPATIBILITY.md` §2 untouched), and add unit tests covering all Phase 1 seams (including `openAiConversation` deep-link exact match + `pickerAgents[0]` miss fallback / empty no-op, `AI_ASSISTANT_LAUNCHER_OPEN_EVENT` gating on `pickerAgents`, `onNewConversation`, neutral budget alert title, 0-output budget-abort precedence over `empty_response`, and final-step budget-warning suppression).

### Phase 2: Shared Schema/Catalog Helpers, Patch Tools & Built-In `agent_orchestrator.author`

- **Depends on:** Phase 1 and merged PR #14748.
- **Exit gate:** `yarn generate` succeeds with `agent_orchestrator.author` in `ai-agents.generated.ts` (absent from AO `agentRegistry.list`), all Phase 2 unit tests AND the runtime-level 2-turn `streamText` input test pass, and `yarn workspace @open-mercato/enterprise typecheck` passes.

1. Extract pure `buildManagedProposalSchema`, `defaultResearchSchema`, and `updateProposalAllowedActions` into `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/outcomeSchemaBuilders.ts`, and re-export them from `components/authoring/types.ts` and `components/authoring/schemaValidation.ts` (keeps client bundle free of server imports and unblocks step 4 below).
2. Extract `loadAuthoringCatalog()` from `packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/catalog/route.ts` into `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/loadAuthoringCatalog.ts`, refactor `catalog/route.ts` to call it, and add optional `callerAcl` support to `validateAndCompileAgentDefinition`.
3. Create zero-dependency leaf `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringConstants.ts` (`AGENT_AUTHOR_ID`, `AUTHOR_INSPECT_CATALOG_TOOL_ID`, `AUTHOR_PROPOSE_DRAFT_TOOL_ID`, `AGENT_DRAFT_CARD_COMPONENT_ID`) and add both tool IDs to `INTERNAL_AO_TOOL_IDS` in `compileAgentDefinition.ts`.
4. Implement `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringTools.ts` (`loadAuthoringBaseDraft`, `cardPayloadToBaseDraft`, `authorInspectCatalogTool`, `authorProposeDraftTool`, `buildDraftCardPayload`, `agentDraftCardPayloadSchema`, `AgentDraftCardPayload`) per §4–§5 (explicit `conversation.ownerUserId === userId` + `agentId` check, DB `row.sampleInput` normalized via `normalizeStoredSampleInput`, server-stamped ISO `generatedAt` on `AgentDraftCardPayload` validated strictly in `agentDraftCardPayloadSchema`, Edit freshness rule `Math.min(Date.parse(payload.generatedAt), cardMessage.createdAt.getTime()) > dbRow.updatedAt.getTime()`, strict Zod `agentDraftCardPayloadSchema` using Save limits from `data/validators.ts` + `cardPayloadToBaseDraft` conversion with invalid-JSON skip, compact default catalog caps, `AI_AGENT_HTTP_MAX_OUTPUT_TOKENS` / `compileAgentDefinition.ts` / `data/validators.ts` limits, fail-closed `proposalPayloadSchema` pre-validation and `research` rejection returning `agent_definition_invalid_outcome_schema` + `fieldErrors.proposalPayloadSchema`, `updateProposalAllowedActions` sync, conditional `defaultResearchSchema()`, truncation guard on both `outcomeSchema` and `proposalPayloadSchema`, `agent_definition_slug_exists` / `agent_definition_invalid_sample_input`, and LLM-readable error strings formatting `fieldErrors`, `missingFeatures`, and the full-patch retry reminder); export both tools in `ai-tools.ts`.
5. Implement `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringAgent.ts` (`AGENT_AUTHOR_SYSTEM_PROMPT` incl. same-turn full-patch retry rule, `hydrateAgentAuthoringPageContext`, loop budget `maxSteps: 10 / maxToolCalls: 10 / maxWallClockMs: 60_000 / maxTokens: 250_000`) and register via `defineAiAgent` in `ai-agents.ts`.
6. Run `yarn generate` and add unit + runtime tests covering: catalog extraction & `INTERNAL_AO_TOOL_IDS`, `author_inspect_catalog` (compact defaults, filtering, ACL anti-escalation), `author_propose_draft` (New turn-1 full draft including default proposal envelope, malformed `proposalPayloadSchema` such as missing `type: 'object'` or bare field map rejected with `agent_definition_invalid_outcome_schema` + `fieldErrors.proposalPayloadSchema` and retry text, `proposalPayloadSchema` supplied when effective `resultKind === 'research'` rejected with `agent_definition_invalid_outcome_schema` + `fieldErrors.proposalPayloadSchema`, New turn-2 patch via `ctx.sessionId`, multi-field patch fails validation and same-turn retry resending full patch keeps all requested fields, Edit freshness `card generated (T1) → apply → manual edit → save (T2) → assistant message persisted at stream end (T3) → follow-up` expecting the DB row, forged future `generatedAt` via conversation import clamped by `cardMessage.createdAt`, DB `sampleInput` unwrapped via `normalizeStoredSampleInput`, `allowedActions` patch add/remove/`null → list`, existing `research` patch preserving custom `outcomeSchema` vs `proposal → research` defaulting, Edit patch preserving truncated instructions & `requiredFeatures` & `savedModelSettings` & Save-limit `label`/`description` hydration (empty / >500-char description, 121–160-char label), `confirmOverwriteTruncatedFields` guard on `outcomeSchema` & `proposalPayloadSchema`, malformed/forged persisted `uiParts` (incl. missing/invalid `generatedAt`) & invalid `sampleInputText` JSON fallthrough, shared-conversation participant denied by `ownerUserId` check, `allowedActions: [] → null` warning, `gaps[]`, slug collision `agent_definition_slug_exists`, `sampleInput` 32 KB `agent_definition_invalid_sample_input`, LLM-readable error formatting for `fieldErrors` incl. allowlist `400`, `missingFeatures` (`agent_definition_tool_acl_escalation` / `agent_definition_feature_acl_escalation`), and fallback messages), `hydrateAgentAuthoringPageContext` (New + Edit, fail-closed ACL, cross-org & shared-participant isolation, truncation notices), and a **runtime-level 2-turn `runAiAgentText` test** (in `authoringAgent.test.ts`) asserting that Turn 2's model prompt actually receives the persisted Turn 1 draft.

### Phase 3: Responsive Editor UI, Draft Card, Apply + Undo & Integration Tests

- **Depends on:** Phase 2.
- **Exit gate:** Component unit tests pass, Playwright `TC-AGENT-UIDEF-004.spec.ts` passes, `yarn check:client-boundaries:fail` + `yarn i18n:check-sync` + `yarn i18n:check-values --baseline` + `yarn i18n:check-usage` pass, and one recorded or manual real-model smoke check confirms prompt compliance and logs measured per-turn token totals and wall-clock duration to validate `maxTokens` and `maxWallClockMs`.

1. Update `packages/enterprise/src/modules/agent_orchestrator/components/authoring/useAgentDefinitionEditor.ts` with `lastSyncedForm` baseline tracking, `applyAiDraft`, `undoAiApply`, `dismissUndoBanner`, `preAiApplySnapshot` (including baseline-based `overwrittenUnsavedFields` detection), and optional `onDraftDiscarded` callback (guarding `applyAiDraft` while `busy` is `true`, setting both `outcomeSchema` and `outcomeSchemaText`, resetting `visualFieldsValid`, preserving `slug` in Edit mode and opaque `savedModelSettings`, enforcing cross-org refusal and Edit-mode slug-mismatch refusal `agentMismatchError`, clearing `preAiApplySnapshot` and refreshing `lastSyncedForm` on every server record load (`reloadKey` refresh after save/publish/archive/discard/409 conflict) and org/agent switch, and invoking `onDraftDiscarded` after draft discard).
2. Create `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentDraftPreviewCard.tsx` (`< 220 LOC`) rendering summary, `changedFields` on patches, selected skills/tools/actions/facts, `<Alert status="warning">` for `warnings` (including unrestricted `allowedActions`) and `gaps`, and **Apply to form** (disabled while `editor.busy` is `true`).
3. Create `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentAuthoringChatSurface.tsx` (`< 250 LOC`) with `xl:` split panel (`w-105`, `sticky top-4 h-160 max-h-svh`) / `< xl` `<Drawer>` (`<DrawerContent side="right">`), route-scoped `createAiUiPartRegistry`, New + Edit `pageContext`, `contextItems`, starter suggestions, and `<AiChat key={\`${chatScopeKey}:${conversationId}\`} conversationId={conversationId} onNewConversation={onNewConversation} ... />`.
4. Update `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentDefinitionEditorClient.tsx` (`< 300 LOC`) mounting `<AgentAuthoringChatSurface>` as a **React sibling outside `<form onSubmit={editor.handleSave}>`**, adding the `useAiAssistantAvailable()` + `!editor.orgScopeRequired` gated "Draft with AI" trigger, inline Undo banner (`<Alert status="warning">` listing `overwrittenUnsavedFields` when non-empty, else `<Alert status="information">`), org/agent-switch session reset, and minting a fresh `conversationId` on both `onNewConversation` and `onDraftDiscarded`.
5. Add all i18n keys across `packages/enterprise/src/modules/agent_orchestrator/i18n/{en,pl,de,es,ko}.json` and create `upgrade-notes/unreleased/2026-12-29-ao-ai-assisted-agent-authoring.md`.
6. Add component unit tests (`AgentDraftPreviewCard.test.tsx`, `useAgentDefinitionEditor.aiApply.test.tsx`, `AgentAuthoringChatSurface.test.tsx`) and Playwright integration test `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-UIDEF-004.spec.ts` covering all scenarios in the Acceptance Criteria table below.

### Acceptance Criteria & Traceability

| Requirement | Verifiable Criterion | Phase | Verification / Test |
|---|---|---|---|
| Multi-turn New refinement | Turn 2 prompt hydrates Turn 1 persisted draft; `author_propose_draft` merges patch via `ctx.sessionId` without dropping untouched fields and outputs `changedFields` | 1, 2 | `authoringAgent.test.ts` (runtime 2-turn `runAiAgentText`) + `authoringAssistantTools.test.ts` |
| Same-turn patch retry completeness | When a multi-field `author_propose_draft` patch returns `{ ok: false }` (not persisted), its error instructs resending the full patch relative to `<current_authoring_draft>`; retrying with all requested fields preserves every patched field | 2 | `authoringAssistantTools.test.ts` |
| Edit-mode saved-edit freshness | Sequence `card generated (T1) → apply → manual edit → save (T2) → assistant message persisted at stream end (T3) → follow-up` selects the DB row (`Math.min(Date.parse(payload.generatedAt), cardMessage.createdAt.getTime()) <= dbRow.updatedAt.getTime()`), preserving the manual edit; forged future `generatedAt` via conversation import is clamped by `cardMessage.createdAt`; DB `sampleInput` is normalized via `normalizeStoredSampleInput`; malformed persisted `uiParts` (incl. missing/invalid `generatedAt`) safely fall through | 2, 3 | `authoringAssistantTools.test.ts` + `TC-AGENT-UIDEF-004.spec.ts` |
| Edit-mode non-lossy patch | Omitted fields preserve full un-truncated instructions (up to 32 KB), `outcomeSchema`, `requiredFeatures`, and opaque `savedModelSettings`; overwriting truncated field (including via `proposalPayloadSchema`) blocked without `confirmOverwriteTruncatedFields: true`; `slug` stays locked | 2, 3 | `authoringAssistantTools.test.ts` + `TC-AGENT-UIDEF-004.spec.ts` |
| `allowedActions` patch & proposal envelope sync | Patching `allowedActions` (add, remove, `null → list`) without `proposalPayloadSchema` rewrites the envelope `type` node via `updateProposalAllowedActions`; new `proposal` with neither schema field gets a valid default envelope; malformed `proposalPayloadSchema` (missing `type: 'object'`, nullable, empty `properties`, or bare field map) and any `proposalPayloadSchema` supplied when effective `resultKind === 'research'` are rejected fail-closed with `{ ok: false, code: 'agent_definition_invalid_outcome_schema', error, fieldErrors: { proposalPayloadSchema: [...] } }` | 2 | `authoringAssistantTools.test.ts` |
| Start new conversation reset | Clicking **Start new conversation** invokes `onNewConversation`, minting a fresh `conversationId` so subsequent turns do not re-hydrate or patch prior cards | 1, 3 | `AiChat.test.tsx` + `AgentAuthoringChatSurface.test.tsx` + `TC-AGENT-UIDEF-004.spec.ts` |
| Budget-abort UX | Mid-turn `loop-finish` with `budget-tool-calls` / `budget-wall-clock` / `budget-tokens` renders warning `<Alert status="warning">` with neutral localized title `ai_assistant.errors.budgetStoppedTitle` (taking precedence over `empty_response` on 0-output wall-clock aborts) while keeping partial tool rows/text; final-step normal completion suppresses the warning | 1 | `useAiChat.budgetAbort.test.tsx` + `AiChat.test.tsx` |
| Zero accidental save on chat submit | Sending a chat message in both desktop split pane and `<Drawer>` triggers zero `POST`/`PUT` calls to `/api/agent_orchestrator/agent-definitions*` | 3 | `TC-AGENT-UIDEF-004.spec.ts` (network request assertion) |
| Full Apply + Undo fidelity & reload safety | **Apply to form** is disabled (and `applyAiDraft` guarded) while `editor.busy` is `true`; Apply sets `outcomeSchema`, `outcomeSchemaText`, `visualFieldsValid=true`, preserves `savedModelSettings`; Save persists the new schema; Undo restores exact pre-apply snapshot; every server record load (`reloadKey` refresh after save/publish/archive/discard/409 conflict) clears `preAiApplySnapshot`; discarding a draft mints a fresh `conversationId` | 3 | `useAgentDefinitionEditor.aiApply.test.tsx` + `AgentDraftPreviewCard.test.tsx` + `TC-AGENT-UIDEF-004.spec.ts` |
| Unsaved manual edit overwrite notice | `useAgentDefinitionEditor` tracks `lastSyncedForm` (initialized to `initialCreateForm()` / `recordToForm(active)`, updated on Apply, restored on Undo) and lists a field in `overwrittenUnsavedFields` only when `form[field]` differs from both `lastSyncedForm[field]` and the incoming value: applying card 2 after skipping card 1 on an untouched form yields an empty list (New & Edit), whereas manual edits made before or after an Apply switch the Undo banner to `<Alert status="warning">` listing those fields and **Undo last apply** restores them | 3 | `useAgentDefinitionEditor.aiApply.test.tsx` |
| Unrestricted actions warning | Proposal with `allowedActions: []` normalizes to `null` and shows `<Alert status="warning">` on `AgentDraftPreviewCard` | 2, 3 | `authoringAssistantTools.test.ts` + `AgentDraftPreviewCard.test.tsx` |
| ACL anti-escalation (catalog & draft) | Caller lacking a tool/skill's `requiredFeatures` or a requested `requiredFeatures` entry never sees it in `author_inspect_catalog` and receives `{ ok: false, code: 'agent_definition_tool_acl_escalation' \| 'agent_definition_feature_acl_escalation', missingFeatures, error }` from `author_propose_draft` (upstream 403, with `error` formatted from `missingFeatures`; `422 agent_definition_unknown_feature` only for undeclared features; `400` for allowlist) | 2 | `loadAuthoringCatalog.test.ts` + `authoringAssistantTools.test.ts` |
| Cross-organization & participant isolation | Missing `organizationId`, non-member org, another org's `recordId`/`conversationId`, or a shared-conversation participant (`conversation.ownerUserId !== userId`) fails closed (`null` hydration / `organization_scope_required`) without leaking foreign definitions or cards | 2 | `authoringAgent.test.ts` + `authoringAssistantTools.test.ts` |
| Honest capability gap reporting | Unavailable capabilities requested by the operator are returned in `gaps[]` and rendered inside `<Alert status="warning">` on `AgentDraftPreviewCard` | 2, 3 | `authoringAssistantTools.test.ts` + `AgentDraftPreviewCard.test.tsx` |
| Trigger gating & org/agent switch reset | Trigger hidden when `useAiAssistantAvailable()` is `false` or `orgScopeRequired` is `true`; switching org or `agentId` closes panel, mints new `conversationId`, clears Undo snapshot | 3 | `useAgentDefinitionEditor.aiApply.test.tsx` + `TC-AGENT-UIDEF-004.spec.ts` |
| Cross-org & Edit-target card refusal | Applying a card whose `organizationId !== currentOrgId` refuses mutation and flashes `orgMismatchError`; in Edit mode, applying a card whose `draft.slug !== form.slug` refuses mutation and flashes `agentMismatchError` | 3 | `useAgentDefinitionEditor.aiApply.test.tsx` |
| Slug collision & `sampleInput` cap | Create-mode existing slug returns `agent_definition_slug_exists`; `sampleInput > 32 KB` returns `agent_definition_invalid_sample_input`; all errors include LLM-readable summary | 2 | `authoringAssistantTools.test.ts` |
| Launcher exclusion & deep links | `agent_orchestrator.author` is absent from `Cmd/Ctrl+L` picker, `AI_ASSISTANT_LAUNCHER_OPEN_EVENT` ignores open when `pickerAgents` is empty, agent is absent from `/backend/agents`, present in `/backend/config/ai-assistant/agents`, `/backend?openAiConversation=<id>` still opens under exact `agent_orchestrator.author`, and a deep-link miss falls back to `pickerAgents[0]` (no-op when empty, never opening a hidden assistant) | 1, 2, 3 | `AiAssistantLauncher.test.tsx` + `TC-AGENT-UIDEF-004.spec.ts` |
| Real-model smoke check | Live LLM turn completes New + follow-up refinement within loop budget without malformed schema errors, logging measured per-turn token totals and wall-clock duration to confirm `maxTokens` and `maxWallClockMs` headroom | 3 | Manual/recorded verification run logged in PR evidence |

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `upgrade-notes/compatibility-records/2026-12-29-ao-ai-assisted-agent-authoring.md` | Create | Compatibility record for additive type fields (`AiAgentPageContextInput.conversationId?`, `AiAgentDefinition.showInLauncher?`, `AiChatProps.onNewConversation?`) and `McpToolContext.sessionId` Code Mode disclosure (keeping `BACKWARD_COMPATIBILITY.md` under its 48 KB ceiling) |
| `packages/ai-assistant/src/modules/ai_assistant/lib/ai-agent-definition.ts` | Modify | Add additive `showInLauncher?: boolean` & `AiAgentPageContextInput.conversationId?: string \| null` |
| `packages/ai-assistant/src/modules/ai_assistant/lib/agent-runtime.ts` | Modify | Forward `effectiveSessionId` as `conversationId` into `composeSystemPromptWithMeta` / `resolvePageContext` |
| `packages/ai-assistant/src/modules/ai_assistant/lib/agent-tools.ts` | Modify | Populate existing `McpToolContext.sessionId` from `input.conversationId` in `buildToolHandlerContext` |
| `packages/ai-assistant/src/modules/ai_assistant/api/ai/agents/route.ts` | Modify | Serialize `showInLauncher` in response |
| `packages/ai-assistant/src/modules/ai_assistant/i18n/{en,pl,de,es,ko}.json` | Modify | Localized budget-abort warning copy |
| `packages/ui/src/ai/AiAssistantLauncher.tsx` | Modify | Filter `pickerAgents` on `showInLauncher !== false`; preserve full list for exact `openAiConversation` deep links with `pickerAgents[0]` miss fallback |
| `packages/ui/src/ai/useAiChat.ts` | Modify | Emit warning error on mid-turn `loop-finish` budget `stopReason` (suppressed on normal final step) without deleting partial message |
| `packages/ui/src/ai/AiChat.tsx` | Modify | Map budget-abort error codes to `status="warning"` + localized copy & neutral title; add optional `onNewConversation` callback |
| `apps/docs/docs/framework/ai-assistant/{agents,launcher}.mdx` | Modify | Document `showInLauncher`, `conversationId` page-context input, and launcher deep-link behavior |
| `packages/ai-assistant/src/modules/ai_assistant/api/ai/agents/__tests__/route.test.ts` | Modify | Unit tests for `showInLauncher` serialization on `GET /api/ai_assistant/ai/agents` |
| `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/agent-runtime.test.ts` | Modify | Unit tests for `conversationId` forwarding into `composeSystemPromptWithMeta` / `resolvePageContext` |
| `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/agent-tools.test.ts` | Modify | Unit tests for `McpToolContext.sessionId` population from `input.conversationId ?? undefined` |
| `packages/ui/src/ai/__tests__/AiAssistantLauncher.test.tsx` | Modify | Unit tests for `pickerAgents` filtering, `AI_ASSISTANT_LAUNCHER_OPEN_EVENT` gating, exact deep-link match, and `pickerAgents[0]` miss fallback |
| `packages/ui/src/ai/__tests__/AiChat.test.tsx` | Modify | Unit tests for `onNewConversation` callback and budget-abort warning alert title/copy |
| `packages/ui/src/ai/__tests__/useAiChat.budgetAbort.test.tsx` | Create | Unit tests for mid-turn budget-abort emission, 0-output precedence over `empty_response`, and normal final-step suppression |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringConstants.ts` | Create | Zero-dependency leaf constants (`AGENT_AUTHOR_ID`, `AUTHOR_*_TOOL_ID`, `AGENT_DRAFT_CARD_COMPONENT_ID`) |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/outcomeSchemaBuilders.ts` | Create | Shared pure `defaultResearchSchema`, `buildManagedProposalSchema`, & `updateProposalAllowedActions` (Phase 2 Step 1) |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/loadAuthoringCatalog.ts` | Create | Shared ACL-filtered authoring catalog loader |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/agentDefinitionValidation.ts` | Modify | Accept optional pre-resolved `callerAcl?: CallerAclSnapshot` in `ValidateAndCompileDefinitionParams` / `validateAndCompileAgentDefinition` |
| `packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/catalog/route.ts` | Modify | Delegate to `loadAuthoringCatalog` |
| `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/compileAgentDefinition.ts` | Modify | Add authoring meta-tools (from `authoringConstants.ts`) to `INTERNAL_AO_TOOL_IDS` |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringTools.ts` | Create | `loadAuthoringBaseDraft`, `author_inspect_catalog`, & patch-capable `author_propose_draft` |
| `packages/enterprise/src/modules/agent_orchestrator/lib/authoring/authoringAgent.ts` | Create | `agent_orchestrator.author` definition, prompt, & `resolvePageContext` |
| `packages/enterprise/src/modules/agent_orchestrator/ai-tools.ts` | Modify | Export the 2 authoring tools |
| `packages/enterprise/src/modules/agent_orchestrator/ai-agents.ts` | Modify | Export `agent_orchestrator.author` via `defineAiAgent` |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/types.ts` | Modify | Re-export `defaultResearchSchema` & `buildManagedProposalSchema` from `outcomeSchemaBuilders.ts` |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/schemaValidation.ts` | Modify | Re-export `updateProposalAllowedActions` from `outcomeSchemaBuilders.ts` |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/useAgentDefinitionEditor.ts` | Modify | Add `applyAiDraft` (incl. `outcomeSchemaText`, `visualFieldsValid`, `savedModelSettings`, `overwrittenUnsavedFields`, org & Edit-slug guards), `undoAiApply`, `preAiApplySnapshot`, and `onDraftDiscarded` |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentDraftPreviewCard.tsx` | Create | Inline chat draft preview card UI part (with `changedFields`, warnings, gaps) |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentAuthoringChatSurface.tsx` | Create | Lazy-loaded responsive split-pane / drawer `<AiChat>` host |
| `packages/enterprise/src/modules/agent_orchestrator/components/authoring/AgentDefinitionEditorClient.tsx` | Modify | Header trigger, Undo banner, `onNewConversation` / `onDraftDiscarded` id minting, lazy sibling chat surface outside `<form>` |
| `packages/enterprise/src/modules/agent_orchestrator/i18n/{en,pl,de,es,ko}.json` | Modify | Localized authoring chat, card, and refusal copy |
| `upgrade-notes/unreleased/2026-12-29-ao-ai-assisted-agent-authoring.md` | Create | Upgrade note for additive seams, `McpToolContext.sessionId` Code Mode note, & built-in authoring assistant |
| `packages/enterprise/src/modules/agent_orchestrator/__tests__/loadAuthoringCatalog.test.ts` | Create | Unit tests for shared catalog loader & ACL anti-escalation |
| `packages/enterprise/src/modules/agent_orchestrator/__tests__/authoringAssistantTools.test.ts` | Create | Unit tests for `author_inspect_catalog`, `author_propose_draft`, `loadAuthoringBaseDraft`, and `INTERNAL_AO_TOOL_IDS` |
| `packages/enterprise/src/modules/agent_orchestrator/__tests__/authoringAgent.test.ts` | Create | Unit tests for `hydrateAgentAuthoringPageContext` and runtime 2-turn `runAiAgentText` hydration |
| `packages/enterprise/src/modules/agent_orchestrator/__tests__/AgentDraftPreviewCard.test.tsx` | Create | Component tests for draft preview card (`changedFields`, warnings, gaps, Apply) |
| `packages/enterprise/src/modules/agent_orchestrator/__tests__/useAgentDefinitionEditor.aiApply.test.tsx` | Create | Hook tests for Apply/Undo, `overwrittenUnsavedFields`, reload clearing, org & Edit-slug refusal, and discard reset |
| `packages/enterprise/src/modules/agent_orchestrator/__tests__/AgentAuthoringChatSurface.test.tsx` | Create | Component tests for responsive split-pane/Drawer layout, scoped registry, and `onNewConversation` |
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
- **Mitigation:** Hydrated fields are truncated to strict length caps, wrapped in explicit `<current_authoring_draft>` data delimiters marked untrusted in `AGENT_AUTHOR_SYSTEM_PROMPT`, the agent is strictly `readOnly: true` / `mutationPolicy: 'read-only'` with zero write tools, and every proposed draft requires explicit human review and clicking **Apply to form** + **Save draft**.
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

#### 5. LLM Schema Drift, Non-Convergent Repair Loop, or Budget Abort
- **Scenario:** The model emits an `outcomeSchema` using forbidden keywords (`oneOf`, `$ref`, `format`) or hits `maxToolCalls`/`maxWallClockMs` (note `agent-runtime.ts` checks `>=` and counts `meta.update_task_plan`), causing an aborted turn after tool calls.
- **Severity:** Medium
- **Affected area:** `author_propose_draft`, `agent_orchestrator.author` loop budget, `useAiChat`/`AiChat`
- **Mitigation:** For `proposal` agents, `author_propose_draft` pre-validates any supplied `proposalPayloadSchema` fail-closed (rejecting malformed schemas and `research`-mode usage with `agent_definition_invalid_outcome_schema` + `fieldErrors.proposalPayloadSchema` instead of silently substituting `{ note }`), builds the 4-level envelope deterministically via `buildManagedProposalSchema` / `updateProposalAllowedActions`, and returns concise LLM-readable validation error strings for fast self-repair. Compact default catalog payloads (40/20/40 without descriptions unless filtered) and loop budget `maxSteps: 10`, `maxToolCalls: 10`, `maxWallClockMs: 60_000`, `maxTokens: 250_000` account for per-step input accumulation and `mergeUiPartsIntoToolResult` (validated by measured token totals in Phase 3). When a turn aborts mid-turn on any budget stop reason (`budget-tool-calls`, `budget-wall-clock`, `budget-tokens`), `useAiChat`/`AiChat` surfaces a localized `<Alert status="warning">` while preserving partial tool output so the operator can send a narrower follow-up.
- **Residual risk:** Low — bounded cost/latency, visible abort feedback, and guaranteed-valid cards when emitted.

#### 6. Accidental Form Save on Chat Submit (Nested `<form>` Bubbling)
- **Scenario:** Mounting `<AiChat>` (which renders its own composer `<form>` without `stopPropagation()`) inside `AgentDefinitionEditorClient`'s `<form onSubmit={editor.handleSave}>` causes React synthetic `onSubmit` events to bubble (even across `<Drawer>` portals), accidentally triggering **Save draft** on chat submission.
- **Severity:** High
- **Affected area:** `AgentDefinitionEditorClient`, `AgentAuthoringChatSurface`
- **Mitigation:** `AgentAuthoringChatSurface` is mounted strictly as a React sibling outside `<form onSubmit={editor.handleSave}>` in both desktop split-pane and `<Drawer>` layouts, verified by a Playwright network assertion confirming zero `POST`/`PUT` requests to `/api/agent_orchestrator/agent-definitions*` on chat submit.
- **Residual risk:** Negligible.

#### 7. Admin Prompt Override Breaking Tool-Call Compliance
- **Scenario:** An admin with `ai_assistant.settings.manage` edits `agent_orchestrator.author`'s prompt override in `/backend/config/ai-assistant/agents` and inadvertently breaks instructions.
- **Severity:** Low
- **Affected area:** `/backend/config/ai-assistant/agents`, authoring chat UX
- **Mitigation:** Tool-level Zod schemas and `validateAndCompileAgentDefinition` remain server-enforced regardless of prompt text; admins can reset the prompt override to the built-in default in one click.
- **Residual risk:** Low — UX degradation only (no security or data-integrity impact), self-service reset available.

#### 8. Client Bundle Bloat / Hydration Mismatch in Editor Routes
- **Scenario:** Importing `<AiChat>` eagerly into `AgentDefinitionEditorClient` inflates initial JS bundle for every editor load, or rendering different layout markup on SSR vs client for the `xl:` split pane causes React hydration warnings.
- **Severity:** Medium
- **Affected area:** `/backend/agents/new`, `/backend/agents/[id]/edit`
- **Mitigation:** `AgentAuthoringChatSurface` is lazy-loaded via `React.lazy` only after the user clicks **Draft with AI** (`aiOpen` starts `false`, so SSR renders identical markup and `matchMedia` initializes synchronously on client mount without a Drawer flash); `conversationId` is scoped per `${organizationId}:${mode}:${agentId ?? 'new'}` and preserved across viewport resizes while resetting on org/agent switch.
- **Residual risk:** Negligible — verified by Playwright route-load + `yarn check:client-boundaries:fail`.

#### 9. Mocked-SSE Tests Masking Prompt/History Regressions & Open Prerequisite PR #14748
- **Scenario:** Stubbed SSE Playwright tests verify UI wiring but cannot detect prompt/history drops; prerequisite PR #14748 may adjust editor types or validation limits before merge.
- **Severity:** Medium
- **Affected area:** Test suite & Phase 2–3 alignment
- **Mitigation:** Phase 2 includes a runtime-level 2-turn `runAiAgentText` test asserting actual model prompt hydration and server-side patch merging; Phase 3 exit gate requires one recorded/manual real-model smoke check; Phase 2 begins with a re-check against the merged PR #14748 commit.
- **Residual risk:** Low.

#### 10. Same-Turn Patch Retry or Second Proposal Dropping Fields
- **Scenario:** Because `persistAssistantOnStreamCompletion` only persists assistant `uiParts` after the SSE stream finishes, a failed `{ ok: false }` `author_propose_draft` patch (or an earlier call in the same turn) is not present in `loadAuthoringBaseDraft`. If the model retries with only the repaired field subset, other requested changes from the failed call are silently dropped.
- **Severity:** Medium
- **Affected area:** `AGENT_AUTHOR_SYSTEM_PROMPT`, `author_propose_draft`
- **Mitigation:** Both `AGENT_AUTHOR_SYSTEM_PROMPT` (§4) and the `{ ok: false, error }` message returned by `author_propose_draft` (§5 step 9) explicitly instruct the model to resend the complete patch relative to `<current_authoring_draft>` on any retry or second same-turn proposal; covered by a Phase 2 multi-field retry unit test.
- **Residual risk:** Low — user also inspects `changedFields` on the card before clicking Apply.

#### 11. Apply Silently Overwriting Unsaved Manual Form Edits
- **Scenario:** An operator edits a form field (e.g. `label`) without saving and asks the assistant to change an unrelated field (e.g. `facts`). Because `pageContext` never forwards unsaved client form state, `payload.changedFields` only lists `facts`, while **Apply to form** writes the full server-merged draft and reverts `label`.
- **Severity:** Medium
- **Affected area:** `useAgentDefinitionEditor.ts`, `AgentDefinitionEditorClient.tsx`
- **Mitigation:** `useAgentDefinitionEditor` maintains a client-side `lastSyncedForm` baseline (`initialCreateForm()` in create mode, `recordToForm(active)` on each record load, updated on Apply, restored on Undo) and lists a field in `overwrittenUnsavedFields` only when `form[field]` differs from both `lastSyncedForm[field]` and the incoming applied value (so refining across skipped cards never falsely warns, while real manual edits before or after Apply do); when non-empty, the Undo banner switches to `<Alert status="warning">` and explicitly lists those field names alongside **Undo last apply** (`useAgentDefinitionEditor.aiApply.test.tsx`).
- **Residual risk:** Low — explicit warning + single-click restore with zero server/OSS contract expansion.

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
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching any contract surface | Compliant | All OSS additions (`showInLauncher`, `AiAgentPageContextInput.conversationId`, budget-abort warning codes) are additive; zero `McpToolContext` changes; Category 12 IDs listed; `openAiConversation` deep links preserved |
| root `AGENTS.md` | Run `yarn generate` after adding/modifying `ai-agents.ts` / `ai-tools.ts` | Compliant | Explicit step & exit gate in Phase 2 |
| root `AGENTS.md` | Support optimistic locking on user-editable entities | Compliant | Reuses PR #14748's existing `useAgentDefinitionEditor` save path untouched; AI Apply never writes directly |
| root `AGENTS.md` | Structured logging (`createLogger`) + `reportError` in catches that record errors | Compliant | Specified for `hydrateAgentAuthoringPageContext` error path |
| root `AGENTS.md` | Never hard-code user-facing strings or DS status colors | Compliant | Full i18n key plan across all 5 locales in both `agent_orchestrator` and `ai_assistant`; semantic tokens + Tailwind 4 scale (`w-105`, `h-160`, `max-h-svh`), zero arbitrary values |
| `packages/enterprise/AGENTS.md` | Enterprise gating under `OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_AGENTS` | Compliant | Lives inside `agent_orchestrator` module; OSS seams have zero enterprise references |
| `agent_orchestrator/AGENTS.md` | Keep agents propose-only; never allow mutation tools on UI agents; enforce fail-closed ACLs | Compliant | Both tools `isMutation: false`, `requiredFeatures: ['agent_orchestrator.agents.author']`, added to `INTERNAL_AO_TOOL_IDS`, and `author_propose_draft` runs `validateAndCompileAgentDefinition` |
| `ai-assistant/AGENTS.md` | Use `defineAiTool` with Zod `inputSchema`, `moduleId`, `requiredFeatures`, serializable results; namespaced UI part `<module>:<kind>`; keep public AI docs in sync; format validation errors for LLMs | Compliant | `agent_orchestrator.author_*`, UI part `'agent_orchestrator:draft-card'`, `agents.mdx` & `launcher.mdx` in Phase 1, LLM-readable error formatting in `author_propose_draft` |
| `ai-assistant/AGENTS.md` | `resolvePageContext` MUST verify caller ownership/ACL from server-side `userId`, never trust browser payload | Compliant | `hydrateAgentAuthoringPageContext` & `loadAuthoringBaseDraft` verify `userId` via `rbacService.loadAcl` + `isOrganizationAccessAllowed` + `agent_orchestrator.agents.author` + explicit `conversation.ownerUserId === userId` check on the access-scoped transcript |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | Use shared primitives (`Alert` with `status=`, `Button`, `IconButton`, `StatusBadge`, `Drawer`/`DrawerContent`, `Spinner`), `lucide-react` icons, `aria-label` on icon-only buttons, `Escape` on drawers, semantic tokens | Compliant | Uses `<Alert status="warning">` / `<Alert status="information">`, `<DrawerContent side="right">`, scale classes, sibling mount outside `<form>` |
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
- Created specification and resolved Q1–Q4 (New + Edit scope, Apply + Undo, default admin overrides, responsive `xl:` split pane / `< xl` Drawer).
- Completed initial adversarial review (session isolation, `callerAcl`, synchronous `matchMedia`, Playground fallback).
- Addressed pre-implementation audits (rounds 1–7): added server-side multi-turn draft hydration via additive `AiAgentPageContextInput.conversationId` and patch semantics across Edit & New follow-up turns via existing `ctx.sessionId` (`input.conversationId ?? undefined`, explicit `conversation.ownerUserId === userId` guard, DB `row.sampleInput` normalized via `normalizeStoredSampleInput`, server-stamped ISO `generatedAt` on `AgentDraftCardPayload` validated strictly in `agentDraftCardPayloadSchema` with Edit freshness `Math.min(Date.parse(payload.generatedAt), cardMessage.createdAt.getTime()) > dbRow.updatedAt.getTime()`, strict Zod `agentDraftCardPayloadSchema` using Save limits from `data/validators.ts` + `cardPayloadToBaseDraft` conversion with invalid-JSON skip, `changedFields`, fail-closed `proposalPayloadSchema` pre-validation and `research`-mode rejection returning `agent_definition_invalid_outcome_schema` + `fieldErrors.proposalPayloadSchema`, `updateProposalAllowedActions` envelope sync, conditional `defaultResearchSchema()`, truncation guard on `outcomeSchema`/`proposalPayloadSchema`, same-turn full-patch retry rule in prompt + tool error text, `savedModelSettings`/`requiredFeatures` preservation, and limits from `compileAgentDefinition.ts` / `data/validators.ts` / `AI_AGENT_HTTP_MAX_OUTPUT_TOKENS`); added `<AiChat>` mid-turn budget-abort warning alert with neutral `budgetStoppedTitle` (preceding `empty_response` on 0-output aborts and suppressed on normal final step), `onNewConversation` reset callback, compact default catalog caps, and `250_000` token headroom (with per-turn token + wall-clock smoke measurement); preserved exact `openAiConversation` deep links in `AiAssistantLauncher` with `pickerAgents[0]` miss fallback (no-op when empty) while gating picker, shortcut, trigger, and `AI_ASSISTANT_LAUNCHER_OPEN_EVENT` on `pickerAgents`, and documented editor-only `agent_orchestrator:draft-card` rendering (`UnknownUiPartPlaceholder` in Playground/deep links, inline `draft` fallback only when `ctx.uiParts` is absent); extracted `authoringConstants.ts` and `outcomeSchemaBuilders.ts` to Phase 2 Step 1; added client-side `lastSyncedForm` baseline tracking in `useAgentDefinitionEditor` so `overwrittenUnsavedFields` only flags real manual edits overwritten by Apply (preventing false warnings across skipped multi-turn cards), disabled **Apply to form** and guarded `applyAiDraft` while `editor.busy`, added Edit-mode slug-mismatch refusal (`agentMismatchError`) alongside cross-org refusal, cleared `preAiApplySnapshot` on every server record reload (`reloadKey` after save/publish/archive/discard/409 conflict), and minted a fresh `conversationId` on draft discard; aligned the File Manifest (`agentDefinitionValidation.ts` + all Phase 1–3 test files), phase dependencies, exit gates (`yarn workspace @open-mercato/ai-assistant build`, `yarn workspace @open-mercato/ui typecheck`, `yarn workspace @open-mercato/app typecheck`, `node scripts/check-upgrade-notes-fragments.mjs`), full Acceptance Criteria & Traceability rows, Risk Register entries #10–#11, sibling mount outside `<form>`, `outcomeSchemaText`/`visualFieldsValid` on Apply/Undo, `allowedActions: [] → null` warning, LLM-readable error formatting (`fieldErrors` incl. allowlist `400`, `missingFeatures`, fallback), `localStorage` wording accuracy, `Alert status=`, Tailwind 4 scale sizing, `yarn check:client-boundaries:fail`, `agent_definition_slug_exists`/`agent_definition_invalid_sample_input`, AI docs sync, and `upgrade-notes/compatibility-records/2026-12-29-ao-ai-assisted-agent-authoring.md` (leaving `BACKWARD_COMPATIBILITY.md` §2 untouched under its 48 KB ceiling) with `McpToolContext.sessionId` Code Mode BC disclosure.
