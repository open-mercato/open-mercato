# Stabilize main CI — 2026-12-01

## Goal
Restore the full CI suite from main with root-cause fixes on `stabilize/main-2026-12-01`, delivered as a draft PR into main; add `automerge` only after green CI and independent review.

## Scope
Diagnose failing main run 46522778429, repair the demonstrated regressions and their coverage, and verify all 15 integration shards plus CI checks. Existing `ci-full` and stabilization-branch support already force the full suite, so preserve it.

## Non-goals
No merges into main, no history rewrites, no unrelated refactors, no QA/review waivers, no dependency additions or database migrations.

## Implementation Plan
### Phase 1: Diagnosis and fixes
1.1 Independently diagnose failed integration shards (read-only child).
1.2 Implement minimal root-cause corrections and regression coverage.
### Phase 2: Verification and review
2.1 Run configured local validation in order and the full PR CI suite; fix failures until green.
2.2 Dispatch one final independent review and resolve actionable findings.
### Phase 3: Delivery
3.1 Publish evidence, normalize labels, mark ready, and apply automerge after green CI.

## Risks
Main advanced during diagnosis; merged main f0ecd16b93 after confirming #11320 human approval, preserving its equivalent fixes in all five conflicted specs. The remaining delta corrects an independently evidenced follow-up readback: the interactions list ignores `id`, so query supported `dealId` and find the created record by ID. Never weaken assertions or guards to obtain green CI. Local environment limits and CI failures will be recorded explicitly. Runner: local. The long cockpit TMPDIR exceeds the Unix socket path limit used by tsx; the gate uses a short task-owned TMPDIR under /tmp. No repository change is needed for this local limitation.

## Evidence

- Resumed after cockpit reset the checkout to its original `cez/` branch; restored the existing stabilization branch and verified the unchanged atomic claim. The earlier full local gate passed its first seven commands; app build was interrupted by task settlement and must be rerun.
- Full PR run 46647737222: 13 integration shards passed, including both staff CSP widths. Checkout fixture had already captured through the default mock, so a replayed capture emitted no transition; updated main carries the correct pending mock provider. Warranty TC-WC-041 traced a committed order POST whose response timed out, followed by the shared helper replaying it and receiving UNIQUE_VIOLATION. Disable blind create retries and recover the exact owned customer/order-number ID through a scoped read; keep every paging assertion and include recovered IDs in existing cleanup.
- Synced current main 8a7a0cf238, retaining its checkout and total-budget corrections. Independent reviewer 6cb5a090 is now running after supported same-task recovery; send the final pushed head for its verdict.

- Local full unit gate: 54 tasks passed, create-app failed four measured total-context budgets after required BACKWARD_COMPATIBILITY.md growth. Exact footprints: OMH-007/064 142841 bytes, OMH-057 135396, OMH-243 388485. Recalibrate only those total ceilings to the next 4 KiB; initial budgets, read policy, canonical content, and <=4 KiB headroom checks stay unchanged. Existing focused tests provide fail-before evidence; after correction9/9 focused tests and1320 full create-app tests pass (4 existing skips) — 7b6efde0cd.

- Updated-main PR run 46636279617 passed 13 shards; checkout TC-CHKT-048 failed from unbootstrapped DI and MikroORM result mismatch (also blocks typecheck). Reused shared `withClient` DB fixture helper with scoped PostgreSQL queries and affected-row assertions. Staff TC-STAFF-8590 at both widths stalled at its first source-mode click because Description is not a named group; scope through the actual CrudForm field wrapper, preserving all CSP assertions.
- Final review task 97e6ec43 was cancelled before execution with no verdict; restarting this same task is required, without creating an additional task.

- Main run 46522778429: nine failures in shards 6, 7, 15. Child 19f4fa29 confirmed all roots with retry traces.
- PR #11350 run 46507844323 passes eight original timeline/lock cases; follow-up trace proves unrelated earlier row read due to unsupported `id` filter while the requested interaction had correct deal linkage.
- Local gate initially passed first six commands; unit tests failed solely because Info-ZIP was absent. Added task-local `/tmp/stabilize-11366-tools/extracted/usr/bin` to PATH for verification, without repository or OS dependency changes.

## Progress
PR: #11366

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Diagnosis and fixes

- [x] 1.1 Independently diagnose failed integration shards — read-only child 19f4fa29
- [x] 1.2 Implement minimal root-cause corrections and regression coverage — df3ec233d4

### Phase 2: Verification and review

- [ ] 2.1 Run configured local validation in order and the full PR CI suite
- [ ] 2.2 Dispatch one final independent review and resolve actionable findings

### Phase 3: Delivery

- [ ] 3.1 Publish evidence, normalize labels, mark ready, and apply automerge
