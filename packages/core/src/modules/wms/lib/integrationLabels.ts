import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

export const WMS_VENDOR_LOOKUP = 'wmsVendorLookup'
export const WMS_ORDER_RESERVATION_LABELS = 'wmsOrderReservationLabels'

export type VendorLookupScope = {
  tenantId: string
  organizationId: string
}

export type WmsLookupResolver = { resolve: (name: string) => unknown }

export type WmsVendorLookup = {
  assertVendor(vendorId: string, scope: VendorLookupScope, resolver: WmsLookupResolver): Promise<void>
  loadLabels(ctx: CrudCtx, ids: string[]): Promise<ReadonlyMap<string, string | null>>
}

export type WmsOrderReservationLabels = (
  ctx: CrudCtx,
  ids: string[],
) => Promise<ReadonlyMap<string, string>>
