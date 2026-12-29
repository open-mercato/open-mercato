# Checkpoint 1 — Steps 1.1 to 4.1

**Date:** 2026-12-16 (UTC) · **Runner:** local mode (no compose `app` container running) · Node 24.16.0
**Worktree:** `.ai/tmp/om-auto-create-pr-loop/r5-pr2-delivery-promotions-20261216-134302`, branch `feat/r5-pr2-delivery-promotions`

Fires before the final gate (all five Steps done).

## Targeted validation

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/promotions test lib/__tests__/{effect-resolvers,rule-evaluators,evaluation-engine,promotions-service,promotion-usage-service}` | 160/161 pass; the one failure is `evaluation-engine-performance` (P95 budget), see below |
| `yarn workspace @open-mercato/promotions test data/__tests__/validators components/__tests__` | 12 suites, 132 tests pass |
| `yarn workspace @open-mercato/promotions typecheck` | pass |
| `yarn workspace @open-mercato/core test src/__tests__/moved-ecommerce-modules-compat` | 381 pass (locale copies identical) |
| `yarn workspace @open-mercato/cart test` | 650 pass, 52 skipped |

## Pre-existing: `evaluation-engine-performance`

The P95 benchmark (200 promotions × 50 lines, budget 150 ms) measured 189 ms and 322 ms on this branch with load average ~30 on the shared host. With the five engine files checked out from `origin/main` it measured 187 ms: the same failure without this change. Host contention, not a regression; CI is the authoritative run.

## UI verification

Skipped: no runnable dev environment in this worktree (no `apps/mercato/.env`, no compose `app` container, and the shared dev DB must not be migrated). The UI change is covered by `BenefitCard`/`RuleCard`/`benefitEcho`/`ruleFieldSpecs` unit tests and by `TC-PROM-094`, whose first run is CI.
