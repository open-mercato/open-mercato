# Execution Plan: Deterministic WMS Performance Fixtures (`mercato wms seed-perf`)

Source doc: .ai/specs/2026-12-23-wms-performance-seeding.md

## Goal

Implement `mercato wms seed-perf` in `packages/core/src/modules/wms/` stacked on `@open-mercato/shared/lib/perfSeed` (PR #14210) so deterministic, reconciliation-clean WMS performance fixtures can be generated across all 12 `wms_*` tables in standalone and `--link-existing` modes.

## Scope

- Register `seed-perf` (`databaseAccess: 'tenant-or-maintenance'`) in `packages/core/src/modules/wms/cli.ts`.
- Create modular implementation in `packages/core/src/modules/wms/lib/perfSeed/`:
  - `types.ts`, `options.ts`, `profile.ts`, `setup.ts`, `links.ts`, `generator.ts`, `insert.ts`, `encryption.ts`, `state.ts`, `catalog.ts`, `verify.ts`, `run.ts`
- Create unit tests in `packages/core/src/modules/wms/lib/perfSeed/__tests__/`:
  - `options.test.ts`, `generator.test.ts`, `setup.test.ts`, `state.test.ts`, `encryption.test.ts`, `catalog.test.ts`, `run.test.ts`, `verify.test.ts`
- Create self-contained PostgreSQL + CLI + KMS + linked-mode + API read-back integration test:
  - `packages/core/src/modules/wms/__integration__/TC-WMS-SEED-PERF-001.spec.ts`

### Non-goals

- Zero database migrations or entity schema changes.
- Zero HTTP API route, ACL feature, event schema, or UI changes.
- Zero static imports from `catalog`, `sales`, `customers`, `wms_sales`, or `wms_customers`.
- Do not commit `.ai/specs/2026-12-23-wms-performance-seeding.md` on this branch (it lands via PR #14206).

## Implementation Plan

### Phase 1: Options, profile, pure generator & dry-run

- Step 1.1: Create `types.ts`, `options.ts`, and `profile.ts` with frozen `perf-v1` counts, skew parameters, CLI parsing, and flag preconditions.
- Step 1.2: Create `generator.ts` generating deterministic topology, profiles, lots, ASNs/receiving lines, putaway tasks, 9-type movement ledger, balances (omitting `quantity_available`), reservations, and sales-order assignments with exact reconciliation invariants and bounded memory streaming.
- Step 1.3: Create `catalog.ts` (manifest + bounded `catalog.json` builder) and register `seed-perf` in `packages/core/src/modules/wms/cli.ts`.
- Step 1.4: Add Phase 1 unit tests (`options.test.ts`, `generator.test.ts`, `catalog.test.ts`).

### Phase 2: Live DB run, guards, encryption, checkpoint & verify

- Step 2.1: Create `setup.ts` (scope/owners/UoM/primary-warehouse/collision guards), `insert.ts` (`onConflict: { columns: ['id'] }`), `encryption.ts` (fail-closed `RowEncryptor` with static WMS `jsonb` fallback), and `state.ts` (checkpoint/resume state schema & helpers).
- Step 2.2: Create `verify.ts` (scoped count parity, bidirectional SQL reconciliation + `verifyBalances`, and encryption round-trip verification).
- Step 2.3: Create `run.ts` (dry-run and live DB orchestration with advisory locks, phase-batched checkpoint commits, manifest/catalog output, verification, and reindex guidance).
- Step 2.4: Add Phase 2 unit tests (`setup.test.ts`, `state.test.ts`, `encryption.test.ts`, `verify.test.ts`, `run.test.ts`).

### Phase 3: Linked mode (`--link-existing`)

- Step 3.1: Create `links.ts` (upstream catalog candidate ID extraction, scoped PostgreSQL re-reads, fallback SKU generation, `linkedReferences` summaries without absolute paths, and secondary-index collision pre-checks) and integrate into `run.ts`, `setup.ts`, `generator.ts`, `state.ts`, and `catalog.ts`.
- Step 3.2: Add linked-mode unit test coverage (candidate extraction, customers suite omission, pool capping/cycling, `linkedReferences` checksums, collision and pool-drift refusals).

### Phase 4: Integration suite, scale/memory check & validation

- Step 4.1: Add `packages/core/src/modules/wms/__integration__/TC-WMS-SEED-PERF-001.spec.ts` covering standalone seeding, `--resume`, encryption maps (`text` + `jsonb`), `verify-balances`, `--link-existing` (plus collision/drift refusals), and WMS read APIs, plus `L`-tier memory check.
- Step 4.2: Run scoped validation checks (build, generate, typecheck, unit tests, lint, console check, module coupling) and execute authoritative code review pass.

## Risks

- **Generated column**: `wms_inventory_balances.quantity_available` is `GENERATED ALWAYS`; bulk inserts must omit it.
- **Reconciliation & orphan buckets**: Balances must be derived directly from movements/reservations and verified bidirectionally in bounded memory so `M`/`L` tiers never OOM.
- **Partial unique indexes**: All 13 partial unique indexes must be respected and all bulk inserts must pass `onConflict: { columns: ['id'] }` so secondary-index violations fail loudly.
- **Stacked base dependency**: Branch stacks on `feat/shared-perf-seed-kit` (PR #14210); PR targets `feat/shared-perf-seed-kit` until #14210 merges.

## Progress

PR: #14229

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Options, profile, pure generator & dry-run

- [x] 1.1 Create types, options, and frozen perf-v1 profile — c71889b3452
- [x] 1.2 Create deterministic WMS generator with full ledger/reservation invariants — c71889b3452
- [x] 1.3 Create manifest/catalog builders and register seed-perf in wms/cli.ts — 5803eaacb51
- [x] 1.4 Add Phase 1 unit tests (options, generator, catalog) — c71889b3452

### Phase 2: Live DB run, guards, encryption, checkpoint & verify

- [x] 2.1 Create setup, insert, encryption, and state modules — 5803eaacb51
- [x] 2.2 Create bidirectional SQL reconciliation and encryption verification module — 5803eaacb51
- [x] 2.3 Create run orchestrator with advisory locking, batch checkpoints, and dry-run — 5803eaacb51
- [x] 2.4 Add Phase 2 unit tests (setup, state, encryption, verify, run) — 5803eaacb51

### Phase 3: Linked mode (`--link-existing`)

- [x] 3.1 Create links.ts and wire --link-existing end to end — 5803eaacb51
- [x] 3.2 Add linked-mode unit tests — 5803eaacb51

### Phase 4: Integration suite, scale/memory check & validation

- [x] 4.1 Add TC-WMS-SEED-PERF-001.spec.ts and verify bounded L-tier memory — 86522f589d2
- [x] 4.2 Run validation suite and code review pass — 3a35809abde
- [x] Post-review fix: two-pass linked variant selection, single-variant pool guard, soft-deleted/multi-code collision check, max-per-warehouse reconciler threshold, encryptionService forwarding & fail-closed verify, coprime strides, anchor-day clamp, and secondary-collision integration coverage — 3a35809abde
