# Final gate — r5-cg8-approval-notifications

**Timestamp:** 2026-12-18T21:41:07Z
**Head:** f37846384e (+ this run-folder commit)
**Runner:** local mode (no compose app container), Node 24.16.0; turbo tasks run with `--force` (shared cache)
**Worktree / branch verified:** pwd = worktree, branch = feat/r5-cg8-approval-notifications

## validation.commands

| Command | Result |
|---------|--------|
| `yarn build:packages --force` | pass |
| `yarn generate --force` | pass |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline matches) |
| `yarn i18n:check-usage` | pass (advisory unused-key count only) |
| `yarn typecheck --force` | pass |
| `yarn test --force --continue` | fail, pre-existing only (see below) |
| `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384 yarn build:app --force` | pass |

`yarn test` failures, all on the known pre-existing list for this machine:
- cli `src/__tests__/mercato.test.ts` (2, Polish-locale / init output).
- cli `module-facts.bc-guard.test.ts`: the CPU-time cap under full-suite load (138 s / 168 s vs 90 s). Re-run alone: 418/418 pass, the JSON/context budget is not exceeded, so no cap was raised.
- core `staff/.../TimeEntryDialog.test.tsx` and `warranty_claims/__tests__/quantity.test.ts` (Polish locale).
- promotions `evaluation-engine-performance.test.ts` (P95 under load).
- create-mercato-app: bwrap-sandboxed harness tests (86 fail / 1324 pass; the source-link-inventory "FAIL" lines are fixture self-tests whose wrapper tests pass).
- customer-groups: 0 failures.

## Card gate

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/customer-groups test` | pass |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `yarn workspace @open-mercato/customer-groups test:pg-integration` | pass (10 suites, 77 tests, incl. the new approvalEmails.integration suite: 7) |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat notification-channel-eligibility privacy-table-coverage module-decoupling` | pass (508 + privacy-table-coverage 1) |
| `node --test apps/docs/__tests__/notification-registry.test.mjs` | pass (7/7; count 98) |
| `yarn check:module-coupling --fail` | pass (after adding `customers` to optionalRequires) |
| `yarn money:check-new-code` | pass |
| `yarn template:sync` | pass |
| `yarn lint:ds` | pass (0 errors; no finding in customer_groups or emails/ApprovalEmail.tsx) |
| `yarn agents:check-budget` | pass |
| `yarn db:generate` | output reduced to the ledger table; no db:migrate |

## Integration (Playwright)

No app was running locally (port 3000 closed) and the run must not migrate or reset the shared database. TC-CGRP-038 and the TC-CGRP-034 re-run therefore take CI as their first run (R7). The requested channels are covered by the PostgreSQL suite until CA7.

## UI / e-mail evidence

Rendered e-mails (requested, approved, rejected, expired) in English and German are in `final-gate-artifacts/`. The in-app bell screenshot was skipped: no dev runtime here, and no HTTP path can request an approval until CA7.
