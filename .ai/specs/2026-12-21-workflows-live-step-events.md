# Workflows: live step events, step sub-status and run-log messages

**Status**: Implemented
**Scope**: OSS (`packages/core/src/modules/workflows`)
**Date**: 2026-12-21

Related:
- [`2026-07-26-workflows-ux-redesign.md`](2026-07-26-workflows-ux-redesign.md) §8.3 — run views, live updates over the DOM Event Bridge.
- [`2026-12-11-workflows-invoke-agent-deferred-outcome.md`](2026-12-11-workflows-invoke-agent-deferred-outcome.md) — a deferred INVOKE_AGENT step that stays ACTIVE for minutes (the main producer of progress).
- [`2026-07-30-workflows-ai-validation-loop-and-live-agent-view.md`](2026-07-30-workflows-ai-validation-loop-and-live-agent-view.md) — `workflows.agent.action` live telemetry (unchanged).
- `packages/events/AGENTS.md` → DOM Event Bridge; `packages/core/src/modules/workflows/AGENTS.md` → Run Views & Recovery.

## TLDR

The run view (`/backend/instances/[id]`) refreshes only on instance lifecycle events, so a step that moves inside
a parked instance (a long external call, a deferred agent) shows nothing until the instance moves. This spec adds,
generically and additively:

1. **`workflows.step.changed`** — a typed, client-broadcast, ephemeral event published after every step state
   transition and every progress change; the run detail refetches (throttled) on it.
2. **Step sub-status** — an optional `StepInstance.subStatus` key (`ringing`, `on_call`, …) a running step can be
   given by an external activity through one core-side mechanism with three entry points: an API, an inbound event
   contract, and `context.reportProgress` inside EXECUTE_FUNCTION. Rendered with i18n labels for known keys and a
   humanized fallback for unknown ones.
3. **Run-log messages** — `STEP_PROGRESS` workflow events carry an optional human-readable `message`; the timeline
   renders `eventData.message` for any event.
4. **Guided-tour anchors** for the run diagram, a run step block, the run log and the step result card.

One additive column (`step_instances.sub_status`). No state-machine change, no ACL change.

## Overview

Step state lives in `step_instances`, written by `lib/step-handler.ts` (`enterStep`, `exitStep`,
`markStepInstanceFailed`) and by three direct FAILED writes (`condition-handler.failConditionWait`, the
sub-workflow parent failure and the INVOKE_AGENT worker failure in `activity-worker-handler.ts`). Every completion
path (inline advance, signal resume, task completion, timer, condition wake, parallel branch, deferred INVOKE_AGENT
completion via `sendSignal`/`applyInvokeAgentOutcome`) funnels through `exitStep` / `markStepInstanceFailed`, so
those helpers plus the three direct writes cover every real execution path.

## Problem Statement

1. `workflows.activity.*` and `workflows.instance.updated` are not broadcast, and step transitions inside a parked
   or forked instance emit no `workflows.instance.*` event, so the run view is stale while a step works.
2. There is no place to say *where* a long-running ACTIVE step is (ringing vs. on a call). The step state machine
   must not grow states for this (AGENTS.md: Ask First on state machines).
3. The timeline shows event types and step ids only; there is no operator-readable line an activity can write.
4. The enterprise agent orchestrator emits `agent_orchestrator.run.progress` (ringing/on_call/ending), but core
   cannot depend on enterprise.

## Proposed Solution

### Design Decisions

| # | Decision | Why |
|---|----------|-----|
| D1 | Event id `workflows.step.changed` (entity `step`, past tense) for BOTH status transitions and progress changes. | One subscription answers "did anything about this step change"; `status`/`previousStatus`/`subStatus`/`previousSubStatus` let a consumer tell them apart. |
| D2 | Emitted **ephemerally** (`persistent: false`), `clientBroadcast: true`, `excludeFromTriggers: true`, `clientPayloadFields` allowlist. | High-frequency UI telemetry: a persistent emit would enqueue a job per step for every wildcard persistent subscriber (webhooks, triggers). Server consumers subscribe ephemerally or keep using `workflows.instance.*`. |
| D3 | Payload is identity + state only (no input/output, no message, no context). | The bridge forwards to every backoffice connection in the tenant + organization without ACL evaluation (same rule as the lifecycle events). |
| D4 | Publish after commit (`deferAfterTransactionCommit`) when the writer is in a transaction; best-effort, never fails the transition. | Mirrors `emitStepMilestone` / `emitInstanceParkTransition`; a browser must not refetch uncommitted state. |
| D5 | Sub-status is a nullable `varchar(64)` column, machine key `^[a-z][a-z0-9_.-]*$`. | Needs to be readable by the steps API and survive reloads; a key (not prose) keeps it translatable. |
| D6 | Sub-status changes only while the attempt is ACTIVE (`409 WORKFLOW_STEP_NOT_ACTIVE` afterwards); the last value is **kept** after the step leaves ACTIVE. | A late webhook must never rewrite history; keeping it lets the inspector say "Last progress: Ending". |
| D7 | A message alone may be logged against any attempt. | A summary arriving just after the step finished is still worth reading. |
| D8 | Idempotent: repeating the current sub-status with no message writes and publishes nothing. | External runtimes retry webhooks. |
| D9 | API gated on the existing `workflows.instances.signal` feature. | The callers are the same external runtimes that already signal runs; no ACL change, no `sync-role-acls` needed. |
| D10 | Enterprise wiring is out of scope; core exposes a documented inbound event `workflows.step.progress_reported` plus DI `workflowStepProgress`. | An optional peer can emit the event (no import) or `tryResolve` the service. Mapping `agent_orchestrator.run.progress` → this contract belongs in the enterprise package. |
| D11 | Unknown sub-status keys render through ONE declared message `workflows.stepSubStatus.custom` (`{label}`) with a humanized label. | No dynamic undeclared i18n keys; new reporters still render something readable. |
| D12 | Run-log message is a **convention** on `WorkflowEvent.eventData.message` (no column). | `WorkflowEvent` is an immutable jsonb audit log; any writer can adopt it additively. |
| D13 | `useLiveRunUpdates` gains opt-in `includeStepEvents`; only the run detail enables it. | A run list would otherwise refetch on every step of every run. |
| D14 | New anchors instead of re-purposing `workflows.instance.step` (timeline entry). | Anchor ids are a contract surface; the existing one keeps its meaning. |

### Alternatives Considered

- **Broadcast `workflows.activity.*` / `instance.updated`** — rejected: activity payloads carry authored content and
  outputs, and neither covers WAIT_* steps.
- **Subscribe core to `agent_orchestrator.run.progress`** — rejected: couples core to an enterprise event id;
  replaced by the inbound contract (D10).
- **New step statuses (RINGING, ON_CALL)** — rejected: state-machine change, and the vocabulary is open-ended.

## User Stories / Use Cases

- An operator watching a voice-booking run sees the call step go *Ringing → On call → Ending* live, then complete.
- An integration reports "Customer picked up" and the timeline shows it under a `Step Progress` badge.
- An EXECUTE_FUNCTION function calls `context.reportProgress({ subStatus: 'processing', message: 'Halfway' })`.
- A guided tour points at the run diagram, the call step block, the run log and the step result card.

## Architecture

```
external runtime ──POST /step-progress──┐
optional peer ──emit workflows.step.progress_reported──► subscriber ─┤
EXECUTE_FUNCTION ──context.reportProgress──────────────────────────┤
                                                                     ▼
                                     lib/step-progress.reportStepProgress
                                       ├─ step_instances.sub_status (ACTIVE only)
                                       ├─ WorkflowEvent STEP_PROGRESS {stepId, subStatus, previousSubStatus, message?}
                                       └─ emitStepChanged ─► workflows.step.changed ─► DOM Event Bridge
step-handler enter/exit/fail + 3 direct FAILED writes ──► emitStepChanged ─┘          ▼
                                                     useLiveRunUpdates({ includeStepEvents }) → refetch
```

### Commands & Events

| Event | Direction | Flags | Payload |
|-------|-----------|-------|---------|
| `workflows.step.changed` | out | `clientBroadcast`, `excludeFromTriggers`, ephemeral | `instanceId, stepInstanceId, stepId, status, previousStatus, subStatus, previousSubStatus, branchInstanceId, occurredAt, tenantId, organizationId` |
| `workflows.step.progress_reported` | in (handled by `subscribers/step-progress-reported.ts`, ephemeral) | `excludeFromTriggers` | `instanceId, stepId? \| stepInstanceId?, subStatus?: string \| null, message?: string, tenantId, organizationId` |

The subscriber is fail-closed: the emitter MUST attach the trusted `{ tenantId, organizationId }` emit scope and it must equal the payload's; otherwise the report is ignored.

## Data Models

### StepInstance (`step_instances`)

- `+ sub_status varchar(64) null` — `subStatus?: string | null`. Migration `Migration20261221120000_workflows`
  (hand-written, scoped; snapshot updated).

### WorkflowEvent

- New `eventType` value `STEP_PROGRESS`, `eventData: { stepId, subStatus, previousSubStatus, message? }`.
- Convention: any event's `eventData.message` (string, ≤500 chars rendered) is shown in the run log.

## API Contracts

### `POST /api/workflows/instances/[id]/step-progress`

- Feature: `workflows.instances.signal`. Mutation guards: `resourceKind: 'workflows.instance'`, `operation: 'update'`.
- Body: `{ stepId?: string, stepInstanceId?: uuid, subStatus?: key | null, message?: string(1..500) }` — one step
  address and at least one of `subStatus` / `message`. `stepId` addresses the latest attempt.
- 200 `{ data: { instanceId, stepInstanceId, stepId, status, subStatus, subStatusChanged, logged } }`
- 400 invalid body · 404 `WORKFLOW_INSTANCE_NOT_FOUND` / `WORKFLOW_STEP_NOT_FOUND` · 409 `WORKFLOW_STEP_NOT_ACTIVE`.

### `GET /api/workflows/instances/[id]/steps` (additive)

- Each row gains optional `subStatus: string | null`.

### DI `workflowStepProgress`

- `{ report(input: ReportStepProgressInput): Promise<ReportStepProgressResult> }` — caller supplies tenant/org scope.

### EXECUTE_FUNCTION

- `context.reportProgress?: ({ subStatus?, message? }) => Promise<boolean>` — bound when the activity runs against a
  step attempt; best-effort (returns `false`, never throws). `executeFunction` gains an optional trailing `em` param.

## Internationalization (i18n)

All five locales (en, de, es, pl, ko): `workflows.events.types.STEP_PROGRESS`,
`workflows.instances.run.inspector.subStatus`, `workflows.instances.run.inspector.lastSubStatus`,
`workflows.stepSubStatus.{custom,queued,dialing,ringing,on_call,ending,waiting_for_reply,processing,retrying}`,
`workflows.stepProgress.errors.{instanceNotFound,stepNotFound,stepNotActive}`.

## UI/UX

- **Canvas**: a step whose latest attempt is ACTIVE with a sub-status shows it as the node's reason line (existing
  `runReason` slot, "· running for 3m" kept). Each run node carries `data-testid="workflow-run-step-<stepId>"`.
- **Inspector**: the execution card shows a DS status-token badge — info while running, neutral "Last progress: …"
  after.
- **Timeline (run log)**: entries with `eventData.message` / `subStatus` render the step id, the sub-status badge
  and the message.
- **Live**: `useLiveRunUpdates({ includeStepEvents: true })` on the run detail; throttled refetch (1.5 s).
- **Anchors**: `workflows.instance.flow-canvas`, `workflows.instance.step-node` (`stepKey`),
  `workflows.instance.timeline`, `workflows.instance.step-result` (`stepKey`, latest attempt only).

## Migration & Compatibility

All changes are additive (BACKWARD_COMPATIBILITY.md): new event ids, new optional payload/response fields, new
route, new DI token, new nullable column, new anchors, an optional trailing parameter on `executeFunction`, an
optional `ActivityContext.reportProgress`. Existing events, anchors and responses are unchanged. Upgrade note:
`upgrade-notes/unreleased/2026-12-21-workflows-live-step-events.md`.

## Implementation Plan

### Phase 1: Engine + contract (done)
1. Column + migration + snapshot; events declared; `lib/step-state-events.ts`; emit at all step-status write sites.
2. `lib/step-progress.ts`, API route, inbound subscriber, DI token, EXECUTE_FUNCTION reporter.

### Phase 2: Run view (done)
1. `useLiveRunUpdates.includeStepEvents`; canvas reason line + node anchors; inspector badge + result anchor;
   run-log message; `lib/step-sub-status.ts`, `lib/run-log.ts`; i18n; tour anchors.

### Testing Strategy

Unit (Jest):
- `lib/__tests__/step-live-events.test.ts` — enter/exit/fail emit, idempotent failure, bus failure tolerated,
  payload allowlist matches the declaration.
- `lib/__tests__/step-progress.test.ts` — set/clear/no-op/refusals/scope/message-only/reporter.
- `lib/__tests__/step-sub-status.test.ts` — labels, fallback, locale coverage, run-log lines.
- `components/__tests__/useLiveRunUpdates.test.tsx`, `components/__tests__/runStepInspector.test.tsx`.

Integration coverage (Playwright, `__integration__/TC-WF-12221-live-step-progress.spec.ts`, self-contained fixtures):
- API: `POST /api/workflows/instances/[id]/step-progress` (400 bad key, 404 step never ran, 200 set, 200 no-op,
  409 after completion); `GET /api/workflows/instances/[id]/steps` (`subStatus`);
  `GET /api/workflows/events?eventType=STEP_PROGRESS` (message persisted);
  `POST /api/workflows/instances/[id]/signal` (completion emits `workflows.step.changed` COMPLETED).
- UI: `/backend/instances/[id]` — live `workflows.step.changed` over SSE (no message in payload), canvas step block
  updates without reload, inspector result card badge, timeline message, all four anchors.

## Risks & Impact Review

#### Event volume on the SSE bridge
- **Scenario**: a busy tenant advances many steps per second; each emits `workflows.step.changed`.
- **Severity**: Medium
- **Affected area**: DOM Event Bridge, browsers with run views open.
- **Mitigation**: ephemeral emit (no queue jobs), small allowlisted payload, client throttle; run lists do not
  subscribe to step events (D13).
- **Residual risk**: SSE fan-out grows linearly with step throughput, same order as `workflows.instance.started`
  which already fires per advance.

#### Information exposure via broadcast
- **Scenario**: a backoffice user without workflow features receives step ids/sub-status keys of an org's runs.
- **Severity**: Low
- **Affected area**: tenant + organization SSE audience.
- **Mitigation**: same exposure class as the already-broadcast lifecycle events (identity + state); message text
  and step data are never broadcast (`clientPayloadFields`).
- **Residual risk**: sub-status keys are visible org-wide; reporters must not encode PII into keys (the pattern
  forbids spaces/upper-case, which limits it).

#### Cross-tenant progress reports
- **Scenario**: a payload on the inbound event names another tenant's instance.
- **Severity**: High if unmitigated
- **Mitigation**: every lookup is scoped by tenant + organization; the subscriber requires the trusted emit scope
  and refuses a payload whose scope differs from it; the API resolves the instance inside the caller's org filter first.
- **Residual risk**: none known.

#### Lock contention from `reportProgress` inside a transaction
- **Scenario**: EXECUTE_FUNCTION runs inside the executor transaction and reports progress.
- **Severity**: Low
- **Mitigation**: the reporter uses the activity's own `deps.em` (same transaction), never a fork; publish is
  deferred to commit.
- **Residual risk**: progress written by a function whose transaction rolls back is rolled back with it (correct).

#### Missed emit on a future status write site
- **Scenario**: someone adds a new direct `stepInstance.status =` write.
- **Severity**: Low (view refreshes on the next lifecycle event)
- **Mitigation**: documented MUST in workflows AGENTS.md (Run Views).

## Final Compliance Report — 2026-12-21

### AGENTS.md Files Reviewed
- `AGENTS.md`, `packages/core/AGENTS.md`, `packages/core/src/modules/workflows/AGENTS.md`, `packages/events/AGENTS.md`,
  `.ai/qa/AGENTS.md`, `.ai/specs/AGENTS.md`, `BACKWARD_COMPATIBILITY.md`.

### Compliance Matrix

| Rule | Status | Note |
|------|--------|------|
| Tenant/org scoping on every query | Compliant | instance + step lookups scoped |
| Events declared in `events.ts` with `as const` | Compliant | two new ids |
| Step state machine unchanged | Compliant | sub-status is not a status |
| Event sourcing for state changes | Compliant | `STEP_PROGRESS` row per applied report |
| Mutation guards on custom write route | Compliant | `runRouteMutationGuards` |
| `openApi` export | Compliant | |
| i18n, no hard-coded strings | Compliant | all five locales |
| DS tokens only | Compliant | `status-info` / `status-neutral` tokens |
| BC — additive only | Compliant | see Migration & Compatibility |
| Integration tests self-contained | Compliant | fixtures created + cleaned |

### Verdict
Ready to merge.

## Changelog

### 2026-12-21
- Spec written and implemented (Phases 1–2).
