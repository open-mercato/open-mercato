---
surface: "customer_accounts.user.created and customer_accounts.user.invited browser SSE payloads in packages/core/src/modules/customer_accounts/events.ts (FROZEN §5)"
classification: FROZEN
waiver_by: pending
spec: .ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md
---

## Customer accounts browser SSE event payload projection (2026-12-28)

Broadcasting `customer_accounts.user.created` and `customer_accounts.user.invited` over `/api/events/stream` without `clientPayloadFields` leaked portal user `email` addresses and linked `customerEntityId` values to every authenticated staff session in the organization, including users without `customer_accounts.view` (#14661). Retaining the unprojected browser payload during a deprecation window would leave the cross-permission personal-data disclosure exploitable throughout deprecation.

Both event definitions now declare `clientPayloadFields` (`['id', 'tenantId', 'organizationId']` on `customer_accounts.user.created` and `['invitationId', 'tenantId', 'organizationId']` on `customer_accounts.user.invited`), while server-side subscribers continue receiving the complete server event payload unchanged. Browser listeners must treat the SSE frames as refresh signals and fetch details from authorized Customer Accounts APIs; see the [upgrade note](../unreleased/2026-12-28-customer-accounts-browser-event-scoping.md) and [compatibility rationale](../../.ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md#migration--backward-compatibility-for-browser-sse-event-projection-14661).

A named human core maintainer's acknowledgment of the Emergency Security Exception waiving deprecation steps 1–3 is pending on the PR for issue #14661.
