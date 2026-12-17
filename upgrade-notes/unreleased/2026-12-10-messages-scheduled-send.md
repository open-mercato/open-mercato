---
pr: 10453
spec: .ai/specs/2026-11-19-messages-scheduled-send.md
---

## Draft-in-transaction mailbox delivery is deprecated (scheduled send) (#10453)

Sending a saved draft through a user mailbox no longer delivers inside the draft's transaction. It commits the draft as sent, then hands it to the mailbox with the existing-message input of `communicationChannelsSendAsUser`, and the email retry tick (`messages:email-retry-tick`) re-runs a hand-off that never linked ten minutes after the send.

Deprecated, still working, earliest removal `0.13.0`: the optional `draft` option of `communicationChannelsSendAsUser` (`SendAsUserOptions.draft`) and the `draft` argument of `delegateComposeToSender`; the `communication-channels-draft-outbound` queue, its `communication_channels:draft-outbound-delivery` worker and the `draftLinkId` job field (they keep draining jobs queued before the upgrade). Nothing in the platform produces these any more; stop passing them.

## Messages sent through a user mailbox carry attachments (#10453)

Composing, sending a draft or releasing a scheduled message through a user mailbox no longer refuses attachments with `messages.errors.senderPayloadUnsupported` when the mailbox adapter declares `capabilities.fileSharing` (Gmail and IMAP do). The files are taken from the message's current attachments at hand-off; a file deleted before the send is not sent, and a CRM scheduled send skips a stored attachment whose file is gone. Linked records (`objects`) are still refused. A mailbox without file support refuses attachments with 422 `messages.errors.senderAttachmentsUnsupported` on `senderChannelId`; at release the external participants fail with that reason.

Additive fields: `supportsAttachments` on `GET /api/communication_channels/me/channels` items, on the `communicationChannelsValidateSenderChannel` result and on `MessageSenderOption` (`@open-mercato/ui/backend/messages`). Custom hosts that pass `senderOptions` and omit it keep the attachments section visible.

## Scheduled messages charge the external email budget at release (#10453)

A scheduled message (Messages compose or draft "Send later", and `sendAsUser` with `scheduledAt`) no longer charges the external email budget (`message_external_email_windows`, `message_external_recipient_days`) when it is scheduled or rescheduled. The release worker charges it once, for every external addressee (to, cc, bcc, every "send separately" copy), before anything is delivered. When the budget refuses, nothing is sent: the message goes back to the author's drafts (scheduled time cleared, content, recipients and sender kept) and the author gets a `messages.scheduled_send_failed` notification with the `messages.notifications.scheduledSendFailed.budgetExceeded` body. This is not retried. Immediate sends, draft "Send now" and "Resend to failed" charge as before.

## Messages: scheduled send (#10453)

Compose (`POST /api/messages`) and draft edit (`PATCH /api/messages/[id]`) accept `scheduledAt`
(ISO UTC, whole minute, future, at most `OM_MESSAGES_SCHEDULE_MAX_DAYS` days ahead, default 30). A
scheduled message stays a draft (`status = 'scheduled'`, `is_draft = true`) until the release worker
sends it; `scheduledAt: null` turns it back into a plain draft. Additive contracts: `MessageStatus`
value `scheduled`, folder `scheduled`, event `messages.message.scheduled`, notification type
`messages.scheduled_send_failed`, queue `messages-scheduled-release`, command
`messages.messages.release_scheduled`. Run the `messages.register-scheduled-release` upgrade action
to schedule the 60 s release tick for existing organizations. Requires the `scheduler` module;
without it the API answers 422 `messages.errors.schedulingUnavailable`. Drafts no longer count
towards the unread badge and no longer appear in the `all` and `archived` folders.

While the worker sends a due message it holds it as `status = 'releasing'` (still `is_draft = true`,
listed in the `scheduled` folder, not editable: a draft edit answers 409). A message whose worker
stopped is claimed again after 10 minutes; its hand-off is idempotent. Code that reads
`MessageStatus` should treat `releasing` like `scheduled`. A draft edit locks the message row, so an
edit and a release never both win.

Scheduling needs an organization: the release tick runs per organization, so a tenant-wide caller
without one gets `schedulingAvailable: false` from `GET /api/messages/compose-capabilities`, and
compose, draft edit and `sendAsUser` answer 422 `messages.errors.schedulingUnavailable`. A draft edit
that sends only "to" addresses (the standard editor) keeps the message's cc and bcc participants.

**Mailbox partial rejections:** the IMAP and SMTP channel adapters add `metadata.rejectedTransient`,
the rejected recipients the relay refused with a temporary 4xx code. Outbound delivery retries those
recipients inside the delivery window (`OM_EMAIL_DELIVERY_MAX_HOURS`) and keeps the link `pending`
until they settle; permanently rejected recipients fail as before. Custom adapters that do not set
the field keep the previous behaviour.

## Messages: scheduled send and saved drafts through a connected mailbox (#10453)

A message with `senderChannelId` can now be scheduled (the mailbox is checked when scheduling and
stored as `messages.sender_channel_id`; channel rows are created only at release) and a saved draft
can be sent through a mailbox (`PATCH /api/messages/[id]` with `isDraft: false` uses the request's
`senderChannelId` or the one stored on the draft). The former 422 errors
`messages.errors.senderScheduleUnsupported` and `messages.errors.senderDraftSendUnsupported` are gone.
Additive `communication_channels` contracts: `POST /api/communication_channels/send-as-user` and the
`communicationChannelsSendAsUser` DI facade accept `{ userChannelId, messageId }` to deliver an existing
sent message of the caller (409 when it is already linked or still a draft); failure results may carry
`code: 'already_linked' | 'channel_unavailable'`; new DI service
`communicationChannelsValidateSenderChannel`. When the mailbox cannot deliver at release
(`requires_reauth`, disconnected, module absent) the participants become `failed` with
`delivery_error = 'mailbox unavailable'` and the author gets `messages.delivery_failed`.

## Messages: "Send later" from CRM email and record compose dialogs (#10453)

New nullable column `messages.sender_delivery_options` (jsonb, migration
`messages/Migration20261121120000`) — run `yarn db:migrate`. It stores the mailbox delivery context
(`channelMetadata`, `inReplyTo`, `references`) of a scheduled mailbox send so the release keeps CRM
person, visibility and reply threading. Additive contracts: `sendAsUser` (DI facade
`communicationChannelsSendAsUser`) compose mode accepts `scheduledAt: Date` and then returns
`scheduledAt` (ISO) without creating a channel link; failure code `scheduling_unavailable`;
existing-message mode falls back to the stored options when no `channelMetadata` is passed.
`POST /api/customers/people/[id]/emails` accepts `scheduledAt` and responds with `scheduledAt` instead
of `queuedAt` when scheduled. New UI hook `useComposeScheduling` in `@open-mercato/ui/backend/messages`.

## Messages: recorded email delivery route (#10453)

New nullable column `messages.email_delivery_route` (`system` | `send_as_user`, migration
`messages/Migration20261126120000`) — run `yarn db:migrate`. It is written in the same transaction
that marks external participants `pending`; the retry tick and the email worker send platform email
only for `system`, so a mailbox send, a channel conversation or a message without email delivery is
never picked up by the platform sender. The migration fills it for existing mailbox sends and for sent
platform-email messages that already have participant delivery statuses. Messages without participant
rows keep the single-address send. A message sent without email delivery keeps its external
participants without a delivery status. Additive: `SendAsUserFailureCode` gains `release_superseded`.
