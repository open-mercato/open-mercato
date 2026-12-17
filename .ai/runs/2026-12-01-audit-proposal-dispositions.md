# Execution plan — audit proposal dispositions and corrections

Source: PR #9648 coverage audit, feature row 13 ("Every data change records user, agent and version"), open note "Rejecting or correcting a proposal creates no audit entry" (follow-up to B-4 / B-12).

## Goal

Every verdict on an agent proposal (approve, edit, reject, auto-approve) and every recorded correction writes an `action_logs` entry carrying the actor and the proposal/run/agent correlation, with a before/after snapshot so an edit records what changed.

## Root cause

`agent_orchestrator.proposals.dispose` (`commands/dispose.ts`) and `agent_orchestrator.corrections.create` (`commands/corrections.ts`) define no `buildLog`, so the command bus persists no action log (`packages/shared/src/lib/commands/command-bus.ts` `buildLog` returns null without the hook; `persistLog` skips null metadata).

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/commands/dispose.ts` — capture snapshots from the org-scoped proposal immediately around the write and pass them to `buildLog` (non-replayable, `agent_orchestrator.proposal`, correlation `proposalId`/`agentRunId`/`agentId`/`workflowInstanceId`; skipped when the proposal was not pending, i.e. the idempotent re-dispose no-op). Payload is included in the snapshot only for `edited` verdicts.
- `packages/enterprise/src/modules/agent_orchestrator/commands/corrections.ts` — `buildLog` for `corrections.create` (non-replayable, `agent_orchestrator.correction`, actor = corrector, related eval case).
- Unit tests for both.

## Non-goals

- No undo for verdicts (terminal by design).
- No schema, API contract, event or UI change.
- No agent-version stamping on these entries: version stays resolved at read time through `agentRunId`, as B-4 does for disposition-driven writes.

## Implementation Plan

### Phase 1: Audit log for dispositions and corrections

- 1.1 Add prepare/captureAfter/buildLog to the dispose command
- 1.2 Add buildLog to the corrections.create command
- 1.3 Unit tests for the new audit metadata

### Phase 2: Validation

- 2.1 Run the validation gate

## Risks

- Disposition rows now appear on `/runs/:id/actions` (they name the run via `agentRunId`); B-12 verification is unchanged because the entry names the run directly.
- Snapshot payloads are sensitive; `action_logs.snapshot_*`/`changes_json`/`context_json` are encrypted at rest (`audit_logs/encryption.ts`).

## Progress

PR: #11380

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Audit log for dispositions and corrections

- [x] 1.1 Add prepare/captureAfter/buildLog to the dispose command — e130ff4b7d
- [x] 1.2 Add buildLog to the corrections.create command — a5e72cc340
- [x] 1.3 Unit tests for the new audit metadata — 3798d115a9
- [x] 1.4 Integration check that a reject is listed on the run actions — 5edabb9006

### Phase 2: Validation

- [x] 2.1 Run the validation gate
