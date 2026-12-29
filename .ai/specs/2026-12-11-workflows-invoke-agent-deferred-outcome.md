# Workflows: deferred INVOKE_AGENT outcome

**Status**: Implemented (Phases 1 and 2)
**Scope**: OSS (`packages/core/src/modules/workflows`)
**Date**: 2026-12-11

Related:
- [`2026-12-11-ai-tools-external-runtime-channel.md`](2026-12-11-ai-tools-external-runtime-channel.md) - sibling OSS prerequisite.
- `packages/core/src/modules/workflows/AGENTS.md` - INVOKE_AGENT park/resume, `outputMapping`, context ledger.
- Enterprise consumer: `enterprise/2026-12-10-elevenlabs-voice-agents-integration.md` (Part A uses this contract).

## TLDR

An `INVOKE_AGENT` step today gets its agent's outcome within one worker job. There are three possible outcomes:
- a result, and the step resumes;
- a proposal waiting for a human (`user_task`), and the step stays parked;
- an error.

An agent hosted by an external runtime, such as a voice agent on a call, finishes minutes later and reports
back through a webhook. This spec adds:

1. **A `pending` outcome.** The step stays parked, and workflows keeps a small envelope with what it needs to
   finish the step later.
2. **A `workflowDeferredAgentCompletion` service.** The orchestrator passes it the final outcome, and workflows
   applies it on the same code path as a synchronous result. `outputMapping`, outcome routing, error and
   guardrail handles, and fail-stop therefore behave exactly the same.
3. **A `deferrable` flag on the bridge call.** The orchestrator never starts an external run from a path that
   cannot be resumed later (parallel branches).

No new table and no migration.

## Overview

The queued path in `activity-executor.ts` enqueues a `WorkflowActivityJobInvokeAgent` job and parks the step
on `agent_orchestrator.proposal.ready`. `handleInvokeAgentJob` (`activity-worker-handler.ts`) waits for the
parking commit, calls `agentWorkflowBridge.invokeAgentForWorkflow`, and then handles the outcome:

| Outcome | What the handler does |
|---------|-----------------------|
| `research` / `auto_approved` / `none_proposed` / `artifact` | maps the result through `outputMapping` (or the legacy fixed keys) and resumes the step with `sendSignal`; `sendSignal` claims the step with an atomic conditional update |
| `user_task` | leaves the step parked; the orchestrator's human dispose path later sends the signal itself |
| error | guardrail or error outcome routing when wired, otherwise fail-stop |

The job payload (signal name, `outputMapping`, principal, scope) exists only for the length of that job.
Today no code writes `output_data` of a parked step attempt; `step-handler.ts` persists it only when a step
completes.

## Problem statement

1. The outcome union in workflows has no "not finished yet" value, so an external runner has nothing to return.
2. If the orchestrator resumed the step on its own with `sendSignal`, it would skip `mapAgentResultToContext`,
   outcome routing and fail-stop.
3. The job payload is gone by the time the external run ends.
4. A run can end before the worker has recorded that it is pending, for example when a call is refused at once.
5. An instance can be cancelled while it waits. Cancelling closes user tasks but leaves the parked step row
   `ACTIVE`, and `completeWorkflow` does not check the current status. A late error would therefore turn a
   cancelled instance into a failed one and run compensation.
6. In a parallel branch the INVOKE_AGENT step runs inline, and an instance-level resume does not reach a
   parked branch.

## Proposed solution

### Outcome union and bridge context

Both local copies of the bridge outcome union gain one member:

```ts
| { kind: 'pending'; runId: string; expiresAt?: string }
```

They live in `lib/activity-worker-handler.ts` and `lib/activity-executor.ts`.

The bridge call context gains `deferrable?: boolean`:
- The queued path sets `deferrable: true`. The parallel-branch inline path leaves it unset.
- The orchestrator MUST NOT return `pending` unless `deferrable === true`. It refuses with
  `external_runtime_not_deferrable` before it starts any external work.
- If a bridge still returns `pending` on the inline path, the step fails with the same code.

**Bridge idempotency requirement.** For a given `invocationId`, the orchestrator MUST return the existing run's
outcome instead of starting a second one. A retried worker job must never place a second call.

### Deferred envelope on the step attempt

The envelope is stored on the existing `jsonb` column of the attempt row (`payload.stepInstanceId`):

```ts
// step_instances.output_data
{
  deferredInvokeAgent: {
    version: 1,
    state: 'invoking' | 'pending',
    runId?: string,
    expiresAt?: string,
    job: Omit<WorkflowActivityJobInvokeAgent, 'input'>
  }
}
```

The agent `input` is not copied: the run already holds it.

Worker sequence:

1. After `awaitStepParkingCommit` and before calling the bridge, write the envelope with `state: 'invoking'`.
   Write it only when the bridge context will be `deferrable`. Commit it in its own short transaction.
2. Call the bridge.
3. On `pending`, conditionally update `state` to `'pending'` and set `runId`, only where the envelope still
   exists. If the update matches nothing, a completion already resolved the step, and that is fine. A failure
   of this update is logged and reported (`reportError`) and never rethrown, so the job is not retried after
   the external run has started.
4. On any other outcome, the shared tail runs and the envelope is cleared (below).

### Completion service

```ts
// lib/invoke-agent-deferred-completion.ts; DI 'workflowDeferredAgentCompletion' = { complete }
export type DeferredInvokeAgentResult =
  | { kind: 'research'; data: unknown }
  | { kind: 'auto_approved'; proposalId: string; payload: unknown }
  | { kind: 'none_proposed'; proposalId: string; payload: unknown }
  | { kind: 'artifact'; artifacts: unknown[]; summary?: string }
  | { kind: 'user_task'; proposalId: string }
  | { kind: 'guardrail_blocked'; evidenceRef: Record<string, unknown> }
  | { kind: 'error'; code: string; message?: string }

export type DeferredInvokeAgentCompletionInput = {
  tenantId: string
  organizationId: string
  workflowInstanceId: string
  invocationId: string        // the step attempt id the bridge received
  runId: string
  result: DeferredInvokeAgentResult
}

export function createWorkflowDeferredAgentCompletion(container: AwilixContainer): {
  complete(input: DeferredInvokeAgentCompletionInput): Promise<{ status: 'resumed' | 'parked' | 'failed' | 'ignored' }>
}
```

Steps:

1. **Claim, short and atomic.** In one transaction, read the instance and the attempt scoped by tenant and
   organization. Proceed only if all of the following hold, otherwise return `ignored`:
   - the instance status is `PAUSED`;
   - `instance.currentStepId === attempt.stepId`;
   - the attempt is not in a resolved status (`COMPLETED`, `FAILED`, `SKIPPED`, `CANCELLED`);
   - the envelope exists, and its `runId` is either absent (`invoking`) or equal to the input `runId`.

   Then remove the envelope with a conditional update. A concurrent or duplicate completion matches nothing
   and gets `ignored`. Commit.
2. **Apply, outside that transaction.** Rebuild the job payload from the envelope and run the shared tail, as
   the worker does. `sendSignal` keeps its own atomic claim, so the following steps (HTTP calls, the next
   agent enqueue) never run inside the claim transaction.
   If the scoped instance disappears after the claim, return `ignored` after attempting to restore the
   envelope to the same unresolved attempt. Restoration updates that attempt only when it still exists
   and has no envelope.
3. **`user_task`** leaves the step parked and returns `parked`. The external run raised a proposal for a human,
   and the existing dispose path resumes the step.
4. **`guardrail_blocked`** goes through `resumeInvokeAgentWithGuardrailBlock`.
5. **`error`** goes through error routing, then fail-stop, and returns `failed`.

### Shared tail and cleanup

The part of `handleInvokeAgentJob` after the bridge returns moves into
`applyInvokeAgentOutcome(em, container, instance, payload, outcomeOrError)`:
- Both the worker and the completion service call it.
- Behaviour for every existing outcome stays exactly the same. The extraction lands first, with the existing
  worker tests unchanged.
- `failInvokeAgentStep` removes any `deferredInvokeAgent` key from `output_data`, so a failed attempt never
  keeps the envelope.

### Visibility and redaction

- `GET /api/workflows/instances/:id/steps` strips `deferredInvokeAgent` from `outputData` and returns a
  `deferredAgent: { state, runId } | null` summary instead. The envelope holds the principal and the subject,
  so it never leaves the server.
- The instance detail page shows such a step as "Waiting for external agent" with the run id. The label uses
  the i18n key `workflows.instance.step.waitingExternalAgent`, in all locales.

## Architecture

```
executor (queued path) ──enqueue──▶ worker
   worker: await parking commit → envelope {state: invoking} (commit)
         → bridge.invokeAgentForWorkflow(ctx.deferrable = true)
              ├─ pending ──▶ envelope state → pending + runId (conditional; never rethrows)
              └─ other   ──▶ applyInvokeAgentOutcome (clears envelope)

  later: orchestrator (enterprise) ──▶ workflowDeferredAgentCompletion.complete({ invocationId, runId, result })
          claim: PAUSED + current step + unresolved attempt + envelope/runId → remove envelope (commit)
          apply: applyInvokeAgentOutcome → outputMapping / routing / fail-stop → sendSignal (own claim)
```

Workflows never imports or subscribes to the orchestrator. The orchestrator resolves the completion service
from DI and treats its absence as "workflows not installed".

## Data models

No schema change. `step_instances.output_data` (existing `jsonb`) carries one reserved, versioned key while the
attempt waits for a deferred outcome. The key is redacted from API responses.

## API contracts

| Surface | Change |
|---------|--------|
| Bridge outcome union (workflows local copies) | `pending` member |
| Bridge call `ctx` | optional `deferrable` |
| DI key | `workflowDeferredAgentCompletion` (new) |
| Exports | `createWorkflowDeferredAgentCompletion`, `DeferredInvokeAgentResult`, `DeferredInvokeAgentCompletionInput` |
| `GET /api/workflows/instances/:id/steps` | additive `deferredAgent` field; reserved key removed from `outputData` |

## Migration and backward compatibility

- An orchestrator that never returns `pending` sees no change. With `deferrable` set, the only new write is the
  short-lived `invoking` envelope, which is cleared by every outcome.
- `deferrable` is optional, and an older orchestrator ignores it.
- The new DI key, exports and response field are additive.

## Implementation plan

### Phase 1 - Refactor and `pending`
1. Extract `applyInvokeAgentOutcome`; existing worker tests pass unchanged.
2. Add `pending` to both unions and `deferrable` to the bridge context; the queued path sets it.
3. Worker envelope lifecycle (`invoking` → `pending` → cleared); the inline path fails with
   `external_runtime_not_deferrable`; `failInvokeAgentStep` clears the envelope.
4. Redaction in the steps route.
5. Unit tests for each of the above.

### Phase 2 - Completion service
1. Implement the claim/apply split, idempotency, the `runId` check and DI registration.
2. Unit tests:
   - each result kind, with `outputMapping` applied;
   - an error routed to the `error` handle; an unwired error fail-stops;
   - a guardrail block routed to its handle;
   - a duplicate call is `ignored`; a wrong `runId` is `ignored`;
   - **a cancelled instance followed by an `error` result is `ignored` and stays CANCELLED**;
   - a completion that arrives while the envelope is still `invoking` resolves the step, and the worker's
     later `pending` update is a no-op.
3. "Waiting for external agent" label, with i18n in all locales.

## Testing strategy

| Level | Coverage |
|-------|----------|
| Unit | worker envelope lifecycle; completion matrix above; inline-path refusal; refactor regression |
| Integration (OSS) | `GET /api/workflows/instances/:id/steps` never returns `deferredInvokeAgent` (seeded attempt); existing INVOKE_AGENT suites stay green |
| Integration (enterprise) | fake external runner covering park, resume with `outputMapping`, timeout through the `error` handle, cancel then late result; specified in the enterprise spec |

## Risks and impact review

| Risk | Severity | Area | Mitigation | Residual |
|------|----------|------|------------|----------|
| Refactoring the worker tail changes existing behaviour | High | workflows | extract first with tests unchanged; no new branch in the same commit | Low |
| Run ends before the worker records `pending` | High | workflows | `invoking` envelope written before the bridge call; completion accepts it; later `pending` update is a no-op | Low |
| Retried job places a second external call | High | external side effects | bridge idempotent on `invocationId`; worker never rethrows after `pending` | Low |
| Late result after cancel flips the instance to FAILED | High | workflows | claim requires `PAUSED` + current step; test included | Low |
| Completion never arrives | Medium | workflows | orchestrator expiry sweeper completes with `error`; task SLA and manual cancel still apply | Low |
| Envelope leaks the principal or subject | Medium | privacy | agent `input` not stored; key redacted from the steps API; cleared on fail | Low |
| Long transaction during resume | Medium | DB | claim transaction only checks and clears; the tail runs outside it | Low |
| Parallel-branch step starts an external run it cannot finish | Medium | workflows | `deferrable` flag; orchestrator refuses before starting | Low |

## Final compliance report

| Check | Result |
|-------|--------|
| Workflows stays independent of the enterprise orchestrator (DI only, no imports, no subscriptions) | Pass |
| Additive contract changes; BC section present | Pass |
| No DB change | Pass |
| Tenant and organization scoping on the completion lookup | Pass |
| Idempotency and race handling specified (claim, conditional updates, bridge idempotency) | Pass |
| i18n for the new label | Pass (Phase 2) |
| Integration coverage for affected API paths | Pass (steps route redaction) |

## Implementation Status

| Phase | Status | Notes |
|-------|--------|-------|
| Phase 1 - Refactor and `pending` | Done | `applyInvokeAgentOutcome` extracted first with worker tests unchanged; `pending` + `deferrable` in both unions; envelope lifecycle; inline refusal; steps-route redaction |
| Phase 2 - Completion service | Done | `lib/invoke-agent-deferred-completion.ts`, DI `workflowDeferredAgentCompletion`; "Waiting for external agent" in the run inspector and as a banner on the instance detail page |

Files: `lib/activity-worker-handler.ts`, `lib/activity-executor.ts`, `lib/invoke-agent-deferred-envelope.ts` (new),
`lib/invoke-agent-deferred-completion.ts` (new), `di.ts`, `api/instances/[id]/steps/route.ts`, `api/openapi.ts`,
`lib/run-execution.ts`, `components/run/RunStepInspector.tsx`, `backend/instances/[id]/page.tsx`, `i18n/*.json`.
Tests: `lib/__tests__/invoke-agent-deferred.test.ts`, `api/__tests__/instanceSteps.route.test.ts`,
`__integration__/TC-WF-089.spec.ts`.

Implementation notes and deviations from the text above:
- Envelope writes are single conditional `UPDATE … RETURNING id` statements on the connection (no transaction
  context), so each one commits on its own; `jsonb_exists` is used instead of the `?` operator. The worker offers
  `deferrable` only when the entity manager can issue that SQL, mirroring the existing `awaitStepParkingCommit`
  no-op rule.
- Whoever removes the envelope owns the outcome. After a non-`pending` bridge answer the worker removes the
  envelope itself and applies its outcome only when it removed it; if a completion already claimed the attempt
  during the bridge call, the worker drops its own outcome instead of resolving the step twice.
- If the `invoking` write matches no row (the attempt resolved meanwhile) the worker skips the job without
  calling the bridge. Jobs carrying a `trigger:` principal write no envelope (they fail-stop before the bridge).
  A retryable capacity rejection removes the envelope before rethrowing.
- `applyInvokeAgentOutcome` returns `resumed | parked | failed`. The completion service returns `resumed` when an
  `error` or `guardrail_blocked` result is routed down a wired handle, and `failed` only when fail-stop runs.
- A completion that claims the attempt but cannot apply the outcome (the tail throws, or the resume signal fails
  and the step stays parked for a non-`user_task` result) puts the envelope back as `pending` with the run id and
  throws `DeferredInvokeAgentNotAppliedError` (`code: deferred_invoke_agent_not_applied`, `retryable: true`,
  `envelopeRestored`). The orchestrator retries and the retry claims the attempt again. The restore is a
  conditional update: it matches nothing when the attempt resolved in the meantime or an envelope is present.
- The claim additionally checks that the envelope's recorded job (instance, attempt, tenant, organization)
  matches the input.
- A second i18n key, `workflows.instance.step.externalAgentRunId`, labels the run id. Both keys ship in all five
  workflows locales (en, de, es, pl, ko).
- Residual race (unchanged from the risk table): a cancel that commits between the claim and a fail-stop is not
  blocked, because the claim does not lock the instance row.

## Changelog

### 2026-12-11 - Initial spec and review fixes
- Split out of the ElevenLabs enterprise spec (Part B). Replaces the earlier idea of the orchestrator sending
  `proposal.ready` itself, which would skip `outputMapping`, outcome routing and fail-stop.
- Fresh-context review applied:
  - `invoking` envelope written before the bridge call, so a fast completion is not lost;
  - bridge idempotency on `invocationId`, and no rethrow after `pending`;
  - claim requires `PAUSED` and the current step, so a cancelled instance stays cancelled;
  - short claim transaction, with the resume run outside it;
  - envelope cleared on fail and redacted from the steps API;
  - `guardrail_blocked` result kind added;
  - one DI shape (`{ complete }`).

### 2026-12-11 - Implemented (Phases 1 and 2)
- Shared tail extracted, `pending`/`deferrable` added, envelope lifecycle, completion service, steps-route
  redaction and the waiting label implemented; deviations recorded under Implementation Status.

### 2026-12-11 - Envelope restore on a failed completion
- A claimed completion that cannot be applied restores the envelope and throws a retryable
  `DeferredInvokeAgentNotAppliedError`, so an orchestrator retry is no longer `ignored`. Cancel-race handling
  stays as documented (no change, by decision).

### 2026-12-15 - Injection spot for the external runtime's live status
- Additive widget-injection spot `workflows.instance.step:deferred-agent` (`lib/deferred-agent-spot.ts`,
  declared in `extension-points.ts`) rendered in the run inspector's "Waiting for external agent" block and in
  the instance banner, context `{ runId, state, stepId, instanceId, placement }`. The enterprise ElevenLabs
  package mounts its live call status (ringing / on call / ending) there; workflows still imports and subscribes
  to nothing from the orchestrator. No engine, API or schema change.

