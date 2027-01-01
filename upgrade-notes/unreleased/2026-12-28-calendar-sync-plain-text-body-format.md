## Calendar sync stores plain-text `bodyFormat` and interaction edits preserve it (#14662)

No database migration.

- **Calendar sync (`@open-mercato/calendar-sync`):** imported and promoted calendar meetings now write `bodyFormat: 'text'` alongside `body` on initial import, provider description updates, and manual/automatic promotion. Opening an imported meeting in the activity dialog now uses the plain-text field rather than the Markdown editor.
- **Interaction updates (`@open-mercato/core` — `customers.interactions.update`):** when an existing interaction has `bodyFormat: 'text'` and an update replaces `body` without specifying `bodyFormat`, the command now preserves `'text'` instead of clearing `bodyFormat` to `null`. Passing an explicit `bodyFormat` (including `null`), clearing `body` to `null`, or updating a `bodyFormat: 'markdown'` interaction without `bodyFormat` keeps its existing behavior.
- **Existing imported rows:** activities imported prior to this change retain `bodyFormat: null`; the shared Markdown editor neutralization (#14663) renders stored HTML as text for older rows.
