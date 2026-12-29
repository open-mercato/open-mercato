---
pr: 14879
spec: .ai/specs/enterprise/agent-orchestrator/2026-12-29-ai-assisted-ui-agent-authoring.md
---

## Agent Orchestrator: AI-assisted UI-defined agent authoring backend & OSS AI seams (#14879)

No database migration.

1. **Additive OSS AI seams (`@open-mercato/ai-assistant` and `@open-mercato/ui`):**
   - `AiAgentDefinition.showInLauncher?: boolean` (defaults to `true`) and `GET /api/ai_assistant/ai/agents` (`showInLauncher: boolean`) allow hiding editor-bound or surface-specific chat agents from the global topbar `AiAssistantLauncher` (`Cmd/Ctrl+L` picker, shortcut, `AI_ASSISTANT_LAUNCHER_OPEN_EVENT`, and topbar trigger) while keeping `/backend/config/ai-assistant/agents`, Playground, `POST /api/ai_assistant/ai/chat`, and exact `?openAiConversation=<id>` deep links functional (deep-link misses fall back to the first launcher-visible agent or no-op when none are visible).
   - `AiAgentPageContextInput.conversationId?: string | null` forwards the server-resolved `effectiveSessionId` through `composeSystemPromptWithMeta` so `resolvePageContext` resolvers can hydrate conversation-scoped state without trusting browser payloads.
   - `useAiChat` / `AiChat` surface mid-turn `loop-finish` budget stops (`budget-tool-calls`, `budget-wall-clock`, `budget-tokens`) as a localized warning `<Alert status="warning">` with neutral title `ai_assistant.errors.budgetStoppedTitle` (taking precedence over `empty_response` on 0-output aborts and suppressed when the final step finished cleanly without tool calls), and `AiChatProps` adds optional `onNewConversation?: () => void`.
2. **Behavioral note — `McpToolContext.sessionId` populated for in-process chat agents:**
   - `resolveAiAgentTools` / `buildToolHandlerContext` now populates the existing `McpToolContext.sessionId` field from `input.conversationId ?? undefined` (omitted when absent). No type change in `@open-mercato/shared`.
   - **Code Mode impact:** Code Mode's `search` and `execute` tools (`codemode-tools.ts`) branch on `ctx.sessionId` to enforce a per-session 10-call/60s cap and a 5-minute search cache (`session-memory.ts`). No shipped agent whitelists Code Mode `search`/`execute`, but third-party chat agents whitelisting them will now have that per-session cap and cache active.
3. **Built-in Enterprise authoring assistant (`agent_orchestrator.author`, Phases 1–2):**
   - Registers built-in read-only chat agent `agent_orchestrator.author` (`showInLauncher: false`, `requiredFeatures: ['agent_orchestrator.agents.author']`) in `ai-agents.ts` (excluded from Agent Orchestrator's `/backend/agents` production roster) with two read-only authoring tools (`agent_orchestrator.author_inspect_catalog`, patch-capable `agent_orchestrator.author_propose_draft` emitting `agent_orchestrator:draft-card`).
   - Adds both internal authoring meta-tools to `INTERNAL_AO_TOOL_IDS` so UI-defined `custom.*` agents cannot attach them (`422 agent_definition_forbidden_tool`).
   - Phase 3 (editor split-pane/drawer UI, Apply/Undo integration, AO UI i18n, and Playwright `TC-AGENT-UIDEF-004`) is deferred to a follow-up PR.
