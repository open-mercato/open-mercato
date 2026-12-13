# Execution plan — WMS tenant/organization scoped inventory lookups

Follow-up to #11913. Related: #11583.

## Goal

Scope the remaining WMS inventory lookups to the command's tenant and organization, and stop silently dropping low-stock check failures.

## Scope

- `commands/inventory-actions.ts`: `listBalancesForVariant`, `resolveReceiveLotId` (lot by lot number), `resolveReceivedAtForBalance` (movements), tenant in `balanceBucketCreateLockKey`; low-stock check failures are logged and reported instead of swallowed (still non-fatal).
- `commands/shared.ts`: `loadProfileForVariant`.
- `commands/putaway.ts` / `commands/asn.ts`: staging balance and open putaway task lookups.
- `lib/wmsReservationService.ts`: `loadReceivedAtByBucket` (movements).
- `lib/inventoryImportService.ts`: `resolveLot` (by lot number), `loadCurrentOnHand`.
- `lib/loadOperationalDashboard.ts`: warehouse-filtered Expiring Soon sparkline balance join (#11583).

## Non-goals

- `findExactBalanceForUpdate` stays as is (legacy multi-org buckets; needs a product decision).
- Validating that referenced variants/lots/profiles belong to the caller's organization on write commands.
- Data cleanup.

## Risks

- Lookups that used to see rows from another organization no longer do; a bucket whose balance row sits under a different organization than the command scope is no longer found by putaway/ASN staging checks.
- The bucket-creation advisory lock key gains only the tenant, not the organization: bucket lookup is not organization-filtered, so an organization-specific key could let two organizations create duplicate buckets concurrently.

## Implementation Plan

### Phase 1: Scoped lookups and error reporting

1. Add tenant/organization filters to the listed lookups and the lock key.
2. Log and report low-stock check failures.

### Phase 2: Tests

1. Unit tests for every scoped lookup, the foreign-organization low-stock case and the error reporting.

## Progress

PR: #12488

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Scoped lookups and error reporting

- [x] 1.1 Add tenant/organization filters to the listed lookups and the lock key — 7357ea0b8f6
- [x] 1.2 Log and report low-stock check failures — 7357ea0b8f6

### Phase 2: Tests

- [x] 2.1 Unit tests for scoped lookups, foreign-organization low-stock and error reporting — 63a91f6e035
