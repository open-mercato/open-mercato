# Deterministic ledger performance fixtures

## TLDR

`yarn perf:seed ledger` creates repeatable chart-of-accounts, journal entries/lines, posting references, dimensions and idempotency receipts in a dedicated performance-test tenant/organization. This records the additive implementation in PR #14474.

## Overview and Problem Statement

Example seeds are too small and unstable for repeatable load measurements. The frozen `perf-v1` profile and `XS`/`S`/`M`/`L` tiers provide deterministic distributions, IDs, checkpointing and benchmark catalogs.

## Proposed Solution and Architecture

The module-local CLI delegates to `packages/perf-seed/src/modules/ledger/lib/`, reusing `@open-mercato/shared/lib/perfSeed` for seeded PRNG/UUIDv5, scope validation, advisory locks, row encryption, insert batches, checkpoints and artifacts. No application request, worker or business-command path is replaced. Linking mode: optional `--link-existing` with `--sales-catalog`; missing usable scoped invoice/order pools fail closed.

Entries balance debit and credit through Money arithmetic. Posting contractor IDs equal the corresponding journal-line snapshot IDs. Existing fiscal-period overlap and base-currency fences remain constraints; this command is for dedicated performance-test scopes.

## Data Models

Writes existing Ledger, currency and optional invoice-posting/dimension tables; introduces no entity, table, column or migration. Existing Money storage is preserved; generator arithmetic uses Money, and existing amount columns receive serialized results at the SQL boundary. Sensitive mapped text/JSONB fields pass through TenantDataEncryptionService and fail closed when encryption cannot be performed. No new privacy classification or Data Exit export surface is introduced.

## API Contracts

The additive command is `yarn perf:seed ledger --tenant <uuid> --org <uuid> --tier <XS|S|M|L>`. Common options include `--profile perf-v1`, `--seed`, `--anchor YYYY-MM-DD`, `--scale`, `--batch`, `--owners-file`, `--out-dir`, `--dry-run`, `--resume` and `--allow-non-empty`. Module-specific linking options are described above. Existing parser validation and shared exit codes remain authoritative.

The output directory contains `seed-state.json`, `manifest.json` and `catalog.json`. Batch inserts commit before checkpoint advancement and replay deterministic IDs on resume. Resume requires compatible identity and input checksums. `--dry-run` previews generated counts without a container or database write. No HTTP route or UI screen is added.

## Migration & Backward Compatibility

This CLI command is additive under BACKWARD_COMPATIBILITY.md category 12; existing commands, options, schemas, API responses, events and ACL identifiers remain unchanged. No existing import path is moved. No database migration or deprecation bridge is required. Checkpoints belong to the exact profile/input semantics: after generator or currency-precision changes, an incompatible checkpoint is refused; operators should use a new dedicated scope/output directory rather than force a mismatched resume. Seeding does not erase unrelated records.

## Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual risk |
|---|---|---|---|---|
| Wrong tenant, organization or owner | High | Tenant/organization fixture ownership | Validate organization/owner scope before writes; scoped lookups and negative integration controls | Operator must choose a dedicated performance scope |
| Interrupted batch or concurrent run | High | Database batches/checkpoints | Advisory lock, deterministic IDs, transactional batch and input-checksum resume guards | Partial datasets remain until resume completes |
| Encryption or financial drift | High | Stored sensitive fields and generated amounts | Fail-closed encryption, Money arithmetic, ciphertext and domain-invariant verification | This is synthetic benchmark data, not a financial or production-data migration |
| Catalog drift | Medium | Benchmark query inputs | Generate catalog from the same deterministic plan and verify sampled records/counts | Sampling is bounded rather than an exhaustive database audit |

## Integration Coverage

Ship `packages/ledger/src/modules/ledger/__integration__/TC-LEDGER-SEED-PERF-001.spec.ts`. It exercises the real CLI against a disposable organization, rejects wrong-tenant ownership, verifies generated database/encryption invariants and idempotent resume, and cleans up created records. Module-local generator, run, options, catalog and verification suites cover deterministic and failure behavior. No changed HTTP path needs a new API contract test and there is no new browser flow. Where generated data is inspected through existing product pages, prior QA evidence remains separate from CLI coverage.

## Implementation Plan and Final Compliance Report

The command, pure generator, guarded runner, verification/catalog artifacts, unit coverage and CLI/DB integration test ship together. There are no production dependencies or schema changes. Generated CLI/icon discovery remains tooling-owned. Package generation/build and current-head CI provide registration evidence. Human QA remains in the PR's existing lane; this spec does not grant QA approval.

## Changelog

- 2026-12-28: Recorded the implemented additive command, isolation/encryption/financial safeguards, resume behavior and integration coverage during PR review; documented the review fixes.

## Migration & Backward Compatibility (move to perf-seed)

The seeder moved from `ledger` to the private `@open-mercato/perf-seed` package and `mercato ledger seed-perf` was
removed without a deprecation bridge: it never shipped in a tagged release or a published npm build.
Maintainer-approved exception to `BACKWARD_COMPATIBILITY.md` category 13.
