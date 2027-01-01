import { createModuleEvents } from '@open-mercato/shared/modules/events'

/**
 * Agent Orchestrator Module Events (areas 01 + 03).
 *
 * Area 01 declares the run/created lifecycle events. Area 03 adds
 * `proposal.disposed` (audit of every verdict — rule or human) and
 * `proposal.ready` (the human-path workflow resume signal consumed by area 02's
 * WAIT_FOR_SIGNAL; `clientBroadcast: true` so the cockpit live-updates).
 */
const events = [
  { id: 'agent_orchestrator.run.created', label: 'Agent Run Created', entity: 'run', category: 'lifecycle' },
  // clientBroadcast so the Traces list and an open "Running" trace detail
  // live-update on completion (UX consistency pass, Area 1). Org-scoped by the
  // DOM Event Bridge; every subscriber coalesces (5 s), bounding refetch rate.
  // clientPayloadFields omits encrypted `errorMessage` from browser SSE frames;
  // server-side subscribers continue receiving the full payload.
  {
    id: 'agent_orchestrator.run.completed',
    label: 'Agent Run Completed',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: ['id', 'agentId', 'status', 'resultKind', 'tenantId', 'organizationId'],
  },
  { id: 'agent_orchestrator.run.review_requested', label: 'Agent Run Review Requested', entity: 'run', category: 'lifecycle' },
  { id: 'agent_orchestrator.run.review_acknowledged', label: 'Agent Run Review Acknowledged', entity: 'run', category: 'lifecycle', clientBroadcast: true },
  { id: 'agent_orchestrator.run.failure_detected', label: 'Agent Run Failure Detected', entity: 'run', category: 'lifecycle' },
  // clientPayloadFields omits `subject` (record names, titles, facets, amounts)
  // from browser SSE frames; server-side subscribers (e.g. process projection)
  // continue receiving the full payload.
  {
    id: 'agent_orchestrator.proposal.created',
    label: 'Agent Proposal Created',
    entity: 'proposal',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: [
      'id',
      'runId',
      'agentId',
      'source',
      'optionCount',
      'workflowInstanceId',
      'stepId',
      'tenantId',
      'organizationId',
    ],
  },
  { id: 'agent_orchestrator.proposal.disposed', label: 'Agent Proposal Disposed', entity: 'proposal', category: 'lifecycle', clientBroadcast: true },
  { id: 'agent_orchestrator.proposal.ready', label: 'Agent Proposal Ready', entity: 'proposal', category: 'lifecycle', clientBroadcast: true },
  // Trace + eval overlay. run.ingested is clientBroadcast for the same
  // live-refresh reason as run.completed (spans/tool-calls arrive post-run).
  { id: 'agent_orchestrator.run.ingested', label: 'Agent Run Ingested', entity: 'run', category: 'lifecycle', clientBroadcast: true },
  { id: 'agent_orchestrator.run.evaluated', label: 'Agent Run Evaluated', entity: 'run', category: 'lifecycle' },
  // Correction flywheel overlay.
  { id: 'agent_orchestrator.proposal.corrected', label: 'Agent Proposal Corrected', entity: 'proposal', category: 'lifecycle' },
  { id: 'agent_orchestrator.eval_case.created', label: 'Agent Eval Case Created', entity: 'eval_case', category: 'lifecycle' },
  { id: 'agent_orchestrator.eval_case.approved', label: 'Agent Eval Case Approved', entity: 'eval_case', category: 'lifecycle' },
  // Eval plane. The per-case pair carries live progress and is emitted by the
  // replay engine (Phase 3: a queue worker in another process — broadcast events
  // cross the process boundary via the pg LISTEN/NOTIFY bridge). Excluded from
  // triggers: a per-case echo is transient, not a domain fact worth automating on.
  { id: 'agent_orchestrator.eval_suite_run.started', label: 'Agent Eval Suite Run Started', entity: 'eval_suite_run', category: 'lifecycle' },
  { id: 'agent_orchestrator.eval_suite_run.completed', label: 'Agent Eval Suite Run Completed', entity: 'eval_suite_run', category: 'lifecycle', clientBroadcast: true },
  { id: 'agent_orchestrator.eval_case_run.started', label: 'Agent Eval Case Run Started', entity: 'eval_case_run', category: 'lifecycle', clientBroadcast: true, excludeFromTriggers: true },
  { id: 'agent_orchestrator.eval_case_run.completed', label: 'Agent Eval Case Run Completed', entity: 'eval_case_run', category: 'lifecycle', clientBroadcast: true, excludeFromTriggers: true },
  // Runtime guardrails overlay. Emitted for `block` AND `warn` results so the
  // cockpit live-updates (clientBroadcast) and business_rules ACTION rules react.
  { id: 'agent_orchestrator.guardrail.tripped', label: 'Agent Guardrail Tripped', entity: 'guardrail', category: 'lifecycle', clientBroadcast: true },
  // Identity overlay (Wave 4 Phase 3) — an external agent's delegation grant was
  // revoked; downstream auditors react and the cockpit live-updates.
  { id: 'agent_orchestrator.delegation_grant.revoked', label: 'Agent Delegation Grant Revoked', entity: 'delegation_grant', category: 'lifecycle', clientBroadcast: true },
  // Identity overlay (Wave 4 Phase 4) — an external agent self-registered via the
  // ID-JAG / auth.md flow (issuer-signed assertion → scoped principal + grant).
  { id: 'agent_orchestrator.agent_principal.registered', label: 'Agent Principal Registered (ID-JAG)', entity: 'agent_principal', category: 'lifecycle', clientBroadcast: true },
  // Business-process ↔ workflow unification (spec 2026-09-06). The
  // `process.execution.*` trio is the EXTERNAL business-execution contract: a
  // caller integrating with a process subscribes to these and never to
  // `run.*`, which is internal agent telemetry. clientBroadcast so the
  // executions list live-updates after the async 202.
  { id: 'agent_orchestrator.process_definition.created', label: 'Process Definition Created', entity: 'process_definition', category: 'crud' },
  { id: 'agent_orchestrator.process_definition.updated', label: 'Process Definition Updated', entity: 'process_definition', category: 'crud' },
  { id: 'agent_orchestrator.process_definition.deleted', label: 'Process Definition Deleted', entity: 'process_definition', category: 'crud' },
  { id: 'agent_orchestrator.process.execution.started', label: 'Process Execution Started', entity: 'process_execution', category: 'lifecycle', clientBroadcast: true },
  { id: 'agent_orchestrator.process.execution.completed', label: 'Process Execution Completed', entity: 'process_execution', category: 'lifecycle', clientBroadcast: true },
  { id: 'agent_orchestrator.process.execution.failed', label: 'Process Execution Failed', entity: 'process_execution', category: 'lifecycle', clientBroadcast: true },
  // No `task_event_trigger.*` events: the sibling trigger table collapsed into
  // the definition's `triggers` jsonb, so a trigger edit IS a definition update
  // and is announced by `process_definition.updated`.
  // Execution projection echo. Emitted after every projection upsert
  // (clientBroadcast) so the open Executions list refetches the changed row.
  // excludeFromTriggers: it is a derived read-model echo, not a domain fact.
  { id: 'agent_orchestrator.process.updated', label: 'Process Execution Projection Updated', entity: 'process_execution', category: 'lifecycle', clientBroadcast: true, excludeFromTriggers: true },
  // Live run progress (per tool call / native step). clientBroadcast so a UI
  // trigger can show step-by-step progress while a synchronous run is in flight
  // (the run POST does not return until the run finishes). A native run started
  // with `clientRunId` emits { runId, agentId, tenantId, organizationId,
  // recipientUserId, clientRunId, sequence, stage, stepIndex, maxSteps,
  // toolNames? } to that user only (`recipientUserId` is consumed by audience
  // routing before projection). Browser SSE projection keeps structural progress
  // fields only and omits free-text `label` (search query / URL) as well as
  // unallowlisted external runner fields. excludeFromTriggers: it is a transient
  // per-step echo, not a domain fact — like process.updated it must never drive
  // workflow triggers.
  {
    id: 'agent_orchestrator.run.progress',
    label: 'Agent Run Progress',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: [
      'id',
      'runId',
      'agentId',
      'tenantId',
      'organizationId',
      'sequence',
      'callId',
      'tool',
      'phase',
      'status',
      'external',
      'channel',
      'clientRunId',
      'stage',
      'stepIndex',
      'maxSteps',
      'toolNames',
    ],
    excludeFromTriggers: true,
  },
  // Per-adapter web-search narration, one level below run.progress: which source
  // was queried, whether it answered, was blocked, or was cancelled. Emitted from
  // the MCP process, which reaches the browser over pg NOTIFY -> SSE. Browser SSE
  // projection keeps adapter status and metrics only and omits `query` and
  // `detail` so search text and adapter error text never reach unprivileged staff.
  // excludeFromTriggers for the same reason as run.progress — a transient echo
  // must never drive a workflow.
  {
    id: 'agent_orchestrator.web_search.progress',
    label: 'Agent Web Search Progress',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: [
      'id',
      'runId',
      'agentId',
      'tenantId',
      'organizationId',
      'sequence',
      'phase',
      'event',
      'adapterId',
      'latencyMs',
      'resultCount',
    ],
    excludeFromTriggers: true,
  },
  // File plane overlay (spec 2026-06-26). `artifact.captured` fires after a
  // run's artifact outputs are hashed + stored (clientBroadcast so
  // the run-detail Artifacts panel live-updates). `artifact.promoted` fires when
  // an approved `attachments.attach_artifact` proposal materializes a durable
  // Attachment from a captured artifact.
  { id: 'agent_orchestrator.artifact.captured', label: 'Agent Artifact Captured', entity: 'artifact', category: 'lifecycle', clientBroadcast: true },
  { id: 'agent_orchestrator.artifact.promoted', label: 'Agent Artifact Promoted', entity: 'artifact', category: 'lifecycle', clientBroadcast: true },
  // UI-defined agent authoring lifecycle (spec 2026-12-24-ui-defined-agents).
  { id: 'agent_orchestrator.agent_definition.created', label: 'Agent Definition Created', entity: 'agent_definition', category: 'crud' },
  { id: 'agent_orchestrator.agent_definition.updated', label: 'Agent Definition Updated', entity: 'agent_definition', category: 'crud' },
  { id: 'agent_orchestrator.agent_definition.deleted', label: 'Agent Definition Deleted', entity: 'agent_definition', category: 'crud' },
  { id: 'agent_orchestrator.agent_definition.published', label: 'Agent Definition Published', entity: 'agent_definition', category: 'lifecycle', clientBroadcast: true },
  { id: 'agent_orchestrator.agent_definition.archived', label: 'Agent Definition Archived', entity: 'agent_definition', category: 'lifecycle', clientBroadcast: true },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'agent_orchestrator',
  events,
})

/** Type-safe event emitter for the agent_orchestrator module. */
export const emitAgentOrchestratorEvent = eventsConfig.emit

/** Event IDs that can be emitted by the agent_orchestrator module. */
export type AgentOrchestratorEventId = typeof events[number]['id']

export default eventsConfig
