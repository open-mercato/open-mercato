# Execution plan — agent_orchestrator: close write races

Source doc: `.ai/cezar/artifacts/e255eedf-f6d5-4012-af3f-ce282e57c8b2/ao-post-cleanup-audit.md` (local audit, findings C1, C2, C6, C7)

## Goal

Make four check-then-write paths in `agent_orchestrator` atomic so concurrent requests and workers cannot double-apply or overwrite a state.

## Decisions (already made by the user)

- Proposal verdicts: first verdict wins; a different concurrent verdict gets 409 `proposal already disposed`; the same verdict stays idempotent.
- A terminal process (completed / failed / cancelled) never returns to a non-terminal status.
- Eval runs: cancel wins over complete — a cancelled suite run is never flipped to `completed`, and no completed event is emitted then.

## Scope

- `commands/dispose.ts` (C1): conditional `UPDATE … WHERE disposition = 'pending'` claim inside the verdict transaction; loser → 409 or idempotent result; event only for the winner.
- `lib/processes/processProjection.ts` (C2): recompute runs in a transaction that reads the execution row `FOR UPDATE` before deriving the terminal latch.
- `subscribers/process-event-trigger.ts` (C6): debounce + `maxConcurrentInstances` check and start serialized per definition with `withAdvisoryXactLock`; the cap excludes soft-deleted executions and is tenant-scoped.
- `commands/evalRuns.ts`, `lib/eval/evalReplayService.ts` (C7): guarded `complete`/`cancel` transitions; atomic `pending → running` case-run claim; guarded `queued → running` suite write.

## Non-goals

Indexes/migrations, settings routes, encryption/KPI, docs (sibling PRs B, C, D). `workers/eval-suite-runner.ts` `failed` write is left as is.

## Risks

- The trigger lock holds one pooled connection while the start command takes another; bounded by `maxConcurrentHolders: 4` and only taken for triggers with debounce or a cap.
- Recompute now runs in a transaction; nested callers get a savepoint.

## Progress

PR: #12803

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix the races

- [x] 1.1 C1 dispose conditional claim + concurrent-verdict test — f765cde0d73
- [x] 1.2 C2 projection row lock + terminal race test — 27ee11a96d9
- [x] 1.3 C6 trigger admission lock + soft-delete exclusion + tests — 6903311165a
- [x] 1.4 C7 eval complete/cancel guards + case-run claim + tests — 3a755dc1a15

### Phase 2: Ship

- [x] 2.1 Upgrade note, validation, PR — 9055e0e48f6
