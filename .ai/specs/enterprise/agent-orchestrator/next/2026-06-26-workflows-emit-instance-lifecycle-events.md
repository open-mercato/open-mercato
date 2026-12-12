# Workflows — Emit Declared Instance Lifecycle Events

> **Status:** Implemented (core scope, 2026-07-12; paused/resumed, 2026-11-11; task-assignment deferred) · **Owner:** Patryk Lewczuk (Comerito) · **Created:** 2026-06-26
> **Module:** `workflows` (core) · **Type:** prerequisite enabler (Ask First — core-module change)
> **Unblocks:** Phase B of [`2026-06-25-agent-process-subject-and-caseload-projection.md`](./2026-06-25-agent-process-subject-and-caseload-projection.md) (terminal status, non-agent stage transitions, assignment/SLA filters).

## TLDR

`workflows/events.ts` **declares** `workflows.instance.{created,started,completed,failed,cancelled,paused,resumed}` (with `category: 'lifecycle'`, `as const`), but **no code emits them** — they never reach the event bus. The module instead writes an internal `WorkflowEvent` audit row (`lib/event-logger.ts`) that other modules can't subscribe to. This spec wires the executor's existing lifecycle transitions to **publish the already-declared events** (plus, where the platform models task assignment, a task-assignment/claim signal). It is purely additive (no new IDs, no rename, no payload removal), but it touches a core module, so it is gated behind maintainer sign-off.

## Problem Statement

External modules cannot react to a workflow instance opening, advancing a stage, or reaching a terminal state. The agent-orchestrator Processes projection needs exactly these signals to materialize terminal status, stage transitions on steps that don't invoke an agent, and the assignment/SLA fields behind the `My team` / `Stuck >24h` / `Waiting on you` filters. Today it can only infer state from agent events, which cover the agent steps but not the instance lifecycle. The events to carry these signals already exist in the contract — they are simply not emitted.

## Proposed Solution

At each lifecycle transition the executor already performs (and already logs to `WorkflowEvent`), additionally publish the matching declared module event through the standard event bus, scoped with `tenantId`/`organizationId` and the instance `id`:

| Transition point (existing) | Emit |
|---|---|
| instance created | `workflows.instance.created` |
| run started | `workflows.instance.started` |
| step/stage advanced | `workflows.instance.started` payload carries `stepId`/`stage` (or a dedicated step event if one is later added) |
| completed | `workflows.instance.completed` |
| failed | `workflows.instance.failed` |
| cancelled | `workflows.instance.cancelled` |
| paused / resumed | `workflows.instance.paused` / `…resumed` |

**Payload (additive, all events):** `{ id, tenantId, organizationId, workflowId, version, status, stepId?, stage? }` — enough for a subscriber to update a per-instance projection without reading workflow internals. `persistent: true` so it survives restarts; keep the internal `WorkflowEvent` audit write unchanged (the two coexist — one is audit, one is the bus).

**Task assignment:** if the platform emits/owns a USER_TASK assignment + claim signal, surface `assigneeUserId`/`teamId`/`waitingSince`-relevant fields on it (or add a `workflows.task.assigned` / `…claimed` event) so consumers can mirror assignment. If task assignment is not yet modeled as events, scope that to a follow-up and document the limitation.

## Architecture

- **Emit alongside the existing audit log, not instead of it.** `logWorkflowEvent()` stays; the bus emission is added at the same call sites. No behavior change to workflow execution.
- **Reuse the declared `eventsConfig`.** No new event IDs — the contract already lists them; this only makes them real.
- **Idempotent for consumers.** Lifecycle events are state-transition signals; subscribers must treat them idempotently (a re-delivered `completed` is a no-op).

## Backward Compatibility

Fully **additive** per `BACKWARD_COMPATIBILITY.md`:
- Event IDs already declared in `workflows/events.ts` — emitting them adds no new contract surface (§5). No rename, no removal.
- Payload fields are all new/optional; no existing subscriber breaks (there are none today).
- No DB, API, ACL, or signature change.
The only reason this is "Ask First" is that it modifies a **core** module to serve an enterprise overlay — get maintainer sign-off before implementing.

## Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| Double-emit / event storms on high-frequency step transitions | Medium | Emit instance-level lifecycle only; debounce/collapse rapid step updates; do not emit per-span | Low |
| Consumers assume exactly-once delivery | Medium | Document at-least-once + idempotent-consumer contract | Low |
| Hidden coupling: workflows starts "knowing" about agent processes | Low | Workflows emits generic lifecycle events; it has no agent-orchestrator dependency | Low |

## Integration Coverage

> Location: `packages/core/src/modules/workflows/__integration__/TC-WF-LIFECYCLE-EVENTS-<NNN>.spec.ts`.

| Flow | Must-have test |
|---|---|
| Instance lifecycle emits | Starting, completing, failing, cancelling, pausing/resuming an instance each publishes the matching `workflows.instance.*` event with `{ id, tenantId, organizationId, status }` |
| Audit coexistence | The internal `WorkflowEvent` audit row is still written (no regression) |
| Idempotent consumer | A test subscriber receiving a duplicate `completed` performs the side effect once |
| Tenant scope | Emitted payloads always carry the correct `tenantId`/`organizationId` |

## Final Compliance Report

- **Events:** Declared via `createModuleEvents(... as const)` (already present); now emitted; `yarn generate` after any payload doc change.
- **Architecture:** Cross-module side effects via events (this spec is the enabler); no direct imports.
- **BC:** Additive only — existing declared IDs, new optional payload fields.

## Changelog

- **2026-11-20:** `resumed` is published only by the caller whose resume WRITE wins (review on #9294). Every resume site other than `sendSignal` used to flip `PAUSED → RUNNING` from the snapshot it had loaded and flush, so two overlapping callers (two step-through Continue requests, two deliveries of one timer job, two task completions, a bulk replay racing a signal) each wrote RUNNING and each published `resumed`. They now go through `resumeObservedInstanceWait` (`lib/instance-resume-claim.ts`): a conditional UPDATE scoped to the instance's tenant and organization and pinned to the observed `currentStepId` and `waitVersion` (the `sendSignal` claim pattern from #7185). Only the winner runs its follow-up writes, drives the run and publishes; if those writes throw, the wait is handed back and nothing is published. Losers: step-through Continue and rerun-from-step answer 409 `WORKFLOW_NOT_PAUSED`; `fireTimer`, `completeUserTask` and the two no-route WAIT_FOR_CONDITION branches return without driving the run; bulk replay counts the instance as skipped. The WAIT_FOR_CONDITION met path is deliberately untouched here: #9866 (#9296) adds its claim, and whichever of the two lands second adds the `resumed` emit on that path. Regressions: overlapping-resume unit cases in `stepThrough.route.test.ts`, `rerunStep.route.test.ts`, `timers.test.ts`, `task-handler-closed-run.test.ts`, `bulk-replay.test.ts` and `condition-handler.test.ts`, plus `__integration__/TC-WF-088.spec.ts` (concurrent Continue requests against the real database).
- **2026-12-05:** the resume claim now comes BEFORE every other write of a resume path (review on #9294). Step-through used to flush its marker and record `STEP_THROUGH_RELEASED` before claiming, so a losing Continue or Stop could overwrite the winner's marker (deciding whether the run stops at its next checkpoint) or audit a release that never happened; `fireTimer` likewise recorded `TIMER_FIRED` and exited the step before claiming. Both now write inside the claim's `afterClaim` (step-through in one transaction), so only the winner writes and a failure hands the wait back. Rerun-from-step and bulk replay already wrote inside the claim and now compose it with `reopenWorkflowInstance`. `completeUserTask` is gated by its own conditional task close (#9363) before it writes anything, so the instance claim there only decides who drives and publishes. The loser's 409 message is translated (`workflows.instances.errors.alreadyResumed`, all locales) and keeps `code: WORKFLOW_NOT_PAUSED`. The concurrent-Continue integration case moved to `TC-WF-088` (main took `TC-WF-081`) and gained a Continue-vs-Stop case asserting the marker and the release audit.
- **2026-11-11:** `paused`/`resumed` emission implemented (issue #7186 — the consumer request the 2026-07-12 entry said to wait for). The emitter moved to `lib/instance-lifecycle-events.ts` (`emitInstanceLifecycleEvent`, unchanged payload and best-effort behaviour, re-used by the executor) next to a new `emitInstanceParkTransition(instance, previousStatus)`, which publishes `workflows.instance.paused` only on an actual `→ PAUSED` instance transition and `workflows.instance.resumed` only on `PAUSED → RUNNING`. That rule is the storm-risk mitigation: emission is INSTANCE-level only (a branch park leaves the instance `FORKED` and publishes nothing), a re-park of an already-`PAUSED` instance publishes nothing, and `WAITING_FOR_ACTIVITIES` is not a park for this purpose. Park sites: every instance-level park in `lib/step-handler.ts` (user task, signal, timer, condition, sub-workflow, INVOKE_AGENT) and the executor's step-through pause and failure-queue park. Resume sites: `sendSignal`'s claim (#7185 — the one atomic `PAUSED → RUNNING` write of a delivery; a lost claim or a handed-back claim publishes nothing), `fireTimer`, `completeUserTask`, the WAIT_FOR_CONDITION wake, bulk replay, step-through Continue and rerun-from-step. Payload is the identity-only `{ id, tenantId, organizationId, workflowId, version, status, stepId }` — no context, no metadata, safe for the existing `clientBroadcast: true`. Unit-tested in `lib/__tests__/instance-park-events.test.ts` (transition matrix, step park / re-park / branch park / park→resume→park cycle, audit coexistence, failing bus) plus resume-path cases in `signals.test.ts`, `timers.test.ts`, `task-handler-closed-run.test.ts` and executor park cases in `instance-lifecycle-events.test.ts`; integration-tested end to end through the DOM Event Bridge in `__integration__/TC-WF-076.spec.ts` (park → resume → re-park → resume, identity-only payloads, a refused stale signal publishes nothing).
- **2026-07-12:** Core scope implemented in `lib/workflow-executor.ts` via a best-effort `emitInstanceLifecycleEvent` helper over the module's `emitWorkflowsEvent` (global-bus emitter, `persistent: true`, payload `{ id, tenantId, organizationId, workflowId, version, status, stepId }`). Emission sites: `startWorkflow` → `created` + `started`; each successful step advance in `executeWorkflow` → `started` with `stepId`/`fromStepId`; `completeWorkflow` → `completed`/`failed`/`cancelled` (including the compensation early-return path, which emits `failed` with the post-compensation status); `persistFailedStatusAfterRollback` → `failed` (its `status !== 'RUNNING'` guard also dedupes re-entry). The internal `WorkflowEvent` audit rows are unchanged; bus failures are logged and never break execution. Unit-tested in `lib/__tests__/instance-lifecycle-events.test.ts` (6 tests: created/started payloads, terminal emits exactly once each, step-advance payload, audit coexistence, failing-bus resilience). **Deferred:** `paused`/`resumed` emission (parking happens at many engine-internal sites across step/signal/task/timer/parallel handlers — per this spec's own storm-risk mitigation, emit instance-level lifecycle only; revisit if a consumer needs park signals), the task-assignment/claim signal (assignment is not modeled as events today — follow-up per §Proposed Solution), and the `TC-WF-LIFECYCLE-EVENTS` Playwright integration specs (unit coverage landed first; author them per §Integration Coverage when the integration env is exercised).
- **2026-06-26:** Initial draft. Prerequisite enabler extracted from the agent-orchestrator Processes-projection analysis: make `workflows` actually emit its already-declared `workflows.instance.*` lifecycle events (and, if modeled, a task-assignment signal) so external read-models can react to instance terminal/stage/assignment transitions.
