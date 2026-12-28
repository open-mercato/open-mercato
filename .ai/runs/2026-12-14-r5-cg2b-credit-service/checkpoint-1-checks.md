# Checkpoint 1 — r5-cg2b-credit-service

**Time:** 2026-12-14T15:39:33Z · **Runner:** local (no compose `app` container) · **Steps:** 1.1–1.5 (`64ecc84251`..`90f86aa19e`)

Touched area: `packages/customer-groups/src/modules/customer_groups/` (`lib/creditIdentity.ts`, `services/customerCreditService.ts`, `events.ts`, `di.ts` and their tests).

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test` | ✅ 36 suites passed, 4 skipped (real-Postgres suites gated on `OM_PG_INTEGRATION`); 481 tests passed. The logged `cache unavailable` error comes from the existing terms route test |
| `yarn workspace @open-mercato/customer-groups typecheck` (`tsc --noEmit`) | ✅ no errors (includes the `@ts-expect-error` on the `sourceType` narrowing) |
| `yarn build:packages` + `yarn generate` | ✅ exit 0; `events.generated.ts` imports the `customer_groups` events config, which now declares the five `customer_groups.credit.*` ids; no tracked file changed |
| `yarn money:check-new-code` | ✅ "No likely new monetary fields outside Money/MoneyColumns"; `.ai/money-allowlist.json` unchanged |
| UI verification | ⏭️ skipped: no UI, page or route in this step |

Unit coverage added in this window: identity read (company first, live ids only, organization filter, `em.execute`), the Money boundary (rescale half-up, sign rule, zero after rescale), reason order, replay check, released key, `sourceType` narrowing, one event per new entry and none on a replay or lost race, queue-and-drain on a joined transaction, `reservation_not_found`, `settle_exceeds_reservation`, unknown-key link, the savepoint unique-race paths, the duck-typed error guard, and the scoped DI keys (override, factory binding, no method on `customerGroupsService`).

The real-Postgres proof is Step 2.1.
