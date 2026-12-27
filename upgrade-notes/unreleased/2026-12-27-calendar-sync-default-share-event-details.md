---
pr: 14605
---

## Fail-closed default for `calendar_sync_connections.share_event_details` (#14605)

Includes database migration `Migration20261227201500_calendar_sync_share_event_details_default` (`packages/calendar-sync`).

- **New calendar connections (`@open-mercato/calendar-sync`):** `CalendarConnection.shareEventDetails` (`calendar_sync_connections.share_event_details`) now defaults to `false` instead of `true` at both the entity/ORM level and the PostgreSQL column default. Newly connected calendars hide external event details from teammates (showing `Busy`) until the calendar owner explicitly enables **Share event details** in Calendar Hub settings.
- **Existing calendar connections:** Existing rows in `calendar_sync_connections` are **not** modified by the migration so previously saved owner preferences are not silently overwritten. Operators who want to apply the fail-closed default to pre-existing connections whose owners saw the earlier connect dialog should notify affected users or update `share_event_details = false` for those rows after review.
- **Connect dialog copy (`@open-mercato/calendar-sync`, `@open-mercato/enterprise-channel-google-calendar`):** Updated `calendar_sync.hub.consent.effects`, `calendar_sync.connections.shareEventDetailsHelp`, and `channel_google_calendar.consent.effects` across all five locales (`en`, `pl`, `es`, `de`, `ko`) so the connect dialog accurately describes the fail-closed default.
