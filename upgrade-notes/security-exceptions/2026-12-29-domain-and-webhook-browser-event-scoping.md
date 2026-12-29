---
surface: "customer_accounts.domain_mapping.* (7 events), webhooks.delivery.{succeeded,failed,exhausted}, and webhooks.inbound.handler_failed browser SSE payloads (FROZEN §5)"
classification: FROZEN
waiver_by: pending
spec: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
---

## Domain mapping and webhooks browser SSE event payload projection (2026-12-29)

Broadcasting the seven `customer_accounts.domain_mapping.*` events (`packages/core/src/modules/customer_accounts/events.ts`) and the four webhook failure/delivery events (`webhooks.delivery.succeeded`, `webhooks.delivery.failed`, `webhooks.delivery.exhausted`, `webhooks.inbound.handler_failed` in `packages/webhooks/src/modules/webhooks/events.ts`) over `/api/events/stream` without `clientPayloadFields` disclosed custom domain hostnames, DNS record diagnostics, TLS/DNS failure reasons, webhook event types, inbound handler identifiers, and up to 1024-character error messages to every authenticated staff session in the organization, including users without `customer_accounts.domain.manage` or `webhooks.view` (#14673). Retaining the unprojected browser payloads across a deprecation bridge release would keep the cross-permission disclosure directly exploitable throughout deprecation.

The eleven event definitions now declare minimal `clientPayloadFields` allowlists (`['id', 'organizationId', 'tenantId']` for `customer_accounts.domain_mapping.*`, `['deliveryId', 'webhookId', 'organizationId', 'tenantId']` for `webhooks.delivery.*`, and `['ingestionId', 'organizationId', 'tenantId']` for `webhooks.inbound.handler_failed`), while server-side subscribers continue receiving the complete server event payload unchanged. No unrelated events or fields are narrowed, and no vulnerable opt-in/fallback branch is retained. Built-in backoffice pages (`/backend/customer_accounts/settings/domain` and `/backend/webhooks/[id]`) keep working unchanged; custom browser consumers must refetch details via authorized APIs as documented in the [upgrade note](../unreleased/2026-12-29-domain-and-webhook-browser-event-scoping.md), [custom domain compatibility rationale](../../.ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md#migration--backward-compatibility-for-browser-sse-event-projection-14673), and [webhooks compatibility rationale](../../.ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md#migration--backward-compatibility-for-browser-sse-event-projection-14673).

A named human core-team maintainer's acknowledgment of the Emergency Security Exception waiving deprecation steps 1–3 is pending on the PR for issue #14673.
