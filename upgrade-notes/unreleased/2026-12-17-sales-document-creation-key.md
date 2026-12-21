---
pr: 12969
spec: .ai/specs/2026-03-19-checkout-simple-checkout.md
---

## Idempotent sales document creation key (#12969)

Sales order and quote creation accept an optional `creationKey`. The key is unique per tenant and organization and is reserved in the same transaction as the document, before number allocation or header persistence. Same-key concurrent creates serialize before allocation; a duplicate does not consume another document number. Repeating a key for the same document kind returns the original id with `duplicate: true`, without creating another document or repeating its creation effects. An omitted or null key preserves existing creation behavior.

Keys of removed documents remain reserved and return `409 document_creation_key_retired`; reuse for another document kind returns `409 document_creation_key_conflict`. Private undo/redo restoration preserves the original key ownership. Keys are immutable after creation. Store only opaque identifiers in keys, never personal data.

Operators must apply the included `sales_document_creation_keys` migration through the normal deployment migration process before using keyed creation. It adds an empty scoped ledger and indexes; it does not backfill or change existing documents. No new public key-retirement command or checkout/payment workflow is introduced by this release repair.
