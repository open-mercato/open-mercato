# Customer interactions decryption overlay

## Overview

[Issue #6082](https://github.com/open-mercato/open-mercato/issues/6082) asks the customer interactions list to resolve each encrypted field's response key once per page. The route assembles each item with the same keys as the decrypted interaction entity and applies the encryption map for the row's organization. It uses the same policy lookup as encrypted sorting. Disabling tenant encryption skips the lookup. An unhealthy KMS still permits the overlay when the read returns decrypted fields.

## Migration & Backward Compatibility

The existing `applyDecryptedFields(item, decryptedRecord, encryptedFields)` export from `@open-mercato/core/modules/customers/api/interactions/decryptedFields` retains its signature and behavior, including independent field matching on the item and record. It is deprecated with 0.12.0 as its earliest removal target.

Page callers can create one `createDecryptedFieldsOverlay(fieldsByOrganization)` per page and call it with each item, its decrypted record, and its organization ID. Before switching, give items a uniform shape and align encrypted field names with the decrypted records. The cached keys apply to that single page.

`GET /api/customers/interactions` continues to provide both `duration` and `durationMinutes` from the same integer column. The response schema, stored data, and encryption maps require no migration.

## Risk and validation

A mixed-organization page must apply only the field list for the organization that owns the row. The route regression suite exercises that boundary and the disabled-service path. The helper regression suite covers independent field matching through the legacy package import and verifies that the page overlay resolves each field once across organizations. Independent review and recorded QA cover the encryption-related change under the repository's review and QA rules.

## Changelog

- 2026-12-04 Documented the page overlay and preserved the original helper through the deprecation period.
