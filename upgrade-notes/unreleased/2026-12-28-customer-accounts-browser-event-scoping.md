---
spec: .ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md
---

## Project customer_accounts browser SSE payloads to scope and IDs (#14661)

No database migration.

`customer_accounts.user.created` and `customer_accounts.user.invited` in `packages/core/src/modules/customer_accounts/events.ts` now declare explicit `clientPayloadFields` allowlists (`['id', 'tenantId', 'organizationId']` and `['invitationId', 'tenantId', 'organizationId']`) so browser SSE frames delivered over `/api/events/stream` no longer include portal user `email` addresses, `customerEntityId`, `createdBy`, `invitedByType`, `invitationId` (on `user.created`), or `emailVerified`.

Server-side event subscribers (`autoLinkCrm`, `notifyStaffOnSignup`, `search-reindex-created`, and custom persistent/ephemeral server subscribers) continue to receive the full server payload unchanged.

- **Clients.** Browser `useAppEvent('customer_accounts.user.created', ...)` and `useAppEvent('customer_accounts.user.invited', ...)` listeners now receive only `{ id, tenantId, organizationId }` and `{ invitationId, tenantId, organizationId }`. Custom browser listeners must treat these events as refresh signals and fetch portal user or invitation details through authorized `/api/customer_accounts/admin/*` endpoints instead of reading `email` or `customerEntityId` from the SSE payload.
- **Operators.** No configuration change or data migration is required. After deploying, verify that custom browser extensions listening to `customer_accounts.user.created` or `customer_accounts.user.invited` do not rely on the removed browser SSE fields; server-side subscribers and audit logs are unaffected.

Deprecation steps 1–3 are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-28-customer-accounts-browser-event-scoping.md) and [compatibility rationale](../../.ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md#migration--backward-compatibility-for-browser-sse-event-projection-14661).
