## Historical Sync Excel upload protection (#8763)

The attachment partition backfill records the existing Sync Excel owner resolver for historical primary and assigned upload owners. When the Sync Excel module is disabled or its resolver registration is missing, generic attachment routes deny or omit these protected rows. Clients should handle access errors and missing list entries. The permissions from #11942 continue to apply when the resolver is registered, including `sync_excel.view` for reads and `sync_excel.run` for writes.

Operators should apply the data migration in the usual deployment, deploy the Sync Excel module and regenerate the attachment registrations before clients resume access. Restore the provider and its scoped grants if clients need the historical files. The migration keeps stored bytes, attachments, assignments and unrelated partition requirements intact.
