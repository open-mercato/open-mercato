---
pr: 14413
spec: .ai/specs/2026-12-27-resources-scoped-lookup.md
---

## Migrate resource lookups to an explicit scope (#14413)

`requireResource(em, id, message?)` remains available for authenticated API requests until at least 0.14.0. It uses the request's verified tenant and organization, excludes deleted resources and honors the optional message for a missing resource. It returns 403 when it cannot establish a trusted scope.

Import `requireResourceInScope` from the same `resources/commands/shared` path. Pass `(em, id, await ensureResourceScope(ctx, target), message?)` with the authorized tenant and organization. Migrate workers, CLI jobs and other callers without an API request before upgrading. No database migration is needed.
