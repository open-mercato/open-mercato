---
spec: .ai/specs/2026-07-03-warranty-rma-claims-desk.md
---

## Project warranty_claims and checkout browser SSE payloads to IDs and scope (#14954)

No database migration.

All `clientBroadcast: true` events in `packages/core/src/modules/warranty_claims/events.ts` and `packages/checkout/src/modules/checkout/events.ts` now declare explicit `clientPayloadFields` allowlists so browser SSE frames delivered over `/api/events/stream` no longer broadcast claim numbers, external references, customer IDs, claim statuses, SLA timing, escalation targets, payment amounts, currencies, gateway provider details, or pay-link slugs to staff sessions lacking `warranty_claims.claim.view` or `checkout.view`:

- `warranty_claims.claim.{status_changed,sla_at_risk,sla_breached,escalated}`: `['id', 'claimId', 'organizationId', 'tenantId']` (omits `claimNumber`, `externalRef`, `claimType`, `status`, `fromStatus`, `toStatus`, `customerId`, `progressPct`, `elapsedBusinessMillis`, `slaDueAt`, `deliveryId`, `level`, `escalationLevel`, `reassignToUserId`).
- `checkout.transaction.{completed,failed}`: `['transactionId', 'linkId', 'organizationId', 'tenantId']` (omits `templateId`, `slug`, `status`, `paymentStatus`, `amount`, `amountExact`, `currency`, `gatewayProvider`, `gatewayTransactionId`, `occurredAt`).
- `checkout.link.{published,locked,usageLimitReached}`: `['id', 'organizationId', 'tenantId']` (omits `slug`).

Server-side event subscribers, notifications, webhooks, and workflows continue to receive the complete server event payload unchanged.

- **Clients.** Built-in backoffice pages (`/backend/warranty_claims` and `/backend/warranty_claims/[id]`) only reload on the event or match `payload.claimId` and continue working unchanged. Custom browser listeners subscribing via `useAppEvent` to `warranty_claims.claim.*`, `checkout.transaction.*`, or `checkout.link.*` that previously read removed fields from SSE frames must treat these events as refresh signals and fetch full details through authorized `/api/warranty_claims` or `/api/checkout/*` endpoints instead.
- **Operators.** No configuration change or database migration is required. After deploying, verify that any custom backoffice extensions listening to these browser SSE events do not depend on the omitted fields; server-side subscribers, notifications, and audit logs are unaffected.

Deprecation steps 1–3 are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-30-warranty-claims-and-checkout-browser-event-scoping.md), [the warranty claims compatibility rationale](../../.ai/specs/2026-07-03-warranty-rma-claims-desk.md#migration--backward-compatibility-for-browser-sse-event-projection-14954), and [the checkout compatibility rationale](../../.ai/specs/implemented/2026-03-19-checkout-pay-links.md#migration--backward-compatibility-for-browser-sse-event-projection-14954).
