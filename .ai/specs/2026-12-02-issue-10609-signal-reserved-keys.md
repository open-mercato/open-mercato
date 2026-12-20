# Issue 10609: signals cannot write engine-owned run state

Status: implemented; emergency compatibility exception awaiting named maintainer approval on the PR.

## Problem and scope

`sendSignal` spreads a signal payload flat into `instance.context`. The HTTP signal routes passed caller payloads straight through, without the reserved-key check the context PATCH route enforces, and accepted the engine-internal signal names. A caller holding only `workflows.instances.signal` or `workflows.signals.send` could send `agent_orchestrator.proposal.ready` with a `disposition` (or write `__agentOutcome` directly) to drive agent outcome routing without a reviewer, or send `workflows.sub_workflow.completed` to resume a parent before its child finished.

Sibling of #9142 (user-task completion, PR #10763), which refuses reserved and undeclared keys. Out of scope: namespacing signal payloads per signal (would change the documented root-level merge for every signal author), the `advance` endpoint (#9147).

## Implementation

- `lib/signal-input-guard.ts` (pure): `ENGINE_INTERNAL_SIGNAL_NAMES` and `findExternalSignalViolation`. Reserved payload keys follow the same name rule as task completion (`isReservedTaskFieldName`: every `__`-prefixed key and `_pendingAsyncActivities`), which covers every `RESERVED_WORKFLOW_CONTEXT_KEYS` entry.
- `RESERVED_WORKFLOW_CONTEXT_KEYS` gains `__agentOutcome` and `__guardrailBlock`, so the context PATCH and advance routes refuse them too.
- `SendSignalOptions.origin?: 'engine' | 'external'` (additive, default `engine`). With `external`, `sendSignal` refuses before any write: an internal name (`RESERVED_SIGNAL_NAME`), a reserved payload key (`RESERVED_SIGNAL_PAYLOAD_KEY`), engine-owned `agentOutcome`/`agentProposalId` options, and a run parked on an INVOKE_AGENT or SUB_WORKFLOW step under any signal name (`RESERVED_SIGNAL_TARGET`). The correlation fan-out validates the input once up front and reports `RESERVED_SIGNAL_TARGET` per instance as an expected refusal.
- Both HTTP routes check the input before delivery, pass `origin: 'external'`, and answer 400 `{ error, code, reservedKeys? }` with a translated message (`workflows.signals.errors.reserved*`, `lib/signal-refusal.ts`).
- Engine senders (activity worker, sub-workflow resume, agent_orchestrator dispose → `resumeWorkflowForProposal`) stay trusted and unchanged.

## Regression coverage

- Unit: `lib/__tests__/signal-input-guard.test.ts` (pins every reserved context key and the internal names); `lib/__tests__/signals.test.ts` → "External signal origin (#10609)" (no claim, no write, no event on each refusal; ordinary external signals still merge; the engine sender still records `__agentOutcome`; fan-out refusals); `api/__tests__/instanceSignal.route.test.ts` and `api/__tests__/signals.route.test.ts` (400 bodies, `origin: 'external'` passthrough).
- Integration: `TC-WF-10609-signal-reserved-keys` (both routes, run snapshot unchanged after each refusal, ordinary signal still completes the run, custom-named agent wait refused). TC-WF-051 and TC-WF-052 used the forged HTTP disposition as their fixture; they now assert the refusal, and the per-disposition dispatch stays unit-covered (`agent-outcome-paths.test.ts`, `guardrail-routing.test.ts`).

## Migration & Backward Compatibility

Narrows STABLE behaviour on `POST /api/workflows/instances/:id/signal` and `POST /api/workflows/signals`. URLs, request shapes, ACL features, events and schema are unchanged; the 400 body adds `code` and `reservedKeys`. `sendSignal` gains an optional option only. A deprecation bridge would keep the forgery open, so this ships under the emergency security exception; a named maintainer approval must be recorded on the PR. Steps in `UPGRADE_NOTES.md#signal-payloads-10609`; ledger entry in `BACKWARD_COMPATIBILITY.md`.

## Changelog

- 2026-12-02: implemented (refuse rather than namespace, mirroring #9142).
