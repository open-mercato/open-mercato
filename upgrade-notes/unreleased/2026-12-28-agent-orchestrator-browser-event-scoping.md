---
pr: 14705
---

## Project agent_orchestrator browser SSE payloads to non-sensitive metadata (#14705)

No database migration.

Fixes #14668. Four `clientBroadcast: true` events in `packages/enterprise/src/modules/agent_orchestrator/events.ts` now declare explicit `clientPayloadFields` allowlists so browser SSE frames delivered over `/api/events/stream` no longer disclose free-text search queries, encrypted run error text, or business record subject descriptors to same-organization staff sessions without `agent_orchestrator` permissions:

- `agent_orchestrator.run.completed`: `['id', 'agentId', 'status', 'resultKind', 'tenantId', 'organizationId']` — omits `errorMessage`.
- `agent_orchestrator.proposal.created`: `['id', 'runId', 'agentId', 'source', 'optionCount', 'workflowInstanceId', 'stepId', 'tenantId', 'organizationId']` — omits `subject`.
- `agent_orchestrator.run.progress`: `['id', 'runId', 'agentId', 'tenantId', 'organizationId', 'sequence', 'callId', 'tool', 'phase', 'status', 'external', 'channel', 'clientRunId', 'stage', 'stepIndex', 'maxSteps', 'toolNames']` — omits `label` and any unallowlisted external progress fields.
- `agent_orchestrator.web_search.progress`: `['id', 'runId', 'agentId', 'tenantId', 'organizationId', 'sequence', 'phase', 'event', 'adapterId', 'latencyMs', 'resultCount']` — omits `query` and `detail`.

In addition, `toProgressPayload` and `createStepEmitter` in `packages/enterprise/src/modules/agent_orchestrator/lib/webSearch/steps.ts` no longer fall back to `scope.query` for `id` when `runId` is null; they now use an opaque correlation ID (`scope.searchId` or a generated UUID).

Server-side event subscribers (`process-proposal-created`, `proposal-pending-notification`, `process-run-completed`, `otel-export-run-completed`, and custom server subscribers) continue to receive the full server event payload unchanged.

- **Clients.** Browser `useAppEvent` listeners for `agent_orchestrator.run.completed`, `agent_orchestrator.proposal.created`, `agent_orchestrator.run.progress`, and `agent_orchestrator.web_search.progress` no longer receive `errorMessage`, `subject`, `label`, `query`, or `detail` over `/api/events/stream`. Custom browser listeners must treat these events as live-refresh or structural progress signals and fetch details from authorized `/api/agent_orchestrator/*` endpoints instead. `WebSearchActivity` and the company research example widget continue to display adapter/tool status without the omitted free-text lines.
- **Operators.** No configuration change or database migration is required. Because `agent_orchestrator` is a Pre-GA module under `BACKWARD_COMPATIBILITY.md`, the browser SSE payload projection applies immediately with no deprecation bridge.
