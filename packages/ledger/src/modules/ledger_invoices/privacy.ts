import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    sales_invoice_gl_postings: {
      reason: 'Statutory general-ledger posting bridge linking sales invoices to posted journal entries (opaque contractor_id reference only); retained under statutory accounting record-keeping obligations.',
    },
    sales_invoice_line_revenue_accounts: {
      reason: 'Accounting revenue-account mapping for sales invoice lines; statutory GL posting metadata with no personal data.',
    },
  },
}

export default privacy
