---
pr: 12028
spec: .ai/specs/implemented/2026-05-29-org-scope-fail-open-authorization-hardening.md
---

## Custom-handler authorized organization (#12014)

No database migration. [Scope specification](../../.ai/specs/implemented/2026-05-29-org-scope-fail-open-authorization-hardening.md#custom-handler-authorized-organization-follow-up-12014-2026-12-09).

Custom handlers in attachments, catalog, customers, data sync, inbox operations, integrations,
payment gateways and shipping carriers now use the organization in which the dispatcher authorized
the caller's feature, including owner checks, mutation guards, interceptors and enrichers. A
non-superadministrator's home organization no longer replaces an explicitly selected permitted
organization or an authorized organization chosen for a caller without an accessible home.

Clients must select an allowed organization before retrying a refused write. An unavailable or stale
selection returns 422 with `code: organization_selection_invalid`; GET responses clear the stale
selection cookie for read recovery, while writes preserve it and require explicit valid reselection.
An explicitly empty scope remains 403. Response fields, route methods and superadministrator
all-organization behavior remain intact. Match the machine code instead of the localized error text.

Operators should review organization-specific feature grants and audit custom handler overrides:
use `resolveAuthorizedOrganizationIdForRequest({ container, auth, request })` and pass that result
through record lookups, owner checks, mutation guards and service calls. The exported integrations
read-UMES helpers accept an optional `organizationId`; old callers may omit it and retain their
previous auth-derived context, while new handlers should pass the authorized organization explicitly.
