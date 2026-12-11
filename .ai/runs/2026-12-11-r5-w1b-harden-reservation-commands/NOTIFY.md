# Notify — 2026-12-11-r5-w1b-harden-reservation-commands

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T11:58:51Z — run started
- Brief: Step W1b of the eComm Release 5 re-landing plan — savepoint replay of a raced reserve insert; service-level alreadyReleased no-op on release, command/route keep #9385's 409 (RL-12 "Both").
- External skill URLs: none

## 2026-12-11T11:58:51Z — decision
- Finding: main's requireScopedWarehouse PESSIMISTIC_WRITE lock serializes same-key reserves, so between two reserves the savepoint replay is defense in depth. PG proof pins the loser past the pre-check and commits the competing row from the lock holder. Logged in PLAN.md; no scope change.
