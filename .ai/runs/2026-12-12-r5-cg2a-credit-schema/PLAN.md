# Execution plan — r5-cg2a-credit-schema

- **Date:** 2026-12-12
- **Branch:** `feat/r5-cg2a-credit-schema`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` (Phase 3, step CG2a; §5.4, §5.5, §8.4, §13, §14, §16; amended by RL-13 in #12306)
- **Plan step:** CG2a of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository)
- **Reference:** closed PR #8268 at `bdb747c36a` (Step 1.5 `f619ac8d4d`, Step 1.7 `7151700d9e`, fixes `c497a7497c`, `7f1cb4119f`)
- **Claim run id:** recorded in NOTIFY.md

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Credit account and ledger entities with MoneyColumns, schema migration and snapshot | inline | done | 31e131faab |
| 1 | 1.2 | Encryption maps and their two backfill migrations | inline | done | 92ef28ef4a |
| 1 | 1.3 | Privacy declaration exempting the two credit tables | inline | done | af6a1667cf |
| 1 | 1.4 | Entity-shape credit validators with Money input | inline | done | 3cef055cba |
| 1 | 1.5 | Optimistic-lock and record-locks guard rows for CustomerCreditAccount | inline | done | 4056b99d12 |
| 2 | 2.1 | Real-Postgres migration and backfill integration tests | inline | done | ee7adb2b72 |
| 2 | 2.2 | Spec changelog: CG2a implemented | inline | done | 7105096629 |
| 2 | 2.3-review-fix | Review fixes: accurate privacy reasons, identity fields out of the update schema, currency normalization, FK restrict and ordering assertions | inline | done | pending |

## Goal

Land the `customer_credit_accounts` and `customer_credit_ledger_entries` tables (entities, schema migration, snapshot), their encryption maps with two encryption-map backfill migrations, a privacy declaration, and entity-shape validators. No service, route, event or UI reads or writes the tables yet (CG2b onwards).

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/` unless stated.

- `data/entities.ts`: `CustomerCreditLedgerEntryType` / `CustomerCreditLedgerSourceType` / `CustomerCreditLedgerActorType`, `CustomerCreditAccount`, `CustomerCreditLedgerEntry`; money as `@Embedded(() => MoneyColumns, { prefix })` (`credit_limit_`, `amount_`, `balance_after_`); check constraint `credit_limit_currency_code = currency_code`.
- Schema migration (fresh timestamp, from `yarn db:generate`): two `create table`s, the partial unique index, indexes, unique `(tenant_id, idempotency_key)`, FK on delete restrict; `down()` drops the FK and both tables.
- Two backfill migrations (later timestamps, literal ids/fields, empty `down()`): `customer_groups:customer_credit_account` → `hold_reason`; `customer_groups:customer_credit_ledger_entry` → `note`. Unit test.
- `encryption.ts` (new): the two credit maps.
- `privacy.ts` (new): `dataClasses: []`, `exemptTables` for both tables.
- `data/validators.ts`: ledger enum Values + Schemas, `creditAccountHoldReasonRequiredWhenOnHold`, `customerCreditAccountCreate/Update/DeleteSchema` (+ bases, types).
- `migrations/.snapshot-open-mercato.json` and its byte-identical copy `packages/core/src/compat/migration-snapshots/customer_groups/.snapshot-open-mercato.json`.
- Tests: `api/customer-groups/__tests__/validators.test.ts` (`describe('customer credit account schema')`), backfill unit test, `migrations/__tests__/*.integration.test.ts`, guard rows in `packages/core/src/__tests__/optimistic-lock-editable-entities.test.ts` and `record-locks-coverage.test.ts`.
- Spec changelog line.

## Non-goals

- `creditLimitInputSchema`, create-request and ledger-query schemas, `credit_account.update` command, currency-precision refusal, ACL (CG3a).
- `customerCreditService`, DI key, credit events (CG2b); `customerCreditAdjust*` (CG3b); approval map/types/entity (CG6); e-mail delivery entity (CG8).
- `events.ts`, `ci.yml`, package.json scripts (RL-2), `UPGRADE_NOTES.md` / upgrade fragments (§8.4 names none for CG2a), `.ai/money-allowlist.json`, `privacy-coverage-baseline.json`.

## Differences from the plan card (spec wins, R4)

| # | Card (2026-11-19) | Followed instead | Source |
|---|---|---|---|
| D1 | `credit_limit`, `amount`, `balance_after` as `numeric(16,2)` decimal strings | `MoneyColumns` embeds (`<prefix>amount` numeric, `<prefix>currency_code` text, `<prefix>currency_decimal_places` integer) | RL-13, spec §5.4/§5.5 as amended by #12306 |
| D2 | Validators `moneyInputSchema(z.coerce.number().min(0))` (local decimal-cap helper) | Shared `moneyInputSchema` from `@open-mercato/shared/lib/money` (decimal-string `{ amount, currencyCode }`), refined non-negative; no `NUMERIC_16_2_MAX` | RL-13, spec §5.5 boundary rule, §9 |
| D3 | `currencyCode` `.min(1).max(4)` | ISO 4217 `/^[A-Z]{3}$/` | spec §5.4 |
| D4 | Backfill inside the schema migration | Two separate backfill migrations, later timestamps, empty `down()` | spec §8.4, §14 CG2a; RL-1 |
| D5 | No check constraint | `credit_limit_currency_code = currency_code` check constraint on the account | spec §5.4, §14 CG2a |
| D6 | No privacy declaration (guard did not exist) | `privacy.ts` exempting both tables | `privacy-table-coverage.test.ts` |
| D7 | No real-Postgres gate | Migration up/down and encryption-enabled backfill `*.integration.test.ts` | spec §13 C4, §14 CG2a |
| D8 | Validator also rejects a limit currency other than the account currency | Added refine on create mirroring the D5 constraint | spec §5.4 |

## Audit items for CG2a (`.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`)

- C1 / G14 / row 1: money model — superseded by RL-13 (D1, D2).
- C4 / G22 / row 18: encryption-map backfill missing in the reference — D4 + ciphertext test (D7).
- G2: unique `(tenant_id, idempotency_key)` on the ledger — kept.
- G19: optimistic lock via `updated_at` on the account; the append-only ledger exempt — Step 1.5.
- Row 11: `linked_order_id` index full (spec allows partial or full), no self-FK on `related_entry_id` (spec: optional) — kept as the reference.

## Implementation Plan

### Phase 1 — schema, encryption, validators

#### Step 1.1 — Credit account and ledger entities with MoneyColumns, schema migration and snapshot
Port the two entity classes from the reference with `MoneyColumns` embeds and the account check constraint; run `yarn db:generate` against a throwaway Postgres; keep only the customer_groups migration (create tables, indexes, FK; `down()` drops FK and both tables); update the snapshot and copy it byte-identically to the core compat folder.

#### Step 1.2 — Encryption maps and their two backfill migrations
`encryption.ts` with the two credit maps; two `buildEncryptionMapBackfillSql` migrations with literal ids/fields and empty `down()`; unit test (pattern: checkout `Migration20261109120000`).

#### Step 1.3 — Privacy declaration exempting the two credit tables
`privacy.ts` with `dataClasses: []` and honest `exemptTables` reasons; run the privacy table coverage guard.

#### Step 1.4 — Entity-shape credit validators with Money input
Port the validator slice with D2/D3/D8; port and extend `describe('customer credit account schema')`.

#### Step 1.5 — Optimistic-lock and record-locks guard rows for CustomerCreditAccount
Add `CustomerCreditAccount` to `customer_groups` in the editable-entities guard and an `exempt` decision (write path is the CG3a command) in the record-locks guard.

### Phase 2 — proofs and docs

#### Step 2.1 — Real-Postgres migration and backfill integration tests
`migrations/__tests__/*.integration.test.ts`: schema up/down/up, constraint checks, and an encryption-enabled backfill that leaves `hold_reason` and `note` as ciphertext at rest on a pre-existing scope, idempotent on rerun, skipping an encryption-disabled scope.

#### Step 2.2 — Spec changelog: CG2a implemented
One dated changelog entry with the Money decision and the logged differences.

## Risks

- First production entity to use `MoneyColumns`: generated SQL for embeds and the check constraint must be reviewed by hand.
- `yarn db:generate` needs a database connection; a throwaway Postgres container is used, never a shared database.
- The ciphertext-at-rest test needs the platform encryption service against real Postgres; if the full ORM boot is too heavy for the package's jest setup, it uses `TenantDataEncryptionService` directly against the migrated maps.

## External References

None (`--skill-url` not passed).
