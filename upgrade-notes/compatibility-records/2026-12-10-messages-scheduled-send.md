---
kind: compatibility-record
---

## Messages Scheduled Send Deprecations (2026-12-10)

Specs: `.ai/specs/2026-11-19-messages-scheduled-send.md`, `.ai/specs/2026-11-19-messages-multiple-recipients.md` (PR `#10453`). Migrations add nullable `messages.sender_delivery_options`, `messages.email_delivery_route` and `message_channel_links.external_participant_id`.

|Surface|Change|Classification|
|---|---|---|
|Function signatures (§3)|`SendAsUserOptions.draft` of `communicationChannelsSendAsUser` and the `draft` argument of `delegateComposeToSender` are `@deprecated` (earliest removal `0.13.0`); delivery of a saved draft now commits the draft first and hands the existing message to the mailbox|✓ Deprecated bridge|
|Import paths (§4)|DST-safe wall-time helpers moved to `@open-mercato/shared/lib/time/wall-time`; `calendarWallTimeToInstant`, `calendarInstantToWallTime`, `isCalendarTimezone`, `defaultCalendarTimezone` in `@open-mercato/core/helpers/calendar/timezone` (and the customers calendar re-export) remain `@deprecated` aliases (earliest removal `0.13.0`)|✓ Deprecated bridge|
|Type interfaces (§2)|`MessageStatus` gains `scheduled` and `releasing`; `SendAsUserFailureCode` gains `scheduling_unavailable`, `already_linked`, `channel_unavailable`, `release_superseded`; `EmailSendResult`, `EmailSendError`, `sendEmailWithResult` are new|✓ ADDITIVE (STABLE)|
|Database schema (§8)|Nullable columns added; `message_channel_links_message_uq (message_id)` replaced by two partial unique indexes (joint link per message, one link per `(message_id, external_participant_id)`)|✓ Additive, rollback documented in the upgrade note|
|Events, notifications, API routes (§6, §7, §11)|New event `messages.message.scheduled`, `messages.message.delivery_finished`; notification types `messages.scheduled_send_failed`, `messages.delivery_failed`; `POST /api/messages/[id]/resend-failed`; `scheduledAt` accepted on compose, draft edit and send-as-user|✓ ADDITIVE (STABLE)|

**Migration**: run `yarn db:migrate` and the `messages.register-scheduled-release` and `messages.register-email-retry-schedule` upgrade actions; switch timezone imports to the shared path before `0.13.0`.
