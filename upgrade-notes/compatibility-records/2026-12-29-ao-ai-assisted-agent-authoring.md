---
kind: compatibility-record
---

## AI-assisted UI-defined agent authoring & additive OSS seams (2026-12-29)

This change adds strictly additive OSS seams in `@open-mercato/ai-assistant` and `@open-mercato/ui` plus the built-in Enterprise authoring assistant (`agent_orchestrator.author`) and its two read-only authoring tools:

- **`@open-mercato/ai-assistant` (additive types & HTTP field):**
  - Adds optional `showInLauncher?: boolean` (default `true`) to `AiAgentDefinition` and serializes `showInLauncher: boolean` on `GET /api/ai_assistant/ai/agents`. Existing agents default to `true`.
  - Adds optional `conversationId?: string | null` to `AiAgentPageContextInput` and forwards `effectiveSessionId` through `composeSystemPromptWithMeta` so `resolvePageContext` resolvers can hydrate conversation-scoped state without trusting client JSON.
- **`@open-mercato/ai-assistant` (behavioral disclosure on existing `McpToolContext.sessionId`):**
  - `resolveAiAgentTools` / `buildToolHandlerContext` (`agent-tools.ts`) now populates the existing `McpToolContext.sessionId` field (`packages/shared/src/lib/ai/tool-types.ts`, unchanged) from `input.conversationId ?? undefined` (omitted when absent) for in-process chat agents.
  - **Code Mode disclosure:** Code Mode's `search` and `execute` tools (`codemode-tools.ts`) branch on `ctx.sessionId` to enforce a per-session 10-call/60s cap and a 5-minute search cache (`session-memory.ts`). No shipped agent whitelists Code Mode `search`/`execute`, but third-party chat agents whitelisting them will now have that per-session cap and cache active.
- **`@open-mercato/ui` (additive props & launcher/chat behavior):**
  - `AiAssistantLauncher` preserves the full `agents` list for exact `?openAiConversation=<id>` deep-link matching while filtering the picker, `Cmd/Ctrl+L` shortcut, `AI_ASSISTANT_LAUNCHER_OPEN_EVENT`, trigger visibility, and deep-link miss fallback on `showInLauncher !== false`.
  - `useAiChat` / `AiChat` surface mid-turn `loop-finish` budget aborts (`budget-tool-calls`, `budget-wall-clock`, `budget-tokens`) as a localized warning `<Alert status="warning">` (suppressed when the final step finished normally without tool calls; takes precedence over `empty_response` on 0-output aborts), and `AiChatProps` adds optional `onNewConversation?: () => void`.
- **Pre-GA `agent_orchestrator` AI IDs (Category 12):** Reserves `agent_orchestrator.author`, `agent_orchestrator.author_inspect_catalog`, `agent_orchestrator.author_propose_draft`, and `agent_orchestrator:draft-card`, and adds the two internal authoring meta-tools to `INTERNAL_AO_TOOL_IDS` so UI-defined `custom.*` agents cannot attach them.

See the [upgrade note](../unreleased/2026-12-29-ao-ai-assisted-agent-authoring.md) (PR #14879; design spec `.ai/specs/enterprise/agent-orchestrator/2026-12-29-ai-assisted-ui-agent-authoring.md` on `docs/ao-ai-assisted-agent-authoring-spec`).
