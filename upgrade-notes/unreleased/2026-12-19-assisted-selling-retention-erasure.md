---
pr: 13367
spec: .ai/specs/2026-09-22-assisted-selling.md
---

## Retention, erasure and idle-close for selling conversations (#13367)

No database migration.

- **Two sweeper schedules per organization.** `assisted_selling` now registers an hourly idle-close sweep (queue `assisted_selling.idle_close`, interval `3600s`) and a daily retention sweep (queue `assisted_selling.retention`, cron `0 4 * * *` UTC) for every organization. New tenants get them in `seedDefaults` and new organizations in `onOrganizationCreated`. Both need the `scheduler` module; without it the module still works and the hooks only log a warning.
- **Action for existing installations:** organizations created before this release have no schedules. Run the `assisted_selling.register-schedules` upgrade action (version `0.12.0`) once per organization from the backoffice upgrade banner, or from the CLI, with the `upgrade_actions` module enabled and `UPGRADE_ACTIONS_ENABLED=true`:
  ```bash
  yarn mercato upgrade_actions actions up \
    --action assisted_selling.register-schedules \
    --version 0.12.0 \
    --tenant <tenantId> \
    --organization <organizationId>
  ```
  The action is idempotent. Running it again, or creating the organization again after a failed setup, keeps a schedule an operator paused or re-timed. It fails, and is not recorded as done, when the scheduler service is missing.
- **What the sweeps do:** an open conversation with no activity for the store's `idle_close_days` (default 30) is closed with reason `idle`. A conversation closed longer than the store's `conversation_retention_days` (default 365) is erased: messages and participants are deleted, the thread is soft-deleted, and proposal rows stay with `rejection_reason` cleared.
- **Erasure triggers:** a purged basket (`cart.cart.purged`, `kind: basket`) and a deleted portal user (`customer_accounts.user.deleted`) erase that buyer's conversations; a deleted staff user (`auth.user.deleted`) clears the rep name on that user's participant rows across the tenant and keeps the actor id. A privacy erasure request for a portal user, a customer person or a staff user now runs through the `assisted_selling.conversations` class (`capabilities: ['export', 'erase']`).
- **Known limit:** `customer_accounts.user.deleted` is not a persistent event. If the app stops between the portal-user delete and the subscriber run, that buyer's conversations stay until the retention sweep erases them (#13309).
