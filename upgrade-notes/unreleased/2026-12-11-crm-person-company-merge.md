---
pr: 12321
---

## Manual merge of duplicate CRM people and companies (#12321)

CRM users can merge two people or two companies. The merge moves every reference held by `customers` and by the modules that point at a customer (sales, documents, attachments, messages, workflows, communication channels, carts, staff, warranty claims, customer groups, translations, catalog customer prices, portal accounts and integration mappings) to the surviving record. The source record is soft-deleted. The merge cannot be undone. The merge is fail-closed when a merge participant module is disabled (blocker `participant_coverage_missing` from `entityMergePreflight.ts`), so apps without `cart` or `customer_groups`, for example, cannot merge. See the [merge spec](../../.ai/specs/2026-12-01-crm-company-person-merge.md).

Additions, all additive:

- Routes `GET`/`POST /api/customers/people/merge` and `GET`/`POST /api/customers/companies/merge`.
- Commands `customers.people.merge` and `customers.companies.merge`, and events `customers.person.merged` and `customers.company.merged` (`clientBroadcast`).
- ACL features `customers.people.merge` and `customers.companies.merge`, each depending on the matching `.manage` feature. `setup.ts` grants them to the default admin role.
- Optional `CrudHooks.beforePersist` in `makeCrudRoute`, called inside the write transaction before a create, update or delete is persisted.
- Optional `preflight` on entries of the merge-participants registry, with the `collectEntityMergePreflight` helper. Participants use it to report blockers, required confirmations and per-conflict choices.

**Action for existing tenants:** run `yarn mercato auth sync-role-acls` (idempotent) so the default admin role receives the two new features. Other roles need an explicit grant.

## Writes that reference a deleted customer are rejected (#12321)

Writers that reference a customer now take a shared transaction lock on that customer and re-check that it is still live. If the customer was deleted or merged away, the write fails with 404 or 409 (`customer_reference_changed`) instead of attaching data to a soft-deleted record. This applies to the workflow step handler, Data Sync external id mappings, attachments, messages, documents, sales documents, carts, staff, warranty claims, customer groups, translations and catalog customer prices. Deleting an external id mapping takes only the lock, so adapters can still clean up mappings after a customer is deleted.

Callers that previously linked data to a customer deleted in the meantime now receive an error and must handle it.

## Locking requirement for modules that write customer references or prices (#12321)

A module that writes a customer id or a customer-specific price must take the same lock, or a concurrent merge can move or delete the customer between your read and your write. Within the write transaction, call `lockLiveEntityReferences` from `@open-mercato/shared/lib/entities/reference-lock` with `entityId: 'customers:customer_entity'` and `scopedLiveRecordCheck('customer_entities')`, and fail when it returns a missing customer. Take locks for several customers through one call so the order stays deterministic. Modules that hold customer data and want it moved on merge register a participant with `registerEntityMergeParticipant` for `customers:customer_entity`.

No database migration is required.
