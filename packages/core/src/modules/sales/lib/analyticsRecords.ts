import type { AnalyticsRecordsLink } from '@open-mercato/shared/modules/analytics'

export const ORDERS_RECORDS_LINK: AnalyticsRecordsLink = {
  href: '/backend/sales/orders',
  dateFromParam: 'placedAtFrom',
  dateToParam: 'placedAtTo',
}
