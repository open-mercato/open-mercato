# Scope inventory balance reads and locks

## Goal

Keep warehouse inventory balance operations within the selected organization and tenant.

## Scope

WMS inventory commands, balance locking, and variants used by stock operations. The work preserves the existing command and API shapes and the inventory schema.

Source doc: .ai/specs/2026-04-15-wms-roadmap.md

## Implementation plan

### Phase 1: Inventory scope

1.1 Apply tenant and organization predicates to inventory balance reads and locks.

1.2 Verify inventory scoping with focused unit and integration coverage.

### Phase 2: Verification and review

2.1 Run ordered repository validation and obtain independent review of the patch.

## Risks

Balance buckets, reservations, and putaway may rely on transaction ordering. Exercise these paths with the existing regression suites and verify the intended organization rules before changing catalog validation.

## Progress
PR: #12470

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Inventory scope

- [x] 1.1 Apply tenant and organization predicates to inventory balance reads and locks. — 5d97f44db3
- [x] 1.2 Verify inventory scoping with focused unit and integration coverage. — 5d97f44db3

### Phase 2: Verification and review

- [ ] 2.1 Run ordered repository validation and obtain independent review of the patch.
- [x] Post-review fix: keep authorized relocation of existing stock working after catalog removal. — 03d2fff993
