## Tenant-scoped message recipients and user lookups (#14638)

No database migration.

- `messages.messages.compose` (`POST /api/messages`), `messages.messages.update_draft` (`PATCH /api/messages/:id`), `messages.messages.reply` (`POST /api/messages/:id/reply`), and `messages.messages.forward` (`POST /api/messages/:id/forward`) now validate that every internal recipient user ID belongs to the caller's tenant (and is not soft-deleted, except for server-side `inboundFromChannel` ingest which permits soft-deleted assignees in the same tenant). Requests with unknown, deleted, or foreign-tenant recipient user IDs now return HTTP `400` with an identical error body (`messages.errors.invalidRecipients`) instead of `201`/`200`.
- Recipient and sender `User` lookups in forward previews (`buildForwardPreviewFromThreadSlice`), author folder recipient summaries (`buildRecipientSummaries`), message lists (`GET /api/messages`), and message details (`GET /api/messages/:id`) now filter by `tenantId: scope.tenantId`, so pre-existing messages holding a foreign-tenant user ID render the raw ID just like an unknown UUID without loading cross-tenant user rows.
- Compatibility: route URLs, HTTP methods, response fields, and command IDs are unchanged. Callers that previously submitted arbitrary or cross-tenant UUIDs in `recipients` must pass valid user IDs from the caller's tenant.
