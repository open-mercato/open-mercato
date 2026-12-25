## DataTable: opt-in flat variant

No database migration.

- `DataTable` (`@open-mercato/ui/backend/DataTable`) accepts a new optional `variant?: 'card' | 'flat'` prop. The default `'card'` keeps the existing bordered card frame, so existing call sites are unaffected.
- `variant="flat"` renders a non-embedded table on the page background without the card frame, with pinned cells and the sticky header on `bg-background` and a single divider under the column header row. The prop is ignored when `embedded` is set.
- The CRM People, Companies and Deals lists now use the flat variant. No migration is required; opt in per call site if you want the same look.
