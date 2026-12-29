---
pr: 12983
spec: .ai/specs/2026-10-29-queued-system-email-delivery.md
---

## Purge historical queued system email diagnostics (#12983)

No database migration. Newly completed deliveries clear `last_error`; retry diagnostics and future failure events/logs/telemetry contain only fixed classifications.

Before applying the one-time cleanup during a rolling upgrade, upgrade every process that enqueues system email, then drain or replace all workers still running the older code. Old enqueue processes or workers can write unsanitized diagnostics after the sweep; the completion ledger skips later runs in the same scope, so a completed action must not be used as evidence that those later writes were sanitized.

For existing data, enable the optional `upgrade_actions` module and `UPGRADE_ACTIONS_ENABLED`, regenerate and rebuild as described in `packages/upgrade-actions/README.md`. Apply the supported module-owned action once for each tenant:

```sh
yarn mercato upgrade_actions actions up --tenant <tenant-uuid> --organization <active-organization-uuid> --action communication_channels.purge-terminal-system-email-errors --version 0.11.0 --allow-tenant-wide
```

The explicit tenant-wide opt-in covers every organization and organization-less delivery in that tenant. HTTP execution of tenant-wide upgrade actions via `/api/upgrade_actions/actions` requires unrestricted tenant-wide `configs.manage` authority (organization-scoped administrators are denied with HTTP 403). Only non-null `last_error` on `sent`/`failed` rows is cleared, atomically with the runner's completion ledger. Pending retries and other tenants are untouched. Repeating is safe. Sensitive diagnostics cannot be restored by an undo action.

Separately apply your existing scoped retention/deletion procedures to historical `communication_channels.system_email.delivery_failed` persistent events and system-email worker/enqueue errors in application logs, telemetry sinks, queue archives and replicas; expire affected backups under your retention policy. The database action cannot remove these copies. Restrict access until retention completes and revoke or expire exposed one-time links through the normal account security workflow. Do not copy raw diagnostic content into support reports.
