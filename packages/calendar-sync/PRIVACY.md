# Calendar Sync subject requests

The `calendar_sync.events` class supports export only. The owner export contains scoped calendar settings, setup history, imported event details, link state and series identifiers. It omits attendee lists, organizer addresses, meeting credentials and provider state. A matched CRM person can be counted without exposing another user's calendar.

Automatic erasure is unsupported. Connections can still receive provider changes, and a meeting can have links from several owners. Deleting a connection directly could leave the provider active or strand a shared meeting without a primary. The required legacy `eraseMode` field does not confer an erase capability. Data Exit blocks erasure as `handler_unsupported` when matching rows remain.

For an erasure request, disconnect the applicable channel, verify that fenced cleanup has purged imported event copies and handed over shared primaries, and review remaining links, setup records and CRM interactions with the responsible administrator. Disconnect alone does not erase every record. Keep the request open until the remaining records and the provider account have been addressed.
