## DataTable: opt-in fillViewport

No database migration.

- `DataTable` accepts a new optional `fillViewport` prop (default `false`). When enabled, the table scroll area takes the full height left in the window, also with few rows, so only the table scrolls and the pagination footer stays at the bottom of the viewport.
- The change is additive: existing tables keep their current behaviour and no migration is needed.
- The CRM People, Companies and Deals lists now enable `fillViewport`.
