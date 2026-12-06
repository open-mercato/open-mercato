# Execution plan — force the index for the search token presence probe (#11482)

Issue: #11482
Branch: fix/search-presence-probe-index

## Goal

Stop the `search_tokens` presence probe from seq-scanning on large tenants (measured ~11 s per People/Companies no-match search on perf tier M), and make the `search reindex` help name `query_index reindex` for list-search tokens.

## Scope

- `packages/shared/src/lib/search/availability.ts` — `probeTokens` only.
- `packages/search/src/modules/search/cli.ts` — `reindex-help` and `help` text.
- Tests next to the changed code; a spec changelog line in `.ai/specs/2026-07-31-search-token-probe-index.md`.

## Decision (taken with the user, option B + timeout)

The probe runs through `em.getKysely()`, which is the pool outside a transaction and the caller's `Transaction` inside one (MikroORM 7.1 `SqlEntityManager.getKysely`). Kysely refuses `.transaction()` on a `Transaction`.

- Pool (no caller transaction): own short transaction, `set_config('enable_seqscan','off',true)` plus `set_config('statement_timeout', <1 s>, true)`, then the probe. Both settings end with that transaction; nothing leaks to the pooled connection (pgbouncer-safe).
- Caller transaction: read the current `enable_seqscan`, set it off with `set_config(...,true)`, probe, restore the previous value (repo precedent: `customers/lib/companyHierarchy.ts`). No `statement_timeout` here: a timeout inside a caller's transaction aborts that whole transaction, which is worse than a slow probe.
- Db without these capabilities (unit-test fakes): probe as today.
- Timeout is a constant (1 s; the index probe measures ~1 ms), no new env var. A timed-out probe resolves `false` through the existing error path (plain text filter, not cached).

## Non-goals

- Making `search reindex` rebuild every entity's tokens, the missing-`customer_entity` test, the probe redesign — all #11826.
- Savepoint-based isolation of probe errors inside a caller's transaction (option C) — only if search turns out to run inside write transactions.

## Risks

- Extra round trips (BEGIN/SET/COMMIT) only on a presence-cache miss (30 s TTL).
- Probe failure inside a caller's transaction still aborts it — unchanged from today.

## Implementation Plan

### Phase 1: Force the index in the probe

- 1.1 Wrap `probeTokens` with planner settings (own transaction on the pool, restore inside a caller transaction, plain probe for fakes).
- 1.2 Unit tests for the three paths and the restore.
- 1.3 Postgres-backed test: index-only scan on `search_tokens_presence_idx`, hit/miss/org-scoped answers, `enable_seqscan` unchanged in an outer transaction.

### Phase 2: Help text and docs

- 2.1 Correct `search reindex` help (`reindex-help`, `help`).
- 2.2 Spec changelog note.

## Progress

PR: #11830

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Force the index in the probe

- [x] 1.1 Wrap probeTokens with planner settings — 7fc8b1a853
- [x] 1.2 Unit tests for the probe paths — 7f7403c322
- [x] 1.3 Postgres-backed probe test — d961cbb2b4
- [x] Self-review fix: serialize probes sharing a caller transaction (concurrent probes could leave seq scans off) — df1412732e
- [x] Post-review fix: chain caller-transaction probes with `.then(run, run)` instead of an empty `.catch` — eea0a54dd3

### Phase 2: Help text and docs

- [x] 2.1 Correct search reindex help text — bf446f7630
- [x] 2.2 Spec changelog note — 0a069e146e
