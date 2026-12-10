import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    sales_quote_recurrences: { reason: 'Recurring billing schedule of a quote (frequency, start date, period count); no personal data' },
    sales_order_recurrences: { reason: 'Recurring billing schedule of an order (frequency, dates, next invoice date); no personal data' },
    sales_recurring_periods: { reason: 'Billing periods of a recurring order and their invoice links; no personal data' },
  },
}

export default privacy
