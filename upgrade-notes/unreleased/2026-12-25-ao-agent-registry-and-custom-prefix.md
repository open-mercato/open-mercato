---
pr: 14328
spec: .ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md
---

## Agent Orchestrator: Scoped DI `agentRegistry` and Reserved `custom.` Agent ID Prefix (#14328)

No database migration.

- **Reserved `custom.` agent ID prefix:** `defineAgent`, `registerFileAgent`, and `parseAgentMarkdown` in `@open-mercato/enterprise` (`modules/agent_orchestrator`) now throw when a static code or file agent declares an `id` starting with `custom.`. The `custom.` namespace is reserved for upcoming organization-scoped UI-defined agents so static and UI agent IDs cannot collide. Any out-of-tree static code or file agent using a `custom.` ID must be renamed before upgrading.
- **Scoped DI `agentRegistry` service:** Introduced `AgentRegistryService` (`agentRegistry` DI key, `AgentRegistryScope`, `createAgentRegistryService`, `resolveAgentRegistry`, `tryResolveAgentRegistry`) and migrated all scoped runtime, API, workflow bridge, AI tool, eval report, pricing watch, OTel export, and Work Inbox call sites in `agent_orchestrator` to resolve agents through DI `agentRegistry` (zero runtime behavior change in Phase 0).
- **Static inspection exports preserved:** `getAgentEntry` and `listAgentEntries` remain exported from `packages/enterprise/src/modules/agent_orchestrator/index.ts` for static-only inspection (code + file agents); downstream callers that need tenant- and organization-scoped resolution should resolve `agentRegistry` from the request container.
- **`definitionSource` union extended:** `AgentRegistryEntry.definitionSource` and `resolveAgentDefinitionSource` now return `'code' | 'file' | 'ui'` (`AgentDefinitionSource`).
