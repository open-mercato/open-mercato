# Notify — 2026-12-14-r5-w2-sellable-builder-alignment

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T17:20:12Z — run started
- Brief: Step W2 of the eComm Release 5 re-landing plan — one sellable computation on the wms read path (§4.2, A2): strict per-variant safety stock, product pool once at rollup, quarantined/held/expired lots and staging/dock stock excluded; optional AvailabilityQuery.warehouseIds applied by the read provider.
- External skill URLs: none

## 2026-12-14T17:20:12Z — decision
- Overlapping PRs #11041, #11487, #12412 all open at start. Owner decision RL-19 (plan §7.3, 2026-12-14): build on main, do not hold W2. Joins use the tenant/org-scoped predicate shapes of #11487 and #11041 so either rebase is trivial. Card-vs-spec differences 1–9 logged in PLAN.md.

## 2026-12-14T17:20:12Z — decision
- Product rollup proof on real Postgres: the suite creates catalog_product_variants with the minimal DDL that loadOperationalDashboard.integration.test.ts (same folder) uses, instead of registering catalog entities in a wms test, so computeAvailability runs end-to-end for product-level items.

## 2026-12-14T17:23:04Z — PR opened and claimed
- Draft PR #12585; atomic lock refs/om-locks/pr-12585 (aedcd1a838), claim comment 7707717900, assignee + in-progress verified.

## 2026-12-14T17:33:08Z — checkpoint 1
- Steps 1.1–1.4 verified: build:packages, generate (no tracked diff), core/shared tsc, ESLint on changed files, wms lib unit 239/239, shared availability 25/25, wms PG suites 22/22 (new suite 6/6, selected by test:pg-integration). Negative mutation check: 4/6 PG cases fail without the W2 predicates.

## 2026-12-14T17:45:00Z — subagent delegation
- One read-only reviewer subagent ran an independent review of the diff (origin/main...HEAD) while the final gate ran; no edits. Its findings feed the om-auto-review-pr pass.

## 2026-12-14T18:42:33Z — final gate
- validation.commands: build/generate/i18n/typecheck/lint/build:app pass. yarn test run package-scoped (shared, availability, core): only the 2 locale-dependent core suites fail under pl_PL and pass under en_US. wms PG 22/22. Playwright TC-WMS-AVAIL-001 / TC-AVAIL-002 / TC-AVAIL-005 left to CI (shared machine). The run continued after a coordinator pause/resume; no process was killed and nothing was lost.
