import type { QuoteDocumentData } from '../quote-document/QuoteDocumentView'
import type { QuoteViewTrackingBlock } from '../quote-view-tracking/types'

export const PORTAL_QUOTES_API_PATH = '/api/sales/portal/quotes'
export const PORTAL_QUOTES_MAX_PAGE_SIZE = 50
export const PORTAL_QUOTES_DEFAULT_PAGE_SIZE = 20

export type PortalQuoteListItem = {
  id: string
  quoteNumber: string
  status: string | null
  sentAt: string | null
  validUntil: string | null
  grandTotalGrossAmount: string | null
  currencyCode: string | null
  isExpired: boolean
}

export type PortalQuoteListResponse = {
  items: PortalQuoteListItem[]
  total: number
  page: number
  pageSize: number
}

export type PortalQuoteDetailResponse = QuoteDocumentData & {
  id: string
  canAccept: boolean
  viewTracking?: QuoteViewTrackingBlock | null
}

export type PortalQuoteAcceptResponse = {
  orderId: string
  orderNumber: string
}

export function portalQuoteUrl(quoteId: string, action?: 'accept' | 'views' | 'objections'): string {
  const base = `${PORTAL_QUOTES_API_PATH}/${encodeURIComponent(quoteId)}`
  return action ? `${base}/${action}` : base
}
