# Final gate: Steps 1.1–4.1

**When:** 2026-12-15
**Head:** 16e62b74177 (gate) → 42f62d1da16 (after review autofix)
**Runner:** local (no compose app container); full test and typecheck runs went through `cez heavy`

## Validation commands (`.ai/agentic.config.json`)

| Command | Result |
|---------|--------|
| `yarn build:packages` | pass |
| `yarn generate` | pass |
| `yarn build:packages` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck` | pass |
| `yarn test` | First run: 1 failure, `data_exit/__tests__/secrets-and-scope-guard.test.ts`. The new `agent_eval_suite_runs.manifest_hash` column matched the secret-like column pattern. Fixed in `16e62b74177` by allowlisting it as a content fingerprint, and the test file now passes (8/8). The rest of the enterprise run passed (7535 tests); every other package passed. |
| `yarn build:app` | First run: Next type-check out of memory at the 8 GB default heap. With CI's `OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288` it passes. This is environmental, not a code change. |

Also run: `jest src/modules/agent_orchestrator`: 4539 passed, 5 skipped.

## Integration (`om-integration-tests`, ephemeral env, CI env block plus all six enterprise flags)

- The full suite was started first (`yarn test:integration:ephemeral`, 5652 tests on 1 local worker). It was stopped at test ~768 because a complete run would take about 4 hours and exceed the session's background limit. Under the cezar lean setting it was replaced by the related specs; CI runs the full sharded suite on the PR.
  - The partial run showed 3 failures in modules this PR does not touch (`TC-AI-ATTACHMENT-OWNER-008`, `TC-AI-PENDING-CLAIM-002`, `TC-ATT-033`). See the re-run below.
- Related specs, run with the filter `(agent_orchestrator|data_exit)/__integration__/`: **185 passed, 34 skipped, 0 failed** (219 tests, 11.8 min).
  - These include every TC-AGENT-EVAL-* spec: SET-001/002/003, REGRESSION-001/002, REPORT-001/002, MOCK-001/002/003 and REPLAY-001.
  - They also include TC-AGENT-ACC-011, TC-AGENT-INT-006 and TC-DATAEXIT-001…011.
- Re-run of the 3 partial-run failures on this branch: `TC-AI-ATTACHMENT-OWNER-008` passed; `TC-AI-PENDING-CLAIM-002` was flaky (failed in 47 ms, passed on retry); `TC-ATT-033` had 1 test pass and 1 skip. The test that failed at 0 ms in the partial run is the one cezar's browser cleanup interrupted. None of them is in a module this PR changes, and none failed for a reason the PR causes.

## Design-system pass

No UI markup changed. `components/evalRunTypes.ts` only maps API data (`eval_set.source`), so no DS-guardian pass was needed.

## After `om-auto-review-pr --autofix` (fix commits `59861781c96` and `42f62d1da16`)

The independent review found two problems the gate had missed:
- `packages/core` `privacy-table-coverage.test.ts` was failing, but Turbo had replayed a cached core test result.
- The RLS table inventory was stale.

Both are fixed, together with the review's other findings: the `agent_version` backfill, snapshot erasure via the plain `case_ids` column, cache eviction, the committed QA artifact and the spec changelog. The independent re-review approved the result.

| Check | Result |
|-------|--------|
| `jest src/modules/agent_orchestrator src/modules/data_exit src/lib/rls` (enterprise) | 4921 passed, 12 skipped |
| `jest src/__tests__/privacy-table-coverage.test.ts` (core) | pass |
| `tsc --noEmit` (enterprise) | 0 errors |
| `turbo run test --force` for core, shared and cli (no cache) | shared and cli pass. Core has 3 failures, all locale-dependent (`warranty_claims` `formatQuantity` gets `0,125` for `0.125`, plus `TimeEntryDialog` money formatting), in modules this PR does not touch; everything else in core passes (39133 tests). |
| `yarn db:generate` (agents enabled) | `agent_orchestrator: no changes`, so entity and snapshot are in sync. Unrelated generator output was discarded. |
| Migration SQL on a throwaway `postgres:16` | The `agent_version` backfill picks the newest same-tenant version. A MikroORM `text[]` insert plus `$overlap` with `fields` returns only the matching snapshot and does not load `manifest`. |
| Integration `(agent_orchestrator\|data_exit)/__integration__/` on an isolated port | **185 passed, 34 skipped, 0 failed**. An earlier attempt hit another task's app on port 5001 (a port race) and was discarded. |
