---
pr: 10408
spec: .ai/specs/2026-12-04-customers-interaction-decryption-overlay.md
---

## Customer interactions decryption helper (#6082)

`applyDecryptedFields(item, decryptedRecord, encryptedFields)` remains available at
`@open-mercato/core/modules/customers/api/interactions/decryptedFields`. The helper
is deprecated and eligible for removal in 0.12.0 at the earliest.

For a page whose items share a response shape and use the same field names as
its decrypted records, import `createDecryptedFieldsOverlay` from the same path.
Create it once with a map of organization IDs to encrypted field lists, then call
the returned function with each item, its decrypted record, and its organization
ID. If your item and record use different spellings for a field, align their
keys before switching. The existing helper continues to resolve those spellings
independently during the deprecation period.

See the [interaction decryption spec](../../.ai/specs/2026-12-04-customers-interaction-decryption-overlay.md).
