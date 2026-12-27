---
pr: 13578
spec: .ai/specs/2026-07-10-atomic-storage-quota-reservations.md
---

## Standalone S3 upload object keys use the configured upload namespace (#2387)

Clients of `POST /api/storage-providers/s3/upload` can omit the optional `key` to obtain a server-generated object key. If a custom key is required, use `[configured-prefix/]uploads/org_<orgId>/tenant_<tenantId>/<object-name>` for the active organization and tenant, with normal, non-empty path segments. Keys in other namespaces or invalid paths are rejected. The response schema and standard generated-key upload workflow are unchanged.

Operators should review integrations that supply custom standalone upload keys and update them before deploying this release. Normalize configured storage prefixes to standard slash-separated path segments. Existing objects are not moved or deleted by this update. Retain their recorded object paths and use the supported storage management workflow when migrating an existing layout. Use the attachment quota reservation service to reconcile existing standalone objects. Deploy the validated configuration and confirm normal uploads, reads and quota accounting in staging before upgrading production.
