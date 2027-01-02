# System Email Delivery Status (provider webhooks)

- **Status:** Implemented, pending review
- **Related:** [`2026-06-03-pluggable-email-providers.md`](./2026-06-03-pluggable-email-providers.md), [`2026-10-29-queued-system-email-delivery.md`](./2026-10-29-queued-system-email-delivery.md)
- **Scope:** OSS. `packages/shared` (email facade), `packages/core/src/modules/communication_channels`, `packages/channel-resend`

## TLDR

- A module that sends a system email (an invoice, a quote, a reminder) cannot tell whether it was delivered. `sendEmail()` resolves once the provider accepted the message; a later bounce, spam complaint or delivery failure is invisible.
- Three gaps cause it: the provider message id is dropped on the way back from the adapter, the Resend adapter is outbound-only (`verifyWebhook` always returns `other`), and the generic webhook route answers every `status_update` with "not yet handled".
- This change closes all three, additively:
  - `EmailSendResult` (returned by `sendEmailWithResult()`) gains optional `status: 'sent' | 'queued' | 'skipped'`, `providerKey`, `externalMessageId`, `deliveryId`, and per-batch `deliveries` (for `sendSeparately`).
  - Queued sends emit `communication_channels.system_email.sent` with the provider message id once the worker delivers.
  - The Resend adapter verifies Resend (Svix / Standard Webhooks) delivery webhooks with an optional per-channel `webhookSecret` and maps them to a delivery-status update.
  - The generic webhook route emits `communication_channels.message.delivery_status` for a verified delivery-status update, scoped to the channel that verified the signature.

## Problem Statement

1. **Message id dropped.** `adapter.sendMessage()` returns `externalMessageId`; `deliverSystemEmail()` discards it and `sendEmail()` returns `void`. A caller has nothing to match a later provider event against.
2. **No inbound delivery events for Resend.** `ResendChannelAdapter.verifyWebhook()` returns `eventType: 'other'` unconditionally and `getStatus()` always says `sent`.
3. **Route ignores status updates.** `POST /api/communication_channels/webhook/[provider]` dispatches `message` and `reaction` only; `status_update` gets `202 { queued: false }`.
4. **Tenant-wide channels verify with empty credentials.** The route only resolved credentials for channels with a `credentialsRef`; a system email channel (`userId = null`) has none, so its adapter never saw its own credentials.
5. **Shared signing secret.** One Resend account and one webhook commonly serve every tenant of an instance (`RESEND_API_KEY` preset), so several channels hold the same webhook secret and a signature alone cannot tell which tenant an event belongs to.

## Proposed Solution

### Send result (`@open-mercato/shared/lib/email/send`)

- `EmailSendResult` is extended additively with optional `status?: 'sent' | 'queued' | 'skipped'`, `providerKey?: string`, `externalMessageId?: string`, `deliveryId?: string`, and `deliveries?: EmailDeliveryOutcome[]` (for `sendSeparately`). `sendEmail(options)` keeps `Promise<void>` and `sendEmailWithResult(options)` keeps defaulting `delivery: options.delivery ?? 'sync'` (pass `delivery: 'queued'` explicitly when a caller wants the queued `deliveryId`).
- `EmailTransport.send` stays `Promise<void>` (backward-compatible) and `EmailTransport.sendWithResult` returns `Promise<EmailSendResult>`. A transport without `sendWithResult` reads as `status: 'sent'`.
- Disabled delivery (`OM_DISABLE_EMAIL_DELIVERY`, test mode) reports `status: 'skipped'`, so callers stop recording a suppressed send as sent.

### Communications hub (`communication_channels`)

- `deliverSystemEmail()` returns `{ providerKey, externalMessageId?, result }` with `status: 'sent'`, `providerKey`, and `externalMessageId` (when non-empty) on `result`; `sendSystemEmail()` returns `EmailSendResult` (`sent` with the provider id, or `queued` with the `SystemEmailDelivery` id).
- The `system-email-delivery` worker emits `communication_channels.system_email.sent` after a settled queued delivery. An emit failure is logged and reported, not thrown (the row is already `sent`).
- `InboundMessage.deliveryStatus?: ChannelDeliveryStatusUpdate` (additive). An adapter sets it with `eventType: 'status_update'`.
- The webhook route resolves credentials for tenant-wide channels too, and for a verified `status_update` with `deliveryStatus` emits `communication_channels.message.delivery_status` (persistent) and answers `202 { kind: 'delivery_status' }`. If the emit fails it logs, reports via telemetry, and answers `500` so the provider retries.

### Resend adapter (`channel-resend`)

- Credentials gain optional `webhookSecret` (`whsec_...`), also seeded from `RESEND_WEBHOOK_SECRET` by the env preset.
- `verifyWebhook()` verifies `svix-id` / `svix-timestamp` / `svix-signature` (or `webhook-*`) with the shared Standard Webhooks verifier (constant-time compare, 5 minute timestamp tolerance). It throws when the channel has no secret, a header is missing or the signature fails (fail-closed contract).
- Event mapping: `email.delivered` to `delivered`, `email.bounced` to `bounced`, `email.complained` to `complained`, `email.delivery_delayed` to `delayed`, `email.failed` and `email.suppressed` to `failed`. Other events return `eventType: 'other'`.
- `sendMessage()` tags every email with `om_tenant_id` and `om_organization_id` (Resend tags come back in webhook payloads). `verifyWebhook()` rejects an event tagged for another tenant, or for another organization on an organization-scoped channel, so the route moves on to the channel that owns it. Untagged events (sent before this change) still verify, but the generic route records a delivery status only when no channel of another tenant or organization also verifies it (a tenant-wide channel counts as its own scope, so an event verified by both a tenant-wide and an organization channel is ambiguous too); otherwise it answers 202 with `reason: ambiguous_scope` and records nothing (fail closed).

## Architecture

```
sendEmailWithResult() -> transport.sendWithResult() -> sendSystemEmail()
   sync:   deliverSystemEmail() -> adapter.sendMessage() -> { accepted, rejected, status: 'sent', providerKey, externalMessageId? }
   queued: enqueue -> { accepted, rejected, status: 'queued', deliveryId }
           worker -> deliverSystemEmail() -> settle() -> emit communication_channels.system_email.sent { deliveryId, externalMessageId }

Resend -> POST /api/communication_channels/webhook/resend
   for each active resend channel: adapter.verifyWebhook(rawBody, headers, channel credentials, channel scope)
   first verifying channel -> emit communication_channels.message.delivery_status (channel scope)
```

## Data Models

No new tables or columns. No migration.

## API Contracts

### `sendEmailWithResult(options: SendEmailOptions): Promise<EmailSendResult>`

```ts
type EmailSendStatus = 'sent' | 'queued' | 'skipped'

type EmailDeliveryOutcome = {
  recipients: string[]
  status: EmailSendStatus
  providerKey?: string
  externalMessageId?: string
  deliveryId?: string
}

type EmailSendResult = {
  accepted: string[]
  rejected: EmailRejection[]
  retryAt?: Date
  status?: EmailSendStatus
  providerKey?: string
  externalMessageId?: string
  deliveryId?: string
  deliveries?: EmailDeliveryOutcome[]
}
```

### Event `communication_channels.system_email.sent`

`{ deliveryId, tenantId, organizationId, providerKey, externalMessageId: string | null, attempts }`

### Event `communication_channels.message.delivery_status`

`{ channelId, providerKey, channelType, externalMessageId, status: 'delivered' | 'bounced' | 'complained' | 'delayed' | 'failed', providerEventType, reason: string | null, occurredAt: string | null, tenantId, organizationId }`

`reason` is truncated to 500 characters. Recipient addresses are not part of the payload: persistent event payloads can be stored by the queue, and the sender already knows the recipient from its own record of the message id.

### `POST /api/communication_channels/webhook/[provider]`

New responses: `202 { received: true, queued: true, kind: 'delivery_status' }`, `500 { error: 'delivery_status_not_recorded' }`. Existing responses unchanged.

### Resend credentials

New optional field `webhookSecret`. New optional env `RESEND_WEBHOOK_SECRET` (documented in `.env.example` and the create-app template).

## Integration Coverage

- Unit: signature verification (valid, other secret, tampered body, stale timestamp, missing secret, missing headers), scope tags (other tenant, other organization, tenant-wide channel), event mapping, route dispatch and scope, shared-secret ambiguity (untagged event verifying for two tenants, two organizations, or a tenant-wide and an organization channel is never recorded; tagged event goes to its tenant), tenant-wide credential resolution, 500 on emit failure, `sendEmailWithResult` results, `sendEmail` still `void`, queued worker `sent` event.
- Integration (Playwright): `TC-CHANNEL-RESEND-WEBHOOK-001` saves disposable Resend credentials through the integrations API, connects a shared test-seed channel labelled `resend`, and posts to the real route: signed `email.bounced` (`svix-*` headers) and `email.delivered` (`webhook-*` headers) are queued, signed `email.opened` is acknowledged and not queued, and an unsigned request, another secret, a stale timestamp and another tenant's tag return 401. Recording the emitted event and the worker paths stay covered by the unit tests above.

## Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| A channel without a secret makes `verifyWebhook` fail-open | High | Resend `verifyWebhook` throws without a secret; the route then tries the next candidate or answers 401 | None known |
| Shared secret attributes an event to the wrong tenant or organization | High | Scope tags on every send; verify rejects mismatched tags | Untagged events (emails sent before this change) that verify for several tenants or organizations are not recorded (`ambiguous_scope`); their status is lost, never misattributed |
| Tenant-wide channels now receive their real credentials during verification | Low | `resolveChannelCredentials` already handles `userId = null`; adapters that ignored credentials keep ignoring them | None known |
| `sendSystemEmail` now returns a value | Low | Return value is additive at runtime; `sendEmail()` keeps `Promise<void>` so `return sendEmail(...)` in a `Promise<void>` function still compiles | None known |
| Bounce reason text may contain an address | Low | Truncated, delivered only in the verifying channel's scope | Same data the provider dashboard shows the tenant |

## Backward Compatibility

- `sendEmail()` and `EmailTransport.send` signatures unchanged. `EmailSendResult` is extended additively with optional fields; `EmailSendStatus` and `EmailDeliveryOutcome` are new exports.
- `ResendChannelAdapter.sendMessage()` no longer synthesizes a fake `resend:<timestamp>` id when Resend omits `data.id`, leaving `externalMessageId` empty so callers can distinguish missing provider ids.
- `InboundMessage.deliveryStatus` and `ChannelDeliveryStatus*` types are additive.
- Two new event ids; no event renamed or removed; no payload field removed.
- No database change.

## Final Compliance Report

- Tenant scoping: event scope comes from the channel that verified the signature, never from the payload; tags only narrow which channel may verify.
- Fail-closed webhook verification per the `ChannelAdapter.verifyWebhook` contract.
- Errors go through the structured logger and `reportError`; no `console.*`.
- Localized credential labels in all five channel-resend locales.

## Changelog

- 2026-12-17: Initial spec and implementation.
- 2026-12-27: Merged with `main` (#14011 multi-recipient `EmailSendResult` contract): extended `EmailSendResult` additively instead of adding a parallel result type, dropped synthetic `resend:<timestamp>` fallback in `ResendChannelAdapter`, and reported webhook emit failures via telemetry.
- 2026-12-31: Added Playwright coverage of the Resend delivery webhook route (`TC-CHANNEL-RESEND-WEBHOOK-001`).
