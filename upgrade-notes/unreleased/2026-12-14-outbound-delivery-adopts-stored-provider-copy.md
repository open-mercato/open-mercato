---
pr: 11228
---

## Outbound delivery adopts a provider copy stored before its success write (#11228)

No database migration.

When a channel adapter's inbound feed returns the messages it sent under the same provider id,
the provider's copy can be ingested while the send is still in flight. It then takes
`external_messages_channel_external_uq` before the delivery records its own row. Since the
accepted-send receipts of #8589 the worker no longer sends the message again, but the delivery
still stopped on that unique violation: the link stayed `pending` and
`communication_channels.message.sent` never fired. `deliverOutboundMessage` now records the
delivery on the stored row instead, also when a receipt retry hits it: the link becomes `sent`
(or `queued`), and `communication_channels.message.sent` and the command result carry that row's
id as `externalMessageId`.

- **Who is affected:** custom adapters, and Microsoft 365 when the channel's own mailbox
  receives the message it sends (addressed, CC'd or BCC'd to itself, or through a list that
  includes it): MS365 stores both directions under the bare Message-ID. Gmail and IMAP store
  outbound and inbound ids in different forms, and Discord drops bot-authored messages, so they
  cannot hit this.
- **Still shown twice:** the ingested copy is still a separate inbound hub message, and the CRM
  timeline can show the message twice: once from the copy's `message.received`, once from the
  delivery's `message.sent`. Filter your adapter's own messages out of its inbound feed, as the
  Discord adapter does.
- **Reactions:** two links can now share one `ExternalMessage` row. An inbound reaction to it
  goes to the outbound (sent) message when both sit in the same organization; reactions and
  reply threading never cross organizations, so a copy stored under another organization (which
  the shipped ingest paths do not produce) keeps reactions on that organization's own message,
  and hub replies to the sent message go out unthreaded. The same happens to replies when the
  copy was ingested into a different conversation. A later `ingest_inbound` duplicate of the copy
  reports the inbound link (`messageId`, `channelLinkId`), matching `existingDirection`.
- **Still failing as before:** any other error on the success write. A unique violation the
  delivery cannot attribute to this message is also reported to telemetry as
  `communication_channels.outbound_success_persist_conflict`, with `reason` set to
  `empty_provider_message_id`, `no_stored_copy`, `delivery_rows_missing`,
  `stored_row_of_other_message` or `other_unique_constraint` (a violation of any unique
  constraint other than `external_messages_channel_external_uq`, named in the `constraint`
  attribute; the delivery then does not look for a stored copy), and then follows the #8589
  receipt path. When recording the delivery on the stored row fails, that error is reported
  with `reason`
  `stored_copy_write_failed`, and the receipt is retried if the error is transient. The stored
  row and the link are locked while the delivery is recorded, so when an overlapping delivery
  of the same message already marked the link delivered, the late worker
  returns `already_delivered` and emits nothing. A provider copy that another outbound delivery
  already claimed is refused as `stored_row_of_other_message`.
