import { carrierShipmentListSchema, type CarrierShipmentList, type CarrierShipmentSummary } from '../data/validators'

export type { CarrierShipmentList, CarrierShipmentSummary }

export const DEFAULT_CARRIER_SHIPMENTS_PAGE_SIZE = 20

export function buildCarrierShipmentListUrl(params: {
  orderId: string
  page?: number
  pageSize?: number
}): string {
  const query = new URLSearchParams()
  query.set('orderId', params.orderId)
  query.set('page', String(params.page ?? 1))
  query.set('pageSize', String(params.pageSize ?? DEFAULT_CARRIER_SHIPMENTS_PAGE_SIZE))
  return `/api/shipping-carriers/shipments?${query.toString()}`
}

export function parseCarrierShipmentListResponse(value: unknown): CarrierShipmentList | null {
  const parsed = carrierShipmentListSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function formatCarrierProviderName(providerKey: string): string {
  return providerKey.replace(/_/g, ' ')
}
