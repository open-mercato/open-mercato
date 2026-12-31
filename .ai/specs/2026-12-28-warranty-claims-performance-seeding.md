# Deterministic warranty_claims performance fixtures

## TLDR

`yarn perf:seed warranty_claims` creates repeatable claims, claim lines/events, registrations, vendor policies, guides, SLA signals and return-label operations in a dedicated performance-test tenant/organization. This records the additive implementation in PR #14474.

## Overview and Problem Statement

Example seeds are too small and unstable for repeatable load measurements. The frozen `perf-v1` profile and `XS`/`S`/`M`/`L` tiers provide deterministic distributions, IDs, checkpointing and benchmark catalogs.

## Proposed Solution and Architecture

The module-local CLI delegates to `packages/perf-seed/src/modules/warranty_claims/lib/`, reusing `@open-mercato/shared/lib/perfSeed` for seeded PRNG/UUIDv5, scope validation, advisory locks, row encryption, insert batches, checkpoints and artifacts. No application request, worker or business-command path is replaced. Linking mode: optional `--link-existing`, `--sales-catalog` and `--customers-catalog`; upstream rows remain scoped and read-only.

Linked orders retain their owning customer. Each usable real order line binds at most once and only when its available quantity permits an integer claim. Every currency used by a database-writing run resolves through scoped resolveCurrency before setup; precision enters the resume checksum. Zero- and three-decimal currencies retain their actual rounding rules.

## Data Models

Writes 10 existing warranty-claims tables; introduces no entity, table, column or migration. Existing Money storage is preserved; generator arithmetic uses Money, and existing amount columns receive serialized results at the SQL boundary. Sensitive mapped text/JSONB fields pass through TenantDataEncryptionService and fail closed when encryption cannot be performed. No new privacy classification or Data Exit export surface is introduced.

## API Contracts

The additive command is `yarn perf:seed warranty_claims --tenant <uuid> --org <uuid> --tier <XS|S|M|L>`. Common options include `--profile perf-v1`, `--seed`, `--anchor YYYY-MM-DD`, `--scale`, `--batch`, `--owners-file`, `--out-dir`, `--dry-run`, `--resume` and `--allow-non-empty`. Module-specific linking options are described above. Existing parser validation and shared exit codes remain authoritative.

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

Ship `packages/core/src/modules/warranty_claims/__integration__/TC-WARRANTY-CLAIMS-SEED-PERF-001.spec.ts`. It exercises the real CLI against a disposable organization, rejects wrong-tenant ownership, verifies generated database/encryption invariants and idempotent resume, and cleans up created records. Module-local generator, run, options, catalog and verification suites cover deterministic and failure behavior. No changed HTTP path needs a new API contract test and there is no new browser flow. Where generated data is inspected through existing product pages, prior QA evidence remains separate from CLI coverage.

## Implementation Plan and Final Compliance Report

The command, pure generator, guarded runner, verification/catalog artifacts, unit coverage and CLI/DB integration test ship together. There are no production dependencies or schema changes. Generated CLI/icon discovery remains tooling-owned. Package generation/build and current-head CI provide registration evidence. Human QA remains in the PR's existing lane; this spec does not grant QA approval.

## Changelog

- 2026-12-28: Recorded the implemented additive command, isolation/encryption/financial safeguards, resume behavior and integration coverage during PR review; documented the review fixes.

## Migration & Backward Compatibility (move to perf-seed)

The seeder moved from `core` to the private `@open-mercato/perf-seed` package and `mercato warranty_claims seed-perf` was
removed without a deprecation bridge: it never shipped in a tagged release or a published npm build.
Maintainer-approved exception to `BACKWARD_COMPATIBILITY.md` category 13.
