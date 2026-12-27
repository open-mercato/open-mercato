---
pr: 14531
spec: .ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md
---

## Require trusted organization scope for outbound webhook dispatch (#14531)

No database migration.

- **Outbound webhook dispatch (`@open-mercato/webhooks`):** `webhooks:outbound-dispatch` now requires both a non-empty trusted `tenantId` and a non-empty trusted `organizationId` on the event-bus context. Events emitted without an organization (such as tenant-only events or superadmin all-organizations email delivery events with `organizationId: null`) are withheld from organization-scoped webhook subscriptions instead of fanning out to webhooks of every organization in the tenant.
- **Customer invitation acceptance (`@open-mercato/core`):** `POST /api/customer_accounts/invitations/accept` now includes `organizationId: user.organizationId` when emitting `customer_accounts.invitation.accepted`, so organization-scoped webhooks in that organization continue to receive the event.
- **Operator migration:** audit custom producers and active webhook subscriptions that relied on organization-scoped webhooks receiving organization-less tenant events; update producers that know the owning organization to pass `organizationId` in emit options.
