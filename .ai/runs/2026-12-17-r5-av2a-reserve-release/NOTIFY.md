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
