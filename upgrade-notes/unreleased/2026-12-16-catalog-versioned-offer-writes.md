---
spec: .ai/specs/2026-10-09-catalog-nested-offer-optimistic-locking.md
pr: 12786
---

## Versioned catalog product offer changes

`PUT /api/catalog/products` supports an optional `offerChanges` delta with `upserts` and `deletes`. Send `x-om-ext-catalog-offer-changes-protocol: catalog.product.offer-changes/v1` with that delta. Existing offers use their own `id` and `updatedAt`, and new offers omit both. A successful response returns the committed offer values and versions for the next save. Existing `offers` payloads continue to use channel matching.

Deploy the receiver to all instances before setting `OM_CATALOG_OFFER_CHANGES_ADVERTISE=true`. The catalog editor starts using the delta after the server advertises the capability. Unset the variable to disable advertisement while keeping the receiver available for editors that already loaded the capability. No database migration is required.
