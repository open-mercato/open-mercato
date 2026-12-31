## Keep pending messages and notification deliveries consistent (#14418)

Apply the normal module migrations before starting the updated workers. They add nullable claim and retry timestamps on `message_recipients` and `system_email_deliveries`, and an internal channel delivery record on `notifications`. Stop older workers before resuming the queues. Existing rows need no backfill.

- Saving a scheduled email as a draft cancels the deadline. Recheck the intended recipients of older scheduled messages before release. If an old undo record cannot restore a known external audience, reopen the draft and correct it manually.
- Sends with custom headers use synchronous transport, even in queued mode. Handle errors at the call site. Confirm ambiguous Gmail and Discord outcomes with the provider before resending.
- Review historical Gmail renewal gaps with a bounded import. IMAP checks legacy INBOX keys against message details when a mailbox starts a new UIDVALIDITY period.
- Run the events worker to deliver notifications. The persistent `notifications.created` event carries the existing title and recipient metadata. Apply the same retention policy to queued events as to notification content. Successful channels are skipped on retry and permanent email rejections are reported without another send.
- A provider may accept a send before a worker stops unexpectedly. Verify the provider outcome before replaying old jobs. Channel completion tracking starts with jobs processed after the upgrade.
