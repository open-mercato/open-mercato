## Recovering interrupted AI Inbox deliveries

No database migration. Drain old webhook and extraction workers before switching versions. Run `yarn generate` and apply the `inbox_ops.register-extraction-recovery` upgrade action on existing installations (or run `yarn mercato seed:defaults --module inbox_ops`). Start the scheduler, event worker and `inbox-ops-recover-extraction` queue worker. The five-minute recovery schedule revisits received emails after five minutes and abandoned processing claims after thirty minutes. An existing active proposal goes to review. After a dispatch outage the reprocess endpoint can return 503 and accepts a retry of the queued email.

- Send a separate signed webhook for each destination if multiple configured inboxes appear among recipients. Ambiguous deliveries return 400.
- Duplicate deliveries still return 200. Deleting a message suppresses replay by the same Message-ID or complete content hash. Existing hashes stay in place. A legacy prefix match requires the retained body to match in full. After retention clears that body, only the Message-ID reliably identifies a legacy replay. Check provider history against the inbox log before replaying historical mail.
- Reply retries use the same [Resend idempotency key](https://resend.com/docs/dashboard/emails/idempotency-keys) for up to 23 hours from the first attempt. A lost response can be retried immediately. After a worker interruption, wait five minutes. For older, changed or previously unkeyed attempts, check the provider delivery history before any manual resend. These attempts stay blocked in AI Inbox.

### Recovering a linked Sales or Catalog form

A linked form reserves its Inbox action when you submit it. The action stays in `processing` while the outcome is uncertain. Keep the original browser tab and sign in as the same reviewer. The automatic 15-minute retry for interrupted Sales approvals excludes these reservations.

- If the record was saved, use **Retry linking**. Repeating the same receipt finishes the outstanding review work without creating another record.
- If the response was lost before the browser recorded the ID, resubmit the same Sales draft with its original creation key. For Catalog, check the product and audit records first. Select **I verified that no product was created** only after confirming the request has stopped and no product exists.
- If the original tab is gone, an administrator can recover the reservation ID, reviewer and timestamp from `inbox_proposal_actions.metadata.externalReservation` for the scoped action. Keep the reservation until the reviewer verifies the outcome. The owning reviewer can repeat `PATCH /api/inbox_ops/proposals/{proposalId}/actions/{actionId}/complete` with `reservationId`, the original `expectedUpdatedAt` and the saved record's `createdEntityId` and `createdEntityType`. If creation definitely failed, send `operation` set to `release` with the same reservation ID and version instead.
