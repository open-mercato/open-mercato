## Financial & General Ledger Modules Moved to `@open-mercato/ledger`

The financial accounting modules (`ledger`, `sales_invoices_gl_posting`, and the new `journal_entry_line_dimensions` module) now live in their own npm workspace package **`@open-mercato/ledger`** (`packages/ledger`) instead of `@open-mercato/core`, aligning with the core modularization plan (`.ai/specs/2026-11-15-modularize-core-business-modules.md`).

- **Action for apps enabling these modules:**
  1. Add `@open-mercato/ledger` to your app's `package.json` (`yarn add @open-mercato/ledger`).
  2. Update `src/modules.ts` entries from `from: '@open-mercato/core'` to `from: '@open-mercato/ledger'`.
  3. Migrate TypeScript imports from `@open-mercato/core/modules/{ledger,sales_invoices_gl_posting}/*` to `@open-mercato/ledger/modules/{ledger,sales_invoices_gl_posting}/*`.
- **Backward compatibility:** Deprecated re-export shims (`@deprecated`, `earliest-removal=0.13.0`) remain under `@open-mercato/core/modules/{ledger,sales_invoices_gl_posting}/*` and `@open-mercato/cli` automatically redirects legacy `from: '@open-mercato/core'` entries when `@open-mercato/ledger` is installed. Database tables, migrations and event IDs are unchanged. The module IDs of `sales_invoices_gl_posting` (now `ledger_invoices`) and `journal_entry_line_dimensions` (now `ledger_dimensions`) changed in the same release, together with their API routes, ACL feature IDs and command IDs; see `2026-12-16-ledger-invoices-module-id.md` and `2026-12-16-ledger-dimensions-module-id.md`.
