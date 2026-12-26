# WMS stock counts and fulfillment integrity

Tracking issue [#14378](https://github.com/open-mercato/open-mercato/issues/14378)

## Goal

Stock changes must preserve quantities and serial identity. Warehouse and Sales operators must see the real stock available and the actual result of their work.

## Scope

Cover the 24 findings in #14378 in core WMS and WMS Sales. Keep existing API names, scoped reads, write guards, command side effects and valid retry behavior. Leave historical data remediation and new warehouse phases out of scope.

Source doc: .ai/specs/2026-04-15-wms-phase-1-core-inventory.md

Related design decisions are in [inbound and putaway](../specs/2026-04-15-wms-phase-2-inbound-putaway.md) and [the availability contract](../specs/2026-08-14-availability-contract.md).

## Implementation plan

1. Correct inventory commands, verification, import and receipt identity. Test missing values, ambiguous history, stale scans, concurrent imports and serial reuse against PostgreSQL.
2. Use eligible lots and stock units across Sales and WMS. Test allocation, rotation, retry and pool contention.
3. Preserve operator intent through receiving, putaway, moves, counts and detailed stock views. Test concurrent updates, permissions and pagination.
4. Verify the integrated changes with PostgreSQL, component tests, the repository validation commands and operator QA.

## Risks

A stale write can erase a receipt. A retry can double stock. A stale selection or partial list can direct an operator to the wrong unit. Use locked comparisons, conservative handling of legacy records, consistent lock ordering and explicit failures on incomplete reads. Coordinate overlapping upstream work linked in the issue.

## Progress

### Phase 1 - Stock integrity

- [x] 1.1 Protect balances, counts, serials, scale and movement replay (2f45d4f930)
- [x] 1.2 Make verification, repair and imports safe under contention (2f45d4f930)

### Phase 2 - Fulfillment

- [x] 2.1 Preserve rotation and align eligible stock with low-stock indicators (e0f9d68793)
- [x] 2.2 Reserve, report and retry demand in stock units without starving the pool (e0f9d68793)

### Phase 3 - Warehouse operations

- [x] 3.1 Preserve receiving, putaway, transfer and retry identity (3c9ef7800c)
- [x] 3.2 Complete detail and count queues with explicit range handling (3c9ef7800c)

### Phase 4 - Verification

- [x] 4.1 Verify regression cases and integration coverage (c443859f80)
- [x] 4.2 Run the repository validation commands and record results (c443859f80)

## Verification

The local runner passed generation, package builds, translation checks, type checking and 1,814 tests in 174 suites including PostgreSQL, WMS Sales and the explicit sort comparator check. The production build passed before the final two import corrections.

The first workspace pass found a missing explicit sort comparator and a macOS runtime mismatch in the isolated app-generator tests. The first 41-case Playwright pass had 37 passes, two import compatibility failures, a pending worker job and an order timeout. The corrections retain stale-delta rejection and round additive receipts once. See [the pull request](https://github.com/open-mercato/open-mercato/pull/14380) for the Node 24 rerun, production checks and operator evidence.
