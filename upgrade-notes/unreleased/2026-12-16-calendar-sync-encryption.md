---
pr: 12649
spec: .ai/specs/2026-11-19-calendar-sync-hub-google-calendar.md
---

## Calendar Sync encryption and schedules (#12649)

Apply migrations before starting sync workers. Existing tenants receive encryption maps for external calendar events and CRM meeting fields. Map updates protect subsequent writes. For tenants with encryption enabled and existing interactions or preview calendar data, back up the database and keys. During the encryption maintenance window, preview the plaintext backfill with `mercato entities rotate-encryption-key --tenant <tenant-id> --dry-run`. Run the same command without `--dry-run` for each affected tenant. Leave the old-key setting unset for this operation. This encrypts existing participants and other mapped plaintext fields. Verify a second preview finds no remaining plaintext before restarting workers.

Configure a stable lookup pepper for attendee matching. During rotation keep the previous pepper in `LOOKUP_HASH_OLD_PEPPER` until a full resync has refreshed the attendee indexes.

Run `mercato seed:defaults --module calendar_sync` and `mercato seed:defaults --module communication_channels` to register schedules for existing organizations with automatic sync enabled. Verify the scheduler lists calendar polling, horizon roll, status cleanup and channel watch renewal.
