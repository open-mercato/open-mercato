import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `sales_invoices_gl_posting` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, denyFields, or tenant-shared opt-in).
 *
 * Table classification (all 2 owned tables):
 * - Statutory append-only GL posting bridge: `sales_invoice_gl_postings`
 *   (links sales invoices, posted journal entries, and optional contractor IDs)
 *   and `sales_invoice_line_revenue_accounts` (maps invoice lines to revenue
 *   ledger accounts).
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across both entities as the scope root.
 *
 * Scoping & external-file notes:
 * - Both tables carry non-null `tenant_id` and non-null `organization_id` for
 *   strict tenant and organization isolation (`includeTenantSharedRowsInOrgScope`
 *   remains unset).
 * - Neither table contains JSON/JSONB columns, encrypted fields, or secrets.
 * - `sales_invoices_gl_posting` owns no out-of-database storage files or
 *   attachments.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'sales_invoices_gl_posting:sales_invoice_gl_posting': {
        allowFields: [
          'id',
          'organization_id',
          'sales_invoice_id',
          'journal_entry_id',
          'contractor_id',
          'posted_at',
          'created_at',
        ],
      },
      'sales_invoices_gl_posting:sales_invoice_line_revenue_account': {
        allowFields: [
          'id',
          'organization_id',
          'sales_invoice_line_id',
          'account_id',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
