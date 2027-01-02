---
spec: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
---

## Project customer_accounts domain_mapping and webhooks browser SSE payloads to scope and IDs (#14673)

No database migration.

Eleven `clientBroadcast: true` events across `packages/core/src/modules/customer_accounts/events.ts` and `packages/webhooks/src/modules/webhooks/events.ts` now declare explicit `clientPayloadFields` allowlists so browser SSE frames delivered over `/api/events/stream` no longer broadcast custom domain hostnames, DNS diagnostics, failure reasons, webhook event types, handler IDs, or error texts to staff sessions lacking `customer_accounts.domain.manage` or `webhooks.view`:

- `customer_accounts.domain_mapping.{created,verified,activated,dns_failed,tls_failed,deleted,replaced}`: `['id', 'organizationId', 'tenantId']` (omits `hostname`, `replacedHostname`, `replacedDomainId`, `reason`, `detectedRecords`, `status`, `retryCount`).
- `webhooks.delivery.{succeeded,failed,exhausted}`: `['deliveryId', 'webhookId', 'organizationId', 'tenantId']` (omits `eventType`, `errorMessage`, `responseStatus`, `durationMs`, `willRetry`).
- `webhooks.inbound.handler_failed`: `['ingestionId', 'organizationId', 'tenantId']` (omits `sourceKey`, `eventType`, `handlerId`, `errorMessage`).

Server-side event subscribers (`notifyDomainVerified`, `notifyDomainActivated`, `notifyDomainDnsFailed`, `notifyDomainTlsFailed`, `failed-delivery-notification`, and custom server subscribers) continue to receive the complete server event payload unchanged.

- **Clients.** Browser `useAppEvent('customer_accounts.domain_mapping.*', ...)` listeners now receive only `{ id, organizationId, tenantId }`. Browser `useAppEvent('webhooks.delivery.*', ...)` listeners now receive only `{ deliveryId, webhookId, organizationId, tenantId }`. Browser `useAppEvent('webhooks.inbound.handler_failed', ...)` listeners now receive only `{ ingestionId, organizationId, tenantId }`. Custom browser listeners that previously read `hostname`, `replacedHostname`, `reason`, `detectedRecords`, `eventType`, `errorMessage`, `sourceKey`, or `handlerId` from the SSE frame must treat these events as refresh signals and fetch full records through authorized `/api/customer_accounts/admin/domain-mappings` or `/api/webhooks/*` endpoints instead.
- **Operators.** No configuration change or database migration is required. After deploying, verify that any custom backoffice extensions listening to these browser SSE events do not depend on the removed fields; server-side subscribers, notifications, and audit logs are unaffected.

Deprecation steps 1–3 are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-29-domain-and-webhook-browser-event-scoping.md), [the custom domain spec](../../.ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md#migration--backward-compatibility-for-browser-sse-event-projection-14673), and [the webhooks spec](../../.ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md#migration--backward-compatibility-for-browser-sse-event-projection-14673).
