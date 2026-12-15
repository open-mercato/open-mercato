# Execution plan — Tillio scope lock bounded by the shared advisory-lock helper (adopted from PR #11003)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-14 because PR #11003 carried no execution plan.
**PR:** #11003 · **Branch:** `cez/72415942` · **Base:** `main`
**Author:** open-mercato-maintenance[bot] — this plan interprets its intent plus the maintainer's rework request; correct it by editing this file or commenting on the PR.

## 🎯 Goal
Fix #8129 (concurrent Tillio operator/pull locks exhausting the shared connection pool) by building `createTillioLock` on `withAdvisoryXactLock` from `@open-mercato/shared/lib/db/advisoryLock` instead of a Tillio-local semaphore.

## Scope
- `packages/tillio/src/modules/tillio/lib/locking.ts`
- `packages/tillio/src/modules/tillio/__tests__/locking.test.ts`, `__tests__/pull-route.test.ts`
- `packages/tillio/src/modules/tillio/__integration__/TC-PHONE-006-advisory-lock.spec.ts`

## Non-goals
- Moving the lock bodies onto the lock transaction (`txEm`): the services resolve their own EntityManager; the holder cap reserves a connection for them instead.
- Pools of one connection: a body on a separate connection cannot run there, on `main` or with this change.
- Mapping a lock deadline to a new HTTP status: both routes keep their existing 500 failure path.
- The v0.10 backport adaptation (separate backport PR).

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| The defect and the suggested fix (shared helper with `maxConcurrentHolders`) | issue #8129 body | high |
| The rework replaces the hand-rolled semaphore, keeps the public lock API and the tests | maintainer request in the task that resumed this PR | high |
| Lock bodies do DB work only; remote Tillio calls happen outside | `lib/operators.ts` attach flow, `api/pull/route.ts` | high |
| Red `test` / `core-timezone` checks were the shared Forms baseline, fixed by #10995 | baseline-proof comment on this PR | high |

## Assumptions
- Holder cap = `max(1, floor(pool.max / 2))` per process, shared by operator and pull keys (one `tillio` namespace), so every admitted holder leaves a connection for its body.
- The helper's default 15 s wait deadline is long enough: lock bodies are short DB writes.
- The shared helper owns `hashtextextended(key, 0)` admission; the same transaction also tries the legacy `hashtext` key before entering the critical section, preserving exclusion with old replicas.

## Risks
- Both lock hashes remain held through the critical section during rolling deployments. A busy legacy key ends the empty transaction and releases the holder slot before a bounded retry; the total acquisition budget remains 15 seconds.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Pool-capacity admission with a Tillio-local semaphore and tests — 4597b715858
- [x] 1.2 Merge current main to clear the stale Forms baseline failure — bdfdfeaf255

### Phase 2: Rework onto the shared helper

- [x] 2.1 Build createTillioLock on withAdvisoryXactLock with a pool-sized holder cap — 6ec7485ae0c
- [x] 2.2 Adapt unit and integration tests to the shared helper — 6ec7485ae0c
- [x] 2.3 Validate, review and update the PR — 6ec7485ae0c

### Phase 3: Preserve rolling-deploy exclusion

- [x] 3.1 Bridge legacy hash locks within Tillio without changing shared helper contracts.
- [x] 3.2 Verify legacy-holder exclusion, reverse exclusion, bounded retries and existing pool-budget regressions.
- [x] 3.3 Complete the source repair and local validation; the merge-buddy status tracks publication and hosted CI on the resulting head.
