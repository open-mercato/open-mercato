# Execution plan — WMS optional catalog variant label lookup must not flash access denied (#11551)

Issue: #11551 (follow-up from #11078 / #10083)
Claim-Run: 6e697a18-1800-49a7-aa2c-bb6b5923f831

## Goal

A WMS-only user (no catalog features) must not see the "Access denied: catalog.products.view" flash on `/backend/wms/putaway` (or any other WMS screen) because of the optional catalog variant label lookup.

## Scope

- `resolveCatalogVariantLabel` in `packages/core/src/modules/wms/components/backend/inventoryMutationLoaders.ts` sends the existing `apiFetch` opt-out header `x-om-forbidden-redirect: 0`, so `apiFetch` neither flashes nor throws, and the 403 comes back as `ok:false`.
- The loader checks the status: on 403 it rejects with a `ForbiddenError` (status 403, required features from the response body) built locally, so callers keep today's contract. That keeps the "do not retry a 403" check in the putaway page from #11078 (`instanceof ForbiddenError`) working with no page change. Other statuses still resolve to `null`.
- Every caller of the loader (putaway queue, ASN detail, inventory console, receive/move/adjust/reserve/cycle-count dialogs, CreateAsnDialog, the `wms_sales` stock widget) goes through this one function, so all lose the flash together.

## Non-goals

- `resolveCatalogVariantSku` stays unchanged: it is not optional (its result is required to create a lot), so the access-denied notice is the right feedback there.
- No change to `WmsPutawayQueuePage.tsx` or other pages (PR #11078 owns the putaway page label effect; do not change it).
- Not fixing pages that drop all labels when the variant lookup rejects (ASN detail, `wms_sales` widget) — pre-existing, separate from the flash; reported as follow-up.

## Implementation Plan

### Phase 1: Silent optional variant label lookup

- 1.1 Send the opt-out header and convert a 403 into a silent `ForbiddenError` in `resolveCatalogVariantLabel`.
- 1.2 Unit tests: header sent, label returned, 403 rejects with `ForbiddenError` and no flash (real `apiFetch` + mocked `fetch`), non-403 failure returns `null`.

## Risks

- Callers that relied on the flash to explain a missing label lose it; the label falls back to the id, which is the documented behaviour for an optional lookup.

## Progress

PR: #12577

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Silent optional variant label lookup

- [x] 1.1 Send the opt-out header and convert a 403 into a silent ForbiddenError in resolveCatalogVariantLabel — 39f30bf5fdf
- [x] 1.2 Unit tests for header, label, silent 403 and non-403 failure — 39f30bf5fdf
