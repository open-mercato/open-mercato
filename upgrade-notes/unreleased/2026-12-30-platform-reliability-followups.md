# Platform reliability follow-ups

## Reliability and export bounds

Vector reindexing and cancellation use the selected authorized organization consistently. Reindex status considers all unfinished root locks across organizations; failed vector progress is serialized with cancellation. Renaming an organization can be undone after an unrelated move without requiring access to the old parent.

Concurrent onboarding verification keeps an unexpired reset-to-pending request retryable. Ready email delivery claims and renews the existing processing timestamp only after workspace preparation completes. Provider I/O runs outside database transactions; completion, failure cleanup and heartbeats compare the owning claim and request generation. Failed sends can retry, and crashed claims expire. As before, provider acceptance followed by a database failure can produce a duplicate on retry; this is not an exactly-once delivery guarantee.

Full user exports use the shared export ceiling of 1,000 pages (100,000 rows) and refuse an oversized export instead of returning partial data. Multipart examples that are not objects are ignored instead of producing numeric field names.

No database migration, new dependency or configuration is required. Existing onboarding timestamps and public API shapes are retained.
