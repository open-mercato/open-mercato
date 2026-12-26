---
issue: 12442
---

## Workflow `SEND_EMAIL` activities now send real emails (#12442)

No database migration.

- **Behaviour change.** A `SEND_EMAIL` activity with a `body` is now delivered through the system email transport when one is configured (`SYSTEM_EMAIL_PROVIDER` plus a sender address) and the app registers no `emailService`. Until now it only logged a warning and reported `{ sent: false, simulated: true }`, while the workflow completed.
- A delivery error, or a `to` that does not resolve to an email address, now fails the activity and follows its retry policy.
- The activity waits for the provider, also when `OM_SYSTEM_EMAIL_DELIVERY=queued`. A timeout during the send fails the activity without a retry, so the email is not sent twice.
- Unchanged: apps with their own `emailService`, instances without configured email, and activities that set only a `template` (reported as `sent: false`, `reason: 'no-email-body'`).
- New optional `bodyFormat: 'text' | 'html'` in the activity config. The default is `text`.

**Action:** before you upgrade an instance with configured email, review the active workflow definitions that contain `SEND_EMAIL` with a `body`. Remove or disable the activities that should not reach real recipients.
