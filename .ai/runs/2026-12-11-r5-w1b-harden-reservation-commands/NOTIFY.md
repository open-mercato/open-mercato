# Notify — 2026-12-11-r5-w1b-harden-reservation-commands

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T11:58:51Z — run started
- Brief: Step W1b of the eComm Release 5 re-landing plan — savepoint replay of a raced reserve insert; service-level alreadyReleased no-op on release, command/route keep #9385's 409 (RL-12 "Both").
- External skill URLs: none

## 2026-12-11T11:58:51Z — decision
- Finding: main's requireScopedWarehouse PESSIMISTIC_WRITE lock serializes same-key reserves, so between two reserves the savepoint replay is defense in depth. PG proof pins the loser past the pre-check and commits the competing row from the lock holder. Logged in PLAN.md; no scope change.

## 2026-12-11T12:25:00Z — decision
- PG proof of the savepoint replay: an inserting winner deadlocks with the loser (FK `FOR KEY SHARE` on the warehouse vs the reserve's warehouse `FOR UPDATE`), so the winner rewrites an existing active row to the same key. Negative check: the test fails on main's service ("current transaction is aborted") and passes with Step 1.1.
