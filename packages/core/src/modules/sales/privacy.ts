import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'sales.documents',
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id'],
      tables: [
        'sales_orders',
        'sales_quotes',
        'sales_document_addresses',
        'sales_order_lines',
        'sales_quote_lines',
        'sales_order_adjustments',
        'sales_quote_adjustments',
        'sales_document_tag_assignments',
        'sales_invoices',
        'sales_invoice_lines',
        'sales_credit_memos',
        'sales_credit_memo_lines',
        'sales_notes',
        'sales_payments',
        'sales_payment_allocations',
        'sales_shipments',
        'sales_shipment_items',
        'sales_returns',
        'sales_return_lines',
      ],
      handler: 'salesPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 40,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase', 'retention'],
      retentionSetting: 'sales.retention.commercialRecordsDays',
      labelKey: 'sales.privacy.classes.documents',
    },
  ],
  exemptTables: {
    sales_quote_recurrences: {
      reason: 'Internal billing schedule dates and frequency with tenant/organization-scoped quote references; no copied buyer, contact, address, or descriptive free-text payload.',
    },
    sales_order_recurrences: {
      reason: 'Internal billing schedule, lifecycle state, and opaque cancellation references with tenant/organization-scoped order references; cancelled_by_user_id is a staff audit reference retained with business history. No copied buyer, contact, address, or descriptive free-text payload.',
    },
    sales_recurring_periods: {
      reason: 'Internal billing-period ledger dates, factors, and tenant/organization-scoped order, invoice, and credit-memo references; no copied buyer, contact, address, or descriptive free-text payload. Retained with the parent financial history.',
    },
    sales_channels: {
      reason: 'Seller sales channel configuration (seller contact details, not buyer personal data).',
    },
    sales_delivery_windows: {
      reason: 'Delivery window configuration; no personal data.',
    },
    sales_document_creation_keys: {
      reason: 'Opaque caller-supplied document creation keys with tenant/organization-scoped document ids and kinds; no buyer, contact, address, or descriptive free-text payload. Retained with the document history.',
    },
    sales_document_sequences: {
      reason: 'Document numbering sequences; no personal data.',
    },
    sales_document_tags: {
      reason: 'Document tag catalog; no personal data.',
    },
    sales_payment_methods: {
      reason: 'Payment method configuration; no personal data.',
    },
    sales_payment_operation_keys: {
      reason: 'Opaque payment operation keys, ids and amounts with tenant/organization-scoped order and payment references; no buyer, contact, address, or descriptive free-text payload. Retained with the financial history.',
    },
    sales_settings: {
      reason: 'Module settings configuration; no personal data.',
    },
    sales_shipping_methods: {
      reason: 'Shipping method configuration; no personal data.',
    },
    sales_tax_rates: {
      reason: 'Tax rate configuration; no personal data.',
    },
  },
}

export default privacy
