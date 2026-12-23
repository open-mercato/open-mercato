# Checkpoint 1 — Steps 1.1–1.5

**Time:** 2026-12-12T12:36:21Z · **Runner:** local (no compose `app` container) · **Head:** 4056b99d12

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups typecheck` | ✅ pass |
| `yarn workspace @open-mercato/customer-groups test` | ✅ 32 suites / 381 tests pass (2 real-Postgres suites skipped without `OM_PG_INTEGRATION`) |
| validators.test.ts (`customer credit account schema`, 11 cases) | ✅ pass |
| creditEncryptionMapBackfill.test.ts (7 cases) | ✅ pass |
| core guards: privacy-table-coverage, optimistic-lock-editable-entities, record-locks-coverage, moved-ecommerce-modules-compat | ✅ pass (515 tests); privacy guard confirmed failing without `privacy.ts` |
| `yarn db:generate` (throwaway Postgres 16 container) | ✅ customer_groups emitted only the two credit tables; rerun: `no changes`. Unrelated pre-existing drift in forms / query_index / wms discarded |
| Generated SQL vs reference `Migration20261026144220` (credit half) | ✅ same tables, indexes, unique, FK; money columns are MoneyColumns embeds by design (RL-13); added check `customer_credit_accounts_credit_limit_currency_check` (spec §5.4); `down()` drops FK and both tables |
| Snapshot | ✅ CG1 state + the two tables only (716 added lines, no other change); compat copy byte-identical |
| `yarn money:check-new-code` | ✅ no likely new monetary fields outside Money/MoneyColumns; `.ai/money-allowlist.json` unchanged |
| `yarn generate` | ✅ `encryption.ts` and `privacy.ts` discovered; no tracked file changed |

UI: none touched; no browser checks.
