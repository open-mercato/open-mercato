# Local queue: create queue files under the queue lock (#10630)

Claim-Run: 4918AEF5-50F2-437F-A8DC-6A5F53C75B91
Engine: om-auto-create-pr (steps: 4, --loop: no)

## Goal

No `LocalQueue` instance can ever read an empty `queue.json` that another instance is still creating.

## Root cause

`runExclusively` calls `ensureDir()` before it takes `queue.lock`, and `ensureDir()` creates `queue.json`
with an exclusive (`wx`) `writeFile`. That is an open followed by a write, so the file is briefly empty.
An instance that already holds the lock reads it, fails to parse it, quarantines it and rejects its enqueue.

## Scope

- `packages/queue/src/strategies/local.ts`
  - `ensureDir()` only creates the directory.
  - `queue.json` and `state.json` are published with `writeFileAtomic`, only while `queue.lock` is held.
  - The worker's file watcher takes the lock to publish `queue.json` when it is missing.
- `packages/queue/src/__tests__/local.strategy.test.ts`: regression tests.

## Non-goals

- Lock tuning, stale-lock reclaim, retry or coalescing semantics, the `async` strategy.
- Loosening the existing concurrent-writers assertion.

## Alternative considered

Open PR #11372 (another contributor) publishes the files before the lock with a temp file plus `link`, and
falls back to the exclusive `writeFile` where hard links are unavailable. Its review found that the fallback
keeps the race. Creating under the lock has one code path on every filesystem. This branch is independent and
does not modify that PR; maintainers choose which one to merge.

## Implementation Plan

### Phase 1: Fix and tests

1.1 Add failing regression tests for creation under the lock.
1.2 Publish the queue files under `queue.lock`.

### Phase 2: Verification

2.1 Repeat the concurrency tests in a loop.
2.2 Run the validation gate.

## Risks

- `queue.lock` is not reentrant: file creation must never acquire it from code that already holds it.
- Starting a worker on a fresh or recreated queue directory now takes the lock once before watching the file.
- A holder suspended past the 15 s stale threshold between the existence check and the rename could overwrite
  the successor's file. Persisting already carries the same limit.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix and tests

- [x] 1.1 Add failing regression tests for creation under the lock — 68eaf2a626
- [x] 1.2 Publish the queue files under the queue lock — 68eaf2a626

### Phase 2: Verification

- [x] 2.1 Repeat the concurrency tests in a loop — 68eaf2a626
- [ ] 2.2 Run the validation gate
