# Calendar Sync subject requests

The `calendar_sync.events` class supports export and anonymization. An owner export includes scoped settings, setup history, imported event details, organizer and attendee data, meeting details, link state and series identifiers. Handle the export as sensitive data. It excludes provider state and authentication tokens.

A CRM person receives only their own link references and matching attendee or organizer details. Matching uses the scoped CRM email reader and verified lookup addresses. Supply known previous addresses in the privacy lookup to cover changes of address.

Anonymization removes the person's references and matching email hashes from calendar links, plus matching attendees and organizer addresses in imported copies. Owner anonymization clears the imported event content, meeting links and guest details. Connection identifiers, setup records and series identifiers remain available for cleanup and are reported as retained. Strict hard deletion is blocked because shared meetings can require primary handover.

Disconnect the applicable channel and verify cleanup to prevent later provider imports. Handle CRM interactions and the external provider account separately.
