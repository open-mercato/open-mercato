---
spec: .ai/specs/implemented/2026-05-27-crm-email-integration.md
---

## Scope CRM email browser SSE refresh events and project browser payloads (#13181)

No database migration.

`customers.email.linked` and `customers.email.visibility_changed` in `packages/core/src/modules/customers/events.ts` now declare `clientPayloadFields: ['tenantId', 'organizationId', 'refreshId']`, and `customers.email.linked` scopes unshared private email refreshes with `recipientUserId` to the mailbox owner (failing closed to `NO_EMAIL_BROWSER_RECIPIENT` when a private email has no author or when `customers.email.visibility_changed` has no organization scope).

Server-side event subscribers continue to receive the full event payloads (including `personId`, `interactionId`, `authorUserId`, `actorUserId`, `previousVisibility`, and `nextVisibility`) plus the additive `refreshId` and optional `recipientUserId`.

- **Clients.** Browser `useAppEvent('customers.email.linked', ...)` and `useAppEvent('customers.email.visibility_changed', ...)` listeners now receive only `{ tenantId, organizationId, refreshId }` over `/api/events/stream`. Custom browser listeners must treat these events as refresh signals and refetch authorized data from the CRM API instead of reading `personId`, `interactionId`, `authorUserId`, `actorUserId`, or visibility fields from the SSE payload. Unshared private email link events are no longer delivered to non-author staff browsers.
- **Operators.** No configuration change or data migration is required. After deploying, ensure custom browser extensions subscribing to `customers.email.*` do not depend on removed browser SSE fields; server-side subscribers and audit consumers are unaffected.

Deprecation steps 1–3 are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-23-crm-email-browser-event-scoping.md) and [compatibility rationale](../../.ai/specs/implemented/2026-05-27-crm-email-integration.md#migration--backward-compatibility).
