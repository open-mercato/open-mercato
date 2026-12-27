---
pr: 12808
spec: .ai/specs/2026-12-16-module-id-rename.md
---

## `sales_invoices_gl_posting` module renamed to `ledger_invoices` (#12808)

`db migrate` runs a one-time reconcile step before any module migration. Take a `pg_dump` before upgrading; the step has no automatic rollback. Stop every application instance and worker of the old version before running `db migrate`.

- The module id of the sales invoice GL posting module (`@open-mercato/ledger`) changes from `sales_invoices_gl_posting` to `ledger_invoices`. This supersedes the "module IDs are unchanged" line of the `2026-12-16-ledger-modules-own-package` note for this module.
- `src/modules.ts`: replace `{ id: 'sales_invoices_gl_posting', ... }` with `{ id: 'ledger_invoices', from: '@open-mercato/ledger' }`. Until then `mercato` redirects the legacy entry (from `@open-mercato/core` or `@open-mercato/ledger`) and prints a deprecation warning.
- `db migrate` with `ledger_invoices` enabled renames `mikro_orm_migrations_sales_invoices_gl_posting` to `mikro_orm_migrations_ledger_invoices` (or copies missing records if both exist), moves `module_configs` rows to the new module id, and rewrites stored feature ids (`sales_invoices_gl_posting.*` → `ledger_invoices.*`) in role and user ACLs, customer ACLs, workflow definitions, agent delegation grants, inbox proposal actions, scheduled jobs and the default role feature registry, and replaces the module id in the module filter of stored Data Exit runs (enterprise). A second run changes nothing. Migration files, migration class names and data tables (`sales_invoice_gl_postings`, `sales_invoice_line_revenue_accounts`) are unchanged.
- ACL features: `sales_invoices_gl_posting.invoices.post` → `ledger_invoices.invoices.post`, `sales_invoices_gl_posting.settings.manage` → `ledger_invoices.settings.manage`. Code that still declares the legacy ids (guards, `defaultRoleFeatures`, API key feature lists) keeps working through a runtime mapping until 0.13.0.
- API routes: `/api/sales_invoices_gl_posting/settings` and `/settings/accounts` → `/api/ledger_invoices/settings` and `/settings/accounts`. The legacy paths answer until 0.13.0 with `Deprecation: true` and `Link: <new path>; rel="successor-version"`.
- Backend page: `/backend/sales_invoices_gl_posting/settings` redirects to `/backend/ledger_invoices/settings` until 0.13.0.
- Imports: `@open-mercato/ledger/modules/sales_invoices_gl_posting/*` → `@open-mercato/ledger/modules/ledger_invoices/*`. The deprecated `@open-mercato/core/modules/sales_invoices_gl_posting/*` shims now point at the new folder. `salesInvoicesGlPostingMetadata` from `@open-mercato/ledger` is deprecated in favour of `ledgerInvoicesMetadata`.
- i18n keys `sales_invoices_gl_posting.*` → `ledger_invoices.*`; overrides of the old keys in app locale files must be renamed.
- Data Exit: the module's entries in a GDPR return archive and its manifest move from `sales_invoices_gl_posting` to `ledger_invoices`; entity ids `sales_invoices_gl_posting:sales_invoice_gl_posting` and `sales_invoices_gl_posting:sales_invoice_line_revenue_account` become `ledger_invoices:…`.
- Rollback to the previous version after the reconcile: `ALTER TABLE mikro_orm_migrations_ledger_invoices RENAME TO mikro_orm_migrations_sales_invoices_gl_posting;`, `UPDATE module_configs SET module_id = 'sales_invoices_gl_posting' WHERE module_id = 'ledger_invoices';`, then restore ACL feature ids from the backup taken before the upgrade.
