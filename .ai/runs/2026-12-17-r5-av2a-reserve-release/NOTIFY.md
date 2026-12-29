# Notify — 2026-12-17-r5-av2a-reserve-release

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T12:55:00Z — run started
- Brief: Step AV2a of the eComm Release 5 re-landing plan — availability.reserve / .release on the wms reservation gate, with the real-Postgres suites.
- External skill URLs: none
- Owner answers (2026-12-17): RL-30 = A (isLotEligible refuses deletedAt, §4.2 line; cache invalidation stays out); RL-31 = one PR (split only past ~1,600 code lines); RL-12 as encoded. Tracking issue #12949.
- #12901 (catalog-variant lock in reserveInTransaction) is open at run start; watched.

## 2026-12-17T13:40:00Z — checkpoint 1 (Steps 1.1–1.5)
- Targeted tests and core typecheck pass; see checkpoint-1-checks.md. UI pass skipped: no UI in this run.
- Decision: `emitSideEffects` flushes the data engine's queued CRUD side effects itself, because under a caller transaction it runs after the command bus has already flushed.
- Decision: the gate's balance read for `released` events falls back to the context scope only when no matching reservation entity is passed; availability's release passes the entities.

## 2026-12-17T14:10:00Z — delegation
- Steps 2.3 and 2.4 (real-Postgres suites) ran in executor subagents one at a time; both committed and pushed (3713999431, 15603ffd40). No production code changed by them.

## 2026-12-17T17:30:00Z — final gate
- Full validation gate ran; see final-gate-checks.md. One real failure (core compat locale copies) fixed in Step 2.6-gate-fix. Remaining failures are pre-existing (Polish locale, module-facts CPU cap, promotions P95, create-app live harness).
- Playwright integration suite and DS pass skipped: no UI and no route in this PR.
- Decision: the module-facts CPU cap is not raised; the failure is load-dependent and pre-existing.

## 2026-12-17T18:20:00Z — run complete
- `om-auto-review-pr 12975 --autofix` (subagent): 2 majors fixed (pool budget for exact lines first, 7ba0973a92; hold's wms rows stored in variant/warehouse order for release, 8ce634c3ed), 1 minor deferred for an owner decision (same-session hold reusing another hold's wms row). Re-review clean.
- PR flipped to ready: https://github.com/open-mercato/open-mercato/pull/12975

## 2026-12-17T20:00:00Z — owner decision RL-36 applied (om-auto-continue-pr)
- RL-36 (own wms key per hold): `reserveLinesForCheckout` takes the hold id, the row key ends with `|hold:<id>`; Step 2.9-owner-fix, 2c261f1c6f. Real-Postgres case added to `reservationCommands.concurrency.integration.test.ts`; spec §4.4 and §18 updated.
- Gates (local mode, Node 24, turbo `--force`, sequential): availability unit 175 pass; core `src/modules/wms/` unit 1080 pass; availability `test:pg-integration` 6 suites / 35 tests pass; core wms + wms_sales `*.integration` on testcontainers 6 suites / 34 tests pass; `moved-ecommerce-modules-compat` 479 pass; typecheck, lint, `check:module-coupling --fail` pass. build:app not rerun (no export change).
