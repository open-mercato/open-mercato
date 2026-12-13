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

The branch reviewer identified a compatibility issue for stock left behind by a deleted catalog variant. The relocation fix uses the scoped source balance, and the PostgreSQL suite covers movement into an empty location.

All nine ordered local checks passed for the revised source at `31e14c4211`, along with the focused WMS suites and lint. Independent branch review approved the identical source at `70592e0983` after 103 focused tests, including all 14 PostgreSQL tests. GitHub review and triage follow ready-for-review under the repository workflow.

## Progress
PR: #12470

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Inventory scope

- [x] 1.1 Apply tenant and organization predicates to inventory balance reads and locks. — 5d97f44db3
- [x] 1.2 Verify inventory scoping with focused unit and integration coverage. — 5d97f44db3

### Phase 2: Verification and review

- [x] 2.1 Run ordered repository validation and obtain independent review of the patch. — 70592e0983
- [x] Post-review fix: keep authorized relocation of existing stock working after catalog removal. — 03d2fff993
