---
kind: compatibility-record
---

## Ledger module ids renamed: `ledger_invoices`, `ledger_dimensions` (2026-12-16)

Spec `.ai/specs/2026-12-16-module-id-rename.md`, implemented in PR #12808. Bridges carry `earliest-removal=0.13.0`.

| Surface | Change | Classification |
| --- | --- | --- |
| Module id and `src/modules.ts` entry (§1) | `sales_invoices_gl_posting` → `ledger_invoices`. `mercato` redirects the legacy entry with a warning (`RENAMED_MODULES` in `@open-mercato/shared/lib/modules/renamed-modules`). | Deprecated with bridge |
| Import paths (§4) | `@open-mercato/ledger/modules/sales_invoices_gl_posting/*` → `.../ledger_invoices/*`. `@open-mercato/core/modules/sales_invoices_gl_posting/*` shims retarget the new folder. `salesInvoicesGlPostingMetadata` kept as a deprecated alias of `ledgerInvoicesMetadata`. | Deprecated with bridge |
| API routes (§7) | `/api/sales_invoices_gl_posting/settings[/accounts]` → `/api/ledger_invoices/settings[/accounts]`; legacy paths kept with `Deprecation` and `Link` headers. | Deprecated with bridge |
| Database schema (§8) | No schema change. `db migrate` renames the per-module migration table and moves `module_configs` rows and stored feature ids before module migrations. | Preserved |
| ACL feature ids (§10) | `sales_invoices_gl_posting.*` → `ledger_invoices.*`; `authorizeFeatures`, `resolveEffectiveFeatures` and `matchFeature` map legacy ids. | Deprecated with bridge |
| Backend page | `/backend/sales_invoices_gl_posting/settings` redirects to `/backend/ledger_invoices/settings`. | Deprecated with bridge |
| Module id `journal_entry_line_dimensions` (§1) | → `ledger_dimensions`; legacy activation entry redirected with a warning. Data table name unchanged. | Deprecated with bridge |
| Import paths `@open-mercato/ledger/modules/journal_entry_line_dimensions/*` (§4) | → `.../ledger_dimensions/*`; `journalEntryLineDimensionsMetadata` kept as a deprecated alias. | Deprecated with bridge |
| Command id `journal_entry_line_dimensions.dimensions.set` | → `ledger_dimensions.dimensions.set`; `commandRegistry` resolves the legacy id (calls, undo and redo of stored audit entries). | Deprecated with bridge |
