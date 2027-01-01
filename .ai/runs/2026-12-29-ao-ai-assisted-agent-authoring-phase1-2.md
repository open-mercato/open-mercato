# Execution Plan: AI-Assisted UI-Defined Agent Authoring (Phase 1 & Phase 2)

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-12-29-ai-assisted-ui-agent-authoring.md
Base branch: feat/ao-ui-defined-agents-phase2-3 (Refs #14748)
Spec branch: docs/ao-ai-assisted-agent-authoring-spec (read-only reference)

## Goal

Implement Phase 1 (additive OSS seams in `@open-mercato/ai-assistant` and `@open-mercato/ui` plus docs/compatibility record) and Phase 2 (shared schema builders & authoring catalog loader, `INTERNAL_AO_TOOL_IDS` hardening, `author_inspect_catalog` + patch-capable `author_propose_draft` tools, built-in `agent_orchestrator.author` agent, `yarn generate`, upgrade note, and unit/runtime tests) from the AI-Assisted UI-Defined Agent Authoring spec.

## Scope

### In Scope (Phase 1 + Phase 2)
- **Phase 1 (OSS Seams):**
  - `showInLauncher?: boolean` on `AiAgentDefinition` and `conversationId?: string | null` on `AiAgentPageContextInput`
  - Thread `effectiveSessionId` as `conversationId` in `composeSystemPromptWithMeta` (`agent-runtime.ts`) and populate `McpToolContext.sessionId` from `input.conversationId ?? undefined` in `buildToolHandlerContext` (`agent-tools.ts`)
  - Serialize `showInLauncher` in `GET /api/ai_assistant/ai/agents` + OpenAPI description
  - Filter `pickerAgents` on `showInLauncher !== false` in `AiAssistantLauncher` while preserving exact `openAiConversation` deep-link matching and `pickerAgents[0]` fallback
  - Surface mid-turn `loop-finish` budget aborts (`budget-tool-calls`, `budget-wall-clock`, `budget-tokens`) in `useAiChat` / `AiChat` with neutral localized title, 0-output precedence over `empty_response`, normal final-step suppression, and optional `onNewConversation?: () => void` on `AiChatProps` + i18n across all 5 locales in `ai_assistant`
  - Update `apps/docs/docs/framework/ai-assistant/{agents,launcher}.mdx`, add `upgrade-notes/compatibility-records/2026-12-29-ao-ai-assisted-agent-authoring.md`, and add Phase 1 unit tests
- **Phase 2 (Backend Authoring Helpers, Tools & Built-In Agent):**
  - Extract pure `outcomeSchemaBuilders.ts` (`defaultResearchSchema`, `buildManagedProposalSchema`, `updateProposalAllowedActions`) and re-export from `components/authoring/{types,schemaValidation}.ts`
  - Extract `loadAuthoringCatalog()` from `api/agent-definitions/catalog/route.ts` and add optional `callerAcl?: CallerAclSnapshot` to `validateAndCompileAgentDefinition`
  - Create zero-dependency `authoringConstants.ts` and add both authoring tool IDs to `INTERNAL_AO_TOOL_IDS` in `compileAgentDefinition.ts`
  - Implement `authoringTools.ts` (`loadAuthoringBaseDraft`, `cardPayloadToBaseDraft`, `agentDraftCardPayloadSchema`, `buildDraftCardPayload`, `authorInspectCatalogTool`, `authorProposeDraftTool`) and export in `ai-tools.ts`
  - Implement `authoringAgent.ts` (`AGENT_AUTHOR_SYSTEM_PROMPT`, `hydrateAgentAuthoringPageContext`, `agentAuthorDefinition`) and export via `defineAiAgent` in `ai-agents.ts`
  - Run `yarn generate`, create `upgrade-notes/unreleased/2026-12-29-ao-ai-assisted-agent-authoring.md`, and add Phase 2 unit + 2-turn runtime tests

### Explicit Non-Goals (Deferred)
- **Phase 3 (Editor UI, Apply/Undo, AO UI i18n, Playwright `TC-AGENT-UIDEF-004`):** deferred to a separate PR after UI redesign.
- Modifying the spec branch `docs/ao-ai-assisted-agent-authoring-spec` or committing the spec file on this implementation branch.
- UI browser QA (`--no-ui`).

## Risks
- Ensuring `McpToolContext.sessionId` population stays strictly additive (`input.conversationId ?? undefined`) and disclosed in upgrade notes / compatibility record.
- Ensuring zero circular imports between `compileAgentDefinition.ts` and `authoringTools.ts` via leaf `authoringConstants.ts`.
- Ensuring fail-closed ACL, org-scope, `conversation.ownerUserId === userId`, Zod validation of persisted `uiParts`, Edit freshness timestamp clamping, and truncation overwrite guards.

## Progress

PR: #14879

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: OSS Seams (Launcher Visibility, Conversation Context, Budget-Abort Alert & Docs)

- [x] 1.1 Add `showInLauncher` and `conversationId` to `ai-agent-definition.ts` — 86205101201
- [x] 1.2 Thread `conversationId` in `agent-runtime.ts` and `McpToolContext.sessionId` in `agent-tools.ts` — 86205101201
- [x] 1.3 Serialize `showInLauncher` in `GET /api/ai_assistant/ai/agents` — 86205101201
- [x] 1.4 Update `AiAssistantLauncher.tsx` for `pickerAgents` filtering and deep-link preservation — 86205101201
- [x] 1.5 Add budget-abort warning alert, `onNewConversation`, and 5-locale i18n keys in `useAiChat.ts` / `AiChat.tsx` — 86205101201
- [x] 1.6 Update AI docs, add compatibility record, and add Phase 1 unit tests — 86205101201

### Phase 2: Shared Schema/Catalog Helpers, Patch Tools & Built-In `agent_orchestrator.author`

- [x] 2.1 Extract pure `outcomeSchemaBuilders.ts` and re-export from authoring components — 91a10cbef18
- [x] 2.2 Extract `loadAuthoringCatalog.ts`, refactor catalog route, and add `callerAcl` support to `validateAndCompileAgentDefinition` — 91a10cbef18
- [x] 2.3 Create leaf `authoringConstants.ts` and add authoring tools to `INTERNAL_AO_TOOL_IDS` — 91a10cbef18
- [x] 2.4 Implement `authoringTools.ts` (`loadAuthoringBaseDraft`, `author_inspect_catalog`, `author_propose_draft`) and export in `ai-tools.ts` — 91a10cbef18
- [x] 2.5 Implement `authoringAgent.ts` (`agent_orchestrator.author`) and register in `ai-agents.ts` — 91a10cbef18
- [x] 2.6 Run `yarn generate`, create upgrade note, and add Phase 2 unit + runtime tests — 91a10cbef18
- [x] Post-review fix: harden `acl.organizations` fail-closed coercion, `requiredFeatures` regex validation, structured error reporting, provider-switch `defaultModel` clearing, `sampleInputText` compact fallback, `.safeParse()` in `author_inspect_catalog`, and extra edge-case tests — d3ddec0206b
