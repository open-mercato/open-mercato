---
pr: 10453
spec: .ai/specs/2026-11-19-messages-multiple-recipients.md
---

## `sendEmail` accepts multiple recipients; `sendEmailWithResult` reports the delivery result (#10453)

`sendEmail()` from `@open-mercato/shared/lib/email/send` now accepts `to: string | string[]` and
`sendSeparately?: boolean`. Its signature still resolves with `void`, so existing callers and typed
wrappers are unaffected; it still throws when no address was accepted. The new
`sendEmailWithResult()` takes the same options and resolves with `EmailSendResult`
(`{ accepted, rejected, retryAt? }`) for callers that need per-address outcomes.

**Custom `EmailTransport` authors:** nothing is required. `ResolvedEmailPayload.to` stays a single
string, and `sendSeparately` makes one `send()` call per address. A joint send to more than one
address throws `EMAIL_TRANSPORT_MULTI_RECIPIENT_UNSUPPORTED` unless the transport sets
`supportsMultipleRecipients: true`; such a transport receives every address in
`payload.recipients` (`payload.to` is the first). The `send(): Promise<void>` signature is
unchanged. A transport that can report a partial rejection may additionally implement the optional
`sendWithResult(payload): Promise<EmailSendResult>`; `sendEmailWithResult()` prefers it and otherwise
calls `send()`, treating a resolved call as every address accepted.

**Queued system email (`OM_SYSTEM_EMAIL_DELIVERY=queued`):** `sendEmail()` follows the instance
setting as before. `sendEmailWithResult()` sends synchronously unless the caller passes
`delivery: 'queued'`, because a queued send has no per-address result yet; a queued call reports
its recipient as accepted. A joint send to several addresses is always sent synchronously, since a
queued delivery stores one recipient. Messages email delivery stays synchronous and keeps its own
per-recipient retries, so a message is never retried by both layers.

## Mailbox sends: one channel link per recipient for "send separately" (#10453)

`message_channel_links` gains `external_participant_id`, and the unique constraint
`message_channel_links_message_uq (message_id)` is replaced by two partial unique indexes: one link
per message when `external_participant_id IS NULL` (joint send, unchanged for every existing row)
and one per `(message_id, external_participant_id)` otherwise. A message sent separately through a
mailbox therefore has one link (and one `communication_channels.message.sent` event, so one CRM
interaction) per recipient. Code that looks a link up by `message_id` alone and expects a single row
should list the links or filter on `externalParticipantId: null` for the joint link.

**Rollback:** the migration's `down` deletes every link with `external_participant_id IS NOT NULL`
before restoring the single `(message_id)` unique constraint, so reply threading and CRM
interactions of separate sends made after the upgrade are lost. Prefer rolling forward.

`sendAsUser` / `POST /api/communication_channels/send-as-user` accept `sendSeparately?: boolean`
(400 with `fieldErrors.cc` / `fieldErrors.bcc` when combined with copies for more than one "to"), and
CC/BCC addressees now become message participants. Outbound delivery addresses the adapter from the
participants and no longer fails the whole send on an SMTP/IMAP partial rejection: accepted
participants are `sent`, rejected ones `failed`.

## External email delivery: retries, delivery window, resend (#10453)

A recipient the provider deferred (429, SMTP 4xx, HTTP 5xx, network) now stays `pending` and is
retried at the provider's retry time or after `OM_EMAIL_DELIVERY_RETRY_DELAY_SECONDS` (300); after
`OM_EMAIL_DELIVERY_MAX_HOURS` (24) from the send it becomes `failed`. Run the
`messages.register-email-retry-schedule` upgrade action to schedule the 60 s retry tick (queue
`messages-email-retry`) for existing organizations. Additive contracts: `EmailSendError` and
`readEmailDeliveryErrorHints` in `@open-mercato/shared/lib/email/send` (custom transports may throw
`EmailSendError` with `transient` / `retryAt`, and `EmailSendResult.rejected[]` may carry them);
`SendMessageResult.transient` / `retryAt` for channel adapters; event
`messages.message.delivery_finished`; notification type `messages.delivery_failed`; command
`messages.messages.resend_failed` and `POST /api/messages/[id]/resend-failed`; DI facade
`communicationChannelsEnqueueOutboundDelivery`. The channel outbound worker's
`OUTBOUND_DELIVERY_MAX_ATTEMPTS` cap now applies only to links without participant rows; with
participants the retry schedule follows `next_attempt_at`.

## Wall-time helper moved to `@open-mercato/shared/lib/time/wall-time` (#10453)

The DST-safe wall-time conversion now lives in `@open-mercato/shared/lib/time/wall-time`
(`wallTimeToInstant`, `instantToWallTime`, `isValidTimezone`, `resolveBrowserTimezone`). The old
exports — canonical home `@open-mercato/core/helpers/calendar/timezone`, re-exported from
`@open-mercato/core/modules/customers/lib/calendar/timezone` —
(`calendarWallTimeToInstant`, `calendarInstantToWallTime`, `isCalendarTimezone`,
`defaultCalendarTimezone`) remain as `@deprecated` aliases with unchanged behavior; switch imports to
the shared path before the next minor release.
