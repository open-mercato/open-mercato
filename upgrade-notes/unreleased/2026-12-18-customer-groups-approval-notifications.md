---
pr: 13165
---

## Customer groups: purchase-approval notifications and e-mails (#13165)

New table `customer_purchase_approval_email_deliveries` records each approval e-mail per recipient (`approval_id`, `kind` = `requested`, `approved`, `rejected` or `expired`, `recipient_key`). It is append-only, deleted with its approval, and holds ids only. Apply it with `yarn mercato db migrate`. `customer_purchase_approvals` is unchanged.

New in-app notification type `customer_groups.approval.requested` (info, `in_app`). When a request with policy `merchant` or `both` is created and is still pending, staff holding `customer_groups.approvals.decide` in the organization are notified. The notification links to the company page when the `customers` module is enabled.

New e-mails, sent through the shared `sendEmail` pipeline:

- a request with policy `buyer` or `both`: every portal user of the company holding `customer_groups.portal.approvals.decide`, except the requester (at most 100);
- an approved, rejected or expired request: the requester, when a portal user. A withdrawn request sends nothing.

Each e-mail goes once per recipient; a redelivered event sends only to recipients without a delivery row.

Settings, through `ModuleConfigService` (no screen):

- `customer_groups.approval_emails_enabled` (default `true`): `false` stops the e-mails for a tenant; the staff notification still goes out.
- `customer_groups.approval_email_locale`: the e-mail language when it names a locale the platform serves; otherwise the platform locale.

`PLATFORM_PORTAL_BASE_URL` is required in production for these e-mails. Without it the subscriber reports the error and the event is retried until the variable is set.

`customer_groups` now lists `customers` as an optional dependency.

Nothing is requested until the cart requests approvals (CA7). Decisions on approvals created by other means already send the requester e-mail.
