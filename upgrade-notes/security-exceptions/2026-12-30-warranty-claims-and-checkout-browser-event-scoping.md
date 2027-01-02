---
surface: "warranty_claims.claim.{status_changed,sla_at_risk,sla_breached,escalated}, checkout.transaction.{completed,failed}, and checkout.link.{published,locked,usageLimitReached} browser SSE payloads (FROZEN §5)"
classification: FROZEN
waiver_by: pending
spec: .ai/specs/2026-07-03-warranty-rma-claims-desk.md
---

## Warranty claims and checkout browser SSE event payload projection (2026-12-30)

Broadcasting `warranty_claims.claim.{status_changed,sla_at_risk,sla_breached,escalated}` (`packages/core/src/modules/warranty_claims/events.ts`) and `checkout.transaction.{completed,failed}` / `checkout.link.{published,locked,usageLimitReached}` (`packages/checkout/src/modules/checkout/events.ts`) over `/api/events/stream` without `clientPayloadFields` disclosed claim numbers, external references, customer IDs, claim statuses, SLA timing, escalation targets, payment amounts, currencies, payment statuses, gateway provider metadata, and pay-link slugs to every authenticated staff session in the organization, including users without `warranty_claims.claim.view` or `checkout.view` (#14954). Retaining the unprojected browser payloads across a deprecation bridge release would keep the cross-permission disclosure directly exploitable throughout deprecation.

The nine event definitions now declare minimal `clientPayloadFields` allowlists (`['id', 'claimId', 'organizationId', 'tenantId']` for `warranty_claims.claim.*`, `['transactionId', 'linkId', 'organizationId', 'tenantId']` for `checkout.transaction.*`, and `['id', 'organizationId', 'tenantId']` for `checkout.link.*`), while server-side subscribers continue receiving the complete server event payload unchanged. No unrelated events or fields are narrowed, and no vulnerable opt-in/fallback branch is retained. Built-in backoffice pages (`/backend/warranty_claims` and `/backend/warranty_claims/[id]`) keep working unchanged; custom browser consumers must refetch details via authorized APIs as documented in the [upgrade note](../unreleased/2026-12-30-warranty-claims-and-checkout-browser-event-scoping.md), [warranty claims compatibility rationale](../../.ai/specs/2026-07-03-warranty-rma-claims-desk.md#migration--backward-compatibility-for-browser-sse-event-projection-14954), and [checkout compatibility rationale](../../.ai/specs/implemented/2026-03-19-checkout-pay-links.md#migration--backward-compatibility-for-browser-sse-event-projection-14954).

A named human core-team maintainer's acknowledgment of the Emergency Security Exception waiving deprecation steps 1–3 is pending on the PR for issue #14954.
