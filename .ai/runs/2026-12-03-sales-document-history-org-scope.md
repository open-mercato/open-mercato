# Execution plan — sales document history organization scope

Engine: om-auto-create-pr (steps: 4, --loop: no)
Related: spec #10631 (Follow-up 5). Independent of PR #11603.

## Goal

`GET /api/sales/document-history` returns history only for an order or quote the caller can see under the same organization scope that `/api/sales/orders` and `/api/sales/quotes` use.

## Scope

- `packages/core/src/modules/sales/api/document-history/route.ts`
- Unit tests in `packages/core/src/modules/sales/api/__tests__/`
- Integration test in `packages/core/src/modules/sales/__integration__/`

## Non-goals

- Changing `ActionLogService.list` (it cannot express several organization ids; not needed once the document is proven visible).
- Changing the RBAC feature check or the widget UI.

## Implementation Plan

### Phase 1: Fix

1. Load the order/quote under the route's organization filter (`orgFilter.where`, tenant, `deletedAt: null`) with `findOneWithDecryption` before any history read. Missing or not visible → 404 (`sales.documents.detail.notFound`). Deleted documents are treated as not found (fail-closed; the detail page cannot open a deleted document either).
2. When the caller is restricted (organization filter is a list) and no single organization is effective, scope the action-log read to the document's own organization. Unrestricted callers ("All organizations") keep tenant + resource scoping.

### Phase 2: Tests

1. Unit tests: restricted no-org caller gets 404 for a document outside its visible set and no history reads; restricted caller with a visible document gets the action log scoped to the document's organization; selected org; unrestricted all-orgs unchanged.
2. Integration test: orgs A, B, C; order in C with an update; API key without organization whose role sees [A, B] with `sales.orders.view` — no C rows; superadmin with C selected still sees the history. Proven failing on main and passing with the fix.

## Risks

- Callers reading history of a deleted document now receive 404. No UI path does this today.

## Progress

PR: #11618

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix

- [x] 1.1 Load the document under the organization filter and return 404 when not visible — 1d36e795d0
- [x] 1.2 Scope the action-log read to the document's organization for restricted callers — 1d36e795d0

### Phase 2: Tests

- [x] 2.1 Unit tests for restricted, selected and unrestricted callers — b00e25fcb9
- [x] 2.2 Integration test reproducing the restricted API key scenario — 67b27d7289

### Phase 3: Review fixes

- [x] 3.1 Use the full organization scope (selected plus descendants) for the document lookup — 87fbf73691
- [x] 3.2 Read notes in the document's organization for callers with an organization filter — 715da07cd1
