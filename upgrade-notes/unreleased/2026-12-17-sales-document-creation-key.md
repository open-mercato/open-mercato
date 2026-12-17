---
pr: 12969
spec: .ai/specs/2026-03-19-checkout-simple-checkout.md
---

## Sales: opt-in `creationKey` makes `sales.orders.create` and `sales.quotes.create` idempotent (#12969)

**Additive.** `sales.orders.create`, `sales.quotes.create`, `POST /api/sales/orders` and `POST /api/sales/quotes` accept an optional `creationKey` (trimmed, 1–191 characters; `null` means no key) on create only. Checkout (Release 5 steps CH4, CH5b and CH6a) will send it; nothing sends it yet.

- **Without a key nothing changes:** the same checks, errors, events, notification, audit entry, undo, redo and delete as before, and no ledger row is read or written. `externalReference` stays a plain, repeatable reference.
- **With a key** at most one document is ever created per `(tenant, organization, creationKey)`:
  - a repeated key of the same kind answers `201` with the recorded document's `id` and `duplicate: true`, and writes, emits, notifies and logs nothing;
  - a key recorded for the other document kind answers `409` `{ error, code: "document_creation_key_conflict" }`;
  - a key whose document was undone, deleted, converted or erased, or a key that was retired, answers `409` `{ error, code: "document_creation_key_retired" }` and creates nothing.
  These answers reach only callers that send a key.
- **Keys are reserved for life.** The undo of a keyed create, `sales.orders.delete`, `sales.quotes.delete`, `sales.quotes.convert_to_order` (for the source quote) and the GDPR erase set the key to `removed`; redo, the undo of a delete and the convert-to-order undo set it back to `created`. A retired key refuses the restoration with `409 document_creation_key_retired`, and the restoration writes nothing. The undo of a document update leaves the key untouched. `orderUpdateSchema` and `quoteUpdateSchema` drop `creationKey`.
- **New command (additive):** `sales.documents.retire_creation_key` (`{ tenantId, organizationId, creationKey, documentKind }`) retires a key in its own transaction and answers `{ retired: true }`, or `{ retired: false, documentId }` when a document of that kind holds the key. It has no HTTP route, no ACL feature, no undo and no audit entry.
- **New read (additive):** `salesDocumentLookupService.findDocumentByCreationKey({ tenantId, organizationId, creationKey })` returns `{ documentKind, state, document }` or `null`; `document` is filled only for a `created` key whose document loads.
- **Response (additive):** the create response may carry `duplicate: true`; the command result types gain `duplicate?: true`.
- **Schema (additive):** the new never-deleted ledger `sales_document_creation_keys` (`id`, `tenant_id`, `organization_id`, `creation_key`, `document_kind`, `document_id` null, `state`, `created_at`, `updated_at`), unique on `(tenant_id, organization_id, creation_key)` and, partially, on `(document_kind, document_id) where document_id is not null`, with no foreign keys. Existing documents carry no key, so the migration needs no data migration or backfill. The ledger is exempt from privacy export/erase (no buyer data); the erase only marks the erased documents' keys `removed`.
