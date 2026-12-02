import type { QuoteViewTrackingMode } from '../../../components/quote-view-tracking/types'

export type QuoteViewsDocumentKind = 'quote' | 'order'

export type QuoteViewChannel = 'public_link' | 'portal'

export type QuoteViewItem = {
  id: string
  channel: QuoteViewChannel
  startedAt: string
  lastPulseAt: string
  activeSeconds: number
  tabSeconds: number
  maxScrollPercent: number
  printedAt: string | null
  viewerLabel: string | null
}

export type QuoteViewsSummary = {
  visitCount: number
  firstViewedAt: string | null
  lastViewedAt: string | null
  totalActiveSeconds: number
  totalTabSeconds: number
  maxScrollPercent: number
  printedCount: number
  viewingNow: boolean
  objectionCount: number
}

export type QuoteViewsResponse = {
  trackingMode: QuoteViewTrackingMode
  summary: QuoteViewsSummary
  items: QuoteViewItem[]
  total: number
  page: number
  pageSize: number
}
