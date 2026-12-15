# Execution plan: WMS ASN detail label lookups (#11553)

## Goal

`WmsAsnDetailPage` keeps every label that resolves, even when one lookup (for example a catalog 403 for a user without catalog features) fails.

## Scope

- `packages/core/src/modules/wms/components/backend/WmsAsnDetailPage.tsx`: send warehouse ids only to `/api/wms/warehouses`, variant ids only to `/api/catalog/variants`, location ids only to `/api/wms/locations`; settle each lookup on its own (`Promise.allSettled`); dedupe requests across re-renders and refetches. Same approach as #11078 uses for the putaway queue.
- Unit test covering a forbidden catalog lookup.
- Integration test: ASN detail page for a WMS-only user shows the warehouse and staging location labels.

## Non-goals

- PR #11078 and the putaway queue page.
- The shared label loaders in `inventoryMutationLoaders.ts`.
- Other WMS pages with similar patterns.

## Risks

- A 403 is not retried (it would re-fail and flash on every refetch); a transient failure or empty result is retried on the next refetch. Same rule as #11078.

## Progress

PR: #12576

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix and tests

- [x] 1.1 Resolve ASN detail labels per source with allSettled and dedupe — 4134c00cc2b
- [x] 1.2 Unit test for a forbidden catalog lookup — 04afbf379d7
- [x] 1.3 Integration test for a WMS-only user on the ASN detail page — 47fabcc3709
