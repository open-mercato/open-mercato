# Execution Plan — UI-Defined Agents (Phases 2 & 3)

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md
Spec PR: #14313
Prior implementation PRs: #14328 (Phase 0), #14716 (Phase 1)
Owner: kmrosiek
Branch: feat/ao-ui-defined-agents-phase2-3
Engine: om-auto-create-pr (steps: 7, --loop: no)

## Goal

Implement Phases 2 and 3 of the UI-defined agents specification in one PR: command-bus CRUD/publish/archive/delete with fail-closed anti-escalation, optimistic locking, atomic undo/redo, and audit-log redaction; `/api/agent_orchestrator/agent-definitions/**` routes and updated `/agents`, `/agents/:id`, `/agents/:id/run`, `/agent-api/agents/:id/run`, and `/runs/:id/rerun` routes; and the cockpit authoring UI (`/backend/agents/new`, `/backend/agents/[id]/edit`, Hybrid OUTCOME editor, Playground draft dry-run, Traces `Draft` filter/badge, 5-locale i18n, and Playwright integration tests).

## Scope

- **Phase 2 (Commands, ACL, Events, APIs, Security & Tests):**
  - `agent_orchestrator.agents.author` ACL feature (`acl.ts`, default-OFF for narrow roles in `setup.ts`).
  - Singular `agent_orchestrator.agent_definition.{created,updated,deleted,published,archived}` events (`events.ts`).
  - `lifecycle?: 'published' | 'draft'` in `agentRunRequestSchema` / `parseAgentRunRequest`.
  - `commands/agentDefinitions.ts` (`create`, `update`, `publish`, `archive`, `delete`) with `atomicWrite: true`, `atomicReplay: true`, deterministic `LockMode.PESSIMISTIC_WRITE` + `refresh: true` (`ORDER BY id ASC`), optimistic locking, `authorizeReplay`, `extractUndoPayload` + `handler.redo` + `nativeUpdate` exact `updated_at` restoration, anti-escalation checks, post-commit cache invalidation via `deferAfterTransactionCommit`, and forward-only post-commit domain events.
  - `agentDefinitionActionLogRedactor` registered in `di.ts` via `registerActionLogRedactor`.
  - `/api/agent_orchestrator/agent-definitions/**` routes (`route.ts`, `[agentId]/route.ts`, `[agentId]/publish/route.ts`, `[agentId]/archive/route.ts`, `catalog/route.ts`) + updated `/agents`, `/agents/:id`, `/agents/:id/run`, `/agent-api/agents/:id/run`, `/runs/:id/rerun` routes.
  - Upgrade note `upgrade-notes/unreleased/2026-12-29-ao-ui-defined-agents.md`.
  - Unit tests (`commands/__tests__/agentDefinitions.test.ts`, `__tests__/agentDefinitionActionLogRedactor.test.ts`, `__tests__/agentDefinitions.api.test.ts`) + Playwright API integration test `TC-AGENT-UIDEF-001.spec.ts`.
- **Phase 3 (Authoring UI, Managed Proposal Editor, Cockpit/Playground/Traces & Tests):**
  - `OutcomeSchemaEditor`, `VisualFieldBuilder` (`research` & managed `proposal` envelope modes), `ToolPickerDrawer`, `FactsEditor`, `AgentDefinitionEditorClient`.
  - New server page roots `backend/agents/new/page.tsx` and `backend/agents/[id]/edit/page.tsx` (with `page.meta.ts`, ACL gate, cookie-backed single-org check).
  - Extracted helpers (`NewAgentButton`, `SourceBadge`, `useAuthorAgentDefinitions`, `UiAgentHeaderActions`, `PlaygroundDraftBanner`) + minimal-diff wiring in `backend/agents/page.tsx`, `backend/agents/[id]/page.tsx`, `backend/playground/page.tsx`, `backend/traces/page.tsx`, `backend/traces/[id]/page.tsx`, `components/types.ts`, `components/tracesUrlFilters.ts`.
  - 5-locale i18n keys (`de`, `en`, `es`, `ko`, `pl`) + `yarn generate`.
  - Playwright UI integration tests `TC-AGENT-UIDEF-002.spec.ts` and `TC-AGENT-UIDEF-003.spec.ts`.

## Non-goals

- Phase 0 / Phase 1 changes (already merged in #14328 and #14716).
- Deferred spec items: duplicating/disabling code/file agents per org, pre-archive workflow-usage lookup, `subAgents`, `GOVERNANCE`, custom `AgentPrincipal` for UI agents, Export/Import bundles, `/api/ai/run-object` or MCP `defineAgentTool` for `custom.*`, `ai_assistant` chat agents.

## Risks

- Concurrent draft/publish races and undo/redo `updated_at` restoration under MikroORM v7 `onUpdate` — mitigated with deterministic `LockMode.PESSIMISTIC_WRITE`, `atomicReplay: true`, `ctx.transactionalEm`, and `nativeUpdate` timestamp write-back.
- Client boundary / LOC guardrails on new authoring UI — mitigated by keeping `new/page.tsx` and `[id]/edit/page.tsx` as server roots, keeping every new client component under 300 LOC with zero heavy editor dependencies, and keeping legacy page diffs minimal.
- Stale references or non-author sensitive-field leaks — mitigated by explicit redaction in `GET /agents`, `GET /agents/:id`, and `agentDefinitionActionLogRedactor`.

## Progress

PR: #14748

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 2: Commands, ACL, APIs & Playground Draft Execution

- [x] 2.1 Add `agent_orchestrator.agents.author` ACL feature, `agent_definition.*` events, and `lifecycle` on run request schema — 7aceb2f76e3
- [x] 2.2 Implement `commands/agentDefinitions.ts` (atomic replay, row locks, undo/redo, anti-escalation) and `agentDefinitionActionLogRedactor` — 7aceb2f76e3
- [x] 2.3 Implement `/api/agent_orchestrator/agent-definitions/**` routes, update `/agents`, `/agents/:id`, `/run`, `/agent-api/run`, `/rerun`, run `yarn generate`, and add upgrade note — 7aceb2f76e3
- [x] 2.4 Add Phase 2 unit tests and `TC-AGENT-UIDEF-001.spec.ts` API integration test and pass Phase 2 exit gate — 7aceb2f76e3

### Phase 3: Authoring UI, Managed Proposal Editor & Integration Tests

- [x] 3.1 Build `OutcomeSchemaEditor`, `VisualFieldBuilder`, `ToolPickerDrawer`, and `FactsEditor` — d774c0e5322
- [x] 3.2 Build `AgentDefinitionEditorClient`, server roots `new`/`edit`, extracted cockpit/playground helpers, Traces `Draft` support, 5-locale i18n, and run `yarn generate` — d774c0e5322
- [x] 3.3 Add `TC-AGENT-UIDEF-002.spec.ts` and `TC-AGENT-UIDEF-003.spec.ts`, verify client boundaries, build, and full validation gate — d774c0e5322
