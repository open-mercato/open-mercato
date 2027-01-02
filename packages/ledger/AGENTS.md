# @open-mercato/ledger — Agents Guide

## Always

- Keep General Ledger and financial accounting modules (`ledger`, `ledger_invoices`, `ledger_dimensions`, `ledger_posting_rules`) inside `packages/ledger/src/modules/` — never move them back into `@open-mercato/core`.
- Preserve tenant and organization scoping, optimistic locking, fiscal period locks, and immutable posting invariants across every ledger write path.
- Keep `packages/core` free of direct imports from `@open-mercato/ledger` (except deprecated `@open-mercato/core/src/compat` re-export shims).
- Run `yarn generate` after modifying module discovery files (`entities.ts`, `acl.ts`, `api/`, `backend/`, `commands/`, `cli.ts`, `di.ts`, `privacy.ts`, `i18n/`).

## Ask First

- Ask before modifying database migrations, ledger posting lock order, or base-currency fence contracts.
- Ask before adding new production dependencies to `packages/ledger/package.json`.

## Never

- Never expose cross-tenant or cross-organization ledger accounts, journal entries, balances, or posting settings.
- Never allow modifying or deleting posted journal entries (only balanced reversal entries).
- Never create direct ORM foreign-key relations to modules outside `@open-mercato/ledger`.

## Modules

- `ledger` — General Ledger core engine: chart of accounts, default PL chart import, fiscal periods, journal entries, account balances, trial balance report, account-create `Idempotency-Key` protocol, and base-currency posting fence.
- `ledger_invoices` — Per-organization AR sales invoice GL posting settings (`ModuleConfig` storage with advisory lock & optimistic locking, account options API, settings page).
- `ledger_dimensions` — Multi-dimensional analytical tags on journal entry lines (Phase 1 enables `CostCenter`).
- `ledger_posting_rules` — Cost centres, default account rules and posting settings per organization (configuration only, no generated postings).

## Performance Seeding (`seed-perf`)

Deterministic performance datasets (`perf-v1` tiers `XS`, `S`, `M`, `L`) are seeded via `@open-mercato/shared/lib/perfSeed`:

```bash
# Preview projected row counts without touching the database
yarn mercato ledger seed-perf --tenant <tenantId> --org <orgId> --tier XS --dry-run

# Standalone run (synthetic invoice/order references)
yarn mercato ledger seed-perf --tenant <tenantId> --org <orgId> --tier XS --out-dir .mercato/perf-seed/ledger/XS

# Link to existing scoped sales_invoices / sales_orders (fails closed if missing)
yarn mercato ledger seed-perf --tenant <tenantId> --org <orgId> --tier XS --link-existing [--sales-catalog <path>]

# Post-seed search & query index refresh
yarn mercato search reindex --tenant <tenantId> --org <orgId> --force
yarn mercato query_index reindex --tenant <tenantId> --force
```

## Validation Commands

```bash
yarn workspace @open-mercato/ledger build
yarn workspace @open-mercato/ledger typecheck
yarn workspace @open-mercato/ledger test
yarn test:bdd
```
