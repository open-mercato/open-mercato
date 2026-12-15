# Final gate — r5-sa2b-payment-operation-key

**When:** 2026-12-14T19:10:41Z · **Head:** `97497ab31e` (all Tasks rows done) · local run, no compose app container

## validation.commands
| Command | Result |
|---|---|
| `yarn build:packages` | ✅ |
| `yarn generate` | ✅ |
| `yarn build:packages` | ✅ |
| `yarn i18n:check-sync` | ✅ |
| `yarn i18n:check-values --baseline` | ✅ baseline matches |
| `yarn i18n:check-usage` | ✅ (advisory unused count unchanged by this PR) |
| `yarn typecheck` | ✅ 114/114 (core re-checked, cache miss) |
| `yarn test` → package-scoped `yarn workspace @open-mercato/core test` (coordinator: keep test runs package-scoped; the change is core-only) | ⚠️ 38670 passed, 3 failed in 2 suites outside this diff: `staff/.../TimeEntryDialog.test.tsx` and `warranty_claims/__tests__/quantity.test.ts` expect `.` decimals and get `,` from the host `pl_PL` locale (environmental; same failures reported by the SA2a and CG2b runs) |
| `yarn build:app` | ✅ |

## Card gate extras
| Command | Result |
|---|---|
| `yarn workspace @open-mercato/core test:pg-integration` | ✅ 100 suites / 689 tests passed, 15 env-gated suites skipped; selects both new suites (`payments.create.operation-key.integration.test.ts` 8 tests, `Migration20261214180000_sales_payment_operation_key.integration.test.ts`) with no package.json or ci.yml change |
| `yarn money:check-new-code --strict` | ✅ |
| `yarn check:module-coupling --fail` | ✅ 0 new blocking pairs |
| cli `module-facts.bc-guard` | ✅ 410 passed (no cap change) |
| `yarn db:generate` (throwaway Postgres container) | ✅ checkpoint 1: same SQL as the migration; snapshot reports `sales: no changes` |
| Playwright `yarn mercato test:integration TC-SALES-R5-SA2b` (fresh ephemeral env built from `d65c5fa8ad` + the 2.2 spec) | ✅ 3/3 |

## Integration suite and style pass
- Full Playwright suite: not run locally (shared machine, three runners building); CI's ephemeral-integration job is its first full run. The new TC ran on a fresh ephemeral environment before the review fix; the fix touches only server code covered by the unit and real-PG suites.
- Design-system pass (`om-ds-guardian`): skipped — no UI file changed.

## Review
- Independent review (subagent, `om-code-review` checklist): 1 blocker (order-graph restore re-created keyed payments through a stale identity-map entity → 500 on undo of an order edit), 2 minors, 2 nits. All fixed in `97497ab31e`; the blocker's new real-PG case fails without the fix.
- Re-review of `97497ab31e`: no blocker, major or minor. One optional nit declined (see PR summary).
